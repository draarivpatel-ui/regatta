import type { SessionState } from '@shared/types'
import { projectLabel } from '@shared/projects'

export { projectLabel }

/** "4 s", "3 m", "2 h" since `since`. */
export function ago(since: number, now: number): string {
  const s = Math.max(0, Math.floor((now - since) / 1000))
  if (s < 60) return `${s} s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} m`
  return `${Math.floor(m / 60)} h`
}

export const STATE_LABEL: Record<SessionState, string> = {
  starting: 'starting',
  working: 'working',
  waiting: 'needs you',
  idle: 'ready',
  quiet: 'quiet',
  done: 'exited',
  failed: 'failed'
}

export const STATE_COLOR: Record<SessionState, string> = {
  starting: 'var(--color-st-starting)',
  working: 'var(--color-st-working)',
  waiting: 'var(--color-st-waiting)',
  idle: 'var(--color-st-idle)',
  quiet: 'var(--color-st-quiet)',
  done: 'var(--color-st-done)',
  failed: 'var(--color-st-failed)'
}

export function basename(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] ?? path
}

/** Where a pane works in the words of 0.1.16, before any disambiguation. */
function shortPaneFolder(pane: { cwd: string; project?: string }, projects: string[]): string {
  const project = pane.project ?? pane.cwd
  if (pane.cwd === project) return projectLabel(project, projects)
  const folder = basename(pane.cwd)
  return new Set(projects).size > 1 ? `${projectLabel(project, projects)} · ${folder}` : folder
}

/** Where a pane works, with more of its folder path only when another whole row would read the same. */
export function paneFolder(pane: { cwd: string; project?: string }, projects: string[], folders: string[] = [pane.cwd], folderProjects?: string[]): string {
  const project = pane.project ?? pane.cwd
  const short = shortPaneFolder(pane, projects)
  if (pane.cwd === project) return short
  const colliding = folders.filter((other, index) => {
    if (other === pane.cwd) return false
    const otherProject = folderProjects?.[index] ?? other
    return shortPaneFolder({ cwd: other, project: otherProject }, projects) === short
  })
  if (colliding.length === 0) return short
  const folder = projectLabel(pane.cwd, [pane.cwd, ...colliding])
  return new Set(projects).size > 1 ? `${projectLabel(project, projects)} · ${folder}` : folder
}

/**
 * Strips the Electron IPC wrapper off a thrown error, leaving the message the user should read.
 * Removes the channel name and one error class name ("Error" for most, or the engine's own such as
 * "MergeRefused"), so a sentence that starts with git's own "fatal: " keeps it.
 */
export function cleanError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err)
  return message.replace(/^Error invoking remote method '[^']+': (?:[A-Z][A-Za-z0-9]*: )?/, '')
}

/** "18:40" in local time. */
export function clock(ms: number): string {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** "0", "942", "4.1k", "86.3k", "1.2m". */
export function formatTokens(tokens: number): string {
  if (tokens < 1000) return String(Math.round(tokens))
  if (tokens < 1_000_000) return `${(tokens / 1000).toFixed(1)}k`
  return `${(tokens / 1_000_000).toFixed(1)}m`
}

export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}

/** Warning shown in the code mode status strip when the workspace is not a git repository. */
export const NON_GIT_WARNING = 'Not a git repository. Heats, night watch and the Git panel need one.'

/** The warning text for a workspace that is not a git repository, or null when there is nothing to say. */
export function nonGitWarning(isGit: boolean | null): string | null {
  return isGit === false ? NON_GIT_WARNING : null
}

export function toolLabel(text: string): string {
  if (text.startsWith('Edit ')) {
    return `Edited ${text.slice(5)}`
  }
  return text
}
