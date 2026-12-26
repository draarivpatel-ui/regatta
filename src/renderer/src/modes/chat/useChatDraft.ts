import { useEffect, useRef, useState } from 'react'
import { useChat } from '../../store/chat'

/**
 * A refused message comes back once, above anything typed while waiting for the reply. Until somebody edits it, it
 * belongs to its chat: it waits there when another chat opens, and goes away when its chat is removed.
 */
export function useChatDraft(chatId: string) {
  const [text, setText] = useState('')
  const restored = useRef<{ id: string; back: string; typed: string; known: boolean } | null>(null)
  const unsent = useChat((s) => s.unsent[chatId])
  useEffect(() => {
    const { conversations, keepUnsent, takeUnsent } = useChat.getState()
    let current = text
    const left = restored.current
    if (left && left.id !== chatId) {
      restored.current = null
      current = left.typed
      setText(current)
      if (!left.known || conversations[left.id]) keepUnsent(left.id, left.back)
    }
    const back = takeUnsent(chatId)
    if (!back) return
    const same = restored.current
    restored.current = {
      id: chatId,
      back: same ? `${back}\n${same.back}` : back,
      typed: same ? same.typed : current,
      known: chatId in conversations
    }
    setText(current ? `${back}\n${current}` : back)
  }, [chatId, unsent])
  const edit = (next: string): void => {
    restored.current = null
    setText(next)
  }
  return [text, edit] as const
}
