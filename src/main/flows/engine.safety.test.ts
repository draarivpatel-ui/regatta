// The flow engine's safety (docs/design/safety.md) against real
// repositories and real processes: merging into the user's branch, removing a run's worktree,
// deleting its branch, process groups, and checks in a temporary worktree. A fake agent writes the
// files; git, the shell and the programs left running are real.
// The other half is in engine.safety.more.test.ts, so that CI can run both halves at the same time.

import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Flow, FlowRun } from '../../shared/flows'
import type { AgentKind } from '../../shared/types'
import { FlowEngine } from './engine'
import { emptyConfirmedTrash as emptyTrash } from '../../../test/confirm-trash'
import { listTrash } from '../heats/git-ops'
import { agentStep, approvalStep, checkStep, commit, detectedAgents, endedRun, head, hook, IDENTITY, intact, keepHolds, LONG, makeFlow, makeHarness, notesOf, parkedRefs, REFUSAL, regattaBranches, runOf, SCENARIOS, sh, stuckCheck, temp, untouched, waitFor, worktreeCount, writeDone, writerHarness } from './engine.safety.harness'
import type { Harness, Scenario } from './engine.safety.harness'

describe('merging', () => {
  it('fast-forwards when the branch has not moved, and moves the worktree to the trash', async () => {
    const h = writerHarness()
    const run = await endedRun(h)
    const tip = sh(['rev-parse', run.branch!], h.repo).trim()
    const result = await h.engine.merge(run.id)
    expect(result.merged).toBe(true)
    expect(result.summary).toMatch(/^Fast-forwarded main by 1 commit \(\+1 -0 in 1 file\)\. Removed 1 worktree and 0 branches\. Kept: Moved its worktree to Regatta's trash/)
    expect(head(h.repo)).toBe(tip)
    expect(readFileSync(join(h.repo, 'DONE.txt'), 'utf8')).toBe('done\n')
    expect(sh(['reflog', '-1', '--format=%gs'], h.repo).trim()).toMatch(/^merge [0-9a-f]+: Fast-forward$/)
    expect(readdirSync(h.worktrees)).toEqual(['.regatta-trash'])
    expect(worktreeCount(h.repo)).toBe(2)
    expect(regattaBranches(h.repo)).toEqual([run.branch])
    // Nothing is asked about who else holds the work: it is kept anyway, for the branch and for the folder.
    expect(keepHolds(h.repo, tip)).toBe(true)
    const saved = JSON.parse(readFileSync(join(h.dataDir, 'flow-runs', `${run.id}.json`), 'utf8')) as Record<string, unknown>
    expect(saved['worktree']).toBeNull()
    expect(saved['branch']).toBeNull()
    expect(saved['owned']).toBeUndefined()
    expect((await emptyTrash(h.worktrees)).outcomes.filter((o) => o.status === 'deleted')).toHaveLength(1)
    expect(worktreeCount(h.repo)).toBe(1)
    expect(regattaBranches(h.repo)).toEqual([])
  }, LONG)

  it('builds a merge commit away from the folder when the branch has moved on, then only fast-forwards to it', async () => {
    const h = writerHarness()
    const run = await endedRun(h)
    const tip = sh(['rev-parse', run.branch!], h.repo).trim()
    const ahead = commit(h.repo, { 'LATER.txt': 'later\n' })
    const result = await h.engine.merge(run.id)
    expect(result.summary).toMatch(/^Merged into main with 1 commit \(\+1 -0 in 1 file\)\. Removed 1 worktree and 0 branches\. Kept: Moved its worktree to Regatta's trash/)
    const parents = sh(['rev-list', '--parents', '-n', '1', 'HEAD'], h.repo).trim().split(' ')
    expect(parents.slice(1)).toEqual([ahead, tip])
    expect(sh(['log', '-1', '--format=%s'], h.repo).trim()).toBe(`Merge flow ${run.id}`)
    expect(readFileSync(join(h.repo, 'LATER.txt'), 'utf8')).toBe('later\n')
    expect(readFileSync(join(h.repo, 'DONE.txt'), 'utf8')).toBe('done\n')
    // The folder never ran a three-way merge: its history shows only a fast-forward to the finished commit.
    const reflog = sh(['reflog', '--format=%gs'], h.repo)
    expect(reflog).not.toMatch(/Merge made by/)
    expect(sh(['reflog', '-1', '--format=%gs'], h.repo).trim()).toMatch(/^merge [0-9a-f]+: Fast-forward$/)
    expect(sh(['status', '--porcelain'], h.repo).trim()).toBe('')
    expect(readdirSync(h.worktrees)).toEqual(['.regatta-trash'])
    expect(worktreeCount(h.repo)).toBe(2)
  }, LONG)

  it('merges into the branch that was checked out when the merge was asked for', async () => {
    const h = writerHarness()
    const run = await endedRun(h)
    const main = head(h.repo)
    sh(['checkout', '-q', '-b', 'topic'], h.repo)
    await h.engine.merge(run.id)
    expect(sh(['rev-parse', 'topic'], h.repo).trim()).toBe(sh(['rev-parse', 'HEAD'], h.repo).trim())
    expect(sh(['rev-parse', 'main'], h.repo).trim()).toBe(main)
    expect(readFileSync(join(h.repo, 'DONE.txt'), 'utf8')).toBe('done\n')
  }, LONG)

  it('refuses while tracked files have changes, keeps the run, and goes through once they are put back', async () => {
    const h = writerHarness()
    const run = await endedRun(h)
    const before = head(h.repo)
    writeFileSync(join(h.repo, 'README.md'), '# edited\n')
    await expect(h.engine.merge(run.id)).rejects.toThrow('Commit or stash your changes first. Merging needs a clean folder.')
    expect(head(h.repo)).toBe(before)
    expect(existsSync(join(h.repo, 'DONE.txt'))).toBe(false)
    expect(existsSync(join(h.repo, '.git', 'MERGE_HEAD'))).toBe(false)
    expect(readFileSync(join(h.repo, 'README.md'), 'utf8')).toBe('# edited\n')
    intact(h, run)
    expect(runOf(h, run.id).mergeSummary).toBeNull()

    writeFileSync(join(h.repo, 'README.md'), '# project\n')
    expect((await h.engine.merge(run.id)).merged).toBe(true)
    expect(existsSync(run.worktree!)).toBe(false)
  }, LONG)

  it('refuses a detached HEAD, a merge the user has under way, and a folder it cannot read, and keeps the run', async () => {
    const h = writerHarness()
    const run = await endedRun(h)

    sh(['checkout', '-q', '--detach'], h.repo)
    const detached = head(h.repo)
    await expect(h.engine.merge(run.id)).rejects.toThrow('Check out a branch before merging.')
    expect(head(h.repo)).toBe(detached)
    intact(h, run)
    sh(['checkout', '-q', 'main'], h.repo)

    // The user's own merge, conflicted and waiting for them.
    sh(['checkout', '-q', '-b', 'topic'], h.repo)
    commit(h.repo, { 'README.md': 'topic\n' })
    sh(['checkout', '-q', 'main'], h.repo)
    commit(h.repo, { 'README.md': 'main\n' })
    expect(() => sh([...IDENTITY, 'merge', 'topic'], h.repo)).toThrow()
    const status = sh(['status', '--porcelain'], h.repo)
    const marker = readFileSync(join(h.repo, '.git', 'MERGE_HEAD'), 'utf8')
    await expect(h.engine.merge(run.id)).rejects.toThrow(/merge is already in progress/)
    expect(readFileSync(join(h.repo, '.git', 'MERGE_HEAD'), 'utf8')).toBe(marker)
    expect(sh(['status', '--porcelain'], h.repo)).toBe(status)
    intact(h, run)
    sh(['merge', '--abort'], h.repo)

    // Git cannot say whether the folder is clean.
    writeFileSync(join(h.repo, '.git', 'index'), 'this is not an index')
    await expect(h.engine.merge(run.id)).rejects.toThrow(/Could not tell whether your folder has uncommitted changes/)
    intact(h, run)
  }, LONG)

  it('moves a conflict into a scratch worktree: the folder never has a merge to abort, and nothing is left behind', async () => {
    const h = makeHarness({ claude: SCENARIOS['editor']! })
    const run = await endedRun(h)
    appendFileSync(join(h.repo, 'src', 'app.js'), '// made in the folder\n')
    sh([...IDENTITY, 'commit', '-am', 'conflicting work'], h.repo)
    const before = head(h.repo)
    await expect(h.engine.merge(run.id)).rejects.toThrow(/conflicts with work in main/)
    untouched(h, before)
    expect(readFileSync(join(h.repo, 'src', 'app.js'), 'utf8')).not.toContain('changed by the agent')
    // Only the run's own worktree is registered and only it is in the worktrees folder.
    expect(worktreeCount(h.repo)).toBe(2)
    expect(readdirSync(h.worktrees)).toEqual([`flow-${run.id}`])
    intact(h, run)
    expect(runOf(h, run.id).mergeSummary).toBeNull()

    // The user takes their commit back out (with a commit of its own); the same run then merges.
    sh([...IDENTITY, 'revert', '--no-edit', 'HEAD'], h.repo)
    expect((await h.engine.merge(run.id)).merged).toBe(true)
    expect(readFileSync(join(h.repo, 'src', 'app.js'), 'utf8')).toContain('changed by the agent')
  }, LONG)

  // A file in the folder that the merge would write over keeps its bytes, in both ways the merge can be made.
  for (const mode of ['fast-forward', 'merge commit'] as const) {
    for (const kind of ['ignored', 'untracked'] as const) {
      it(`refuses to overwrite an ${kind} file where the change would write (${mode})`, async () => {
        const h = writerHarness()
        const run = await endedRun(h)
        if (mode === 'merge commit') commit(h.repo, { 'LATER.txt': 'later\n' })
        // The user's own ignore rule, kept out of the repository's tracked files in .git/info/exclude.
        if (kind === 'ignored') appendFileSync(join(h.repo, '.git', 'info', 'exclude'), 'DONE.txt\n')
        writeFileSync(join(h.repo, 'DONE.txt'), 'precious\n')
        const before = head(h.repo)
        await expect(h.engine.merge(run.id)).rejects.toThrow(/DONE\.txt/)
        expect(readFileSync(join(h.repo, 'DONE.txt'), 'utf8')).toBe('precious\n')
        expect(head(h.repo)).toBe(before)
        expect(existsSync(join(h.repo, '.git', 'MERGE_HEAD'))).toBe(false)
        expect(worktreeCount(h.repo)).toBe(2)
        intact(h, run)

        // Once the user moves their file away, the same run merges.
        unlinkSync(join(h.repo, 'DONE.txt'))
        expect((await h.engine.merge(run.id)).merged).toBe(true)
        expect(readFileSync(join(h.repo, 'DONE.txt'), 'utf8')).toBe('done\n')
      }, LONG)
    }
  }

  it('works for a project opened at a folder inside the repository, guarding ignored files by their place in the whole repository', async () => {
    // The agent works in the matching folder of the worktree (src), so what it writes lands in src.
    const theirs = (cwd: string): void => {
      writeDone(cwd)
      writeFileSync(join(cwd, 'cache.json'), '{"theirs":true}\n')
    }
    const h = makeHarness({ claude: { delayMs: 40, write: theirs } })
    const inner = new FlowEngine({ ...h.deps, root: () => join(h.repo, 'src') })
    const saved = inner.save(makeFlow())
    const started = await inner.run(saved.id)
    await waitFor('the run to finish', () => inner.runs().find((r) => r.id === started.id)?.status === 'done')
    appendFileSync(join(h.repo, '.git', 'info', 'exclude'), 'src/cache.json\n')
    writeFileSync(join(h.repo, 'src', 'cache.json'), '{"mine":true}\n')
    const before = head(h.repo)
    await expect(inner.merge(started.id)).rejects.toThrow(/src\/cache\.json/)
    expect(readFileSync(join(h.repo, 'src', 'cache.json'), 'utf8')).toBe('{"mine":true}\n')
    expect(head(h.repo)).toBe(before)

    unlinkSync(join(h.repo, 'src', 'cache.json'))
    expect((await inner.merge(started.id)).merged).toBe(true)
    expect(readFileSync(join(h.repo, 'src', 'cache.json'), 'utf8')).toBe('{"theirs":true}\n')
    expect(regattaBranches(h.repo)).toEqual([started.branch])
  }, LONG)

  it('merges two runs of one repository that are asked at the same moment one after the other, the second after a retry', async () => {
    const own = (cwd: string): void => writeFileSync(join(cwd, `${basename(cwd)}.txt`), 'mine\n')
    const h = makeHarness({ claude: { delayMs: 40, write: own } })
    const a = await endedRun(h, { steps: [agentStep('s1')] })
    const b = await endedRun(h, { steps: [agentStep('s1')] })
    // Both were asked for while main was at the same commit; the first one moves it, so the second is refused, not guessed at.
    const results = await Promise.allSettled([h.engine.merge(a.id), h.engine.merge(b.id)])
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected'])
    const refused = results.findIndex((r) => r.status === 'rejected')
    expect(String((results[refused] as PromiseRejectedResult).reason)).toContain('moved on since the merge was asked for')
    const [refusedRun, otherRun] = refused === 0 ? [a, b] : [b, a]
    expect(existsSync(join(h.repo, `flow-${refusedRun.id}.txt`))).toBe(false)
    expect(existsSync(join(h.repo, `flow-${otherRun.id}.txt`))).toBe(true)
    intact(h, refusedRun)
    // Asked again, it is judged on the new state of the branch and goes through.
    expect((await h.engine.merge(refusedRun.id)).merged).toBe(true)
    expect(existsSync(join(h.repo, `flow-${refusedRun.id}.txt`))).toBe(true)
    expect(regattaBranches(h.repo).sort()).toEqual([a.branch, b.branch].sort())
    expect(sh(['status', '--porcelain'], h.repo).trim()).toBe('')
    expect(existsSync(join(h.repo, '.git', 'MERGE_HEAD'))).toBe(false)
  }, LONG)

  it('will not merge the same run twice, or two merges of one run at once', async () => {
    const h = writerHarness()
    const run = await endedRun(h)
    const first = h.engine.merge(run.id)
    await expect(h.engine.merge(run.id)).rejects.toThrow('A merge or discard is already running for this run.')
    expect((await first).merged).toBe(true)
    await expect(h.engine.merge(run.id)).rejects.toThrow('Only isolated runs can be merged.')
  }, LONG)

  it('refuses to merge or discard when the repository identity cannot be read, and recovers when it can', async () => {
    const h = writerHarness()
    const run = await endedRun(h)
    const headFile = join(h.repo, '.git', 'HEAD')
    const saved = readFileSync(headFile, 'utf8')
    rmSync(headFile)
    await expect(h.engine.merge(run.id)).rejects.toThrow(/Could not tell which repository/)
    await expect(h.engine.discard(run.id)).rejects.toThrow(/Could not tell which repository/)
    writeFileSync(headFile, saved)
    intact(h, run)
    expect((await h.engine.merge(run.id)).merged).toBe(true)
  }, LONG)

  it('brings home a run that never committed anything by saying the branch already has it, and moves what it made to the trash', async () => {
    const h = writerHarness()
    const run = await endedRun(h, { steps: [checkStep('s1', 'true')] })
    const before = head(h.repo)
    const result = await h.engine.merge(run.id)
    expect(result.summary).toMatch(/^main already had this change, so nothing was merged\. Removed 1 worktree and 0 branches\. Kept: Moved its worktree to Regatta's trash/)
    expect(head(h.repo)).toBe(before)
    expect(existsSync(run.worktree!)).toBe(false)
    expect(regattaBranches(h.repo)).toEqual([run.branch])
  }, LONG)

  it('merges the commits an agent made itself, as the tested commit', async () => {
    const own = (cwd: string): void => {
      writeDone(cwd)
      sh(['add', '-A'], cwd)
      sh([...IDENTITY, 'commit', '-m', 'made by the agent'], cwd)
    }
    const h = makeHarness({ claude: { delayMs: 40, write: own } })
    const run = await endedRun(h)
    const result = await h.engine.merge(run.id)
    expect(result.summary).toMatch(/^Fast-forwarded main by 1 commit/)
    expect(sh(['log', '-1', '--format=%s'], h.repo).trim()).toBe('made by the agent')
    expect(existsSync(run.worktree!)).toBe(false)
    expect(regattaBranches(h.repo)).toEqual([run.branch])
  }, LONG)
})

describe('checks in a temporary worktree', () => {
  it('runs a check that writes files away from the run: its folder stays as the agent left it', async () => {
    const h = writerHarness()
    const run = await endedRun(h, {
      steps: [agentStep('s1'), checkStep('s2', 'echo output > coverage.txt; mkdir -p dist; echo built > dist/app.js; test -f DONE.txt && pwd')]
    })
    expect(run.steps.map((s) => s.status)).toEqual(['done', 'done'])
    // The check ran at the committed tip: DONE.txt, which the agent had not committed, was there.
    expect(run.steps[1]?.exitCode).toBe(0)
    expect(run.steps[1]?.output).toMatch(new RegExp(`flow-${run.id}-check-2$`))
    expect(existsSync(join(run.worktree!, 'coverage.txt'))).toBe(false)
    expect(existsSync(join(run.worktree!, 'dist'))).toBe(false)
    expect(sh(['status', '--porcelain', '--ignored'], run.worktree!).trim()).toBe('')
    // The temporary worktree is gone again, and git has forgotten it.
    expect(readdirSync(h.worktrees)).toEqual([`flow-${run.id}`])
    expect(worktreeCount(h.repo)).toBe(2)
    // What the check wrote never reaches the repository either.
    await h.engine.merge(run.id)
    expect(existsSync(join(h.repo, 'coverage.txt'))).toBe(false)
    expect(existsSync(join(h.repo, 'dist'))).toBe(false)
  }, LONG)

  it('commits the work first with the run author, so the check sees the commit it is judging', async () => {
    const h = writerHarness()
    const run = await endedRun(h, { steps: [agentStep('s1'), checkStep('s2', 'git log -1 --format="%an <%ae>|%s"')] })
    // The check ran at the commit the engine made, which is the one a merge brings in.
    expect(run.steps[1]?.output).toBe(`Regatta <regatta@localhost>|Flow run ${run.id}: Ship it`)
    expect(sh(['log', '--format=%an <%ae>|%s', '-1', run.branch!], h.repo).trim()).toBe(run.steps[1]?.output)
    expect(sh(['rev-list', '--count', `main..${run.branch}`], h.repo).trim()).toBe('1')
  }, LONG)

  // This needs the APFS clonefile copy on macOS. Linux filesystems may not support reflinks.
  it.skipIf(process.platform !== 'darwin')('gives the check and the run each their own copy of the project node_modules, never a link', async () => {
    const h = writerHarness()
    mkdirSync(join(h.repo, 'node_modules'))
    writeFileSync(join(h.repo, 'node_modules', 'marker.txt'), 'installed\n')
    const run = await endedRun(h, { steps: [agentStep('s1'), checkStep('s2', 'cat node_modules/marker.txt && test ! -L node_modules')] })
    // The check found the tools in its own folder, which is a copy.
    expect(run.steps[1]?.output).toBe('installed')
    expect(run.steps[1]?.status).toBe('done')
    // So does the run: a real folder with its own contents, another one than the project's.
    const copy = join(run.worktree!, 'node_modules')
    expect(lstatSync(copy).isDirectory()).toBe(true)
    expect(lstatSync(copy).ino).not.toBe(lstatSync(join(h.repo, 'node_modules')).ino)
    expect(readFileSync(join(copy, 'marker.txt'), 'utf8')).toBe('installed\n')
    expect(readdirSync(h.worktrees)).toEqual([`flow-${run.id}`])
    // The repository ignores `node_modules/`; the run's commit holds no node_modules either way.
    const tip = sh(['rev-parse', run.branch!], h.repo).trim()
    expect(sh(['ls-tree', '-r', '--name-only', tip], h.repo).split('\n')).not.toContain('node_modules')
    const result = await h.engine.merge(run.id)
    expect(result.merged).toBe(true)
    expect(result.summary).toContain('Removed 1 worktree and 0 branches.')
    expect(readFileSync(join(h.repo, 'node_modules', 'marker.txt'), 'utf8')).toBe('installed\n')
    expect(sh(['status', '--porcelain'], h.repo).trim()).toBe('')
  }, LONG)

  it('makes one temporary worktree per check step and removes each, whether the check passes or fails', async () => {
    const h = writerHarness()
    const run = await endedRun(
      h,
      { steps: [agentStep('s1'), checkStep('s2', 'test -f DONE.txt'), checkStep('s3', 'test -f MISSING.txt'), checkStep('s4', 'true')] },
      'failed'
    )
    expect(run.steps.map((s) => s.status)).toEqual(['done', 'done', 'failed', 'skipped'])
    expect(readdirSync(h.worktrees)).toEqual([`flow-${run.id}`])
    expect(worktreeCount(h.repo)).toBe(2)
  }, LONG)

  it('commits a stopped or failed run, so its folder is clean and a discard moves it to the trash', async () => {
    const h = makeHarness({ claude: SCENARIOS['fail']! })
    const failed = await endedRun(h, { steps: [agentStep('s1'), checkStep('s2', 'true')] }, 'failed')
    expect(failed.steps.map((s) => s.status)).toEqual(['failed', 'skipped'])
    expect(sh(['status', '--porcelain'], failed.worktree!).trim()).toBe('')
    expect(sh(['log', '--format=%an|%s', '-1', failed.branch!], h.repo).trim()).toBe(`Regatta|Flow run ${failed.id}: Ship it`)
    await h.engine.discard(failed.id)
    expect(existsSync(failed.worktree!)).toBe(false)
    expect(regattaBranches(h.repo)).toEqual([failed.branch])
  }, LONG)
})

describe('forgetting old runs', () => {
  it('never forgets a run that still owns a worktree or a branch, however many runs come after it', async () => {
    const h = writerHarness()
    const owner = await endedRun(h)
    const plain = h.engine.save(makeFlow({ isolate: false, steps: [] }))
    for (let i = 0; i < 51; i++) await h.engine.run(plain.id)
    // The newest 50 are kept, and the old run that still owns something with them.
    expect(h.engine.runs()).toHaveLength(51)
    expect(h.engine.runs().some((r) => r.id === owner.id)).toBe(true)
    expect(existsSync(join(h.dataDir, 'flow-runs', `${owner.id}.json`))).toBe(true)
    expect(existsSync(owner.worktree!)).toBe(true)

    // A restart does not forget it either, and it can still be merged or discarded.
    const fresh = new FlowEngine(h.deps)
    expect(fresh.runs().find((r) => r.id === owner.id)?.worktree).toBe(owner.worktree)
    await fresh.discard(owner.id)
    expect(existsSync(owner.worktree!)).toBe(false)
    expect(regattaBranches(h.repo)).toEqual([owner.branch])
    // Once it owns nothing, it is an old run like any other.
    expect(fresh.runs().some((r) => r.id === owner.id)).toBe(false)
    expect(existsSync(join(h.dataDir, 'flow-runs', `${owner.id}.json`))).toBe(false)
  }, LONG)

  it('never forgets a run that is still waiting for an approval', async () => {
    const h = writerHarness()
    const waitingFlow = h.engine.save(makeFlow({ isolate: false, steps: [approvalStep('s1')] }))
    const waiting = await h.engine.run(waitingFlow.id)
    await waitFor('the run to wait', () => runOf(h, waiting.id).status === 'waiting')
    const plain = h.engine.save(makeFlow({ isolate: false, steps: [] }))
    for (let i = 0; i < 55; i++) await h.engine.run(plain.id)
    expect(runOf(h, waiting.id).status).toBe('waiting')
    expect(existsSync(join(h.dataDir, 'flow-runs', `${waiting.id}.json`))).toBe(true)
    h.engine.approve(waiting.id)
    // It finishes as the run it was; being older than the newest 50 it is then forgotten like any old run.
    await waitFor('the run to finish', () => h.emitted.some((r) => r.id === waiting.id && r.status === 'done'))
    expect(h.engine.runs().some((r) => r.id === waiting.id)).toBe(false)
  }, LONG)

  it('never forgets a run that holds a folder', async () => {
    const h = makeHarness({ claude: SCENARIOS['stuckQuiet']! })
    const stuck = await endedRun(h, { steps: [agentStep('s1')] }, 'failed')
    const plain = h.engine.save(makeFlow({ isolate: false, steps: [] }))
    for (let i = 0; i < 51; i++) await h.engine.run(plain.id)
    expect(new FlowEngine(h.deps).runs().some((r) => r.id === stuck.id)).toBe(true)
  }, LONG)
})

describe('a project opened below the top of the repository', () => {
  /** A harness whose engine works on <repo>/pkg, which holds a tracked package.json. */
  function packageHarness(plan: Partial<Record<AgentKind, Scenario>>): { h: Harness; inner: FlowEngine } {
    const h = makeHarness(plan)
    commit(h.repo, { 'pkg/package.json': '{"name":"pkg"}\n' }, 'add pkg')
    return { h, inner: new FlowEngine({ ...h.deps, root: () => join(h.repo, 'pkg') }) }
  }

  it.each(['agent', 'check'])('refuses a committed link before an isolated %s step', async (kind) => {
    const h = writerHarness()
    const other = temp('regatta-flow-other-')
    const project = join(h.repo, 'pkg')
    symlinkSync(other, project)
    sh(['add', 'pkg'], h.repo)
    sh([...IDENTITY, 'commit', '-m', 'link another project'], h.repo)
    unlinkSync(project)
    mkdirSync(project)

    const inner = new FlowEngine({ ...h.deps, root: () => project })
    const step = kind === 'agent' ? agentStep('s1') : checkStep('s1', 'echo checked > DONE.txt')
    const saved = inner.save(makeFlow({ steps: [step] }))
    await inner.run(saved.id)
    await waitFor('the run to finish', () => inner.runs()[0]?.endedAt != null)
    expect(readdirSync(other)).toEqual([])
    expect(h.cwds).toEqual([])
    expect(inner.runs()[0]?.status).toBe('failed')
    expect(inner.runs()[0]?.steps[0]?.output).toContain('symlink')
  }, LONG)

  it('works in the matching folder of the worktree, and the merged files land in the project folder', async () => {
    const { h, inner } = packageHarness({ claude: SCENARIOS['writer']! })
    const saved = inner.save(makeFlow({ steps: [agentStep('s1'), checkStep('s2', 'test -f package.json && test -f DONE.txt && pwd')] }))
    const started = await inner.run(saved.id)
    await waitFor('the run to finish', () => inner.runs().find((r) => r.id === started.id)?.status === 'done')
    const run = inner.runs().find((r) => r.id === started.id)!
    // The run's worktree is the top of the repository (what Storage lists); the agent and the check work below it.
    expect(run.worktree).toBe(join(h.worktrees, `flow-${run.id}`))
    expect(h.cwds).toEqual([join(run.worktree!, 'pkg')])
    expect(run.steps[1]?.status).toBe('done')
    expect(run.steps[1]?.output).toMatch(new RegExp(`flow-${run.id}-check-2/pkg$`))

    await inner.merge(run.id)
    expect(readFileSync(join(h.repo, 'pkg', 'DONE.txt'), 'utf8')).toBe('done\n')
    expect(existsSync(join(h.repo, 'DONE.txt'))).toBe(false)
    expect(sh(['status', '--porcelain'], h.repo).trim()).toBe('')
  }, LONG)

  it('makes the project folder in the worktree when the commit does not have it yet', async () => {
    const h = writerHarness()
    mkdirSync(join(h.repo, 'fresh'))
    const inner = new FlowEngine({ ...h.deps, root: () => join(h.repo, 'fresh') })
    const saved = inner.save(makeFlow())
    const started = await inner.run(saved.id)
    await waitFor('the run to finish', () => inner.runs().find((r) => r.id === started.id)?.status === 'done')
    const run = inner.runs().find((r) => r.id === started.id)!
    expect(h.cwds).toEqual([join(run.worktree!, 'fresh')])
    await inner.merge(run.id)
    expect(readFileSync(join(h.repo, 'fresh', 'DONE.txt'), 'utf8')).toBe('done\n')
    expect(existsSync(join(h.repo, 'DONE.txt'))).toBe(false)
  }, LONG)
})

describe('a check that changes what it was judging', () => {
  it('fails a check that rewrites tracked files even when it exits 0, and merges nothing of the rewrite', async () => {
    const h = writerHarness()
    const run = await endedRun(h, { steps: [agentStep('s1'), checkStep('s2', "echo '// fixed' >> src/app.js")] }, 'failed')
    expect(run.steps.map((s) => s.status)).toEqual(['done', 'failed'])
    expect(run.steps[1]?.exitCode).toBe(0)
    expect(run.steps[1]?.output).toContain('The check changed tracked files, so its result does not match the committed change.')
    // The run's commit holds no rewrite, and neither does its folder.
    expect(sh(['show', `${run.branch}:src/app.js`], h.repo)).toBe('export const app = 1\n')
    expect(sh(['status', '--porcelain'], run.worktree!).trim()).toBe('')
    expect(readdirSync(h.worktrees)).toEqual([`flow-${run.id}`])
    await expect(h.engine.merge(run.id)).rejects.toThrow('Only a finished run can be merged.')
  }, LONG)

  it('fails a check that stages or commits in its folder, and the run branch does not move', async () => {
    const h = writerHarness()
    const committing = 'test -f DONE.txt && echo x > extra.txt && git add extra.txt && git -c user.name=C -c user.email=c@c commit -q -m "from a check"'
    const run = await endedRun(h, { steps: [agentStep('s1'), checkStep('s2', committing)] }, 'failed')
    expect(run.steps.map((s) => s.status)).toEqual(['done', 'failed'])
    expect(run.steps[1]?.exitCode).toBe(0)
    expect(run.steps[1]?.output).toContain('The check committed in its folder')
    expect(sh(['rev-list', '--count', `main..${run.branch}`], h.repo).trim()).toBe('1')
    expect(existsSync(join(run.worktree!, 'extra.txt'))).toBe(false)

    const staging = await endedRun(h, { steps: [agentStep('s1'), checkStep('s2', 'echo x > extra.txt && git add extra.txt')] }, 'failed')
    expect(staging.steps[1]?.output).toContain('The check changed tracked files')
  }, LONG)

  it('does not blame a check for files that already show as changed in a fresh checkout', async () => {
    const h = writerHarness()
    // A filter that does not round trip: whatever git checks out of odd.txt shows as changed at once.
    sh(['config', 'filter.odd.clean', 'cat; echo cleaned'], h.repo)
    sh(['config', 'filter.odd.smudge', 'cat'], h.repo)
    commit(h.repo, { '.gitattributes': 'odd.txt filter=odd\n', 'odd.txt': 'a\n' }, 'add a file with a filter that does not round trip')
    const fine = await endedRun(h, { steps: [agentStep('s1'), checkStep('s2', 'git status --porcelain --untracked-files=no')] })
    expect(fine.steps[1]?.output).toBe(' M odd.txt')
    expect(fine.steps[1]?.status).toBe('done')
    // A real change on top of it is still found.
    const changed = await endedRun(h, { steps: [agentStep('s1'), checkStep('s2', 'echo x >> README.md')] }, 'failed')
    expect(changed.steps[1]?.output).toContain('The check changed tracked files')
  }, LONG)

  /** A repository where a file shows as changed in every fresh checkout: its filter does not round trip. */
  function withOddFile(h: Harness): void {
    sh(['config', 'filter.odd.clean', 'cat; echo cleaned'], h.repo)
    sh(['config', 'filter.odd.smudge', 'cat'], h.repo)
    commit(h.repo, { '.gitattributes': 'odd.txt filter=odd\n', 'odd.txt': 'a\n' }, 'add a file with a filter that does not round trip')
  }
  const STATUS = 'git status --porcelain --untracked-files=no'
  const SENTENCE = 'The check changed tracked files, so its result does not match the committed change.'

  it('finds a further edit of a file that already shows as changed in a fresh checkout, though its status label stays the same', async () => {
    const h = writerHarness()
    withOddFile(h)
    const run = await endedRun(h, { steps: [agentStep('s1'), checkStep('s2', `${STATUS} && echo fix >> odd.txt && ${STATUS}`)] }, 'failed')
    // The label was " M odd.txt" before and after, and the check exited 0: only the bytes tell.
    expect(run.steps.map((s) => s.status)).toEqual(['done', 'failed'])
    expect(run.steps[1]?.exitCode).toBe(0)
    expect(run.steps[1]?.output).toContain(' M odd.txt\n M odd.txt')
    expect(run.steps[1]?.output).toContain(SENTENCE)
    // The committed result lacks the fix, and the run is not called done.
    expect(sh(['show', `${run.branch}:odd.txt`], h.repo)).not.toContain('fix')
    await expect(h.engine.merge(run.id)).rejects.toThrow('Only a finished run can be merged.')
  }, LONG)

  it('finds a rewrite that keeps the size of a file that already shows as changed', async () => {
    const h = writerHarness()
    withOddFile(h)
    const upper = 'tr a-z A-Z < odd.txt > odd.up && cat odd.up > odd.txt && rm odd.up'
    const run = await endedRun(h, { steps: [agentStep('s1'), checkStep('s2', `${upper} && ${STATUS}`)] }, 'failed')
    expect(run.steps[1]?.output).toContain(' M odd.txt')
    expect(run.steps[1]?.output).toContain(SENTENCE)
  }, LONG)

  it('finds an edit the check hid from git status', async () => {
    const h = writerHarness()
    const hide = `git update-index --assume-unchanged README.md && echo hidden >> README.md && ${STATUS}`
    const run = await endedRun(h, { steps: [agentStep('s1'), checkStep('s2', hide)] }, 'failed')
    // git said nothing about it; the output is the sentence alone.
    expect(run.steps[1]?.exitCode).toBe(0)
    expect(run.steps[1]?.output).toBe(SENTENCE)
  }, LONG)

  it('finds a tracked file the check made unreadable', async () => {
    const h = writerHarness()
    const run = await endedRun(h, { steps: [agentStep('s1'), checkStep('s2', 'chmod 000 README.md')] }, 'failed')
    expect(run.steps[1]?.output).toBe(SENTENCE)
    expect(readdirSync(h.worktrees)).toEqual([`flow-${run.id}`])
  }, LONG)

  it('finds an edit of a file in a repository that was clean, and leaves a check that only reads alone', async () => {
    const h = writerHarness()
    const edits = await endedRun(h, { steps: [agentStep('s1'), checkStep('s2', 'echo fixed >> README.md')] }, 'failed')
    expect(edits.steps[1]?.output).toBe(SENTENCE)
    const reads = await endedRun(h, { steps: [agentStep('s1'), checkStep('s2', `cat README.md && ${STATUS} && git diff --stat && git ls-files -s`)] })
    expect(reads.steps[1]?.status).toBe('done')
  }, LONG)

  it('says the branch moved when the user commits on it while a check runs, and keeps their commit', async () => {
    const h = writerHarness()
    const saved = h.engine.save(makeFlow({ steps: [agentStep('s1'), checkStep('s2', 'echo $$ > shell.pid; while [ ! -f go.txt ]; do sleep 0.05; done')] }))
    const started = await h.engine.run(saved.id)
    const folder = join(h.worktrees, `flow-${started.id}-check-2`)
    await waitFor('the check to run', () => existsSync(join(folder, 'shell.pid')) && readFileSync(join(folder, 'shell.pid'), 'utf8').trim() !== '')
    const run = runOf(h, started.id)
    const theirs = commit(run.worktree!, { 'USERS.txt': 'mine\n' }, "user's own commit")
    writeFileSync(join(folder, 'go.txt'), 'go\n')
    await waitFor('the run to fail', () => runOf(h, started.id).status === 'failed')
    expect(runOf(h, started.id).steps[1]?.output).toContain("The run's branch moved while the check ran")
    expect(sh(['rev-parse', run.branch!], h.repo).trim()).toBe(theirs)
  }, LONG)
})

describe('folders the engine owns or holds', () => {
  it('lists the run folder, a check folder while it exists, and nothing once everything is gone', async () => {
    const h = writerHarness()
    expect(h.engine.busyPaths()).toEqual([])
    const saved = h.engine.save(makeFlow({ steps: [agentStep('s1'), checkStep('s2', 'echo started > started.txt; sleep 300')] }))
    const started = await h.engine.run(saved.id)
    const folder = join(h.worktrees, `flow-${started.id}-check-2`)
    await waitFor('the check to run', () => existsSync(join(folder, 'started.txt')))
    const run = runOf(h, started.id)
    expect(h.engine.busyPaths().sort()).toEqual([run.worktree, folder].sort())

    h.engine.stop(started.id)
    await waitFor('the run to stop', () => runOf(h, started.id).status === 'stopped')
    // The check folder is taken away again; the run folder stays until it is merged or discarded.
    expect(h.engine.busyPaths()).toEqual([run.worktree])
    await h.engine.discard(started.id)
    expect(h.engine.busyPaths()).toEqual([])
  }, LONG)

  it('remembers a held run folder across a restart, and lets go of it once the folder is gone', async () => {
    const h = makeHarness({ claude: SCENARIOS['stuckQuiet']! })
    const run = await endedRun(h, { steps: [agentStep('s1')] }, 'failed')
    expect(h.engine.busyPaths()).toEqual([run.worktree])

    const fresh = new FlowEngine(h.deps)
    expect(fresh.busyPaths()).toEqual([run.worktree])
    expect((fresh.runs().find((r) => r.id === run.id)?.notes ?? []).join('\n')).toContain('could not be stopped')
    // Clean and idle, it would be removable; the held folder is not, in this session or the next.
    await fresh.discard(run.id)
    expect(existsSync(run.worktree!)).toBe(true)
    expect(fresh.busyPaths()).toEqual([run.worktree])

    // The user removes it themselves: nothing is left to hold, and the next discard finishes the job.
    sh(['worktree', 'remove', '--force', run.worktree!], h.repo)
    expect(fresh.busyPaths().filter((path) => path !== run.worktree)).toEqual([])
    await fresh.discard(run.id)
    expect(fresh.runs().find((r) => r.id === run.id)?.worktree).toBeNull()
    expect(fresh.busyPaths()).toEqual([])
    expect((fresh.runs().find((r) => r.id === run.id)?.notes ?? []).join('\n')).not.toContain('could not be stopped')
  }, LONG)

  it('remembers a held check folder across a restart', async () => {
    const h = writerHarness({ supervise: { killGraceMs: 100, giveUpMs: 200 } })
    const stuck = await stuckCheck(h)
    try {
      await h.engine.discard(stuck.id)
      expect(h.engine.busyPaths()).toEqual([stuck.folder])

      const fresh = new FlowEngine(h.deps)
      expect(fresh.busyPaths()).toEqual([stuck.folder])
      // The run owns nothing else, but it is not forgotten while it holds this.
      const held = fresh.runs().find((r) => r.id === stuck.id)
      expect(held?.worktree).toBeNull()
      expect((held?.notes ?? []).join('\n')).toContain('could not be stopped, so the folder was kept.')
      const more = fresh.save(makeFlow({ isolate: false, steps: [] }))
      for (let i = 0; i < 51; i++) await fresh.run(more.id)
      expect(fresh.runs().some((r) => r.id === stuck.id)).toBe(true)

      // Once the program is gone and the folder is removed, nothing is held and the run is an old run like any other.
      stuck.kill()
      sh(['worktree', 'remove', '--force', stuck.folder], h.repo)
      expect(fresh.busyPaths()).toEqual([])
    } finally {
      stuck.kill()
    }
  }, LONG)
})

describe('deleting a flow', () => {
  it('refuses while a run of the flow is running or waiting, and deletes it once the run is over', async () => {
    const h = writerHarness()
    const flow = h.engine.save(makeFlow({ isolate: false, steps: [approvalStep('s1')] }))
    const started = await h.engine.run(flow.id)
    await waitFor('the run to wait', () => runOf(h, started.id).status === 'waiting')
    expect(() => h.engine.remove(flow.id)).toThrow(REFUSAL)
    expect(h.engine.list().map((f) => f.id)).toContain(flow.id)
    const kept = JSON.parse(readFileSync(join(h.dataDir, 'flows.json'), 'utf8')) as Flow[]
    expect(kept.map((f) => f.id)).toContain(flow.id)

    h.engine.approve(started.id)
    await waitFor('the run to finish', () => runOf(h, started.id).status === 'done')
    h.engine.remove(flow.id)
    expect(h.engine.list().map((f) => f.id)).not.toContain(flow.id)
    expect((JSON.parse(readFileSync(join(h.dataDir, 'flows.json'), 'utf8')) as Flow[]).map((f) => f.id)).not.toContain(flow.id)
  }, LONG)

  it('refuses while a run still has its worktree and branch, and deletes the flow after a merge or a discard', async () => {
    for (const how of ['merge', 'discard'] as const) {
      const h = writerHarness()
      const flow = h.engine.save(makeFlow())
      const started = await h.engine.run(flow.id)
      await waitFor('the run to finish', () => runOf(h, started.id).status === 'done')
      expect(() => h.engine.remove(flow.id)).toThrow(REFUSAL)
      if (how === 'merge') await h.engine.merge(started.id)
      else await h.engine.discard(started.id)
      h.engine.remove(flow.id)
      expect(h.engine.list().map((f) => f.id)).not.toContain(flow.id)
    }
  }, LONG)

  it('refuses while a run holds a folder, and while a run only has its branch left', async () => {
    const stuck = makeHarness({ claude: SCENARIOS['stuckQuiet']! })
    const flow = stuck.engine.save(makeFlow({ steps: [agentStep('s1')] }))
    const started = await stuck.engine.run(flow.id)
    await waitFor('the run to fail', () => runOf(stuck, started.id).status === 'failed')
    expect(() => stuck.engine.remove(flow.id)).toThrow(REFUSAL)
    // Still refused after a restart: what the run holds was saved with it.
    expect(() => new FlowEngine(stuck.deps).remove(flow.id)).toThrow(REFUSAL)
    // Only when the folder is gone is there nothing left to hold.
    sh(['worktree', 'remove', '--force', runOf(stuck, started.id).worktree!], stuck.repo)
    await stuck.engine.discard(started.id)
    stuck.engine.remove(flow.id)

    const moved = writerHarness()
    const other = moved.engine.save(makeFlow())
    const run = await moved.engine.run(other.id)
    await waitFor('the run to finish', () => runOf(moved, run.id).status === 'done')
    commit(runOf(moved, run.id).worktree!, { 'USERS.txt': 'mine\n' }, "user's own commit")
    sh(['worktree', 'remove', '--force', runOf(moved, run.id).worktree!], moved.repo)
    await moved.engine.discard(run.id)
    // The folder was already gone; the branch had a commit of the user's and stays, so the run still owns something.
    expect(runOf(moved, run.id).worktree).toBeNull()
    expect(runOf(moved, run.id).branch).not.toBeNull()
    expect(() => moved.engine.remove(other.id)).toThrow(REFUSAL)
  }, LONG)

  it('refuses while only a held check folder is left, though the run owns nothing else, and deletes the flow once it is gone', async () => {
    const h = writerHarness({ supervise: { killGraceMs: 100, giveUpMs: 200 } })
    const stuck = await stuckCheck(h)
    try {
      await h.engine.discard(stuck.id)
      // The run's own folder and branch went; the temporary folder of the check is all it still holds.
      const run = runOf(h, stuck.id)
      expect(run.worktree).toBeNull()
      expect(run.branch).toBeNull()
      expect(h.engine.busyPaths()).toEqual([stuck.folder])
      expect(() => h.engine.remove(run.flowId)).toThrow(REFUSAL)
      expect(h.engine.list().map((f) => f.id)).toContain(run.flowId)

      stuck.kill()
      sh(['worktree', 'remove', '--force', stuck.folder], h.repo)
      h.engine.remove(run.flowId)
      expect(h.engine.list().map((f) => f.id)).not.toContain(run.flowId)
    } finally {
      stuck.kill()
    }
  }, LONG)

  it('refuses while a run of the flow is still starting, though git has not finished making its worktree and no run is listed yet', async () => {
    const h = writerHarness()
    const flow = h.engine.save(makeFlow())
    // The user's hook takes a while: git is busy making the worktree, and the run is not registered until it is done.
    const begun = join(temp('regatta-flow-hook-'), 'begun')
    hook(h.repo, `touch "${begun}"\nsleep 1.5`)
    const pending = h.engine.run(flow.id)
    await waitFor('the hook to start', () => existsSync(begun))
    expect(h.engine.runs()).toHaveLength(0)
    expect(() => h.engine.remove(flow.id)).toThrow(REFUSAL)
    expect(h.engine.list().map((f) => f.id)).toContain(flow.id)
    expect((JSON.parse(readFileSync(join(h.dataDir, 'flows.json'), 'utf8')) as Flow[]).map((f) => f.id)).toContain(flow.id)

    const started = await pending
    expect(started.flowId).toBe(flow.id)
    expect(h.engine.list().map((f) => f.id)).toContain(flow.id)
    // Registered now: the live run is what keeps the flow, and then the worktree and branch it owns.
    expect(() => h.engine.remove(flow.id)).toThrow(REFUSAL)
    await waitFor('the run to finish', () => runOf(h, started.id).status === 'done')
    expect(() => h.engine.remove(flow.id)).toThrow(REFUSAL)
    await h.engine.discard(started.id)
    h.engine.remove(flow.id)
    expect(h.engine.list().map((f) => f.id)).not.toContain(flow.id)
  }, LONG)

  it('counts every run that is starting: one that fails to start does not clear the others', async () => {
    let installed = true
    const h = writerHarness({ agents: () => (installed ? detectedAgents(['claude', 'codex']) : []) })
    const flow = h.engine.save(makeFlow())
    const begun = join(temp('regatta-flow-hook-'), 'begun')
    hook(h.repo, `touch "${begun}"\nsleep 1.5`)
    const pending = h.engine.run(flow.id)
    await waitFor('the hook to start', () => existsSync(begun))
    // A second start of the same flow fails at once; the first is still making its worktree.
    installed = false
    await expect(h.engine.run(flow.id)).rejects.toThrow('Not installed')
    installed = true
    expect(() => h.engine.remove(flow.id)).toThrow(REFUSAL)
    const started = await pending
    await waitFor('the run to finish', () => runOf(h, started.id).status === 'done')
    await h.engine.discard(started.id)
    h.engine.remove(flow.id)
    expect(h.engine.list()).toEqual([])
  }, LONG)

  it('counts every run that is starting, and lets go of the count when a run fails to start', async () => {
    const notARepo = temp('regatta-flow-not-a-repo-')
    const h = writerHarness({ root: () => notARepo })
    const flow = h.engine.save(makeFlow())
    // Fails after the first await, in the middle of starting.
    await expect(h.engine.run(flow.id)).rejects.toThrow('Isolated runs need a git repository with at least one commit.')
    h.engine.remove(flow.id)
    expect(h.engine.list().map((f) => f.id)).not.toContain(flow.id)

    // Fails before any await.
    const missing = h.engine.save(makeFlow({ steps: [{ ...agentStep('s1'), agent: 'gemini' }] }))
    await expect(h.engine.run(missing.id)).rejects.toThrow('Not installed')
    h.engine.remove(missing.id)
    expect(h.engine.list()).toEqual([])
  }, LONG)

  it('does not mind runs of other flows, or a flow that is not there', async () => {
    const h = writerHarness()
    const busy = h.engine.save(makeFlow({ name: 'Busy', isolate: false, steps: [approvalStep('s1')] }))
    const quiet = h.engine.save(makeFlow({ name: 'Quiet', isolate: false, steps: [] }))
    const started = await h.engine.run(busy.id)
    await waitFor('the run to wait', () => runOf(h, started.id).status === 'waiting')
    h.engine.remove(quiet.id)
    expect(h.engine.list().map((f) => f.id)).toEqual([busy.id])
    expect(() => h.engine.remove('nosuchflow')).not.toThrow()
    h.engine.stop(started.id)
  }, LONG)
})

describe('what kind of run it is', () => {
  it('records from the flow, when the run starts, whether it is isolated, and keeps saying so after its worktree is gone', async () => {
    const h = writerHarness()
    const isolatedFlow = h.engine.save(makeFlow({ isolate: true }))
    const plainFlow = h.engine.save(makeFlow({ isolate: false, steps: [] }))
    const isolated = await h.engine.run(isolatedFlow.id)
    const plain = await h.engine.run(plainFlow.id)
    // In the first state handed back, in what is saved, and in what the window is sent.
    expect(isolated.isolated).toBe(true)
    expect(plain.isolated).toBe(false)
    expect(h.emitted.find((r) => r.id === isolated.id)?.isolated).toBe(true)
    expect(h.emitted.find((r) => r.id === plain.id)?.isolated).toBe(false)
    await waitFor('the runs to finish', () => runOf(h, isolated.id).status === 'done' && runOf(h, plain.id).status === 'done')
    expect((JSON.parse(readFileSync(join(h.dataDir, 'flow-runs', `${isolated.id}.json`), 'utf8')) as FlowRun).isolated).toBe(true)

    await h.engine.merge(isolated.id)
    expect(runOf(h, isolated.id).worktree).toBeNull()
    expect(runOf(h, isolated.id).isolated).toBe(true)
    expect(new FlowEngine(h.deps).runs().find((r) => r.id === isolated.id)?.isolated).toBe(true)
  }, LONG)

  it('reads a run saved before the field existed as isolated only when it owns a worktree or a branch', async () => {
    const h = writerHarness()
    const owner = await endedRun(h)
    const plainFlow = h.engine.save(makeFlow({ isolate: false, steps: [] }))
    const plain = await h.engine.run(plainFlow.id)
    await waitFor('the plain run to finish', () => runOf(h, plain.id).status === 'done')
    const released = await endedRun(h)
    await h.engine.discard(released.id)
    // A run of a version that kept no record of what it owns, whose folder has gone and whose branch has not.
    const branchOnly = await endedRun(h)
    for (const id of [owner.id, plain.id, released.id, branchOnly.id]) {
      const file = join(h.dataDir, 'flow-runs', `${id}.json`)
      const saved = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
      delete saved['isolated']
      if (id === branchOnly.id) {
        delete saved['owned']
        saved['worktree'] = null
      }
      writeFileSync(file, JSON.stringify(saved))
    }
    const fresh = new FlowEngine(h.deps)
    const read = (id: string): boolean | undefined => fresh.runs().find((r) => r.id === id)?.isolated
    expect(read(owner.id)).toBe(true)
    expect(read(branchOnly.id)).toBe(true)
    expect(read(plain.id)).toBe(false)
    // Nothing is left of it to say, so an old file of this kind reads as not isolated.
    expect(read(released.id)).toBe(false)
  }, LONG)
})

describe('a git that stops after it has made something', () => {
  /** What the file of a run says it owns (never shown to the window). */
  function ownedOf(h: Harness, runId: string): { identity: string | null; branch: string; worktree: string } | undefined {
    const file = JSON.parse(readFileSync(join(h.dataDir, 'flow-runs', `${runId}.json`), 'utf8')) as { owned?: { identity: string | null; branch: string; worktree: string } }
    return file.owned
  }

  it('keeps the folder and the branch of a run when a hook fails after the checkout, and a discard moves the folder to the trash', async () => {
    const h = writerHarness()
    hook(h.repo, 'echo "written by the hook" > HOOK.txt\necho "the hook said no" >&2\nexit 1')
    const base = head(h.repo)
    const flow = h.engine.save(makeFlow())
    const started = await h.engine.run(flow.id)
    await waitFor('the run to fail', () => runOf(h, started.id).status === 'failed')
    const run = runOf(h, started.id)
    const folder = join(h.worktrees, `flow-${run.id}`)

    // Git left the folder, filled, and the branch. They are the run's: recorded, listed, and no agent ever started.
    expect(h.cwds).toEqual([])
    expect(run.isolated).toBe(true)
    expect(run.worktree).toBe(folder)
    expect(run.branch).toBe(`regatta/flow-${run.id}`)
    expect(readFileSync(join(folder, 'HOOK.txt'), 'utf8')).toBe('written by the hook\n')
    expect(regattaBranches(h.repo)).toEqual([run.branch])
    expect(worktreeCount(h.repo)).toBe(2)
    expect(h.engine.busyPaths()).toEqual([folder])
    expect(run.steps.map((s) => s.status)).toEqual(['failed', 'skipped'])
    expect(run.steps[0]!.output).toContain(`Git stopped while it was making ${folder} (the hook said no), so the run was not started.`)
    expect(run.steps[0]!.output).toContain(`so the run was not started. The folder and its branch ${run.branch} were kept as git left them`)
    expect(notesOf(h, run.id)).toContain('so the run was not started.')
    expect(ownedOf(h, run.id)?.identity).toMatch(/^.+\|i\d+\|[\d.e+-]+$/)
    expect(ownedOf(h, run.id)?.branch).toBe(run.branch)
    // The flow is spoken for as long as the run owns anything.
    expect(() => h.engine.remove(flow.id)).toThrow(REFUSAL)
    // Nothing of the user's changed.
    expect(head(h.repo)).toBe(base)
    expect(sh(['status', '--porcelain'], h.repo).trim()).toBe('')

    // A restart knows it too.
    const next = new FlowEngine(h.deps)
    const again = next.runs().find((r) => r.id === run.id)
    expect(again?.worktree).toBe(folder)
    expect(again?.branch).toBe(run.branch)
    expect(next.busyPaths()).toEqual([folder])

    // Discard moves the folder (with the file the hook wrote) into Regatta's trash and keeps a copy of the commits.
    await next.discard(run.id)
    expect(existsSync(folder)).toBe(false)
    const trashed = await listTrash(h.worktrees)
    expect(trashed).toHaveLength(1)
    expect(readFileSync(join(trashed[0]!.trashPath, 'HOOK.txt'), 'utf8')).toBe('written by the hook\n')
    expect(regattaBranches(h.repo)).toEqual([run.branch])
    expect(next.busyPaths()).toEqual([])
    const ref = (next.runs().find((r) => r.id === run.id)?.notes ?? []).join('\n').match(/Kept a copy of the run's work at (\S+) /)?.[1]
    expect(ref).toBe(`refs/regatta/discarded/flow-${run.id}`)
    expect(sh(['rev-parse', `${ref}^1`], h.repo).trim()).toBe(base)
    // Nothing owns anything now, so the flow can go.
    next.remove(flow.id)
    expect(next.list()).toEqual([])
    expect((await emptyTrash(h.worktrees)).outcomes.filter((o) => o.status === 'deleted')).toHaveLength(1)
    expect(regattaBranches(h.repo)).toEqual([])
    expect(worktreeCount(h.repo)).toBe(1)
  }, LONG)

  it('keeps a folder it cannot tell is the one git made, and never removes it', async () => {
    const h = writerHarness()
    // The hook takes the link to the repository out of the folder, so nothing proves what the folder is.
    hook(h.repo, 'rm -f .git\necho "written by the hook" > HOOK.txt\nexit 1')
    const flow = h.engine.save(makeFlow())
    const started = await h.engine.run(flow.id)
    await waitFor('the run to fail', () => runOf(h, started.id).status === 'failed')
    const run = runOf(h, started.id)
    const folder = join(h.worktrees, `flow-${run.id}`)

    expect(h.cwds).toEqual([])
    expect(run.worktree).toBe(folder)
    expect(run.branch).toBe(`regatta/flow-${run.id}`)
    expect(h.engine.busyPaths()).toEqual([folder])
    expect(ownedOf(h, run.id)?.identity).toBeNull()
    expect(notesOf(h, run.id)).toContain('Regatta cannot tell whether the folder is the one git made, so it will not be removed.')

    // Discarding keeps it, and the branch, however often it is asked and whoever asks.
    await new FlowEngine(h.deps).discard(run.id)
    await h.engine.discard(run.id)
    expect(readFileSync(join(folder, 'HOOK.txt'), 'utf8')).toBe('written by the hook\n')
    expect(regattaBranches(h.repo)).toEqual([run.branch])
    expect(parkedRefs(h.repo)).toEqual([])
    expect(notesOf(h, run.id)).toContain('cannot tell whether it is the worktree it made')
    expect(runOf(h, run.id).worktree).toBe(folder)
    expect(runOf(h, run.id).branch).toBe(run.branch)
  }, LONG)

  it('records the branch git made when the checkout failed and took the folder away again, so a discard keeps its commits and deletes it', async () => {
    const h = writerHarness()
    // A filter that has to run and cannot: git's checkout of the new worktree stops, takes the folder away, and leaves the branch.
    commit(h.repo, { '.gitattributes': '*.md filter=broken\n' })
    sh(['config', 'filter.broken.smudge', 'false'], h.repo)
    sh(['config', 'filter.broken.required', 'true'], h.repo)
    const base = head(h.repo)
    const flow = h.engine.save(makeFlow())
    const started = await h.engine.run(flow.id)
    await waitFor('the run to fail', () => runOf(h, started.id).status === 'failed')
    const run = runOf(h, started.id)
    const folder = join(h.worktrees, `flow-${run.id}`)

    expect(h.cwds).toEqual([])
    expect(existsSync(folder)).toBe(false)
    expect(run.worktree).toBeNull()
    expect(run.branch).toBe(`regatta/flow-${run.id}`)
    expect(regattaBranches(h.repo)).toEqual([run.branch])
    expect(sh(['rev-parse', run.branch!], h.repo).trim()).toBe(base)
    expect(h.engine.busyPaths()).toEqual([])
    expect(run.steps.map((s) => s.status)).toEqual(['failed', 'skipped'])
    expect(notesOf(h, run.id)).toContain(`The folder is gone, and the branch ${run.branch} that git made was kept`)
    // It still owns the branch, so the flow stays.
    expect(() => h.engine.remove(flow.id)).toThrow(REFUSAL)

    // After a restart the branch is still the run's, and a discard keeps its commits and deletes it.
    const next = new FlowEngine(h.deps)
    expect(next.runs().find((r) => r.id === run.id)?.branch).toBe(run.branch)
    await next.discard(run.id)
    expect(regattaBranches(h.repo)).toEqual([])
    expect(next.busyPaths()).toEqual([])
    const ref = (next.runs().find((r) => r.id === run.id)?.notes ?? []).join('\n').match(/Kept a copy of the run's work at (\S+) /)?.[1]
    expect(ref).toBe(`refs/regatta/discarded/flow-${run.id}`)
    expect(sh(['rev-parse', `${ref}^1`], h.repo).trim()).toBe(base)
    next.remove(flow.id)
    expect(next.list()).toEqual([])
  }, LONG)

  it('takes away the temporary folder git left when a hook fails while making a check folder, and the check fails without running', async () => {
    const h = writerHarness()
    const flow = h.engine.save(makeFlow({ steps: [agentStep('s1'), approvalStep('s2'), checkStep('s3', 'test -f DONE.txt')] }))
    const started = await h.engine.run(flow.id)
    await waitFor('the run to wait', () => runOf(h, started.id).status === 'waiting')
    // The run's own folder is made; only the folder of the check meets the failing hook.
    hook(h.repo, 'case "$PWD" in *-check-*) echo "written by the hook" > HOOK.txt; exit 1;; esac')
    h.engine.approve(started.id)
    await waitFor('the run to fail', () => runOf(h, started.id).status === 'failed')
    const run = runOf(h, started.id)

    expect(run.steps.map((s) => s.status)).toEqual(['done', 'done', 'failed'])
    expect(run.steps[2]!.output).toContain('Git stopped while it was making the temporary folder for the check (')
    expect(run.steps[2]!.output).toContain('so the check did not run.')
    // The temporary folder is a copy of ours: gone from the disk and from git, not left registered.
    expect(existsSync(join(h.worktrees, `flow-${run.id}-check-3`))).toBe(false)
    expect(readdirSync(h.worktrees)).toEqual([`flow-${run.id}`])
    expect(worktreeCount(h.repo)).toBe(2)
    expect(h.engine.busyPaths()).toEqual([run.worktree])
    // The run's own folder is as for any failed run: committed, and a discard moves it to the trash.
    await h.engine.discard(run.id)
    expect(readdirSync(h.worktrees)).toEqual(['.regatta-trash'])
    expect((await emptyTrash(h.worktrees)).outcomes.filter((o) => o.status === 'deleted')).toHaveLength(1)
    // The branch still pointed at the recorded commit, so Empty trash deleted it and parked the work.
    expect(regattaBranches(h.repo)).toEqual([])
    expect(worktreeCount(h.repo)).toBe(1)
  }, LONG)

  it('holds a temporary folder it cannot tell is the one git made, and says so', async () => {
    const h = writerHarness()
    const flow = h.engine.save(makeFlow({ steps: [agentStep('s1'), approvalStep('s2'), checkStep('s3', 'test -f DONE.txt')] }))
    const started = await h.engine.run(flow.id)
    await waitFor('the run to wait', () => runOf(h, started.id).status === 'waiting')
    hook(h.repo, 'case "$PWD" in *-check-*) rm -f .git; echo "written by the hook" > HOOK.txt; exit 1;; esac')
    h.engine.approve(started.id)
    await waitFor('the run to fail', () => runOf(h, started.id).status === 'failed')
    const run = runOf(h, started.id)
    const folder = join(h.worktrees, `flow-${run.id}-check-3`)

    expect(run.steps[2]!.status).toBe('failed')
    expect(readFileSync(join(folder, 'HOOK.txt'), 'utf8')).toBe('written by the hook\n')
    expect(h.engine.busyPaths().sort()).toEqual([run.worktree, folder].sort())
    expect(notesOf(h, run.id)).toContain('cannot tell whether it is the worktree it made')
    // Held across a restart as well, and the flow stays while anything is held.
    expect(new FlowEngine(h.deps).busyPaths().sort()).toEqual([run.worktree, folder].sort())
    expect(() => h.engine.remove(flow.id)).toThrow(REFUSAL)
  }, LONG)
})
