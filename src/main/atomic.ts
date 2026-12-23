// Saves a file so that a write that fails half way (a full disk, a crash of the app) leaves the old file whole.

import { renameSync, rmSync, writeFileSync } from 'node:fs'

/** Writes a file next to the target first and then renames it over the target. Throws when either step fails. */
export function writeFileAtomic(file: string, text: string): void {
  const tmp = `${file}.tmp-${process.pid}`
  try {
    writeFileSync(tmp, text, 'utf8')
    renameSync(tmp, file)
  } catch (err) {
    rmSync(tmp, { force: true })
    throw err
  }
}
