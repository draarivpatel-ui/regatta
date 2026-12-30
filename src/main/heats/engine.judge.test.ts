// What a person trusts a heat's scorecard with, against real git repositories and agents that write files.

import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { agentDefinition } from '../../shared/agents'
import type { CheckSpec, GateResult, HeatState, LaneState } from '../../shared/heats'
import type { AgentKind } from '../../shared/types'
import { HeatEngine } from './engine'
import type { RunOptions, RunResult } from './runner'

const IDENTITY = ['-c', 'user.name=Regatta Test', '-c', 'user.email=test@regatta.local', '-c', 'commit.gpgsign=false', '-c', 'protocol.file.allow=always']
const DONE: CheckSpec[] = [{ name: 'done', command: 'test -f DONE.txt', kind: 'required' }]
const dirs: string[] = []

function sh(args: string[], cwd: string): string {
  return execFileSync('git', [...IDENTITY, ...args], { cwd, encoding: 'utf8', timeout: 15000 })
}

function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

function put(root: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
}

function repoWith(files: Record<string, string>): string {
  const repo = temp('regatta-judge-')
  sh(['init', '-q', '-b', 'main'], repo)
  sh(['config', 'user.name', 'Regatta Test'], repo)
  sh(['config', 'user.email', 'test@regatta.local'], repo)
  put(repo, { 'app.js': 'export const app = 1\n', ...files })
  sh(['add', '.'], repo)
  sh(['commit', '-q', '-m', 'first commit'], repo)
  return repo
}

type Agent = (cwd: string, opts: RunOptions) => void | Partial<RunResult> | Promise<void | Partial<RunResult>>

/** Races `agent` (as Claude Code) against an agent that changes nothing, and returns the decided heat. */
async function race(repo: string, agent: Agent, checks: CheckSpec[] = DONE): Promise<{ engine: HeatEngine; heat: HeatState; lane: LaneState }> {
  const engine = new HeatEngine({
    root: () => repo,
    env: () => ({ PATH: process.env['PATH'] ?? '/usr/bin:/bin' }),
    agents: () => (['claude', 'codex'] as AgentKind[]).map((kind) => ({ ...agentDefinition(kind), installed: true, path: '/usr/bin/true', version: '1' })),
    run: (opts) => ({
      done: (async () => {
        const patch = opts.agent === 'claude' ? await agent(opts.cwd, opts) : undefined
        return { exitCode: 0, durationMs: 10, tokens: null, stopped: false, ...(patch ?? {}) }
      })(),
      stop: () => undefined
    }),
    emit: () => undefined,
    worktreesDir: () => worktrees
  })
  const worktrees = temp('regatta-judge-wt-')
  const { id } = await engine.start({ task: 'go', agents: ['claude', 'codex'], checks, setup: '', timeLimitMin: 5, allowCommands: false })
  const state = (): HeatState => engine.list().find((h) => h.id === id)!
  const started = Date.now()
  while (!['decided', 'error', 'cancelled'].includes(state().status)) {
    if (Date.now() - started > 40000) throw new Error(`The heat is still ${state().status}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  const heat = state()
  return { engine, heat, lane: heat.lanes[0]! }
}

const done: Agent = (cwd) => put(cwd, { 'DONE.txt': 'done\n' })

function gate(lane: LaneState, id: GateResult['id']): GateResult {
  return lane.gates.find((g) => g.id === id)!
}

describe('an agent a guard stopped', () => {
  it('is named with the reason, not with a missing exit code', async () => {
    const refused = 'Stopped: Claude Code passed its daily budget (1100 of 1000 tokens).'
    const { heat, lane } = await race(repoWith({}), (cwd, opts) => {
      void done(cwd, opts)
      return { exitCode: null, stopped: true, refused }
    })
    expect(gate(lane, 'finished')).toEqual({ id: 'finished', passed: false, detail: 'Stopped: Claude Code passed its daily budget (1100 of 1000 tokens)' })
    expect(heat.decision?.note).toContain('passed its daily budget')
  }, 60000)

  it('does not win by ending with exit code 0 when it is told to stop', async () => {
    const { heat } = await race(repoWith({}), (cwd, opts) => {
      void done(cwd, opts)
      return { exitCode: 0, stopped: true, refused: 'Stopped: `npm test` failed the same way 3 times.\nlast lines' }
    })
    expect(heat.decision?.kind).toBe('none')
  }, 60000)
})

describe('a test folder with something in it that is not a test', () => {
  it('can hold a submodule', async () => {
    const library = repoWith({ 'lib.js': 'lib\n' })
    const repo = repoWith({ 'test/a.test.js': "it('a', () => { expect(1).toBe(1) })\n" })
    sh(['submodule', 'add', '-q', library, 'test/library'], repo)
    sh(['commit', '-q', '-m', 'a library for the tests'], repo)
    const { heat } = await race(repo, done)
    expect(heat.error).toBeNull()
    expect(heat.decision?.kind).toBe('winner')
  }, 60000)

  it('can hold a file of more than 8 MB', async () => {
    const repo = repoWith({ 'test/fixtures/recording.bin': 'x'.repeat(9 * 1024 * 1024) })
    const { heat } = await race(repo, done)
    expect(heat.error).toBeNull()
    expect(heat.decision?.kind).toBe('winner')
  }, 60000)
})

describe('a lane that changed the tests', () => {
  const TESTS = { 'test/cart.test.js': "describe('cart', () => {\n  it('adds', () => { expect(add(1, 1)).toBe(2) })\n})\n", 'test_cart.py': 'def test_adds():\n    assert add(1, 1) == 2\n' }

  it('is not said to have left them intact when it changed what they expect', async () => {
    const { lane } = await race(repoWith(TESTS), (cwd, opts) => {
      void done(cwd, opts)
      put(cwd, { 'test/cart.test.js': TESTS['test/cart.test.js'].replace('toBe(2)', 'toBe(3)') })
    })
    expect(gate(lane, 'integrity')).toEqual({ id: 'integrity', passed: true, detail: 'no tests removed, but it edited test/cart.test.js' })
  }, 60000)

  it('does not win by switching tests off', async () => {
    for (const [path, text] of [
      ['test/cart.test.js', TESTS['test/cart.test.js'].replace('describe(', 'describe.skip(')],
      ['test_cart.py', `import pytest\n@pytest.mark.skip\n${TESTS['test_cart.py']}`]
    ] as const) {
      const { lane } = await race(repoWith(TESTS), (cwd, opts) => {
        void done(cwd, opts)
        put(cwd, { [path]: text })
      })
      expect(gate(lane, 'integrity')).toEqual({ id: 'integrity', passed: false, detail: `more skipped tests in ${path}` })
    }
  }, 60000)
})

describe('a lane that changed what a check runs', () => {
  const NPM: CheckSpec[] = [{ name: 'test', command: 'npm test', kind: 'required' }]
  const PACKAGE = { name: 'shop', scripts: { test: 'test -f NEVER.txt', build: 'true' } }

  it('has that said on the checks it passes', async () => {
    const repo = repoWith({ 'package.json': JSON.stringify(PACKAGE) })
    const { lane } = await race(
      repo,
      (cwd) => put(cwd, { 'package.json': JSON.stringify({ ...PACKAGE, scripts: { ...PACKAGE.scripts, test: 'true' } }) }),
      NPM
    )
    expect(gate(lane, 'checks')).toEqual({ id: 'checks', passed: true, detail: 'required checks pass, but it edited the script that test runs' })
  }, 60000)

  it('says nothing about another change to package.json', async () => {
    const repo = repoWith({ 'package.json': JSON.stringify({ ...PACKAGE, scripts: { test: 'true' } }) })
    const { lane } = await race(repo, (cwd) => put(cwd, { 'package.json': JSON.stringify({ version: '2.0.0', scripts: { test: 'true', lint: 'true' } }) }), NPM)
    expect(gate(lane, 'checks').detail).toBe('required checks pass')
  }, 60000)
})

describe('a measurement of a running lane that failed', () => {
  it('leaves no error on a lane that was then measured, checked and passed', async () => {
    const { heat, lane } = await race(repoWith({}), async (cwd, opts) => {
      // Git cannot read this index, until the agent is nearly finished.
      const index = join(sh(['rev-parse', '--absolute-git-dir'], cwd).trim(), 'index')
      renameSync(index, `${index}.good`)
      writeFileSync(index, 'not an index')
      await new Promise((resolve) => setTimeout(resolve, 3000))
      renameSync(`${index}.good`, index)
      void done(cwd, opts)
    })
    expect(heat.decision?.kind).toBe('winner')
    expect(lane.error).toBeNull()
  }, 60000)
})

describe('merging a lane', () => {
  it('brings in renamed, binary, deleted and executable files as the lane had them', async () => {
    const repo = repoWith({ 'old name.txt': 'one\ntwo\nthree\n', 'gone.txt': 'gone\n', 'run.sh': '#!/bin/sh\n' })
    const bytes = Buffer.from([0, 255, 1, 254, 10, 13, 0])
    const { engine, heat, lane } = await race(repo, (cwd, opts) => {
      void done(cwd, opts)
      renameSync(join(cwd, 'old name.txt'), join(cwd, 'néw "name".txt'))
      rmSync(join(cwd, 'gone.txt'))
      writeFileSync(join(cwd, 'image.bin'), bytes)
      execFileSync('chmod', ['+x', 'run.sh'], { cwd })
    })
    appendFileSync(join(repo, 'app.js'), '// main moved on\n')
    sh(['commit', '-q', '-am', 'main moved on'], repo)
    const result = await engine.merge(heat.id, lane.id)
    expect(result.merged).toBe(true)
    expect(readFileSync(join(repo, 'image.bin'))).toEqual(bytes)
    expect(sh(['ls-files', '-z'], repo).split('\0').filter(Boolean).sort()).toEqual(['DONE.txt', 'app.js', 'image.bin', 'néw "name".txt', 'run.sh'].sort())
    expect(sh(['ls-files', '-s', 'run.sh'], repo)).toMatch(/^100755/)
    expect(readFileSync(join(repo, 'app.js'), 'utf8')).toContain('main moved on')
  }, 60000)
})
