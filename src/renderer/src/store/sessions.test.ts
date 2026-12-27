import { expect, it, vi } from 'vitest'
import type { EventChannels } from '@shared/ipc'
import type { SessionInfo } from '@shared/types'
import { AGENTS } from '@shared/agents'
import { SessionManager } from '../../../main/sessions'

let print: (data: string) => void
vi.mock('@lydell/node-pty', () => ({
  spawn: () => ({
    pid: 123,
    onData: (fn: typeof print) => { print = fn },
    onExit() {},
    kill() {}
  })
}))

const output: string[] = []
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    loadAddon() {}
    onData() {}
    dispose() {}
    write(data: string) { output.push(data) }
  }
}))
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class {} }))

it('replays output once when live batches straddle the window snapshot', async () => {
  vi.useFakeTimers()
  const listeners = new Map<string, (payload: EventChannels[keyof EventChannels]) => void>()
  const manager = new SessionManager({
    env: () => ({}),
    agents: () => [{ ...AGENTS.shell, installed: true, path: '/bin/sh', version: null }],
    hooks: {} as never,
    workspaceRoot: () => '/tmp',
    emit: (channel, payload) => listeners.get(channel)?.(payload),
    quietAfterSec: () => 60,
    createWorktree: async () => { throw new Error('unused') }
  })
  try {
    const { id } = await manager.create({ agent: 'shell', cols: 80, rows: 24 })
    print('history ')
    vi.advanceTimersByTime(10)
    vi.stubGlobal('document', { createElement: () => ({ dataset: {}, remove() {} }) })
    vi.stubGlobal('window', { regatta: {
      on: listeners.set.bind(listeners),
      invoke: async (channel: string) => {
        if (channel === 'session:list') {
          print('live ')
          vi.advanceTimersByTime(10)
          print('pending ')
          return manager.list()
        }
        if (channel === 'session:snapshot') {
          const snapshot = manager.snapshot(id)
          print('next ')
          vi.advanceTimersByTime(10)
          return snapshot
        }
        return []
      }
    } })
    const { useSessions } = await import('./sessions')
    await useSessions.getState().init()
    print('next ')
    vi.advanceTimersByTime(10)
    expect(output.join('')).toBe('history live pending next next ')
  } finally {
    manager.disposeAll()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  }
})

it('loads saved accounts at startup without opening Settings', async () => {
  vi.resetModules()
  const account = { id: 'work', cli: 'claude', name: 'Work' }
  vi.stubGlobal('window', { regatta: {
    on: vi.fn(),
    invoke: async (channel: string) => channel === 'accounts:list' ? [account] : []
  } })
  try {
    const { useSessions } = await import('./sessions')
    const { useAccounts } = await import('./accounts')
    await useSessions.getState().init()
    expect(useAccounts.getState().accounts).toEqual([account])
  } finally {
    vi.unstubAllGlobals()
  }
})

it('keeps panes that open or close while the window loads', async () => {
  vi.resetModules()
  output.length = 0
  const listeners = new Map<string, (payload: never) => void>()
  const emit = (channel: string, payload: unknown): void => listeners.get(channel)?.(payload as never)
  const pane = (id: string): SessionInfo => ({ id }) as SessionInfo
  vi.stubGlobal('document', { createElement: () => ({ dataset: {}, remove() {} }) })
  vi.stubGlobal('window', { regatta: {
    on: listeners.set.bind(listeners),
    invoke: async (channel: string, id: string) => {
      if (channel === 'session:list') {
        // Closed after the list was made, but told before the list arrives.
        queueMicrotask(() => emit('session:removed', { id: 'early' }))
        queueMicrotask(() => {
          emit('session:status', { id: 'kept', status: { state: 'working' } })
          emit('session:status', { id: 'kept', status: { state: 'failed' } })
          emit('session:exit', { id: 'kept', exitCode: 1 })
          emit('session:limit', { id: 'kept', limit: null })
          emit('session:draft', { id: 'kept', draft: true })
        })
        return [pane('kept'), pane('early'), pane('late')]
      }
      if (channel === 'session:snapshot') {
        if (id === 'kept') {
          emit('session:created', pane('new'))
          emit('session:data', { id: 'new', data: 'new ', end: 4 })
          emit('session:removed', { id: 'late' })
        }
        return { data: `${id} `, end: id.length + 1 }
      }
      return []
    }
  } })
  try {
    const { useSessions } = await import('./sessions')
    await useSessions.getState().init()
    const { order, sessions, focusedId, ready } = useSessions.getState()
    expect({ order, ids: Object.keys(sessions), focusedId, ready }).toEqual({ order: ['kept', 'new'], ids: ['kept', 'new'], focusedId: 'new', ready: true })
    expect(output).toEqual(['kept ', 'new '])
    expect(sessions.kept).toMatchObject({ status: { state: 'failed' }, exitCode: 1, limit: null, draft: true })
  } finally {
    vi.unstubAllGlobals()
  }
})

it('keeps the maximized terminal in step with focus and restores the grid on close', async () => {
  vi.resetModules()
  const listeners = new Map<string, (payload: never) => void>()
  vi.stubGlobal('window', { regatta: {
    on: listeners.set.bind(listeners),
    invoke: async (channel: string) => {
      if (channel === 'session:list') return [{ id: 'one' }, { id: 'two' }]
      if (channel === 'session:snapshot') return { data: '', end: 0 }
      return []
    }
  } })
  vi.stubGlobal('document', { createElement: () => ({ dataset: {}, remove() {} }) })
  try {
    const { useSessions } = await import('./sessions')
    const { useUi } = await import('./ui')
    await useSessions.getState().init()
    useUi.getState().setLayout('four')
    useUi.getState().toggleMaximize('two')
    useSessions.getState().focus('one')
    expect(useUi.getState().maximizedId).toBe('one')
    listeners.get('session:focus')!({ id: 'two' } as never)
    expect(useUi.getState().maximizedId).toBe('two')
    listeners.get('session:removed')!({ id: 'two' } as never)
    expect(useUi.getState().maximizedId).toBeNull()
    expect(useSessions.getState().focusedId).toBe('one')
  } finally {
    vi.unstubAllGlobals()
  }
})
