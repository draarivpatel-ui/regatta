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
// - Steps of two agents that may both have changed files at the same time are marked shared and are never rolled back.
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
  writeFileSync,
  writeSync,
  type Stats
} from 'node:fs'
import { rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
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
/** What git flushes to the disk. pack-metadata is the index of a pack: without it the objects in the pack cannot be found. */
const FSYNC = 'objects,pack-metadata,reference,index'
/** A lock or an unfinished pack that no program has open counts as left behind from this age on. */
const LEFT_BEHIND_MS = 60_000
/** A folder that could not be recorded in time is tried again this long after. */
const TOO_BIG_RETRY_MS = 10 * 60_000
const TOO_BIG_REASON =
  'Regatta could not record this folder in time. It has very many or very large files, or this computer was very busy. Regatta tries again in the background now and then'
/** Marks a store made for a pane that has had no step yet. The time it was changed is when a pane was last opened there. */
const UNUSED_MARK = 'unused.txt'
const UNUSED_MS = 7 * 24 * 60 * 60_000
/** Folders that hold dependencies or build output; they are never snapshotted. */
const SKIP_FOLDERS = ['node_modules', 'dist', 'build', '.next', 'target']
/** The id git gives a tree without files. */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
const MAX_SKIPPED_RECORDED = 100
const SKIPPED_KINDS: unknown[] = ['size', 'unreadable', 'repository', 'folder']
/** Shadow repository attributes: store raw bytes whatever the project's .gitattributes asks for. */
const RAW_ATTRIBUTES = '* -text -eol -filter -ident -working-tree-encoding\n'
const EXEC_BITS_SUPPORTED = process.platform !== 'win32'
const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null'

const OPEN_WRITER = 'a program has this file open'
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
  /** Steps of other sessions in a related folder whose agents may have changed files while this one ran. */
  others: Set<OpenStep>
  /**
   * The user still writes the prompt, and the agent waits for it. It changes nothing, so this step takes nothing from another
   * one and leaves no record. These are the steps that ran meanwhile: its snapshot is of no use once one of them is over.
   */
  toCome: Set<OpenStep> | null
  /** Its snapshot cannot be the start of the turn: it failed, or a roll back came after it. */
  stale?: boolean
  /** Settles once the opening snapshot is there. */
  ready?: Promise<void>
  /** The agent waited for its prompt and got it after the snapshot, so whatever it changed is in the step. */
  rested: boolean
  skipped: LeftOut[]
  /** What was on disk but left out of the start snapshot (ignored files, `dir/` for ignored folders). */
  unrecorded?: Set<string>
  /** Device and inode of the workspace folder when the step registered. */
  rootId: string
  /** Set when the opening snapshot failed or was too slow: the step is recorded but never restorable. */
  unprotected: string | null
  /** The turn is over: its end is being recorded, or the next step has begun. */
  over?: boolean
  /** Set when the step could not even be registered (storage inside the workspace, unreadable folder). */
  refusal?: CheckpointError
}

interface StoredStep extends CheckpointStep {
  cwd: string
  shadowDir: string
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

interface RunOptions {
  cwd: string
  env: NodeJS.ProcessEnv
  timeoutMs: number
  input?: Buffer | string
  /** Send stdout straight into this open file descriptor (used to stream big blobs to disk). */
  outFd?: number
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

/** Runs git and resolves with stdout. Rejects on a non-zero exit, a spawn error or a timeout. */
function runGit(args: string[], sub: string, opts: RunOptions): Promise<Buffer> {
  return new Promise((done, fail) => {
    let child
    try {
      child = spawn('git', args, {
        cwd: opts.cwd,
        env: opts.env,
        stdio: [opts.input !== undefined ? 'pipe' : 'ignore', opts.outFd ?? 'pipe', 'pipe']
      })
    } catch (err) {
      fail(err)
      return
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
        setTimeout(stopped, KILL_GRACE_MS)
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
    child.on('error', (err) => finish(err))
    child.stdout?.on('data', (chunk: Buffer) => {
      outBytes += chunk.length
      if (outBytes > MAX_GIT_OUTPUT) {
        child.kill('SIGKILL')
        finish(new Error(`git ${sub} produced too much output`))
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
    child.on('close', (code) => {
      if (code === 0) {
        finish(null, Buffer.concat(out))
        return
      }
      const msg = Buffer.concat(errChunks).toString('utf8').trim()
      finish(new Error(msg || `git ${sub} failed (exit ${code})`))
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

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return errCode(err) !== 'ESRCH'
  }
}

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

/** Escapes a path so it matches exactly one entry in an ignore file. */
function excludePattern(p: string): string {
  let out = ''
  for (const ch of p) out += /[\\*?[\]]/.test(ch) ? `\\${ch}` : ch
  if (/^[!#]/.test(out)) out = `\\${out}`
  return `/${out.replace(/ +$/, (spaces) => '\\ '.repeat(spaces.length))}`
}

const refOf = (id: string, role: string): string => `refs/regatta/s/${id}/${role}`
/** Failed and unprotected records kept per workspace; they carry no snapshots worth keeping. */
const MAX_FAILED_RECORDS = 20

/** A file that is being hashed was written to by someone else: a real conflict, not a failure. */
class ChangedWhileReading extends Error {}

function rootIdOf(root: string): string {
  const st = statSync(root)
  return `${st.dev}:${st.ino}`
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
}

/** What another step left in a file: its blob, null for no file, or undefined when git cannot be asked by this name. */
interface OtherVersion {
  step: StoredStep
  /** What the other step did to this file is rolled back. */
  undone: boolean
  oid: string | null | undefined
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
const isUnrecorded = (step: StoredStep): boolean => step.failed !== undefined || (step.unprotected !== undefined && !step.skippedChanged)

/** Whether a roll back of this step is on offer at all. */
const canComeOff = (step: StoredStep): boolean =>
  !step.shared && !step.blockedReason && step.failed === undefined && step.unprotected === undefined && step.rootId !== undefined

interface Registration extends OpenStep {}

/** A line in op.applied: a rollback is about to write this path or, with `refused`, did not write it after all. */
function writeRecord(opId: string | undefined, path: string, refused = false): string {
  return JSON.stringify(refused ? [opId, path, 'refused'] : [opId, path])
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
  /** Stores whose snapshot took too long, and when (on the clock that never jumps) to try again. Infinity while a try runs. */
  private readonly tooBig = new Map<string, number>()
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

  private readonly maxSteps: number
  private readonly maxFileBytes: number
  private readonly gitTimeoutMs: number
  private readonly retryDelayMs: number
  private readonly gcAfterDrops: number
  private readonly maxFailedRecords: number

  constructor(private readonly deps: CheckpointsDeps) {
    this.maxSteps = deps.maxSteps ?? DEFAULT_MAX_STEPS
    this.maxFileBytes = deps.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES
    this.gitTimeoutMs = deps.gitTimeoutMs ?? DEFAULT_GIT_TIMEOUT_MS
    this.retryDelayMs = deps.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS
    this.gcAfterDrops = deps.gcAfterDrops ?? DEFAULT_GC_AFTER_DROPS
    this.maxFailedRecords = deps.maxFailedRecords ?? MAX_FAILED_RECORDS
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
    mkdirSync(shadowDir)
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

  private git(
    ctx: Ctx,
    args: string[],
    extra: { cfg?: string[]; env?: NodeJS.ProcessEnv; input?: Buffer | string; outFd?: number; timeoutMs?: number; signal?: AbortSignal; warnings?: RunOptions['warnings'] } = {}
  ): Promise<Buffer> {
    return runGit([...ctx.cfg, ...(extra.cfg ?? []), ...args], args[0] ?? 'command', {
      cwd: ctx.root,
      env: extra.env ? { ...ctx.env, ...extra.env } : ctx.env,
      timeoutMs: extra.timeoutMs ?? this.gitTimeoutMs,
      input: extra.input,
      outFd: extra.outFd,
      signal: extra.signal,
      warnings: extra.warnings
    })
  }

  private async gitText(ctx: Ctx, args: string[], extra: { cfg?: string[]; env?: NodeJS.ProcessEnv; input?: Buffer | string } = {}): Promise<string> {
    return (await this.git(ctx, args, extra)).toString('utf8')
  }

  /** The ignore rules that are the same for every snapshot. What one snapshot leaves out besides is not written here. */
  private writeExclude(ctx: Ctx): void {
    const lines = ['# Regatta checkpoint rules', ...SKIP_FOLDERS.map((n) => `${n}/`)]
    if (isInside(ctx.root, ctx.base)) {
      const rel = relative(ctx.root, ctx.base).split(sep).join('/')
      if (rel) lines.push(`/${rel}/`)
    }
    writeShared(join(ctx.gitDir, 'info', 'exclude'), `${lines.join('\n')}\n`)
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
    if (!existsSync(join(ctx.gitDir, 'HEAD'))) {
      await this.git(ctx, ['init', '-q', '--template='])
    }
    mkdirSync(join(ctx.gitDir, 'info'), { recursive: true })
    writeShared(join(ctx.gitDir, 'info', 'attributes'), RAW_ATTRIBUTES)
    this.writeExclude(ctx)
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

  /**
   * Removes an index lock that no git holds any more. Regatta 0.1.4 and older left one when a snapshot ran too long, and
   * a crash still can; every later snapshot of the folder failed on it. A lock that is young, open in any program, or
   * cannot be looked at stays.
   */
  private async clearStaleLock(ctx: Ctx): Promise<void> {
    const lock = join(ctx.shadowDir, 'index.lock')
    try {
      const before = lstatSync(lock)
      // The clock can have been set back since, so a time far ahead counts as old too: whether it is open decides.
      if (!before.isFile() || Math.abs(Date.now() - before.mtimeMs) < LEFT_BEHIND_MS) return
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

  /**
   * Removes unfinished packs an earlier run left (a crash, the app quit). A git that still writes one has it open or
   * holds the index lock, so with a lock there, with a file that is young or open, or without an answer they stay.
   */
  private async sweepPacks(ctx: Ctx): Promise<void> {
    if (existsSync(join(ctx.shadowDir, 'index.lock'))) return
    try {
      const old = this.unfinishedPacks(ctx).filter((file) => Math.abs(Date.now() - lstatSync(file).mtimeMs) >= LEFT_BEHIND_MS)
      if (old.length === 0) return
      const open = await writersOf(old)
      for (const file of old) if (!open.has(file)) rmSync(file, { force: true })
    } catch (err) {
      this.log(`Could not clean up unfinished packs in ${ctx.gitDir}`, err)
    }
  }

  /** `git add -A`. What a failed or stopped run wrote goes again at once, or every prompt would leave another copy. */
  private async addAll(ctx: Ctx, cfg: string[], skipped: LeftOut[], stop?: AbortSignal): Promise<void> {
    const before = new Set(this.unfinishedPacks(ctx))
    const signal = stop ? AbortSignal.any([this.quitting.signal, stop]) : this.quitting.signal
    try {
      const warnings = { start: 'warning: could not open directory', lines: [] as string[] }
      await this.git(ctx, ['add', '-A'], { cfg, signal, env: { LC_ALL: 'C' }, warnings })
      for (const line of warnings.lines) {
        const path = /^warning: could not open directory '(.+\/)': /.exec(line)?.[1]
        // A name split across lines cannot safely be used to decide which files a roll back may delete.
        if (!path || !isSafeRelativePath(path.slice(0, -1))) throw new Error(line)
        skipped.push({ path, kind: 'unreadable', reason: 'folder cannot be opened', state: 'unreadable' })
      }
    } catch (err) {
      // With a lock there, the unfinished packs can belong to another Regatta that is adding right now.
      if (!existsSync(join(ctx.shadowDir, 'index.lock'))) {
        for (const file of this.unfinishedPacks(ctx)) if (!before.has(file)) rmSync(file, { force: true })
      }
      throw err
    }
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
    const env = { ...ctx.env }
    for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete env[name]
    return runGit(['-C', at, 'rev-parse', '--verify', '--quiet', 'HEAD'], 'rev-parse', { cwd: at, env, timeoutMs: this.gitTimeoutMs }).then(
      () => false,
      () => true
    )
  }

  /** The files of a repository without a commit, as one value that changes when one of them does. */
  private async repositoryState(ctx: Ctx, dir: string): Promise<string> {
    const at = join(ctx.root, dir)
    const env = { ...ctx.env }
    for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete env[name]
    const args = ['-c', 'core.fsmonitor=false', '-C', at, 'ls-files', '-z', '-c', '-o', '--exclude-standard']
    let listing: string
    try {
      listing = (await runGit(args, 'ls-files', { cwd: at, env, timeoutMs: this.gitTimeoutMs })).toString('utf8')
    } catch {
      // Not known, so it counts as changed: better one note too many.
      return randomBytes(8).toString('hex')
    }
    const hash = createHash('sha1')
    let n = 0
    for (const name of listing.split('\0')) {
      if (!name) continue
      if (++n % 2000 === 0) await new Promise((resolve) => setImmediate(resolve))
      hash.update(`${name}\0${this.fileState(join(at, name))}\0`)
    }
    return hash.digest('hex')
  }

  private fileState(abs: string): string {
    try {
      return stateOf(lstatSync(abs))
    } catch {
      return 'gone'
    }
  }

  /** What the step's two snapshots left out, each named once. What changed in between comes first, and there what cannot be read. */
  private async leftOutBy(ctx: Ctx, before: LeftOut[], after: LeftOut[]): Promise<{ skipped: SkippedItem[]; changed: number }> {
    const start = new Map(before.map((s) => [s.path, s]))
    const items = new Map<string, SkippedItem>()
    const add = (item: LeftOut, changed: boolean): void => {
      items.set(item.path, { path: item.path, reason: item.reason, kind: item.kind, ...(changed ? { changed } : {}) })
    }
    for (const item of after) add(item, item.kind !== 'folder' && item.state !== start.get(item.path)?.state)
    for (const item of before) {
      if (items.has(item.path)) continue
      if (item.kind === 'folder') add(item, false)
      else add(item, item.state !== (item.kind === 'repository' ? await this.repositoryState(ctx, item.path) : this.fileState(join(ctx.root, item.path))))
    }
    const order: SkippedItem['kind'][] = ['unreadable', 'repository', 'size', 'folder']
    const rank = (s: SkippedItem): number => (s.changed ? 0 : order.length) + order.indexOf(s.kind)
    const skipped = [...items.values()].sort((a, b) => rank(a) - rank(b))
    return { skipped, changed: skipped.filter((s) => s.changed).length }
  }

  /**
   * What git could not or should not store leaves the index and the snapshot: files over the size limit, files that
   * cannot be read, repositories without a commit. Returns what was skipped, how many files are new or changed, and how
   * many the folder holds at the least: those that are new or changed, or those the index knows and git found unchanged.
   */
  private async skipOversize(ctx: Ctx): Promise<{ skipped: LeftOut[]; excludes: string[]; changed: number; atLeast: number }> {
    const known = indexEntries(join(ctx.shadowDir, 'index'))
    let there = 0
    const listing = await this.gitText(ctx, ['ls-files', '-z', '-m', '-o', '--exclude-standard'])
    const seen = new Set<string>()
    const mb = Math.max(1, Math.round(this.maxFileBytes / (1024 * 1024)))
    const tooLarge = this.maxFileBytes >= 1024 * 1024 ? `larger than ${mb} MB` : `larger than ${this.maxFileBytes} bytes`
    const big: LeftOut[] = []
    const unreadable: LeftOut[] = []
    const empty: LeftOut[] = []
    for (const p of listing.split('\0')) {
      if (!p || seen.has(p)) continue
      seen.add(p)
      // The only folders git lists are repositories of their own.
      if (p.endsWith('/')) {
        if (!p.includes('\n') && (await this.isEmptyRepository(ctx, p))) {
          empty.push({ path: p, reason: 'a git repository without a commit', kind: 'repository', state: await this.repositoryState(ctx, p) })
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
      if (st.size > this.maxFileBytes) big.push({ path: p, reason: tooLarge, kind: 'size', state: stateOf(st) })
      else {
        try {
          accessSync(join(ctx.root, p), fsConstants.R_OK)
        } catch {
          unreadable.push({ path: p, reason: 'cannot be read', kind: 'unreadable', state: stateOf(st) })
        }
      }
    }
    const files = [...big, ...unreadable].map((s) => s.path)
    for (let i = 0; i < files.length; i += LS_TREE_CHUNK) {
      await this.git(ctx, ['rm', '-q', '-f', '--cached', '--ignore-unmatch', '--', ...files.slice(i, i + LS_TREE_CHUNK)])
    }
    return {
      skipped: [...big, ...unreadable, ...empty],
      excludes: [...files, ...empty.map((s) => s.path)].map(excludePattern),
      changed: seen.size - files.length - empty.length,
      atLeast: Math.max(there - files.length, known - seen.size)
    }
  }

  /** Stores the folder as it is now and returns its tree. Remembers a folder that took too long. Never returns a tree that lost files. */
  private async writeFolder(ctx: Ctx, stop?: AbortSignal): Promise<Tree & { skipped: LeftOut[] }> {
    try {
      const done = await this.writeFolderNow(ctx, stop)
      this.tooBig.delete(ctx.shadowDir)
      this.late.delete(ctx.shadowDir)
      return done
    } catch (err) {
      // A folder that was recorded in time before is late once because the computer is busy: the next prompt tries again.
      const busy = err instanceof GitTimeoutError && !this.late.has(ctx.shadowDir) && existsSync(join(ctx.shadowDir, 'index'))
      if (busy) this.late.add(ctx.shadowDir)
      if (err instanceof GitTimeoutError && !busy) this.tooBig.set(ctx.shadowDir, performance.now() + TOO_BIG_RETRY_MS)
      else this.tooBig.delete(ctx.shadowDir)
      throw err
    }
  }

  private async writeFolderNow(ctx: Ctx, stop?: AbortSignal): Promise<Tree & { skipped: LeftOut[] }> {
    await this.ensureInit(ctx)
    await this.clearStaleLock(ctx)
    await this.sweepPacks(ctx)
    this.sweepScratch(ctx)
    const { skipped, excludes, changed, atLeast } = await this.skipOversize(ctx)
    for (const name of SKIP_FOLDERS) {
      try {
        if (lstatSync(join(ctx.root, name)).isDirectory()) skipped.push({ path: `${name}/`, reason: 'dependency or build folder, not checkpointed', kind: 'folder' })
      } catch {
        // not there
      }
    }
    const many = changed >= PACK_FROM_FILES
    const cfg = many ? [...PACK_CFG] : []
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
    const done = many ? await this.writeManyTrees(ctx) : await this.writeTree(ctx, join(ctx.shadowDir, 'index'), [])
    // Rolling back to a snapshot that lost its files would delete them from the project. A file or two can go while
    // this runs, so only a tree that holds less than half of what is there counts as damaged.
    if (done.files * 2 < atLeast) {
      throw new Error(`the snapshot holds only ${done.files} of at least ${atLeast} files. Is another Regatta open in this folder?`)
    }
    return { ...done, skipped }
  }

  /** Records the folder as it is now: a parentless commit kept alive by `ref`. */
  private async snapshot(ctx: Ctx, label: string, ref: string): Promise<{ sha: string; files: number; skipped: LeftOut[] }> {
    const { tree, files, skipped } = await this.writeFolder(ctx)
    const sha = (await this.gitText(ctx, ['commit-tree', tree, '-m', label])).trim()
    if (!HEX.test(sha)) throw new Error('git did not return a commit id')
    await this.git(ctx, ['update-ref', ref, sha])
    rmSync(join(ctx.shadowDir, UNUSED_MARK), { force: true })
    return { sha, files, skipped }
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
          const { path, reason, kind, changed } = s as SkippedItem
          skipped.push({ path, reason, ...(SKIPPED_KINDS.includes(kind) ? { kind } : {}), ...(changed === true ? { changed } : {}) })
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
    if (r['shared'] === true) step.shared = true
    if (r['partial'] === true) step.partial = true
    if (r['partialDirection'] === 'rollback' || r['partialDirection'] === 'redo') step.partialDirection = r['partialDirection']
    if (failed !== undefined) step.failed = failed
    if (unprotected !== undefined) step.unprotected = unprotected
    if (typeof r['rootId'] === 'string' && /^\d+:\d+$/.test(r['rootId'])) step.rootId = r['rootId']
    if (typeof r['blockedReason'] === 'string') step.blockedReason = r['blockedReason']
    else if (step.shared) step.blockedReason = SHARED_REASON
    if (skipped.length > 0) step.skipped = skipped
    if (Number.isSafeInteger(r['skippedChanged']) && (r['skippedChanged'] as number) > 0) step.skippedChanged = r['skippedChanged'] as number
    if (Array.isArray(r['leftOutPaths'])) step.leftOutPaths = r['leftOutPaths'].filter(isSafeRelativePath)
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
    for (const shadowDir of this.stores) this.readStore(shadowDir)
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
      for (const [id, from] of this.dropped) if (from === shadowDir) this.dropped.delete(id)
      if (this.finishedOps.delete(shadowDir)) this.clearJournal(shadowDir)
      for (const step of this.allSteps.values()) {
        if (step.shadowDir === shadowDir && this.unsaved.delete(step.id)) this.deps.emitChanged(step.sessionId)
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

  /** Drops the oldest steps beyond the limit from memory and releases their snapshots. */
  private async trim(ctx: Ctx): Promise<void> {
    const mine = [...this.allSteps.values()].filter((s) => s.shadowDir === ctx.shadowDir)
    mine.sort(newestFirst)
    const gone = mine.slice(this.maxSteps)
    // Failed and unprotected records carry no snapshots worth keeping, so only the newest few stay.
    const broken = mine.slice(0, this.maxSteps).filter((s) => s.failed !== undefined || s.unprotected !== undefined)
    gone.push(...broken.slice(this.maxFailedRecords))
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

  /** Tells this step and the open ones of other sessions in related folders about each other. */
  private meet(reg: Registration): void {
    for (const other of this.regs) {
      if (other.sessionId === reg.sessionId || !related(other.root, reg.root)) continue
      if (!reg.toCome && !other.toCome) {
        other.others.add(reg)
        reg.others.add(other)
      } else if (!other.toCome) reg.toCome!.add(other)
      else if (!reg.toCome) other.toCome.add(reg)
    }
  }

  /** Synchronous: registers a step before any await so overlapping steps always see each other. Never throws. */
  private register(sessionId: string, agent: AgentKind, cwd: string, label: string, rested: boolean, toCome = false): Registration {
    const make = (root: string, shadowDir: string, rootId: string, refusal?: CheckpointError): Registration => ({
      id: randomUUID(),
      sessionId,
      agent,
      root,
      label,
      start: null,
      startedAt: Date.now(),
      shadowDir,
      others: new Set(),
      toCome: toCome ? new Set() : null,
      rested,
      skipped: [],
      rootId,
      unprotected: refusal ? refusal.message : null,
      refusal
    })
    // The folder is still registered when it can be identified, so restores that could touch what the
    // unprotected agent changes stay blocked until its step ends.
    const track = (reg: Registration): Registration => {
      if (!reg.root) return reg
      this.meet(reg)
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
    } catch (err) {
      return track(make(root, '', '', new CheckpointError(`Checkpoints are off: the folder ${root} cannot be read (${errText(err)})`)))
    }
    const shadowDir = this.shadowDirFor(base, root)
    if (this.isTooBig(root, shadowDir, base)) return track(make(root, '', '', new CheckpointError(TOO_BIG_REASON)))
    return track(make(root, shadowDir, rootId))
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
        .enqueue(() => this.writeFolder(this.ctxFor(root, shadowDir, base)))
        .catch((err) => this.log(`Could not record ${root} in the background`, err))
    }
    return true
  }

  /** Records a step that can never be restored, so the panel can say why. Replaces any earlier record with the same id. */
  private recordBroken(open: Registration, kind: 'failed' | 'unprotected', text: string, leftOut: Pick<StoredStep, 'skipped' | 'skippedChanged'> = {}): void {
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
      blockedReason:
        kind === 'failed'
          ? `Regatta could not record the end of this step (${text}), so it cannot be rolled back.`
          : `This turn is not protected: ${text}`,
      ...leftOut
    }
    if (kind === 'failed') step.failed = `Checkpoint end failed: ${text}`
    else step.unprotected = text
    if (open.others.size > 0) step.shared = true
    this.allSteps.set(step.id, step)
    this.pruneBroken(open.shadowDir)
    if (!this.saveSteps(open.shadowDir)) this.unsaved.add(step.id)
    this.deps.emitChanged(open.sessionId)
  }

  /** Keeps only the newest failed and unprotected records, never touching live steps or an unfinished operation. */
  private pruneBroken(shadowDir: string): void {
    const live = new Set([...this.regs].map((r) => r.id))
    const unfinished = this.pendingJournalStep(shadowDir)
    const broken = [...this.allSteps.values()]
      .filter((s) => s.shadowDir === shadowDir && (s.failed !== undefined || s.unprotected !== undefined))
      .sort(newestFirst)
    const gone = broken.slice(this.maxFailedRecords).filter((s) => !live.has(s.id) && s.id !== unfinished)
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
            await this.writeFolder(this.ctxFor(root, shadowDir, base), stop.signal)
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
      return !['steps.json', 'steps.json.bak', 'op.json', 'index.lock', 'git/refs/regatta', 'git/packed-refs'].some((f) => existsSync(join(shadowDir, f)))
    }
    for (const shadowDir of readdirSync(base).map((name) => join(base, name))) {
      if (!unused(shadowDir)) continue
      await this.queueFor(shadowDir).enqueue(async () => {
        if (unused(shadowDir)) await rm(shadowDir, { recursive: true, force: true })
      })
    }
  }

  /**
   * The user writes a prompt for an agent that waits for one. The snapshot is made ahead, so that `stepStart` finds it there.
   * Problems are for that one to report. `stepEnd` instead of it leaves nothing behind.
   */
  async stepAhead(sessionId: string, agent: AgentKind, cwd: string): Promise<void> {
    this.turnIsOver(sessionId)
    const reg = this.register(sessionId, agent, cwd, '', true, true)
    if (reg.refusal) {
      this.regs.delete(reg)
      return
    }
    await this.openStep(reg).catch(() => undefined)
  }

  /**
   * A session started a step (the agent began working). Resolves once the start snapshot exists. `rested` when the agent waited
   * for its prompt and is held back until then.
   */
  async stepStart(sessionId: string, agent: AgentKind, cwd: string, label: string, rested = false): Promise<void> {
    const ahead = [...this.regs].find((r) => r.sessionId === sessionId && r.toCome && !r.over)
    // What another agent changed since that snapshot must not end up in this step, unless both are shared anyway.
    if (ahead && !ahead.stale && [...ahead.toCome!].every((other) => this.regs.has(other))) {
      ahead.toCome = null
      Object.assign(ahead, { label, rested, startedAt: Date.now() })
      this.meet(ahead)
      if (this.notices.delete(sessionId)) this.deps.emitChanged(sessionId)
      return ahead.ready
    }
    this.turnIsOver(sessionId)
    return this.openStep(this.register(sessionId, agent, cwd, label, rested))
  }

  private openStep(reg: Registration): Promise<void> {
    const { sessionId, agent, label } = reg
    const ready = this.sessionOp(sessionId, async () => {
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
      if (!reg.toCome && this.notices.delete(sessionId)) this.deps.emitChanged(sessionId)
      try {
        await this.queueFor(reg.shadowDir).enqueue(async () => {
          // The folder proved too big while this one waited for its turn.
          if (Number.isFinite(this.tooBig.get(reg.shadowDir))) throw new CheckpointError(TOO_BIG_REASON)
          const ctx = this.ctxFor(reg.root, reg.shadowDir, this.realBase())
          const snap = await this.snapshot(ctx, 'step start', refOf(reg.id, 'start'))
          reg.start = snap.sha
          reg.skipped = snap.skipped
          // Names only, nothing is read: what is here now but not in the snapshot (ignored), so rollback
          // never deletes it as if the step had made it. A wholly ignored folder is listed once as `dir/`.
          const listing = await this.gitText(ctx, ['ls-files', '-z', '-o', '-i', '--exclude-standard', '--directory'])
          reg.unrecorded = new Set([...listing.split('\0').filter(Boolean), ...snap.skipped.map((s) => s.path)])
          reg.startedAt = Date.now()
        })
        this.openSteps.set(sessionId, reg)
      } catch (err) {
        if (reg.toCome) {
          reg.stale = true
          this.openSteps.set(sessionId, reg)
          return
        }
        // The agent may already be working, so the folder stays registered (restores that could touch
        // its changes stay blocked) until the step ends, and the step is recorded as unprotected.
        this.log(`Checkpoint start failed for session ${sessionId} (${reg.label})`, err)
        if (!reg.unprotected) reg.unprotected = `the opening snapshot failed (${errText(err)})`
        this.openSteps.set(sessionId, reg)
        this.recordBroken(reg, 'unprotected', reg.unprotected)
        throw err
      }
    })
    reg.ready = ready
    return ready
  }

  /** The session's current step ended. `rested` when its agent surely waits for the next prompt. */
  async stepEnd(sessionId: string, rested = false): Promise<void> {
    this.turnIsOver(sessionId)
    return this.sessionOp(sessionId, async () => {
      const open = this.openSteps.get(sessionId)
      if (!open) return
      open.rested &&= rested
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
      }
      if (notice || record) this.deps.emitChanged(sessionId)
    }
  }

  /**
   * The session let the agent run before the opening snapshot finished. The step is recorded as
   * unprotected (no roll back is offered); the folder stays registered until the step ends.
   */
  markUnprotected(sessionId: string, reason: string): void {
    for (const reg of this.regs) {
      if (reg.sessionId !== sessionId || reg.unprotected || reg.toCome) continue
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
        if (err instanceof GitTimeoutError || err instanceof GitStoppedError) break
        onReplaced()
        await new Promise((r) => setTimeout(r, this.retryDelayMs * (attempt + 1)))
      }
    }
    throw last
  }

  private async finishOpen(open: Registration): Promise<void> {
    if (!open.shadowDir) {
      // A step that could not be registered has no snapshots and no record besides the on-screen notice.
      if (this.openSteps.get(open.sessionId) === open) this.openSteps.delete(open.sessionId)
      this.regs.delete(open)
      return
    }
    if (open.toCome) {
      this.openSteps.delete(open.sessionId)
      this.regs.delete(open)
      if (open.start) await this.queueFor(open.shadowDir).enqueue(() => this.dropRefs(this.ctxFor(open.root, open.shadowDir, this.realBase()), [open.id]))
      return
    }
    await this.queueFor(open.shadowDir).enqueue(async () => {
      this.ensureLoaded()
      // Whatever happens below, this step is over: the next one starts from its own new baseline.
      const close = (): void => {
        if (this.openSteps.get(open.sessionId) === open) this.openSteps.delete(open.sessionId)
        this.regs.delete(open)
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
      let replaced = 0
      try {
        const done = await this.withRetries(
          async () => {
            const snap = await this.snapshot(ctx, 'step end', refOf(open.id, 'end'))
            const diff = await this.gitText(ctx, ['diff', '--numstat', '--no-renames', '-z', open.start!, snap.sha])
            return { snap, files: mergeFiles(parseNumstat(diff)) }
          },
          () => replaced++
        )
        endSha = done.snap.sha
        files = done.files
        after = done.snap.skipped
      } catch (err) {
        // The end could not be recorded. Completing it later would absorb whatever the user did in the
        // meantime, so the step stays failed for good.
        close()
        this.log(`Checkpoint end failed for session ${open.sessionId} (${open.label})`, err)
        this.recordBroken(open, 'failed', errText(err))
        await this.addGarbage(ctx, replaced)
        throw err
      }
      close()
      await this.addGarbage(ctx, replaced)
      const all = await this.leftOutBy(ctx, open.skipped, after)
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
        this.recordBroken(open, 'unprotected', `it changed only files that checkpoints leave out, ${leftOutFiles(leftOut)!.text}`, leftOut)
        await this.dropRefs(ctx, [open.id])
        return
      }
      if (files.length === 0) {
        const record = this.allSteps.get(open.id)
        if (record) {
          this.drop(record)
          this.saveSteps(open.shadowDir)
        }
        // From the prompt until the agent waited again nothing changed here, so it took no part in the steps of the others.
        if (open.rested && unreadable.size === 0 && !all.skipped.some((s) => s.kind === 'unreadable')) {
          for (const reg of this.regs) if (reg.root === open.root) reg.others.delete(open)
        }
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
        ...leftOut
      }
      if (open.others.size > 0) {
        step.shared = true
        step.blockedReason = SHARED_REASON
      }
      const names = new Set(all.skipped.map((s) => s.path))
      const leftOutPaths = files.map((f) => f.path).filter((p) => names.has(p))
      if (leftOutPaths.length > 0) step.leftOutPaths = leftOutPaths
      const existed = files.filter((f) => wasUnrecorded(open.unrecorded, f.path)).map((f) => f.path)
      if (existed.length > 0) step.existedPaths = existed
      this.allSteps.set(step.id, step)
      await this.trim(ctx)
      if (!this.saveSteps(open.shadowDir)) this.unsaved.add(step.id)
      this.deps.emitChanged(open.sessionId)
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

  /** Up to 0.1.5 a folder had a store for each name it was opened with. Work in it waits for one queue, that of the store it has now. */
  private newStoreOf(step: StoredStep): string {
    try {
      return this.shadowDirFor(this.realBase(), onDisk(step.cwd))
    } catch {
      return step.shadowDir
    }
  }

  /** Whether an agent works in `root`, or in a folder around or inside it. */
  private anyActive(root: string): boolean {
    for (const reg of this.regs) if (!reg.toCome && related(reg.root, root)) return true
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
      return { ok: true, abs, st: lstatSync(abs) }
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
    const asked = new Map<string, { object: string; version: OtherVersion }[]>()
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
        asked.get(other.shadowDir)!.push({ object: `${undone ? other.start : other.end}:${f.path}`, version })
      }
    }
    for (const [shadowDir, wanted] of asked) {
      try {
        const input = wanted.map((w) => `${w.object}\n`).join('')
        const lines = (await this.gitText(this.ctxFor(ctx.root, shadowDir, ctx.base), ['cat-file', '--batch-check'], { input })).split('\n')
        if (lines.length !== wanted.length + 1) throw new Error('the answer is not complete')
        wanted.forEach((w, i) => (w.version.oid = /^([0-9a-f]{40,64}) blob /.exec(lines[i]!)?.[1] ?? null))
      } catch (err) {
        // Not known is not "nobody": the files these steps changed stay.
        this.log(`Could not read what other steps left in ${shadowDir}`, err)
      }
    }
    return found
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
    if (!entryMatches(cur, item.from)) return { kept: 'you edited it since' }
    const checked = (change: () => string | void): string | null =>
      write(() => this.lastCheck(ctx, item.file.path, cur) ?? (change() || null))

    const to = item.to
    if (to.kind === 'absent' || to.kind === 'dir') {
      if (cur.kind === 'absent') {
        write(() => null)
        return 'applied'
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
      if (!step.rootId || root !== step.cwd || rootIdOf(root) !== step.rootId) return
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
    try {
      root = realpathSync(step.cwd)
      folder = onDisk(root)
      base = this.realBase()
      if (step.rootId && (root !== step.cwd || rootIdOf(root) !== step.rootId)) {
        return refuse('Nothing was changed: the project folder is not the one this step was recorded in (it was moved, replaced or is now a link).')
      }
    } catch (err) {
      if (err instanceof CheckpointError) return refuse(`Nothing was changed: ${err.message}`)
      return refuse(`Nothing was changed: the folder ${step.cwd} cannot be read (${errText(err)}).`)
    }
    if (isInside(base, folder)) return refuse("Nothing was changed: this folder is inside Regatta's checkpoint storage.")
    if (this.anyActive(folder)) return refuse(ACTIVE_REASON)
    if (!look) for (const reg of this.regs) if (reg.toCome && related(reg.root, folder)) reg.stale = true

    const ctx = this.ctxFor(root, step.shadowDir, base)
    ctx.rootId = step.rootId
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
    for (const f of step.files) {
      if (dir === 'rollback' || !step.rewoundPaths || rewound.has(f.path)) candidates.push(f)
      else if (restored.has(f.path)) note(f, 'restored', '')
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
        fromTree = await this.lookupTree(ctx, fromSha, paths)
        toTree = await this.lookupTree(ctx, toSha, paths)
        if (done || (dir === 'rollback' && step.partialDirection === 'rollback')) left = await this.leftBehind(ctx, step, toTree)
        others = await this.otherVersions(ctx, step, dir, candidates)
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
        const oid = cur.kind === 'absent' ? null : 'oid' in cur ? cur.oid : ''
        const same = others.get(path)!.filter((v) => v.oid === undefined || v.oid === oid)
        return same.find((v) => !v.undone) ?? same[0]
      }
      const nameOf = this.folderNames()
      const keepForLater = (f: StepFile, later: StoredStep): void => {
        note(f, 'kept', LATER_STEP)
        const elsewhere = nameOf(later.cwd) !== folder
        outcome.get(f.path)!.later = { label: later.label, endedAt: later.endedAt, ...(elsewhere ? { folder: later.cwd } : {}) }
      }
      /** Redo: files that were kept and are not as the step had left them, so there is something to redo later. */
      const toRedo = new Set<string>()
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
      const holdBack = (path: string, why: string): void => void heldBack.set(path, `${path} ${why.replace('not touched: ', '')}`)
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
          note(f, 'kept', `not touched: ${g.reason}`)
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
          const ours = step.partial && rewound.has(f.path)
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
          note(f, 'kept', 'not touched: a folder is in the way')
          // An empty or wholly ignored folder has no tree. We cannot remove it or
          // call the file underneath it restored. Let the user move it and try again.
          if (from.kind === 'absent' && (to.kind === 'file' || to.kind === 'symlink')) {
            held.add(f.path)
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
        if (dir === 'redo' && !entryMatches(cur, to) && (owner || !entryMatches(cur, from))) toRedo.add(f.path)
        if (!entryMatches(cur, from) && !gone) {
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
        const item: PlanItem = { file: f, from: gone && from.kind !== 'dir' ? { kind: 'absent' } : from, to, cur }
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
        const files = step.files.map((f): RollbackFile => {
          const item = changes.get(f.path)
          if (item) return { ...f, action: verb, note: item.to.kind === 'absent' && item.cur.kind !== 'absent' ? 'will be deleted' : 'goes back' }
          const known = outcome.get(f.path)!
          return known.action === verb ? { ...known, action: 'kept', note: 'rolled back already' } : known
        })
        return { stepId: step.id, files, verified: false, summary: '', direction: dir, ...(unrecorded ? { unrecorded } : {}) }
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
      for (const item of eligible) {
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
          const g = this.gate(root, base, item.file.path)
          const cur = g.ok ? await this.describeCurrent(ctx, g) : null
          // A folder that held only a nested repository is not made again.
          if (!cur || !(entryMatches(cur, item.to) || (item.to.kind === 'dir' && cur.kind === 'absent'))) unverified.add(item.file.path)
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
      if (dir === 'redo' && (partialNow || waits.length > 0)) step.restoredPaths = doneNow.filter((path) => !unverified.has(path))
      else delete step.restoredPaths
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
      const stays = texts.length > 0 ? `${texts.join('; ')}. Move ${heldBack.size === 1 ? [...heldBack.keys()][0] : 'them'} away` : ''
      if (stays) summary += ` (${stays}, then use Retry)`
      if (!saved) summary += ' (the history could not be saved; Regatta tries again after the next step)'
      const result: RollbackResult = { stepId: step.id, files: results, verified: !partialNow && waits.length === 0 && saved, summary, direction: dir }
      if (unrecorded && applied.length > 0) result.unrecorded = unrecorded
      if (onlyHeld && saved) result.heldBack = stays
      return result
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  }
}
