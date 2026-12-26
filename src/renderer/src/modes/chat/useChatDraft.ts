import { useEffect, useState } from 'react'
import { useChat } from '../../store/chat'

/** A refused message comes back once, above anything typed while waiting for the reply. */
export function useChatDraft(chatId: string) {
  const [text, setText] = useState('')
  const unsent = useChat((s) => s.unsent[chatId])
  useEffect(() => {
    if (!unsent) return
    const back = useChat.getState().takeUnsent(chatId)
    if (back) setText((current) => (current ? `${back}\n${current}` : back))
  }, [chatId, unsent])
  return [text, setText] as const
}
