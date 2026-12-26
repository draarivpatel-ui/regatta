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
    id: 'waiting', teammateId: 'ada', title: 'Review the changes', status: 'idle',
    pending: { id: 'request', kind: 'workspace-write', request: 'Edit', summary: 'Update files' }
  } as Conversation
  const other = { ...waiting, id: 'other', teammateId: 'ben', title: 'Other crew chat' }
  useChat.setState({
    conversations: { waiting, other },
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
