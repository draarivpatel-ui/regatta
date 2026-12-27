import type { EventChannels } from '@shared/ipc'
import { create } from 'zustand'
import type { AgentKind, DetectedAgent, SessionInfo, WorkspaceInfo } from '@shared/types'
import { bridge } from '../lib/bridge'
import { useAccounts } from './accounts'
import { useUi } from './ui'
import { disposeTerminal, ensureTerminal, terminalSize, writeToTerminal } from '../terminal/registry'

interface SessionsState {
  sessions: Record<string, SessionInfo>
  order: string[]
  focusedId: string | null
  agents: DetectedAgent[]
  workspace: WorkspaceInfo | null
  error: string | null
  ready: boolean
  init: () => Promise<void>
  createSession: (agent: AgentKind, cwd?: string) => Promise<SessionInfo | null>
  removeSession: (id: string) => Promise<void>
  restartSession: (id: string) => Promise<void>
  focus: (id: string | null) => void
  pickWorkspace: () => Promise<void>
  setWorkspace: (root: string) => Promise<void>
  dismissError: () => void
}

let subscribed = false
let pending: EventChannels['session:data'][] | null = []
const earlyUpdates = new Map<string, Partial<SessionInfo>>()
const removed = new Set<string>()

// The grid renders only the maximized pane. Keep it aligned with the target of pane commands.
function revealPane(id: string): void {
  const ui = useUi.getState()
  if (ui.maximizedId && ui.maximizedId !== id) ui.toggleMaximize(id)
}

export const useSessions = create<SessionsState>((set, get) => ({
  sessions: {},
  order: [],
  focusedId: null,
  agents: [],
  workspace: null,
  error: null,
  ready: false,

  init: async () => {
    if (!subscribed) {
      subscribed = true
      void useAccounts.getState().load()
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
      const update = ({ id, ...patch }: EventChannels['session:status' | 'session:draft' | 'session:exit' | 'session:limit']): void => {
        const { sessions } = get()
        const info = sessions[id]
        if (info) set({ sessions: { ...sessions, [id]: { ...info, ...patch } } })
        else if (pending && !removed.has(id)) earlyUpdates.set(id, { ...earlyUpdates.get(id), ...patch })
      }
      bridge.on('session:status', update)
      bridge.on('session:draft', update)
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
      const [agents, workspace, existing] = await Promise.all([
        bridge.invoke('agents:list'),
        bridge.invoke('workspace:get'),
        bridge.invoke('session:list')
      ])
      // Panes can come and go while the list is on its way, and what the events say is newer.
      set((s) => {
        const listed = existing.filter((info) => !removed.has(info.id))
        const order = [...new Set([...listed.map((info) => info.id), ...s.order])]
        return {
          agents,
          workspace,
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

  createSession: async (agent, cwd) => {
    const { cols, rows } = terminalSize(get().focusedId ?? '')
    try {
      return await bridge.invoke('session:create', { agent, cols, rows, cwd })
    } catch (err) {
      set({ error: err instanceof Error ? err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(err) })
      return null
    }
  },

  removeSession: async (id) => {
    await bridge.invoke('session:remove', id)
  },

  restartSession: async (id) => {
    disposeTerminal(id)
    await bridge.invoke('session:restart', id)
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
