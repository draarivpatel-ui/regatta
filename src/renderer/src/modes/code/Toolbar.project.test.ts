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
vi.mock('../../components/marks', () => ({ AgentBadge: () => null }))
vi.mock('../../components/ui', () => ({
  Popover: ({ children }: { children: (close: () => void) => ReactNode }) => children(() => {}),
  MenuLabel: ({ children }: { children: ReactNode }) => children,
  MenuDivider: () => null,
  MenuItem: ({ label, onClick }: { label: ReactNode; onClick: () => void }) => {
    if (label === 'Terminal') menu.start = onClick
    return null
  }
}))

it('starts in the displayed project even when another disk returns before the press', () => {
  expect(renderToStaticMarkup(createElement(NewPaneMenu))).toContain('Start an agent in shown')
  menu.workspace.root = '/returned'
  menu.start()
  expect(menu.createSession).toHaveBeenCalledWith('shell', '/shown', false)
})
