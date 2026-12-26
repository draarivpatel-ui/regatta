import type { SessionInfo } from '@shared/types'
import { expect, it, vi } from 'vitest'
import { AccountPicker } from './AccountPicker'

const confirm = vi.fn()
vi.mock('react', async (original) => ({
  ...await original<typeof import('react')>(), useState: () => [null, confirm]
}))
vi.mock('../../store/accounts', () => ({
  useAccounts: () => ({ accounts: [{ id: 'other', cli: 'claude', name: 'Other' }] })
}))
vi.mock('../../lib/bridge', () => ({ bridge: { invoke: vi.fn() } }))

it('keeps the account menu open for the restart question', () => {
  const session = { agent: 'claude', status: { state: 'working' } } as SessionInfo
  const close = vi.fn()
  const menu = AccountPicker({ session })!.props.children(close)
  menu.props.children[0][0].props.onClick()
  expect(confirm).toHaveBeenCalledWith('other')
  expect(close).not.toHaveBeenCalled()
})
