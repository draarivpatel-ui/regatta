import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { useAccounts } from '../../store/accounts'
import { AgentsSection } from './AgentsSection'

// Render the current store snapshot after the request, as the client does.
vi.mock('../../store/accounts', async (original) => {
  const { useAccounts: store } = await original<typeof import('../../store/accounts')>()
  return { useAccounts: Object.assign(() => store.getState(), store) }
})
vi.mock('../../lib/bridge', () => ({
  bridge: {
    on: () => () => undefined,
    invoke: async (channel: string) => {
      if (channel === 'accounts:add') throw new Error('An account with that name already exists.')
      return []
    }
  }
}))
vi.mock('../../store/sessions', () => ({ useSessions: () => [] }))

it('shows why a duplicate sign-in was refused in Settings', async () => {
  await useAccounts.getState().add('codex', 'Work')
  expect(useAccounts.getState().error).toBe('An account with that name already exists.')
  expect(renderToStaticMarkup(createElement(AgentsSection))).toContain('An account with that name already exists.')
  await useAccounts.getState().setDefault('codex', 'codex:system')
  expect(useAccounts.getState().error).toBeNull()
})
