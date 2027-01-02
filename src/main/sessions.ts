// SessionManager: owns every agent terminal (pty), its hidden screen copy and its status tracker.

import { execFile as execFileCb } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstatSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { spawn, type IPty } from '@lydell/node-pty'
import { Terminal as HeadlessTerminal } from '@xterm/headless'
import { isCustomAgentKind } from '../shared/agents'
import type { EventChannels } from '../shared/ipc'
import type { AgentKind, CreateSessionOptions, DetectedAgent, ForegroundProgram, LaunchSetOptions, LimitInfo, PaneNotice, PaneProject, SessionInfo, SessionState, SessionStatus, WorktreeInfo } from '../shared/types'
import { copilotVersionProblem } from './agents'
import type { HookServer } from './hooks'
import { CHOOSE_ARGS, isChatId, resumeArgs, type PaneList } from './saved-panes'
import { runShell, tail } from './heats/checks'
import { ModulesSupply } from './heats/modules-supply'
import { detectLimit, formatResetTime } from './relay'
import { readRows } from './status/rows'
import { helpersGoOn, StatusTracker } from './status/tracker'
import { canAnswer, editsLine, enterDelay, heldGap, isTerminalReport, typedText, type HeldKey } from './typed-text'

const execFile = promisify(execFileCb)

/** Names a shell can have at its prompt, as the system reports them. */
const SHELLS = new Set(['sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'csh', 'tcsh', 'nu', 'pwsh'])
const UNCONFIRMED_PROJECT = 'Regatta can no longer confirm the project for this pane. Choose a folder.'
const SNAPSHOT_LIMIT = 512 * 1024
const FLUSH_MS = 8
/** How long the answer to a key must pause before it is sent. Programs often write one screen in two or three parts. */
const ECHO_MS = 2
/**
 * macOS hands over long output in reads of 1024 bytes, less up to 3 bytes of a split character. More follows such a
 * read, so it keeps to the timer: sent alone, it would show a half drawn screen.
 */
const PART_BYTES = 1021
const SCREEN_MS = 120
/** The most of the last prompt that is kept, for the brief an agent gets when it takes the work over. */
const MAX_PROMPT = 16 * 1024
/** The most of a prompt that names a checkpoint step. */
const STEP_LABEL = 200
/** Names a step that opened when the pane answered a key, until a prompt is sent or the agent goes on. */
const BETWEEN = 'Between two prompts'
/** Input waits this long at most for the opening checkpoint, so a stuck git cannot swallow a keypress. */
const STEP_START_CEILING_MS = 30_000
/** Copilot gives only a short hint after the first Escape. Two a second apart are no line-clearing pair. */
const COPILOT_ESCAPE_PAIR_MS = 1000
/** A prompt that waits longer than this says so in its pane. */
const SAVING_SHOWN_MS = 1000
/** The hook answer must come before the agent's own 30 second wait for it ends. */
const HOOK_START_CEILING_MS = 25_000

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/** The folder itself, whatever lies in it: another one at the same path has another. */
function folderId(path: string): string | null {
  try {
    const st = statSync(path, { bigint: true })
    return `${st.ino}:${st.birthtimeNs}`
  } catch {
    return null
  }
}

/** One repository, also after it was moved. The place comes first in its identity. */
function sameRepository(a: string, b: string): boolean {
  const own = (identity: string): string => JSON.stringify((JSON.parse(identity) as string[]).slice(1))
  return a === b || own(a) === own(b)
}

/** The hooks that end a turn of Claude Code: one of the first three for each turn, and the last when it closes. */
const TURN_ENDS = ['Stop', 'StopFailure', 'Interrupt', 'SessionEnd']

/**
 * Claude Code does not wait for these two hooks. They can come when the next prompt is at work already, or be about a helper
 * agent, while the turn goes on.
 */
const LATE_ENDS = ['StopFailure', 'Interrupt']

/** Claude Code tells itself in a prompt like this that a helper or a command in the background is done. Nobody typed it. */
const isOwnNote = (prompt: unknown) => typeof prompt === 'string' && prompt.startsWith('<task-notification>')

/** Whether this end is known to be about another turn or a helper. */
function isOfAnotherTurn(event: string, payload: Record<string, unknown>, promptId: unknown): boolean {
  if (!LATE_ENDS.includes(event)) return false
  return Boolean(payload['agent_id'] || (promptId && payload['prompt_id'] && payload['prompt_id'] !== promptId))
}

/** How Codex asks for the title of a task (tui/src/app/thread_title.rs of 0.180.0). The person's prompt follows. */
const CODEX_TITLE = /^Generate a concise, single-line task title\b.*\n\nUser prompt:\n/

/**
 * Codex reports the turns of its own helpers like those of the person: a helper agent has no messages and no client, and
 * the one that thinks of a title gets the prompt behind words of its own. The words come first here, because Regatta only
 * knows a prompt from the keys, which is not always what Codex got. The prompt is for versions with other words.
 */
function isOfCodexHelper(payload: Record<string, unknown>, lastPrompt: string): boolean {
  const messages = payload['input-messages']
  if (!Array.isArray(messages)) return false
  if (messages.length === 0) return !payload['client']
  if (messages.length > 1) return false
  const message = String(messages[0])
  return CODEX_TITLE.test(message) || (lastPrompt !== '' && message.endsWith(`User prompt:\n${lastPrompt}`))
}

/** Extra control for input that must not reach the pane after it was cancelled. */
export interface WriteControl {
  /** Checked again after time in the queue, so cancelled input never reaches the pane. */
  cancelled?: () => boolean
  /** The input reached the pane. */
  delivered?: () => void
}

/** Input waiting for the opening checkpoint (or queued behind input that is). */
interface QueuedInput {
  data: string
  /** When it was written, by a clock that nobody sets. */
  at: number
  fromUser: boolean
  /** The data contains Enter. */
  submit: boolean
  /** Without Enter, but a question on the screen can take it for the answer. */
  answers: boolean
  /** The line Enter submitted, for the step label and the slash-command rule. */
  submitted: string
  /** A key such as Ctrl-U may have changed the line, so the agent may have got another text than `submitted`. */
  edited: boolean
  control?: WriteControl
  /** Unsent text with a line break. An agent that reads line by line starts on it, so it waits for a snapshot too. */
  lines?: boolean
}

/** The question on the screen when a step opened for a key that may be the answer to it. */
interface Asked {
  /** The key went in. It does not when the pane is closed before that. */
  sent: boolean
  /** Its rows, if it is a dialog that is known row by row, and all of the screen. */
  dialog: string | null
  screen: string
}

/** Shown when an Enter typed during the setup was left out. */
const NOT_SENT_START = 'Your text is in the pane but not sent.'
const notSentText = (agent: AgentKind): string => `${NOT_SENT_START} Press Enter when the ${agent === 'shell' ? 'command' : 'agent'} is ready.`
const isNotSent = (text: string | undefined): boolean => text?.startsWith(NOT_SENT_START) === true

interface PanePreparation {
  root: string
  worktree: string
  branch: string | null
  /** True once the folder is ready, so that Restart does not prepare it again. */
  done: boolean
  /** What was typed before the agent could take it. Restart takes it along. */
  held: [data: string, fromUser: boolean, control?: WriteControl][]
}

interface Session {
  repository: string | null
  folder: string | null
  info: SessionInfo
  opts: CreateSessionOptions
  pty: IPty | null
  tracker: StatusTracker
  screen: HeadlessTerminal
  chunks: string[]
  chunkBytes: number
  /** Total UTF-16 units received, including discarded history and the pending batch. */
  outputEnd: number
  pending: string
  flushTimer: NodeJS.Timeout | null
  /** The user sent input, so what the agent prints next goes to the window as soon as it pauses. */
  awaitingEcho: boolean
  echoTimer: NodeJS.Timeout | null
  screenTimer: NodeJS.Timeout | null
  /** What the user is typing on the current line, and the last line they submitted that reached the agent. */
  typed: string
  heldKey: HeldKey
  /** Consecutive Escape keypresses in a Copilot input, and when the last one came. Two quick ones clear an idle line. */
  copilotEscapes: number
  copilotEscapeAt: number
  lastPrompt: string
  /** A checkpoint step is open (or its start is in flight) for this session. */
  stepOpen: boolean
  /** The step opened before its prompt was sent, so it does not have its name yet. */
  stepUnnamed: boolean
  /** The step opened for a key that may be the answer to a question, and the question is still there. */
  asked: Asked | null
  /** The waiting prompt that the open step was opened for and named after, until it is delivered. */
  stepFor: QueuedInput | null
  /** The agent was let run before the snapshot of this step was there, so no other Enter waits for it either. */
  stepLate: boolean
  /** What the tracker takes it for. The window sees `info.status`, which does not call the echo of keys work. */
  state: SessionState
  onlyAnswersKeys: boolean
  /** Some of the text typed since the last Enter was no answer to a question of the agent. */
  drafted: boolean
  /** Since the last Enter a key such as Ctrl-U or an arrow came, so `typed` may not be what stands in the input. */
  edited: boolean
  /** Claude Code can report turn boundaries through hooks (UserPromptSubmit and Stop). */
  hookCapable: boolean
  /** A hook event has arrived, so the hooks are known to work and now mark the step boundaries. */
  hookSeen: boolean
  /** The id Claude Code gave the last prompt. Older versions give none. */
  promptId?: unknown
  /** Only an end for an earlier prompt in this same step proves that a boundary was missed. */
  stepPrompts?: Set<unknown>
  missedEnd?: boolean
  /** Prompts that hooks reported in the open step. */
  promptsInStep?: number
  /** The last prompt has its answer, and the open step only goes on for the helpers of Claude Code. */
  onlyHelpers?: boolean
  /** Input held back until the opening checkpoint exists, in order. */
  inputQueue: QueuedInput[]
  draining: boolean
  /** How many prompts have been waiting for a checkpoint long enough to say so. */
  longWaits: number
  /** The opening checkpoint while it is still being made. */
  opening: Promise<void> | null
  /** A checkpoint an earlier prompt no longer waited for and that is still being made. The next prompt does not wait either. */
  late: Promise<void> | null
  /** Bumped when pending input is cancelled (Ctrl-C) or the session goes away. */
  epoch: number
  /** The limit message the user acted on, so it must not come back while it stays on screen. */
  limitHandled: LimitInfo | null
  /** The temporary hook plugin of a Copilot pane. */
  copilotPlugin: { cleanup: () => void } | null
  preparation:
    | (PanePreparation & {
        abort: AbortController
        stopRequested: boolean
        /** Resolves once the setup command and everything it started has ended. */
        ended: Promise<void>
      })
    | null
}

/** How far apart two readings of one counted down reset time ("in 2h 10m", then "in 2h 9m") can be. */
const SAME_RESET_MS = 2 * 60_000

/**
 * True when `found` is the message `known` was read from. "Try again in 2h" gives a later time at every
 * look, so the first reading stands until its time has come (or the resume it was scheduled for was sent).
 */
function sameLimit(found: LimitInfo, known: LimitInfo | null): boolean {
  if (!known) return false
  if (found.text === known.text && found.resetsAt === known.resetsAt) return true
  if (found.resetsAt === null || known.resetsAt === null) return false
  if (!known.resumeScheduled && known.resetsAt <= Date.now()) return false
  return found.text === known.text || Math.abs(found.resetsAt - known.resetsAt) <= SAME_RESET_MS
}

/** True when `found` is the same on-screen message the user already acted on. */
function sameHandledLimit(found: LimitInfo, known: LimitInfo): boolean {
  if (found.text === known.text) return true
  if (found.resetsAt === null || known.resetsAt === null) return false
  return Math.abs(found.resetsAt - known.resetsAt) <= SAME_RESET_MS
}

export interface SessionDeps {
  env: () => Record<string, string>
  agents: () => DetectedAgent[]
  hooks: HookServer
  workspaceRoot: () => string
  emit: <K extends keyof EventChannels>(channel: K, payload: EventChannels[K]) => void
  /** Seconds of silence before a working session counts as quiet. */
  quietAfterSec: () => number
  /** Extra command line arguments for an agent's pane (for example tools from an MCP server). */
  extraArgs?: (agent: AgentKind) => string[]
  /** Longest an Enter or an answer waits for the opening checkpoint (default 30 s). */
  stepCeilingMs?: number
  /** Creates an isolated worktree for a new session. */
  createWorktree: (name: string, root: string) => Promise<WorktreeInfo>
  /** The project a pane in `folder` belongs to, when `open` is the open one. The folder itself when absent. */
  projectOf?: (folder: string, open: string | null) => Promise<string>
  /** Identity of the common git directory, if known when this pane started. */
  repositoryIdentity?: (folder: string) => Promise<string | null>
  /** The setup command typed for this project on this machine, or an empty string. */
  projectSetup?: (root: string) => string
  /** Sign-ins: the effective account for a new pane and the environment that selects it. */
  accounts?: {
    resolve: (agent: AgentKind, account: string | null) => string | null
    envFor: (agent: AgentKind, account: string | null) => Record<string, string>
  }
  /** The list of panes that can come back after a restart. */
  panes?: Pick<PaneList, 'opened' | 'prepared' | 'submitted' | 'typed' | 'learned' | 'notified' | 'cleared' | 'closed' | 'list'>
  /**
   * Told when an agent starts and stops a step, for checkpoints. `start` resolves once the opening
   * snapshot exists; submitted input is held back until then.
   */
  steps?: {
    /** A pane with an agent opened in `cwd`: its first step is coming. */
    prepare?: (sessionId: string, cwd: string) => void
    /** That pane was closed. */
    release?: (sessionId: string) => void
    /** `maybe`: only because a key can be the answer to a question. `answered` or `end` says what it was. */
    start: (sessionId: string, agent: AgentKind, cwd: string, label: string, maybe: boolean) => Promise<void> | void
    /** The key was the answer. */
    answered?: (sessionId: string) => void
    /** `unanswered`: the key was no answer. */
    end: (sessionId: string, unanswered: boolean, missedEnd: boolean) => Promise<void> | void
    /** The agent was let run before the opening snapshot finished: record the step as unprotected. */
    unprotected?: (sessionId: string, reason: string) => void
    /** Gives the open step its real label (the prompt a hook reported). */
    relabel?: (sessionId: string, label: string) => void
  }
}

/** The visible rows of a session's hidden screen, joined into one string, and the row the cursor is on. */
function readScreen(session: Session): { screen: string; cursorRow: number } {
  const { rows, cursorRow } = readRows(session.screen.buffer.active, session.screen.rows, session.info.agent === 'aider', session.screen.cols)
  return { screen: rows.join('\n'), cursorRow }
}

/** The screen without the pointer that a key moves from one choice to another. */
function stillScreen(session: Session): string {
  return readScreen(session).screen.replace(/[●›❯]/gu, ' ').replace(/ +$/gm, '')
}

export class SessionManager {
  private disposed = false
  private sessions = new Map<string, Session>()
  private readonly knownAgentNames = new Map<AgentKind, string>()
  private ticker: NodeJS.Timeout
  /** Told when the user types into a pane. The relay service uses it to cancel a scheduled resume. */
  onUserInput: ((id: string) => void) | null = null
  /**
   * Told once a submit of the user has reached the agent, while the status is still the one before it. `edited` means
   * that keys such as Ctrl-U were used, so the agent may have got something else than `text`.
   */
  onUserSubmit: ((id: string, text: string, edited: boolean) => void) | null = null
  /** Told when a pane's process exits, once its status says so. The relay service uses it to finish a handover the dead pane cannot complete. */
  onSessionExit: ((id: string) => void) | null = null
  /** Told when a pane goes away. */
  onSessionRemoved: ((id: string) => void) | null = null

  constructor(private readonly deps: SessionDeps) {
    this.ticker = setInterval(() => this.tickAll(), 1000)
  }

  list(): SessionInfo[] {
    return [...this.sessions.values()].map((s) => s.info)
  }

  get(id: string): SessionInfo | undefined {
    return this.sessions.get(id)?.info
  }

  /** A saved path can now point to a different checkout. Ask again at start, even after showing the menu. */
  async paneProject(id: string): Promise<PaneProject | null> {
    const live = this.sessions.get(id)
    const pane = live?.info ?? this.deps.panes?.list().find((slot) => !slot.live && slot.id === id)?.pane
    const identity = this.deps.repositoryIdentity
    if (!pane || !identity || (pane.worktree && !pane.project)) return null
    const project = pane.project ?? pane.cwd
    const checkout = pane.worktree ?? pane.cwd
    const repository = await identity(checkout)
    if (!repository || (live?.repository && !sameRepository(live.repository, repository))) return null
    if (project !== checkout && (await identity(project)) !== repository) return null
    // Even two folders in the same repository can trade places behind a link.
    const folder = folderId(project)
    return folder ? { id, project, folder, repository } : null
  }

  /**
   * `returned` starts a pane from before a restart in its old place: under its id, and with its chat if it has one.
   * `choose`: the person picks the chat in the list of the agent. `checkedRepository` is the identity a restart
   * has just verified, so the replacement check is not repeated after the old pane was removed.
   */
  async create(opts: CreateSessionOptions, project?: string, restartPreparation: PanePreparation | null = null, returned?: { id?: string; chat?: string | null; choose?: boolean; project?: string; checkedRepository?: string; cancelled?: () => boolean }): Promise<SessionInfo> {
    if (this.disposed) throw new Error('Regatta is quitting, so no new pane was started.')
    const agent = this.deps.agents().find((a) => a.kind === opts.agent)
    if (!agent) throw new Error(`Unknown agent: ${opts.agent}`)
    this.knownAgentNames.set(agent.kind, agent.name)
    if (!agent.installed || !agent.path) throw new Error(`${agent.name} is not installed (could not find "${agent.command}" on PATH)`)

    const id = returned?.id ?? randomUUID().slice(0, 8)
    const returning = typeof returned?.id === 'string'
    const chat = returning ? (returned.chat ?? null) : null
    const explicit = opts.cwd ? resolve(opts.cwd) : null
    if (explicit && !isDirectory(explicit)) throw new Error(`The folder ${explicit} is not there.`)
    const shown = opts.fromPane
    const preferred = shown ? await this.paneProject(shown.id) : null
    if (shown && (!preferred || preferred.project !== opts.cwd || preferred.folder !== shown.folder || preferred.repository !== shown.repository)) {
      throw new Error(UNCONFIRMED_PROJECT)
    }
    // A pane with a folder of its own does not need the project, which may be gone.
    const returnedProject = returning && returned?.project ? resolve(returned.project) : null
    const knownProject = (project ? resolve(project) : null) ?? returnedProject ?? preferred?.project
    const root = restartPreparation?.root ?? knownProject ?? explicit ?? this.deps.workspaceRoot()
    if ((opts.isolate || !explicit) && !isDirectory(root)) throw new Error(`The project folder ${root} is not there.`)
    let belongsTo = knownProject ?? (explicit ? await this.projectFor(explicit) : root)
    if (this.disposed) throw new Error('Regatta is quitting, so no new pane was started.')
    let cwd = explicit && !opts.isolate ? explicit : root
    let worktree: WorktreeInfo | null = null
    let preparation = restartPreparation
    if (opts.isolate) {
      worktree = await this.deps.createWorktree(`${agent.short}-${id}`, root)
      if (this.disposed) throw new Error(`Regatta is quitting, so no new pane was started. Its worktree was kept at ${worktree.path}.`)
      cwd = worktree.cwd
      preparation = { root, worktree: worktree.path, branch: worktree.branch, done: false, held: [] }
    }
    const repository = returned?.checkedRepository ?? (this.deps.repositoryIdentity ? await this.deps.repositoryIdentity(cwd) : null)
    if (preferred && repository !== preferred.repository) {
      throw new Error(UNCONFIRMED_PROJECT)
    }
    if (returned && repository && this.deps.repositoryIdentity) {
      const projectRepository = belongsTo === cwd ? repository : await this.deps.repositoryIdentity(belongsTo)
      if (projectRepository && !sameRepository(repository, projectRepository)) {
        const corrected = await this.projectFor(cwd)
        if (preparation && preparation.root === belongsTo) preparation.root = corrected
        belongsTo = corrected
      }
    }
    if (this.disposed) throw new Error('Regatta is quitting, so no new pane was started.')
    if (returned?.cancelled?.() === true) throw new Error('The pane was closed before it started.')
    const info: SessionInfo = {
      id,
      agent: agent.kind,
      title: opts.title || agent.short,
      cwd,
      project: belongsTo,
      command: agent.path,
      args: [],
      createdAt: Date.now(),
      pid: null,
      status: { state: 'starting', since: Date.now(), reason: 'launched', source: 'process' },
      exitCode: null,
      signals: agent.signals,
      worktree: worktree?.path ?? preparation?.worktree ?? null,
      branch: worktree?.branch ?? preparation?.branch ?? null,
      limit: null,
      transcriptPath: null,
      account: this.deps.accounts?.resolve(agent.kind, opts.account ?? null) ?? null
    }
    const session: Session = {
      repository,
      folder: folderId(cwd),
      info,
      opts: { ...opts, cwd, isolate: false, fromPane: undefined },
      pty: null,
      tracker: new StatusTracker(agent.kind, agent.signals, { quietAfterMs: this.deps.quietAfterSec() * 1000 }),
      screen: new HeadlessTerminal({ cols: opts.cols, rows: opts.rows, scrollback: 0, allowProposedApi: true }),
      chunks: [],
      chunkBytes: 0,
      outputEnd: 0,
      pending: '',
      flushTimer: null,
      awaitingEcho: false,
      echoTimer: null,
      screenTimer: null,
      typed: '',
      heldKey: { text: '', at: 0 },
      copilotEscapes: 0,
      copilotEscapeAt: 0,
      lastPrompt: '',
      stepOpen: false,
      stepUnnamed: false,
      asked: null,
      stepFor: null,
      stepLate: false,
      state: 'starting',
      onlyAnswersKeys: false,
      drafted: false,
      edited: false,
      hookCapable: agent.kind === 'claude' && agent.signals === 'hooks',
      hookSeen: false,
      inputQueue: [],
      draining: false,
      longWaits: 0,
      opening: null,
      late: null,
      epoch: 0,
      limitHandled: null,
      copilotPlugin: null,
      preparation: preparation && { ...preparation, abort: new AbortController(), stopRequested: false, ended: Promise.resolve() }
    }
    if (session.preparation && !session.preparation.done) {
      this.sessions.set(id, session)
      this.deps.panes?.opened(info, false, null, false, info.project !== info.cwd ? info.project : preparation?.root)
      this.deps.emit('session:created', info)
      session.preparation.ended = this.prepareAndLaunch(session, agent)
      return info
    }
    const copilotProblem = agent.kind === 'copilot' ? copilotVersionProblem(agent.version) : null
    if (!copilotProblem) {
      try {
        // Not in the options of the pane: a restart or another sign-in opens a new chat.
        this.launch(session, agent, returning && returned?.choose ? CHOOSE_ARGS : chat ? resumeArgs(agent.kind, chat) : [])
      } catch (err) {
        session.pty?.kill()
        session.screen.dispose()
        throw err
      }
    }
    this.sessions.set(id, session)
    this.deps.panes?.opened(info, true, chat, returning && returned?.choose === true, info.project !== info.cwd ? info.project : preparation?.root)
    this.deps.emit('session:created', info)
    if (copilotProblem) this.failBeforeAgent(session, 1, copilotProblem)
    else if (info.agent !== 'shell') this.deps.steps?.prepare?.(info.id, info.cwd)
    return info
  }

  private async projectFor(folder: string): Promise<string> {
    let open: string | null = null
    try {
      open = this.deps.workspaceRoot()
    } catch {
      // The chosen folder can still belong to a linked worktree while the open project is away.
    }
    return (await this.deps.projectOf?.(folder, open)) ?? folder
  }

  private async prepareAndLaunch(session: Session, agent: DetectedAgent): Promise<void> {
    const preparation = session.preparation
    if (!preparation) return
    const active = (): boolean => this.sessions.get(session.info.id) === session && !this.disposed
    try {
      const own = this.deps.projectSetup?.(preparation.root)?.trim()
      const project = session.info.project
      const command = own || (project && project !== preparation.root ? this.deps.projectSetup?.(project)?.trim() : '')
      if (command) {
        const result = await runShell(command, {
          cwd: session.info.cwd,
          env: this.deps.env(),
          signal: preparation.abort.signal,
          onOutput: (chunk) => {
            if (active()) this.appendOutput(session, chunk.replace(/(?<!\r)\n/g, '\r\n'), false)
          }
        })
        if (!active() || result.cancelled) {
          if (active() && preparation.stopRequested) this.failBeforeAgent(session, null, null)
          return
        }
        if (result.stuck) {
          this.failBeforeAgent(session, null, 'The setup command left programs running that could not be stopped.')
          return
        }
        if (result.timedOut) {
          this.failBeforeAgent(session, null, 'Setup failed: it took too long and was stopped.')
          return
        }
        if (result.code !== 0) {
          this.failBeforeAgent(session, result.code, `Setup failed: ${tail(result.output, 1) || `exit code ${result.code}`}`)
          return
        }
      } else if (!lstatSync(join(session.info.cwd, 'node_modules'), { throwIfNoEntry: false })) {
        const supply = new ModulesSupply(preparation.root, dirname(resolve(preparation.worktree)), preparation.abort.signal)
        let note: string | null = null
        try {
          note = (await supply.provide(session.info.cwd)).note
        } finally {
          await supply.close()
        }
        if (!active()) return
        if (note) this.appendOutput(session, `\x1b[2m${note}\x1b[0m\r\n`, false)
      }
      if (!active() || preparation.abort.signal.aborted) {
        if (active() && preparation.stopRequested) this.failBeforeAgent(session, null, null)
        return
      }
      preparation.done = true
      this.deps.panes?.prepared(session.info.id)
      // The agent starts only now: how long the setup took says nothing about it.
      session.tracker = new StatusTracker(agent.kind, agent.signals, { quietAfterMs: this.deps.quietAfterSec() * 1000 })
      const copilotProblem = agent.kind === 'copilot' ? copilotVersionProblem(agent.version) : null
      if (copilotProblem) {
        this.failBeforeAgent(session, 1, copilotProblem)
        return
      }
      try {
        this.launch(session, agent)
      } catch (err) {
        this.failBeforeAgent(session, null, err instanceof Error ? err.message : String(err))
        return
      }
      if (!active()) {
        session.pty?.kill()
        return
      }
      if (session.info.agent !== 'shell') this.deps.steps?.prepare?.(session.info.id, session.info.cwd)
      this.giveHeld(session, preparation.held.splice(0))
    } catch (err) {
      if (!active() || preparation.abort.signal.aborted) {
        if (active() && preparation.stopRequested) this.failBeforeAgent(session, null, null)
        return
      }
      this.failBeforeAgent(session, null, err instanceof Error ? err.message : String(err))
    }
  }

  /**
   * What was typed during the setup, without an Enter at its end. The agent has only just started: its terminal would still
   * turn that Enter into a line break, and a later one could answer a question that nobody has read. A line break further
   * up stays, but does not count as sent.
   */
  private giveHeld(session: Session, held: PanePreparation['held']): void {
    let left = false
    for (let last = held.length - 1; last >= 0; last--) {
      const text = held[last]![0].replace(/(?:\x1b?[\r\n])+$/, '')
      left ||= text !== held[last]![0]
      held[last]![0] = text
      if (text) break
    }
    const texts = held.filter(([text]) => text)
    for (const [text, ...how] of texts) this.write(session.info.id, text, how[0], how[1], true)
    if (left && texts.length > 0) this.notify(session.info.id, { text: notSentText(session.info.agent) })
  }

  private failBeforeAgent(session: Session, code: number | null, message: string | null): void {
    if (message !== null) this.appendOutput(session, `\r\n${message}\r\n`, false)
    this.flush(session)
    session.info.exitCode = code
    this.applyStatus(session, session.tracker.onExit(code))
    this.deps.emit('session:exit', { id: session.info.id, exitCode: code })
    this.onSessionExit?.(session.info.id)
  }

  private launch(session: Session, agent: DetectedAgent, resume: string[] = []): void {
    const { info, opts } = session
    const args = [...agent.args, ...resume, ...(opts.args ?? [])]
    if (agent.kind === 'shell') args.push('-l')
    if (agent.signals === 'hooks' && agent.kind === 'claude') args.push('--settings', this.deps.hooks.claudeSettings(info.id, agent.version))
    if (agent.signals === 'hooks' && agent.kind === 'copilot') {
      const plugin = this.deps.hooks.copilotPlugin(info.id)
      session.copilotPlugin = plugin
      args.push('--plugin-dir', plugin.dir)
    }
    if (agent.signals === 'notify' && agent.kind === 'codex') args.push(...this.deps.hooks.codexArgs(info.id))
    // Last: Claude's --mcp-config takes several values, so nothing positional may follow it.
    args.push(...(this.deps.extraArgs?.(agent.kind) ?? []))
    info.args = args

    const env = {
      ...this.deps.env(),
      ...(this.deps.accounts?.envFor(info.agent, info.account) ?? {}),
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      TERM_PROGRAM: 'Regatta',
      REGATTA_SESSION_ID: info.id,
      ...(agent.kind === 'copilot' ? { COPILOT_HOOK_ALLOW_LOCALHOST: '1' } : {})
    }
    let pty: IPty
    try {
      pty = spawn(agent.path!, args, { name: 'xterm-256color', cols: opts.cols, rows: opts.rows, cwd: info.cwd, env })
    } catch (err) {
      session.copilotPlugin?.cleanup()
      session.copilotPlugin = null
      throw err
    }
    session.pty = pty
    info.pid = pty.pid

    pty.onData((data) => this.onData(session, data))
    pty.onExit(({ exitCode, signal }) => {
      session.pty = null
      this.flush(session)
      const code = signal ? null : exitCode
      info.exitCode = code
      this.applyStatus(session, session.tracker.onExit(code))
      if (isNotSent(info.notice?.text)) this.notify(info.id, null)
      this.deps.emit('session:exit', { id: info.id, exitCode: code })
      this.onSessionExit?.(info.id)
    })
  }

  private onData(session: Session, data: string): void {
    this.applyStatus(session, session.tracker.onOutput(data))
    this.appendOutput(session, data, true)
  }

  private appendOutput(session: Session, data: string, analyze: boolean): void {
    session.chunks.push(data)
    session.chunkBytes += data.length
    session.outputEnd += data.length
    while (session.chunkBytes > SNAPSHOT_LIMIT && session.chunks.length > 1) {
      session.chunkBytes -= session.chunks.shift()!.length
    }
    session.screen.write(data)
    if (analyze && !session.screenTimer) {
      session.screenTimer = setTimeout(() => {
        session.screenTimer = null
        // The empty write resolves only after every earlier chunk is parsed, so we read the final screen.
        session.screen.write('', () => {
          if (this.sessions.has(session.info.id)) this.analyzeScreen(session)
        })
      }, SCREEN_MS)
    }
    session.pending += data
    if (!session.flushTimer) session.flushTimer = setTimeout(() => this.flush(session), FLUSH_MS)
    if (session.awaitingEcho) {
      if (session.echoTimer) clearTimeout(session.echoTimer)
      session.echoTimer = Buffer.byteLength(data) < PART_BYTES ? setTimeout(() => this.flush(session), ECHO_MS) : null
    }
  }

  private analyzeScreen(session: Session): void {
    const { screen, cursorRow } = readScreen(session)
    this.applyStatus(session, session.tracker.onScreen(screen, cursorRow))
    // Whatever was typed is gone, for example a key that ended a program.
    this.noteDraft(session, session.tracker.atBarePrompt())
    this.checkLimit(session, screen)
  }

  /**
   * Reads the screen for a usage limit message (see docs/design/phase4.md, Relay).
   * The limit is stored on the session, pushed to the renderer for the pane card and the
   * inbox, and reported to the tracker. Shells and custom agents are never asked about limits.
   */
  private checkLimit(session: Session, screen: string): void {
    if (session.info.agent === 'shell' || isCustomAgentKind(session.info.agent)) return
    const found = detectLimit(screen, Date.now())
    if (found) {
      // The user already acted on this message: it must not come back until it has scrolled away,
      // even when the same message reads differently as its countdown moves. A different limit below it is new.
      if (session.limitHandled && sameHandledLimit(found, session.limitHandled)) return
      if (sameLimit(found, session.info.limit)) return
      session.info.limit = found
      this.deps.emit('session:limit', { id: session.info.id, limit: found })
      const label = found.resetsAt !== null ? `resets ${formatResetTime(found.resetsAt)}` : ''
      this.applyStatus(session, session.tracker.onLimit(label))
      return
    }
    // No message on screen, so a later one is a new limit.
    session.limitHandled = null
    if (session.info.limit) {
      session.info.limit = null
      this.deps.emit('session:limit', { id: session.info.id, limit: null })
    }
  }

  /**
   * Forgets the limit on this session (the user cancelled a resume, dismissed the card, or the
   * work moved to another agent) and keeps the card away while the message stays on screen.
   */
  dismissLimit(id: string): void {
    const s = this.sessions.get(id)
    if (!s) return
    const handled = s.info.limit ?? detectLimit(readScreen(s).screen, Date.now())
    s.limitHandled = handled ? { ...handled } : null
    if (s.info.limit) {
      s.info.limit = null
      this.deps.emit('session:limit', { id, limit: null })
    }
  }

  /** The last prompt the user sent to this session, for a carry-over brief. */
  lastPrompt(id: string): string {
    return this.sessions.get(id)?.lastPrompt ?? ''
  }

  /** The text now visible on this session's screen, one entry per row. */
  screenText(id: string): string {
    const s = this.sessions.get(id)
    return s ? readScreen(s).screen : ''
  }

  /** The terminal size of this session, so a new pane can start the same shape. */
  size(id: string): { cols: number; rows: number } {
    const s = this.sessions.get(id)
    return { cols: s?.opts.cols ?? 100, rows: s?.opts.rows ?? 30 }
  }

  private flush(session: Session): void {
    if (session.flushTimer) clearTimeout(session.flushTimer)
    session.flushTimer = null
    if (session.echoTimer) {
      clearTimeout(session.echoTimer)
      session.echoTimer = null
      session.awaitingEcho = false
    }
    // A closed pane can still print, and the window would make a terminal for it again.
    if (!session.pending || !this.sessions.has(session.info.id)) return
    const data = session.pending
    session.pending = ''
    this.deps.emit('session:data', { id: session.info.id, data, end: session.outputEnd })
  }

  /** Tells the window whether something the user wrote has not reached the agent: not sent, or held back until a snapshot is there. */
  private noteDraft(s: Session, gone = false): void {
    const draft = s.draining || (s.drafted && !gone)
    if (draft === (s.info.draft === true) || !this.sessions.has(s.info.id)) return
    s.info.draft = draft
    this.deps.emit('session:draft', { id: s.info.id, draft })
  }

  /** Tells the window whether a prompt has been waiting for its checkpoint for a moment. */
  private noteLongWait(s: Session, change: 1 | -1): void {
    s.longWaits += change
    const saving = s.longWaits > 0
    if (saving === (s.info.saving === true) || !this.sessions.has(s.info.id)) return
    s.info.saving = saving
    this.deps.emit('session:saving', { id: s.info.id, saving })
  }

  private applyStatus(session: Session, status: SessionStatus | null): void {
    if (!status) return
    const { info, tracker, state: before, onlyAnswersKeys: answered } = session
    session.state = status.state
    session.onlyAnswersKeys = tracker.onlyAnswersKeys()
    info.status = tracker.shown()
    this.deps.emit('session:status', { id: info.id, status: info.status })
    if (!this.deps.steps || info.agent === 'shell') return
    if (this.usesHooks(session)) {
      // Claude Code: hooks mark the turn boundaries (see onHook), not status changes, so one permission
      // prompt stays inside one step. Only the process ending closes a step here.
      if (status.state === 'done' || status.state === 'failed') void this.endStep(session)
      return
    }
    // Other agents (and Claude until its first hook arrives): a step is one stretch of working. Also one of only answering
    // keys: the key may have been a yes, and then the agent changes files. What protects them must not depend on that guess.
    const answeredByKey = session.asked !== null && status.state !== 'waiting'
    if (answeredByKey) {
      // The question is gone, so a key like these was the answer to it and not the first letter of the next prompt.
      this.answered(session)
      if (/^\s*[\dyna]\s*$/i.test(session.typed)) session.typed = ''
      session.stepUnnamed = this.hasUnsentPrompt(session)
    }
    if (before !== 'working' && status.state === 'working') {
      const opens = !session.stepOpen
      void this.beginStep(session, session.onlyAnswersKeys ? BETWEEN : undefined)
      if (opens) session.stepUnnamed = session.onlyAnswersKeys || this.hasUnsentPrompt(session)
    } else if (status.state === 'working' && answered && !session.onlyAnswersKeys && session.stepUnnamed) {
      // The agent went on by itself, so this is still about the prompt before.
      this.deps.steps.relabel?.(info.id, this.stepName(session))
      session.stepFor = null
      session.stepUnnamed = this.hasUnsentPrompt(session)
    } else if (status.state !== 'working' && (before === 'working' || answeredByKey || status.state === 'done' || status.state === 'failed')) void this.endStep(session)
  }

  /** A prompt that is not with the agent yet: half written, or sent and still waiting for its snapshot. */
  private hasUnsentPrompt(session: Session): boolean {
    return session.typed.trim() !== '' || session.inputQueue.some((job) => job.submitted !== '')
  }

  /** The key that the step opened for was the answer. */
  private answered(session: Session): void {
    if (session.asked) this.deps.steps?.answered?.(session.info.id)
    session.asked = null
  }

  /**
   * Is it sure that the key which the step opened for was no answer? It is when all of the screen is as it was, with a known
   * dialog on it: that goes away once it has its answer. A question on one line can stay there while the agent works.
   */
  private isUnanswered(session: Session): boolean {
    const { asked } = session
    if (!asked) return false
    return !asked.sent || (asked.dialog !== null && asked.dialog === session.tracker.dialog() && asked.screen === stillScreen(session))
  }

  private stepName(session: Session): string {
    return session.lastPrompt.slice(0, STEP_LABEL) || `Turn at ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
  }

  private usesHooks(session: Session): boolean {
    return session.hookCapable && session.hookSeen
  }

  /** Opens a checkpoint step for the session unless one is already open. Never rejects. */
  private beginStep(session: Session, label?: string, maybe = false): Promise<void> {
    const steps = this.deps.steps
    const { info } = session
    if (!steps || info.agent === 'shell') return Promise.resolve()
    // A step that is already opening is not opened twice, but callers can still wait for its baseline.
    if (session.stepOpen) return session.opening ?? Promise.resolve()
    session.stepOpen = true
    session.stepLate = session.stepUnnamed = false
    session.asked = maybe ? { sent: false, dialog: session.tracker.dialog(), screen: stillScreen(session) } : null
    session.stepFor = null
    const name = label || this.stepName(session)
    const opening = Promise.resolve()
      .then(() => steps.start(info.id, info.agent, info.cwd, name, maybe))
      .catch(() => undefined)
    session.opening = opening
    void opening.then(() => {
      if (session.opening === opening) session.opening = null
    })
    return opening
  }

  /** Waits for the opening checkpoint, but not forever: past the ceiling the step is recorded as unprotected. */
  private async startWithCeiling(session: Session, ceilingMs: number, job?: QueuedInput): Promise<void> {
    let timer: NodeJS.Timeout | undefined
    let timedOut = false
    const behind = session.late !== null
    if (behind) ceilingMs = 0
    const ceiling = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true
        resolve()
      }, ceilingMs)
    })
    const opens = !session.stepOpen
    const begun = this.beginStep(session, job?.submitted.slice(0, STEP_LABEL), job !== undefined && !job.submit && !job.lines)
    if (opens && job?.submitted) session.stepFor = job
    // It is about the prompt before, unless this is the first letter of an answer that Enter sends.
    if (opens && (session.asked || job?.lines)) session.stepUnnamed = true
    let long = false
    const show = setTimeout(() => {
      long = true
      this.noteLongWait(session, 1)
    }, SAVING_SHOWN_MS)
    try {
      await Promise.race([begun, ceiling])
    } finally {
      if (timer) clearTimeout(timer)
      clearTimeout(show)
      if (long) this.noteLongWait(session, -1)
    }
    if (timedOut) {
      session.stepLate = true
      const late = session.late ?? session.opening
      session.late = late
      void late?.then(() => {
        if (session.late === late) session.late = null
      })
      this.deps.steps?.unprotected?.(
        session.info.id,
        behind
          ? 'the snapshot for an earlier prompt was still running, so the agent was let start without one'
          : `the opening snapshot was still running after ${Math.round(ceilingMs / 1000)} seconds, so the agent was let start without it`
      )
    }
  }

  private endStep(session: Session, unanswered = this.isUnanswered(session)): Promise<void> {
    if (!session.stepOpen) return Promise.resolve()
    const missedEnd = session.missedEnd === true
    session.stepPrompts = undefined
    session.missedEnd = false
    session.promptsInStep = 0
    session.stepOpen = false
    session.asked = null
    const steps = this.deps.steps
    if (!steps) return Promise.resolve()
    // The prompt it was opened for never reached the agent: cancelled, or over before the snapshot was there.
    if (session.stepFor) steps.relabel?.(session.info.id, BETWEEN)
    session.stepFor = null
    return Promise.resolve()
      .then(() => steps.end(session.info.id, unanswered, missedEnd))
      .catch(() => undefined)
  }

  /**
   * Does pressing Enter now start work that needs an opening checkpoint? Once Claude's hooks are known
   * to work, the awaited UserPromptSubmit hook opens the step, so Enter (which may be a menu key) does not.
   */
  private needsStep(s: Session): boolean {
    const { state } = s
    return (
      Boolean(this.deps.steps) &&
      s.info.agent !== 'shell' &&
      !this.usesHooks(s) &&
      !s.stepOpen &&
      state !== 'working' &&
      state !== 'done' &&
      state !== 'failed'
    )
  }

  /**
   * Enter waits when it needs a new step, and when the snapshot of the step it belongs to is still being made. So does a key
   * that can answer the question on the screen: the agent goes on the moment it gets it.
   */
  private mustWait(s: Session, job: QueuedInput): boolean {
    if (!job.submit && !job.lines && !(job.answers && s.state === 'waiting')) return false
    return this.needsStep(s) || (s.stepOpen && s.opening !== null && !s.stepLate && !this.usesHooks(s))
  }

  private deliver(s: Session, job: QueuedInput): void {
    if (!s.pty) return
    if (job.control?.cancelled?.()) {
      if (s.stepFor === job) s.stepUnnamed = true
      return
    }
    // Only now is the prompt part of the open step. While it waited, that step could still end without it.
    if (job.submitted) {
      s.lastPrompt = job.submitted
      if (s.stepOpen && s.stepUnnamed) {
        s.stepUnnamed = false
        this.deps.steps?.relabel?.(s.info.id, this.stepName(s))
      }
      s.stepFor = null
    }
    if (job.fromUser && !isTerminalReport(job.data)) s.awaitingEcho = true
    s.pty.write(job.data)
    if (s.asked && job.answers) s.asked.sent = true
    if (job.submit && isNotSent(s.info.notice?.text)) this.notify(s.info.id, null)
    // Copilot can start a fresh session without sending SessionEnd. Forget the old id on delivery,
    // not on a timer that can also catch a slow quit or the first prompt of the next chat.
    if (s.info.agent === 'copilot' && job.submitted === '/clear') this.deps.panes?.cleared(s.info.id)
    else if (job.submit) this.deps.panes?.submitted(s.info.id)
    if (job.fromUser && job.submit) this.onUserSubmit?.(s.info.id, job.submitted, job.edited)
    this.applyStatus(s, s.tracker.onInput(job.data, job.submit))
    job.control?.delivered?.()
  }

  /** Cancels input that is still waiting for its checkpoint (Ctrl-C, or the session going away). */
  private cancelQueued(s: Session): void {
    // The step can stay open without its prompt, so the next one gives it a name.
    if (s.draining && s.stepOpen) s.stepUnnamed = true
    s.epoch++
    s.inputQueue.length = 0
    s.typed = ''
    s.copilotEscapes = 0
    s.copilotEscapeAt = 0
    s.drafted = false
    s.edited = false
    s.heldKey = { text: '', at: 0 }
  }

  private async drain(s: Session): Promise<void> {
    if (s.draining) return
    s.draining = true
    try {
      while (s.inputQueue.length > 0) {
        const job = s.inputQueue[0]!
        const alive = (): boolean => this.sessions.get(s.info.id) === s && s.pty !== null
        if (!alive()) break
        const epoch = s.epoch
        // Again when the step it waited for is over by now, because the agent was back at its prompt.
        while (alive() && s.epoch === epoch && this.mustWait(s, job)) {
          await this.startWithCeiling(s, this.deps.stepCeilingMs ?? STEP_START_CEILING_MS, job)
        }
        if (!alive()) break
        if (s.epoch !== epoch) {
          // Cancelled while the checkpoint was being made: close the unused step unless the agent is busy.
          if (s.state !== 'working') void this.endStep(s)
          continue
        }
        s.inputQueue.shift()
        this.deliver(s, job)
        const next = s.inputQueue[0]
        const gap = next ? heldGap(job.data, next.data, next.at - job.at) : 0
        if (gap > 1) await new Promise((r) => setTimeout(r, gap))
      }
    } finally {
      s.draining = false
      this.noteDraft(s)
    }
  }

  /** `unsent` is text from before the agent started: a line break in it is no Enter. */
  write(id: string, data: string, fromUser = true, control?: WriteControl, unsent = false): void {
    const s = this.sessions.get(id)
    if (s?.preparation && !s.preparation.done && s.info.status.state === 'starting') {
      if (data.includes('\x03')) this.kill(id)
      else if (!isTerminalReport(data)) s.preparation.held.push([data, fromUser, control])
      return
    }
    if (!s?.pty) return
    // An Enter in one piece with a Ctrl-C waits like any other, before it or after it.
    if (data.length > 1 && data.includes('\x03') && /[\r\n]/.test(data)) {
      const parts = data.split(/(\x03)/).filter(Boolean)
      parts.forEach((part, i) => this.write(id, part, fromUser, i === parts.length - 1 ? control : undefined))
      return
    }
    this.deps.panes?.typed(id, data)
    // Once accepted this is the person's input, whether it can be delivered now or has to wait. A click into
    // the pane or a change of window is not: the terminal reports those by itself.
    if (fromUser && !isTerminalReport(data)) this.onUserInput?.(id)
    // Ctrl-C passes straight through and cancels a submit that is still waiting for its checkpoint.
    const interruptAt = data.lastIndexOf('\x03')
    const interrupt = interruptAt !== -1
    if (interrupt) this.cancelQueued(s)
    let submitted = ''
    // Keys and paste marks are left out of the label only. The terminal gets the data as it is.
    const now = Date.now()
    const keyEvents = { escapes: 0, escapeAts: [] as number[] }
    const keys = typedText(s.heldKey, data.slice(interruptAt + 1), now, keyEvents)
    const typed = unsent ? keys.replace(/\r/g, '\n') : keys
    if (s.info.agent === 'copilot') {
      for (let i = 0; i < keyEvents.escapes; i++) {
        const at = keyEvents.escapeAts[i] ?? now
        if (s.copilotEscapes === 0 || at - s.copilotEscapeAt > COPILOT_ESCAPE_PAIR_MS) s.copilotEscapes = 1
        else s.copilotEscapes++
        s.copilotEscapeAt = at
        if (s.copilotEscapes >= 2) {
          // While Copilot works the pair interrupts the turn and the draft stays. Idle, it clears the line.
          if (s.state !== 'working') {
            s.typed = ''
            s.drafted = false
          }
          s.copilotEscapes = 0
          s.copilotEscapeAt = 0
        }
      }
      const moved = keyEvents.escapes === 0 && editsLine(data.slice(interruptAt + 1))
      if (typed !== '' || moved) {
        s.copilotEscapes = 0
        s.copilotEscapeAt = 0
      }
    }
    for (const ch of typed) {
      if (s.info.agent === 'copilot' && ch === '\x15') {
        // Ctrl+U clears to the start of the line. After the cursor moved, what is left still counts as a draft.
        if (!s.edited) s.typed = ''
        s.copilotEscapes = 0
        s.copilotEscapeAt = 0
      } else if (ch === '\r') {
        if (s.typed.trim()) submitted = s.typed.trim().slice(0, MAX_PROMPT)
        s.typed = ''
      } else if (ch === '\x7f' || ch === '\b') s.typed = s.typed.slice(0, -1)
      else if (ch >= ' ' || ch === '\n') {
        s.typed += ch
        if (s.state !== 'waiting') s.drafted = true
      }
      if (s.typed === '') s.drafted = false
    }
    const submit = typed.includes('\r')
    const edited = s.edited || (!isTerminalReport(data) && editsLine(data.slice(interruptAt + 1)))
    s.edited = edited && !submit
    const job: QueuedInput = { data, at: performance.now(), fromUser, submit, answers: !submit && canAnswer(data, s.info.agent), submitted, edited, control, lines: unsent && typed.includes('\n') }
    // Pressing Enter on an idle agent starts its work, and so does the answer to its question. The opening checkpoint
    // must exist before the agent can touch a file, so that input (and anything typed after it) waits for the snapshot.
    if (interrupt || (!s.draining && s.inputQueue.length === 0 && !this.mustWait(s, job))) {
      this.deliver(s, job)
      this.noteDraft(s)
      return
    }
    s.inputQueue.push(job)
    void this.drain(s)
    this.noteDraft(s)
  }

  resize(id: string, cols: number, rows: number): void {
    const s = this.sessions.get(id)
    if (!s || cols < 2 || rows < 2) return
    s.opts.cols = cols
    s.opts.rows = rows
    s.screen.resize(cols, rows)
    s.tracker.onInput('')
    try {
      s.pty?.resize(cols, rows)
    } catch {
      // The process may have just exited.
    }
  }

  snapshot(id: string): { data: string; end: number } {
    const session = this.sessions.get(id)
    return { data: session?.chunks.join('') ?? '', end: session?.outputEnd ?? 0 }
  }

  /** Use the same paste mode the agent requested from the terminal. Keep the submit key separate. */
  paste(id: string, text: string, fromUser = true, control?: WriteControl): void {
    const s = this.sessions.get(id)
    if (s && s.info.agent !== 'shell' && s.screen.modes.bracketedPasteMode && /[\r\n]/.test(text)) {
      // A copied escape or interrupt must not close the paste or cancel pending input.
      text = '\x1b[200~' + text.replace(/[\x03\x1b\x9b]/g, '') + '\x1b[201~'
    }
    this.write(id, text, fromUser, control)
  }

  /** True when the agent has switched bracketed paste on, so multi-line text reaches it as one paste. */
  pasteReady(id: string): boolean {
    const s = this.sessions.get(id)
    return s !== undefined && s.info.agent !== 'shell' && s.screen.modes.bracketedPasteMode
  }

  /** Shows a notice in the pane (the same place the saving note appears), or clears it with null. */
  notify(id: string, notice: PaneNotice | null): void {
    const s = this.sessions.get(id)
    if (!s) return
    if (notice === null) delete s.info.notice
    else s.info.notice = notice
    this.deps.emit('session:notice', { id, notice })
  }

  /** Types `text` into each session, then presses Enter a moment later (so TUIs see a submit, not a paste). */
  broadcast(ids: string[], text: string): number {
    let sent = 0
    for (const id of ids) {
      const s = this.sessions.get(id)
      if (!s?.pty && s?.info.status.state !== 'starting') continue
      this.paste(id, text)
      setTimeout(() => this.write(id, '\r'), enterDelay(text))
      sent++
    }
    return sent
  }

  kill(id: string): void {
    const s = this.sessions.get(id)
    if (s?.preparation) s.preparation.stopRequested = true
    s?.preparation?.abort.abort()
    s?.pty?.kill()
  }

  /**
   * What runs in front in the pane's terminal, or null when that is unknown. The name alone does not tell:
   * a script runs under a shell's name too, but in a process group of its own. Behind the prompt a program
   * can be paused with Ctrl+Z, such as an editor with text that is not saved.
   */
  async foreground(id: string): Promise<ForegroundProgram | null> {
    const s = this.sessions.get(id)
    if (!s?.pty) return null
    try {
      const { stdout } = await execFile('ps', ['-A', '-o', 'pid=,ppid=,pgid=,tpgid=,stat=,comm='], { timeout: 1500, maxBuffer: 16 << 20 })
      const rows = stdout.split('\n').map((line) => /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line))
      const pid = String(s.pty.pid)
      const shell = rows.find((row) => row?.[1] === pid)
      const name = basename(s.pty.process)
      if (!shell || Number(shell[4]) <= 0 || !name) return null
      if (shell[3] !== shell[4] || !(SHELLS.has(name) || name === basename(s.info.command))) return { name, isShell: false }
      const paused = rows.find((row) => row?.[2] === pid && row[5]!.startsWith('T'))
      return paused ? { name: basename(paused[6]!), isShell: false, paused: true } : { name, isShell: true }
    } catch {
      return null
    }
  }

  remove(id: string): void {
    const s = this.sessions.get(id)
    if (!s) return
    s.preparation?.abort.abort()
    s.pty?.kill()
    this.cancelQueued(s)
    void this.endStep(s)
    this.deps.steps?.release?.(id)
    if (s.flushTimer) clearTimeout(s.flushTimer)
    if (s.echoTimer) clearTimeout(s.echoTimer)
    if (s.screenTimer) clearTimeout(s.screenTimer)
    s.screen.dispose()
    s.copilotPlugin?.cleanup()
    s.copilotPlugin = null
    this.sessions.delete(id)
    this.deps.panes?.closed(id)
    this.deps.emit('session:removed', { id })
    this.onSessionRemoved?.(id)
  }

  async restart(id: string): Promise<SessionInfo> {
    const s = this.sessions.get(id)
    if (!s) throw new Error(`No session ${id}`)
    // Asked before anything is stopped: a pane that cannot start again keeps its setup, and the pane stays as it is.
    const agent = this.deps.agents().find((a) => a.kind === s.info.agent)
    if (!agent) {
      const name = this.knownAgentNames.get(s.info.agent) ?? 'This agent'
      throw new Error(`${name} is not in Settings anymore. The pane stays open as text.`)
    }
    if (!agent.installed || !agent.path) throw new Error(`${agent.name} is not installed (could not find "${agent.command}" on PATH)`)
    // Two setups must not work in one folder. The pane stays until the old one has ended.
    if (s.preparation && !s.preparation.done) {
      s.preparation.abort.abort()
      await s.preparation.ended
      if (this.sessions.get(id) !== s) throw new Error(`No session ${id}`)
      const now = this.deps.agents().find((a) => a.kind === s.info.agent)
      if (!now) {
        const name = this.knownAgentNames.get(s.info.agent) ?? 'This agent'
        const message = `${name} is not in Settings anymore. The pane stays open as text.`
        this.failBeforeAgent(s, null, message)
        throw new Error(message)
      }
      if (!now.installed || !now.path) {
        const message = `${now.name} is not installed (could not find "${now.command}" on PATH)`
        this.failBeforeAgent(s, null, message)
        throw new Error(message)
      }
    }
    // The disk of the folder can come back. Until then the pane keeps its text, which is nowhere else.
    if (!isDirectory(s.info.cwd)) {
      const message = `The folder ${s.info.cwd} is not there.`
      if (s.preparation && !s.preparation.done) this.failBeforeAgent(s, null, message)
      throw new Error(message)
    }
    const repository = s.repository
    // Without a check the new pane asks for itself: the folder may hold another repository now.
    let checked: string | undefined
    let project = s.info.project ?? s.info.cwd
    const preparation = s.preparation && { ...s.preparation }
    // In the folder it began in, a pane without a worktree of its own may find another repository: its agent ran `git init`.
    if (repository && (s.preparation || s.folder === null || s.folder !== folderId(s.info.cwd))) {
      const current = await this.deps.repositoryIdentity?.(s.info.cwd)
      if (this.sessions.get(id) !== s) throw new Error(`No session ${id}`)
      if (current && sameRepository(current, repository)) checked = current
      else {
        const message = `Regatta cannot confirm that ${s.info.cwd} is still the same repository. The pane stays open.`
        if (s.preparation && !s.preparation.done) this.failBeforeAgent(s, null, message)
        throw new Error(message)
      }
    }
    // The project was moved and its worktree repaired: the pane belongs to the new place.
    if (checked && checked !== repository && (await this.deps.repositoryIdentity?.(project)) !== checked) {
      project = await this.projectFor(s.info.cwd)
      if (preparation) preparation.root = project
    }
    if (this.sessions.get(id) !== s) throw new Error(`No session ${id}`)
    const opts = { ...s.opts, cwd: s.info.cwd, title: s.info.title, isolate: false, account: s.info.account }
    const brief = s.info.notice?.brief
    this.remove(id)
    const info = await this.create(opts, project, preparation, { checkedRepository: checked })
    // The note stood right above the Restart button and holds text the person may still need.
    if (brief !== undefined) this.notify(info.id, { text: 'The handover brief from before the restart.', brief })
    return info
  }

  /** Restarts a pane with another sign-in (an AccountInfo id). */
  async setAccount(id: string, account: string): Promise<SessionInfo> {
    const s = this.sessions.get(id)
    if (!s) throw new Error(`No session ${id}`)
    s.info.account = account
    return this.restart(id)
  }

  /** Starts a crew: every requested agent, `count` times each, optionally each in its own worktree. */
  async launchSet(opts: LaunchSetOptions): Promise<SessionInfo[]> {
    // The workspace can change while git checks out the first pane.
    const root = this.deps.workspaceRoot()
    const started: SessionInfo[] = []
    for (const { kind, count } of opts.agents) {
      for (let i = 0; i < count; i++) {
        started.push(await this.create({ agent: kind, cols: opts.cols, rows: opts.rows, isolate: opts.isolate }, root))
      }
    }
    return started
  }

  /** Notes which chat is open in the pane. Only its id is taken: the reports also hold what was said. */
  private noteChat({ id, agent }: SessionInfo, event: string, fields: Record<string, unknown>): void {
    const { panes } = this.deps
    if (!panes || fields['agent_id']) return
    if (agent === 'codex' && event === 'notify' && isChatId(fields['thread-id'])) panes.notified(id, fields['thread-id'])
    const chat = fields['session_id']
    if ((agent !== 'claude' && agent !== 'copilot') || !isChatId(chat)) return
    // An empty chat cannot be opened again, so a new one counts from its first prompt.
    if (event === 'UserPromptSubmit') panes.learned(id, chat)
    else if (event === 'SessionStart') {
      if (agent === 'copilot') panes.learned(id, chat, fields['source'] !== 'resume')
      else panes.learned(id, chat, !['resume', 'compact', 'fork'].includes(String(fields['source'])))
    }
  }

  onHook(id: string, event: string, payload: unknown): Promise<void> | void {
    const s = this.sessions.get(id)
    if (!s) return
    if (typeof payload === 'object' && payload !== null) {
      const transcript = (payload as Record<string, unknown>)['transcript_path']
      if (typeof transcript === 'string' && transcript) s.info.transcriptPath = transcript
    }
    const fields = (typeof payload === 'object' && payload !== null ? payload : {}) as Record<string, unknown>
    if (event === 'notify' && isOfCodexHelper(fields, s.lastPrompt)) return
    this.noteChat(s.info, event, fields)
    if (isOfAnotherTurn(event, fields, s.promptId)) {
      if (!fields['agent_id'] && s.stepPrompts?.has(fields['prompt_id'])) s.missedEnd = true
      return
    }
    // Older versions give no ids. With several prompts in the step nothing says which of them this ended.
    if (LATE_ENDS.includes(event) && !(s.promptId && fields['prompt_id']) && s.stepOpen && (s.promptsInStep ?? 0) > 1) {
      s.missedEnd = true
      return
    }
    if (event === 'UserPromptSubmit' && typeof payload === 'object' && payload !== null) {
      s.promptId = fields['prompt_id']
      const prompt = (payload as Record<string, unknown>)['prompt']
      if (typeof prompt === 'string' && prompt.trim() && !isOwnNote(prompt)) s.lastPrompt = prompt.trim().slice(0, MAX_PROMPT)
    }
    // The first hook proves the hooks work; from then on they, not status changes, mark the steps.
    const firstHook = s.hookCapable && !s.hookSeen
    if (s.hookCapable) {
      s.hookSeen = true
      this.answered(s)
    }
    this.applyStatus(s, s.tracker.onHook(event, payload))
    if (!this.usesHooks(s) || !this.deps.steps || s.info.agent === 'shell') return
    if (event === 'UserPromptSubmit') {
      // The prompt before has its answer and only its helpers go on, so this one gets a step of its own.
      if (s.onlyHelpers && !isOwnNote(fields['prompt'])) void this.endStep(s)
      s.onlyHelpers = false
      // Answer only once the baseline exists, whether this hook opened the step or an Enter already did.
      const wasOpen = s.stepOpen
      s.stepUnnamed = false
      const ready = this.startWithCeiling(s, Math.min(this.deps.stepCeilingMs ?? STEP_START_CEILING_MS, HOOK_START_CEILING_MS))
      if (s.promptId) (s.stepPrompts ??= new Set()).add(s.promptId)
      s.promptsInStep = (s.promptsInStep ?? 0) + 1
      if (wasOpen && s.lastPrompt) this.deps.steps.relabel?.(s.info.id, s.lastPrompt.slice(0, STEP_LABEL))
      return ready
    } else if (TURN_ENDS.includes(event)) {
      // What the helpers change belongs to the prompt they were started for.
      s.onlyHelpers = helpersGoOn(event, payload)
      return s.onlyHelpers ? undefined : this.endStep(s)
    }
    // Claude Code is only ready now, so a step from before is of its question whether to trust the folder. Left open, it would
    // take in what the user changes until the first prompt. Later ones come in the middle of a turn too, after a compact.
    // While only helpers go on, a compact makes the pane ready, so what the user changes from now on must stay out as well.
    else if (event === 'SessionStart' && (firstHook || s.onlyHelpers)) {
      s.onlyHelpers = false
      void this.endStep(s)
    }
  }

  private tickAll(): void {
    for (const s of this.sessions.values()) {
      if (s.preparation && !s.preparation.done) continue
      this.applyStatus(s, s.tracker.tick())
      // Taken for no answer. An open step would hold up the roll backs in this folder, and take in what the user changes.
      if (s.asked && !s.draining && s.tracker.stillAsks()) void this.endStep(s)
    }
  }

  disposeAll(): void {
    this.disposed = true
    clearInterval(this.ticker)
    for (const id of [...this.sessions.keys()]) this.remove(id)
  }
}
