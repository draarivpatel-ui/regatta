import type { EventChannels } from '@shared/ipc'
import { create } from 'zustand'
import { registerAgentDefinitions } from '@shared/agents'
import { getLayout } from '@shared/layouts'
import type { AgentKind, DetectedAgent, PaneProject, ReturnedPane, ReturnedPanes, SessionInfo, WorkspaceInfo } from '@shared/types'
import { bridge } from '../lib/bridge'
import { useAccounts } from './accounts'
import { useUi } from './ui'
import { disposeTerminal, ensureTerminal, setKeepsFirstClick, terminalSize, writeToTerminal } from '../terminal/registry'

interface SessionsState {
  sessions: Record<string, SessionInfo>
  /** Panes from before a restart that nobody pressed yet. They have their place in `order` and can be focused like the others. */
  returned: Record<string, ReturnedPane>
  returnNotice: ReturnedPanes['notice']
  returnAttempt: number
  order: string[]
  focusedId: string | null
  agents: DetectedAgent[]
  workspace: WorkspaceInfo | null
  error: string | null
  ready: boolean
  /** The "Ask before closing a pane" preference, cached from prefs. */
  confirmClosePane: boolean
  init: () => Promise<void>
  createSession: (agent: AgentKind, cwd?: string, isolate?: boolean, fromPane?: PaneProject) => Promise<SessionInfo | null>
  removeSession: (id: string, opts?: { force?: boolean }) => Promise<void>
  restartSession: (id: string) => Promise<void>
  /** The button of a pane from before a restart. */
  startReturned: (id: string) => Promise<void>
  focus: (id: string | null) => void
  pickWorkspace: () => Promise<void>
  pickFolder: () => Promise<string | null>
  setWorkspace: (root: string) => Promise<void>
  dismissError: () => void
}

let subscribed = false
/** The setting to bring panes back. While it is off the main process is asked and told nothing about them. */
let returnPanes = false
let pending: EventChannels['session:data'][] | null = []
const earlyUpdates = new Map<string, Partial<SessionInfo>>()
const removed = new Set<string>()

// The grid renders only the maximized pane. Keep it aligned with the target of pane commands.
function revealPane(id: string): void {
  const ui = useUi.getState()
  if (ui.maximizedId && ui.maximizedId !== id) ui.toggleMaximize(id)
}

function sendLayout(): void {
  const { layoutId, layoutPinned } = useUi.getState()
  if (returnPanes) bridge.send('panes:layout', { id: layoutId, pinned: layoutPinned })
}

/**
 * Decides whether closing this pane needs a question, and what the question says.
 * This is the one place that decides for every way to close a pane.
 *
 * For a shell pane the foreground process of the terminal says what runs in front, also when the
 * last line looks like a prompt: python and node have one too. Only the shell itself in front
 * means nothing is lost. Unknown means ask.
 */
export async function shouldAskBeforeClose(
  session: SessionInfo,
  confirmPref: boolean
): Promise<{ ask: boolean; message: string }> {
  const { state } = session.status

  // Text typed but not sent, or a prompt still waiting for its undo point.
  if (session.draft === true || session.saving === true) {
    return { ask: true, message: 'Close this pane? Text you typed has not been sent.' }
  }

  if (state === 'working' || state === 'waiting') {
    const what = session.agent === 'shell' ? 'The command in it' : 'The agent'
    return { ask: true, message: `Close this pane? ${what} stops running.` }
  }

  if (state === 'done' || state === 'failed') {
    return { ask: confirmPref, message: 'Close this pane?' }
  }

  if (session.agent === 'shell') {
    const front = await bridge.invoke('session:foreground', session.id).catch(() => null)
    if (!front) {
      // Unknown means ask.
      return { ask: true, message: 'Close this pane? Something may still be running.' }
    }
    if (front.isShell) {
      // Only the shell itself in front: nothing is lost. Only the preference asks.
      return { ask: confirmPref, message: 'Close this pane?' }
    }
    return { ask: true, message: `Close this pane? ${front.name} is ${front.paused ? 'paused in it' : 'still running'}.` }
  }

  // Non-shell agent in starting or quiet: never taken for finished.
  if (state === 'starting' || state === 'quiet') {
    return { ask: true, message: 'Close this pane? The agent stops running.' }
  }

  // Non-shell agent at idle: only the preference asks.
  return { ask: confirmPref, message: 'Close this pane?' }
}

/** Panes a close was asked for and not yet decided. */
const closing = new Set<string>()

export const useSessions = create<SessionsState>((set, get) => ({
  sessions: {},
  returned: {},
  returnNotice: null,
  returnAttempt: 0,
  order: [],
  focusedId: null,
  agents: [],
  workspace: null,
  error: null,
  ready: false,
  confirmClosePane: false,

  init: async () => {
    if (!subscribed) {
      subscribed = true
      // Only Codex does not say when a click opened another chat.
      setKeepsFirstClick((id) => returnPanes && get().sessions[id]?.agent === 'codex')
      void useAccounts.getState().load()
      // Cache the close confirmation preference and track changes.
      void bridge
        .invoke('prefs:get')
        .then((prefs) => set({ confirmClosePane: prefs.confirmClosePane }))
        .catch(() => undefined)
      bridge.on('prefs:changed', (prefs) => {
        set({ confirmClosePane: prefs.confirmClosePane })
        const before = returnPanes
        returnPanes = prefs.returnPanes === true
        if (!before) sendLayout()
      })
      useUi.subscribe((ui, before) => {
        if (ui.layoutId !== before.layoutId || ui.layoutPinned !== before.layoutPinned) sendLayout()
      })
      // The main process keeps the order of all panes, so that one that is started again stays in its place.
      bridge.on('panes:changed', ({ panes, order, layout, notice, attempt }) => {
        const ui = useUi.getState()
        const attemptBefore = get().returnAttempt
        // Try again is the one time the main process brings a layout back. A pinned one here is the person's choice and wins.
        if (layout && attempt > attemptBefore && !ui.layoutPinned && (ui.layoutId !== layout.id || ui.layoutPinned !== layout.pinned)) {
          ui.setLayout(layout.id, layout.pinned)
          if (getLayout(layout.id).sidebarPreview) ui.restoreSidebarTab('preview')
        }
        const { maximizedId } = useUi.getState()
        if (maximizedId && !order.includes(maximizedId)) useUi.setState({ maximizedId: null })
        set((s) => ({
          returned: Object.fromEntries(panes.map((pane) => [pane.id, pane])),
          returnNotice: notice,
          returnAttempt: attempt,
          order,
          focusedId: s.focusedId && order.includes(s.focusedId) ? s.focusedId : (order[order.length - 1] ?? null)
        }))
      })
      // Hold live output until every pane has its history, including panes created during reload.
      bridge.on('session:data', (batch) => {
        if (pending) pending.push(batch)
        else writeToTerminal(batch.id, batch)
      })
      bridge.on('session:created', (info) => {
        ensureTerminal(info.id)
        revealPane(info.id)
        set((s) => ({
          sessions: { ...s.sessions, [info.id]: info },
          order: s.order.includes(info.id) ? s.order : [...s.order, info.id],
          focusedId: info.id
        }))
      })
      const update = ({ id, ...patch }: EventChannels['session:status' | 'session:draft' | 'session:saving' | 'session:notice' | 'session:exit' | 'session:limit']): void => {
        const { sessions } = get()
        const info = sessions[id]
        if (info) set({ sessions: { ...sessions, [id]: { ...info, ...patch } } })
        else if (pending && !removed.has(id)) earlyUpdates.set(id, { ...earlyUpdates.get(id), ...patch })
      }
      bridge.on('session:status', update)
      bridge.on('session:draft', update)
      bridge.on('session:saving', update)
      bridge.on('session:notice', update)
      bridge.on('session:exit', update)
      bridge.on('session:limit', update)
      bridge.on('session:removed', ({ id }) => {
        // Held output would bring the terminal of a closed pane back.
        pending = pending?.filter((batch) => batch.id !== id) ?? null
        removed.add(id)
        disposeTerminal(id)
        if (useUi.getState().maximizedId === id) useUi.setState({ maximizedId: null })
        set((s) => {
          const sessions = { ...s.sessions }
          delete sessions[id]
          const order = s.order.filter((o) => o !== id)
          return { sessions, order, focusedId: s.focusedId === id ? (order[order.length - 1] ?? null) : s.focusedId }
        })
      })
      bridge.on('workspace:changed', (workspace) => set({ workspace }))
      // A clicked notification asks us to show that pane.
      bridge.on('session:focus', ({ id }) => {
        if (removed.has(id)) return
        useUi.getState().setMode('code')
        get().focus(id)
      })
    }
    try {
      const [agents, workspace, existing, back] = await Promise.all([
        bridge.invoke('agents:list'),
        bridge.invoke('workspace:get'),
        bridge.invoke('session:list'),
        bridge
          .invoke('prefs:get')
          .then((prefs) => {
            returnPanes = prefs.returnPanes === true
            return returnPanes ? bridge.invoke('panes:returned') : null
          })
          .catch(() => null)
      ])
      if (back?.layout) {
        useUi.getState().setLayout(back.layout.id, back.layout.pinned)
        if (getLayout(back.layout.id).sidebarPreview) useUi.getState().restoreSidebarTab('preview')
      }
      registerAgentDefinitions(agents)
      // Panes can come and go while the list is on its way, and what the events say is newer.
      set((s) => {
        const listed = existing.filter((info) => !removed.has(info.id))
        const order = [...new Set([...(back?.order ?? []), ...listed.map((info) => info.id), ...s.order])]
        return {
          agents,
          workspace,
          returned: Object.fromEntries((back?.panes ?? []).map((pane) => [pane.id, pane])),
          returnNotice: back?.notice ?? null,
          returnAttempt: back?.attempt ?? 0,
          sessions: { ...Object.fromEntries(listed.map((info) => [info.id, { ...info, ...earlyUpdates.get(info.id) }])), ...s.sessions },
          order,
          focusedId: s.focusedId ?? order[order.length - 1] ?? null
        }
      })
      // After a window reload, replay what each live session already printed.
      for (const { id } of existing) {
        const snapshot = await bridge.invoke('session:snapshot', id)
        if (!removed.has(id)) writeToTerminal(id, snapshot)
      }
      set({ ready: true })
    } finally {
      // Also when a request failed, or no pane would show output again.
      const held = pending ?? []
      pending = null
      earlyUpdates.clear()
      for (const batch of held) writeToTerminal(batch.id, batch)
    }
  },

  createSession: async (agent, cwd, isolate, fromPane) => {
    const { cols, rows } = terminalSize(get().focusedId ?? '')
    try {
      return await bridge.invoke('session:create', { agent, cols, rows, cwd, ...(fromPane ? { fromPane } : {}), ...(isolate ? { isolate } : {}) })
    } catch (err) {
      set({ error: err instanceof Error ? err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(err) })
      return null
    }
  },

  removeSession: async (id, opts) => {
    if (opts?.force) return bridge.invoke('session:remove', id)
    // The same pane is already being asked about.
    if (closing.has(id)) return
    closing.add(id)
    try {
      let answered = ''
      for (;;) {
        const session = get().sessions[id]
        if (!session && !get().returned[id]) break
        // Nothing runs in a pane from before a restart, so only the preference asks.
        const { ask, message } = session ? await shouldAskBeforeClose(session, get().confirmClosePane) : { ask: get().confirmClosePane, message: 'Close this pane?' }
        // A yes counts for what the question said. If the pane has more to lose by now, ask about that.
        if (!ask || message === answered) break
        // Only one question at a time: a new one answers the old one with no.
        useUi.getState().closeConfirm?.resolve(false)
        const confirmed = await new Promise<boolean>((resolve) => {
          useUi.getState().setCloseConfirm({ sessionId: id, message, confirmLabel: 'Close pane', resolve })
        })
        if (!confirmed) return
        answered = message
      }
      await bridge.invoke('session:remove', id)
    } finally {
      closing.delete(id)
    }
  },

  restartSession: async (id) => {
    try {
      await bridge.invoke('session:restart', id)
      disposeTerminal(id)
    } catch (err) {
      set({ error: err instanceof Error ? err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(err) })
    }
  },

  startReturned: async (id) => {
    const pane = get().returned[id]
    if (!pane) return
    const { cols, rows } = terminalSize(id)
    await bridge.invoke('panes:start', id, pane.kind, cols, rows)
  },

  pickFolder: async () => {
    try {
      return await bridge.invoke('folder:pick')
    } catch {
      return null
    }
  },

  focus: (id) => {
    if (id) revealPane(id)
    set({ focusedId: id })
  },

  pickWorkspace: async () => {
    const ws = await bridge.invoke('workspace:pick')
    if (ws) set({ workspace: ws })
  },

  setWorkspace: async (root) => {
    set({ workspace: await bridge.invoke('workspace:set', root) })
  },

  dismissError: () => set({ error: null })
}))
