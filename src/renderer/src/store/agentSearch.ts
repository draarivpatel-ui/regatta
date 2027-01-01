// Looking for installed agents again. The welcome and Settings share it, so one search runs at a time and both show it.

import { registerAgentDefinitions } from '@shared/agents'
import { create } from 'zustand'
import { bridge } from '../lib/bridge'
import { cleanError } from '../lib/format'
import { useSessions } from './sessions'

interface AgentSearchStore {
  running: boolean
  /** Why the last search failed or may have missed an agent. */
  problem: string | null
  /** The agents the last search found that were missing before, for screen readers. */
  found: string
  search: () => Promise<void>
  clear: () => void
}

export const useAgentSearch = create<AgentSearchStore>((set, get) => ({
  running: false,
  problem: null,
  found: '',

  search: async () => {
    if (get().running) return
    set({ running: true, problem: null, found: '' })
    try {
      const { agents, problem } = await bridge.invoke('agents:rescan')
      registerAgentDefinitions(agents)
      const missing = new Set(useSessions.getState().agents.filter((a) => !a.installed).map((a) => a.kind))
      const found = agents.filter((a) => a.installed && missing.has(a.kind)).map((a) => a.name)
      useSessions.setState({ agents })
      set({ problem, found: found.length > 0 ? `Found ${found.join(', ')}` : '' })
    } catch (err) {
      set({ problem: `Could not look for agents: ${cleanError(err)}` })
    } finally {
      set({ running: false })
    }
  },

  clear: () => set({ problem: null, found: '' })
}))
