import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { agentDefinition } from '../shared/agents'
import type { BudgetState } from '../shared/budgets'
import type { AgentKind } from '../shared/types'
import type { UsageSummary } from '../shared/usage'
import { BudgetGuard, normalizeCommandOutput, type BudgetDeps } from './budgets'
import type { RunHandle, RunOptions, RunResult } from './heats/runner'

const NOW = Date.parse('2026-06-15T14:00:00Z')
const DAY_MS = 24 * 60 * 60 * 1000

function emptySummary(overrides: Partial<UsageSummary> = {}): UsageSummary {
  return {
    agents: [],
    limits: [],
    checkedAt: NOW,
    ...overrides
  }
}

function makeOpts(agent: AgentKind = 'claude', overrides: Partial<RunOptions> = {}): RunOptions {
  return {
    agent,
    command: 'echo',
    baseArgs: [],
    prompt: 'test',
    cwd: '/tmp',
    env: {},
    allowCommands: false,
    onActivity: () => undefined,
    onTokens: () => undefined,
    ...overrides
  }
}

describe('BudgetGuard', () => {
  let dataDir: string

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'regatta-budgets-test-'))
  })

  afterEach(async () => {
    await rm(dataDir, { recursive: true, force: true })
  })

  function makeGuard(overrides: Partial<BudgetDeps> = {}): {
    guard: BudgetGuard
    emitted: BudgetState[][]
    usageCalls: () => number
  } {
    let calls = 0
    const emitted: BudgetState[][] = []
    const guard = new BudgetGuard({
      dataDir,
      usage: async () => {
        calls += 1
        return emptySummary()
      },
      agentName: (agent) => agentDefinition(agent).name ?? agent,
      emit: (s) => emitted.push(s),
      now: () => NOW,
      ...overrides
    })
    return { guard, emitted, usageCalls: () => calls }
  }

  it('ignores a saved budget for an agent whose usage Regatta does not measure', async () => {
    await writeFile(join(dataDir, 'budgets.json'), JSON.stringify({ daily: { copilot: 1 }, ledger: {} }), 'utf8')
    const { guard } = makeGuard()
    expect(guard.prefs().daily['copilot']).toBe(1)
    expect(await guard.states()).toEqual([])
    expect(guard.set('copilot', 2).daily['copilot']).toBe(1)
    expect(await guard.states()).toEqual([])
  })

  it('uses the newer completed scan when parallel budget checks finish out of order', async () => {
    let finish!: (summary: UsageSummary) => void
    const usage = vi.fn(async () => emptySummary())
    const { guard } = makeGuard({ usage })
    guard.set('claude', 1000)
    await guard.states()
    usage.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    usage.mockResolvedValueOnce(emptySummary({
      agents: [{ agent: 'claude', runs: 1, tokensToday: 1100, tokensMonth: 1100, daily: [], reported: true }]
    }))
    const run = vi.fn(() => ({
      done: Promise.resolve({ exitCode: 0, durationMs: 1, tokens: null, stopped: false }),
      stop: () => undefined
    }))
    const wrapped = guard.wrap(run)
    const first = wrapped(makeOpts())
    expect((await wrapped(makeOpts()).done).refused).toContain('1100 of 1000')
    finish(emptySummary())
    expect((await first.done).refused).toContain('1100 of 1000')
    expect(run).not.toHaveBeenCalled()
  })

  it('does not launch a detached agent if shutdown starts during the usage scan', async () => {
    let quitting = false
    let finish!: (summary: UsageSummary) => void
    const { guard } = makeGuard({
      isQuitting: () => quitting,
      usage: () => new Promise((resolve) => { finish = resolve })
    })
    const run = vi.fn(() => ({
      done: Promise.resolve({ exitCode: 0, durationMs: 1, tokens: null, stopped: false }),
      stop: () => undefined
    }))
    const pending = guard.wrap(run)(makeOpts('codex'))
    quitting = true
    finish(emptySummary())
    const result = await pending.done
    expect(run).not.toHaveBeenCalled()
    expect(result.stopped).toBe(true)
  })

  it('saves and loads daily budgets atomically, off by default', async () => {
    const { guard } = makeGuard()
    expect(guard.prefs()).toEqual({ daily: {} })

    expect(guard.set('claude', 5000)).toEqual({ daily: { claude: 5000 } })
    expect(guard.set('codex', 2000)).toEqual({ daily: { claude: 5000, codex: 2000 } })

    const raw = JSON.parse(await readFile(join(dataDir, 'budgets.json'), 'utf8')) as {
      daily: Record<string, number>
    }
    expect(raw.daily).toEqual({ claude: 5000, codex: 2000 })

    // Reload from disk in a fresh instance
    const reloaded = makeGuard()
    expect(reloaded.guard.prefs()).toEqual({ daily: { claude: 5000, codex: 2000 } })

    // Clear with null
    expect(reloaded.guard.set('claude', null)).toEqual({ daily: { codex: 2000 } })
  })

  it('keeps a full day in the ledger when the clock moves back across midnight', async () => {
    let clock = new Date(2026, 5, 16, 0, 15).getTime()
    const deps = { now: () => clock, usage: async () => emptySummary({ checkedAt: clock }) }
    const { guard } = makeGuard(deps)
    guard.set('claude', 1000)
    const run = vi.fn(() => ({
      done: Promise.resolve({ exitCode: 0, durationMs: 1, tokens: 1000, stopped: false }),
      stop: () => undefined
    }))
    await guard.wrap(run)(makeOpts()).done

    clock -= 30 * 60_000
    makeGuard(deps).guard.set('codex', 2000)
    clock += 30 * 60_000
    const result = await makeGuard(deps).guard.wrap(run)(makeOpts()).done
    expect(run).toHaveBeenCalledTimes(1)
    expect(result.refused).toContain('budget is full')
  })

  it.each([10_000, -3_600_000])('checks current Claude spending before launch after a clock change of %i ms', async (delta) => {
    let clock = NOW
    let tokensToday = 100
    const { guard } = makeGuard({
      now: () => clock,
      usage: async () => emptySummary({
        checkedAt: clock,
        agents: [{ agent: 'claude', runs: 1, tokensToday, tokensMonth: tokensToday, daily: [], reported: true }]
      })
    })
    guard.set('claude', 1000)
    expect((await guard.states())[0]?.usedToday).toBe(100)
    clock += delta
    tokensToday = 1100
    const run = vi.fn(() => ({
      done: Promise.resolve({ exitCode: 0, durationMs: 1, tokens: 1, stopped: false }),
      stop: () => undefined
    }))
    const result = await guard.wrap(run)(makeOpts()).done
    expect(run).not.toHaveBeenCalled()
    expect(result.refused).toContain('1100 of 1000')
  })

  it('keeps unreadable folder names out of activity and refusal text shared with other agents', async () => {
    const folder = join(dataDir, 'private-account')
    const { guard } = makeGuard({
      usage: async () => emptySummary({ incomplete: ['codex'], unreadable: { codex: folder } })
    })
    guard.set('codex', 1000)
    const activity: string[] = []
    const result = await guard.wrap(vi.fn())(makeOpts('codex', { onActivity: (line) => activity.push(line) })).done
    expect(activity).toHaveLength(1)
    for (const text of [activity[0], result.refused]) {
      expect(text).toContain('could not read all usage')
      expect(text).not.toContain(folder)
      expect(text).toContain('Settings')
    }
  })

  it('keeps a partial flag with the cached budget total until the next complete scan', async () => {
    let clock = NOW
    let partial = true
    const { guard, emitted } = makeGuard({
      now: () => clock,
      usage: async () => emptySummary({
        checkedAt: clock,
        agents: [{ agent: 'claude', runs: 1, tokensToday: 100, tokensMonth: 100, daily: [], reported: true }],
        incomplete: partial ? ['claude'] : []
      })
    })
    guard.set('claude', 1000)
    await guard.states()
    emitted.length = 0
    partial = false
    clock += 10_000
    expect((await guard.states())[0]).toMatchObject({ usedToday: 100, incomplete: true })
    clock += 51_000
    expect((await guard.states())[0]?.incomplete).toBeFalsy()
    expect(emitted).toHaveLength(1)
    expect(emitted[0]?.[0]?.incomplete).toBeFalsy()
  })

  it('caches deps.usage() for 60 seconds', async () => {
    let clock = NOW
    let calls = 0
    const guard = new BudgetGuard({
      dataDir,
      usage: async () => {
        calls += 1
        return emptySummary({
          agents: [{ agent: 'claude', runs: 1, tokensToday: calls * 100, tokensMonth: 100, daily: [], reported: true }]
        })
      },
      agentName: (a) => agentDefinition(a).name ?? a,
      emit: () => undefined,
      now: () => clock
    })
    guard.set('claude', 1000)

    const s1 = await guard.states()
    expect(s1[0]?.usedToday).toBe(100)
    const callsAfterFirst = calls

    clock += 30_000
    const s2 = await guard.states()
    expect(s2[0]?.usedToday).toBe(100)
    expect(calls).toBe(callsAfterFirst)

    clock += 31_000
    const s3 = await guard.states()
    expect(s3[0]?.usedToday).toBe(calls * 100)
    expect(calls).toBe(callsAfterFirst + 1)
  })

  it('computes ok, near (from 80%), and over states and emits when level changes', async () => {
    let tokensToday = 500
    let clock = NOW
    const emitted: BudgetState[][] = []
    const guard = new BudgetGuard({
      dataDir,
      usage: async () =>
        emptySummary({
          agents: [{ agent: 'claude', runs: 1, tokensToday, tokensMonth: tokensToday, daily: [], reported: true }]
        }),
      agentName: (a) => agentDefinition(a).name ?? a,
      emit: (s) => emitted.push(s),
      now: () => clock
    })

    guard.set('claude', 1000)
    await new Promise((r) => setTimeout(r, 10))
    emitted.length = 0

    const okStates = await guard.states()
    expect(okStates).toEqual([
      { agent: 'claude', budget: 1000, usedToday: 500, level: 'ok' }
    ])
    expect(emitted).toHaveLength(0)

    // Advance past cache to 800 tokens (80% -> near)
    clock += 61_000
    tokensToday = 800
    const nearStates = await guard.states()
    expect(nearStates[0]?.level).toBe('near')
    expect(emitted).toHaveLength(1)
    expect(emitted[0]?.[0]?.level).toBe('near')

    // Calling again at 850 (still near) does not emit again
    clock += 61_000
    tokensToday = 850
    await guard.states()
    expect(emitted).toHaveLength(1)

    // Advance to 1001 tokens (> 100% -> over)
    clock += 61_000
    tokensToday = 1001
    const overStates = await guard.states()
    expect(overStates[0]?.level).toBe('over')
    expect(emitted).toHaveLength(2)
    expect(emitted[1]?.[0]?.level).toBe('over')
  })

  it('adds headless ledger tokens for Claude and Fake, but not for Codex, and prunes entries older than 14 days', async () => {
    const oldDay = new Date(NOW - 20 * DAY_MS).toISOString().slice(0, 10)
    await writeFile(
      join(dataDir, 'budgets.json'),
      JSON.stringify({
        daily: { claude: 5000, codex: 5000, fake: 5000 },
        ledger: { [oldDay]: { claude: 9999 } }
      }),
      'utf8'
    )

    const { guard } = makeGuard({
      usage: async () =>
        emptySummary({
          agents: [
            { agent: 'claude', runs: 1, tokensToday: 1000, tokensMonth: 1000, daily: [], reported: true },
            { agent: 'codex', runs: 1, tokensToday: 2000, tokensMonth: 2000, daily: [], reported: true }
          ]
        })
    })

    const wrapped = guard.wrap((opts) => ({
      done: Promise.resolve({
        exitCode: 0,
        durationMs: 50,
        tokens: opts.agent === 'claude' ? 400 : opts.agent === 'codex' ? 600 : 300,
        stopped: false
      }),
      stop: () => undefined
    }))

    await wrapped(makeOpts('claude')).done
    await wrapped(makeOpts('codex')).done
    await wrapped(makeOpts('fake')).done

    const states = await guard.states()
    const claudeState = states.find((s) => s.agent === 'claude')
    const codexState = states.find((s) => s.agent === 'codex')
    const fakeState = states.find((s) => s.agent === 'fake')

    // Claude gets usage (1000) + ledger (400) = 1400
    expect(claudeState?.usedToday).toBe(1400)
    // Codex writes no ledger entry; its lower bound is the pre-run 2000 plus the 600 this run reported.
    expect(codexState?.usedToday).toBe(2600)
    // Fake gets ledger (300)
    expect(fakeState?.usedToday).toBe(300)

    const saved = JSON.parse(await readFile(join(dataDir, 'budgets.json'), 'utf8')) as {
      ledger: Record<string, unknown>
    }
    expect(saved.ledger[oldDay]).toBeUndefined()
  })

  describe('when budgets.json cannot be read', () => {
    const file = (name = 'budgets.json'): string => join(dataDir, name)
    const read = (name: string): Promise<string> => readFile(file(name), 'utf8')
    const files = async (): Promise<string[]> => (await readdir(dataDir)).sort()

    it.each([
      ['a comma too many', '{ "daily": { "claude": 5000, } }'],
      ['an empty file', ''],
      ['JSON that is no budgets file', '[5000]']
    ])('keeps a copy before the first save: %s', async (_name, text) => {
      await writeFile(file(), text)
      const { guard } = makeGuard()
      expect(guard.prefs()).toEqual({ daily: {}, broken: { copy: file('budgets.json.broken') } })
      expect(await read('budgets.json.broken')).toBe(text)
      expect(await read('budgets.json')).toBe(text)

      guard.set('claude', 700)
      expect(await read('budgets.json.broken')).toBe(text)
      expect(makeGuard().guard.prefs()).toEqual({ daily: { claude: 700 } })
      expect(await files()).toEqual(['budgets.json', 'budgets.json.broken'])
    })

    it('never writes over an older copy, and copies the same file only once', async () => {
      for (const text of ['first', 'second', 'second', 'third']) {
        await writeFile(file(), text)
        makeGuard()
      }
      expect(await files()).toEqual(['budgets.json', 'budgets.json.broken', 'budgets.json.broken-2', 'budgets.json.broken-3'])
      expect(await read('budgets.json.broken')).toBe('first')
      expect(await read('budgets.json.broken-2')).toBe('second')
      expect(makeGuard().guard.prefs().broken).toEqual({ copy: file('budgets.json.broken-3') })
    })

    it('leaves the broken file alone while no copy can be made', async () => {
      await writeFile(file(), 'broken')
      await chmod(file(), 0o000)
      const { guard } = makeGuard()
      expect(guard.set('claude', 700)).toEqual({ daily: { claude: 700 }, broken: { copy: null } })
      expect(await files()).toEqual(['budgets.json'])

      await chmod(file(), 0o600)
      expect(await read('budgets.json')).toBe('broken')
      expect(guard.set('claude', 800).broken).toEqual({ copy: file('budgets.json.broken') })
      expect(await read('budgets.json.broken')).toBe('broken')
      expect(makeGuard().guard.prefs()).toEqual({ daily: { claude: 800 } })
    })

    it('saves again once a broken file that could not be copied is gone', async () => {
      await writeFile(file(), 'broken')
      await chmod(file(), 0o000)
      const { guard } = makeGuard()
      await rm(file())
      guard.set('claude', 700)
      expect(makeGuard().guard.prefs()).toEqual({ daily: { claude: 700 } })
    })

    it('says nothing when the file is missing, because that is the first start', async () => {
      const { guard } = makeGuard()
      expect(guard.prefs()).toEqual({ daily: {} })
      expect(await files()).toEqual([])
    })
  })

  it('refuses to start a run when the agent is already past its daily budget', async () => {
    const { guard } = makeGuard({
      usage: async () =>
        emptySummary({
          agents: [{ agent: 'claude', runs: 1, tokensToday: 1500, tokensMonth: 1500, daily: [], reported: true }]
        })
    })
    guard.set('claude', 1000)

    const runSpy = vi.fn()
    const wrapped = guard.wrap(runSpy)
    const activities: string[] = []

    const handle = wrapped(
      makeOpts('claude', {
        onActivity: (line) => activities.push(line)
      })
    )
    const result = await handle.done

    expect(runSpy).not.toHaveBeenCalled()
    const expectedLine = 'Not started: Claude Code is past its daily budget (1500 of 1000 tokens).'
    expect(activities).toEqual([expectedLine])
    expect(result).toEqual({
      exitCode: null,
      durationMs: 0,
      tokens: null,
      stopped: true,
      refused: expectedLine
    })
  })

  it.each([
    [1500, 'Not started: Claude Code is past its daily budget (1500 of 1000 tokens).'],
    [1000, "Not started: Claude Code's daily budget is full (1000 of 1000 tokens)."]
  ])('names the budget when the part of the usage it could read is already %i of 1000', async (tokensToday, line) => {
    const { guard } = makeGuard({
      usage: async () =>
        emptySummary({
          agents: [{ agent: 'claude', runs: 1, tokensToday, tokensMonth: tokensToday, daily: [], reported: true }],
          incomplete: ['claude']
        })
    })
    guard.set('claude', 1000)
    const run = vi.fn()
    expect((await guard.wrap(run)(makeOpts()).done).refused).toBe(line)
    expect(run).not.toHaveBeenCalled()
  })

  it('stops a running agent when its reported tokens push it past its daily budget and drops later activity', async () => {
    const { guard } = makeGuard({
      usage: async () =>
        emptySummary({
          agents: [{ agent: 'claude', runs: 1, tokensToday: 700, tokensMonth: 700, daily: [], reported: true }]
        })
    })
    guard.set('claude', 1000)

    let resolveRun!: (res: RunResult) => void
    let stopped = false

    const wrapped = guard.wrap((opts) => {
      queueMicrotask(() => {
        opts.onActivity('Working on step 1')
        opts.onTokens(200) // 700 + 200 = 900 <= 1000 (ok)
        opts.onActivity('Working on step 2')
        opts.onTokens(400) // 700 + 400 = 1100 > 1000 (over!)
        opts.onActivity('Trailing line from dying agent that must be dropped')
      })
      return {
        done: new Promise<RunResult>((r) => {
          resolveRun = r
        }),
        stop: () => {
          stopped = true
          resolveRun({ exitCode: 143, durationMs: 120, tokens: 400, stopped: true })
        }
      } satisfies RunHandle
    })

    const activities: string[] = []
    const result = await wrapped(
      makeOpts('claude', {
        onActivity: (line) => activities.push(line)
      })
    ).done

    expect(stopped).toBe(true)
    const expectedStop = 'Stopped: Claude Code passed its daily budget (1100 of 1000 tokens).'
    expect(activities).toEqual(['Working on step 1', 'Working on step 2', expectedStop])
    expect(result.stopped).toBe(true)
    expect(result.refused).toBe(expectedStop)

    // Final tokens (400) were recorded in ledger
    const states = await guard.states()
    expect(states[0]?.usedToday).toBe(1100)
  })

  /** A run the test drives: it reports tokens when told to, and ends when told to or when it is stopped. */
  function drivenRuns(): { run: (opts: RunOptions) => RunHandle; runs: { opts: RunOptions; stopped: boolean; end: (tokens: number) => void }[] } {
    const runs: { opts: RunOptions; stopped: boolean; end: (tokens: number) => void }[] = []
    return {
      runs,
      run: (opts) => {
        let settle!: (result: RunResult) => void
        const done = new Promise<RunResult>((resolve) => {
          settle = resolve
        })
        const entry = {
          opts,
          stopped: false,
          end: (tokens: number) => settle({ exitCode: 0, durationMs: 1, tokens, stopped: false })
        }
        runs.push(entry)
        return {
          done,
          stop: () => {
            entry.stopped = true
            settle({ exitCode: null, durationMs: 1, tokens: null, stopped: true })
          }
        }
      }
    }
  }

  it('counts what other runs of the same agent have used so far, not only what was used when a run started', async () => {
    const { guard } = makeGuard()
    guard.set('claude', 1000)
    const { run, runs } = drivenRuns()
    const wrapped = guard.wrap(run)
    const first = wrapped(makeOpts('claude'))
    const second = wrapped(makeOpts('claude'))
    await vi.waitFor(() => expect(runs).toHaveLength(2))
    runs[0]!.opts.onTokens(800)
    runs[1]!.opts.onTokens(150)
    expect(runs.map((r) => r.stopped)).toEqual([false, false])
    runs[1]!.opts.onTokens(300)
    expect(runs.map((r) => r.stopped)).toEqual([false, true])
    expect((await second.done).refused).toBe('Stopped: Claude Code passed its daily budget (1100 of 1000 tokens).')
    // What a run that ended used still counts, and once.
    const third = wrapped(makeOpts('claude'))
    expect((await third.done).refused).toBe('Not started: Claude Code is past its daily budget (1100 of 1000 tokens).')
    runs[0]!.end(800)
    await first.done
    expect((await guard.states())[0]?.usedToday).toBe(1100)
  })

  it('looks at the usage of Codex again after a Codex run, whose tokens are only there', async () => {
    let tokensToday = 100
    const { guard } = makeGuard({
      usage: async () => emptySummary({ agents: [{ agent: 'codex', runs: 1, tokensToday, tokensMonth: tokensToday, daily: [], reported: true }] })
    })
    guard.set('codex', 1000)
    const { run, runs } = drivenRuns()
    const wrapped = guard.wrap(run)
    const first = wrapped(makeOpts('codex'))
    await vi.waitFor(() => expect(runs).toHaveLength(1))
    tokensToday = 5000
    runs[0]!.end(4900)
    await first.done
    expect((await guard.states())[0]?.level).toBe('over')
    expect((await wrapped(makeOpts('codex')).done).refused).toBe('Not started: Codex is past its daily budget (5000 of 1000 tokens).')
  })

  it('lets a run keep its result when only its final count passes the budget', async () => {
    const { guard } = makeGuard()
    guard.set('claude', 1000)
    const { run, runs } = drivenRuns()
    const seen: number[] = []
    const handle = guard.wrap(run)(makeOpts('claude', { onTokens: (total) => seen.push(total) }))
    await vi.waitFor(() => expect(runs).toHaveLength(1))
    runs[0]!.opts.onTokens(1200, true)
    expect(runs[0]!.stopped).toBe(false)
    runs[0]!.end(1200)
    expect(await handle.done).toMatchObject({ exitCode: 0, stopped: false, tokens: 1200 })
    expect(seen).toEqual([1200])
    expect((await guard.states())[0]?.level).toBe('over')
  })

  it('does not hold what was used yesterday against a run that goes on after midnight', async () => {
    let clock = new Date(2026, 5, 15, 23, 50).getTime()
    const { guard } = makeGuard({
      now: () => clock,
      usage: async () => ({
        ...emptySummary({ agents: [{ agent: 'claude', runs: 1, tokensToday: 900, tokensMonth: 900, daily: [], reported: true }] }),
        checkedAt: clock
      })
    })
    guard.set('claude', 1000)
    const { run, runs } = drivenRuns()
    const handle = guard.wrap(run)(makeOpts('claude'))
    await vi.waitFor(() => expect(runs).toHaveLength(1))
    clock += 20 * 60_000
    runs[0]!.opts.onTokens(200)
    expect(runs[0]!.stopped).toBe(false)
    runs[0]!.opts.onTokens(1100)
    expect(runs[0]!.stopped).toBe(true)
    await handle.done
  })

  it('stops a run when the same failing command fails the same way 3 times in a row, ignoring durations', async () => {
    const { guard } = makeGuard()
    const base25 = Array.from({ length: 25 }, (_, i) => `failure line ${i + 1}`).join('\n')
    let stopCalled = false
    const wrappedLoop = guard.wrap((opts) => {
      queueMicrotask(() => {
        opts.onActivity('Starting tests')
        opts.onCommand?.({ command: 'npm test', failed: true, output: `${base25}\nRan in 0.84s` })
        opts.onCommand?.({ command: 'npm test', failed: true, output: `${base25}\nRan in 0.91s` })
        opts.onCommand?.({ command: 'npm test', failed: true, output: `${base25}\nRan in 120ms` })
        opts.onActivity('After stop line dropped')
      })
      return {
        done: new Promise<RunResult>((resolve) => {
          setTimeout(() => resolve({ exitCode: 1, durationMs: 80, tokens: 250, stopped: stopCalled }), 10)
        }),
        stop: () => {
          stopCalled = true
        }
      }
    })

    const activities: string[] = []
    const res = await wrappedLoop(makeOpts('fake', { onActivity: (l) => activities.push(l) })).done
    expect(stopCalled).toBe(true)
    expect(activities).toEqual(['Starting tests', 'Stopped: `npm test` failed the same way 3 times.'])
    expect(res.stopped).toBe(true)
    expect(res.refused).toBeDefined()
    const refusedLines = res.refused!.split('\n')
    expect(refusedLines[0]).toBe('Stopped: `npm test` failed the same way 3 times.')
    // Headline + last 20 lines of output = 21 lines total
    expect(refusedLines).toHaveLength(21)
    expect(refusedLines[1]).toBe('failure line 7')
    expect(refusedLines[20]).toBe('Ran in 120ms')
  })

  it('resets the loop guard streak on a successful command or a different failure', async () => {
    const { guard } = makeGuard()
    let stopCalled = false

    const wrapped = guard.wrap((opts) => {
      queueMicrotask(() => {
        // 2 identical failures
        opts.onCommand?.({ command: 'npm test', failed: true, output: 'err A in 10ms' })
        opts.onCommand?.({ command: 'npm test', failed: true, output: 'err A in 20ms' })
        // 1 success resets streak
        opts.onCommand?.({ command: 'npm test', failed: false, output: 'ok' })
        // 2 more identical failures
        opts.onCommand?.({ command: 'npm test', failed: true, output: 'err A in 30ms' })
        opts.onCommand?.({ command: 'npm test', failed: true, output: 'err A in 40ms' })
        // 1 different failure output resets streak
        opts.onCommand?.({ command: 'npm test', failed: true, output: 'err B in 50ms' })
        // 2 more of err A
        opts.onCommand?.({ command: 'npm test', failed: true, output: 'err A in 60ms' })
        opts.onCommand?.({ command: 'npm test', failed: true, output: 'err A in 70ms' })
      })
      return {
        done: new Promise<RunResult>((resolve) => {
          setTimeout(() => resolve({ exitCode: 0, durationMs: 30, tokens: 50, stopped: stopCalled }), 10)
        }),
        stop: () => {
          stopCalled = true
        }
      }
    })

    const res = await wrapped(makeOpts('fake')).done
    expect(stopCalled).toBe(false)
    expect(res.refused).toBeUndefined()
  })

  it('normalizes durations and timestamps out of command output', () => {
    const a = normalizeCommandOutput('  3 failing tests in 0.84s (12ms) at 2026-06-15T14:22:01.123Z  ')
    const b = normalizeCommandOutput('3   failing tests in 1.92s (450ms) at 2026-06-15T14:22:09.999Z')
    expect(a).toBe(b)
  })
})

describe('BudgetGuard review regressions', () => {
  function driven(): { run: (opts: RunOptions) => RunHandle; runs: { opts: RunOptions; stopped: boolean; end: (tokens: number) => void }[] } {
    const runs: { opts: RunOptions; stopped: boolean; end: (tokens: number) => void }[] = []
    return {
      runs,
      run: (opts) => {
        let settle!: (result: RunResult) => void
        const done = new Promise<RunResult>((resolve) => {
          settle = resolve
        })
        const entry = {
          opts,
          stopped: false,
          end: (tokens: number) => settle({ exitCode: 0, durationMs: 1, tokens, stopped: false })
        }
        runs.push(entry)
        return {
          done,
          stop: () => {
            entry.stopped = true
            settle({ exitCode: null, durationMs: 1, tokens: null, stopped: true })
          }
        }
      }
    }
  }

  function codexSummary(tokensToday: number, clock: number): UsageSummary {
    return emptySummary({
      agents: [{ agent: 'codex', runs: 1, tokensToday, tokensMonth: tokensToday, daily: [], reported: true }],
      checkedAt: clock
    })
  }

  async function makeTempGuard(overrides: Partial<BudgetDeps>): Promise<{ guard: BudgetGuard; dataDir: string }> {
    const dataDir = await mkdtemp(join(tmpdir(), 'regatta-budget-review-'))
    const guard = new BudgetGuard({
      dataDir,
      usage: async () => emptySummary(),
      agentName: (agent) => agentDefinition(agent).name ?? agent,
      emit: () => undefined,
      now: () => NOW,
      ...overrides
    })
    return { guard, dataDir }
  }

  it('refuses a new positive-token run when the budget is exactly full', async () => {
    const { guard, dataDir } = await makeTempGuard({})
    try {
      guard.set('claude', 1000)
      const { run, runs } = driven()
      const wrapped = guard.wrap(run)
      const first = wrapped(makeOpts('claude'))
      await vi.waitFor(() => expect(runs).toHaveLength(1))
      runs[0]!.opts.onTokens(1000)
      runs[0]!.end(1000)
      const firstResult = await first.done
      const second = wrapped(makeOpts('claude'))
      await new Promise((resolve) => setTimeout(resolve, 30))
      if (runs[1]) runs[1].end(10)
      const secondResult = await second.done
      expect(firstResult.stopped).toBe(false)
      expect(runs).toHaveLength(1)
      expect(secondResult.refused).toContain('budget is full')
    } finally {
      await rm(dataDir, { recursive: true, force: true })
    }
  })

  it('includes Codex usage between runs when stopping a later run over budget', async () => {
    let used = 0
    const { guard, dataDir } = await makeTempGuard({ usage: async () => codexSummary(used, NOW) })
    try {
      guard.set('codex', 1000)
      const { run, runs } = driven()
      const wrapped = guard.wrap(run)
      const first = wrapped(makeOpts('codex'))
      await vi.waitFor(() => expect(runs).toHaveLength(1))
      runs[0]!.end(100)
      await first.done

      used = 900 // The first 100 and another 800 from a pane.
      const second = wrapped(makeOpts('codex'))
      await vi.waitFor(() => expect(runs).toHaveLength(2))
      runs[1]!.opts.onTokens(100)
      expect(runs[1]!.stopped).toBe(false)
      runs[1]!.opts.onTokens(101)
      runs[1]!.end(101)
      expect((await second.done).refused).toContain('1001 of 1000')
    } finally {
      await rm(dataDir, { recursive: true, force: true })
    }
  })

  it('uses current Codex usage for a parallel start inside the usage-cache window', async () => {
    const clock = NOW
    let tokensToday = 100
    const { guard, dataDir } = await makeTempGuard({
      usage: async () => codexSummary(tokensToday, clock),
      now: () => clock
    })
    try {
      guard.set('codex', 1000)
      const { run, runs } = driven()
      const wrapped = guard.wrap(run)
      const first = wrapped(makeOpts('codex'))
      await vi.waitFor(() => expect(runs).toHaveLength(1))
      tokensToday = 1100
      const second = wrapped(makeOpts('codex'))
      await new Promise((resolve) => setTimeout(resolve, 40))
      if (runs[1]) runs[1].end(10)
      const secondResult = await second.done
      expect(runs).toHaveLength(1)
      expect(secondResult.refused).toContain('Not started')
      runs[0]!.end(1000)
      await first.done
    } finally {
      await rm(dataDir, { recursive: true, force: true })
    }
  })

  it('does not use a scan already in flight as a Codex preflight', async () => {
    let clock = NOW
    let tokensToday = 100
    let calls = 0
    let releaseSlow!: (summary: UsageSummary) => void
    const slow = new Promise<UsageSummary>((resolve) => {
      releaseSlow = resolve
    })
    const { guard, dataDir } = await makeTempGuard({
      usage: async () => {
        calls += 1
        if (calls === 2) return slow
        return codexSummary(tokensToday, clock)
      },
      now: () => clock
    })
    try {
      guard.set('codex', 1000)
      await guard.states()
      expect(calls).toBe(1)
      clock += 61_000
      const states = guard.states()
      await vi.waitFor(() => expect(calls).toBe(2))

      const { run, runs } = driven()
      const wrapped = guard.wrap(run)
      const first = wrapped(makeOpts('codex'))
      await vi.waitFor(() => expect(runs).toHaveLength(1))
      tokensToday = 1100
      const second = wrapped(makeOpts('codex'))
      await new Promise((resolve) => setTimeout(resolve, 40))
      if (runs[1]) runs[1].end(10)
      const secondResult = await second.done
      expect(calls).toBeGreaterThanOrEqual(4)
      expect(runs).toHaveLength(1)
      expect(secondResult.refused).toContain('Not started')

      releaseSlow(codexSummary(100, clock))
      await states
      runs[0]!.end(1000)
      await first.done
    } finally {
      await rm(dataDir, { recursive: true, force: true })
    }
  })

  it('never lets a scan that began before a Codex run ended become the fresh usage after it', async () => {
    let clock = NOW
    let calls = 0
    let releaseSlow!: (summary: UsageSummary) => void
    const slow = new Promise<UsageSummary>((resolve) => {
      releaseSlow = resolve
    })
    let ended = false
    const { guard, dataDir } = await makeTempGuard({
      usage: async () => {
        calls += 1
        if (calls <= 2) return codexSummary(100, clock)
        if (calls === 3) return slow
        return codexSummary(ended ? 5000 : 100, clock)
      },
      now: () => clock
    })
    try {
      guard.set('codex', 1000)
      const { run, runs } = driven()
      const wrapped = guard.wrap(run)
      await guard.states()
      expect(calls).toBe(1)
      const first = wrapped(makeOpts('codex'))
      await vi.waitFor(() => expect(runs).toHaveLength(1))
      expect(calls).toBe(2)
      clock += 61_000
      const states = guard.states()
      await vi.waitFor(() => expect(calls).toBe(3))
      runs[0]!.end(4900)
      ended = true
      releaseSlow(codexSummary(100, clock))
      await first.done
      await states

      const second = wrapped(makeOpts('codex'))
      await new Promise((resolve) => setTimeout(resolve, 40))
      if (runs[1]) runs[1].end(10)
      const secondResult = await second.done
      expect(runs).toHaveLength(1)
      expect(secondResult.refused).toContain('Not started')
    } finally {
      await rm(dataDir, { recursive: true, force: true })
    }
  })

  it('writes tokens reported before and after midnight to their own ledger days', async () => {
    let clock = new Date(2026, 5, 15, 23, 50).getTime()
    const { guard, dataDir } = await makeTempGuard({
      usage: async () =>
        emptySummary({
          agents: [{ agent: 'claude', runs: 1, tokensToday: 900, tokensMonth: 900, daily: [], reported: true }],
          checkedAt: clock
        }),
      now: () => clock
    })
    try {
      guard.set('claude', 1000)
      const { run, runs } = driven()
      const handle = guard.wrap(run)(makeOpts('claude'))
      await vi.waitFor(() => expect(runs).toHaveLength(1))
      runs[0]!.opts.onTokens(100)
      clock += 20 * 60_000
      runs[0]!.opts.onTokens(150)
      runs[0]!.end(150)
      await handle.done
      const raw = JSON.parse(await readFile(join(dataDir, 'budgets.json'), 'utf8')) as { ledger: Record<string, Record<string, number>> }
      expect(raw.ledger['2026-06-15']?.claude ?? 0).toBe(100)
      expect(raw.ledger['2026-06-16']?.claude ?? 0).toBe(50)
    } finally {
      await rm(dataDir, { recursive: true, force: true })
    }
  })

  it('starts again from a lower cumulative count without making a negative day', async () => {
    let clock = new Date(2026, 5, 15, 23, 50).getTime()
    const { guard, dataDir } = await makeTempGuard({
      usage: async () => emptySummary({ checkedAt: clock }),
      now: () => clock
    })
    try {
      guard.set('claude', 1000)
      const { run, runs } = driven()
      const handle = guard.wrap(run)(makeOpts('claude'))
      await vi.waitFor(() => expect(runs).toHaveLength(1))
      runs[0]!.opts.onTokens(100)
      clock += 20 * 60_000
      runs[0]!.opts.onTokens(20)
      clock += 10 * 60_000
      runs[0]!.opts.onTokens(50)
      runs[0]!.end(50)
      await handle.done
      const raw = JSON.parse(await readFile(join(dataDir, 'budgets.json'), 'utf8')) as { ledger: Record<string, Record<string, number>> }
      expect(raw.ledger['2026-06-15']?.claude ?? 0).toBe(100)
      expect(raw.ledger['2026-06-16']?.claude ?? 0).toBe(30)
    } finally {
      await rm(dataDir, { recursive: true, force: true })
    }
  })
})
