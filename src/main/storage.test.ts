// Storage scan, leftover removal and license notices, against real git repositories, real processes
// and temp folders. Package: storage .

import { removalSummary } from '../renderer/src/overlays/settings/storage/labels'
import { execFileSync, spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import type { LeftoverWorktree, SessionInfo, StorageMeasurement, StorageReport } from '../shared/types'
import { listTrash, provideModules, setGitOpsHooksSandbox, trashOwnedWorktree, worktreeIdentity } from './heats/git-ops'
import { withRepoLock } from './heats/repo-lock'
import { cancelStorageMeasurements, closeStorage, emptyStorageTrash, licenseNotices, removeWorktrees, scanStorage, waitForStorageMeasurements, type StorageDeps, type StorageScanOptions } from './storage'

vi.setConfig({ hookTimeout: 120_000 })

const IDENTITY = ['-c', 'user.name=Regatta Test', '-c', 'user.email=test@regatta.local', '-c', 'commit.gpgsign=false']
const REPOSITORY_GONE = 'Its repository is gone, so git cannot check it. Delete it in Finder if you are sure.'

function sh(args: string[], cwd: string, input?: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 15000, input, maxBuffer: 64 * 1024 * 1024 })
}

const dirs: string[] = []
const children: ChildProcess[] = []
function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterAll(() => {
  for (const child of children) {
    try {
      process.kill(child.pid!, 'SIGKILL')
    } catch {
      // Already gone.
    }
  }
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

/** A fresh repository with one commit: a README, and a .gitignore that hides `*.log` (and more when asked). */
function makeRepo(ignore = '*.log\n'): string {
  const dir = temp('regatta-storage-repo-')
  sh(['init', '-b', 'main'], dir)
  writeFileSync(join(dir, 'README.md'), '# regatta\n')
  writeFileSync(join(dir, '.gitignore'), ignore)
  sh(['add', '.'], dir)
  sh([...IDENTITY, 'commit', '-m', 'first commit'], dir)
  return dir
}

/** Adds a worktree of `repo` at <worktreesDir>/<repoFolder>/<name>, on its own branch. */
function addWorktree(repo: string, worktreesDir: string, repoFolder: string, name: string, branch = `regatta/${name}`): string {
  const parent = join(worktreesDir, repoFolder)
  mkdirSync(parent, { recursive: true })
  const path = join(parent, name)
  sh(['worktree', 'add', '-b', branch, path, 'HEAD'], repo)
  return path
}

/**
 * A lane whose HEAD and index hold 120,000 made-up empty files with long names, without doing a real checkout.
 * worktree add --no-checkout makes the lane, the same index-info input fills its index, and skip-worktree
 * marks the missing empty files before status looks at them. The test therefore measures index reading,
 * not the time or disk cost of writing 120,000 files.
 */
function addHugeIndexLane(withSubmodule: boolean): { worktreesDir: string; lane: string; name: string } {
  const repo = temp('regatta-storage-huge-index-repo-')
  sh(['init', '-b', 'main'], repo)
  sh([...IDENTITY, 'commit', '--allow-empty', '-m', 'root'], repo)
  const empty = sh(['hash-object', '-w', '--stdin'], repo, '').trim()
  const rootTip = sh(['rev-parse', 'HEAD'], repo).trim()
  const count = 120_000
  const stem = 'very-long-file-name-0123456789-0123456789'
  const submodulePath = 'zzzz/submodule-with-a-long-name-at-the-end-of-the-index'
  const rows: string[] = []
  const skip: string[] = []
  for (let index = 0; index < count; index++) {
    const path = `aa/${String(index % 1000).padStart(4, '0')}/file-${String(index).padStart(7, '0')}-${stem}.txt`
    rows.push(`100644 ${empty} 0\t${path}`)
    skip.push(`${path}\0`)
  }
  if (withSubmodule) rows.push(`160000 ${rootTip} 0\t${submodulePath}`)
  const indexInput = `${rows.join('\n')}\n`
  sh(['update-index', '--index-info'], repo, indexInput)
  sh([...IDENTITY, 'commit', '-m', 'made-up large index'], repo)

  const name = withSubmodule ? 'huge-submodule' : 'huge-clean'
  const worktreesDir = temp('regatta-storage-huge-index-wt-')
  const parent = join(worktreesDir, 'proj')
  mkdirSync(parent, { recursive: true })
  const lane = join(parent, name)
  sh(['worktree', 'add', '--no-checkout', '-b', `regatta/${name}`, lane, 'HEAD'], repo)
  sh(['update-index', '--index-info'], lane, indexInput)
  sh(['update-index', '--skip-worktree', '-z', '--stdin'], lane, skip.join(''))
  sh(['config', 'core.sparseCheckout', 'true'], lane)

  if (withSubmodule) {
    const checkedOut = join(lane, submodulePath)
    mkdirSync(checkedOut, { recursive: true })
    sh(['init', '-b', 'main'], checkedOut)
    writeFileSync(join(checkedOut, 'inside.txt'), 'work inside the huge-index submodule\n')
    sh(['add', 'inside.txt'], checkedOut)
    sh([...IDENTITY, 'commit', '-m', 'inside huge-index submodule'], checkedOut)
  }
  return { worktreesDir, lane, name }
}

function deps(partial: Partial<StorageDeps> & Pick<StorageDeps, 'worktreesDir'>): StorageDeps {
  return {
    dataDir: partial.dataDir ?? temp('regatta-storage-data-'),
    worktreesDir: partial.worktreesDir,
    checkpointsDir: partial.checkpointsDir ?? temp('regatta-storage-cp-'),
    accountsDir: partial.accountsDir ?? temp('regatta-storage-accounts-'),
    inUse: partial.inUse ?? (() => []),
    inUseOriginal: partial.inUseOriginal ?? (() => [])
  }
}

function fileWithBytes(path: string, bytes: number): void {
  writeFileSync(path, 'x'.repeat(bytes))
}

async function emptyListedTrash(d: StorageDeps, options: StorageScanOptions = {}) {
  return emptyStorageTrash(d, options, await listTrash(d.worktreesDir))
}

function names(report: StorageReport): string[] {
  return report.leftovers.map((l) => basename(l.path))
}

function rowOf(report: StorageReport, name: string): LeftoverWorktree {
  const row = report.leftovers.find((l) => basename(l.path) === name)
  if (!row) throw new Error(`no leftover named ${name}; the scan lists: ${names(report).join(', ') || 'nothing'}`)
  return row
}

function expectEverySize(report: StorageReport, events: StorageMeasurement[]): void {
  const seen = new Set(events.map((event) => event.path))
  for (const row of report.leftovers) expect(seen.has(row.path)).toBe(true)
  for (const item of report.items) expect(seen.has(item.path)).toBe(true)
}

/** Shell for a git shim: the first matching call waits until the test writes the signal file. */
function gitWaitsBySignal(condition: string, gate: string): string {
  const once = `${gate}.once`
  return `allargs="$*"; if [ ! -e '${once}' ]; then if ${condition}; then touch '${once}'; n=0; while [ ! -e '${gate}' ] && [ $n -lt 100 ]; do n=$((n+1)); sleep 0.05; done; fi; fi`
}

/** True when the repository still lists the folder (by real path) as one of its worktrees. */
function registered(repo: string, real: string): boolean {
  return sh(['worktree', 'list', '--porcelain'], repo).includes(`worktree ${real}`)
}

function branchExists(repo: string, branch: string): boolean {
  return sh(['branch', '--list', branch], repo).trim() !== ''
}

/** A program that stays in `cwd`, in its own session. */
function sleeper(cwd: string): ChildProcess {
  const child = spawn('sleep', ['120'], { cwd, detached: true, stdio: 'ignore' })
  child.unref()
  children.push(child)
  return child
}

function started(child: ChildProcess): Promise<void> {
  return new Promise((resolve, reject) => {
    child.once('spawn', () => resolve())
    child.once('error', reject)
  })
}

async function stop(child: ChildProcess): Promise<void> {
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
  process.kill(child.pid!, 'SIGKILL')
  await exited
}

const REAL_GIT = execFileSync('/usr/bin/which', ['git'], { encoding: 'utf8' }).trim()

/** Puts a `git` first on the PATH that writes down every call (arguments only) and then runs the real one. */
function logGit(prelude = ''): { calls: () => string[][]; stop: () => void } {
  const bin = temp('regatta-storage-gitlog-')
  const log = join(bin, 'calls.log')
  writeFileSync(
    join(bin, 'git'),
    `#!/bin/sh\nline=$(printf '%s\\037' "$@")\nprintf '%s\\n' "$line" >> '${log}'\nsub=''; sub2=''; skip=0\nfor a in "$@"; do\n  if [ $skip = 1 ]; then skip=0; continue; fi\n  if [ -z "$sub" ] && [ "$a" = "-c" ]; then skip=1; continue; fi\n  if [ -z "$sub" ] && [ "$a" = "--no-optional-locks" ]; then continue; fi\n  if [ -z "$sub" ]; then sub=$a; elif [ -z "$sub2" ]; then sub2=$a; fi\ndone\n${prelude}\nexec '${REAL_GIT}' "$@"\n`,
    { mode: 0o755 }
  )
  const saved = process.env['PATH']
  process.env['PATH'] = `${bin}:${saved}`
  return {
    calls: () =>
      existsSync(log)
        ? readFileSync(log, 'utf8')
            .split('\n')
            .filter((line) => line.length > 0)
            .map((line) => withoutConfigPairs(line.split('\x1f').slice(0, -1)))
        : [],
    stop: () => {
      process.env['PATH'] = saved
    }
  }
}

/** A git call's arguments without the leading `-c key=value` pairs and `--no-optional-locks` flag the helpers add. */
function withoutConfigPairs(args: string[]): string[] {
  let i = 0
  while (args[i] === '-c' || args[i] === '--no-optional-locks') {
    i += args[i] === '-c' ? 2 : 1
  }
  return args.slice(i)
}

/**
 * Puts a `git` first on the PATH that runs `prelude` (shell) before the real one, and says when to take it
 * away. In the prelude, `$sub` and `$sub2` are the subcommand and its first argument, after any leading
 * `-c key=value` pairs and `--no-optional-locks`.
 */
function wrapGit(prelude: string): { stop: () => void } {
  const bin = temp('regatta-storage-wrap-')
  const words = `sub=''; sub2=''; skip=0\nfor a in "$@"; do\n  if [ $skip = 1 ]; then skip=0; continue; fi\n  if [ -z "$sub" ] && [ "$a" = "-c" ]; then skip=1; continue; fi\n  if [ -z "$sub" ] && [ "$a" = "--no-optional-locks" ]; then continue; fi\n  if [ -z "$sub" ]; then sub=$a; elif [ -z "$sub2" ]; then sub2=$a; fi\ndone\n`
  writeFileSync(join(bin, 'git'), `#!/bin/sh\n${words}${prelude}\nexec '${REAL_GIT}' "$@"\n`, { mode: 0o755 })
  const saved = process.env['PATH']
  process.env['PATH'] = `${bin}:${saved}`
  return {
    stop: () => {
      process.env['PATH'] = saved
    }
  }
}

/** Runs `fn` with an environment variable set, then puts it back. */
async function withEnv<T>(name: string, value: string | undefined, fn: () => Promise<T>): Promise<T> {
  const saved = process.env[name]
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
  try {
    return await fn()
  } finally {
    if (saved === undefined) delete process.env[name]
    else process.env[name] = saved
  }
}

describe('scanStorage items', () => {
  it('measures each folder and reads a missing one as empty', async () => {
    const dataDir = temp('regatta-storage-items-data-')
    mkdirSync(join(dataDir, 'chats'), { recursive: true })
    fileWithBytes(join(dataDir, 'chats', 'a.txt'), 500)
    fileWithBytes(join(dataDir, 'nightwatch.json'), 100)
    // videos and models are not created, so those items read as an empty folder (0 bytes).

    const worktreesDir = temp('regatta-storage-items-wt-')
    fileWithBytes(join(worktreesDir, 'lorem.txt'), 1000)

    const checkpointsDir = temp('regatta-storage-items-cp-')
    fileWithBytes(join(checkpointsDir, 'snap'), 300)

    const report = await scanStorage(deps({ dataDir, worktreesDir, checkpointsDir }))
    const byId = new Map(report.items.map((i) => [i.id, i]))

    expect(byId.get('worktrees')?.bytes).toBe(1000)
    expect(byId.get('checkpoints')?.bytes).toBe(300)
    expect(byId.get('conversations')?.bytes).toBe(500)
    expect(byId.get('nights')?.bytes).toBe(100)
    expect(byId.get('videos')?.bytes).toBe(0)
    expect(byId.get('models')?.bytes).toBe(0)
    // Labels and the item order match the task card.
    expect(report.items.map((i) => i.label)).toEqual([
      'Worktrees',
      'Checkpoints',
      'Conversations',
      'Night reports',
      'Videos',
      'Dictation models',
      'Sign-ins'
    ])
    expect(report.items.find((i) => i.id === 'conversations')?.path).toBe(join(dataDir, 'chats'))
    expect(report.leftovers).toEqual([])
  }, 30000)

  it('tells a missing folder apart from one it cannot read', async () => {
    const dataDir = temp('regatta-storage-missing-vs-unreadable-')
    // Videos is never created: missing, so it measures 0 (an empty folder).
    const worktreesDir = temp('regatta-storage-missing-vs-unreadable-wt-')
    const checkpointsDir = temp('regatta-storage-unreadable-cp-')
    fileWithBytes(join(checkpointsDir, 'snap'), 300)
    chmodSync(checkpointsDir, 0o000) // exists, but cannot be listed: null, not 0.

    const report = await scanStorage(deps({ dataDir, worktreesDir, checkpointsDir }))
    const byId = new Map(report.items.map((i) => [i.id, i]))
    try {
      expect(byId.get('videos')?.bytes).toBe(0)
      if (process.getuid?.() !== 0) expect(byId.get('checkpoints')?.bytes).toBeNull()
    } finally {
      chmodSync(checkpointsDir, 0o755)
    }
  }, 30000)

  it('does not call a partly unreadable folder measured', async () => {
    const worktreesDir = temp('regatta-storage-partly-unreadable-')
    fileWithBytes(join(worktreesDir, 'seen.txt'), 10)
    const closed = join(worktreesDir, 'closed')
    mkdirSync(closed)
    fileWithBytes(join(closed, 'hidden.txt'), 1000)
    chmodSync(closed, 0o000)

    const report = await scanStorage(deps({ worktreesDir }))
    const item = report.items.find((i) => i.id === 'worktrees')
    try {
      if (process.getuid?.() !== 0) {
        expect(item?.bytes).toBeNull()
        expect(item?.sizeState).toBe('unreadable')
      }
    } finally {
      chmodSync(closed, 0o755)
    }
  }, 30000)

  it('does not follow links when it adds up a folder', async () => {
    const outside = temp('regatta-storage-items-outside-')
    fileWithBytes(join(outside, 'big.bin'), 50_000)
    const worktreesDir = temp('regatta-storage-items-link-')
    fileWithBytes(join(worktreesDir, 'small.txt'), 10)
    symlinkSync(outside, join(worktreesDir, 'escape'))
    const report = await scanStorage(deps({ worktreesDir }))
    expect(report.items.find((i) => i.id === 'worktrees')?.bytes).toBe(10)
  }, 30000)
})

describe('scanStorage leftovers', () => {
  it('reads late locks and unlocks without repeating the shared list', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-late-lock-')
    for (let n = 0; n < 6; n++) addWorktree(repo, worktreesDir, '', `first-${n}`)
    const pinned = addWorktree(repo, worktreesDir, '', 'pinned')
    const released = addWorktree(repo, worktreesDir, '', 'released')
    sh(['worktree', 'lock', released], repo)
    const shim = logGit(`if [ "$sub" = worktree ] && [ "$sub2" = list ]; then
      '${REAL_GIT}' "$@" || exit 1
      '${REAL_GIT}' worktree lock --reason busy '${pinned}' || exit 1
      '${REAL_GIT}' worktree unlock '${released}' || exit 1
      exit 0
    fi`)
    try {
      const report = await scanStorage(deps({ worktreesDir }))
      expect(rowOf(report, 'pinned')).toMatchObject({ removable: false, reason: expect.stringContaining('busy') })
      expect(rowOf(report, 'released').removable).toBe(true)
      expect(shim.calls().filter(([cmd, sub]) => cmd === 'worktree' && sub === 'list')).toHaveLength(1)
    } finally {
      shim.stop()
    }
  }, 30000)

  it('reads each repository list once per scan and checks a new lock again before a move', async () => {
    const repo = makeRepo()
    const other = makeRepo()
    const worktreesDir = temp('regatta-storage-list-')
    const d = deps({ worktreesDir })
    const one = addWorktree(repo, worktreesDir, 'proj', 'one')
    const two = addWorktree(repo, worktreesDir, 'proj', 'two')
    addWorktree(other, worktreesDir, 'other', 'three')
    sh(['worktree', 'lock', '--reason', 'busy', two], repo)
    const shim = logGit()
    try {
      const report = await scanStorage(d)
      expect(rowOf(report, 'one').removable).toBe(true)
      expect(rowOf(report, 'two').reason).toContain('busy')
      expect(rowOf(report, 'three').removable).toBe(true)
      expect(shim.calls().filter(([cmd, sub]) => cmd === 'worktree' && sub === 'list')).toHaveLength(2)
    } finally {
      shim.stop()
    }
    sh(['worktree', 'lock', '--reason', 'new lock', one], repo)
    sh(['worktree', 'unlock', two], repo)
    const after = await removeWorktrees(d, [one])
    expect(after.moved).toEqual([])
    expect(rowOf(after, 'one').reason).toContain('new lock')
    expect(rowOf(after, 'two').removable).toBe(true)
  }, 30000)

  it('keeps every lane when their shared repository list fails and tries again on the next scan', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-list-error-')
    const d = deps({ worktreesDir })
    addWorktree(repo, worktreesDir, 'proj', 'one')
    addWorktree(repo, worktreesDir, 'proj', 'two')
    const shim = wrapGit('if [ "$sub" = worktree ] && [ "$sub2" = list ]; then exit 1; fi')
    try {
      expect((await scanStorage(d)).leftovers.map((row) => row.removable)).toEqual([false, false])
    } finally {
      shim.stop()
    }
    expect((await scanStorage(d)).leftovers.map((row) => row.removable)).toEqual([true, true])
  }, 30000)

  it('distinguishes a branch named (detached) from a detached HEAD and checks its own operation markers', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-detached-')
    const lane = addWorktree(repo, worktreesDir, 'proj', 'named', '(detached)')
    sh([...IDENTITY, 'commit', '--allow-empty', '-m', 'only here'], lane)
    writeFileSync(join(sh(['rev-parse', '--git-dir'], lane).trim(), 'BISECT_LOG'), 'started')
    sh(['worktree', 'add', '--detach', join(worktreesDir, 'detached'), 'HEAD'], repo)

    const report = await scanStorage(deps({ worktreesDir }))
    expect(rowOf(report, 'named')).toMatchObject({ branch: '(detached)', state: 'unsaved-unpublished' })
    expect(rowOf(report, 'detached')).toMatchObject({ branch: null, state: 'merged' })
  }, 30000)

  it('checks shared history once but falls back for commits held only by the scanned branches', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-shared-history-')
    const d = deps({ worktreesDir })
    const first = addWorktree(repo, worktreesDir, 'proj', 'first')
    const second = addWorktree(repo, worktreesDir, 'proj', 'second')
    const third = addWorktree(repo, worktreesDir, 'proj', 'third')
    const shim = logGit()
    try {
      expect((await scanStorage(d)).leftovers.map((row) => row.state)).toEqual(['merged', 'merged', 'merged'])
      expect(shim.calls().filter(([cmd]) => cmd === 'rev-list')).toHaveLength(1)
    } finally {
      shim.stop()
    }
    sh([...IDENTITY, 'commit', '--allow-empty', '-m', 'shared by two'], first)
    sh(['merge', '--ff-only', 'regatta/first'], second)
    sh([...IDENTITY, 'commit', '--allow-empty', '-m', 'only here'], third)
    sh(['symbolic-ref', 'refs/heads/alias', 'refs/heads/regatta/third'], repo)
    const report = await scanStorage(d)
    expect(rowOf(report, 'first').state).toBe('merged')
    expect(rowOf(report, 'second').state).toBe('merged')
    expect(rowOf(report, 'third').state).toBe('unpublished')
  }, 30000)

  it('keeps all affected lanes when the shared history check fails', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-history-error-')
    addWorktree(repo, worktreesDir, 'proj', 'one')
    addWorktree(repo, worktreesDir, 'proj', 'two')
    const shim = wrapGit('if [ "$sub" = rev-list ]; then exit 1; fi')
    try {
      const rows = (await scanStorage(deps({ worktreesDir }))).leftovers
      expect(rows).toHaveLength(2)
      for (const row of rows) expect(row).toMatchObject({ state: 'unknown', removable: false })
    } finally {
      shim.stop()
    }
  }, 30000)

  it('sees a commit made while git is listing files, before the shared history check', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-late-commit-')
    addWorktree(repo, worktreesDir, 'proj', 'one')
    addWorktree(repo, worktreesDir, 'proj', 'two')
    const shim = wrapGit(`if [ "$sub" = status ] && [ "\${PWD##*/}" = one ]; then
  '${REAL_GIT}' -c user.name=Test -c user.email=test@regatta.local commit --allow-empty -qm late || exit 1
fi`)
    try {
      const report = await scanStorage(deps({ worktreesDir }))
      expect(rowOf(report, 'one').state).toBe('unpublished')
      expect(rowOf(report, 'two').state).toBe('merged')
    } finally {
      shim.stop()
    }
  }, 30000)

  it('keeps a lane whose branch gets a new name between its own checks and the history check', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-renamed-')
    const lane = addWorktree(repo, worktreesDir, 'proj', 'one')
    sh([...IDENTITY, 'commit', '--allow-empty', '-m', 'only here'], lane)
    const shim = wrapGit(`if [ "$sub" = for-each-ref ]; then '${REAL_GIT}' branch -m regatta/one regatta/new 2>/dev/null; fi`)
    try {
      const row = rowOf(await scanStorage(deps({ worktreesDir })), 'one')
      expect(row).toMatchObject({ state: 'unknown', removable: false })
      expect(row.reason).toContain('renamed')
    } finally {
      shim.stop()
    }
    expect(rowOf(await scanStorage(deps({ worktreesDir })), 'one')).toMatchObject({ branch: 'regatta/new', state: 'unpublished' })
  }, 30000)

  it('keeps the branch, commit and operation checks when a repository path contains a newline', async () => {
    const root = makeRepo()
    const repo = join(temp('regatta-storage-repo-parent-'), 'two\nlines')
    renameSync(root, repo)
    const worktreesDir = temp('regatta-storage-newline-')
    const lane = addWorktree(repo, worktreesDir, 'proj', 'newline')
    sh([...IDENTITY, 'commit', '--allow-empty', '-m', 'only here'], lane)
    writeFileSync(join(sh(['rev-parse', '--git-dir'], lane).trim(), 'BISECT_LOG'), 'started')
    const row = rowOf(await scanStorage(deps({ worktreesDir })), 'newline')
    expect(row).toMatchObject({ repo: realpathSync(repo), branch: 'regatta/newline', state: 'unsaved-unpublished' })
  }, 30000)

  it('lists an unused worktree as removable and leaves out one that is in use', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-left-wt-')
    const keep = addWorktree(repo, worktreesDir, 'proj', 'keep')
    addWorktree(repo, worktreesDir, 'proj', 'gone')

    const report = await scanStorage(deps({ worktreesDir, inUse: () => [keep] }))
    expect(names(report)).toEqual(['gone'])

    const leftover = rowOf(report, 'gone')
    expect(leftover.branch).toBe('regatta/gone')
    expect(leftover.repo).toBe(realpathSync(repo))
    expect(leftover.removable).toBe(true)
    expect(leftover.reason).toBeNull()
    expect(leftover.bytes).toBeGreaterThan(0)
    expect(leftover.changedAt).toBeTypeOf('number')
  }, 30000)

  it('shows the branch name when a tag shares it, and keeps slashes in it', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-tag-wt-')
    addWorktree(repo, worktreesDir, 'proj', 'tagged')
    addWorktree(repo, worktreesDir, 'proj', 'slashes', 'heads/topic')
    sh(['tag', 'regatta/tagged'], repo)

    const report = await scanStorage(deps({ worktreesDir }))
    expect(rowOf(report, 'tagged').branch).toBe('regatta/tagged')
    expect(rowOf(report, 'slashes').branch).toBe('heads/topic')
  }, 30000)

  it('counts a folder inside a worktree that is in use as the worktree being in use', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-left-sub-')
    const used = addWorktree(repo, worktreesDir, 'proj', 'used')
    mkdirSync(join(used, 'deep'))
    addWorktree(repo, worktreesDir, 'proj', 'free')
    const report = await scanStorage(deps({ worktreesDir, inUse: () => [join(used, 'deep')] }))
    expect(names(report)).toEqual(['free'])
  }, 30000)

  it('lists worktrees at the two depths Regatta uses and nothing deeper, and never follows a link', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-left-shape-')
    // The panes' shape: <repo folder>/<name>.
    addWorktree(repo, worktreesDir, 'proj', 'real')
    // The shape heats, night watch and flows make: directly in the folder, on a branch or detached.
    const lane = join(worktreesDir, 'heat-7-claude')
    sh(['worktree', 'add', '-b', 'regatta/heat-7-claude', lane, 'HEAD'], repo)
    sh(['worktree', 'add', '--detach', join(worktreesDir, 'flow-9'), 'HEAD'], repo)
    // Not worktrees: a plain folder, and a worktree one level too deep.
    mkdirSync(join(worktreesDir, 'proj', 'plain'))
    writeFileSync(join(worktreesDir, 'proj', 'plain', 'file.txt'), 'not a worktree\n')
    addWorktree(repo, join(worktreesDir, 'proj'), 'group', 'deep')
    // A worktree is never entered: one made inside another is not listed, at either depth.
    sh(['worktree', 'add', '-b', 'regatta/inside-lane', join(lane, 'inner'), 'HEAD'], repo)
    sh(['worktree', 'add', '-b', 'regatta/inside-pane', join(worktreesDir, 'proj', 'real', 'inner'), 'HEAD'], repo)
    // A repository of someone's own is not a folder of worktrees, whatever is inside it.
    sh(['init', '-q', '-b', 'main', join(worktreesDir, 'a-repository')], worktreesDir)
    sh(['worktree', 'add', '-b', 'regatta/inside-repository', join(worktreesDir, 'a-repository', 'inner'), 'HEAD'], repo)
    // Worktrees that live elsewhere, reached through links at both depths and through a linked folder.
    const elsewhere = temp('regatta-storage-left-elsewhere-')
    const outside = addWorktree(repo, elsewhere, 'outside', 'away')
    symlinkSync(outside, join(worktreesDir, 'proj', 'linked'))
    symlinkSync(outside, join(worktreesDir, 'linked-lane'))
    symlinkSync(join(elsewhere, 'outside'), join(worktreesDir, 'linked-repo-folder'))
    // And aliases of worktrees that are in the folder: listed once, under their own name.
    symlinkSync(lane, join(worktreesDir, 'alias-of-lane'))
    symlinkSync(join(worktreesDir, 'proj', 'real'), join(worktreesDir, 'proj', 'alias-of-real'))

    const report = await scanStorage(deps({ worktreesDir }))
    expect(names(report)).toEqual(['flow-9', 'heat-7-claude', 'real'])
    expect(rowOf(report, 'heat-7-claude')).toMatchObject({ branch: 'regatta/heat-7-claude', repo: realpathSync(repo), removable: true, reason: null })
    expect(rowOf(report, 'flow-9')).toMatchObject({ branch: null, repo: realpathSync(repo) })
  }, 60000)

  it('keeps the rows in a stable order', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-left-order-')
    addWorktree(repo, worktreesDir, 'proj', 'charlie')
    addWorktree(repo, worktreesDir, 'proj', 'alpha')
    addWorktree(repo, worktreesDir, 'other', 'zulu')
    addWorktree(repo, worktreesDir, 'proj', 'bravo')
    // A folder 'a' with a worktree 'z' in it, and a worktree 'a-b' next to it: '-' sorts before '/'.
    addWorktree(repo, worktreesDir, 'a', 'z')
    sh(['worktree', 'add', '-b', 'regatta/a-b', join(worktreesDir, 'a-b'), 'HEAD'], repo)
    const report = await scanStorage(deps({ worktreesDir }))
    expect(report.leftovers.map((l) => l.path)).toEqual([...report.leftovers.map((l) => l.path)].sort())
    expect(names(report).sort()).toEqual(['a-b', 'alpha', 'bravo', 'charlie', 'z', 'zulu'])
  }, 60000)

  it('never follows a symlink inside a worktree when measuring', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-sym-wt-')
    const outside = temp('regatta-storage-sym-outside-')
    fileWithBytes(join(outside, 'big.bin'), 50_000)
    const path = addWorktree(repo, worktreesDir, 'proj', 'linky')
    // A link to a folder that lives far outside the worktree.
    symlinkSync(outside, join(path, 'escape'))

    const report = await scanStorage(deps({ worktreesDir }))
    // The two committed files only; the 50 KB behind the symlink is not counted.
    expect(rowOf(report, 'linky').bytes).toBeLessThan(10_000)
  }, 30000)
})


describe('scanStorage scan sharing', () => {
  it('shares one in-flight scan instead of running several at once', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-share-scan-')
    addWorktree(repo, worktreesDir, 'proj', 'one')
    const shim = logGit('if [ "$sub" = worktree ] && [ "$sub2" = list ]; then sleep 1; fi')
    try {
      const d = deps({ worktreesDir })
      const reports = await Promise.all([scanStorage(d), scanStorage(d), scanStorage(d)])
      expect(new Set(reports.map((report) => report.scanId)).size).toBe(1)
      expect(shim.calls().filter(([cmd, sub]) => cmd === 'worktree' && sub === 'list')).toHaveLength(1)
    } finally {
      shim.stop()
    }
  }, 30000)

  it('makes a scan that cannot use the running answer wait its turn', async () => {
    const firstRepo = makeRepo()
    const secondRepo = makeRepo()
    const firstTrees = temp('regatta-storage-first-scan-')
    const secondTrees = temp('regatta-storage-second-scan-')
    addWorktree(firstRepo, firstTrees, 'proj', 'one')
    addWorktree(secondRepo, secondTrees, 'proj', 'two')
    const shim = logGit('if [ "$sub" = worktree ] && [ "$sub2" = list ]; then sleep 1; fi')
    try {
      const first = scanStorage(deps({ worktreesDir: firstTrees }))
      const second = scanStorage(deps({ worktreesDir: secondTrees }))
      const calls = () => shim.calls().filter(([cmd, sub]) => cmd === 'worktree' && sub === 'list')
      for (let waited = 0; waited < 200 && calls().length === 0; waited++) {
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
      expect(calls()).toHaveLength(1)
      await new Promise((resolve) => setTimeout(resolve, 150))
      expect(calls()).toHaveLength(1)
      await Promise.all([first, second])
      expect(shim.calls().filter(([cmd, sub]) => cmd === 'worktree' && sub === 'list')).toHaveLength(2)
    } finally {
      shim.stop()
    }
  }, 30000)

  it('does not share a scan across a waiting saved pane appearing or closing', async () => {
    const { PaneList } = await import('./saved-panes')
    const { originalPaneFoldersInUse, storageInUse } = await import('./storage-in-use')
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-returned-scan-wt-')
    const lane = addWorktree(repo, worktreesDir, 'proj', 'saved')
    addWorktree(repo, worktreesDir, 'proj', 'other')
    const dataDir = temp('regatta-storage-returned-scan-data-')
    const list = new PaneList({ dir: dataDir, codexHome: () => dataDir })
    const d = deps({ dataDir, worktreesDir })
    d.inUse = () => storageInUse({ openPanes: [], savedPaneFolders: [], waitingPanes: list.list(), engines: [] })
    d.inUseOriginal = () => originalPaneFoldersInUse({ savedPaneFolders: [], waitingPanes: list.list() })
    const gateDir = temp('regatta-storage-returned-scan-gate-')
    const goFirst = join(gateDir, 'first-go')
    const waitingFirst = join(gateDir, 'first-waiting')
    const phaseTwo = join(gateDir, 'second-phase')
    const goSecond = join(gateDir, 'second-go')
    const waitingSecond = join(gateDir, 'second-waiting')
    const shim = logGit(`if [ "$sub" = worktree ] && [ "$sub2" = list ]; then
      if [ ! -e '${goFirst}' ]; then
        touch '${waitingFirst}'
        n=0; while [ ! -e '${goFirst}' ] && [ $n -lt 100 ]; do n=$((n+1)); sleep 0.05; done
      elif [ -e '${phaseTwo}' ] && [ ! -e '${goSecond}' ]; then
        touch '${waitingSecond}'
        n=0; while [ ! -e '${goSecond}' ] && [ $n -lt 100 ]; do n=$((n+1)); sleep 0.05; done
      fi
    fi`)
    try {
      const before = scanStorage(d)
      await vi.waitUntil(() => existsSync(waitingFirst), { timeout: 10_000, interval: 10 })
      const pane = { cwd: lane, worktree: lane, agent: 'shell' as const, setupDone: true, branch: 'regatta/saved', chat: null, account: null, unsure: false, begun: false, lastUsed: 1 }
      list.bringBack([{ id: 'returned', pane }])
      const protectedScan = scanStorage(d)
      writeFileSync(goFirst, 'go\n')
      const [beforeReport, protectedReport] = await Promise.all([before, protectedScan])
      expect(names(beforeReport)).toEqual(['other', 'saved'])
      expect(protectedReport.scanId).not.toBe(beforeReport.scanId)
      expect(names(protectedReport)).toEqual(['other'])

      writeFileSync(phaseTwo, 'on\n')
      const whileWaiting = scanStorage(d)
      await vi.waitUntil(() => existsSync(waitingSecond), { timeout: 10_000, interval: 10 })
      expect(list.closed('returned')).toBe(true)
      const afterClose = scanStorage(d)
      writeFileSync(goSecond, 'go\n')
      const [waitingReport, closedReport] = await Promise.all([whileWaiting, afterClose])
      expect(names(waitingReport)).toEqual(['other'])
      expect(closedReport.scanId).not.toBe(waitingReport.scanId)
      expect(names(closedReport)).toEqual(['other', 'saved'])
    } finally {
      writeFileSync(goFirst, 'go\n')
      writeFileSync(goSecond, 'go\n')
      shim.stop()
      list.finish()
    }
  }, 30000)

  it('reopens Storage with fresh commits and sizes during a running scan', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-reopen-scan-')
    const lane = addWorktree(repo, worktreesDir, 'proj', 'one')
    const d = deps({ worktreesDir })
    const gateDir = temp('regatta-storage-reopen-gate-')
    const gate = join(gateDir, 'go')
    const shim = wrapGit(gitWaitsBySignal('[ "$sub" = rev-list ]', gate))
    const events: StorageMeasurement[] = []
    try {
      const first = scanStorage(d, { background: true, onMeasured: (event) => events.push(event) })
      await vi.waitUntil(() => existsSync(`${gate}.once`), { timeout: 10_000, interval: 10 })
      closeStorage()
      sh([...IDENTITY, 'commit', '--allow-empty', '-m', 'only here'], lane)
      const second = scanStorage(d, { background: true, onMeasured: (event) => events.push(event) })
      writeFileSync(gate, 'go\n')
      const [one, two] = await Promise.all([first, second])
      await waitForStorageMeasurements()
      expect(rowOf(two, 'one').state).toBe('unpublished')
      expect(two.scanId).not.toBe(one.scanId)
      expectEverySize(two, events.filter((event) => event.scanId === two.scanId))
    } finally {
      writeFileSync(gate, 'go\n')
      shim.stop()
    }
  }, 30000)


  it('runs only two scans for five opens while the first scan is blocked', async () => {
    const worktreesDir = temp('regatta-storage-queued-opens-')
    const lane = addWorktree(makeRepo(), worktreesDir, 'proj', 'one')
    const d = deps({ worktreesDir })
    const gate = join(temp('regatta-storage-opens-gate-'), 'go')
    const shim = logGit(gitWaitsBySignal('[ "$sub" = rev-list ]', gate))
    const events: StorageMeasurement[][] = [[], [], [], [], []]
    const open = (index: number) => scanStorage(d, { background: true, onMeasured: (event) => events[index]!.push(event) })
    try {
      const scans = [open(0)]
      await vi.waitUntil(() => existsSync(`${gate}.once`), { timeout: 10_000, interval: 10 })
      for (let i = 1; i < events.length; i++) {
        closeStorage()
        if (i === 4) sh([...IDENTITY, 'commit', '--allow-empty', '-m', 'only here'], lane)
        scans.push(open(i))
      }
      writeFileSync(gate, 'go\n')
      const reports = await Promise.all(scans)
      await waitForStorageMeasurements()
      expect(shim.calls().filter(([cmd, sub]) => cmd === 'worktree' && sub === 'list')).toHaveLength(2)
      expect(reports[0]!.scanId).not.toBe(reports[4]!.scanId)
      expect(rowOf(reports[4]!, 'one').state).toBe('unpublished')
      expect(events.slice(0, 4).flat()).toEqual([])
      expectEverySize(reports[4]!, events[4]!)
    } finally {
      writeFileSync(gate, 'go\n')
      shim.stop()
    }
  }, 30000)

  it('lists the lanes as they are when a move starts during an older scan', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-move-scan-wt-')
    const lane = addWorktree(repo, worktreesDir, 'proj', 'moving')
    const d = deps({ worktreesDir })
    const gateDir = temp('regatta-storage-move-scan-gate-')
    const scanGate = join(gateDir, 'scan-go')
    const repairGate = join(gateDir, 'repair-go')
    const shim = logGit([
      gitWaitsBySignal('[ "$sub" = worktree ] && [ "$sub2" = list ]', scanGate),
      gitWaitsBySignal('[ "$sub" = worktree ] && [ "$sub2" = repair ]', repairGate)
    ].join('\n'))
    const events: StorageMeasurement[] = []
    try {
      const older = scanStorage(d, { background: true, onMeasured: (event) => events.push(event) })
      await vi.waitUntil(() => shim.calls().some(([cmd, sub]) => cmd === 'worktree' && sub === 'list'), { timeout: 10_000, interval: 10 })
      const moving = removeWorktrees(d, [lane], { background: true, onMeasured: (event) => events.push(event) })
      await vi.waitUntil(() => shim.calls().some(([cmd, sub]) => cmd === 'worktree' && sub === 'repair'), { timeout: 10_000, interval: 10 })
      const fresh = scanStorage(d, { background: true, onMeasured: (event) => events.push(event) })
      writeFileSync(scanGate, 'go\n')
      const freshReport = await fresh
      writeFileSync(repairGate, 'go\n')
      const [olderReport, moveReport] = await Promise.all([older, moving])
      expect(moveReport.moved).toEqual([lane])
      expect(freshReport.scanId).not.toBe(olderReport.scanId)
      expect(freshReport.leftovers).toEqual([])
      await waitForStorageMeasurements()
      expectEverySize(freshReport, events)
    } finally {
      writeFileSync(scanGate, 'go\n')
      writeFileSync(repairGate, 'go\n')
      shim.stop()
    }
  }, 30000)

  it('lists the trash as it is when emptying starts during an older scan', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-empty-scan-wt-')
    const lane = addWorktree(repo, worktreesDir, 'proj', 'emptying')
    addWorktree(repo, worktreesDir, 'proj', 'staying')
    const d = deps({ worktreesDir })
    const moved = await removeWorktrees(d, [lane])
    expect(moved.moved).toEqual([lane])
    expect(await listTrash(d.worktreesDir)).toHaveLength(1)

    const gateDir = temp('regatta-storage-empty-scan-gate-')
    const scanGate = join(gateDir, 'scan-go')
    const emptyGate = join(gateDir, 'empty-go')
    const shim = logGit([
      gitWaitsBySignal('[ "$sub" = worktree ] && [ "$sub2" = list ]', scanGate),
      gitWaitsBySignal('[ "$sub" = update-ref ] && [ "${allargs##*--stdin -z*}" != "$allargs" ]', emptyGate)
    ].join('\n'))
    const events: StorageMeasurement[] = []
    try {
      const older = scanStorage(d, { background: true, onMeasured: (event) => events.push(event) })
      await vi.waitUntil(() => shim.calls().some(([cmd, sub]) => cmd === 'worktree' && sub === 'list'), { timeout: 10_000, interval: 10 })
      const emptying = emptyListedTrash(d, { background: true, onMeasured: (event) => events.push(event) })
      await vi.waitUntil(
        () => shim.calls().some((args) => args[0] === 'update-ref' && args[1] === '--no-deref' && args[2] === '--stdin' && args[3] === '-z'),
        { timeout: 10_000, interval: 10 }
      )
      const fresh = scanStorage(d, { background: true, onMeasured: (event) => events.push(event) })
      writeFileSync(scanGate, 'go\n')
      const freshReport = await fresh
      writeFileSync(emptyGate, 'go\n')
      const [olderReport, emptyResult] = await Promise.all([older, emptying])
      expect(emptyResult.outcomes.some((outcome) => outcome.status === 'deleted')).toBe(true)
      expect(freshReport.scanId).not.toBe(olderReport.scanId)
      expect(freshReport.trash).toEqual([])
      await waitForStorageMeasurements()
      expectEverySize(freshReport, events)
    } finally {
      writeFileSync(scanGate, 'go\n')
      writeFileSync(emptyGate, 'go\n')
      shim.stop()
    }
  }, 30000)

  it('keeps measuring a reopened list when the move answer cannot measure', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-reopen-move-wt-')
    const lane = addWorktree(repo, worktreesDir, 'proj', 'moving')
    const dataDir = temp('regatta-storage-reopen-move-data-')
    const chats = join(dataDir, 'chats')
    mkdirSync(chats, { recursive: true })
    for (let index = 0; index < 20_000; index++) {
      const target = join(chats, `f${String(index).padStart(5, '0')}`)
      if (index % 1000 === 0) writeFileSync(target, 'x')
      else linkSync(join(chats, `f${String(Math.floor(index / 1000) * 1000).padStart(5, '0')}`), target)
    }
    const d = deps({ dataDir, worktreesDir })
    const gateDir = temp('regatta-storage-reopen-move-gate-')
    const repairGate = join(gateDir, 'repair-go')
    const shim = logGit(gitWaitsBySignal('[ "$sub" = worktree ] && [ "$sub2" = repair ]', repairGate))
    const events: StorageMeasurement[] = []
    try {
      const moving = removeWorktrees(d, [lane], { background: true, onMeasured: (event) => events.push(event) })
      await vi.waitUntil(() => shim.calls().some(([cmd, sub]) => cmd === 'worktree' && sub === 'repair'), { timeout: 10_000, interval: 10 })
      closeStorage()
      const fresh = scanStorage(d, { background: true, onMeasured: (event) => events.push(event) })
      const freshReport = await fresh
      await vi.waitUntil(() => events.length > 0, { timeout: 10_000, interval: 10 })
      writeFileSync(repairGate, 'go\n')
      const moveReport = await moving
      expect(moveReport.moved).toEqual([lane])
      await waitForStorageMeasurements()
      expectEverySize(freshReport, events)
    } finally {
      writeFileSync(repairGate, 'go\n')
      shim.stop()
    }
  }, 30000)
})

describe('scanStorage git answer limits', () => {
  it('can still judge every lane when a tag is named HEAD', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-head-tag-')
    addWorktree(repo, worktreesDir, 'proj', 'plain')
    sh(['update-ref', 'refs/tags/HEAD', 'HEAD'], repo)
    const row = rowOf(await scanStorage(deps({ worktreesDir })), 'plain')
    expect([row.state, row.branch, row.removable]).toEqual(['merged', 'regatta/plain', true])
  })

  it('keeps a lane with a missing commit without holding back the others', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-missing-commit-')
    addWorktree(repo, worktreesDir, 'proj', 'healthy')
    const lane = addWorktree(repo, worktreesDir, 'proj', 'damaged')
    for (const text of ['lost', 'later']) sh([...IDENTITY, 'commit', '-q', '--allow-empty', '-m', text], lane)
    const lost = sh(['rev-parse', 'HEAD~1'], lane).trim()
    rmSync(join(repo, '.git', 'objects', lost.slice(0, 2), lost.slice(2)), { force: true })
    const report = await scanStorage(deps({ worktreesDir }))
    expect([rowOf(report, 'damaged').state, rowOf(report, 'damaged').removable]).toEqual(['unknown', false])
    expect([rowOf(report, 'healthy').state, rowOf(report, 'healthy').removable]).toEqual(['merged', true])
  })

  it('keeps a lane when a storage question outside history passes fifteen seconds', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-slow-config-')
    addWorktree(repo, worktreesDir, 'proj', 'slow-config')
    const marker = join(temp('regatta-storage-config-marker-'), 'slowed')
    const shim = wrapGit(`if [ "$sub" = config ] && [ "$sub2" = -z ] && [ ! -e '${marker}' ]; then touch '${marker}'; sleep 20; fi`)
    try {
      const row = rowOf(await scanStorage(deps({ worktreesDir })), 'slow-config')
      expect(row.state).toBe('unknown')
      expect(row.removable).toBe(false)
      expect(row.reason).toBe('git did not answer in time, so it was kept. Scan again.')
    } finally {
      shim.stop()
    }
  }, 45000)

  it('lets a history question answer after fifteen seconds', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-slow-history-')
    addWorktree(repo, worktreesDir, 'proj', 'slow-history')
    const marker = join(temp('regatta-storage-history-marker-'), 'slowed')
    const shim = wrapGit(`if [ "$sub" = rev-list ] && [ ! -e '${marker}' ]; then touch '${marker}'; sleep 16; fi`)
    try {
      const row = rowOf(await scanStorage(deps({ worktreesDir })), 'slow-history')
      expect(row.state).toBe('merged')
      expect(row.removable).toBe(true)
    } finally {
      shim.stop()
    }
  }, 45000)
})

describe('scanStorage worktree state', () => {
  it('says when a lane is merged or has nothing new', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-state-merged-')
    const lane = addWorktree(repo, worktreesDir, 'proj', 'merged')
    sh([...IDENTITY, 'commit', '--allow-empty', '-m', 'lane work'], lane)
    sh(['merge', '--ff-only', 'regatta/merged'], repo)

    const row = rowOf(await scanStorage(deps({ worktreesDir })), 'merged')
    expect(row.state).toBe('merged')
    expect(row.removable).toBe(true)
  }, 30000)

  it('never calls a lane with a checked-out submodule merged', async () => {
    const inner = temp('regatta-storage-inner-repo-')
    sh(['init', '-b', 'main'], inner)
    writeFileSync(join(inner, 'README.md'), '# inner\n')
    sh(['add', '.'], inner)
    sh([...IDENTITY, 'commit', '-m', 'inner first'], inner)
    const repo = makeRepo()
    sh(['-c', 'protocol.file.allow=always', 'submodule', 'add', inner, 'modules/inner'], repo)
    sh([...IDENTITY, 'commit', '-m', 'add inner submodule'], repo)
    const worktreesDir = temp('regatta-storage-state-submodule-')
    const lane = addWorktree(repo, worktreesDir, 'proj', 'with-submodule')
    sh(['-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', 'modules/inner'], lane)
    const checkedOut = join(lane, 'modules', 'inner')
    writeFileSync(join(checkedOut, 'inside.txt'), 'work inside the submodule\n')
    sh(['add', 'inside.txt'], checkedOut)
    sh([...IDENTITY, 'commit', '-m', 'inside only'], checkedOut)
    writeFileSync(join(checkedOut, 'loose.txt'), 'not committed inside\n')

    const row = rowOf(await scanStorage(deps({ worktreesDir })), 'with-submodule')
    expect(row.state).toBe('unknown')
    expect(row.removable).toBe(false)
    expect(row.reason).toContain('kept')
  }, 30000)

  it('reads a checked-out submodule at the end of a very large index', async () => {
    const huge = addHugeIndexLane(true)

    const row = rowOf(await scanStorage(deps({ worktreesDir: huge.worktreesDir })), huge.name)
    expect(row.state).toBe('unknown')
    expect(row.removable).toBe(false)
    expect(row.reason).not.toContain('could not list the index')
  }, 60000)

  it('still reads a very large index without a submodule as merged', async () => {
    const huge = addHugeIndexLane(false)

    expect(rowOf(await scanStorage(deps({ worktreesDir: huge.worktreesDir })), huge.name)).toMatchObject({
      state: 'merged',
      removable: true,
      ignoredFiles: []
    })
  }, 60000)

  it('says when a lane has unsaved changes, commits nobody else has, or both', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-state-kinds-')
    const unsaved = addWorktree(repo, worktreesDir, 'proj', 'unsaved')
    writeFileSync(join(unsaved, 'notes.txt'), 'not committed\n')
    const unpublished = addWorktree(repo, worktreesDir, 'proj', 'unpublished')
    sh([...IDENTITY, 'commit', '--allow-empty', '-m', 'only here'], unpublished)
    const both = addWorktree(repo, worktreesDir, 'proj', 'both')
    sh([...IDENTITY, 'commit', '--allow-empty', '-m', 'only here too'], both)
    writeFileSync(join(both, 'notes.txt'), 'not committed either\n')
    const ignored = addWorktree(repo, worktreesDir, 'proj', 'ignored')
    writeFileSync(join(ignored, 'notes.log'), 'ignored but not committed\n')

    const report = await scanStorage(deps({ worktreesDir }))
    expect(rowOf(report, 'unsaved').state).toBe('unsaved')
    expect(rowOf(report, 'unpublished').state).toBe('unpublished')
    expect(rowOf(report, 'both').state).toBe('unsaved-unpublished')
    expect(rowOf(report, 'ignored').state).toBe('ignored')
    expect(rowOf(report, 'ignored').ignoredFiles).toEqual(['notes.log'])
    // Moving to trash preserves those files and commits, so the rows may still be chosen by hand.
    expect(rowOf(report, 'unsaved').removable).toBe(true)
    expect(rowOf(report, 'unpublished').removable).toBe(true)
    expect(rowOf(report, 'both').removable).toBe(true)
    expect(rowOf(report, 'ignored').removable).toBe(true)
  }, 30000)

  it.skipIf(process.platform !== 'darwin')('does not call the node_modules copy Regatta provided unsaved work', async () => {
    const repo = makeRepo('node_modules/\n')
    mkdirSync(join(repo, 'node_modules', 'pkg'), { recursive: true })
    writeFileSync(join(repo, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1\n')
    const worktreesDir = temp('regatta-storage-state-modules-')
    const lane = addWorktree(repo, worktreesDir, 'proj', 'with-modules')
    const provided = await provideModules(repo, lane)
    expect(provided.clone).not.toBeNull()

    expect(rowOf(await scanStorage(deps({ worktreesDir })), 'with-modules').state).toBe('merged')
  }, 60000)

  it('sees work that git status leaves out by itself, and an unfinished git operation', async () => {
    const repo = makeRepo()
    writeFileSync(join(repo, 'caf\u00e9.txt'), 'first\n')
    writeFileSync(join(repo, 'plain.txt'), 'first\n')
    sh(['add', '.'], repo)
    sh([...IDENTITY, 'commit', '-m', 'two files'], repo)
    const worktreesDir = temp('regatta-storage-state-hidden-')
    const lane = (name: string): string => addWorktree(repo, worktreesDir, 'proj', name)
    const edited = 'edited!\n'
    for (const flag of ['skip-worktree', 'assume-unchanged']) {
      const path = lane(flag)
      sh(['update-index', `--${flag}`, 'plain.txt'], path)
      writeFileSync(join(path, 'plain.txt'), edited)
      sh(['update-index', `--${flag}`, 'plain.txt'], lane(`${flag}-same`))
    }
    const accent = lane('accent')
    sh(['update-index', '--skip-worktree', 'caf\u00e9.txt'], accent)
    writeFileSync(join(accent, 'caf\u00e9.txt'), edited)
    const gone = lane('flagged-gone')
    sh(['update-index', '--skip-worktree', 'plain.txt'], gone)
    rmSync(join(gone, 'plain.txt'))
    const bisect = lane('bisect')
    sh(['bisect', 'start'], bisect)
    const merge = lane('merge')
    sh(['branch', 'side', 'HEAD~1'], repo)
    sh([...IDENTITY, 'commit', '--allow-empty', '-m', 'main goes on'], repo)
    const side = sh([...IDENTITY, 'commit-tree', '-p', 'side', '-m', 'side', 'side^{tree}'], repo).trim()
    sh([...IDENTITY, 'merge', '-s', 'ours', '--no-commit', '--no-ff', side], merge)

    const report = await scanStorage(deps({ worktreesDir }))
    const states = Object.fromEntries(report.leftovers.map((row) => [basename(row.path), row.state]))
    expect(states).toEqual({
      'skip-worktree': 'unsaved',
      'skip-worktree-same': 'merged',
      'assume-unchanged': 'unsaved',
      'assume-unchanged-same': 'merged',
      accent: 'unsaved',
      'flagged-gone': 'unsaved',
      bisect: 'unsaved',
      merge: 'unsaved'
    })
  }, 60000)

  it('counts an unwatched deletion, mode or type change but allows an absent sparse path', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-unwatched-')
    mkdirSync(join(repo, 'other'))
    writeFileSync(join(repo, 'other', 'file'), 'tracked')
    sh(['add', '.'], repo)
    sh([...IDENTITY, 'commit', '-m', 'a nested file'], repo)
    for (const flag of ['assume-unchanged', 'skip-worktree']) {
      for (const change of ['mode', 'link', 'removed']) {
        const lane = addWorktree(repo, worktreesDir, 'proj', flag + change)
        const file = join(lane, 'README.md')
        sh(['update-index', '--' + flag, 'README.md'], lane)
        if (change === 'mode') chmodSync(file, 0o755)
        else {
          rmSync(file)
          if (change === 'link') symlinkSync(join(repo, 'README.md'), file)
        }
      }
    }
    const sparse = addWorktree(repo, worktreesDir, 'proj', 'sparse')
    sh(['sparse-checkout', 'set', '--cone', '--sparse-index', 'src'], sparse)
    expect(existsSync(join(sparse, 'other', 'file'))).toBe(false)
    const { leftovers } = await scanStorage(deps({ worktreesDir }))
    expect(leftovers.map((l) => l.state)).toEqual([...Array(6).fill('unsaved'), 'merged'])
  }, 60000)

  it('sees new files when git is told not to show untracked ones', async () => {
    const repo = makeRepo()
    sh(['config', 'status.showUntrackedFiles', 'no'], repo)
    const worktreesDir = temp('regatta-storage-state-show-untracked-')
    writeFileSync(join(addWorktree(repo, worktreesDir, 'proj', 'new-file'), 'notes.txt'), 'only here\n')

    expect(rowOf(await scanStorage(deps({ worktreesDir })), 'new-file').state).toBe('unsaved')
  }, 30000)

  it.skipIf(process.getuid?.() === 0)('keeps the state unknown when git cannot look into a folder', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-state-closed-')
    const closed = join(addWorktree(repo, worktreesDir, 'proj', 'closed'), 'closed')
    mkdirSync(closed)
    writeFileSync(join(closed, 'notes.txt'), 'only here\n')
    chmodSync(closed, 0o000)
    try {
      expect(rowOf(await scanStorage(deps({ worktreesDir })), 'closed')).toMatchObject({ state: 'unknown', removable: false })
    } finally {
      chmodSync(closed, 0o755)
    }
  }, 30000)

  it('does not take another name for the same branch as a second holder of its commits', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-state-alias-')
    sh([...IDENTITY, 'commit', '--allow-empty', '-m', 'only here'], addWorktree(repo, worktreesDir, 'proj', 'aliased'))
    sh(['symbolic-ref', 'refs/heads/alias', 'refs/heads/regatta/aliased'], repo)

    expect(rowOf(await scanStorage(deps({ worktreesDir })), 'aliased').state).toBe('unpublished')
  }, 30000)

  it('does not count ignored node_modules folders at any depth as work', async () => {
    const repo = makeRepo('node_modules/\n')
    const worktreesDir = temp('regatta-storage-state-any-modules-')
    const root = addWorktree(repo, worktreesDir, 'proj', 'root-modules')
    mkdirSync(join(root, 'node_modules', 'pkg'), { recursive: true })
    writeFileSync(join(root, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1\n')
    const nested = addWorktree(repo, worktreesDir, 'proj', 'nested-modules')
    mkdirSync(join(nested, 'packages', 'app', 'node_modules', 'pkg'), { recursive: true })
    writeFileSync(join(nested, 'packages', 'app', 'node_modules', 'pkg', 'index.js'), 'module.exports = 1\n')

    const report = await scanStorage(deps({ worktreesDir }))
    expect(rowOf(report, 'root-modules')).toMatchObject({ state: 'merged', ignoredFiles: [] })
    expect(rowOf(report, 'nested-modules')).toMatchObject({ state: 'merged', ignoredFiles: [] })
  }, 30000)

  it('counts an untracked node_modules folder git does not ignore as unsaved work', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-state-unignored-modules-')
    const lane = addWorktree(repo, worktreesDir, 'proj', 'unignored-modules')
    mkdirSync(join(lane, 'node_modules', 'pkg'), { recursive: true })
    writeFileSync(join(lane, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1\n')

    expect(rowOf(await scanStorage(deps({ worktreesDir })), 'unignored-modules')).toMatchObject({ state: 'unsaved', ignoredFiles: [] })
  }, 30000)

  it('does not treat node_modules as derived when only files inside it are ignored', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-state-modules-log-')
    const lane = addWorktree(repo, worktreesDir, 'proj', 'modules-log')
    mkdirSync(join(lane, 'node_modules'))
    writeFileSync(join(lane, 'node_modules', 'debug.log'), 'a log, not installed dependencies\n')

    expect(rowOf(await scanStorage(deps({ worktreesDir })), 'modules-log')).toMatchObject({ state: 'ignored', ignoredFiles: ['node_modules/debug.log'] })
  }, 30000)

  it('does not treat a node_modules link as a derived folder', async () => {
    const repo = makeRepo('node_modules\n')
    const worktreesDir = temp('regatta-storage-state-linked-modules-')
    const lane = addWorktree(repo, worktreesDir, 'proj', 'linked-modules')
    const real = temp('regatta-storage-state-link-target-')
    writeFileSync(join(real, 'pkg.js'), 'module.exports = 1\n')
    symlinkSync(real, join(lane, 'node_modules'), 'dir')

    expect(rowOf(await scanStorage(deps({ worktreesDir })), 'linked-modules')).toMatchObject({ state: 'ignored', ignoredFiles: ['node_modules'] })
  }, 30000)

  it('does not treat node_modules as derived when git tracks files in it', async () => {
    const repo = makeRepo('node_modules/\n')
    mkdirSync(join(repo, 'node_modules'), { recursive: true })
    writeFileSync(join(repo, 'node_modules', 'keep.js'), 'tracked despite the ignore rule\n')
    sh(['add', '-f', 'node_modules/keep.js'], repo)
    sh([...IDENTITY, 'commit', '-m', 'track one modules file'], repo)
    const worktreesDir = temp('regatta-storage-state-tracked-modules-')
    const lane = addWorktree(repo, worktreesDir, 'proj', 'tracked-modules')
    mkdirSync(join(lane, 'node_modules', 'pkg'), { recursive: true })
    writeFileSync(join(lane, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1\n')

    const row = rowOf(await scanStorage(deps({ worktreesDir })), 'tracked-modules')
    expect(row.state).toBe('ignored')
    expect(row.ignoredFiles.length).toBeGreaterThan(0)
  }, 30000)

  it('does not treat node_modules as derived when a package in it is a git repository', async () => {
    const repo = makeRepo('node_modules/\n')
    const worktreesDir = temp('regatta-storage-state-modules-clone-')
    for (const [name, pkg] of [['plain', 'left'], ['scoped', '@me/left']] as const) {
      const clone = join(addWorktree(repo, worktreesDir, 'proj', name), 'node_modules', pkg)
      mkdirSync(clone, { recursive: true })
      sh(['init', '-b', 'main'], clone)
      sh([...IDENTITY, 'commit', '--allow-empty', '-m', 'only here'], clone)
    }

    const report = await scanStorage(deps({ worktreesDir }))
    for (const name of ['plain', 'scoped']) expect(rowOf(report, name)).toMatchObject({ state: 'ignored', ignoredFiles: ['node_modules'] })
  }, 30000)

  it.each(['ui/node_modules/formatter', '.pnpm/@s4+p4@1.0.0/node_modules/@s4/p4/node_modules/fork'])('keeps a nested checkout under node_modules: %s', async (pkg) => {
    const repo = makeRepo('node_modules/\n')
    const worktreesDir = temp('regatta-storage-state-transitive-clone-')
    const clone = join(addWorktree(repo, worktreesDir, 'proj', 'transitive-clone'), 'node_modules', pkg)
    mkdirSync(clone, { recursive: true })
    sh(['init', '-b', 'main'], clone)
    writeFileSync(join(clone, 'format.js'), 'module.exports = (x) => x\n')
    sh(['add', 'format.js'], clone)
    sh([...IDENTITY, 'commit', '-m', 'only here'], clone)

    const row = rowOf(await scanStorage(deps({ worktreesDir })), 'transitive-clone')
    expect(row).toMatchObject({ state: 'ignored', ignoredFiles: ['node_modules'], removable: true })
  }, 30000)

  it('keeps a fifth nested install unknown and does not descend through links', async () => {
    const repo = makeRepo('node_modules/\n')
    const worktreesDir = temp('regatta-storage-state-deep-')
    const modules = (name: string) => join(addWorktree(repo, worktreesDir, 'proj', name), 'node_modules')
    const four = 'pkg/node_modules/'.repeat(4)
    mkdirSync(join(modules('four'), four, 'leaf'), { recursive: true })
    mkdirSync(join(modules('five'), four, 'pkg/node_modules/leaf'), { recursive: true })
    const linked = modules('linked')
    mkdirSync(linked)
    symlinkSync(linked, join(linked, '@scope'), 'dir')
    const report = await scanStorage(deps({ worktreesDir }))
    expect(rowOf(report, 'four').state).toBe('merged')
    expect(rowOf(report, 'five')).toMatchObject({ state: 'unknown', removable: false })
    expect(rowOf(report, 'linked').state).toBe('merged')
  }, 30000)

  it('keeps a lane with a link loop in node_modules unknown', async () => {
    const repo = makeRepo('node_modules/\n')
    const worktreesDir = temp('regatta-storage-state-link-loop-')
    const modules = join(addWorktree(repo, worktreesDir, 'proj', 'link-loop'), 'node_modules')
    mkdirSync(modules)
    symlinkSync('loop', join(modules, 'loop'), 'dir')

    const row = rowOf(await scanStorage(deps({ worktreesDir })), 'link-loop')
    expect(row).toMatchObject({ state: 'unknown', removable: false })
  }, 30000)

  it('names node_modules when a package directly in it is a clone, also through a link, and not for ordinary installs', async () => {
    const repo = makeRepo('node_modules/\n')
    const worktreesDir = temp('regatta-storage-state-module-clones-')
    const lane = (name: string): string => addWorktree(repo, worktreesDir, 'proj', name)
    const cloneIn = (name: string, inside: string): void => {
      const clone = join(lane(name), inside)
      mkdirSync(clone, { recursive: true })
      sh(['init', '-b', 'main'], clone)
      writeFileSync(join(clone, '.gitignore'), '.env\n')
      writeFileSync(join(clone, '.env'), 'local only\n')
      sh(['add', '.gitignore'], clone)
      sh([...IDENTITY, 'commit', '-m', 'clone with an ignored env'], clone)
    }
    cloneIn('top-clone', 'node_modules/pkg')
    cloneIn('scope-clone', 'node_modules/@me/pkg')
    cloneIn('pnpm-clone', 'node_modules/.pnpm/pkg@1.0.0/node_modules/pkg')
    symlinkSync(join('.pnpm', 'pkg@1.0.0', 'node_modules', 'pkg'), join(worktreesDir, 'proj', 'pnpm-clone', 'node_modules', 'pkg'), 'dir')
    cloneIn('nested-clone', 'packages/a/node_modules/pkg')

    const plain = lane('plain-npm')
    mkdirSync(join(plain, 'node_modules', 'plain'), { recursive: true })
    writeFileSync(join(plain, 'node_modules', 'plain', 'index.js'), 'module.exports = 1\n')
    const pnpm = lane('plain-pnpm')
    const stored = join(pnpm, 'node_modules', '.pnpm', 'plain@1.0.0', 'node_modules', 'plain')
    mkdirSync(stored, { recursive: true })
    writeFileSync(join(stored, 'index.js'), 'module.exports = 1\n')
    symlinkSync(stored, join(pnpm, 'node_modules', 'plain'), 'dir')

    const outside = temp('regatta-storage-outside-linked-clone-')
    sh(['init', '-b', 'main'], outside)
    writeFileSync(join(outside, '.gitignore'), '.env\n')
    writeFileSync(join(outside, '.env'), 'outside only\n')
    sh(['add', '.gitignore'], outside)
    sh([...IDENTITY, 'commit', '-m', 'outside clone'], outside)
    const linked = lane('linked-outside')
    mkdirSync(join(linked, 'node_modules'), { recursive: true })
    symlinkSync(outside, join(linked, 'node_modules', 'linked'), 'dir')

    const report = await scanStorage(deps({ worktreesDir }))
    for (const name of ['top-clone', 'scope-clone', 'pnpm-clone', 'nested-clone', 'linked-outside']) {
      const row = rowOf(report, name)
      expect(row.state).toBe('ignored')
      expect(row.ignoredFiles.some((path) => path.endsWith('node_modules'))).toBe(true)
    }
    for (const name of ['plain-npm', 'plain-pnpm']) {
      expect(rowOf(report, name)).toMatchObject({ state: 'merged', removable: true, ignoredFiles: [] })
    }
  }, 30000)

  it('names up to two other ignored entries without calling them unsaved work', async () => {
    const repo = makeRepo('.env\ndist/\n*.log\n')
    const worktreesDir = temp('regatta-storage-state-ignored-names-')
    const lane = addWorktree(repo, worktreesDir, 'proj', 'ignored-names')
    writeFileSync(join(lane, '.env'), 'local only\n')
    mkdirSync(join(lane, 'dist'))
    writeFileSync(join(lane, 'dist', 'app.js'), 'built\n')
    writeFileSync(join(lane, 'debug.log'), 'third ignored name\n')

    const row = rowOf(await scanStorage(deps({ worktreesDir })), 'ignored-names')
    expect(row.state).toBe('ignored')
    expect(row.ignoredFiles).toHaveLength(2)
    expect(row.ignoredFiles).toContain('.env')
    expect(row.ignoredFiles.every((name) => ['.env', 'dist', 'debug.log'].includes(name))).toBe(true)
  }, 30000)

  it('stops checking ignored entries as soon as two names are known', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-state-ignored-stop-')
    const lane = addWorktree(repo, worktreesDir, 'proj', 'ignored-stop')
    for (let index = 0; index < 1_100; index++) writeFileSync(join(lane, `z${String(index).padStart(4, '0')}.log`), 'ignored\n')
    const shim = logGit()
    let row: LeftoverWorktree
    try {
      row = rowOf(await scanStorage(deps({ worktreesDir })), 'ignored-stop')
    } finally {
      shim.stop()
    }
    expect(row.state).toBe('ignored')
    expect(row.ignoredFiles).toHaveLength(2)
    const checks = shim.calls().filter((call) => call[0] === 'check-ignore')
    expect(checks.length).toBeLessThanOrEqual(1)
  }, 30000)

  it('keeps the state unknown when the ignored scan passes its time budget', async () => {
    const repo = makeRepo('node_modules/\n*.log\n')
    const worktreesDir = temp('regatta-storage-state-ignored-slow-')
    const lane = addWorktree(repo, worktreesDir, 'proj', 'ignored-slow')
    mkdirSync(join(lane, 'node_modules', 'pkg'), { recursive: true })
    writeFileSync(join(lane, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1\n')
    writeFileSync(join(lane, 'slow.log'), 'ignored\n')
    const shim = wrapGit(`if [ "$sub" = check-ignore ]; then sleep 4; fi
`)
    try {
      const row = rowOf(await scanStorage(deps({ worktreesDir })), 'ignored-slow')
      expect(row.state).toBe('unknown')
      expect(row.removable).toBe(false)
    } finally {
      shim.stop()
    }
  }, 30000)

  it('lists exact ignored names and keeps them when they appear after selection', async () => {
    const worktreesDir = temp('regatta-literal-')
    const d = deps({ worktreesDir })
    const repo = makeRepo('app/\\[id\\]/local.json\ndraft[[]1].json\nnotes?.txt\nwith space\nback\\\\slash\n')
    const names = ['app/[id]/local.json', 'draft[1].json', 'notes?.txt', 'notes*.txt', 'with space', 'back\\slash']
    const lanes = names.map((_, i) => addWorktree(repo, worktreesDir, 'proj', 'lane' + i))
    const before = await scanStorage(d)
    for (const [i, name] of names.entries()) {
      const lane = lanes[i]!
      mkdirSync(join(lane, 'app', '[id]'), { recursive: true })
      writeFileSync(join(lane, name), 'local work')
      expect(sh(['check-ignore', '-z', '--stdin'], lane, name + '\0')).toBe(name + '\0')
    }
    const after = await removeWorktrees(d, lanes, {}, Object.fromEntries(before.leftovers.map((l) => [l.path, l])))
    expect(after.moved).toEqual([])
    expect(after.leftovers.map((l) => l.ignoredFiles)).toEqual(names.map((name) => [name]))
  }, 60000)

  it('keeps an ignored file when git gives no answer for its name', async () => {
    const worktreesDir = temp('regatta-no-answer-')
    const lane = addWorktree(makeRepo(), worktreesDir, 'proj', 'quiet')
    writeFileSync(join(lane, 'draft.log'), 'notes')
    const shim = wrapGit('if [ "$sub" = check-ignore ]; then exit 1; fi')
    try {
      expect(rowOf(await scanStorage(deps({ worktreesDir })), 'quiet')).toMatchObject({ state: 'unknown', removable: false })
    } finally {
      shim.stop()
    }
  }, 30000)

  it('keeps control characters exact in ignored names', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-state-control-name-')
    const lane = addWorktree(repo, worktreesDir, 'proj', 'control-name')
    const name = 'control\n[ab]name.log'
    writeFileSync(join(lane, name), 'ignored\n')

    expect(rowOf(await scanStorage(deps({ worktreesDir })), 'control-name').ignoredFiles).toEqual([name])
  }, 30000)

  it('keeps ignored files as their own fact beside unsaved or unpublished work', async () => {
    const repo = makeRepo('.env\n')
    const worktreesDir = temp('regatta-storage-state-ignored-combinations-')
    const unsaved = addWorktree(repo, worktreesDir, 'proj', 'ignored-unsaved')
    writeFileSync(join(unsaved, '.env'), 'local only\n')
    writeFileSync(join(unsaved, 'notes.txt'), 'not committed\n')
    const unpublished = addWorktree(repo, worktreesDir, 'proj', 'ignored-unpublished')
    writeFileSync(join(unpublished, '.env'), 'local only\n')
    sh([...IDENTITY, 'commit', '--allow-empty', '-m', 'only here'], unpublished)
    const both = addWorktree(repo, worktreesDir, 'proj', 'ignored-both')
    writeFileSync(join(both, '.env'), 'local only\n')
    writeFileSync(join(both, 'notes.txt'), 'not committed either\n')
    sh([...IDENTITY, 'commit', '--allow-empty', '-m', 'only here too'], both)

    const report = await scanStorage(deps({ worktreesDir }))
    expect(rowOf(report, 'ignored-unsaved').state).toBe('unsaved-ignored')
    expect(rowOf(report, 'ignored-unpublished').state).toBe('unpublished-ignored')
    expect(rowOf(report, 'ignored-both').state).toBe('unsaved-unpublished-ignored')
  }, 30000)

  it.each(['status', 'rev-list'])('counts an unknown state as in use when git cannot answer %s', async (breaking) => {
    const repo = makeRepo()
    const worktreesDir = temp(`regatta-storage-state-unknown-${breaking}-`)
    addWorktree(repo, worktreesDir, 'proj', 'unknown')
    const shim = wrapGit(`if [ "$sub" = '${breaking}' ]; then exit 1; fi\n`)
    try {
      const row = rowOf(await scanStorage(deps({ worktreesDir })), 'unknown')
      expect(row.state).toBe('unknown')
      expect(row.removable).toBe(false)
      expect(row.reason).toContain('kept')
      expect(row.reason).toContain('Scan again to try once more.')
    } finally {
      shim.stop()
    }
  }, 30000)
})

describe('background size measurement', () => {
  it('measures a 200,000 file tree without making the scan wait, one folder at a time, and a new scan cancels the old one', async () => {
    const dataDir = temp('regatta-storage-huge-data-')
    const chats = join(dataDir, 'chats')
    mkdirSync(chats, { recursive: true })
    const firstFile = join(chats, 'f000000')
    writeFileSync(firstFile, 'x')
    for (let index = 1; index < 200_000; index++) {
      const target = join(chats, `f${String(index).padStart(6, '0')}`)
      if (index % 50_000 === 0) {
        writeFileSync(target, 'x')
      } else {
        const source = join(chats, `f${String(Math.floor(index / 50_000) * 50_000).padStart(6, '0')}`)
        linkSync(source, target)
      }
    }
    const worktreesDir = temp('regatta-storage-huge-wt-')
    const checkpointsDir = temp('regatta-storage-huge-cp-')
    const d = deps({ dataDir, worktreesDir, checkpointsDir })

    const firstEvents: { path: string; bytes: number | null }[] = []
    const first = await scanStorage(d, { background: true, onMeasured: (event) => firstEvents.push(event) })
    expect(first.items.find((item) => item.id === 'conversations')).toMatchObject({ bytes: null, changedAt: null, sizeState: 'measuring' })
    expect(first.leftovers).toEqual([])

    // Let the first scan start, then replace it before the huge folder can possibly finish.
    await vi.waitUntil(() => firstEvents.length > 0, { timeout: 10_000 })
    const secondEvents: { path: string; bytes: number | null; sizeState: string }[] = []
    const second = await scanStorage(d, { background: true, onMeasured: (event) => secondEvents.push(event) })
    expect(second.items.find((item) => item.id === 'conversations')?.sizeState).toBe('measuring')

    await vi.waitUntil(() => secondEvents.some((event) => event.path === chats), { timeout: 120_000, interval: 100 })
    await waitForStorageMeasurements()
    const huge = secondEvents.find((event) => event.path === chats)
    expect(huge).toMatchObject({ bytes: 200_000, sizeState: 'measured' })
    expect(firstEvents.some((event) => event.path === chats)).toBe(false)

    const order = secondEvents.map((event) => event.path)
    expect(order.indexOf(worktreesDir)).toBeLessThan(order.indexOf(checkpointsDir))
    expect(order.indexOf(checkpointsDir)).toBeLessThan(order.indexOf(chats))
  }, 180_000)

  it('stops measuring when asked', async () => {
    const dataDir = temp('regatta-storage-cancel-data-')
    const chats = join(dataDir, 'chats')
    mkdirSync(chats, { recursive: true })
    for (let index = 0; index < 2_000; index++) writeFileSync(join(chats, `f${index}`), 'x')
    const events: string[] = []
    await scanStorage(deps({ dataDir, worktreesDir: temp('regatta-storage-cancel-wt-') }), { background: true, onMeasured: (event) => events.push(event.path) })
    cancelStorageMeasurements()
    await waitForStorageMeasurements()
    const seen = events.length
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(events).toHaveLength(seen)
    expect(events).not.toContain(chats)
  }, 30000)

  it('adds up what it measured in a lane instead of walking the lane again, and the total stays the same number', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-once-wt-')
    const lanes = ['a', 'b'].map((name) => addWorktree(repo, worktreesDir, 'proj', name))
    lanes.push(addWorktree(repo, worktreesDir, '', 'heat-1-a'))
    const used = addWorktree(repo, worktreesDir, 'proj', 'used')
    lanes.forEach((lane, index) => fileWithBytes(join(lane, 'some.bin'), 10_000 * (index + 1)))
    fileWithBytes(join(used, 'used.bin'), 7)
    fileWithBytes(join(worktreesDir, 'loose.bin'), 3)
    // The trailing slash is another spelling of the same folder.
    const d = deps({ worktreesDir: `${worktreesDir}/`, inUse: () => [used] })
    const direct = await scanStorage(d)
    const total = direct.items.find((item) => item.id === 'worktrees')!

    const events: StorageMeasurement[] = []
    await scanStorage(d, {
      background: true,
      onMeasured: (event) => {
        events.push(event)
        // Only a second walk through a lane could see this file, whichever of the two comes first.
        for (const lane of lanes) if (event.path === lane || event.path === d.worktreesDir) fileWithBytes(join(lane, 'later.bin'), 1_000_000)
      }
    })
    await waitForStorageMeasurements()
    for (const leftover of direct.leftovers) expect(events.find((event) => event.path === leftover.path)?.bytes).toBe(leftover.bytes)
    expect(direct.leftovers).toHaveLength(3)
    expect(events.find((event) => event.path === d.worktreesDir)).toMatchObject({ bytes: total.bytes, changedAt: total.changedAt, sizeState: 'measured' })
  }, 30000)

  it('does not call the total measured when a lane in it could not be read', async () => {
    if (process.getuid?.() === 0) return
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-once-closed-')
    const lane = addWorktree(repo, worktreesDir, 'proj', 'closed')
    const closed = join(lane, 'private')
    mkdirSync(closed)
    chmodSync(closed, 0o000)
    const d = deps({ worktreesDir })
    const events: StorageMeasurement[] = []
    try {
      await scanStorage(d, { background: true, onMeasured: (event) => events.push(event) })
      await waitForStorageMeasurements()
      expect(events.find((event) => event.path === lane)).toMatchObject({ bytes: null, sizeState: 'unreadable' })
      expect(events.find((event) => event.path === worktreesDir)).toMatchObject({ bytes: null, sizeState: 'unreadable' })
    } finally {
      chmodSync(closed, 0o755)
    }
  }, 30000)

  it('does not call a folder measured when it can see names in it but not look at them', async () => {
    if (process.getuid?.() === 0) return
    const checkpointsDir = temp('regatta-storage-names-only-')
    const names = join(checkpointsDir, 'names')
    mkdirSync(names)
    fileWithBytes(join(names, 'big.bin'), 5000)
    chmodSync(names, 0o444)
    try {
      const report = await scanStorage(deps({ worktreesDir: temp('regatta-storage-names-only-wt-'), checkpointsDir }))
      expect(report.items.find((item) => item.id === 'checkpoints')).toMatchObject({ bytes: null, sizeState: 'unreadable' })
    } finally {
      chmodSync(names, 0o755)
    }
  }, 30000)

  it('does not say 0 bytes for a lane and a worktrees folder that went away after the list', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-away-wt-')
    const lane = addWorktree(repo, worktreesDir, 'proj', 'away')
    const d = deps({ worktreesDir })
    const events: StorageMeasurement[] = []
    await scanStorage(d, { background: true, onMeasured: (event) => events.push(event) })
    renameSync(worktreesDir, `${worktreesDir}-away`)
    dirs.push(`${worktreesDir}-away`)
    await waitForStorageMeasurements()
    for (const path of [lane, worktreesDir]) expect(events.find((event) => event.path === path)).toMatchObject({ bytes: null, sizeState: 'unreadable' })
    // Videos never existed, so that one is still an empty folder.
    expect(events.find((event) => event.path === join(d.dataDir, 'videos'))).toMatchObject({ bytes: 0, sizeState: 'measured' })
  }, 30000)

  it('does not measure for a section that closed, not even when the list or the move ends after that', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-closed-wt-')
    const lane = addWorktree(repo, worktreesDir, 'proj', 'lane')
    const d = deps({ worktreesDir })
    const events: StorageMeasurement[] = []
    const options = { background: true, onMeasured: (event: StorageMeasurement) => void events.push(event) }

    const listing = scanStorage(d, options)
    closeStorage()
    await listing
    await waitForStorageMeasurements()
    expect(events).toEqual([])

    const moving = removeWorktrees(d, [lane], options)
    closeStorage()
    expect((await moving).moved).toEqual([lane])
    await waitForStorageMeasurements()
    expect(events).toEqual([])

    // Opened again, it measures again.
    await scanStorage(d, options)
    await waitForStorageMeasurements()
    expect(events.map((event) => event.path)).toContain(worktreesDir)
    expect((await emptyListedTrash(d, options)).outcomes).toMatchObject([{ status: 'deleted' }])
    await waitForStorageMeasurements()
  }, 30000)
})

/** Leftover worktrees with uncommitted, untracked, ignored, skip-worktree or node_modules files move to Regatta's trash intact. */
const MOVED_TO_TRASH: { name: string; files: Record<string, string>; mutate: (path: string, repo: string) => void }[] = [
  {
    name: 'an edited file',
    files: { 'README.md': '# edited by hand\n' },
    mutate: (path) => writeFileSync(join(path, 'README.md'), '# edited by hand\n')
  },
  {
    name: 'an untracked file',
    files: { 'notes.txt': 'only copy\n' },
    mutate: (path) => writeFileSync(join(path, 'notes.txt'), 'only copy\n')
  },
  {
    name: 'an ignored file',
    files: { 'debug.log': 'git ignores this\n' },
    mutate: (path) => {
      writeFileSync(join(path, 'debug.log'), 'git ignores this\n')
      expect(sh(['status', '--porcelain'], path).trim()).toBe('')
    }
  },
  {
    name: 'a skip-worktree entry',
    files: { 'README.md': 'edited and hidden from git\n' },
    mutate: (path) => {
      sh(['update-index', '--skip-worktree', 'README.md'], path)
      writeFileSync(join(path, 'README.md'), 'edited and hidden from git\n')
      expect(sh(['status', '--porcelain'], path).trim()).toBe('')
    }
  },
  {
    name: 'a real node_modules folder',
    files: { 'node_modules/pkg.js': 'module.exports = 1\n' },
    mutate: (path) => {
      mkdirSync(join(path, 'node_modules'))
      writeFileSync(join(path, 'node_modules', 'pkg.js'), 'module.exports = 1\n')
    }
  }
]

describe('leftovers that are moved to trash vs kept', () => {
  for (const scenario of MOVED_TO_TRASH) {
    it(`moves a worktree with ${scenario.name} to Regatta's trash with every file intact`, async () => {
      const repo = makeRepo()
      const worktreesDir = temp('regatta-storage-trashed-')
      const path = addWorktree(repo, worktreesDir, 'proj', 'one')
      scenario.mutate(path, repo)
      const d = deps({ worktreesDir })

      const scanned = rowOf(await scanStorage(d), 'one')
      expect(scanned.removable).toBe(true)
      expect(scanned.reason).toBeNull()

      const after = await removeWorktrees(d, [path])
      expect(existsSync(path)).toBe(false)
      expect(removalSummary([path], after)).toBe("Moved 1 worktree to Regatta's trash.")
      expect(names(after)).toEqual([])
      expect(after.trash).toHaveLength(1)
      const trashed = after.trash[0]!
      expect(basename(trashed.trashPath)).toBe('one')
      expect(registered(repo, realpathSync(trashed.trashPath))).toBe(true)
      for (const [file, content] of Object.entries(scenario.files)) {
        expect(readFileSync(join(trashed.trashPath, file), 'utf8')).toBe(content)
      }
      expect(branchExists(repo, 'regatta/one')).toBe(true)
    }, 60000)
  }

  it('keeps a worktree with a lock git put on it, in the scan and in a removal', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-kept-locked-')
    const path = addWorktree(repo, worktreesDir, 'proj', 'one')
    const real = realpathSync(path)
    sh(['worktree', 'lock', '--reason', 'on a drive that is not always there', path], repo)
    const d = deps({ worktreesDir })

    const scanned = rowOf(await scanStorage(d), 'one')
    expect(scanned.removable).toBe(false)
    expect(scanned.reason).toContain('locked')

    const after = await removeWorktrees(d, [path])
    expect(existsSync(path)).toBe(true)
    expect(registered(repo, real)).toBe(true)
    expect(readFileSync(join(path, 'README.md'), 'utf8')).toBe('# regatta\n')
    const row = rowOf(after, 'one')
    expect(row.removable).toBe(false)
    expect(row.reason).toContain('locked')
    expect(branchExists(repo, 'regatta/one')).toBe(true)
  }, 60000)

  it('moves a worktree whose detached HEAD holds a commit nothing else has to trash, after keeping that commit under refs/regatta/discarded', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-detached-')
    const path = addWorktree(repo, worktreesDir, 'proj', 'one')
    sh(['checkout', '-q', '--detach'], path)
    writeFileSync(join(path, 'detached.txt'), 'made on a detached HEAD\n')
    sh(['add', '-A'], path)
    sh([...IDENTITY, 'commit', '-m', 'detached work'], path)
    const lost = sh(['rev-parse', 'HEAD'], path).trim()
    sh(['checkout', '-q', 'regatta/one'], path)
    expect(sh(['status', '--porcelain'], path).trim()).toBe('')
    const d = deps({ worktreesDir })

    expect(rowOf(await scanStorage(d), 'one').removable).toBe(true)
    const after = await removeWorktrees(d, [path])
    expect(existsSync(path)).toBe(false)
    expect(names(after)).toEqual([])
    expect(after.trash).toHaveLength(1)
    // The commit only the worktree's own history knew is held by a keep commit, through expiry and collection.
    const keeps = sh(['for-each-ref', '--format=%(refname)', 'refs/regatta/discarded/'], repo).trim().split('\n').filter(Boolean)
    expect(keeps).toHaveLength(1)
    sh(['reflog', 'expire', '--expire=now', '--all'], repo)
    sh(['gc', '--prune=now', '-q'], repo)
    expect(sh(['rev-list', keeps[0]!], repo).split('\n')).toContain(lost)
    expect(sh(['show', `${lost}:detached.txt`], repo)).toBe('made on a detached HEAD\n')
    // Its branch is not Storage's to delete.
    expect(branchExists(repo, 'regatta/one')).toBe(true)
  }, 60000)

  it.runIf(process.platform === 'darwin')('keeps a worktree, and says why, when it cannot see which programs run', async () => {
    const worktreesDir = temp('regatta-storage-unknown-')
    const path = addWorktree(makeRepo(), worktreesDir, 'proj', 'one')
    const bin = temp('regatta-storage-bin-')
    writeFileSync(join(bin, 'lsof'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    vi.stubEnv('PATH', `${bin}:${process.env['PATH']}`)
    try {
      const report = await removeWorktrees(deps({ worktreesDir }), [path])
      expect(rowOf(report, 'one')).toMatchObject({ removable: false, reason: 'Kept, because Regatta could not check for running programs.' })
      expect(existsSync(path)).toBe(true)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('keeps a worktree while a program runs inside it, in a move to trash and when emptying trash, until the program stops', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-busy-')
    const path = addWorktree(repo, worktreesDir, 'proj', 'one')
    mkdirSync(join(path, 'deep'))
    const program = sleeper(join(path, 'deep'))
    await started(program)
    const d = deps({ worktreesDir })

    // Regatta itself has nothing open there, so it is listed. The program can be an agent of another copy of Regatta.
    expect(rowOf(await scanStorage(d), 'one').removable).toBe(true)
    const refused = await removeWorktrees(d, [path])
    expect(refused).toMatchObject({ moved: [], trash: [] })
    expect(existsSync(join(path, 'deep'))).toBe(true)
    expect(rowOf(refused, 'one')).toMatchObject({ removable: false, reason: expect.stringMatching(new RegExp(`^In use by .*${program.pid}.*, so it was kept\\.$`)) })
    await stop(program)

    const moved = await removeWorktrees(d, [path])
    expect(existsSync(path)).toBe(false)
    expect(names(moved)).toEqual([])
    expect(moved.trash).toMatchObject([{ inUse: [] }])
    // One that starts in the trash keeps it there.
    const later = sleeper(join(moved.trash[0]!.trashPath, 'deep'))
    await started(later)

    const whileBusy = await emptyListedTrash(d)
    expect(whileBusy.outcomes.filter((o) => o.status === 'deleted')).toHaveLength(0)
    const skipped = whileBusy.outcomes.filter((o) => o.status === 'skipped')
    expect(skipped).toHaveLength(1)
    expect(skipped[0]!.reason).toContain('in use by')
    expect(skipped[0]!.reason).toContain(String(later.pid))
    expect(whileBusy.report.trash).toHaveLength(1)

    await stop(later)
    const done = await emptyListedTrash(d)
    expect(done.outcomes.filter((o) => o.status === 'deleted')).toHaveLength(1)
    expect(done.outcomes.filter((o) => o.status !== 'deleted')).toEqual([])
    expect(done.report.trash).toEqual([])
  }, 60000)

  it('keeps a worktree whose repository folder was deleted, with the reason from the card, and leaves the folder alone', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-gone-')
    const path = addWorktree(repo, worktreesDir, 'proj', 'orphan')
    writeFileSync(join(path, 'precious.txt'), 'the only copy\n')
    rmSync(repo, { recursive: true, force: true })
    const d = deps({ worktreesDir })

    const scanned = rowOf(await scanStorage(d), 'orphan')
    expect(scanned.repo).toBeNull()
    expect(scanned.removable).toBe(false)
    expect(scanned.reason).toBe(REPOSITORY_GONE)

    const after = await removeWorktrees(d, [path])
    expect(readFileSync(join(path, 'precious.txt'), 'utf8')).toBe('the only copy\n')
    expect(existsSync(join(path, '.git'))).toBe(true)
    expect(rowOf(after, 'orphan').reason).toBe(REPOSITORY_GONE)
  }, 60000)

  it('keeps a worktree its repository no longer lists, such as one that was moved', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-moved-')
    const path = addWorktree(repo, worktreesDir, 'proj', 'before')
    const moved = join(worktreesDir, 'proj', 'after')
    renameSync(path, moved)
    writeFileSync(join(moved, 'notes.txt'), 'made after the move\n')
    const d = deps({ worktreesDir })

    const scanned = rowOf(await scanStorage(d), 'after')
    expect(scanned.removable).toBe(false)
    expect(scanned.reason).toContain('does not list it')
    expect(scanned.reason).toContain('Delete it in Finder if you are sure.')
    expect(scanned.repo).toBe(realpathSync(repo))

    await removeWorktrees(d, [moved])
    expect(readFileSync(join(moved, 'notes.txt'), 'utf8')).toBe('made after the move\n')
  }, 60000)

  it('does not call a repository gone when git simply does not answer, and says so when only its registration is gone', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-unanswered-')
    addWorktree(repo, worktreesDir, 'proj', 'asked')
    const forgotten = addWorktree(repo, worktreesDir, 'proj', 'forgotten')
    rmSync(join(repo, '.git', 'worktrees', 'forgotten'), { recursive: true, force: true })
    const d = deps({ worktreesDir })

    const wrapped = wrapGit('if [ "$sub" = rev-parse ] && [ "$sub2" = --git-common-dir ]; then echo "fatal: simulated trouble" >&2; exit 128; fi')
    let report: StorageReport
    try {
      report = await scanStorage(d)
    } finally {
      wrapped.stop()
    }
    const asked = rowOf(report, 'asked')
    expect(asked.removable).toBe(false)
    expect(asked.reason).toBe('Regatta could not ask git about it (fatal: simulated trouble), so it was kept.')
    expect(asked.reason).not.toContain('gone')

    // The repository is there, it just does not know this worktree any more: not a gone repository either.
    const second = rowOf(await scanStorage(d), 'forgotten')
    expect(second.removable).toBe(false)
    expect(second.reason).toContain('does not list it')
    expect(second.reason).not.toContain('is gone')
    expect(second.repo).toBe(realpathSync(repo))
    expect(existsSync(forgotten)).toBe(true)
  }, 60000)

  it('sees programs in, and empties trashed worktrees from, folders whose names lsof writes as escapes, whatever the locale', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-escapes-')
    // A tab, a newline, a backslash, an accent, and an accent with a backslash.
    const odd = ['tab\tname', 'new\nline', 'back\\slash', 'caf\u00e9', 'caf\u00e9\\slash']
    const paths = odd.map((name, i) => addWorktree(repo, worktreesDir, 'proj', name, `regatta/odd-${i}`))
    const d = deps({ worktreesDir })

    await withEnv('LC_ALL', 'C', async () => {
      const moved = await removeWorktrees(d, paths)
      expect(names(moved)).toEqual([])
      expect(moved.trash).toHaveLength(odd.length)
      for (let index = 0; index < odd.length; index++) expect(branchExists(repo, `regatta/odd-${index}`)).toBe(true)

      const programs = moved.trash.map((entry) => sleeper(entry.trashPath))
      await Promise.all(programs.map((program) => started(program)))
      const busy = await scanStorage(d)
      for (const [index, entry] of busy.trash.entries()) {
        expect(entry.inUse.join(' '), JSON.stringify(basename(entry.trashPath))).toContain(String(programs[index]!.pid))
      }

      const whileBusy = await emptyListedTrash(d)
      expect(whileBusy.outcomes.filter((o) => o.status === 'deleted')).toHaveLength(0)
      expect(whileBusy.outcomes.filter((o) => o.status === 'skipped')).toHaveLength(odd.length)
      for (const program of programs) await stop(program)

      const emptied = await emptyListedTrash(d)
      expect(emptied.outcomes.filter((o) => o.status === 'deleted')).toHaveLength(odd.length)
      expect(emptied.report.trash).toEqual([])
    })
    for (let index = 0; index < odd.length; index++) expect(branchExists(repo, `regatta/odd-${index}`)).toBe(false)
  }, 120000)
})

describe('removeWorktrees', () => {
  function setup(): { repo: string; worktreesDir: string; clean: string; dirty: string; deps: StorageDeps } {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-rm-wt-')
    const clean = addWorktree(repo, worktreesDir, 'proj', 'clean')
    const dirty = addWorktree(repo, worktreesDir, 'proj', 'dirt')
    writeFileSync(join(dirty, 'loose.txt'), 'scratch\n')
    return { repo, worktreesDir, clean, dirty, deps: deps({ worktreesDir }) }
  }

  it('empties the trash when git warns about Mac ._ files next to its packs', async () => {
    const { repo, deps: d, clean } = setup()
    sh(['gc', '-q'], repo)
    const packs = join(repo, '.git/objects/pack')
    for (const name of readdirSync(packs)) writeFileSync(join(packs, `._${name}`), Buffer.alloc(4096, 1))
    const { trash } = await removeWorktrees(d, [clean])
    expect((await emptyStorageTrash(d, {}, trash)).outcomes[0]?.status).toBe('deleted')
    expect(existsSync(trash[0]!.trashPath)).toBe(false)
  }, 30000)

  it.each(['damaged commit-graph', 'missing alternates folder'])('empties the trash when git warns about a %s', async (problem) => {
    const { repo, deps: d, clean } = setup()
    const { trash } = await removeWorktrees(d, [clean])
    expect(trash).toHaveLength(1)
    const info = join(repo, '.git/objects/info')
    if (problem === 'damaged commit-graph') {
      sh(['config', 'core.commitGraph', 'true'], repo)
      writeFileSync(join(info, 'commit-graph'), 'invalid graph\n')
    } else {
      // Git 2.56 also warns on config. Give the sandbox query a match so it succeeds
      // rather than confusing an exit 1 with diagnostics with a verified empty list.
      sh(['config', 'filter.example.clean', ''], repo)
      writeFileSync(join(info, 'alternates'), `${join(repo, 'missing')}\n`)
    }
    const { outcomes } = await emptyStorageTrash(d, {}, trash)
    expect(outcomes[0]?.status, outcomes[0]?.reason ?? '').toBe('deleted')
    expect(existsSync(trash[0]!.trashPath)).toBe(false)
  }, 30000)

  it('accepts a complete worktree and branch answer with a warning', async () => {
    const { deps: d, clean } = setup()
    const shim = wrapGit(`case "$*" in *" --symbolic-full-name HEAD"|*" symbolic-ref -q HEAD") echo warning >&2 ;; esac`)
    try {
      const shown = rowOf(await scanStorage(d), 'clean')
      expect(shown).toMatchObject({ branch: 'regatta/clean', removable: true })
      expect((await removeWorktrees(d, [clean], {}, { [clean]: shown })).moved).toEqual([clean])
    } finally {
      shim.stop()
    }
  }, 30000)

  it.each(['scan', 'move'])('shows the first Git line for an incomplete %s answer', async (step) => {
    const { deps: d, clean } = setup()
    const command = step === 'scan' ? '--symbolic-full-name HEAD' : 'symbolic-ref -q HEAD'
    const shim = wrapGit(`case "$*" in *" ${command}") echo partial; echo 'first detail' >&2; echo 'second detail' >&2; exit 0 ;; esac`)
    try {
      const report = step === 'scan' ? await scanStorage(d) : await removeWorktrees(d, [clean])
      const row = rowOf(report, 'clean')
      expect(row.removable).toBe(false)
      expect(row.reason).toContain('first detail')
      expect(row.reason).not.toContain('second detail')
    } finally {
      shim.stop()
    }
  }, 30000)

  it.each(['scan', 'move'])('shows the fatal Git line for an incomplete %s answer', async (step) => {
    const { deps: d, clean } = setup()
    const command = step === 'scan' ? '--symbolic-full-name HEAD' : 'symbolic-ref -q HEAD'
    const shim = wrapGit(`case "$*" in *" ${command}") echo partial; echo 'warning detail' >&2; echo 'fatal: second detail' >&2; exit 0 ;; esac`)
    try {
      const report = step === 'scan' ? await scanStorage(d) : await removeWorktrees(d, [clean])
      const row = rowOf(report, 'clean')
      expect(row.removable).toBe(false)
      expect(row.reason).toContain('fatal: second detail')
      expect(row.reason).not.toContain('warning detail')
    } finally {
      shim.stop()
    }
  }, 30000)

  it.each(['orphan', 'deleted branch'])('parks prior commits when an engine discards a lane without a HEAD commit (%s)', async (kind) => {
    const { repo, worktreesDir, clean } = setup()
    const record = { root: repo, dir: worktreesDir, path: clean, identity: worktreeIdentity(clean), branch: 'regatta/clean' }
    sh([...IDENTITY, 'commit', '--allow-empty', '-m', 'previous tip'], clean)
    const previous = sh(['rev-parse', 'HEAD'], clean).trim()
    if (kind === 'orphan') sh(['checkout', '-q', '--orphan', 'unborn'], clean)
    else sh(['update-ref', '-d', 'refs/heads/regatta/clean'], repo)
    const result = await trashOwnedWorktree(record)
    expect(result.status).toBe('trashed')
    expect(existsSync(result.trashPath!)).toBe(true)
    expect(sh(['rev-parse', `${result.keepRef!}^1`], repo).trim()).toBe(previous)
  }, 30000)

  it('empties the trash when its earlier keep ref was deleted by hand', async () => {
    const { repo, worktreesDir, clean, deps: d } = setup()
    sh([...IDENTITY, 'commit', '--allow-empty', '-m', 'previous tip'], clean)
    const head = sh(['rev-parse', 'HEAD'], clean).trim()
    const record = { root: repo, dir: worktreesDir, path: clean, identity: worktreeIdentity(clean), branch: 'regatta/clean', expectedBranchTip: head, keepAs: 'manual-copy' }
    const moved = await trashOwnedWorktree(record)
    expect(moved.status).toBe('trashed')
    sh(['update-ref', '-d', moved.keepRef!], repo)

    const { outcomes } = await emptyStorageTrash(d, {}, await listTrash(worktreesDir))
    expect(outcomes).toHaveLength(1)
    expect(outcomes[0]?.status, outcomes[0]?.reason ?? '').toBe('deleted')
    expect(existsSync(moved.trashPath!)).toBe(false)
    expect(sh(['rev-parse', `${moved.keepRef!}^1`], repo).trim()).toBe(head)
  }, 30000)

  it.each(['exit 1', 'exit 128', 'echo short; exit 0'])('keeps an engine lane if its HEAD check is inconclusive (%s)', async (failure) => {
    const { repo, worktreesDir, clean } = setup()
    const record = { root: repo, dir: worktreesDir, path: clean, identity: worktreeIdentity(clean) }
    const shim = wrapGit(`case "$*" in *" rev-parse --verify -q HEAD") echo 'first detail' >&2; echo 'fatal: second detail' >&2; ${failure} ;; esac`)
    try {
      const result = await trashOwnedWorktree(record)
      expect(result.status).toBe('kept')
      expect(existsSync(clean)).toBe(true)
      expect(result.reason).toContain('fatal: second detail')
      expect(result.reason).not.toContain('first detail')
    } finally {
      shim.stop()
    }
    expect((await trashOwnedWorktree(record)).status).toBe('trashed')
  }, 30000)

  it.each(['kill -KILL $$', 'echo error >&2; exit 1', 'echo partial; exit 1', 'exit 128', 'exit 0'])('keeps unseen commits on an inconclusive branch check (%s)', async (failure) => {
    const { deps: d, clean } = setup()
    const shown = rowOf(await scanStorage(d), 'clean')
    sh([...IDENTITY, 'commit', '--allow-empty', '-m', 'only here'], clean)
    const shim = wrapGit(`if [ "$sub" = symbolic-ref ]; then ${failure}; fi`)
    try {
      const result = await removeWorktrees(d, [clean], {}, { [clean]: shown })
      expect(result.moved).toEqual([])
      expect(rowOf(result, 'clean').reason).toContain('could not check')
      expect(existsSync(clean)).toBe(true)
    } finally {
      shim.stop()
    }
  }, 30000)

  it.each(['HEAD', 'first parent', 'previous copy'])('keeps the trash entry if Git cannot verify its %s', async (what) => {
    const { deps: d, clean } = setup()
    const { trash } = await removeWorktrees(d, [clean])
    const path = trash[0]!.trashPath
    const match = what === 'HEAD' ? 'HEAD' : what === 'first parent' ? 'refs/regatta/discarded/*^1' : trash[0]!.keepRef
    const shim = wrapGit(`case "$*" in *"rev-parse --verify -q "${match}) exit 128 ;; esac`)
    try {
      const { outcomes } = await emptyStorageTrash(d, {}, trash)
      expect(outcomes[0]?.status).toBe('skipped')
      expect(existsSync(path)).toBe(true)
    } finally {
      shim.stop()
    }
    expect((await emptyListedTrash(d)).outcomes[0]?.status).toBe('deleted')
  }, 30000)

  it.each(['symbolic-ref -q', 'rev-parse --verify --quiet'])('reports a failed branch check when emptying trash (%s)', async (command) => {
    const { repo, deps: d, clean } = setup()
    const { trash } = await removeWorktrees(d, [clean])
    const shim = wrapGit(`case "$*" in *" ${command} refs/heads/regatta/clean") exit 128 ;; esac`)
    try {
      const { outcomes } = await emptyStorageTrash(d, {}, trash)
      expect(outcomes[0]?.branchDeleted).toBe(false)
      expect(outcomes[0]?.reason).toMatch(/could not check/i)
      expect(branchExists(repo, 'regatta/clean')).toBe(true)
    } finally {
      shim.stop()
    }
  }, 30000)

  it.each(['sparse', 'link'])('keeps a lane on an inconclusive file check (%s)', async (kind) => {
    const { deps: d, clean } = setup()
    if (kind === 'sparse') {
      sh(['update-index', '--skip-worktree', 'README.md'], clean)
      rmSync(join(clean, 'README.md'))
    } else {
      symlinkSync('README.md', join(clean, 'link'))
      sh(['add', 'link'], clean)
      sh([...IDENTITY, 'commit', '-m', 'link'], clean)
      sh(['update-index', '--assume-unchanged', 'link'], clean)
    }
    const shim = wrapGit(`case "$*" in *" config --bool --get core.sparseCheckout"|*" hash-object --stdin") exit 128 ;; esac`)
    try {
      expect(rowOf(await scanStorage(d), 'clean')).toMatchObject({ state: 'unknown', removable: false })
    } finally {
      shim.stop()
    }
    expect(rowOf(await scanStorage(d), 'clean').removable).toBe(true)
  }, 30000)

  it('keeps a different branch checked out while Move waits for the repository', async () => {
    const { repo, deps: d, clean } = setup()
    const shown = rowOf(await scanStorage(d), 'clean')
    let moving!: ReturnType<typeof removeWorktrees>
    await withRepoLock(repo, async () => {
      const gate = join(temp('regatta-storage-queued-'), 'go')
      const shim = wrapGit(gitWaitsBySignal(`[ "$sub2" = --git-common-dir ] && [ "$PWD" = '${realpathSync(repo)}' ]`, gate))
      try {
        moving = removeWorktrees(d, [clean], {}, { [clean]: shown })
        await vi.waitUntil(() => existsSync(`${gate}.once`), { timeout: 10_000, interval: 10 })
        sh(['switch', '-qc', 'regatta/other'], clean)
        sh([...IDENTITY, 'commit', '--allow-empty', '-m', 'only here'], clean)
      } finally {
        writeFileSync(gate, 'go')
        shim.stop()
      }
    })
    const result = await moving
    expect(result.moved).toEqual([])
    expect(rowOf(result, 'clean').reason).toMatch(/branch/i)
    expect(sh(['log', '-1', '--format=%s'], clean).trim()).toBe('only here')
  }, 30000)

  it('keeps a changed branch even at the same commit until it is selected again', async () => {
    const { deps: d, clean } = setup()
    await scanStorage(d)
    sh(['switch', '-q', '--detach'], clean)
    const result = await removeWorktrees(d, [clean])
    expect(result.moved).toEqual([])
    expect(rowOf(result, 'clean').reason).toMatch(/branch/i)
    expect((await removeWorktrees(d, [clean])).moved).toEqual([clean])
  }, 30000)

  it('keeps a branch switched while its commits are being parked', async () => {
    const { deps: d, clean } = setup()
    await scanStorage(d)
    const shim = wrapGit(`if [ "$sub" = commit-tree ]; then '${REAL_GIT}' -C '${clean}' switch -qc regatta/other || exit 1; fi`)
    try {
      const result = await removeWorktrees(d, [clean])
      expect(result.moved).toEqual([])
      expect(rowOf(result, 'clean').reason).toMatch(/branch/i)
      expect(sh(['branch', '--show-current'], clean).trim()).toBe('regatta/other')
    } finally {
      shim.stop()
    }
  }, 30000)

  it('ignores input that is not a list of paths', async () => {
    const { deps: d, clean, dirty } = setup()
    const report = await removeWorktrees(d, [42, null, '', undefined, {}] as unknown as string[])
    await removeWorktrees(d, 'not a list' as unknown as string[])
    expect(existsSync(clean)).toBe(true)
    expect(existsSync(dirty)).toBe(true)
    expect(names(report).sort()).toEqual(['clean', 'dirt'])
  }, 60000)

  it('refuses a path outside the worktrees folder, even a real worktree that is clean', async () => {
    const { deps: d, repo, clean } = setup()
    const elsewhere = temp('regatta-storage-rm-outside-')
    const plain = join(elsewhere, 'notmine')
    mkdirSync(plain)
    writeFileSync(join(plain, 'file.txt'), 'not yours\n')
    const away = join(elsewhere, 'away')
    sh(['worktree', 'add', '-b', 'regatta/away', away, 'HEAD'], repo)
    const awayReal = realpathSync(away)

    const report = await removeWorktrees(d, [plain, away, join(elsewhere, 'missing')])
    expect(readFileSync(join(plain, 'file.txt'), 'utf8')).toBe('not yours\n')
    expect(existsSync(away)).toBe(true)
    expect(registered(repo, awayReal)).toBe(true)
    expect(names(report)).toContain(basename(clean))
  }, 60000)

  it('refuses the worktrees folder itself', async () => {
    const { deps: d, worktreesDir, clean, dirty } = setup()
    await removeWorktrees(d, [worktreesDir, join(worktreesDir, 'proj'), join(worktreesDir, '.')])
    expect(existsSync(worktreesDir)).toBe(true)
    expect(existsSync(clean)).toBe(true)
    expect(existsSync(dirty)).toBe(true)
  }, 60000)

  it('refuses a folder that is not in the scan', async () => {
    const { deps: d, repo, worktreesDir } = setup()
    const stray = join(worktreesDir, 'proj', 'plain')
    mkdirSync(stray)
    writeFileSync(join(stray, 'file.txt'), 'not a worktree\n')
    // A worktree one level too deep, and a link to a worktree outside the folder.
    const deep = addWorktree(repo, join(worktreesDir, 'proj'), 'group', 'deep')
    const away = addWorktree(repo, temp('regatta-storage-rm-away-'), 'other', 'away')
    const link = join(worktreesDir, 'proj', 'link')
    symlinkSync(away, link)

    const report = await removeWorktrees(d, [stray, deep, link])
    expect(readFileSync(join(stray, 'file.txt'), 'utf8')).toBe('not a worktree\n')
    expect(existsSync(deep)).toBe(true)
    expect(existsSync(away)).toBe(true)
    expect(registered(repo, realpathSync(away))).toBe(true)
    expect(names(report)).not.toContain('plain')
    expect(names(report)).not.toContain('deep')
  }, 60000)

  it('deletes only confirmed entries, even if a program ends or a new entry arrives', async () => {
    const worktreesDir = temp('regatta-confirmed-')
    const repo = makeRepo()
    const d = deps({ worktreesDir })
    const move = (name: string) => removeWorktrees(d, [addWorktree(repo, worktreesDir, 'proj', name)])
    const first = (await move('busy')).trash[0]!
    const program = sleeper(first.trashPath)
    await started(program)
    const shown = await move('free')
    const confirmed = shown.trash.filter((t) => !t.inUse.length)
    expect(confirmed.map((t) => basename(t.trashPath))).toEqual(['free'])
    await stop(program)
    await move('late')
    const result = await emptyStorageTrash(d, {}, confirmed)
    expect(result.outcomes.filter((o) => o.status === 'deleted').map((o) => basename(o.trashPath))).toEqual(['free'])
    expect(result.outcomes.filter((o) => o.status === 'skipped')).toHaveLength(2)
    expect(result.report.trash.map((t) => basename(t.trashPath)).sort()).toEqual(['busy', 'late'])
  }, 60000)

  it('does not empty a trashed worktree whose original path a waiting pane still uses', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-trash-waiting-pane-')
    const lane = addWorktree(repo, worktreesDir, 'proj', 'waited')
    const freeDeps = deps({ worktreesDir })
    const moved = await removeWorktrees(freeDeps, [lane])
    const entry = moved.trash[0]!
    const linkedProject = join(temp('regatta-waiting-link-'), 'proj')
    symlinkSync(join(worktreesDir, 'proj'), linkedProject)
    const waiting = join(linkedProject, 'waited', 'app')
    const d = deps({ worktreesDir, inUse: () => [waiting], inUseOriginal: () => [waiting] })
    const shown = await scanStorage(d)
    expect(shown.trash[0]?.inUse).toContain('a pane or run')
    const result = await emptyStorageTrash(d, {}, [entry])
    expect(result.outcomes.filter((o) => o.status === 'deleted')).toEqual([])
    expect(result.outcomes[0]?.reason).toContain('a pane or run')
    expect(existsSync(entry.trashPath)).toBe(true)
  }, 60000)

  it('protects waiting and saved pane worktrees in every open project and deletes only confirmed entries', async () => {
    const { originalPaneFoldersInUse, storageInUse } = await import('./storage-in-use')
    const repoOne = makeRepo()
    const repoTwo = makeRepo()
    const worktreesDir = temp('regatta-trash-projects-')
    const waitingLane = addWorktree(repoTwo, worktreesDir, 'two', 'waiting')
    const savedLane = addWorktree(repoTwo, worktreesDir, 'two', 'saved')
    const freeLane = addWorktree(repoOne, worktreesDir, 'one', 'free')
    const realBeforeTrash = new Map([waitingLane, savedLane, freeLane].map((path) => [path, realpathSync(path)]))
    const freeDeps = deps({ worktreesDir })
    const moved = await removeWorktrees(freeDeps, [waitingLane, savedLane, freeLane])
    const entryFor = (path: string) => {
      const real = realBeforeTrash.get(path)
      const entry = moved.trash.find((trash) => trash.originalPath === real)
      if (!entry) throw new Error(`no trash entry for ${path}`)
      return entry
    }
    const waitingEntry = entryFor(waitingLane)
    const savedEntry = entryFor(savedLane)
    const freeEntry = entryFor(freeLane)

    const openPane = { project: repoOne, cwd: join(repoOne, 'interface'), worktree: null } satisfies Pick<SessionInfo, 'project' | 'cwd' | 'worktree'>
    const waitingPane = { project: repoTwo, cwd: join(waitingLane, 'app'), worktree: waitingLane } satisfies Pick<SessionInfo, 'project' | 'cwd' | 'worktree'>
    const savedPaneFolders = [savedLane]
    const d = deps({ worktreesDir })
    d.inUse = () => storageInUse({ openPanes: [openPane], savedPaneFolders, waitingPanes: [{ pane: waitingPane }], engines: [] })
    d.inUseOriginal = () => originalPaneFoldersInUse({ savedPaneFolders, waitingPanes: [{ pane: waitingPane }] })

    const shown = await scanStorage(d)
    const shownFor = (path: string) => shown.trash.find((trash) => trash.originalPath === realBeforeTrash.get(path))
    expect(shownFor(waitingLane)?.inUse).toContain('a pane or run')
    expect(shownFor(savedLane)?.inUse).toContain('a pane or run')
    expect(shownFor(freeLane)?.inUse ?? []).not.toContain('a pane or run')

    const confirmed = [freeEntry, waitingEntry, savedEntry]
    const lateLane = addWorktree(repoOne, worktreesDir, 'one', 'late')
    const lateReal = realpathSync(lateLane)
    const lateMoved = await removeWorktrees(freeDeps, [lateLane])
    const lateEntry = lateMoved.trash.find((trash) => trash.originalPath === lateReal)
    if (!lateEntry) throw new Error('no trash entry for the late worktree')
    const result = await emptyStorageTrash(d, {}, confirmed)
    const statuses = new Map(result.outcomes.map((outcome) => [outcome.trashPath, outcome.status]))
    expect(statuses.get(freeEntry.trashPath)).toBe('deleted')
    expect(statuses.get(waitingEntry.trashPath)).toBe('skipped')
    expect(statuses.get(savedEntry.trashPath)).toBe('skipped')
    expect(statuses.get(lateEntry.trashPath)).toBe('skipped')
    expect(result.outcomes.filter((outcome) => outcome.status === 'deleted')).toHaveLength(1)
    expect(existsSync(freeEntry.trashPath)).toBe(false)
    expect(existsSync(waitingEntry.trashPath)).toBe(true)
    expect(existsSync(savedEntry.trashPath)).toBe(true)
    expect(existsSync(lateEntry.trashPath)).toBe(true)
  }, 60000)

  it('does not keep a trashed worktree only because an open pane still uses its original path', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-trash-open-pane-')
    const lane = addWorktree(repo, worktreesDir, 'proj', 'open')
    const freeDeps = deps({ worktreesDir })
    const moved = await removeWorktrees(freeDeps, [lane])
    const entry = moved.trash[0]!
    const openPane = join(lane, 'app')
    const d = deps({ worktreesDir, inUse: () => [openPane], inUseOriginal: () => [] })
    const shown = await scanStorage(d)
    expect(shown.trash[0]?.inUse ?? []).not.toContain('a pane or run')
    const result = await emptyStorageTrash(d, {}, [entry])
    expect(result.outcomes[0]?.status).toBe('deleted')
    expect(existsSync(entry.trashPath)).toBe(false)
  }, 60000)

  it('keeps the trash without a confirmation or after replacement at the same path', async () => {
    const worktreesDir = temp('regatta-confirm-id-')
    const d = deps({ worktreesDir })
    const lane = addWorktree(makeRepo(), worktreesDir, 'proj', 'same')
    const { trash } = await removeWorktrees(d, [lane])
    expect((await emptyStorageTrash(d)).outcomes[0]?.status).toBe('skipped')
    const folder = trash[0]!.trashPath
    renameSync(folder, join(worktreesDir, 'saved'))
    mkdirSync(folder)
    writeFileSync(join(folder, 'draft'), 'new')
    expect((await emptyStorageTrash(d, {}, trash)).outcomes[0]?.status).toBe('skipped')
    expect(readFileSync(join(folder, 'draft'), 'utf8')).toBe('new')
  }, 30000)

  it('refuses a worktree that is in use', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-rm-used-')
    const used = addWorktree(repo, worktreesDir, 'proj', 'used')
    const d = deps({ worktreesDir, inUse: () => [used] })

    const report = await removeWorktrees(d, [used])
    expect(existsSync(used)).toBe(true)
    expect(names(report)).not.toContain('used')
  }, 30000)

  it('keeps a different repository at the selected path even with the same work state', async () => {
    const worktreesDir = temp('regatta-reused-path-')
    const repo = makeRepo()
    const d = deps({ worktreesDir })
    const lane = addWorktree(repo, worktreesDir, 'proj', 'old')
    writeFileSync(join(lane, 'scratch'), 'old')
    const shown = rowOf(await scanStorage(d), 'old')
    sh(['worktree', 'move', lane, join(worktreesDir, 'elsewhere')], repo)
    addWorktree(makeRepo(), worktreesDir, 'proj', 'old')
    writeFileSync(join(lane, 'draft'), 'new')
    const result = await removeWorktrees(d, [lane], {}, { [lane]: shown })
    expect(result.moved).toEqual([])
    expect(rowOf(result, 'old').reason).toContain('different worktree')
    expect(readFileSync(join(lane, 'draft'), 'utf8')).toBe('new')
  }, 30000)

  it('keeps a lane that got work after it was shown as merged, also when another list came in between', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-rm-relisted-')
    const d = deps({ worktreesDir })
    const path = addWorktree(repo, worktreesDir, 'proj', 'relisted')
    const shown = rowOf(await scanStorage(d), 'relisted')
    expect(shown.state).toBe('merged')
    writeFileSync(join(path, 'mine.txt'), 'new work\n')
    await scanStorage(d)

    const report = await removeWorktrees(d, [path], {}, { [path]: shown })
    expect(report.moved).toEqual([])
    expect(rowOf(report, 'relisted').reason).toContain('It holds work the list did not show')
    // The list shows that work now, so choosing it again moves it.
    expect((await removeWorktrees(d, [path])).moved).toEqual([path])
  }, 30000)

  it('keeps what a list said for the whole move, also when a new list comes in the middle', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-rm-middle-')
    const d = deps({ worktreesDir })
    const first = addWorktree(repo, worktreesDir, 'proj', 'a')
    const last = addWorktree(repo, worktreesDir, 'proj', 'b')
    await scanStorage(d)
    const moving = removeWorktrees(d, [first, last])
    writeFileSync(join(last, 'mine.txt'), 'new work\n')
    await scanStorage(d)
    expect((await moving).moved).not.toContain(last)
    expect(existsSync(join(last, 'mine.txt'))).toBe(true)
  }, 30000)

  it('keeps a lane shown with ignored files only when it got a commit since', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-rm-ignored-')
    const d = deps({ worktreesDir })
    const path = addWorktree(repo, worktreesDir, 'proj', 'ignored')
    writeFileSync(join(path, 'x.log'), 'log\n')
    expect(rowOf(await scanStorage(d), 'ignored').state).toBe('ignored')
    sh([...IDENTITY, 'commit', '--allow-empty', '-m', 'new'], path)
    expect((await removeWorktrees(d, [path])).moved).toEqual([])
  }, 30000)

  it('keeps a lane with work in it that the window did not say it showed', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-rm-unsaid-')
    const d = deps({ worktreesDir })
    const [clean, work] = ['clean', 'work'].map((name) => addWorktree(repo, worktreesDir, 'proj', name)) as [string, string]
    writeFileSync(join(work, 'mine.txt'), 'work\n')
    await scanStorage(d)
    const report = await removeWorktrees(d, [clean, work], {}, {})
    expect(report.moved).toEqual([])
    for (const name of ['clean', 'work']) expect(rowOf(report, name).reason).toContain('did not show')
  }, 30000)

  it('does not call the only branch of a lane merged when it is checked out in other capitals', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-capitals-')
    const path = addWorktree(repo, worktreesDir, 'proj', 'capitals')
    if (!existsSync(join(repo, '.GIT'))) return
    sh(['checkout', 'regatta/CAPITALS'], path)
    sh([...IDENTITY, 'commit', '--allow-empty', '-m', 'only here'], path)
    expect(rowOf(await scanStorage(deps({ worktreesDir })), 'capitals').state).toBe('unpublished')
  }, 30000)

  it('does not call a node_modules folder that is a repository itself a derived copy', async () => {
    const repo = makeRepo('node_modules/\n')
    const worktreesDir = temp('regatta-storage-modules-repo-')
    const path = addWorktree(repo, worktreesDir, 'proj', 'own')
    mkdirSync(join(path, 'node_modules'))
    sh(['init', '-b', 'main'], join(path, 'node_modules'))
    expect(rowOf(await scanStorage(deps({ worktreesDir })), 'own').state).toBe('ignored')
  }, 30000)

  it('looks at what is in use again right before it removes, not only at the start', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-rm-late-')
    const path = addWorktree(repo, worktreesDir, 'proj', 'late')
    let calls = 0
    // A pane takes the worktree over while the removal is under way.
    const d = deps({ worktreesDir, inUse: () => (++calls >= 2 ? [path] : []) })

    const report = await removeWorktrees(d, [path])
    expect(removalSummary([path], report)).toBe('Nothing was moved to trash. 1 was skipped.')
    expect(calls).toBeGreaterThanOrEqual(2)
    expect(existsSync(path)).toBe(true)
    expect(registered(repo, realpathSync(path))).toBe(true)
  }, 30000)

  it('keeps everything when it cannot tell what is in use', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-rm-unknown-')
    const path = addWorktree(repo, worktreesDir, 'proj', 'one')
    const d = deps({
      worktreesDir,
      inUse: () => {
        throw new Error('the pane list is not available')
      }
    })
    const scanned = rowOf(await scanStorage(d), 'one')
    expect(scanned.removable).toBe(false)
    await removeWorktrees(d, [path])
    expect(existsSync(path)).toBe(true)
  }, 30000)

  it('keeps the branch of an isolated pane the person committed on before moving it to trash', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-pane-')
    const d = deps({ worktreesDir })
    const lane = addWorktree(repo, worktreesDir, '', 'pane')
    sh([...IDENTITY, 'commit', '--allow-empty', '-m', 'days of work'], lane)
    await removeWorktrees(d, [lane])

    const { outcomes } = await emptyListedTrash(d)
    expect(outcomes).toMatchObject([{ status: 'deleted', branchDeleted: false }])
    expect(branchExists(repo, 'regatta/pane')).toBe(true)
  }, 30000)

  it('keeps the only lane holding two commits after main moves back', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-only-')
    const d = deps({ worktreesDir })
    for (const message of ['first', 'second']) sh([...IDENTITY, 'commit', '--allow-empty', '-m', message], repo)
    const mine = sh(['rev-parse', 'HEAD'], repo).trim()
    const lane = addWorktree(repo, worktreesDir, '', 'mine')
    sh(['reset', '--hard', 'HEAD~2'], repo)
    await removeWorktrees(d, [lane])

    const { outcomes } = await emptyListedTrash(d)
    expect(outcomes).toMatchObject([{ status: 'deleted', branchDeleted: false }])
    expect(sh(['rev-parse', 'refs/heads/regatta/mine'], repo).trim()).toBe(mine)
  }, 30000)

  it('deletes a merged lane after main advances past the merge', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-merged-')
    const d = deps({ worktreesDir })
    const lane = addWorktree(repo, worktreesDir, '', 'merged')
    sh([...IDENTITY, 'commit', '--allow-empty', '-m', 'mine'], lane)
    await removeWorktrees(d, [lane])
    sh(['merge', '--ff-only', 'regatta/merged'], repo)
    sh([...IDENTITY, 'commit', '--allow-empty', '-m', 'later'], repo)

    const { outcomes } = await emptyListedTrash(d)
    expect(outcomes).toMatchObject([{ status: 'deleted', branchDeleted: true }])
    expect(branchExists(repo, 'regatta/merged')).toBe(false)
  }, 30000)

  it('keeps one of two lanes holding the same commit when both are emptied', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-shared-')
    const d = deps({ worktreesDir })
    sh([...IDENTITY, 'commit', '--allow-empty', '-m', 'shared'], repo)
    const shared = sh(['rev-parse', 'HEAD'], repo).trim()
    const lanes = ['a', 'b'].map((name) => addWorktree(repo, worktreesDir, '', name))
    sh(['reset', '--hard', 'HEAD~'], repo)
    await removeWorktrees(d, lanes)

    const { outcomes } = await emptyListedTrash(d)
    expect(outcomes.map((o) => o.branchDeleted)).toEqual([true, false])
    expect(sh(['branch', '--list', 'regatta/*', '--format=%(objectname)'], repo).trim()).toBe(shared)
  }, 30000)

  it.each([false, true])('checks a lane with reflogs off and a private commit = %s', async (advanced) => {
    const repo = makeRepo()
    sh(['config', 'core.logAllRefUpdates', 'false'], repo)
    const worktreesDir = temp('regatta-storage-no-log-')
    const d = deps({ worktreesDir })
    const lane = addWorktree(repo, worktreesDir, '', 'no-log')
    if (advanced) sh([...IDENTITY, 'commit', '--allow-empty', '-m', 'mine'], lane)
    await removeWorktrees(d, [lane])

    const { outcomes } = await emptyListedTrash(d)
    expect(outcomes).toMatchObject([{ status: 'deleted', branchDeleted: !advanced }])
    expect(branchExists(repo, 'regatta/no-log')).toBe(advanced)
  }, 30000)

  it.each(['refs/tags/saved', 'refs/remotes/origin/saved'])('accepts another ref holding the tip at %s', async (ref) => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-held-')
    const d = deps({ worktreesDir })
    const lane = addWorktree(repo, worktreesDir, '', 'held')
    sh([...IDENTITY, 'commit', '--allow-empty', '-m', 'mine'], lane)
    const tip = sh(['rev-parse', 'HEAD'], lane).trim()
    sh(['update-ref', ref, tip], repo)
    await removeWorktrees(d, [lane])
    const { outcomes } = await emptyListedTrash(d)
    expect(outcomes).toMatchObject([{ status: 'deleted', branchDeleted: true }])
    expect(sh(['rev-parse', ref], repo).trim()).toBe(tip)
  }, 30000)

  it.each(['vanished tag', 'failed check', 'broken ref', 'symbolic alias'])('keeps a lane without a reliable second ref (%s)', async (problem) => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-unverified-')
    const d = deps({ worktreesDir })
    sh([...IDENTITY, 'commit', '--allow-empty', '-m', 'mine'], repo)
    const lane = addWorktree(repo, worktreesDir, '', 'unverified')
    const tip = sh(['rev-parse', 'HEAD'], lane).trim()
    sh(['reset', '--hard', 'HEAD~'], repo)
    await removeWorktrees(d, [lane])
    if (problem === 'symbolic alias') {
      sh(['symbolic-ref', 'refs/heads/alias', 'refs/heads/regatta/unverified'], repo)
    } else {
      sh(['tag', 'saved', tip], repo)
    }
    if (problem === 'broken ref') writeFileSync(join(repo, '.git', 'refs', 'heads', 'broken'), 'broken\n')
    // Run the real query first, then drop its only other result or make it exit with an error.
    const shim = wrapGit(`case " $* " in
      *" for-each-ref "*"--contains "*)
        '${REAL_GIT}' "$@" || exit 1
        if [ '${problem}' = 'failed check' ]; then exit 1; fi
        if [ '${problem}' = 'vanished tag' ]; then '${REAL_GIT}' update-ref -d refs/tags/saved; fi
        exit 0 ;;
    esac`)
    try {
      const { outcomes } = await emptyListedTrash(d)
      expect(outcomes).toMatchObject([{ status: 'deleted', branchDeleted: false }])
      expect(sh(['rev-parse', 'refs/heads/regatta/unverified'], repo).trim()).toBe(tip)
      if (problem === 'vanished tag') expect(sh(['tag', '--list', 'saved'], repo).trim()).toBe('')
    } finally {
      shim.stop()
    }
  }, 30000)

  it.each(['before the move', 'in the trash', 'before recreating the worktree'])('keeps a lane branch advanced %s', async (when) => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-committed-')
    const d = deps({ worktreesDir })
    const lane = addWorktree(repo, worktreesDir, '', 'mine')
    const commit = (cwd: string) => sh([...IDENTITY, 'commit', '--allow-empty', '-m', 'my work'], cwd)
    if (when !== 'in the trash') commit(lane)
    if (when === 'before recreating the worktree') {
      sh(['worktree', 'remove', lane], repo)
      sh(['worktree', 'add', lane, 'regatta/mine'], repo)
    }
    const moved = await removeWorktrees(d, [lane])
    expect(moved.trash).toHaveLength(1)
    const trashed = moved.trash[0]!.trashPath
    if (when === 'in the trash') commit(trashed)
    const tip = sh(['rev-parse', 'HEAD'], trashed).trim()

    const { outcomes } = await emptyListedTrash(d)
    expect(outcomes).toMatchObject([{ status: 'deleted', branchDeleted: false }])
    expect(sh(['rev-parse', 'refs/heads/regatta/mine'], repo).trim()).toBe(tip)
    expect(sh(['rev-list', outcomes[0]!.keepRef!], repo)).toContain(tip)
  }, 30000)

  it('moves a clean worktree to trash, keeps its branch while in trash, stops listing it as a leftover, and deletes its regatta/* branch when emptying trash', async () => {
    const { deps: d, clean, repo } = setup()
    const real = realpathSync(clean)
    const report = await removeWorktrees(d, [clean])

    expect(existsSync(clean)).toBe(false)
    expect(branchExists(repo, 'regatta/clean')).toBe(true)
    expect(registered(repo, real)).toBe(false)
    expect(report.trash).toHaveLength(1)
    expect(registered(repo, realpathSync(report.trash[0]!.trashPath))).toBe(true)
    expect(names(report)).not.toContain('clean')
    expect(names(report)).toContain('dirt')

    const emptied = await emptyListedTrash(d)
    expect(emptied.outcomes.filter((o) => o.status === 'deleted')).toHaveLength(1)
    expect(emptied.report.trash).toEqual([])
    expect(branchExists(repo, 'regatta/clean')).toBe(false)
  }, 30000)

  it.skipIf(process.platform !== 'darwin')('moves a worktree with Regatta\'s copied node_modules and user files to trash, and unlinks the copy safely when emptying trash', async () => {
    const repo = makeRepo()
    mkdirSync(join(repo, 'node_modules', 'pkg'), { recursive: true })
    writeFileSync(join(repo, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1\n')
    const worktreesDir = temp('regatta-storage-copy-')
    const path = addWorktree(repo, worktreesDir, 'proj', 'one')
    const provided = await provideModules(repo, path)
    expect(provided.clone).not.toBeNull()
    writeFileSync(join(path, 'node_modules', 'pkg', 'index.js'), 'changed inside the copy\n')
    mkdirSync(join(path, 'node_modules', 'newpkg'))
    writeFileSync(join(path, 'MINE.txt'), 'mine\n')
    const d = deps({ worktreesDir })
    expect(rowOf(await scanStorage(d), 'one')).toMatchObject({ removable: true, reason: null })

    const report = await removeWorktrees(d, [path])
    expect(existsSync(path)).toBe(false)
    expect(names(report)).toEqual([])
    expect(report.trash).toHaveLength(1)
    expect(readFileSync(join(report.trash[0]!.trashPath, 'MINE.txt'), 'utf8')).toBe('mine\n')
    expect(branchExists(repo, 'regatta/one')).toBe(true)

    const emptied = await emptyListedTrash(d)
    expect(emptied.outcomes.filter((o) => o.status === 'deleted')).toHaveLength(1)
    expect(emptied.report.trash).toEqual([])
    expect(readFileSync(join(repo, 'node_modules', 'pkg', 'index.js'), 'utf8')).toBe('module.exports = 1\n')
    expect(readdirSync(join(worktreesDir, 'proj')).filter((name) => name.includes('modules') || name.startsWith('.regatta'))).toEqual([])
    expect(branchExists(repo, 'regatta/one')).toBe(false)
  }, 60000)

  it.skipIf(process.getuid?.() === 0)('says why when the parent folder is read-only and the worktree cannot be moved to trash, and loses nothing', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-rm-readonly-')
    const path = addWorktree(repo, worktreesDir, 'proj', 'locked-folder')
    const parent = join(worktreesDir, 'proj')
    const d = deps({ worktreesDir })
    expect(rowOf(await scanStorage(d), 'locked-folder').removable).toBe(true)
    chmodSync(parent, 0o555)
    try {
      const report = await removeWorktrees(d, [path])
      expect(readFileSync(join(path, 'README.md'), 'utf8')).toBe('# regatta\n')
      expect(branchExists(repo, 'regatta/locked-folder')).toBe(true)
      const row = rowOf(report, 'locked-folder')
      expect(row.removable).toBe(false)
      expect(row.reason).toMatch(/permission denied/i)
    } finally {
      chmodSync(parent, 0o755)
    }
  }, 60000)

  it('keeps a lane listed as merged when new work appeared after the scan, and moves it whole once the list says so', async () => {
    const { deps: d, clean } = setup()
    expect(rowOf(await scanStorage(d), 'clean')).toMatchObject({ state: 'merged', removable: true })
    writeFileSync(join(clean, 'late.txt'), 'made after the scan\n')

    const first = await removeWorktrees(d, [clean])
    expect(readFileSync(join(clean, 'late.txt'), 'utf8')).toBe('made after the scan\n')
    expect(first.moved).toEqual([])
    expect(first.trash).toHaveLength(0)
    expect(rowOf(first, 'clean')).toMatchObject({ state: 'unsaved', removable: false, reason: 'It holds work the list did not show when it was chosen, so it was kept.' })

    expect(rowOf(await scanStorage(d), 'clean')).toMatchObject({ state: 'unsaved', removable: true })
    const report = await removeWorktrees(d, [clean])
    expect(existsSync(clean)).toBe(false)
    expect(report.trash).toHaveLength(1)
    expect(readFileSync(join(report.trash[0]!.trashPath, 'late.txt'), 'utf8')).toBe('made after the scan\n')
  }, 60000)

  it('moves unlocked worktrees (clean or dirty) to trash and keeps locked ones in one call', async () => {
    const { deps: d, repo, clean, dirty, worktreesDir } = setup()
    const locked = addWorktree(repo, worktreesDir, 'proj', 'locked')
    sh(['worktree', 'lock', '--reason', 'pinned', locked], repo)
    const report = await removeWorktrees(d, [dirty, clean, clean, locked])
    expect(existsSync(clean)).toBe(false)
    expect(existsSync(dirty)).toBe(false)
    expect(existsSync(locked)).toBe(true)
    expect(names(report)).toEqual(['locked'])
    expect(report.trash.map((t) => basename(t.trashPath)).sort()).toEqual(['clean', 'dirt'])
    const dirtTrash = report.trash.find((t) => basename(t.trashPath) === 'dirt')!
    expect(readFileSync(join(dirtTrash.trashPath, 'loose.txt'), 'utf8')).toBe('scratch\n')
    const row = rowOf(report, 'locked')
    expect(row.removable).toBe(false)
    expect(row.reason).toContain('locked')
    expect(branchExists(repo, 'regatta/clean')).toBe(true)
    expect(branchExists(repo, 'regatta/dirt')).toBe(true)
    expect(branchExists(repo, 'regatta/locked')).toBe(true)
  }, 60000)

  it('works when the repository folder is not the parent of a .git folder: a bare repository and a separate git dir', async () => {
    const source = makeRepo()
    const home = temp('regatta-storage-rm-shapes-')
    const worktreesDir = join(home, 'wts')
    const bare = join(home, 'bare.git')
    sh(['clone', '-q', '--bare', source, bare], home)
    const fromBare = addWorktree(bare, worktreesDir, 'proj', 'from-bare')
    const separate = join(home, 'separate.git')
    const work = join(home, 'work')
    sh(['init', '-q', '-b', 'main', '--separate-git-dir', separate, work], home)
    writeFileSync(join(work, 'README.md'), '# regatta\n')
    sh(['add', '.'], work)
    sh([...IDENTITY, 'commit', '-m', 'first commit'], work)
    const fromSeparate = addWorktree(work, worktreesDir, 'proj', 'from-separate')
    writeFileSync(join(fromSeparate, 'notes.txt'), 'mine\n')
    const d = deps({ worktreesDir })

    const scanned = await scanStorage(d)
    expect(rowOf(scanned, 'from-bare')).toMatchObject({ repo: realpathSync(bare), removable: true, reason: null })
    expect(rowOf(scanned, 'from-separate')).toMatchObject({ repo: realpathSync(separate), removable: true, reason: null })

    const report = await removeWorktrees(d, [fromBare, fromSeparate])
    expect(existsSync(fromBare)).toBe(false)
    expect(existsSync(fromSeparate)).toBe(false)
    expect(branchExists(bare, 'regatta/from-bare')).toBe(true)
    expect(names(report)).toEqual([])
    expect(report.trash.map((t) => basename(t.trashPath)).sort()).toEqual(['from-bare', 'from-separate'])
    const sepTrash = report.trash.find((t) => basename(t.trashPath) === 'from-separate')!
    expect(readFileSync(join(sepTrash.trashPath, 'notes.txt'), 'utf8')).toBe('mine\n')
  }, 60000)

  it('moves a worktree whose node_modules link is committed to the repository to trash without unlinking it first, and empties it safely', async () => {
    const repo = makeRepo()
    const modules = temp('regatta-storage-rm-tracked-modules-')
    writeFileSync(join(modules, 'pkg.js'), 'module.exports = 1\n')
    symlinkSync(modules, join(repo, 'node_modules'), 'dir')
    sh(['add', '-f', 'node_modules'], repo)
    sh([...IDENTITY, 'commit', '-m', 'commit the link'], repo)
    const worktreesDir = temp('regatta-storage-rm-tracked-')
    const path = addWorktree(repo, worktreesDir, 'proj', 'one')
    const d = deps({ worktreesDir })
    expect(rowOf(await scanStorage(d), 'one').removable).toBe(true)

    const report = await removeWorktrees(d, [path])
    expect(existsSync(path)).toBe(false)
    expect(names(report)).toEqual([])
    expect(report.trash).toHaveLength(1)
    expect(branchExists(repo, 'regatta/one')).toBe(true)
    await emptyListedTrash(d)
    expect(readFileSync(join(modules, 'pkg.js'), 'utf8')).toBe('module.exports = 1\n')
    expect(branchExists(repo, 'regatta/one')).toBe(false)
  }, 60000)

  it('never looks inside a worktree: one made inside a heat lane is not offered, and moving the lane to trash moves the inner folder intact', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-rm-nested-')
    const lane = join(worktreesDir, 'heat-1-claude')
    sh(['worktree', 'add', '-b', 'regatta/heat-1-claude', lane, 'HEAD'], repo)
    const inner = join(lane, 'inner')
    sh(['worktree', 'add', '-b', 'regatta/inner', inner, 'HEAD'], repo)
    writeFileSync(join(inner, 'work.txt'), 'in the inner worktree\n')

    // In use, the lane is not listed at all, and nothing inside it is either.
    const open = deps({ worktreesDir, inUse: () => [lane] })
    expect(names(await scanStorage(open))).toEqual([])
    await removeWorktrees(open, [lane, inner])
    expect(existsSync(lane)).toBe(true)
    expect(existsSync(inner)).toBe(true)

    // Not in use, only the lane is listed as a leftover; inner is never removable on its own.
    const idle = deps({ worktreesDir })
    const row = rowOf(await scanStorage(idle), 'heat-1-claude')
    expect(names(await scanStorage(idle))).toEqual(['heat-1-claude'])
    expect(row.removable).toBe(true)
    await removeWorktrees(idle, [inner])
    expect(existsSync(inner)).toBe(true)
    const after = await removeWorktrees(idle, [lane])
    expect(existsSync(lane)).toBe(false)
    expect(after.trash).toHaveLength(1)
    expect(readFileSync(join(after.trash[0]!.trashPath, 'inner', 'work.txt'), 'utf8')).toBe('in the inner worktree\n')
  }, 60000)

  it('moves worktrees at both depths in one call to trash: a pane worktree, a heat lane, a detached temporary one, and one with uncommitted files', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-rm-depths-')
    const pane = addWorktree(repo, worktreesDir, 'proj', 'one')
    const lane = join(worktreesDir, 'heat-3-codex')
    sh(['worktree', 'add', '-b', 'regatta/heat-3-codex', lane, 'HEAD'], repo)
    const temporary = join(worktreesDir, 'flow-5-check-1')
    sh(['worktree', 'add', '--detach', temporary, 'HEAD'], repo)
    const dirtyLane = join(worktreesDir, 'heat-3-claude')
    sh(['worktree', 'add', '-b', 'regatta/heat-3-claude', dirtyLane, 'HEAD'], repo)
    writeFileSync(join(dirtyLane, 'half-done.txt'), 'not committed\n')
    const reals = [pane, lane, temporary, dirtyLane].map((path) => realpathSync(path))
    const d = deps({ worktreesDir })

    const scanned = await scanStorage(d)
    expect(names(scanned)).toEqual(['flow-5-check-1', 'heat-3-claude', 'heat-3-codex', 'one'])
    expect(scanned.leftovers.filter((l) => l.removable).map((l) => basename(l.path))).toEqual(['flow-5-check-1', 'heat-3-claude', 'heat-3-codex', 'one'])

    const report = await removeWorktrees(d, [pane, lane, temporary, dirtyLane])
    for (const path of [pane, lane, temporary, dirtyLane]) expect(existsSync(path)).toBe(false)
    for (const real of reals) expect(registered(repo, real)).toBe(false)
    expect(names(report)).toEqual([])
    expect(report.trash.map((t) => basename(t.trashPath)).sort()).toEqual(['flow-5-check-1', 'heat-3-claude', 'heat-3-codex', 'one'])
    const trashedDirty = report.trash.find((t) => basename(t.trashPath) === 'heat-3-claude')!
    expect(readFileSync(join(trashedDirty.trashPath, 'half-done.txt'), 'utf8')).toBe('not committed\n')
    for (const branch of ['regatta/one', 'regatta/heat-3-codex', 'regatta/heat-3-claude']) expect(branchExists(repo, branch)).toBe(true)
  }, 60000)

  it('never prunes the repository: an unrelated, renamed worktree keeps its registration and reflog', async () => {
    const { deps: d, repo, clean } = setup()
    const users = join(temp('regatta-storage-rm-users-'), 'users')
    sh(['worktree', 'add', '-b', 'users-branch', users, 'main'], repo)
    const renamed = `${users}-renamed`
    renameSync(users, renamed)
    const registration = join(repo, '.git', 'worktrees', 'users')
    expect(existsSync(join(registration, 'logs', 'HEAD'))).toBe(true)

    await removeWorktrees(d, [clean])
    expect(existsSync(clean)).toBe(false)
    expect(existsSync(registration)).toBe(true)
    expect(existsSync(join(registration, 'logs', 'HEAD'))).toBe(true)
    expect(existsSync(renamed)).toBe(true)
  }, 60000)

  it('repairs git registration into trash and never calls worktree remove, --force, prune or branch deletion during removeWorktrees', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-shim-wt-')
    const clean = addWorktree(repo, worktreesDir, 'proj', 'clean')
    const others = ['untracked', 'edited', 'locked', 'busy'].map((name) => addWorktree(repo, worktreesDir, 'proj', name))
    writeFileSync(join(others[0]!, 'notes.txt'), 'mine\n')
    writeFileSync(join(others[1]!, 'README.md'), '# edited\n')
    sh(['worktree', 'lock', others[2]!], repo)
    const program = sleeper(others[3]!)
    await started(program)
    const d = deps({ worktreesDir })

    const shim = logGit()
    let report: StorageReport
    try {
      await scanStorage(d)
      report = await removeWorktrees(d, [clean, ...others])
    } finally {
      shim.stop()
    }
    await stop(program)

    expect(existsSync(clean)).toBe(false)
    expect(existsSync(others[0]!)).toBe(false)
    expect(existsSync(others[1]!)).toBe(false)
    expect(existsSync(others[2]!)).toBe(true)
    expect(existsSync(others[3]!)).toBe(true)
    expect(names(report).sort()).toEqual(['busy', 'locked'])
    expect(report.trash.map((t) => basename(t.trashPath)).sort()).toEqual(['clean', 'edited', 'untracked'])

    const calls = shim.calls()
    expect(calls.length).toBeGreaterThan(0)
    const removals = calls.filter((c) => c[0] === 'worktree' && c[1] === 'remove')
    expect(removals).toEqual([])
    const repairs = calls.filter((c) => c[0] === 'worktree' && c[1] === 'repair')
    expect(repairs).toHaveLength(3)
    for (const call of calls) {
      expect(call, call.join(' ')).not.toContain('prune')
      expect(call, call.join(' ')).not.toContain('--force')
      expect(call, call.join(' ')).not.toContain('-f')
      expect(call, call.join(' ')).not.toContain('-ff')
      expect(['branch', 'gc', 'clean', 'reset', 'checkout', 'restore', 'switch', 'rm', 'stash', 'push']).not.toContain(call[0])
      if (call[0] === 'update-ref') {
        expect(call.slice(1, 2)[0], call.join(' ')).toMatch(/^refs\/regatta\/discarded\//)
        expect(call, call.join(' ')).not.toContain('-d')
        expect(call, call.join(' ')).not.toContain('--no-deref')
      }
      if (call[0] === 'reflog') expect(['expire', 'delete']).not.toContain(call[1])
    }
    expect(calls.some((c) => c.includes('--no-deref') || c.includes('-d') || c.includes('-D'))).toBe(false)
    expect(calls.filter((c) => c[0] === 'update-ref')).toHaveLength(3)
    for (const name of ['clean', 'untracked', 'edited', 'locked', 'busy']) expect(branchExists(repo, `regatta/${name}`)).toBe(true)
  }, 90000)

  it('delegates trash operations to git-ops and never calls rm, unlink, --force, prune or branch deletion directly in storage.ts', () => {
    const source = readFileSync(new URL('./storage.ts', import.meta.url), 'utf8')
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1')
    expect(code).toContain('trashOwnedWorktree')
    expect(code).toContain('listTrash')
    expect(code).toContain('emptyTrash')
    for (const forbidden of [/\brm(Sync)?\(/, /\brmdir/i, /\bunlink/i, /rimraf/i, /--force/, /['"]-f{1,2}['"]/, /prune/i, /['"]branch['"]/, /update-ref/, /deleteOwnedBranch/]) {
      expect(code, String(forbidden)).not.toMatch(forbidden)
    }
  })
})

describe('removal with git routing variables in the app environment, and per-worktree pseudo refs (V4 findings 1 and 2)', () => {
  for (const name of ['GIT_WORK_TREE', 'GIT_DIR', 'GIT_INDEX_FILE']) {
    it(`moves a worktree holding an ignored file with content to trash intact when ${name} points at the project`, async () => {
      const repo = makeRepo()
      const worktreesDir = temp('regatta-storage-routing-')
      const path = addWorktree(repo, worktreesDir, 'proj', 'one')
      writeFileSync(join(path, 'notes.log'), 'uncommitted notes\n')
      const d = deps({ worktreesDir })
      const saved = process.env[name]
      process.env[name] = name === 'GIT_WORK_TREE' ? repo : name === 'GIT_DIR' ? join(repo, '.git') : join(repo, '.git', 'index')
      let after: StorageReport
      try {
        const scanned = rowOf(await scanStorage(d), 'one')
        expect(scanned.removable).toBe(true)
        after = await removeWorktrees(d, [path])
      } finally {
        if (saved === undefined) delete process.env[name]
        else process.env[name] = saved
      }
      expect(existsSync(path)).toBe(false)
      expect(after.trash).toHaveLength(1)
      expect(readFileSync(join(after.trash[0]!.trashPath, 'notes.log'), 'utf8')).toBe('uncommitted notes\n')
    }, 60000)
  }

  it('keeps commits that only ORIG_HEAD or FETCH_HEAD of the removed worktree hold', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-pseudo-')
    const path = addWorktree(repo, worktreesDir, 'proj', 'one')
    sh(['checkout', '-q', '--detach'], path)
    writeFileSync(join(path, 'detached.txt'), 'only ORIG_HEAD knows this\n')
    sh(['add', '-A'], path)
    sh([...IDENTITY, 'commit', '-m', 'detached work'], path)
    const viaOrigHead = sh(['rev-parse', 'HEAD'], path).trim()
    sh(['reset', '-q', '--hard', 'HEAD~1'], path)
    const other = makeRepo()
    writeFileSync(join(other, 'other.txt'), 'from another repository\n')
    sh(['add', '-A'], other)
    sh([...IDENTITY, 'commit', '-m', 'only in another repository'], other)
    const viaFetchHead = sh(['rev-parse', 'HEAD'], other).trim()
    sh(['fetch', '-q', other, 'main'], path)
    sh(['reflog', 'expire', '--expire=now', '--all'], path)
    const d = deps({ worktreesDir })

    await removeWorktrees(d, [path])
    expect(existsSync(path)).toBe(false)
    await emptyListedTrash(d)
    sh(['reflog', 'expire', '--expire=now', '--all'], repo)
    sh(['gc', '--prune=now', '-q'], repo)
    const keeps = sh(['for-each-ref', '--format=%(refname)', 'refs/regatta/discarded/'], repo).trim().split('\n').filter(Boolean)
    expect(keeps.length).toBeGreaterThanOrEqual(1)
    const reachable = sh(['rev-list', ...keeps], repo).split('\n')
    expect(reachable).toContain(viaOrigHead)
    expect(reachable).toContain(viaFetchHead)
  }, 60000)
})

describe('licenseNotices', () => {
  it('lists the runtime dependencies plus Electron, ignoring dev dependencies', async () => {
    const appPath = temp('regatta-storage-app-')
    writeFileSync(
      join(appPath, 'package.json'),
      JSON.stringify({
        name: 'demo',
        dependencies: { react: '19.3.1', '@acme/tool': '2.0.0' },
        devDependencies: { secret: '9.9.9' }
      })
    )
    mkdirSync(join(appPath, 'node_modules', 'react'), { recursive: true })
    writeFileSync(join(appPath, 'node_modules', 'react', 'package.json'), JSON.stringify({ version: '19.3.1', license: 'MIT' }))
    mkdirSync(join(appPath, 'node_modules', '@acme', 'tool'), { recursive: true })
    writeFileSync(
      join(appPath, 'node_modules', '@acme', 'tool', 'package.json'),
      JSON.stringify({ version: '2.0.0', license: { type: 'Apache-2.0' } })
    )
    mkdirSync(join(appPath, 'node_modules', 'secret'), { recursive: true })
    writeFileSync(join(appPath, 'node_modules', 'secret', 'package.json'), JSON.stringify({ version: '9.9.9', license: 'MIT' }))
    mkdirSync(join(appPath, 'node_modules', 'electron'), { recursive: true })
    writeFileSync(join(appPath, 'node_modules', 'electron', 'package.json'), JSON.stringify({ version: '44.7.2' }))

    const notices = await licenseNotices(appPath)
    const react = notices.find((n) => /react/i.test(n.name))
    const electron = notices.find((n) => /electron/i.test(n.name))
    const acme = notices.find((n) => n.name === '@acme/tool')

    expect(react?.version).toBe('19.3.1')
    expect(react?.license).toBe('MIT')
    expect(acme?.license).toBe('Apache-2.0')
    expect(electron?.license).toBe('MIT')
    expect(electron?.version).toBe('44.7.2')
    // Dev dependencies are not shipped, so they are not listed.
    expect(notices.some((n) => n.name === 'secret')).toBe(false)
    // Sorted by name.
    const listed = notices.map((n) => n.name)
    expect(listed).toEqual([...listed].sort((a, b) => a.localeCompare(b)))
  }, 15000)

  it('reads this project: every runtime dependency with its installed version, and Electron', async () => {
    const root = process.cwd()
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { dependencies?: Record<string, string> }
    const notices = await licenseNotices(root)
    for (const name of Object.keys(pkg.dependencies ?? {})) {
      const installed = JSON.parse(readFileSync(join(root, 'node_modules', ...name.split('/'), 'package.json'), 'utf8')) as { version: string }
      expect(notices.find((n) => n.name === name)?.version, name).toBe(installed.version)
    }
    const installedElectron = JSON.parse(readFileSync(join(root, 'node_modules', 'electron', 'package.json'), 'utf8')) as { version: string }
    expect(notices.find((n) => n.name === 'Electron')).toEqual({ name: 'Electron', version: installedElectron.version, license: 'MIT' })
  }, 15000)
})

describe('Storage never runs user hooks or filters during scanStorage, removeWorktrees or emptyStorageTrash (V6 finding 1)', () => {
  function withIsolatedGitConfig<T>(gitconfigPath: string, fn: () => Promise<T>): Promise<T> {
    const savedGlobal = process.env['GIT_CONFIG_GLOBAL']
    const savedNoSystem = process.env['GIT_CONFIG_NOSYSTEM']
    process.env['GIT_CONFIG_GLOBAL'] = gitconfigPath
    process.env['GIT_CONFIG_NOSYSTEM'] = '1'
    return fn().finally(() => {
      if (savedGlobal === undefined) delete process.env['GIT_CONFIG_GLOBAL']
      else process.env['GIT_CONFIG_GLOBAL'] = savedGlobal
      if (savedNoSystem === undefined) delete process.env['GIT_CONFIG_NOSYSTEM']
      else process.env['GIT_CONFIG_NOSYSTEM'] = savedNoSystem
    })
  }

  function installBlockingHooks(hooksDir: string, markerDir: string): {
    postIndexMarker: string
    refTxMarker: string
    release: string
  } {
    mkdirSync(hooksDir, { recursive: true })
    mkdirSync(markerDir, { recursive: true })
    const postIndexMarker = join(markerDir, 'post-index-change-ran')
    const refTxMarker = join(markerDir, 'reference-transaction-ran')
    const release = join(markerDir, 'hook-release')
    const body = (marker: string): string =>
      `#!/bin/sh\n: > '${marker}'\ni=0\nwhile [ ! -e '${release}' ] && [ $i -lt 30 ]; do sleep 0.05; i=$((i+1)); done\nexit 0\n`
    writeFileSync(join(hooksDir, 'post-index-change'), body(postIndexMarker), { mode: 0o755 })
    writeFileSync(join(hooksDir, 'reference-transaction'), body(refTxMarker), { mode: 0o755 })
    return { postIndexMarker, refTxMarker, release }
  }

  it('moves leftovers to trash and empties trash without running post-index-change or reference-transaction hooks', async () => {
    for (const scope of ['local', 'global'] as const) {
      const repo = makeRepo()
      const worktreesDir = temp(`regatta-storage-v6-${scope}-`)
      const path = addWorktree(repo, worktreesDir, 'proj', 'one')

      const box = temp(`regatta-storage-v6-hooks-${scope}-`)
      const globalHooks = join(box, 'global-hooks')
      const gitconfig = join(box, 'gitconfig')
      writeFileSync(
        gitconfig,
        scope === 'global'
          ? `[user]\n\tname = Regatta Test\n\temail = test@regatta.local\n[core]\n\thooksPath = ${globalHooks}\n`
          : `[user]\n\tname = Regatta Test\n\temail = test@regatta.local\n`
      )

      const markers = installBlockingHooks(
        scope === 'global' ? globalHooks : join(repo, '.git', 'hooks'),
        join(box, 'markers')
      )

      const future = new Date(Date.now() + 10_000)
      utimesSync(join(path, 'README.md'), future, future)

      const sandbox = join(box, 'regatta-empty-hooks')
      setGitOpsHooksSandbox(sandbox)
      try {
        await withIsolatedGitConfig(gitconfig, async () => {
          const d = deps({ worktreesDir })
          const report = await scanStorage(d)
          expect(rowOf(report, 'one').removable, scope).toBe(true)

          const after = await removeWorktrees(d, [path])
          expect(after.leftovers, scope).toEqual([])
          expect(existsSync(path), scope).toBe(false)
          expect(after.trash, scope).toHaveLength(1)

          const emptied = await emptyListedTrash(d)
          expect(emptied.outcomes.filter((o) => o.status === 'deleted'), scope).toHaveLength(1)
          expect(emptied.report.trash, scope).toEqual([])

          // Neither hook ever ran or wrote its marker, and removal finished before `release` was written.
          expect(existsSync(markers.postIndexMarker), scope).toBe(false)
          expect(existsSync(markers.refTxMarker), scope).toBe(false)
        })
      } finally {
        writeFileSync(markers.release, '')
        setGitOpsHooksSandbox(temp('regatta-storage-default-hooks-'))
      }
    }
  }, 60000)

  it('refuses removeWorktrees and keeps the leftover when the hooks sandbox folder is not empty', async () => {
    const repo = makeRepo()
    const worktreesDir = temp('regatta-storage-v6-polluted-')
    const path = addWorktree(repo, worktreesDir, 'proj', 'one')
    const polluted = temp('regatta-storage-polluted-hooks-')
    writeFileSync(join(polluted, 'post-index-change'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    setGitOpsHooksSandbox(polluted)
    try {
      const d = deps({ worktreesDir })
      const after = await removeWorktrees(d, [path])
      expect(existsSync(path)).toBe(true)
      const row = rowOf(after, 'one')
      expect(row.removable).toBe(false)
      expect(row.reason).toContain('hooks folder is not empty')
    } finally {
      setGitOpsHooksSandbox(temp('regatta-storage-clean-hooks-'))
    }
  }, 30000)

  it('never runs clean or process filters during scanStorage, removeWorktrees or emptyStorageTrash', async () => {
    for (const kind of ['clean', 'process'] as const) {
      const repo = makeRepo()
      writeFileSync(join(repo, '.gitattributes'), 'README.md filter=lfs\n')
      sh(['add', '.gitattributes'], repo)
      sh([...IDENTITY, 'commit', '-m', 'use lfs filter'], repo)

      const worktreesDir = temp(`regatta-storage-v7-wt-${kind}-`)
      const path = addWorktree(repo, worktreesDir, 'proj', 'one')
      const future = new Date(Date.now() + 10_000)
      utimesSync(join(path, 'README.md'), future, future)

      const box = temp(`regatta-storage-v7-filter-${kind}-`)
      const marker = join(box, 'filter-ran')
      const hookMarker = join(box, 'hook-ran')
      const release = join(box, 'release')
      const filterScript = join(box, 'filter.sh')
      const hookScript = join(box, 'hook.sh')
      writeFileSync(
        filterScript,
        `#!/bin/sh\n: > '${marker}'\ni=0\nwhile [ ! -e '${release}' ] && [ $i -lt 30 ]; do sleep 0.05; i=$((i+1)); done\ncat\n`,
        { mode: 0o755 }
      )
      writeFileSync(hookScript, `#!/bin/sh\n: > '${hookMarker}'\nexit 0\n`, { mode: 0o755 })

      const gitconfig = join(box, 'gitconfig')
      writeFileSync(
        gitconfig,
        `[user]\n\tname = Regatta Test\n\temail = test@regatta.local\n` +
          `[filter "lfs"]\n` +
          (kind === 'clean'
            ? `\tclean = ${filterScript}\n\tsmudge = ${filterScript}\n\trequired = true\n`
            : `\tprocess = ${filterScript}\n\trequired = true\n`) +
          `[hook "spy"]\n\tcommand = ${hookScript}\n\tevent = post-index-change\n\tevent = reference-transaction\n`
      )

      try {
        await withIsolatedGitConfig(gitconfig, async () => {
          const d = deps({ worktreesDir })
          const scanned = await scanStorage(d)
          const row = rowOf(scanned, 'one')
          expect(row.removable, kind).toBe(true)

          const after = await removeWorktrees(d, [path])
          expect(after.leftovers, kind).toEqual([])
          expect(after.trash, kind).toHaveLength(1)
          expect(existsSync(path), kind).toBe(false)

          const emptied = await emptyListedTrash(d)
          expect(emptied.outcomes.filter((o) => o.status === 'deleted'), kind).toHaveLength(1)

          expect(existsSync(marker), kind).toBe(false)
          expect(existsSync(hookMarker), kind).toBe(false)
        })
      } finally {
        writeFileSync(release, '')
      }
    }
  }, 60000)
})

describe('round four recovery and trash', () => {
  it.each([false, true])('keeps the usable worktree while recovery offers or restores it, damaged sibling %s', async (damaged) => {
    const { PaneList, savedFolders, PANES_FILE } = await import('./saved-panes')
    const { PaneReturn } = await import('./pane-return')
    const { originalPaneFoldersInUse, storageInUse } = await import('./storage-in-use')
    const worktreesDir = temp('regatta-ret14-worktrees-')
    const repo = makeRepo()
    const lane = addWorktree(repo, worktreesDir, 'shop', 'old')
    const dataDir = temp('regatta-ret14-pane-data-')
    const d = deps({ worktreesDir, dataDir })
    writeFileSync(join(lane, 'draft.txt'), 'uncommitted')
    const moved = await removeWorktrees(d, [lane])
    const entry = moved.trash[0]!
    expect(readFileSync(join(entry.trashPath, 'draft.txt'), 'utf8')).toBe('uncommitted')
    const good = { cwd: lane, worktree: lane, agent: 'shell' as const, setupDone: true, branch: 'regatta/old', chat: null, account: null, unsure: false, begun: false, lastUsed: 1 }
    writeFileSync(join(dataDir, PANES_FILE), JSON.stringify({ version: 1, panes: damaged ? [good, null] : [good] }), { mode: 0o600 })
    writeFileSync(join(dataDir, 'regatta-panes-start.json'), JSON.stringify({ starts: 2, windows: 0, aside: [] }), { mode: 0o600 })
    const list = new PaneList({ dir: dataDir, codexHome: () => dataDir })
    const back = new PaneReturn({ dir: dataDir, list, locked: () => true, agents: () => [], hasAccount: () => true, create: async () => { throw new Error('unexpected') }, emit: () => {} })
    back.open()
    try {
      expect(back.state().notice?.again).toBe(true)
      d.inUse = () => storageInUse({ openPanes: [], savedPaneFolders: savedFolders(dataDir), waitingPanes: list.list(), engines: [] })
      d.inUseOriginal = () => originalPaneFoldersInUse({ savedPaneFolders: savedFolders(dataDir), waitingPanes: list.list() })
      const shown = await scanStorage(d)
      const result = await emptyStorageTrash(d, {}, [entry])
      if (damaged) {
        back.tryAgain()
        expect(back.state().panes.map((pane) => pane.cwd)).toEqual([lane])
        const waiting = back.state().panes[0]!
        const stillWaiting = await emptyStorageTrash(d, {}, [entry])
        expect(stillWaiting.outcomes[0]?.status).toBe('skipped')
        expect(back.close(waiting.id)).toBe(true)
      }
      expect(shown.trash[0]?.inUse).toEqual(['a pane or run'])
      expect(result.outcomes[0]?.status).toBe('skipped')
      expect(existsSync(join(entry.trashPath, 'draft.txt'))).toBe(true)
      back.dismiss()
      await new Promise((resolve) => setTimeout(resolve, 650))
      const released = await emptyStorageTrash(d, {}, [entry])
      expect(released.outcomes[0]?.status).toBe('deleted')
    } finally {
      back.finish()
    }
  }, 30000)
})
