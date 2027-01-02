import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, expect, it, vi } from 'vitest'
import { bridge } from '../../lib/bridge'
import { NewPaneMenu } from './Toolbar'

// Keep state across renders while the lookup or the start is pending.
let state: unknown[] = []
let slot = 0
let refs: { current: unknown }[] = []
let effects: (() => void)[] = []
vi.mock('react', async (original) => ({
  ...await original<typeof import('react')>(),
  useState: (first: unknown) => {
    const at = slot++
    if (!(at in state)) state[at] = first
    return [state[at], (next: unknown) => { state[at] = typeof next === 'function' ? next(state[at]) : next }]
  },
  useEffect: (run: () => void) => { effects.push(run) },
  useRef: (first: unknown) => {
    const ref = { current: first }
    refs.push(ref)
    return ref
  }
}))

const menu = vi.hoisted(() => ({
  workspace: { root: '/shown', recent: [] },
  sessions: {},
  agents: [{ kind: 'shell', name: 'Terminal', installed: true, version: null as string | null }],
  createSession: vi.fn(),
  close: vi.fn(),
  open: true,
  start: () => {},
  pick: () => {}
}))
vi.mock('../../store/sessions', () => ({ useSessions: (select: (s: typeof menu) => unknown) => select(menu) }))
vi.mock('../../store/ui', () => ({ useUi: vi.fn() }))
vi.mock('../../dictation/controller', () => ({ toggleDictation: vi.fn() }))
vi.mock('../../lib/bridge', () => ({ bridge: { invoke: vi.fn(() => Promise.resolve(true)) } }))
vi.mock('../../components/marks', () => ({ AgentBadge: () => null }))

const menuElementRef = (): { current: unknown } => refs.length > 1 ? refs[0]! : { current: null }

vi.mock('../../components/ui', () => ({
  Popover: ({ children }: { children: (close: () => void) => ReactNode }) => (menu.open ? children(menu.close) : null),
  MenuLabel: ({ children }: { children: ReactNode }) => children,
  MenuDivider: () => null,
  MenuItem: ({ label, hint, onClick, testId }: { testId?: string; label: ReactNode; hint?: ReactNode; onClick?: () => void }) => {
    if (label === 'Terminal' && onClick) menu.start = onClick
    if (testId === 'pane-project-choice' && onClick) menu.pick = onClick
    return createElement('button', { type: 'button', onClick }, label, hint)
  }
}))

beforeEach(() => {
  state = []
  slot = 0
  refs = []
  effects = []
  menu.close.mockClear()
  menu.open = true
  menu.workspace.root = '/shown'
  menu.sessions = {}
  menu.createSession.mockReset()
})

it('starts in the displayed project even when another disk returns before the press', () => {
  expect(renderToStaticMarkup(createElement(NewPaneMenu))).toContain('Start an agent in shown')
  menu.workspace.root = '/returned'
  menu.start()
  expect(menu.createSession).toHaveBeenCalledWith('shell', '/shown', false, undefined)
})

it('starts nothing until the pane lookup finishes or a row is picked', () => {
  menu.workspace.root = '/open/site'
  menu.sessions = {
    one: { project: '/work/client-one/shop', cwd: '/work/client-one/shop' },
    two: { project: '/work/client-two/shop', cwd: '/work/client-two/shop' }
  }
  const plus = createElement(NewPaneMenu, { compact: true, pane: { id: 'two', cwd: '/lane', project: '/work/client-two/shop' } })
  const markup = renderToStaticMarkup(plus)
  expect(markup).toContain('Looking for this pane&#x27;s project…')
  expect(markup).not.toContain('chosen')
  expect(markup).toContain('client-one/shop')
  expect(markup).toContain('client-two/shop')
  menu.start()
  expect(menu.createSession).not.toHaveBeenCalled()
  menu.pick()
  slot = 0
  expect(renderToStaticMarkup(plus)).toContain('Start an agent in client-one/shop')
  menu.start()
  expect(menu.createSession).toHaveBeenCalledWith('shell', '/work/client-one/shop', false, undefined)
})

it.each(['confirmed', 'failed', 'timed out'])('uses the row shown after a %s project lookup', async (answer) => {
  vi.useFakeTimers()
  try {
    const pane = { id: 'one', cwd: '/lane', project: '/other' }
    const plus = createElement(NewPaneMenu, { pane })
    const project = { id: pane.id, project: pane.project, folder: 'folder-id', repository: 'other-repo' }
    const lookup = vi.mocked(bridge.invoke)
    if (answer === 'failed') lookup.mockRejectedValueOnce(new Error('offline'))
    else if (answer === 'timed out') lookup.mockReturnValueOnce(new Promise(() => {}))
    else lookup.mockResolvedValueOnce(project)
    renderToStaticMarkup(plus)
    for (const run of effects) run()
    await vi.advanceTimersByTimeAsync(15_000)
    slot = 0
    const markup = renderToStaticMarkup(plus)
    const confirmed = answer === 'confirmed'
    expect(markup).toContain(confirmed ? 'Start an agent in other' : 'Start an agent in shown')
    expect(markup).toContain('chosen')
    menu.start()
    expect(menu.createSession).toHaveBeenCalledWith('shell', confirmed ? '/other' : '/shown', false, confirmed ? project : undefined)
  } finally {
    vi.useRealTimers()
  }
})

it('shows Starting… and ignores another press until a refused start finishes', async () => {
  let finish!: () => void
  menu.createSession.mockReturnValueOnce(new Promise<void>((resolve) => { finish = resolve }))
  const toolbar = createElement(NewPaneMenu)
  renderToStaticMarkup(toolbar)
  const starting = menu.start()
  menu.start()
  slot = 0
  expect(renderToStaticMarkup(toolbar)).toContain('Starting…')
  menu.start()
  expect(menu.createSession).toHaveBeenCalledTimes(1)
  finish()
  await starting
  slot = 0
  expect(renderToStaticMarkup(toolbar)).not.toContain('Starting…')
  menu.start()
  expect(menu.createSession).toHaveBeenCalledTimes(2)
})

it('closes the menu that started a successful start', async () => {
  let finish!: (started: boolean) => void
  menu.createSession.mockReturnValueOnce(new Promise<boolean>((resolve) => { finish = resolve }))
  const toolbar = createElement(NewPaneMenu)
  renderToStaticMarkup(toolbar)
  menuElementRef()!.current = { isConnected: true, querySelector: () => null }
  const starting = menu.start()
  finish(true)
  await starting
  expect(menu.close).toHaveBeenCalledOnce()
})

it('does not close a reopened menu when its old start succeeds', async () => {
  let finish!: (started: boolean) => void
  menu.createSession.mockReturnValueOnce(new Promise<boolean>((resolve) => { finish = resolve }))
  const toolbar = createElement(NewPaneMenu)
  renderToStaticMarkup(toolbar)
  const oldMenu = { isConnected: true, querySelector: () => null }
  menuElementRef()!.current = oldMenu
  const starting = menu.start()
  menu.open = false
  oldMenu.isConnected = false
  slot = 0
  renderToStaticMarkup(toolbar)
  menu.open = true
  slot = 0
  renderToStaticMarkup(toolbar)
  finish(true)
  await starting
  expect(menu.close).not.toHaveBeenCalled()
})

it('puts the keyboard focus back in the menu after a refused start', async () => {
  vi.useFakeTimers()
  try {
    menu.createSession.mockResolvedValueOnce(false)
    const toolbar = createElement(NewPaneMenu)
    renderToStaticMarkup(toolbar)
    const focus = vi.fn()
    menuElementRef()!.current = { isConnected: true, querySelector: () => ({ focus }) }
    await menu.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(focus).toHaveBeenCalledOnce()
  } finally {
    vi.useRealTimers()
  }
})

it('keeps a stale missing warning when the two second folder check times out', async () => {
  vi.useFakeTimers()
  try {
    vi.mocked(bridge.invoke).mockResolvedValueOnce('missing').mockResolvedValueOnce('unknown')
    const toolbar = createElement(NewPaneMenu)
    renderToStaticMarkup(toolbar)
    for (const run of effects) run()
    await vi.advanceTimersByTimeAsync(0)
    slot = 0
    expect(renderToStaticMarkup(toolbar)).toContain('not there')
    await vi.advanceTimersByTimeAsync(2000)
    slot = 0
    expect(renderToStaticMarkup(toolbar)).toContain('not there')
  } finally {
    vi.useRealTimers()
  }
})

it('shows only the version number when its whole version does not fit a menu row', () => {
  menu.agents = [
    { kind: 'shell', name: 'Terminal', installed: true, version: null },
    { kind: 'claude', name: 'Claude Code', installed: true, version: '2.1.358 (Claude Code)' },
    { kind: 'codex', name: 'Codex', installed: true, version: '0.180.0' },
    { kind: 'amp', name: 'Amp', installed: true, version: '0.0.0-dev-202612301200-abcdef' }
  ]
  const markup = renderToStaticMarkup(createElement(NewPaneMenu))
  expect(markup).toContain('2.1.358')
  expect(markup).not.toContain('(Claud')
  expect(markup).toContain('0.180.0')
  expect(markup).toContain('0.0.0-dev…')
  expect(markup).not.toContain('202612301200')
})
