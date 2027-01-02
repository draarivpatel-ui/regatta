// Folder questions every engine in main needs answered the same way: is another agent's folder the same
// as mine, inside it, or holding it? Symlinks are resolved for the part of each path that exists, so a
// pane running through /var/... matches a project at /private/var/... (round 2 review, finding 4).

import { realpathSync } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { runFolderRead } from './folder-exists'

/**
 * The path with every symlink resolved, up to the deepest part that exists: a folder that is not there
 * yet keeps its own shape (with its existing ancestors resolved), never throwing.
 */
export function canonical(p: string): string {
  const abs = resolve(p)
  const rest: string[] = []
  let cur = abs
  for (;;) {
    try {
      return join(realpathSync.native(cur), ...rest.reverse())
    } catch {
      const up = dirname(cur)
      if (up === cur) return abs
      rest.push(cur.slice(up.length + 1))
      cur = up
    }
  }
}


/** The same as `canonical`, without holding the main process while the disk answers. */
async function canonicalLater(p: string): Promise<string> {
  const abs = resolve(p)
  const rest: string[] = []
  let cur = abs
  for (;;) {
    try {
      return join(await runFolderRead(() => realpath(cur)), ...rest.reverse())
    } catch {
      const up = dirname(cur)
      if (up === cur) return abs
      rest.push(cur.slice(up.length + 1))
      cur = up
    }
  }
}

type FolderIdentity = { key: string; path: string }
const pendingIdentities = new Map<string, Promise<FolderIdentity | null>>()

async function readIdentity(p: string): Promise<FolderIdentity | null> {
  const real = await canonicalLater(p)
  const info = await runFolderRead(() => stat(real))
  if (!info.isDirectory()) return null
  return { key: `${info.dev}:${info.ino}`, path: real }
}

/** Fall back to the exact path if a folder is unavailable or the drive takes more than a second. */
export function folderIdentity(p: string): Promise<FolderIdentity | null> {
  const path = resolve(p)
  const pending = pendingIdentities.get(path)
  if (pending) return pending
  const answer = new Promise<FolderIdentity | null>((done) => {
    const timer = setTimeout(() => done(null), 1_000)
    // The timeout cannot cancel disk I/O. Share even a timed-out answer until the real read finishes.
    void readIdentity(path).finally(() => {
      clearTimeout(timer)
      pendingIdentities.delete(path)
    }).then(done, () => done(null))
  })
  pendingIdentities.set(path, answer)
  return answer
}

/**
 * True when two folders are the same, or one is inside the other: an agent working in either one can
 * change files the other will roll back over. Paths are compared in canonical form, so a symlinked
 * folder and the real folder it points at are the same place.
 */
export function related(a: string, b: string): boolean {
  const ca = canonical(a)
  const cb = canonical(b)
  return inside(ca, cb) || inside(cb, ca)
}

/** True when `child` is `parent` or sits inside it, with links and capitalization resolved. */
export function within(parent: string, child: string): boolean {
  return inside(canonical(parent), canonical(child))
}

/** True when `child` is `parent` or sits inside it (both already canonical absolute paths). */
function inside(parent: string, child: string): boolean {
  const rel = relative(parent, child)
  if (rel === '') return true
  if (isAbsolute(rel)) return false
  return rel !== '..' && !rel.startsWith(`..${sep}`)
}
