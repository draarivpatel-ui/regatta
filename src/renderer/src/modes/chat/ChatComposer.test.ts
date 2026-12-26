import { expect, it, vi } from 'vitest'
import type { Conversation, Teammate } from '@shared/chat'
import { ChatComposer } from './ChatComposer'
import { Composer } from '../agents/Composer'
import { useChat } from '../../store/chat'

let draft = ''
vi.mock('react', async (original) => ({
  ...await original<typeof import('react')>(),
  useEffect: (effect: () => void) => { effect() },
  useRef: (current: unknown) => ({ current }),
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

it('restores a refused crew message once in its own conversation, ahead of new typing', async () => {
  const crew = (chatId: string) => Composer({
    chatId, teammate: { agent: 'claude', name: 'Ada', id: 'ada' } as Teammate,
    isRunning: false, onStop: vi.fn(), onSend: (text) => useChat.getState().send(chatId, text, 'read')
  })
  draft = 'For Ada'
  crew('first').props.children.props.children[0].props.onKeyDown({ key: 'Enter', preventDefault: vi.fn() })
  expect(draft).toBe('')
  await settle()
  draft = 'Other chat'
  crew('second')
  expect(draft).toBe('Other chat')
  draft = 'More'
  crew('first')
  crew('first')
  expect(draft).toBe('For Ada\nMore')
  expect(useChat.getState().unsent.first).toBeUndefined()
})

it('accepts only one Enter before the pending send renders', async () => {
  draft = 'Only once'
  const composer = show('pending')
  press(composer)
  press(composer)
  await settle()
  show('pending')
  expect(draft).toBe('Only once')
})

it('sends a crew message only once when Enter is pressed twice before the next render', async () => {
  draft = 'Only once'
  const onSend = vi.fn(async () => {})
  const composer = Composer({
    chatId: 'crew:ada', teammate: { agent: 'claude', name: 'Ada', id: 'ada' } as Teammate,
    isRunning: false, onStop: vi.fn(), onSend
  })
  const input = composer.props.children.props.children[0]
  input.props.onKeyDown({ key: 'Enter', preventDefault: vi.fn() })
  input.props.onKeyDown({ key: 'Enter', preventDefault: vi.fn() })
  await settle()
  expect(onSend).toHaveBeenCalledExactlyOnceWith('Only once')
})
