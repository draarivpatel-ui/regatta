// Checkpoints of one pane or of the whole project: roll back an agent step, then redo.

import { useCallback, useEffect, useRef, useState } from 'react'
import { ChevronRight, RotateCcw, Undo2 } from 'lucide-react'
import { agentDefinition } from '@shared/agents'
import type { CheckpointStep, RollbackFile, RollbackResult } from '@shared/checkpoints'
import { bridge } from '../lib/bridge'
import { basename, cleanError, paneFolder, projectLabel } from '../lib/format'
import { useSessions } from '../store/sessions'
import { useUi } from '../store/ui'
import { SlideOver } from '../components/overlay'
import { AgentBadge } from '../components/marks'
import { Button, cx } from '../components/ui'
import { fileLabel, leftOutNote, planText, stepTime, viewResult, viewStep } from './checkpoints/state'

type Scope = 'pane' | 'project'
const SCOPES: { id: Scope; label: string }[] = [
  { id: 'pane', label: 'This pane' },
  { id: 'project', label: 'Whole project' }
]

/** "3 files +21 -25" for a step or a result's file list. */
function totals(files: { added: number; removed: number }[]): string {
  const added = files.reduce((sum, f) => sum + f.added, 0)
  const removed = files.reduce((sum, f) => sum + f.removed, 0)
  const count = files.length === 1 ? '1 file' : `${files.length} files`
  return `${count} +${added} -${removed}`
}

function ActionBadge({ file }: { file: RollbackFile }): React.JSX.Element {
  const tone =
    file.action === 'kept'
      ? file.error
        ? 'border-st-failed/40 text-st-failed'
        : 'border-st-waiting/40 text-st-waiting'
      : file.action === 'restored'
        ? 'border-st-idle/40 text-st-idle'
        : 'border-line-strong text-muted'
  return (
    <span data-testid="checkpoint-file-action" className={cx('inline-block max-w-full break-words rounded-md border px-1.5 py-px text-[10.5px] font-medium leading-4', tone)}>
      {fileLabel(file)}
    </span>
  )
}

function FileRow({ file }: { file: RollbackFile | { path: string; added: number; removed: number } }): React.JSX.Element {
  const later = 'action' in file ? file.later : undefined
  return (
    <div className="py-0.5">
      <div className="flex items-center gap-2 text-[12px]">
        <span data-testid="checkpoint-file-name" className="min-w-[12ch] flex-1 truncate font-mono text-fg" title={file.path}>
          {file.path}
        </span>
        <span className="shrink-0 font-mono text-[11px] text-st-idle">+{file.added}</span>
        <span className="shrink-0 font-mono text-[11px] text-st-failed">-{file.removed}</span>
      </div>
      {'action' in file && (
        <div className="mt-0.5">
          <ActionBadge file={file} />
        </div>
      )}
      {later && (
        <p data-testid="checkpoint-later" className="truncate text-[11px] text-muted" title={later.folder ? `${later.label} (${later.folder})` : later.label}>
          {stepTime(later.endedAt, Date.now())} · {later.folder && `in ${basename(later.folder)} · `}
          {later.label}
        </p>
      )}
    </div>
  )
}

/** What the checkpoint does not hold. Beside the question and the result too, or a roll back looks as if it took back everything. */
function LeftOutLine({ note, testId, className }: { note: NonNullable<ReturnType<typeof leftOutNote>>; testId: string; className: string }): React.JSX.Element {
  return (
    <p data-testid={testId} className={cx('leading-relaxed [overflow-wrap:anywhere]', className, note.quiet ? 'text-muted' : 'text-st-waiting')}>
      {note.text}
    </p>
  )
}

function StepRow({
  step,
  whole,
  confirming,
  plan,
  open,
  busy,
  onOpen,
  onRollback,
  onConfirm,
  onCancel,
  onRedo,
  onRetry
}: {
  step: CheckpointStep
  /** Among the steps of the whole project: says which agent it was, and shows its files on request. */
  whole: boolean
  confirming: boolean
  /** What the roll back would do, once the engine has looked. */
  plan: RollbackResult | null
  /** In the project list: its files are open. */
  open: boolean
  busy: boolean
  onOpen: (open: boolean) => void
  onRollback: () => void
  onConfirm: () => void
  onCancel: () => void
  onRedo: () => void
  onRetry: () => void
}): React.JSX.Element {
  const view = viewStep(step)
  const leftOut = leftOutNote(step)
  const asking = confirming && (view.canRollback || view.canRetry)
  const ask = useRef<HTMLButtonElement>(null)
  const planned = plan && !plan.refused ? planText(plan.files) : null
  // An agent this version does not know can be in the saved list.
  const agent = agentDefinition(step.agent)
  const name = `checkpoint-label-${step.id}`
  return (
    <div role="listitem" data-testid="checkpoint-step" className="rounded-lg border border-line px-3 py-2.5">
      <div className="flex items-start gap-2">
        {whole && agent && (
          <span aria-hidden="true" className="mt-px flex">
            <AgentBadge kind={step.agent} size={18} />
          </span>
        )}
        <div className="min-w-0 flex-1">
          <p id={name} className="truncate text-[12.5px] font-medium text-fg" title={step.label}>
            {step.label}
          </p>
          <p className="mt-0.5 text-[11px] text-faint">
            {stepTime(step.endedAt, Date.now())} · {whole && `${agent?.name ?? step.agent} · `}
            {step.folder && <span title={step.folder}>in {basename(step.folder)} · </span>}
            {whole && step.files.length > 0 ? (
              <button
                type="button"
                data-testid="checkpoint-files"
                aria-expanded={open}
                aria-describedby={name}
                onClick={() => onOpen(!open)}
                className="inline-flex items-center gap-0.5 rounded outline-none transition-colors hover:text-fg focus-visible:ring-2 focus-visible:ring-accent/50"
              >
                {totals(step.files)}
                <ChevronRight size={11} className={cx('transition-transform', open && 'rotate-90')} />
              </button>
            ) : (
              totals(step.files)
            )}
          </p>
        </div>
        {step.rolledBack && (
          <span className="mt-0.5 shrink-0 rounded-full border border-st-waiting/40 px-1.5 py-px text-[10.5px] font-medium text-st-waiting">
            {step.partial || step.waiting || step.staying ? 'partly rolled back' : 'rolled back'}
          </span>
        )}
      </div>

      {view.blocked && (
        <p data-testid="checkpoint-blocked" className="mt-2 rounded-md border border-st-waiting/40 bg-st-waiting/[0.06] px-2 py-1.5 text-[11.5px] leading-relaxed text-st-waiting">
          <span className="font-medium">{view.blocked.heading}: </span>
          {view.blocked.text}
        </p>
      )}
      {view.partialNote && (
        <p data-testid="checkpoint-partial" className="mt-2 text-[11.5px] leading-relaxed text-st-waiting">
          {view.partialNote}
        </p>
      )}
      {leftOut && !asking && <LeftOutLine note={leftOut} testId="checkpoint-left-out" className="mt-2 text-[11.5px]" />}
      {step.unsaved && (
        <p data-testid="checkpoint-unsaved" className="mt-2 text-[11.5px] leading-relaxed text-st-waiting">
          Not saved. Regatta keeps this step only until it closes.
        </p>
      )}

      {step.files.length > 0 && (!whole || open) && (
        <div className="mt-2 border-t border-line pt-1.5">
          {step.files.map((f) => (
            <FileRow key={f.path} file={f} />
          ))}
        </div>
      )}

      {(view.canRollback || view.canRedo || view.canRetry) && (
        <div className="mt-1.5 flex items-center gap-2">
          {view.canRollback && (
            <Button variant="outline" size="sm" ref={ask} aria-describedby={name} data-testid="checkpoint-rollback" disabled={busy} onClick={onRollback}>
              <RotateCcw size={13} />
              Roll back
            </Button>
          )}
          {view.canRetry && (
            <Button variant="outline" size="sm" ref={view.canRollback ? undefined : ask} aria-describedby={name} data-testid="checkpoint-retry" disabled={busy} onClick={onRetry}>
              <RotateCcw size={13} />
              Retry
            </Button>
          )}
          {view.canRedo && (
            <Button variant="subtle" size="sm" aria-describedby={name} data-testid="checkpoint-redo" disabled={busy} onClick={onRedo}>
              <Undo2 size={13} />
              Redo
            </Button>
          )}
        </div>
      )}

      {asking && (
        <div role="group" aria-label="Roll back" className="mt-2 rounded-lg border border-line-strong bg-panel/60 p-2.5">
          <p role="status" data-testid="checkpoint-plan" className={cx('text-[12px] leading-relaxed [overflow-wrap:anywhere]', plan?.refused ? 'text-st-waiting' : 'text-muted')}>
            {plan?.refused ?? planned?.text ?? 'Checking the files…'}
          </p>
          {plan?.unrecorded && (
            <p data-testid="checkpoint-unrecorded" className="mt-1 text-[12px] leading-relaxed text-st-waiting [overflow-wrap:anywhere]">
              {plan.unrecorded}
            </p>
          )}
          {plan?.innerWork && (
            <p data-testid="checkpoint-inner-work" className="mt-1 text-[12px] leading-relaxed text-st-waiting [overflow-wrap:anywhere]">
              {plan.innerWork}
            </p>
          )}
          {leftOut && <LeftOutLine note={leftOut} testId="checkpoint-plan-left-out" className="mt-1 text-[12px]" />}
          {planned && (
            <div className="mt-2 border-t border-line pt-1.5">
              {plan!.files.map((f) => (
                <FileRow key={f.path} file={f} />
              ))}
            </div>
          )}
          <div className="mt-2.5 flex items-center justify-end gap-2">
            <Button
              variant="ghost"
              size="sm"
              data-testid="checkpoint-cancel"
              onClick={() => {
                onCancel()
                ask.current?.focus()
              }}
            >
              Cancel
            </Button>
            <Button variant="accent" size="sm" data-testid="checkpoint-confirm" disabled={busy || !planned?.changes.length} onClick={onConfirm}>
              Roll back
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}

function ResultCard({
  result,
  leftOut,
  busy,
  onRedo,
  onRetry,
  onDeleteAll
}: {
  result: RollbackResult
  /** What the step changed that a roll back does not bring back. */
  leftOut: ReturnType<typeof leftOutNote>
  busy: boolean
  onRedo: () => void
  onRetry: () => void
  onDeleteAll: () => void
}): React.JSX.Element {
  const view = viewResult(result)
  // A step further down in the list can have been the one: bring the answer into view, and to a screen reader.
  const card = useRef<HTMLDivElement>(null)
  useEffect(() => card.current?.focus(), [result])
  if (view.refusal) {
    return (
      <div ref={card} tabIndex={-1} role="group" aria-label={`Nothing was changed. ${view.refusal}`} data-testid="checkpoint-refused" className="mb-1 outline-none rounded-lg border border-st-waiting/40 bg-st-waiting/[0.06] px-3 py-2.5">
        <p className="text-[12.5px] font-medium text-fg">Nothing was changed</p>
        <p className="mt-0.5 text-[11.5px] leading-relaxed text-st-waiting">{view.refusal}</p>
        {result.deletes !== undefined && (
          <div className="mt-2.5 flex justify-end">
            <Button variant="outline" size="sm" data-testid="checkpoint-delete-all" disabled={busy} onClick={onDeleteAll}>
              Delete {result.deletes === 1 ? '1 file' : `${result.deletes} files`}
            </Button>
          </div>
        )}
      </div>
    )
  }
  return (
    <div ref={card} tabIndex={-1} role="group" aria-label={[result.summary, result.unrecorded, result.innerWork, leftOut?.text].filter(Boolean).join('. ')} data-testid="checkpoint-result" className="mb-1 outline-none rounded-lg border border-accent/30 bg-accent/[0.06] px-3 py-2.5">
      <p className="text-[12.5px] font-medium text-fg">{result.summary}</p>
      {result.verified && <p className="mt-0.5 text-[11px] text-st-idle">Every rewound file was read back and matched.</p>}
      {result.unrecorded && (
        <p data-testid="checkpoint-unrecorded" className="mt-0.5 text-[11.5px] leading-relaxed text-st-waiting [overflow-wrap:anywhere]">
          {result.unrecorded}
        </p>
      )}
      {result.innerWork && (
        <p data-testid="checkpoint-inner-work" className="mt-0.5 text-[11.5px] leading-relaxed text-st-waiting [overflow-wrap:anywhere]">
          {result.innerWork}
        </p>
      )}
      {leftOut && <LeftOutLine note={leftOut} testId="checkpoint-result-left-out" className="mt-0.5 text-[11.5px]" />}
      <div className="mt-2 border-t border-line pt-1.5">
        {result.files.map((f) => (
          <FileRow key={f.path} file={f} />
        ))}
      </div>
      <p className="mt-2 text-[11px] text-faint">Your HEAD, index and branches were not touched.</p>
      {(view.canRedo || view.retry) && (
        <div className="mt-2.5 flex items-center justify-end gap-2">
          {view.retry && (
            <Button variant="outline" size="sm" data-testid="checkpoint-retry" disabled={busy} onClick={onRetry}>
              <RotateCcw size={13} />
              Retry
            </Button>
          )}
          {view.canRedo && (
            <Button variant="subtle" size="sm" data-testid="checkpoint-redo" disabled={busy} onClick={onRedo}>
              <Undo2 size={13} />
              Redo
            </Button>
          )}
        </div>
      )}
    </div>
  )
}

/** A request that threw (for example the step is gone) is shown as a refusal, never as a silent nothing. */
function failedResult(stepId: string, err: unknown): RollbackResult {
  const reason = cleanError(err)
  return { stepId, files: [], verified: false, summary: reason, refused: reason }
}

export function CheckpointsPanel({ onClose }: { onClose: () => void }): React.JSX.Element {
  const sessionId = useUi((s) => s.checkpointsFor)
  const session = useSessions((s) => (sessionId ? s.sessions[sessionId] : undefined))
  const workspace = useSessions((s) => s.workspace?.root)
  const panes = useSessions((s) => s.sessions)
  const cwd = session?.cwd ?? workspace

  // Null until the first answer: a pane without steps of its own begins with those of the project.
  const [scope, setScope] = useState<Scope | null>(null)
  /** A scope the person clicked. Only an automatic project scope may change into the pane's own. */
  const [chosen, setChosen] = useState<Scope | null>(null)
  /** Project steps whose files are open. While one is, the list does not jump away under the reader. */
  const [openSteps, setOpenSteps] = useState<string[]>([])
  const [steps, setSteps] = useState<CheckpointStep[]>([])
  /** The step the user is asked about, with the plan of its roll back. */
  const [asked, setAsked] = useState<{ id: string; plan: RollbackResult | null } | null>(null)
  const [result, setResult] = useState<RollbackResult | null>(null)
  const [agreed, setAgreed] = useState<string[]>()
  const [busy, setBusy] = useState(false)
  const latest = useRef(0)
  const body = useRef<HTMLDivElement>(null)
  /** True while jumping away would take the person's question or open files away. */
  const scopeHeld = asked !== null || openSteps.length > 0

  const refresh = useCallback(async () => {
    const turn = ++latest.current
    try {
      const own = sessionId && chosen !== 'project' ? await bridge.invoke('checkpoints:list', sessionId) : []
      const wanted = chosen ?? (own.length > 0 && (scope !== 'project' || !scopeHeld) ? 'pane' : scope ?? 'project')
      const next = wanted === 'project' && cwd ? await bridge.invoke('checkpoints:project', cwd) : own
      if (turn !== latest.current) return
      setSteps(next)
      setScope(wanted)
    } catch {
      // main is not answering yet; the next change event will retry
    }
  }, [sessionId, cwd, scope, chosen, scopeHeld])

  useEffect(() => {
    void refresh()
    return bridge.on('checkpoints:changed', (payload) => {
      if (scope !== 'pane' || payload.sessionId === sessionId) void refresh()
    })
  }, [sessionId, scope, refresh])

  // The keyboard goes on in here and not in what is behind it.
  useEffect(() => body.current?.focus(), [])

  const ask = async (stepId: string): Promise<void> => {
    setAsked({ id: stepId, plan: null })
    const plan = await bridge.invoke('checkpoints:preview', stepId).catch((err: unknown) => failedResult(stepId, err))
    setAsked((now) => (now?.id === stepId ? { id: stepId, plan } : now))
  }

  /** `agreed`: the files the user was shown as going back. Without it this finishes a roll back that was agreed to. */
  const doRollback = async (stepId: string, agreed?: string[], deleteAll = false): Promise<void> => {
    setBusy(true)
    try {
      const res = await bridge.invoke('checkpoints:rollback', stepId, deleteAll, agreed)
      setResult(res)
      await refresh()
    } catch (err) {
      setResult(failedResult(stepId, err))
    } finally {
      // Kept for the second question, whether nearly every file may be deleted.
      setAgreed(agreed)
      setAsked(null)
      setBusy(false)
    }
  }

  const doRedo = async (stepId: string): Promise<void> => {
    setBusy(true)
    try {
      const res = await bridge.invoke('checkpoints:redo', stepId)
      setResult(res)
      await refresh()
    } catch (err) {
      setResult(failedResult(stepId, err))
    } finally {
      setBusy(false)
    }
  }

  const undone = result && result.direction !== 'redo' ? steps.find((s) => s.id === result.stepId) : undefined
  const projects = [...new Set([...(workspace ? [workspace] : []), ...Object.values(panes).map((pane) => pane.project ?? pane.cwd)])]
  const severalProjects = projects.length > 1
  const place = session ? (session.project ?? session.cwd) : cwd
  const placeName = session ? paneFolder(session, projects) : place ? (severalProjects ? projectLabel(place, projects) : basename(place)) : undefined
  const subtitle = session && placeName ? `${agentDefinition(session.agent).name} in ${placeName}` : placeName

  return (
    <SlideOver title="Checkpoints" subtitle={subtitle} onClose={onClose} testId="checkpoints-panel">
      <div ref={body} tabIndex={-1} className="outline-none">
        {cwd && (
          <div className="flex items-center gap-2 px-4 pt-3 text-[11.5px] text-faint">
            {session && <AgentBadge kind={session.agent} size={18} />}
            <span className="truncate font-mono" title={cwd}>
              {cwd}
            </span>
          </div>
        )}
        {session && scope && (
          <div role="group" aria-label="Steps shown" className="mx-3 mt-3 grid grid-cols-2 rounded-lg border border-line bg-panel p-0.5">
            {SCOPES.map(({ id, label }) => (
              <button
                key={id}
                type="button"
                data-testid={`checkpoints-${id}`}
                aria-pressed={scope === id}
                onClick={() => {
                  setAsked(null)
                  setChosen(id)
                  setScope(id)
                }}
                className={cx(
                  'h-7 rounded-md text-[12px] outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-accent/50',
                  scope === id ? 'bg-press text-fg' : 'text-muted hover:text-fg'
                )}
              >
                {label}
              </button>
            ))}
          </div>
        )}
        <div className="px-3 py-3">
          {result && (
            <ResultCard
              result={result}
              leftOut={undone ? leftOutNote(undone) : null}
              busy={busy}
              onRedo={() => void doRedo(result.stepId)}
              onRetry={() => void (result.direction === 'redo' ? doRedo(result.stepId) : doRollback(result.stepId))}
              onDeleteAll={() => void doRollback(result.stepId, agreed, true)}
            />
          )}

          {scope && steps.length === 0 && !result && (
            <p className="px-2 py-8 text-center text-[12.5px] text-muted">
              No steps yet. A step is recorded each time {scope === 'pane' ? 'this agent' : 'an agent'} works and changes files.
            </p>
          )}
          {steps.length > 0 && (
            <div role="list" aria-label="Steps, newest first" className="space-y-1.5">
              {steps.map((step) => (
                <StepRow
                  key={step.id}
                  step={step}
                  whole={scope === 'project'}
                  busy={busy}
                  confirming={asked?.id === step.id}
                  plan={asked?.id === step.id ? asked.plan : null}
                  open={openSteps.includes(step.id)}
                  onOpen={(open) => setOpenSteps((now) => (open ? [...now, step.id] : now.filter((id) => id !== step.id)))}
                  onRollback={() => void ask(step.id)}
                  onCancel={() => setAsked(null)}
                  onConfirm={() => void doRollback(step.id, asked?.plan ? planText(asked.plan.files).changes : [])}
                  onRedo={() => void doRedo(step.id)}
                  onRetry={() => {
                    // What waited for a later step is a new question. Anything else goes on with what was agreed.
                    if (step.waiting && viewStep(step).retryDirection === 'rollback') void ask(step.id)
                    else void (viewStep(step).retryDirection === 'redo' ? doRedo(step.id) : doRollback(step.id))
                  }}
                />
              ))}
            </div>
          )}
        </div>
      </div>
    </SlideOver>
  )
}
