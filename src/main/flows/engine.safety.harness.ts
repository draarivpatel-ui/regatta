// What engine.safety.test.ts and engine.safety.more.test.ts share: real repositories and processes, and a fake
// agent that writes the files.

import { execFileSync, spawn } from 'node:child_process'
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, expect, vi } from 'vitest'
import { agentDefinition } from '../../shared/agents'
import type { Flow, FlowRun, FlowStep } from '../../shared/flows'
import type { AgentKind, DetectedAgent } from '../../shared/types'
import { FlowEngine } from './engine'
import type { FlowEngineDeps } from './engine'
import type { RunHandle, RunOptions, RunResult } from '../heats/runner'

export const IDENTITY = ['-c', 'user.name=Regatta Test', '-c', 'user.email=test@regatta.local', '-c', 'commit.gpgsign=false']
export const ENV = { PATH: process.env['PATH'] ?? '/usr/bin:/bin' }
/** Every test touches git and the process table; the default five seconds is not for that. */
export const LONG = 60_000

export function sh(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 15000 })
}

export const dirs: string[] = []
export function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

/** Programs the tests left running on purpose; every one is killed when a test ends and when the file is done. */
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

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

afterEach(() => {
  vi.restoreAllMocks()
  killSleepers()
})
afterAll(() => {
  killSleepers()
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

/** What the fake agent does, and how long it takes. */
export interface Scenario {
  delayMs: number
  exitCode?: number
  write?: (cwd: string) => void
  /** The agent's run ends with some of its processes still alive (the supervisor gave up on them). */
  stuck?: boolean
  /** How long the agent takes to wind down once it is stopped. */
  stopMs?: number
  /** Runs when the stopped agent finally ends. */
  onStopped?: (cwd: string) => void
  /** The activity line the agent reports (its output, as the next step sees it). */
  activity?: string
}

export function writeDone(cwd: string): void {
  writeFileSync(join(cwd, 'DONE.txt'), 'done\n')
}

export function editApp(cwd: string): void {
  writeDone(cwd)
  appendFileSync(join(cwd, 'src', 'app.js'), '// changed by the agent\n')
}

export const SCENARIOS: Record<string, Scenario> = {
  writer: { delayMs: 40, write: writeDone },
  editor: { delayMs: 40, write: editApp },
  slow: { delayMs: 60000, write: writeDone },
  fail: { delayMs: 40, exitCode: 3, write: writeDone },
  stuck: { delayMs: 40, write: writeDone, stuck: true },
  /** Leaves programs behind but writes nothing, so the folder looks pristine and only the hold keeps it. */
  stuckQuiet: { delayMs: 40, stuck: true },
  stuckSlow: { delayMs: 60000, stuck: true }
}

export interface Harness {
  engine: FlowEngine
  repo: string
  dataDir: string
  worktrees: string
  /** Agents whose run was stopped by the engine. */
  stopped: AgentKind[]
  /** Every run state the engine sent to the window. */
  emitted: FlowRun[]
  /** The folder and the prompt of every agent the engine started, in order. */
  cwds: string[]
  prompts: string[]
  /** The dependencies the engine was built with, for a second engine over the same data. */
  deps: FlowEngineDeps
}

export function detectedAgents(kinds: AgentKind[]): DetectedAgent[] {
  return kinds.map((kind) => ({ ...agentDefinition(kind), installed: true, path: `/usr/bin/${agentDefinition(kind).command}`, version: '1.0' }))
}

export function makeHarness(plan: Partial<Record<AgentKind, Scenario>>, patch: Partial<FlowEngineDeps> = {}): Harness {
  const repo = temp('regatta-flow-safe-')
  sh(['init', '-b', 'main'], repo)
  // Merges that need a commit use the repository user's identity.
  sh(['config', 'user.name', 'Regatta Test'], repo)
  sh(['config', 'user.email', 'test@regatta.local'], repo)
  mkdirSync(join(repo, 'src'), { recursive: true })
  writeFileSync(join(repo, '.gitignore'), 'local/\nnode_modules/\n')
  writeFileSync(join(repo, 'src', 'app.js'), 'export const app = 1\n')
  writeFileSync(join(repo, 'README.md'), '# project\n')
  sh(['add', '.'], repo)
  sh([...IDENTITY, 'commit', '-m', 'first commit'], repo)
  const dataDir = temp('regatta-flow-safe-data-')
  const worktrees = temp('regatta-flow-safe-wt-')

  const stopped: AgentKind[] = []
  const emitted: FlowRun[] = []
  const cwds: string[] = []
  const prompts: string[] = []
  const run = (opts: RunOptions): RunHandle => {
    cwds.push(opts.cwd)
    prompts.push(opts.prompt)
    const scenario = plan[opts.agent] ?? { delayMs: 0 }
    const started = Date.now()
    let settle!: (result: RunResult) => void
    let closed = false
    const done = new Promise<RunResult>((resolve) => {
      settle = resolve
    })
    const finish = (result: RunResult): void => {
      if (closed) return
      closed = true
      settle({ ...result, ...(scenario.stuck ? { stuck: true } : {}) })
    }
    opts.onActivity(scenario.activity ?? `${opts.agent} is working`)
    const clock = setTimeout(() => {
      // A run whose folder was taken away while a slow agent was still "working" has nothing to write in.
      try {
        scenario.write?.(opts.cwd)
      } catch {
        // Like an agent started in a folder that is gone: it ends without its files.
      }
      finish({ exitCode: scenario.exitCode ?? 0, durationMs: Date.now() - started, tokens: null, stopped: false })
    }, scenario.delayMs)
    clock.unref()
    return {
      done,
      stop: () => {
        stopped.push(opts.agent)
        clearTimeout(clock)
        const end = (): void => {
          scenario.onStopped?.(opts.cwd)
          finish({ exitCode: null, durationMs: Date.now() - started, tokens: null, stopped: true })
        }
        if (scenario.stopMs) setTimeout(end, scenario.stopMs).unref()
        else end()
      }
    }
  }
  const deps: FlowEngineDeps = {
    dataDir,
    root: () => repo,
    env: () => ENV,
    agents: () => detectedAgents(['claude', 'codex']),
    run,
    emitFlows: () => undefined,
    emitRun: (state) => emitted.push(state),
    worktreesDir: () => worktrees,
    ...patch
  }
  return { engine: new FlowEngine(deps), repo, dataDir, worktrees, stopped, emitted, cwds, prompts, deps }
}

export function writerHarness(patch: Partial<FlowEngineDeps> = {}): Harness {
  return makeHarness({ claude: SCENARIOS['writer']! }, patch)
}

export function agentStep(id: string, prompt = 'Plan'): FlowStep {
  return { id, kind: 'agent', title: 'Plan it', agent: 'claude', prompt, command: '' }
}

export function checkStep(id: string, command: string): FlowStep {
  return { id, kind: 'check', title: 'Check it', agent: null, prompt: '', command }
}

export function approvalStep(id: string): FlowStep {
  return { id, kind: 'approval', title: 'Approve it', agent: null, prompt: '', command: '' }
}

export function makeFlow(overrides: Partial<Flow> = {}): Flow {
  return {
    id: '',
    name: 'Ship it',
    brief: 'a brief note',
    trigger: 'manual',
    isolate: true,
    steps: [agentStep('s1'), checkStep('s2', 'test -f DONE.txt')],
    createdAt: 0,
    updatedAt: 0,
    ...overrides
  }
}

export async function waitFor(what: string, check: () => boolean, timeoutMs = 60000): Promise<void> {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

export function runOf(h: Harness, id: string): FlowRun {
  const found = h.engine.runs().find((r) => r.id === id)
  if (!found) throw new Error(`Run ${id} is not in the list`)
  return found
}

export function notesOf(h: Harness, id: string): string {
  return (runOf(h, id).notes ?? []).join('\n')
}

/** Starts an isolated run of a flow and waits until it has ended with the status it ends in. */
export async function endedRun(h: Harness, flow: Partial<Flow> = {}, status: FlowRun['status'] = 'done'): Promise<FlowRun> {
  const saved = h.engine.save(makeFlow(flow))
  const started = await h.engine.run(saved.id)
  await waitFor(`the run to be ${status}`, () => runOf(h, started.id).status === status)
  return runOf(h, started.id)
}

export function head(repo: string): string {
  return sh(['rev-parse', 'HEAD'], repo).trim()
}

export function regattaBranches(repo: string): string[] {
  return sh(['branch', '--list', 'regatta/*', '--format=%(refname:short)'], repo)
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
}

/** The refs below refs/regatta/discarded/: where the tip of a deleted run branch is parked. */
export function parkedRefs(repo: string): string[] {
  return sh(['for-each-ref', '--format=%(refname)', 'refs/regatta/discarded/'], repo)
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
}

/** True when some keep ref under refs/regatta/discarded/ has the commit in its history (the keep commits are made so that it does). */
export function keepHolds(repo: string, id: string): boolean {
  return parkedRefs(repo).some((ref) => sh(['rev-list', ref], repo).split('\n').includes(id))
}

/** The ref the run's branch was kept at, as the note says it (the run's folder may have taken the plain name first). */
export function branchKeepRef(h: Harness, runId: string): string {
  const match = notesOf(h, runId).match(/Kept a copy of the run's work at (\S+) /)
  if (!match) throw new Error(`no keep note in: ${notesOf(h, runId)}`)
  return match[1]!
}

export function worktreeCount(repo: string): number {
  return sh(['worktree', 'list', '--porcelain'], repo)
    .split('\n')
    .filter((line) => line.startsWith('worktree ')).length
}

/** Commits files on the branch that is checked out in `cwd`. Returns the commit. */
export function commit(cwd: string, files: Record<string, string>, message = 'work'): string {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(cwd, path, '..'), { recursive: true })
    writeFileSync(join(cwd, path), content)
  }
  sh(['add', '-A'], cwd)
  sh([...IDENTITY, 'commit', '-m', message], cwd)
  return head(cwd)
}

/** The folder is exactly as it was: same commit, nothing half merged, nothing changed. */
export function untouched(h: Harness, before: string): void {
  expect(head(h.repo)).toBe(before)
  expect(existsSync(join(h.repo, '.git', 'MERGE_HEAD'))).toBe(false)
  expect(sh(['status', '--porcelain'], h.repo).trim()).toBe('')
}

/** The run still has what it made: its worktree, its branch, and the proof of both. */
export function intact(h: Harness, run: FlowRun): void {
  const now = runOf(h, run.id)
  expect(now.status).toBe('done')
  expect(now.worktree).toBe(run.worktree)
  expect(now.branch).toBe(run.branch)
  expect(existsSync(run.worktree!)).toBe(true)
  expect(regattaBranches(h.repo)).toContain(run.branch)
}

/** A fingerprint of everything in a folder: names, kinds, modes, file contents and link targets. */
export function digest(folder: string): string {
  const hash = createHash('sha256')
  const walk = (dir: string, label: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name)
      const stat = lstatSync(path)
      const here = `${label}/${name}`
      if (stat.isSymbolicLink()) {
        hash.update(`L ${here} -> ${readlinkSync(path)}\n`)
      } else if (stat.isDirectory()) {
        hash.update(`D ${here} ${(stat.mode & 0o777).toString(8)}\n`)
        walk(path, here)
      } else {
        hash.update(`F ${here} ${(stat.mode & 0o777).toString(8)} ${stat.size}\n`)
        hash.update(readFileSync(path))
      }
    }
  }
  walk(folder, '')
  return hash.digest('hex')
}

/**
 * Starts an isolated run whose check cannot be stopped (its group ignores every signal, as an
 * unkillable process would), stops the run, and returns the folder the engine now holds. The
 * caller kills the leftover program with `kill`.
 */
export async function stuckCheck(h: Harness): Promise<{ id: string; folder: string; pidFile: string; kill: () => void }> {
  const real = process.kill.bind(process)
  vi.spyOn(process, 'kill').mockImplementation(((pid: number, signal?: string | number) => {
    if (pid < 0 && signal !== 0) return true
    return real(pid, signal as NodeJS.Signals)
  }) as typeof process.kill)
  const saved = h.engine.save(makeFlow({ steps: [agentStep('s1'), checkStep('s2', 'echo $$ > shell.pid; sleep 300')] }))
  const started = await h.engine.run(saved.id)
  const folder = join(h.worktrees, `flow-${started.id}-check-2`)
  const pidFile = join(folder, 'shell.pid')
  await waitFor('the check to run', () => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== '')
  const pid = Number(readFileSync(pidFile, 'utf8').trim())
  h.engine.stop(started.id)
  await waitFor('the run to stop', () => runOf(h, started.id).status === 'stopped')
  vi.restoreAllMocks()
  return {
    id: started.id,
    folder,
    pidFile,
    kill: () => {
      try {
        real(-pid, 'SIGKILL')
      } catch {
        // Already gone.
      }
    }
  }
}

/** What deleting a flow says while one of its runs is starting, running or still holds something. */
export const REFUSAL = 'This flow has a run that is still running or still holds a worktree; discard or merge it first.'

/**
 * A post-checkout hook in the repository: git runs it in each new worktree once it has checked it out
 * (the user's own hook, as git-lfs installs one). A failing one makes `git worktree add` report an
 * error with the worktree and the branch in place.
 */
export function hook(repo: string, body: string): void {
  const file = join(repo, '.git', 'hooks', 'post-checkout')
  mkdirSync(join(repo, '.git', 'hooks'), { recursive: true })
  writeFileSync(file, `#!/bin/sh\n${body}\n`)
  chmodSync(file, 0o755)
}

/** The user's branch is where it was and holds no run files. */
export function untouchedMain(h: Harness, before: string): void {
  expect(head(h.repo)).toBe(before)
  expect(existsSync(join(h.repo, 'DONE.txt'))).toBe(false)
}
