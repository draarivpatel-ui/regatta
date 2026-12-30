// Chat mode: talk a problem through before anything runs.

import { useEffect, useMemo, useRef, useState } from 'react'
import type { Access, ChatAgent, Conversation } from '@shared/chat'
import { CHAT_AGENTS } from '@shared/chat'
import { AGENTS, agentDefinition } from '@shared/agents'
import { useChat } from '../../store/chat'
import { useSessions } from '../../store/sessions'
import { ChatList } from './ChatList'
import { ChatHeader } from './ChatHeader'
import { ChatTranscript } from './ChatTranscript'
import { ChatComposer } from './ChatComposer'

function isActive(c: Conversation): boolean {
  return c.status === 'running' || c.pending !== null
}

export function ChatMode(): React.JSX.Element {
  const conversations = useChat((s) => s.conversations)
  const teammates = useChat((s) => s.teammates)
  const loaded = useChat((s) => s.loaded)
  const unsent = useChat((s) => s.unsent)
  const chatError = useChat((s) => s.error)
  const clearError = useChat((s) => s.clearError)
  const create = useChat((s) => s.create)
  const send = useChat((s) => s.send)
  const stop = useChat((s) => s.stop)
  const approve = useChat((s) => s.approve)
  const deny = useChat((s) => s.deny)
  const remove = useChat((s) => s.remove)
  const update = useChat((s) => s.update)
  const agents = useSessions((s) => s.agents)
  const workspace = useSessions((s) => s.workspace)

  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [draftAgent, setDraftAgent] = useState<ChatAgent>('claude')
  const [draftModel, setDraftModel] = useState('')
  const [draftAccess, setDraftAccess] = useState<Access>('read')
  const draftInit = useRef(false)

  useEffect(() => {
    void useChat.getState().load()
  }, [])

  const installedKinds = useMemo<ChatAgent[]>(() => {
    const installed = agents.filter(
      (a) => (CHAT_AGENTS as readonly string[]).includes(a.kind) && a.installed
    )
    const kinds = installed.map((a) => a.kind as ChatAgent)
    return kinds.length > 0 ? kinds : [...CHAT_AGENTS]
  }, [agents])

  useEffect(() => {
    if (draftInit.current) return
    if (agents.length === 0) return
    draftInit.current = true
    const claudeInstalled = agents.some((a) => a.kind === 'claude' && a.installed)
    if (claudeInstalled) {
      setDraftAgent('claude')
    } else if (installedKinds.length > 0) {
      setDraftAgent(installedKinds[0]!)
    }
  }, [agents, installedKinds])

  const chats = useMemo(
    () => {
      // Agents only shows conversations for current crew members. Keep the others reachable here.
      const crew = new Set(teammates.map((t) => t.id))
      return Object.values(conversations)
        .filter((c) => {
          if (!c.teammateId) return true
          if (!loaded || crew.has(c.teammateId)) return false
          // The selected chat's refused text moves from the store into the composer.
          return c.messages.length > 0 || !!c.pending || !!unsent[c.id] || c.id === selectedId
        })
        .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt)
    },
    [conversations, teammates, loaded, unsent, selectedId]
  )
  const activeChats = useMemo(() => chats.filter(isActive), [chats])
  const earlierChats = useMemo(() => chats.filter((c) => !isActive(c)), [chats])

  useEffect(() => {
    if (!selectedId || !chats.some((c) => c.id === selectedId)) {
      // Chats of deleted crew members are listed, but only opened when picked.
      setSelectedId(chats.find((c) => !c.teammateId)?.id ?? null)
    }
  }, [chats, selectedId])

  const activeChat = selectedId ? (conversations[selectedId] ?? null) : null

  const installedFor = (agent: ChatAgent): boolean =>
    agents.some((a) => a.kind === agent && a.installed)

  const handleNew = async (): Promise<void> => {
    const created = await create({
      agent: draftAgent,
      model: draftModel,
      access: draftAccess,
      cwd: workspace?.root
    })
    if (created) setSelectedId(created.id)
  }

  const handleSend = async (text: string): Promise<void> => {
    if (activeChat) {
      await send(activeChat.id, text)
      return
    }
    const created = await create({
      agent: draftAgent,
      model: draftModel,
      access: draftAccess,
      cwd: workspace?.root
    })
    if (created) {
      setSelectedId(created.id)
      await send(created.id, text)
    } else {
      useChat.getState().keepUnsent('', text)
    }
  }

  const handleStop = (): void => {
    if (activeChat) void stop(activeChat.id)
  }

  const handleApprove = (id: string, requestId: string): void => {
    void approve(id, requestId)
  }

  const handleDeny = (id: string, requestId: string): void => {
    void deny(id, requestId)
  }

  const handleRemove = (id: string): void => {
    void remove(id)
  }

  const handleRename = async (title: string): Promise<void> => {
    if (activeChat) await update(activeChat.id, { title })
  }

  const handleUpdate = async (patch: {
    title?: string
    model?: string
    agent?: Conversation['agent']
    access?: Access
  }): Promise<void> => {
    if (activeChat) await update(activeChat.id, patch)
  }

  const headerAgent = activeChat?.agent ?? draftAgent
  void AGENTS

  return (
    <div data-testid="chat-mode" className="flex h-full min-h-0 flex-1 overflow-hidden">
      <aside className="flex h-full w-[280px] shrink-0 flex-col border-r border-line bg-chrome">
        <ChatList
          active={activeChats}
          earlier={earlierChats}
          selectedId={activeChat?.id ?? null}
          onSelect={setSelectedId}
          onNew={() => void handleNew()}
          onRemove={handleRemove}
        />
      </aside>
      <section className="flex h-full min-w-0 flex-1 flex-col bg-bg">
        <ChatHeader
          conversation={activeChat}
          agentName={agentDefinition(headerAgent).name ?? headerAgent}
          installed={installedFor(headerAgent)}
          onRename={(title) => void handleRename(title)}
        />
        <ChatTranscript
          conversation={activeChat}
          onApprove={handleApprove}
          onDeny={handleDeny}
        />
        {chatError && (
          <div className="shrink-0 border-t border-line bg-chrome/60 px-6 py-2">
            <p
              role="alert"
              className="flex items-center justify-between gap-3 text-[12px] text-st-failed"
            >
              <span className="min-w-0 flex-1 truncate">{chatError}</span>
              <button
                type="button"
                onClick={clearError}
                aria-label="Dismiss error"
                className="shrink-0 text-muted hover:text-fg"
              >
                Dismiss
              </button>
            </p>
          </div>
        )}
        <ChatComposer
          conversation={activeChat}
          availableAgents={installedKinds}
          draftAgent={draftAgent}
          draftModel={draftModel}
          draftAccess={draftAccess}
          onDraftChange={(patch) => {
            if (patch.agent !== undefined) setDraftAgent(patch.agent)
            if (patch.model !== undefined) setDraftModel(patch.model)
            if (patch.access !== undefined) setDraftAccess(patch.access)
          }}
          onSend={handleSend}
          onStop={handleStop}
          onUpdate={handleUpdate}
        />
      </section>
    </div>
  )
}
