// Panes from before a restart in the window: they have a place, can be focused, maximized and closed, and are no sessions.

import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Prefs, ReturnedPane, ReturnedPanes, SessionInfo } from '@shared/types'

vi.mock('@xterm/xterm', () => ({ Terminal: class { loadAddon() {} onData() {} dispose() {} focus() {} write() {} } }))
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class {} }))

const pane = (id: string): ReturnedPane => ({ id, agent: 'claude', cwd: '/work/shop', lastUsed: 5, kind: 'chat', error: null })
const live = (id: string): SessionInfo => ({ id, agent: 'shell', cwd: '/work', status: { state: 'done' } }) as SessionInfo
let state: ReturnedPanes
let prefs: Partial<Prefs>
let sessions: SessionInfo[]
let calls: unknown[][]
const listeners = new Map<string, (payload: never) => void>()
const emit = (channel: string, payload: unknown): void => listeners.get(channel)?.(payload as never)

beforeEach(() => {
  vi.resetModules()
  calls = []
  sessions = []
  prefs = { returnPanes: true, confirmClosePane: false }
  state = { panes: [pane('a'), pane('b'), pane('c')], order: ['a', 'b', 'c'], layout: { id: 'six', pinned: true }, notice: null, attempt: 1 }
  vi.stubGlobal('document', { createElement: () => ({ dataset: {}, remove() {} }) })
  vi.stubGlobal('window', {
    regatta: {
      on: listeners.set.bind(listeners),
      send: (...args: unknown[]) => calls.push(args),
      invoke: async (...args: unknown[]) => {
        if (String(args[0]).startsWith('panes:') || args[0] === 'session:remove') calls.push(args)
        return args[0] === 'prefs:get' ? prefs : args[0] === 'panes:returned' ? state : args[0] === 'session:list' ? sessions : args[0] === 'session:snapshot' ? { data: '', end: 0 } : []
      }
    }
  })
})
afterEach(() => vi.unstubAllGlobals())

async function open() {
  const { useSessions } = await import('./sessions')
  const { useUi } = await import('./ui')
  const { runAppCommand } = await import('../app/shortcuts')
  await useSessions.getState().init()
  return { get: useSessions.getState, ui: useUi, runAppCommand }
}

it('asks and tells nothing about them while the setting is off', async () => {
  prefs = { confirmClosePane: false }
  const { get, ui } = await open()
  ui.getState().setLayout('nine')
  expect(calls).toEqual([])
  expect(get()).toMatchObject({ returned: {}, order: [], returnAttempt: 0 })
  // Turned on now: the layout is known at once.
  emit('prefs:changed', { returnPanes: true })
  expect(calls).toEqual([['panes:layout', { id: 'nine', pinned: true }]])
})

it('opens with their order and layout, and they are no sessions', async () => {
  sessions = [live('b')]
  state.panes.splice(1, 1)
  const { get, ui } = await open()
  expect(get().order).toEqual(['a', 'b', 'c'])
  expect(Object.keys(get().sessions)).toEqual(['b'])
  expect(Object.keys(get().returned)).toEqual(['a', 'c'])
  expect(ui.getState()).toMatchObject({ layoutId: 'six', layoutPinned: true })
})

it('opens also when nobody answers for them', async () => {
  prefs = null as never
  expect((await open()).get()).toMatchObject({ ready: true, returned: {} })
})

it('keeps the place of a pane that is started', async () => {
  const { get } = await open()
  await get().startReturned('b')
  await get().startReturned('nobody')
  expect(calls.filter(([c]) => c === 'panes:start')).toEqual([['panes:start', 'b', 'chat', 100, 30]])
  emit('panes:changed', { ...state, panes: [pane('a'), pane('c')] })
  emit('session:created', live('b'))
  expect(get().order).toEqual(['a', 'b', 'c'])
  expect(Object.keys(get().returned)).toEqual(['a', 'c'])
  expect(get().focusedId).toBe('b')
})

it('goes to the next and the previous one, and maximizes one', async () => {
  const { get, ui, runAppCommand } = await open()
  expect(get().focusedId).toBe('c')
  runAppCommand('next-pane')
  expect(get().focusedId).toBe('a')
  runAppCommand('previous-pane')
  runAppCommand('previous-pane')
  expect(get().focusedId).toBe('b')
  runAppCommand('maximize')
  expect(ui.getState().maximizedId).toBe('b')
  // Closed while it fills the grid: the others show again.
  runAppCommand('close-pane')
  await vi.waitFor(() => expect(calls).toContainEqual(['session:remove', 'b']))
  emit('panes:changed', { ...state, panes: [pane('a'), pane('c')], order: ['a', 'c'] })
  expect(ui.getState().maximizedId).toBe(null)
  expect(get()).toMatchObject({ focusedId: 'c', order: ['a', 'c'] })
})

it('asks before one is closed only when the person wants to be asked', async () => {
  prefs.confirmClosePane = true
  const { get, ui } = await open()
  await vi.waitFor(() => expect(get().confirmClosePane).toBe(true))
  const closing = get().removeSession('a')
  await vi.waitFor(() => expect(ui.getState().closeConfirm?.message).toBe('Close this pane?'))
  ui.getState().closeConfirm!.resolve(false)
  await closing
  expect(calls.some(([c]) => c === 'session:remove')).toBe(false)
})

it('restores Pair with preview with its preview tab visible', async () => {
  state = { ...state, panes: [pane('a'), pane('b')], order: ['a', 'b'], layout: { id: 'pair-preview', pinned: true } }
  const { ui } = await open()
  expect(ui.getState()).toMatchObject({ layoutId: 'pair-preview', layoutPinned: true, sidebarOpen: true, sidebarTab: 'preview' })
})

it('does not replace a sidebar tab the person already chose', async () => {
  state = { ...state, panes: [pane('a'), pane('b')], order: ['a', 'b'], layout: { id: 'pair-preview', pinned: true } }
  const { useUi } = await import('./ui')
  useUi.getState().setSidebarTab('fleet')
  const { ui } = await open()
  expect(ui.getState().sidebarTab).toBe('fleet')
})

it('uses a layout only when Try again brings back a new attempt, never another panes event', async () => {
  state.layout = null
  const { ui } = await open()
  expect(ui.getState()).toMatchObject({ layoutId: 'four', layoutPinned: false })
  emit('panes:changed', { ...state, layout: { id: 'six', pinned: true }, attempt: 1 })
  expect(ui.getState()).toMatchObject({ layoutId: 'four', layoutPinned: false })
  emit('panes:changed', { ...state, layout: { id: 'six', pinned: true }, attempt: 2 })
  expect(ui.getState()).toMatchObject({ layoutId: 'six', layoutPinned: true })

  ui.getState().setLayout('one')
  emit('panes:changed', { ...state, layout: { id: 'nine', pinned: true }, attempt: 3 })
  expect(ui.getState()).toMatchObject({ layoutId: 'one', layoutPinned: true })
})

it('keeps the grid of now when the setting goes off and on in one run', async () => {
  state.layout = { id: 'one', pinned: false }
  const { ui } = await open()
  ui.getState().setLayout('four', false)
  emit('prefs:changed', { confirmClosePane: false, returnPanes: false })
  emit('prefs:changed', { confirmClosePane: false, returnPanes: true })
  emit('panes:changed', { ...state, layout: { id: 'one', pinned: false }, attempt: 1 })
  expect(ui.getState()).toMatchObject({ layoutId: 'four', layoutPinned: false })
})

it('does not open a sidebar again that the person closed without choosing a tab', async () => {
  state.layout = null
  const { ui } = await open()
  ui.getState().setSidebarOpen(false)
  emit('panes:changed', { ...state, layout: { id: 'pair-preview', pinned: true }, attempt: 2 })
  expect(ui.getState()).toMatchObject({ sidebarOpen: false, sidebarTab: 'preview' })
})
