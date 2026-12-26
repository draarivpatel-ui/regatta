import { beforeEach, expect, it, vi } from 'vitest'
import type { Conversation } from '@shared/chat'
import { useChat } from '../../store/chat'
import { useChatDraft } from './useChatDraft'

// One small component instance: its state, its ref and the dependencies of its effect.
let text = ''
let ref: { current: unknown } | null = null
let seen = ''
let effect: (() => void) | null = null
vi.mock('react', async (original) => ({
  ...await original<typeof import('react')>(),
  useState: () => [text, (next: string) => { text = next }],
  useRef: (first: unknown) => (ref ??= { current: first }),
  useEffect: (run: () => void, deps: unknown[]) => {
    const now = JSON.stringify(deps)
    if (now !== seen) effect = run
    seen = now
  }
}))
vi.mock('../../store/chat', async (original) => {
  const { useChat: store } = await original<typeof import('../../store/chat')>()
  type State = ReturnType<typeof store.getState>
  return { useChat: Object.assign((pick: (state: State) => unknown) => pick(store.getState()), store) }
})
vi.mock('../../lib/bridge', () => ({ bridge: { invoke: vi.fn(), on: () => () => {} } }))

/** Renders until nothing changes, and gives what the box shows and its change handler. */
const open = (id: string) => {
  for (let i = 0; i < 5; i++) {
    useChatDraft(id)
    const run = effect
    effect = null
    run?.()
  }
  const [shown, edit] = useChatDraft(id)
  return { shown, edit }
}
const chats = (...ids: string[]): void =>
  useChat.setState({ conversations: Object.fromEntries(ids.map((id) => [id, { id } as Conversation])) })

beforeEach(() => {
  text = ''
  ref = null
  seen = ''
  effect = null
  chats('a', 'b')
  useChat.setState({ unsent: {} })
})

it('drops a refused message from the box when its chat is removed', () => {
  open('a')
  useChat.getState().keepUnsent('a', 'For A')
  expect(open('a').shown).toBe('For A')
  chats('b')
  expect(open('b').shown).toBe('')
  expect(open('').shown).toBe('')
  expect(useChat.getState().unsent).toEqual({})
})

it('keeps a refused message with its chat while another one is open, and typed words in the box', () => {
  open('a').edit('More')
  useChat.getState().keepUnsent('a', 'For A')
  expect(open('a').shown).toBe('For A\nMore')
  useChat.getState().keepUnsent('b', 'For B')
  expect(open('b').shown).toBe('For B\nMore')
  open('b').edit('')
  expect(open('a').shown).toBe('For A')
})

it('keeps a message that could not start a chat', () => {
  useChat.getState().keepUnsent('', 'First words')
  expect(open('').shown).toBe('First words')
  expect(open('a').shown).toBe('')
  expect(open('').shown).toBe('First words')
})

it('treats an edited message as typed words', () => {
  useChat.getState().keepUnsent('a', 'For A')
  open('a').edit('For A, shorter')
  expect(open('b').shown).toBe('For A, shorter')
  expect(open('a').shown).toBe('For A, shorter')
})
