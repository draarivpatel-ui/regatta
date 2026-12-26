// A Video Undo has one decision point. While the snapshot is numbered, put the originals
// back. Once it has moved to "used", finish putting the staged files in the video instead.

import { createHash } from 'node:crypto'
import {
  closeSync, type Dirent, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync,
  renameSync, rmSync, unlinkSync, writeFileSync
} from 'node:fs'
import { basename, dirname, join } from 'node:path'

interface Journal {
  v: 1
  name: string
  roots: string
  snapshot: string
  before: string
  after: string
}

export class UndoRecoveryError extends Error {
  constructor(location: string, cause?: unknown) {
    super(`Undo could not finish safely, so check the video files in ${location}`, { cause })
  }
}

function check(ok: boolean): void {
  if (!ok) throw new Error('The video files have changed.')
}

function syncDir(dir: string): void {
  const fd = openSync(dir, 'r')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

function directory(path: string): string {
  const stat = lstatSync(path, { bigint: true })
  check(stat.isDirectory())
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`
}

// Renames change ctime. Compare identity, size, mode and modification time instead,
// including children so an edit inside assets/ counts too. Never follow a link.
function stamp(path: string): string {
  const stat = lstatSync(path, { bigint: true })
  check(stat.isDirectory() || stat.isFile() || stat.isSymbolicLink())
  const hash = createHash('sha256')
  hash.update(`${stat.dev}:${stat.ino}:${stat.birthtimeNs}:${stat.mode}`)
  // Finder can change a directory's size and mtime just by viewing it.
  if (stat.isDirectory()) hash.update(inventory(path))
  else hash.update(`:${stat.size}:${stat.mtimeNs}`)
  if (stat.isSymbolicLink()) hash.update(readlinkSync(path, { encoding: 'buffer' }))
  return hash.digest('hex')
}

function systemFile(entry: Dirent): boolean {
  return entry.isFile() && /^(?:\.DS_Store$|Thumbs\.db$|desktop\.ini$|\._)/i.test(entry.name)
}

function hasSystemFiles(dir: string): boolean {
  return readdirSync(dir, { withFileTypes: true }).some((entry) =>
    systemFile(entry) || (entry.isDirectory() && hasSystemFiles(join(dir, entry.name)))
  )
}

function names(dir: string, skip?: ReadonlySet<string>): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => !skip?.has(entry.name) && !systemFile(entry))
    .map((entry) => entry.name).sort()
}

// During either half of the swap one tree is split across two folders. A file can be in
// both only if the process stopped between making a hard link and removing its old name.
function inventory(dir: string, live?: string, skip?: ReadonlySet<string>): string {
  const entries = new Map<string, string>()
  for (const root of live ? [dir, live] : [dir]) {
    for (const name of names(root, skip)) {
      const id = stamp(join(root, name))
      check(!entries.has(name) || entries.get(name) === id)
      entries.set(name, id)
    }
  }
  return JSON.stringify([...entries.keys()].sort().map((name) => [name, entries.get(name)]))
}

function absent(path: string): boolean {
  return !lstatSync(path, { throwIfNoEntry: false })
}

function move(from: string, to: string): void {
  check(absent(to))
  renameSync(from, to)
}

// Prefer exclusive creation. On volumes without links, recheck the name just before
// renaming, as for a directory. A collision is never a reason to try a rename.
function put(from: string, to: string, own: boolean): void {
  const src = lstatSync(from, { bigint: true })
  if (src.isDirectory() || src.isSymbolicLink()) return move(from, to)
  check(src.isFile())
  const dest = lstatSync(to, { bigint: true, throwIfNoEntry: false })
  if (dest) return check(dest.dev === src.dev && dest.ino === src.ino)
  try {
    linkSync(from, to)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV', 'EMLINK'].includes(code ?? '')) throw err
    return move(from, to)
  }
  // The live name is installed. A busy staging name can stay until retirement, just
  // like a spare link left by a restart. The final inventory checks both names.
  if (own) {
    try {
      unlinkSync(from)
    } catch {
      check(stamp(from) === stamp(to))
    }
  }
}

function paths(folder: string, scratch: string, name: string) {
  const history = dirname(scratch)
  const previous = join(scratch, 'previous')
  const staged = join(scratch, 'staged')
  const roots = [folder, history, scratch, previous, staged].map(directory).join('/')
  return { roots, previous, staged, source: join(history, name), used: join(scratch, 'used') }
}

function verify(folder: string, scratch: string, journal: Journal, skip: ReadonlySet<string>) {
  check(journal.v === 1 && typeof journal.name === 'string' && /^\d+$/.test(journal.name))
  const p = paths(folder, scratch, journal.name)
  check(p.roots === journal.roots)
  const installing = !absent(p.used)
  check(absent(p.source) === installing)
  check(stamp(installing ? p.used : p.source) === journal.snapshot)
  const expected = ['op.json', 'previous', 'staged']
  if (installing) expected.push('used')
  check(JSON.stringify(names(scratch)) === JSON.stringify(expected))
  for (const dir of [p.previous, p.staged]) check(names(dir).every((name) => !skip.has(name)))
  check(inventory(p.previous, installing ? undefined : folder, skip) === journal.before)
  check(inventory(p.staged, installing ? folder : undefined, skip) === journal.after)
  return { ...p, installing }
}

// Retire the whole record atomically. Only the process that started the swap may clean
// up its own scratch. After a restart, keep the spare copies out of numbered history.
function retire(folder: string, scratch: string, own: boolean): void {
  const history = dirname(scratch)
  const done = join(history, `.recovered-${basename(scratch).slice('.restore-'.length)}`)
  syncDir(folder)
  syncDir(scratch)
  move(scratch, done)
  try {
    syncDir(history)
    // Ignored sidecars can still belong to the user, including under previous/assets.
    if (own && !hasSystemFiles(done)) rmSync(done, { recursive: true, force: true })
  } catch {
    // Already retired. A later startup must not clean up by prefix.
  }
}

function finish(folder: string, scratch: string, journal: Journal, skip: ReadonlySet<string>, own: boolean): void {
  const { installing, staged, previous } = verify(folder, scratch, journal, skip)
  const from = installing ? staged : previous
  let failed = false
  for (const name of names(from)) {
    try {
      // A failed install may have lost the ability to link. Undo our own moves by rename.
      if (own && !installing) move(join(from, name), join(folder, name))
      else put(join(from, name), join(folder, name), own)
    } catch (err) {
      if (installing && own) throw err
      failed = true // Still put back the other originals if one file is busy.
    }
  }
  check(!failed)
  syncDir(from)
  verify(folder, scratch, journal, skip)
  check(inventory(folder, undefined, skip) === (installing ? journal.after : journal.before))
  retire(folder, scratch, own)
}

export function recoverSwap(folder: string, history: string, skip: ReadonlySet<string>): void {
  let location = history
  try {
    directory(folder)
    if (absent(history)) return
    directory(history)
    const swaps = names(history).filter((name) => name.startsWith('.restore-'))
    if (!swaps.length) return
    check(swaps.length === 1)
    const scratch = join(history, swaps[0]!)
    location = scratch
    directory(scratch)
    const file = join(scratch, 'op.json')
    check(lstatSync(file).isFile())
    const journal = JSON.parse(readFileSync(file, 'utf8')) as Journal
    finish(folder, scratch, journal, skip, false)
  } catch (err) {
    throw new UndoRecoveryError(location, err)
  }
}

export function swapSnapshot(folder: string, source: string, pending: string, skip: ReadonlySet<string>): void {
  const history = dirname(source)
  const scratch = join(history, `.restore-${basename(pending).slice('.pending-'.length)}`)
  const name = basename(source)
  mkdirSync(join(pending, 'previous'))
  const journal: Journal = {
    v: 1, name, roots: paths(folder, pending, name).roots, snapshot: stamp(source),
    before: inventory(folder, undefined, skip), after: inventory(join(pending, 'staged'))
  }
  // Publish the prepared folder and its flushed journal together, before the first live move.
  writeFileSync(join(pending, 'op.json'), JSON.stringify(journal), { flag: 'wx', flush: true })
  syncDir(pending)
  move(pending, scratch)
  const previous = join(scratch, 'previous')
  try {
    const { used } = paths(folder, scratch, name)
    syncDir(history)
    for (const file of names(folder, skip)) move(join(folder, file), join(previous, file))
    syncDir(previous)
    syncDir(folder)
    move(source, used)
    syncDir(scratch)
    syncDir(history)
    finish(folder, scratch, journal, skip, true)
  } catch (err) {
    // A caught I/O error, unlike a crash, can still give Undo back to the user. Reverse
    // the decision only after every installed entry is safely back in staging.
    try {
      const { installing, staged, used } = verify(folder, scratch, journal, skip)
      if (installing) {
        for (const file of names(folder, skip)) move(join(folder, file), join(staged, file))
        move(used, source)
      }
      finish(folder, scratch, journal, skip, true)
    } catch {
      throw new UndoRecoveryError(previous, err)
    }
    throw err
  }
}
