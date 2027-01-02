// Small formatters for the Storage section.

import type { LeftoverWorktree, LeftoverWorktreeState, StorageReport, StorageSizeState } from '@shared/types'
import { formatBytes } from '../../../lib/bytes'

/** "1.2 GB", "84 MB", "measuring", or "not measured" when a folder could not be read. */
export function bytesLabel(bytes: number | null, state: StorageSizeState = 'measured'): string {
  if (state === 'measuring') return 'measuring'
  return bytes === null ? 'not measured' : formatBytes(bytes)
}

/**
 * The size line for a folder Regatta keeps: a folder that does not exist yet (0 bytes) reads
 * "nothing yet", one that exists but could not be read (null) still reads "not measured".
 */
export function storageBytesLabel(bytes: number | null, state: StorageSizeState = 'measured'): string {
  if (state === 'measuring') return 'measuring'
  if (bytes === null) return 'not measured'
  if (bytes === 0) return 'nothing yet'
  return formatBytes(bytes)
}

/** "changed 3 days ago", "changed today", "changed just now", or "no change recorded". */
export function changedLabel(at: number | null, now: number): string {
  if (at === null) return 'no change recorded'
  const seconds = Math.max(0, Math.floor((now - at) / 1000))
  if (seconds < 60) return 'changed just now'
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `changed ${minutes} minute${minutes === 1 ? '' : 's'} ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `changed ${hours} hour${hours === 1 ? '' : 's'} ago`
  const days = Math.floor(hours / 24)
  if (days === 1) return 'changed yesterday'
  if (days < 30) return `changed ${days} days ago`
  const months = Math.floor(days / 30)
  return `changed ${months} month${months === 1 ? '' : 's'} ago`
}

/** The same for a worktree row: what counts there is the newest date of a file, not a commit or a merge. */
export function filesChangedLabel(at: number | null, now: number): string {
  return changedLabel(at, now).replace(/^changed /, 'files changed ')
}

/**
 * The command a user can run themselves to remove one worktree. Regatta never runs it.
 * Inside double quotes the shell still interprets backslash, double quote, dollar and backtick,
 * so those four get a backslash.
 */
export function removeCommand(repo: string, path: string): string {
  const quote = (value: string): string => `"${value.replace(/[\\"$`]/g, '\\$&')}"`
  return `git -C ${quote(repo)} worktree remove ${quote(path)}`
}

/** "up to 84 MB", or "not measured" when du could not read the folder. */
export function upToBytesLabel(bytes: number | null): string {
  return bytes === null ? 'not measured' : `up to ${formatBytes(bytes)}`
}

/** "moved 3 days ago", "moved just now", or the raw timestamp when it cannot be parsed. */
export function movedLabel(iso: string, now: number): string {
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return 'moved at unknown time'
  return changedLabel(ms, now).replace(/^changed /, 'moved ')
}

/** One line telling what moving leftovers to trash did: how many folders moved and how many were kept in place. */
export function removalResult(moved: number, kept: number): string {
  const worktrees = (n: number): string => `${n} ${n === 1 ? 'worktree' : 'worktrees'}`
  const head = moved === 0 ? 'Nothing was moved to trash.' : `Moved ${worktrees(moved)} to Regatta's trash.`
  if (kept === 0) return head
  const tail = kept === 1 ? '1 was kept, its reason is shown above.' : `${kept} were kept, their reasons are shown above.`
  return `${head} ${tail}`
}

// A pane can claim a worktree mid-removal, taking it off the leftovers list without moving it.
export function removalSummary(paths: string[], next: StorageReport & { moved: string[] }): string {
  const moved = new Set(next.moved)
  const listed = new Set(next.leftovers.filter((l) => l.reason).map((l) => l.path))
  const kept = paths.filter((p) => !moved.has(p) && listed.has(p)).length
  const skipped = paths.length - moved.size - kept
  const result = removalResult(moved.size, kept)
  return skipped ? `${result} ${skipped} ${skipped === 1 ? 'was' : 'were'} skipped.` : result
}

/** A file name for the UI: control characters become unicode escapes instead of acting invisible or moving text. */
export function visibleFileName(name: string): string {
  return name.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

function joinFacts(facts: string[]): string {
  if (facts.length <= 1) return facts[0] ?? ''
  if (facts.length === 2) return `${facts[0]} and ${facts[1]}`
  return `${facts.slice(0, -1).join(', ')}, and ${facts[facts.length - 1]}`
}

/** Plain words for what git found in a leftover lane, most important first. */
export function worktreeStateLabel(state: LeftoverWorktreeState, ignoredFiles: string[] = []): string {
  if (state === 'unknown') return 'State unknown, so it is kept'
  const facts: string[] = []
  if (state.includes('unpublished')) facts.push('commits nobody else has')
  if (state.includes('unsaved')) facts.push('unsaved changes')
  if (state.includes('ignored') || ignoredFiles.length > 0) {
    const names = ignoredFiles.slice(0, 2).map(visibleFileName)
    facts.push(names.length > 0 ? `files git ignores (${names.join(', ')})` : 'files git ignores')
  }
  return facts.length === 0 ? 'No work that is only here' : `Has ${joinFacts(facts)}`
}

/** Paths of rows the age picker may choose: removable, merged, measured, and with no file date in the chosen days. */
export function mergedOlderPaths(leftovers: LeftoverWorktree[], now: number, days: number): string[] {
  if (!Number.isFinite(days) || days < 0) return []
  const cutoff = now - days * 24 * 60 * 60 * 1000
  return leftovers.filter((l) => l.removable && l.state === 'merged' && l.ignoredFiles.length === 0 && l.sizeState === 'measured' && l.changedAt !== null && l.changedAt < cutoff).map((l) => l.path)
}

/** Honest upper bound for a group of rows, including when part of the group has no measurement yet. */
export function upToTotalLabel(rows: { bytes: number | null }[]): string {
  const measured = rows.reduce((sum, row) => sum + (row.bytes ?? 0), 0)
  const missing = rows.some((row) => row.bytes === null)
  if (missing && measured === 0) return 'not measured'
  const total = `up to ${formatBytes(measured)}`
  return missing ? `${total}, plus what is not measured` : total
}
