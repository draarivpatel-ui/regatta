// Saves a file so that a write that fails half way (a full disk, a crash of the app) leaves the old file whole.

import { chmodSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

/**
 * Writes a file next to the target first and then renames it over the target. A link stays a link, and the file
 * keeps its permissions. Throws when a step fails.
 */
export function writeFileAtomic(file: string, text: string): void {
  let target = file
  let mode: number | undefined
  try {
    target = realpathSync(file)
    mode = statSync(target).mode & 0o777
  } catch {
    // There is no file yet, or a link whose target is missing. That link stays too.
    try {
      target = resolve(dirname(file), readlinkSync(file))
    } catch {
      // Not a link.
    }
  }
  const tmp = `${target}.tmp-${process.pid}`
  try {
    writeFileSync(tmp, text, { encoding: 'utf8', mode })
    if (mode !== undefined) chmodSync(tmp, mode)
    renameSync(tmp, target)
  } catch (err) {
    rmSync(tmp, { force: true })
    throw err
  }
}
