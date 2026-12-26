import { expect, it, vi } from 'vitest'
import type { Conversation } from '@shared/chat'
import { ChatComposer } from './ChatComposer'
import { useChat } from '../../store/chat'

let draft = ''
vi.mock('react', async (original) => ({
  ...await original<typeof import('react')>(),
  useEffect: (effect: () => void) => { effect() },
  useState: (value: unknown) => value === ''
    ? [draft, (next: string | ((old: string) => string)) => { draft = typeof next === 'function' ? next(draft) : next }]
    : [value, () => {}]
}))
vi.mock('../../store/accounts', () => ({ useAccounts: () => ({ accounts: [] }) }))
vi.mock('../../store/chat', async (original) => {
  const { useChat: store } = await original<typeof import('../../store/chat')>()
  type State = ReturnType<typeof store.getState>
  return { useChat: Object.assign((pick: (state: State) => unknown) => pick(store.getState()), store) }
})
vi.mock('../../lib/bridge', () => ({
  bridge: { invoke: vi.fn().mockRejectedValue(new Error('Not sent')), on: () => () => {} }
}))

const show = (id: string | null) =>
  ChatComposer({
    conversation: id ? ({ id, agent: 'claude', status: 'idle' } as Conversation) : null,
    availableAgents: ['claude'], draftAgent: 'claude', draftModel: '', draftAccess: 'read',
    onDraftChange: vi.fn(), onUpdate: vi.fn(), onStop: vi.fn(),
    onSend: (text) => useChat.getState().send(id ?? '', text)
  })
const settle = () => new Promise((resolve) => setImmediate(resolve))
const press = (composer: ReturnType<typeof show>) =>
  composer.props.children[1].props.children[0].props.onKeyDown({ key: 'Enter', preventDefault: vi.fn() })

it.each([['', 'My message'], ['more', 'My message\nmore']])('gives a rejected message back once, above new typing (%s)', async (typing, wanted) => {
  draft = 'My message'
  press(show('a'))
  expect(draft).toBe('')
  draft = typing
  await settle()
  expect(useChat.getState().error).toBe('Not sent')
  show('a')
  show('a')
  expect(draft).toBe(wanted)
})

it('gives a rejected message back in its own chat only', async () => {
  draft = 'For A'
  press(show('a'))
  draft = 'For B'
  await settle()
  show('b')
  expect(draft).toBe('For B')
  draft = ''
  show('a')
  expect(draft).toBe('For A')
})
