// Small JSON settings file in the app's user data folder.

import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, statSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { isCustomAgentKind } from '../shared/agents'
import type { CustomAgentConfig, CustomAgentDraft, Prefs, WorkspaceInfo } from '../shared/types'
import { writeFileAtomic } from './atomic'
import { canonical } from './paths'

interface SetupFolder {
  folder: string
  /** Inode and birth time of that folder, when known: another folder at the same path has another one. */
  id?: string
  /** 0.1.15 may write another one under the same spelling. That one is for the folder the spelling leads to then. */
  command: string
}

interface StoredSettings {
  workspaceRoot: string | null
  recent: string[]
  prefs: Prefs
  customAgents: CustomAgentConfig[]
  /** By the spelling used in `prefs.projectSetupCommands`: the real folder each command was written for. 0.1.15 keeps this and does not use it. */
  setupFolders?: Record<string, SetupFolder>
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

/** The folder itself, whatever lies in it: another one at the same path has another one. */
function folderId(path: string): string | null {
  try {
    const st = statSync(path, { bigint: true })
    return st.isDirectory() ? `${st.ino}:${st.birthtimeNs}` : null
  } catch {
    return null
  }
}

/** The real folder a setup command was typed for. Links are followed even while their target is not there, with a loop limit. */
function realFolder(path: string): string | null {
  let at = resolve(path)
  const seen = new Set<string>()
  for (let links = 0; links < 20; links++) {
    if (existsSync(at)) return canonical(at)
    if (seen.has(at)) return null
    seen.add(at)
    let next: string | null = null
    try {
      for (let part = at; part !== dirname(part); part = dirname(part)) {
        if (lstatSync(part, { throwIfNoEntry: false })?.isSymbolicLink()) {
          next = resolve(dirname(part), readlinkSync(part), relative(part, at))
          break
        }
      }
    } catch {
      return null
    }
    if (!next) return links > 0 ? canonical(at) : null
    at = next
  }
  return null
}

/** Which folder a spelling means for a setup command, also while that folder is not there. */
function whichFolder(path: string): string {
  return realFolder(path) ?? canonical(path)
}

/**
 * Setup commands keyed by the folder itself, not by one spelling of it. A direct path to the folder
 * wins over a link or another spelling of the same folder; anything left is kept in order. This is
 * what lets Settings show, replace and clear the same command main will run. `folderOf` says null for
 * a folder that is not there.
 */
function bySetupFolder(commands: Record<string, string>, folderOf: (spelling: string, command: string) => SetupFolder | null): { commands: Record<string, string>; folders: Record<string, SetupFolder> } {
  const entries = Object.entries(commands).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
  const best = new Map<string, { command: string; score: number }>()
  const folders: Record<string, SetupFolder> = {}
  for (const [spelling, command] of entries) {
    const note = folderOf(spelling, command)
    if (note) folders[spelling] = { ...note, command }
    const key = note?.folder ?? spelling
    const score = spellingScore(spelling, key)
    const old = best.get(key)
    if (!old || score > old.score) best.set(key, { command, score })
  }
  return { commands: Object.fromEntries([...best.entries()].map(([key, entry]) => [key, entry.command])), folders }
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
    this.setupCommands()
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
    const key = whichFolder(root)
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
    return this.data.prefs.projectSetupCommands ? { ...this.data.prefs, projectSetupCommands: this.setupCommands() } : this.data.prefs
  }

  /** Which folder one setup spelling means, using the note it already has when there is one. */
  private setupFolderOf(spelling: string, command: string, changing = false): SetupFolder | null {
    const real = realFolder(spelling)
    const now = real ? folderId(spelling) : null
    const stored = this.data.setupFolders
    const notes: [string, SetupFolder][] = []
    if (typeof stored === 'object' && stored !== null) {
      for (const [at, note] of Object.entries(stored)) {
        if (typeof note === 'object' && note !== null && typeof note.folder === 'string') notes.push([at, note])
      }
    }
    const written =
      notes.find(([at, note]) => at === spelling && note.command === command)?.[1] ??
      notes.find(([, note]) => note.command === command && (note.folder === real || note.folder === spelling))?.[1] ??
      (changing ? notes.find(([, note]) => note.folder === real || note.folder === spelling)?.[1] : undefined)
    if (written) {
      if (typeof written.id === 'string') return { folder: now === written.id && real !== null ? real : written.folder, id: written.id, command }
      if (real === written.folder) return { folder: written.folder, ...(now ? { id: now } : {}), command }
      const old = folderId(written.folder)
      return { folder: written.folder, ...(old ? { id: old } : {}), command }
    }
    return { folder: real ?? canonical(spelling), ...(now ? { id: now } : {}), command }
  }

  /**
   * The setup commands by their real folders. A spelling is looked up once and the folder written down: a link that is
   * pointed at another project later does not take the command there. When the folder itself moves, its number says so.
   */
  private setupCommands(): Record<string, string> {
    const known = this.data.setupFolders ?? {}
    const { commands, folders } = bySetupFolder(this.data.prefs.projectSetupCommands ?? {}, (spelling, command) => this.setupFolderOf(spelling, command))
    if (JSON.stringify(folders) !== JSON.stringify(known)) {
      const data = { ...this.data, setupFolders: folders }
      try {
        this.save(data)
      } catch {
        // A full disk: it holds for now, and the next start tries again.
        this.data = data
      }
    }
    return commands
  }

  /** The setup command typed for this project, found by the folder itself rather than its spelling. */
  projectSetup(project: string): string {
    const key = whichFolder(project)
    const command = this.setupCommands()[key]
    if (!command) return ''
    const written = Object.values(this.data.setupFolders ?? {}).find((note) => typeof note === 'object' && note !== null && note.folder === key && note.command === command)
    return written?.id && folderId(project) !== written.id ? '' : command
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
    let { setupFolders } = this.data
    if (next.projectSetupCommands) {
      // The window names folders the way `prefs` did. One of those stays what it is, also when a link took its place.
      // This also leaves only whole notes.
      this.setupCommands()
      const result = bySetupFolder(next.projectSetupCommands, (spelling, command) => this.setupFolderOf(spelling, command, true))
      next.projectSetupCommands = result.commands
      setupFolders = Object.fromEntries(
        Object.entries(result.commands).flatMap(([folder, command]) => {
          const note = Object.values(result.folders).find((written) => written.folder === folder && written.command === command)
          return note ? [[folder, note]] : []
        })
      )
    }
    this.save({ ...this.data, ...(setupFolders ? { setupFolders } : {}), prefs: { ...this.data.prefs, ...next } })
    return this.prefs()
  }

  setWorkspace(root: string): void {
    const key = canonical(root)
    const recent = [root, ...this.data.recent.filter((r) => r !== root && canonical(r) !== key)].slice(0, 8)
    this.save({ ...this.data, workspaceRoot: root, recent })
    this.opened = null
  }
}
