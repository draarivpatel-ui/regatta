// Checkpoints: shadow-repo snapshots around every agent step, roll back and redo.
// Hardened in the checkpoints-safety pass.
//
// Rules this file keeps, because roll back writes and deletes the user's own files:
// - Git runs in isolation: no inherited GIT_* variables, no global config, no hooks, no signing, no
//   attribute filters, so the shadow repository stores the raw bytes and never touches the project's .git.
// - Snapshots are parentless commits kept alive by refs, so dropping a step really frees its objects.
// - A file is only ever deleted or overwritten after a successful tree lookup proves what it should be,
//   after a symlink-safe path check, and after its current content is re-checked right before the write.
//   Any git failure aborts the whole operation with nothing changed.
// - Steps that overlap in time in one folder are marked shared and are never rolled back.
// - Steps come off a file in order: one that a later step left as it is now stays until that step is rolled back.

import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import {
  accessSync,
  appendFileSync,
  closeSync,
  constants as fsConstants,
  copyFileSync,
  chmodSync,
  existsSync,
  fsyncSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
  type Stats
} from 'node:fs'
import { lstat as lstatAsync, realpath as realpathAsync, rm, stat as statAsync } from 'node:fs/promises'
import { availableParallelism, constants as osConstants, homedir, setPriority } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { withoutRepoRouting } from './env'
import { leftOutFiles } from '../shared/checkpoints'
import type { CheckpointStep, HeldFiles, RollbackFile, RollbackResult, SkippedItem, StepFile } from '../shared/checkpoints'
import type { AgentKind } from '../shared/types'

export interface CheckpointsDeps {
  /** Folder that holds every shadow repository; defaults to ~/.regatta/checkpoints. */
  baseDir?: () => string
  emitChanged: (sessionId: string) => void
  /** Told about every problem (failed snapshots, unreadable history). Defaults to console.error. */
  log?: (message: string, err?: unknown) => void
  /** Steps kept per workspace (default 200). */
  maxSteps?: number
  /** Files larger than this are left out of snapshots (default 50 MB). */
  maxFileBytes?: number
  /** One git command may take this long before it is killed (default 120 s). */
  gitTimeoutMs?: number
  /** Pause between attempts when an end snapshot fails (default 300 ms). */
  retryDelayMs?: number
  /** Run `git gc` after this many snapshots were dropped (default 100). */
  gcAfterDrops?: number
  /** Failed and unprotected records kept per workspace (default 20). */
  maxFailedRecords?: number
  /** Records of turns that only changed hand-written ignored files, kept beside the others (default 5). */
  maxIgnoredOnlyRecords?: number
  /** The longest one look for changes in repositories inside the folder takes, all of them together (default 2 s). */
  innerLookMs?: number
}

/** A problem the user can act on; the message is plain English. */
export class CheckpointError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CheckpointError'
  }
}

const DEFAULT_MAX_STEPS = 200
const DEFAULT_MAX_FILE_BYTES = 50 * 1024 * 1024
const DEFAULT_GIT_TIMEOUT_MS = 120_000
const DEFAULT_RETRY_DELAY_MS = 300
const DEFAULT_GC_AFTER_DROPS = 100
const MAX_GIT_OUTPUT = 128 * 1024 * 1024
const LS_TREE_CHUNK = 200
/** How long a git that ran too long gets to remove its own lock files before it is killed. */
const KILL_GRACE_MS = 5000
/**
 * From this many new or changed files on, `git add` writes one pack. Otherwise it writes one file per object and flushes
 * each to the disk (about 6 ms a file): the first record of a project with 3,000 files took 20 seconds that way.
 */
const PACK_FROM_FILES = 100
/**
 * Files above the threshold are streamed into one pack, so 0 sends every file there. Level 1 is what git uses for single
 * objects; a pack would get level 6, which takes three times as long for large files. Only for `git add`.
 */
const PACK_CFG = ['-c', 'core.bigFileThreshold=0', '-c', 'pack.compression=1']
/**
 * The folder objects of a big snapshot are written out without a flush of the disk's own cache for each one. The commit
 * and the ref of the snapshot, written after them, flush it once for all, as git's own batch mode does on macOS.
 */
const PACK_TREE_CFG = process.platform === 'darwin' ? ['-c', 'core.fsyncMethod=writeout-only'] : []
/**
 * From this many files or bytes on, their content is stored before the `git add` (see `storeAhead`). Below that one git is
 * done in a fraction of a second, and the extra calls would save little.
 */
const AHEAD_FROM_FILES = 1000
const AHEAD_FROM_BYTES = 32 * 1024 * 1024
/** What one git stores at once. It compares every file with all it has stored before, so a big share takes ever longer. */
const PART = { files: 2000, bytes: 16 * 1024 * 1024 }
/** How many gits store content at the same time, for all folders together: half the cores, so the computer stays usable, but 2 to 4. */
const STORE_JOBS = Math.max(2, Math.min(4, Math.floor(availableParallelism() / 2)))
/** How long a loop over many files goes on before the panes get their turn. */
const TURN_MS = 10
/** What git flushes to the disk. pack-metadata is the index of a pack: without it the objects in the pack cannot be found. */
const FSYNC = 'objects,pack-metadata,reference,index'
/** An unfinished pack that no program has open counts as left behind from this age on. */
const LEFT_BEHIND_MS = 60_000
/** A folder that could not be recorded in time is tried again this long after. */
const TOO_BIG_RETRY_MS = 10 * 60_000
const TOO_BIG_REASON =
  'Regatta could not record this folder in time. It has very many or very large files, or this computer was very busy. Regatta tries again in the background now and then'
/** Marks a store made for a pane that has had no step yet. The time it was changed is when a pane was last opened there. */
const UNUSED_MARK = 'unused.txt'
const UNUSED_MS = 7 * 24 * 60 * 60_000
/** Folders that hold dependencies or build output. They are snapshotted only when the project's git tracks files in them. */
const DEPENDENCIES = 'node_modules'
const OUTPUT_FOLDERS = ['dist', 'build', '.next', 'target']
const SKIP_FOLDERS = [DEPENDENCIES, ...OUTPUT_FOLDERS]
/** The id git gives a tree without files. */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
const MAX_SKIPPED_RECORDED = 100
const OWN_REPOSITORY = 'a git repository of its own'
/** A prompt waits for it. In this time a Mac gets through about 150,000 files. */
const DEFAULT_INNER_LOOK_MS = 2000
/** How `git ls-files -s` begins the line of such a repository. */
const GITLINK = '160000 '
const SKIPPED_KINDS: unknown[] = ['size', 'unreadable', 'repository', 'folder', 'ignored']
const IGNORED = 'ignored by git'
/** The whole extra look at ignored files: its git listing when there is one, and all metadata together. */
const IGNORED_LOOK_MS = 200
/** More matches are a generated fixture or output tree, not a few secrets a person keeps: the look says nothing. */
const IGNORED_SCAN_FILES = 200
const IGNORED_SCAN_JOBS = 4
const ENV_EXAMPLES = new Set(['.env.example', '.env.sample', '.env.template'])
/** Shadow repository attributes: store raw bytes whatever the project's .gitattributes asks for. */
const RAW_ATTRIBUTES = '* -text -eol -filter -ident -working-tree-encoding\n'
const EXEC_BITS_SUPPORTED = process.platform !== 'win32'
const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null'

const OPEN_WRITER = 'a program has this file open'
const RENAMED = 'the name on disk has different capitals'
const ALREADY_BACK = 'it is back as it was already'
const FOLDER_BACK = 'not touched: this folder is back already'
const CHANGED_SINCE = 'it changed after the roll back, so it stays as it is'
const LATER_STEP = 'a later step changed it'
const OUT_OF_DATE = 'Nothing was changed: the files are not as they were when you looked at the list. Look at it again.'
/** The copy a restore makes beside the file before it puts it in place. */
const RESTORE_TMP = /^\.regatta-[0-9a-f]{12}\.tmp$/
const restoreTmp = (): string => `.regatta-${randomBytes(6).toString('hex')}.tmp`
const NO_HARD_LINKS = 'this file system has no hard links, so Regatta cannot recreate the file safely'
const ACTIVE_REASON = 'An agent is still working in this folder. Wait for it to finish, then try again.'
const SHARED_REASON =
  'Another agent worked in this folder at the same time, so Regatta cannot tell whose changes are whose. Nothing was rolled back.'

/** Something a snapshot left out, with what tells whether it changed since (nothing for a folder that is never looked into). */
interface LeftOut extends SkippedItem {
  kind: NonNullable<SkippedItem['kind']>
  state?: string
  /** The commit a repository is at, as git records it. */
  commit?: string
}

/** How long, and until what, to look for changes in the repositories inside a folder. */
interface Look {
  until: number
  signal: AbortSignal
}

/** The extra look at hand-written ignored files. `complete` false means it says nothing at all. */
interface IgnoredScan {
  items: LeftOut[]
  complete: boolean
}

/** What git tracks in folders named like build output, and those folders. */
interface Source {
  folders: Set<string>
  files: string[]
}

interface Tree {
  tree: string
  /** How many files it holds. */
  files: number
}

interface OpenStep {
  id: string
  sessionId: string
  agent: AgentKind
  /** Canonical (realpath) workspace folder. */
  root: string
  label: string
  /** Set once the start snapshot exists. */
  start: string | null
  startedAt: number
  shadowDir: string
  /** Another step was open in a related folder at the same time. */
  shared: boolean
  skipped: LeftOut[]
  /** What was on disk but left out of the start snapshot (ignored files, `dir/` for ignored folders). */
  unrecorded?: Set<string>
  /** Device and inode of the workspace folder when the step registered, and when it was made. */
  rootId: string
  rootMade?: number
  /** Set when a snapshot failed, took too long, or missed a turn boundary. Rollback is unsafe. */
  unprotected: string | null
  /** The turn is over: its end is being recorded, or the next step has begun. */
  over?: boolean
  /** Set when the step could not even be registered (storage inside the workspace, unreadable folder). */
  refusal?: CheckpointError
  /** Whether the extra look at hand-written ignored files finished at the start. */
  ignoredComplete?: boolean
}

interface StoredStep extends CheckpointStep {
  cwd: string
  shadowDir: string
  /** It was not known yet whether another agent worked here at the same time. When Regatta ends before that, it counts as shared. */
  unsettled?: boolean
  rewoundPaths?: string[]
  /** Completed redo writes, distinct from files that were never rewound. */
  restoredPaths?: string[]
  /** Files of this step that were on disk when it began but not recorded (ignored): rollback never deletes them. */
  existedPaths?: string[]
  /** Files of this step that a snapshot left out: what they hold now is recorded nowhere, so rollback never replaces them. */
  leftOutPaths?: string[]
  /** Which operation was left unfinished while `partial` is set. */
  partialDirection?: 'rollback' | 'redo'
  /**
   * Its place in the order of recording, whatever the clock says. From 1 on it was given when the step was saved. 0 and less
   * comes from the place in a list without numbers. None as long as the list of the store could not be read.
   */
  order?: number
  /** Its times do not fit those of its neighbours in an old list, or its number was damaged, so its place says nothing. */
  unsure?: boolean
  /**
   * When it was rolled back, the first time if it took several, and the `order` a step saved right then would have got. A redo
   * never replaces what a step left that began after this. Versions up to 0.1.7 do not write them.
   */
  rolledBackAt?: number
  rolledBackOrder?: number
  /** Files a roll back kept because a later step had changed them. They can follow once that step is rolled back. */
  laterPaths?: string[]
  /** Device and inode of the workspace folder when the step was recorded. */
  rootId?: string
  /** Only tells of changes to hand-written ignored files: no real or failed step may make room for it. */
  noticeOnly?: boolean
  /** When that folder was made. With the inode it says that this is the folder, whatever number its disk has now. */
  rootMade?: number
  /** Repositories inside this folder another agent worked in at the same time, relative to `cwd`. */
  innerRepositories?: string[]
}

class ShadowQueue {
  private tail: Promise<unknown> = Promise.resolve()

  enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = () => task()
    const result = this.tail.then(run, run)
    this.tail = result.then(
      () => {},
      () => {}
    )
    return result
  }
}

/** Lets only some tasks run at the same time. When a place is free, those that somebody waits for go first. */
class Slots {
  private readonly waiting: { background: () => boolean; go: () => void }[] = []

  constructor(private free: number) {}

  async run<T>(background: () => boolean, task: () => Promise<T>): Promise<T> {
    if (this.free > 0) this.free--
    else await new Promise<void>((go) => this.waiting.push({ background, go }))
    try {
      return await task()
    } finally {
      const next = this.waiting.splice(Math.max(0, this.waiting.findIndex((w) => !w.background())), 1)[0]
      if (next) next.go()
      else this.free++
    }
  }
}

/** Darwin's <sys/fcntl.h>. Node exposes O_NONBLOCK but not O_EXLOCK. */
const O_EXLOCK = 0x20
/** Darwin's EOPNOTSUPP, which Node has no name for. */
const EOPNOTSUPP = -102
const LOCK_WAIT_MS = 30_000

/** Waited for in full already, so another try would only hold up everything behind it. */
class StoreBusyError extends CheckpointError {}

/**
 * Take a flock on a permanent file. Never unlink it: every contender must open the same inode.
 * On macOS open takes the lock itself. On Linux flock(1) takes it on a duplicate of our open
 * file description, so it survives the command. Closing the last duplicate releases it.
 * Null when another program has it, undefined when this disk has no file locks.
 */
async function tryStoreLock(dir: string, waitMs = LOCK_WAIT_MS): Promise<number | null | undefined> {
  const file = join(dir, 'snapshot')
  const flags = fsConstants.O_RDWR | fsConstants.O_CREAT | fsConstants.O_NOFOLLOW
  const mac = process.platform === 'darwin'
  let fd: number
  try {
    fd = openSync(file, mac ? flags | O_EXLOCK | fsConstants.O_NONBLOCK : flags, 0o600)
  } catch (err) {
    // ENOENT: another copy has just retired the store.
    if (errCode(err) === 'EAGAIN' || errCode(err) === 'ENOENT') return null
    if (errCode(err) === 'ENOTSUP' || (err as NodeJS.ErrnoException).errno === EOPNOTSUPP) return undefined
    throw err
  }
  try {
    const code = mac
      ? 0
      : await new Promise<number | null>((done, fail) => {
          const child = spawn('/usr/bin/flock', ['-n', '0'], { stdio: [fd, 'ignore', 'ignore'], timeout: Math.max(1, Math.ceil(waitMs)), killSignal: 'SIGKILL' })
          child.once('error', fail)
          child.once('exit', done)
        })
    // Cleanup could have retired the store between open and lock.
    if (code === 0 && fstatSync(fd).ino === lstatSync(file, { throwIfNoEntry: false })?.ino) return fd
    // No code: it was stopped at the time limit.
    if (code !== 0 && code !== 1 && code !== null) throw new Error('flock failed')
  } catch (err) {
    closeSync(fd)
    throw err
  }
  closeSync(fd)
  return null
}

/** The first byte of the locked file is 1 while a snapshot runs. Found by the next holder, it tells of one that was cut off. */
function wasCutOff(fd: number): boolean {
  const mark = Buffer.alloc(1)
  return readSync(fd, mark, 0, 1, 0) === 1 && mark.toString() === '1'
}

/** The lock files that a git of ours can leave when it is ended by force. */
function locksOf(cmd: string | undefined, gitDir: string, index: string): string[] {
  if (cmd === 'init' || cmd === 'config') return [join(gitDir, 'config.lock'), join(gitDir, 'HEAD.lock')]
  return cmd === 'rm' || cmd === 'add' || cmd === 'write-tree' ? [`${index}.lock`] : []
}

interface RunOptions {
  storeLock?: number
  cwd: string
  env: NodeJS.ProcessEnv
  timeoutMs: number
  input?: Buffer | string
  /** Send stdout straight into this open file descriptor (used to stream big blobs to disk). */
  outFd?: number
  /** Take stdin straight from this open file descriptor. */
  inFd?: number
  /** Nobody waits for it: anything else that needs the processor goes first. */
  background?: boolean
  /** Stops the command. */
  signal?: AbortSignal
  /**
   * Collects the lines git prints that begin like this. Git can skip a whole folder and still report success. Other lines
   * (one for each file in such a folder) are not kept, however many there are.
   */
  warnings?: { start: string; lines: string[] }
}

class GitTimeoutError extends Error {
  readonly timedOut = true
}

/** The pane was closed or the app is quitting. */
class GitStoppedError extends Error {}
/** Git was ended by a signal that this file did not send, so it could not tidy up. */
class GitKilledError extends Error {}

/** Runs git and resolves with stdout. Rejects on a non-zero exit, a spawn error or a timeout. */
function runGit(args: string[], sub: string, opts: RunOptions): Promise<Buffer> {
  return new Promise((done, fail) => {
    let child
    try {
      child = spawn('git', args, {
        cwd: opts.cwd,
        env: opts.env,
        stdio: [opts.inFd ?? (opts.input !== undefined ? 'pipe' : 'ignore'), opts.outFd ?? 'pipe', 'pipe', opts.storeLock ?? 'ignore']
      })
    } catch (err) {
      fail(err)
      return
    }
    if (opts.background && child.pid !== undefined) {
      try {
        setPriority(child.pid, osConstants.priority.PRIORITY_BELOW_NORMAL)
      } catch {
        // over already, or not allowed: then it runs like any other
      }
    }
    const out: Buffer[] = []
    const errChunks: Buffer[] = []
    let outBytes = 0
    let errBytes = 0
    let errLine: Buffer = Buffer.alloc(0)
    let settled = false
    // Asked to stop first: git then removes its index lock. A lock left behind fails every later snapshot.
    const stop = (reason: Error): void => {
      if (settled) return
      const stopped = (): void => finish(reason)
      if (child.exitCode !== null || child.signalCode !== null) return stopped()
      child.once('exit', stopped)
      child.kill('SIGTERM')
      setTimeout(() => {
        if (settled) return
        child.kill('SIGKILL')
        // Never clean up a snapshot writer's files until the OS confirms that it exited.
        if (opts.storeLock === undefined) setTimeout(stopped, KILL_GRACE_MS)
      }, KILL_GRACE_MS)
    }
    const onAbort = (): void => stop(new GitStoppedError(`git ${sub} was stopped`))
    const finish = (err: Error | null, value?: Buffer): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      opts.signal?.removeEventListener('abort', onAbort)
      if (err) fail(err)
      else done(value ?? Buffer.alloc(0))
    }
    const timer = setTimeout(() => stop(new GitTimeoutError(`git ${sub} timed out after ${opts.timeoutMs} ms`)), opts.timeoutMs)
    opts.signal?.addEventListener('abort', onAbort)
    if (opts.signal?.aborted) onAbort()
    child.on('error', (err) => {
      if (opts.storeLock === undefined || child.pid === undefined) finish(err)
    })
    child.stdout?.on('data', (chunk: Buffer) => {
      if (outBytes > MAX_GIT_OUTPUT) return
      outBytes += chunk.length
      if (outBytes > MAX_GIT_OUTPUT) {
        const err = new Error(`git ${sub} produced too much output`)
        if (opts.storeLock !== undefined) stop(err)
        else {
          child.kill('SIGKILL')
          finish(err)
        }
        return
      }
      out.push(chunk)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      if (errBytes < 64 * 1024) {
        errChunks.push(chunk)
        errBytes += chunk.length
      }
      if (!opts.warnings) return
      errLine = Buffer.concat([errLine, chunk])
      for (let end = errLine.indexOf(10); end >= 0; end = errLine.indexOf(10)) {
        const line = errLine.subarray(0, end).toString('utf8')
        if (line.startsWith(opts.warnings.start)) opts.warnings.lines.push(line)
        errLine = errLine.subarray(end + 1)
      }
    })
    child.on('close', (code, killedBy) => {
      if (code === 0) {
        finish(null, Buffer.concat(out))
        return
      }
      const msg = Buffer.concat(errChunks).toString('utf8').trim()
      finish(killedBy ? new GitKilledError(`git ${sub} was ended by ${killedBy}`) : new Error(msg || `git ${sub} failed (exit ${code})`))
    })
    if (opts.input !== undefined && child.stdin) {
      child.stdin.on('error', () => {})
      child.stdin.end(opts.input)
    }
  })
}

export function parseNumstat(output: string): StepFile[] {
  const files: StepFile[] = []
  if (!output.trim()) return files
  const tokens = output.split('\0')
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (!token) continue
    const tab1 = token.indexOf('\t')
    if (tab1 === -1) continue
    const tab2 = token.indexOf('\t', tab1 + 1)
    if (tab2 === -1) continue
    const addedStr = token.slice(0, tab1)
    const removedStr = token.slice(tab1 + 1, tab2)
    const filePath = token.slice(tab2 + 1)
    if (!filePath && i + 2 < tokens.length) {
      const oldPath = tokens[++i]
      const newPath = tokens[++i]
      const added = addedStr === '-' ? 0 : parseInt(addedStr, 10) || 0
      const removed = removedStr === '-' ? 0 : parseInt(removedStr, 10) || 0
      if (oldPath) files.push({ path: oldPath, added: 0, removed })
      if (newPath) files.push({ path: newPath, added, removed: 0 })
      continue
    }
    const added = addedStr === '-' ? 0 : parseInt(addedStr, 10) || 0
    const removed = removedStr === '-' ? 0 : parseInt(removedStr, 10) || 0
    files.push({ path: filePath, added, removed })
  }
  return files
}

/** Merges repeated paths (a type change can list a path twice). */
function mergeFiles(files: StepFile[]): StepFile[] {
  const byPath = new Map<string, StepFile>()
  for (const f of files) {
    const known = byPath.get(f.path)
    if (known) {
      known.added += f.added
      known.removed += f.removed
    } else byPath.set(f.path, { ...f })
  }
  return [...byPath.values()]
}

// ---- small pure helpers ----

const HEX = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/
const STEP_ID = /^[A-Za-z0-9][A-Za-z0-9-]{5,63}$/

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child)
  if (rel === '') return true
  if (isAbsolute(rel)) return false
  return rel !== '..' && !rel.startsWith(`..${sep}`)
}

/**
 * The folder by the one name it has on disk, with links resolved. A Mac's disk opens it under others too: with other
 * capitals, or with an accent stored another way. Plain `realpathSync` keeps the name it was asked with.
 */
function onDisk(path: string): string {
  return realpathSync.native(path)
}

/** Whether an entry has this spelling on disk. The folder above it may be opened by another one. */
function spelledSo(dir: string, name: string, link: boolean): boolean {
  const same = (other: string): boolean => other.normalize() === name.normalize()
  // A link leads to another name, and a file with several names can answer with any of them. Then the folder tells.
  return (!link && same(basename(onDisk(join(dir, name))))) || readdirSync(dir).some(same)
}

/** Full-path NFC/NFD spellings, exact spelling first, capped without ever returning a partial path. */
function unicodeSpellings(path: string): string[] {
  const parts = path.split('/').map((part) => [...new Set([part, part.normalize('NFC'), part.normalize('NFD')])])
  if (parts.every((spellings) => spellings.length === 1)) return [path]
  const out: string[] = []
  const walk = (at: number, prefix: string): void => {
    if (out.length >= 32) return
    if (at === parts.length) return void out.push(prefix)
    for (const spelling of parts[at]!) walk(at + 1, prefix ? `${prefix}/${spelling}` : spelling)
  }
  walk(0, '')
  // Put the exact and uniform forms first, so the cap cannot hide them in a deep mixed path.
  return [...new Set([path, path.normalize('NFC'), path.normalize('NFD'), ...out])].slice(0, 32)
}

/** Whether two paths are the same directory entry on this disk. Any error means they cannot be treated as one. */
function sameDiskEntry(root: string, first: string, second: string): boolean {
  try {
    const a = lstatSync(join(root, ...first.split('/')), { throwIfNoEntry: false })
    const b = lstatSync(join(root, ...second.split('/')), { throwIfNoEntry: false })
    if (!a || !b || a.dev !== b.dev || a.ino !== b.ino) return false
    if (a.isDirectory() || a.nlink === 1) return true
    // Two hard links are two names of one file. A disk that takes both spellings for one name lists only one of them.
    const [folder, other] = [dirname(first), dirname(second)]
    if (folder !== other && !sameDiskEntry(root, folder, other)) return false
    const names = readdirSync(join(root, ...folder.split('/')))
    return basename(first) === basename(second) || !(names.includes(basename(first)) && names.includes(basename(second)))
  } catch {
    return false
  }
}

/** Says which link on the way to `path` leads to something that is not there, for example a disk that is not connected. */
function brokenLink(path: string): string | null {
  for (let at = path; !existsSync(at) && at !== dirname(at); at = dirname(at)) {
    if (lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink()) return `${at} leads to ${readlinkSync(at)}, which is missing`
  }
  return null
}

/** Tells one version of a file from the next, or null when there is none. Throws when that cannot be told. */
function markOf(file: string): string | null {
  const st = statSync(file, { throwIfNoEntry: false })
  if (st) return `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}`
  if (lstatSync(file, { throwIfNoEntry: false })) throw new Error('it is a link to a file that is not there')
  return null
}

function related(a: string, b: string): boolean {
  return isInside(a, b) || isInside(b, a)
}

/**
 * The repository of its own below `outer` that `inner` is in, the outermost when there are several. No roll back of `outer` writes there while that lasts. A snapshot
 * of `outer` leaves its files out as well, except those it held before, or when git takes the `.git` for a broken one.
 */
function repositoryBetween(outer: string, inner: string): string | null {
  if (outer === inner || !isInside(outer, inner)) return null
  let found: string | null = null
  for (let at = inner; at !== outer;) {
    let marker: Stats | undefined
    try {
      marker = lstatSync(join(at, '.git'), { throwIfNoEntry: false })
    } catch {
      return null
    }
    if (marker) found = at
    const parent = dirname(at)
    if (parent === at) return null
    at = parent
  }
  return found
}

/** The repository at `root`, or null when there is none. Another folder in its place has another id. */
function repositoryAt(root: string): string | null {
  try {
    if (!lstatSync(join(root, '.git'), { throwIfNoEntry: false })) return null
    const st = lstatSync(root)
    return `${st.dev}:${st.ino}`
  } catch {
    return null
  }
}

function separateRepositories(a: string, b: string): boolean {
  if (isInside(a, b)) return repositoryBetween(a, b) !== null
  if (isInside(b, a)) return repositoryBetween(b, a) !== null
  return false
}

/** The name in folder `to` of the file `path` of folder `from`, or null when it is not in there. */
function nameIn(to: string, from: string, path: string): string | null {
  if (to === from) return path
  const name = relative(to, join(from, path)).split(sep).join('/')
  return isSafeRelativePath(name) ? name : null
}

/** A path from a step's file list: relative, no `.` or `..` parts, never inside a `.git` folder. */
export function isSafeRelativePath(p: unknown): p is string {
  if (typeof p !== 'string' || p.length === 0 || p.length > 4096) return false
  if (p.includes('\0') || p.startsWith('/') || isAbsolute(p)) return false
  if (process.platform === 'win32' && (p.includes('\\') || /^[A-Za-z]:/.test(p))) return false
  for (const part of p.split('/')) {
    if (part === '' || part === '.' || part === '..') return false
    if (part.toLowerCase() === '.git') return false
  }
  return true
}

function errCode(err: unknown): string | undefined {
  return typeof err === 'object' && err !== null ? (err as NodeJS.ErrnoException).code : undefined
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** Identity of a file at one moment. ctime (change time) is included because no user can set it back. */
function sigOf(st: Stats): string {
  return `${st.dev}:${st.ino}:${st.mode}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`
}

/**
 * Whether a file that is left out changed, told without reading it. The time of the last status change is not part of
 * it: opening a video in macOS writes an attribute, and that alone moves it.
 */
function stateOf(st: Stats): string {
  return `${st.dev}:${st.ino}:${st.mode}:${st.size}:${st.mtimeMs}`
}

/** The few ignored names this feature looks at. Examples are usually copies that a tool can make again. */
function keptByHandName(path: string): boolean {
  if (path.endsWith('/')) return false
  const base = path.slice(path.lastIndexOf('/') + 1)
  if (base.startsWith('.env')) return !ENV_EXAMPLES.has(base)
  if (base === '.dev.vars') return true
  return base.startsWith('.dev.vars.') && !/\.(example|sample|template)$/.test(base)
}

/** Metadata that cannot be read is unknown, never proof that the file is missing. */
function metadataError(err: unknown): string {
  const code = errCode(err)
  return code === 'ENOENT' || code === 'ENOTDIR' ? 'gone' : `unreadable:${code ?? 'error'}`
}

/**
 * Whether two metadata states prove a change. One that cannot be read proves nothing. A link's own metadata is
 * enough when the link itself was replaced; what it leads to is compared only when both sides could be read.
 */
function ignoredStateChanged(now: string | undefined, before: string | undefined): boolean {
  if (!now || !before || now === before) return false
  if (now === 'gone' || before === 'gone') return true
  const splitLink = (state: string): [string, string] | null => {
    const at = state.indexOf('>')
    return at < 0 ? null : [state.slice(0, at), state.slice(at + 1)]
  }
  const nowLink = splitLink(now)
  const beforeLink = splitLink(before)
  if (nowLink && beforeLink) {
    if (nowLink[0] !== beforeLink[0]) return true
    if (nowLink[1].startsWith('unreadable:') || beforeLink[1].startsWith('unreadable:')) return false
    return nowLink[1] !== beforeLink[1]
  }
  if (now.startsWith('unreadable:') || before.startsWith('unreadable:')) return false
  return true
}

/**
 * How many files a git index holds, from its header. No file counts as none: git takes a missing index for an empty one,
 * so a snapshot of a whole project would come out empty without an error.
 */
function indexEntries(file: string): number {
  let fd: number
  try {
    fd = openSync(file, 'r')
  } catch (err) {
    if (errCode(err) === 'ENOENT') return 0
    throw err
  }
  try {
    const head = Buffer.alloc(12)
    if (readSync(fd, head, 0, 12, 0) < 12 || head.toString('latin1', 0, 4) !== 'DIRC') throw new Error(`${file} is not a git index`)
    return head.readUInt32BE(8)
  } finally {
    closeSync(fd)
  }
}

/**
 * Writes a file of the store that another Regatta may be reading right now: never half written, and not touched when it
 * already says so.
 */
function writeShared(file: string, text: string): void {
  try {
    if (readFileSync(file, 'utf8') === text) return
  } catch {
    // not there yet
  }
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, text, 'utf8')
  renameSync(tmp, file)
}

/** What git reads as `core.excludesFile` when nothing is configured. */
function userIgnores(env: NodeJS.ProcessEnv): string {
  const config = env['XDG_CONFIG_HOME'] || join(env['HOME'] ?? homedir(), '.config')
  try {
    return readFileSync(join(config, 'git', 'ignore'), 'utf8')
  } catch {
    return ''
  }
}

/** Splits a list into parts that hold at most so many files and bytes (or one file that is bigger than that). */
function partsOf(items: Iterable<readonly [name: string, bytes: number]>, most: { files: number; bytes: number }): string[][] {
  const parts: string[][] = []
  let bytes = 0
  for (const [name, size] of items) {
    const last = parts.at(-1)
    if (last && last.length < most.files && bytes + size <= most.bytes) {
      last.push(name)
      bytes += size
    } else {
      parts.push([name])
      bytes = size
    }
  }
  return parts
}

/** One file in an index: `data` is all git wrote about it. */
interface IndexEntry {
  name: Buffer
  id: string
  data: Buffer
}

/** The entries of an index that git wrote (version 2), in its order. Throws when it is anything else. */
function entriesOf(file: string): IndexEntry[] {
  if (!existsSync(file)) return []
  const all = readFileSync(file)
  const end = all.length - 20
  const known =
    end >= 12 &&
    all.toString('latin1', 0, 4) === 'DIRC' &&
    all.readUInt32BE(4) === 2 &&
    createHash('sha1').update(all.subarray(0, end)).digest().equals(all.subarray(end))
  if (!known) throw new Error('git wrote an index of an unknown kind')
  const entries: IndexEntry[] = []
  for (let i = all.readUInt32BE(8), at = 12; i > 0; i--) {
    // 62 bytes with the id from 40 on, the name, and zeros up to a multiple of 8 bytes, at least one.
    const nameEnd = all.indexOf(0, at + 62)
    const next = at + ((nameEnd - at + 8) & ~7)
    const flags = nameEnd < 0 || next > end ? -1 : all.readUInt16BE(at + 60)
    if (flags !== Math.min(nameEnd - at - 62, 0xfff)) throw new Error('git wrote an index entry of an unknown kind')
    entries.push({ name: all.subarray(at + 62, nameEnd), id: all.toString('hex', at + 40, at + 60), data: all.subarray(at, next) })
    at = next
  }
  return entries
}

/** Whether the file or its rights changed at this time or later, in whole seconds. No program can put that time back. */
function touched(entry: IndexEntry, since: Date): boolean {
  return entry.data.readUInt32BE(0) >= Math.floor(since.getTime() / 1000)
}

/** The ids of the objects that this object folder of git keeps as single files. */
function looseObjects(objects: string): Set<string> {
  const ids = new Set<string>()
  for (let i = 0; i < 256; i++) {
    const start = i.toString(16).padStart(2, '0')
    try {
      for (const name of readdirSync(join(objects, start))) ids.add(start + name)
    } catch {
      // no object begins like this
    }
  }
  return ids
}

/** Whether a repository leaves some of its objects on the server and fetches them when they are needed. */
function isPartialClone(objects: string): boolean {
  try {
    return readdirSync(join(objects, 'pack')).some((name) => name.endsWith('.promisor'))
  } catch {
    return false
  }
}

/** Whether an index of git can have entries for whole folders. It says so with an empty part at its end. */
function isSparseIndex(index: string): boolean {
  const data = readFileSync(index)
  // After it come only a part that says where the entries end, at most 40 bytes, and the checksum of at most 32.
  return data.subarray(-80).includes('sdir\0\0\0\0')
}

async function withFile(file: string, flags: 'r' | 'w', task: (fd: number) => Promise<unknown>): Promise<void> {
  const fd = openSync(file, flags)
  try {
    await task(fd)
  } finally {
    closeSync(fd)
  }
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return errCode(err) !== 'ESRCH'
  }
}

/** A PID can belong to somebody else after a restart. A failed lookup must never take a live turn away. */
function processStart(pid: number): string | undefined {
  try {
    if (process.platform === 'linux') {
      // Field 22 counts ticks from boot. The command in parentheses can contain spaces and parentheses.
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      const ticks = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]
      return ticks ? `${readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()}:${ticks}` : undefined
    }
    return execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], {
      encoding: 'utf8', env: { LC_ALL: 'C', TZ: 'UTC' }, timeout: 1000, stdio: ['ignore', 'pipe', 'ignore']
    }).trim() || undefined
  } catch {
    return undefined
  }
}

let ownStart: string | undefined

/** The git blob id of some bytes, computed here (the shadow repository always uses SHA-1 objects). */
function blobOid(content: Buffer): string {
  return createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex')
}

/**
 * The only extended attributes that may be lost: macOS puts them on every file by itself. Others look
 * similar but carry meaning (`com.apple.quarantine` feeds Gatekeeper, `com.apple.macl` records consent).
 */
const MANAGED_XATTRS = new Set(['com.apple.provenance', 'com.apple.lastuseddate#PS'])
const XATTR_REASON = 'it has extended attributes or a resource fork that checkpoints do not keep'
const XATTR_UNREADABLE = 'its extended attributes could not be read, so Regatta cannot tell what would be lost'

/** Runs xattr with the arguments as given (the attribute name is one argument, whatever it contains). */
function runXattr(args: string[]): string | null {
  for (const bin of ['xattr', '/usr/bin/xattr']) {
    try {
      return execFileSync(bin, args, { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (err) {
      if (errCode(err) !== 'ENOENT') return null
    }
  }
  return null
}

/**
 * Why an existing file must be kept: it carries extended attributes (including the resource fork,
 * `com.apple.ResourceFork`) that the shadow repository does not hold, so replacing or deleting it would
 * destroy them. Only the two attributes macOS manages itself are ignored, and only when the listing is
 * unambiguous: attribute names may contain newlines, so a blank line, a repeated name, or an ignored
 * name that cannot be read back under exactly that name means the file is kept. Null means it is safe
 * to replace.
 */
function attributeProblem(abs: string, isLink: boolean): string | null {
  if (process.platform !== 'darwin') return null
  const flags = isLink ? ['-s'] : []
  const listing = runXattr([...flags, abs])
  if (listing === null) return XATTR_UNREADABLE
  if (listing === '') return null
  if (!listing.endsWith('\n')) return XATTR_REASON
  const names = listing.slice(0, -1).split('\n')
  if (new Set(names).size !== names.length) return XATTR_REASON
  for (const name of names) {
    if (name === '' || !MANAGED_XATTRS.has(name)) return XATTR_REASON
    // The listing cannot tell one name from two joined by a newline: ask for exactly this name.
    if (runXattr([...flags, '-p', name, abs]) === null) return XATTR_REASON
  }
  return null
}

/** Files up to this size are hashed again right before they are replaced. */
const REHASH_LIMIT = 8 * 1024 * 1024

/** Flushes a file to disk. */
function fsyncFile(file: string): void {
  const fd = openSync(file, 'r')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

/** Flushes a folder's entries (a rename or removal inside it) to disk. Not every platform allows it. */
function fsyncDir(dir: string): void {
  if (process.platform === 'win32') return
  const fd = openSync(dir, 'r')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

/** What one lsof record says about a file reference: who holds it, how, and which file it is. */
interface LsofRecord {
  pid: string
  fd: string
  access: string | null
  device: string | null
  inode: string | null
}

const LSOF_MAX_BYTES = 16 * 1024 * 1024
const LSOF_TIMEOUT_MS = 30_000

/** One lsof run over some files. Anything but a complete, clean answer throws: an unknown is never "nothing open". */
async function runLsof(chunk: string[]): Promise<string> {
  let lastError: unknown = new Error('lsof is not available')
  for (const bin of ['lsof', '/usr/sbin/lsof', '/usr/bin/lsof']) {
    try {
      return await new Promise<string>((done, fail) => {
        // -w keeps warnings off stderr, so any stderr text at all means something went wrong.
        const child = spawn(bin, ['-nP', '-w', '-F', 'pfatDin', '--', ...chunk], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, LC_ALL: 'C' } })
        const out: Buffer[] = []
        const err: Buffer[] = []
        let outBytes = 0
        let settled = false
        const end = (error: Error | null, value?: string): void => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          if (error) fail(error)
          else done(value ?? '')
        }
        const timer = setTimeout(() => {
          child.kill('SIGKILL')
          end(new Error('lsof timed out'))
        }, LSOF_TIMEOUT_MS)
        child.on('error', (e) => end(e))
        child.stdout.on('data', (c: Buffer) => {
          outBytes += c.length
          if (outBytes > LSOF_MAX_BYTES) {
            child.kill('SIGKILL')
            end(new Error('lsof printed too much'))
          } else out.push(c)
        })
        child.stderr.on('data', (c: Buffer) => err.push(c))
        child.on('close', (code, signal) => {
          const stdout = Buffer.concat(out).toString('utf8')
          const stderr = Buffer.concat(err).toString('utf8').trim()
          if (signal) return end(new Error(`lsof was stopped by ${signal}`))
          if (stderr) return end(new Error(`lsof reported: ${stderr.slice(0, 200)}`))
          // Exit 1 means "nothing found" only with an empty answer. lsof also exits 1 when it found open
          // instances of some of the files but not of others, and then the listing is complete (it must
          // parse cleanly and end properly, which the caller checks); stderr text always means trouble.
          if (code === 1 && stdout === '') return end(null, '')
          if ((code === 0 || code === 1) && stdout.startsWith('p')) return end(null, stdout)
          end(new Error(`lsof exited with ${code}${stdout ? ' and an answer that is not a listing' : ''}`))
        })
      })
    } catch (e) {
      lastError = e
      if (errCode(e) !== 'ENOENT') break
    }
  }
  throw lastError
}

function parseLsof(output: string): LsofRecord[] {
  if (output === '') return []
  if (!output.endsWith('\n')) throw new Error('lsof output was cut off')
  const records: LsofRecord[] = []
  let pid = ''
  let current: LsofRecord | null = null
  for (const line of output.slice(0, -1).split('\n')) {
    const tag = line[0]
    const value = line.slice(1)
    if (tag === 'p') {
      pid = value
      current = null
    } else if (tag === 'f') {
      if (!pid) throw new Error('lsof output was malformed')
      current = { pid, fd: value, access: null, device: null, inode: null }
      records.push(current)
    } else if (tag === 'a' || tag === 'D' || tag === 'i') {
      if (!current) throw new Error('lsof output was malformed')
      if (tag === 'a') current.access = value
      else if (tag === 'D') current.device = value
      else current.inode = value
    } else if (tag !== 't' && tag !== 'n') {
      throw new Error('lsof output was malformed')
    }
  }
  return records
}

/**
 * Files among `files` that some program may write to: open for writing (access w or u), or referenced
 * in any way that is not clearly read-only (a memory mapping, a running program, an unknown mode).
 * Files are matched by device and inode, never by name. Throws when the answer is not complete and
 * clean, because an unchecked file may be written to while it is replaced and lose that data.
 */
async function writersOf(files: string[]): Promise<Set<string>> {
  const writers = new Set<string>()
  if (files.length === 0 || process.platform === 'win32') return writers
  for (let i = 0; i < files.length; i += 100) {
    const chunk: string[] = []
    const ids = new Map<string, string[]>()
    for (const file of files.slice(i, i + 100)) {
      let st: Stats
      try {
        st = lstatSync(file)
      } catch (err) {
        if (errCode(err) === 'ENOENT') continue // nothing there to be open
        throw err
      }
      if (!st.isFile()) continue
      chunk.push(file)
      const key = `${st.dev}:${st.ino}`
      ids.set(key, [...(ids.get(key) ?? []), file])
    }
    if (chunk.length === 0) continue
    const records = parseLsof(await runLsof(chunk))
    for (const record of records) {
      if (record.access === 'r') continue
      const device = record.device === null ? NaN : Number(record.device)
      const hit = record.inode === null || Number.isNaN(device) ? undefined : ids.get(`${device}:${record.inode}`)
      if (hit) for (const file of hit) writers.add(file)
      // Identity could not be established for a busy reference: the whole group counts as busy.
      else for (const file of chunk) writers.add(file)
    }
  }
  return writers
}

/** What a look into a repository found: null is that it took too long. */
const looked = (state: string | null): Pick<LeftOut, 'state' | 'unseen'> => (state === null ? { unseen: true } : { state })

/** For a git that works on a repository of the project and not on the store. */
function projectEnv(ctx: Ctx): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...ctx.env, GIT_NO_LAZY_FETCH: '1' }
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete env[name]
  return env
}

/** Escapes a path so it matches exactly one entry in an ignore file. */
function excludePattern(p: string): string {
  let out = ''
  for (const ch of p) out += /[\\*?[\]]/.test(ch) ? `\\${ch}` : ch
  if (/^[!#]/.test(out)) out = `\\${out}`
  return `/${out.replace(/ +$/, (spaces) => '\\ '.repeat(spaces.length))}`
}

const refOf = (id: string, role: string): string => `refs/regatta/s/${id}/${role}`
const brokenReason = (text: string): string => `Regatta could not record the end of this step (${text}), so it cannot be rolled back.`
/** Failed and unprotected records kept per workspace; they carry no snapshots worth keeping. */
const MAX_FAILED_RECORDS = 20
/** Turns that only changed hand-written ignored files carry no undo either; their few records are only there so the loss is visible. */
const MAX_IGNORED_ONLY_RECORDS = 5

/** A file that is being hashed was written to by someone else: a real conflict, not a failure. */
class ChangedWhileReading extends Error {}

function rootIdOf(root: string): string {
  const st = statSync(root)
  return `${st.dev}:${st.ino}`
}

/**
 * The id of the folder if it is the one this step was recorded in, or null. The system gives a disk another number when it is
 * connected again and others were there first, so with another number the inode and the time the folder was made decide.
 */
function sameRoot(step: StoredStep, root: string): string | null {
  const st = statSync(root)
  const id = `${st.dev}:${st.ino}`
  const back = step.rootMade !== undefined && st.birthtimeMs === step.rootMade && step.rootId?.split(':')[1] === String(st.ino)
  return id === step.rootId || back ? id : null
}

interface Journal {
  v: 1 | 2
  kind: 'rollback' | 'redo'
  stepId: string
  opId: string
  paths: string[]
  rewoundBefore: string[]
  pre: string
  startedAt: number
  /** For a roll back: `rolledBackAt` and `rolledBackOrder` of the step, unless they are not known. */
  since?: { at: number; order: number }
}

type TreeEntry =
  | { kind: 'absent' }
  | { kind: 'dir' }
  | { kind: 'gitlink' }
  | { kind: 'file'; oid: string; exec: boolean; size: number }
  | { kind: 'symlink'; oid: string; size: number }

type FileTreeEntry = Extract<TreeEntry, { kind: 'file' }> | Extract<TreeEntry, { kind: 'symlink' }>

type Current =
  | { kind: 'absent' }
  | { kind: 'dir' }
  | { kind: 'other' }
  | { kind: 'file'; oid: string; exec: boolean; sig: string; mode: number; size: number }
  | { kind: 'symlink'; oid: string; sig: string }

/** `operational` marks a disk error (for example EIO), as opposed to the path simply not being ours to touch. */
type Gate =
  | { ok: true; abs: string; st: Stats | null }
  /** `absent`: a parent is a file or a link, so the project has nothing at this path. */
  | { ok: false; reason: string; operational?: boolean; absent?: boolean }

/** Whether `path` was on disk but not recorded when the step began: listed itself, or inside a listed `dir/`. */
function wasUnrecorded(unrecorded: Set<string> | undefined, path: string): boolean {
  if (!unrecorded) return false
  if (unrecorded.has(path)) return true
  for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i + 1)) {
    if (unrecorded.has(path.slice(0, i + 1))) return true
  }
  return false
}

function entryMatches(cur: Current, entry: TreeEntry): boolean {
  switch (entry.kind) {
    case 'dir':
      return cur.kind === 'dir'
    case 'absent':
      return cur.kind === 'absent'
    case 'file':
      return cur.kind === 'file' && cur.oid === entry.oid && (!EXEC_BITS_SUPPORTED || cur.exec === entry.exec)
    case 'symlink':
      return cur.kind === 'symlink' && cur.oid === entry.oid
    default:
      return false
  }
}

function sameEntry(a: TreeEntry, b: TreeEntry): boolean {
  if (a.kind !== b.kind) return false
  if (a.kind === 'file' && b.kind === 'file') return a.oid === b.oid && a.exec === b.exec
  return !('oid' in a && 'oid' in b) || a.oid === b.oid
}

interface Ctx {
  /** Passed to git as fd 3 so a child that outlives Regatta still holds the store. */
  storeLock?: number
  root: string
  shadowDir: string
  gitDir: string
  env: NodeJS.ProcessEnv
  cfg: string[]
  /** Canonical checkpoint storage folder. */
  base: string
  /** Expected device and inode of the workspace folder, when known. */
  rootId?: string
}

interface PlanItem {
  file: StepFile
  from: TreeEntry
  to: TreeEntry
  cur: Current
  extracted?: string
  /** Only folders that must be empty before this file can take their place, deepest first. */
  folders?: Map<string, Stats>
  /** When this deletion has another Unicode spelling in the target snapshot, the copy to save there instead. */
  aliasTarget?: { path: string; entry: FileTreeEntry; extracted?: string }
  /** That spelling was already written in this operation, so matching it is our work rather than a user's. */
  aliasReady?: boolean
  /** The deletion was satisfied by writing that spelling, so read that target back instead of expecting absence. */
  aliasUsed?: boolean
}

/** What another step left in a file: its blob id, 'dir' for a tree, null for no entry, or undefined when git cannot be asked by this name. */
interface OtherVersion {
  step: StoredStep
  /** What the other step did to this file is rolled back. */
  undone: boolean
  /** What it left there: the object of a file, null for nothing, undefined when that is not known. */
  oid: string | 'dir' | 'gitlink' | null | undefined
}

interface RestoreHow {
  deleteAll?: boolean
  retry?: boolean
  /** Only the plan. */
  look?: boolean
  agreed?: string[]
}

/** Whether what this step did to the file is rolled back. */
function isUndone(step: StoredStep, path: string): boolean {
  return step.rolledBack && (!step.rewoundPaths || step.rewoundPaths.includes(path))
}

/**
 * Whether `other` came after `step`. When that cannot be told, it did: a file that is kept without need is still there, one
 * that is overwritten is not.
 */
function isLater(other: StoredStep, step: StoredStep): boolean {
  if (other.order === undefined || step.order === undefined || other.unsure || step.unsure) return true
  if (other.shadowDir !== step.shadowDir) return isLaterElsewhere(other, step.order, step.startedAt)
  // A place in an old list, which was sorted by the clock, proves nothing alone: the times have to agree.
  return other.order >= step.order || (!(other.order > 0 && step.order > 0) && other.endedAt >= step.startedAt)
}

/** Two stores have no common order that is certain. Only when neither the clock nor the numbers object, `other` came before. */
function isLaterElsewhere(other: StoredStep, order: number, at: number): boolean {
  return other.unsure === true || other.startedAt >= at || (other.order! > 0 && other.order! >= order)
}

/** Whether `other` came after `step` was rolled back. When that time is not known, all that is not older than the step itself did. */
function isAfterRollback(other: StoredStep, step: StoredStep): boolean {
  if (step.rolledBackAt === undefined || step.rolledBackOrder === undefined) return isLater(other, step)
  if (other.order === undefined) return true
  if (other.shadowDir !== step.shadowDir) return isLaterElsewhere(other, step.rolledBackOrder, step.rolledBackAt)
  return other.order > 0 ? other.order >= step.rolledBackOrder : other.endedAt >= step.rolledBackAt
}

/** The clock was set back while it ran. */
const isBackwards = (step: StoredStep): boolean => step.startedAt > step.endedAt

/** Whether two steps whose times overlap were two agents at work, and not one after the other with the clock set back in between. */
const ranAtOnce = (a: StoredStep, b: StoredStep): boolean =>
  a.shared === true && b.shared === true && a.sessionId !== b.sessionId && !isBackwards(a) && !isBackwards(b)

/** Anything else in the saved list is damage and counts as missing. More steps than this nobody records. */
const isOrder = (n: unknown): n is number => Number.isInteger(n) && Math.abs(n as number) < 1e9

/** A step without a place yet is the newest. */
const newestFirst = (a: StoredStep, b: StoredStep): number => (b.order ?? Infinity) - (a.order ?? Infinity) || b.endedAt - a.endedAt

/** A turn that may have changed any file, and nobody knows which. Not one that only changed files checkpoints leave out. */
const isUnrecorded = (step: StoredStep): boolean =>
  step.failed !== undefined || (step.unprotected !== undefined && !step.skippedChanged && step.noticeOnly !== true)

/** Whether a roll back of this step is on offer at all. */
const canComeOff = (step: StoredStep): boolean =>
  !step.shared && !step.blockedReason && step.failed === undefined && step.unprotected === undefined && step.rootId !== undefined

interface Registration extends OpenStep {
  /** Opened because a key might be the answer to a question. Until that is known it shares its folder with nobody. */
  maybe: boolean
  /** The key was no answer after all. */
  unanswered?: boolean
  /** The steps of other sessions it would share the folder with, or that would share it with them. */
  met: Set<Registration>
  /** Repositories inside its folder in which another session had a step at the same time, with what `repositoryAt` said then. */
  apart?: Map<string, { id: string | null; keys?: Set<string> }>
  /** Steps on the other side of such a border that began when this turn was over, while its last snapshot was still to come. */
  followed?: Set<Registration>
  /** Steps whose last snapshot listed this one in `followed`. */
  followedBy?: Set<Registration>
}

/** A line in op.applied: a rollback is about to write this path or, with `refused`, did not write it after all. */
function writeRecord(opId: string | undefined, path: string, refused = false): string {
  return JSON.stringify(refused ? [opId, path, 'refused'] : [opId, path])
}

/** A git that stops with the rest of the work ahead. */
type StoreGit = (args: string[], extra?: { cfg?: string[]; env?: NodeJS.ProcessEnv } & Pick<RunOptions, 'input' | 'inFd' | 'outFd'>) => Promise<Buffer>

/** What the repository of a project has in packs. `env` lets a git of the store read it. */
interface Packed {
  /** The id of the content by the path of the file. */
  files: Map<string, string>
  folders: string[]
  env: NodeJS.ProcessEnv
}

export class Checkpoints {
  private readonly queues = new Map<string, ShadowQueue>()
  /** Steps whose start was requested and whose end has not finished: pending or open. */
  private readonly regs = new Set<Registration>()
  /** Steps with a start snapshot, waiting for their end. */
  private readonly openSteps = new Map<string, Registration>()
  private readonly sessionChains = new Map<string, Promise<unknown>>()
  /** Per session: why the latest turn could not be checkpointed at all (shown as "not protected"). */
  private readonly notices = new Map<string, { reason: string; at: number; agent: AgentKind; label: string }>()
  private readonly allSteps = new Map<string, StoredStep>()
  /** First records of folders, one at a time, so opening several panes does not start several at once. */
  private readonly preparing = new ShadowQueue()
  /** The folder being recorded ahead of its first step, and what stops that. */
  private ahead: { root: string; stop: AbortController } | null = null
  /** The folder of every open agent pane, by session. */
  private readonly panes = new Map<string, string>()
  private readonly quitting = new AbortController()
  /** The gits that store content ahead of a `git add`, for all folders together. */
  private readonly storing = new Slots(STORE_JOBS)
  /** Whether `git update-index` writes many files into one pack. Before git 2.37 each became a pack of its own. */
  private packsTogether: Promise<boolean> | null = null
  /** Stores whose snapshot took too long, and when (on the clock that never jumps) to try again. Infinity while a try runs. */
  private readonly tooBig = new Map<string, number>()
  /** Repositories inside a folder that took too long to look into, and when to try again. */
  private readonly slowInner = new Map<string, number>()
  /** Stores of folders with a file that its mode lets the user read and an access list does not. */
  private readonly careful = new Set<string>()
  /** Folders that are normally recorded in time and whose last snapshot was not. */
  private readonly late = new Set<string>()
  /** Steps this run dropped, with their store, until its list is saved. A save takes no other step out of a list. */
  private readonly dropped = new Map<string, string>()
  /** Steps that are in no list on disk, because the save after them failed. */
  private readonly unsaved = new Set<string>()
  /** Stores whose last roll back or redo is over, but not in the list yet. Its record goes with the save that takes it in. */
  private readonly finishedOps = new Set<string>()
  /** The version of each list (steps.json) on disk that this run has read or written, null for none. */
  private readonly read = new Map<string, string | null>()
  /** Why a list, or the storage itself, cannot be read at the moment. */
  private readonly unread = new Map<string, string>()
  /** The stores that were in the storage at the last look. */
  private stores = new Set<string>()
  /** Stores that a link in the storage leads to, by their real name. */
  private readonly linked = new Set<string>()
  /** The storage was there before, so when it is missing now it is away and not new. */
  private hadStorage = false
  /** Stores with an operation record of this run. Only that of an earlier run tells of a crash. */
  private readonly ownJournals = new Set<string>()
  /** Stores whose recovered steps still need a save. Retry at the next look, even if the list has not changed. */
  private readonly retryRecovery = new Set<string>()
  /** Notes this run wrote or validated for recovery. Never remove an unreadable note on a later save. */
  private readonly noted = new Set<string>()

  private readonly maxSteps: number
  private readonly maxFileBytes: number
  private readonly gitTimeoutMs: number
  private readonly retryDelayMs: number
  private readonly gcAfterDrops: number
  private readonly maxFailedRecords: number
  private readonly maxIgnoredOnlyRecords: number
  private readonly innerLookMs: number

  constructor(private readonly deps: CheckpointsDeps) {
    this.maxSteps = deps.maxSteps ?? DEFAULT_MAX_STEPS
    this.maxFileBytes = deps.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES
    this.gitTimeoutMs = deps.gitTimeoutMs ?? DEFAULT_GIT_TIMEOUT_MS
    this.retryDelayMs = deps.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS
    this.gcAfterDrops = deps.gcAfterDrops ?? DEFAULT_GC_AFTER_DROPS
    this.maxFailedRecords = deps.maxFailedRecords ?? MAX_FAILED_RECORDS
    this.maxIgnoredOnlyRecords = deps.maxIgnoredOnlyRecords ?? MAX_IGNORED_ONLY_RECORDS
    this.innerLookMs = deps.innerLookMs ?? DEFAULT_INNER_LOOK_MS
  }

  // ---- plumbing ----

  private log(message: string, err?: unknown): void {
    const full = err === undefined ? message : `${message}: ${errText(err)}`
    try {
      if (this.deps.log) this.deps.log(full, err)
      else console.error(`[checkpoints] ${full}`)
    } catch {
      // a broken logger must never break a checkpoint
    }
  }

  private getBaseDir(): string {
    return this.deps.baseDir ? this.deps.baseDir() : join(homedir(), '.regatta', 'checkpoints')
  }

  /** The storage folder, with symlinks resolved. Created at the first start, but not in the place of one that is away. */
  private realBase(): string {
    const base = resolve(this.getBaseDir())
    const broken = brokenLink(base)
    if (broken) throw new CheckpointError(`Checkpoint storage ${base} is not there: ${broken}. Is its disk connected?`)
    if (this.hadStorage && !existsSync(base)) {
      throw new CheckpointError(`Checkpoint storage ${base} is not there any more. Is its disk connected? If you removed it, restart Regatta to begin a new one.`)
    }
    try {
      mkdirSync(base, { recursive: true })
      const real = onDisk(base)
      this.hadStorage = true
      return real
    } catch (err) {
      throw new CheckpointError(`Checkpoint storage ${base} is not usable: ${errText(err)}`)
    }
  }

  private shadowDirFor(base: string, root: string): string {
    return this.storeAt(join(base, createHash('sha1').update(root).digest('hex').slice(0, 12)))
  }

  /** One store has one name here, also when its folder is a link. Only a link that leads nowhere goes by its own name. */
  private storeAt(dir: string): string {
    try {
      const real = onDisk(dir)
      if (real !== dir) this.linked.add(real)
      return real
    } catch {
      return dir
    }
  }

  /** Makes the folder of a new store. One that a link leads to is never new: when it is missing it is away. */
  private makeStore(shadowDir: string): void {
    if (existsSync(shadowDir)) return
    const broken = brokenLink(shadowDir)
    if (broken || this.linked.has(shadowDir)) {
      throw new CheckpointError(`Checkpoint storage ${broken ?? `${shadowDir} is not there`}. Is its disk connected?`)
    }
    try {
      mkdirSync(shadowDir)
    } catch (err) {
      if (errCode(err) !== 'EEXIST' || !lstatSync(shadowDir).isDirectory()) throw err
    }
  }

  /** Steps recorded while the link of their store led nowhere get the real name of the store once the link works. */
  private settleNames(): void {
    const names = new Map<string, string>()
    for (const step of this.allSteps.values()) {
      if (!names.has(step.shadowDir)) names.set(step.shadowDir, this.storeAt(step.shadowDir))
      step.shadowDir = names.get(step.shadowDir)!
    }
  }

  private queueFor(shadowDir: string): ShadowQueue {
    let queue = this.queues.get(shadowDir)
    if (!queue) {
      queue = new ShadowQueue()
      this.queues.set(shadowDir, queue)
    }
    return queue
  }

  private ctxFor(root: string, shadowDir: string, base: string): Ctx {
    const gitDir = join(shadowDir, 'git')
    // Start from the inherited environment minus every repository-routing variable (and all other GIT_*).
    const env: NodeJS.ProcessEnv = {}
    for (const [key, value] of Object.entries(withoutRepoRouting({ ...process.env }))) {
      if (!key.toUpperCase().startsWith('GIT_')) env[key] = value
    }
    Object.assign(env, {
      GIT_DIR: gitDir,
      GIT_WORK_TREE: root,
      GIT_INDEX_FILE: join(shadowDir, 'index'),
      GIT_CONFIG_GLOBAL: NULL_DEVICE,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_LITERAL_PATHSPECS: '1',
      GIT_TERMINAL_PROMPT: '0',
      GIT_OPTIONAL_LOCKS: '0'
    })
    const cfg = [
      '-c', 'core.autocrlf=false',
      '-c', 'core.safecrlf=false',
      '-c', 'core.fileMode=true',
      '-c', 'core.symlinks=true',
      '-c', 'core.precomposeUnicode=false',
      '-c', 'core.quotePath=false',
      '-c', 'core.fsmonitor=false',
      '-c', `core.attributesFile=${join(shadowDir, 'empty-attributes')}`,
      '-c', `core.hooksPath=${join(shadowDir, 'nohooks')}`,
      '-c', 'commit.gpgsign=false',
      '-c', 'tag.gpgsign=false',
      '-c', `core.fsync=${FSYNC}`,
      '-c', 'core.fsyncMethod=fsync',
      '-c', 'gc.auto=0',
      '-c', 'advice.addEmbeddedRepo=false',
      '-c', 'init.defaultBranch=regatta',
      '-c', 'user.name=Regatta',
      '-c', 'user.email=regatta@localhost'
    ]
    return { root, shadowDir, gitDir, env, cfg, base }
  }

  private async git(
    ctx: Ctx,
    args: string[],
    extra: { cfg?: string[]; env?: NodeJS.ProcessEnv } & Pick<RunOptions, 'input' | 'inFd' | 'outFd' | 'background' | 'signal' | 'warnings'> & { timeoutMs?: number } = {}
  ): Promise<Buffer> {
    const env = { ...ctx.env, ...extra.env }
    try {
      return await runGit([...ctx.cfg, ...(extra.cfg ?? []), ...args], args[0] ?? 'command', {
        cwd: ctx.root,
        storeLock: ctx.storeLock,
        env,
        timeoutMs: extra.timeoutMs ?? this.gitTimeoutMs,
        input: extra.input,
        inFd: extra.inFd,
        outFd: extra.outFd,
        background: extra.background,
        signal: extra.signal,
        warnings: extra.warnings
      })
    } catch (err) {
      // Ended by force, it could not remove its own lock.
      const ended = err instanceof GitKilledError || err instanceof GitTimeoutError || err instanceof GitStoppedError
      if (ended) for (const lock of locksOf(args[0], ctx.gitDir, env['GIT_INDEX_FILE']!)) await this.clearStaleLock(lock, true)
      throw err
    }
  }

  private async gitText(ctx: Ctx, args: string[], extra: { cfg?: string[]; env?: NodeJS.ProcessEnv; input?: Buffer | string; signal?: AbortSignal } = {}): Promise<string> {
    return (await this.git(ctx, args, extra)).toString('utf8')
  }

  /** The ignore rules. What one snapshot leaves out besides is not written here. */
  private writeExclude(ctx: Ctx, source: Set<string>): void {
    const lines = ['# Regatta checkpoint rules', ...SKIP_FOLDERS.map((n) => `${n}/`), ...[...source].map((path) => `!${excludePattern(path)}`)]
    if (isInside(ctx.root, ctx.base)) {
      const rel = relative(ctx.root, ctx.base).split(sep).join('/')
      if (rel) lines.push(`/${rel}/`)
    }
    writeShared(join(ctx.gitDir, 'info', 'exclude'), `${lines.join('\n')}\n`)
  }

  /** Asks `git rev-parse` of the project's own repository. No lines without a repository, or without what was asked for. */
  private async askProject(ctx: Ctx, ...args: string[]): Promise<string[]> {
    try {
      const out = await runGit(['-c', 'core.fsmonitor=false', 'rev-parse', ...args], 'rev-parse', { cwd: ctx.root, env: projectEnv(ctx), timeoutMs: this.gitTimeoutMs })
      return out.toString('utf8').split('\n')
    } catch {
      return []
    }
  }

  /**
   * The folders named like build output in which the project's git tracks files, so they hold source: `src/build/`, or the
   * `dist/` of a GitHub Action. As in `packedInProject` its index is only read as a list of names. A sparse one only its own
   * repository can read, and `--sparse` keeps git from making a full one of it.
   */
  private async sourceFolders(ctx: Ctx): Promise<Source> {
    const source: Source = { folders: new Set(), files: [] }
    const [prefix, path] = await this.askProject(ctx, '--show-prefix', '--git-path', 'index')
    const index = resolve(ctx.root, path ?? '')
    if (!path || !existsSync(index)) return source
    const list = ['ls-files', '-z', '-c', '-i', '--full-name', ...OUTPUT_FOLDERS.flatMap((name) => ['-x', `${name}/`])]
    let listing: Buffer
    try {
      listing = isSparseIndex(index)
        ? await runGit(['-c', 'core.fsmonitor=false', ...list, '--sparse'], 'ls-files', { cwd: ctx.root, env: projectEnv(ctx), timeoutMs: this.gitTimeoutMs })
        : await this.git(ctx, list, { env: { GIT_INDEX_FILE: index } })
    } catch (err) {
      if (err instanceof GitTimeoutError || err instanceof GitStoppedError) throw err
      this.log(`Could not read which files the repository of ${ctx.root} tracks`, err)
      return source
    }
    for (const file of listing.toString('utf8').split('\0')) {
      if (!file.startsWith(prefix!)) continue
      const names = file.slice(prefix!.length).split('/').slice(0, -1)
      // An ignore file has one rule on each line.
      if (file.includes('\n') || names.includes(DEPENDENCIES)) continue
      source.files.push(file.slice(prefix!.length))
      names.forEach((name, i) => {
        if (OUTPUT_FOLDERS.includes(name)) source.folders.add(`${names.slice(0, i + 1).join('/')}/`)
      })
    }
    return source
  }

  /**
   * Tracked source goes in by name as well, since the project's ignore files come before the rules of the store: many list
   * `dist/` or `build/` and track a few files there all the same.
   */
  private async addSource(ctx: Ctx, source: Source, careful: boolean, skipped: LeftOut[]): Promise<void> {
    const out = new Set(skipped.map((s) => s.path))
    const names: string[] = []
    // Git takes none of the names when one of them is behind a link, for example `dist/lib/a.js` where `lib` is a link now.
    const links = new Map<string, boolean>([['.', false]])
    const behindLink = (path: string): boolean => {
      const dir = dirname(path)
      const known = links.get(dir) ?? (behindLink(dir) || lstatSync(join(ctx.root, dir)).isSymbolicLink())
      links.set(dir, known)
      return known
    }
    let turn = performance.now()
    for (const path of source.files) {
      if (out.has(path)) continue
      if (performance.now() - turn > TURN_MS) {
        await new Promise((resolve) => setImmediate(resolve))
        turn = performance.now()
      }
      const file = join(ctx.root, path)
      let st: Stats
      try {
        st = lstatSync(file)
        if (behindLink(path)) continue
      } catch {
        continue // gone, or in a folder that cannot be opened
      }
      if (st.isSymbolicLink()) names.push(path)
      if (!st.isFile()) continue
      if (st.size > this.maxFileBytes) skipped.push({ path, reason: this.tooLarge(), kind: 'size', state: stateOf(st) })
      else if (!this.canRead(file, st, careful)) skipped.push({ path, reason: 'cannot be read', kind: 'unreadable', state: stateOf(st) })
      else names.push(path)
    }
    if (names.length === 0) return
    try {
      // One that is in the index and did not change is not read again.
      const cfg = names.length >= PACK_FROM_FILES ? PACK_CFG : []
      await this.git(ctx, ['update-index', '--add', '--remove', '--replace', '-z', '--stdin'], { cfg, input: `${names.join('\0')}\0` })
    } catch (err) {
      if (err instanceof GitTimeoutError || err instanceof GitStoppedError || err instanceof GitKilledError) throw err
      // For example a folder that became a link just now. It changed nothing, and the rest of the snapshot is complete.
      this.log(`Could not add the source in the build folders of ${ctx.root}`, err)
    }
  }

  private tooLarge(): string {
    const mb = Math.max(1, Math.round(this.maxFileBytes / (1024 * 1024)))
    return this.maxFileBytes >= 1024 * 1024 ? `larger than ${mb} MB` : `larger than ${this.maxFileBytes} bytes`
  }

  /** Without `careful` a file of the user counts as readable when its mode says so. An access list can still forbid it. */
  private canRead(file: string, st: Stats, careful: boolean): boolean {
    // Asking the system takes 40 microseconds a file on a Mac, five times as long as the `lstat`.
    if (!careful && st.uid === process.getuid?.() && (st.mode & 0o400) !== 0) return true
    try {
      accessSync(file, fsConstants.R_OK)
      return true
    } catch {
      return false
    }
  }

  /** A second window of Regatta can be setting up the same store at this moment; git then fails on what is half there. */
  private async ensureInit(ctx: Ctx): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.initStore(ctx)
      } catch (err) {
        if (attempt === 4 || err instanceof GitTimeoutError) throw err
        await new Promise((resolve) => setTimeout(resolve, 100 * attempt))
      }
    }
  }

  private async initStore(ctx: Ctx): Promise<void> {
    this.makeStore(ctx.shadowDir)
    mkdirSync(join(ctx.shadowDir, 'nohooks'), { recursive: true })
    writeShared(join(ctx.shadowDir, 'empty-attributes'), '')
    // Init makes HEAD before the objects, so one that was cut short can have left only the first.
    if (!existsSync(join(ctx.gitDir, 'HEAD')) || !existsSync(join(ctx.gitDir, 'objects'))) {
      // Only the creator of an empty store seeds its config. Init keeps these settings, saving two
      // git processes and two more config.lock writes in the first snapshot. Older stores use the check below.
      if (mkdirSync(ctx.gitDir, { recursive: true })) {
        writeShared(join(ctx.gitDir, 'config'), `[core]\n\tfsync = ${FSYNC}\n\tfsyncMethod = fsync\n`)
      }
      await this.git(ctx, ['init', '-q', '--template='])
    }
    mkdirSync(join(ctx.gitDir, 'info'), { recursive: true })
    writeShared(join(ctx.gitDir, 'info', 'attributes'), RAW_ATTRIBUTES)
    // Objects, refs and the index are flushed to disk as git writes them (survives power loss).
    let config = ''
    try {
      config = readFileSync(join(ctx.gitDir, 'config'), 'utf8').toLowerCase()
    } catch {
      // the config is created by init
    }
    if (!config.includes('fsyncmethod') || !config.includes('pack-metadata')) {
      await this.git(ctx, ['config', '--local', 'core.fsync', FSYNC])
      await this.git(ctx, ['config', '--local', 'core.fsyncMethod', 'fsync'])
    }
    const cwdFile = join(ctx.shadowDir, 'cwd.txt')
    if (!existsSync(cwdFile)) {
      try {
        writeShared(cwdFile, ctx.root)
      } catch {
        // cosmetic only
      }
    }
  }

  /** Hold the store from the first look at the index through write-tree, including all retries. Undefined: see tryStoreLock. */
  private async lockStore(ctx: Ctx, signal: AbortSignal): Promise<number | undefined> {
    const until = performance.now() + LOCK_WAIT_MS
    while (!signal.aborted) {
      // Each time, since another copy can retire an unused store meanwhile.
      this.makeStore(ctx.shadowDir)
      const fd = await tryStoreLock(ctx.shadowDir, until - performance.now()).catch((err) => {
        this.log(`Could not lock ${ctx.shadowDir}`, err)
        // No full stop at the end: the text is put inside round brackets when a step shows it, and a
        // stop there would read as a stray ".)".
        throw new CheckpointError('Regatta could not lock the checkpoint folder. Check that its disk is connected and writable')
      })
      if (fd !== null) return fd
      if (performance.now() >= until) throw new StoreBusyError(`another program was still recording this folder after ${LOCK_WAIT_MS / 1000} seconds`)
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    throw new GitStoppedError('Recording was stopped')
  }

  /**
   * Removes a lock file of git that was left behind. A git can close its lock and still need it (`git commit` in its editor),
   * so one that nobody has open goes at once only when it is `ours`: our own git was ended by force, or the snapshot before
   * was cut off. Any other has to be a minute old. If `lsof` cannot say who has it open, it stays.
   */
  private async clearStaleLock(lock: string, ours: boolean): Promise<void> {
    try {
      const before = lstatSync(lock)
      // The clock can have been set back since, so a time far ahead counts as old too: whether it is open decides.
      if (!before.isFile() || (!ours && Math.abs(Date.now() - before.mtimeMs) < LEFT_BEHIND_MS)) return
      if ((await runLsof([lock])) !== '') return
      if (sigOf(lstatSync(lock)) !== sigOf(before)) return
      unlinkSync(lock)
      this.log(`Removed a lock an interrupted snapshot left at ${lock}`)
    } catch (err) {
      if (errCode(err) !== 'ENOENT') this.log(`Could not check the lock at ${lock}`, err)
    }
  }

  /** The name of a file in the store for one call only, so that two windows never use the same one. */
  private scratch(ctx: Ctx, what: string): string {
    return join(ctx.shadowDir, `${what}.${process.pid}-${randomBytes(6).toString('hex')}.tmp`)
  }

  /** Removes the files of `scratch` and `writeShared` that a Regatta left which no longer runs. */
  private sweepScratch(ctx: Ctx): void {
    for (const dir of [ctx.shadowDir, join(ctx.gitDir, 'info')]) {
      for (const name of readdirSync(dir)) {
        const pid = /\.(\d+)(-[0-9a-f]+)?\.tmp(\.lock)?$/.exec(name)?.[1]
        if (pid !== undefined && !isRunning(Number(pid))) rmSync(join(dir, name), { recursive: true, force: true })
      }
    }
  }

  /** Packs that a `git add` began: it leaves them behind when it fails or is stopped, and each can be as big as the project. */
  private unfinishedPacks(ctx: Ctx): string[] {
    const dir = join(ctx.gitDir, 'objects', 'pack')
    try {
      return readdirSync(dir).filter((name) => name.startsWith('tmp_')).map((name) => join(dir, name))
    } catch {
      return []
    }
  }

  /** Whether a Regatta that still runs is storing content here, besides the one that made the file `own`. */
  private isStoring(shadowDir: string, own?: string): boolean {
    return readdirSync(shadowDir).some((name) => {
      const pid = /^storing\.(\d+)-/.exec(name)?.[1]
      return pid !== undefined && join(shadowDir, name) !== own && isRunning(Number(pid))
    })
  }

  /**
   * Removes unfinished packs an earlier run left (a crash, the app quit). A git that still writes one has it open or
   * holds the index lock, so with a lock there, with a file that is young or open, or without an answer they stay.
   */
  private async sweepPacks(ctx: Ctx): Promise<void> {
    if (existsSync(join(ctx.shadowDir, 'index.lock')) || this.isStoring(ctx.shadowDir)) return
    try {
      const old = this.unfinishedPacks(ctx).filter((file) => Math.abs(Date.now() - lstatSync(file).mtimeMs) >= LEFT_BEHIND_MS)
      if (old.length === 0) return
      const open = await writersOf(old)
      for (const file of old) if (!open.has(file)) rmSync(file, { force: true })
    } catch (err) {
      this.log(`Could not clean up unfinished packs in ${ctx.gitDir}`, err)
    }
  }

  /** Runs a task that stores content. What it began and did not finish goes again at once, or every prompt would leave another copy. */
  private async cleaningUp<T>(ctx: Ctx, task: () => Promise<T>): Promise<T> {
    // The gits that store ahead take no lock, so this file tells another Regatta that there can be unfinished packs.
    const mark = this.scratch(ctx, 'storing')
    writeFileSync(mark, '')
    try {
      const before = new Set(this.unfinishedPacks(ctx))
      try {
        return await task()
      } catch (err) {
        // Listed first: a pack that another Regatta began has its mark or its lock there by now. `sweepPacks` gets what stays.
        const left = this.unfinishedPacks(ctx).filter((file) => !before.has(file))
        if (!existsSync(join(ctx.shadowDir, 'index.lock')) && !this.isStoring(ctx.shadowDir, mark)) {
          for (const file of left) rmSync(file, { force: true })
        }
        throw err
      }
    } finally {
      rmSync(mark, { force: true })
    }
  }

  private stopSignal(stop?: AbortSignal): AbortSignal {
    return stop ? AbortSignal.any([this.quitting.signal, stop]) : this.quitting.signal
  }

  /** `git add -A`. */
  private addAll(ctx: Ctx, cfg: string[], skipped: LeftOut[], stop?: AbortSignal): Promise<void> {
    return this.cleaningUp(ctx, async () => {
      const warnings = { start: 'warning: could not open directory', lines: [] as string[] }
      await this.git(ctx, ['add', '-A'], { cfg, signal: this.stopSignal(stop), env: { LC_ALL: 'C' }, warnings })
      for (const line of warnings.lines) {
        const path = /^warning: could not open directory '(.+\/)': /.exec(line)?.[1]
        // A name split across lines cannot safely be used to decide which files a roll back may delete.
        if (!path || !isSafeRelativePath(path.slice(0, -1))) throw new Error(line)
        skipped.push({ path, kind: 'unreadable', reason: 'folder cannot be opened', state: 'unreadable' })
      }
    })
  }

  /**
   * Stores the content of many files before the `git add`: several gits side by side, and what the project's own repository
   * has packed already is copied. One git alone takes 10 to 40 seconds for 80,000 files. For a folder without an index they
   * make that too, so that the `git add` does not read each file again: on a Mac that alone can take longer than all the rest.
   *
   * The `git add` still decides what is in the snapshot. It compares every file with the index as it does at each later step,
   * and reads those that changed since. Content that is out of date by then, or never came, costs time and nothing else. So
   * when something fails here, it stores everything itself. Returns whether it has little left to store.
   */
  private async storeAhead(ctx: Ctx, files: Map<string, number>, since: Date, stop?: AbortSignal): Promise<boolean> {
    let bytes = 0
    for (const size of files.values()) bytes += size
    if (files.size < AHEAD_FROM_FILES && bytes < AHEAD_FROM_BYTES) return false
    if (!(await this.canPackTogether(ctx))) return false
    const failed = new AbortController()
    const signal = AbortSignal.any([this.stopSignal(stop), failed.signal])
    // What all its gits may take together. Waiting for a turn does not count: other folders can be at work.
    let left = this.gitTimeoutMs * STORE_JOBS
    // Work ahead of a prompt gives way to everything else, until somebody presses Enter.
    const background = (): boolean =>
      stop !== undefined && ![...this.regs].some((reg) => reg.shadowDir === ctx.shadowDir && reg.start === null)
    const git: StoreGit = async (args, extra = {}) => {
      const start = performance.now()
      try {
        return await this.git(ctx, args, { signal, background: background(), timeoutMs: Math.max(1, Math.min(this.gitTimeoutMs, left)), ...extra })
      } finally {
        left -= performance.now() - start
      }
    }
    // Every task ends before this returns, so that no git still writes when the failed ones are cleaned up.
    const all = async (tasks: (() => Promise<void>)[]): Promise<void> => {
      const results = await Promise.allSettled(
        tasks.map((task) =>
          this.storing.run(background, async () => {
            if (signal.aborted) throw new GitStoppedError('storing was stopped')
            try {
              await task()
            } catch (err) {
              failed.abort()
              throw err
            }
          })
        )
      )
      const errors = results.flatMap((r) => (r.status === 'rejected' ? [r.reason as unknown] : []))
      if (errors.length > 0) throw errors.find((err) => !(err instanceof GitStoppedError)) ?? errors[0]
    }
    const indexes: string[] = []
    /** Reads these files into an index of their own, and stores their content or only works out its id. */
    const read = (list: Iterable<readonly [string, number]>, how: 'store' | 'hash'): (() => Promise<void>)[] =>
      partsOf(list, PART).map((paths) => async () => {
        const index = this.scratch(ctx, 'index-part')
        indexes.push(index)
        // `--remove` lets a file that is gone by now pass. This index is not kept, so it needs no flush.
        await git(['update-index', '--add', '--remove', ...(how === 'hash' ? ['--info-only'] : []), '-z', '--stdin'], {
          cfg: [...(how === 'store' ? PACK_CFG : []), '-c', 'core.fsync=objects,pack-metadata'],
          env: { GIT_INDEX_FILE: index },
          input: `${paths.join('\0')}\0`
        })
      })
    try {
      return await this.cleaningUp(ctx, async () => {
        if (existsSync(join(ctx.shadowDir, 'index'))) {
          await all(read(files, 'store'))
          return true
        }
        const theirs = await this.packedInProject(ctx, files, git)
        const known = [...files].filter(([path]) => theirs.files.has(path))
        const other = [...files].filter(([path]) => !theirs.files.has(path))
        await all([...(await this.copies(ctx, theirs, git)), ...read(known, 'hash'), ...read(other, 'store')])
        let entries = indexes.flatMap(entriesOf)
        if (known.length > 0) {
          // The id of a file says whether its content is here: it is not when the file was edited, or when git keeps it in
          // another form in the project (line ends, large file storage).
          const here = await this.stored(git)
          const again = entries.filter((e) => !here.has(e.id)).map((e) => e.name.toString('utf8'))
          entries = entries.filter((e) => here.has(e.id))
          const before = indexes.length
          await all(read(again.map((path) => [path, files.get(path) ?? 0]), 'store'))
          entries.push(...indexes.slice(before).flatMap(entriesOf))
        }
        this.makeIndex(ctx, () => entries, since)
        return true
      })
    } catch (err) {
      if (err instanceof GitTimeoutError || this.stopSignal(stop).aborted) throw err
      this.log(`Could not store the files of ${ctx.root} ahead, so one git does it all`, err)
      return false
    } finally {
      for (const index of indexes) for (const file of [index, `${index}.lock`]) rmSync(file, { force: true })
    }
  }

  /** The ids of all objects in the store. Asking for 80,000 it does not have takes git 3 seconds, listing 80,000 a tenth of one. */
  private async stored(git: StoreGit): Promise<Set<string>> {
    const list = await git(['cat-file', '--batch-all-objects', '--unordered', '--batch-check=%(objectname)'])
    return new Set(list.toString('latin1').split('\n'))
  }

  /**
   * Makes the first index of the store from the entries of several gits, each as git wrote it. Its time is one before they
   * began: git reads a file again when it changed at that time or later, even if it looks the same. But it goes by the time
   * of the content, which a program can put back, and compares whole seconds. So a file with any change since then gets a
   * size of 0 here, git's own mark for one to read again.
   */
  private makeIndex(ctx: Ctx, read: () => IndexEntry[], since: Date, replace = false): void {
    const index = join(ctx.shadowDir, 'index')
    // As git does it, so that two copies of Regatta never write it at the same time.
    const fd = openSync(`${index}.lock`, 'wx')
    try {
      try {
        if (!replace && existsSync(index)) throw new Error('another Regatta made an index meanwhile')
        const entries = read().sort((a, b) => Buffer.compare(a.name, b.name))
        for (const entry of entries) if (touched(entry, since)) entry.data.writeUInt32BE(0, 36)
        const head = Buffer.alloc(12)
        head.write('DIRC')
        head.writeUInt32BE(2, 4)
        head.writeUInt32BE(entries.length, 8)
        const data = Buffer.concat([head, ...entries.map((e) => e.data)])
        writeFileSync(fd, data)
        writeFileSync(fd, createHash('sha1').update(data).digest())
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      utimesSync(`${index}.lock`, since, since)
      renameSync(`${index}.lock`, index)
    } catch (err) {
      rmSync(`${index}.lock`, { force: true })
      throw err
    }
  }

  /** The same marks after the `git add`, so that the next snapshot does not miss an edit made while this one was stored. */
  private markTouched(ctx: Ctx, since: Date): void {
    const index = join(ctx.shadowDir, 'index')
    try {
      if (entriesOf(index).some((entry) => touched(entry, since))) this.makeIndex(ctx, () => entriesOf(index), since, true)
    } catch (err) {
      this.log(`Could not mark what changed in ${ctx.root} meanwhile`, err)
    }
  }

  private canPackTogether(ctx: Ctx): Promise<boolean> {
    this.packsTogether ??= this.gitText(ctx, ['version']).then(
      (text) => {
        const [, major, minor] = /(\d+)\.(\d+)/.exec(text) ?? []
        return Number(major) > 2 || (Number(major) === 2 && Number(minor) >= 37)
      },
      () => false
    )
    return this.packsTogether
  }

  /**
   * The files whose committed or staged content the project's own repository has in a pack, with the id of that, and the
   * objects of its folders (one file each otherwise, 1 ms on a Mac). The repository is only read: its index as a list of
   * names, its object folder as a second place to look in. No git runs with that repository as its own, except to say where
   * these are and which commit is checked out, so none looks for an object there that it would fetch, and none of its
   * settings, hooks or filters matter. A partial clone is left out, since it does not have everything its index names, and
   * so is a sparse index: git makes a full one of that in memory, and marks packs of the project as used on the way.
   */
  private async packedInProject(ctx: Ctx, files: Map<string, number>, git: StoreGit): Promise<Packed> {
    const none: Packed = { files: new Map(), folders: [], env: {} }
    const where = await this.askProject(ctx, '--show-prefix', '--git-path', 'index', '--git-path', 'objects')
    if (where.length !== 4) return none
    const [prefix, index, objects] = [where[0]!, resolve(ctx.root, where[1]!), resolve(ctx.root, where[2]!)]
    // The list of object folders is separated by colons.
    if (/[:"\n]/.test(objects) || !existsSync(index)) return none
    if (isPartialClone(objects) || isSparseIndex(index)) return none
    const theirs = { GIT_ALTERNATE_OBJECT_DIRECTORIES: objects, GIT_NO_LAZY_FETCH: '1' }
    const found: Packed = { files: new Map(), folders: [], env: theirs }
    try {
      // An object that is still a file of its own would have to be unpacked and packed again, which takes longer than the file.
      const loose = looseObjects(objects)
      const list = await git(['ls-files', '-s', '-z'], { env: { ...theirs, GIT_INDEX_FILE: index } })
      for (const line of list.toString('utf8').split('\0')) {
        const [, id, name] = /^100\d{3} ([0-9a-f]{40}) \d\t([^]+)$/.exec(line) ?? []
        if (!id || !name!.startsWith(prefix) || loose.has(id)) continue
        const path = name!.slice(prefix.length)
        if (files.has(path)) found.files.set(path, id)
      }
      if (found.files.size < PACK_FROM_FILES) return none
      const [commit] = await this.askProject(ctx, '--verify', '--quiet', 'HEAD')
      const tree = commit && HEX.test(commit) ? await this.treeAt(git, `${commit}:${prefix.replace(/\/$/, '')}`, theirs) : null
      if (tree) {
        const folders = await git(['ls-tree', '-r', '-d', '-z', tree], { env: theirs })
        found.folders.push(tree, ...folders.toString('utf8').split('\0').flatMap((line) => /^040000 tree ([0-9a-f]{40})\t/.exec(line)?.[1] ?? []))
      }
    } catch (err) {
      if (err instanceof GitTimeoutError || err instanceof GitStoppedError) throw err
      this.log(`Could not read what the repository of ${ctx.root} has`, err)
      return none
    }
    return found
  }

  /** The id of this folder of a commit, or null when the commit does not have it. */
  private async treeAt(git: StoreGit, name: string, env: NodeJS.ProcessEnv): Promise<string | null> {
    try {
      return (await git(['rev-parse', '--verify', '--quiet', name], { env })).toString('utf8').trim()
    } catch (err) {
      if (err instanceof GitTimeoutError || err instanceof GitStoppedError) throw err
      return null
    }
  }

  /**
   * The tasks that copy this content into the store. `index-pack` works out the id of every object from its content again, so
   * a damaged one never gets in under a wrong name.
   */
  private async copies(ctx: Ctx, from: Packed, git: StoreGit): Promise<(() => Promise<void>)[]> {
    // What an earlier try brought in is not copied again, or a snapshot that keeps failing would fill the disk.
    const wanted = new Set([...from.folders, ...from.files.values()])
    if (wanted.size === 0) return []
    const here = await this.stored(git)
    const ids = [...wanted].filter((id) => !here.has(id))
    const cfg = ['-c', 'pack.compression=1', '-c', 'pack.threads=1']
    const files = Math.max(PART.files, Math.ceil(ids.length / STORE_JOBS))
    return partsOf(ids.map((id) => [id, 0]), { files, bytes: 0 }).map((part) => async () => {
      const pack = this.scratch(ctx, 'copied')
      try {
        const args = ['pack-objects', '--stdout', '-q', '--window=0', '--delta-base-offset']
        await withFile(pack, 'w', (outFd) => git(args, { cfg, env: from.env, input: `${part.join('\n')}\n`, outFd }))
        await withFile(pack, 'r', (inFd) => git(['index-pack', '--stdin'], { cfg, inFd }))
      } finally {
        rmSync(pack, { force: true })
      }
    })
  }

  /**
   * `git write-tree` after a big add. It also saves the trees it found in the index, and the index must keep its full
   * flush, so this one works on a copy of it.
   */
  private async writeManyTrees(ctx: Ctx): Promise<Tree> {
    const copy = this.scratch(ctx, 'index-trees')
    try {
      copyFileSync(join(ctx.shadowDir, 'index'), copy, fsConstants.COPYFILE_FICLONE)
      return await this.writeTree(ctx, copy, PACK_TREE_CFG)
    } finally {
      rmSync(copy, { force: true })
      rmSync(`${copy}.lock`, { force: true })
    }
  }

  /** `git write-tree` from this index, with the number of files in it. An index that is gone before or after counts as empty. */
  private async writeTree(ctx: Ctx, index: string, cfg: string[]): Promise<Tree> {
    const before = indexEntries(index)
    const tree = (await this.gitText(ctx, ['write-tree'], { cfg, env: { GIT_INDEX_FILE: index } })).trim()
    return { tree, files: tree === EMPTY_TREE ? 0 : Math.min(before, indexEntries(index)) }
  }

  /** Whether `dir` is a git repository without a commit. git cannot record one and gives up the whole add over it. */
  private async isEmptyRepository(ctx: Ctx, dir: string): Promise<boolean> {
    const at = join(ctx.root, dir)
    if (!existsSync(join(at, '.git'))) return false
    const env = projectEnv(ctx)
    return runGit(['-C', at, 'rev-parse', '--verify', '--quiet', 'HEAD'], 'rev-parse', { cwd: at, env, timeoutMs: this.gitTimeoutMs }).then(
      () => false,
      () => true
    )
  }

  /**
   * Of a repository inside the folder git records which commit it is at, and none of its files. So it counts as left out,
   * with that commit and the state of its files, which tell later whether a step changed something in it.
   */
  private async innerRepositories(ctx: Ctx, stop?: AbortSignal): Promise<LeftOut[]> {
    const index = await this.git(ctx, ['ls-files', '-s', '-z'])
    const found: { path: string; commit: string }[] = []
    for (let at = index.indexOf(GITLINK); at >= 0; at = index.indexOf(GITLINK, at + 1)) {
      if (at > 0 && index[at - 1] !== 0) continue
      const [info, path] = index.toString('utf8', at + GITLINK.length, index.indexOf(0, at)).split(/\t(.*)/s) as [string, string]
      found.push({ path: `${path}/`, commit: info })
    }
    return this.lookInto(ctx, found, stop)
  }

  /** Their time begins here: how long the project's own files took says nothing about them. */
  private lookInto(ctx: Ctx, dirs: { path: string; commit?: string; reason?: string }[], stop?: AbortSignal): Promise<LeftOut[]> {
    const look = this.look(stop)
    const slots = new Slots(STORE_JOBS)
    return Promise.all(
      dirs.map(async (dir): Promise<LeftOut> => {
        const state = await slots.run(() => false, () => this.repositoryState(ctx, dir.path, look))
        return { reason: OWN_REPOSITORY, ...dir, kind: 'repository', ...looked(state) }
      })
    )
  }

  private look(stop?: AbortSignal): Look {
    return { until: performance.now() + this.innerLookMs, signal: this.stopSignal(stop) }
  }

  /** The files of a repository inside the folder, as one value that changes when one of them does. Null when that takes too long. */
  private async repositoryState(ctx: Ctx, dir: string, look: Look): Promise<string | null> {
    const at = join(ctx.root, dir)
    const began = performance.now()
    if (began >= look.until || began < (this.slowInner.get(at) ?? 0)) return null
    const giveUp = (): null => {
      // Not one that only came behind another. The next prompts do not wait for it again.
      if (performance.now() - began >= this.innerLookMs / 2) this.slowInner.set(at, performance.now() + TOO_BIG_RETRY_MS)
      return null
    }
    const env = projectEnv(ctx)
    const args = ['-c', 'core.fsmonitor=false', '-C', at, 'ls-files', '-z', '-c', '-o', '--exclude-standard']
    let listing: string
    try {
      listing = (await runGit(args, 'ls-files', { cwd: at, env, timeoutMs: Math.max(1, look.until - began), signal: look.signal })).toString('utf8')
    } catch (err) {
      if (err instanceof GitStoppedError) throw err
      if (err instanceof GitTimeoutError) return giveUp()
      // For example a link to a repository that was removed. The same at every turn, or each one would count as a change.
      return `unreadable ${this.fileState(at)}`
    }
    const hash = createHash('sha1')
    let turn = performance.now()
    for (const name of listing.split('\0')) {
      if (!name) continue
      const now = performance.now()
      if (now >= look.until) return giveUp()
      if (now - turn > TURN_MS) {
        await new Promise((resolve) => setImmediate(resolve))
        if (look.signal.aborted) throw new GitStoppedError('looking for changes was stopped')
        turn = performance.now()
      }
      let st: Stats | undefined
      try {
        st = lstatSync(join(at, name))
      } catch {
        // gone, or in a folder that cannot be opened
      }
      // A repository inside this one, for example a submodule of a submodule.
      const inner = st?.isDirectory() && existsSync(join(at, name, '.git'))
      const state = inner ? await this.repositoryState(ctx, join(dir, name), look) : st ? stateOf(st) : 'gone'
      if (state === null) return giveUp()
      hash.update(`${name}\0${state}\0`)
    }
    return hash.digest('hex')
  }

  /** Resolves `work` only while the extra look has time left. The work itself may finish later; nobody waits for that. */
  private async within<T>(work: Promise<T>, until: number): Promise<T | null> {
    const left = until - performance.now()
    if (left <= 0) {
      // It has begun, so its error must not go unhandled.
      work.catch(() => undefined)
      return null
    }
    let timer: NodeJS.Timeout | undefined
    try {
      return await Promise.race([
        work,
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), left)
        })
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  /** Never opens the file: it can hold a secret. Written again with the same content, it still counts as changed. */
  private async ignoredState(ctx: Ctx, path: string, until: number): Promise<string | null> {
    const abs = join(ctx.root, path)
    let st: Stats | null
    try {
      st = await this.within(lstatAsync(abs), until)
    } catch (err) {
      return metadataError(err)
    }
    if (st === null) return null
    if (st.isFile()) return stateOf(st)
    if (!st.isSymbolicLink()) return `other:${st.mode}`
    let resolved: string
    try {
      const target = await this.within(realpathAsync(abs), until)
      if (target === null) return null
      resolved = target
    } catch (err) {
      const code = errCode(err)
      const targetState = code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : `unreadable:${code ?? 'error'}`
      return `${stateOf(st)}>${targetState}`
    }
    // A target in the project is recorded, or not, for itself. Counting it here too would blame the link for a rollback that can restore it.
    if (isInside(ctx.root, resolved)) return stateOf(st)
    let targetState: string
    try {
      const target = await this.within(statAsync(abs), until)
      if (target === null) return null
      targetState = stateOf(target)
    } catch (err) {
      const code = errCode(err)
      targetState = code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : `unreadable:${code ?? 'error'}`
    }
    return `${stateOf(st)}>${targetState}`
  }

  /**
   * The extra look at the few ignored files a person usually writes by hand. It is best effort in every part:
   * a failed or unfinished listing or metadata look returns no items, never a partial truth.
   */
  private async scanIgnored(ctx: Ctx, names?: string[], namesComplete = true): Promise<IgnoredScan> {
    const until = performance.now() + IGNORED_LOOK_MS
    try {
      if (!namesComplete) return { items: [], complete: false }
      let paths = names
      if (paths === undefined) {
        const timeoutMs = Math.max(1, Math.ceil(until - performance.now()))
        // Read-only and best effort, so it must not keep the store locked if it outlives the time it is given.
        const unlocked = { ...ctx, storeLock: undefined }
        const warnings = { start: 'warning: could not open directory', lines: [] as string[] }
        const work = this.git(unlocked, ['ls-files', '-z', '-o', '-i', '--exclude-standard', '--directory'], { timeoutMs, env: { LC_ALL: 'C' }, warnings }).then(
          (out) => (warnings.lines.length > 0 ? null : out.toString('utf8')),
          () => null
        )
        const listing = await this.within(work, until)
        if (typeof listing !== 'string') return { items: [], complete: false }
        paths = listing.split('\0').filter(Boolean)
      }
      const wanted: string[] = []
      for (const path of paths) if (keptByHandName(path)) wanted.push(path)
      if (wanted.length === 0) return { items: [], complete: true }
      if (wanted.length > IGNORED_SCAN_FILES) return { items: [], complete: false }
      const items: (LeftOut | undefined)[] = new Array(wanted.length)
      let next = 0
      let incomplete = false
      const worker = async (): Promise<void> => {
        while (next < wanted.length) {
          if (performance.now() >= until) {
            incomplete = true
            return
          }
          const index = next++
          const state = await this.ignoredState(ctx, wanted[index]!, until)
          if (state === null) {
            incomplete = true
            return
          }
          items[index] = { path: wanted[index]!, reason: IGNORED, kind: 'ignored', state }
        }
      }
      const workers: Promise<void>[] = []
      for (let i = 0; i < Math.min(IGNORED_SCAN_JOBS, wanted.length); i++) workers.push(worker())
      await Promise.all(workers)
      if (incomplete) return { items: [], complete: false }
      return { items: items.filter((item): item is LeftOut => item !== undefined), complete: true }
    } catch {
      return { items: [], complete: false }
    }
  }

  private fileState(abs: string): string {
    try {
      return stateOf(lstatSync(abs))
    } catch {
      return 'gone'
    }
  }

  /**
   * What the step's two snapshots left out, each named once. What changed in between comes first, and there what cannot be read.
   * An ignored file is only in here when both looks finished, it changed, and it is not among the `files` of the step.
   */
  private async leftOutBy(
    ctx: Ctx,
    before: LeftOut[],
    after: LeftOut[],
    files: StepFile[],
    ignoredUsable: boolean
  ): Promise<{ skipped: SkippedItem[]; changed: number }> {
    const use = (item: LeftOut): boolean => item.kind !== 'ignored' || ignoredUsable
    const beforeUsable = before.filter(use)
    const afterUsable = after.filter(use)
    const start = new Map(beforeUsable.map((s) => [s.path, s]))
    const recorded = new Set(files.map((f) => f.path))
    const items = new Map<string, SkippedItem>()
    const add = (item: LeftOut, was: Pick<LeftOut, 'state' | 'commit' | 'unseen'> | undefined): void => {
      const unseen = item.unseen || was?.unseen
      const stateChanged =
        item.kind === 'ignored' ? ignoredStateChanged(item.state, was?.state) : was !== undefined && !unseen && item.state !== was.state
      const changed = item.kind !== 'folder' && (!was || item.commit !== was.commit || stateChanged)
      items.set(item.path, { path: item.path, reason: item.reason, kind: item.kind, ...(changed ? { changed } : unseen ? { unseen } : {}) })
    }
    for (const item of afterUsable) add(item, start.get(item.path))
    const look = this.look()
    const seen = new Set(afterUsable.map((s) => s.path))
    for (const item of beforeUsable) {
      if (seen.has(item.path)) continue
      if (item.kind === 'repository') add(item, looked(await this.repositoryState(ctx, item.path, look)))
      else if (item.kind === 'ignored') add(item, { state: 'gone' })
      else add(item, { state: this.fileState(join(ctx.root, item.path)) })
    }
    for (const [path, item] of items) {
      if (item.kind === 'ignored' && (!item.changed || recorded.has(path))) items.delete(path)
    }
    const order: SkippedItem['kind'][] = ['unreadable', 'repository', 'size', 'folder', 'ignored']
    // Changed and unseen evidence of the older kinds stays in front; ignored names follow before entries that did not change.
    const rank = (s: SkippedItem): number =>
      s.kind === 'ignored' ? order.length + order.indexOf('ignored') : (s.changed ? 0 : s.unseen ? 1 : 2) * order.length + order.indexOf(s.kind)
    const skipped = [...items.values()].sort((a, b) => rank(a) - rank(b))
    return { skipped, changed: skipped.filter((s) => s.changed).length }
  }

  /**
   * What git could not or should not store leaves the index and the snapshot: files over the size limit, files that
   * cannot be read, repositories without a commit. Returns what was skipped, how many files are new or changed, and how
   * many the folder holds at the least: those that are new or changed, or those the index knows and git found unchanged.
   * `files` has the new or changed ones with their sizes.
   */
  private async skipOversize(ctx: Ctx, careful: boolean, stop?: AbortSignal): Promise<{ skipped: LeftOut[]; excludes: string[]; changed: number; atLeast: number; files: Map<string, number> }> {
    const known = indexEntries(join(ctx.shadowDir, 'index'))
    let there = 0
    const listing = await this.gitText(ctx, ['ls-files', '-z', '-m', '-o', '--exclude-standard'])
    const seen = new Set<string>()
    const big: LeftOut[] = []
    const unreadable: LeftOut[] = []
    const empty: { path: string; reason: string }[] = []
    const files = new Map<string, number>()
    let turn = performance.now()
    for (const p of listing.split('\0')) {
      if (!p || seen.has(p)) continue
      seen.add(p)
      if (performance.now() - turn > TURN_MS) {
        await new Promise((resolve) => setImmediate(resolve))
        turn = performance.now()
      }
      // The only folders git lists are repositories of their own.
      if (p.endsWith('/')) {
        if (!p.includes('\n') && (await this.isEmptyRepository(ctx, p))) {
          empty.push({ path: p, reason: 'a git repository without a commit' })
        } else there++
        continue
      }
      let st: Stats
      try {
        st = lstatSync(join(ctx.root, p))
      } catch {
        continue
      }
      there++
      // A path with a newline cannot be written into an ignore file, so it is snapshotted as usual.
      if (!st.isFile() || p.includes('\n')) continue
      if (st.size > this.maxFileBytes) big.push({ path: p, reason: this.tooLarge(), kind: 'size', state: stateOf(st) })
      else if (this.canRead(join(ctx.root, p), st, careful)) files.set(p, st.size)
      else unreadable.push({ path: p, reason: 'cannot be read', kind: 'unreadable', state: stateOf(st) })
    }
    const out = [...big, ...unreadable].map((s) => s.path)
    for (let i = 0; i < out.length; i += LS_TREE_CHUNK) {
      await this.git(ctx, ['rm', '-q', '-f', '--cached', '--ignore-unmatch', '--', ...out.slice(i, i + LS_TREE_CHUNK)])
    }
    return {
      skipped: [...big, ...unreadable, ...(await this.lookInto(ctx, empty, stop))],
      excludes: [...out, ...empty.map((s) => s.path)].map(excludePattern),
      changed: seen.size - out.length - empty.length,
      atLeast: Math.max(there - out.length, known - seen.size),
      files
    }
  }

  /** Keep the same index from ls-files through rm, add, write-tree and the opening list of ignored files. */
  private async writeFolder<T>(
    ctx: Ctx,
    stop: AbortSignal | undefined,
    finish: (locked: Ctx, folder: Tree & { skipped: LeftOut[] }) => Promise<T>
  ): Promise<T> {
    const lock = join(ctx.shadowDir, 'index.lock')
    let fd: number | undefined
    let marked = false
    try {
      fd = await this.lockStore(ctx, this.stopSignal(stop))
      const ours = fd !== undefined && wasCutOff(fd)
      // An interrupted first snapshot can also leave git init or git config unfinished.
      for (const file of [lock, ...locksOf('init', ctx.gitDir, '')]) await this.clearStaleLock(file, ours)
      // The mark of a snapshot that was cut off stays until its lock is gone.
      if (existsSync(lock)) {
        // A lock that is not a minute old yet goes once it is, when nobody has it open: say when trying again helps.
        const st = lstatSync(lock, { throwIfNoEntry: false })
        const young = st !== undefined && Math.abs(Date.now() - st.mtimeMs) < LEFT_BEHIND_MS
        throw new CheckpointError(
          young
            ? `the lock file ${lock} is there and less than a minute old, so another program may be using this store. Try again in a minute`
            : `the lock file ${lock} is there, so another program may be using this store`
        )
      }
      if (fd !== undefined) marked = this.mark(fd, '1')
      const locked = { ...ctx, storeLock: fd }
      const folder = await this.writeFolderNow(locked, stop)
      this.late.delete(ctx.shadowDir)
      const done = await finish(locked, folder)
      // Last, since the limit of the prompt can pass while `finish` runs, and `markUnprotected` sets this again.
      this.tooBig.delete(ctx.shadowDir)
      return done
    } catch (err) {
      // A folder that was recorded in time before is late once because the computer is busy: the next prompt tries again.
      const busy = err instanceof GitTimeoutError && !this.late.has(ctx.shadowDir) && existsSync(join(ctx.shadowDir, 'index'))
      if (busy) this.late.add(ctx.shadowDir)
      if (err instanceof GitTimeoutError && !busy) this.tooBig.set(ctx.shadowDir, performance.now() + TOO_BIG_RETRY_MS)
      else this.tooBig.delete(ctx.shadowDir)
      throw err
    } finally {
      if (fd !== undefined) {
        if (marked) this.mark(fd, '0')
        closeSync(fd)
      }
    }
  }

  /** Without the mark (a full disk) a lock that a crash leaves has to be a minute old, no more than that. */
  private mark(fd: number, value: '0' | '1'): boolean {
    try {
      return writeSync(fd, value, 0) === 1
    } catch (err) {
      this.log('Could not mark the state of the checkpoint folder', err)
      return false
    }
  }

  private async writeFolderNow(ctx: Ctx, stop?: AbortSignal): Promise<Tree & { skipped: LeftOut[] }> {
    const careful = this.careful.has(ctx.shadowDir)
    try {
      return await this.tryFolder(ctx, careful, stop)
    } catch (err) {
      if (careful || err instanceof GitTimeoutError || err instanceof GitStoppedError || !/permission denied|not permitted/i.test(errText(err))) throw err
      this.careful.add(ctx.shadowDir)
      return await this.tryFolder(ctx, true, stop)
    }
  }

  private async tryFolder(ctx: Ctx, careful: boolean, stop?: AbortSignal): Promise<Tree & { skipped: LeftOut[] }> {
    await this.ensureInit(ctx)
    const source = await this.sourceFolders(ctx)
    this.writeExclude(ctx, source.folders)
    await this.sweepPacks(ctx)
    this.sweepScratch(ctx)
    const { skipped, excludes, changed, atLeast, files } = await this.skipOversize(ctx, careful, stop)
    for (const name of SKIP_FOLDERS) {
      if (source.folders.has(`${name}/`)) continue
      try {
        if (lstatSync(join(ctx.root, name)).isDirectory()) skipped.push({ path: `${name}/`, reason: 'dependency or build folder, not checkpointed', kind: 'folder' })
      } catch {
        // not there
      }
    }
    const many = changed >= PACK_FROM_FILES
    // A second earlier, since a file system can be behind the clock.
    const since = new Date(Date.now() - 1000)
    const stored = await this.storeAhead(ctx, files, since, stop)
    // Also when hardly anything is left to store: this way git reads a file piece by piece. Otherwise it maps one of more than
    // 32 KB into memory, and a program that cuts the file short at that moment ends git with a signal.
    const cfg = many || stored ? [...PACK_CFG] : []
    const rules = excludes.length > 0 ? this.scratch(ctx, 'exclude') : null
    try {
      if (rules) {
        // This takes the place of the user's own ignore file for all projects, so what that says comes along.
        writeFileSync(rules, `${userIgnores(ctx.env)}\n${excludes.join('\n')}\n`, 'utf8')
        cfg.push('-c', `core.excludesFile=${rules}`)
      }
      await this.addAll(ctx, cfg, skipped, stop)
    } finally {
      if (rules) rmSync(rules, { force: true })
    }
    if (stored) this.markTouched(ctx, since)
    await this.addSource(ctx, source, careful, skipped)
    // Side by side, since a prompt waits for both. Neither is left running when the other fails.
    const [tree, inner] = await Promise.allSettled([
      many ? this.writeManyTrees(ctx) : this.writeTree(ctx, join(ctx.shadowDir, 'index'), []),
      this.innerRepositories(ctx, stop)
    ])
    if (tree.status === 'rejected') throw tree.reason
    if (inner.status === 'rejected') throw inner.reason
    const done = tree.value
    skipped.push(...inner.value)
    // Rolling back to a snapshot that lost its files would delete them from the project. A file or two can go while
    // this runs, so only a tree that holds less than half of what is there counts as damaged.
    if (done.files * 2 < atLeast) {
      throw new Error(`the snapshot holds only ${done.files} of at least ${atLeast} files. Is another Regatta open in this folder?`)
    }
    return { ...done, skipped }
  }

  /** Records the folder as it is now: a parentless commit kept alive by `ref`. */
  private snapshot(
    ctx: Ctx,
    label: string,
    ref: string,
    opening?: Registration,
    noticeIgnored = false,
    filesRead?: () => void
  ): Promise<{ sha: string; files: number; skipped: LeftOut[]; ignoredComplete?: boolean }> {
    return this.writeFolder(ctx, undefined, async (locked, { tree, files, skipped }) => {
      filesRead?.()
      const sha = (await this.gitText(locked, ['commit-tree', tree, '-m', label])).trim()
      if (!HEX.test(sha)) throw new Error('git did not return a commit id')
      await this.git(locked, ['update-ref', ref, sha])
      rmSync(join(ctx.shadowDir, UNUSED_MARK), { force: true })
      let ignored: string[] | undefined
      let namesComplete = true
      if (opening) {
        // Use the same index for ignored names, so rollback never deletes a file that was already there.
        const warnings = { start: 'warning: could not open directory', lines: [] as string[] }
        const listing = (
          await this.git(locked, ['ls-files', '-z', '-o', '-i', '--exclude-standard', '--directory'], { env: { LC_ALL: 'C' }, warnings })
        ).toString('utf8')
        ignored = listing.split('\0').filter(Boolean)
        namesComplete = warnings.lines.length === 0
        opening.unrecorded = new Set(ignored)
        for (const item of skipped) opening.unrecorded.add(item.path)
      }
      // At the end this begins with a listing of its own. Both parts together have a short fixed budget.
      const looking = noticeIgnored ? this.scanIgnored(locked, ignored, namesComplete) : null
      if (opening && ignored) {
        // A folder of several repositories often ignores each of them. Work in one counts all the same.
        const own = ignored.filter((path) => path.endsWith('/') && existsSync(join(ctx.root, path, '.git')))
        skipped.push(...(await this.lookInto(ctx, own.map((path) => ({ path })))))
      }
      let ignoredComplete: boolean | undefined
      if (looking) {
        const scan = await looking.catch(() => ({ items: [], complete: false }))
        ignoredComplete = scan.complete
        for (const item of scan.items) skipped.push(item)
      }
      return { sha, files, skipped, ...(ignoredComplete !== undefined ? { ignoredComplete } : {}) }
    })
  }

  private readGarbage(shadowDir: string): number {
    try {
      return parseInt(readFileSync(join(shadowDir, 'garbage.txt'), 'utf8'), 10) || 0
    } catch {
      return 0
    }
  }

  /** Counts snapshots that became unreachable (persisted) and runs `git gc` once enough piled up. */
  private async addGarbage(ctx: Ctx, count: number): Promise<void> {
    if (count <= 0) return
    let total = this.readGarbage(ctx.shadowDir) + count
    if (total >= this.gcAfterDrops) {
      try {
        // What another window has just written is not in use by any ref yet, so nothing from the last hour goes.
        await this.git(ctx, ['gc', '--prune=1.hour.ago', '-q'])
        total = 0
      } catch (err) {
        this.log('Checkpoint cleanup (git gc) failed', err)
      }
    }
    try {
      writeFileSync(join(ctx.shadowDir, 'garbage.txt'), String(total), 'utf8')
    } catch {
      // the count is only a hint
    }
  }

  /** Deletes every ref of the given steps (start, end and all safety copies). */
  private async dropRefs(ctx: Ctx, ids: string[]): Promise<void> {
    if (ids.length === 0) return
    try {
      const listing = await this.gitText(ctx, ['for-each-ref', '--format=%(refname)', 'refs/regatta/s/'])
      const wanted = new Set(ids)
      const lines = listing
        .split('\n')
        .filter((ref) => wanted.has(ref.split('/')[3] ?? ''))
        .map((ref) => `delete ${ref}\n`)
        .join('')
      if (lines) await this.git(ctx, ['update-ref', '--stdin'], { input: lines })
    } catch (err) {
      this.log('Could not release old checkpoint snapshots', err)
      return
    }
    await this.addGarbage(ctx, ids.length)
  }

  // ---- history on disk ----

  private validateStep(raw: unknown, shadowDir: string, cwdFallback: string): { step: StoredStep } | { reason: string } {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { reason: 'not an object' }
    const r = raw as Record<string, unknown>
    if (typeof r['id'] !== 'string' || !STEP_ID.test(r['id'])) return { reason: 'bad id' }
    if (typeof r['sessionId'] !== 'string' || !r['sessionId']) return { reason: 'bad session id' }
    if (typeof r['agent'] !== 'string') return { reason: 'bad agent' }
    if (typeof r['label'] !== 'string') return { reason: 'bad label' }
    if (typeof r['startedAt'] !== 'number' || !Number.isFinite(r['startedAt'])) return { reason: 'bad start time' }
    if (typeof r['endedAt'] !== 'number' || !Number.isFinite(r['endedAt'])) return { reason: 'bad end time' }
    const failed = typeof r['failed'] === 'string' ? r['failed'] : undefined
    const unprotected = typeof r['unprotected'] === 'string' ? r['unprotected'] : undefined
    for (const key of ['start', 'end'] as const) {
      const value = r[key]
      if (typeof value !== 'string') return { reason: `bad ${key} snapshot` }
      if (value !== '' ? !HEX.test(value) : failed === undefined && unprotected === undefined) return { reason: `bad ${key} snapshot` }
    }
    if (!Array.isArray(r['files'])) return { reason: 'bad file list' }
    const files: StepFile[] = []
    for (const f of r['files']) {
      if (typeof f !== 'object' || f === null) return { reason: 'bad file entry' }
      const e = f as Record<string, unknown>
      if (!isSafeRelativePath(e['path'])) return { reason: `unsafe path ${JSON.stringify(e['path'])}` }
      const added = typeof e['added'] === 'number' && Number.isFinite(e['added']) ? Math.max(0, Math.floor(e['added'])) : 0
      const removed = typeof e['removed'] === 'number' && Number.isFinite(e['removed']) ? Math.max(0, Math.floor(e['removed'])) : 0
      files.push({ path: e['path'], added, removed })
    }
    const cwd = typeof r['cwd'] === 'string' && r['cwd'] ? r['cwd'] : cwdFallback
    if (!cwd || !isAbsolute(cwd)) return { reason: 'bad folder' }
    let rewoundPaths: string[] | undefined
    if (Array.isArray(r['rewoundPaths'])) {
      rewoundPaths = []
      for (const p of r['rewoundPaths']) if (isSafeRelativePath(p)) rewoundPaths.push(p)
    }
    const existedPaths = Array.isArray(r['existedPaths']) ? r['existedPaths'].filter(isSafeRelativePath) : []
    const skipped: SkippedItem[] = []
    if (Array.isArray(r['skipped'])) {
      for (const s of r['skipped'].slice(0, MAX_SKIPPED_RECORDED)) {
        if (typeof s === 'object' && s !== null && typeof (s as SkippedItem).path === 'string' && typeof (s as SkippedItem).reason === 'string') {
          const { path, reason, kind, changed, unseen } = s as SkippedItem
          const known = changed === true ? { changed } : unseen === true ? { unseen } : {}
          skipped.push({ path, reason, ...(SKIPPED_KINDS.includes(kind) ? { kind } : {}), ...known })
        }
      }
    }
    const step: StoredStep = {
      id: r['id'],
      sessionId: r['sessionId'],
      agent: r['agent'] as AgentKind,
      label: r['label'],
      startedAt: r['startedAt'],
      endedAt: r['endedAt'],
      start: r['start'] as string,
      end: r['end'] as string,
      files,
      rolledBack: r['rolledBack'] === true,
      cwd,
      shadowDir
    }
    if (rewoundPaths) step.rewoundPaths = rewoundPaths
    if (Array.isArray(r['restoredPaths'])) step.restoredPaths = r['restoredPaths'].filter(isSafeRelativePath)
    if (isOrder(r['order'])) step.order = r['order']
    if (r['unsure'] === true) step.unsure = true
    if (Number.isFinite(r['rolledBackAt'])) step.rolledBackAt = r['rolledBackAt'] as number
    if (isOrder(r['rolledBackOrder'])) step.rolledBackOrder = r['rolledBackOrder']
    if (Array.isArray(r['laterPaths'])) step.laterPaths = r['laterPaths'].filter(isSafeRelativePath)
    if (existedPaths.length > 0) step.existedPaths = existedPaths
    if (r['shared'] === true || r['unsettled'] === true) step.shared = true
    if (r['partial'] === true) step.partial = true
    if (r['partialDirection'] === 'rollback' || r['partialDirection'] === 'redo') step.partialDirection = r['partialDirection']
    if (failed !== undefined) step.failed = failed
    if (unprotected !== undefined) step.unprotected = unprotected
    if (typeof r['rootId'] === 'string' && /^\d+:\d+$/.test(r['rootId'])) step.rootId = r['rootId']
    if (typeof r['rootMade'] === 'number' && r['rootMade'] > 0) step.rootMade = r['rootMade']
    if (typeof r['blockedReason'] === 'string') step.blockedReason = r['blockedReason']
    else if (step.shared) step.blockedReason = SHARED_REASON
    if (skipped.length > 0) step.skipped = skipped
    if (Number.isSafeInteger(r['skippedChanged']) && (r['skippedChanged'] as number) > 0) step.skippedChanged = r['skippedChanged'] as number
    if (r['noticeOnly'] === true) step.noticeOnly = true
    if (Array.isArray(r['leftOutPaths'])) step.leftOutPaths = r['leftOutPaths'].filter(isSafeRelativePath)
    if (Array.isArray(r['innerRepositories'])) {
      const inner = r['innerRepositories'].filter(isSafeRelativePath).slice(0, 20)
      if (inner.length > 0) step.innerRepositories = inner
    }
    return { step }
  }

  /** Reads a history file: the parsed array, null if the file is absent, or an Error if it is damaged. Throws when it cannot be read now. */
  private readHistory(file: string): unknown[] | null | Error {
    let text: string
    try {
      text = readFileSync(file, 'utf8')
    } catch (err) {
      if (errCode(err) === 'ENOENT' || errCode(err) === 'ENOTDIR') return null
      if (errCode(err) === 'EISDIR') return new Error('it is a folder')
      throw err
    }
    try {
      const parsed: unknown = JSON.parse(text)
      return Array.isArray(parsed) ? parsed : new Error('the file is not a list')
    } catch (err) {
      return err instanceof Error ? err : new Error(String(err))
    }
  }

  /** The records in a list on disk, or in its backup when it is missing or damaged. Throws when they cannot be read now. */
  private readList(stepsFile: string): unknown[] {
    const items = this.readHistory(stepsFile)
    if (Array.isArray(items)) return items
    if (items) this.log(`Checkpoint history ${stepsFile} is unreadable (${items.message}); looking for a backup`)
    const backup = this.readHistory(`${stepsFile}.bak`)
    if (items) {
      try {
        renameSync(stepsFile, `${stepsFile}.corrupt-${Date.now()}`)
      } catch {
        // keep going with the backup
      }
    }
    if (Array.isArray(backup)) {
      this.log(`Recovered ${backup.length} checkpoint steps from the backup of ${stepsFile}`)
      return backup
    }
    if (items && backup) this.log(`The backup of ${stepsFile} is unreadable too (${backup.message}); that history is lost`)
    return []
  }

  /** Notes why something in the storage cannot be read, and logs it once. */
  private cannotRead(path: string, err: unknown): void {
    const why = `Could not read the checkpoint ${path === this.getBaseDir() ? 'storage' : 'history in'} ${path} (${errText(err)})`
    if (this.unread.get(path) !== why) this.log(why)
    this.unread.set(path, why)
  }

  /**
   * Reads every list in the storage that this run has not read or written yet. It looks each time, because a disk can be
   * connected later, come back, or be another one.
   */
  private ensureLoaded(): void {
    const given = this.getBaseDir()
    try {
      // By the same name as in `realBase`: a store under two names would lose what was saved before at the next step.
      const base = onDisk(given)
      const folders = readdirSync(base, { withFileTypes: true }).filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      this.stores = new Set(folders.map((entry) => this.storeAt(join(base, entry.name))))
    } catch (err) {
      // Not there: a first start, or the storage is away, which `realBase` tells apart when something needs it.
      if (errCode(err) !== 'ENOENT') this.cannotRead(given, err)
      return
    }
    this.hadStorage = true
    for (const path of this.unread.keys()) if (!this.stores.has(path)) this.unread.delete(path)
    for (const shadowDir of this.stores) {
      if (this.retryRecovery.has(shadowDir)) this.saveSteps(shadowDir)
      else this.readStore(shadowDir)
    }
  }

  /** Reads the list of one store if this run does not know what is there. False when it cannot be read: then nothing may replace it. */
  private readStore(shadowDir: string): boolean {
    const stepsFile = join(shadowDir, 'steps.json')
    const first = !this.read.has(shadowDir)
    let items: unknown[]
    try {
      const mark = markOf(stepsFile)
      if (first ? !existsSync(shadowDir) : this.read.get(shadowDir) === mark) return true
      items = this.readList(stepsFile)
      // A damaged one was moved aside.
      this.read.set(shadowDir, existsSync(stepsFile) ? mark : null)
      this.unread.delete(shadowDir)
    } catch (err) {
      this.cannotRead(shadowDir, err)
      return false
    }
    let cwdFromTxt = ''
    try {
      cwdFromTxt = readFileSync(join(shadowDir, 'cwd.txt'), 'utf8').trim()
    } catch {
      // no folder recorded
    }
    const unnumbered: StoredStep[] = []
    for (const item of items) {
      const checked = this.validateStep(item, shadowDir, cwdFromTxt)
      if ('reason' in checked) {
        this.log(`Left out an invalid checkpoint record in ${stepsFile} (${checked.reason})`)
        continue
      }
      if (this.dropped.get(checked.step.id) === shadowDir) continue
      // What this run knows about a step is newer. Only when its store is gone from the storage, this copy takes its place.
      const known = this.allSteps.get(checked.step.id)
      if (!known) {
        this.allSteps.set(checked.step.id, checked.step)
        if (checked.step.order === undefined) unnumbered.push(checked.step)
      } else if (known.shadowDir !== shadowDir && !this.stores.has(known.shadowDir)) this.allSteps.set(known.id, { ...known, shadowDir })
    }
    // Versions up to 0.1.7 save the newest first and no numbers. Beside steps that have one, theirs were added since.
    if ([...this.allSteps.values()].some((s) => s.shadowDir === shadowDir && s.order !== undefined)) {
      for (const step of unnumbered.reverse()) {
        step.order = this.nextOrder()
        // Right after the start nobody can have added it: its number was damaged.
        if (first) step.unsure = true
      }
    } else {
      unnumbered.forEach((step, i) => {
        step.order = -i
        if (isBackwards(step)) step.unsure = true
        for (const older of unnumbered.slice(i + 1)) {
          if (older.endedAt > step.startedAt && !ranAtOnce(older, step)) older.unsure = step.unsure = true
        }
      })
    }
    if (first && !this.ownJournals.has(shadowDir)) this.reconcileJournal(shadowDir)
    if (first) this.listCutOff(shadowDir)
    return true
  }

  /** One number for all stores, higher than any that was given or is meant by a roll back. */
  private nextOrder(): number {
    let next = 1
    for (const step of this.allSteps.values()) next = Math.max(next, (step.order ?? 0) + 1, step.rolledBackOrder ?? 0)
    return next
  }

  /**
   * Adds what this run knows about the steps of a store to the list on disk. Whatever else is in that list stays, also a
   * record this run keeps under another store or cannot read: only a step it dropped is taken out.
   */
  private saveSteps(store: string): boolean {
    this.settleNames()
    const shadowDir = this.storeAt(store)
    // Never replaces a list this run has not read, whatever the reason.
    if (!this.readStore(shadowDir)) return false
    const stepsFile = join(shadowDir, 'steps.json')
    const tmp = `${stepsFile}.${process.pid}.tmp`
    try {
      this.makeStore(shadowDir)
      const list = new Map<unknown, Partial<StoredStep> | null>()
      for (const item of this.readList(stepsFile) as (Partial<StoredStep> | null)[]) {
        if (!item?.id || this.dropped.get(item.id) !== shadowDir) list.set(item?.id ?? item, item)
      }
      for (const step of this.allSteps.values()) {
        if (step.shadowDir !== shadowDir) continue
        step.order ??= this.nextOrder()
        list.set(step.id, step)
      }
      const endedAt = (item: Partial<StoredStep> | null): number => Number(item?.endedAt) || 0
      const sorted = [...list.values()].sort((a, b) => endedAt(b) - endedAt(a))
      const fd = openSync(tmp, 'w')
      try {
        writeSync(fd, JSON.stringify(sorted, null, 2))
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      // Keep the last good file as a backup, but never replace a good backup with a damaged file.
      if (existsSync(stepsFile) && !(this.readHistory(stepsFile) instanceof Error)) {
        try {
          const backup = `${stepsFile}.bak.${process.pid}.tmp`
          copyFileSync(stepsFile, backup)
          fsyncFile(backup)
          renameSync(backup, `${stepsFile}.bak`)
        } catch (err) {
          this.log(`Could not back up ${stepsFile}`, err)
        }
      }
      const mark = markOf(tmp)
      renameSync(tmp, stepsFile)
      this.read.set(shadowDir, mark)
      this.retryRecovery.delete(shadowDir)
      for (const [id, from] of this.dropped) if (from === shadowDir) this.dropped.delete(id)
      if (this.finishedOps.delete(shadowDir)) this.clearJournal(shadowDir)
      for (const step of this.allSteps.values()) {
        if (step.shadowDir !== shadowDir || !this.unsaved.delete(step.id)) continue
        if (this.noted.delete(step.id)) this.dropNote(this.openNote(shadowDir, step.id))
        this.deps.emitChanged(step.sessionId)
      }
      fsyncDir(shadowDir)
      return true
    } catch (err) {
      this.log(`Could not save the checkpoint history (${stepsFile})`, err)
      try {
        rmSync(tmp, { force: true })
      } catch {
        // nothing more to do
      }
      return false
    }
  }

  private drop(step: StoredStep): void {
    this.allSteps.delete(step.id)
    this.dropped.set(step.id, step.shadowDir)
  }

  /** Drops the oldest steps beyond the limit from memory and releases their snapshots. Ignored-only notes have their own. */
  private async trim(ctx: Ctx): Promise<void> {
    const mine = [...this.allSteps.values()].filter((s) => s.shadowDir === ctx.shadowDir)
    mine.sort(newestFirst)
    const steps = mine.filter((s) => s.noticeOnly !== true)
    const gone = steps.slice(this.maxSteps)
    // Failed and unprotected records carry no snapshots worth keeping, so only the newest few stay.
    const broken = steps.slice(0, this.maxSteps).filter((s) => s.failed !== undefined || s.unprotected !== undefined)
    gone.push(...broken.slice(this.maxFailedRecords))
    gone.push(...mine.filter((s) => s.noticeOnly === true).slice(this.maxIgnoredOnlyRecords))
    if (gone.length === 0) return
    for (const s of gone) this.drop(s)
    await this.dropRefs(ctx, gone.map((s) => s.id))
  }

  // ---- step lifecycle ----

  private sessionOp<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
    const prev = this.sessionChains.get(sessionId) ?? Promise.resolve()
    const run = prev.then(task, task)
    const tail = run.then(
      () => {},
      () => {}
    )
    this.sessionChains.set(sessionId, tail)
    void tail.then(() => {
      if (this.sessionChains.get(sessionId) === tail) this.sessionChains.delete(sessionId)
    })
    return run
  }

  /** Synchronous: registers a step before any await so overlapping steps always see each other. Never throws. */
  private register(sessionId: string, agent: AgentKind, cwd: string, label: string, maybe: boolean): Registration {
    let made: number | undefined
    const make = (root: string, shadowDir: string, rootId: string, refusal?: CheckpointError): Registration => ({
      id: randomUUID(),
      sessionId,
      agent,
      root,
      label,
      start: null,
      startedAt: Date.now(),
      shadowDir,
      shared: false,
      skipped: [],
      rootId,
      ...(made ? { rootMade: made } : {}),
      unprotected: refusal ? refusal.message : null,
      refusal,
      maybe,
      met: new Set()
    })
    // The folder is still registered when it can be identified, so restores that could touch what the
    // unprotected agent changes stay blocked until its step ends.
    const track = (reg: Registration): Registration => {
      if (!reg.root) return reg
      for (const other of this.regs) {
        if (other.sessionId === sessionId || !related(other.root, reg.root)) continue
        // Its agent is done, and only its last snapshot is still to come.
        if (other.over && !other.maybe && separateRepositories(other.root, reg.root)) {
          ;(other.followed ??= new Set()).add(reg)
          ;(reg.followedBy ??= new Set()).add(other)
        } else this.overlap(other, reg)
      }
      this.regs.add(reg)
      return reg
    }
    let root: string
    try {
      root = onDisk(resolve(cwd))
    } catch (err) {
      return track(make('', '', '', new CheckpointError(`Checkpoints are off: the folder ${resolve(cwd)} cannot be read (${errText(err)})`)))
    }
    let base: string
    try {
      base = this.realBase()
    } catch (err) {
      return track(make(root, '', '', err instanceof CheckpointError ? err : new CheckpointError(errText(err))))
    }
    if (isInside(root, base)) {
      return track(
        make(
          root,
          '',
          '',
          new CheckpointError(
            `Checkpoints are off for ${root}: it contains Regatta's checkpoint storage (${base}). Run the agent in a folder that does not contain it.`
          )
        )
      )
    }
    if (isInside(base, root)) {
      return track(make(root, '', '', new CheckpointError(`Checkpoints are off for ${root}: it is inside Regatta's checkpoint storage (${base}).`)))
    }
    let rootId: string
    try {
      rootId = rootIdOf(root)
      // 0 where the disk does not keep that time.
      made = statSync(root).birthtimeMs
    } catch (err) {
      return track(make(root, '', '', new CheckpointError(`Checkpoints are off: the folder ${root} cannot be read (${errText(err)})`)))
    }
    const shadowDir = this.shadowDirFor(base, root)
    if (this.isTooBig(root, shadowDir, base)) return track(make(root, '', '', new CheckpointError(TOO_BIG_REASON)))
    return track(make(root, shadowDir, rootId))
  }

  /**
   * Two steps ran in related folders at the same time. Once both are known to be steps, nobody can tell whose changes are whose.
   * With a repository of its own between them that is so for the inner one only: the agent of the outer folder can write in
   * there too, but the step of the outer folder has none of those files.
   */
  private overlap(a: Registration, b: Registration): void {
    if (a.maybe || b.maybe) {
      for (const [reg, other] of [[a, b], [b, a]] as const) {
        const between = repositoryBetween(reg.root, other.root)
        if (between) this.setApart(reg, between, other)
      }
      a.met.add(b)
      b.met.add(a)
      return
    }
    for (const [reg, other] of [[a, b], [b, a]] as const) {
      // One that ended while the other was not known to be a step yet.
      const step = this.allSteps.get(reg.id)
      // All of it and not only the folder of the other agent, which can write beside that folder as well.
      const between = repositoryBetween(reg.root, other.root)
      if (between) {
        this.setApart(reg, between, other)
        if (!step || !this.holdsApart(reg, step.files)) {
          if (step?.unsettled && reg.met.size === 0) {
            delete step.unsettled
            if (!this.saveSteps(step.shadowDir)) this.unsaved.add(step.id)
          }
          continue
        }
      }
      reg.shared = true
      if (!step || step.shared) continue
      delete step.unsettled
      step.shared = true
      step.blockedReason ??= SHARED_REASON
      if (!this.saveSteps(step.shadowDir)) this.unsaved.add(step.id)
      this.deps.emitChanged(step.sessionId)
    }
  }

  private setApart(reg: Registration, root: string, other: Registration): void {
    reg.apart ??= new Map()
    if (!reg.apart.has(root)) reg.apart.set(root, { id: repositoryAt(root), keys: new Set() })
    // Until a real turn overlaps, remember which keys alone account for the warning.
    const entry = reg.apart.get(root)!
    if (other.unanswered) return
    if (other.maybe) entry.keys?.add(other.id)
    else delete entry.keys
  }

  /** Takes back the part of an inner-work notice one unanswered key caused, including in a step already saved. */
  private clearApartKey(other: Registration, id: string): void {
    let removed = false
    for (const entry of other.apart?.values() ?? []) removed = entry.keys?.delete(id) === true || removed
    if (!removed) return
    const step = this.allSteps.get(other.id)
    if (!step) return
    const names = this.apartFolderNames(other)
    if (names.length > 0) step.innerRepositories = names
    else delete step.innerRepositories
    if (!this.saveSteps(step.shadowDir)) this.unsaved.add(step.id)
    this.deps.emitChanged(step.sessionId)
  }

  /** Whether a repository another agent worked in was moved or taken apart meanwhile. Its files can be anywhere in the folder now. */
  private lostApart(reg: Registration): boolean {
    return [...(reg.apart ?? [])].some(([root, { id }]) => id === null || repositoryAt(root) !== id)
  }

  /** Whether a step has files of a repository inside its folder after all, in which another agent worked meanwhile. */
  private holdsApart(reg: Registration, files: StepFile[]): boolean {
    return [...(reg.apart?.keys() ?? [])].some((root) => files.some((f) => nameIn(root, reg.root, f.path) !== null))
  }

  /** It is known now whether this was a step. If so, it shared its folder all along. */
  private settle(reg: Registration, answered: boolean): void {
    if (!reg.maybe) return
    reg.maybe = false
    if (!answered && reg.unanswered) {
      for (const other of reg.followedBy ?? []) {
        other.followed?.delete(reg)
        this.clearApartKey(other, reg.id)
      }
      reg.followedBy?.clear()
    }
    const met = [...reg.met]
    reg.met.clear()
    for (const other of met) {
      other.met.delete(reg)
      const step = this.allSteps.get(other.id)
      if (!answered && reg.unanswered) {
        // Remove only the notice. The original repository identity still guards the rollback.
        this.clearApartKey(other, reg.id)
        if (step?.unsettled) {
          const names = this.apartFolderNames(other)
          if (names.length > 0) step.innerRepositories = names
          else delete step.innerRepositories
        }
      }
      if (answered) this.overlap(reg, other)
      else if (step?.unsettled && other.met.size === 0) {
        delete step.unsettled
        if (!this.saveSteps(step.shadowDir)) this.unsaved.add(step.id)
      }
    }
  }

  /**
   * Whether the last snapshot of this folder took too long, so the next prompt must not wait for one. When it is time,
   * another try starts in the background; once one gets through, the folder is recorded again before every turn.
   */
  private isTooBig(root: string, shadowDir: string, base: string): boolean {
    const retryAt = this.tooBig.get(shadowDir)
    if (retryAt === undefined) return false
    if (performance.now() >= retryAt) {
      this.tooBig.set(shadowDir, Infinity)
      this.queueFor(shadowDir)
        .enqueue(() => this.writeFolder(this.ctxFor(root, shadowDir, base), undefined, async () => {}))
        .catch((err) => this.log(`Could not record ${root} in the background`, err))
    }
    return true
  }

  /** The note that a step is open. Found at the next start, it tells of a turn that Regatta did not see the end of. */
  private openNote(shadowDir: string, id: string): string {
    return join(shadowDir, `open-${id}.json`)
  }

  private dropNote(file: string): void {
    try {
      rmSync(file, { force: true })
    } catch (err) {
      this.log(`Could not remove ${file}`, err)
    }
  }

  private noteOpen(reg: Registration): void {
    const { id, sessionId, agent, label, startedAt, start, root, rootId, rootMade } = reg
    const owner = ownStart ??= processStart(process.pid)
    try {
      writeShared(this.openNote(reg.shadowDir, id), JSON.stringify({ pid: process.pid, owner, id, sessionId, agent, label, startedAt, start, cwd: root, rootId, rootMade }))
      this.noted.add(id)
    } catch (err) {
      this.log(`Could not note that a step is open in ${reg.shadowDir}`, err)
    }
  }

  /** A snapshot after a crash could include the person's own work. Keep a warning instead. */
  private listCutOff(shadowDir: string): void {
    let found: string[]
    try {
      found = readdirSync(shadowDir).filter((name) => /^open-.+\.json$/.test(name) && !this.noted.has(name.slice(5, -5)))
    } catch (err) {
      this.log(`Could not look for open steps in ${shadowDir}`, err)
      return
    }
    const cutOff: StoredStep[] = []
    for (const name of found) {
      const file = join(shadowDir, name)
      try {
        const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<OpenStep> & { pid?: number; owner?: string }
        const { pid, owner } = raw
        const text = 'Regatta ended before this turn was saved'
        const failed = `Checkpoint end failed: ${text}`
        const checked = this.validateStep({ ...raw, end: '', files: [], endedAt: raw.startedAt, failed, blockedReason: brokenReason(text) }, shadowDir, '')
        if ('reason' in checked || !checked.step.start || !checked.step.rootId ||
            (raw.rootMade !== undefined && !checked.step.rootMade) || file !== this.openNote(shadowDir, checked.step.id) ||
            (pid !== undefined && (!Number.isSafeInteger(pid) || pid <= 0)) ||
            (owner !== undefined && (!pid || typeof owner !== 'string' || !owner.trim()))) {
          this.log(`Left an invalid open step in ${file}`)
          continue
        }
        if (pid && pid !== process.pid && isRunning(pid)) {
          const current = owner && processStart(pid)
          if (!current || current === owner) continue
        }
        const known = this.allSteps.get(checked.step.id)
        if (!known) cutOff.push(checked.step)
        else if (known.shadowDir === shadowDir && !this.unsaved.has(known.id)) this.dropNote(file)
      } catch (err) {
        this.log(`Could not read ${file}`, err)
      }
    }
    if (!cutOff.length) return
    for (const step of cutOff.sort((x, y) => x.startedAt - y.startedAt)) {
      this.allSteps.set(step.id, { ...step, order: this.nextOrder() })
      this.noted.add(step.id)
      this.unsaved.add(step.id)
    }
    if (!this.saveSteps(shadowDir)) this.retryRecovery.add(shadowDir)
  }

  /** Records a step that can never be restored, so the panel can say why. Replaces any earlier record with the same id. */
  private recordBroken(
    open: Registration,
    kind: 'failed' | 'unprotected',
    text: string,
    leftOut: Pick<StoredStep, 'skipped' | 'skippedChanged'> = {},
    noticeOnly = false
  ): void {
    this.ensureLoaded()
    const step: StoredStep = {
      id: open.id,
      sessionId: open.sessionId,
      agent: open.agent,
      label: open.label,
      startedAt: open.startedAt,
      endedAt: Date.now(),
      start: open.start ?? '',
      end: '',
      files: [],
      rolledBack: false,
      cwd: open.root,
      shadowDir: open.shadowDir,
      rootId: open.rootId,
      ...(open.rootMade ? { rootMade: open.rootMade } : {}),
      blockedReason:
        kind === 'failed'
          ? brokenReason(text)
          : `This turn is not protected: ${text}`,
      ...leftOut
    }
    if (kind === 'failed') step.failed = `Checkpoint end failed: ${text}`
    else step.unprotected = text
    if (noticeOnly) step.noticeOnly = true
    if (open.shared) step.shared = true
    this.allSteps.set(step.id, step)
    this.pruneBroken(open.shadowDir)
    if (!this.saveSteps(open.shadowDir)) this.unsaved.add(step.id)
    this.deps.emitChanged(open.sessionId)
  }

  /** Keeps only the newest failed and unprotected records, and the few ignored-only notes beside them. */
  private pruneBroken(shadowDir: string): void {
    const live = new Set([...this.regs].map((r) => r.id))
    const unfinished = this.pendingJournalStep(shadowDir)
    const all = [...this.allSteps.values()].filter((s) => s.shadowDir === shadowDir).sort(newestFirst)
    const broken = all.filter((s) => s.noticeOnly !== true && (s.failed !== undefined || s.unprotected !== undefined))
    const notes = all.filter((s) => s.noticeOnly === true)
    const gone = [...broken.slice(this.maxFailedRecords), ...notes.slice(this.maxIgnoredOnlyRecords)].filter((s) => !live.has(s.id) && s.id !== unfinished)
    if (gone.length === 0) return
    for (const s of gone) this.drop(s)
    const sample = gone[0]!
    void this.queueFor(shadowDir)
      .enqueue(async () => {
        if (!existsSync(join(shadowDir, 'git', 'HEAD'))) return
        const ctx = this.ctxFor(sample.cwd, shadowDir, this.realBase())
        await this.dropRefs(ctx, gone.map((s) => s.id))
      })
      .catch((err) => this.log('Could not release the snapshots of old failed records', err))
  }

  /**
   * An agent pane opened in `cwd`. Stores the folder's files before the first step needs them, so the first Enter does not
   * wait for the whole project. Only for a folder that was never recorded; the step still takes its own snapshot of what
   * is there by then. Never rejects: when this fails the first step does the work and reports the problem.
   */
  prepare(sessionId: string, cwd: string): Promise<void> {
    let root: string
    try {
      root = onDisk(resolve(cwd))
    } catch (err) {
      this.log(`Could not record ${cwd} ahead of its first step`, err)
      return Promise.resolve()
    }
    this.panes.set(sessionId, root)
    return this.preparing
      .enqueue(async () => {
        const wanted = (): boolean => !this.quitting.signal.aborted && [...this.panes.values()].includes(root)
        if (!wanted()) return
        const base = this.realBase()
        if (related(root, base)) return
        const shadowDir = this.shadowDirFor(base, root)
        const stop = new AbortController()
        this.ahead = { root, stop }
        try {
          await this.queueFor(shadowDir).enqueue(async () => {
            const mark = join(shadowDir, UNUSED_MARK)
            if (!existsSync(shadowDir) || existsSync(mark)) {
              this.makeStore(shadowDir)
              writeFileSync(mark, 'No step was recorded here yet. Regatta removes this folder when it stays unused.\n')
            }
            if (existsSync(join(shadowDir, 'index')) || this.tooBig.has(shadowDir) || !wanted()) return
            await this.writeFolder(this.ctxFor(root, shadowDir, base), stop.signal, async () => {})
          })
        } finally {
          this.ahead = null
        }
        await this.dropUnused(base)
      })
      .catch((err) => {
        if (!(err instanceof GitStoppedError)) this.log(`Could not record ${cwd} ahead of its first step`, err)
      })
  }

  /** The pane was closed: work done ahead for its folder stops, unless another pane is open there. */
  release(sessionId: string): void {
    const root = this.panes.get(sessionId)
    this.panes.delete(sessionId)
    if (root !== undefined && this.ahead?.root === root && ![...this.panes.values()].includes(root)) this.ahead.stop.abort()
  }

  /**
   * The app is quitting: nothing more is recorded ahead. Resolves once a git that was doing so has stopped, and once the
   * turns that ended with their panes, or just before, are recorded. Cut short, they could never be rolled back.
   */
  async quit(): Promise<void> {
    this.panes.clear()
    this.ahead?.stop.abort()
    await this.preparing.enqueue(async () => {})
    while (this.sessionChains.size > 0) await Promise.all(this.sessionChains.values())
  }

  /** The app ends now: a snapshot that still runs is stopped, or it would hold the lock when Regatta starts again. */
  stop(): void {
    this.quitting.abort()
  }

  /** Removes the stores of folders where a pane was opened a week ago or longer and never got a prompt. */
  private async dropUnused(base: string): Promise<void> {
    const unused = (shadowDir: string): boolean => {
      try {
        if (Math.abs(Date.now() - lstatSync(join(shadowDir, UNUSED_MARK)).mtimeMs) < UNUSED_MS) return false
      } catch {
        return false
      }
      if ([...this.panes.values()].some((root) => this.shadowDirFor(base, root) === shadowDir)) return false
      // A step or a ref means it was used after all; with a lock there a git is at work.
      return !['steps.json', 'steps.json.bak', 'op.json', 'index.lock', 'git/refs/regatta', 'git/packed-refs'].some((f) => existsSync(join(shadowDir, f))) && !this.isStoring(shadowDir)
    }
    for (const shadowDir of readdirSync(base).map((name) => join(base, name))) {
      if (!unused(shadowDir)) continue
      await this.queueFor(shadowDir).enqueue(async () => {
        const fd = await tryStoreLock(shadowDir)
        if (fd === null) return
        try {
          if (!unused(shadowDir)) return
          // Retire the whole store at once. Never unlink the guard while its folder is still in use.
          const retired = `${shadowDir}.${randomUUID()}.tmp`
          renameSync(shadowDir, retired)
          await rm(retired, { recursive: true, force: true })
        } finally {
          if (fd !== undefined) closeSync(fd)
        }
      })
    }
  }

  /**
   * A session started a step (the agent began working). Resolves once the start snapshot exists. With `maybe` only a key was
   * pressed that can be the answer to a question: see `stepAnswered` and `stepEnd`.
   */
  async stepStart(sessionId: string, agent: AgentKind, cwd: string, label: string, maybe = false): Promise<void> {
    this.turnIsOver(sessionId)
    const reg = this.register(sessionId, agent, cwd, label, maybe)
    return this.sessionOp(sessionId, async () => {
      const prev = this.openSteps.get(sessionId)
      if (prev) {
        try {
          await this.finishOpen(prev)
        } catch {
          // Its failure is already recorded and logged. The new step starts from its own baseline.
        }
      }
      if (reg.refusal) {
        // No snapshot is possible. Say so on screen, and keep the registration until the step ends.
        this.log(`Checkpoints are off for session ${sessionId}`, reg.refusal)
        this.openSteps.set(sessionId, reg)
        this.notices.set(sessionId, { reason: reg.refusal.message, at: Date.now(), agent, label: reg.label })
        this.deps.emitChanged(sessionId)
        throw reg.refusal
      }
      if (this.notices.delete(sessionId)) this.deps.emitChanged(sessionId)
      try {
        await this.queueFor(reg.shadowDir).enqueue(async () => {
          // The folder proved too big while this one waited for its turn.
          if (Number.isFinite(this.tooBig.get(reg.shadowDir))) throw new CheckpointError(TOO_BIG_REASON)
          const ctx = this.ctxFor(reg.root, reg.shadowDir, this.realBase())
          const snap = await this.snapshot(ctx, 'step start', refOf(reg.id, 'start'), reg, true)
          reg.start = snap.sha
          reg.skipped = snap.skipped
          reg.ignoredComplete = snap.ignoredComplete
          reg.startedAt = Date.now()
          if (!reg.unprotected) this.noteOpen(reg)
        })
        this.openSteps.set(sessionId, reg)
      } catch (err) {
        // The agent may already be working, so the folder stays registered (restores that could touch
        // its changes stay blocked) until the step ends, and the step is recorded as unprotected.
        this.log(`Checkpoint start failed for session ${sessionId} (${label})`, err)
        if (!reg.unprotected) reg.unprotected = `the opening snapshot failed (${errText(err)})`
        this.openSteps.set(sessionId, reg)
        this.recordBroken(reg, 'unprotected', reg.unprotected)
        throw err
      }
    })
  }

  /** The question is gone, so the key the step was opened for was the answer. */
  stepAnswered(sessionId: string): void {
    for (const reg of this.stepsOf(sessionId)) if (!reg.over) this.settle(reg, true)
  }

  /**
   * The session's current step ended. `unanswered`: the key it was opened for was no answer, so it leaves nothing. If that is
   * not known, it was a step when any file changed meanwhile, whoever did that: rather one roll back too few than work lost.
   */
  async stepEnd(sessionId: string, unanswered = false, missedEnd = false): Promise<void> {
    if (unanswered) for (const reg of this.stepsOf(sessionId)) if (!reg.over) reg.unanswered = reg.maybe
    this.turnIsOver(sessionId)
    return this.sessionOp(sessionId, async () => {
      const open = this.openSteps.get(sessionId)
      if (!open) return
      if (missedEnd) open.unprotected ??= 'two prompts shared this step, so rolling it back could remove your edits between them'
      await this.finishOpen(open)
    })
  }

  /** At once, while the end of the step may still wait for its snapshot. */
  private turnIsOver(sessionId: string): void {
    for (const reg of this.stepsOf(sessionId)) reg.over = true
  }

  /** The steps of a session that are open or still being recorded. One in a folder that cannot be read has no registration. */
  private stepsOf(sessionId: string): Set<Registration> {
    const open = this.openSteps.get(sessionId)
    return new Set([...[...this.regs].filter((reg) => reg.sessionId === sessionId), ...(open ? [open] : [])])
  }

  /** Changes the label of the step that is open now (for example once the real prompt is known), never of one before it. */
  relabelStep(sessionId: string, label: string): void {
    for (const reg of this.stepsOf(sessionId)) {
      if (reg.over || reg.label === label) continue
      reg.label = label
      // What the list shows already, because the step could not be protected.
      const notice = reg.refusal && this.notices.get(sessionId)
      const record = this.allSteps.get(reg.id)
      if (notice) notice.label = label
      if (record) {
        record.label = label
        this.saveSteps(record.shadowDir)
      } else if (reg.start !== null) this.noteOpen(reg)
      if (notice || record) this.deps.emitChanged(sessionId)
    }
  }

  /**
   * The session let the agent run before the opening snapshot finished. The step is recorded as
   * unprotected (no roll back is offered); the folder stays registered until the step ends.
   */
  markUnprotected(sessionId: string, reason: string): void {
    for (const reg of this.regs) {
      if (reg.sessionId !== sessionId || reg.unprotected) continue
      reg.unprotected = reason
      // Its snapshot still runs. Until it is through, the next prompts in the folder go on without waiting.
      if (reg.start === null && reg.shadowDir) this.tooBig.set(reg.shadowDir, Infinity)
      this.recordBroken(reg, 'unprotected', reason)
    }
  }

  private async withRetries<T>(task: () => Promise<T>, onReplaced: () => void): Promise<T> {
    let last: unknown
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await task()
      } catch (err) {
        last = err
        if (err instanceof GitTimeoutError || err instanceof GitStoppedError || err instanceof StoreBusyError) break
        onReplaced()
        await new Promise((r) => setTimeout(r, this.retryDelayMs * (attempt + 1)))
      }
    }
    throw last
  }

  private async finishOpen(open: Registration): Promise<void> {
    try {
      await this.recordEnd(open)
    } finally {
      this.settle(open, true)
      this.regs.delete(open)
    }
  }

  private async recordEnd(open: Registration): Promise<void> {
    if (!open.shadowDir) {
      if (open.unanswered) {
        this.settle(open, false)
        if (this.notices.delete(open.sessionId)) this.deps.emitChanged(open.sessionId)
      }
      // A step that could not be registered has no snapshots and no record besides the on-screen notice.
      if (this.openSteps.get(open.sessionId) === open) this.openSteps.delete(open.sessionId)
      this.regs.delete(open)
      return
    }
    await this.queueFor(open.shadowDir).enqueue(async () => {
      this.ensureLoaded()
      // Whatever happens below, this step is over: the next one starts from its own new baseline.
      const close = (): void => {
        if (this.openSteps.get(open.sessionId) === open) this.openSteps.delete(open.sessionId)
        // Nothing is rolled back in the folder before it is known whether this was a step.
        if (!open.maybe) this.regs.delete(open)
      }
      /** What the list shows already, because the step could not be protected. */
      const unlist = (): void => {
        const record = this.allSteps.get(open.id)
        if (!record) return
        this.drop(record)
        this.saveSteps(open.shadowDir)
      }
      if (open.unanswered) {
        close()
        this.settle(open, false)
        if (this.allSteps.has(open.id)) {
          unlist()
          this.deps.emitChanged(open.sessionId)
        }
        // Without its files a store has no refs either.
        if (open.start) await this.dropRefs(this.ctxFor(open.root, open.shadowDir, this.realBase()), [open.id])
        return
      }
      let ctx: Ctx
      try {
        ctx = this.ctxFor(open.root, open.shadowDir, this.realBase())
      } catch (err) {
        close()
        this.log(`Checkpoint end failed for session ${open.sessionId} (${open.label})`, err)
        this.recordBroken(open, open.unprotected ? 'unprotected' : 'failed', open.unprotected ?? errText(err))
        throw err
      }
      if (open.unprotected) {
        close()
        this.recordBroken(open, 'unprotected', open.unprotected)
        await this.dropRefs(ctx, [open.id])
        return
      }
      let endSha: string
      let files: StepFile[]
      let after: LeftOut[]
      let endIgnoredComplete = false
      let replaced = 0
      let begun: Registration[] = []
      // An agent waits for its first snapshot, so before that it wrote nothing this one can hold.
      const filesRead = (): void => void (begun = [...(open.followed ?? [])].filter((next) => next.start !== null || next.unprotected))
      try {
        const done = await this.withRetries(
          async () => {
            const snap = await this.snapshot(ctx, 'step end', refOf(open.id, 'end'), undefined, true, filesRead)
            const diff = await this.gitText(ctx, ['diff', '--numstat', '--no-renames', '-z', open.start!, snap.sha])
            return { snap, files: mergeFiles(parseNumstat(diff)) }
          },
          () => replaced++
        )
        endSha = done.snap.sha
        files = done.files
        after = done.snap.skipped
        endIgnoredComplete = done.snap.ignoredComplete === true
      } catch (err) {
        // The end could not be recorded. Completing it later would absorb whatever the user did in the
        // meantime, so the step stays failed for good.
        close()
        this.log(`Checkpoint end failed for session ${open.sessionId} (${open.label})`, err)
        this.recordBroken(open, 'failed', errText(err))
        await this.addGarbage(ctx, replaced)
        throw err
      }
      for (const next of open.followed ?? []) {
        const between = repositoryBetween(open.root, next.root)
        if (between) this.setApart(open, between, next)
        else if (begun.includes(next)) open.shared = true
      }
      close()
      await this.addGarbage(ctx, replaced)
      if (open.unprotected) {
        // This snapshot can hold files of the next turn.
        this.recordBroken(open, 'unprotected', 'the next turn began before the last snapshot of this one was done')
        await this.dropRefs(ctx, [open.id])
        return
      }
      const all = await this.leftOutBy(ctx, open.skipped, after, files, open.ignoredComplete === true && endIgnoredComplete)
      // Git can omit a folder entirely or leave its old index entries in place. Neither side of
      // such a diff proves a change. Keep these paths out of the step, including for older readers.
      const unreadable = new Set(all.skipped.filter((s) => s.kind === 'unreadable' && s.path.endsWith('/')).map((s) => s.path))
      if (unreadable.size) files = files.filter((f) => !wasUnrecorded(unreadable, f.path) && !unreadable.has(`${f.path}/`))
      const leftOut: Pick<StoredStep, 'skipped' | 'skippedChanged'> = {
        ...(all.skipped.length > 0 ? { skipped: all.skipped.slice(0, MAX_SKIPPED_RECORDED) } : {}),
        ...(all.changed > 0 ? { skippedChanged: all.changed } : {})
      }
      if (files.length === 0 && all.changed > 0) {
        // The turn did change something, so it must not pass as one that changed nothing.
        const onlyIgnored = all.skipped.filter((s) => s.changed).every((s) => s.kind === 'ignored')
        this.recordBroken(open, 'unprotected', `only changes to excluded files were detected, ${leftOutFiles(leftOut)!.text}`, leftOut, onlyIgnored)
        await this.dropRefs(ctx, [open.id])
        return
      }
      if (files.length === 0) {
        this.settle(open, false)
        unlist()
        await this.dropRefs(ctx, [open.id])
        return
      }
      const step: StoredStep = {
        id: open.id,
        sessionId: open.sessionId,
        agent: open.agent,
        label: open.label,
        startedAt: open.startedAt,
        endedAt: Date.now(),
        start: open.start!,
        end: endSha,
        files,
        rolledBack: false,
        cwd: open.root,
        shadowDir: open.shadowDir,
        rootId: open.rootId,
        ...(open.rootMade ? { rootMade: open.rootMade } : {}),
        ...leftOut
      }
      const innerRepositories = this.apartFolderNames(open)
      if (innerRepositories.length > 0) step.innerRepositories = innerRepositories
      if (open.shared || this.holdsApart(open, files) || this.lostApart(open)) {
        step.shared = true
        step.blockedReason = SHARED_REASON
      } else if (open.met.size > 0) step.unsettled = true
      const names = new Set(all.skipped.map((s) => s.path))
      const leftOutPaths = files.map((f) => f.path).filter((p) => names.has(p))
      if (leftOutPaths.length > 0) step.leftOutPaths = leftOutPaths
      const existed = files.filter((f) => wasUnrecorded(open.unrecorded, f.path)).map((f) => f.path)
      if (existed.length > 0) step.existedPaths = existed
      this.allSteps.set(step.id, step)
      await this.trim(ctx)
      if (!this.saveSteps(open.shadowDir)) this.unsaved.add(step.id)
      this.deps.emitChanged(open.sessionId)
    }).finally(() => {
      // Without its record the note stays: if that never gets saved, the next start knows of this turn.
      if (!this.unsaved.has(open.id) && this.noted.delete(open.id)) this.dropNote(this.openNote(open.shadowDir, open.id))
    })
  }

  /** What the window gets to see of a step. */
  private shown(step: StoredStep, names: (path: string) => string): CheckpointStep {
    const item: CheckpointStep = {
      id: step.id,
      sessionId: step.sessionId,
      agent: step.agent,
      label: step.label,
      startedAt: step.startedAt,
      endedAt: step.endedAt,
      start: step.start,
      end: step.end,
      files: step.files,
      rolledBack: step.rolledBack
    }
    if (step.shared) item.shared = true
    if (step.blockedReason) item.blockedReason = step.blockedReason
    if (step.failed) item.failed = step.failed
    if (step.unprotected) item.unprotected = step.unprotected
    if (step.partial) item.partial = true
    if (step.partial && step.partialDirection) item.partialDirection = step.partialDirection
    if (step.rolledBack && step.laterPaths?.length) Object.assign(item, this.waitingOf(step, names))
    if (step.skipped?.length) item.skipped = step.skipped
    if (step.skippedChanged) item.skippedChanged = step.skippedChanged
    if (this.unsaved.has(step.id)) item.unsaved = true
    return item
  }

  /** What becomes of the files a roll back left to later steps. */
  private waitingOf(step: StoredStep, names: (path: string) => string): Pick<CheckpointStep, 'waiting' | 'waitsFor' | 'staying'> {
    const later = [...this.allSteps.values()].filter((other) => other.id !== step.id && isLater(other, step)).sort(newestFirst)
    let waiting = 0
    let gone = 0
    // One step for each file.
    const holders: StoredStep[] = []
    const stuck: StoredStep[] = []
    for (const path of step.laterPaths ?? []) {
      const changed = later.filter((other) => other.files.some((f) => nameIn(names(step.cwd), names(other.cwd), f.path) === path))
      const holding = changed.filter((other) => other.files.some((f) => nameIn(names(step.cwd), names(other.cwd), f.path) === path && !isUndone(other, f.path)))
      // Also one below others: when those are rolled back, its version comes to light and stays.
      const last = holding.find((other) => !canComeOff(other))
      if (last) stuck.push(last)
      else if (changed.length === 0) gone++
      else {
        waiting++
        if (holding[0]) holders.push(holding[0])
      }
    }
    const heldBy = (steps: StoredStep[]): HeldFiles[] => {
      const newest = later.find((other) => steps.includes(other))
      return newest ? [{ files: steps.length, label: newest.label, ...(new Set(steps).size > 1 ? { several: true } : {}) }] : []
    }
    const [waitsFor] = heldBy(holders)
    const staying = [...heldBy(stuck), ...(gone > 0 ? [{ files: gone }] : [])]
    return { ...(waiting > 0 ? { waiting } : {}), ...(waitsFor ? { waitsFor } : {}), ...(staying.length > 0 ? { staying } : {}) }
  }

  /**
   * Every step kept for this folder, newest first: of any pane, from before a restart, from each store it has had, and those
   * that are not saved yet. Steps of a folder inside or around it are in here when they changed a file of a step that is, or
   * may have: such a step can be named, so the user must be able to see it.
   */
  project(cwd: string): CheckpointStep[] {
    this.ensureLoaded()
    const names = this.folderNames()
    const folder = names(resolve(cwd))
    const found = new Set<StoredStep>()
    const files = new Set<string>()
    let next = [...this.allSteps.values()].filter((step) => names(step.cwd) === folder)
    while (next.length > 0) {
      for (const step of next) {
        found.add(step)
        for (const f of step.files) files.add(join(names(step.cwd), f.path))
      }
      next = [...this.allSteps.values()].filter((step) => !found.has(step) && step.files.some((f) => files.has(join(names(step.cwd), f.path))))
    }
    const listed = [...found]
    for (const step of this.allSteps.values()) {
      if (isUnrecorded(step) && listed.some((s) => isLater(step, s) && related(names(step.cwd), names(s.cwd)))) found.add(step)
    }
    return [...found]
      .sort((a, b) => b.endedAt - a.endedAt)
      .map((step) => ({ ...this.shown(step, names), ...(names(step.cwd) === folder ? {} : { folder: step.cwd }) }))
  }

  /** The name a folder has on disk, looked up once each. One that is gone keeps the name it was recorded with. */
  private folderNames(): (path: string) => string {
    const known = new Map<string, string>()
    return (path) => {
      let name = known.get(path)
      if (name === undefined) {
        try {
          name = onDisk(path)
        } catch {
          name = path
        }
        known.set(path, name)
      }
      return name
    }
  }

  list(sessionId: string): CheckpointStep[] {
    this.ensureLoaded()
    const names = this.folderNames()
    const results = [...this.allSteps.values()].filter((step) => step.sessionId === sessionId).map((step) => this.shown(step, names))
    const notice = this.notices.get(sessionId)
    if (notice) {
      results.push({
        id: `notice-${sessionId}`,
        sessionId,
        agent: notice.agent,
        label: notice.label,
        startedAt: notice.at,
        endedAt: notice.at,
        start: '',
        end: '',
        files: [],
        rolledBack: false,
        unprotected: notice.reason,
        blockedReason: `This turn is not protected: ${notice.reason}`
      })
    }
    results.sort((a, b) => b.endedAt - a.endedAt)
    return results
  }

  // ---- roll back and redo ----

  /**
   * `deleteAll`: the user was told that this deletes nearly every file of the folder, and wants it.
   * `retry`: a step that is rolled back already is looked at once more, as after a partial one, instead of being refused.
   * `agreed`: the files the user saw in the preview. If another one would change by now, nothing does.
   */
  async rollback(stepId: string, deleteAll = false, retry = false, agreed?: string[]): Promise<RollbackResult> {
    return this.restoreOp(stepId, 'rollback', { deleteAll, retry, agreed })
  }

  /** What a roll back would do now, by the same checks, without changing anything: "rewound" files change, the others stay. */
  async preview(stepId: string): Promise<RollbackResult> {
    return this.restoreOp(stepId, 'rollback', { look: true })
  }

  async redo(stepId: string): Promise<RollbackResult> {
    return this.restoreOp(stepId, 'redo')
  }

  private restoreOp(stepId: string, dir: 'rollback' | 'redo', how: RestoreHow = {}): Promise<RollbackResult> {
    this.ensureLoaded()
    const step = this.allSteps.get(stepId)
    if (!step) {
      try {
        this.realBase()
      } catch (err) {
        return Promise.reject(err)
      }
      return Promise.reject(new Error([...this.unread.values()][0] ?? `Checkpoint step ${stepId} not found`))
    }
    return this.queueFor(this.newStoreOf(step)).enqueue(() => this.restore(step, dir, how))
  }

  /** Up to 0.1.6 a folder had a store for each name it was opened with. Work in it waits for one queue, that of the store it has now. */
  private newStoreOf(step: StoredStep): string {
    try {
      return this.shadowDirFor(this.realBase(), onDisk(step.cwd))
    } catch {
      return step.shadowDir
    }
  }

  /** Whether an agent works in `root`, or in a folder around or inside it. */
  private anyActive(root: string): boolean {
    for (const reg of this.regs) if (related(reg.root, root) && !separateRepositories(reg.root, root)) return true
    return false
  }

  /** Symlink-safe path check: every folder above the file and the file itself must be what we expect. */
  private gate(root: string, base: string, rel: string): Gate {
    if (!isSafeRelativePath(rel)) return { ok: false, reason: 'the path is not safe to touch' }
    const abs = join(root, ...rel.split('/'))
    if (isInside(base, abs)) return { ok: false, reason: "the path is inside Regatta's checkpoint storage" }
    const parts = rel.split('/')
    let dir = root
    for (let i = 0; i < parts.length - 1; i++) {
      dir = join(dir, parts[i]!)
      let st: Stats
      try {
        st = lstatSync(dir)
        // The old spelling still opens a renamed folder on a Mac, even when the file we would add is missing.
        if (process.platform === 'darwin' && st.isDirectory() && !spelledSo(dirname(dir), parts[i]!, false)) {
          return { ok: false, reason: RENAMED }
        }
      } catch (err) {
        if (errCode(err) === 'ENOENT') return { ok: true, abs, st: null }
        return { ok: false, operational: true, reason: `a parent folder cannot be read (${errCode(err) ?? errText(err)})` }
      }
      if (st.isSymbolicLink()) return { ok: false, absent: true, reason: 'a parent folder is now a symbolic link' }
      if (!st.isDirectory()) return { ok: false, absent: true, reason: 'a parent of this path is no longer a folder' }
      // A folder that became its own git repository since the checkpoint is not ours to change.
      let nested = true
      try {
        lstatSync(join(dir, '.git'))
      } catch (err) {
        if (errCode(err) === 'ENOENT') nested = false
        else return { ok: false, operational: true, reason: `a parent folder cannot be read (${errCode(err) ?? errText(err)})` }
      }
      if (nested) return { ok: false, reason: 'a parent folder is now a nested git repository' }
    }
    try {
      const st = lstatSync(abs)
      if (process.platform === 'darwin' && !spelledSo(dir, parts[parts.length - 1]!, st.isSymbolicLink())) {
        return { ok: false, reason: RENAMED }
      }
      return { ok: true, abs, st }
    } catch (err) {
      if (errCode(err) === 'ENOENT') return { ok: true, abs, st: null }
      return { ok: false, operational: true, reason: `the file cannot be read (${errCode(err) ?? errText(err)})` }
    }
  }

  /** What is on disk at this path now, by git hash (no filters), never following symlinks. */
  private async describeCurrent(ctx: Ctx, g: Extract<Gate, { ok: true }>): Promise<Current> {
    const st = g.st
    if (!st) return { kind: 'absent' }
    if (st.isDirectory()) return { kind: 'dir' }
    let oid: string
    if (st.isSymbolicLink()) {
      const target = readlinkSync(g.abs, { encoding: 'buffer' })
      oid = (await this.gitText(ctx, ['hash-object', '--stdin'], { input: target })).trim()
    } else if (st.isFile()) {
      oid = (await this.gitText(ctx, ['hash-object', '--no-filters', '--', g.abs])).trim()
    } else return { kind: 'other' }
    const after = lstatSync(g.abs)
    if (sigOf(after) !== sigOf(st)) throw new ChangedWhileReading('the file changed while Regatta was reading it')
    if (st.isSymbolicLink()) return { kind: 'symlink', oid, sig: sigOf(st) }
    return { kind: 'file', oid, exec: (st.mode & 0o100) !== 0, sig: sigOf(st), mode: st.mode & 0o7777, size: st.size }
  }

  /** One `git ls-tree` per chunk of paths. Absence is only reported when the command succeeded. */
  private async lookupTree(ctx: Ctx, sha: string, paths: string[]): Promise<Map<string, TreeEntry>> {
    if (!HEX.test(sha)) throw new Error('the step has no usable snapshot')
    const result = new Map<string, TreeEntry>()
    for (let i = 0; i < paths.length; i += LS_TREE_CHUNK) {
      const chunk = paths.slice(i, i + LS_TREE_CHUNK)
      // Ask for trees explicitly. Inferring them from unrequested children misses a folder
      // when the same batch asks for all its files.
      const listing = await this.gitText(ctx, ['ls-tree', '-r', '-t', '-z', '-l', sha, '--', ...chunk])
      for (const rec of listing.split('\0')) {
        if (!rec) continue
        const m = /^(\d+) (\w+) ([0-9a-f]+) +(-|\d+)\t([\s\S]*)$/.exec(rec)
        if (!m) throw new Error('could not read the snapshot listing')
        const [, mode, type, oid, size, path] = m as unknown as [string, string, string, string, string, string]
        if (chunk.includes(path)) {
          if (type === 'tree') result.set(path, { kind: 'dir' })
          else if (mode === '160000' || type === 'commit') result.set(path, { kind: 'gitlink' })
          else if (mode === '120000') result.set(path, { kind: 'symlink', oid, size: Number(size) })
          else if (type === 'blob') result.set(path, { kind: 'file', oid, exec: mode === '100755', size: Number(size) })
          else throw new Error(`unexpected entry type ${type}`)
        }
      }
    }
    for (const p of paths) {
      if (result.has(p)) continue
      result.set(p, { kind: 'absent' })
    }
    return result
  }

  private async extractBlob(ctx: Ctx, oid: string, size: number, dest: string): Promise<void> {
    const fd = openSync(dest, 'w', 0o600)
    try {
      await this.git(ctx, ['cat-file', 'blob', oid], { outFd: fd })
    } finally {
      closeSync(fd)
    }
    if (statSync(dest).size !== size) throw new Error(`the saved copy of a file is incomplete (blob ${oid.slice(0, 8)})`)
    const check = (await this.gitText(ctx, ['hash-object', '--no-filters', '--', dest])).trim()
    if (check !== oid) throw new Error(`the saved copy of a file is damaged (blob ${oid.slice(0, 8)})`)
  }

  /** The last check, run synchronously right before a write or delete: root, every parent, and the file itself. */
  private lastCheck(ctx: Ctx, rel: string, cur: Current): string | null {
    if (ctx.rootId) {
      let same: boolean
      try {
        same = rootIdOf(ctx.root) === ctx.rootId
      } catch (err) {
        // A disk error is not a conflict: it makes the operation partial, and Retry can finish it.
        throw new Error(`the project folder cannot be read (${errCode(err) ?? errText(err)})`)
      }
      if (!same) return 'not touched: the project folder is not the one this step was recorded in'
    }
    const g = this.gate(ctx.root, ctx.base, rel)
    if (!g.ok) {
      if (g.operational) throw new Error(g.reason)
      return `not touched: ${g.reason}`
    }
    if (cur.kind === 'absent') return g.st === null ? null : 'you edited it since'
    if (g.st === null || !('sig' in cur) || sigOf(g.st) !== cur.sig) return 'you edited it since'
    const attributes = attributeProblem(g.abs, cur.kind === 'symlink')
    if (attributes) return attributes
    // Small files are hashed once more right here, so same-length edits cannot slip through.
    if (cur.kind === 'file' && cur.size < REHASH_LIMIT) {
      let bytes: Buffer
      try {
        bytes = readFileSync(g.abs)
      } catch (err) {
        if (errCode(err) === 'ENOENT') return 'you edited it since'
        throw new Error(`the file cannot be read (${errCode(err) ?? errText(err)})`)
      }
      if (blobOid(bytes) !== cur.oid) return 'you edited it since'
    }
    return null
  }

  /** Refuses a file that some program has open for writing; throws when that cannot be checked. */
  private async openForWriting(abs: string): Promise<boolean> {
    return (await writersOf([abs])).has(abs)
  }

  /** A folder can give way to a file only if every entry will go in this operation.
   * Check the actual names too, including ignored files and unexpected empty folders. */
  private replacementFolders(ctx: Ctx, path: string, files: StepFile[], deleting: Set<string>): Map<string, Stats> {
    const expected = new Set([path])
    for (const file of files) {
      if (!file.path.startsWith(`${path}/`)) continue
      for (let i = file.path.lastIndexOf('/'); i > path.length; i = file.path.lastIndexOf('/', i - 1)) {
        expected.add(file.path.slice(0, i))
      }
    }
    const folders = new Map<string, Stats>()
    for (const dir of [...expected].sort((a, b) => b.length - a.length)) {
      const g = this.gate(ctx.root, ctx.base, dir)
      if (!g.ok) throw new Error(`${dir}: ${g.reason}`)
      if (!g.st) continue
      if (!g.st.isDirectory()) throw new Error(`${dir} is no longer a folder`)
      const problem = attributeProblem(g.abs, false)
      if (problem) throw new Error(`${dir}: ${problem}`)
      for (const name of readdirSync(g.abs)) {
        const child = `${dir}/${name}`
        if (expected.has(child) || deleting.has(child)) continue
        const repo = existsSync(join(g.abs, name, '.git'))
        throw new Error(`${child} ${repo ? 'is a git repository of its own' : 'is in it and does not belong to this step'}`)
      }
      folders.set(dir, g.st)
    }
    return folders
  }

  /**
   * Compares the folder `path` on disk with the files of this step that `tree` has in it: how many are there. Null when one
   * of them is different, or when some are missing and something else is in the folder: then it is another folder.
   */
  private async filesBack(ctx: Ctx, path: string, files: StepFile[], tree: Map<string, TreeEntry>): Promise<{ all: boolean; some: boolean } | null> {
    const inside = files.filter((f) => f.path.startsWith(`${path}/`))
    let there = 0
    let missing = 0
    for (const f of inside) {
      const entry = tree.get(f.path)
      if (entry?.kind !== 'file' && entry?.kind !== 'symlink') continue
      const g = this.gate(ctx.root, ctx.base, f.path)
      if (!g.ok) return null
      const cur = await this.describeCurrent(ctx, g)
      if (cur.kind === 'absent') missing++
      else if (entryMatches(cur, entry)) there++
      else return null
    }
    if (missing > 0) {
      try {
        this.replacementFolders(ctx, path, inside, new Set(inside.map((f) => f.path)))
      } catch {
        return null
      }
    }
    return { all: missing === 0, some: there > 0 }
  }

  /**
   * What the roll backs left at each path that the first try of this step rewound: its own start, or that of an older step
   * which was rolled back after it.
   */
  private async leftBehind(ctx: Ctx, step: StoredStep, start: Map<string, TreeEntry>): Promise<Map<string, TreeEntry>> {
    const left = new Map<string, TreeEntry>()
    for (const path of step.rewoundPaths ?? []) if (start.has(path)) left.set(path, start.get(path)!)
    const older = [...this.allSteps.values()]
      .filter((s) => s.shadowDir === step.shadowDir && s.rolledBack && s.id !== step.id && !isLater(s, step))
      .sort(newestFirst)
    for (const s of older) {
      const paths = (s.rewoundPaths ?? []).filter((path) => left.has(path))
      if (paths.length === 0) continue
      const before = await this.lookupTree(ctx, s.start, paths)
      const after = await this.lookupTree(ctx, s.end, paths)
      for (const path of paths) if (sameEntry(after.get(path)!, left.get(path)!)) left.set(path, before.get(path)!)
    }
    return left
  }

  /**
   * For the files of `step`: the versions other steps left there that this operation must not pass over, newest first.
   * A roll back: of the steps after it, unless they are rolled back. A redo: of the steps that began after the roll back,
   * and of older steps that are rolled back themselves, which have to be redone first.
   * Also counts steps of other stores and of folders around or inside this one. One git per store answers for all.
   */
  private async otherVersions(ctx: Ctx, step: StoredStep, dir: 'rollback' | 'redo', files: StepFile[]): Promise<Map<string, OtherVersion[]>> {
    const names = this.folderNames()
    const folder = names(ctx.root)
    const found = new Map<string, OtherVersion[]>(files.map((f) => [f.path, []]))
    const asked = new Map<string, { sha: string; path: string; version: OtherVersion }[]>()
    const others = [...this.allSteps.values()].filter((s) => s.id !== step.id && s.end && related(names(s.cwd), folder))
    for (const other of others.sort(newestFirst)) {
      const later = dir === 'rollback' ? isLater(other, step) : isAfterRollback(other, step)
      const redoFirst = dir === 'redo' && !isLater(other, step)
      for (const f of other.files) {
        const versions = found.get(nameIn(folder, names(other.cwd), f.path) ?? '')
        const undone = isUndone(other, f.path)
        if (!versions || !(undone ? redoFirst : later)) continue
        const version: OtherVersion = { step: other, undone, oid: undefined }
        versions.push(version)
        // git takes one name per line. A name with a line break in it cannot be asked, so it counts as the later step's.
        if (f.path.includes('\n')) continue
        if (!asked.has(other.shadowDir)) asked.set(other.shadowDir, [])
        asked.get(other.shadowDir)!.push({ sha: undone ? other.start : other.end!, path: f.path, version })
      }
    }
    for (const [shadowDir, wanted] of asked) {
      try {
        const store = this.ctxFor(ctx.root, shadowDir, ctx.base)
        const input = wanted.map((w) => `${w.sha}:${w.path}\n`).join('')
        const lines = (await this.gitText(store, ['cat-file', '--batch-check'], { input })).split('\n')
        if (lines.length !== wanted.length + 1) throw new Error('the answer is not complete')
        // Without a file or folder it can be gone, or be a nested repository, which git may call missing too. Only the
        // tree tells. A nested repository never comes off, so nothing may wait for it.
        const unnamed = new Map<string, typeof wanted>()
        wanted.forEach((w, i) => {
          const entry = /^([0-9a-f]{40,64}) (blob|tree) /.exec(lines[i]!)
          if (entry) w.version.oid = entry[2] === 'tree' ? 'dir' : entry[1]!
          else unnamed.set(w.sha, [...(unnamed.get(w.sha) ?? []), w])
        })
        for (const [sha, list] of unnamed) {
          const tree = await this.lookupTree(store, sha, list.map((w) => w.path))
          for (const w of list) {
            const kind = tree.get(w.path)!.kind
            if (kind === 'absent') w.version.oid = null
            else if (kind === 'gitlink') w.version.oid = kind
          }
        }
      } catch (err) {
        // Not known is not "nobody": the files these steps changed stay.
        this.log(`Could not read what other steps left in ${shadowDir}`, err)
      }
    }
    return found
  }

  /** The nested repositories of overlapping independent steps, as relative paths fit for the history file. */
  private apartFolderNames(open: Registration): string[] {
    const names: string[] = []
    for (const [root, entry] of open.apart ?? []) {
      if (entry.keys?.size === 0) continue
      const name = relative(open.root, root).split(sep).join('/')
      if (isSafeRelativePath(name)) names.push(name)
    }
    return [...new Set(names)].sort()
  }

  /** A build inside another repository can leave output outside it. The file list cannot prove who wrote it. */
  private innerWorkNotice(step: StoredStep, preview: boolean): string | undefined {
    const names = step.innerRepositories ?? []
    if (names.length === 0) return undefined
    const shown = names.length > 3 ? [...names.slice(0, 3), `${names.length - 3} more`] : [...names]
    const withSlash = shown.map((name) => (name.endsWith('/') || name.endsWith(' more') ? name : `${name}/`))
    const last = withSlash.pop()!
    const all = withSlash.length === 0 ? last : `${withSlash.join(', ')} and ${last}`
    const plural = names.length > 1
    return preview
      ? `${plural ? 'Other agents' : 'Another agent'} worked in ${all} at the same time. Some files below may be ${plural ? 'their' : 'its'} work, such as build output. Check the file list before you roll back.`
      : `Some of these files may have been the work of the ${plural ? 'agents' : 'agent'} in ${all}, and Redo brings them back.`
  }

  /** One sentence about later turns that nobody can compare with, since what they changed was not recorded. */
  private unrecordedLater(step: StoredStep, dir: 'rollback' | 'redo'): string | undefined {
    const names = this.folderNames()
    const [last, ...more] = [...this.allSteps.values()]
      .filter((s) => s.id !== step.id && isUnrecorded(s) && related(names(s.cwd), names(step.cwd)))
      .filter((s) => (dir === 'rollback' ? isLater(s, step) : isAfterRollback(s, step)))
      .sort(newestFirst)
    if (!last) return undefined
    const who = more.length === 0 ? `"${last.label}"` : `"${last.label}" and ${more.length === 1 ? '1 other step' : `${more.length} other steps`}`
    return `${who} ran later and could not be recorded, so Regatta cannot tell whether one of these files holds that work.`
  }

  /**
   * Puts `item.to` in place of the current file, after re-checking that the file is still what we planned for.
   * Returns a conflict (the user's file is kept) or throws on an operational failure.
   * Every change goes through `write`. The last check runs inside it, with nothing slow between the check and the change:
   * a reason it returns means that the file was left alone.
   */
  private async applyOne(ctx: Ctx, item: PlanItem, write: (change: () => string | null) => string | null): Promise<'applied' | { kept: string }> {
    // The children have gone through the usual checks and journal. Never remove a directory
    // recursively. A late arrival makes rmdir fail and leaves this replacement retryable.
    for (const [dir, before] of item.folders ?? []) {
      const folder = this.gate(ctx.root, ctx.base, dir)
      if (
        !folder.ok || !folder.st?.isDirectory() || folder.st.dev !== before.dev || folder.st.ino !== before.ino ||
        rootIdOf(ctx.root) !== ctx.rootId || attributeProblem(folder.abs, false)
      ) {
        throw new Error(`the folder ${dir} changed`)
      }
      rmdirSync(folder.abs)
    }
    const g = this.gate(ctx.root, ctx.base, item.file.path)
    if (!g.ok) {
      if (g.operational) throw new Error(g.reason)
      return { kept: `not touched: ${g.reason}` }
    }
    let cur: Current
    try {
      cur = await this.describeCurrent(ctx, g)
    } catch (err) {
      if (err instanceof ChangedWhileReading) return { kept: 'you edited it since' }
      throw err
    }
    const alias = item.aliasTarget
    const aliasSame = alias ? sameDiskEntry(ctx.root, item.file.path, alias.path) : false
    if (alias && item.aliasReady && aliasSame && entryMatches(cur, alias.entry)) {
      item.aliasUsed = true
      write(() => null)
      return 'applied'
    }
    if (!entryMatches(cur, item.from)) return { kept: 'you edited it since' }
    const checked = (change: () => string | void): string | null =>
      write(() => this.lastCheck(ctx, item.file.path, cur) ?? (change() || null))

    const to = item.to
    if (to.kind === 'absent' || to.kind === 'dir') {
      if (cur.kind === 'absent') {
        write(() => null)
        return 'applied'
      }
      if (alias && aliasSame) {
        if (!alias.extracted) return { kept: 'not touched: the same file has another spelling' }
        const aliased: PlanItem = {
          ...item,
          file: { ...item.file, path: alias.path },
          to: alias.entry,
          extracted: alias.extracted,
          aliasTarget: undefined,
          aliasReady: undefined,
          aliasUsed: undefined
        }
        const res = await this.applyOne(ctx, aliased, write)
        if (res === 'applied') item.aliasUsed = true
        return res
      }
      if (cur.kind === 'file' && (await this.openForWriting(g.abs))) return { kept: OPEN_WRITER }
      const why = checked(() => unlinkSync(g.abs))
      return why ? { kept: why } : 'applied'
    }
    if (to.kind !== 'file' && to.kind !== 'symlink') return { kept: 'not touched: this is a folder or nested repository' }
    if (!item.extracted) throw new Error('no saved copy to restore from')

    // Make missing parent folders one level at a time, checking each is a real folder.
    const parts = item.file.path.split('/')
    let dir = ctx.root
    for (let i = 0; i < parts.length - 1; i++) {
      dir = join(dir, parts[i]!)
      let st: Stats | null = null
      try {
        st = lstatSync(dir)
      } catch (err) {
        if (errCode(err) !== 'ENOENT') throw err
      }
      if (!st) {
        mkdirSync(dir)
        st = lstatSync(dir)
      }
      if (st.isSymbolicLink() || !st.isDirectory()) return { kept: 'not touched: a parent folder changed' }
    }

    if (to.kind === 'symlink') {
      // The target is raw bytes: never decode it.
      const target = readFileSync(item.extracted)
      if (cur.kind === 'absent') {
        const why = checked(() => {
          try {
            symlinkSync(target as unknown as string, g.abs)
          } catch (err) {
            if (errCode(err) === 'EEXIST') return 'you edited it since'
            throw err
          }
        })
        return why ? { kept: why } : 'applied'
      }
      const tmp = join(dirname(g.abs), restoreTmp())
      symlinkSync(target as unknown as string, tmp)
      try {
        if (cur.kind === 'file' && (await this.openForWriting(g.abs))) return { kept: OPEN_WRITER }
        const why = checked(() => renameSync(tmp, g.abs))
        if (why) return { kept: why }
      } finally {
        rmSync(tmp, { force: true })
      }
      return 'applied'
    }

    // A regular file: keep the permissions of the file being replaced, change only the executable bits.
    let mode = to.exec ? 0o755 : 0o644
    if (cur.kind === 'file') {
      mode = cur.mode
      mode = to.exec ? mode | ((mode & 0o444) >> 2) : mode & ~0o111
    }
    const tmp = join(dirname(g.abs), restoreTmp())
    copyFileSync(item.extracted, tmp, fsConstants.COPYFILE_EXCL)
    try {
      if (EXEC_BITS_SUPPORTED) chmodSync(tmp, mode)
      if (cur.kind === 'file' && (await this.openForWriting(g.abs))) return { kept: OPEN_WRITER }
      if (cur.kind === 'absent') {
        // A hard link is the only way to create the file complete and without ever replacing another one.
        const why = checked(() => {
          try {
            linkSync(tmp, g.abs)
          } catch (err) {
            const code = errCode(err)
            if (code === 'EEXIST') return 'you edited it since'
            if (code === 'EPERM' || code === 'ENOTSUP' || code === 'EOPNOTSUPP' || code === 'ENOSYS' || code === 'EXDEV' || code === 'EMLINK') {
              return NO_HARD_LINKS
            }
            throw err
          }
        })
        if (why) return { kept: why }
      } else {
        const why = checked(() => renameSync(tmp, g.abs))
        if (why) return { kept: why }
      }
    } finally {
      rmSync(tmp, { force: true })
    }
    return 'applied'
  }

  // ---- the operation journal ----

  private journalPath(shadowDir: string): string {
    return join(shadowDir, 'op.json')
  }

  /** Writes the intent of a roll back or redo to disk before anything is touched. Throws on failure. */
  private writeJournal(shadowDir: string, journal: Journal): void {
    this.ownJournals.add(shadowDir)
    this.finishedOps.delete(shadowDir)
    const file = this.journalPath(shadowDir)
    const tmp = `${file}.${process.pid}.tmp`
    const fd = openSync(tmp, 'w')
    try {
      writeSync(fd, JSON.stringify(journal))
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(tmp, file)
    fsyncDir(shadowDir)
    // Recorded writes of an earlier operation do not belong to this one. They go only now: until the new record is
    // in place the earlier one still needs them. Each line names its operation, so a leftover is never mixed in.
    try {
      rmSync(join(shadowDir, 'op.applied'), { force: true })
    } catch (err) {
      this.log('Could not remove the writes of an earlier operation', err)
    }
  }

  private pendingJournalStep(shadowDir: string): string | null {
    try {
      const raw = JSON.parse(readFileSync(this.journalPath(shadowDir), 'utf8')) as { stepId?: unknown }
      return typeof raw.stepId === 'string' ? raw.stepId : null
    } catch {
      return null
    }
  }

  private clearJournal(shadowDir: string): void {
    try {
      rmSync(this.journalPath(shadowDir), { force: true })
      fsyncDir(shadowDir)
      rmSync(join(shadowDir, 'op.applied'), { force: true })
    } catch (err) {
      this.log('Could not remove the finished operation record', err)
    }
  }

  /** The copy a crash left beside a file it was about to restore. It would count as the user's and block a later redo. */
  private removeCrashLeftovers(step: StoredStep, paths: string[]): void {
    try {
      const root = realpathSync(step.cwd)
      const base = this.realBase()
      if (!step.rootId || root !== step.cwd || !sameRoot(step, root)) return
      for (const dir of new Set(paths.map((path) => path.slice(0, path.lastIndexOf('/') + 1)))) {
        if (dir) {
          const folder = this.gate(root, base, dir.slice(0, -1))
          if (!folder.ok || !folder.st?.isDirectory()) continue
        }
        for (const name of readdirSync(join(root, dir))) {
          if (!RESTORE_TMP.test(name)) continue
          const g = this.gate(root, base, `${dir}${name}`)
          if (g.ok && (g.st?.isFile() || g.st?.isSymbolicLink())) unlinkSync(g.abs)
        }
      }
    } catch (err) {
      this.log('Could not remove what an unfinished restore left', err)
    }
  }

  /** After a crash (or a failed history save) an unfinished roll back or redo is made redoable from its journal. */
  private reconcileJournal(shadowDir: string): void {
    const file = this.journalPath(shadowDir)
    if (!existsSync(file)) return
    let journal: Journal
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<Journal>
      if ((raw.kind !== 'rollback' && raw.kind !== 'redo') || typeof raw.stepId !== 'string' || !Array.isArray(raw.paths)) throw new Error('bad shape')
      journal = {
        v: raw.v === 2 ? 2 : 1,
        kind: raw.kind,
        stepId: raw.stepId,
        opId: String(raw.opId ?? ''),
        paths: raw.paths.filter(isSafeRelativePath),
        rewoundBefore: Array.isArray(raw.rewoundBefore) ? raw.rewoundBefore.filter(isSafeRelativePath) : [],
        pre: String(raw.pre ?? ''),
        startedAt: Number(raw.startedAt) || 0,
        ...(Number.isFinite(raw.since?.at) && isOrder(raw.since?.order) ? { since: raw.since } : {})
      }
    } catch (err) {
      this.log(`The operation record ${file} is unreadable`, err)
      try {
        renameSync(file, `${file}.corrupt-${Date.now()}`)
      } catch {
        // leave it
      }
      return
    }
    const step = this.allSteps.get(journal.stepId)
    if (step && step.shadowDir === shadowDir) {
      this.log(`Recovering an unfinished ${journal.kind} of "${step.label}" (${journal.paths.length} files)`)
      step.partial = true
      step.partialDirection = journal.kind
      if (journal.kind === 'rollback') {
        // Older journals only recorded the plan. New ones also record each write just before it
        // happens, so a path the user restored during rollback never becomes ours to delete.
        let applied = journal.paths
        if (journal.v === 2) {
          const records = new Set<string>()
          try {
            const lines = readFileSync(join(shadowDir, 'op.applied'), 'utf8').split('\n')
            for (const line of lines.slice(0, -1)) records.add(line)
          } catch (err) {
            if (errCode(err) !== 'ENOENT') this.log('Could not read the recorded rollback writes', err)
          }
          applied = journal.paths.filter((path) => records.has(writeRecord(journal.opId, path)) && !records.has(writeRecord(journal.opId, path, true)))
        }
        // A retry replaces the first journal even if its history save failed.
        // The new journal carries the actual rewind set at the start of that retry.
        step.rewoundPaths = [...new Set([...journal.rewoundBefore, ...applied])]
      } else step.rewoundPaths = journal.rewoundBefore
      this.removeCrashLeftovers(step, journal.paths)
      // A crash before the first recorded write leaves only a retry, not a redo.
      step.rolledBack = journal.kind === 'redo' || step.rewoundPaths.length > 0
      if (journal.kind === 'rollback') {
        step.rolledBackAt = journal.since?.at
        step.rolledBackOrder = journal.since?.order
      }
      this.finishedOps.add(shadowDir)
      this.saveSteps(shadowDir)
      return
    }
    this.clearJournal(shadowDir)
  }

  private async restore(step: StoredStep, dir: 'rollback' | 'redo', { deleteAll, retry, look, agreed }: RestoreHow): Promise<RollbackResult> {
    const verb = dir === 'rollback' ? 'rewound' : 'restored'
    const refuse = (reason: string): RollbackResult => ({
      stepId: step.id,
      files: step.files.map((f) => ({ path: f.path, added: f.added, removed: f.removed, action: 'kept' as const, note: reason })),
      verified: false,
      summary: reason,
      refused: reason,
      direction: dir
    })
    const rewound = new Set(step.rewoundPaths ?? [])
    const restored = new Set(step.partialDirection === 'redo' ? step.restoredPaths : undefined)
    const existed = new Set(step.existedPaths ?? [])
    const leftOut = new Set(step.leftOutPaths ?? [])

    if (step.failed || step.unprotected) return refuse(step.blockedReason ?? step.failed ?? step.unprotected ?? 'This step cannot be restored.')
    if (step.shared) return refuse(step.blockedReason ?? SHARED_REASON)
    if (!step.rootId) {
      return refuse('This step was recorded by an older version of Regatta, which did not save the identity of the project folder, so it cannot be restored safely.')
    }
    const done = dir === 'rollback' && step.rolledBack && !step.partial
    if (done && !retry && !step.laterPaths?.length) {
      return {
        stepId: step.id,
        files: step.files.map((f) => ({
          path: f.path,
          added: f.added,
          removed: f.removed,
          action: rewound.has(f.path) ? ('rewound' as const) : ('kept' as const),
          note: rewound.has(f.path) ? '' : 'not rolled back'
        })),
        verified: false,
        summary: 'Already rolled back. Nothing changed.',
        refused: 'Already rolled back. Nothing changed.',
        direction: dir
      }
    }
    if (dir === 'redo' && !step.rolledBack) {
      return {
        stepId: step.id,
        files: step.files.map((f) => ({ path: f.path, added: f.added, removed: f.removed, action: 'kept' as const, note: 'not rolled back' })),
        verified: false,
        summary: 'This step is not rolled back. Nothing to redo.',
        refused: 'This step is not rolled back. Nothing to redo.',
        direction: dir
      }
    }

    // One operation record per folder: an earlier operation must be in the saved history before another step is changed.
    const earlier = this.pendingJournalStep(step.shadowDir)
    if (earlier && earlier !== step.id && !this.saveSteps(step.shadowDir)) {
      return refuse(
        `An earlier roll back or redo in this folder could not be saved in ${step.shadowDir} yet. Make sure that Regatta can read and write there and that the disk has room, then try again. Keep Regatta open until then.`
      )
    }
    // Only now: a restart loses the steps that are not saved.
    if (earlier && earlier !== step.id && this.pendingJournalStep(step.shadowDir)) {
      return refuse('An earlier roll back or redo in this folder is not recorded yet. Restart Regatta to recover it, then try again.')
    }

    let root: string
    let folder: string
    let base: string
    let rootId: string | null
    try {
      root = realpathSync(step.cwd)
      folder = onDisk(root)
      base = this.realBase()
      rootId = sameRoot(step, root)
      if (root !== step.cwd || !rootId) {
        return refuse('Nothing was changed: the project folder is not the one this step was recorded in (it was moved, replaced or is now a link).')
      }
    } catch (err) {
      if (err instanceof CheckpointError) return refuse(`Nothing was changed: ${err.message}`)
      return refuse(`Nothing was changed: the folder ${step.cwd} cannot be read (${errText(err)}).`)
    }
    if (isInside(base, folder)) return refuse("Nothing was changed: this folder is inside Regatta's checkpoint storage.")
    if (this.anyActive(folder)) return refuse(ACTIVE_REASON)

    const ctx = this.ctxFor(root, step.shadowDir, base)
    ctx.rootId = rootId
    const fromSha = dir === 'rollback' ? step.end : step.start
    const toSha = dir === 'rollback' ? step.start : step.end
    const outcome = new Map<string, RollbackFile>()
    const note = (f: StepFile, action: RollbackFile['action'], text: string, error = false): void => {
      const entry: RollbackFile = { path: f.path, added: f.added, removed: f.removed, action, note: text }
      if (error) entry.error = true
      outcome.set(f.path, entry)
    }

    // Which files this request may touch.
    const candidates: StepFile[] = []
    const earlierRedo: StepFile[] = []
    for (const f of step.files) {
      if (dir === 'rollback' || !step.rewoundPaths || rewound.has(f.path)) candidates.push(f)
      else if (restored.has(f.path)) earlierRedo.push(f)
      else note(f, 'kept', 'not rolled back')
    }

    // Older versions kept the files of a roll back here; now each has its own folder and `sweepScratch` removes leftovers.
    rmSync(join(step.shadowDir, 'tmp'), { recursive: true, force: true })
    const opId = randomBytes(6).toString('hex')
    const tmpDir = this.scratch(ctx, 'roll-back')
    let eligible: PlanItem[] = []
    // Files kept only because a program has them open: the step stays retryable for them.
    const busy = new Set<string>()
    try {
      // ---- plan: lookups only, nothing is written ----
      let fromTree: Map<string, TreeEntry>
      let toTree: Map<string, TreeEntry>
      // Only for another try of a roll back.
      let left = new Map<string, TreeEntry>()
      let others: Map<string, OtherVersion[]>
      try {
        const paths = candidates.map((f) => f.path)
        const treePaths = [...new Set(paths.flatMap((path) => unicodeSpellings(path)))]
        fromTree = await this.lookupTree(ctx, fromSha, treePaths)
        toTree = await this.lookupTree(ctx, toSha, treePaths)
        if (done || (dir === 'rollback' && step.partialDirection === 'rollback')) left = await this.leftBehind(ctx, step, toTree)
        others = await this.otherVersions(ctx, step, dir, candidates)
        // A previous try restored these files. Check what is still there for the result, but never write them again.
        const previous = await this.lookupTree(ctx, toSha, [...new Set(earlierRedo.flatMap((f) => unicodeSpellings(f.path)))])
        for (const f of earlierRedo) {
          const g = this.gate(root, base, f.path)
          const target = previous.get(f.path)!
          const cur = g.ok ? await this.describeCurrent(ctx, g) : null
          // As when it was read back after the redo: a folder that held only a nested repository is not made again.
          const same = cur ? entryMatches(cur, target) || (target.kind === 'dir' && cur.kind === 'absent') : !g.ok && g.absent && target.kind === 'absent'
          if (same) note(f, 'restored', '')
          else note(f, 'kept', g.ok ? 'it changed after the redo' : `not touched: ${g.reason}`)
        }
      } catch (err) {
        return refuse(`Nothing was changed: Regatta could not read this checkpoint (${errText(err)}).`)
      }
      // A file and the contents of a folder at the same name must change together.
      // Plan the parent first so we never look through a link that is about to go.
      const replacements = new Map<string, string>()
      for (const { path } of candidates) {
        for (let i = path.length; i > 0; i = path.lastIndexOf('/', i - 1)) {
          const p = path.slice(0, i)
          const kinds = [fromTree.get(p)?.kind, toTree.get(p)?.kind]
          if (kinds.includes('dir')) {
            replacements.set(path, p)
            break
          }
        }
      }
      /** The step whose version of the file is on disk now, among those this operation must not pass over. */
      const ownerOf = (path: string, cur: Current): OtherVersion | undefined => {
        const oid = cur.kind === 'absent' ? null : 'oid' in cur ? cur.oid : cur.kind
        const same = others.get(path)!.filter((v) => v.oid === undefined || v.oid === oid)
        return same.find((v) => !v.undone) ?? same[0]
      }
      const aliasedEntry = (tree: Map<string, TreeEntry>, path: string): { path: string; entry: FileTreeEntry } | undefined => {
        for (const spelling of unicodeSpellings(path)) {
          if (spelling === path) continue
          const entry = tree.get(spelling)
          if (entry?.kind === 'file' || entry?.kind === 'symlink') return { path: spelling, entry }
        }
        return undefined
      }
      const nameOf = this.folderNames()
      const keepForLater = (f: StepFile, later: StoredStep): void => {
        note(f, 'kept', LATER_STEP)
        const elsewhere = nameOf(later.cwd) !== folder
        outcome.get(f.path)!.later = { label: later.label, endedAt: later.endedAt, ...(elsewhere ? { folder: later.cwd } : {}) }
      }
      /** Redo: files that were kept and are not as the step had left them, so there is something to redo later. */
      const toRedo = new Set<string>()
      // A later step can replace the file with a folder, or remove it when replacing a parent.
      // These paths leave the plan before the usual check for a later version. Retry must still have them.
      const laterReplacement = (f: StepFile, current: Current): boolean => {
        const owner = ownerOf(f.path, current)
        if (!owner || owner.undone) return false
        keepForLater(f, owner.step)
        if (dir === 'redo') toRedo.add(f.path)
        return true
      }
      const inFolder = (parent: string): StepFile[] => candidates.filter((f) => replacements.get(f.path) === parent)
      const parentFirst = (f: StepFile): number => Number(replacements.get(f.path) !== f.path)
      if (replacements.size) candidates.sort((a, b) => parentFirst(a) - parentFirst(b))
      const leaves = new Set<string>()
      // Names where the folder or file that belongs there is back already: its files are looked at one by one.
      const settled = new Set<string>()
      // Nested repositories: a checkpoint cannot bring them back, so nothing waits for them.
      const repos = new Set<string>()
      // Rewound by the first try and different now. They stay rewound for Redo, but this try does not claim them.
      const since = new Set<string>()
      // Kept because of something the user can move away: Retry finishes these.
      const held = new Set<string>()
      const heldBack = new Map<string, string>()
      // Files the step left behind and a folder replaced: moving the folder away is not enough, the file must be back too.
      const fileBack = new Set<string>()
      const holdBack = (path: string, why: string): void => void heldBack.set(path, `${path} ${why.replace('not touched: ', '')}`)
      // A crash can leave only one of two Unicode spellings in the journal. On a folding disk that one write did both.
      const rewoundHere = (path: string): boolean =>
        rewound.has(path) ||
        unicodeSpellings(path).some((other) => other !== path && rewound.has(other) && sameDiskEntry(root, path, other))
      mkdirSync(tmpDir, { recursive: true })
      let n = 0
      for (const f of candidates) {
        const from = fromTree.get(f.path)!
        const to = toTree.get(f.path)!
        if (from.kind === 'gitlink' || to.kind === 'gitlink') {
          note(f, 'kept', 'not touched: this is a folder or a nested git repository')
          repos.add(f.path)
          continue
        }
        const parent = replacements.get(f.path)
        const was = left.get(f.path)
        // Under a file or link there are no workspace children. applyOne checks the real
        // path again after the parent has gone, including on a retry after interruption.
        const g = parent && leaves.has(parent)
          ? { ok: true as const, abs: join(root, f.path), st: null }
          : this.gate(root, base, f.path)
        if (!g.ok) {
          // A disk error is not the user's doing: stop before anything is changed.
          if (g.operational) return refuse(`Nothing was changed: ${f.path}: ${g.reason}.`)
          if (g.absent && was?.kind === 'absent') {
            note(f, verb, '')
            continue
          }
          if (g.absent && !was && !parent && laterReplacement(f, { kind: 'absent' })) continue
          note(f, 'kept', `not touched: ${g.reason}`)
          if (dir === 'redo' && g.reason === RENAMED) toRedo.add(f.path)
          if (was) since.add(f.path)
          continue
        }
        // One file that cannot be read must not stop the roll back of the others. If the user removed it, nothing is lost.
        if (dir === 'rollback' && leftOut.has(f.path) && !rewound.has(f.path) && g.st) {
          const why = step.skipped?.find((s) => s.path === f.path)?.reason
          note(f, 'kept', `not touched: checkpoints left it out${why ? ` (${why})` : ''}`)
          continue
        }
        let cur: Current
        // For the name of a folder: which of the files that belong in it are there.
        let back: { all: boolean; some: boolean } | null = null
        let agents = false
        try {
          cur = await this.describeCurrent(ctx, g)
          if (parent === f.path && cur.kind === 'dir') {
            if (to.kind === 'dir' && !was) back = await this.filesBack(ctx, parent, inFolder(parent), toTree)
            if (from.kind === 'dir' && was) agents = (await this.filesBack(ctx, parent, inFolder(parent), fromTree))?.all === true
          }
        } catch (err) {
          if (err instanceof ChangedWhileReading) {
            note(f, 'kept', 'you edited it since')
            if (was) since.add(f.path)
            continue
          }
          // A git or disk failure is not a user edit: stop before anything is changed.
          return refuse(`Nothing was changed: Regatta could not check ${f.path} (${errText(err)}).`)
        }
        if (step.partial && to.kind === 'absent' && rewoundHere(f.path)) {
          const alias = aliasedEntry(toTree, f.path)
          if (alias && sameDiskEntry(root, f.path, alias.path) && entryMatches(cur, alias.entry)) {
            note(f, verb, '')
            continue
          }
        }
        let expectedFrom = from
        if (from.kind === 'absent' && cur.kind !== 'absent') {
          const start = aliasedEntry(fromTree, f.path)
          if (start && entryMatches(cur, start.entry) && sameDiskEntry(root, f.path, start.path)) expectedFrom = start.entry
        }
        if (parent === f.path && (cur.kind === 'file' || cur.kind === 'symlink')) leaves.add(parent)
        if (parent && settled.has(parent) && to.kind === 'absent' && cur.kind === 'absent' && !rewound.has(f.path)) {
          note(f, 'kept', ALREADY_BACK)
          continue
        }
        if (was) {
          // The first try rewound this. Its part is done if that is still there, by content. A folder with nothing
          // recorded left in it may be gone.
          const same = entryMatches(cur, was) || (was.kind === 'dir' && cur.kind === 'absent') || (to.kind !== 'dir' && entryMatches(cur, to))
          // The version of the step was put back, or a crash came between the record and the write: rewind it again.
          // Not when an older step was rolled back here too, as that would bring back what it undid.
          const again = sameEntry(was, to) && !(parent && since.has(parent)) &&
            (parent === f.path && from.kind === 'dir' ? cur.kind === 'absent' || agents : entryMatches(cur, from))
          // The folder was to come back, but not all of its files did, and now something else has its name.
          const unfinished = parent === f.path && inFolder(parent).some((o) => !left.has(o.path) && !repos.has(o.path))
          if (!same && !again && unfinished) {
            note(f, 'kept', 'you edited it since')
            continue
          }
          if (same || !again) {
            if (parent === f.path) settled.add(parent)
            if (!same) since.add(f.path)
            note(f, same ? verb : 'kept', same ? '' : CHANGED_SINCE)
            if (!same) outcome.get(f.path)!.since = true
            continue
          }
        } else if (cur.kind !== 'absent' && entryMatches(cur, to) && !entryMatches(cur, from)) {
          // What belongs here is here. After an unfinished redo that is our own work. Otherwise the user has put it
          // back: it must not count as ours, or a later redo could delete their file. A folder is compared by its files.
          const ours = step.partial && rewoundHere(f.path)
          if (to.kind !== 'dir' ? ours || parent : back && (ours || back.some)) {
            if (parent === f.path) settled.add(parent)
            note(f, ours ? verb : 'kept', ours ? '' : to.kind === 'dir' ? FOLDER_BACK : ALREADY_BACK)
            continue
          }
        } else if (step.partial && rewound.has(f.path) && to.kind === 'absent' && cur.kind === 'absent') {
          note(f, verb, '')
          continue
        }
        if (cur.kind === 'dir' && from.kind !== 'dir') {
          if (!parent && laterReplacement(f, cur)) continue
          note(f, 'kept', 'not touched: a folder is in the way')
          // An empty or wholly ignored folder has no tree. We cannot remove it or
          // call the file underneath it restored. Let the user move it and try again.
          if (to.kind === 'file' || to.kind === 'symlink') {
            held.add(f.path)
            if (from.kind !== 'absent') fileBack.add(f.path)
            holdBack(f.path, 'was not restored: a folder is in the way')
          }
          continue
        }
        if (cur.kind === 'other') {
          note(f, 'kept', 'not touched: this is not a regular file')
          continue
        }
        // In a replacement, what had to go may be gone already: that is in nobody's way.
        const gone = parent !== undefined && cur.kind === 'absent'
        const owner = ownerOf(f.path, cur)
        if (dir === 'redo' && !entryMatches(cur, to) && (owner || !entryMatches(cur, expectedFrom))) toRedo.add(f.path)
        if (!entryMatches(cur, expectedFrom) && !gone) {
          if (owner?.undone) {
            return refuse(`Nothing was changed: "${owner.step.label}" came before this step, changed ${f.path} too and is rolled back. Redo that step first.`)
          }
          if (owner) keepForLater(f, owner.step)
          else note(f, 'kept', 'you edited it since')
          continue
        }
        // It is as this step left it, but a later step made it so. That step's work would go without a word.
        if (owner && !owner.undone) {
          keepForLater(f, owner.step)
          if (was) since.add(f.path)
          continue
        }
        if (cur.kind === 'file' || cur.kind === 'symlink') {
          const attributes = attributeProblem(g.abs, cur.kind === 'symlink')
          if (attributes) {
            note(f, 'kept', attributes)
            continue
          }
        }
        // Missing from the start snapshot does not prove a file is the step's: one an ignore rule kept out
        // of it (a rule the step then removed) was already here, so it is never deleted.
        if (dir === 'rollback' && to.kind === 'absent' && existed.has(f.path)) {
          note(f, 'kept', 'not touched: it was here before this step began')
          continue
        }
        const item: PlanItem = { file: f, from: gone && from.kind !== 'dir' ? { kind: 'absent' } : expectedFrom, to, cur }
        if (to.kind === 'file' || to.kind === 'symlink') {
          item.extracted = join(tmpDir, String(n++))
          try {
            await this.extractBlob(ctx, to.oid, to.size, item.extracted)
          } catch (err) {
            return refuse(`Nothing was changed: Regatta could not read the saved copy of ${f.path} (${errText(err)}).`)
          }
        }
        eligible.push(item)
      }

      // ---- Unicode spellings are separate in git, but sometimes one entry on this disk ----
      // Never guess from the operating system: dev+ino decides, and only while the entry is there.
      const protectedForms = new Map<string, StepFile[]>()
      const itemsByForm = new Map<string, PlanItem[]>()
      for (const f of candidates) {
        const said = outcome.get(f.path)
        if (said?.action === 'kept' && said.note !== ALREADY_BACK && said.note !== FOLDER_BACK) {
          const key = f.path.normalize()
          protectedForms.set(key, [...(protectedForms.get(key) ?? []), f])
        }
      }
      for (const item of eligible) {
        const key = item.file.path.normalize()
        itemsByForm.set(key, [...(itemsByForm.get(key) ?? []), item])
      }
      const keepShared = new Set<PlanItem>()
      for (const item of eligible) {
        const key = item.file.path.normalize()
        const group = itemsByForm.get(key) ?? []
        const kept = (protectedForms.get(key) ?? []).find((f) => f.path !== item.file.path && sameDiskEntry(root, f.path, item.file.path))
        const conflict = group.find(
          (other) =>
            other !== item && (other.to.kind === 'file' || other.to.kind === 'symlink') && (item.to.kind === 'file' || item.to.kind === 'symlink') &&
            !sameEntry(other.to, item.to) && sameDiskEntry(root, other.file.path, item.file.path)
        )
        if (!kept && !conflict) continue
        note(item.file, 'kept', kept ? `not touched: the same file is kept as ${kept.path}` : 'not touched: the disk cannot hold both spellings of this name')
        keepShared.add(item)
      }
      if (keepShared.size) eligible = eligible.filter((item) => !keepShared.has(item))

      // Before a path is unlinked, the target may hold another spelling of this same entry.
      for (const item of eligible) {
        if (item.to.kind !== 'absent') continue
        const target = aliasedEntry(toTree, item.file.path)
        if (!target) continue
        item.aliasTarget = { ...target }
        item.aliasTarget.extracted = join(tmpDir, String(n++))
        try {
          await this.extractBlob(ctx, target.entry.oid, target.entry.size, item.aliasTarget.extracted)
        } catch (err) {
          return refuse(`Nothing was changed: Regatta could not read the saved copy of ${target.path} (${errText(err)}).`)
        }
      }

      // ---- programs that have a file open for writing would lose what they write into the replaced file ----
      const existing = eligible.filter((i) => i.cur.kind === 'file').map((i) => join(root, ...i.file.path.split('/')))
      if (existing.length > 0) {
        let writers: Set<string>
        try {
          writers = await writersOf(existing)
        } catch (err) {
          return refuse(`Nothing was changed: Regatta could not check which programs have these files open (${errText(err)}).`)
        }
        if (writers.size > 0) {
          for (const item of eligible) {
            if (writers.has(join(root, ...item.file.path.split('/')))) {
              note(item.file, 'kept', OPEN_WRITER)
              busy.add(item.file.path)
            }
          }
          eligible = eligible.filter((i) => !writers.has(join(root, ...i.file.path.split('/'))))
        }
      }

      if (replacements.size) {
        // A folder and the file that took its place change together or not at all. What stands in the way of one of
        // them keeps the whole group, and only that group.
        const groups = new Map<string, StepFile[]>()
        for (const f of candidates) {
          const parent = replacements.get(f.path)
          if (!parent || repos.has(f.path)) continue
          if (settled.has(parent)) replacements.delete(f.path)
          else if (groups.has(parent)) groups.get(parent)!.push(f)
          else groups.set(parent, [f])
        }
        const keep = (parent: string, cause: string): void => {
          for (const f of groups.get(parent)!) {
            if (outcome.get(f.path)?.action === verb) continue
            if (!outcome.has(f.path)) note(f, 'kept', `not touched: it goes together with ${cause}`)
            held.add(f.path)
          }
          eligible = eligible.filter((i) => replacements.get(i.file.path) !== parent)
        }
        for (const [parent, files] of groups) {
          const kept = files.filter((f) => outcome.get(f.path)?.action === 'kept')
          // A program that has a file open is named by its own message.
          const cause = kept.find((f) => !busy.has(f.path)) ?? kept[0]
          if (!cause) continue
          // The user is told to move away what is in the way. A later step is rolled back instead.
          if (!busy.has(cause.path) && !outcome.get(cause.path)!.later) {
            const why = outcome.get(cause.path)!.note
            holdBack(parent, cause.path === parent ? `was kept: ${why}` : `was kept because of ${cause.path}: ${why}`)
          }
          keep(parent, cause.path)
        }
        const deleting = new Set(eligible.filter((i) => i.to.kind === 'absent').map((i) => i.file.path))
        for (const item of [...eligible]) {
          if (item.from.kind !== 'dir') continue
          const parent = item.file.path
          try {
            item.folders = this.replacementFolders(ctx, parent, step.files, deleting)
          } catch (err) {
            const why = errText(err)
            note(item.file, 'kept', `not touched: ${why}`)
            holdBack(parent, `was kept: ${why}`)
            keep(parent, parent)
            continue
          }
          item.from = { kind: 'absent' }
          item.cur = { kind: 'absent' }
        }
        // Remove a blocking file before making its children, and remove children before replacing a folder.
        eligible.sort((a, b) => Number(!!a.folders) - Number(!!b.folders))
      }

      const changes = new Map(eligible.map((i) => [i.file.path, i]))
      const unrecorded = changes.size > 0 ? this.unrecordedLater(step, dir) : undefined
      if (look) {
        const innerWork = changes.size > 0 ? this.innerWorkNotice(step, true) : undefined
        const files = step.files.map((f): RollbackFile => {
          const item = changes.get(f.path)
          if (item) return { ...f, action: verb, note: item.to.kind === 'absent' && item.cur.kind !== 'absent' ? 'will be deleted' : 'goes back' }
          const known = outcome.get(f.path)!
          return known.action === verb ? { ...known, action: 'kept', note: 'rolled back already' } : known
        })
        return { stepId: step.id, files, verified: false, summary: '', direction: dir, ...(unrecorded ? { unrecorded } : {}), ...(innerWork ? { innerWork } : {}) }
      }
      const seen = agreed && new Set(agreed)
      if (seen && [...changes.keys()].some((path) => !seen.has(path))) return refuse(OUT_OF_DATE)

      // Once a part of it is rolled back, the time of that counts. When it is not known, it stays so.
      const { at, order } = step.rolledBack ? { at: step.rolledBackAt, order: step.rolledBackOrder } : { at: Date.now(), order: this.nextOrder() }

      // ---- a pinned safety copy of everything about to be overwritten, and a durable record of the intent ----
      if (eligible.length > 0) {
        let pre: string
        let files: number
        try {
          ;({ sha: pre, files } = await this.snapshot(ctx, dir === 'rollback' ? 'before roll back' : 'before redo', refOf(step.id, `${dir === 'rollback' ? 'pre' : 'pre-redo'}-${opId}`)))
        } catch (err) {
          return refuse(`Nothing was changed: Regatta could not save a safety copy first (${errText(err)}).`)
        }
        if (this.anyActive(folder)) return refuse(ACTIVE_REASON)
        const deletes = eligible.filter((i) => (i.to.kind === 'absent' || i.to.kind === 'dir') && i.cur.kind !== 'absent').length
        const creates = eligible.filter((i) => i.to.kind !== 'absent' && i.to.kind !== 'dir' && i.cur.kind === 'absent').length
        // Right for an agent that began in an empty folder, but the worst that can happen if the record were wrong.
        if (dir === 'rollback' && !deleteAll && deletes > 0 && (files - deletes + creates) * 10 < files) {
          return { ...refuse(`This would delete ${deletes} of the ${files} files in this folder: when the step began, they were not there.`), deletes }
        }
        try {
          this.writeJournal(step.shadowDir, {
            v: 2,
            kind: dir,
            stepId: step.id,
            opId,
            paths: eligible.map((i) => i.file.path),
            rewoundBefore: [...rewound],
            pre,
            startedAt: Date.now(),
            ...(at !== undefined && order !== undefined ? { since: { at, order } } : {})
          })
        } catch (err) {
          return refuse(`Nothing was changed: Regatta could not record this operation first (${errText(err)}).`)
        }
      }

      // ---- apply: each file is re-checked right before it is written ----
      let failed = 0
      const applied: PlanItem[] = []
      const failedPaths = new Set<string>()
      // The line break in front keeps a line that a crash cut short from joining this one.
      const record = (path: string, refused = false): void =>
        appendFileSync(join(step.shadowDir, 'op.applied'), `\n${writeRecord(opId, path, refused)}\n`, { flush: true })
      const satisfied = new Set<string>()
      const written = new Set<string>()
      for (const item of eligible) {
        if (satisfied.has(item.file.path)) {
          applied.push(item)
          note(item.file, verb, '')
          continue
        }
        if (item.aliasTarget && written.has(item.aliasTarget.path)) item.aliasReady = true
        try {
          const parent = replacements.get(item.file.path)
          if (parent && parent !== item.file.path && outcome.get(parent)?.action === 'kept') throw new Error(`could not replace ${parent}`)
          const res = await this.applyOne(ctx, item, (change) => {
            if (dir === 'redo') return change()
            let written = false
            try {
              // The record comes first: a crash right after the write must still find it. Without it the file is not touched.
              record(item.file.path)
              const why = change()
              written = !why
              return why
            } finally {
              if (!written) {
                try {
                  record(item.file.path, true)
                } catch (err) {
                  this.log('Could not take back the record of a rollback write that did not happen', err)
                }
              }
            }
          })
          if (res === 'applied') {
            applied.push(item)
            note(item.file, verb, '')
            if (item.to.kind === 'file' || item.to.kind === 'symlink') written.add(item.file.path)
            if (item.aliasUsed && item.aliasTarget) satisfied.add(item.aliasTarget.path)
            for (const other of itemsByForm.get(item.file.path.normalize()) ?? []) {
              if (other !== item && sameEntry(other.to, item.to) && sameDiskEntry(root, other.file.path, item.file.path)) {
                satisfied.add(other.file.path)
              }
            }
          } else if (parent && res.kept !== OPEN_WRITER) {
            throw new Error(res.kept)
          } else {
            note(item.file, 'kept', res.kept)
            if (res.kept === OPEN_WRITER) busy.add(item.file.path)
          }
        } catch (err) {
          failed++
          failedPaths.add(item.file.path)
          note(item.file, 'kept', `could not be written: ${errText(err).replace(root, '.')}`, true)
        }
      }

      // ---- read every written file back; a file that cannot be confirmed leaves the operation retryable ----
      const unverified = new Set<string>()
      for (const item of applied) {
        try {
          // A restored file or link proves there can be no children under that name.
          // The parent is itself read back below. Never look through a restored link.
          const parent = replacements.get(item.file.path)
          if (parent && parent !== item.file.path && item.to.kind === 'absent' && outcome.get(parent)?.action === verb) continue
          const checkPath = item.aliasUsed && item.aliasTarget ? item.aliasTarget.path : item.file.path
          const wanted = item.aliasUsed && item.aliasTarget ? item.aliasTarget.entry : item.to
          const g = this.gate(root, base, checkPath)
          const cur = g.ok ? await this.describeCurrent(ctx, g) : null
          // A folder that held only a nested repository is not made again.
          if (!cur || !(entryMatches(cur, wanted) || (wanted.kind === 'dir' && cur.kind === 'absent'))) unverified.add(item.file.path)
        } catch {
          unverified.add(item.file.path)
        }
      }
      for (const path of unverified) {
        const f = outcome.get(path)
        if (f) f.note = 'written, but could not be read back to confirm'
      }

      // ---- bookkeeping ----
      const onlyHeld = held.size > 0 && failed === 0 && unverified.size === 0 && busy.size === 0
      // Files a redo left to a later step. They are still rolled back, so the redo is not over, unless that step never comes off.
      const waits = [...toRedo].filter((path) => outcome.get(path)?.later && others.get(path)!.every((v) => v.undone || canComeOff(v.step)))
      const partialNow = failed > 0 || unverified.size > 0 || busy.size > 0 || held.size > 0
      const doneNow = step.files.filter((f) => outcome.get(f.path)?.action === verb).map((f) => f.path)
      if (dir === 'redo' && (partialNow || waits.length > 0)) {
        step.restoredPaths = [...new Set([...restored, ...doneNow.filter((path) => !unverified.has(path))])]
      } else delete step.restoredPaths
      if (dir === 'rollback') {
        delete step.laterPaths
        const waiting = step.files.map((f) => f.path).filter((path) => outcome.get(path)?.later && !since.has(path))
        if (waiting.length > 0) step.laterPaths = waiting
        if (doneNow.length + since.size > 0) {
          step.rolledBack = true
          step.rolledBackAt = at
          step.rolledBackOrder = order
          step.rewoundPaths = step.files.map((f) => f.path).filter((path) => since.has(path) || outcome.get(path)?.action === verb)
          if (partialNow) {
            step.partial = true
            step.partialDirection = 'rollback'
          } else {
            delete step.partial
            delete step.partialDirection
          }
        } else {
          step.rolledBack = false
          delete step.rewoundPaths
          delete step.rolledBackAt
          delete step.rolledBackOrder
          // Nothing was applied, but a failure that Retry can fix must stay visible, with its direction.
          if (partialNow) {
            step.partial = true
            step.partialDirection = 'rollback'
          } else {
            delete step.partial
            delete step.partialDirection
          }
        }
      } else if (!partialNow && doneNow.length === 0 && toRedo.size > 0) {
        // Nothing came back, so it is still rolled back, and the redo can follow when what is in the way is gone.
        // A try before this one can have asked for Retry. That stays, unless a nested repository took the place of the
        // file: then nothing will bring it back.
        if (waits.length === 0 && [...toRedo].every((path) => others.get(path)!.some((v) => v.oid === 'gitlink'))) {
          delete step.partial
          delete step.partialDirection
        }
      } else if (partialNow || waits.length > 0) {
        step.rolledBack = true
        step.partial = true
        step.partialDirection = 'redo'
        step.rewoundPaths = [...new Set([...failedPaths, ...unverified, ...busy, ...held, ...waits])]
      } else {
        step.rolledBack = false
        delete step.partial
        delete step.partialDirection
        delete step.rewoundPaths
        delete step.rolledBackAt
        delete step.rolledBackOrder
        delete step.laterPaths
      }
      this.finishedOps.add(step.shadowDir)
      const saved = this.saveSteps(step.shadowDir)
      this.deps.emitChanged(step.sessionId)

      const results = step.files.map((f) => outcome.get(f.path)!).filter(Boolean)
      const affected = results.filter((f) => f.action === verb)
      const added = affected.reduce((sum, f) => sum + f.added, 0)
      const removed = affected.reduce((sum, f) => sum + f.removed, 0)
      const head = dir === 'rollback' ? 'Rewound' : 'Restored'
      let summary = `${head} ${affected.length} of ${results.length} files +${added} -${removed}`
      if (failed > 0) summary += ` (${failed} could not be written; use Retry)`
      if (unverified.size > 0) summary += ` (${unverified.size} could not be confirmed; use Retry)`
      if (busy.size > 0) summary += ` (${busy.size} open in a program; close it, then use Retry)`
      const texts = [...heldBack.values()]
      if (texts.length > 3) texts.splice(3, texts.length, `${texts.length - 3} more like this`)
      const nameList = (paths: string[]): string => {
        if (paths.length === 1) return paths[0]!
        if (paths.length === 2) return `${paths[0]} and ${paths[1]}`
        return `${paths.slice(0, -1).join(', ')} and ${paths[paths.length - 1]}`
      }
      const putBackPaths = [...heldBack.keys()].filter((path) => fileBack.has(path))
      const putBack =
        putBackPaths.length === 0
          ? ''
          : putBackPaths.length === heldBack.size
            ? heldBack.size === 1
              ? ' and put the file back'
              : ' and put the files back'
            : ` and put ${nameList(putBackPaths)} back`
      const stays = texts.length > 0 ? `${texts.join('; ')}. Move ${heldBack.size === 1 ? [...heldBack.keys()][0] : 'them'} away${putBack}` : ''
      if (stays) summary += ` (${stays}, then use Retry)`
      if (!saved) summary += ' (the history could not be saved; Regatta tries again after the next step)'
      const result: RollbackResult = { stepId: step.id, files: results, verified: !partialNow && waits.length === 0 && saved, summary, direction: dir }
      if (unrecorded && applied.length > 0) result.unrecorded = unrecorded
      if (dir === 'rollback' && applied.length > 0) {
        const innerWork = this.innerWorkNotice(step, false)
        if (innerWork) result.innerWork = innerWork
      }
      if (onlyHeld && saved) result.heldBack = stays
      return result
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  }
}
