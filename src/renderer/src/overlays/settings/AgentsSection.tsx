// Settings > Agents: the CLIs found on this computer, custom command line agents, and sign-ins per CLI.

import { useState } from 'react'
import { isCustomAgentKind, registerAgentDefinitions } from '@shared/agents'
import type { CustomAgentKind } from '@shared/types'
import { useAgentSearch } from '../../store/agentSearch'
import { useSessions } from '../../store/sessions'
import { useAccounts } from '../../store/accounts'
import { AgentBadge } from '../../components/marks'
import { Button } from '../../components/ui'
import { bridge } from '../../lib/bridge'
import { cleanError } from '../../lib/format'
import { AgentSearchNews } from '../AgentSearchNews'
import { SectionTitle } from './common'
import { CliCard } from './agents/CliCard'

const INPUT = 'h-8 min-w-0 rounded-md border border-line bg-panel px-2.5 text-[12.5px] text-fg outline-none focus:border-accent/50'

interface Draft {
  id?: CustomAgentKind
  name: string
  command: string
  argsText: string
}

const blank = (): Draft => ({ name: '', command: '', argsText: '' })

export function AgentsSection(): React.JSX.Element {
  const agents = useSessions((s) => s.agents)
  const { accounts, load, error } = useAccounts()
  const { running, search } = useAgentSearch()
  const [loaded, setLoaded] = useState(false)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [confirming, setConfirming] = useState<CustomAgentKind | null>(null)
  const [busy, setBusy] = useState(false)
  const [customError, setCustomError] = useState<string | null>(null)

  if (!loaded) {
    load()
    setLoaded(true)
  }

  const replaceAgents = (next: typeof agents): void => {
    registerAgentDefinitions(next)
    useSessions.setState({ agents: next })
  }
  const save = async (): Promise<void> => {
    if (!draft || busy) return
    setBusy(true)
    setCustomError(null)
    try {
      const args = draft.argsText.split(/\r?\n/).filter((arg) => arg.length > 0)
      replaceAgents(await bridge.invoke('agents:saveCustom', { id: draft.id, name: draft.name, command: draft.command, args }))
      setDraft(null)
    } catch (err) {
      setCustomError(cleanError(err))
    } finally {
      setBusy(false)
    }
  }
  const remove = async (kind: CustomAgentKind): Promise<void> => {
    if (busy) return
    setBusy(true)
    setCustomError(null)
    try {
      replaceAgents(await bridge.invoke('agents:removeCustom', kind))
      setConfirming(null)
      if (draft?.id === kind) setDraft(null)
    } catch (err) {
      setCustomError(cleanError(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <div className="flex items-center gap-3">
          <div className="min-w-0 flex-1">
            <SectionTitle>Agents</SectionTitle>
            <p className="mt-1 text-[12.5px] text-muted">CLIs found on this computer.</p>
          </div>
          <Button variant="subtle" size="sm" data-testid="settings-custom-add" onClick={() => setDraft(blank())}>
            Add agent
          </Button>
          <Button variant="subtle" size="sm" data-testid="settings-rescan" onClick={() => void search()} disabled={running}>
            {running ? 'Scanning' : 'Scan again'}
          </Button>
        </div>
        <AgentSearchNews className="mt-2" />
        <div className="mt-3 space-y-1.5">
          {agents.map((a) => (
            <div key={a.kind}>
              <div data-testid="settings-agent-row" data-agent={a.kind} className="flex items-center gap-3 rounded-lg border border-line bg-panel px-3 py-2">
                <AgentBadge kind={a.kind} size={20} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-baseline gap-2">
                    <span className="truncate text-[12.5px] font-medium">{a.name}</span>
                    <span className="shrink-0 text-[11px] text-faint">{a.version ?? (a.installed ? (a.kind === 'shell' ? 'your shell' : 'Found') : 'Not found')}</span>
                  </div>
                  {a.path && <p className="mt-0.5 truncate font-mono text-[11px] text-muted">{a.path}</p>}
                  {!a.path && isCustomAgentKind(a.kind) && <p className="mt-0.5 truncate font-mono text-[11px] text-muted">{a.command}</p>}
                </div>
                {isCustomAgentKind(a.kind) && (
                  <div className="flex shrink-0 items-center gap-1">
                    <Button
                      variant="ghost"
                      size="sm"
                      data-testid="settings-custom-edit"
                      data-agent={a.kind}
                      onClick={() => { setConfirming(null); setDraft({ id: a.kind as CustomAgentKind, name: a.name, command: a.command, argsText: a.args.join('\n') }) }}
                    >
                      Edit
                    </Button>
                    <Button variant="ghost" size="sm" data-testid="settings-custom-remove" data-agent={a.kind} onClick={() => setConfirming(a.kind as CustomAgentKind)}>
                      Remove
                    </Button>
                  </div>
                )}
              </div>
              {confirming === a.kind && (
                <div className="mt-1.5 flex items-center gap-2 rounded-md border border-line-strong bg-raised px-2 py-1.5" data-testid="settings-custom-remove-question">
                  <span className="min-w-0 flex-1 text-[12px] text-muted">Remove {a.name}?</span>
                  <Button variant="subtle" size="sm" data-testid="settings-custom-remove-confirm" disabled={busy} onClick={() => void remove(a.kind as CustomAgentKind)}>
                    Remove
                  </Button>
                  <Button variant="ghost" size="sm" data-testid="settings-custom-remove-keep" onClick={() => setConfirming(null)}>
                    Keep
                  </Button>
                </div>
              )}
            </div>
          ))}
        </div>
        {customError && !draft && <p role="alert" data-testid="settings-custom-error" className="mt-2 text-[12px] text-st-failed">{customError}</p>}
        {draft && (
          <div data-testid="settings-custom-form" className="mt-3 space-y-3 rounded-lg border border-line bg-panel p-3">
            <div className="grid grid-cols-2 gap-3">
              <label className="block text-[12.5px] font-medium">Name
                <input data-testid="settings-custom-name" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} className={`${INPUT} mt-1.5 w-full`} />
              </label>
              <label className="block text-[12.5px] font-medium">Command
                <input data-testid="settings-custom-command" value={draft.command} onChange={(e) => setDraft({ ...draft, command: e.target.value })} className={`${INPUT} mt-1.5 w-full font-mono text-[12px]`} />
              </label>
            </div>
            <label className="block text-[12.5px] font-medium">Arguments, one per line
              <textarea data-testid="settings-custom-args" value={draft.argsText} onChange={(e) => setDraft({ ...draft, argsText: e.target.value })} rows={3} className={`${INPUT} mt-1.5 h-auto w-full resize-none py-2 font-mono text-[12px]`} />
            </label>
            {customError && <p role="alert" data-testid="settings-custom-error" className="text-[12px] text-st-failed">{customError}</p>}
            <div className="flex justify-end gap-2">
              <Button variant="ghost" size="sm" data-testid="settings-custom-cancel" onClick={() => setDraft(null)}>Cancel</Button>
              <Button variant="accent" size="sm" data-testid="settings-custom-save" disabled={busy || !draft.name.trim() || !draft.command.trim()} onClick={() => void save()}>
                {busy ? 'Saving' : draft.id ? 'Save agent' : 'Add agent'}
              </Button>
            </div>
          </div>
        )}
      </div>

      <div>
        <SectionTitle>Your sign-ins</SectionTitle>
        <p className="mt-1 text-[12.5px] text-muted">Saved sign-ins for Claude Code and Codex. Each gets its own config folder.</p>
        {error && <p role="alert" className="mt-2 text-[12px] text-st-failed">{error}</p>}
        <CliCard cli="claude" accounts={accounts} />
        <CliCard cli="codex" accounts={accounts} />
      </div>
    </div>
  )
}
