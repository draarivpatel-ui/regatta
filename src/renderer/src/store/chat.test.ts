import { expect, it, vi } from 'vitest'
import { useChat } from './chat'

let removed: (event: { id: string }) => void
vi.mock('../lib/bridge', () => ({
  bridge: {
    on: (event: string, listener: typeof removed) => {
      if (event === 'chat:removed') removed = listener
    },
    invoke: async (method: string) => {
      if (method === 'chat:list') return [{ id: 'a' }, { id: 'b' }]
      if (method === 'chat:send') throw new Error('Not sent')
      return []
    }
  }
}))

it('drops unsent text only for the removed chat, even if its send fails later', async () => {
  const chat = useChat.getState()
  await chat.load()
  chat.keepUnsent('a', 'first')
  chat.keepUnsent('b', 'keep me')
  const pending = chat.send('a', 'second')
  removed({ id: 'a' })
  expect(useChat.getState().unsent).toEqual({ b: 'keep me' })
  await pending
  expect(useChat.getState().unsent).toEqual({ b: 'keep me' })
})
