import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { NewPaneMenu } from './Toolbar'

const menu = vi.hoisted(() => ({
  workspace: { root: '/shown', recent: [] },
  sessions: {},
  agents: [{ kind: 'shell', installed: true }],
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
  MenuItem: ({ label, onClick }: { label: ReactNode; onClick: () => void }) => {
    if (label === 'Terminal') menu.start = onClick
    return label
  }
}))

it('starts in the displayed project even when another disk returns before the press', () => {
  expect(renderToStaticMarkup(createElement(NewPaneMenu))).toContain('Start an agent in shown')
  menu.workspace.root = '/returned'
  menu.start()
  expect(menu.createSession).toHaveBeenCalledWith('shell', '/shown', false)
})

it('the plus of a pane offers the project of that pane first', () => {
  menu.workspace.root = '/open/site'
  menu.sessions = {
    one: { project: '/work/client-one/shop', cwd: '/work/client-one/shop' },
    two: { project: '/work/client-two/shop', cwd: '/work/client-two/shop' }
  }
  const markup = renderToStaticMarkup(createElement(NewPaneMenu, { compact: true, preferredProject: '/work/client-two/shop' }))
  expect(markup).toContain('Start an agent in client-two/shop')
  expect(markup).toContain('client-one/shop')
  menu.start()
  expect(menu.createSession).toHaveBeenCalledWith('shell', '/work/client-two/shop', false)
})
