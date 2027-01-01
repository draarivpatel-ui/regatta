// Settings > General.

import { useCallback, useEffect, useRef, useState } from 'react'
import { useSessions } from '../../store/sessions'
import { useUi } from '../../store/ui'
import { Button } from '../../components/ui'
import { Toggle } from './Toggle'
import { SectionTitle, type SectionProps } from './common'

function ProjectSetupCommand({ prefs, onPatch, root }: SectionProps & { root: string }): React.JSX.Element {
  const saved = prefs?.projectSetupCommands?.[root] ?? ''
  const [text, setText] = useState(saved)
  const [dirty, setDirty] = useState(false)
  const latest = useRef(saved)
  const dirtyRef = useRef(false)
  const saveRef = useRef<(value: string) => void>(() => undefined)

  const save = useCallback(
    (value: string) => {
      if (!prefs || !root) return
      const command = value.trim()
      const next = { ...(prefs.projectSetupCommands ?? {}) }
      if (command) next[root] = command
      else delete next[root]
      dirtyRef.current = false
      setDirty(false)
      onPatch({ projectSetupCommands: next })
    },
    [prefs, onPatch, root]
  )
  saveRef.current = save

  useEffect(() => {
    if (!dirtyRef.current && latest.current !== saved) {
      latest.current = saved
      setText(saved)
    }
  }, [saved])

  useEffect(() => {
    if (!dirty) return
    const timer = setTimeout(() => saveRef.current(latest.current), 450)
    return () => clearTimeout(timer)
  }, [dirty, text])

  useEffect(
    () => () => {
      if (dirtyRef.current) saveRef.current(latest.current)
    },
    []
  )

  const change = (next: string): void => {
    latest.current = next
    dirtyRef.current = true
    setText(next)
    setDirty(true)
  }
  const saveNow = (): void => {
    if (dirtyRef.current) saveRef.current(latest.current)
  }

  return (
    <input
      data-testid="settings-project-setup"
      aria-label="Setup command for isolated panes"
      value={text}
      disabled={prefs === null || root === ''}
      onChange={(e) => change(e.target.value)}
      onBlur={saveNow}
      onKeyDown={(e) => {
        if (e.key === 'Enter') saveNow()
      }}
      placeholder="npm install"
      spellCheck={false}
      className="h-8 w-[240px] shrink-0 rounded-md border border-line-strong bg-raised px-2 font-mono text-[12px] text-fg outline-none placeholder:text-faint focus:border-accent disabled:opacity-60"
    />
  )
}

export function GeneralSection({ prefs, onPatch }: SectionProps): React.JSX.Element {
  const workspace = useSessions((s) => s.workspace)
  const quiet = prefs?.quietAfterSec ?? 8
  return (
    <div className="max-w-[520px]">
      <SectionTitle>General</SectionTitle>
      <div className="mt-4">
        <p className="text-[13px] font-medium">Project folder</p>
        <div className="mt-1.5 flex items-center gap-3">
          <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-muted" data-testid="settings-workspace-path">
            {workspace?.root ?? 'No folder chosen'}
          </span>
          <Button
            variant="subtle"
            size="sm"
            data-testid="settings-change-workspace"
            onClick={() => void useSessions.getState().pickWorkspace()}
          >
            Change
          </Button>
        </div>
      </div>
      <div className="mt-5 flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <p className="text-[13px] font-medium">Setup command for isolated panes</p>
        </div>
        <ProjectSetupCommand key={workspace?.canonicalRoot ?? workspace?.root ?? ''} prefs={prefs} onPatch={onPatch} root={workspace?.canonicalRoot ?? workspace?.root ?? ''} />
      </div>
      <div className="mt-5 flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <p className="text-[13px] font-medium">Ask before closing a pane</p>
          <p className="mt-0.5 text-[12px] leading-relaxed text-muted">Confirm before a pane and its process go away.</p>
        </div>
        <Toggle
          checked={prefs?.confirmClosePane ?? false}
          onChange={(next) => onPatch({ confirmClosePane: next })}
          testId="pref-confirm-close"
          label="Ask before closing a pane"
          disabled={prefs === null}
        />
      </div>
      <div className="mt-5 flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <p className="text-[13px] font-medium">Bring my panes back when Regatta opens</p>
        </div>
        <Toggle
          checked={prefs?.returnPanes === true}
          onChange={(next) => onPatch({ returnPanes: next })}
          testId="pref-return-panes"
          label="Bring my panes back when Regatta opens"
          disabled={prefs === null}
        />
      </div>
      <div className="mt-5 flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <p className="text-[13px] font-medium">Welcome</p>
          <p className="mt-0.5 text-[12px] leading-relaxed text-muted">The three step introduction from the first run.</p>
        </div>
        <Button
          variant="subtle"
          size="sm"
          data-testid="settings-show-welcome"
          onClick={() => useUi.getState().openOverlay('welcome')}
        >
          Show the welcome again
        </Button>
      </div>
      <div className="mt-5">
        <p className="text-[13px] font-medium">Mark an agent quiet after</p>
        <div className="mt-1.5 flex items-center gap-2">
          <Button
            variant="subtle"
            size="sm"
            data-testid="pref-quiet-minus"
            disabled={prefs === null || quiet <= 4}
            onClick={() => onPatch({ quietAfterSec: Math.max(4, quiet - 1) })}
            aria-label="Decrease quiet delay"
          >
            -
          </Button>
          <span className="min-w-[86px] text-center text-[12.5px] tabular-nums" data-testid="pref-quiet-after">
            {quiet} seconds
          </span>
          <Button
            variant="subtle"
            size="sm"
            data-testid="pref-quiet-plus"
            disabled={prefs === null || quiet >= 60}
            onClick={() => onPatch({ quietAfterSec: Math.min(60, quiet + 1) })}
            aria-label="Increase quiet delay"
          >
            +
          </Button>
        </div>
        <p className="mt-1.5 text-[12px] leading-relaxed text-muted">New panes use the new value right away.</p>
      </div>
    </div>
  )
}
