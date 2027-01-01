// Small JSON settings file in the app's user data folder.

import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { basename, dirname, join } from 'node:path'
import { isCustomAgentKind } from '../shared/agents'
import type { CustomAgentConfig, CustomAgentDraft, Prefs, WorkspaceInfo } from '../shared/types'
import { writeFileAtomic } from './atomic'
import { canonical } from './paths'

interface StoredSettings {
  workspaceRoot: string | null
  recent: string[]
  prefs: Prefs
  customAgents: CustomAgentConfig[]
}

export const DEFAULT_PREFS: Prefs = { notifications: true, quietAfterSec: 8, confirmClosePane: false, theme: 'harbor', accent: null, labs: { video: false, board: false, anywhere: false }, welcomeSeen: false }

function sanitizeCustomAgent(raw: unknown): CustomAgentConfig | null {
  if (typeof raw !== 'object' || raw === null) return null
  const r = raw as Record<string, unknown>
  if (typeof r['id'] !== 'string' || !isCustomAgentKind(r['id'])) return null
  if (typeof r['name'] !== 'string' || typeof r['command'] !== 'string' || !Array.isArray(r['args'])) return null
  const name = r['name'].trim()
  const command = r['command'].trim()
  const args = r['args'].filter((arg): arg is string => typeof arg === 'string')
  if (!name || name.length > 60 || !command || command.length > 500 || args.length !== r['args'].length || args.length > 32 || args.some((arg) => arg.length > 1000)) return null
  return { id: r['id'], name, command, args: [...args] }
}

function sanitizeCustomAgents(raw: unknown): CustomAgentConfig[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: CustomAgentConfig[] = []
  for (const entry of raw) {
    const agent = sanitizeCustomAgent(entry)
    if (agent && !seen.has(agent.id)) {
      seen.add(agent.id)
      out.push(agent)
    }
  }
  return out
}

function validDraft(draft: CustomAgentDraft): { name: string; command: string; args: string[] } {
  if (typeof draft !== 'object' || draft === null) throw new Error('Give the agent a name.')
  if (draft.id !== undefined && !isCustomAgentKind(draft.id)) throw new Error('That is not a custom agent.')
  const name = typeof draft.name === 'string' ? draft.name.trim() : ''
  const command = typeof draft.command === 'string' ? draft.command.trim() : ''
  if (!name) throw new Error('Give the agent a name.')
  if (name.length > 60) throw new Error('Keep the name under 60 characters.')
  if (!command) throw new Error('Give the command to start.')
  if (command.length > 500) throw new Error('Keep the command under 500 characters.')
  if (!Array.isArray(draft.args) || draft.args.some((arg) => typeof arg !== 'string')) throw new Error('Arguments must be text.')
  if (draft.args.length > 32) throw new Error('Use at most 32 arguments.')
  if (draft.args.some((arg) => arg.length > 1000)) throw new Error('Keep every argument under 1000 characters.')
  return { name, command, args: [...draft.args] }
}

function diskOf(path: string): string | undefined {
  return /^\/Volumes\/[^/]+/.exec(path)?.[0]
}

function pathParts(path: string): string[] {
  return path.split(/[\\/]/).filter(Boolean)
}

/** How much of `folder`'s real spelling matches its canonical key, counted from the folder upward. */
function spellingScore(folder: string, key: string): number {
  const a = pathParts(folder)
  const b = pathParts(key)
  let score = 0
  while (score < a.length && score < b.length && a[a.length - score - 1] === b[b.length - score - 1]) score += 1
  return score
}

/**
 * Setup commands keyed by the folder itself, not by one spelling of it. A direct path to the folder
 * wins over a link or another spelling of the same folder; anything left is kept in order. This is
 * what lets Settings show, replace and clear the same command main will run.
 */
function canonicalSetupCommands(commands: Record<string, string>): Record<string, string> {
  const entries = Object.entries(commands).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
  const best = new Map<string, { command: string; score: number }>()
  for (const [folder, command] of entries) {
    const key = canonical(folder)
    const score = spellingScore(folder, key)
    const old = best.get(key)
    if (!old || score > old.score) best.set(key, { command, score })
  }
  return Object.fromEntries([...best.entries()].map(([key, entry]) => [key, entry.command]))
}

export class SettingsStore {
  private data: StoredSettings = { workspaceRoot: null, recent: [], prefs: { ...DEFAULT_PREFS }, customAgents: [] }
  private readonly file: string
  /** The folder the window shows as its project. It stays that also when the folder is not there any more. */
  private opened: string | null = null

  /** `cameBack` is called when the last project could not be opened, and is the project again since its folder is there. */
  constructor(
    userDataDir: string,
    private readonly cameBack: () => void = () => undefined
  ) {
    this.file = join(userDataDir, 'regatta-settings.json')
    try {
      if (existsSync(this.file)) {
        const stored = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<StoredSettings>
        this.data = { ...this.data, ...stored, prefs: { ...DEFAULT_PREFS, ...stored.prefs }, customAgents: sanitizeCustomAgents(stored.customAgents) }
      }
    } catch {
      // A broken settings file falls back to defaults.
    }
  }

  private save(next: StoredSettings): void {
    mkdirSync(dirname(this.file), { recursive: true })
    writeFileAtomic(this.file, JSON.stringify(next, null, 2))
    this.data = next
  }

  /** The open project. It looks at no other folder: a recent one can be on a disk that does not answer. */
  openFolder(fallbackRoot: string): string {
    const last = this.data.workspaceRoot
    const before = this.opened
    if (last && before !== last && existsSync(last)) this.opened = last
    const root = (this.opened ??= fallbackRoot)
    if (before && before !== root) this.cameBack()
    return root
  }

  workspace(fallbackRoot: string): WorkspaceInfo {
    const root = this.openFolder(fallbackRoot)
    const key = canonical(root)
    // A folder on another disk is another one, without a look at it.
    const elsewhere = (path: string): boolean => path.startsWith('/Volumes/') && diskOf(path) !== diskOf(key)
    return { root, name: basename(root) || root, recent: this.data.recent.filter((r) => r !== root && (elsewhere(r) || canonical(r) !== key)), canonicalRoot: key }
  }

  /**
   * The project folder to work in. Throws when it was moved, or its disk is not connected: nothing may start or change
   * files in another folder than the one the window shows. `unattended` work was meant for the project that was open last,
   * so it does not run in the folder that stands in for it either.
   */
  root(fallbackRoot: string, unattended = false): string {
    const root = this.openFolder(fallbackRoot)
    const last = this.data.workspaceRoot
    if (unattended && last && last !== root) throw new Error(`The project ${last} is not open: its folder was not there when Regatta started. Connect its disk or put it back, then this can run.`)
    if (!existsSync(root)) throw new Error(`The project folder ${root} is not there. Connect its disk or put it back, or open the project where it is now.`)
    return root
  }

  prefs(): Prefs {
    const commands = this.data.prefs.projectSetupCommands
    return commands ? { ...this.data.prefs, projectSetupCommands: canonicalSetupCommands(commands) } : this.data.prefs
  }

  /** The setup command typed for this project, found by the folder itself rather than its spelling. */
  projectSetup(project: string): string {
    return canonicalSetupCommands(this.data.prefs.projectSetupCommands ?? {})[canonical(project)] ?? ''
  }

  /** Remembers a folder chosen for a pane with the recent projects, without making it the open project. */
  rememberFolder(root: string): void {
    const key = canonical(root)
    const recent = [root, ...this.data.recent.filter((r) => r !== root && canonical(r) !== key)].slice(0, 8)
    this.save({ ...this.data, recent })
  }

  customAgents(): CustomAgentConfig[] {
    return this.data.customAgents.map((agent) => ({ ...agent, args: [...agent.args] }))
  }

  saveCustomAgent(draft: CustomAgentDraft): CustomAgentConfig[] {
    const clean = validDraft(draft)
    const agents = this.customAgents()
    if (draft.id !== undefined) {
      const index = agents.findIndex((agent) => agent.id === draft.id)
      if (index === -1) throw new Error('That agent is not in Settings anymore.')
      agents[index] = { ...clean, id: draft.id }
    } else {
      let id = `custom:${randomBytes(8).toString('hex')}` as CustomAgentConfig['id']
      while (agents.some((agent) => agent.id === id)) id = `custom:${randomBytes(8).toString('hex')}` as CustomAgentConfig['id']
      agents.push({ ...clean, id })
    }
    this.save({ ...this.data, customAgents: agents })
    return this.customAgents()
  }

  removeCustomAgent(id: CustomAgentConfig['id']): CustomAgentConfig[] {
    if (!this.data.customAgents.some((agent) => agent.id === id)) throw new Error('That agent is not in Settings anymore.')
    this.save({ ...this.data, customAgents: this.data.customAgents.filter((agent) => agent.id !== id) })
    return this.customAgents()
  }

  setPrefs(patch: Partial<Prefs>): Prefs {
    const next = { ...patch }
    if (next.projectSetupCommands) next.projectSetupCommands = canonicalSetupCommands(next.projectSetupCommands)
    this.save({ ...this.data, prefs: { ...this.data.prefs, ...next } })
    return this.prefs()
  }

  setWorkspace(root: string): void {
    const key = canonical(root)
    const recent = [root, ...this.data.recent.filter((r) => r !== root && canonical(r) !== key)].slice(0, 8)
    this.save({ ...this.data, workspaceRoot: root, recent })
    this.opened = null
  }
}
