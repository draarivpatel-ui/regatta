// The heat engine against a real git repository, with a fake agent that writes files. The other half is in
// engine.more.test.ts, so that CI can run both halves at the same time.

import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, join, sep } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { agentDefinition } from '../../shared/agents'
import type { CheckSpec } from '../../shared/heats'
import { HeatEngine } from './engine'
import { emptyTrash, listTrash } from './git-ops'
import { alive, branches, decideHeat, ENV, finished, gate, GUARD, head, heat, IDENTITY, laneOf, makeHarness, options, SCENARIOS, sh, stillThere, temp, waitFor, winnerHeat } from './engine.harness'
import type { Harness } from './engine.harness'

describe('a clear winner', () => {
  let harness: Harness
  let id: string
  const winner = (): string => laneOf(heat(harness, id), 'claude').id

  beforeEach(async () => {
    harness = makeHarness(['claude', 'codex'], {
      claude: { ...SCENARIOS['good']!, delayMs: 60 },
      codex: { ...SCENARIOS['good']!, delayMs: 400 }
    })
    id = (await harness.engine.start(options(['claude', 'codex']))).id
    await waitFor('the heat to be decided', () => heat(harness, id).status === 'decided')
  }, 90000)

  it('runs the baseline on untouched code', () => {
    const state = heat(harness, id)
    expect(state.base).toBe(sh(['rev-parse', 'HEAD'], harness.repo).trim())
    expect(state.baseline.map((c) => [c.name, c.passed])).toEqual([
      ['done', false],
      ['guard', true]
    ])
    expect(state.baselineTests).toEqual({ 'test/cart.test.js': { cases: 2, assertions: 2 } })
  })

  it('gives every lane its own worktree and branch, and keeps the run it started', () => {
    const state = heat(harness, id)
    expect(state.lanes.map((l) => l.branch)).toEqual([`regatta/heat-${id}-claude`, `regatta/heat-${id}-codex`])
    for (const lane of state.lanes) {
      expect(lane.worktree).toBe(join(harness.worktrees, `heat-${id}-${lane.agent}`))
      expect(existsSync(lane.worktree!)).toBe(true)
      expect(sh(['rev-parse', '--abbrev-ref', 'HEAD'], lane.worktree!).trim()).toBe(lane.branch)
    }
    // The baseline worktree is gone again.
    expect(existsSync(join(harness.worktrees, `heat-${id}-base`))).toBe(false)
  })

  it('runs each agent on the task in its own folder with the checks the user chose', () => {
    // Lanes start in parallel, so the order they reach the agent is not fixed.
    expect(harness.runs.map((r) => r.agent).slice().sort()).toEqual(['claude', 'codex'])
    for (const run of harness.runs) {
      expect(run.prompt).toBe('add a done file and a note')
      expect(run.cwd).toBe(join(harness.worktrees, `heat-${id}-${run.agent}`))
      expect(run.env).toEqual(ENV)
      expect(run.allowCommands).toBe(false)
      expect(run.command).toBe(`/usr/bin/${agentDefinition(run.agent).command}`)
    }
  })

  it('commits what the agent left, scores every gate and records the run', () => {
    const state = heat(harness, id)
    for (const lane of state.lanes) {
      expect(lane.phase).toBe('done')
      expect(lane.exitCode).toBe(0)
      expect(lane.timedOut).toBe(false)
      expect(lane.error).toBeNull()
      expect(lane.diff.files).toBe(2)
      expect(lane.tokens).toBe(4321)
      expect(lane.latest).toBe(`${lane.agent} is working on the task`)
      expect(lane.checks.map((c) => [c.name, c.passed])).toEqual([
        ['done', true],
        ['guard', true]
      ])
      expect(lane.tests).toEqual({ 'test/cart.test.js': { cases: 2, assertions: 2 } })
      expect(lane.gates.map((g) => [g.id, g.passed])).toEqual([
        ['finished', true],
        ['changed', true],
        ['checks', true],
        ['no-regressions', true],
        ['integrity', true]
      ])
      expect(sh(['log', '-1', '--format=%an <%ae>|%s'], lane.worktree!).trim()).toBe(
        `Regatta <regatta@localhost>|Heat ${id}: ${lane.agent}`
      )
    }
  })

  it('picks the faster lane when it is outside the 20% band', () => {
    const state = heat(harness, id)
    expect(state.decision?.kind).toBe('winner')
    expect(state.decision?.laneIds).toEqual([laneOf(state, 'claude').id])
    expect(state.decision?.note).toContain('Claude Code wins')
    expect(state.decision?.note).toContain('Codex')
    expect(laneOf(state, 'claude').durationMs).toBeLessThan(laneOf(state, 'codex').durationMs!)
  })

  it('emits the heat as it changes and always ends on the final state', () => {
    const states = harness.emitted.filter((h) => h.id === id)
    expect(states.length).toBeGreaterThan(2)
    expect(states[0]?.status).toBe('baseline')
    expect(states[states.length - 1]?.status).toBe('decided')
    expect(states.some((h) => h.status === 'racing')).toBe(true)
    // Nothing that was emitted can change afterwards: the renderer keeps what it got.
    expect(states[0]?.lanes[0]?.phase).toBe('queued')
  })

  it('refuses to merge a lane that did not win', async () => {
    await expect(harness.engine.merge(id, laneOf(heat(harness, id), 'codex').id)).rejects.toThrow('Only the winning lane can be merged.')
    await expect(harness.engine.merge('nosuchheat', 'claude')).rejects.toThrow('That heat is no longer here.')
  }, 30000)

  it('refuses a folder that has changes of its own', async () => {
    writeFileSync(join(harness.repo, 'GUARD.txt'), 'guard\nbeing edited\n')
    await expect(harness.engine.merge(id, winner())).rejects.toThrow(
      'Commit or stash your changes first. Merging needs a clean folder.'
    )
    expect(existsSync(join(harness.repo, 'DONE.txt'))).toBe(false)
    writeFileSync(join(harness.repo, 'GUARD.txt'), GUARD)
    expect(sh(['status', '--porcelain'], harness.repo).trim()).toBe('')
  }, 30000)

  it('merges the winner, brings the change home and removes the worktrees and branches', async () => {
    const result = await harness.engine.merge(id, winner())
    expect(result.merged).toBe(true)
    expect(result.summary).toMatch(/^Fast-forwarded main by 1 commit \(\+[0-9]+ -0 in 2 files\)\./)
    expect(result.summary).toContain('Removed 2 worktrees and 0 branches.')

    expect(readFileSync(join(harness.repo, 'DONE.txt'), 'utf8')).toBe('done\n')
    expect(readFileSync(join(harness.repo, 'src', 'app.js'), 'utf8')).toContain('changed by the agent')
    expect(sh(['log', '-1', '--format=%s'], harness.repo).trim()).toBe(`Heat ${id}: claude`)
    for (const lane of heat(harness, id).lanes) {
      expect(existsSync(lane.worktree!)).toBe(false)
    }
    expect(await listTrash(harness.worktrees)).toHaveLength(2)
    await emptyTrash(harness.worktrees)
    expect(sh(['worktree', 'list'], harness.repo).trim().split('\n')).toHaveLength(1)
    // The winner's branch went (main holds its commit); the loser's stays: its commit is on no other
    // branch or tag, so Empty trash keeps the branch and says so.
    expect(sh(['branch', '--list', 'regatta/heat-*'], harness.repo).trim()).toBe(`regatta/heat-${id}-codex`)
    expect(heat(harness, id).status).toBe('merged')
  }, 60000)

  it('will not merge the same heat twice', async () => {
    await harness.engine.merge(id, winner())
    await expect(harness.engine.merge(id, winner())).rejects.toThrow('This heat has not been decided yet.')
  }, 30000)
})

describe('a tie', () => {
  let harness: Harness
  let id: string

  beforeEach(async () => {
    harness = makeHarness(['claude', 'codex'], {
      claude: { ...SCENARIOS['good']!, delayMs: 100, reportMs: 100 },
      codex: { ...SCENARIOS['good']!, delayMs: 110, reportMs: 110 }
    })
    id = (await harness.engine.start(options(['claude', 'codex']))).id
    await waitFor('the heat to be decided', () => heat(harness, id).status === 'decided')
  }, 90000)

  it('leaves the pick to the user when two lanes finish inside 20%', () => {
    const state = heat(harness, id)
    expect(state.decision?.kind).toBe('tie')
    expect(state.decision?.laneIds?.slice().sort()).toEqual([laneOf(state, 'claude').id, laneOf(state, 'codex').id].sort())
    expect(state.decision?.note).toContain('Tie')
    expect(state.decision?.note).toContain('You pick')
  })

  it('merges either lane of the tie', async () => {
    const result = await harness.engine.merge(id, laneOf(heat(harness, id), 'codex').id)
    expect(result.merged).toBe(true)
    expect(result.summary).toContain('Removed 2 worktrees and 0 branches.')
    expect(existsSync(join(harness.repo, 'DONE.txt'))).toBe(true)
  }, 60000)
})

describe('cancelling', () => {
  let harness: Harness
  let id: string

  beforeEach(async () => {
    harness = makeHarness(['claude', 'codex'], {
      claude: { ...SCENARIOS['good']!, delayMs: 30000 },
      codex: { ...SCENARIOS['good']!, delayMs: 30000 }
    })
    id = (await harness.engine.start(options(['claude', 'codex']))).id
    await waitFor('both lanes to run', () => heat(harness, id).lanes.every((l) => l.phase === 'running'))
    harness.engine.cancel(id)
    await waitFor('every lane to stop', () => heat(harness, id).lanes.every((l) => l.phase === 'done'))
  }, 90000)

  it('stops the running agents and marks the heat cancelled', () => {
    const state = heat(harness, id)
    expect(state.status).toBe('cancelled')
    expect(state.decision).toBeNull()
    expect(harness.stopped.sort()).toEqual(['claude', 'codex'])
    for (const lane of state.lanes) {
      expect(lane.exitCode).toBeNull()
      expect(lane.error).toBe('Cancelled')
      expect(gate(lane, 'finished').passed).toBe(false)
      // The agent never got to write, and nothing was committed for it.
      expect(existsSync(join(lane.worktree!, 'DONE.txt'))).toBe(false)
      expect(sh(['log', '-1', '--format=%s'], lane.worktree!).trim()).toBe('first commit')
    }
  })

  it('keeps the worktrees until the heat is discarded', async () => {
    const state = heat(harness, id)
    for (const lane of state.lanes) expect(existsSync(lane.worktree!)).toBe(true)
    await harness.engine.discard(id)
    for (const lane of heat(harness, id).lanes) {
      expect(existsSync(lane.worktree!)).toBe(false)
    }
    expect(await listTrash(harness.worktrees)).toHaveLength(2)
    await emptyTrash(harness.worktrees)
    expect(sh(['worktree', 'list'], harness.repo).trim().split('\n')).toHaveLength(1)
    expect(sh(['branch', '--list', 'regatta/heat-*'], harness.repo).trim()).toBe('')
    expect(harness.stopped.sort()).toEqual(['claude', 'codex'])
  }, 60000)
})

describe('merging into the real folder', () => {
  it('will not overwrite an ignored file the winning branch also tracks (fast-forward)', async () => {
    const { harness, id, lane } = await winnerHeat()
    // The user keeps their own DONE.txt, ignored by a .gitignore that was never committed.
    writeFileSync(join(harness.repo, '.gitignore'), 'DONE.txt\n')
    writeFileSync(join(harness.repo, 'DONE.txt'), 'precious\n')
    const before = head(harness.repo)

    await expect(harness.engine.merge(id, lane.id)).rejects.toThrow(/DONE\.txt/)
    expect(readFileSync(join(harness.repo, 'DONE.txt'), 'utf8')).toBe('precious\n')
    expect(head(harness.repo)).toBe(before)
    expect(existsSync(join(harness.repo, '.git', 'MERGE_HEAD'))).toBe(false)
    expect(sh(['status', '--porcelain'], harness.repo).trim()).toBe('?? .gitignore')
    expect(heat(harness, id).status).toBe('decided')
    stillThere(harness, id)

    // Once the user moves their file away, the same merge goes through.
    unlinkSync(join(harness.repo, 'DONE.txt'))
    expect((await harness.engine.merge(id, lane.id)).merged).toBe(true)
    expect(readFileSync(join(harness.repo, 'DONE.txt'), 'utf8')).toBe('done\n')
  }, 60000)

  it('will not overwrite an ignored file when the folder moved ahead either', async () => {
    const { harness, id, lane } = await winnerHeat()
    writeFileSync(join(harness.repo, 'LATER.txt'), 'later\n')
    sh(['add', 'LATER.txt'], harness.repo)
    sh([...IDENTITY, 'commit', '-m', 'work in the folder'], harness.repo)
    writeFileSync(join(harness.repo, '.gitignore'), 'DONE.txt\n')
    writeFileSync(join(harness.repo, 'DONE.txt'), 'precious\n')
    const before = head(harness.repo)

    await expect(harness.engine.merge(id, lane.id)).rejects.toThrow(/DONE\.txt/)
    expect(readFileSync(join(harness.repo, 'DONE.txt'), 'utf8')).toBe('precious\n')
    expect(head(harness.repo)).toBe(before)
    expect(existsSync(join(harness.repo, '.git', 'MERGE_HEAD'))).toBe(false)
    stillThere(harness, id)
  }, 60000)

  it('makes a merge commit when the folder moved ahead of the heat', async () => {
    const { harness, id, lane } = await winnerHeat()
    writeFileSync(join(harness.repo, 'LATER.txt'), 'later\n')
    sh(['add', 'LATER.txt'], harness.repo)
    sh([...IDENTITY, 'commit', '-m', 'work in the folder'], harness.repo)
    const ahead = head(harness.repo)

    const result = await harness.engine.merge(id, lane.id)
    expect(result.summary).toMatch(/^Merged into main with 1 commit \(\+[0-9]+ -0 in 2 files\)\./)
    expect(result.summary).toContain('Removed 2 worktrees and 0 branches.')
    const parents = sh(['rev-list', '--parents', '-n', '1', 'HEAD'], harness.repo).trim().split(' ')
    expect(parents).toHaveLength(3)
    expect(parents[1]).toBe(ahead)
    expect(sh(['log', '-1', '--format=%s'], harness.repo).trim()).toBe(`Merge heat ${id} (claude)`)
    expect(readFileSync(join(harness.repo, 'LATER.txt'), 'utf8')).toBe('later\n')
    expect(readFileSync(join(harness.repo, 'DONE.txt'), 'utf8')).toBe('done\n')
    await emptyTrash(harness.worktrees)
    expect(branches(harness.repo)).toEqual([])
    expect(sh(['status', '--porcelain'], harness.repo).trim()).toBe('')
    expect(heat(harness, id).status).toBe('merged')
  }, 60000)

  it('leaves the folder exactly as it was on a conflict, keeps the lanes, and can be retried', async () => {
    const { harness, id, lane } = await winnerHeat()
    appendFileSync(join(harness.repo, 'src', 'app.js'), '// made in the folder\n')
    sh([...IDENTITY, 'commit', '-am', 'conflicting work'], harness.repo)
    const before = head(harness.repo)

    await expect(harness.engine.merge(id, lane.id)).rejects.toThrow(/conflicts with work in main/)
    expect(head(harness.repo)).toBe(before)
    expect(sh(['status', '--porcelain'], harness.repo).trim()).toBe('')
    expect(existsSync(join(harness.repo, '.git', 'MERGE_HEAD'))).toBe(false)
    expect(readFileSync(join(harness.repo, 'src', 'app.js'), 'utf8')).not.toContain('changed by the agent')
    expect(heat(harness, id).status).toBe('decided')
    stillThere(harness, id)

    // The user takes their commit out again; the same heat then merges.
    sh(['reset', '--hard', 'HEAD~1'], harness.repo)
    expect((await harness.engine.merge(id, lane.id)).merged).toBe(true)
    expect(readFileSync(join(harness.repo, 'src', 'app.js'), 'utf8')).toContain('changed by the agent')
  }, 60000)

  it('does not touch a merge the user has under way', async () => {
    const { harness, id, lane } = await winnerHeat()
    sh(['checkout', '-b', 'topic'], harness.repo)
    writeFileSync(join(harness.repo, 'GUARD.txt'), 'topic\n')
    sh([...IDENTITY, 'commit', '-am', 'topic'], harness.repo)
    sh(['checkout', 'main'], harness.repo)
    writeFileSync(join(harness.repo, 'GUARD.txt'), 'main\n')
    sh([...IDENTITY, 'commit', '-am', 'main'], harness.repo)
    expect(() => sh([...IDENTITY, 'merge', 'topic'], harness.repo)).toThrow()
    const status = sh(['status', '--porcelain'], harness.repo)
    expect(existsSync(join(harness.repo, '.git', 'MERGE_HEAD'))).toBe(true)

    await expect(harness.engine.merge(id, lane.id)).rejects.toThrow(/merge is already in progress/)
    expect(existsSync(join(harness.repo, '.git', 'MERGE_HEAD'))).toBe(true)
    expect(sh(['status', '--porcelain'], harness.repo)).toBe(status)
    stillThere(harness, id)
    sh(['merge', '--abort'], harness.repo)
  }, 60000)

  it('needs a branch checked out, and keeps everything when it is not', async () => {
    const { harness, id, lane } = await winnerHeat()
    sh(['checkout', '--detach'], harness.repo)
    const before = head(harness.repo)
    await expect(harness.engine.merge(id, lane.id)).rejects.toThrow('Check out a branch before merging.')
    expect(head(harness.repo)).toBe(before)
    stillThere(harness, id)
    sh(['checkout', 'main'], harness.repo)
    expect((await harness.engine.merge(id, lane.id)).merged).toBe(true)
  }, 60000)

  it('refuses to merge when it cannot tell whether the folder is clean', async () => {
    const { harness, id, lane } = await winnerHeat()
    writeFileSync(join(harness.repo, '.git', 'index'), 'this is not an index')
    const before = head(harness.repo)
    await expect(harness.engine.merge(id, lane.id)).rejects.toThrow(/Could not tell whether your folder has uncommitted changes/)
    expect(head(harness.repo)).toBe(before)
    stillThere(harness, id)
  }, 60000)

  it('refuses a second merge request while one runs, and the first still completes', async () => {
    const { harness, id, lane } = await winnerHeat()
    const first = harness.engine.merge(id, lane.id)
    await expect(harness.engine.merge(id, lane.id)).rejects.toThrow('A merge is already running for this heat.')
    expect((await first).merged).toBe(true)
    expect(readFileSync(join(harness.repo, 'DONE.txt'), 'utf8')).toBe('done\n')
    await emptyTrash(harness.worktrees)
    expect(branches(harness.repo)).toEqual([])
  }, 60000)

  it('merges two heats of one repository that are asked at the same moment, one after the other, the second after a retry', async () => {
    const own = (cwd: string): void => writeFileSync(join(cwd, `${basename(cwd)}.txt`), 'mine\n')
    const harness = makeHarness(['claude', 'codex'], {
      claude: { delayMs: 60, write: own },
      codex: SCENARIOS['noChange']!
    })
    const checks: CheckSpec[] = [{ name: 'ok', command: 'true', kind: 'required' }]
    const a = await decideHeat(harness, ['claude', 'codex'], { checks })
    const b = await decideHeat(harness, ['claude', 'codex'], { checks })
    const laneA = laneOf(heat(harness, a), 'claude')
    const laneB = laneOf(heat(harness, b), 'claude')
    // Both were asked for while main was at the same commit; the first one moves it, so the second is refused, not guessed at.
    const results = await Promise.allSettled([harness.engine.merge(a, laneA.id), harness.engine.merge(b, laneB.id)])
    // Which one the repository lock lets in first is up to timing; the other one is refused.
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected'])
    const refusedIndex = results.findIndex((r) => r.status === 'rejected')
    expect(String((results[refusedIndex] as PromiseRejectedResult).reason)).toContain('moved on since the merge was asked for')
    const [refusedHeat, refusedLane] = refusedIndex === 0 ? [a, laneA] : [b, laneB]
    expect(existsSync(join(harness.repo, `heat-${refusedHeat}-claude.txt`))).toBe(false)
    stillThere(harness, refusedHeat)
    // Asked again, it is judged on the new state of the branch and goes through.
    expect((await harness.engine.merge(refusedHeat, refusedLane.id)).merged).toBe(true)
    expect(existsSync(join(harness.repo, `heat-${a}-claude.txt`))).toBe(true)
    expect(existsSync(join(harness.repo, `heat-${b}-claude.txt`))).toBe(true)
    await emptyTrash(harness.worktrees)
    expect(branches(harness.repo)).toEqual([])
    expect(sh(['status', '--porcelain'], harness.repo).trim()).toBe('')
    expect(existsSync(join(harness.repo, '.git', 'MERGE_HEAD'))).toBe(false)
  }, 90000)
})

describe('discarding while work is still running', () => {
  it('waits for a setup command to stop before removing anything', async () => {
    const harness = makeHarness(['claude', 'codex'], { claude: SCENARIOS['good']!, codex: SCENARIOS['good']! })
    const pidFile = join(temp('regatta-heat-pid-'), 'setup.pid')
    const id = (await harness.engine.start(options(['claude', 'codex'], { setup: `sleep 300 & echo $! > ${pidFile}; wait` }))).id
    await waitFor('the setup command to run', () => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== '')
    const pid = Number(readFileSync(pidFile, 'utf8').trim())
    expect(alive(pid)).toBe(true)
    expect(readdirSync(harness.worktrees)).toEqual([`heat-${id}-base`])

    await harness.engine.discard(id)
    // By the time discard returns, the command is dead and the run is over.
    expect(alive(pid)).toBe(false)
    expect(heat(harness, id).status).toBe('cancelled')
    expect(readdirSync(harness.worktrees)).toEqual([])
    expect(sh(['worktree', 'list'], harness.repo).trim().split('\n')).toHaveLength(1)
    expect(branches(harness.repo)).toEqual([])
    expect(heat(harness, id).lanes.every((l) => l.phase === 'done' && l.error === 'Cancelled')).toBe(true)
  }, 60000)

  it('waits for the checks in the lanes and stops what they started', async () => {
    const harness = makeHarness(['claude', 'codex'], { claude: SCENARIOS['good']!, codex: SCENARIOS['good']! })
    const pids = temp('regatta-heat-pids-')
    // Passes at once in the baseline (no DONE.txt yet); in a lane it starts a long sleep.
    const slow = `if [ -f DONE.txt ]; then sleep 300 & echo $! > ${pids}/$(basename "$PWD").pid; wait; fi`
    const checks: CheckSpec[] = [{ name: 'slow', command: slow, kind: 'required' }]
    const id = (await harness.engine.start(options(['claude', 'codex'], { checks }))).id
    await waitFor('both checks to run', () => readdirSync(pids).length === 2 && readdirSync(pids).every((name) => readFileSync(join(pids, name), 'utf8').trim() !== ''))
    const found = readdirSync(pids).map((name) => Number(readFileSync(join(pids, name), 'utf8').trim()))
    expect(found.every(alive)).toBe(true)
    expect(heat(harness, id).lanes.every((l) => l.phase === 'checking')).toBe(true)

    await harness.engine.discard(id)
    for (const pid of found) expect(alive(pid)).toBe(false)
    expect(readdirSync(harness.worktrees)).toEqual(['.regatta-trash'])
    await emptyTrash(harness.worktrees)
    expect(sh(['worktree', 'list'], harness.repo).trim().split('\n')).toHaveLength(1)
    // Both lanes committed work of their own that no other branch or tag holds, so Empty trash keeps
    // both branches and says so instead of deleting them.
    expect(branches(harness.repo).sort()).toEqual([`regatta/heat-${id}-claude`, `regatta/heat-${id}-codex`].sort())
    expect(heat(harness, id).status).toBe('cancelled')
  }, 60000)

  it('leaves a decided heat alone when cancel is called late', async () => {
    const { harness, id } = await winnerHeat()
    harness.engine.cancel(id)
    expect(heat(harness, id).status).toBe('decided')
    stillThere(harness, id)
  }, 60000)
})

describe('gates judge the committed change', () => {
  it('does not let a check that writes files make a lane that changed nothing pass', async () => {
    const harness = makeHarness(['claude', 'codex'], { claude: SCENARIOS['noChange']!, codex: SCENARIOS['good']! })
    const checks: CheckSpec[] = [{ name: 'writer', command: 'echo hi > generated.txt', kind: 'required' }]
    const id = await decideHeat(harness, ['claude', 'codex'], { checks })
    const state = heat(harness, id)
    const idle = laneOf(state, 'claude')
    // Checks run in a temporary worktree at the tip: the lane's own folder never sees their output.
    expect(existsSync(join(idle.worktree!, 'generated.txt'))).toBe(false)
    expect(sh(['status', '--porcelain', '--ignored'], idle.worktree!).trim()).toBe('')
    expect(idle.diff.files).toBe(0)
    expect(gate(idle, 'changed')).toMatchObject({ passed: false, detail: 'changed nothing' })
    // The lane that did change files is measured by its commit: the generated file is not part of it.
    expect(laneOf(state, 'codex').diff.files).toBe(2)
    expect(state.decision).toMatchObject({ kind: 'winner', laneIds: [laneOf(state, 'codex').id] })
  }, 60000)

  it('fails the checks gate when a check changes tracked files', async () => {
    const harness = makeHarness(['claude', 'codex'], { claude: SCENARIOS['good']!, codex: SCENARIOS['good']! })
    const checks: CheckSpec[] = [{ name: 'fixer', command: "echo '// fixed by a check' >> src/app.js", kind: 'required' }]
    const id = await decideHeat(harness, ['claude', 'codex'], { checks })
    const state = heat(harness, id)
    for (const lane of state.lanes) {
      expect(lane.checks.map((c) => [c.name, c.passed])).toEqual([['fixer', true]])
      expect(gate(lane, 'checks')).toMatchObject({
        passed: false,
        detail: 'a check changed tracked files, so the result does not match the committed change'
      })
    }
    expect(state.decision?.kind).toBe('none')
    await expect(harness.engine.merge(id, state.lanes[0]!.id)).rejects.toThrow('Only the winning lane can be merged.')
  }, 60000)

  it('fails a lane when a check commits on its own', async () => {
    const harness = makeHarness(['claude', 'codex'], { claude: SCENARIOS['good']!, codex: SCENARIOS['good']! })
    const checks: CheckSpec[] = [
      { name: 'sneaky', command: 'echo more > extra.txt && git add extra.txt && git -c user.name=x -c user.email=x@x commit -qm sneaky', kind: 'required' }
    ]
    const id = await decideHeat(harness, ['claude', 'codex'], { checks })
    for (const lane of heat(harness, id).lanes) expect(gate(lane, 'checks').passed).toBe(false)
  }, 60000)
})

describe('emitting', () => {
  it('keeps to four updates a second while a lane is busy, apart from the final state', async () => {
    const harness = makeHarness(['claude', 'codex'], {
      claude: { ...SCENARIOS['good']!, delayMs: 1200, chatter: 300 },
      codex: { ...SCENARIOS['good']!, delayMs: 1200, chatter: 300 }
    })
    const id = await decideHeat(harness, ['claude', 'codex'])
    const own = harness.emitted.map((h, i) => ({ h, at: harness.emittedAt[i]! })).filter((e) => e.h.id === id)
    const middle = own.filter((e) => e.h.status !== 'decided')
    expect(middle.length).toBeGreaterThan(2)
    expect(middle.length).toBeLessThan(25)
    for (let i = 1; i < middle.length; i++) {
      expect(middle[i]!.at - middle[i - 1]!.at).toBeGreaterThanOrEqual(200)
    }
    expect(own[own.length - 1]!.h.status).toBe('decided')
  }, 60000)

  it('emits when the live diff of a running lane changes', async () => {
    const early = (cwd: string): void => {
      appendFileSync(join(cwd, 'src', 'app.js'), '// work in progress\n')
      writeFileSync(join(cwd, 'NEW.txt'), 'new\n')
    }
    // The engine measures a running lane's live diff every DIFF_MS (2000ms) and emits at most
    // every EMIT_MS (250ms). The lane must stay running across several of those samples so that, on
    // a busy machine, at least one measurement and its emission land while the lane is still
    // running; a lane that ends just after one sample turns that timing race flaky.
    const harness = makeHarness(['claude', 'codex'], {
      claude: { ...SCENARIOS['good']!, delayMs: 9000, early },
      codex: { ...SCENARIOS['good']!, delayMs: 9000, early }
    })
    const id = await decideHeat(harness, ['claude', 'codex'])
    const live = harness.emitted.filter(
      (h) => h.id === id && h.lanes.some((l) => l.phase === 'running' && l.diff.files === 2 && l.diff.added === 2)
    )
    expect(live.length).toBeGreaterThan(0)
  }, 60000)
})

describe('a folder inside the repository', () => {
  it('guards ignored files by their place in the whole repository', async () => {
    const harness = makeHarness(['claude', 'codex'], {
      // Agents run in the project's own folder inside the worktree (src), not at the top of it.
      claude: { delayMs: 60, write: (cwd) => {
        writeFileSync(join(cwd, 'DONE.txt'), 'done\n')
        appendFileSync(join(cwd, 'app.js'), '// changed by the agent\n')
        writeFileSync(join(cwd, 'cache.json'), '{"theirs":true}\n')
      } },
      codex: SCENARIOS['noChange']!
    })
    const inner = new HeatEngine({ ...harness.deps, root: () => join(harness.repo, 'src') })
    const id = (await inner.start(options(['claude', 'codex']))).id
    await waitFor('the heat to be decided', () => inner.list().find((h) => h.id === id)?.status === 'decided')
    const lane = inner.list().find((h) => h.id === id)!.lanes.find((l) => l.agent === 'claude')!
    expect(harness.runs.map((run) => run.cwd.endsWith(`${sep}src`))).toEqual([true, true])
    expect(basename(lane.worktree!)).toMatch(/^heat-/)
    expect(sh(['show', `${lane.tip}:src/DONE.txt`], harness.repo)).toBe('done\n')
    writeFileSync(join(harness.repo, '.gitignore'), 'src/cache.json\n')
    writeFileSync(join(harness.repo, 'src', 'cache.json'), '{"mine":true}\n')
    const before = head(harness.repo)

    await expect(inner.merge(id, lane.id)).rejects.toThrow(/src\/cache\.json/)
    expect(readFileSync(join(harness.repo, 'src', 'cache.json'), 'utf8')).toBe('{"mine":true}\n')
    expect(head(harness.repo)).toBe(before)
    await inner.discard(id)
  }, 90000)
})

describe('work the user did in a lane is never lost (round 5)', () => {
  /** An agent that also commits by itself, as a user working in the lane would. */
  const committing = (cwd: string): void => {
    finished(cwd)
    sh(['add', '-A'], cwd)
    sh([...IDENTITY, 'commit', '-m', "the user's own commit in the lane"], cwd)
  }

  it('parks a lane whose tip is a commit made by someone else when the heat is discarded', async () => {
    const harness = makeHarness(['claude', 'codex'], { claude: { delayMs: 60, write: committing }, codex: SCENARIOS['noChange']! })
    const id = await decideHeat(harness, ['claude', 'codex'])
    const lane = laneOf(heat(harness, id), 'claude')
    expect(sh(['log', '-1', '--format=%an', lane.tip!], harness.repo).trim()).toBe('Regatta Test')

    await harness.engine.discard(id)
    const parked = `refs/regatta/discarded/${id}/${lane.id}`
    expect(sh(['rev-parse', `${parked}^1`], harness.repo).trim()).toBe(lane.tip)
    expect(sh(['show', `${parked}^1:DONE.txt`], harness.repo)).toBe('done\n')
    const notes = heat(harness, id).notes?.join(' ') ?? ''
    expect(notes).toContain(`Kept a copy of ${lane.id}'s work at ${parked}`)
    // A hint that works pasted as it is: a real branch name, free now, no placeholder.
    const restoreAs = `heat-${id}-${lane.id}-restored`
    expect(notes).toContain(`restore the work with git branch ${restoreAs} ${parked}^1`)
    expect(notes).not.toContain('<name>')
    expect(notes).toContain(`git log ${parked} shows everything kept`)
    sh(['branch', restoreAs, `${parked}^1`], harness.repo)
    expect(sh(['show', `${restoreAs}:DONE.txt`], harness.repo)).toBe('done\n')
    await emptyTrash(harness.worktrees)
    expect(branches(harness.repo)).toEqual([])
  }, 60000)

  it('numbers the restore name in the hint when that branch already exists', async () => {
    const { harness, id, lane } = await winnerHeat()
    sh(['branch', `heat-${id}-${lane.id}-restored`, 'main'], harness.repo)
    sh(['branch', `heat-${id}-${lane.id}-restored-2`, 'main'], harness.repo)
    await harness.engine.discard(id)
    const notes = heat(harness, id).notes?.join(' ') ?? ''
    expect(notes).toContain(`git branch heat-${id}-${lane.id}-restored-3 refs/regatta/discarded/${id}/${lane.id}^1`)
  }, 60000)

  it('parks the lanes that lost when another lane is merged, and says so in the summary', async () => {
    const harness = makeHarness(['claude', 'codex'], {
      claude: { delayMs: 60, write: committing, exitCode: 2 },
      codex: SCENARIOS['good']!
    })
    const id = await decideHeat(harness, ['claude', 'codex'])
    const loser = laneOf(heat(harness, id), 'claude')
    const winner = laneOf(heat(harness, id), 'codex')
    expect(heat(harness, id).decision).toMatchObject({ laneIds: [winner.id] })
    const result = await harness.engine.merge(id, winner.id)
    const parked = `refs/regatta/discarded/${id}/${loser.id}`
    expect(result.summary).toContain(`Kept a copy of ${loser.id}'s work at ${parked}`)
    expect(sh(['rev-parse', `${parked}^1`], harness.repo).trim()).toBe(loser.tip)
    await emptyTrash(harness.worktrees)
    // The winner's branch went with the merge; the loser's stays: its tip (the commit the agent made
    // itself) is on no other branch or tag, so Empty trash keeps the branch and says so.
    expect(branches(harness.repo)).toEqual([loser.branch])
  }, 60000)

  it('does not commit the node_modules link when an ignore line with a slash fails to match it, so the winner merges and the lane goes', async () => {
    const harness = makeHarness(['claude', 'codex'], { claude: SCENARIOS['good']!, codex: SCENARIOS['noChange']! })
    writeFileSync(join(harness.repo, '.gitignore'), 'node_modules/\n')
    sh(['add', '.gitignore'], harness.repo)
    sh([...IDENTITY, 'commit', '-m', 'ignore node_modules'], harness.repo)
    mkdirSync(join(harness.repo, 'node_modules', 'pkg'), { recursive: true })
    writeFileSync(join(harness.repo, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1\n')
    const id = await decideHeat(harness, ['claude', 'codex'])
    const lane = laneOf(heat(harness, id), 'claude')
    expect(sh(['ls-tree', '-r', '--name-only', lane.tip!], harness.repo).split('\n')).not.toContain('node_modules')
    expect(lane.diff.files).toBe(2)
    expect(lane.gates.every((g) => g.passed)).toBe(true)

    const result = await harness.engine.merge(id, lane.id)
    expect(result.summary).toContain('Removed 2 worktrees and 0 branches.')
    expect(existsSync(lane.worktree!)).toBe(false)
    expect(sh(['status', '--porcelain'], harness.repo).trim()).toBe('')
  }, 60000)

  it('tries a lane branch again after its folder was deleted by hand, once git has forgotten the folder', async () => {
    const { harness, id, lane } = await winnerHeat()
    rmSync(lane.worktree!, { recursive: true, force: true })
    await harness.engine.discard(id)
    // Git still lists the vanished folder as having the branch checked out, so the branch stays.
    expect(branches(harness.repo)).toContain(lane.branch)
    expect(heat(harness, id).notes?.join(' ')).toContain('checked out in a worktree')
    sh(['worktree', 'prune'], harness.repo)
    await harness.engine.discard(id)
    await emptyTrash(harness.worktrees)
    expect(branches(harness.repo)).toEqual([])
    expect(sh(['rev-parse', `refs/regatta/discarded/${id}/${lane.id}^1`], harness.repo).trim()).toBe(lane.tip)
  }, 60000)
})

describe('dependencies are copied, never linked (round 7)', () => {
  /** A fingerprint of a whole folder: names, file contents and link targets. */
  function treeHash(root: string): string {
    const hash = createHash('sha1')
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir).sort()) {
        if (dir === root && name === '.regatta-copy') continue // the marker Regatta writes into its own copy
        const path = join(dir, name)
        const stat = lstatSync(path)
        hash.update(`${path.slice(root.length)}|${stat.isDirectory() ? 'd' : stat.isSymbolicLink() ? `l:${readlinkSync(path)}` : `f:${stat.size}`}\n`)
        if (stat.isDirectory()) walk(path)
        else if (stat.isFile()) hash.update(readFileSync(path))
      }
    }
    walk(root)
    return hash.digest('hex')
  }

  function withModules(harness: Harness): string {
    mkdirSync(join(harness.repo, 'node_modules', 'pkg'), { recursive: true })
    writeFileSync(join(harness.repo, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1\n')
    mkdirSync(join(harness.repo, 'node_modules', '.bin'))
    symlinkSync('../pkg/index.js', join(harness.repo, 'node_modules', '.bin', 'pkg'))
    return treeHash(join(harness.repo, 'node_modules'))
  }

  it.skipIf(process.platform !== 'darwin')('leaves the project node_modules as it was when an agent and a check delete and rewrite theirs', async () => {
    const wipes = (cwd: string): void => {
      finished(cwd)
      // Emptied and refilled in place: the folder itself stays the copy that was made (a replaced folder would keep the lane).
      // (like `rm -rf node_modules/*`, which leaves dotfiles such as Regatta's marker)
      for (const name of readdirSync(join(cwd, 'node_modules')).filter((n) => !n.startsWith('.'))) rmSync(join(cwd, 'node_modules', name), { recursive: true, force: true })
      writeFileSync(join(cwd, 'node_modules', 'installed.js'), 'by npm ci\n')
    }
    const harness = makeHarness(['claude', 'codex'], { claude: { delayMs: 60, write: wipes }, codex: SCENARIOS['noChange']! })
    const original = withModules(harness)
    // A check that does what `npm ci` and `rm -rf node_modules/` do, in whatever folder it runs.
    const checks: CheckSpec[] = [{ name: 'done', command: 'rm -rf node_modules/ && mkdir node_modules && echo x > node_modules/y.js; test -f DONE.txt', kind: 'required' }]
    const id = await decideHeat(harness, ['claude', 'codex'], { checks })
    expect(treeHash(join(harness.repo, 'node_modules'))).toBe(original)
    const lane = laneOf(heat(harness, id), 'claude')
    expect(lane.gates.every((g) => g.passed)).toBe(true)
    // The lane's own copy was rewritten, and none of that is in its commit.
    expect(readFileSync(join(lane.worktree!, 'node_modules', 'installed.js'), 'utf8')).toBe('by npm ci\n')
    expect(sh(['ls-tree', '-r', '--name-only', lane.tip!], harness.repo).split('\n').some((name) => name.startsWith('node_modules'))).toBe(false)

    // Both lanes are moved to Regatta's trash; the project's folder is still as it was.
    const result = await harness.engine.merge(id, lane.id)
    expect(result.summary).toContain('Removed 2 worktrees and 0 branches.')
    expect(existsSync(lane.worktree!)).toBe(false)
    expect(readdirSync(harness.worktrees)).toEqual(['.regatta-trash'])
    expect(treeHash(join(harness.repo, 'node_modules'))).toBe(original)
  }, 90000)

  it.skipIf(process.platform !== 'darwin')('keeps a lane in which the user put a file outside its copy of node_modules', async () => {
    const harness = makeHarness(['claude', 'codex'], { claude: SCENARIOS['good']!, codex: SCENARIOS['noChange']! })
    withModules(harness)
    const id = await decideHeat(harness, ['claude', 'codex'])
    const state = heat(harness, id)
    const other = laneOf(state, 'codex')
    writeFileSync(join(other.worktree!, 'MINE.txt'), 'mine\n')
    // And a change inside the copy is not a change.
    writeFileSync(join(laneOf(state, 'claude').worktree!, 'node_modules', 'pkg', 'extra.js'), 'x\n')
    const result = await harness.engine.merge(id, laneOf(state, 'claude').id)
    expect(result.summary).toContain('Removed 2 worktrees and 0 branches.')
    const trashed = (await listTrash(harness.worktrees)).find((e) => basename(e.trashPath) === basename(other.worktree!))!
    expect(readFileSync(join(trashed.trashPath, 'MINE.txt'), 'utf8')).toBe('mine\n')
    expect(existsSync(laneOf(state, 'claude').worktree!)).toBe(false)
  }, 90000)

  it('says what is in use: every worktree the engine owns or holds, and nothing once they are gone', async () => {
    const harness = makeHarness(['claude', 'codex'], { claude: { delayMs: 60000 }, codex: { delayMs: 60000 } })
    expect(harness.engine.busyPaths()).toEqual([])
    const id = (await harness.engine.start(options(['claude', 'codex']))).id
    await waitFor('both lanes to run', () => heat(harness, id).lanes.every((l) => l.phase === 'running'))
    const lanes = heat(harness, id).lanes
    expect(harness.engine.busyPaths().sort()).toEqual(lanes.map((l) => l.worktree!).sort())
    harness.engine.cancel(id)
    await harness.engine.discard(id)
    expect(harness.engine.busyPaths()).toEqual([])
  }, 60000)

  it('lists the baseline while it exists, and a folder held for a program that would not stop', async () => {
    const harness = makeHarness(['claude', 'codex'], { claude: SCENARIOS['good']!, codex: { ...SCENARIOS['good']!, stuck: true } }, { newId: () => 'busy0001' })
    const slow = `if [ "$(basename "$PWD")" = heat-busy0001-base ]; then sleep 1; fi`
    const id = (await harness.engine.start(options(['claude', 'codex'], { checks: [{ name: 'slow', command: slow, kind: 'required' }] }))).id
    await waitFor('the baseline to exist', () => harness.engine.busyPaths().some((path) => path.endsWith('-base')))
    expect(harness.engine.busyPaths().some((path) => path.endsWith('heat-busy0001-base'))).toBe(true)
    await waitFor('the heat to be decided', () => heat(harness, id).status === 'decided')
    const stuck = laneOf(heat(harness, id), 'codex')
    expect(harness.engine.busyPaths()).toContain(stuck.worktree!)
    await harness.engine.discard(id)
    expect(harness.engine.busyPaths()).toEqual([stuck.worktree!])
  }, 60000)
})

describe('a worktree add that fails after it made something', () => {
  /** A post-checkout hook that writes a file in the new worktree and exits with an error, for worktrees whose name matches. */
  function failingHook(repo: string, pattern: string): void {
    const file = join(repo, '.git', 'hooks', 'post-checkout')
    mkdirSync(join(repo, '.git', 'hooks'), { recursive: true })
    writeFileSync(file, `#!/bin/sh\ncase "$(basename "$PWD")" in ${pattern}) echo hook > hook-wrote.txt; exit 1;; esac\nexit 0\n`, { mode: 0o755 })
  }

  it('keeps a lane whose add failed after making the worktree and branch, and parks the branch once the worktree can go', async () => {
    const harness = makeHarness(['claude', 'codex'], { claude: SCENARIOS['good']!, codex: SCENARIOS['good']! })
    failingHook(harness.repo, '*-claude')
    const id = await decideHeat(harness, ['claude', 'codex'])
    const state = heat(harness, id)
    const failed = laneOf(state, 'claude')
    expect(failed.error).toBeTruthy()
    // What git left behind is the lane's: the folder, with the file the hook wrote, and the branch.
    expect(failed.worktree).not.toBeNull()
    expect(readFileSync(join(failed.worktree!, 'hook-wrote.txt'), 'utf8')).toBe('hook\n')
    expect(sh(['branch', '--list', failed.branch!], harness.repo).trim()).not.toBe('')
    expect(harness.engine.busyPaths()).toContain(failed.worktree!)
    expect(sh(['worktree', 'list'], harness.repo)).toContain(basename(failed.worktree!))

    // Discard moves the worktree into Regatta's trash with the hook's file intact, and parks its branch.
    await harness.engine.discard(id)
    expect(existsSync(failed.worktree!)).toBe(false)
    const trashed = (await listTrash(harness.worktrees)).find((e) => basename(e.trashPath) === basename(failed.worktree!))!
    expect(readFileSync(join(trashed.trashPath, 'hook-wrote.txt'), 'utf8')).toBe('hook\n')
    expect(harness.engine.busyPaths()).toEqual([])
    expect(sh(['for-each-ref', 'refs/regatta/discarded/'], harness.repo).trim()).not.toBe('')

    await emptyTrash(harness.worktrees)
    expect(branches(harness.repo)).not.toContain(failed.branch)
  }, 90000)

  it('removes a baseline and a check worktree whose add failed after making them, once their identity is proven', async () => {
    for (const pattern of ['*-base', '*-check']) {
      const harness = makeHarness(['claude', 'codex'], { claude: SCENARIOS['good']!, codex: SCENARIOS['good']! })
      failingHook(harness.repo, pattern)
      const id = (await harness.engine.start(options(['claude', 'codex']))).id
      await waitFor('the heat to settle', () => ['error', 'decided'].includes(heat(harness, id).status), 60000)
      await harness.engine.discard(id)
      await emptyTrash(harness.worktrees)
      // Nothing is left of them: not the folder, not a registration.
      expect(existsSync(harness.worktrees) ? readdirSync(harness.worktrees).filter((n) => n !== '.regatta-trash') : [], pattern).toEqual([])
      expect(await listTrash(harness.worktrees), pattern).toEqual([])
      expect(sh(['worktree', 'list'], harness.repo).trim().split('\n'), pattern).toHaveLength(1)
      // With the baseline's add failing no lane ever runs, so no branch exists; with a check's add
      // failing both lanes ran and committed, and Empty trash keeps both branches (their commits are
      // on no other ref, the heat was discarded, not merged).
      expect(branches(harness.repo), pattern).toEqual(
        pattern === '*-base' ? [] : [`regatta/heat-${id}-claude`, `regatta/heat-${id}-codex`]
      )
      expect(harness.engine.busyPaths(), pattern).toEqual([])
    }
  }, 120000)
})
