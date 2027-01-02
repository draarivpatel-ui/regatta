import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { NewPaneMenu } from './Toolbar'

const menu = vi.hoisted(() => ({
  workspace: { root: '/shown', recent: [] },
  sessions: {},
  agents: [{ kind: 'shell', name: 'Terminal', installed: true, version: null as string | null }],
  createSession: vi.fn(),
  start: () => {}
}))
vi.mock('../../store/sessions', () => ({ useSessions: (select: (s: typeof menu) => unknown) => select(menu) }))
vi.mock('../../store/ui', () => ({ useUi: vi.fn() }))
vi.mock('../../dictation/controller', () => ({ toggleDictation: vi.fn() }))
vi.mock('../../lib/bridge', () => ({ bridge: { invoke: vi.fn(() => Promise.resolve(true)) } }))
vi.mock('../../components/marks', () => ({ AgentBadge: () => null }))
vi.mock('../../components/ui', () => ({
  Popover: ({ children }: { children: (close: () => void) => ReactNode }) => children(() => {}),
  MenuLabel: ({ children }: { children: ReactNode }) => children,
  MenuDivider: () => null,
  MenuItem: ({ label, hint, onClick }: { label: ReactNode; hint?: ReactNode; onClick?: () => void }) => {
    if (label === 'Terminal' && onClick) menu.start = onClick
    return createElement('button', { type: 'button', onClick }, label, hint)
  }
}))

it('starts in the displayed project even when another disk returns before the press', () => {
  expect(renderToStaticMarkup(createElement(NewPaneMenu))).toContain('Start an agent in shown')
  menu.workspace.root = '/returned'
  menu.start()
  expect(menu.createSession).toHaveBeenCalledWith('shell', '/shown', false, undefined)
})

it('the plus names the source pane and waits for confirmation before preferring its project', () => {
  menu.workspace.root = '/open/site'
  menu.sessions = {
    one: { project: '/work/client-one/shop', cwd: '/work/client-one/shop' },
    two: { project: '/work/client-two/shop', cwd: '/work/client-two/shop' }
  }
  const markup = renderToStaticMarkup(createElement(NewPaneMenu, { compact: true, pane: { id: 'two', cwd: '/lane', project: '/work/client-two/shop' } }))
  expect(markup).toContain('Start an agent in site')
  expect(markup).toContain('client-one/shop')
  expect(markup).toContain('client-two/shop')
  menu.start()
  expect(menu.createSession).toHaveBeenCalledWith('shell', '/open/site', false, 'two')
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
