import { useEffect, useRef, useState } from 'react'
import { useChat } from '../../store/chat'

type Restored = { id: string; back: string; typed: string; known: boolean }

function putBack(left: Restored): void {
  const { conversations, keepUnsent } = useChat.getState()
  if (!left.known || conversations[left.id]) keepUnsent(left.id, left.back)
}

/**
 * A refused message comes back once, above anything typed while waiting for the reply. Until somebody edits it, it
 * belongs to its chat: it waits there when another chat opens or the box closes, and goes away when its chat is removed.
 */
export function useChatDraft(chatId: string) {
  const [text, setText] = useState('')
  const restored = useRef<Restored | null>(null)
  const unsent = useChat((s) => s.unsent[chatId])
  useEffect(() => {
    const { conversations, takeUnsent } = useChat.getState()
    let current = text
    const left = restored.current
    if (left && left.id !== chatId) {
      restored.current = null
      current = left.typed
      setText(current)
      putBack(left)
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
  useEffect(
    () => () => {
      const left = restored.current
      restored.current = null
      if (left) putBack(left)
    },
    []
  )
  const edit = (next: string): void => {
    restored.current = null
    setText(next)
  }
  return [text, edit] as const
}
