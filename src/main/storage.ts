// What Regatta keeps on disk, leftover worktrees, Regatta's trash, and the open source notices for About.
// Package: storage (docs/tasks/storage.md, docs/tasks/trash.md). Retiring a leftover worktree moves it
// into Regatta's trash through trashOwnedWorktree; only emptying the trash deletes the trashed folder,
// its worktree git folder, and its owned branch after parking its commits.

import { execFile, spawn } from 'node:child_process'
import { lstat, opendir, type Dirent } from 'node:fs'
import { lstat as lstatLater, readdir, readFile, readlink, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { EmptyTrashResult, TrashSelection, WorktreeSelection, LeftoverWorktree, LeftoverWorktreeState, LicenseNotice, StorageItem, StorageMeasurement, StorageReport } from '../shared/types'
import { COULD_NOT_CHECK, TRASH_DIR_NAME, TRASH_LOCK_REASON, countCommitsOnlyOnBranch, countCommitsOnlyOnBranches, emptyTrash, inUseInside, listTrash, mapLimit, operationInGitDir, operationInProgress, sandboxGitArgs, stripGitNewline, trashOwnedWorktree, worktreeIdentity } from './heats/git-ops'
import { withRepoLock } from './heats/repo-lock'
import { withoutRepoRouting } from './env'

export interface StorageDeps {
  /** App data folder (conversations, night reports, videos, models). */
  dataDir: string
  /** Where Regatta creates worktrees (see worktreesDir() in git.ts). */
  worktreesDir: string
  /** Shadow repositories of checkpoints. */
  checkpointsDir: string
  /** Saved sign-ins (shown with their size, never removable here). */
  accountsDir: string
  /** Worktree folders an open pane, heat, night run or flow run still uses. */
  inUse: () => string[]
}

/** Every Storage question outside history gets this long. History checks use the minute git-ops allows. */
const GIT_TIMEOUT_MS = 15_000
/** Names read from a folder in one go while it is measured. */
const READ_AT_ONCE = 256
/** At most this many leftovers are inspected with git at once. */
const CHECKS_AT_ONCE = 6
/** The ignored-file answer gets the same short budget Storage uses for expensive scan work. */
const IGNORED_SCAN_BUDGET_MS = 2_000
/** The row needs at most two ignored names; knowing the second one ends this part of the scan. */
const IGNORED_NAMES_AT_MOST = 2
/** Ignore rules are asked about candidate folders in large batches, never one process per file. */
const IGNORED_CHECK_BATCH = 1_000

const REPOSITORY_GONE = 'Its repository is gone, so git cannot check it. Delete it in Finder if you are sure.'
const NOT_LISTED = 'Its repository does not list it as a worktree any more, so git cannot check it. Delete it in Finder if you are sure.'

// Folders and numbers.

interface Measure {
  bytes: number | null
  changedAt: number | null
  /** The first folder inside that could not be read (a path inside the measured folder), or null. */
  unreadable: string | null
  /** True when a newer scan stopped this measurement. */
  cancelled?: boolean
}

const NOTHING: Measure = { bytes: null, changedAt: null, unreadable: null }

interface MeasurementControl {
  cancelled: boolean
}

const pauseForTheApp = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

/** Adds one folder entry, or a folder that was measured before, to a running total. */
function addTo(total: Measure, part: Measure, path: string): void {
  if (part.changedAt !== null && (total.changedAt === null || part.changedAt > total.changedAt)) total.changedAt = part.changedAt
  if (part.bytes === null) total.unreadable ??= part.unreadable ?? path
  else total.bytes = (total.bytes ?? 0) + part.bytes
}

/**
 * Walks everything inside `path` into `total`. Resolves to false when the folder itself, or the list of a
 * folder inside, broke off. Callbacks instead of promises, because a promise for each entry costs as much
 * as the look itself. One look at a time, so the app keeps its turns and its other file work.
 */
function walk(path: string, total: Measure, known: ReadonlyMap<string, Measure>, control?: MeasurementControl): Promise<boolean> {
  return new Promise((done) => {
    const stack = [path]
    const next = (): void => {
      const dir = control?.cancelled ? undefined : stack.pop()
      if (dir === undefined) return done(true)
      opendir(dir, { bufferSize: READ_AT_ONCE }, (failed, handle) => {
        if (failed) {
          if (dir === path) return done(false)
          // A folder that is gone by now holds nothing; any other one holds something unknown.
          if (failed.code !== 'ENOENT' && failed.code !== 'ENOTDIR') total.unreadable ??= dir
          return next()
        }
        const onEntry = (broken: Error | null, entry: Dirent | null): void => {
          if (broken || entry === null || control?.cancelled) {
            handle.close(() => (broken ? done(false) : next()))
            return
          }
          const child = join(dir, entry.name)
          const before = known.get(child)
          if (before) {
            addTo(total, before, child)
            handle.read(onEntry)
            return
          }
          lstat(child, (gone, st) => {
            if (gone) {
              if (gone.code !== 'ENOENT' && gone.code !== 'ENOTDIR') total.unreadable ??= child
            } else if (!st.isSymbolicLink()) {
              addTo(total, { bytes: st.isFile() ? st.size : 0, changedAt: st.mtimeMs, unreadable: null }, child)
              if (st.isDirectory()) stack.push(child)
            }
            handle.read(onEntry)
          })
        }
        handle.read(onEntry)
      })
    }
    next()
  })
}

interface MeasureOptions {
  control?: MeasurementControl
  /** Finished measurements of folders that may be inside this one: they are added, not walked again. */
  known?: ReadonlyMap<string, Measure>
  /** True when the folder was there a moment ago: if it is missing now, its size is unknown, not 0. */
  wasThere?: boolean
}

/**
 * Adds up the size and the newest change time inside `path`, walking with lstat only.
 * Symlinks are never followed (and never counted). A folder that does not exist yet measures 0 bytes;
 * one that could not be read, or went away, measures null.
 */
async function measure(path: string, { control, known = new Map(), wasThere = false }: MeasureOptions = {}): Promise<Measure> {
  const start = resolve(path)
  let top
  try {
    top = await lstatLater(start)
  } catch (err) {
    // A path that is simply not there (yet) is an empty folder; anything else that stops us reading
    // it is unknown and stays null.
    const code = (err as NodeJS.ErrnoException).code
    if (!wasThere && (code === 'ENOENT' || code === 'ENOTDIR')) return { bytes: 0, changedAt: null, unreadable: null }
    return NOTHING
  }
  if (top.isSymbolicLink()) return NOTHING
  if (top.isFile()) return { bytes: top.size, changedAt: top.mtimeMs, unreadable: null }
  if (!top.isDirectory()) return NOTHING

  const total: Measure = { bytes: 0, changedAt: top.mtimeMs, unreadable: null }
  const whole = await walk(start, total, known, control)
  if (control?.cancelled) return { ...NOTHING, cancelled: true }
  // A folder that went away during the walk was only counted in part.
  if (!whole || !(await pathExists(start))) return NOTHING
  // A part that could not be read means the total is unknown, not merely small. The newest change
  // time is still what was seen; the size state tells the user it could not be measured.
  return total.unreadable === null ? total : { ...total, bytes: null }
}

export interface StorageScanOptions {
  /** Return the structural scan now and measure sizes afterwards, one folder at a time. */
  background?: boolean
  /** Receives one finished measurement. In the app this is forwarded to every window. */
  onMeasured?: (measurement: StorageMeasurement) => void
}

function pendingMeasure(): Measure {
  return { bytes: null, changedAt: null, unreadable: null }
}

function measuredState(size: Measure): 'measured' | 'unreadable' {
  return size.bytes === null ? 'unreadable' : 'measured'
}

interface ActiveMeasurement {
  control: MeasurementControl
  done: Promise<void>
}

let activeMeasurement: ActiveMeasurement | null = null
let scanSequence = 0

/** Stops the background measurement a previous scan started, if one is still walking. */
export function cancelStorageMeasurements(): void {
  if (activeMeasurement) activeMeasurement.control.cancelled = true
}

/** Goes up each time the Storage section closes, so a list asked for before that never starts to measure after it. */
let timesClosed = 0

/** The Storage section closed: nobody sees sizes any more. A move or an emptying that runs goes on. */
export function closeStorage(): void {
  timesClosed++
  cancelStorageMeasurements()
}

/** Waits for the current background measurement loop to notice cancellation or finish. Tests use it. */
export async function waitForStorageMeasurements(): Promise<void> {
  const active = activeMeasurement
  if (active) await active.done
}

/** Measures one folder after the other. A folder that holds earlier ones has to come after them, so nothing is walked twice. */
function startMeasurements(scanId: number, paths: string[], wereThere: ReadonlySet<string>, onMeasured?: (measurement: StorageMeasurement) => void): void {
  cancelStorageMeasurements()
  const control = { cancelled: false }
  const known = new Map<string, Measure>()
  const task = (async () => {
    // Never send a measurement before the scan report itself has reached the caller.
    await pauseForTheApp()
    for (const path of [...new Set(paths)]) {
      if (control.cancelled) break
      let size: Measure
      try {
        size = await measure(path, { control, known, wasThere: wereThere.has(path) })
      } catch {
        size = NOTHING
      }
      if (control.cancelled) break
      known.set(resolve(path), size)
      onMeasured?.({ scanId, path, bytes: size.bytes, changedAt: size.changedAt, sizeState: measuredState(size) })
      await pauseForTheApp()
    }
  })()
  const active = { control, done: task.catch(() => undefined) }
  activeMeasurement = active
  void active.done.finally(() => {
    if (activeMeasurement === active) activeMeasurement = null
  })
}

const ITEM_DEFS: { id: StorageItem['id']; label: string; at: (d: StorageDeps) => string }[] = [
  { id: 'worktrees', label: 'Worktrees', at: (d) => d.worktreesDir },
  { id: 'checkpoints', label: 'Checkpoints', at: (d) => d.checkpointsDir },
  { id: 'conversations', label: 'Conversations', at: (d) => join(d.dataDir, 'chats') },
  { id: 'nights', label: 'Night reports', at: (d) => join(d.dataDir, 'nightwatch.json') },
  { id: 'videos', label: 'Videos', at: (d) => join(d.dataDir, 'videos') },
  { id: 'models', label: 'Dictation models', at: (d) => join(d.dataDir, 'models') },
  { id: 'accounts', label: 'Sign-ins', at: (d) => d.accountsDir }
]

async function measureItems(deps: StorageDeps, deferred: boolean): Promise<StorageItem[]> {
  const items: StorageItem[] = []
  for (const def of ITEM_DEFS) {
    const path = def.at(deps)
    const size = deferred ? pendingMeasure() : await measure(path)
    items.push({ id: def.id, label: def.label, path, bytes: size.bytes, changedAt: size.changedAt, sizeState: deferred ? 'measuring' : measuredState(size) })
  }
  return items
}

// Paths.

async function safeRealpath(path: string): Promise<string | null> {
  try {
    return await realpath(path)
  } catch {
    return null
  }
}

/** True when `child` sits strictly inside `parent` (both already resolved with realpath). */
function inside(parent: string, child: string): boolean {
  return child.startsWith(parent.endsWith(sep) ? parent : parent + sep)
}

async function isRealFolder(path: string): Promise<boolean> {
  try {
    const st = await lstatLater(path)
    return st.isDirectory() && !st.isSymbolicLink()
  } catch {
    return false
  }
}

// Git.

interface GitResult {
  stdout: string
  stderr: string
  /** git said no (a non zero exit code, a timeout, or the process never ran). */
  failed: boolean
  /** git's own exit code when the process really finished; null for a timeout or a process that never ran. */
  exitCode: number | null
}

type GitCommandParts = { settings: string[]; env: NodeJS.ProcessEnv }

async function gitCommandParts(cwd: string, extraEnv: Record<string, string> = {}): Promise<GitCommandParts> {
  // No inherited GIT_WORK_TREE and friends: they would aim git at another folder than `cwd`.
  const env = {
    ...withoutRepoRouting({ ...process.env }),
    ...extraEnv,
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: '',
    // One of git's warnings is read below, so git must not translate it.
    LC_ALL: 'C'
  }
  return { settings: await sandboxGitArgs(cwd, env, false, GIT_TIMEOUT_MS), env }
}

/** Runs git with an argument list (never a shell string) in `cwd`, with replace refs, hooks and filters switched off. */
async function runGit(args: string[], cwd: string, input: string | Buffer = '', timeout = GIT_TIMEOUT_MS, extraEnv: Record<string, string> = {}): Promise<GitResult> {
  let parts: GitCommandParts
  try {
    parts = await gitCommandParts(cwd, extraEnv)
  } catch (err) {
    return { stdout: '', stderr: err instanceof Error ? err.message : String(err), failed: true, exitCode: null }
  }
  return new Promise((done) => {
    const child = execFile('git', [...parts.settings, ...args], { cwd, env: parts.env, timeout, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = (err as { code?: unknown } | null)?.code
      done({ stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), failed: Boolean(err), exitCode: err === null ? 0 : typeof code === 'number' ? code : null })
    })
    // A command that never reads standard input may already be gone; its own exit answer is what counts.
    child.stdin?.on('error', () => undefined)
    child.stdin?.end(input)
  })
}

/**
 * Runs git like runGit, but answers one NUL-terminated row at a time instead of holding all output.
 * This is for whole-index listings: a big project stays readable because only the rows the caller
 * keeps use memory. The same sandbox, timeout and no-shell rules apply.
 */
async function streamGitZ(args: string[], cwd: string, timeout: number, onRow: (row: string) => void): Promise<void> {
  const parts = await gitCommandParts(cwd)
  return new Promise((resolve, reject) => {
    const child = spawn('git', [...parts.settings, ...args], { cwd, env: parts.env, stdio: ['ignore', 'pipe', 'pipe'] })
    let rest = ''
    let stderr = ''
    let failure: Error | null = null
    const stop = (err: Error): void => {
      if (failure === null) failure = err
      child.kill('SIGTERM')
    }
    const timer = setTimeout(() => stop(new Error('git did not answer in time')), timeout)

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (failure !== null) return
      rest += chunk
      let at = rest.indexOf('\0')
      while (at !== -1) {
        const row = rest.slice(0, at)
        rest = rest.slice(at + 1)
        try {
          onRow(row)
        } catch (err) {
          stop(err instanceof Error ? err : new Error(String(err)))
          return
        }
        at = rest.indexOf('\0')
      }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-8192)
    })
    child.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      if (failure !== null) {
        reject(failure)
        return
      }
      if (code !== 0) {
        reject(new Error(`git exited with ${code === null ? `signal ${signal}` : `status ${code}`}${firstLine(stderr) ? ` (${firstLine(stderr)})` : ''}`))
        return
      }
      if (rest.length > 0) {
        reject(new Error('git gave an unterminated row'))
        return
      }
      resolve()
    })
  })
}

function firstLine(text: string): string {
  return (
    text
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? ''
  )
}

interface ListedWorktree {
  path: string
  /** The words after `locked` in git's list (empty when git gave none), or null when it is not locked. */
  locked: string | null
}

/** Reads `git worktree list --porcelain -z`: the first entry is the main working tree, the rest are linked ones. */
function parseWorktreeList(out: string): ListedWorktree[] {
  const list: ListedWorktree[] = []
  for (const field of out.split('\0')) {
    if (field.startsWith('worktree ')) {
      list.push({ path: field.slice('worktree '.length), locked: null })
    } else if (field === 'locked' || field.startsWith('locked ')) {
      const last = list[list.length - 1]
      if (last) last.locked = field.slice('locked'.length).trim()
    }
  }
  return list
}

/** A normal repository keeps its git folder inside its working folder; a bare one is its own git folder. */
function repositoryOf(commonDir: string): string {
  return basename(commonDir) === '.git' ? dirname(commonDir) : commonDir
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstatLater(path)
    return true
  } catch {
    return false
  }
}

/**
 * git could not say which repository the worktree folder `real` belongs to. "Its repository is gone"
 * is only said when the folders its `.git` file points at are really missing; a git that is not
 * installed, does not answer in time or does not trust the folder is not a gone repository.
 */
async function whyNoRepository(real: string, said: string): Promise<RepositoryLookup> {
  const unanswered: RepositoryLookup = { repo: null, problem: `Regatta could not ask git about it${said ? ` (${said})` : ''}, so it was kept.` }
  let pointer: string | undefined
  try {
    pointer = (await readFile(join(real, '.git'), 'utf8')).match(/^gitdir:\s*(.+)$/m)?.[1]?.trim()
  } catch {
    return unanswered
  }
  if (!pointer) return unanswered
  const gitdir = isAbsolute(pointer) ? pointer : resolve(real, pointer)
  // The folder git keeps for this worktree is there, so git failed for some other reason.
  if (await pathExists(gitdir)) return unanswered
  // It is gone: <git folder>/worktrees/<name>. With the git folder still there, the repository only forgot this worktree.
  const commonDir = dirname(dirname(gitdir))
  if (await pathExists(commonDir)) return { repo: repositoryOf(commonDir), problem: NOT_LISTED }
  return { repo: null, problem: REPOSITORY_GONE }
}

interface RepositoryLookup {
  /** The main repository folder; null when git cannot tell which one it is. */
  repo: string | null
  /** Why git cannot vouch for the worktree. Null when the repository knows it as a linked worktree. */
  problem: string | null
}

// A failed list keeps every lane of this repository. A successful list records each folder's
// reason for keeping it, or null for an unlocked linked worktree.
type WorktreeList = Map<string, string | null> | string
type ScanLists = Map<string, Promise<WorktreeList>>
type LaneHead = { branch: string | null; gitDir?: string; tip: string }

async function readWorktreeList(repo: string, stopAt?: string): Promise<WorktreeList> {
  const listed = await runGit(['worktree', 'list', '--porcelain', '-z'], repo)
  if (listed.failed) {
    const said = firstLine(listed.stderr)
    return `Regatta could not ask its repository about it${said ? ` (${said})` : ''}, so it was kept.`
  }
  const reasons = new Map<string, string | null>()
  for (const [index, entry] of parseWorktreeList(listed.stdout).entries()) {
    const real = (await safeRealpath(entry.path)) ?? entry.path
    if (reasons.has(real)) continue // As before, the first matching entry wins.
    let problem = null
    if (index === 0) problem = "It is the repository's own folder, not a worktree made from it, so it was kept."
    else if (entry.locked !== null && entry.locked !== TRASH_LOCK_REASON) {
      problem = `Git has it locked${entry.locked ? ` (${entry.locked})` : ''}, so it was kept. Unlock it in git first if you want it gone.`
    }
    reasons.set(real, problem)
    if (real === stopAt) break
  }
  return reasons
}

/**
 * Finds the main repository of the worktree folder `real` and asks it whether it lists the folder as
 * one of its linked worktrees (real paths compared, since git writes the path it resolved). A
 * worktree whose repository is gone, or that its repository no longer knows, is never removable.
 */
async function findRepository(real: string, lists?: ScanLists): Promise<RepositoryLookup & { head?: LaneHead }> {
  // Only the list combines these queries. A move still asks for the branch and the
  // operation directory separately, at the points where it needs them.
  const args = ['rev-parse', '--git-common-dir']
  if (lists) args.push('--git-dir', 'HEAD', '--symbolic-full-name', 'HEAD')
  const common = await runGit(args, real)
  let printed = common.failed ? '' : stripGitNewline(common.stdout)
  if (!printed) return whyNoRepository(real, firstLine(common.stderr))
  let head: LaneHead | undefined
  if (lists) {
    // Only paths can contain newlines. Read the tip and full ref from the end, and ask
    // separately for the two directories if their boundary is ambiguous (no -z here).
    const fields = printed.split('\n')
    const ref = fields.pop()
    const tip = fields.pop()
    if (!tip || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(tip) ||
        !ref || (ref !== 'HEAD' && !ref.startsWith('refs/heads/')) || common.stderr.trim()) {
      throw new Error('git could not identify the worktree')
    }
    head = { branch: ref === 'HEAD' ? null : ref.slice('refs/heads/'.length), tip }
    if (fields.length > 2) return { ...await findRepository(real), head }
    const [root, dir] = fields
    if (!root || !dir) throw new Error('git could not identify the worktree directories')
    printed = root
    head.gitDir = isAbsolute(dir) ? dir : resolve(real, dir)
  }
  const repo = repositoryOf(isAbsolute(printed) ? printed : resolve(real, printed))

  // Share even the in-flight request, but only within one report. A move has no map and
  // reads a fresh list for just this worktree, stopping at the first match.
  const pending = lists?.get(repo) ?? readWorktreeList(repo, lists ? undefined : real)
  lists?.set(repo, pending)
  const list = await pending
  if (typeof list === 'string') return { head, repo, problem: list }
  return { head, repo, problem: list.has(real) ? list.get(real)! : NOT_LISTED }
}

async function branchOf(real: string): Promise<string | null> {
  // Not --short: with a tag of the same name it gives heads/<branch>.
  const out = await runGit(['symbolic-ref', '-q', 'HEAD'], real)
  const name = out.failed ? '' : out.stdout.trim().replace(/^refs\/heads\//, '')
  return name || null
}

interface WorktreeStateAnswer {
  state: LeftoverWorktreeState
  /** Up to two ignored names that are not derived dependency folders, relative to the worktree. */
  ignoredFiles: string[]
}

function splitZ(out: string): string[] {
  return out.split('\0').filter((part) => part.length > 0)
}

/** True for status output that shows unsaved work. Ignored files never appear here. */
function statusShowsWork(out: string): boolean {
  return splitZ(out).length > 0
}

/** Removes the slash git uses only to mark a directory in ls-files output. */
function withoutDirectorySlash(path: string): string {
  return path.replace(/\/+$/, '')
}

/** The relative path of the node_modules folder an ignored entry is or sits inside, at any depth, or null. */
function nodeModulesCandidate(path: string): string | null {
  const parts = withoutDirectorySlash(path).split('/')
  const index = parts.indexOf('node_modules')
  return index === -1 ? null : parts.slice(0, index + 1).join('/')
}

function insideGitFolder(path: string, folder: string): boolean {
  return path === folder || path.startsWith(`${folder}/`)
}

/**
 * Which of these candidate folders git's ignore rules really name. ls-files --directory can also print
 * parent folders that are not ignored themselves; those are dropped here, and the ignored files in them
 * stay in the list with their own names.
 */
async function reallyIgnoredSet(real: string, paths: string[], deadline: number): Promise<Set<string>> {
  const out = new Set<string>()
  for (let at = 0; at < paths.length; at += IGNORED_CHECK_BATCH) {
    const batch = paths.slice(at, at + IGNORED_CHECK_BATCH)
    if (batch.length === 0) continue
    // check-ignore reads names, not globs. Only protect a leading colon from pathspec magic.
    // Ask for non-matches too: a parent printed by ls-files may itself be visible, but a
    // missing answer must never be taken to mean that a file is safe to discard.
    const spelled = batch.map((path) => `./${path}`)
    const check = await runGit(['check-ignore', '-z', '--no-index', '--verbose', '--non-matching', '--stdin'], real, `${spelled.join('\0')}\0`, ignoredBudgetLeft(deadline))
    if (check.failed && check.exitCode !== 1) {
      throw new Error(`git could not check an ignore rule${firstLine(check.stderr) ? ` (${firstLine(check.stderr)})` : ''}`)
    }
    // Each answer is source, line, pattern, pathname. Non-matches have three empty fields.
    const fields = check.stdout.split('\0')
    if (fields.pop() !== '' || fields.length !== batch.length * 4) throw new Error('git did not answer for every ignored name')
    for (let i = 0; i < batch.length; i++) {
      if (fields[i * 4 + 3] !== spelled[i]) throw new Error('git gave an ignore answer for another name')
      const pattern = fields[i * 4 + 2]!
      if (pattern && !pattern.startsWith('!')) out.add(batch[i]!)
    }
  }
  return out
}

function ignoredBudgetLeft(deadline: number): number {
  const left = deadline - Date.now()
  if (left <= 0) throw new Error('git ignored-file scan went over its time budget')
  return left
}

interface IndexNotes {
  /** Paths the index holds as submodules (mode 160000). */
  submodules: string[]
  /** Per folder, the index entry of each file marked skip-worktree or assume-unchanged: git status never says that one changed. */
  unwatched: Map<string, Map<string, { oid: string; mode: string; skip: boolean }>>
}

/**
 * What git status cannot answer about the index, streamed so a huge index never fills runGit's
 * output buffer. Only the index is read here: no submodule configuration, hook or command is run.
 */
async function indexNotes(real: string): Promise<IndexNotes> {
  const notes: IndexNotes = { submodules: [], unwatched: new Map() }
  try {
    await streamGitZ(['ls-files', '-z', '--stage', '-v'], real, GIT_TIMEOUT_MS, (row) => {
      const tab = row.indexOf('\t')
      const [tag, mode, oid] = row.slice(0, tab).split(' ')
      if (tab === -1 || !tag || !mode || !oid) throw new Error('git gave an index line Regatta could not read')
      const path = row.slice(tab + 1)
      if (mode === '160000') notes.submodules.push(path)
      // -v: S is skip-worktree, a small letter is assume-unchanged.
      else if (tag === 'S' || tag !== tag.toUpperCase()) {
        const folder = dirname(path)
        if (!notes.unwatched.has(folder)) notes.unwatched.set(folder, new Map())
        notes.unwatched.get(folder)!.set(path, { oid, mode, skip: tag.toUpperCase() === 'S' })
      }
    })
  } catch (err) {
    const said = err instanceof Error ? firstLine(err.message) : ''
    throw new Error(`git could not list the index${said ? ` (${said})` : ''}`)
  }
  return notes
}

/** True when a submodule path holds a checkout, or when that cannot be told (the safe answer). */
async function submoduleCheckoutPresent(real: string, path: string): Promise<boolean> {
  const full = join(real, path)
  let st
  try {
    st = await lstatLater(full)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    return code !== 'ENOENT' && code !== 'ENOTDIR'
  }
  if (st.isSymbolicLink()) return true
  if (!st.isDirectory()) return false
  try {
    return (await readdir(full)).length > 0
  } catch {
    return true
  }
}

/** True when the lane's index holds a submodule with a checkout whose inside git status cannot see. */
async function hasCheckedOutSubmodule(real: string, submodules: string[]): Promise<boolean> {
  for (const path of submodules) {
    if (await submoduleCheckoutPresent(real, path)) return true
  }
  return false
}

/**
 * True when a file git status was told not to watch differs from its index entry. Each
 * folder is read once, so a sparse checkout, whose marked files are not on disk, costs no look per file.
 */
async function unwatchedFileChanged(real: string, unwatched: IndexNotes['unwatched']): Promise<boolean> {
  // The disk may spell a name with other capitals or accents than the index; the content decides below.
  const spelling = (name: string): string => name.normalize('NFC').toLowerCase()
  const here: [path: string, oid: string][] = []
  let sparse: boolean | undefined
  for (const [folder, files] of unwatched) {
    let onDisk: Set<string>
    try {
      onDisk = new Set((await readdir(join(real, folder))).map(spelling))
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err
      onDisk = new Set()
    }
    for (const [path, { oid, mode, skip }] of files) {
      if (!onDisk.has(spelling(basename(path)))) {
        if (!skip) return true
        if (sparse === undefined) {
          const config = await runGit(['config', '--bool', '--get', 'core.sparseCheckout'], real)
          sparse = !config.failed && config.stdout.trim() === 'true'
        }
        if (!sparse) return true
        continue
      }
      const file = join(real, path)
      const st = await lstatLater(file)
      if (mode === '120000') {
        if (!st.isSymbolicLink()) return true
        // The index stores the link text. Never hash the file it points to.
        const hash = await runGit(['hash-object', '--stdin'], real, await readlink(file, { encoding: 'buffer' }))
        if (hash.failed || hash.stdout.trim() !== oid) return true
      } else {
        if (!st.isFile() || mode !== (st.mode & 0o100 ? '100755' : '100644')) return true
        here.push([path, oid])
      }
    }
  }
  if (here.length === 0) return false
  // hash-object reads one name a line and unquotes one that starts with a quote; such a name counts as changed.
  if (here.some(([path]) => path.includes('\n') || path.startsWith('"'))) return true
  const hashed = await runGit(['hash-object', '--stdin-paths'], real, `${here.map(([path]) => path).join('\n')}\n`)
  if (hashed.failed) throw new Error('git could not read a file it was told not to watch')
  return hashed.stdout !== `${here.map(([, oid]) => oid).join('\n')}\n`
}

/** True when the index holds a file in this folder, so it is not only a derived dependency copy. */
async function hasTrackedFiles(real: string, path: string, deadline: number): Promise<boolean> {
  let found = false
  try {
    await streamGitZ(['ls-files', '-z', '--cached', '--', `:(literal)${path}`], real, ignoredBudgetLeft(deadline), () => {
      found = true
    })
  } catch (err) {
    const said = err instanceof Error ? firstLine(err.message) : ''
    throw new Error(`git could not list tracked files${said ? ` (${said})` : ''}`)
  }
  return found
}

interface NestedScanItem {
  path: string
  kind: 'modules' | 'package'
  /** True when this path or one of its parents is a link, so its real path is needed against loops. */
  linked: boolean
  /** Real key of the starting folder, so a link back to it is seen once. */
  realKey?: string
}

/** Whether an entry can hold more entries, asking lstat only when the filesystem gave no type. */
async function folderEntryBits(path: string, entry: Dirent): Promise<{ folder: boolean; linked: boolean } | null> {
  let folder = entry.isDirectory()
  let linked = entry.isSymbolicLink()
  if (!folder && !linked && !entry.isFile()) {
    try {
      const stat = await lstatLater(path)
      folder = stat.isDirectory()
      linked = stat.isSymbolicLink()
    } catch {
      return null
    }
  }
  return { folder, linked }
}

/** Directory entries, or null for a link that does not lead to a folder. Other errors mean the scan cannot answer. */
async function directoryEntries(path: string): Promise<Dirent[] | null> {
  try {
    return await readdir(path, { withFileTypes: true })
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return null
    throw err
  }
}

/**
 * Git repositories at package roots inside a node_modules folder. The walk reads each package root once and
 * follows only package-manager structure: scopes, pnpm's store and nested node_modules folders. It never reads a
 * package's whole tree, so an ordinary install stays cheap, while links are keyed by their real path against loops.
 */
async function nestedRepositories(modules: string, laneReal: string, deadline: number): Promise<string[]> {
  const modulesReal = await safeRealpath(modules)
  if (modulesReal === null || modulesReal === laneReal || !inside(laneReal, modulesReal)) return []
  const pending: NestedScanItem[] = [{ path: modules, kind: 'modules', linked: false, realKey: modulesReal }]
  const seen = new Set<string>()
  const repositories: string[] = []

  let current: NestedScanItem[] = pending.splice(0)
  while (current.length > 0) {
    const following: NestedScanItem[] = []
    await mapLimit(current, 4, async (item) => {
      ignoredBudgetLeft(deadline)
      const realItem = item.linked ? await safeRealpath(item.path) : null
      // A link is evidence only when its real target stays inside this lane. The lane itself is not
      // a nested repository, and a target anywhere else does not go away with the lane.
      if (item.linked && (realItem === null || realItem === laneReal || !inside(laneReal, realItem))) return
      const key = item.realKey ?? realItem ?? item.path
      const seenKey = `${item.kind}:${key}`
      if (seen.has(seenKey)) return
      seen.add(seenKey)
      const entries = await directoryEntries(item.path)
      if (entries === null) return
      if (entries.some((entry) => entry.name === '.git')) repositories.push(item.path)

      if (item.kind === 'package') {
        const nested = entries.find((entry) => entry.name === 'node_modules')
        if (nested) {
          const nestedPath = join(item.path, 'node_modules')
          const bits = await folderEntryBits(nestedPath, nested)
          if (bits && (bits.folder || bits.linked)) following.push({ path: nestedPath, kind: 'modules', linked: item.linked || bits.linked })
        }
        return
      }

      for (const entry of entries) {
        if (entry.name === '.git') continue
        const path = join(item.path, entry.name)
        const bits = await folderEntryBits(path, entry)
        if (!bits || (!bits.folder && !bits.linked)) continue
        const linked = item.linked || bits.linked
        if (entry.name.startsWith('@') || entry.name === '.pnpm') {
          if (bits.linked) {
            const realScope = await safeRealpath(path)
            if (realScope === null || realScope === laneReal || !inside(laneReal, realScope)) continue
          }
          const insideEntries = await directoryEntries(path)
          if (insideEntries === null) continue
          if (insideEntries.some((child) => child.name === '.git')) repositories.push(path)
          for (const child of insideEntries) {
            const childPath = join(path, child.name)
            const childBits = await folderEntryBits(childPath, child)
            if (!childBits || (!childBits.folder && !childBits.linked)) continue
            following.push({ path: childPath, kind: 'package', linked: linked || childBits.linked })
          }
          continue
        }
        following.push({ path, kind: 'package', linked })
      }
    })
    current = following
  }
  return repositories.sort()
}

/** True when git answered with only "this ref is not there", which is a fact, not a failure. */
function missingGitRef(result: GitResult): boolean {
  return result.failed && result.exitCode === 1 && result.stderr.trim().length === 0
}

/**
 * Whether one repository hidden in node_modules holds work that would be lost with the lane.
 * Null means git proved its head has a remote-tracking copy, with no changes and no stash.
 */
async function nestedRepositoryProblem(modules: string, candidate: string, repoPath: string, deadline: number): Promise<string | null> {
  const inside = relative(modules, repoPath)
  const shown = inside ? join(candidate, inside) : candidate
  const cannot = `Regatta could not look inside a git repository inside node_modules at ${shown}, so it was kept.`
  const problem = (what: string): string => `A git repository inside node_modules at ${shown} ${what}, so it was kept.`
  try {
    // Without a ceiling git would answer for the lane above a broken or emptied nested .git.
    const ceiling = { GIT_CEILING_DIRECTORIES: dirname((await safeRealpath(repoPath)) ?? repoPath) }
    const status = await runGit(
      ['--no-optional-locks', '-c', 'submodule.recurse=false', 'status', '--porcelain=v1', '--untracked-files=normal', '-z'],
      repoPath,
      '',
      ignoredBudgetLeft(deadline),
      ceiling
    )
    if (status.failed) return cannot
    if (statusShowsWork(status.stdout)) return problem('has changed files')

    const stash = await runGit(['rev-parse', '--verify', '--quiet', 'refs/stash'], repoPath, '', ignoredBudgetLeft(deadline), ceiling)
    if (!stash.failed && /^[0-9a-f]{40,64}$/.test(stash.stdout.trim())) return problem('has a stash')
    if (stash.failed && !missingGitRef(stash)) return cannot

    const tipOut = await runGit(['rev-parse', '--verify', '--quiet', 'HEAD'], repoPath, '', ignoredBudgetLeft(deadline), ceiling)
    const tip = tipOut.failed ? '' : stripGitNewline(tipOut.stdout)
    if (!tip && !missingGitRef(tipOut)) return cannot
    // Refs inside the nested repository go away with the lane; only a remote-tracking ref is evidence
    // of a copy outside it. Count HEAD when it exists and every local ref, since a unique side branch
    // is work too, even when HEAD still names a branch with no commit.
    const uniqueArgs = ['rev-list', '--count']
    if (tip) uniqueArgs.push(tip)
    uniqueArgs.push('--all', '--not', '--remotes')
    const uniqueOut = await runGit(uniqueArgs, repoPath, '', ignoredBudgetLeft(deadline), ceiling)
    if (uniqueOut.failed || !/^\d+$/.test(uniqueOut.stdout.trim())) return cannot
    return Number(uniqueOut.stdout.trim()) > 0 ? problem('has commits that exist nowhere else') : null
  } catch {
    return cannot
  }
}

interface IgnoredWorkAnswer {
  names: string[]
  nestedProblem: string | null
}

/**
 * Ignored untracked files and folders that are someone's possible work, with up to two names kept for the row.
 * Entries are checked in large stdin batches, in git's order, and the scan ends as soon as two real ignored
 * names are known. check-ignore also decides whether a folder named node_modules itself is ignored; only then
 * can it be derived content. A git repository hidden in a package is opened before that answer: its changes,
 * stash or commits with no remote-tracking copy keep the lane, and so does a question git cannot answer. If the
 * short scan budget runs out first, the caller keeps the lane as unknown rather than risking a false "merged".
 */
async function ignoredWorkFiles(real: string): Promise<IgnoredWorkAnswer> {
  const deadline = Date.now() + IGNORED_SCAN_BUDGET_MS
  const empty: IgnoredWorkAnswer = { names: [], nestedProblem: null }
  const ignored = await runGit(['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'], real, '', ignoredBudgetLeft(deadline))
  if (ignored.failed) throw new Error(`git could not list ignored files${firstLine(ignored.stderr) ? ` (${firstLine(ignored.stderr)})` : ''}`)
  const entries = splitZ(ignored.stdout).map(withoutDirectorySlash).filter((path) => path.length > 0)
  if (entries.length === 0) return empty

  type CandidateInspection = { derived: boolean; problem: string | null }
  type CandidateInfo = { inspection: Promise<CandidateInspection> | null }
  const candidates = new Map<string, CandidateInfo>()
  const candidateFor = (path: string): string | null => {
    const candidate = nodeModulesCandidate(path)
    if (candidate !== null && !candidates.has(candidate)) candidates.set(candidate, { inspection: null })
    return candidate
  }

  const inspectCandidate = async (candidate: string, itselfIgnored: boolean): Promise<CandidateInspection> => {
    const info = candidates.get(candidate)
    if (!info) return { derived: false, problem: null }
    info.inspection ??= (async (): Promise<CandidateInspection> => {
      const modules = join(real, candidate)
      const repositories = await nestedRepositories(modules, real, deadline)
      for (const repoPath of repositories) {
        const found = await nestedRepositoryProblem(modules, candidate, repoPath, deadline)
        if (found !== null) return { derived: false, problem: found }
      }
      const tracked = await hasTrackedFiles(real, candidate, deadline)
      const realFolder = await isRealFolder(modules)
      const rootRepository = repositories.includes(modules)
      return { derived: itselfIgnored && realFolder && !tracked && !rootRepository, problem: null }
    })()
    return info.inspection
  }

  const names: string[] = []
  let nestedProblem: string | null = null
  for (let at = 0; at < entries.length; at += IGNORED_CHECK_BATCH) {
    ignoredBudgetLeft(deadline)
    const chunk = entries.slice(at, at + IGNORED_CHECK_BATCH)
    const chunkCandidates = [...new Set(chunk.map(candidateFor).filter((path): path is string => path !== null))]
    // Two names are enough for the row, but they are never a reason to skip a later node_modules
    // folder: a repository in it can still be the only copy of someone's work.
    if (names.length >= IGNORED_NAMES_AT_MOST && chunkCandidates.length === 0) continue
    const toAsk = new Set<string>()
    if (names.length < IGNORED_NAMES_AT_MOST) for (const path of chunk) toAsk.add(path)
    for (const candidate of chunkCandidates) toAsk.add(candidate)
    const ignoredPaths = toAsk.size === 0 ? new Set<string>() : await reallyIgnoredSet(real, [...toAsk], deadline)
    for (let index = 0; index < chunk.length; index++) {
      if ((index & 127) === 0) ignoredBudgetLeft(deadline)
      const path = chunk[index]!
      const candidate = nodeModulesCandidate(path)
      if (candidate !== null) {
        const inspection = await inspectCandidate(candidate, ignoredPaths.has(candidate))
        nestedProblem ??= inspection.problem
        if (nestedProblem !== null) return { names, nestedProblem }
        if (inspection.derived) continue
      }
      if (names.length >= IGNORED_NAMES_AT_MOST || !ignoredPaths.has(path)) continue
      names.push(path)
    }
  }
  ignoredBudgetLeft(deadline)
  return { names, nestedProblem }
}

function combinedState(unsaved: boolean, unpublished: boolean, ignored: boolean): LeftoverWorktreeState {
  if (unsaved && unpublished && ignored) return 'unsaved-unpublished-ignored'
  if (unsaved && unpublished) return 'unsaved-unpublished'
  if (unsaved && ignored) return 'unsaved-ignored'
  if (unpublished && ignored) return 'unpublished-ignored'
  if (unsaved) return 'unsaved'
  if (unpublished) return 'unpublished'
  if (ignored) return 'ignored'
  return 'merged'
}

interface FileFacts {
  unsaved: boolean
  ignoredFiles: string[]
  nestedProblem: string | null
}

/** Null for a checked-out submodule. The list checks operation markers once it has the private git directory. */
async function worktreeFiles(real: string, checkOperation: boolean): Promise<FileFacts | null> {
  const notes = await indexNotes(real)
  if (await hasCheckedOutSubmodule(real, notes.submodules)) return null
  const status = await runGit(['--no-optional-locks', '-c', 'submodule.recurse=false', 'status', '--porcelain=v1', '--untracked-files=normal', '-z'], real)
  if (status.failed) throw new Error(`git status could not answer${firstLine(status.stderr) ? ` (${firstLine(status.stderr)})` : ''}`)
  // git skips a folder it cannot open with only a warning, and then everything looks clean.
  if (status.stderr.includes('could not open directory')) throw new Error('git could not look into every folder')
  const unsaved = statusShowsWork(status.stdout) ||
    (checkOperation && (await operationInProgress(real)) !== null) ||
    (await unwatchedFileChanged(real, notes.unwatched))
  const ignored = await ignoredWorkFiles(real)
  return { unsaved, ignoredFiles: ignored.names, nestedProblem: ignored.nestedProblem }
}

async function currentTip(real: string): Promise<string> {
  const tipOut = await runGit(['rev-parse', '--verify', '--quiet', 'HEAD'], real)
  const tip = tipOut.failed ? '' : stripGitNewline(tipOut.stdout)
  if (!tip) throw new Error('git could not tell which commit it is on')
  return tip
}

/** Before a move, repeat all checks for this lane alone, without using any part of a scan. */
async function leftoverState(real: string, repo: string, branch: string | null): Promise<WorktreeStateAnswer> {
  const files = await worktreeFiles(real, true)
  if (!files || files.nestedProblem !== null) return { state: 'unknown', ignoredFiles: [] }
  const unpublished = (await countCommitsOnlyOnBranch(repo, branch ?? '', await currentTip(real))) > 0
  return { state: combinedState(files.unsaved, unpublished, files.ignoredFiles.length > 0), ignoredFiles: files.ignoredFiles }
}

// What is in use.

/** Real paths of everything an open pane, heat, night run or flow run uses. Null when that cannot be told. */
async function realPathsInUse(deps: StorageDeps): Promise<Set<string> | null> {
  let paths: string[]
  try {
    paths = deps.inUse()
  } catch {
    return null
  }
  const out = new Set<string>()
  for (const path of paths) {
    const real = await safeRealpath(path)
    if (real) out.add(real)
  }
  return out
}

/** True when something in use is the folder itself or sits inside it. */
function usedBy(used: Set<string>, real: string): boolean {
  for (const path of used) if (path === real || inside(real, path)) return true
  return false
}

// Leftovers.

interface Candidate {
  /** Where the scan found it: <worktreesDir>/<name> (heats, night watch and flows) or <worktreesDir>/<repo folder>/<name> (panes). */
  path: string
  real: string
}

interface Listing {
  /** worktreesDir after realpath, or null when it is not there. */
  base: string | null
  used: Set<string> | null
  /** Every worktree at either depth (a folder holding a `.git` file), in use or not, in path order. */
  found: Candidate[]
}

/**
 * What a folder under worktreesDir is. A linked worktree keeps its pointer in a `.git` FILE. A `.git`
 * of any other kind (a repository's folder, a link) means something that is not Regatta's to look
 * into. Anything else is a plain folder, which may hold worktrees one level down.
 */
async function kindOf(path: string): Promise<'worktree' | 'other' | 'plain' | null> {
  if (!(await isRealFolder(path))) return null
  try {
    return (await lstatLater(join(path, '.git'))).isFile() ? 'worktree' : 'other'
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'plain' : 'other'
  }
}

/**
 * Lists the worktrees under worktreesDir at the two depths Regatta uses: directly in it (the folders
 * heats, night watch and flows make: `heat-<id>-<lane>`) and one folder down (the panes' worktrees:
 * `<repo folder>/<name>`). A worktree is a leaf, never entered. Nothing deeper is looked at and no
 * link is followed.
 */
async function listFolders(deps: StorageDeps): Promise<Listing> {
  const base = await safeRealpath(deps.worktreesDir)
  const used = await realPathsInUse(deps)
  const found: Candidate[] = []
  if (base === null) return { base, used, found }

  const add = async (path: string): Promise<void> => {
    const real = await safeRealpath(path)
    if (real !== null && inside(base, real)) found.push({ path, real })
  }

  let firstLevel: string[]
  try {
    firstLevel = (await readdir(deps.worktreesDir)).sort()
  } catch {
    return { base, used, found }
  }
  for (const first of firstLevel) {
    if (first === TRASH_DIR_NAME) continue
    const firstPath = join(deps.worktreesDir, first)
    const kind = await kindOf(firstPath)
    if (kind === 'worktree') {
      await add(firstPath)
      continue
    }
    if (kind !== 'plain') continue
    let names: string[]
    try {
      names = (await readdir(firstPath)).sort()
    } catch {
      continue
    }
    for (const name of names) {
      const path = join(firstPath, name)
      if ((await kindOf(path)) === 'worktree') await add(path)
    }
  }
  return { base, used, found: found.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)) }
}

/** Sentence case with a full stop, for a reason written as a fragment. */
function sentence(text: string): string {
  const trimmed = text.trim()
  if (!trimmed) return trimmed
  const first = trimmed.charAt(0).toUpperCase() + trimmed.slice(1)
  return /[.!?]$/.test(first) ? first : `${first}.`
}

interface HistoryCheck {
  unsaved: boolean
  ignoredFiles: string[]
  row: LeftoverWorktree
  repo: string
  identity: string
  branch: string | null
  tip: string
}

function checkFailed(row: LeftoverWorktree, err: unknown): void {
  const said = err instanceof Error ? firstLine(err.message) : ''
  row.reason ??= `Regatta could not check it${said ? ` (${said})` : ''}, so it was kept. Scan again to try once more.`
}

/** Rows start out kept and unknown. Only a completed history check can make one selectable. */
async function describeLeftover(candidate: Candidate, unknownUse: boolean, deferred: boolean, lists: ScanLists, groups: Map<string, HistoryCheck[]>): Promise<LeftoverWorktree> {
  const { path, real } = candidate
  const size = deferred ? pendingMeasure() : await measure(path)
  const row: LeftoverWorktree = {
    path, bytes: size.bytes, changedAt: size.changedAt, sizeState: deferred ? 'measuring' : measuredState(size),
    repo: null, branch: null, state: 'unknown', ignoredFiles: [], removable: false, reason: null
  }
  try {
    // Read HEAD after the file checks, so a commit made during those checks is included.
    // Still ask the repository on failure: it may know why the worktree cannot be checked.
    const identity = worktreeIdentity(real)
    const files = await worktreeFiles(real, false).catch((err: unknown) =>
      err instanceof Error ? err : new Error(String(err)))
    const { repo, problem, head } = await findRepository(real, lists)
    row.repo = repo
    row.reason = problem
    if (!repo || !head) return row
    row.branch = head.branch
    if (unknownUse) row.reason ??= 'Regatta could not tell which worktrees are open, so it was kept.'
    if (!identity || worktreeIdentity(real) !== identity) {
      row.reason ??= 'Regatta cannot tell whether it is the worktree it made, so it was kept.'
      return row
    }
    if (files instanceof Error) throw files
    if (!files) {
      row.reason ??= 'It holds a submodule, and git cannot see from here what is inside, so it was kept.'
      return row
    }
    if (files.nestedProblem !== null) {
      row.reason ??= files.nestedProblem
      return row
    }
    const unsaved = files.unsaved || (head.gitDir ? operationInGitDir(head.gitDir) : await operationInProgress(real)) !== null
    const group = groups.get(repo) ?? []
    group.push({ row, repo, identity, branch: row.branch, tip: head.tip, unsaved, ignoredFiles: files.ignoredFiles })
    groups.set(repo, group)
  } catch (err) {
    checkFailed(row, err)
  }
  return row
}

function finishRow({ row, identity, unsaved, ignoredFiles }: HistoryCheck, unpublished: boolean): void {
  row.state = combinedState(unsaved, unpublished, ignoredFiles.length > 0)
  row.ignoredFiles = ignoredFiles
  row.removable = row.reason === null
  if (row.removable) row.identity = identity
}

/** A zero count even with every lane's branch excluded proves that all their commits exist
 * elsewhere. Otherwise ask about each lane separately. A failed query never authorizes a move. */
async function checkHistory(groups: Map<string, HistoryCheck[]>): Promise<void> {
  const separate: HistoryCheck[] = []
  await mapLimit([...groups], CHECKS_AT_ONCE, async ([repo, group]) => {
    try {
      const count = await countCommitsOnlyOnBranches(repo, group, true)
      if (count > 0 && group.length > 1) {
        for (const check of group) separate.push(check)
      } else {
        for (const check of group) finishRow(check, count > 0)
      }
    } catch (err) {
      for (const { row } of group) checkFailed(row, err)
    }
  })
  await mapLimit(separate, CHECKS_AT_ONCE, async (check) => {
    try {
      finishRow(check, (await countCommitsOnlyOnBranches(check.repo, [check], true)) > 0)
    } catch (err) {
      checkFailed(check.row, err)
    }
  })
}

/** Every unused worktree, including any reason the move just gave for keeping it. */
async function findLeftovers(deps: StorageDeps, kept: Map<string, string>, deferred: boolean): Promise<LeftoverWorktree[]> {
  const listing = await listFolders(deps)
  const unused = listing.found.filter((candidate) => listing.used === null || !usedBy(listing.used, candidate.real))
  const lists: ScanLists = new Map()
  const groups = new Map<string, HistoryCheck[]>()
  const rows = await mapLimit(unused, CHECKS_AT_ONCE, (candidate) =>
    describeLeftover(candidate, listing.used === null, deferred, lists, groups))
  await checkHistory(groups)
  return rows.map((row, index) => {
    const note = kept.get(unused[index]!.real)
    return note ? { ...row, removable: false, reason: note } : row
  })
}

/** What the newest list said about each lane. A window sends what it showed itself, since another list can come in between. */
export type ShownStates = Record<string, WorktreeSelection>
let listedStates: ShownStates = {}

/** True when a lane holds a kind of work now that the person was not shown when they chose it. */
function hasUnshownWork(shown: LeftoverWorktreeState, now: LeftoverWorktreeState): boolean {
  return now !== 'merged' && now.split('-').some((fact) => !shown.split('-').includes(fact))
}

async function report(deps: StorageDeps, kept: Map<string, string>, emptyErrors: ReadonlyMap<string, string> | undefined, options: StorageScanOptions, closedBefore: number): Promise<StorageReport> {
  const deferred = options.background === true
  const itemsThere: string[] = []
  for (const def of ITEM_DEFS) if (await pathExists(def.at(deps))) itemsThere.push(def.at(deps))
  const [items, leftovers, trash] = await Promise.all([
    measureItems(deps, deferred),
    findLeftovers(deps, kept, deferred),
    listTrash(deps.worktreesDir, emptyErrors)
  ])
  const scanId = ++scanSequence
  const next = { scanId, items, leftovers, trash, scannedAt: Date.now() }
  listedStates = Object.fromEntries(leftovers.map(({ path, state, repo, identity }) => [path, { state, repo, identity }]))
  if (deferred && closedBefore === timesClosed) {
    const lanes = leftovers.map((leftover) => leftover.path)
    startMeasurements(scanId, [...lanes, ...items.map((item) => item.path)], new Set([...lanes, ...itemsThere]), options.onMeasured)
  }
  return next
}

interface ScanJob {
  deps: StorageDeps
  kept: Map<string, string>
  emptyErrors: ReadonlyMap<string, string> | undefined
  background: boolean
  /** Only a plain list may share a scan already running. A scan after a move or an emptying is always fresh. */
  reusable: boolean
  closedBefore: number
  callbacks: Set<(measurement: StorageMeasurement) => void>
  promise: Promise<StorageReport>
  resolve: (report: StorageReport) => void
  reject: (err: unknown) => void
}

const scanQueue: ScanJob[] = []
let activeScanJob: ScanJob | null = null
let scanPumpRunning = false

/** The whole app gets one structural scan at a time. A matching list request made during one takes that answer. */
function enqueueScanReport(
  deps: StorageDeps,
  kept: Map<string, string>,
  emptyErrors: ReadonlyMap<string, string> | undefined,
  options: StorageScanOptions,
  reusable: boolean,
  closedBefore = timesClosed
): Promise<StorageReport> {
  const background = options.background === true
  if (reusable) {
    const existing = [activeScanJob, ...scanQueue].find((job) => job?.reusable && job.deps === deps && job.background === background)
    if (existing) {
      if (options.onMeasured) existing.callbacks.add(options.onMeasured)
      return existing.promise
    }
  }

  let resolveJob!: (report: StorageReport) => void
  let rejectJob!: (err: unknown) => void
  const promise = new Promise<StorageReport>((resolve, reject) => {
    resolveJob = resolve
    rejectJob = reject
  })
  const callbacks = new Set<(measurement: StorageMeasurement) => void>()
  if (options.onMeasured) callbacks.add(options.onMeasured)
  const job: ScanJob = { deps, kept, emptyErrors, background, reusable, closedBefore, callbacks, promise, resolve: resolveJob, reject: rejectJob }
  scanQueue.push(job)
  void pumpScanQueue()
  return promise
}

async function pumpScanQueue(): Promise<void> {
  if (scanPumpRunning) return
  scanPumpRunning = true
  try {
    while (scanQueue.length > 0) {
      const job = scanQueue.shift()!
      activeScanJob = job
      // A newer structural scan always replaces the measurement of the scan before it.
      cancelStorageMeasurements()
      try {
        const reportOut = await report(job.deps, job.kept, job.emptyErrors, {
          background: job.background,
          onMeasured: (measurement) => {
            for (const callback of job.callbacks) callback(measurement)
          }
        }, job.closedBefore)
        job.resolve(reportOut)
      } catch (err) {
        job.reject(err)
      } finally {
        activeScanJob = null
      }
    }
  } finally {
    scanPumpRunning = false
  }
}

export async function scanStorage(deps: StorageDeps, options: StorageScanOptions = {}): Promise<StorageReport> {
  return enqueueScanReport(deps, new Map(), undefined, options, true)
}

// Moving leftovers to trash and emptying trash.

function skipped(requested: string, why: string): void {
  console.log(`storage: skipped ${requested}: ${why}`)
}

/**
 * Turns a refusal from trashOwnedWorktree into a sentence for the user: without the path it starts
 * with or the path git quotes, and without git's advice to force, which Regatta never gives.
 */
function keptReason(reason: string | null, real: string): string {
  let text = (reason ?? 'It was kept.').trim()
  const prefix = `${real} was kept: `
  if (text.startsWith(prefix)) text = text.slice(prefix.length)
  text = text.replace(/^(fatal|error): /i, '').split(`'${real}'`).join('it').split(real).join('it')
  text = text.replace(/[,;]\s*use\b.*$/i, '')
  if (/(^|\s)--?[a-z]/i.test(text)) text = 'Git would not move it'
  return sentence(text)
}

/**
 * Moves one chosen leftover worktree to Regatta's trash through trashOwnedWorktree (removeOwnedWorktree),
 * or keeps it and notes why in `kept`.
 */
async function removeOne(deps: StorageDeps, requested: string, base: string | null, kept: Map<string, string>, moved: string[], shown: WorktreeSelection | null | undefined): Promise<void> {
  const real = await safeRealpath(requested)
  if (real === null) return skipped(requested, 'no such folder')
  // Strictly inside: worktreesDir itself is never a candidate.
  if (base === null || !inside(base, real)) return skipped(requested, 'not inside the worktrees folder')

  // A fresh look: only what is a leftover right now, and not in use, may go.
  const listing = await listFolders(deps)
  const candidate = listing.found.find((found) => found.real === real)
  if (!candidate) return skipped(requested, 'not a worktree in the worktrees folder')
  if (listing.used === null) return skipped(requested, 'could not tell what is in use')
  if (usedBy(listing.used, real)) return skipped(requested, 'still in use')

  const lookup = await findRepository(real)
  if (lookup.repo === null || lookup.problem !== null) {
    kept.set(real, lookup.problem ?? REPOSITORY_GONE)
    return
  }
  const repo = lookup.repo
  const identity = worktreeIdentity(real)
  if (shown !== undefined && (!shown?.identity || shown.repo !== repo || shown.identity !== identity)) {
    kept.set(real, shown?.identity ? 'A different worktree is here now. Check the list again.' : 'The list did not show this worktree. Check the list again.')
    return
  }
  const branch = await branchOf(real)

  try {
    await withRepoLock(repo, async () => {
      // A program Regatta does not know, such as the agent of another copy with app data of its own.
      const programs = await inUseInside(real)
      if (programs.length > 0) {
        const unknown = programs[0] === COULD_NOT_CHECK
        kept.set(real, unknown ? 'Kept, because Regatta could not check for running programs.' : `In use by ${programs.join(', ')}, so it was kept.`)
        return
      }
      const usedNow = await realPathsInUse(deps)
      if (usedNow === null || usedBy(usedNow, real)) return skipped(requested, 'still in use')
      if (shown) {
        const { state } = await leftoverState(real, repo, branch)
        if (state === 'unknown' || hasUnshownWork(shown.state, state)) {
          kept.set(real, state === 'unknown' ? 'Regatta can no longer tell whether it holds work, so it was kept.' : 'It holds work the list did not show when it was chosen, so it was kept.')
          return
        }
      }
      const result = await trashOwnedWorktree({
        root: repo,
        path: real,
        branch: branch && branch.startsWith('regatta/') ? branch : null,
        identity,
        dir: base
      })
      if (result.status === 'trashed') moved.push(requested)
      if (result.status === 'kept' || result.status === 'foreign') kept.set(real, keptReason(result.reason, real))
    })
  } catch (err) {
    kept.set(real, `Regatta could not move it to trash (${err instanceof Error ? firstLine(err.message) : String(err)}), so it was kept.`)
  }
}

export async function removeWorktrees(deps: StorageDeps, paths: string[], options: StorageScanOptions = {}, shown?: ShownStates): Promise<StorageReport & { moved: string[] }> {
  cancelStorageMeasurements()
  const closedBefore = timesClosed
  const listed = listedStates
  const moved: string[] = []
  const kept = new Map<string, string>()
  const base = await safeRealpath(deps.worktreesDir)
  const asked = new Set<string>()
  for (const requested of Array.isArray(paths) ? paths : []) {
    if (typeof requested !== 'string' || requested.length === 0 || asked.has(requested)) continue
    asked.add(requested)
    try {
      // Missing entries from a window, including one that predates identity checks, stay put.
      await removeOne(deps, requested, base, kept, moved, shown ? (shown[requested] ?? null) : listed[requested])
    } catch (err) {
      skipped(requested, err instanceof Error ? firstLine(err.message) : String(err))
    }
  }
  return { ...await enqueueScanReport(deps, kept, undefined, options, false, closedBefore), moved }
}

export async function emptyStorageTrash(deps: StorageDeps, options: StorageScanOptions = {}, confirmed: TrashSelection[] = []): Promise<EmptyTrashResult> {
  cancelStorageMeasurements()
  const closedBefore = timesClosed
  const { outcomes, errors } = await emptyTrash(deps.worktreesDir, withRepoLock, confirmed)
  const nextReport = await enqueueScanReport(deps, new Map(), errors, options, false, closedBefore)
  return { report: nextReport, outcomes }
}

// About.

function readLicense(value: unknown): string {
  if (typeof value === 'string') return value
  if (value !== null && typeof value === 'object') {
    const type = (value as { type?: unknown }).type
    if (typeof type === 'string' && type) return type
  }
  return 'Unknown'
}

async function readInstalledVersion(pkgJsonPath: string): Promise<string | null> {
  try {
    const raw = await readFile(pkgJsonPath, 'utf8')
    const version = (JSON.parse(raw) as { version?: unknown }).version
    return typeof version === 'string' ? version : null
  } catch {
    return null
  }
}

/** Name, version and license of every package the app ships with (from node_modules). */
export async function licenseNotices(appPath: string): Promise<LicenseNotice[]> {
  let dependencies: Record<string, string> = {}
  try {
    const raw = await readFile(join(appPath, 'package.json'), 'utf8')
    const pkg = JSON.parse(raw) as { dependencies?: Record<string, string> }
    dependencies = pkg.dependencies ?? {}
  } catch {
    dependencies = {}
  }

  const notices: LicenseNotice[] = []
  for (const name of Object.keys(dependencies).sort()) {
    const pkgJson = join(appPath, 'node_modules', ...name.split('/'), 'package.json')
    let entry: { version?: unknown; license?: unknown }
    try {
      entry = JSON.parse(await readFile(pkgJson, 'utf8')) as { version?: unknown; license?: unknown }
    } catch {
      continue
    }
    const version = typeof entry.version === 'string' ? entry.version : ''
    notices.push({ name, version, license: readLicense(entry.license) })
  }

  const running = (process.versions as { [key: string]: string | undefined })['electron']
  const electronVersion = running ?? (await readInstalledVersion(join(appPath, 'node_modules', 'electron', 'package.json'))) ?? ''
  notices.push({ name: 'Electron', version: electronVersion, license: 'MIT' })

  return notices.sort((a, b) => a.name.localeCompare(b.name))
}
