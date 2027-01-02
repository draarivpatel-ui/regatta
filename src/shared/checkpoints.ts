// Checkpoints: every agent step can be rolled back. See docs/design/checkpoints.md.

import type { AgentKind } from './types'

export interface StepFile {
  path: string
  added: number
  removed: number
}

/** Something a snapshot left out on purpose, for example a file over the size limit. */
export interface SkippedItem {
  path: string
  reason: string
  kind?: 'size' | 'unreadable' | 'repository' | 'folder' | 'ignored'
  /** It was made, changed or removed during the step. Never set for a dependency or build folder: Regatta does not look inside. */
  changed?: boolean
  /** A repository in which Regatta did not look whether a file changed, since there was no time for it. */
  unseen?: boolean
}

export interface HeldFiles {
  files: number
  /** The prompt of the step that holds them, the newest one if there are several. */
  label?: string
  several?: boolean
}

export interface CheckpointStep {
  id: string
  sessionId: string
  agent: AgentKind
  /** The prompt that started the step, or a time label. */
  label: string
  startedAt: number
  endedAt: number
  /** Shadow commit before and after the step. */
  start: string
  end: string
  files: StepFile[]
  /** Set after a roll back, cleared after a redo. */
  rolledBack: boolean
  /** Another agent worked in the same folder at the same time, so the step cannot be rolled back safely. */
  shared?: boolean
  /** Why this step cannot be rolled back or redone (shared work, a failed checkpoint). Show it next to the step. */
  blockedReason?: string
  /** The opening snapshot failed or was too slow, so the agent ran unprotected. The text says why; no roll back is offered. */
  unprotected?: string
  /** The checkpoint itself failed (for example a locked index). The text says what went wrong. */
  failed?: string
  /** A roll back (or redo) wrote some files and then stopped; run it again or redo to finish or reverse it. */
  partial?: boolean
  /** Which operation a partial step was left in the middle of: Retry continues this one. */
  partialDirection?: 'rollback' | 'redo'
  /** Rolled back except for this many files, which later steps had changed too. They can follow once those are rolled back. */
  waiting?: number
  /** Those of them that later steps still hold. Not set when none does any more. */
  waitsFor?: HeldFiles
  /** Files that stay for good: because of later steps that cannot be rolled back or, without a label, are not kept any more. */
  staying?: HeldFiles[]
  /** In the list of a project: where the step worked, when that is a folder inside or around it. */
  folder?: string
  /** Files and folders left out of the snapshots on purpose (too big, or a build folder). */
  skipped?: SkippedItem[]
  /** How many left out files changed during the step. `skipped` names only the first hundred. */
  skippedChanged?: number
  /** It could not be saved, for example on a full disk, so it is gone when Regatta closes. */
  unsaved?: boolean
}

/** The files a step changed without recording them: the first three with the reason, then how many more. */
export interface LeftOutFiles {
  text: string
  count: number
}

export function leftOutFiles(step: Pick<CheckpointStep, 'skipped' | 'skippedChanged'>): LeftOutFiles | null {
  const changed = (step.skipped ?? []).filter((s) => s.changed)
  if (changed.length === 0) return null
  const count = Math.max(step.skippedChanged ?? 0, changed.length)
  const shown = changed.slice(0, 3)
  const names = shown.map((s, i) => (shown[i + 1]?.reason === s.reason ? s.path : `${s.path} (${s.reason})`))
  const last = count > shown.length ? `${count - shown.length} more` : names.length > 1 ? names.pop()! : null
  return { text: last === null ? names[0]! : `${names.join(', ')} and ${last}`, count }
}

export function leftOutSentence(files: LeftOutFiles, undo: 'A roll back' | 'Undo'): string {
  return `Not recorded: ${files.text}. ${undo} leaves ${files.count === 1 ? 'it as it is' : 'them as they are'}.`
}

/** Names the repositories Regatta did not look into, up to three of them. */
export function unseenSentence(step: Pick<CheckpointStep, 'skipped'>): string | null {
  const paths = (step.skipped ?? []).filter((s) => s.unseen).map((s) => s.path)
  if (paths.length === 0) return null
  const names = paths.length > 3 ? [...paths.slice(0, 3), `${paths.length - 3} more`] : [...paths]
  const last = names.pop()!
  const all = names.length > 0 ? `${names.join(', ')} and ${last}` : last
  return `Regatta had no time to look for changes in ${all}. A roll back leaves ${paths.length === 1 ? 'it as it is' : 'them as they are'}.`
}

export interface RollbackFile extends StepFile {
  action: 'rewound' | 'kept' | 'restored'
  /** Why a file was kept, for example "you edited it since". */
  note: string
  /** The file could not be written (a disk or git failure), as opposed to being kept because the user edited it. */
  error?: boolean
  /** Kept because it is as this later step left it. */
  /** `folder`: where it worked, when that is a folder inside or around this one. */
  later?: { label: string; endedAt: number; folder?: string }
  /** Kept because it changed after its part was rolled back. Nothing waits for it. */
  since?: boolean
  /** What was on disk when Spot fix Undo first kept it, to see at a later try whether the user did something about it. */
  state?: string
}

export interface RollbackResult {
  stepId: string
  files: RollbackFile[]
  /** Every rewound or restored file was read back and matched. */
  verified: boolean
  /** For example "Rewound 3 of 4 files +21 -25". */
  summary: string
  /** Set when nothing was changed because the request was refused; the text is the reason. */
  refused?: string
  /** Everything else is done and matched. The text names the folders that stay because of something the user changed, and what to do. */
  heldBack?: string
  /** Refused only until the user agrees: the roll back would delete this many files, nearly all there are in the folder. */
  deletes?: number
  /** Later turns ran here whose changes were not recorded, so no file can be kept for them. One sentence that names them. */
  unrecorded?: string
  /** Another agent worked in a repository inside this folder at the same time. One sentence that names it and asks for the list. */
  innerWork?: string
  /** Which operation this result belongs to; Retry continues the same direction. */
  direction?: 'rollback' | 'redo'
}
