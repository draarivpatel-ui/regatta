// Folder questions every engine in main needs answered the same way: is another agent's folder the same
// as mine, inside it, or holding it? Symlinks are resolved for the part of each path that exists, so a
// pane running through /var/... matches a project at /private/var/... (round 2 review, finding 4).

import { realpathSync } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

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
      return join(await realpath(cur), ...rest.reverse())
    } catch {
      const up = dirname(cur)
      if (up === cur) return abs
      rest.push(cur.slice(up.length + 1))
      cur = up
    }
  }
}

/**
 * Device, inode and canonical path of a folder, answered asynchronously for folder comparisons in the UI.
 * Null means it is missing or not a folder; callers must keep their exact-path answer then, never fail.
 */
export async function folderIdentity(p: string): Promise<{ key: string; path: string } | null> {
  const real = await canonicalLater(p)
  try {
    const info = await stat(real)
    if (!info.isDirectory()) return null
    return { key: `${info.dev}:${info.ino}:${real}`, path: real }
  } catch {
    return null
  }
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
