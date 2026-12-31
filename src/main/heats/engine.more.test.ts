// The other half of engine.test.ts, so that CI can run both halves at the same time.

import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, join, sep } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import type { CheckSpec } from '../../shared/heats'
import { HeatEngine } from './engine'
import { emptyConfirmedTrash as emptyTrash } from '../../../test/confirm-trash'
import { listTrash } from './git-ops'
import { withRepoLock } from './repo-lock'
import { alive, base, branches, decideHeat, detectedAgents, ENV, evilCommit, finished, gate, head, heat, IDENTITY, killSleepers, laneOf, leaveSleeper, makeHarness, options, SCENARIOS, sh, stillThere, temp, waitFor, winnerHeat } from './engine.harness'

describe('starting a heat', () => {
  const harness = makeHarness(['claude', 'codex'], { claude: SCENARIOS['good']!, codex: SCENARIOS['good']! })

  it('needs two to four agents, an installed one each time, a task, a check and a repository', async () => {
    await expect(harness.engine.start(options(['claude']))).rejects.toThrow('A heat needs two to four agents.')
    await expect(harness.engine.start(options(['claude', 'codex', 'gemini', 'grok', 'aider']))).rejects.toThrow(
      'A heat needs two to four agents.'
    )
    await expect(harness.engine.start(options(['claude', 'codex'], { task: '   ' }))).rejects.toThrow(
      'Describe the task before starting a heat.'
    )
    await expect(harness.engine.start(options(['claude', 'codex'], { checks: [] }))).rejects.toThrow(
      'A heat needs at least one check to decide.'
    )
    const missing = makeHarness(['claude'], { claude: SCENARIOS['good']! })
    await expect(missing.engine.start(options(['claude', 'codex']))).rejects.toThrow('Not installed: Codex.')

    const noAgents = new HeatEngine({
      root: () => harness.repo,
      env: () => ENV,
      agents: () => [],
      run: () => {
        throw new Error('nothing runs when the request is refused')
      },
      emit: () => undefined
    })
    await expect(noAgents.start(options(['claude', 'codex']))).rejects.toThrow('Not installed: Claude Code, Codex.')
  }, 30000)

  it('races the same agent twice on separate numbered branches', async () => {
    const twice = makeHarness(['claude'], { claude: SCENARIOS['good']! })
    const started = await twice.engine.start(options(['claude', 'claude']))
    await waitFor('the heat to be decided', () => heat(twice, started.id).status === 'decided')
    const lanes = heat(twice, started.id).lanes
    expect(lanes.map((l) => l.branch)).toEqual([`regatta/heat-${started.id}-claude-1`, `regatta/heat-${started.id}-claude-2`])
    expect(new Set(lanes.map((l) => l.id)).size).toBe(2)
    expect(lanes.map((l) => l.label)).toEqual(['Claude Code 1', 'Claude Code 2'])
    expect(new Set(lanes.map((l) => l.worktree)).size).toBe(2)
    expect(lanes.every((l) => l.phase === 'done' && l.gates.every((g) => g.passed))).toBe(true)
  }, 60000)

  it('needs a git repository with a commit', async () => {
    const plain = new HeatEngine({
      root: () => temp('regatta-heat-plain-'),
      env: () => ENV,
      agents: () => detectedAgents(['claude', 'codex']),
      run: () => {
        throw new Error('nothing runs when the request is refused')
      },
      emit: () => undefined,
      worktreesDir: () => temp('regatta-heat-wt-')
    })
    await expect(plain.start(options(['claude', 'codex']))).rejects.toThrow(
      'Heats need a git repository with at least one commit.'
    )
  }, 30000)

  it('finds the checks of the project', async () => {
    expect(await harness.engine.detectChecks()).toEqual([])
    writeFileSync(join(harness.repo, 'package.json'), JSON.stringify({ scripts: { test: 'vitest run' } }))
    expect(await harness.engine.detectChecks()).toEqual([{ name: 'test', command: 'npm test', kind: 'required' }])
    rmSync(join(harness.repo, 'package.json'))
  })

  it('hands back the first state right away and lists the heat', async () => {
    const first = await harness.engine.start(options(['claude', 'codex']))
    expect(first.status).toBe('baseline')
    expect(first.base).toBeNull()
    expect(first.decision).toBeNull()
    expect(first.lanes.map((l) => l.agent)).toEqual(['claude', 'codex'])
    expect(first.lanes.every((l) => l.phase === 'queued')).toBe(true)
    expect(harness.engine.list().map((h) => h.id)).toContain(first.id)
    harness.engine.cancel(first.id)
    await waitFor('the heat to settle', () => heat(harness, first.id).status === 'cancelled')
  }, 60000)
})

describe('the gates', () => {
  const harness = makeHarness(['claude', 'codex', 'gemini', 'grok'], {
    claude: SCENARIOS['good']!,
    codex: SCENARIOS['deleteTests']!,
    gemini: SCENARIOS['breakGuard']!,
    grok: SCENARIOS['noChange']!
  })
  let id = ''

  beforeAll(async () => {
    id = (await harness.engine.start(options(['claude', 'codex', 'gemini', 'grok']))).id
    await waitFor('the heat to be decided', () => heat(harness, id).status === 'decided')
  }, 90000)

  it('disqualifies a lane that deletes a test file', () => {
    const lane = laneOf(heat(harness, id), 'codex')
    expect(gate(lane, 'integrity').passed).toBe(false)
    expect(gate(lane, 'integrity').detail).toBe('deleted test/cart.test.js')
    expect(gate(lane, 'finished').passed).toBe(true)
    expect(gate(lane, 'checks').passed).toBe(true)
  })

  it('disqualifies a lane that breaks something that passed before', () => {
    const lane = laneOf(heat(harness, id), 'gemini')
    expect(gate(lane, 'no-regressions').passed).toBe(false)
    expect(gate(lane, 'no-regressions').detail).toBe('broke: guard')
    expect(gate(lane, 'checks').passed).toBe(true)
    expect(gate(lane, 'integrity').passed).toBe(true)
  })

  it('disqualifies a lane that changed nothing', () => {
    const lane = laneOf(heat(harness, id), 'grok')
    expect(gate(lane, 'changed').passed).toBe(false)
    expect(gate(lane, 'changed').detail).toBe('changed nothing')
    expect(gate(lane, 'finished').passed).toBe(true)
  })

  it('decides on the only lane that passed everything', () => {
    const state = heat(harness, id)
    expect(state.decision?.kind).toBe('winner')
    expect(state.decision?.laneIds).toEqual([laneOf(state, 'claude').id])
  })
})

describe('no lane passed', () => {
  const harness = makeHarness(['claude', 'codex'], { claude: SCENARIOS['fail']!, codex: SCENARIOS['noChange']! })
  let id = ''

  beforeAll(async () => {
    id = (await harness.engine.start(options(['claude', 'codex']))).id
    await waitFor('the heat to be decided', () => heat(harness, id).status === 'decided')
  }, 90000)

  it('says so and names the first gate each lane failed', async () => {
    const state = heat(harness, id)
    expect(state.decision?.kind).toBe('none')
    expect(state.decision?.laneIds).toEqual([])
    expect(state.decision?.note).toContain('No lane passed every gate.')
    expect(state.decision?.note).toContain('Claude Code: exited with code 2')
    expect(state.decision?.note).toContain('Codex: changed nothing')
    await expect(harness.engine.merge(id, laneOf(state, 'claude').id)).rejects.toThrow('Only the winning lane can be merged.')
  }, 30000)
})

describe('the time limit', () => {
  const harness = makeHarness(['claude', 'codex'], {
    claude: { ...SCENARIOS['good']!, delayMs: 600000 },
    codex: { ...SCENARIOS['good']!, delayMs: 600000 }
  })
  let id = ''

  beforeAll(async () => {
    id = (await harness.engine.start(options(['claude', 'codex'], { timeLimitMin: 0.02 }))).id
    await waitFor('the heat to be decided', () => heat(harness, id).status === 'decided')
  }, 90000)

  it('stops a lane that runs out of time and says so', () => {
    const state = heat(harness, id)
    expect(harness.stopped.sort()).toEqual(['claude', 'codex'])
    for (const lane of state.lanes) {
      expect(lane.timedOut).toBe(true)
      expect(gate(lane, 'finished').passed).toBe(false)
      expect(gate(lane, 'finished').detail).toBe('ran out of time')
    }
    expect(state.decision?.kind).toBe('none')
  })
})

describe('a repository the agent made inside its lane', () => {
  const inner = (cwd: string): void => {
    finished(cwd)
    mkdirSync(join(cwd, 'lib'))
    sh(['init', '-q', '-b', 'main'], join(cwd, 'lib'))
    writeFileSync(join(cwd, 'lib', 'work.js'), 'the work\n')
    sh(['add', '.'], join(cwd, 'lib'))
    sh([...IDENTITY, 'commit', '-q', '-m', 'inner'], join(cwd, 'lib'))
  }

  it('does not win, because a merge would bring in a pointer without the files', async () => {
    const harness = makeHarness(['claude', 'codex'], { claude: { delayMs: 60, write: inner }, codex: SCENARIOS['good']! })
    const id = await decideHeat(harness, ['claude', 'codex'])
    const lane = laneOf(heat(harness, id), 'claude')
    expect(lane.error).toMatch(/lib is a git repository of its own/)
    expect(lane.gates.every((g) => g.passed)).toBe(false)
    expect(heat(harness, id).decision?.laneIds).toEqual([laneOf(heat(harness, id), 'codex').id])
    expect(readFileSync(join(lane.worktree!, 'lib', 'work.js'), 'utf8')).toBe('the work\n')
  }, 60000)
})

describe('the same agent racing twice', () => {
  const harness = makeHarness(['claude'], {
    'claude-1': SCENARIOS['noChange']!,
    'claude-2': { ...SCENARIOS['good']!, write: (cwd) => {
      finished(cwd)
      writeFileSync(join(cwd, 'SECOND.txt'), 'second\n')
    } }
  })
  let id = ''

  beforeAll(async () => {
    id = await decideHeat(harness, ['claude', 'claude'])
  }, 90000)

  it('gives each lane its own id and a numbered label', () => {
    const lanes = heat(harness, id).lanes
    expect(new Set(lanes.map((l) => l.id)).size).toBe(2)
    expect(lanes.map((l) => l.label)).toEqual(['Claude Code 1', 'Claude Code 2'])
  })

  it('decides on the second lane, which is the only one that qualified', () => {
    const state = heat(harness, id)
    expect(gate(state.lanes[0]!, 'changed').passed).toBe(false)
    expect(state.decision).toMatchObject({ kind: 'winner', laneIds: [state.lanes[1]!.id] })
    expect(state.decision?.note).toContain('Claude Code 2 wins')
  })

  it('merges the second lane and deletes the first, not the other way round', async () => {
    const state = heat(harness, id)
    const tip = sh(['rev-parse', state.lanes[1]!.branch!], harness.repo).trim()
    const result = await harness.engine.merge(id, state.lanes[1]!.id)
    expect(result.merged).toBe(true)
    expect(head(harness.repo)).toBe(tip)
    expect(readFileSync(join(harness.repo, 'SECOND.txt'), 'utf8')).toBe('second\n')
    await emptyTrash(harness.worktrees)
    expect(branches(harness.repo)).toEqual([])
    expect(sh(['worktree', 'list'], harness.repo).trim().split('\n')).toHaveLength(1)
  }, 60000)

  it('has a single lane named plainly when an agent races once', async () => {
    const once = makeHarness(['claude', 'codex'], { claude: SCENARIOS['good']!, codex: SCENARIOS['good']! })
    const oneId = await decideHeat(once, ['claude', 'codex'])
    expect(heat(once, oneId).lanes.map((l) => l.label)).toEqual([undefined, undefined])
    expect(new Set(heat(once, oneId).lanes.map((l) => l.id)).size).toBe(2)
  }, 60000)
})

describe('owning only what it made', () => {
  it('picks another heat id when the first one clashes with an existing branch or folder', async () => {
    const ids = ['clash0001', 'clash0002', 'clash0003', 'fresh0004']
    const harness = makeHarness(['claude', 'codex'], { claude: SCENARIOS['good']!, codex: SCENARIOS['good']! }, { newId: () => ids.shift()! })
    // Someone else's branch for the first id, someone else's folder for the second, and a baseline folder for the third.
    sh(['branch', 'regatta/heat-clash0001-claude'], harness.repo)
    mkdirSync(join(harness.worktrees, 'heat-clash0002-codex'), { recursive: true })
    writeFileSync(join(harness.worktrees, 'heat-clash0002-codex', 'mine.txt'), 'mine\n')
    mkdirSync(join(harness.worktrees, 'heat-clash0003-base'), { recursive: true })
    const theirBranch = sh(['rev-parse', 'regatta/heat-clash0001-claude'], harness.repo).trim()

    const id = await decideHeat(harness, ['claude', 'codex'])
    expect(id).toBe('fresh0004')
    expect(id.length).toBeGreaterThanOrEqual(8)
    await harness.engine.discard(id)
    await emptyTrash(harness.worktrees)

    expect(sh(['rev-parse', 'regatta/heat-clash0001-claude'], harness.repo).trim()).toBe(theirBranch)
    expect(readFileSync(join(harness.worktrees, 'heat-clash0002-codex', 'mine.txt'), 'utf8')).toBe('mine\n')
    expect(existsSync(join(harness.worktrees, 'heat-clash0003-base'))).toBe(true)
    // Someone else's branch is untouched; both lanes of the discarded heat still pointed at their
    // recorded commits, so Empty trash deleted their branches and parked the work.
    expect(branches(harness.repo)).toEqual(['regatta/heat-clash0001-claude'])
  }, 60000)

  it('gives up with a clear message when no free id can be found', async () => {
    const harness = makeHarness(['claude', 'codex'], {}, { newId: () => 'sameid01' })
    sh(['branch', 'regatta/heat-sameid01-claude'], harness.repo)
    await expect(harness.engine.start(options(['claude', 'codex']))).rejects.toThrow('Could not find a free name for this heat.')
  }, 30000)

  it('fails a lane whose branch or folder got taken after the id was chosen, and never deletes them', async () => {
    const harness = makeHarness(['claude', 'codex'], { claude: SCENARIOS['good']!, codex: SCENARIOS['good']! }, { newId: () => 'late0001' })
    const folder = join(harness.worktrees, 'heat-late0001-codex')
    // The baseline setup runs after the id was chosen, so it stands in for someone else creating these in between.
    const setup = `git branch regatta/heat-late0001-claude; mkdir -p ${folder}; echo mine > ${folder}/mine.txt`
    const theirs = sh(['rev-parse', 'HEAD'], harness.repo).trim()
    const id = await decideHeat(harness, ['claude', 'codex'], { setup })

    const state = heat(harness, id)
    const claude = laneOf(state, 'claude')
    const codex = laneOf(state, 'codex')
    expect(claude.error).toContain('regatta/heat-late0001-claude already exists')
    expect(codex.error).toContain('is already there')
    for (const lane of [claude, codex]) {
      expect(lane.worktree).toBeNull()
      expect(lane.branch).toBeNull()
      expect(lane.gates.every((g) => g.passed)).toBe(false)
    }
    expect(state.decision?.kind).toBe('none')

    await harness.engine.discard(id)
    expect(sh(['rev-parse', 'regatta/heat-late0001-claude'], harness.repo).trim()).toBe(theirs)
    expect(readFileSync(join(folder, 'mine.txt'), 'utf8')).toBe('mine\n')
    expect(sh(['worktree', 'list'], harness.repo).trim().split('\n')).toHaveLength(1)
  }, 60000)

  it('removes the baseline worktree it made and nothing else', async () => {
    const harness = makeHarness(['claude', 'codex'], { claude: SCENARIOS['good']!, codex: SCENARIOS['good']! })
    const id = await decideHeat(harness, ['claude', 'codex'])
    expect(readdirSync(harness.worktrees).sort()).toEqual([`heat-${id}-claude`, `heat-${id}-codex`])
  }, 60000)
})

describe('cleanup that can run twice', () => {
  it('never touches a worktree or branch someone recreated after the first discard', async () => {
    const { harness, id, lane } = await winnerHeat()
    await harness.engine.discard(id)
    expect(existsSync(lane.worktree!)).toBe(false)
    await emptyTrash(harness.worktrees)
    // Both lanes still pointed at their recorded commits, so Empty trash deleted both branches and
    // parked the winner's work under refs/regatta/discarded.
    expect(branches(harness.repo)).toEqual([])

    // The user makes a new worktree on a new branch with the very same names.
    sh(['worktree', 'add', '-b', lane.branch!, lane.worktree!, 'main'], harness.repo)
    writeFileSync(join(lane.worktree!, 'MINE.txt'), 'mine\n')
    const theirs = sh(['rev-parse', lane.branch!], harness.repo).trim()

    await harness.engine.discard(id)
    expect(readFileSync(join(lane.worktree!, 'MINE.txt'), 'utf8')).toBe('mine\n')
    expect(sh(['rev-parse', lane.branch!], harness.repo).trim()).toBe(theirs)
    expect(branches(harness.repo)).toEqual([lane.branch])
  }, 60000)

  it('does not remove a different worktree that now sits at the lane path', async () => {
    const { harness, id, lane } = await winnerHeat()
    // Our worktree is replaced by one of the user's own at the same path.
    sh(['worktree', 'remove', '--force', lane.worktree!], harness.repo)
    sh(['worktree', 'add', '-b', 'users-branch', lane.worktree!, 'main'], harness.repo)
    writeFileSync(join(lane.worktree!, 'MINE.txt'), 'mine\n')

    await harness.engine.discard(id)
    expect(readFileSync(join(lane.worktree!, 'MINE.txt'), 'utf8')).toBe('mine\n')
    expect(sh(['branch', '--list', 'users-branch'], harness.repo).trim()).not.toBe('')
    // The other lane was still ours and went.
    const other = laneOf(heat(harness, id), 'codex')
    expect(existsSync(other.worktree!)).toBe(false)
    await emptyTrash(harness.worktrees)
    expect(branches(harness.repo)).not.toContain(other.branch)
  }, 60000)

  it('keeps a branch the user advanced after scoring when the trash is emptied', async () => {
    const { harness, id, lane } = await winnerHeat()
    writeFileSync(join(lane.worktree!, 'notes.txt'), 'my work\n')
    sh(['add', 'notes.txt'], lane.worktree!)
    sh([...IDENTITY, 'commit', '-m', 'my work'], lane.worktree!)
    const mine = head(lane.worktree!)

    await harness.engine.discard(id)
    const { outcomes } = await emptyTrash(harness.worktrees)
    expect(outcomes.map((o) => o.status)).toEqual(['deleted', 'deleted'])
    expect(branches(harness.repo)).toEqual([lane.branch])
    expect(sh(['rev-parse', lane.branch!], harness.repo).trim()).toBe(mine)
  }, 60000)

  it('keeps a lane branch that someone moved on, and one that is checked out somewhere else', async () => {
    const { harness, id, lane } = await winnerHeat()
    const other = laneOf(heat(harness, id), 'codex')
    // The user adds a commit to Codex's branch before discarding.
    sh(['worktree', 'remove', '--force', other.worktree!], harness.repo)
    const extra = sh([...IDENTITY, 'commit-tree', 'HEAD^{tree}', '-p', other.branch!, '-m', 'users work'], harness.repo).trim()
    sh(['update-ref', `refs/heads/${other.branch}`, extra], harness.repo)
    await harness.engine.discard(id)
    await emptyTrash(harness.worktrees)
    expect(sh(['rev-parse', other.branch!], harness.repo).trim()).toBe(extra)
    // The moved-on branch stays; the winner's branch still pointed at its recorded commit, so it
    // was deleted and its work parked.
    expect(branches(harness.repo)).toEqual([other.branch])
    expect(existsSync(lane.worktree!)).toBe(false)
  }, 60000)
})

describe('merging only the tested commit', () => {
  it('records the tested commit on the lane', async () => {
    const { harness, id, lane } = await winnerHeat()
    expect(lane.tip).toBe(sh(['rev-parse', lane.branch!], harness.repo).trim())
    const other = laneOf(heat(harness, id), 'codex')
    expect(other.tip).toBe(base(harness, id))
  }, 60000)

  it('fast-forwards even when the target branch has a squash preference', async () => {
    const { harness, id, lane } = await winnerHeat()
    sh(['config', 'branch.main.mergeOptions', '--squash'], harness.repo)
    const result = await harness.engine.merge(id, lane.id)
    expect(result.merged).toBe(true)
    expect(head(harness.repo)).toBe(lane.tip)
    expect(sh(['status', '--porcelain'], harness.repo)).toBe('')
  }, 60000)

  it('finishes the merge when a tag shares the destination branch name', async () => {
    const { harness, id, lane } = await winnerHeat()
    sh(['tag', 'main'], harness.repo)
    const result = await harness.engine.merge(id, lane.id)
    expect(result.merged).toBe(true)
    expect(head(harness.repo)).toBe(lane.tip)
    expect(sh(['rev-parse', 'refs/tags/main'], harness.repo).trim()).toBe(base(harness, id))
    expect(heat(harness, id).status).toBe('merged')
  }, 60000)

  it('is not fooled by a tag with the same name as the branch', async () => {
    const { harness, id, lane } = await winnerHeat()
    const evil = evilCommit(harness.repo)
    sh(['tag', lane.branch!, evil], harness.repo)

    const result = await harness.engine.merge(id, lane.id)
    expect(result.merged).toBe(true)
    expect(head(harness.repo)).toBe(lane.tip)
    expect(existsSync(join(harness.repo, 'EVIL.txt'))).toBe(false)
    expect(readFileSync(join(harness.repo, 'DONE.txt'), 'utf8')).toBe('done\n')
  }, 60000)

  it('merges the tested commit even if the branch name was moved to something else', async () => {
    const { harness, id, lane } = await winnerHeat()
    const evil = evilCommit(harness.repo)
    sh(['update-ref', `refs/heads/${lane.branch}`, evil], harness.repo)

    await harness.engine.merge(id, lane.id)
    expect(head(harness.repo)).toBe(lane.tip)
    expect(existsSync(join(harness.repo, 'EVIL.txt'))).toBe(false)
    // The moved branch is no longer where it was left, so it is kept.
    expect(sh(['rev-parse', lane.branch!], harness.repo).trim()).toBe(evil)
  }, 60000)

  it('never commits user files in a replacement lane on the same branch', async () => {
    const replace = (cwd: string): void => {
      const branch = sh(['branch', '--show-current'], cwd).trim()
      sh(['worktree', 'remove', cwd], harness.repo)
      sh(['worktree', 'add', cwd, branch], harness.repo)
      writeFileSync(join(cwd, 'DONE.txt'), 'my draft\n')
    }
    const harness = makeHarness(['claude', 'codex'], { claude: { delayMs: 10, write: replace } })
    const id = await decideHeat(harness, ['claude', 'codex'])
    const lane = laneOf(heat(harness, id), 'claude')
    expect(sh(['status', '--porcelain'], lane.worktree!)).toBe('?? DONE.txt\n')
    expect(head(lane.worktree!)).toBe(base(harness, id))
    expect(lane.tip).toBeUndefined()
    expect(lane.error).toContain('worktree')
    expect(heat(harness, id).decision?.kind).toBe('none')
  }, 60000)

  it('never starts an agent in a replacement lane after setup', async () => {
    const harness = makeHarness(['claude', 'codex'], { claude: SCENARIOS['good']! })
    const setup = `case "$PWD" in *-claude)
      folder="$PWD" && branch=$(git branch --show-current) && cd "${harness.repo}" &&
      git worktree remove "$folder" && git worktree add "$folder" "$branch" &&
      echo mine > "$folder/USER.txt";; esac`
    const id = await decideHeat(harness, ['claude', 'codex'], { setup })
    const lane = laneOf(heat(harness, id), 'claude')
    expect(readFileSync(join(lane.worktree!, 'USER.txt'), 'utf8')).toBe('mine\n')
    expect(harness.runs.map((r) => r.agent)).toEqual(['codex'])
    expect(lane.error).toContain('worktree')
  }, 60000)

  it('fails a lane whose agent moved the worktree off its branch', async () => {
    const rogue = (cwd: string): void => {
      finished(cwd)
      sh(['checkout', '-q', '-b', 'rogue'], cwd)
    }
    const harness = makeHarness(['claude', 'codex'], { claude: { delayMs: 60, write: rogue }, codex: SCENARIOS['noChange']! })
    const id = await decideHeat(harness, ['claude', 'codex'])
    const lane = laneOf(heat(harness, id), 'claude')
    expect(lane.error).toContain('left its branch')
    expect(lane.gates.every((g) => g.passed)).toBe(false)
    expect(heat(harness, id).decision?.kind).toBe('none')
    expect(lane.tip).toBeUndefined()
    // Discard moves the worktree into Regatta's trash with the uncommitted file and rogue branch intact.
    await harness.engine.discard(id)
    expect(existsSync(lane.worktree!)).toBe(false)
    const trashed = (await listTrash(harness.worktrees)).find((e) => basename(e.trashPath) === basename(lane.worktree!))!
    expect(existsSync(join(trashed.trashPath, 'DONE.txt'))).toBe(true)
    expect(sh(['branch', '--list', 'rogue'], harness.repo).trim()).not.toBe('')
  }, 60000)
})

describe('names that are reserved and folders that are made exclusively', () => {
  it('never gives two simultaneous starts the same id', async () => {
    const ids = ['twin0001', 'twin0001', 'twin0001', 'twin0002']
    const harness = makeHarness(['claude', 'codex'], { claude: SCENARIOS['good']!, codex: SCENARIOS['good']! }, { newId: () => ids.shift() ?? 'spare000' })
    const [a, b] = await Promise.all([
      harness.engine.start(options(['claude', 'codex'])),
      harness.engine.start(options(['claude', 'codex']))
    ])
    expect(a.id).not.toBe(b.id)
    expect(new Set([a.id, b.id])).toEqual(new Set(['twin0001', 'twin0002']))
    await waitFor('both heats to be decided', () => [a.id, b.id].every((i) => heat(harness, i).status === 'decided'))
    for (const i of [a.id, b.id]) expect(heat(harness, i).lanes.every((l) => l.worktree !== null && l.error === null)).toBe(true)
  }, 90000)

  it('does not claim an empty folder that appeared after the id was chosen', async () => {
    const harness = makeHarness(['claude', 'codex'], { claude: SCENARIOS['good']!, codex: SCENARIOS['good']! }, { newId: () => 'empty001' })
    const folder = join(harness.worktrees, 'heat-empty001-codex')
    // Someone makes an empty folder after the id was checked (the baseline setup stands in for them).
    const id = await decideHeat(harness, ['claude', 'codex'], { setup: `mkdir -p ${folder}` })
    const codex = laneOf(heat(harness, id), 'codex')
    expect(codex.error).toContain('is already there')
    expect(codex.worktree).toBeNull()
    // Claude's lane was not in the way and ran.
    expect(laneOf(heat(harness, id), 'claude').error).toBeNull()

    await harness.engine.discard(id)
    await emptyTrash(harness.worktrees)
    expect(existsSync(folder)).toBe(true)
    expect(readdirSync(folder)).toEqual([])
    expect(sh(['worktree', 'list'], harness.repo).trim().split('\n')).toHaveLength(1)
  }, 60000)

  it('refuses a heat whose checks share a name', async () => {
    const harness = makeHarness(['claude', 'codex'], {})
    const checks: CheckSpec[] = [
      { name: 'test', command: 'true', kind: 'required' },
      { name: 'test', command: 'false', kind: 'required' }
    ]
    await expect(harness.engine.start(options(['claude', 'codex'], { checks }))).rejects.toThrow('Each check needs its own name. Used more than once: test.')
    expect(harness.engine.list()).toEqual([])
  })
})

describe('what a heat keeps instead of removing (round 3)', () => {
  it('never deletes the branch a lane ref was made to point at (a symbolic lane ref)', async () => {
    const { harness, id } = await winnerHeat()
    const other = laneOf(heat(harness, id), 'codex')
    const main = sh(['rev-parse', 'main'], harness.repo).trim()
    // Someone replaces the idle lane's branch with a symbolic ref to main. Its tested commit is the base, which is main's tip.
    sh(['worktree', 'remove', '--force', other.worktree!], harness.repo)
    sh(['branch', '-D', other.branch!], harness.repo)
    sh(['symbolic-ref', `refs/heads/${other.branch}`, 'refs/heads/main'], harness.repo)
    expect(other.tip).toBe(main)

    await harness.engine.discard(id)
    expect(sh(['rev-parse', 'main'], harness.repo).trim()).toBe(main)
    expect(sh(['symbolic-ref', `refs/heads/${other.branch}`], harness.repo).trim()).toBe('refs/heads/main')
    expect(heat(harness, id).notes?.join(' ')).toContain('symbolic')
  }, 60000)

  it('keeps a lane branch that never got a tested commit once the user has committed on it', async () => {
    const harness = makeHarness(['claude', 'codex'], { claude: { delayMs: 60000 }, codex: { delayMs: 60000 } })
    const id = (await harness.engine.start(options(['claude', 'codex']))).id
    await waitFor('both lanes to run', () => heat(harness, id).lanes.every((l) => l.phase === 'running'))
    harness.engine.cancel(id)
    await waitFor('the heat to be cancelled', () => heat(harness, id).lanes.every((l) => l.phase === 'done'))
    const [first, second] = heat(harness, id).lanes
    expect(first!.tip).toBeUndefined()
    // The user checks out the lane branch in its worktree and keeps working on it.
    writeFileSync(join(first!.worktree!, 'USERS.txt'), 'my work\n')
    sh(['add', '-A'], first!.worktree!)
    sh([...IDENTITY, 'commit', '-m', 'my own commit on the lane branch'], first!.worktree!)
    const theirs = sh(['rev-parse', first!.branch!], harness.repo).trim()

    await harness.engine.discard(id)
    expect(sh(['rev-parse', first!.branch!], harness.repo).trim()).toBe(theirs)
    expect(sh(['rev-parse', `refs/regatta/discarded/${id}/${first!.id}^1`], harness.repo).trim()).toBe(theirs)
    // Both lane worktrees are moved to Regatta's trash, with the user's file preserved inside the trashed folder.
    expect(existsSync(second!.worktree!)).toBe(false)
    expect(existsSync(first!.worktree!)).toBe(false)
    const trashed = (await listTrash(harness.worktrees)).find((e) => basename(e.trashPath) === basename(first!.worktree!))!
    expect(readFileSync(join(trashed.trashPath, 'USERS.txt'), 'utf8')).toBe('my work\n')
    expect(heat(harness, id).notes?.join(' ')).toContain(first!.branch)
  }, 60000)

  it('does not remove a baseline worktree that was replaced by one of the user', async () => {
    const harness = makeHarness(['claude', 'codex'], { claude: SCENARIOS['good']!, codex: SCENARIOS['good']! }, { newId: () => 'base0001' })
    const folder = join(harness.worktrees, 'heat-base0001-base')
    // The setup runs in the baseline: it stands in for the user swapping that worktree for their own.
    const swap = `cd ${harness.repo} && git worktree remove --force ${folder} && git worktree add -q -b users-base ${folder} main && echo mine > ${folder}/USER.txt`
    const setup = `case "$PWD" in *-base) ${swap};; esac`
    const id = await decideHeat(harness, ['claude', 'codex'], { setup })
    expect(heat(harness, id).status).toBe('decided')
    expect(readFileSync(join(folder, 'USER.txt'), 'utf8')).toBe('mine\n')
    expect(sh(['branch', '--list', 'users-base'], harness.repo).trim()).not.toBe('')
    await harness.engine.discard(id)
    expect(readFileSync(join(folder, 'USER.txt'), 'utf8')).toBe('mine\n')
  }, 60000)

  it('runs checks away from the lane: its folder stays as committed, and every temporary worktree is gone', async () => {
    const harness = makeHarness(['claude', 'codex'], { claude: SCENARIOS['good']!, codex: SCENARIOS['noChange']! }, { newId: () => 'base0002' })
    const checks: CheckSpec[] = [
      { name: 'done', command: 'echo output > coverage.txt; test -f DONE.txt', kind: 'required' },
      { name: 'guard', command: 'test -f GUARD.txt', kind: 'guard' }
    ]
    const id = await decideHeat(harness, ['claude', 'codex'], { checks })
    expect(readdirSync(harness.worktrees).sort()).toEqual(['heat-base0002-claude', 'heat-base0002-codex'])
    const state = heat(harness, id)
    const lane = laneOf(state, 'claude')
    const other = laneOf(state, 'codex')
    expect(existsSync(join(lane.worktree!, 'coverage.txt'))).toBe(false)
    expect(sh(['status', '--porcelain', '--ignored'], lane.worktree!).trim()).toBe('')
    // The user adds a file of their own to the other lane's folder: it moves into Regatta's trash intact.
    writeFileSync(join(other.worktree!, 'MINE.txt'), 'mine\n')
    const result = await harness.engine.merge(id, lane.id)
    expect(result.summary).toContain('Removed 2 worktrees and 0 branches.')
    expect(existsSync(lane.worktree!)).toBe(false)
    expect(existsSync(other.worktree!)).toBe(false)
    const trashed = (await listTrash(harness.worktrees)).find((e) => basename(e.trashPath) === basename(other.worktree!))!
    expect(readFileSync(join(trashed.trashPath, 'MINE.txt'), 'utf8')).toBe('mine\n')
  }, 60000)

  it('keeps what the user writes into a lane while its checks run, instead of taking it for check output', async () => {
    const harness = makeHarness(['claude', 'codex'], { claude: SCENARIOS['good']!, codex: SCENARIOS['noChange']! })
    // A check that behaves like the user: it drops a file into the lane worktree that the check is judging.
    const checks: CheckSpec[] = [{ name: 'done', command: 'if [ -f DONE.txt ]; then echo mine > "${PWD%-check}/USERS.txt"; fi; test -f DONE.txt', kind: 'required' }]
    const id = await decideHeat(harness, ['claude', 'codex'], { checks })
    const lane = laneOf(heat(harness, id), 'claude')
    expect(readFileSync(join(lane.worktree!, 'USERS.txt'), 'utf8')).toBe('mine\n')
    const result = await harness.engine.merge(id, lane.id)
    expect(result.summary).toContain('Removed 2 worktrees and 0 branches.')
    const trashed = (await listTrash(harness.worktrees)).find((e) => basename(e.trashPath) === basename(lane.worktree!))!
    expect(readFileSync(join(trashed.trashPath, 'USERS.txt'), 'utf8')).toBe('mine\n')
    await harness.engine.discard(id)
    expect(readFileSync(join(trashed.trashPath, 'USERS.txt'), 'utf8')).toBe('mine\n')
  }, 60000)

  it('keeps a worktree, its branch and says so when the agent leaves programs that cannot be stopped', async () => {
    const harness = makeHarness(['claude', 'codex'], { claude: SCENARIOS['good']!, codex: { ...SCENARIOS['good']!, stuck: true } })
    const id = await decideHeat(harness, ['claude', 'codex'])
    const state = heat(harness, id)
    const stuck = laneOf(state, 'codex')
    const fine = laneOf(state, 'claude')
    expect(stuck.error).toContain('could not be stopped')
    expect(stuck.gates.every((g) => g.passed)).toBe(false)
    expect(state.notes?.join(' ')).toContain('could not be stopped')
    expect(state.decision).toMatchObject({ kind: 'winner', laneIds: [fine.id] })

    const result = await harness.engine.merge(id, fine.id)
    expect(result.summary).toContain('Removed 1 worktree and 0 branches.')
    expect(result.summary).toContain('Kept:')
    await emptyTrash(harness.worktrees)
    expect(existsSync(stuck.worktree!)).toBe(true)
    expect(branches(harness.repo)).toEqual([stuck.branch])
    // Discarding does not change its mind: whatever could still be using the folder is not under it.
    await harness.engine.discard(id)
    expect(existsSync(stuck.worktree!)).toBe(true)
    expect(branches(harness.repo)).toEqual([stuck.branch])
  }, 60000)

  it('keeps the worktree of a lane whose descendant started its own session and still runs there', async () => {
    let pid = 0
    const leaves = (cwd: string): void => {
      finished(cwd)
      pid = leaveSleeper(cwd)
    }
    const harness = makeHarness(['claude', 'codex'], { claude: { delayMs: 60, write: leaves }, codex: SCENARIOS['noChange']! })
    const id = await decideHeat(harness, ['claude', 'codex'])
    const lane = laneOf(heat(harness, id), 'claude')
    const other = laneOf(heat(harness, id), 'codex')
    expect(pid).toBeGreaterThan(0)

    // The merge itself goes through, but retiring the lane's worktree does not: the descendant still
    // runs inside it, so the worktree stays where it is. The reason is on the heat's notes; the
    // summary the card keeps says only what the merge did.
    const result = await harness.engine.merge(id, lane.id)
    expect(result.merged).toBe(true)
    expect(result.summary).toContain('Removed 1 worktree and 0 branches.')
    expect(result.summary).not.toContain('is in use by')
    expect(heat(harness, id).notes?.join(' ')).toContain('is in use by')
    expect(existsSync(lane.worktree!)).toBe(true)
    expect(existsSync(other.worktree!)).toBe(false)
    expect(readFileSync(join(harness.repo, 'DONE.txt'), 'utf8')).toBe('done\n')
    expect(alive(pid)).toBe(true)
    expect(branches(harness.repo).sort()).toEqual([lane.branch!, other.branch!].sort())

    // Once the program is gone, a discard retires the worktree, and emptying the trash finishes the
    // job, branches included: the winner's commit is on main now, and the other lane never committed.
    killSleepers()
    await new Promise((resolve) => setTimeout(resolve, 300))
    await harness.engine.discard(id)
    expect(existsSync(lane.worktree!)).toBe(false)
    await emptyTrash(harness.worktrees)
    expect(branches(harness.repo)).toEqual([])
  }, 60000)

  it('offers to try again on a merged heat that kept a lane, clears the old reason when it worked, and stops claiming the lane for Storage', async () => {
    let pid = 0
    const leaves = (cwd: string): void => {
      finished(cwd)
      pid = leaveSleeper(cwd)
    }
    const harness = makeHarness(['claude', 'codex'], { claude: { delayMs: 60, write: leaves }, codex: SCENARIOS['noChange']! })
    const id = await decideHeat(harness, ['claude', 'codex'])
    const lane = laneOf(heat(harness, id), 'claude')

    // The merge goes through, but the lane is kept: the sleeper still runs inside it. The reason is
    // on the heat's notes, not in the summary the card keeps.
    const result = await harness.engine.merge(id, lane.id)
    expect(result.summary).not.toContain('is in use by')
    const merged = heat(harness, id)
    expect(merged.status).toBe('merged')
    // The heat says it still owns something, so the card can offer to try removing it again.
    expect(merged.leftovers).toBe(true)
    expect(harness.emitted.at(-1)?.leftovers).toBe(true)
    const keptReason = merged.notes?.find((note) => note.includes('is in use by'))
    expect(keptReason).toBeTruthy()
    // The engine runs nothing in the kept lane any more, so Storage is not told it is busy: it may
    // list the lane, and its own checks decide there.
    expect(harness.engine.busyPaths()).not.toContain(lane.worktree!)

    // The retry moves the lane once the program is gone, and the old reason is cleared from the heat.
    killSleepers()
    await new Promise((resolve) => setTimeout(resolve, 300))
    await harness.engine.discard(id)
    const after = heat(harness, id)
    expect(existsSync(lane.worktree!)).toBe(false)
    expect(after.leftovers).toBe(false)
    expect(after.notes ?? []).not.toContain(keptReason)
    expect(after.notes?.some((note) => note.includes("Moved its worktree to Regatta's trash"))).toBe(true)
    expect(alive(pid)).toBe(false)
  }, 60000)

  it('refuses to merge or discard when the repository identity cannot be read, and recovers when it can', async () => {
    const { harness, id, lane } = await winnerHeat()
    const headFile = join(harness.repo, '.git', 'HEAD')
    const saved = readFileSync(headFile, 'utf8')
    rmSync(headFile)
    await expect(harness.engine.merge(id, lane.id)).rejects.toThrow(/Could not tell which repository/)
    await expect(harness.engine.discard(id)).rejects.toThrow(/Could not tell which repository/)
    writeFileSync(headFile, saved)
    stillThere(harness, id)
    expect(heat(harness, id).status).toBe('decided')
    expect((await harness.engine.merge(id, lane.id)).merged).toBe(true)
  }, 60000)

  it('merges the tested commit even when a replace ref redirects its contents', async () => {
    const { harness, id, lane } = await winnerHeat()
    // Plain git would now read the lane tip as the base commit, which has no DONE.txt.
    sh(['replace', lane.tip!, base(harness, id)], harness.repo)
    expect((await harness.engine.merge(id, lane.id)).merged).toBe(true)
    expect(readFileSync(join(harness.repo, 'DONE.txt'), 'utf8')).toBe('done\n')
  }, 60000)

  it('will not overwrite an ignored file where the winner needs a folder, hidden in a collapsed ignored folder', async () => {
    const nested = (cwd: string): void => {
      finished(cwd)
      mkdirSync(join(cwd, 'out', 'nested'), { recursive: true })
      writeFileSync(join(cwd, 'out', 'nested', 'leaf.txt'), 'theirs\n')
    }
    const { harness, id, lane } = await winnerHeat({ claude: { delayMs: 60, write: nested } })
    writeFileSync(join(harness.repo, '.gitignore'), 'out/\n')
    mkdirSync(join(harness.repo, 'out'))
    writeFileSync(join(harness.repo, 'out', 'nested'), 'precious\n')
    const before = head(harness.repo)
    await expect(harness.engine.merge(id, lane.id)).rejects.toThrow(/Merging would overwrite files.*\bout\b/)
    expect(readFileSync(join(harness.repo, 'out', 'nested'), 'utf8')).toBe('precious\n')
    expect(head(harness.repo)).toBe(before)
    expect(heat(harness, id).status).toBe('decided')
    stillThere(harness, id)
  }, 60000)

  it('moves a conflict into a scratch worktree: the folder never has a merge to abort, and nothing is left behind', async () => {
    const { harness, id, lane } = await winnerHeat()
    appendFileSync(join(harness.repo, 'src', 'app.js'), '// made in the folder\n')
    sh([...IDENTITY, 'commit', '-am', 'conflicting work'], harness.repo)
    const before = head(harness.repo)
    await expect(harness.engine.merge(id, lane.id)).rejects.toThrow(/conflicts with work in main/)
    expect(existsSync(join(harness.repo, '.git', 'MERGE_HEAD'))).toBe(false)
    expect(head(harness.repo)).toBe(before)
    expect(sh(['status', '--porcelain'], harness.repo).trim()).toBe('')
    // Only the two lane worktrees are registered and only they are in the worktrees folder.
    expect(sh(['worktree', 'list'], harness.repo).trim().split('\n')).toHaveLength(3)
    expect(readdirSync(harness.worktrees).sort()).toEqual(readdirSync(harness.worktrees).filter((name) => name.startsWith(`heat-${id}-`)).sort())
    stillThere(harness, id)
  }, 60000)
})

describe('quitting', () => {
  it('starts nothing new after quit(): no lane, no scoring commit, no check worktree or process, no merge, and it can be called again', async () => {
    const markers = temp('regatta-heat-quit-')
    const checks: CheckSpec[] = [{ name: 'mark', command: `echo ran > ${markers}/check-$(basename "$PWD")`, kind: 'required' }]
    const harness = makeHarness(['claude', 'codex'], { claude: { delayMs: 500, write: finished }, codex: { delayMs: 500, write: finished } })
    const id = (await harness.engine.start(options(['claude', 'codex'], { checks }))).id
    await waitFor('both lanes to run', () => heat(harness, id).lanes.every((l) => l.phase === 'running'))
    const lanes = heat(harness, id).lanes
    const tips = lanes.map((l) => sh(['rev-parse', l.branch!], harness.repo).trim())
    const baselineMarkers = readdirSync(markers).sort()

    harness.engine.quit()
    harness.engine.quit()
    // The agents finish after the quit; the engine does not go on to score them.
    await new Promise((resolve) => setTimeout(resolve, 1500))
    expect(lanes.map((l) => sh(['rev-parse', l.branch!], harness.repo).trim())).toEqual(tips)
    expect(readdirSync(markers).sort()).toEqual(baselineMarkers)
    expect(readdirSync(harness.worktrees).sort()).toEqual(lanes.map((l) => basename(l.worktree!)).sort())
    expect(heat(harness, id).status).toBe('racing')
    expect(heat(harness, id).decision).toBeNull()
    await expect(harness.engine.start(options(['claude', 'codex']))).rejects.toThrow(/quitting/)
    await expect(harness.engine.merge(id, lanes[0]!.id)).rejects.toThrow(/quitting/)
  }, 60000)

  it('stops a baseline that is still running and makes no lane', async () => {
    const harness = makeHarness(['claude', 'codex'], { claude: SCENARIOS['good']!, codex: SCENARIOS['good']! })
    const pidFile = join(temp('regatta-heat-quit-'), 'setup.pid')
    const id = (await harness.engine.start(options(['claude', 'codex'], { setup: `sleep 300 & echo $! > ${pidFile}; wait` }))).id
    await waitFor('the setup command to run', () => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== '')
    harness.engine.quit()
    await new Promise((resolve) => setTimeout(resolve, 1000))
    expect(heat(harness, id).lanes.every((l) => l.worktree === null)).toBe(true)
    expect(harness.runs).toHaveLength(0)
    expect(alive(Number(readFileSync(pidFile, 'utf8').trim()))).toBe(false)
  }, 60000)
})

describe('round 9', () => {
  it('parks a commit that only the lane branch reflog held (made, then reset away), through discard', async () => {
    const { harness, id, lane } = await winnerHeat()
    // After scoring, the user commits U in the lane, resets the branch back to the tested commit, and removes the clean worktree by hand.
    writeFileSync(join(lane.worktree!, 'unique.txt'), 'made in the lane, then reset away\n')
    sh(['add', '-A'], lane.worktree!)
    sh([...IDENTITY, 'commit', '-m', 'unique commit U'], lane.worktree!)
    const u = sh(['rev-parse', 'HEAD'], lane.worktree!).trim()
    sh(['reset', '--hard', lane.tip!], lane.worktree!)
    sh(['worktree', 'remove', lane.worktree!], harness.repo)
    expect(sh(['rev-list', '--all'], harness.repo)).not.toContain(u)

    await harness.engine.discard(id)
    await emptyTrash(harness.worktrees)
    expect(branches(harness.repo)).toEqual([])
    const parked = `refs/regatta/discarded/${id}/${lane.id}`
    expect(sh(['rev-parse', `${parked}^1`], harness.repo).trim()).toBe(lane.tip)
    // The commit the branch once had is another parent of the one keep commit.
    expect(sh(['rev-list', '--parents', '-n', '1', parked], harness.repo).trim().split(' ').slice(1)).toContain(u)
    expect(sh(['rev-list', '--all'], harness.repo)).toContain(u)
    sh(['reflog', 'expire', '--expire=now', '--all'], harness.repo)
    sh(['gc', '--prune=now', '-q'], harness.repo)
    expect(sh(['show', `${u}:unique.txt`], harness.repo)).toBe('made in the lane, then reset away\n')
    expect(heat(harness, id).notes?.join(' ')).toContain(parked)
  }, 60000)

  it('does not run a merge that was queued behind the repository lock when Regatta quit meanwhile', async () => {
    const { harness, id, lane } = await winnerHeat()
    const before = head(harness.repo)
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const holding = withRepoLock(harness.repo, () => gate)
    const merging = harness.engine.merge(id, lane.id)
    merging.catch(() => undefined)
    await new Promise((resolve) => setTimeout(resolve, 400))
    harness.engine.quit()
    release()
    await holding
    await expect(merging).rejects.toThrow(/quitting/)
    expect(head(harness.repo)).toBe(before)
    expect(sh(['status', '--porcelain'], harness.repo).trim()).toBe('')
    stillThere(harness, id)
    expect(heat(harness, id).status).toBe('decided')
  }, 60000)

  it('does not make a baseline worktree that was queued behind the repository lock when Regatta quit meanwhile', async () => {
    const harness = makeHarness(['claude', 'codex'], { claude: SCENARIOS['good']!, codex: SCENARIOS['good']! })
    // A git that writes down every worktree it is asked to add (a made-and-removed folder would leave no other trace).
    const realGit = execFileSync('/usr/bin/which', ['git'], { encoding: 'utf8' }).trim()
    const bin = temp('regatta-heat-gitlog-')
    const log = join(bin, 'calls.log')
    writeFileSync(join(bin, 'git'), `#!/bin/sh\ncase "$*" in *"worktree add"*) echo "$*" >> ${log};; esac\nexec ${realGit} "$@"\n`, { mode: 0o755 })
    const saved = process.env['PATH']
    process.env['PATH'] = `${bin}:${saved}`
    try {
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      const holding = withRepoLock(harness.repo, () => gate)
      const id = (await harness.engine.start(options(['claude', 'codex']))).id
      await new Promise((resolve) => setTimeout(resolve, 600))
      harness.engine.quit()
      release()
      await holding
      await new Promise((resolve) => setTimeout(resolve, 800))
      expect(existsSync(log)).toBe(false)
      expect(existsSync(harness.worktrees) ? readdirSync(harness.worktrees) : []).toEqual([])
      expect(sh(['worktree', 'list'], harness.repo).trim().split('\n')).toHaveLength(1)
      expect(branches(harness.repo)).toEqual([])
      expect(harness.runs).toHaveLength(0)
      expect(heat(harness, id).lanes.every((l) => l.worktree === null)).toBe(true)
    } finally {
      process.env['PATH'] = saved
    }
  }, 60000)

  it('stops a merge when Regatta quits during the last status check, right before the fast-forward is launched', async () => {
    const { harness, id, lane } = await winnerHeat()
    const before = head(harness.repo)
    // A git that lingers on the second look at the user's folder (the one right before the write).
    const realGit = execFileSync('/usr/bin/which', ['git'], { encoding: 'utf8' }).trim()
    const bin = temp('regatta-heat-slowgit-')
    const counter = join(bin, 'count')
    writeFileSync(
      join(bin, 'git'),
      `#!/bin/sh\ncase "$*" in *"--untracked-files=no"*) echo x >> ${counter}; if [ "$(wc -l < ${counter})" -eq 2 ]; then sleep 1.2; fi;; esac\nexec ${realGit} "$@"\n`,
      { mode: 0o755 }
    )
    const saved = process.env['PATH']
    process.env['PATH'] = `${bin}:${saved}`
    try {
      const merging = harness.engine.merge(id, lane.id)
      merging.catch(() => undefined)
      await waitFor('the second status call', () => existsSync(counter) && readFileSync(counter, 'utf8').trim().split('\n').length >= 2, 20000)
      harness.engine.quit()
      await expect(merging).rejects.toThrow(/quitting/)
    } finally {
      process.env['PATH'] = saved
    }
    expect(head(harness.repo)).toBe(before)
    expect(existsSync(join(harness.repo, 'DONE.txt'))).toBe(false)
  }, 60000)

  it('runs in a project folder whose name starts with a space, not in its trimmed twin', async () => {
    const harness = makeHarness(['claude', 'codex'], { claude: { delayMs: 60, write: (cwd) => {
      writeFileSync(join(cwd, 'DONE.txt'), 'done\n')
    } }, codex: SCENARIOS['noChange']! })
    mkdirSync(join(harness.repo, ' app'))
    writeFileSync(join(harness.repo, ' app', 'file.txt'), 'x\n')
    sh(['add', '-A'], harness.repo)
    sh([...IDENTITY, 'commit', '-m', 'a folder with a space in its name'], harness.repo)
    const inner = new HeatEngine({ ...harness.deps, root: () => join(harness.repo, ' app') })
    const id = (await inner.start(options(['claude', 'codex']))).id
    await waitFor('the heat to be decided', () => inner.list().find((h) => h.id === id)?.status === 'decided')
    expect(harness.runs.map((run) => run.cwd.endsWith(`${sep} app`))).toEqual([true, true])
    expect(existsSync(join(harness.runs[0]!.cwd, '..', 'app'))).toBe(false)
    await inner.discard(id)
  }, 90000)

  it('keeps a literal backslash in the project folder name for agents and checks', async () => {
    const harness = makeHarness(['claude', 'codex'], { claude: { delayMs: 10, write: (cwd) => {
      writeFileSync(join(cwd, 'DONE.txt'), 'done\n')
    } } })
    const name = 'apps\\web'
    const root = join(harness.repo, name)
    mkdirSync(root)
    writeFileSync(join(root, 'project.txt'), 'selected project\n')
    sh(['add', '-A'], harness.repo)
    sh([...IDENTITY, 'commit', '-m', 'add project'], harness.repo)
    const inner = new HeatEngine({ ...harness.deps, root: () => root })
    const checks: CheckSpec[] = [{ name: 'where', command: 'test -f project.txt && test -f DONE.txt', kind: 'required' }]
    const { id } = await inner.start(options(['claude', 'codex'], { checks }))
    await waitFor('the heat to be decided', () => inner.list()[0]?.status === 'decided')
    expect(harness.runs.map((run) => basename(run.cwd))).toEqual([name, name])
    expect(inner.list()[0]?.decision?.kind).toBe('winner')
    await inner.discard(id)
  }, 90000)

  it('runs the baseline, the agents and the checks in the project folder when the project is a subfolder', async () => {
    const harness = makeHarness(['claude', 'codex'], { claude: { delayMs: 60, write: (cwd) => {
      writeFileSync(join(cwd, 'DONE.txt'), 'done\n')
      appendFileSync(join(cwd, 'app.js'), '// changed\n')
    } }, codex: SCENARIOS['noChange']! })
    const inner = new HeatEngine({ ...harness.deps, root: () => join(harness.repo, 'src') })
    const where = temp('regatta-heat-where-')
    // Every check records the folder it ran in.
    const checks: CheckSpec[] = [{ name: 'where', command: `pwd -P >> ${where}/pwd.txt; test -f DONE.txt`, kind: 'required' }]
    const id = (await inner.start(options(['claude', 'codex'], { checks }))).id
    await waitFor('the heat to be decided', () => inner.list().find((h) => h.id === id)?.status === 'decided')
    const folders = readFileSync(join(where, 'pwd.txt'), 'utf8').trim().split('\n')
    // Baseline, then the check worktree of each lane: all inside src of their own worktree.
    expect(folders.length).toBe(3)
    expect(folders.every((folder) => folder.endsWith('/src'))).toBe(true)
    expect(inner.list().find((h) => h.id === id)!.lanes.find((l) => l.agent === 'claude')!.gates.every((g) => g.passed)).toBe(true)
    await inner.discard(id)
    expect(readdirSync(harness.worktrees)).toEqual(['.regatta-trash'])
    await emptyTrash(harness.worktrees)
    expect(await listTrash(harness.worktrees)).toEqual([])
  }, 90000)

  it('refuses the lane before any setup, check or agent runs when the project subfolder or an ancestor is a symlink outside the worktree', async () => {
    const EXPECTED = 'Refused: the project folder inside the worktree leads outside it (a symlink).'
    for (const mode of ['leaf-symlink', 'ancestor-symlink'] as const) {
      const harness = makeHarness(
        ['claude', 'codex'],
        {
          claude: {
            delayMs: 10,
            write: (cwd) => {
              writeFileSync(join(cwd, 'agent-touched.txt'), 'agent wrote here\n')
            }
          },
          codex: {
            delayMs: 10,
            write: (cwd) => {
              writeFileSync(join(cwd, 'agent-touched.txt'), 'agent wrote here\n')
            }
          }
        }
      )

      const victim = temp(`regatta-heat-victim-${mode}-`)
      writeFileSync(join(victim, 'precious.txt'), 'original project file\n')

      // Commit a symlink at packages/app (or at packages) pointing to the victim folder, then replace it with a real
      // directory in the main working tree (uncommitted) so opening packages/app sets runtime.prefix = "packages/app/".
      if (mode === 'leaf-symlink') {
        mkdirSync(join(harness.repo, 'packages'), { recursive: true })
        symlinkSync(victim, join(harness.repo, 'packages', 'app'), 'dir')
      } else {
        symlinkSync(victim, join(harness.repo, 'packages'), 'dir')
      }
      sh(['add', '-A'], harness.repo)
      sh([...IDENTITY, 'commit', '-m', `commit ${mode}`], harness.repo)

      rmSync(join(harness.repo, 'packages'), { recursive: true, force: true })
      mkdirSync(join(harness.repo, 'packages', 'app'), { recursive: true })

      const setupMarker = join(victim, 'setup-ran.txt')
      const checkMarker = join(victim, 'check-ran.txt')
      const inner = new HeatEngine({ ...harness.deps, root: () => join(harness.repo, 'packages', 'app') })
      const checks: CheckSpec[] = [{ name: 'probe', command: `echo check > '${checkMarker}'`, kind: 'required' }]
      const id = (await inner.start(options(['claude', 'codex'], { setup: `echo setup > '${setupMarker}'`, checks }))).id
      await waitFor('the heat to be decided', () => inner.list().find((h) => h.id === id)?.status === 'decided')

      const state = inner.list().find((h) => h.id === id)!
      expect(state.decision?.laneIds, mode).toEqual([])
      for (const lane of state.lanes) {
        expect(lane.error, mode).toBe(EXPECTED)
        expect(lane.gates.some((g) => !g.passed), mode).toBe(true)
      }
      // Neither agent, setup, nor check ever ran, and in ancestor-symlink mode mkdirSync never created 'app' inside victim.
      expect(harness.runs, mode).toEqual([])
      expect(existsSync(setupMarker), mode).toBe(false)
      expect(existsSync(checkMarker), mode).toBe(false)
      expect(readdirSync(victim), mode).toEqual(['precious.txt'])
      expect(readFileSync(join(victim, 'precious.txt'), 'utf8'), mode).toBe('original project file\n')

      await inner.discard(id)
    }
  }, 90000)
})

describe('live diff sampler', () => {
  it('keeps the last good DiffStat of 7 changed files and sets lane.error when the index is corrupted, then clears the error when repaired', async () => {
    const harness = makeHarness(['claude', 'codex'], {
      claude: {
        delayMs: 30000,
        early: (cwd) => {
          for (let i = 1; i <= 7; i++) {
            writeFileSync(join(cwd, `changed-${i}.txt`), `content ${i}\n`)
          }
        }
      },
      codex: { delayMs: 30000 }
    })
    const id = (await harness.engine.start(options(['claude', 'codex']))).id
    try {
      await waitFor('7 changed files to be sampled', () => laneOf(heat(harness, id), 'claude').diff.files === 7, 15000)
      const firstSample = laneOf(heat(harness, id), 'claude')
      expect(firstSample.diff.files).toBe(7)
      expect(firstSample.error).toBeNull()

      const dotGit = readFileSync(join(firstSample.worktree!, '.git'), 'utf8').trim()
      const gitDir = dotGit.replace(/^gitdir:\s*/, '')
      const indexFile = join(gitDir, 'index')
      const savedIndex = readFileSync(indexFile)

      writeFileSync(indexFile, 'corrupt-index-bytes')
      try {
        await waitFor('sampler to report corrupt index error', () => laneOf(heat(harness, id), 'claude').error !== null, 15000)
        const brokenSample = laneOf(heat(harness, id), 'claude')
        expect(brokenSample.diff.files).toBe(7)
        expect(brokenSample.error).toMatch(/index|corrupt|signature|fatal|error/i)
      } finally {
        writeFileSync(indexFile, savedIndex)
      }

      await waitFor('sampler to clear error after index is repaired', () => laneOf(heat(harness, id), 'claude').error === null, 15000)
      const repairedSample = laneOf(heat(harness, id), 'claude')
      expect(repairedSample.diff.files).toBe(7)
      expect(repairedSample.error).toBeNull()
    } finally {
      harness.engine.cancel(id)
      await waitFor('every lane to stop', () => heat(harness, id).lanes.every((l) => l.phase === 'done'), 30000)
      await harness.engine.discard(id)
    }
  }, 60000)
})
