import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { BudgetsPanel } from './BudgetsPanel'

vi.mock('../../../store/sessions', () => ({
  useSessions: () => [{ kind: 'fake', name: 'Test Agent', installed: true }]
}))
vi.mock('../../../lib/bridge', () => ({ bridge: {} }))

it('does not show No limit or an editable budget before saved budgets arrive', () => {
  // The first render on reopening Settings precedes both budget IPC replies.
  const html = renderToStaticMarkup(createElement(BudgetsPanel, { summary: null }))
  expect(html).toContain('budgets-panel')
  expect(html).not.toContain('data-testid="budget-state-fake"')
  expect(html).not.toContain('data-testid="budget-fake"')
})
