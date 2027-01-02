import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import type { ReturnedPane as Info } from '@shared/types'
import { ReturnedPane } from './ReturnedPane'

const store = vi.hoisted(() => ({ sessions: {}, returned: {} as Record<string, unknown>, focus: () => {}, setReturned: () => {} }))
vi.mock('../../store/sessions', () => ({ useSessions: (select?: (s: typeof store) => unknown) => (select ? select(store) : store) }))
vi.mock('../../store/ui', () => ({ useUi: () => ({ maximizedId: null, toggleMaximize: () => {} }) }))
vi.mock('../../lib/bridge', () => ({ bridge: {} }))
vi.mock('./Toolbar', () => ({ NewPaneMenu: () => null }))

const pane = (id: string, cwd: string, project?: string): Info => ({ id, agent: 'claude', cwd, ...(project ? { project } : {}), lastUsed: null, kind: 'chat', error: null })
const shows = (...panes: Info[]): string[] => {
  store.returned = Object.fromEntries(panes.map((p) => [p.id, p]))
  return panes.map((p) => renderToStaticMarkup(createElement(ReturnedPane, { pane: p, focused: false })).match(/aria-label="Claude Code, ([^"]*), from last time"/)?.[1] ?? '')
}

it('tells panes from last time apart when two projects have one name, and names the project of a worktree', () => {
  expect(shows(pane('a', '/one/shop'), pane('b', '/two/shop'), pane('c', '/lanes/fix-cart', '/two/shop'))).toEqual(['one/shop', 'two/shop', 'two/shop · fix-cart'])
})

it('says only the folder when there is one project', () => {
  expect(shows(pane('a', '/one/shop'), pane('c', '/lanes/fix-cart', '/one/shop'))).toEqual(['shop', 'fix-cart'])
})
