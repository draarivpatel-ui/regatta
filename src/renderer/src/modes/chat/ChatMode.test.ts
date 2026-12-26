import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import type { Conversation, Teammate } from '@shared/chat'
import { useChat } from '../../store/chat'
import { ChatMode } from './ChatMode'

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

it('lists a waiting chat and its draft after its crew member is deleted', async () => {
  const waiting = {
    id: 'waiting', messages: [], teammateId: 'ada', title: 'Review the changes', status: 'idle',
    pending: { id: 'request', kind: 'workspace-write', request: 'Edit', summary: 'Update files' }
  } as unknown as Conversation
  const other = { ...waiting, id: 'other', teammateId: 'ben', title: 'Other crew chat' }
  useChat.setState({
    loaded: true, conversations: { waiting, other },
    teammates: [{ id: 'ada' }, { id: 'ben' }] as Teammate[],
    unsent: { waiting: 'One more thing' }
  })
  const render = () => renderToStaticMarkup(createElement(ChatMode))
  expect(render()).not.toContain(waiting.title)
  await useChat.getState().deleteTeammate('ada')
  const result = render()
  expect(result).toContain(waiting.title)
  expect(result).not.toContain(other.title)
  expect(useChat.getState().takeUnsent(waiting.id)).toBe('One more thing')
})

it('waits for the crew list before showing a crew chat received during loading', () => {
  const crew = { id: 'crew', title: 'Crew task', teammateId: 'ada', messages: [{ text: 'Hi' }] } as Conversation
  const normal = { ...crew, id: 'normal', title: 'Regular chat', teammateId: null }
  useChat.setState({ loaded: false, teammates: [], conversations: { crew, normal }, unsent: {} })
  const result = renderToStaticMarkup(createElement(ChatMode))
  expect(result).toContain(normal.title)
  expect(result).not.toContain(crew.title)
  useChat.setState({ loaded: true })
  expect(renderToStaticMarkup(createElement(ChatMode))).toContain(crew.title)
})

it('hides empty chats of deleted members but keeps messages, requests and refused text', () => {
  const empty = { id: 'empty', title: 'Unused chat', teammateId: 'gone', messages: [], pending: null } as unknown as Conversation
  const history = { ...empty, id: 'history', title: 'Past work', messages: [{ text: 'Hello' }] } as Conversation
  const pending = { ...empty, id: 'pending', title: 'Needs approval', pending: { id: 'request' } } as Conversation
  const draft = { ...empty, id: 'draft', title: 'Refused message' }
  useChat.setState({
    loaded: true, teammates: [], conversations: { empty, history, pending, draft }, unsent: { draft: 'Try again' }
  })
  const result = renderToStaticMarkup(createElement(ChatMode))
  expect(result).toContain(history.title)
  expect(result).toContain(pending.title)
  expect(result).toContain(draft.title)
  expect(result).not.toContain(empty.title)
})
