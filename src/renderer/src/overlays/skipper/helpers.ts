// Shared formatting for the Skipper heat views.

import { AGENTS } from '@shared/agents'
import type { HeatState, LaneState } from '@shared/heats'


/** What a lane is called: its label when the same agent races more than once, else the agent name. */
export function laneName(lane: Pick<LaneState, 'agent' | 'label'>): string {
  return lane.label ?? AGENTS[lane.agent]?.name ?? lane.agent
}


/** Tokens as "86.3k", a plain count, or "not reported" when the agent said nothing. */
export function formatTokens(tokens: number | null): string {
  if (tokens === null) return 'not reported'
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(1)}k`
  return `${tokens}`
}


/** Live diff as "+10 -1". */
export function formatDiff(added: number, removed: number): string {
  return `+${added} -${removed}`
}


/** Milliseconds as "48 s" below a minute, "3 m" above it. */
export function formatElapsed(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s} s`
  return `${Math.floor(s / 60)} m`
}


/** Elapsed since a lane started, or "—" before it starts. */
export function laneElapsed(lane: Pick<LaneState, 'startedAt' | 'durationMs'>, now: number): string {
  if (lane.startedAt === null) return '—'
  return formatElapsed(lane.durationMs ?? now - lane.startedAt)
}


function longestLaneMs(heat: HeatState, now: number): number {
  const ends = heat.lanes.map((lane) =>
    lane.durationMs !== null && lane.durationMs !== undefined
      ? lane.durationMs
      : lane.startedAt !== null
        ? now - lane.startedAt
        : 0
  )
  return Math.max(0, ...ends)
}


/** Header status line for a heat: "Racing · 3 lanes", "Decided · 2 lanes · 3 m", and so on. */
export function heatStatusText(heat: HeatState, now: number): string {
  const n = heat.lanes.length
  switch (heat.status) {
    case 'baseline':
      return 'Running the baseline'
    case 'waiting':
      return 'Waiting for your go-ahead'
    case 'racing':
      if (heat.mode === 'handoff') return `Handing off · ${heat.lanes.filter((lane) => lane.startedAt !== null).length} of ${n} attempts`
      return `Racing · ${n} ${n === 1 ? 'lane' : 'lanes'}`
    case 'decided':
      if (heat.mode === 'handoff') {
        const started = heat.lanes.filter((lane) => lane.startedAt !== null).length
        return `Decided · ${started} ${started === 1 ? 'attempt' : 'attempts'}`
      }
      return `Decided · ${n} ${n === 1 ? 'lane' : 'lanes'} · ${formatElapsed(longestLaneMs(heat, now))}`
    case 'merged':
      return 'Merged'
    case 'cancelled':
      return 'Cancelled'
    case 'error':
      return heat.error ?? 'Error'
  }
}


/** Short badge label for a heat's status. */
export function heatBadgeText(heat: HeatState): string {
  switch (heat.status) {
    case 'baseline':
      return 'Baseline'
    case 'waiting':
      return 'Waiting'
    case 'racing':
      return 'Racing'
    case 'decided':
      return 'Decided'
    case 'merged':
      return 'Merged'
    case 'cancelled':
      return 'Cancelled'
    case 'error':
      return 'Error'
  }
}


/** Baseline line naming the base commit and how its tests did. */
export function baselineLine(heat: HeatState): string {
  if (!heat.base) return 'No base commit yet'
  const short = heat.base.slice(0, 7)
  if (heat.baseline.length === 0) return `Baseline on ${short}: no checks yet`
  const parts = heat.baseline.map((check) => `${check.name} ${check.status}`).join(', ')
  return `Baseline on ${short}: ${parts}`
}
