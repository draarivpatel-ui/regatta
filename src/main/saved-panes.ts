// The panes of the window in their order: those that run, and those from before a restart that nobody pressed yet.
// The list is always kept in memory. Only while the setting is on it is saved, in regatta-panes.json.
//
// The file names folders, agents and chats by their ids. No arguments, commands, prompts or screen text ever go in.

import { closeSync, constants, fstatSync, openSync, readSync, readdirSync, rmSync } from 'node:fs'
import { open, readdir } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { isBuiltInAgentKind, isCustomAgentKind } from '../shared/agents'
import { LAYOUTS, type LayoutId } from '../shared/layouts'
import type { AgentKind, SessionInfo } from '../shared/types'
import { writePrivateFile } from './atomic'

export const PANES_FILE = 'regatta-panes.json'
/** Every file of this feature: the panes, those that were set aside, the counter of starts, and what a crash left half written. */
const OWN_FILE = /^regatta-panes[-.]/
const PANES_FILES = /^regatta-panes(\.aside(-\d+)?)?\.json$/
const MAX_PANES = 64
const MAX_BYTES = 256 * 1024
const SAVE_MS = 500
/** Chats a Codex pane named that were not looked at yet. A helper of the agent can report under an id of its own. */
const MAX_UNCHECKED = 20

export interface SavedPane {
  agent: AgentKind
  cwd: string
  worktree: string | null
  branch: string | null
  account: string | null
  /** The id the agent itself gave the chat. Only Claude Code and Codex tell us. */
  chat: string | null
  lastUsed: number | null
  /** False while the folder of an isolated pane is still being set up. */
  setupDone: boolean
}

export interface SavedLayout {
  id: LayoutId
  pinned: boolean
}

/** An id of a chat, and never something an agent would read as an option. */
export function isChatId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)
}

/** The arguments that open this chat again. Only the agents whose chats we know by id can do it. */
export function resumeArgs(agent: AgentKind, chat: string): string[] {
  return agent === 'claude' ? ['--resume', chat] : agent === 'codex' ? ['resume', chat] : []
}

/** Text that is safe to show: no control characters and none that turn the direction of the text. */
function plainText(value: unknown, maxBytes: number): value is string {
  return typeof value === 'string' && value !== '' && Buffer.byteLength(value) <= maxBytes && !/[\p{Cc}\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/u.test(value)
}

function isFolder(value: unknown): value is string {
  return plainText(value, 1024) && isAbsolute(value) && resolve(value) === value
}

function readPane(raw: unknown, now: number): SavedPane | null {
  if (typeof raw !== 'object' || raw === null) return null
  const { agent, cwd, worktree, branch, account, chat, lastUsed, setupDone } = raw as Record<string, unknown>
  if (typeof agent !== 'string' || !(isBuiltInAgentKind(agent) || isCustomAgentKind(agent)) || !isFolder(cwd)) return null
  if (worktree !== null && !(isFolder(worktree) && (cwd === worktree || cwd.startsWith(`${worktree}/`)))) return null
  return {
    agent,
    cwd,
    worktree,
    branch: plainText(branch, 255) ? branch : null,
    account: typeof account === 'string' && /^(claude|codex):[\w-]{1,80}$/.test(account) ? account : null,
    chat: isChatId(chat) && resumeArgs(agent, chat).length > 0 ? chat : null,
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
export function readPanesFile(file: string, now = Date.now()): { panes: SavedPane[]; layout: SavedLayout | null } | null {
  let text: string
  try {
    text = readOwnFile(file)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
  const stored = JSON.parse(text) as { version?: unknown; layout?: { id?: unknown; pinned?: unknown } | null; panes?: unknown } | null
  if (stored?.version !== 1 || !Array.isArray(stored.panes)) throw new Error('The file is from another version.')
  const layout = LAYOUTS.find((l) => l.id === stored.layout?.id)
  return {
    panes: stored.panes.slice(0, MAX_PANES).map((pane) => readPane(pane, now)).filter((pane) => pane !== null),
    layout: layout ? { id: layout.id, pinned: stored.layout?.pinned === true } : null
  }
}

/** Every folder that a file of panes names, also one that was set aside or is of a newer version. Read only. */
export function savedFolders(dir: string): string[] {
  let names: string[] = []
  try {
    names = readdirSync(dir).filter((name) => PANES_FILES.test(name))
  } catch {
    // No app data folder, no files.
  }
  return names.flatMap((name) => {
    try {
      const { panes } = JSON.parse(readOwnFile(join(dir, name))) as { panes: Record<string, unknown>[] }
      return panes.flatMap((pane) => [pane['cwd'], pane['worktree']]).filter(isFolder)
    } catch {
      return []
    }
  })
}

/** Removes every file of this feature, once the setting is turned off. */
export function removePanesFiles(dir: string): void {
  for (const name of readdirSync(dir)) if (OWN_FILE.test(name)) rmSync(join(dir, name), { force: true })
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

  /** A pane was opened, or one from before the restart was started and keeps its place and its chat. */
  opened(info: SessionInfo, setupDone: boolean, chat: string | null): void {
    const { agent, worktree, branch, account } = info
    const slot: Slot = { id: info.id, info, unchecked: [], pane: { agent, cwd: resolve(info.cwd), worktree, branch, account, chat, lastUsed: Date.now(), setupDone } }
    const at = this.slots.findIndex((s) => s.id === info.id)
    if (at === -1) this.slots.push(slot)
    else this.slots[at] = slot
    this.touch(true)
  }

  prepared(id: string): void {
    this.patch(id, { setupDone: true })
  }

  prompted(id: string): void {
    this.patch(id, { lastUsed: Date.now() })
  }

  /** Claude Code names its chat. `empty`: this one has just begun, so it only says that the one before is over. */
  learned(id: string, chat: string, empty = false): void {
    if (this.find(id)?.pane.chat !== chat) this.patch(id, { chat: empty ? null : chat }, true)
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
    this.slots.push(...panes.map(({ id, pane }) => ({ id, pane, info: null, unchecked: [] })))
    this.touch(true)
  }

  setLayout(layout: SavedLayout): void {
    this.view = layout
    this.touch(false)
  }

  layout(): SavedLayout | null {
    return this.view
  }

  list(): readonly { id: string; pane: SavedPane; live: boolean }[] {
    return this.slots.map(({ id, pane, info }) => ({ id, pane, live: info !== null }))
  }

  /** Turns saving on, with the panes that are open now, or off. */
  setSaving(on: boolean): void {
    this.saving = on
    this.written = null
    if (!on) this.stopTimer()
    else for (const slot of this.slots) void this.check(slot)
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

  /** The newest chat of the person counts. What Codex names meanwhile is newer still and has its turn after that. */
  private async check(slot: Slot): Promise<void> {
    if (slot.checking) return
    slot.checking = true
    while (slot.unchecked.length > 0) {
      for (const chat of slot.unchecked.splice(0).reverse()) {
        if (!(await isOwnCodexChat(this.deps.codexHome(slot.pane.account), chat))) continue
        this.learned(slot.id, chat)
        break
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
    const text = JSON.stringify({ version: 1, layout: this.view, panes: this.slots.slice(0, MAX_PANES).map((slot) => slot.pane) })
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
