// The panes of the window in their order: those that run, and those from before a restart that nobody pressed yet.
// The list is always kept in memory. Only while the setting is on it is saved, in regatta-panes.json.
//
// The file names folders, agents and chats by their ids. No arguments, commands, prompts or screen text ever go in.

import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { open, readdir } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { isBuiltInAgentKind, isCustomAgentKind } from '../shared/agents'
import { LAYOUTS, type LayoutId } from '../shared/layouts'
import type { AgentKind, SessionInfo } from '../shared/types'
import { writePrivateFile } from './atomic'
import { CodexKeys } from './codex-keys'

export const PANES_FILE = 'regatta-panes.json'
export const START_FILE = 'regatta-panes-start.json'
/** Panes that were left out of a start. */
export const ASIDE_FILE = /^regatta-panes\.aside(?:\.json|-(?:[2-9]|[1-9]\d+)\.json)$/
/** The two files this feature writes under exactly these names. */
const EXACT_FILES = new Set([PANES_FILE, START_FILE])
/** What a crash can leave half written: writePrivateFile names it after the file it was meant to become. */
const HALF_WRITTEN = /^(regatta-panes\.json|regatta-panes-start\.json)\.tmp-[1-9]\d*$/
/** A pane file that was put out of use because a removed sign-in in it could not be marked. */
const REMOVED_ACCOUNT_FILE = /^regatta-panes(?:\.aside(?:-(?:[2-9]|[1-9]\d+))?)?\.json\.removed-account(?:-(?:[2-9]|[1-9]\d))?$/
const MAX_PANES = 256
const MAX_BYTES = 1024 * 1024
const SAVE_MS = 500
/** Chats a Codex pane named that were not looked at yet. A helper of the agent can report under an id of its own. */
const MAX_UNCHECKED = 20

export interface SavedPane {
  agent: AgentKind
  cwd: string
  worktree: string | null
  /** The project a worktree was made for, when it is known. Older files do not have it yet. */
  project?: string
  branch: string | null
  account: string | null
  /** The id the agent itself gave the chat. Only Claude Code, Codex and Copilot tell us. */
  chat: string | null
  /** The person may have left the chat of this Codex pane, so nobody knows which one was last. Then `chat` is null. */
  unsure: boolean
  /** Whether anything was sent to the agent, so that there is a chat it could have gone on with. */
  begun: boolean
  lastUsed: number | null
  /** False while the folder of an isolated pane is still being set up. */
  setupDone: boolean
}

export interface SavedLayout {
  id: LayoutId
  pinned: boolean
}

export interface PanesFile {
  panes: SavedPane[]
  layout: SavedLayout | null
  /** How many are not here, also those that could not be saved. */
  lost: number
}

/** An id of a chat, and never something an agent would read as an option. */
export function isChatId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)
}

/** The arguments that open this chat again. Only the agents whose chats we know by id can do it. */
export function resumeArgs(agent: AgentKind, chat: string): string[] {
  if (agent === 'claude') return ['--resume', chat]
  if (agent === 'codex') return ['resume', chat]
  if (agent === 'copilot') return [`--resume=${chat}`]
  return []
}

/** Opens Codex's own list of the chats of this folder. The person picks one there, and Escape opens a new chat. */
export const CHOOSE_ARGS = ['resume']

/** Text that is safe to show: no control characters and none that turn the direction of the text. */
function plainText(value: unknown, maxBytes: number): value is string {
  return typeof value === 'string' && value !== '' && Buffer.byteLength(value) <= maxBytes && !/[\p{Cc}\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/u.test(value)
}

function isFolder(value: unknown): value is string {
  return plainText(value, 1024) && isAbsolute(value) && resolve(value) === value
}

/** Whether a pane can be saved: one in a folder with a name that is not safe to show is not read again. */
function canSave({ cwd, worktree, project }: SavedPane): boolean {
  return isFolder(cwd) && (worktree === null || isFolder(worktree)) && (project === undefined || isFolder(project))
}

function readPane(raw: unknown, now: number): SavedPane | null {
  if (typeof raw !== 'object' || raw === null) return null
  const { agent, cwd, worktree, project, branch, account, chat, unsure, begun, lastUsed, setupDone } = raw as Record<string, unknown>
  if (typeof agent !== 'string' || !(isBuiltInAgentKind(agent) || isCustomAgentKind(agent)) || !isFolder(cwd)) return null
  if (worktree !== null && !(isFolder(worktree) && (cwd === worktree || cwd.startsWith(`${worktree}/`)))) return null
  if (project !== undefined && project !== null && !isFolder(project)) return null
  return {
    agent,
    cwd,
    worktree,
    ...(isFolder(project) ? { project } : {}),
    branch: plainText(branch, 255) ? branch : null,
    account: typeof account === 'string' && /^(claude|codex):[\w-]{1,80}$/.test(account) ? account : null,
    chat: unsure !== true && isChatId(chat) && resumeArgs(agent, chat).length > 0 ? chat : null,
    unsure: agent === 'codex' && unsure === true,
    begun: begun === true,
    lastUsed: typeof lastUsed === 'number' && lastUsed > 0 && lastUsed <= now ? lastUsed : null,
    setupDone: setupDone === true
  }
}

/** The text of a file that only this person can have written. Throws when it is anything else. */
export function readOwnFile(file: string): string {
  // Not through a link, and without waiting for a pipe.
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o022) !== 0) throw new Error('This is not a file Regatta wrote.')
    const buffer = Buffer.alloc(MAX_BYTES + 1)
    let size = 0
    for (let n = -1; n !== 0 && size < buffer.length; size += n) n = readSync(fd, buffer, size, buffer.length - size, null)
    if (size > MAX_BYTES) throw new Error('The file is too large.')
    return buffer.toString('utf8', 0, size)
  } finally {
    closeSync(fd)
  }
}

/**
 * Reads a file of panes. Null when there is none; throws when it cannot be used. A pane with something wrong in it is left out
 * and the others stay.
 */
export function readPanesFile(file: string, now = Date.now()): PanesFile | null {
  let text: string
  try {
    text = readOwnFile(file)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
  const stored = JSON.parse(text) as { version?: unknown; layout?: { id?: unknown; pinned?: unknown } | null; panes?: unknown; lost?: unknown } | null
  if (stored?.version !== 1 || !Array.isArray(stored.panes)) throw new Error('The file is from another version.')
  const layout = LAYOUTS.find((l) => l.id === stored.layout?.id)
  const panes = stored.panes.slice(0, MAX_PANES).map((pane) => readPane(pane, now)).filter((pane) => pane !== null)
  return {
    panes,
    lost: stored.panes.length - panes.length + (Number.isSafeInteger(stored.lost) && (stored.lost as number) > 0 ? (stored.lost as number) : 0),
    layout: layout ? { id: layout.id, pinned: stored.layout?.pinned === true } : null
  }
}

export interface Starts {
  /** Starts in a row that brought panes back and did not go well. */
  starts: number
  /** In how many of them the window failed, and not all of Regatta. */
  windows: number
  /** The files with panes that were left out, until the person brings them back or closes the note about them. */
  aside: string[]
  /** Why they were left out. */
  why?: string
}

export function readStarts(dir: string): Starts {
  const count = (value: unknown): number => (typeof value === 'number' && value > 0 ? value : 0)
  try {
    const { starts, windows, aside, why } = JSON.parse(readOwnFile(join(dir, START_FILE))) as Record<string, unknown>
    const known = (Array.isArray(aside) ? aside : []).filter((name): name is string => typeof name === 'string' && ASIDE_FILE.test(name) && existsSync(join(dir, name)))
    return { starts: count(starts), windows: count(windows), aside: known, why: typeof why === 'string' ? why : undefined }
  } catch {
    return { starts: 0, windows: 0, aside: [] }
  }
}

/**
 * Every folder of the saved panes, and of those that were left out while the window still offers them. Read only.
 * A file of this version is read by the same reader that brings the panes back, so one damaged entry leaves the
 * good ones here. When the file cannot be used at all, only the folder-shaped paths its entries still name are
 * known, and those stay protected.
 */
export function savedFolders(dir: string): string[] {
  const ofPanes = (panes: readonly SavedPane[]): string[] => panes.flatMap((pane) => [pane.cwd, pane.worktree]).filter((path): path is string => path !== null)
  const ofUnknown = (panes: unknown): string[] =>
    Array.isArray(panes)
      ? panes.flatMap((pane) => {
          if (typeof pane !== 'object' || pane === null) return []
          const { cwd, worktree } = pane as Record<string, unknown>
          return [cwd, worktree].filter(isFolder)
        })
      : []
  return [PANES_FILE, ...readStarts(dir).aside].flatMap((name) => {
    const file = join(dir, name)
    try {
      return ofPanes(readPanesFile(file)?.panes ?? [])
    } catch {
      try {
        return ofUnknown((JSON.parse(readOwnFile(file)) as { panes?: unknown }).panes)
      } catch {
        return []
      }
    }
  })
}

/**
 * Puts a marker in place of a removed sign-in in the file of open panes and every file set aside. A file that cannot be
 * marked is renamed out of the names Regatta reads, so a sign-in added again under its old name never gets its chat.
 * The answer names every file that could not be marked, whether putting it out of use worked or not.
 */
export function markRemovedAccount(dir: string, account: string, marker: string): string[] {
  let names: string[] = []
  try {
    names = readdirSync(dir).filter((name) => name === PANES_FILE || ASIDE_FILE.test(name))
  } catch {
    return []
  }
  const unmarked: string[] = []
  for (const name of names) {
    const file = join(dir, name)
    try {
      const stored = JSON.parse(readOwnFile(file)) as Record<string, unknown> | null
      if (typeof stored !== 'object' || stored === null || !Array.isArray(stored['panes'])) throw new Error('The file is not one of panes.')
      let changed = false
      const panes = (stored['panes'] as unknown[]).map((raw) => {
        if (typeof raw !== 'object' || raw === null || (raw as Record<string, unknown>)['account'] !== account) return raw
        changed = true
        return { ...(raw as Record<string, unknown>), account: marker }
      })
      if (changed) writePrivateFile(file, JSON.stringify({ ...stored, panes }))
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue
      let out = false
      for (let n = 1; !out && n < 100; n++) {
        try {
          renameSync(file, `${file}.removed-account${n === 1 ? '' : `-${n}`}`)
          out = true
        } catch (renameErr) {
          if ((renameErr as NodeJS.ErrnoException).code !== 'EEXIST' && (renameErr as NodeJS.ErrnoException).code !== 'ENOTEMPTY') break
        }
      }
      if (!out) {
        try {
          rmSync(file, { force: true })
        } catch {
          // Told below: there was no safe way to keep it out of use.
        }
      }
      unmarked.push(name)
    }
  }
  return unmarked
}

/** Removes every file of this feature, once the setting is turned off. */
export function removePanesFiles(dir: string): void {
  for (const name of readdirSync(dir)) if (EXACT_FILES.has(name) || ASIDE_FILE.test(name) || HALF_WRITTEN.test(name) || REMOVED_ACCOUNT_FILE.test(name)) rmSync(join(dir, name), { force: true })
}

/** Removes the rest of a write a crash cut short. The file it was meant for is whole or missing either way. */
export function removeHalfWritten(dir: string): void {
  let names: string[] = []
  try {
    names = readdirSync(dir)
  } catch {
    return
  }
  for (const name of names) if (HALF_WRITTEN.test(name)) rmSync(join(dir, name), { force: true })
}

/**
 * Whether this is the chat of the person and not one of a helper agent. The first line of the file Codex keeps of a chat says
 * so; what was said in the chat comes after it and is not read. When the file is not found, the answer is no.
 */
export async function isOwnCodexChat(codexHome: string, chat: string): Promise<boolean> {
  // The id begins with the time it was made, and the folders are days, in the time of this computer.
  const made = parseInt(chat.replace('-', '').slice(0, 12), 16)
  for (const offset of [0, -1, 1]) {
    const day = new Date(made + offset * 86_400_000)
    if (Number.isNaN(day.getTime())) return false
    const folder = join(codexHome, 'sessions', String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, '0'), String(day.getDate()).padStart(2, '0'))
    const name = (await readdir(folder).catch(() => [] as string[])).find((entry) => entry.endsWith(`-${chat}.jsonl`))
    if (!name) continue
    try {
      const file = await open(join(folder, name))
      let line = ''
      try {
        for await (line of file.readLines({ end: MAX_BYTES })) break
      } finally {
        await file.close()
      }
      const { type, payload } = JSON.parse(line) as { type?: unknown; payload?: { id?: unknown; source?: unknown; parent_thread_id?: unknown } }
      // The source of a helper is an object that names the chat it works for.
      return type === 'session_meta' && payload?.id === chat && !payload.parent_thread_id && !(payload.source && typeof payload.source === 'object')
    } catch {
      return false
    }
  }
  return false
}

interface Slot {
  id: string
  pane: SavedPane
  /** The running pane, or null while it only stands in its old place. */
  info: SessionInfo | null
  unchecked: string[]
  checking?: boolean
  keys: CodexKeys
  /** Codex shows its list of chats. */
  choosing?: boolean
  /** Every chat this live pane was continued with or learned. Memory only: being unsure changes what is saved, never this. */
  usedChats: Set<string>
  /** The person set up keys of their own in Codex. */
  ownKeys?: boolean
}

export interface PaneListDeps {
  dir: string
  /** The folder Codex keeps its chats in for this sign-in. */
  codexHome: (account: string | null) => string
  /** A pane opened, closed or changed its chat, so another one can say something else now. */
  changed?: () => void
  log?: (message: string) => void
}

export class PaneList {
  private slots: Slot[] = []
  private view: SavedLayout | null = null
  private saving = false
  private ended = false
  private timer: NodeJS.Timeout | null = null
  private written: string | null = null

  constructor(private readonly deps: PaneListDeps) {}

  /** A pane was opened, or one from before the restart was started and keeps its place and its chat. `choosing`: it is picked in Codex. */
  opened(info: SessionInfo, setupDone: boolean, chat: string | null, choosing = false, project?: string): void {
    const { agent, worktree, branch, account } = info
    const pane: SavedPane = {
      agent,
      cwd: resolve(info.cwd),
      worktree,
      ...(project !== undefined && isFolder(project) ? { project } : {}),
      branch,
      account,
      chat,
      unsure: false,
      begun: chat !== null || choosing,
      lastUsed: Date.now(),
      setupDone
    }
    const slot: Slot = { id: info.id, info, unchecked: [], keys: new CodexKeys(), choosing, usedChats: new Set(chat ? [chat] : []), pane }
    const at = this.slots.findIndex((s) => s.id === info.id)
    if (at === -1) this.slots.push(slot)
    else this.slots[at] = slot
    this.touch(true)
  }

  prepared(id: string): void {
    this.patch(id, { setupDone: true })
  }

  /** Enter was pressed. */
  submitted(id: string): void {
    this.patch(id, { begun: true, lastUsed: Date.now() })
  }

  /** Keys, a paste or a click on their way to the pane. The first that may leave the chat makes a Codex pane unsure for good. */
  typed(id: string, data: string): void {
    const slot = this.find(id)
    if (slot?.pane.agent !== 'codex' || slot.pane.unsure) return
    if (slot.choosing) {
      // Until something is sent no chat is known, so no key can leave one. The first Enter picks a chat, or sends a prompt.
      const enter = data.indexOf('\r')
      if (enter === -1) slot.keys.leaves(data)
      // Tab can send as well.
      if (enter === -1 && !(data === '\t' && slot.keys.typed)) return
      slot.choosing = false
      slot.keys = new CodexKeys()
      if (enter !== -1 && enter < data.length - 1) this.typed(id, data.slice(enter + 1))
      return
    }
    if (slot.keys.leaves(data) || (this.saving && this.hasOwnKeys(slot))) this.leave(slot)
  }

  /** Claude Code names its chat. `empty`: this one has just begun, so it only says that the one before is over. */
  learned(id: string, chat: string, empty = false): void {
    const slot = this.find(id)
    if (slot?.info) slot.usedChats.add(chat)
    if (slot?.pane.chat !== chat) this.patch(id, empty ? { chat: null, begun: false } : { chat, begun: true }, true)
  }

  /** Copilot cleared its chat and is still running: the empty replacement has no id yet. */
  cleared(id: string): void {
    this.patch(id, { chat: null, begun: false }, true)
  }

  /** Codex names the chat a turn ended in. While nothing is saved, nothing is looked up either. */
  notified(id: string, chat: string): void {
    const slot = this.find(id)
    if (!slot || slot.pane.chat === chat) return
    slot.unchecked = [...slot.unchecked.filter((c) => c !== chat), chat].slice(-MAX_UNCHECKED)
    if (this.saving) void this.check(slot)
  }

  /** The pane is gone for good. */
  closed(id: string): boolean {
    if (this.ended || !this.find(id)) return false
    this.slots = this.slots.filter((slot) => slot.id !== id)
    this.touch(true)
    return true
  }

  /** Puts panes from before a restart in the list, behind those that are there. Nothing is started. */
  bringBack(panes: { id: string; pane: SavedPane }[]): void {
    this.slots.push(...panes.map(({ id, pane }) => ({ id, pane, info: null, unchecked: [], keys: new CodexKeys(), usedChats: new Set<string>() })))
    this.touch(true)
  }

  /** A sign-in was removed: panes that remember it get an id no sign-in can ever have. */
  accountRemoved(account: string, marker: string): void {
    let changed = false
    for (const slot of this.slots) {
      if (slot.pane.account !== account) continue
      slot.pane.account = marker
      slot.ownKeys = undefined
      changed = true
    }
    if (changed) {
      this.touch(true)
      this.saveNow()
    }
  }

  setLayout(layout: SavedLayout): void {
    this.view = layout
    this.touch(false)
  }

  layout(): SavedLayout | null {
    return this.view
  }

  list(): readonly { id: string; pane: SavedPane; live: boolean; usedChats: readonly string[] }[] {
    return this.slots.map(({ id, pane, info, usedChats }) => ({ id, pane, live: info !== null, usedChats: [...usedChats] }))
  }

  /** Turns saving on, with the panes that are open now, or off. */
  setSaving(on: boolean): void {
    this.saving = on
    this.written = null
    if (!on) this.stopTimer()
    else
      for (const slot of this.slots) {
        if (this.hasOwnKeys(slot)) this.leave(slot)
        void this.check(slot)
      }
    this.touch(false)
  }

  /** The last save, before the panes are closed because the app quits. Nothing after it reaches the file. */
  finish(): void {
    if (this.ended) return
    for (const { pane, info } of this.slots) if (info) pane.lastUsed = Math.max(pane.lastUsed ?? 0, info.status.since)
    this.stopTimer()
    this.saveNow()
    this.ended = true
  }

  private stopTimer(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  private find(id: string): Slot | undefined {
    return this.slots.find((slot) => slot.id === id)
  }

  private patch(id: string, patch: Partial<SavedPane>, tell = false): void {
    const slot = this.find(id)
    if (!slot) return
    Object.assign(slot.pane, patch)
    this.touch(tell)
  }

  /** From now on, until its agent is started again, nobody knows which chat the pane is in. */
  private leave(slot: Slot): void {
    slot.unchecked = []
    this.patch(slot.id, { chat: null, unsure: true }, true)
  }

  /** A key was pressed that means something else with keys of one's own, or in the mode with the keys of vim. */
  private hasOwnKeys(slot: Slot): boolean {
    if (slot.pane.agent !== 'codex' || slot.pane.unsure || slot.choosing || !slot.keys.special) return false
    if (slot.ownKeys === undefined) {
      try {
        slot.ownKeys = /keymap|vim_mode_default\s*=\s*true/.test(readFileSync(join(this.deps.codexHome(slot.pane.account), 'config.toml'), 'utf8'))
      } catch {
        slot.ownKeys = false
      }
    }
    return slot.ownKeys
  }

  /** The first chat of the person that Codex names is the one of the pane. Another one after it means that they left it. */
  private async check(slot: Slot): Promise<void> {
    if (slot.checking) return
    slot.checking = true
    while (slot.unchecked.length > 0) {
      for (const chat of slot.unchecked.splice(0)) {
        const own = await isOwnCodexChat(this.deps.codexHome(slot.pane.account), chat)
        if (slot.pane.unsure) break
        if (!own || slot.pane.chat === chat) continue
        // A turn that ends before any Enter was seen in the list: a chat was picked in a way Regatta does not see, and half a
        // command may be typed by now.
        if (slot.pane.chat === null && !slot.choosing) this.learned(slot.id, chat)
        else this.leave(slot)
      }
    }
    slot.checking = false
  }

  private touch(tell: boolean): void {
    if (this.ended) return
    if (tell) this.deps.changed?.()
    if (!this.saving) return
    this.timer ??= setTimeout(() => {
      this.timer = null
      this.saveNow()
    }, SAVE_MS)
  }

  /** Saves now what waits to be saved. False when the file does not hold the list of panes. */
  saveNow(): boolean {
    if (!this.saving) return false
    const panes = this.slots.map((slot) => slot.pane).filter(canSave).slice(0, MAX_PANES)
    const text = JSON.stringify({ version: 1, layout: this.view, panes, lost: this.slots.length - panes.length })
    if (text === this.written) return true
    try {
      writePrivateFile(join(this.deps.dir, PANES_FILE), text)
      this.written = text
      return true
    } catch (err) {
      // The file from before is still whole, and the next change tries again.
      this.deps.log?.(`the open panes could not be saved: ${err instanceof Error ? err.message : String(err)}`)
      return false
    }
  }
}
