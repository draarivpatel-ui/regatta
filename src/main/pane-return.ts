// Shows the panes from before a restart again. Nothing is started here before the person presses the button of a pane.
//
// Panes that make Regatta close at every start would keep it from opening at all. So each start that brings panes back is
// counted before their file is opened, and the count goes away once the window has shown them and lived on for a while.
// After two starts that did not get that far, the third opens without them and says so.

import { randomUUID } from 'node:crypto'
import { existsSync, renameSync, rmSync } from 'node:fs'
import { lstat, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { AgentKind, DetectedAgent, ReturnedKind, ReturnedPane, ReturnedPanes } from '../shared/types'
import { writePrivateFile } from './atomic'
import { PANES_FILE, readOwnFile, readPanesFile, removePanesFiles, type PaneList, type SavedLayout, type SavedPane } from './saved-panes'
import type { SessionManager } from './sessions'

const START_FILE = 'regatta-panes-start.json'
const BAD_STARTS = 2
/** How long the window must live on after it showed the panes. */
const GOOD_AFTER_MS = 20_000
/** How long one look at a folder may take. A disk that does not answer must not hold up anything else. */
const LOOK_MS = 2000
/** Each look that never ends keeps one of the few threads all file work shares, so not more than this many at a time. */
const MAX_HANGING = 2

interface Starts {
  starts: number
  /** The file with the panes that were left out, until the person tried again or closed the note about it. */
  aside?: string
}

export interface PaneReturnDeps {
  dir: string
  list: PaneList
  /** False when nothing keeps a second Regatta from writing the same files. */
  locked: () => boolean
  agents: () => DetectedAgent[]
  /** Whether this is a sign-in of this agent. */
  hasAccount: (agent: AgentKind, account: string | null) => boolean
  create: SessionManager['create']
  emit: (state: ReturnedPanes) => void
}

export class PaneReturn {
  private used = false
  private notice: ReturnedPanes['notice'] = null
  private aside: string | undefined
  /** Panes were brought back and it is not known yet whether that went well. */
  private trying = false
  private drawnTimer: NodeJS.Timeout | null = null
  private attempt = 0
  private readonly missing = new Set<string>()
  private readonly errors = new Map<string, string>()
  private readonly starting = new Set<string>()
  private hanging = 0

  constructor(private readonly deps: PaneReturnDeps) {}

  /** The app starts with the setting on. */
  open(): void {
    this.used = true
    if (!this.deps.locked()) return this.sitOut('Regatta cannot tell whether another copy of it is open. Your panes stay closed this time and are not saved.')
    const { starts, aside } = this.readStarts()
    try {
      if (starts >= BAD_STARTS) {
        this.aside = this.setAside() ?? aside
        this.writeStarts(0)
        this.askAgain()
      } else {
        this.aside = aside
        this.writeStarts(starts + 1)
        this.trying = true
        this.bringBack(PANES_FILE, true)
        if (!this.trying) this.writeStarts(0)
        if (aside) this.askAgain()
      }
    } catch (err) {
      console.error('[panes] the panes did not come back:', err)
      this.trying = false
      return this.sitOut('Regatta could not write to its app data folder. Your panes stay closed this time and are not saved.')
    }
    this.deps.list.setSaving(true)
  }

  /** The person turned the setting on or off. */
  set(on: boolean): void {
    this.used = true
    this.notice = null
    if (!on) {
      this.deps.list.setSaving(false)
      this.trying = false
      this.aside = undefined
      this.stopTimer()
      try {
        if (this.deps.locked()) removePanesFiles(this.deps.dir)
      } catch (err) {
        console.error('[panes] the saved panes could not be removed:', err)
      }
    } else if (this.deps.locked()) this.deps.list.setSaving(true)
    else this.sitOut('Regatta cannot tell whether another copy of it is open. Your panes are not saved this time.')
    this.changed()
  }

  state(): ReturnedPanes {
    const slots = this.deps.list.list()
    return {
      panes: slots.filter((slot) => !slot.live).map(({ id, pane }) => this.describe(id, pane)),
      order: slots.map(({ id }) => id),
      layout: this.deps.list.layout(),
      notice: this.notice,
      attempt: this.attempt
    }
  }

  /** Something in the list of panes changed. */
  changed(): void {
    if (this.used) this.deps.emit(this.state())
  }

  setLayout(layout: SavedLayout): void {
    this.deps.list.setLayout(layout)
  }

  /** The window has shown the panes. */
  drawn(): void {
    if (this.trying) this.drawnTimer ??= setTimeout(() => this.wentWell(), GOOD_AFTER_MS)
  }

  /** The window crashed or stopped answering, so what it showed does not count. */
  windowFailed(): void {
    this.stopTimer()
  }

  /** The app quits: the last save, before the panes are closed. A quit counts as a good start only if the window had shown the panes. */
  finish(): void {
    this.deps.list.finish()
    if (this.drawnTimer) this.wentWell()
  }

  /** Starts the pane, if it still is what the button said. */
  async start(id: string, kind: ReturnedKind, cols: number, rows: number): Promise<void> {
    const pane = this.find(id)
    if (!pane || this.starting.has(id)) return
    this.starting.add(id)
    this.errors.delete(id)
    try {
      await this.look(id, pane)
      if (this.kindOf(id, pane) !== kind || !this.find(id)) return
      const account = kind === 'sign-in' ? null : pane.account
      const folder = pane.worktree ? { root: pane.cwd, worktree: pane.worktree, branch: pane.branch, done: true, held: [] } : null
      await this.deps.create({ agent: pane.agent, cwd: pane.cwd, cols, rows, account }, undefined, folder, { id, chat: kind === 'chat' ? pane.chat : null })
    } catch (err) {
      this.errors.set(id, err instanceof Error ? err.message : String(err))
    } finally {
      this.starting.delete(id)
      this.changed()
    }
  }

  /** Looks for the folder again, and for those of the other panes, which may be on the same disk. Starts nothing. */
  async lookAgain(id: string): Promise<void> {
    this.errors.delete(id)
    for (const other of [id, ...[...this.missing].filter((x) => x !== id)]) {
      const pane = this.find(other)
      if (!pane) continue
      await this.look(other, pane)
      this.changed()
    }
  }

  /** The person closed a pane that was not started. */
  close(id: string): boolean {
    return this.find(id) !== undefined && this.deps.list.closed(id)
  }

  /** Brings back the panes that were left out. That counts as a new attempt. */
  tryAgain(): void {
    const { aside } = this
    if (!aside) return
    this.writeStarts(1)
    this.trying = true
    this.stopTimer()
    this.notice = null
    const back = this.bringBack(aside, false)
    // They are in the file of the open panes from now on.
    if (!back || this.deps.list.saveNow()) {
      this.aside = undefined
      this.writeStarts(back ? 1 : 0)
      if (back) rmSync(join(this.deps.dir, aside), { force: true })
    }
    this.changed()
  }

  /** Closes the note. The file it was about stays. */
  dismiss(): void {
    this.notice = null
    if (this.aside) {
      this.aside = undefined
      this.writeStarts(this.trying ? 1 : 0)
    }
    this.changed()
  }

  private find(id: string): SavedPane | undefined {
    return this.deps.list.list().find((slot) => slot.id === id && !slot.live)?.pane
  }

  private sitOut(text: string): void {
    this.notice = { text, again: false }
  }

  private askAgain(): void {
    if (this.aside) this.notice = { text: 'Regatta closed twice while opening your panes, so it left them out this time.', again: true }
  }

  /** Reads a file of panes into the list, if there are any. A file that cannot be used is set aside, so that nothing writes over it. */
  private bringBack(name: string, withLayout: boolean): boolean {
    let read: ReturnType<typeof readPanesFile>
    try {
      read = readPanesFile(join(this.deps.dir, name))
    } catch (err) {
      console.error('[panes] the saved panes could not be read:', err)
      if (name === PANES_FILE) this.setAside()
      this.notice = { text: 'Your panes from last time could not be read.', again: false }
      read = null
    }
    const panes = (read?.panes ?? []).map((pane) => ({ id: randomUUID().slice(0, 8), pane }))
    if (panes.length === 0) {
      this.trying = false
      return false
    }
    this.attempt++
    if (withLayout && read?.layout) this.deps.list.setLayout(read.layout)
    this.deps.list.bringBack(panes)
    void (async () => {
      for (const { id, pane } of panes) {
        await this.look(id, pane)
        if (this.missing.has(id)) this.changed()
      }
    })()
    return true
  }

  /** Moves the file of panes out of the way, under a name that is not in use. Null when there is none. */
  private setAside(): string | undefined {
    for (let n = 1; ; n++) {
      const name = `regatta-panes.aside${n === 1 ? '' : `-${n}`}.json`
      if (existsSync(join(this.deps.dir, name))) continue
      try {
        renameSync(join(this.deps.dir, PANES_FILE), join(this.deps.dir, name))
        return name
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined
        throw err
      }
    }
  }

  private readStarts(): Starts {
    try {
      const { starts, aside } = JSON.parse(readOwnFile(join(this.deps.dir, START_FILE))) as Partial<Starts>
      const known = typeof aside === 'string' && /^regatta-panes\.aside(-\d+)?\.json$/.test(aside) && existsSync(join(this.deps.dir, aside))
      return { starts: typeof starts === 'number' && starts > 0 ? starts : 0, aside: known ? aside : undefined }
    } catch {
      return { starts: 0 }
    }
  }

  private writeStarts(starts: number): void {
    const file = join(this.deps.dir, START_FILE)
    if (starts === 0 && !this.aside) rmSync(file, { force: true })
    else writePrivateFile(file, JSON.stringify({ starts, aside: this.aside } satisfies Starts))
  }

  private wentWell(): void {
    this.stopTimer()
    this.trying = false
    try {
      this.writeStarts(0)
    } catch (err) {
      console.error('[panes] the count of starts could not be cleared:', err)
    }
  }

  private stopTimer(): void {
    if (this.drawnTimer) clearTimeout(this.drawnTimer)
    this.drawnTimer = null
  }

  private describe(id: string, pane: SavedPane): ReturnedPane {
    const { agent, cwd, lastUsed } = pane
    return { id, agent, cwd, lastUsed, kind: this.kindOf(id, pane), error: this.errors.get(id) ?? null }
  }

  private kindOf(id: string, pane: SavedPane): ReturnedKind {
    const agent = this.deps.agents().find((a) => a.kind === pane.agent)
    if (!agent) return 'no-agent'
    if (this.missing.has(id)) return 'no-folder'
    if (!agent.installed) return 'not-installed'
    if (!pane.setupDone) return 'setup'
    if (pane.agent === 'shell') return 'terminal'
    if ((pane.agent === 'claude' || pane.agent === 'codex') && !this.deps.hasAccount(pane.agent, pane.account)) return 'sign-in'
    if (!pane.chat) return 'new'
    // Two panes in one chat would write over each other.
    const slots = this.deps.list.list()
    const at = slots.findIndex((slot) => slot.id === id)
    return slots.some((slot, i) => i !== at && slot.pane.chat === pane.chat && (slot.live || i < at)) ? 'open' : 'chat'
  }

  private async look(id: string, pane: SavedPane): Promise<void> {
    // A worktree whose .git file is gone is only what was left of it, and git would take its files for ones of another folder.
    const there = (await this.ask(async () => (await stat(pane.cwd)).isDirectory())) && (!pane.worktree || (await this.ask(async () => Boolean(await lstat(join(pane.worktree!, '.git'))))))
    if (there) this.missing.delete(id)
    else this.missing.add(id)
  }

  /** The answer, or false when it takes too long. */
  private async ask(question: () => Promise<boolean>): Promise<boolean> {
    if (this.hanging >= MAX_HANGING) return false
    let late: NodeJS.Timeout | undefined
    let over = false
    const answer = question().catch(() => false).finally(() => {
      if (over) this.hanging--
    })
    const limit = new Promise<false>((resolve) => {
      late = setTimeout(() => {
        over = true
        this.hanging++
        resolve(false)
      }, LOOK_MS)
    })
    return Promise.race([answer, limit]).finally(() => clearTimeout(late))
  }
}
