// Usage read from what each CLI records on this computer. See docs/design/phase4.md, Usage.

import type { AgentKind } from './types'

/** Local calendar day key, "YYYY-MM-DD". */
export function dayKey(ms: number): string {
  const day = new Date(ms)
  const month = String(day.getMonth() + 1).padStart(2, '0')
  const date = String(day.getDate()).padStart(2, '0')
  return `${day.getFullYear()}-${month}-${date}`
}

export interface AgentUsage {
  agent: AgentKind
  /** Sessions or headless runs counted this month. */
  runs: number
  tokensToday: number
  tokensMonth: number
  /** Tokens per day for the last 14 days, oldest first. */
  daily: number[]
  /** False when this CLI records nothing Regatta can read. */
  reported: boolean
}

export interface LiveLimits {
  agent: AgentKind
  fiveHourPct: number | null
  fiveHourResetsAt: number | null
  weeklyPct: number | null
  weeklyResetsAt: number | null
  /** When the CLI last recorded these numbers. */
  seenAt: number
}

export interface UsageSummary {
  /** A read failed for these agents. Their totals are unsafe for a budget check. */
  incomplete?: AgentKind[]
  agents: AgentUsage[]
  limits: LiveLimits[]
  checkedAt: number
}
