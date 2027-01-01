import { afterEach, describe, expect, it, vi } from 'vitest'
import { Notifier } from './notifier'
import type { SessionInfo, SessionStatus } from '../shared/types'

function clock(start = 1_000_000) {
  let t = start
  return { now: () => t, advance: (ms: number) => (t += ms) }
}

function makeSession(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id: 's1',
    agent: 'claude',
    title: 'Claude',
    cwd: '/home/user/my-project',
    command: 'claude',
    args: [],
    createdAt: 1_000_000,
    pid: 123,
    status: { state: 'starting', since: 1_000_000, reason: 'launched', source: 'process' },
    exitCode: null,
    signals: 'hooks',
    worktree: null,
    branch: null,
    limit: null,
    transcriptPath: null,
    account: null,
    ...overrides
  }
}

function makeDeps(
  session: SessionInfo,
  opts: { notifications?: boolean; windowFocused?: boolean; now?: () => number } = {}
) {
  return {
    prefs: () => ({ notifications: opts.notifications ?? true }),
    session: (id: string) => (id === session.id ? session : undefined),
    windowFocused: () => opts.windowFocused ?? false,
    focusSession: vi.fn(),
    now: opts.now ?? Date.now
  }
}

describe('Notifier', () => {
  it('waiting notifies once with correct title and body', () => {
    const c = clock()
    const session = makeSession()
    const deps = makeDeps(session, { now: c.now })
    const factory = vi.fn((opts) => ({ show: vi.fn(), onclick: opts.onClick }))
    const notifier = new Notifier(deps, factory)

    const status: SessionStatus = { state: 'waiting', since: c.now(), reason: 'needs approval', source: 'hook' }
    notifier.onStatus('s1', status, null)

    expect(factory).toHaveBeenCalledTimes(1)
    expect(factory).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Claude Code needs you',
        body: 'needs approval'
      })
    )
  })

  it('repeated waiting within 10 seconds does not notify again', () => {
    const c = clock()
    const session = makeSession()
    const deps = makeDeps(session, { now: c.now })
    const factory = vi.fn((opts) => ({ show: vi.fn(), onclick: opts.onClick }))
    const notifier = new Notifier(deps, factory)

    const status: SessionStatus = { state: 'waiting', since: c.now(), reason: 'needs approval', source: 'hook' }
    notifier.onStatus('s1', status, null)
    c.advance(5000)
    notifier.onStatus('s1', { ...status, since: c.now() }, status)

    expect(factory).toHaveBeenCalledTimes(1)
  })

  it('waiting notifies again after 10 seconds', () => {
    const c = clock()
    const session = makeSession()
    const deps = makeDeps(session, { now: c.now })
    const factory = vi.fn((opts) => ({ show: vi.fn(), onclick: opts.onClick }))
    const notifier = new Notifier(deps, factory)

    const status: SessionStatus = { state: 'waiting', since: c.now(), reason: 'needs approval', source: 'hook' }
    notifier.onStatus('s1', status, null)
    c.advance(11_000)
    notifier.onStatus('s1', { ...status, since: c.now() }, status)

    expect(factory).toHaveBeenCalledTimes(2)
  })

  it('short working turn does not notify on idle', () => {
    const c = clock()
    const session = makeSession()
    const deps = makeDeps(session, { now: c.now })
    const factory = vi.fn((opts) => ({ show: vi.fn(), onclick: opts.onClick }))
    const notifier = new Notifier(deps, factory)

    // working for 15 seconds
    notifier.onStatus('s1', { state: 'working', since: c.now(), reason: 'working', source: 'output' }, null)
    c.advance(15_000)
    // idle
    notifier.onStatus('s1', { state: 'idle', since: c.now(), reason: 'turn finished', source: 'hook' }, { state: 'working', since: c.now() - 15_000, reason: 'working', source: 'output' })

    expect(factory).not.toHaveBeenCalled()
  })

  it('25 second working turn notifies on idle', () => {
    const c = clock()
    const session = makeSession()
    const deps = makeDeps(session, { now: c.now })
    const factory = vi.fn((opts) => ({ show: vi.fn(), onclick: opts.onClick }))
    const notifier = new Notifier(deps, factory)

    // working for 25 seconds
    notifier.onStatus('s1', { state: 'working', since: c.now(), reason: 'working', source: 'output' }, null)
    c.advance(25_000)
    // idle
    notifier.onStatus('s1', { state: 'idle', since: c.now(), reason: 'turn finished', source: 'hook' }, { state: 'working', since: c.now() - 25_000, reason: 'working', source: 'output' })

    expect(factory).toHaveBeenCalledTimes(1)
    expect(factory).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Claude Code is ready',
        body: 'Finished its turn in my-project.'
      })
    )
  })

  it.each([
    { duration: 25_000, focused: false, expected: 1 },
    { duration: 15_000, focused: false, expected: 0 },
    { duration: 25_000, focused: true, expected: 0 }
  ])('tracks a turn started in front (duration=$duration, focused at end=$focused)', ({ duration, focused, expected }) => {
    const c = clock()
    const opts = { now: c.now, windowFocused: true }
    const factory = vi.fn((opts) => ({ show: vi.fn(), onclick: opts.onClick }))
    const notifier = new Notifier(makeDeps(makeSession(), opts), factory)
    const working: SessionStatus = { state: 'working', since: c.now(), reason: 'working', source: 'output' }

    notifier.onStatus('s1', working, null)
    expect(factory).not.toHaveBeenCalled()
    c.advance(duration)
    opts.windowFocused = focused
    notifier.onStatus('s1', { state: 'idle', since: c.now(), reason: 'turn finished', source: 'hook' }, working)

    expect(factory).toHaveBeenCalledTimes(expected)
    if (expected) expect(factory).toHaveBeenCalledWith(expect.objectContaining({ title: 'Claude Code is ready' }))
  })

  it('focused window suppresses notification', () => {
    const c = clock()
    const session = makeSession()
    const deps = makeDeps(session, { windowFocused: true, now: c.now })
    const factory = vi.fn((opts) => ({ show: vi.fn(), onclick: opts.onClick }))
    const notifier = new Notifier(deps, factory)

    const status: SessionStatus = { state: 'waiting', since: c.now(), reason: 'needs approval', source: 'hook' }
    notifier.onStatus('s1', status, null)

    expect(factory).not.toHaveBeenCalled()
  })

  it('disabled notifications pref suppresses notification', () => {
    const c = clock()
    const session = makeSession()
    const deps = makeDeps(session, { notifications: false, now: c.now })
    const factory = vi.fn((opts) => ({ show: vi.fn(), onclick: opts.onClick }))
    const notifier = new Notifier(deps, factory)

    const status: SessionStatus = { state: 'waiting', since: c.now(), reason: 'needs approval', source: 'hook' }
    notifier.onStatus('s1', status, null)

    expect(factory).not.toHaveBeenCalled()
  })

  it('failed state notifies with correct title and body', () => {
    const c = clock()
    const session = makeSession()
    const deps = makeDeps(session, { now: c.now })
    const factory = vi.fn((opts) => ({ show: vi.fn(), onclick: opts.onClick }))
    const notifier = new Notifier(deps, factory)

    const status: SessionStatus = { state: 'failed', since: c.now(), reason: 'exited with code 1', source: 'process' }
    notifier.onStatus('s1', status, { state: 'working', since: c.now() - 1000, reason: 'working', source: 'output' })

    expect(factory).toHaveBeenCalledTimes(1)
    expect(factory).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Claude Code stopped',
        body: 'exited with code 1'
      })
    )
  })

  it('clicking notification calls focusSession', () => {
    const c = clock()
    const session = makeSession()
    const deps = makeDeps(session, { now: c.now })
    const showFn = vi.fn()
    const factory = vi.fn((opts) => ({ show: showFn, onclick: opts.onClick }))
    const notifier = new Notifier(deps, factory)

    const status: SessionStatus = { state: 'waiting', since: c.now(), reason: 'needs approval', source: 'hook' }
    notifier.onStatus('s1', status, null)

    // Get the onclick handler from the factory call
    const calls = factory.mock.calls
    expect(calls.length).toBeGreaterThan(0)
    const clickHandler = calls[0]![0].onClick
    clickHandler()

    expect(deps.focusSession).toHaveBeenCalledWith('s1')
  })

  it('uses agent name from AGENTS for different agent kinds', () => {
    const c = clock()
    const session = makeSession({ agent: 'codex' })
    const deps = makeDeps(session, { now: c.now })
    const factory = vi.fn((opts) => ({ show: vi.fn(), onclick: opts.onClick }))
    const notifier = new Notifier(deps, factory)

    const status: SessionStatus = { state: 'waiting', since: c.now(), reason: 'needs approval', source: 'hook' }
    notifier.onStatus('s1', status, null)

    expect(factory).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Codex needs you',
        body: 'needs approval'
      })
    )
  })

  it('does not notify for other state transitions', () => {
    const c = clock()
    const session = makeSession()
    const deps = makeDeps(session, { now: c.now })
    const factory = vi.fn((opts) => ({ show: vi.fn(), onclick: opts.onClick }))
    const notifier = new Notifier(deps, factory)

    // starting -> working
    notifier.onStatus('s1', { state: 'working', since: c.now(), reason: 'working', source: 'output' }, { state: 'starting', since: c.now(), reason: 'launched', source: 'process' })
    // working -> quiet
    c.advance(10_000)
    notifier.onStatus('s1', { state: 'quiet', since: c.now(), reason: 'no output for 10 s', source: 'timer' }, { state: 'working', since: c.now() - 10_000, reason: 'working', source: 'output' })
    // quiet -> working
    notifier.onStatus('s1', { state: 'working', since: c.now(), reason: 'printing output', source: 'output' }, { state: 'quiet', since: c.now() - 1000, reason: 'no output for 10 s', source: 'timer' })
    // idle -> starting (restart)
    notifier.onStatus('s1', { state: 'starting', since: c.now(), reason: 'launched', source: 'process' }, { state: 'idle', since: c.now() - 1000, reason: 'turn finished', source: 'hook' })

    expect(factory).not.toHaveBeenCalled()
  })
})

describe('a question soon after another notice of the same pane', () => {
  const WORKING: SessionStatus = { state: 'working', since: 0, reason: 'answered', source: 'input' }
  const ASKS: SessionStatus = { state: 'waiting', since: 0, reason: 'asks to write a file', source: 'output' }

  function setup() {
    vi.useFakeTimers({ now: 1_000_000 })
    const session = makeSession()
    const view = { focused: false, notifications: true }
    const shown: string[] = []
    const notifier = new Notifier(
      { ...makeDeps(session), prefs: () => ({ notifications: view.notifications }), windowFocused: () => view.focused },
      (o) => ({ show: () => shown.push(o.body), onclick: null })
    )
    let last: SessionStatus | null = null
    const to = (status: SessionStatus): void => {
      session.status = status
      notifier.onStatus('s1', status, last)
      last = status
    }
    // A first question, answered after 2 s, and the next one 1 s later.
    to({ ...ASKS, reason: 'first' })
    vi.advanceTimersByTime(2000)
    to(WORKING)
    vi.advanceTimersByTime(1000)
    to(ASKS)
    expect(shown).toEqual(['first'])
    return { shown, to, view }
  }

  afterEach(() => {
    vi.useRealTimers()
  })

  it('is told ten seconds after that notice, once', () => {
    const { shown } = setup()
    vi.advanceTimersByTime(6900)
    expect(shown).toEqual(['first'])
    vi.advanceTimersByTime(200)
    expect(shown).toEqual(['first', 'asks to write a file'])
    vi.advanceTimersByTime(60_000)
    expect(shown).toHaveLength(2)
  })

  it('is not told when it was answered by then', () => {
    const { shown, to } = setup()
    vi.advanceTimersByTime(3000)
    to(WORKING)
    vi.advanceTimersByTime(60_000)
    expect(shown).toEqual(['first'])
  })

  it.each(['focused', 'notifications'] as const)('is not told when the person sees it by then or wants no notices (%s)', (key) => {
    const { shown, view } = setup()
    view[key] = key === 'focused'
    vi.advanceTimersByTime(60_000)
    expect(shown).toEqual(['first'])
  })

  it('counts the ten seconds from the late notice on', () => {
    const { shown, to } = setup()
    vi.advanceTimersByTime(7000)
    expect(shown).toHaveLength(2)
    to(WORKING)
    vi.advanceTimersByTime(1000)
    to({ ...ASKS, reason: 'third' })
    vi.advanceTimersByTime(8900)
    expect(shown).toHaveLength(2)
    vi.advanceTimersByTime(200)
    expect(shown.at(-1)).toBe('third')
  })
})
