import type { SessionState } from '@shared/types'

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

/** Strips the Electron IPC wrapper off a thrown error, leaving the message the user should read. */
export function cleanError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err)
  return message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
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

export function toolLabel(text: string): string {
  if (text.startsWith('Edit ')) {
    return `Edited ${text.slice(5)}`
  }
  return text
}
