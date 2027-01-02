import { existsSync, readdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { emptyTrash as emptySelected, trashEntryKey, TRASH_DIR_NAME } from '../src/main/heats/git-ops'

// These engine tests confirm the existing entries without a listTrash pass, which
// can repair the broken records the tests are about to present to the engine.
export function emptyConfirmedTrash(worktreesDir: string, lock?: Parameters<typeof emptySelected>[1]) {
  const dir = join(realpathSync(worktreesDir), TRASH_DIR_NAME)
  const confirmed = existsSync(dir) ? readdirSync(dir).map((name) => {
    const entryPath = join(dir, name)
    return { entryPath, confirmation: trashEntryKey(entryPath) }
  }) : []
  return emptySelected(worktreesDir, lock, confirmed)
}
