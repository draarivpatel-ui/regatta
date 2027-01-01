// StatusTracker: one per session. Pure logic, no Electron, so it is fully unit tested.
//
// Inputs:
//   onOutput  raw pty chunks (only used as an activity signal)
//   onScreen  the text currently visible on the session's screen (from a headless terminal)
//   onInput   what the user typed
//   onWord    what the agent says about its state in its output (see word.ts)
//   onHook    events the agent reports itself (Claude Code hooks, Codex notify)
//   onExit    process exit
//   tick      time passing
//
// Silence never counts as finished. A silent agent is "quiet" until something says otherwise.
// Silence together with a sign of work that left the screen does: see SHOWS_WORK.

import { isCustomAgentKind } from '../../shared/agents'
import type { AgentKind, SessionState, SessionStatus, SignalSource } from '../../shared/types'
import { canAnswer, isTerminalReport } from '../typed-text'
import { hasVisibleText } from './ansi'
import { openDialog } from './dialogs'
import { inputBoxOpen } from './input-box'
import { looksLikeAgentPrompt, looksLikeShellPrompt, matchWaiting, matchWorking, matchWorkingSign } from './patterns'
import type { Word } from './word'

export interface TrackerOptions {
  now?: () => number
  /** Silence after which a working or starting session becomes quiet. */
  quietAfterMs?: number
  /** How long after the user presses Enter new output still counts as the agent working. */
  submitWindowMs?: number
  /** How long a hook keeps authority over working and idle. */
  hookAuthorityMs?: number
}

const FINAL: SessionState[] = ['done', 'failed']
const ANSWER_MARKS: Partial<Record<AgentKind, RegExp>> = { claude: /^\s*⏺/u, qwen: /^\s*◆/u }
/** What a program prints this soon after a key can be its echo, or it draws itself again. It can also be work. */
const ECHO_MS = 1000
/** Codex reports the end of a turn before it paints it. A sign of work on the screen this soon after is the old one. */
const LAST_PAINT_MS = 500
/**
 * These agents keep a sign of work on the screen for the whole turn and draw all the time meanwhile: measured with Codex
 * 0.180.0, Gemini CLI 0.74.1, Qwen Code 0.35.1, OpenCode 2.7.0 and Grok 2.0.31, they sent something at least every 0.4 s, also
 * in a long tool, a stalled answer or a retry. So the sign gone and nothing sent for this long is the end of the turn.
 * One of both is not enough: a narrow pane cuts the sign off, and a frozen agent sends nothing.
 */
const SHOWS_WORK: ReadonlySet<AgentKind> = new Set<AgentKind>(['codex', 'gemini', 'qwen', 'opencode', 'grok'])
const TURN_OVER_MS = 1500
/**
 * How long an agent's own "I rest" must stand before it counts. Gemini CLI says it for 0.15 s between two prompts, and its sign
 * of work leaves the screen within 0.02 s of the word.
 */
const WORD_STANDS_MS = 500
/**
 * After Enter Codex says within 0.8 s that it works, also for its own commands and those of the shell. When it still says the
 * same after this, there is nothing to do. The others say nothing about some of their work, or say it late.
 */
const SAME_WORD_MS: Partial<Record<AgentKind, number>> = { codex: 3000 }
/**
 * Qwen Code says that it is done while a helper agent of it goes on in the background. Under its box stands a row for each then:
 * "○ Helper task (Shell …) ▶ 8s · 60 tokens" (packages/cli/src/ui/components/background-view/LiveAgentPanel.tsx of 0.35.1).
 */
const HELPER_RUNS: Partial<Record<AgentKind, RegExp>> = { qwen: /^\s*(?:[▸↳]\s*)*○.* ▶ \d/mu }
const HELPER_GONE_MS = 1500
const QUESTION_GONE_MS = 1000

interface Presence { shown: boolean; missingAt: number }
const noPresence = (): Presence => ({ shown: false, missingAt: -Infinity })

/** What stood on the screen counts while the last read shows it, and for `ms` after the first read without it. */
function markPresence(presence: Presence, seen: boolean, t: number): void {
  if (seen) Object.assign(presence, { shown: true, missingAt: -Infinity })
  else if (presence.shown) Object.assign(presence, { shown: false, missingAt: t })
}

function presenceCounts(presence: Presence, ms: number, t: number): boolean {
  return presence.shown || (presence.missingAt !== -Infinity && t - presence.missingAt < ms)
}

function presenceEndsAt(presence: Presence, ms: number): number | null {
  return presence.shown || presence.missingAt === -Infinity ? null : presence.missingAt + ms
}

interface ScreenQuestion { text: string; dialog: boolean; touched: boolean; answered: boolean; presence: Presence }

/** Claude Code says so in its last rows. It was silent for at most 0.7 s at work (2.1.358). */
const CLAUDE_WORKS = /\besc to interrupt\b/
/** A spinner at the start of a row, whatever stands behind it: Qwen Code has its tips there, and they push "esc to cancel" apart. */
const SPINS = /^\s*[\u2801-\u28ff](?![\u2801-\u28ff])/mu

/**
 * Claude Code runs its helper agents in the background: it ends the turn, they go on, and it starts again by itself when one
 * is done. A command in the background does not count, because it may be a server that never ends.
 */
export function helpersGoOn(event: string, payload: unknown): boolean {
  const tasks = event === 'Stop' && typeof payload === 'object' ? (payload as Record<string, unknown> | null)?.['background_tasks'] : null
  return Array.isArray(tasks) && tasks.some((task) => task?.type === 'subagent' && task.status === 'running')
}

export class StatusTracker {
  private status: SessionStatus
  private lastOutputAt = 0
  private lastSubmitAt = 0
  private lastHookAt = 0
  /** When Codex last reported the end of a turn. */
  private turnEndedAt = -Infinity
  /** When the last input without Enter came, or another size. */
  private touchedAt = -Infinity
  /** It is "working", but all it did since then was to answer keys. */
  private echo = false
  /** The screen ended with a prompt and nothing behind it. */
  private bare = false
  /** The screen, as last read, ends with the agent's empty input box and shows no sign of work. */
  private boxOpen = false
  /** A prompt or an answer went in, and no sign of work was on the screen since. */
  private awaitsWork = false
  /** The screen, as last read, shows no sign of work and no question. */
  private restful = false
  /** Claude Code ended a turn while a prompt was waiting, and no hook says whether it goes on with it. */
  private mayGoOn = false
  /** What the pane says while the message about a usage limit is on the screen and nobody has sent anything since. */
  private limit: string | null = null
  /** The screen, as last read, shows a sign of work. */
  private busy = false
  /** What the agent said last about itself, and since when it says so. */
  private word: Word = 'silent'
  private wordAt = -Infinity
  /** It said so before the last Enter and nothing since. */
  private wordIsOld = false
  /** Whether the last read showed a helper agent at work that the word leaves out, and since when it is missing. */
  private helperPresence = noPresence()
  /** It has said once that it works. */
  private hasWorked = false
  /** When the agent last sent anything at all, also what nobody sees. */
  private lastBytesAt = -Infinity
  /** The question the last screen read showed, and whether an answer key touched it or Enter answered it. */
  private question: ScreenQuestion | null = null
  /** That dialog stands in a turn that the hooks reported, so the work goes on once it is gone. */
  private hooked = false
  private limitWaiting = false
  private readonly now: () => number
  private readonly quietAfterMs: number
  private readonly submitWindowMs: number
  private readonly hookAuthorityMs: number
  private readonly screenGuesses: boolean
  private readonly limitHolds: boolean

  constructor(
    private readonly agent: AgentKind,
    private readonly signals: SignalSource,
    opts: TrackerOptions = {}
  ) {
    this.now = opts.now ?? Date.now
    this.quietAfterMs = opts.quietAfterMs ?? 8000
    this.submitWindowMs = opts.submitWindowMs ?? 30000
    this.hookAuthorityMs = opts.hookAuthorityMs ?? 10 * 60 * 1000
    this.status = { state: 'starting', since: this.now(), reason: 'launched', source: 'process' }
    this.screenGuesses = !isCustomAgentKind(agent)
    this.limitHolds = agent === 'claude' || SHOWS_WORK.has(agent)
  }

  /** What it does as far as anybody can tell. Whatever protects files or work goes by this. */
  get(): SessionStatus {
    return this.status
  }

  /** The pane only answered keys since it last rested. That is mostly the echo of a prompt being written, but not surely. */
  onlyAnswersKeys(): boolean {
    return this.echo
  }

  /** What the pane says. "Quiet" while it only answers keys: nobody has given it a new prompt, and it may be at work. */
  shown(): SessionStatus {
    return this.echo ? { ...this.status, state: 'quiet', reason: 'answers what you type' } : this.status
  }

  /** The rows of the question that stands on the screen, if it is one of those in dialogs.ts. */
  dialog(): string | null {
    const question = this.question
    return question?.dialog && question.presence.shown ? question.text : null
  }

  /** It still asks, and neither a key nor output came for so long that the last key is taken for no answer. */
  stillAsks(): boolean {
    const t = this.now()
    return this.status.state === 'waiting' && t - Math.max(this.touchedAt, this.lastOutputAt, this.status.since) >= this.quietAfterMs
  }

  /** The screen, as last read, ends with a prompt and nothing behind it. */
  atBarePrompt(): boolean {
    return this.bare
  }

  private noteQuestion(text: string, dialog: boolean, t: number): void {
    const q = this.question
    const same = q !== null && q.text === text && q.dialog === dialog && presenceCounts(q.presence, QUESTION_GONE_MS, t)
    if (!same) this.question = { text, dialog, touched: false, answered: false, presence: noPresence() }
    markPresence(this.question!.presence, true, t)
  }

  private questionStands(t: number): boolean {
    const q = this.question
    return q !== null && !q.touched && !this.busy && presenceCounts(q.presence, QUESTION_GONE_MS, t)
  }

  /** The question is over. What follows depends on the word, the limit and the input box. */
  private questionLeft(openBox: boolean): SessionStatus | null {
    this.question = null
    if (this.limitWaiting && !this.busy) return null
    if (this.word === 'asks' && !this.busy && !openBox) return null
    return this.set('working', 'answered', this.hooked ? 'hook' : 'output')
  }

  /** When a missing helper or question next needs the clock, in milliseconds; null when nothing is missing. */
  wakeIn(): number | null {
    const t = this.now()
    const ends = [
      presenceEndsAt(this.helperPresence, HELPER_GONE_MS),
      this.question && !this.question.touched && !this.busy ? presenceEndsAt(this.question.presence, QUESTION_GONE_MS) : null
    ].filter((end): end is number => end !== null && end > t)
    return ends.length === 0 ? null : Math.max(1, Math.ceil(Math.min(...ends) - t))
  }

  /** Raw output arrived. Only counts as activity. */
  onOutput(chunk: string): SessionStatus | null {
    this.restful = false // until the screen is read again
    this.lastBytesAt = this.now()
    // For a program Regatta does not know, the bell alone is a sign of life too.
    const rang = !this.screenGuesses && chunk.includes('\x07')
    if (this.isFinal() || (!hasVisibleText(chunk) && !rang)) return null
    const t = this.now()
    this.lastOutputAt = t
    if (this.hookAuthority(t)) return null
    const submittedRecently = this.lastSubmitAt > 0 && t - this.lastSubmitAt <= this.submitWindowMs
    const s = this.status.state
    const answers = this.agent !== 'shell' && t >= this.touchedAt && t - this.touchedAt <= ECHO_MS
    if (s === 'waiting' && this.limitWaiting && !this.limitHolds && !answers) {
      return this.set('working', 'printing output', 'output')
    }
    if (s === 'working' && this.echo && !answers) {
      this.echo = false
      return this.status
    }
    // It draws the end of its turn, a hint or what is typed, and has said since the last Enter that it rests. Work shows itself.
    if (s === 'idle' && this.rests()) return null
    if (answers && (s === 'quiet' || ((s === 'starting' || s === 'idle') && submittedRecently))) {
      this.set('working', 'printing output', 'output')
      this.echo = true
      return this.status
    }
    if (s === 'quiet') return this.set('working', 'printing output', 'output')
    if ((s === 'idle' || (s === 'starting' && this.agent !== 'shell')) && submittedRecently) {
      return this.set('working', this.agent === 'shell' ? 'running a command' : 'printing output', 'output')
    }
    return null
  }

  /**
   * The text now visible on screen, one entry per row, and the row the cursor is on (-1 if unknown).
   * Called after output settles.
   */
  onScreen(screen: string, cursorRow = -1): SessionStatus | null {
    if (this.isFinal()) return null
    const t = this.now()
    const filled = screen
      .split('\n')
      .map((text, row) => ({ text, row }))
      .filter((r) => r.text.trim().length > 0)
    const recent = filled.slice(-8)
    const bottom = recent.map((r) => r.text).join('\n')
    const lastLine = filled[filled.length - 1]?.text ?? ''
    this.bare = looksLikeShellPrompt(this.agent, lastLine) || looksLikeAgentPrompt(this.agent, lastLine)
    this.boxOpen = false
    this.restful = false
    markPresence(this.helperPresence, HELPER_RUNS[this.agent]?.test(screen) ?? false, t)
    if (!this.screenGuesses) {
      // A program Regatta does not know may use the same words and prompts for something else entirely.
      // Output activity, the bell, time and the process exit are all its status may use.
      this.bare = false
      return null
    }

    // A dialog can stay on screen for a moment after the answer. Once it is gone, the same words are a new question.
    // Claude Code has menus that look the same. They only count while its hooks say that it is at work.
    let questionSeen = false
    const asks = this.agent !== 'claude' || (this.lastHookAt > 0 && (this.status.state === 'working' || this.status.state === 'waiting'))
    const dialog = asks
      ? openDialog(this.agent, (['claude', 'qwen', 'grok'].includes(this.agent) ? filled.slice(-13) : recent).map((r) => r.text))
      : null
    if (dialog) {
      questionSeen = true
      this.noteQuestion(dialog.text, true, t)
      // Claude Code says the same by a hook about six seconds later. What it says stays, but the screen tells when it is over.
      const told = this.status.state === 'waiting' && this.status.source === 'hook'
      const hooked = told || this.hooked || (this.agent === 'claude' && this.status.source === 'hook')
      const status = told || this.question?.answered ? null : this.set('waiting', dialog.label, 'output')
      this.hooked = hooked
      return status
    }

    const workSign = matchWorkingSign(screen) !== null || SPINS.test(screen)
    this.busy = this.agent === 'claude' ? CLAUDE_WORKS.test(bottom) : workSign
    if (this.busy) this.awaitsWork = false
    else this.restful = !dialog

    // The lowest question on screen is live if the cursor sits on it, or if nobody answered it
    // and the agent has not started working again below it.
    for (let k = dialog ? -1 : recent.length - 1; k >= 0; k--) {
      const line = recent[k]!
      if (ANSWER_MARKS[this.agent]?.test(line.text)) continue
      const pattern = matchWaiting(line.text)
      if (!pattern) continue
      if (inputBoxOpen(this.agent, recent.slice(k + 1).map((r) => r.text))) break
      const onCursor = line.row === cursorRow
      const resumed = matchWorking(recent.slice(k + 1).map((r) => r.text).join('\n')) !== null
      const text = line.text.trim()
      const q = this.question
      const answered = q !== null && !q.dialog && q.answered && text.startsWith(q.text)
      if (onCursor || (!resumed && !answered)) {
        questionSeen = true
        this.noteQuestion(text, false, t)
        return this.set('waiting', pattern.label, 'output')
      }
      break
    }

    if (!questionSeen && this.question !== null) markPresence(this.question.presence, false, t)
    const questionMissing = !questionSeen && this.question !== null && !this.question.presence.shown

    // At its usage limit an agent still draws, and its box is there again. Of Aider and the like nobody can tell whether
    // it tries again, so there any output counts as work until it rests (see set).
    if (this.status.state === 'waiting' && (this.status.source === 'output' || this.hooked)) {
      if (questionMissing && this.questionStands(t)) return null
      // The question left the screen or was answered. Or nobody here knows the next one, but the agent says that it asks.
      const left = this.questionLeft(inputBoxOpen(this.agent, bottom.split('\n')))
      if (left) return left
    }

    const authority = this.hookAuthority(t)
    if (!authority) {
      const working = matchWorkingSign(bottom)
      if (working && t - this.turnEndedAt < LAST_PAINT_MS) return null
      if (working) return this.set('working', working.label, 'output')
    }

    if (looksLikeShellPrompt(this.agent, lastLine)) return this.set('idle', 'shell prompt', 'output')
    if (!authority && looksLikeAgentPrompt(this.agent, lastLine)) {
      return this.set('idle', this.status.state === 'starting' ? 'at its prompt' : 'back at its prompt', 'output')
    }
    // The rich input boxes of Gemini, Qwen and the others in input-box.ts are no bare prompt. They also stand there
    // while the agent works, and right after a prompt was sent, so alone they say nothing: see tick.
    this.boxOpen = !authority && inputBoxOpen(this.agent, bottom.split('\n')) && !workSign
    return this.goesByWord(t)
  }

  /**
   * The agent said in its output what it is doing. That changes nothing by itself: a printed file can hold the same bytes, and
   * from here they look no different. So it only counts together with the screen.
   */
  onWord(word: Word): void {
    if (word !== this.word || this.wordIsOld) this.wordAt = this.now()
    this.word = word
    this.wordIsOld = false
    if (word === 'works') this.hasWorked = true
  }

  /** It has said since the last Enter that it rests, and no helper agent goes on. */
  private rests(): boolean {
    return this.word === 'rests' && !this.wordIsOld && !presenceCounts(this.helperPresence, HELPER_GONE_MS, this.now())
  }

  /**
   * It says for a moment now that it rests or asks, and the screen shows no work and no question that Regatta knows.
   * Without the word, the end of a turn takes a longer silence, and an unknown question would pass for one.
   */
  private goesByWord(t: number): SessionStatus | null {
    if (!this.restful || this.echo || (this.word !== 'rests' && this.word !== 'asks')) return null
    if (this.word === 'rests' && presenceCounts(this.helperPresence, HELPER_GONE_MS, t)) return null
    // No work was seen since the last Enter, so that may still be to come.
    if (t - this.wordAt < (this.wordIsOld ? (SAME_WORD_MS[this.agent] ?? Infinity) : this.awaitsWork ? TURN_OVER_MS : WORD_STANDS_MS)) return null
    const s = this.status.state
    if (this.word === 'asks') return (s === 'working' || s === 'starting') && !this.boxOpen ? this.set('waiting', 'waits for your answer', 'output') : null
    // The Enter may have opened a menu.
    if (this.wordIsOld && !this.boxOpen) return s === 'working' ? this.set('quiet', 'shows no work', 'output') : null
    // Before its first work, a question that nobody here knows can stand in front of its input box.
    const ready = s === 'working' || ((s === 'quiet' || s === 'starting') && (this.boxOpen || this.hasWorked))
    return ready ? this.set('idle', 'says it is ready', 'output') : null
  }

  /** The user typed into the pane, or it got another size (no data). Enter counts as a submit. */
  onInput(data: string, submit = /[\r\n]/.test(data)): SessionStatus | null {
    if (this.isFinal()) return null
    if (canAnswer(data, this.agent) && this.question !== null) this.question.touched = true
    if (!isTerminalReport(data)) this.boxOpen = this.restful = false // until the screen is read again
    if (!submit) {
      this.touchedAt = this.now()
      return null
    }
    this.touchedAt = -Infinity
    this.lastSubmitAt = this.now()
    this.turnEndedAt = -Infinity
    this.awaitsWork = true
    this.limit = null
    this.wordIsOld = true
    this.wordAt = this.now()
    const s = this.status.state
    if (s === 'waiting') {
      if (this.question) this.question.answered = true
      return this.set('working', 'answered', 'input')
    }
    if (this.agent === 'shell') return null
    if (s === 'idle' || s === 'quiet' || s === 'starting' || this.echo) return this.set('working', 'prompt sent', 'input')
    return null
  }

  /**
   * An agent reported an event. `event` is a Claude Code hook name, or "notify" for Codex.
   * `payload` is the JSON the agent sent.
   */
  onHook(event: string, payload: unknown): SessionStatus | null {
    if (this.isFinal()) return null
    this.lastHookAt = this.now()
    // A hook of a helper or a parallel tool ends no dialog that still stands untouched on the screen.
    const question = this.question
    const toolEvent = event === 'PreToolUse' || event === 'PostToolUse' || event === 'SubagentStop'
    if (toolEvent && this.status.state === 'waiting' && question?.dialog && presenceCounts(question.presence, QUESTION_GONE_MS, this.now()) && !question.touched) return null
    if (event !== 'Notification' && event !== 'StopFailure') this.question = null
    if (event !== 'StopFailure' && event !== 'Notification') this.limit = null // it goes on, or its turn ended well
    const p = typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>) : {}
    const message = String(p['message'] ?? '')
    const type = String(p['type'] ?? '')
    switch (event) {
      case 'SessionStart':
        return this.set('idle', 'ready for a prompt', 'hook')
      case 'UserPromptSubmit':
      case 'PreToolUse':
      case 'PostToolUse':
      case 'SubagentStop':
      case 'PreCompact':
        return this.set('working', 'working', 'hook')
      case 'Notification': {
        switch (p['notification_type']) {
          case 'idle_prompt':
            return this.set('idle', 'ready for a prompt', 'hook')
          case 'permission_prompt':
          case 'elicitation_dialog':
          case 'elicitation_url_dialog':
          case 'agent_needs_input':
          case 'quota_auto_resume_stale':
          case 'quota_auto_resume_disabled':
            // The screen has said so already.
            if (this.hooked && this.question?.dialog && this.question.presence.shown) return null
            return this.set('waiting', message || 'needs you', 'hook')
          case 'auth_success':
          case 'auth_storage_failure':
          case 'agent_completed':
          case 'elicitation_complete':
          case 'elicitation_response':
          case 'quota_auto_resume_fired':
          case 'plugin_notification':
            return null
          default:
            // Older hooks and new notification types still need a message-based fallback.
            if (/waiting for your input/i.test(message)) return this.set('idle', 'ready for a prompt', 'hook')
            return this.set('waiting', message || 'needs you', 'hook')
        }
      }
      case 'Stop':
        if (helpersGoOn(event, payload)) return this.set('working', 'answered, its helpers go on', 'hook')
        return this.set('idle', 'turn finished', 'hook')
      case 'Interrupt':
        return this.set('idle', 'interrupted', 'hook')
      case 'StopFailure': {
        this.hooked = false
        // It does not go on by itself. At its usage limit the screen has said so already, with the time it ends.
        if (this.status.state === 'waiting') return null
        const said = String(p['last_assistant_message'] ?? '').trim().split('\n')[0]!.slice(0, 200)
        return this.set('waiting', said || 'stopped by an error', 'hook')
      }
      case 'SessionEnd':
        return this.set('idle', 'session ended', 'hook')
      case 'notify':
        if (/approval|permission/i.test(type)) return this.set('waiting', 'needs approval', 'hook')
        // What it prints from now on is no answer to the prompt before.
        this.turnEndedAt = this.now()
        this.lastSubmitAt = 0
        return this.set('idle', 'turn finished', 'hook')
      default:
        return null
    }
  }

  /** Claude Code ended a turn, but a prompt was sent meanwhile. It most likely goes on with that at once. */
  onNextPrompt(): SessionStatus | null {
    if (this.isFinal()) return null
    this.lastHookAt = this.now()
    const status = this.set('working', 'goes on with the next prompt', 'output')
    this.mayGoOn = true
    return status
  }

  onExit(code: number | null): SessionStatus {
    if (code === 0) this.set('done', 'exited with code 0', 'process')
    else this.set('failed', code === null ? 'process was stopped' : `exited with code ${code}`, 'process')
    return this.status
  }

  /**
   * The agent hit its usage limit, so it is waiting for the reset, not for an answer.
   * `text` is empty, or a reset label such as "resets 6:30 PM" formatted by the caller.
   * Some try again by themselves first and say so below the message. They are at work until they give up.
   */
  onLimit(text: string): SessionStatus | null {
    if (this.isFinal()) return null
    const label = text.trim()
    const known = this.limit !== null && this.status.state === 'working'
    this.limit = label ? `hit its usage limit (${label})` : 'hit its usage limit'
    const retriesVisibly = this.busy && this.limitHolds
    return retriesVisibly || known ? null : this.set('waiting', this.limit, 'output')
  }

  /** The message about the limit is no longer on the screen, one way or the other. */
  private limitLeft(): SessionStatus | null {
    const held = this.limitWaiting
    this.limit = null
    this.limitWaiting = false
    if (!held) return null
    if (this.busy) return this.set('working', 'shows work', 'output')
    if (this.bare) return this.set('idle', 'back at its prompt', 'output')
    if (this.boxOpen) return this.set('idle', 'at its input box', 'output')
    return this.set('quiet', 'shows no work', 'output')
  }

  onLimitGone(): SessionStatus | null {
    return this.limitLeft()
  }

  onLimitDismiss(): SessionStatus | null {
    return this.limitLeft()
  }

  /** Call about once a second for transitions that come from time passing. */
  tick(): SessionStatus | null {
    if (this.isFinal()) return null
    const t = this.now()
    const s = this.status.state
    const questionMissing = this.question !== null && !this.question.presence.shown
    if (s === 'waiting' && (this.status.source === 'output' || this.hooked) && questionMissing && !this.questionStands(t)) {
      const left = this.questionLeft(this.boxOpen)
      if (left) return left
    }
    if (this.status.source === 'hook' && this.hookAuthority(t)) return null
    const said = this.goesByWord(t)
    if (said) return said
    if (s !== 'working' && s !== 'starting' && !(s === 'quiet' && this.boxOpen)) return null
    if (s === 'working' && this.turnLooksOver(t)) {
      return this.boxOpen || this.mayGoOn || this.rests() ? this.set('idle', 'at its input box', 'timer') : this.set('quiet', 'shows no work', 'timer')
    }
    // Its answer stands still, but it says that it works, its sign of work stands there, and it is not frozen.
    if (s === 'working' && this.word === 'works' && this.busy && t - this.lastBytesAt < TURN_OVER_MS) return null
    const silentFor = t - Math.max(this.lastOutputAt, this.status.since)
    if (s === 'quiet' ? t - this.lastOutputAt >= this.quietAfterMs : silentFor >= this.quietAfterMs) {
      // Silent for so long, its input box empty and no sign of work on the screen: it is ready for a prompt.
      if (this.boxOpen) return this.set('idle', 'at its input box', 'timer')
      return this.set('quiet', `no output for ${Math.round(silentFor / 1000)} s`, 'timer')
    }
    return null
  }

  /** Its sign of work is gone and it sends nothing any more. What the user changes from now on is not its work. */
  private turnLooksOver(t: number): boolean {
    if (!this.mayGoOn && (!SHOWS_WORK.has(this.agent) || this.awaitsWork)) return false
    if (presenceCounts(this.helperPresence, HELPER_GONE_MS, t)) return false
    return this.restful && t - this.lastBytesAt >= Math.min(TURN_OVER_MS, this.quietAfterMs)
  }

  /** Agents with hooks are trusted over screen guesses once they have spoken. */
  private hookAuthority(t: number): boolean {
    return this.signals !== 'output' && this.lastHookAt > 0 && t - this.lastHookAt < this.hookAuthorityMs && this.signals === 'hooks'
  }

  private isFinal(): boolean {
    return FINAL.includes(this.status.state)
  }

  private set(state: SessionState, reason: string, source: SessionStatus['source']): SessionStatus | null {
    this.echo = false
    this.hooked = false
    this.mayGoOn = false
    // It rests, but below the message that its usage limit is reached.
    if (this.limit !== null && this.limitHolds && (state === 'idle' || state === 'quiet')) return this.set('waiting', this.limit, 'output')
    if (this.status.state === state && this.status.reason === reason) return null
    const since = this.status.state === state ? this.status.since : this.now()
    this.status = { state, since, reason, source }
    this.limitWaiting = state === 'waiting' && this.limit !== null && reason === this.limit
    return this.status
  }
}
