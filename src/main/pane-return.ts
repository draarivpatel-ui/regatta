// Shows the panes from before a restart again. Nothing is started here before the person presses the button of a pane.
//
// Panes that make Regatta close at every start would keep it from opening at all. So each start that brings panes back is
// counted before their file is opened, and the count goes away once the window has shown them and lived on for a while.
// After two starts that did not get that far, the third opens without them and says so.

import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { lstat, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { AgentKind, DetectedAgent, ReturnedKind, ReturnedPane, ReturnedPanes } from '../shared/types'
import { writePrivateFile } from './atomic'
import { ASIDE_FILE, PANES_FILE, START_FILE, readPanesFile, readStarts, removePanesFiles, type Starts, type PaneList, type SavedLayout, type SavedPane } from './saved-panes'
import type { SessionManager } from './sessions'

const BAD_STARTS = 2
/** How long the window must live on after it showed the panes. */
const GOOD_AFTER_MS = 20_000
/** How long one look at a folder may take. A disk that does not answer must not hold up anything else. */
const LOOK_MS = 2000
/** Each look that never ends keeps one of the few threads all file work shares, so not more than this many at a time. */
const MAX_HANGING = 2

/** Why panes were left out. */
const WHY = {
  closed: 'Regatta closed twice while opening your panes, so it left them out this time.',
  window: 'The window stopped working twice with your panes in it, so Regatta left them out this time.',
  both: 'Regatta closed once and its window stopped working once while opening your panes, so it left them out this time.',
  unread: 'Your panes from last time could not be read.'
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
  /** Why nothing is brought back or saved this time. */
  private out: string | null = null
  /** Files with panes that were left out and can be asked for, the oldest first. */
  private aside: string[] = []
  private why: keyof typeof WHY = 'closed'
  /** Saving failed after they were brought back, so they are in the window and in their file. The next start asks again. */
  private asked = false
  /** Panes that could not be kept. */
  private lost = 0
  private starts = 0
  private windows = 0
  /** Panes were brought back and it is not known yet whether that went well. */
  private trying = false
  private shown = false
  private failed = false
  private drawnTimer: NodeJS.Timeout | null = null
  private attempt = 0
  /** The panes whose folder is not there, and those where nobody could look. */
  private readonly missing = new Map<string, 'no-folder' | 'unlooked'>()
  private readonly errors = new Map<string, string>()
  private readonly starting = new Set<string>()
  /** The disk of each look that did not end. Null for the one of the system. */
  private readonly hanging: (string | null)[] = []

  constructor(private readonly deps: PaneReturnDeps) {}

  /** The app starts with the setting on. */
  open(): void {
    this.used = true
    if (!this.deps.locked()) return this.sitOut('Regatta cannot tell whether another copy of it is open. Your panes stay closed this time and are not saved.')
    const { starts, windows, aside, why } = readStarts(this.deps.dir)
    this.aside = aside
    if (why && Object.hasOwn(WHY, why)) this.why = why as keyof typeof WHY
    try {
      if (starts >= BAD_STARTS) {
        this.setAside(windows === 0 ? 'closed' : windows >= starts ? 'window' : 'both')
        this.writeStarts(0)
      } else {
        this.windows = windows
        this.writeStarts(starts + 1)
        this.trying = true
        if (!this.bringBack(PANES_FILE, true)) this.setAside('unread')
        if (!this.trying) this.writeStarts(0)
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
    this.out = null
    this.lost = 0
    if (!on) {
      this.deps.list.setSaving(false)
      this.trying = false
      this.aside = []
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
    const again = !this.out && !this.asked && this.aside.length > 0
    const lost = this.lost === 1 ? '1 pane from last time could not be kept.' : `${this.lost} panes from last time could not be kept.`
    const text = this.out ?? [this.lost > 0 && lost, again && WHY[this.why]].filter(Boolean).join(' ')
    return {
      panes: slots.filter((slot) => !slot.live).map(({ id, pane }) => this.describe(id, pane)),
      order: slots.map(({ id }) => id),
      layout: this.deps.list.layout(),
      notice: text ? { text, again } : null,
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
    this.shown = true
    this.windowAnswers()
    if (this.trying) this.drawnTimer ??= setTimeout(() => this.wentWell(), GOOD_AFTER_MS)
  }

  /** The window crashed or stopped answering, so what it showed does not count. */
  windowFailed(): void {
    this.stopTimer()
    this.noteFailed(true)
  }

  /** It was only slow. Its time begins again. */
  windowAnswers(): void {
    if (this.failed && this.shown) this.drawnTimer ??= setTimeout(() => this.wentWell(), GOOD_AFTER_MS)
    this.noteFailed(false)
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
    // Said again when it fails again.
    if (this.errors.delete(id)) this.changed()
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
    for (const other of [id, ...[...this.missing.keys()].filter((x) => x !== id)]) {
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
    if (this.aside.length === 0 || this.asked) return
    this.stopTimer()
    this.shown = this.failed = false
    this.windows = this.lost = 0
    this.writeStarts(1)
    this.trying = true
    const back = this.aside.filter((name) => this.bringBack(name, false))
    this.trying = this.deps.list.list().some((slot) => !slot.live)
    // They are in the file of the open panes from now on.
    if (back.length === 0 || this.deps.list.saveNow()) {
      this.aside = this.aside.filter((name) => !back.includes(name))
      this.why = 'unread'
      this.writeStarts(this.trying ? 1 : 0)
      for (const name of back) rmSync(join(this.deps.dir, name), { force: true })
    } else this.asked = true
    this.changed()
  }

  /** Closes the note. Of the files that no note offers any more only the newest stays. */
  dismiss(): void {
    const offered = this.state().notice?.again
    this.out = null
    this.lost = 0
    if (offered) {
      const newest = this.aside.at(-1)
      this.aside = []
      this.writeStarts(this.starts)
      for (const name of readdirSync(this.deps.dir)) if (ASIDE_FILE.test(name) && name !== newest) rmSync(join(this.deps.dir, name), { force: true })
    }
    this.changed()
  }

  private find(id: string): SavedPane | undefined {
    return this.deps.list.list().find((slot) => slot.id === id && !slot.live)?.pane
  }

  private sitOut(text: string): void {
    this.out = text
  }

  /** Reads a file of panes into the list, if there are any. False when it cannot be used. */
  private bringBack(name: string, withLayout: boolean): boolean {
    let read: ReturnType<typeof readPanesFile>
    try {
      read = readPanesFile(join(this.deps.dir, name))
    } catch (err) {
      console.error('[panes] the saved panes could not be read:', err)
      if (name === PANES_FILE) this.trying = false
      return false
    }
    this.lost += read?.lost ?? 0
    const panes = (read?.panes ?? []).map((pane) => ({ id: randomUUID().slice(0, 8), pane }))
    if (panes.length === 0) {
      if (name === PANES_FILE) this.trying = false
      return true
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

  /** Moves the file of panes out of the way, if there is one, under a name that is not in use. The note offers it from now on. */
  private setAside(why: keyof typeof WHY): void {
    for (let n = 1; ; n++) {
      const name = `regatta-panes.aside${n === 1 ? '' : `-${n}`}.json`
      if (existsSync(join(this.deps.dir, name))) continue
      try {
        renameSync(join(this.deps.dir, PANES_FILE), join(this.deps.dir, name))
        this.aside.push(name)
        this.why = why
        return
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
        throw err
      }
    }
  }

  private writeStarts(starts: number): void {
    const file = join(this.deps.dir, START_FILE)
    this.starts = starts
    if (starts === 0) this.windows = 0
    const { windows, aside, why } = this
    if (starts === 0 && aside.length === 0) rmSync(file, { force: true })
    else writePrivateFile(file, JSON.stringify({ starts, windows: windows + (this.failed ? 1 : 0), aside, why } satisfies Starts))
  }

  /** Writes down at once whether this start failed because of the window, as nothing may come after it. */
  private noteFailed(failed: boolean): void {
    if (!this.trying || this.failed === failed) return
    this.failed = failed
    try {
      this.writeStarts(this.starts)
    } catch (err) {
      console.error('[panes] what happened to the window could not be saved:', err)
    }
  }

  private wentWell(): void {
    this.stopTimer()
    this.trying = this.failed = false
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
    const missing = this.missing.get(id)
    if (missing) return missing
    if (!agent.installed) return 'not-installed'
    if (!pane.setupDone) return 'setup'
    if (pane.agent === 'shell') return 'terminal'
    if ((pane.agent === 'claude' || pane.agent === 'codex') && !this.deps.hasAccount(pane.agent, pane.account)) return 'sign-in'
    if (!pane.chat) return pane.begun ? 'new' : 'unused'
    // Two panes in one chat would write over each other.
    const slots = this.deps.list.list()
    const at = slots.findIndex((slot) => slot.id === id)
    return slots.some((slot, i) => i !== at && slot.pane.chat === pane.chat && (slot.live || i < at)) ? 'open' : 'chat'
  }

  private async look(id: string, pane: SavedPane): Promise<void> {
    // A worktree whose .git file is gone is only what was left of it, and git would take its files for ones of another folder.
    let there = await this.ask(pane.cwd, async (path) => (await stat(path)).isDirectory())
    if (there && pane.worktree) there = await this.ask(join(pane.worktree, '.git'), async (path) => Boolean(await lstat(path)))
    if (there) this.missing.delete(id)
    else this.missing.set(id, there === false ? 'no-folder' : 'unlooked')
  }

  /** The answer, or null when there is none: it takes too long, or the disk does not let us look. */
  private async ask(path: string, question: (path: string) => Promise<boolean>): Promise<boolean | null> {
    // Not again on a disk that hangs already, so that it does not use up the looks at the others.
    const disk = /^\/Volumes\/[^/]+/.exec(path)?.[0] ?? null
    if (this.hanging.length >= MAX_HANGING || (disk && this.hanging.includes(disk))) return null
    let late: NodeJS.Timeout | undefined
    let over = false
    const answer = question(path)
      .catch((err: NodeJS.ErrnoException) => (err.code === 'ENOENT' || err.code === 'ENOTDIR' ? false : null))
      .finally(() => {
        if (over) this.hanging.splice(this.hanging.indexOf(disk), 1)
      })
    const limit = new Promise<null>((resolve) => {
      late = setTimeout(() => {
        over = true
        this.hanging.push(disk)
        resolve(null)
      }, LOOK_MS)
    })
    return Promise.race([answer, limit]).finally(() => clearTimeout(late))
  }
}
