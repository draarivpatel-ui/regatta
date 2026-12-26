import { expect, it, vi } from 'vitest'
import { ChatComposer } from './ChatComposer'
import { useChat } from '../../store/chat'

let draft = ''
vi.mock('react', async (original) => ({
  ...await original<typeof import('react')>(),
  useEffect: () => {},
  useState: (value: unknown) => value === ''
    ? [draft, (next: string | ((old: string) => string)) => { draft = typeof next === 'function' ? next(draft) : next }]
    : [value, () => {}]
}))
vi.mock('../../store/accounts', () => ({ useAccounts: () => ({ accounts: [] }) }))
vi.mock('../../lib/bridge', () => ({ bridge: { invoke: vi.fn().mockRejectedValue(new Error('Not sent')) } }))

it.each(['', 'more'])('keeps a rejected message and any new typing (%s)', async (typing) => {
  draft = '  My message'
  const composer = ChatComposer({
    conversation: null, availableAgents: ['claude'], draftAgent: 'claude', draftModel: '', draftAccess: 'read',
    onDraftChange: vi.fn(), onUpdate: vi.fn(), onStop: vi.fn(),
    onSend: (text) => useChat.getState().send('chat', text)
  })
  const input = composer.props.children[1].props.children[0]
  input.props.onKeyDown({ key: 'Enter', preventDefault: vi.fn() })
  draft += typing
  await new Promise((resolve) => setImmediate(resolve))
  expect(useChat.getState().error).toBe('Not sent')
  expect(draft).toContain('  My message')
  expect(draft).toContain(typing)
})
