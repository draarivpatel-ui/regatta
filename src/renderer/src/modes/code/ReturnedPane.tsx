// A pane from before a restart. Nothing runs in it until its button is pressed.

import { useEffect, useRef, useState } from 'react'
import { Ellipsis, Maximize2, Minimize2, Plus, X } from 'lucide-react'
import { agentDefinition } from '@shared/agents'
import type { ReturnedPane as ReturnedPaneInfo } from '@shared/types'
import { useAgentSearch } from '../../store/agentSearch'
import { useSessions } from '../../store/sessions'
import { useUi } from '../../store/ui'
import { useNow } from '../../lib/useNow'
import { paneFolder } from '../../lib/format'
import { bridge } from '../../lib/bridge'
import { AgentBadge } from '../../components/marks'
import { Button, IconButton, MenuDivider, MenuItem, Popover, cx } from '../../components/ui'
import { NewPaneMenu } from './Toolbar'
import { openCwds, openPaths, returnedText } from './returned'

export function ReturnedPane({ pane, focused }: { pane: ReturnedPaneInfo; focused: boolean }): React.JSX.Element {
  const section = useRef<HTMLElement>(null)
  const paneActions = useRef<HTMLButtonElement>(null)
  const { focus, removeSession, startReturned } = useSessions()
  const { maximizedId, toggleMaximize } = useUi()
  const [busy, setBusy] = useState(false)
  const [newPaneOpen, setNewPaneOpen] = useState(false)
  const { id, agent, cwd } = pane
  const folder = useSessions((s) => paneFolder(pane, openPaths(s), openCwds(s), openPaths(s)))
  const { line, button, looks } = returnedText(pane, useNow())

  // The pane takes the keys away from the terminal that had them, but gives them to no button.
  useEffect(() => {
    if (focused && !section.current?.contains(document.activeElement)) section.current?.focus()
  }, [focused])

  const press = async (): Promise<void> => {
    setBusy(true)
    try {
      if (!looks) return await startReturned(id)
      if (pane.kind === 'not-installed') await useAgentSearch.getState().search()
      await bridge.invoke('panes:look', id)
    } finally {
      setBusy(false)
    }
  }

  return (
    <section
      ref={section}
      tabIndex={-1}
      aria-label={`${agentDefinition(agent).name}, ${folder}, from last time`}
      data-testid="returned-pane"
      data-session={id}
      data-kind={pane.kind}
      data-focused={focused ? 'true' : 'false'}
      onMouseDown={() => focus(id)}
      className={cx(
        '@container group relative flex min-h-0 min-w-0 flex-col overflow-hidden rounded-[11px] border bg-term transition-[border-color,box-shadow] duration-200 outline-none animate-fade-up',
        focused ? 'border-accent/45 shadow-[0_0_0_1px_rgba(45,212,191,0.12)]' : 'border-line hover:border-line-strong'
      )}
    >
      <header className="flex h-[38px] shrink-0 items-center gap-2 border-b border-line bg-panel/60 px-2.5 @max-[24rem]:gap-1 @max-[24rem]:px-1.5">
        <span className="shrink-0 @max-[12rem]:hidden">
          <AgentBadge kind={agent} size={18} />
        </span>
        <span className="hidden min-w-0 shrink truncate whitespace-nowrap font-mono text-[12.5px] font-medium text-fg @[20rem]:inline">{agentDefinition(agent).short}</span>
        <span className="ml-1 min-w-0 flex-1 truncate text-[11px] text-faint" title={cwd}>
          {folder}
        </span>
        <div className="ml-auto flex shrink-0 items-center gap-0.5 opacity-70 transition-opacity group-hover:opacity-100">
          <div className="@[12rem]:hidden">
            <Popover
              align="end"
              testId="returned-pane-actions-menu"
            button={({ toggle, open }) => (
              <IconButton ref={paneActions} onClick={toggle} active={open} title="More" aria-label="Pane actions">
                <Ellipsis size={15} />
              </IconButton>
            )}
          >
            {(close) => (
              <div>
                <MenuItem
                  icon={<Plus size={14} />}
                  label="Add a pane"
                  onClick={() => {
                    close()
                    setNewPaneOpen(true)
                  }}
                />
                <MenuItem
                  icon={maximizedId === id ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
                  label={maximizedId === id ? 'Restore' : 'Maximize'}
                  onClick={() => {
                    close()
                    toggleMaximize(id)
                  }}
                />
                <MenuDivider />
                <MenuItem
                  icon={<X size={14} />}
                  label="Close pane"
                  danger
                  onClick={() => {
                    close()
                    void removeSession(id)
                  }}
                />
              </div>
            )}
            </Popover>
          </div>
          <IconButton
            onClick={() => toggleMaximize(id)}
            title={maximizedId === id ? 'Restore' : 'Maximize'}
            aria-label={maximizedId === id ? 'Restore pane' : 'Maximize pane'}
            className="@max-[12rem]:hidden"
          >
            {maximizedId === id ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
          </IconButton>
          <NewPaneMenu compact preferredProject={pane.project ?? pane.cwd} open={newPaneOpen} onOpenChange={setNewPaneOpen} buttonClassName="@max-[12rem]:hidden" focusFallback={() => paneActions.current} />
          <IconButton onClick={() => void removeSession(id)} title="Close pane" aria-label="Close pane">
            <X size={14} />
          </IconButton>
        </div>
      </header>
      <div className="flex min-h-0 flex-1 overflow-y-auto p-4">
        <div className="m-auto flex max-w-[380px] flex-col items-center gap-3 text-center">
          {/* A screen reader reads the line with the button, and says it when it changes, for example to why a start failed. */}
          <p id={`returned-line-${id}`} aria-live="polite" className="text-[12.5px] leading-relaxed text-muted" data-testid="returned-line">
            {line}
          </p>
          {button && (
            <Button
              variant="outline"
              data-testid="returned-start"
              aria-describedby={`returned-line-${id}`}
              aria-label={`${button}, ${agentDefinition(agent).name}, ${folder}`}
              disabled={busy}
              onClick={() => void press()}
              // A key that is held down from before must not start an agent.
              onKeyDown={(e) => {
                if (e.repeat) e.preventDefault()
              }}
            >
              {button}
            </Button>
          )}
        </div>
      </div>
    </section>
  )
}

/** Why the panes from last time are not here. */
export function ReturnNotice(): React.JSX.Element | null {
  const notice = useSessions((s) => s.returnNotice)
  if (!notice) return null
  return (
    <div
      role="status"
      data-testid="return-notice"
      className="mx-2.5 mt-2.5 flex shrink-0 items-center gap-2 rounded-lg border border-line-strong bg-raised px-3 py-2 text-[12px] animate-fade-up"
    >
      <span className="min-w-0 flex-1 text-muted">{notice.text}</span>
      {notice.again && (
        <Button variant="outline" size="sm" data-testid="return-again" onClick={() => void bridge.invoke('panes:tryAgain')}>
          Try again
        </Button>
      )}
      <button type="button" data-testid="return-notice-close" className="shrink-0 text-muted hover:text-fg" onClick={() => void bridge.invoke('panes:dismiss')}>
        {notice.older ? 'Close and remove older saves' : 'Close'}
      </button>
    </div>
  )
}
