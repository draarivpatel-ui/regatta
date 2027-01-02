// Removing a sign-in is finished in the account store before its save can fail. When that happens the
// sign-in is gone all the same, so panes that remember it must be marked in exactly that case too.

import type { AccountInfo } from '../shared/types'

export interface AccountRemovalStore {
  remove(id: string): Promise<AccountInfo[]>
  has(agent: string, account: string | null): boolean
}

/** Removes a sign-in and marks its panes, also when only the save after the removal failed. */
export async function removeAccountAndMark(store: AccountRemovalStore, id: string, mark: (id: string) => void): Promise<AccountInfo[]> {
  try {
    const list = await store.remove(id)
    mark(id)
    return list
  } catch (err) {
    const cli = id.startsWith('claude:') ? 'claude' : id.startsWith('codex:') ? 'codex' : null
    if (cli !== null && !store.has(cli, id)) mark(id)
    throw err
  }
}
