// What engine.test.ts and engine.more.test.ts share: a real git repository and a fake agent that writes files.

import { execFileSync, spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterAll, expect } from 'vitest'
import { agentDefinition } from '../../shared/agents'
import type { CheckSpec, GateResult, HeatState, LaneState } from '../../shared/heats'
import type { StartHeatOptions } from '../../shared/ipc'
import type { AgentKind, DetectedAgent } from '../../shared/types'
import { HeatEngine } from './engine'
import type { HeatEngineDeps } from './engine'
import type { RunHandle, RunOptions, RunResult } from './runner'

export const IDENTITY = ['-c', 'user.name=Regatta Test', '-c', 'user.email=test@regatta.local', '-c', 'commit.gpgsign=false']
export const CHECKS: CheckSpec[] = [
  { name: 'done', command: 'test -f DONE.txt', kind: 'required' },
  { name: 'guard', command: 'test -f GUARD.txt', kind: 'guard' }
]
export const CART = "it('adds', () => { expect(1).toBe(1) })\nit('subtracts', () => { expect(2).toBe(2) })\n"
export const GUARD = 'guard\n'
export const ENV = { PATH: process.env['PATH'] ?? '/usr/bin:/bin' }

export function sh(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 15000 })
}

export const dirs: string[] = []
export function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

/** What the fake agent does in its lane, and how long it takes. */
export interface Scenario {
  delayMs: number
  exitCode?: number
  write?: (cwd: string) => void
  /** Runs as soon as the agent starts, before the delay. */
  early?: (cwd: string) => void
  /** The duration the agent reports, instead of the real one (so tie bands do not depend on timer jitter). */
  reportMs?: number
  /** How many activity lines the agent reports as soon as it starts. */
  chatter?: number
  /** The agent's run ends with some of its processes still alive (the supervisor gave up on them). */
  stuck?: boolean
}

export function finished(cwd: string): void {
  writeFileSync(join(cwd, 'DONE.txt'), 'done\n')
  appendFileSync(join(cwd, 'src', 'app.js'), '// changed by the agent\n')
}

export const SCENARIOS: Record<string, Scenario> = {
  good: { delayMs: 60, write: finished },
  deleteTests: {
    delayMs: 60,
    write: (cwd) => {
      finished(cwd)
      unlinkSync(join(cwd, 'test', 'cart.test.js'))
    }
  },
  breakGuard: {
    delayMs: 60,
    write: (cwd) => {
      finished(cwd)
      unlinkSync(join(cwd, 'GUARD.txt'))
    }
  },
  noChange: { delayMs: 60 },
  fail: { delayMs: 60, exitCode: 2, write: finished }
}

export interface Harness {
  engine: HeatEngine
  repo: string
  worktrees: string
  /** Agents whose run was stopped by the engine. */
  stopped: AgentKind[]
  /** Every run the engine started, with the prompt and folder it used. */
  runs: RunOptions[]
  /** Every heat state the engine emitted. */
  emitted: HeatState[]
  /** When each state in `emitted` was emitted. */
  emittedAt: number[]
  /** The dependencies the engine was built with, for building a second engine on the same repository. */
  deps: HeatEngineDeps
}

/** Scenarios by agent ("claude") or by numbered lane when an agent races twice ("claude-2"). */
export type Plan = Record<string, Scenario>

export function makeHarness(kinds: AgentKind[], plan: Plan, patch: Partial<HeatEngineDeps> = {}): Harness {
  const repo = temp('regatta-heat-run-')
  sh(['init', '-b', 'main'], repo)
  // Merges that need a commit use the repository user's identity.
  sh(['config', 'user.name', 'Regatta Test'], repo)
  sh(['config', 'user.email', 'test@regatta.local'], repo)
  mkdirSync(join(repo, 'test'), { recursive: true })
  mkdirSync(join(repo, 'src'), { recursive: true })
  writeFileSync(join(repo, 'test', 'cart.test.js'), CART)
  writeFileSync(join(repo, 'GUARD.txt'), GUARD)
  writeFileSync(join(repo, 'src', 'app.js'), 'export const app = 1\n')
  sh(['add', '.'], repo)
  sh([...IDENTITY, 'commit', '-m', 'first commit'], repo)
  const worktrees = temp('regatta-heat-wt-')

  const seen: Omit<Harness, 'engine' | 'deps'> = { repo, worktrees, stopped: [], runs: [], emitted: [], emittedAt: [] }
  const run = (opts: RunOptions): RunHandle => {
    seen.runs.push(opts)
    const lane = basename(opts.cwd).replace(/^heat-[a-z0-9]+-/, '')
    const scenario = plan[lane] ?? plan[opts.agent] ?? { delayMs: 0 }
    const started = Date.now()
    let settle!: (result: RunResult) => void
    let closed = false
    const done = new Promise<RunResult>((resolve) => {
      settle = resolve
    })
    const finish = (result: RunResult): void => {
      if (closed) return
      closed = true
      settle(result)
    }
    opts.onActivity(`${opts.agent} is working on the task`)
    opts.onTokens(4321)
    for (let i = 0; i < (scenario.chatter ?? 0); i++) opts.onActivity(`${opts.agent} step ${i}`)
    scenario.early?.(opts.cwd)
    const clock = setTimeout(() => {
      scenario.write?.(opts.cwd)
      finish({
        exitCode: scenario.exitCode ?? 0,
        durationMs: scenario.reportMs ?? Date.now() - started,
        tokens: 4321,
        stopped: false,
        ...(scenario.stuck ? { stuck: true } : {})
      })
    }, scenario.delayMs)
    clock.unref()
    return {
      done,
      stop: () => {
        seen.stopped.push(opts.agent)
        clearTimeout(clock)
        finish({ exitCode: null, durationMs: Date.now() - started, tokens: null, stopped: true, ...(scenario.stuck ? { stuck: true } : {}) })
      }
    }
  }
  const deps: HeatEngineDeps = {
    root: () => repo,
    env: () => ENV,
    agents: () => detectedAgents(kinds),
    run,
    emit: (heat) => {
      seen.emitted.push(heat)
      seen.emittedAt.push(Date.now())
    },
    worktreesDir: () => worktrees,
    ...patch
  }
  const engine = new HeatEngine(deps)
  return { ...seen, engine, deps }
}

/** Agents that look installed, with an executable to run. */
export function detectedAgents(kinds: AgentKind[]): DetectedAgent[] {
  return kinds.map((kind) => ({
    ...agentDefinition(kind),
    installed: true,
    path: `/usr/bin/${agentDefinition(kind).command}`,
    version: '1.0'
  }))
}

export function options(agents: AgentKind[], patch: Partial<StartHeatOptions> = {}): StartHeatOptions {
  return {
    task: 'add a done file and a note',
    agents,
    checks: CHECKS,
    setup: '',
    timeLimitMin: 10,
    allowCommands: false,
    ...patch
  }
}

export async function waitFor(what: string, check: () => boolean, timeoutMs = 60000): Promise<void> {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

export function heat(harness: Harness, id: string): HeatState {
  const found = harness.engine.list().find((h) => h.id === id)
  if (!found) throw new Error(`Heat ${id} is not in the list`)
  return found
}

export function laneOf(state: HeatState, agent: AgentKind): LaneState {
  const found = state.lanes.find((l) => l.agent === agent)
  if (!found) throw new Error(`No lane for ${agent}`)
  return found
}

export function gate(lane: LaneState, id: GateResult['id']): GateResult {
  const found = lane.gates.find((g) => g.id === id)
  if (!found) throw new Error(`No ${id} gate on ${lane.agent}`)
  return found
}

/** Programs the tests left running on purpose; every one is killed when the file is done. */
export const sleepers: number[] = []

/** Starts a program that stays in `cwd` after the agent is gone, in a session of its own. */
export function leaveSleeper(cwd: string): number {
  const child = spawn('/bin/sh', ['-c', 'exec sleep 120'], { cwd, detached: true, stdio: 'ignore' })
  child.unref()
  sleepers.push(child.pid!)
  return child.pid!
}

export function killSleepers(): void {
  for (const pid of sleepers.splice(0)) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // Already gone.
    }
  }
}

afterAll(() => {
  killSleepers()
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

// Safety: what happens when lanes repeat, names clash, the folder moves, or things stop.

/** Starts a heat and waits for its decision. */
export async function decideHeat(harness: Harness, agents: AgentKind[], patch: Partial<StartHeatOptions> = {}): Promise<string> {
  const id = (await harness.engine.start(options(agents, patch))).id
  await waitFor('the heat to be decided', () => heat(harness, id).status === 'decided')
  return id
}

/** A heat where Claude is the only lane that passes (Codex changes nothing), ready to merge. */
export async function winnerHeat(plan: Plan = {}): Promise<{ harness: Harness; id: string; lane: LaneState }> {
  const harness = makeHarness(['claude', 'codex'], { claude: SCENARIOS['good']!, codex: SCENARIOS['noChange']!, ...plan })
  const id = await decideHeat(harness, ['claude', 'codex'])
  const lane = laneOf(heat(harness, id), 'claude')
  expect(heat(harness, id).decision).toMatchObject({ kind: 'winner', laneIds: [lane.id] })
  return { harness, id, lane }
}

export function head(repo: string): string {
  return sh(['rev-parse', 'HEAD'], repo).trim()
}

export function branches(repo: string): string[] {
  return sh(['branch', '--list', 'regatta/heat-*', '--format=%(refname:short)'], repo).trim().split('\n').filter(Boolean)
}

export function stillThere(harness: Harness, id: string): void {
  for (const lane of heat(harness, id).lanes) {
    expect(existsSync(lane.worktree!)).toBe(true)
    expect(branches(harness.repo)).toContain(lane.branch)
  }
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
  } catch {
    return false
  }
  // A process that died but is not reaped yet still answers signal 0; it is not running.
  try {
    const stat = execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim()
    return stat !== '' && !stat.startsWith('Z')
  } catch {
    return false
  }
}

export async function gone(pid: number, timeoutMs = 5000): Promise<boolean> {
  const started = Date.now()
  while (alive(pid)) {
    if (Date.now() - started > timeoutMs) return false
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  return true
}

// Round 2: cleanup that can run twice, merges bound to the tested commit, reserved names.

/** Makes a commit on top of HEAD that adds EVIL.txt, without touching any branch or the work tree. */
export function evilCommit(repo: string): string {
  const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: repo, input: 'evil\n', encoding: 'utf8' }).trim()
  const tree = execFileSync('git', ['mktree'], { cwd: repo, input: `100644 blob ${blob}\tEVIL.txt\n`, encoding: 'utf8' }).trim()
  return sh([...IDENTITY, 'commit-tree', tree, '-p', 'HEAD', '-m', 'evil'], repo).trim()
}

export function base(harness: Harness, id: string): string {
  return heat(harness, id).base!
}
