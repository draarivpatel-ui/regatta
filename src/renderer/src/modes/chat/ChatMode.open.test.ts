import type { ReactElement, ReactNode } from 'react'
import { beforeEach, expect, it, vi } from 'vitest'
import type { Conversation, Teammate } from '@shared/chat'
import { useChat } from '../../store/chat'
import { ChatList } from './ChatList'
import { ChatMode } from './ChatMode'

// One ChatMode instance: its state and refs by position. Effects run after every render.
let state: unknown[] = []
let slot = 0
let effects: (() => unknown)[] = []
vi.mock('react', async (original) => ({
  ...await original<typeof import('react')>(),
  useState: (first: unknown) => {
    const at = slot++
    if (!(at in state)) state[at] = first
    return [state[at], (next: unknown) => { state[at] = next }]
  },
  useRef: (first: unknown) => (state[slot++] ??= { current: first }),
  useMemo: (make: () => unknown) => make(),
  useEffect: (run: () => unknown) => { effects.push(run) }
}))
vi.mock('../../store/chat', async (original) => {
  const { useChat: store } = await original<typeof import('../../store/chat')>()
  type State = ReturnType<typeof store.getState>
  return { useChat: Object.assign((pick: (state: State) => unknown) => pick(store.getState()), store) }
})
vi.mock('../../store/sessions', () => ({
  useSessions: (pick: (state: unknown) => unknown) => pick({ agents: [], workspace: null })
}))
vi.mock('../../store/accounts', () => ({ useAccounts: () => ({ accounts: [] }) }))
vi.mock('../../lib/bridge', () => ({ bridge: { invoke: vi.fn(), on: () => () => {} } }))

type ListProps = Parameters<typeof ChatList>[0]
const find = (node: ReactNode): ListProps | null => {
  if (Array.isArray(node)) return node.map(find).find(Boolean) ?? null
  if (!node || typeof node !== 'object' || !('props' in node)) return null
  const element = node as ReactElement<{ children?: ReactNode }>
  return element.type === ChatList ? (element.props as ListProps) : find(element.props.children)
}
/** Renders until the selection settles and gives what the chat list is told. */
const open = (): ListProps => {
  for (let i = 0; ; i++) {
    slot = 0
    effects = []
    const list = find(ChatMode())!
    if (i === 5) return list
    for (const run of effects) run()
  }
}
const chat = (id: string, updatedAt: number, teammateId: string | null = null) =>
  ({ id, updatedAt, createdAt: updatedAt, teammateId, title: id, status: 'idle', pending: null, messages: [{ text: 'Hi' }] }) as unknown as Conversation

beforeEach(() => {
  state = []
  useChat.setState({ loaded: true, teammates: [] as Teammate[], unsent: {}, load: async () => {} })
})

it('opens on your newest own chat, not on a newer one of a deleted crew member', () => {
  useChat.setState({ conversations: { old: chat('old', 1), mine: chat('mine', 2), crew: chat('crew', 3, 'gone') } })
  const list = open()
  expect(list.earlier.map((c) => c.id)).toEqual(['crew', 'mine', 'old'])
  expect(list.selectedId).toBe('mine')
})

it('opens on a new chat when only chats of deleted crew members are left, and still lets you pick one', () => {
  useChat.setState({ conversations: { crew: chat('crew', 3, 'gone') } })
  const list = open()
  expect(list.earlier.map((c) => c.id)).toEqual(['crew'])
  expect(list.selectedId).toBeNull()
  list.onSelect('crew')
  expect(open().selectedId).toBe('crew')
})
