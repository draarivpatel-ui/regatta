// The other half of engine.safety.test.ts, so that CI can run both halves at the same time.

import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { noteCommand } from '../../renderer/src/modes/flows/logic'
import { FlowEngine } from './engine'
import { emptyConfirmedTrash as emptyTrash } from '../../../test/confirm-trash'
import { listTrash } from '../heats/git-ops'
import { withRepoLock } from '../heats/repo-lock'
import { agentStep, alive, approvalStep, branchKeepRef, checkStep, commit, digest, endedRun, head, IDENTITY, intact, keepHolds, killSleepers, leaveSleeper, LONG, makeFlow, makeHarness, notesOf, parkedRefs, regattaBranches, runOf, SCENARIOS, sh, stuckCheck, temp, untouched, untouchedMain, waitFor, worktreeCount, writeDone, writerHarness } from './engine.safety.harness'
import type { Harness } from './engine.safety.harness'

describe('what a run keeps instead of removing', () => {
  it('moves the worktree to the trash, preserving an edited, untracked or ignored file inside it, on merge and on discard', async () => {
    for (const how of ['merge', 'discard'] as const) {
      const h = writerHarness()
      const run = await endedRun(h)
      writeFileSync(join(run.worktree!, 'src', 'app.js'), 'export const app = 99\n')
      writeFileSync(join(run.worktree!, 'MINE.txt'), 'mine\n')
      mkdirSync(join(run.worktree!, 'local'))
      writeFileSync(join(run.worktree!, 'local', 'notes.txt'), 'git ignores my notes\n')

      if (how === 'merge') {
        const result = await h.engine.merge(run.id)
        expect(readFileSync(join(h.repo, 'DONE.txt'), 'utf8')).toBe('done\n')
        expect(result.summary).toContain('Removed 1 worktree and 0 branches.')
        expect(result.summary).toContain("Moved its worktree to Regatta's trash")
        await expect(h.engine.merge(run.id)).rejects.toThrow('Only isolated runs can be merged.')
      } else {
        await h.engine.discard(run.id)
      }
      expect(existsSync(run.worktree!)).toBe(false)
      const trashed = await listTrash(h.worktrees)
      expect(trashed).toHaveLength(1)
      expect(readFileSync(join(trashed[0]!.trashPath, 'src', 'app.js'), 'utf8')).toBe('export const app = 99\n')
      expect(readFileSync(join(trashed[0]!.trashPath, 'MINE.txt'), 'utf8')).toBe('mine\n')
      expect(readFileSync(join(trashed[0]!.trashPath, 'local', 'notes.txt'), 'utf8')).toBe('git ignores my notes\n')
      expect(regattaBranches(h.repo)).toEqual([run.branch])
      expect(runOf(h, run.id).worktree).toBeNull()
      expect(runOf(h, run.id).branch).toBeNull()
      expect(notesOf(h, run.id)).toContain("Moved its worktree to Regatta's trash")
    }
  }, LONG)

  it('keeps a worktree a program is using when discarding, says so, and retires it once the program is gone', async () => {
    const h = writerHarness()
    const run = await endedRun(h)
    mkdirSync(join(run.worktree!, 'deep'))
    leaveSleeper(join(run.worktree!, 'deep'))
    await new Promise((resolve) => setTimeout(resolve, 200))

    // The program inside keeps the worktree where it is: the discard says so and leaves the run's own.
    await h.engine.discard(run.id)
    expect(existsSync(run.worktree!)).toBe(true)
    expect(regattaBranches(h.repo)).toEqual([run.branch])
    expect(runOf(h, run.id).worktree).toBe(run.worktree)
    expect(notesOf(h, run.id)).toContain('is in use by')
    expect(await listTrash(h.worktrees)).toHaveLength(0)

    // Once the program is gone, the next discard moves the worktree into the trash.
    killSleepers()
    await new Promise((resolve) => setTimeout(resolve, 300))
    await h.engine.discard(run.id)
    expect(existsSync(run.worktree!)).toBe(false)
    expect(runOf(h, run.id).worktree).toBeNull()

    // Emptying the trash deletes the folder and the branch: it still pointed at its recorded commit,
    // so the work is parked under refs/regatta/discarded and the branch goes with it.
    const emptied = await emptyTrash(h.worktrees)
    expect(emptied.outcomes.filter((o) => o.status === 'deleted')).toHaveLength(1)
    expect(emptied.outcomes[0]?.branchDeleted).toBe(true)
    expect(regattaBranches(h.repo)).toEqual([])
  }, LONG)

  it('keeps the reason out of the merge summary when a program is in the worktree at the merge, and clears it from the notes when the retry works', async () => {
    const h = writerHarness()
    const run = await endedRun(h)
    mkdirSync(join(run.worktree!, 'deep'))
    leaveSleeper(join(run.worktree!, 'deep'))
    await new Promise((resolve) => setTimeout(resolve, 200))

    // The merge brings the change home, but the program keeps the worktree where it is. The reason is
    // on the run's notes; the summary the card keeps says only what the merge did.
    const result = await h.engine.merge(run.id)
    expect(readFileSync(join(h.repo, 'DONE.txt'), 'utf8')).toBe('done\n')
    expect(result.summary).not.toContain('is in use by')
    expect(notesOf(h, run.id)).toContain('is in use by')
    expect(runOf(h, run.id).worktree).toBe(run.worktree)

    // Once the program is gone, the retry moves the worktree to the trash and the old reason is gone.
    killSleepers()
    await new Promise((resolve) => setTimeout(resolve, 300))
    await h.engine.discard(run.id)
    expect(existsSync(run.worktree!)).toBe(false)
    expect(notesOf(h, run.id)).not.toContain('is in use by')
    expect(notesOf(h, run.id)).toContain("Moved its worktree to Regatta's trash")
  }, LONG)

  it('keeps the worktree and branch in place, and says why, when moving to the trash fails', async () => {
    const h = writerHarness()
    const run = await endedRun(h)
    writeFileSync(join(run.worktree!, 'MINE.txt'), 'mine\n')
    symlinkSync(temp('regatta-flow-fake-trash-'), join(h.worktrees, '.regatta-trash'))

    const result = await h.engine.merge(run.id)
    expect(readFileSync(join(h.repo, 'DONE.txt'), 'utf8')).toBe('done\n')
    expect(result.summary).toContain('Removed 0 worktrees and 0 branches.')
    // The reason the move failed is on the run's notes, not in the summary the card keeps.
    expect(result.summary).not.toContain('.regatta-trash')
    expect(existsSync(run.worktree!)).toBe(true)
    expect(regattaBranches(h.repo)).toEqual([run.branch])
    const kept = runOf(h, run.id)
    expect(kept.worktree).toBe(run.worktree)
    expect(kept.branch).toBe(run.branch)
    expect(kept.mergeSummary).toBe(result.summary)
    expect(notesOf(h, run.id)).toContain('.regatta-trash')
    await expect(h.engine.merge(run.id)).rejects.toThrow('That run was already merged.')

    // Discarding does not change its mind while the cause is there.
    await h.engine.discard(run.id)
    expect(existsSync(run.worktree!)).toBe(true)
    expect(regattaBranches(h.repo)).toEqual([run.branch])

    // Once the user has dealt with it, the next discard moves the worktree to the trash.
    unlinkSync(join(h.worktrees, '.regatta-trash'))
    await h.engine.discard(run.id)
    expect(existsSync(run.worktree!)).toBe(false)
    expect(regattaBranches(h.repo)).toEqual([run.branch])
    expect(runOf(h, run.id).worktree).toBeNull()
    expect(runOf(h, run.id).branch).toBeNull()
    expect(notesOf(h, run.id)).toContain("Moved its worktree to Regatta's trash")
    expect((await emptyTrash(h.worktrees)).outcomes.filter((o) => o.status === 'deleted')).toHaveLength(1)
    expect(regattaBranches(h.repo)).toEqual([])
  }, LONG)

  for (const how of ['merge', 'discard'] as const) {
    it(`moves the worktree to the trash and keeps a commit only its detached HEAD held, when ${how === 'merge' ? 'merging' : 'discarding'}`, async () => {
      const h = writerHarness()
      const run = await endedRun(h)
      sh(['checkout', '-q', '--detach'], run.worktree!)
      const lost = commit(run.worktree!, { 'detached.txt': 'made on a detached HEAD\n' }, 'detached work')
      sh(['checkout', '-q', run.branch!], run.worktree!)
      expect(sh(['status', '--porcelain'], run.worktree!).trim()).toBe('')

      if (how === 'merge') await h.engine.merge(run.id)
      else await h.engine.discard(run.id)
      expect(existsSync(run.worktree!)).toBe(false)
      expect((await emptyTrash(h.worktrees)).outcomes.filter((o) => o.status === 'deleted')).toHaveLength(1)
      // Merged or discarded, the branch still pointed at the recorded commit, so Empty trash deletes
      // it; the detached commit is then held by nothing but the keep commit made before the folder went.
      expect(regattaBranches(h.repo)).toEqual([])
      // Nothing holds that commit but the keep commit made before the folder went, through expiry and collection.
      sh(['reflog', 'expire', '--expire=now', '--all'], h.repo)
      sh(['gc', '--prune=now', '--quiet'], h.repo)
      expect(keepHolds(h.repo, lost)).toBe(true)
      expect(sh(['show', `${lost}:detached.txt`], h.repo)).toBe('made on a detached HEAD\n')
    }, LONG)
  }

  it('moves a worktree whose detached commit only a stash and its own history held to the trash, so popping the stash and emptying the trash loses nothing', async () => {
    const h = writerHarness()
    const run = await endedRun(h)
    const folder = run.worktree!
    // In the run's folder: detach, commit a file nothing else has, stash an edit of something else, switch back.
    sh(['checkout', '-q', '--detach'], folder)
    const lost = commit(folder, { 'detached.txt': 'made on a detached HEAD, and nowhere else\n' }, 'detached work')
    writeFileSync(join(folder, 'README.md'), '# edited, then stashed\n')
    sh([...IDENTITY, 'stash'], folder)
    sh(['checkout', '-q', run.branch!], folder)
    // The stash holds the commit as its parent: a check that counted it would call the commit safe.
    expect(sh(['rev-list', '-n', '1', 'refs/stash^'], h.repo).trim()).toBe(lost)
    expect(sh(['status', '--porcelain'], folder).trim()).toBe('')

    await h.engine.discard(run.id)
    expect(existsSync(folder)).toBe(false)
    expect((await emptyTrash(h.worktrees)).outcomes.filter((o) => o.status === 'deleted')).toHaveLength(1)
    // The branch still pointed at the recorded commit, so Empty trash deleted it; the detached work
    // stays reachable from the parked keep commit either way.
    expect(regattaBranches(h.repo)).toEqual([])

    // What the user does next: pops the stash, and lets git collect what nothing else holds.
    sh([...IDENTITY, 'stash', 'pop'], h.repo)
    sh(['reflog', 'expire', '--expire=now', '--all'], h.repo)
    sh(['gc', '--prune=now', '--quiet'], h.repo)
    expect(sh(['cat-file', '-t', lost], h.repo).trim()).toBe('commit')
    expect(keepHolds(h.repo, lost)).toBe(true)
    expect(sh(['show', `${lost}:detached.txt`], h.repo)).toBe('made on a detached HEAD, and nowhere else\n')
  }, LONG)

  it('moves a run worktree to the trash on discard, without ever merging, and emptying the trash keeps its branch', async () => {
    const h = writerHarness()
    const run = await endedRun(h)
    const before = head(h.repo)
    const tip = sh(['rev-parse', run.branch!], h.repo).trim()
    await h.engine.discard(run.id)
    expect(existsSync(run.worktree!)).toBe(false)
    expect(regattaBranches(h.repo)).toEqual([run.branch])
    // The run's commit is not lost with its branch or its folder: both are kept, in keep commits.
    expect(parkedRefs(h.repo).length).toBeGreaterThanOrEqual(1)
    expect(sh(['rev-parse', `${branchKeepRef(h, run.id)}^1`], h.repo).trim()).toBe(tip)
    expect(keepHolds(h.repo, tip)).toBe(true)
    expect(worktreeCount(h.repo)).toBe(2)
    const emptied = await emptyTrash(h.worktrees)
    expect(emptied.outcomes.filter((o) => o.status === 'deleted')).toHaveLength(1)
    // The run was discarded, not merged, and its branch still pointed at the recorded commit: it is
    // deleted, and the count of commits only it held comes back with the outcome.
    expect(emptied.outcomes[0]?.branchDeleted).toBe(true)
    expect(emptied.outcomes[0]?.branchUniqueCommits).toBeGreaterThanOrEqual(1)
    expect(regattaBranches(h.repo)).toEqual([])
    expect(worktreeCount(h.repo)).toBe(1)
    untouched(h, before)
    expect(existsSync(join(h.repo, 'DONE.txt'))).toBe(false)
    expect(runOf(h, run.id).worktree).toBeNull()
    expect(runOf(h, run.id).branch).toBeNull()
  }, LONG)

  it('keeps a run branch the user moved on, and says so, after a merge and after a discard', async () => {
    for (const how of ['merge', 'discard'] as const) {
      const h = writerHarness()
      const run = await endedRun(h)
      const tip = sh(['rev-parse', run.branch!], h.repo).trim()
      // The user commits on the run's branch in the run's worktree: the folder is clean again afterwards.
      const theirs = commit(run.worktree!, { 'USERS.txt': 'my own work\n' }, "user's own commit")
      if (how === 'merge') {
        const result = await h.engine.merge(run.id)
        expect(result.summary).toContain('Removed 1 worktree and 0 branches.')
        // Only the tested commit came home, not the user's later commit on the run branch.
        expect(head(h.repo)).toBe(tip)
        expect(existsSync(join(h.repo, 'USERS.txt'))).toBe(false)
        // The worktree went and the branch stayed: asking again says it was merged, not that it was discarded.
        await expect(h.engine.merge(run.id)).rejects.toThrow('Only isolated runs can be merged.')
      } else {
        await h.engine.discard(run.id)
      }
      expect(sh(['rev-parse', run.branch!], h.repo).trim()).toBe(theirs)
      expect(regattaBranches(h.repo)).toEqual([run.branch])
      expect(existsSync(run.worktree!)).toBe(false)
      expect(notesOf(h, run.id)).toContain(run.branch)
      expect((await emptyTrash(h.worktrees)).outcomes[0]?.status).toBe('deleted')
      expect(sh(['rev-parse', run.branch!], h.repo).trim()).toBe(theirs)
      expect(runOf(h, run.id).worktree).toBeNull()
    }
  }, LONG)

  it('never touches a worktree or branch someone recreated after the first discard', async () => {
    const h = writerHarness()
    const run = await endedRun(h)
    await h.engine.discard(run.id)
    expect((await emptyTrash(h.worktrees)).outcomes.filter((o) => o.status === 'deleted')).toHaveLength(1)
    // Empty trash deleted the run's branch, so the user is free to make a new worktree on a new
    // branch with the very same names.
    sh(['worktree', 'add', '-b', run.branch!, run.worktree!, 'main'], h.repo)
    writeFileSync(join(run.worktree!, 'MINE.txt'), 'mine\n')
    const theirs = sh(['rev-parse', run.branch!], h.repo).trim()
    await expect(h.engine.discard(run.id)).rejects.toThrow('That run has no worktree to discard.')
    expect(readFileSync(join(run.worktree!, 'MINE.txt'), 'utf8')).toBe('mine\n')
    expect(sh(['rev-parse', run.branch!], h.repo).trim()).toBe(theirs)
  }, LONG)

  it('leaves alone a different worktree that now sits at the run path, and still brings the change home', async () => {
    const h = writerHarness()
    const run = await endedRun(h)
    // Our worktree is replaced by one of the user's own at the same path.
    sh(['worktree', 'remove', '--force', run.worktree!], h.repo)
    sh(['worktree', 'add', '-b', 'users-branch', run.worktree!, 'main'], h.repo)
    writeFileSync(join(run.worktree!, 'MINE.txt'), 'mine\n')

    const result = await h.engine.merge(run.id)
    expect(result.merged).toBe(true)
    expect(readFileSync(join(h.repo, 'DONE.txt'), 'utf8')).toBe('done\n')
    expect(readFileSync(join(run.worktree!, 'MINE.txt'), 'utf8')).toBe('mine\n')
    expect(sh(['branch', '--list', 'users-branch'], h.repo).trim()).not.toBe('')
    expect(result.summary).not.toContain('is not the worktree Regatta made any more')
    expect(notesOf(h, run.id)).toContain('is not the worktree Regatta made any more')
    // The folder is not forgotten: it stays on the run, so a later discard looks at it again.
    expect(runOf(h, run.id).worktree).toBe(run.worktree)
  }, LONG)

  it('moves a run folder whose own branch the agent left to the trash on discard, and never commits the agent work onto another branch', async () => {
    const rogue = (cwd: string): void => {
      writeDone(cwd)
      sh(['checkout', '-q', '-b', 'rogue'], cwd)
    }
    const h = makeHarness({ claude: { delayMs: 40, write: rogue } })
    const base = head(h.repo)
    const run = await endedRun(h, {}, 'failed')
    expect(run.steps.map((s) => s.status)).toEqual(['done', 'failed'])
    expect(run.steps[1]?.output).toContain(`is not on ${run.branch} any more`)
    // Nothing of the agent's was committed anywhere, so nothing moved.
    expect(sh(['rev-parse', 'rogue'], h.repo).trim()).toBe(base)
    expect(sh(['rev-parse', run.branch!], h.repo).trim()).toBe(base)
    expect(sh(['status', '--porcelain'], run.worktree!)).toContain('?? DONE.txt')

    await h.engine.discard(run.id)
    expect(existsSync(run.worktree!)).toBe(false)
    const trashed = await listTrash(h.worktrees)
    expect(trashed).toHaveLength(1)
    expect(readFileSync(join(trashed[0]!.trashPath, 'DONE.txt'), 'utf8')).toBe('done\n')
    expect(regattaBranches(h.repo)).toEqual([run.branch])
    expect(notesOf(h, run.id)).toContain("Moved its worktree to Regatta's trash")
  }, LONG)
})

describe('discarding keeps a copy of the run work', () => {
  it('parks the work of a stopped run, so it is still there after the reflog is expired and the repository collected', async () => {
    const h = makeHarness({ claude: { delayMs: 60000, onStopped: (cwd) => writeFileSync(join(cwd, 'LATE.txt'), 'partial work\n') } })
    const saved = h.engine.save(makeFlow())
    const started = await h.engine.run(saved.id)
    await waitFor('the agent step to run', () => runOf(h, started.id).steps[0]?.status === 'running')
    h.engine.stop(started.id)
    await waitFor('the run to stop', () => runOf(h, started.id).status === 'stopped')
    const run = runOf(h, started.id)
    // Stopping committed what the agent had written, on the run's own branch.
    const work = sh(['rev-parse', run.branch!], h.repo).trim()
    expect(sh(['log', '-1', '--format=%s', work], h.repo).trim()).toBe(`Flow run ${run.id}: Ship it`)
    expect(sh(['show', `${work}:LATE.txt`], h.repo)).toBe('partial work\n')

    await h.engine.discard(run.id)
    const parked = branchKeepRef(h, run.id)
    expect(regattaBranches(h.repo)).toEqual([run.branch])
    expect(parkedRefs(h.repo)).toContain(parked)
    // The keep commit has an empty tree and the run's tip as its first parent.
    expect(sh(['rev-parse', `${parked}^1`], h.repo).trim()).toBe(work)
    const restore = `flow-${run.id}-restored`
    const sentence = `Kept a copy of the run's work at ${parked} (restore the work with git branch ${restore} ${parked}^1). git log ${parked} shows everything kept.`
    expect(runOf(h, run.id).notes).toContain(sentence)
    // The window is told, not only the saved file.
    expect(h.emitted.at(-1)?.notes).toContain(sentence)

    expect((await emptyTrash(h.worktrees)).outcomes.filter((o) => o.status === 'deleted')).toHaveLength(1)
    // The branch still pointed at the recorded commit, so Empty trash deleted it: what follows proves
    // the parked ref alone keeps the work.
    expect(regattaBranches(h.repo)).toEqual([])
    // Everything git would have given back by itself is gone: every reflog is expired, then every unreachable object.
    sh(['reflog', 'expire', '--expire=now', '--all'], h.repo)
    sh(['gc', '--prune=now', '--quiet'], h.repo)
    expect(sh(['cat-file', '-t', work], h.repo).trim()).toBe('commit')
    expect(sh(['rev-parse', `${parked}^1`], h.repo).trim()).toBe(work)
    expect(sh(['show', `${parked}^1:LATE.txt`], h.repo)).toBe('partial work\n')
    // Do exactly what the note says, the way the window copies it and a shell reads it. The tip is the first
    // parent of the keep commit, so the restore command gets the work back (a branch made from the ref itself
    // would hold an empty tree), and git log of the ref lists everything kept.
    const command = noteCommand(sentence)
    expect(command).toBe(`git branch ${restore} ${parked}^1`)
    execFileSync('/bin/sh', ['-c', command!], { cwd: h.repo, encoding: 'utf8', timeout: 15000 })
    expect(sh(['show', `${restore}:LATE.txt`], h.repo)).toBe('partial work\n')
    expect(sh(['log', parked, '--format=%H'], h.repo).split('\n')).toContain(work)
    // The ref itself is not the work: its tree is empty.
    expect(sh(['ls-tree', '-r', '--name-only', parked], h.repo).trim()).toBe('')
  }, LONG)

  it('parks a run whose tip is a commit the agent made itself', async () => {
    const own = (cwd: string): void => {
      writeDone(cwd)
      sh(['add', '-A'], cwd)
      sh([...IDENTITY, 'commit', '-m', "the agent's own commit"], cwd)
    }
    const h = makeHarness({ claude: { delayMs: 40, write: own } })
    const run = await endedRun(h)
    const work = sh(['rev-parse', run.branch!], h.repo).trim()
    expect(sh(['log', '-1', '--format=%s', work], h.repo).trim()).toBe("the agent's own commit")
    await h.engine.discard(run.id)
    const parked = branchKeepRef(h, run.id)
    expect(regattaBranches(h.repo)).toEqual([run.branch])
    expect(sh(['rev-parse', `${parked}^1`], h.repo).trim()).toBe(work)
    expect(sh(['show', `${parked}^1:DONE.txt`], h.repo)).toBe('done\n')
  }, LONG)

  it('parks the work of a failed run too', async () => {
    const h = makeHarness({ claude: SCENARIOS['fail']! })
    const run = await endedRun(h, { steps: [agentStep('s1'), checkStep('s2', 'true')] }, 'failed')
    const work = sh(['rev-parse', run.branch!], h.repo).trim()
    await h.engine.discard(run.id)
    const parked = branchKeepRef(h, run.id)
    expect(sh(['rev-parse', `${parked}^1`], h.repo).trim()).toBe(work)
    expect(notesOf(h, run.id)).toContain(`Kept a copy of the run's work at ${parked}`)
  }, LONG)

  it('keeps a copy even when the user branch already holds the work, and when the run never committed', async () => {
    const merged = writerHarness()
    const done = await endedRun(merged)
    const tip = sh(['rev-parse', done.branch!], merged.repo).trim()
    await merged.engine.merge(done.id)
    // Nobody asks whether the user's branch holds it: the work is kept regardless, and the branch is untouched.
    expect(keepHolds(merged.repo, tip)).toBe(true)
    expect(head(merged.repo)).toBe(tip)
    expect(notesOf(merged, done.id)).toContain('Kept a copy')

    // A run of one check changes nothing, so its branch is where the user's branch is.
    const idle = writerHarness()
    const quiet = await endedRun(idle, { steps: [checkStep('s1', 'true')] })
    const base = head(idle.repo)
    await idle.engine.discard(quiet.id)
    expect(regattaBranches(idle.repo)).toEqual([quiet.branch])
    expect(keepHolds(idle.repo, base)).toBe(true)
    expect(head(idle.repo)).toBe(base)
  }, LONG)

  it('keeps under another name when the first one is taken by a different commit, and names the copy that was made', async () => {
    const h = writerHarness()
    const run = await endedRun(h)
    const work = sh(['rev-parse', run.branch!], h.repo).trim()
    const taken = `refs/regatta/discarded/flow-${run.id}`
    sh(['update-ref', taken, head(h.repo)], h.repo)
    await h.engine.discard(run.id)
    // The taken ref is not touched, and the copy was made under a name that was free.
    expect(sh(['rev-parse', taken], h.repo).trim()).toBe(head(h.repo))
    const made = branchKeepRef(h, run.id)
    expect(made).not.toBe(taken)
    expect(made.startsWith(`${taken}-`)).toBe(true)
    expect(sh(['rev-parse', `${made}^1`], h.repo).trim()).toBe(work)
  }, LONG)

  it('suggests the next free branch name when the first is taken in the repository, and the command works as written', async () => {
    const h = writerHarness()
    const run = await endedRun(h)
    sh(['branch', `flow-${run.id}-restored`, 'main'], h.repo)
    sh(['branch', `flow-${run.id}-restored-2`, 'main'], h.repo)
    await h.engine.discard(run.id)
    const parked = branchKeepRef(h, run.id)
    const sentence = `Kept a copy of the run's work at ${parked} (restore the work with git branch flow-${run.id}-restored-3 ${parked}^1). git log ${parked} shows everything kept.`
    expect(runOf(h, run.id).notes).toContain(sentence)
    execFileSync('/bin/sh', ['-c', noteCommand(sentence)!], { cwd: h.repo, encoding: 'utf8', timeout: 15000 })
    expect(sh(['show', `flow-${run.id}-restored-3:DONE.txt`], h.repo)).toBe('done\n')
    // The branches that were there are untouched.
    expect(sh(['rev-parse', `flow-${run.id}-restored`], h.repo).trim()).toBe(head(h.repo))
  }, LONG)

  it('gives each copy of one run a branch name of its own, and reads files that kept plain refs', async () => {
    const h = writerHarness()
    const run = await endedRun(h)
    // The folder is gone; the branch cannot be deleted while a lock sits on its ref, so every discard makes another copy and keeps the run.
    sh(['worktree', 'remove', '--force', run.worktree!], h.repo)
    const lock = join(h.repo, '.git', 'refs', 'heads', 'regatta', `flow-${run.id}.lock`)
    writeFileSync(lock, '')
    await h.engine.discard(run.id)
    await h.engine.discard(run.id)
    expect(runOf(h, run.id).branch).toBe(run.branch)
    const copiesOf = (r: { notes?: string[] } | undefined): string[] => (r?.notes ?? []).filter((note) => note.startsWith("Kept a copy of the run's work at"))
    const two = copiesOf(runOf(h, run.id))
    expect(two).toHaveLength(2)
    expect(two.map((note) => note.match(/git branch (\S+) /)![1])).toEqual([`flow-${run.id}-restored`, `flow-${run.id}-restored-2`])
    expect(new Set(two.map((note) => note.match(/work at (\S+) /)![1])).size).toBe(2)

    // Files from before the restore name was kept hold the plain refs; they read with the names the notes would have had.
    const file = join(h.dataDir, 'flow-runs', `${run.id}.json`)
    const saved = JSON.parse(readFileSync(file, 'utf8')) as { parked: { ref: string; restore: string }[] }
    expect(saved.parked).toHaveLength(2)
    saved.parked = saved.parked.map((entry) => entry.ref) as unknown as { ref: string; restore: string }[]
    writeFileSync(file, JSON.stringify(saved))
    const fresh = new FlowEngine(h.deps)
    unlinkSync(lock)
    await fresh.discard(run.id)
    const notes = copiesOf(fresh.runs().find((r) => r.id === run.id))
    expect(notes).toHaveLength(3)
    expect(notes.slice(0, 2)).toEqual(two)
    expect(notes[2]).toContain(`git branch flow-${run.id}-restored-3 `)
    // All three commands work, one after the other.
    for (const note of notes) execFileSync('/bin/sh', ['-c', noteCommand(note)!], { cwd: h.repo, encoding: 'utf8', timeout: 15000 })
    for (const name of ['restored', 'restored-2', 'restored-3']) expect(sh(['show', `flow-${run.id}-${name}:DONE.txt`], h.repo)).toBe('done\n')
  }, LONG)

  it('retries the branch of a run whose folder the user deleted by hand, without pruning anything for them', async () => {
    const h = writerHarness()
    const run = await endedRun(h)
    const work = sh(['rev-parse', run.branch!], h.repo).trim()
    const registration = join(h.repo, '.git', 'worktrees', `flow-${run.id}`)
    rmSync(run.worktree!, { recursive: true, force: true })
    await h.engine.discard(run.id)
    // Git still lists the folder as a worktree on the branch, so the branch is kept and nothing is pruned.
    expect(existsSync(registration)).toBe(true)
    expect(runOf(h, run.id).worktree).toBeNull()
    expect(runOf(h, run.id).branch).toBe(run.branch)
    expect(notesOf(h, run.id)).toContain('checked out in a worktree')
    expect(sh(['rev-parse', run.branch!], h.repo).trim()).toBe(work)

    // The user tidies up with git itself; the next discard parks the commits and deletes the branch.
    sh(['worktree', 'prune'], h.repo)
    await h.engine.discard(run.id)
    expect(runOf(h, run.id).branch).toBeNull()
    expect(regattaBranches(h.repo)).toEqual([])
    expect(sh(['rev-parse', `${branchKeepRef(h, run.id)}^1`], h.repo).trim()).toBe(work)
  }, LONG)

  it('tries a branch it had to keep again at the next discard, and lets go of it once it is gone', async () => {
    const h = writerHarness()
    const run = await endedRun(h)
    const theirs = commit(run.worktree!, { 'USERS.txt': 'my own work\n' }, "user's own commit")
    sh(['worktree', 'remove', '--force', run.worktree!], h.repo)
    await h.engine.discard(run.id)
    // The folder was already gone; the branch has the user's commit on it, so it stays, and stays ours to deal with.
    expect(existsSync(run.worktree!)).toBe(false)
    expect(runOf(h, run.id).worktree).toBeNull()
    expect(runOf(h, run.id).branch).toBe(run.branch)
    expect(notesOf(h, run.id)).toContain(`Branch ${run.branch} was kept`)
    await expect(h.engine.merge(run.id)).rejects.toThrow('That run was discarded, so there is nothing to merge.')
    await h.engine.discard(run.id)
    expect(sh(['rev-parse', run.branch!], h.repo).trim()).toBe(theirs)
    expect(runOf(h, run.id).branch).toBe(run.branch)
    expect(parkedRefs(h.repo)).toHaveLength(0)

    // The user deletes the branch themselves: the next discard has nothing left to do and lets go of it.
    sh(['update-ref', '-d', `refs/heads/${run.branch}`], h.repo)
    await h.engine.discard(run.id)
    expect(runOf(h, run.id).branch).toBeNull()
    const file = JSON.parse(readFileSync(join(h.dataDir, 'flow-runs', `${run.id}.json`), 'utf8')) as Record<string, unknown>
    expect(file['owned']).toBeUndefined()
    await expect(h.engine.discard(run.id)).rejects.toThrow('That run has no worktree to discard.')
  }, LONG)
})

describe('programs a run could not stop', () => {
  it('holds the folder of an agent whose programs could not be stopped: it and its branch are never removed', async () => {
    const h = makeHarness({ claude: SCENARIOS['stuck']! })
    const base = head(h.repo)
    const run = await endedRun(h, { steps: [agentStep('s1'), checkStep('s2', 'true')] }, 'failed')
    expect(run.steps.map((s) => s.status)).toEqual(['failed', 'skipped'])
    expect(run.steps[0]?.output).toContain('could not be stopped')
    expect(notesOf(h, run.id)).toContain('could not be stopped, so the folder and its branch were kept.')
    // Nothing is committed while something may still write there.
    expect(sh(['rev-parse', run.branch!], h.repo).trim()).toBe(base)
    expect(sh(['status', '--porcelain'], run.worktree!)).toContain('?? DONE.txt')

    // No amount of asking removes it: the engine does not know whether the programs are gone.
    for (let i = 0; i < 2; i++) {
      await h.engine.discard(run.id)
      expect(existsSync(run.worktree!)).toBe(true)
      expect(readFileSync(join(run.worktree!, 'DONE.txt'), 'utf8')).toBe('done\n')
      expect(regattaBranches(h.repo)).toEqual([run.branch])
      expect(runOf(h, run.id).worktree).toBe(run.worktree)
      expect(runOf(h, run.id).branch).toBe(run.branch)
    }
    untouchedMain(h, base)
  }, LONG)

  it('holds a folder that looks pristine all the same: with nothing written, only the hold keeps it', async () => {
    for (const how of ['ended', 'stopped'] as const) {
      const h = makeHarness({ claude: SCENARIOS[how === 'ended' ? 'stuckQuiet' : 'stuckSlow']! })
      const saved = h.engine.save(makeFlow({ steps: [agentStep('s1')] }))
      const started = await h.engine.run(saved.id)
      if (how === 'stopped') {
        await waitFor('the agent step to run', () => runOf(h, started.id).steps[0]?.status === 'running')
        h.engine.stop(started.id)
        await waitFor('the run to stop', () => runOf(h, started.id).status === 'stopped')
      } else {
        await waitFor('the run to fail', () => runOf(h, started.id).status === 'failed')
      }
      const run = runOf(h, started.id)
      expect(sh(['status', '--porcelain', '--ignored'], run.worktree!).trim()).toBe('')
      expect(notesOf(h, run.id)).toContain('could not be stopped')
      await h.engine.discard(run.id)
      expect(existsSync(run.worktree!)).toBe(true)
      expect(regattaBranches(h.repo)).toEqual([run.branch])
      expect(runOf(h, run.id).worktree).toBe(run.worktree)
    }
  }, LONG)

  it('holds the temporary folder of a check whose programs could not be stopped, and still moves the run itself to the trash', async () => {
    const h = writerHarness({ supervise: { killGraceMs: 100, giveUpMs: 200 } })
    const stuck = await stuckCheck(h)
    try {
      // A check folder has no branch, and the note does not say it has.
      expect(notesOf(h, stuck.id)).toContain('could not be stopped, so the folder was kept.')
      expect(notesOf(h, stuck.id)).not.toContain('branch were kept')
      // The temporary folder is held: it stays, registered, and nothing removes it.
      expect(existsSync(stuck.pidFile)).toBe(true)
      expect(worktreeCount(h.repo)).toBe(3)
      const run = runOf(h, stuck.id)
      await h.engine.discard(stuck.id)
      // The run's own folder was committed and clean, and the program was never in it, so it moves to the trash.
      expect(existsSync(run.worktree!)).toBe(false)
      expect(regattaBranches(h.repo)).toEqual([run.branch])
      expect(existsSync(stuck.pidFile)).toBe(true)
      expect(worktreeCount(h.repo)).toBe(3)
      expect((await emptyTrash(h.worktrees)).outcomes.filter((o) => o.status === 'deleted')).toHaveLength(1)
      // The run was discarded, not merged, so its commit is on no other ref. The branch still points
      // at the recorded commit, so it goes; the commit itself is parked under refs/regatta/discarded.
      expect(regattaBranches(h.repo)).toEqual([])
      expect(worktreeCount(h.repo)).toBe(2)
    } finally {
      stuck.kill()
    }
  }, LONG)
})

describe('stopping and discarding while a run is live', () => {
  it('waits for the agent to wind down before removing anything, then moves what the stopped run left to the trash', async () => {
    let sawFolder: boolean | null = null
    const h = makeHarness({
      claude: {
        delayMs: 60000,
        stopMs: 400,
        onStopped: (cwd) => {
          sawFolder = existsSync(cwd)
          writeFileSync(join(cwd, 'LATE.txt'), 'written while stopping\n')
        }
      }
    })
    const saved = h.engine.save(makeFlow())
    const started = await h.engine.run(saved.id)
    await waitFor('the agent step to run', () => runOf(h, started.id).steps[0]?.status === 'running')
    const worktree = runOf(h, started.id).worktree!
    await h.engine.discard(started.id)
    // The folder was still there when the agent finished writing into it.
    expect(sawFolder).toBe(true)
    expect(runOf(h, started.id).status).toBe('stopped')
    expect(existsSync(worktree)).toBe(false)
    expect(regattaBranches(h.repo)).toEqual([started.branch])
    expect(h.stopped).toEqual(['claude'])
  }, LONG)

  it('preserves what a stopped run left inside the trash when the user wrote into its folder after it ended', async () => {
    const h = makeHarness({ claude: SCENARIOS['slow']! })
    const saved = h.engine.save(makeFlow())
    const started = await h.engine.run(saved.id)
    await waitFor('the agent step to run', () => runOf(h, started.id).steps[0]?.status === 'running')
    h.engine.stop(started.id)
    await waitFor('the run to stop', () => runOf(h, started.id).status === 'stopped')
    const worktree = runOf(h, started.id).worktree!
    writeFileSync(join(worktree, 'MINE.txt'), 'mine\n')
    await h.engine.discard(started.id)
    expect(existsSync(worktree)).toBe(false)
    const trashed = await listTrash(h.worktrees)
    expect(trashed).toHaveLength(1)
    expect(readFileSync(join(trashed[0]!.trashPath, 'MINE.txt'), 'utf8')).toBe('mine\n')
    expect(regattaBranches(h.repo)).toEqual([`regatta/flow-${started.id}`])
  }, LONG)

  it('stops a check of an isolated run with every program it started, and removes its temporary folder', async () => {
    const h = writerHarness()
    const saved = h.engine.save(makeFlow({ steps: [agentStep('s1'), checkStep('s2', 'echo $$ > shell.pid; sleep 300 & echo $! > child.pid; wait')] }))
    const started = await h.engine.run(saved.id)
    const folder = (): string => join(h.worktrees, `flow-${started.id}-check-2`)
    await waitFor('the check to start its program', () => existsSync(join(folder(), 'child.pid')) && readFileSync(join(folder(), 'child.pid'), 'utf8').trim() !== '')
    const shell = Number(readFileSync(join(folder(), 'shell.pid'), 'utf8').trim())
    const child = Number(readFileSync(join(folder(), 'child.pid'), 'utf8').trim())
    h.engine.stop(started.id)
    await waitFor('the run to stop', () => runOf(h, started.id).status === 'stopped')
    expect(alive(shell)).toBe(false)
    expect(alive(child)).toBe(false)
    expect(existsSync(folder())).toBe(false)
    expect(readdirSync(h.worktrees)).toEqual([`flow-${started.id}`])
    expect(worktreeCount(h.repo)).toBe(2)
    // What the agent wrote before the stop is committed on the run's branch; the run folder is clean.
    expect(sh(['status', '--porcelain'], runOf(h, started.id).worktree!).trim()).toBe('')
    await h.engine.discard(started.id)
    expect(regattaBranches(h.repo)).toEqual([`regatta/flow-${started.id}`])
  }, LONG)

  it('stops a check in a plain run with every program it started', async () => {
    const h = writerHarness()
    const saved = h.engine.save(makeFlow({ isolate: false, steps: [checkStep('s1', 'echo $$ > shell.pid; sleep 300 & echo $! > child.pid; wait')] }))
    const started = await h.engine.run(saved.id)
    await waitFor('the check to start its program', () => existsSync(join(h.repo, 'child.pid')) && readFileSync(join(h.repo, 'child.pid'), 'utf8').trim() !== '')
    const shell = Number(readFileSync(join(h.repo, 'shell.pid'), 'utf8').trim())
    const child = Number(readFileSync(join(h.repo, 'child.pid'), 'utf8').trim())
    expect(alive(child)).toBe(true)
    h.engine.stop(started.id)
    await waitFor('the run to stop', () => runOf(h, started.id).status === 'stopped')
    expect(alive(shell)).toBe(false)
    expect(alive(child)).toBe(false)
  }, LONG)

  it('ends the programs a passing check left running in the background', async () => {
    const h = writerHarness()
    const saved = h.engine.save(makeFlow({ isolate: false, steps: [checkStep('s1', 'sleep 300 & echo $! > bg.pid')] }))
    const started = await h.engine.run(saved.id)
    await waitFor('the run to finish', () => runOf(h, started.id).status === 'done')
    const pid = Number(readFileSync(join(h.repo, 'bg.pid'), 'utf8').trim())
    expect(alive(pid)).toBe(false)
  }, LONG)
})

describe('a run in the user folder', () => {
  it('never commits, branches or makes worktrees: only its programs are supervised', async () => {
    const h = writerHarness()
    const before = head(h.repo)
    const saved = h.engine.save(makeFlow({ isolate: false }))
    const started = await h.engine.run(saved.id)
    await waitFor('the run to finish', () => runOf(h, started.id).status === 'done')
    expect(head(h.repo)).toBe(before)
    expect(sh(['branch', '--list'], h.repo).trim()).toBe('* main')
    expect(existsSync(join(h.repo, '.git', 'worktrees'))).toBe(false)
    expect(readdirSync(h.worktrees)).toEqual([])
    // The agent wrote into the user's own folder, as a plain run always did.
    expect(readFileSync(join(h.repo, 'DONE.txt'), 'utf8')).toBe('done\n')
    expect(sh(['status', '--porcelain'], h.repo).trim()).toBe('?? DONE.txt')
    const run = runOf(h, started.id)
    expect(run.worktree).toBeNull()
    expect(run.branch).toBeNull()
    await expect(h.engine.merge(run.id)).rejects.toThrow('Only isolated runs can be merged.')
    await expect(h.engine.discard(run.id)).rejects.toThrow('That run has no worktree to discard.')
  }, LONG)

  it('fails the run and says so when the agent leaves programs that could not be stopped', async () => {
    const h = makeHarness({ claude: SCENARIOS['stuck']! })
    const saved = h.engine.save(makeFlow({ isolate: false, steps: [agentStep('s1'), checkStep('s2', 'true')] }))
    const started = await h.engine.run(saved.id)
    await waitFor('the run to fail', () => runOf(h, started.id).status === 'failed')
    const run = runOf(h, started.id)
    expect(run.steps.map((s) => s.status)).toEqual(['failed', 'skipped'])
    expect(run.steps[0]?.output).toContain('could not be stopped')
    expect(notesOf(h, started.id)).toContain('They may still change files in your folder')
  }, LONG)
})

describe('what a run owns survives a restart, and nothing else is touched', () => {
  it('merges and discards runs after the app restarted, from the proof saved with each run', async () => {
    const h = writerHarness()
    const first = await endedRun(h)
    const second = await endedRun(h)
    const fresh = new FlowEngine(h.deps)
    expect(fresh.runs().find((r) => r.id === first.id)?.worktree).toBe(first.worktree)
    const result = await fresh.merge(first.id)
    expect(result.summary).toContain('Removed 1 worktree and 0 branches.')
    expect(readFileSync(join(h.repo, 'DONE.txt'), 'utf8')).toBe('done\n')
    await fresh.discard(second.id)
    expect(existsSync(second.worktree!)).toBe(false)
    expect(regattaBranches(h.repo).sort()).toEqual([first.branch, second.branch].sort())
  }, LONG)

  it('will not merge or remove a run it has no proof for, and leaves its folder and branch alone', async () => {
    const h = writerHarness()
    const run = await endedRun(h)
    // A run file from a version that did not keep the proof.
    const file = join(h.dataDir, 'flow-runs', `${run.id}.json`)
    const saved = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    expect(saved['owned']).toBeTruthy()
    delete saved['owned']
    writeFileSync(file, JSON.stringify(saved))
    const fresh = new FlowEngine(h.deps)
    const before = head(h.repo)
    await expect(fresh.merge(run.id)).rejects.toThrow(/no record of the worktree this run made/)
    await expect(fresh.discard(run.id)).rejects.toThrow(/no record of the worktree this run made/)
    expect(head(h.repo)).toBe(before)
    expect(existsSync(run.worktree!)).toBe(true)
    expect(regattaBranches(h.repo)).toEqual([run.branch])
  }, LONG)

  it('loads a run that was live when the app quit as stopped and keeps what it owns', async () => {
    const h = makeHarness({ claude: SCENARIOS['slow']! })
    const saved = h.engine.save(makeFlow())
    const started = await h.engine.run(saved.id)
    await waitFor('the agent step to run', () => runOf(h, started.id).steps[0]?.status === 'running')
    const fresh = new FlowEngine(h.deps)
    const loaded = fresh.runs().find((r) => r.id === started.id)!
    expect(loaded.status).toBe('stopped')
    expect(loaded.worktree).toBe(started.worktree)
    // It is the quit run's own folder: movable to the trash.
    await fresh.discard(started.id)
    expect(existsSync(started.worktree!)).toBe(false)
    expect(regattaBranches(h.repo)).toEqual([started.branch])
  }, LONG)

  it('picks another run id when the first one clashes with an existing branch or folder, and never touches them', async () => {
    const ids = ['aaaa', 'aaaa', 'bbbb', 'cccc']
    const h = writerHarness({ newId: () => ids.shift() ?? 'zzzz' })
    // Someone else's branch and folder under the first name.
    sh(['branch', 'regatta/flow-aaaa', 'main'], h.repo)
    mkdirSync(join(h.worktrees, 'flow-aaaa'))
    writeFileSync(join(h.worktrees, 'flow-aaaa', 'MINE.txt'), 'mine\n')
    const run = await endedRun(h)
    expect(run.id).toBe('bbbb')
    await h.engine.merge(run.id)
    expect(readFileSync(join(h.worktrees, 'flow-aaaa', 'MINE.txt'), 'utf8')).toBe('mine\n')
    expect(regattaBranches(h.repo).sort()).toEqual(['regatta/flow-aaaa', run.branch!].sort())
  }, LONG)

  it('does not take an existing empty folder that has the name of the run', async () => {
    const h = writerHarness({ newId: () => 'dddd' })
    mkdirSync(join(h.worktrees, 'flow-dddd'))
    const saved = h.engine.save(makeFlow())
    await expect(h.engine.run(saved.id)).rejects.toThrow('Could not find a free name for this run. Try again.')
    expect(readdirSync(join(h.worktrees, 'flow-dddd'))).toEqual([])
    expect(worktreeCount(h.repo)).toBe(1)
    expect(regattaBranches(h.repo)).toEqual([])
  }, LONG)
})

describe('the folder of a run is not always the one it made', () => {
  it('keeps the run folder on the run when another worktree sits there, and looks at it again at the next discard', async () => {
    const h = writerHarness()
    const run = await endedRun(h)
    const work = sh(['rev-parse', run.branch!], h.repo).trim()
    sh(['worktree', 'remove', '--force', run.worktree!], h.repo)
    sh(['worktree', 'add', '-b', 'users-branch', run.worktree!, 'main'], h.repo)
    writeFileSync(join(run.worktree!, 'MINE.txt'), 'mine\n')

    await h.engine.discard(run.id)
    // Left alone, and still the run's to look at: the reason says why.
    expect(readFileSync(join(run.worktree!, 'MINE.txt'), 'utf8')).toBe('mine\n')
    expect(runOf(h, run.id).worktree).toBe(run.worktree)
    expect(notesOf(h, run.id)).toContain('is not the worktree Regatta made any more')
    expect(h.engine.busyPaths()).toContain(run.worktree)
    // The run's branch is judged on its own: its commit is parked before it goes.
    expect(runOf(h, run.id).branch).toBeNull()
    expect(sh(['rev-parse', `refs/regatta/discarded/flow-${run.id}^1`], h.repo).trim()).toBe(work)

    // The user's worktree goes: the next discard finds nothing at the path, lets go, and the reason is gone.
    sh(['worktree', 'remove', '--force', run.worktree!], h.repo)
    await h.engine.discard(run.id)
    expect(runOf(h, run.id).worktree).toBeNull()
    expect(notesOf(h, run.id)).not.toContain('is not the worktree Regatta made any more')
    expect(h.engine.busyPaths()).toEqual([])
  }, LONG)

  it('still knows its folder when the identity it recorded is in the older form from before a reboot', async () => {
    const h = writerHarness()
    const run = await endedRun(h)
    const file = join(h.dataDir, 'flow-runs', `${run.id}.json`)
    const saved = JSON.parse(readFileSync(file, 'utf8')) as { owned: { identity: string } }
    const form = saved.owned.identity.match(/^(.*)\|i(\d+)\|(.+)$/)
    expect(form).not.toBeNull()
    // The same folder, recorded as earlier versions did: with a device number the volume does not have now.
    saved.owned.identity = `${form![1]}|12345:${form![2]}|${form![3]}`
    writeFileSync(file, JSON.stringify(saved))
    const fresh = new FlowEngine(h.deps)
    await fresh.discard(run.id)
    expect(existsSync(run.worktree!)).toBe(false)
    expect(regattaBranches(h.repo)).toEqual([run.branch])
  }, LONG)

  it('will not run an agent in a folder that is not the worktree the run made', async () => {
    const h = writerHarness()
    const saved = h.engine.save(makeFlow({ steps: [agentStep('s1'), approvalStep('s2'), agentStep('s3')] }))
    const started = await h.engine.run(saved.id)
    await waitFor('the run to wait', () => runOf(h, started.id).status === 'waiting')
    const run = runOf(h, started.id)
    // While it waits, the folder is replaced by one of the user's own at the same path.
    sh(['worktree', 'remove', '--force', run.worktree!], h.repo)
    sh(['worktree', 'add', '-b', 'users-branch', run.worktree!, 'main'], h.repo)
    writeFileSync(join(run.worktree!, 'MINE.txt'), 'mine\n')
    const theirs = sh(['rev-parse', 'users-branch'], h.repo).trim()

    h.engine.approve(started.id)
    await waitFor('the run to fail', () => runOf(h, started.id).status === 'failed')
    const after = runOf(h, started.id)
    expect(after.steps.map((s) => s.status)).toEqual(['done', 'done', 'failed'])
    expect(after.steps[2]?.output).toContain('is not the worktree Regatta made any more')
    // The second agent never started, and nothing was written to or committed in the user's folder.
    expect(h.cwds).toHaveLength(1)
    expect(existsSync(join(run.worktree!, 'DONE.txt'))).toBe(false)
    expect(readFileSync(join(run.worktree!, 'MINE.txt'), 'utf8')).toBe('mine\n')
    expect(sh(['rev-parse', 'users-branch'], h.repo).trim()).toBe(theirs)
    expect(sh(['status', '--porcelain'], run.worktree!).trim()).toBe('?? MINE.txt')
  }, LONG)
})

describe('a folder with a git operation half done in it', () => {
  it('will not commit into it: the step fails, nothing is committed, and a discard moves the folder to the trash', async () => {
    const half = (cwd: string): void => {
      writeDone(cwd)
      const gitDir = sh(['rev-parse', '--absolute-git-dir'], cwd).trim()
      writeFileSync(join(gitDir, 'MERGE_HEAD'), `${sh(['rev-parse', 'HEAD'], cwd).trim()}\n`)
    }
    const h = makeHarness({ claude: { delayMs: 40, write: half } })
    const base = head(h.repo)
    const run = await endedRun(h, {}, 'failed')
    expect(run.steps.map((s) => s.status)).toEqual(['done', 'failed'])
    expect(run.steps[1]?.output).toBe("A merge is in progress in the run's folder, so its work was not committed.")
    expect(sh(['rev-parse', run.branch!], h.repo).trim()).toBe(base)
    expect(notesOf(h, run.id)).toContain('A merge is in progress')
    expect(sh(['status', '--porcelain'], run.worktree!)).toContain('?? DONE.txt')
    await h.engine.discard(run.id)
    expect(existsSync(run.worktree!)).toBe(false)
    const trashed = await listTrash(h.worktrees)
    expect(trashed).toHaveLength(1)
    expect(readFileSync(join(trashed[0]!.trashPath, 'DONE.txt'), 'utf8')).toBe('done\n')
    expect(regattaBranches(h.repo)).toEqual([run.branch])
  }, LONG)
})

describe('what an agent said reaches the next step as it was said', () => {
  it('passes the output of a step into the next prompt without reading $ patterns in it', async () => {
    const h = makeHarness({ claude: { delayMs: 20, activity: "it's $' and $& and $` and $$ and $1 done" } })
    const saved = h.engine.save(makeFlow({ isolate: false, brief: 'cost $& total', steps: [agentStep('s1', 'Plan {{brief}}'), agentStep('s2', 'Previous said: {{previous}}')] }))
    const started = await h.engine.run(saved.id)
    await waitFor('the run to finish', () => runOf(h, started.id).status === 'done')
    expect(h.prompts).toEqual(['Plan cost $& total', "Previous said: it's $' and $& and $` and $$ and $1 done"])
  }, LONG)
})

describe('dependencies are copied into a worktree, never linked', () => {
  // Only tests that need a successful copy require APFS clonefile on macOS.
  // Linux filesystems may not support reflinks. Still test removal, reinstall and refusal there.
  const offMac = process.platform !== 'darwin'

  /** A project with a package.json, a lockfile that needs no download, and a node_modules worth protecting. Returns its fingerprint. */
  function withModules(h: Harness): string {
    commit(
      h.repo,
      {
        'package.json': '{"name":"probe","version":"1.0.0","private":true}\n',
        'package-lock.json': '{"name":"probe","version":"1.0.0","lockfileVersion":3,"requires":true,"packages":{"":{"name":"probe","version":"1.0.0"}}}\n'
      },
      'add package files'
    )
    const modules = join(h.repo, 'node_modules')
    mkdirSync(join(modules, 'dep', 'lib'), { recursive: true })
    mkdirSync(join(modules, '.bin'))
    writeFileSync(join(modules, 'dep', 'index.js'), 'module.exports = "dep"\n')
    writeFileSync(join(modules, 'dep', 'lib', 'a.js'), 'exports.a = 1\n')
    writeFileSync(join(modules, '.bin', 'tool'), '#!/bin/sh\necho tool\n', { mode: 0o755 })
    symlinkSync('index.js', join(modules, 'dep', 'link.js'))
    return digest(modules)
  }

  /** What a careless script does to node_modules, each with a test that it really happened in the folder it ran in. */
  function harms(): { name: string; command: string; proof: string; needsCopy?: boolean }[] {
    // npm runs with a home of its own, so it reads and writes nothing of the real one.
    const home = temp('regatta-flow-home-')
    return [
      { name: 'rm -rf node_modules', command: 'rm -rf node_modules', proof: 'test ! -e node_modules' },
      {
        name: 'npm ci',
        command: `HOME='${home}' npm_config_cache='${home}/cache' npm ci --offline --no-audit --no-fund --ignore-scripts`,
        proof: 'test ! -e node_modules/dep'
      },
      {
        name: 'a write through node_modules',
        needsCopy: true,
        command: 'echo changed > node_modules/dep/index.js && rm -rf node_modules/dep/lib && rm node_modules/.bin/tool',
        proof: 'test ! -e node_modules/dep/lib'
      }
    ]
  }

  for (const harm of harms()) {
    it.skipIf(offMac && harm.needsCopy === true)(`a check that runs ${harm.name} leaves the project's own node_modules as it was`, async () => {
      const h = writerHarness()
      const before = withModules(h)
      const run = await endedRun(h, { steps: [agentStep('s1'), checkStep('s2', `${harm.command} && ${harm.proof}`)] })
      // The check did what it did, in its own copy.
      expect(run.steps[1]?.status).toBe('done')
      expect(lstatSync(join(h.repo, 'node_modules')).isSymbolicLink()).toBe(false)
      expect(digest(join(h.repo, 'node_modules'))).toBe(before)
    }, LONG)

    it.skipIf(offMac && harm.needsCopy === true)(`an agent that runs ${harm.name} in an isolated run leaves the project's own node_modules as it was`, async () => {
      const proofs: (number | null)[] = []
      const careless = (cwd: string): void => {
        execFileSync('/bin/sh', ['-c', harm.command], { cwd, stdio: 'ignore' })
        proofs.push(spawnSync('/bin/sh', ['-c', harm.proof], { cwd }).status)
      }
      const h = makeHarness({ claude: { delayMs: 40, write: careless } })
      const before = withModules(h)
      const run = await endedRun(h, { steps: [agentStep('s1')] })
      // It did what it did, in the run's own copy.
      expect(proofs).toEqual([0])
      expect(digest(join(h.repo, 'node_modules'))).toBe(before)

      // npm ci empties the folder it keeps (it does not make a new one), so the copy is still the copy
      // and the worktree can still be moved to the trash; so can one whose copy was deleted outright.
      await h.engine.discard(run.id)
      expect(existsSync(run.worktree!)).toBe(false)
      expect(digest(join(h.repo, 'node_modules'))).toBe(before)
    }, LONG)
  }

  it.skipIf(offMac)('moves a run worktree that holds only its own copy of the dependencies to the trash, on merge and on discard', async () => {
    for (const how of ['merge', 'discard'] as const) {
      const h = writerHarness()
      const before = withModules(h)
      const run = await endedRun(h)
      expect(lstatSync(join(run.worktree!, 'node_modules')).isDirectory()).toBe(true)
      // Whatever happens inside the copy is the worktree's own business.
      writeFileSync(join(run.worktree!, 'node_modules', 'dep', 'index.js'), 'module.exports = "changed in the copy"\n')
      if (how === 'merge') {
        const result = await h.engine.merge(run.id)
        expect(result.summary).toContain('Removed 1 worktree and 0 branches.')
      } else {
        await h.engine.discard(run.id)
      }
      expect(existsSync(run.worktree!)).toBe(false)
      expect(readdirSync(h.worktrees)).toEqual(['.regatta-trash'])
      expect((await emptyTrash(h.worktrees)).outcomes.filter((o) => o.status === 'deleted')).toHaveLength(1)
      // Merged or discarded, the branch still pointed at the recorded commit, so Empty trash
      // deletes it; a discarded run's work stays reachable from the parked keep commit.
      expect(regattaBranches(h.repo)).toEqual([])
      expect(readdirSync(join(h.worktrees, '.regatta-trash'))).toEqual([])
      expect(digest(join(h.repo, 'node_modules'))).toBe(before)
    }
  }, LONG)

  it.skipIf(offMac)('does not commit the copy when the repository does not ignore node_modules, and still moves the worktree to the trash', async () => {
    const h = writerHarness()
    // The repository stops ignoring it: git would add the whole copy with everything else.
    commit(h.repo, { '.gitignore': 'local/\n' }, 'stop ignoring node_modules')
    const before = withModules(h)
    const run = await endedRun(h)
    const tip = sh(['rev-parse', run.branch!], h.repo).trim()
    expect(sh(['ls-tree', '-r', '--name-only', tip], h.repo).split('\n').filter((name) => name.startsWith('node_modules'))).toEqual([])
    expect(readFileSync(join(run.worktree!, 'node_modules', 'dep', 'index.js'), 'utf8')).toBe('module.exports = "dep"\n')
    const result = await h.engine.merge(run.id)
    expect(result.summary).toContain('Removed 1 worktree and 0 branches.')
    expect(existsSync(run.worktree!)).toBe(false)
    expect(digest(join(h.repo, 'node_modules'))).toBe(before)
  }, LONG)

  it.skipIf(offMac)('preserves a run worktree whose node_modules was replaced inside the trash', async () => {
    const h = writerHarness()
    withModules(h)
    const run = await endedRun(h)
    // Someone replaces the copy with a folder of their own (npm ci does just that).
    rmSync(join(run.worktree!, 'node_modules'), { recursive: true })
    mkdirSync(join(run.worktree!, 'node_modules', 'theirs'), { recursive: true })
    writeFileSync(join(run.worktree!, 'node_modules', 'theirs', 'index.js'), 'mine\n')
    await h.engine.discard(run.id)
    expect(existsSync(run.worktree!)).toBe(false)
    const trashed = await listTrash(h.worktrees)
    expect(trashed).toHaveLength(1)
    expect(notesOf(h, run.id)).toContain("Moved its worktree to Regatta's trash")
    expect(readFileSync(join(trashed[0]!.trashPath, 'node_modules', 'theirs', 'index.js'), 'utf8')).toBe('mine\n')
  }, LONG)

  it('says so in the notes, and goes on without, when the dependencies cannot be copied', async () => {
    const h = writerHarness()
    // A node_modules that is itself a link: a copy of it would still lead out of the worktree.
    const elsewhere = temp('regatta-flow-modules-')
    writeFileSync(join(elsewhere, 'marker.txt'), 'x\n')
    symlinkSync(elsewhere, join(h.repo, 'node_modules'), 'dir')
    const run = await endedRun(h)
    expect(existsSync(join(run.worktree!, 'node_modules'))).toBe(false)
    expect(notesOf(h, run.id)).toContain('Dependencies were not copied into the worktree; run your install command there.')
    expect(readFileSync(join(elsewhere, 'marker.txt'), 'utf8')).toBe('x\n')
    await h.engine.discard(run.id)
    expect(existsSync(run.worktree!)).toBe(false)
  }, LONG)

  it.skipIf(offMac)('puts the copy where Node finds it from a project folder below the top: at the top of the worktree', async () => {
    const h = makeHarness({ claude: SCENARIOS['writer']! })
    commit(h.repo, { 'pkg/package.json': '{"name":"pkg","version":"1.0.0","private":true,"scripts":{"test":"mytool"}}\n' }, 'add pkg')
    mkdirSync(join(h.repo, 'pkg', 'node_modules', 'fake-dep'), { recursive: true })
    mkdirSync(join(h.repo, 'pkg', 'node_modules', '.bin'))
    writeFileSync(join(h.repo, 'pkg', 'node_modules', 'fake-dep', 'index.js'), 'module.exports = "from the copy"\n')
    writeFileSync(join(h.repo, 'pkg', 'node_modules', '.bin', 'mytool'), '#!/bin/sh\necho "tool ran from the copy"\n', { mode: 0o755 })
    const before = digest(join(h.repo, 'pkg', 'node_modules'))
    const inner = new FlowEngine({ ...h.deps, root: () => join(h.repo, 'pkg') })
    const resolves = `'${process.execPath}' -e "console.log(require('fake-dep'))"`
    const home = temp('regatta-flow-home-')
    const npmTest = `HOME='${home}' npm_config_cache='${home}/cache' npm test --offline --no-audit --no-fund`
    const saved = inner.save(makeFlow({ steps: [agentStep('s1'), checkStep('s2', resolves), checkStep('s3', npmTest)] }))
    const started = await inner.run(saved.id)
    await waitFor('the run to finish', () => inner.runs().find((r) => r.id === started.id)?.status === 'done')
    const run = inner.runs().find((r) => r.id === started.id)!
    // The check ran in pkg and found the dependency by walking up to the copy at the top, and npm test its tool.
    expect(run.steps[1]?.output).toBe('from the copy')
    expect(run.steps[2]?.status).toBe('done')
    expect(run.steps[2]?.output).toContain('tool ran from the copy')
    expect(existsSync(join(run.worktree!, 'node_modules', 'fake-dep'))).toBe(true)
    expect(existsSync(join(run.worktree!, 'pkg', 'node_modules'))).toBe(false)
    // Where the shared exemption looks, so the worktree can still be removed.
    await inner.discard(run.id)
    expect(existsSync(run.worktree!)).toBe(false)
    expect(digest(join(h.repo, 'pkg', 'node_modules'))).toBe(before)
  }, LONG)
})

describe('the app quits', () => {
  it('starts nothing new: no step, no check folder, no check process, no commit, and what is saved stays as it was', async () => {
    const h = makeHarness({ claude: { delayMs: 400, write: writeDone } })
    const base = head(h.repo)
    const saved = h.engine.save(makeFlow({ steps: [agentStep('s1'), checkStep('s2', 'echo started > started.txt'), agentStep('s3')] }))
    const started = await h.engine.run(saved.id)
    await waitFor('the agent step to run', () => runOf(h, started.id).steps[0]?.status === 'running')
    const run = runOf(h, started.id)
    const file = join(h.dataDir, 'flow-runs', `${started.id}.json`)
    const savedBefore = readFileSync(file, 'utf8')
    const emittedBefore = h.emitted.length

    // Synchronous, and again changes nothing.
    expect(h.engine.quit()).toBeUndefined()
    expect(h.engine.quit()).toBeUndefined()

    // The agent ends as the quit stops it would; the engine has every reason to go on, and does not.
    await waitFor('the agent to finish', () => existsSync(join(run.worktree!, 'DONE.txt')))
    await new Promise((resolve) => setTimeout(resolve, 600))
    expect(h.cwds).toHaveLength(1)
    expect(readdirSync(h.worktrees)).toEqual([`flow-${started.id}`])
    expect(existsSync(join(run.worktree!, 'started.txt'))).toBe(false)
    expect(sh(['rev-parse', run.branch!], h.repo).trim()).toBe(base)
    expect(sh(['status', '--porcelain'], run.worktree!)).toContain('?? DONE.txt')
    // What is saved, and what the window was told, stays as it was.
    expect(readFileSync(file, 'utf8')).toBe(savedBefore)
    expect(h.emitted).toHaveLength(emittedBefore)
    expect(runOf(h, started.id).status).toBe('running')

    // The next start loads it as stopped, like any run a quit interrupted.
    const fresh = new FlowEngine(h.deps)
    expect(fresh.runs().find((r) => r.id === started.id)?.status).toBe('stopped')
  }, LONG)

  it('makes no end-of-run commit, so the work stays uncommitted for the next start to find', async () => {
    const h = makeHarness({ claude: { delayMs: 300, write: writeDone } })
    const base = head(h.repo)
    const saved = h.engine.save(makeFlow({ steps: [agentStep('s1')] }))
    const started = await h.engine.run(saved.id)
    await waitFor('the agent step to run', () => runOf(h, started.id).steps[0]?.status === 'running')
    const run = runOf(h, started.id)
    h.engine.quit()
    await waitFor('the agent to finish', () => existsSync(join(run.worktree!, 'DONE.txt')))
    await new Promise((resolve) => setTimeout(resolve, 600))
    expect(sh(['rev-parse', run.branch!], h.repo).trim()).toBe(base)
    expect(sh(['status', '--porcelain'], run.worktree!)).toContain('?? DONE.txt')
    expect(runOf(h, started.id).status).toBe('running')
  }, LONG)

  it('starts no check process in a plain run', async () => {
    const h = makeHarness({ claude: { delayMs: 300 } })
    const saved = h.engine.save(makeFlow({ isolate: false, steps: [agentStep('s1'), checkStep('s2', 'echo started > started.txt')] }))
    const started = await h.engine.run(saved.id)
    await waitFor('the agent step to run', () => runOf(h, started.id).steps[0]?.status === 'running')
    h.engine.quit()
    await new Promise((resolve) => setTimeout(resolve, 900))
    expect(existsSync(join(h.repo, 'started.txt'))).toBe(false)
    expect(runOf(h, started.id).steps.map((step) => step.status)).toEqual(['running', 'pending'])
  }, LONG)

  it('makes no check folder for a step that was waiting for the repository when the quit came', async () => {
    const h = makeHarness({ claude: { delayMs: 300, write: writeDone } })
    const base = head(h.repo)
    const saved = h.engine.save(makeFlow())
    const started = await h.engine.run(saved.id)
    await waitFor('the agent step to run', () => runOf(h, started.id).steps[0]?.status === 'running')
    const run = runOf(h, started.id)
    // The repository is busy with something else when the agent ends.
    let open!: () => void
    const gate = new Promise<void>((resolve) => {
      open = resolve
    })
    const busy = withRepoLock(h.repo, () => gate)
    // The step committed the work and now waits to make its check folder.
    await waitFor('the work to be committed', () => sh(['rev-parse', run.branch!], h.repo).trim() !== base)
    h.engine.quit()
    open()
    await busy
    await new Promise((resolve) => setTimeout(resolve, 600))
    expect(readdirSync(h.worktrees)).toEqual([`flow-${started.id}`])
    expect(worktreeCount(h.repo)).toBe(2)
    expect(h.engine.busyPaths()).toEqual([run.worktree])
  }, LONG)

  it('refuses new runs, merges and discards, but lets a merge that is under way finish and be saved', async () => {
    const h = writerHarness()
    const first = await endedRun(h)
    const second = await endedRun(h)
    const merging = h.engine.merge(first.id)
    h.engine.quit()
    const refusal = 'Regatta is quitting, so nothing new was started.'
    await expect(h.engine.merge(second.id)).rejects.toThrow(refusal)
    await expect(h.engine.discard(second.id)).rejects.toThrow(refusal)
    const flow = h.engine.save(makeFlow())
    await expect(h.engine.run(flow.id)).rejects.toThrow(refusal)
    // A plain run too: it needs no worktree, so nothing else would have stopped it.
    const plain = h.engine.save(makeFlow({ isolate: false, steps: [] }))
    const known = h.engine.runs().length
    await expect(h.engine.run(plain.id)).rejects.toThrow(refusal)
    expect(h.engine.runs()).toHaveLength(known)
    intact(h, second)

    const result = await merging
    expect(result.merged).toBe(true)
    const file = JSON.parse(readFileSync(join(h.dataDir, 'flow-runs', `${first.id}.json`), 'utf8')) as { mergeSummary: string }
    expect(file.mergeSummary).toBe(result.summary)
  }, LONG)

  it('still saves a hold: a folder whose programs could not be stopped is not forgotten because the app was quitting', async () => {
    const h = makeHarness({ claude: SCENARIOS['stuckSlow']! })
    const saved = h.engine.save(makeFlow({ steps: [agentStep('s1')] }))
    const started = await h.engine.run(saved.id)
    await waitFor('the agent step to run', () => runOf(h, started.id).steps[0]?.status === 'running')
    const run = runOf(h, started.id)
    h.engine.quit()
    // The quit stops the agent; some of its programs cannot be stopped.
    h.engine.stop(started.id)
    await waitFor('the hold to be saved', () => {
      const file = JSON.parse(readFileSync(join(h.dataDir, 'flow-runs', `${started.id}.json`), 'utf8')) as { held?: Record<string, string> }
      return Object.keys(file.held ?? {}).length === 1
    })
    const fresh = new FlowEngine(h.deps)
    expect(fresh.busyPaths()).toEqual([run.worktree])
    expect(fresh.runs().find((r) => r.id === started.id)?.status).toBe('stopped')
  }, LONG)
})
