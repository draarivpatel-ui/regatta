// Shows the panes from before a restart again. Nothing is started here before the person presses the button of a pane.
//
// Panes that make Regatta close at every start would keep it from opening at all. So each start that brings panes back is
// counted before their file is opened, and the count goes away once the window has shown them and lived on for a while.
// After two starts that did not get that far, the third opens without them and says so.

import { execFile as execFileCb } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { lstat, readFile, realpath, stat } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { AgentKind, DetectedAgent, ReturnedKind, ReturnedPane, ReturnedPanes } from '../shared/types'
import { writePrivateFile } from './atomic'
import { diskLooks } from './disk-looks'
import { ASIDE_FILE, PANES_FILE, START_FILE, markRemovedAccount, readPanesFile, readStarts, removeHalfWritten, removePanesFiles, type PanesFile, type Starts, type PaneList, type SavedLayout, type SavedPane } from './saved-panes'
import type { SessionManager } from './sessions'

const execFile = promisify(execFileCb)

const BAD_STARTS = 2
/** How long the window must live on after it showed the panes. */
const GOOD_AFTER_MS = 20_000

/** Why panes were left out. */
const WHY = {
  closed: 'Regatta closed twice while opening your panes, so it left them out this time.',
  window: 'The window stopped working twice with your panes in it, so Regatta left them out this time.',
  both: 'Regatta closed once and its window stopped working once while opening your panes, so it left them out this time.',
  unread: 'Your panes from last time could not be read.'
}

/** The small files git puts in a worktree and in its folder in the project. Anything larger is not one of them. */
const GIT_LINK_BYTES = 4096

/** The first line of one of git's small path files, or null when it does not name one clean path. */
function gitPathLine(text: string): string | null {
  const line = text.split('\n', 1)[0]?.replace(/\r$/, '')
  return line && !/[\r\n]/.test(line) ? line : null
}

interface WorktreeLink {
  /** The project folder the worktree's own metadata names, when it has the usual shape. */
  project: string | null
  /** The real git folder the worktree and its project share. */
  common: string
}

/**
 * The project and shared git folder of a healthy linked worktree, or false when it is none. This starts no git
 * process: the file points at the worktree's own folder in the project's git folder, and that folder points back
 * here. Links, including the one from /tmp to /private/tmp, are resolved on both sides. Errors are for the caller:
 * a missing file means not there, while a disk that cannot be read means unknown.
 */
async function worktreeLink(path: string): Promise<WorktreeLink | false> {
  const file = join(path, '.git')
  const meta = await lstat(file)
  if (!meta.isFile() || meta.size > GIT_LINK_BYTES) return false
  const line = gitPathLine(await readFile(file, 'utf8'))
  const target = line?.startsWith('gitdir: ') ? line.slice('gitdir: '.length) : null
  if (!target) return false
  const realTarget = await realpath(resolve(await realpath(path), target))
  const worktrees = dirname(realTarget)
  const projectGit = dirname(worktrees)
  if (basename(worktrees) !== 'worktrees') return false
  const common = join(realTarget, 'commondir')
  const commonMeta = await lstat(common)
  if (!commonMeta.isFile() || commonMeta.size > GIT_LINK_BYTES) return false
  const commonLine = gitPathLine(await readFile(common, 'utf8'))
  if (!commonLine) return false
  const [commonReal, projectReal] = await Promise.all([realpath(resolve(realTarget, commonLine)), realpath(projectGit)])
  if (commonReal !== projectReal) return false

  const back = join(realTarget, 'gitdir')
  const backMeta = await lstat(back)
  if (!backMeta.isFile() || backMeta.size > GIT_LINK_BYTES) return false
  const backLine = gitPathLine(await readFile(back, 'utf8'))
  if (!backLine) return false
  const [here, there] = await Promise.all([realpath(file), realpath(resolve(realTarget, backLine))])
  return here === there ? { project: basename(projectGit) === '.git' ? dirname(projectGit) : null, common: commonReal } : false
}

function badGitData(): Error {
  return Object.assign(new Error('The git metadata cannot be used.'), { code: 'EINVAL' })
}

/** The real git folder a folder shares with its worktrees, found from git's files rather than by starting git. */
async function gitCommonFolder(path: string): Promise<string> {
  let folder = await realpath(path)
  if (!(await stat(folder)).isDirectory()) throw badGitData()
  for (;;) {
    const file = join(folder, '.git')
    let meta
    try {
      // The git folder itself can be a link.
      meta = await stat(file)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err
      const parent = dirname(folder)
      if (parent === folder) throw err
      folder = parent
      continue
    }
    if (meta.isDirectory()) return realpath(file)
    if (!meta.isFile() || meta.size > GIT_LINK_BYTES) throw badGitData()
    const line = gitPathLine(await readFile(file, 'utf8'))
    const target = line?.startsWith('gitdir: ') ? line.slice('gitdir: '.length) : null
    if (!target) throw badGitData()
    const realTarget = await realpath(resolve(folder, target))
    const common = join(realTarget, 'commondir')
    let commonMeta
    try {
      commonMeta = await lstat(common)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') return realTarget
      throw err
    }
    if (!commonMeta.isFile() || commonMeta.size > GIT_LINK_BYTES) throw badGitData()
    const commonLine = gitPathLine(await readFile(common, 'utf8'))
    if (!commonLine) throw badGitData()
    return await realpath(resolve(realTarget, commonLine))
  }
}

/** The branch git reports for a worktree now, or null when it cannot be read. */
async function currentBranch(path: string): Promise<string | null> {
  try {
    const { stdout } = await execFile('git', ['-C', path, 'branch', '--show-current'], { timeout: 5000, maxBuffer: 1024 * 1024 })
    const line = stdout.split('\n', 1)[0]?.replace(/\r$/, '')
    return line && !/[\r\n\0]/.test(line) ? line : null
  } catch {
    return null
  }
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
  private on = false
  /** Why nothing is brought back or saved this time. */
  private out: string | null = null
  /** Files with panes that were left out and can be asked for, the oldest first. */
  private aside: string[] = []
  private why: keyof typeof WHY = 'closed'
  /** Those whose panes are in the window again but not yet in the file of the open panes. The next start asks again. */
  private unsaved: string[] = []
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
  private readonly missing = new Map<string, 'no-folder' | 'no-project' | 'unlooked'>()
  /** A chat whose folder is not certainly in the project it was saved with. */
  private readonly otherProject = new Set<string>()
  /** The project a healthy worktree names now, used only for a new chat, never to trust an old one. */
  private readonly worktreeProjects = new Map<string, string>()
  private readonly errors = new Map<string, string>()
  private readonly starting = new Set<string>()

  constructor(private readonly deps: PaneReturnDeps) {}

  /** The app starts with the setting on. */
  open(): void {
    this.used = true
    this.on = true
    if (!this.deps.locked()) return this.sitOut('Regatta cannot tell whether another copy of it is open. Your panes stay closed this time and are not saved.')
    // A crash can cut a write short. What is left of it is never a pane and never counts.
    try {
      removeHalfWritten(this.deps.dir)
    } catch (err) {
      console.error('[panes] the rest of a cut-short write could not be removed:', err)
    }
    const { starts, windows, aside, why } = readStarts(this.deps.dir)
    this.aside = aside
    if (why && Object.hasOwn(WHY, why)) this.why = why as keyof typeof WHY
    try {
      if (starts >= BAD_STARTS) {
        this.setAside(windows === 0 ? 'closed' : windows >= starts ? 'window' : 'both')
      } else {
        this.windows = windows
        this.writeStarts(starts + 1)
        const read = this.read(PANES_FILE)
        if (read) this.bringBack(read)
        else this.setAside('unread')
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
    this.on = on
    this.out = null
    this.lost = 0
    if (!on) {
      this.deps.list.setSaving(false)
      this.trying = false
      this.aside = this.unsaved = []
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
    const again = !this.out && this.unsaved.length === 0 && this.aside.length > 0
    const lost = this.lost === 1 ? '1 pane from last time could not be kept.' : `${this.lost} panes from last time could not be kept.`
    const text = this.out ?? [this.lost > 0 && lost, again && WHY[this.why]].filter(Boolean).join(' ')
    return {
      panes: slots.filter((slot) => !slot.live).map(({ id, pane }) => this.describe(id, pane)),
      order: slots.map(({ id }) => id),
      layout: this.deps.list.layout(),
      notice: text ? { text, again, older: again && this.asideFiles().length > 1 } : null,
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
    this.dropSaved()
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
      const account = kind === 'sign-in' || this.signInMissing(pane) ? null : pane.account
      const branch = pane.worktree ? await currentBranch(pane.worktree) : pane.branch
      if (!this.find(id)) return
      // A new chat belongs to the project the worktree has now. With the old one, perhaps moved away, it could never continue.
      const project = kind === 'chat' ? pane.project : (this.worktreeProjects.get(id) ?? pane.project)
      const folder = pane.worktree ? { root: project ?? pane.cwd, worktree: pane.worktree, branch, done: true, held: [] } : null
      await this.deps.create({ agent: pane.agent, cwd: pane.cwd, cols, rows, account }, undefined, folder, { id, chat: kind === 'chat' ? pane.chat : null, choose: kind === 'unsure' || kind === 'unnamed', project, cancelled: () => this.find(id) === undefined })
    } catch (err) {
      if (this.find(id)) this.errors.set(id, err instanceof Error ? err.message : String(err))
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

  /** A sign-in was removed. Mark every pane that names it, so one added again under its old name never gets its chat. */
  accountRemoved(account: string): void {
    const cli = account.startsWith('claude:') ? 'claude' : account.startsWith('codex:') ? 'codex' : null
    if (!cli) return
    const marker = `${cli}:removed_1`
    this.deps.list.accountRemoved(account, marker)
    if (!this.on || !this.deps.locked()) return
    const unmarked = markRemovedAccount(this.deps.dir, account, marker)
    if (unmarked.length > 0) console.error(`[panes] a file of panes could not be marked for the removed sign-in: ${unmarked.join(', ')}`)
    this.changed()
  }

  /** The person closed a pane that was not started. */
  close(id: string): boolean {
    return this.find(id) !== undefined && this.deps.list.closed(id)
  }

  /** Brings back the panes that were left out. That counts as a new attempt. */
  tryAgain(): void {
    if (this.aside.length === 0 || this.unsaved.length > 0) return
    const read = this.aside.flatMap((name) => {
      const file = this.read(name)
      return file ? [{ name, file }] : []
    })
    // Nothing comes back, so this start goes on as it was.
    if (read.length === 0) return
    this.stopTimer()
    this.shown = this.failed = false
    this.windows = this.lost = 0
    this.writeStarts(1)
    // One recovery file can bring its layout back, unless the person already chose one here. Several files can disagree, so neither wins.
    // An unpinned one is only the grid growing with its panes, so it is no such choice.
    const current = this.deps.list.layout()
    const withPanes = read.filter(({ file }) => file.panes.length > 0)
    const layout = withPanes.length === 1 && withPanes[0]!.file.layout?.pinned === true && current?.pinned !== true ? withPanes[0]!.file.layout : null
    for (const { file } of read) this.bringBack({ ...file, layout })
    this.trying = this.deps.list.list().some((slot) => !slot.live)
    this.unsaved = read.map(({ name }) => name)
    this.dropSaved()
    if (this.unsaved.length === 0) this.writeStarts(this.trying ? 1 : 0)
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
      for (const name of this.asideFiles()) if (name !== newest) rmSync(join(this.deps.dir, name), { force: true })
    }
    this.changed()
  }

  private find(id: string): SavedPane | undefined {
    return this.deps.list.list().find((slot) => slot.id === id && !slot.live)?.pane
  }

  private sitOut(text: string): void {
    this.out = text
  }

  /** Every file with panes that were left out, also one whose note was closed. */
  private asideFiles(): string[] {
    return readdirSync(this.deps.dir).filter((name) => ASIDE_FILE.test(name))
  }

  /** The panes in a file, none when there is no such file, or null when it cannot be used. */
  private read(name: string): PanesFile | null {
    try {
      return readPanesFile(join(this.deps.dir, name)) ?? { panes: [], layout: null, lost: 0 }
    } catch (err) {
      console.error('[panes] the saved panes could not be read:', err)
      return null
    }
  }

  private bringBack(read: PanesFile): void {
    this.lost += read.lost
    if (read.panes.length === 0) return
    const panes = read.panes.map((pane) => ({ id: randomUUID().slice(0, 8), pane }))
    this.trying = true
    this.attempt++
    if (read.layout) this.deps.list.setLayout(read.layout)
    this.deps.list.bringBack(panes)
    void (async () => {
      for (const { id, pane } of panes) {
        await this.look(id, pane)
        if (this.missing.has(id) || this.otherProject.has(id)) this.changed()
      }
    })()
  }

  /**
   * Moves the file of panes out of the way, if there is one, under a name that is not in use. The note offers it from now on.
   * The name is written down first: if that fails, the file stays where the next start looks for it.
   */
  private setAside(why: keyof typeof WHY): void {
    const file = join(this.deps.dir, PANES_FILE)
    if (existsSync(file)) {
      let name = 'regatta-panes.aside.json'
      for (let n = 2; existsSync(join(this.deps.dir, name)); n++) name = `regatta-panes.aside-${n}.json`
      this.aside.push(name)
      this.why = why
      try {
        this.writeStarts(0)
        renameSync(file, join(this.deps.dir, name))
      } catch (err) {
        this.aside.pop()
        throw err
      }
    } else this.writeStarts(0)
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

  /** Once the panes of a file are in the one of the open panes, nothing offers them a second time. */
  private dropSaved(): void {
    if (this.unsaved.length === 0 || !this.deps.list.saveNow()) return
    try {
      for (const name of this.unsaved) rmSync(join(this.deps.dir, name), { force: true })
    } catch (err) {
      return console.error('[panes] an older file of panes could not be removed:', err)
    }
    this.aside = this.aside.filter((name) => !this.unsaved.includes(name))
    this.unsaved = []
    this.why = 'unread'
  }

  private wentWell(): void {
    this.stopTimer()
    this.trying = this.failed = false
    this.dropSaved()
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
    const { agent, cwd, project, lastUsed } = pane
    return { id, agent, cwd, ...(project ? { project } : {}), lastUsed, kind: this.kindOf(id, pane), error: this.errors.get(id) ?? null, ...(this.signInMissing(pane) ? { signInMissing: true } : {}) }
  }

  /** Whether the sign-in saved for the pane is not there any more. */
  private signInMissing(pane: SavedPane): boolean {
    return (pane.agent === 'claude' || pane.agent === 'codex') && !this.deps.hasAccount(pane.agent, pane.account)
  }

  /** Whether a waiting pane could continue its own chat now. Only such a pane keeps the same chat from another one. */
  private canContinueChat(id: string, pane: SavedPane): boolean {
    const agent = this.deps.agents().find((a) => a.kind === pane.agent)
    return Boolean(agent?.installed) && !this.missing.has(id) && !this.errors.has(id) && pane.setupDone && pane.agent !== 'shell' && !this.signInMissing(pane) && pane.chat !== null
  }

  private kindOf(id: string, pane: SavedPane): ReturnedKind {
    const agent = this.deps.agents().find((a) => a.kind === pane.agent)
    if (!agent) return 'no-agent'
    const missing = this.missing.get(id)
    if (missing) return missing
    if (!agent.installed) return 'not-installed'
    if (!pane.setupDone) return 'setup'
    if (pane.agent === 'shell') return 'terminal'
    if (this.signInMissing(pane)) return 'sign-in'
    if (!pane.chat && !pane.begun) return 'unused'
    if (!pane.chat) return pane.agent !== 'codex' ? 'new' : pane.unsure ? 'unsure' : 'unnamed'
    if (pane.worktree && (pane.project === undefined || this.otherProject.has(id))) return 'other-project'
    // Two panes in one chat would write over each other. A live pane keeps every chat it used, also while nobody knows which one it is in now.
    const slots = this.deps.list.list()
    const at = slots.findIndex((slot) => slot.id === id)
    return slots.some((slot, i) => i !== at && (slot.pane.chat === pane.chat || slot.usedChats.includes(pane.chat!)) && (slot.live || (i < at && this.canContinueChat(slot.id, slot.pane)))) ? 'open' : 'chat'
  }

  private async look(id: string, pane: SavedPane): Promise<void> {
    // A worktree whose project link is broken is there, but git would take its files for ones of another folder.
    const cwdThere = await this.ask(pane.cwd, async (path) => (await stat(path)).isDirectory())
    if (!cwdThere) {
      this.missing.set(id, cwdThere === false ? 'no-folder' : 'unlooked')
      return
    }
    if (!pane.worktree) {
      this.missing.delete(id)
      return
    }
    const folderThere = await this.ask(pane.worktree, async (path) => (await stat(path)).isDirectory())
    if (!folderThere) {
      this.missing.set(id, folderThere === false ? 'no-folder' : 'unlooked')
      return
    }
    const link = await diskLooks.ask(pane.worktree, async (path) => {
      try {
        return await worktreeLink(path)
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        return code === 'ENOENT' || code === 'ENOTDIR' ? false : null
      }
    })
    if (!link) {
      this.missing.set(id, link === false ? 'no-project' : 'unlooked')
      this.worktreeProjects.delete(id)
      return
    }
    this.missing.delete(id)
    this.otherProject.delete(id)
    if (link.project !== null) this.worktreeProjects.set(id, link.project)
    else this.worktreeProjects.delete(id)
    if (pane.project === undefined) {
      this.otherProject.add(id)
      return
    }
    const same = await diskLooks.ask(pane.project, async () => {
      try {
        return (await gitCommonFolder(pane.project!)) === link.common
      } catch {
        return false
      }
    })
    // The worktree link names only the repository top. Keep the saved subfolder and link spelling.
    if (same === true) this.worktreeProjects.set(id, pane.project)
    else this.otherProject.add(id)
  }

  /** The answer, or null when there is none: it takes too long, or the disk does not let us look. */
  private ask(path: string, question: (path: string) => Promise<boolean>): Promise<boolean | null> {
    return diskLooks.ask(path, () => question(path).catch((err: NodeJS.ErrnoException) => (err.code === 'ENOENT' || err.code === 'ENOTDIR' ? false : null)))
  }
}
