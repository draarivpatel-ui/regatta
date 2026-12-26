// Usage read from what each CLI records on this computer. See docs/design/phase4.md, Usage.

import type { AgentKind } from './types'

/** How many days the daily chart holds, oldest first. */
export const DAILY_DAYS = 14

/** Local calendar day key, "YYYY-MM-DD". */
export function dayKey(ms: number): string {
  const day = new Date(ms)
  const month = String(day.getMonth() + 1).padStart(2, '0')
  const date = String(day.getDate()).padStart(2, '0')
  return `${day.getFullYear()}-${month}-${date}`
}

/** Day keys for the last `count` days ending today, oldest first. Steps a day at a time. */
export function recentDays(now: number, count: number): string[] {
  const cursor = new Date(now)
  cursor.setHours(0, 0, 0, 0)
  const keys = [dayKey(cursor.getTime())]
  for (let i = 1; i < count; i += 1) {
    cursor.setDate(cursor.getDate() - 1)
    keys.unshift(dayKey(cursor.getTime()))
  }
  return keys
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
  /** The first folder that could not be read, for the agents in `incomplete` where it is known. */
  unreadable?: Partial<Record<AgentKind, string>>
  agents: AgentUsage[]
  limits: LiveLimits[]
  checkedAt: number
}
