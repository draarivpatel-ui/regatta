// Daily token budgets per agent, and the guard that keeps headless runs inside them and out of loops.

import { randomBytes } from 'node:crypto'
import { constants, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { agentOrder as agentRank, canRunTasks } from '../shared/agents'
import type { BudgetLevel, BudgetPrefs, BudgetState } from '../shared/budgets'
import type { AgentKind } from '../shared/types'
import { dayKey, type UsageSummary } from '../shared/usage'
import type { RunHandle, RunOptions, RunResult } from './heats/runner'

/** Starts one headless agent run. */
export type RunFn = (opts: RunOptions) => RunHandle

export interface BudgetDeps {
  /** App data folder: <dataDir>/budgets.json keeps the budgets and the ledger of headless runs. */
  dataDir: string
  usage: () => Promise<UsageSummary>
  isQuitting?: () => boolean
  /** The agent's display name, for messages. */
  agentName: (agent: AgentKind) => string
  emit: (states: BudgetState[]) => void
  /** Overridable clock for tests. */
  now?: () => number
}

interface StoredBudgets {
  daily: Partial<Record<AgentKind, number>>
  /** Headless tokens per local calendar day ("YYYY-MM-DD"), per agent. Kept 14 days. */
  ledger: Record<string, Partial<Record<AgentKind, number>>>
}

const BUDGETS_FILE = 'budgets.json'
const LEDGER_DAYS = 14
const USAGE_CACHE_MS = 60_000
const LOOP_THRESHOLD = 3
const MAX_REFUSED_OUTPUT_LINES = 20

function computeLevel(usedToday: number, budget: number): BudgetLevel {
  if (usedToday > budget) return 'over'
  if (usedToday >= budget * 0.8) return 'near'
  return 'ok'
}

/**
 * Normalizes command output for the loop guard: trims, removes timestamps and durations
 * (such as `12ms`, `0.84s`, `1.2 m`, ISO dates, or `12:34:56`), and collapses whitespace.
 */
export function normalizeCommandOutput(output: string): string {
  return output
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, '')
    .replace(/\b\d{1,2}:\d{2}:\d{2}(?:\.\d+)?\b/g, '')
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s|sec|secs|seconds|m|min|mins|minutes)\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function lastLines(text: string, maxLines: number): string {
  const trimmed = text.trim()
  if (!trimmed) return ''
  const lines = trimmed.split(/\r?\n/)
  return lines.slice(-maxLines).join('\n')
}

interface TokenMeter {
  agent: AgentKind
  /** The cumulative count last reported. A lower count is a reset, never a negative delta. */
  total: number
  /** Positive increases by the local day they were reported. */
  days: Map<string, number>
}

function makeTokenMeter(agent: AgentKind): TokenMeter {
  return { agent, total: 0, days: new Map() }
}

export class BudgetGuard {
  private readonly file: string
  private data: StoredBudgets = { daily: {}, ledger: {} }
  /** The file could not be read at the start. It is never written over while `copy` is null. */
  private broken: { copy: string | null } | null = null
  private cachedUsage: { summary: UsageSummary; fetchedAt: number } | null = null
  private inflightUsage: { generation: number; promise: Promise<UsageSummary> } | null = null
  /** Goes up when a Codex run ends, so a scan that began before that is never cached as fresh. */
  private usageGeneration = 0
  /** Scan ordering, so a slow older scan never overwrites a newer one in the cache. */
  private usageScans = 0
  private cachedUsageScan = 0
  private lastStates: Map<AgentKind, BudgetState> | null = null
  /** What each run that has not ended yet reported so far, by day. A non-Codex run moves to the ledger when it ends. */
  private readonly running = new Map<symbol, TokenMeter>()
  /** Daily usage known from scans between runs plus subsequent tracked increases. */
  private readonly codexFloors = new Map<string, number>()

  constructor(private readonly deps: BudgetDeps) {
    this.file = join(deps.dataDir, BUDGETS_FILE)
    this.load()
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now()
  }

  private load(): void {
    try {
      if (!existsSync(this.file)) return
      const raw = JSON.parse(readFileSync(this.file, 'utf8')) as unknown
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('not a budgets file')
      const obj = raw as Record<string, unknown>
      const daily: Partial<Record<AgentKind, number>> = {}
      if (obj['daily'] && typeof obj['daily'] === 'object') {
        for (const [k, v] of Object.entries(obj['daily'] as Record<string, unknown>)) {
          if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
            daily[k as AgentKind] = Math.round(v)
          }
        }
      }
      const ledger: Record<string, Partial<Record<AgentKind, number>>> = {}
      if (obj['ledger'] && typeof obj['ledger'] === 'object') {
        for (const [day, entries] of Object.entries(obj['ledger'] as Record<string, unknown>)) {
          if (entries && typeof entries === 'object') {
            const dayMap: Partial<Record<AgentKind, number>> = {}
            for (const [agent, tokens] of Object.entries(entries as Record<string, unknown>)) {
              if (typeof tokens === 'number' && Number.isFinite(tokens) && tokens > 0) {
                dayMap[agent as AgentKind] = Math.round(tokens)
              }
            }
            if (Object.keys(dayMap).length > 0) ledger[day] = dayMap
          }
        }
      }
      this.data = { daily, ledger }
      this.pruneLedger()
    } catch {
      this.data = { daily: {}, ledger: {} }
      this.broken = { copy: this.keepBrokenFile() }
    }
  }

  /** Copies the broken file next to it and returns the path, or null. An older copy is never written over. */
  private keepBrokenFile(): string | null {
    try {
      const content = readFileSync(this.file)
      for (let n = 1; ; n++) {
        const copy = `${this.file}.broken${n === 1 ? '' : `-${n}`}`
        // The same file is still there when Regatta starts again before a save. One copy of it is enough.
        if (existsSync(copy)) {
          if (readFileSync(copy).equals(content)) return copy
          continue
        }
        copyFileSync(this.file, copy, constants.COPYFILE_EXCL)
        return copy
      }
    } catch {
      return null
    }
  }

  private pruneLedger(): void {
    // A clock rollback can make recorded spending look like it is in the future.
    const cutoff = new Date(this.now())
    cutoff.setDate(cutoff.getDate() - (LEDGER_DAYS - 1))
    const oldest = dayKey(cutoff.getTime())
    for (const day of Object.keys(this.data.ledger)) {
      if (day < oldest) delete this.data.ledger[day]
    }
  }

  private save(): void {
    this.pruneLedger()
    if (this.broken && !this.broken.copy && existsSync(this.file)) {
      this.broken.copy = this.keepBrokenFile()
      if (!this.broken.copy) return
    }
    try {
      mkdirSync(this.deps.dataDir, { recursive: true })
      const tmp = `${this.file}.${randomBytes(6).toString('hex')}.tmp`
      writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8')
      renameSync(tmp, this.file)
    } catch {
      // Keep working in memory if the disk write fails.
    }
  }

  private async getUsage(fresh = false): Promise<UsageSummary> {
    const now = this.now()
    if (!fresh && this.cachedUsage && now >= this.cachedUsage.fetchedAt &&
        now - this.cachedUsage.fetchedAt < USAGE_CACHE_MS && dayKey(this.cachedUsage.summary.checkedAt) === dayKey(now)) {
      return this.cachedUsage.summary
    }
    const generation = this.usageGeneration
    // A budget check needs a scan that starts now, not one that may have read the usage files
    // before another run's newest tokens were written. Ordinary callers may share the newest scan.
    if (!fresh && this.inflightUsage?.generation === generation) return this.inflightUsage.promise
    const scan = ++this.usageScans
    const promise = (async (): Promise<UsageSummary> => {
      try {
        const summary = await this.deps.usage()
        if (this.usageGeneration !== generation) return this.getUsage(fresh)
        // A slow preflight must use the newer result too, even if it never writes the cache.
        if (scan < this.cachedUsageScan && this.cachedUsage) return this.cachedUsage.summary
        this.cachedUsageScan = scan
        this.cachedUsage = { summary, fetchedAt: this.now() }
        return summary
      } catch {
        return { agents: [], limits: [], checkedAt: this.now(), incomplete: ['claude', 'codex'] }
      }
    })()
    const inflight = { generation, promise }
    this.inflightUsage = inflight
    try {
      return await promise
    } finally {
      if (this.inflightUsage === inflight) this.inflightUsage = null
    }
  }

  private ledgerToday(agent: AgentKind): number {
    // Codex usage already reads every rollout file on disk (the computer's sign-in and every saved one),
    // so ledger tokens are not added for Codex.
    if (agent === 'codex') return 0
    const today = dayKey(this.now())
    return this.data.ledger[today]?.[agent] ?? 0
  }

  /** Writes one meter's positive day-by-day increases into the ledger. Codex usage is already in its own files. */
  private addMeterToLedger(meter: TokenMeter): void {
    if (meter.agent === 'codex' || meter.days.size === 0) return
    for (const [day, tokens] of meter.days) {
      const dayEntry = this.data.ledger[day] ?? {}
      dayEntry[meter.agent] = (dayEntry[meter.agent] ?? 0) + Math.round(tokens)
      this.data.ledger[day] = dayEntry
    }
    this.save()
  }

  /** Adds one cumulative reading to a meter. A drop only moves the point later increases are measured from. */
  private recordTokens(meter: TokenMeter, total: number): void {
    if (!Number.isFinite(total)) return
    const count = Math.max(0, total)
    const increase = count - meter.total
    meter.total = count
    if (increase <= 0) return
    const today = dayKey(this.now())
    meter.days.set(today, (meter.days.get(today) ?? 0) + increase)
    if (meter.agent === 'codex') {
      this.codexFloors.set(today, (this.codexFloors.get(today) ?? 0) + increase)
    }
  }

  /** What runs of this agent that are still going have used on this local day. */
  private runningNow(agent: AgentKind): number {
    if (agent === 'codex') return 0
    const today = dayKey(this.now())
    let tokens = 0
    for (const run of this.running.values()) if (run.agent === agent) tokens += run.days.get(today) ?? 0
    return tokens
  }

  /** What today's usage summary says before Regatta's own running and ledger accounting. */
  private usageTokensToday(agent: AgentKind, summary: UsageSummary): number {
    // "Today" in a summary is the day it was read on: a run that goes on after midnight starts from nothing.
    const today = dayKey(summary.checkedAt) === dayKey(this.now())
    return today ? (summary.agents.find((a) => a.agent === agent)?.tokensToday ?? 0) : 0
  }

  private startCodexFloor(summary: UsageSummary): void {
    // A scan during another run may already include tokens its meter has yet to report.
    for (const run of this.running.values()) if (run.agent === 'codex') return
    const today = dayKey(this.now())
    this.codexFloors.set(today, this.usedToday('codex', summary))
  }

  private usedToday(agent: AgentKind, summary: UsageSummary): number {
    const fromUsage = this.usageTokensToday(agent, summary)
    if (agent === 'codex') return Math.max(fromUsage, this.codexFloors.get(dayKey(this.now())) ?? 0)
    return fromUsage + this.ledgerToday(agent) + this.runningNow(agent)
  }

  private buildStates(summary: UsageSummary): BudgetState[] {
    const entries = Object.entries(this.data.daily) as [AgentKind, number | undefined][]
    const list: BudgetState[] = []
    for (const [agent, budget] of entries) {
      if (!canRunTasks(agent) || typeof budget !== 'number' || !Number.isFinite(budget) || budget <= 0) continue
      const usedToday = this.usedToday(agent, summary)
      list.push({
        agent,
        budget,
        usedToday,
        ...(summary.incomplete?.includes(agent) ? { incomplete: true } : {}),
        level: computeLevel(usedToday, budget)
      })
    }
    list.sort((a, b) => agentRank(a.agent) - agentRank(b.agent))
    return list
  }

  private checkAndEmit(states: BudgetState[], forceEmit = false): void {
    const previous = this.lastStates
    const changed = forceEmit || (previous !== null && previous.size !== states.length) || states.some((state) => {
      if (!previous) return state.level !== 'ok' || state.incomplete
      const old = previous.get(state.agent)
      return old?.level !== state.level || old.incomplete !== state.incomplete
    })
    this.lastStates = new Map(states.map((state) => [state.agent, state]))
    if (changed) {
      this.deps.emit(states)
    }
  }

  prefs(): BudgetPrefs {
    return { daily: { ...this.data.daily }, ...(this.broken ? { broken: { ...this.broken } } : {}) }
  }

  /** Sets an agent's daily budget, or clears it with null. */
  set(agent: AgentKind, tokens: number | null): BudgetPrefs {
    if (!canRunTasks(agent)) return this.prefs()
    const prevBudget = this.data.daily[agent]
    if (tokens === null || !Number.isFinite(tokens) || tokens <= 0) {
      delete this.data.daily[agent]
    } else {
      this.data.daily[agent] = Math.round(tokens)
    }
    this.save()
    const changedBudget = prevBudget !== this.data.daily[agent]
    void this.getUsage().then((summary) => {
      const next = this.buildStates(summary)
      this.checkAndEmit(next, changedBudget)
    })
    return this.prefs()
  }

  async states(): Promise<BudgetState[]> {
    const summary = await this.getUsage()
    const next = this.buildStates(summary)
    this.checkAndEmit(next, false)
    return next
  }

  /** The guarded run: refuses or stops runs past their budget, and runs caught in a loop. */
  wrap(run: RunFn): RunFn {
    return (opts: RunOptions): RunHandle => {
      const { agent, onActivity, onTokens, onCommand } = opts
      let inner: RunHandle | null = null
      let stopRequested = false
      let guardReason: string | null = null
      let latestTokens: number | null = null

      const stopAll = (): void => {
        stopRequested = true
        inner?.stop()
      }

      const done = (async (): Promise<RunResult> => {
        const summary = await this.getUsage(agent === 'codex' || this.data.daily[agent] !== undefined)
        if (agent === 'codex') this.startCodexFloor(summary)
        const budget = canRunTasks(agent) ? this.data.daily[agent] : undefined
        const baseUsed = this.usedToday(agent, summary)

        // What could be read is a lower limit: at or past the budget, trying again would not help.
        if (budget !== undefined && baseUsed >= budget) {
          const name = this.deps.agentName(agent)
          const line =
            baseUsed === budget
              ? `Not started: ${name}'s daily budget is full (${baseUsed} of ${budget} tokens).`
              : `Not started: ${name} is past its daily budget (${baseUsed} of ${budget} tokens).`
          onActivity(line)
          return {
            exitCode: null,
            durationMs: 0,
            tokens: null,
            stopped: true,
            refused: line
          }
        }

        if (budget !== undefined && summary.incomplete?.includes(agent)) {
          // Activity and failed gates can be shared with MCP clients and the next Heat attempt.
          const line =
            `Not started: Regatta could not read all usage for ${this.deps.agentName(agent)} to check its daily budget. ` +
            'Check Usage in Settings and try again.'
          onActivity(line)
          return { exitCode: null, durationMs: 0, tokens: null, stopped: true, refused: line }
        }

        // Shutdown may have taken its snapshot of live process groups during the usage scan.
        if (stopRequested || this.deps.isQuitting?.()) {
          return {
            exitCode: null,
            durationMs: 0,
            tokens: null,
            stopped: true
          }
        }

        let streakCmd: string | null = null
        let streakNormOut: string | null = null
        let streakCount = 0

        const triggerGuardStop = (activityLine: string, refusedText: string): void => {
          if (guardReason !== null) return
          guardReason = refusedText
          onActivity(activityLine)
          inner?.stop()
        }

        const self = Symbol(agent)
        const meter = makeTokenMeter(agent)
        this.running.set(self, meter)
        inner = run({
          ...opts,
          onActivity: (line: string) => {
            if (guardReason !== null) return
            onActivity(line)
          },
          onTokens: (total: number, final = false) => {
            latestTokens = total
            this.recordTokens(meter, total)
            if (guardReason === null) {
              onTokens(total, final)
            }
            // The last count comes with the finished work: stopping now would save nothing and lose that work.
            if (final) return
            const currentBudget = this.data.daily[agent]
            if (guardReason === null && currentBudget !== undefined) {
              const projected = this.usedToday(agent, summary)
              if (projected > currentBudget) {
                const name = this.deps.agentName(agent)
                const msg = `Stopped: ${name} passed its daily budget (${projected} of ${currentBudget} tokens).`
                triggerGuardStop(msg, msg)
              }
            }
          },
          onCommand: (c) => {
            onCommand?.(c)
            if (guardReason !== null) return
            if (!c.failed) {
              streakCmd = null
              streakNormOut = null
              streakCount = 0
              return
            }
            const cmdTrimmed = c.command.trim()
            const normOut = normalizeCommandOutput(c.output)
            if (streakCmd === cmdTrimmed && streakNormOut === normOut) {
              streakCount += 1
            } else {
              streakCmd = cmdTrimmed
              streakNormOut = normOut
              streakCount = 1
            }
            if (streakCount >= LOOP_THRESHOLD) {
              const headline = `Stopped: \`${cmdTrimmed}\` failed the same way 3 times.`
              const tail = lastLines(c.output, MAX_REFUSED_OUTPUT_LINES)
              const refused = tail ? `${headline}\n${tail}` : headline
              triggerGuardStop(headline, refused)
            }
          }
        })

        if (stopRequested) {
          inner.stop()
        }

        let result: RunResult
        try {
          result = await inner.done
          const tokensAtEnd = result.tokens ?? latestTokens
          if (tokensAtEnd !== null) this.recordTokens(meter, tokensAtEnd)
        } finally {
          this.running.delete(self)
          // What a Codex run used is only in the files usage is read from, so they are read again.
          if (agent === 'codex') {
            this.usageGeneration += 1
            this.cachedUsage = null
          }
        }
        const finalTokens = result.tokens ?? latestTokens
        if (meter.days.size > 0) {
          this.addMeterToLedger(meter)
          const latestSummary = await this.getUsage()
          this.checkAndEmit(this.buildStates(latestSummary), false)
        }

        if (guardReason !== null) {
          return {
            ...result,
            tokens: finalTokens,
            stopped: true,
            refused: guardReason
          }
        }

        return result
      })()

      return {
        done,
        stop: stopAll
      }
    }
  }
}
