// Zustand store for accounts.

import { create } from 'zustand'
import type { AccountInfo } from '@shared/types'
import { bridge } from '../lib/bridge'

function message(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err)
  return text.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
}

interface AccountsState {
  accounts: AccountInfo[]
  error: string | null
  load: () => Promise<void>
  add: (cli: AccountInfo['cli'], name: string) => Promise<AccountInfo | null>
  remove: (id: string) => Promise<void>
  setDefault: (cli: AccountInfo['cli'], id: string) => Promise<void>
}

let subscribed = false
/** Counts loads and changes, so that an older answer never replaces a newer list. */
let newest = 0

export const useAccounts = create<AccountsState>((set, get) => ({
  accounts: [],
  error: null,

  load: async () => {
    if (!subscribed) {
      subscribed = true
      bridge.on('accounts:changed', (list) => {
        newest++
        set({ accounts: list })
      })
    }
    const mine = ++newest
    try {
      const list = await bridge.invoke('accounts:list')
      if (mine === newest) set({ accounts: list, error: null })
    } catch (err) {
      if (mine === newest) set({ error: message(err) })
    }
  },

  add: async (cli, name) => {
    try {
      const account = await bridge.invoke('accounts:add', cli, name)
      set({ error: null })
      return account
    } catch (err) {
      set({ error: message(err) })
      return null
    }
  },

  remove: async (id) => {
    try {
      await bridge.invoke('accounts:remove', id)
      set({ error: null })
    } catch (err) {
      set({ error: message(err) })
    }
  },

  setDefault: async (cli, id) => {
    try {
      await bridge.invoke('accounts:setDefault', cli, id)
      set({ error: null })
    } catch (err) {
      set({ error: message(err) })
    }
  }
}))