import { useEffect, useRef, useState } from 'react'
import { ClipboardCopy, Ellipsis, Eraser, History, Maximize2, Minimize2, Plus, RotateCcw, Square, X } from 'lucide-react'
import { agentDefinition } from '@shared/agents'
import type { BudgetState } from '@shared/budgets'
import type { SessionInfo } from '@shared/types'
import { useSessions } from '../../store/sessions'
import { useUi } from '../../store/ui'
import { useNow } from '../../lib/useNow'
import { basename, projectLabel } from '../../lib/format'
import { AgentBadge, StatusChip } from '../../components/marks'
import { Button, IconButton, MenuDivider, MenuItem, Popover, cx } from '../../components/ui'
import { bridge } from '../../lib/bridge'
import { attachTerminal, clearTerminal, detachTerminal, fitTerminal, focusTerminal, terminalText } from '../../terminal/registry'
import { NewPaneMenu } from './Toolbar'
import { RelayCard } from './RelayCard'
import { AccountPicker } from './AccountPicker'
import { CopyButton } from '../../overlays/night/CopyButton'

export function Pane({ session, focused }: { session: SessionInfo; focused: boolean }): React.JSX.Element {
  const body = useRef<HTMLDivElement>(null)
  const now = useNow()
  const { focus, removeSession, restartSession } = useSessions()
  const severalProjects = useSessions((s) => new Set(Object.values(s.sessions).map((session) => session.project ?? session.cwd)).size > 1)
  const projectPath = session.project ?? session.cwd
  const projectName = useSessions((s) => projectLabel(projectPath, Object.values(s.sessions).map((other) => other.project ?? other.cwd)))
  const { maximizedId, toggleMaximize } = useUi()
  const [budgetStates, setBudgetStates] = useState<BudgetState[]>([])
  const [newPaneOpen, setNewPaneOpen] = useState(false)
  const { id, status } = session
  const waiting = status.state === 'waiting'
  const ended = status.state === 'done' || status.state === 'failed'
  const overBudget = budgetStates.some((s) => s.agent === session.agent && s.level === 'over')

  useEffect(() => {
    let alive = true
    void bridge
      .invoke('budgets:states')
      .then((next) => {
        if (alive) setBudgetStates(next)
      })
      .catch(() => undefined)
    const off = bridge.on('budgets:changed', (next) => {
      if (alive) setBudgetStates(next)
    })
    return () => {
      alive = false
      off()
    }
  }, [session.agent])

  useEffect(() => {
    const el = body.current
    if (!el) return
    attachTerminal(id, el)
    const ro = new ResizeObserver(() => fitTerminal(id))
    ro.observe(el)
    return () => {
      ro.disconnect()
      detachTerminal(id, el)
    }
  }, [id])

  useEffect(() => {
    if (focused) focusTerminal(id)
  }, [focused, id])

  return (
    <section
      data-testid="pane"
      data-session={id}
      data-state={status.state}
      data-focused={focused ? 'true' : 'false'}
      onMouseDown={() => focus(id)}
      className={cx(
        '@container group relative flex min-h-0 min-w-0 flex-col overflow-hidden rounded-[11px] border bg-term transition-[border-color,box-shadow] duration-200 animate-fade-up',
        waiting
          ? 'border-st-waiting/55 shadow-[0_0_0_1px_rgba(251,191,36,0.18),0_0_28px_-10px_rgba(251,191,36,0.55)]'
          : focused
            ? 'border-accent/45 shadow-[0_0_0_1px_rgba(45,212,191,0.12)]'
            : 'border-line hover:border-line-strong'
      )}
    >
      <header
        className={cx(
          'flex h-[38px] shrink-0 items-center gap-2 border-b px-2.5 @max-[20rem]:gap-1 @max-[20rem]:px-1.5',
          waiting ? 'border-st-waiting/25 bg-st-waiting/[0.05]' : 'border-line bg-panel/60'
        )}
      >
        <span className="shrink-0 @max-[12rem]:hidden">
          <AgentBadge kind={session.agent} size={18} />
        </span>
        <span
          data-testid="pane-title"
          className={cx(
            'hidden min-w-0 shrink truncate whitespace-nowrap font-mono text-[12.5px] font-medium text-fg @[20rem]:inline',
            // The short name of an agent leaves room for the project here. A longer title or a budget warning does not.
            severalProjects && !overBudget && session.title === agentDefinition(session.agent).short && '@[26rem]:shrink-0'
          )}
        >
          {session.title}
        </span>
        <StatusChip status={status} now={now} elapsedClassName="hidden @[26rem]:inline" />
        {overBudget && (
          <span
            data-testid={`pane-budget-${id}`}
            className="hidden shrink-0 rounded-full border border-st-waiting/40 bg-st-waiting/10 px-2 py-0.5 text-[10.5px] font-medium text-st-waiting @[24rem]:inline-flex"
          >
            Over budget
          </span>
        )}
        {(session.agent === 'claude' || session.agent === 'codex') && (
          // In a very narrow pane the project comes first, and the sign-in is in the menu of the pane.
          <div className="hidden @[24rem]:contents">
            <AccountPicker session={session} compact={severalProjects} />
          </div>
        )}
        {session.signals === 'output' && session.agent !== 'shell' && (
          <span className="hidden shrink-0 whitespace-nowrap text-[10.5px] text-faint @[40rem]:inline" title="This agent offers no status events, so Regatta reads its screen.">
            basic signals
          </span>
        )}
        {severalProjects ? (
          <span
            data-testid="pane-project"
            className="hidden min-w-0 max-w-[11rem] truncate text-[11px] text-faint @[22rem]:ml-1 @[22rem]:inline"
            title={session.project && session.project !== session.cwd ? `${session.project}\nRuns in ${session.cwd}` : session.cwd}
          >
            {projectName}
          </span>
        ) : (
          <span className="ml-1 hidden min-w-0 truncate text-[11px] text-faint @[30rem]:inline" title={session.cwd}>
            {basename(session.cwd)}
          </span>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-0.5 opacity-70 transition-opacity group-hover:opacity-100">
          <Popover
            align="end"
            testId="pane-actions-menu"
            button={({ toggle, open }) => (
              <IconButton onClick={toggle} active={open} title="More" aria-label="Pane actions">
                <Ellipsis size={15} />
              </IconButton>
            )}
          >
            {(close) => (
              <div>
                <div className="@[20rem]:hidden">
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
                </div>
                {overBudget && <div className="px-2 py-1 text-[11px] font-medium text-st-waiting @[24rem]:hidden">Over budget</div>}
                <MenuItem
                  icon={<ClipboardCopy size={14} />}
                  label="Copy everything shown"
                  onClick={() => {
                    void navigator.clipboard.writeText(terminalText(id))
                    close()
                  }}
                />
                <MenuItem
                  icon={<Eraser size={14} />}
                  label="Clear the screen"
                  onClick={() => {
                    clearTerminal(id)
                    close()
                  }}
                />
                {session.agent !== 'shell' && (
                  <MenuItem
                    icon={<History size={14} />}
                    label="Checkpoints…"
                    hint="roll back a step"
                    onClick={() => {
                      close()
                      useUi.getState().openCheckpoints(id)
                    }}
                  />
                )}
                <MenuItem
                  icon={<RotateCcw size={14} />}
                  label={`Restart ${agentDefinition(session.agent).name}`}
                  onClick={() => {
                    close()
                    void restartSession(id)
                  }}
                />
                {(session.agent === 'claude' || session.agent === 'codex') && (
                  <div className="@[24rem]:hidden">
                    <AccountPicker session={session} inMenu />
                  </div>
                )}
                {!ended && (
                  <MenuItem
                    icon={<Square size={13} />}
                    label="Stop the process"
                    onClick={() => {
                      close()
                      void bridge.invoke('session:kill', id)
                    }}
                  />
                )}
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
          <IconButton
            onClick={() => toggleMaximize(id)}
            title={maximizedId === id ? 'Restore' : 'Maximize'}
            aria-label={maximizedId === id ? 'Restore pane' : 'Maximize pane'}
            className="@max-[20rem]:hidden"
          >
            {maximizedId === id ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
          </IconButton>
          <SmallNewPane preferredProject={projectPath} open={newPaneOpen} onOpenChange={setNewPaneOpen} />
          <IconButton onClick={() => void removeSession(id)} title="Close pane" aria-label="Close pane">
            <X size={14} />
          </IconButton>
        </div>
      </header>
      <div ref={body} className="relative min-h-0 flex-1" />
      {session.limit && <RelayCard session={session} />}
      {session.saving && !ended && (
        <div
          data-testid="pane-saving"
          role="status"
          className="pointer-events-none absolute inset-x-3 bottom-3 rounded-lg border border-line-strong bg-raised/95 px-3 py-2 text-[12px] text-muted shadow-xl backdrop-blur animate-fade-up"
        >
          Making an undo point before {agentDefinition(session.agent).name} starts.
        </div>
      )}
      {(session.notice || ended) && (
        <div className={cx('absolute inset-x-3 bottom-3 flex flex-col gap-2', ended ? 'max-h-1/2' : 'max-h-1/3')}>
          {session.notice && (
            <div
              data-testid="pane-notice"
              role="status"
              className="min-h-0 overflow-y-auto rounded-lg border border-line-strong bg-raised/95 px-3 py-2 text-[12px] shadow-xl backdrop-blur animate-fade-up"
            >
              <div className="flex flex-wrap items-center gap-2">
                <span className="min-w-48 flex-1 text-muted">{session.notice.text}</span>
                {session.notice.send && (
                  <Button variant="outline" size="sm" data-testid="pane-notice-send" onClick={() => void bridge.invoke('relay:sendBrief', id)}>
                    Send brief
                  </Button>
                )}
                {session.notice.brief !== undefined && (
                  <CopyButton text={session.notice.brief} label="Copy brief" testId="pane-notice-copy" />
                )}
                <button
                  type="button"
                  data-testid="pane-notice-close"
                  className="shrink-0 text-muted hover:text-fg"
                  onClick={() => void bridge.invoke('session:notice', id, null)}
                >
                  Close
                </button>
              </div>
              {session.notice.brief !== undefined && (
                <div className="mt-1 whitespace-pre-wrap text-muted">{session.notice.brief}</div>
              )}
            </div>
          )}
          {ended && (
            <div className="flex shrink-0 items-center gap-2 rounded-lg border border-line-strong bg-raised/95 px-3 py-2 text-[12px] shadow-xl backdrop-blur animate-fade-up">
              <span className="text-muted">
                {agentDefinition(session.agent).name} {status.state === 'done' ? 'finished' : 'stopped'} ({status.reason}).
              </span>
              <button type="button" className="ml-auto font-medium text-accent hover:text-accent-bright" onClick={() => void restartSession(id)}>
                Restart
              </button>
              <button type="button" className="text-muted hover:text-fg" onClick={() => void removeSession(id)}>
                Close
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  )
}

function SmallNewPane({
  preferredProject,
  open,
  onOpenChange
}: {
  preferredProject: string
  open?: boolean
  onOpenChange?: (open: boolean) => void
}): React.JSX.Element {
  return <NewPaneMenu compact preferredProject={preferredProject} open={open} onOpenChange={onOpenChange} />
}
