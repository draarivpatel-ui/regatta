// StatusTracker: one per session. Pure logic, no Electron, so it is fully unit tested.
//
// Inputs:
//   onOutput  raw pty chunks (only used as an activity signal)
//   onScreen  the text currently visible on the session's screen (from a headless terminal)
//   onInput   what the user typed
//   onHook    events the agent reports itself (Claude Code hooks, Codex notify)
//   onExit    process exit
//   tick      time passing
//
// Silence never counts as finished. A silent agent is "quiet" until something says otherwise.

import { isCustomAgentKind } from '../../shared/agents'
import type { AgentKind, SessionState, SessionStatus, SignalSource } from '../../shared/types'
import { isTerminalReport } from '../typed-text'
import { hasVisibleText } from './ansi'
import { openDialog } from './dialogs'
import { inputBoxOpen } from './input-box'
import { looksLikeAgentPrompt, looksLikeShellPrompt, matchWaiting, matchWorking, showsWork } from './patterns'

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
/** On a busy computer that paint can come later. Codex counts the seconds of each turn from 0, so the old sign does not count less. */
const LATE_PAINT_MS = 5000
const CODEX_SECONDS = /^• Working \((?:(\d+)h )?(?:(\d+)m )?(\d+)s • esc to interrupt\)/mu

// These agents normally keep drawing throughout a tool or retry. Allow a pause between paints.
// Qwen can leave a helper running after the main answer, so it keeps the normal wait.
const TURN_OVER_MS = 1500
const TURN_SIGN: Partial<Record<AgentKind, RegExp>> = {
  gemini: /^[ \t]*[\u2801-\u28ff✻].*esc to cancel/mu,
  codex: CODEX_SECONDS,
  opencode: /^[ \t]*(?:[^\sA-Za-z]{1,12} +)?esc (?:again to )?interrupt\b/mu,
  grok: /^[ \t]*[\u2801-\u28ff].*\[stop\]/mu
}

/**
 * The prompt after a turn. Grok and OpenCode can show a box during a question, so require the footer too.
 * Both paint blanks up to the edge of the pane.
 */
function returnedPrompt(agent: AgentKind, bottom: string): boolean {
  const rows = bottom.split('\n')
  const footer = rows.at(-1)?.trim() ?? ''
  switch (agent) {
    case 'gemini':
      return inputBoxOpen(agent, rows)
    case 'codex':
      // A helper can outlive a normal answer, and Escape. Only take the unreported end after Escape of a chat without one:
      // with a helper the status line names the chat.
      return !/\bMain \[default\]/u.test(bottom) && /^■ Conversation interrupted\b.*\n[›»] Ask Codex/mu.test(bottom) && inputBoxOpen(agent, rows)
    case 'opencode':
      return (
        rows.at(-4)?.trim() === '┃' &&
        /^ *┃ +\S.* · .+/u.test(rows.at(-3) ?? '') &&
        /^ *╹▀{10,} *$/u.test(rows.at(-2) ?? '') &&
        // The folder, as ~ inside the home folder. "↓ 1 shell" counts what still runs in the background.
        /^[~/][^↓]*ctrl\+p commands$/u.test(footer)
      )
    case 'grok': {
      const input = rows.at(-3)?.trim() ?? ''
      if (!/^ *Worked for \d/u.test(rows.at(-5) ?? '')) return false
      if (!/^ *╭─+╮ *$/u.test(rows.at(-4) ?? '') || !/^ *╰─+.*╯ *$/u.test(rows.at(-2) ?? '')) return false
      // Grok can suggest the next prompt. Otherwise any text in the box could be a draft.
      if (footer.startsWith('Tab/→:accept suggestion')) return /^│ ❯.*│$/u.test(input)
      return footer.startsWith('Enter:send') && /^│ ❯ *│$/u.test(input)
    }
    default:
      return false
  }
}

/** For how long Codex says that it works, or null. */
function codexSeconds(screen: string): number | null {
  const m = CODEX_SECONDS.exec(screen)
  return m && Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3])
}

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
  /** The seconds of work Codex last showed before that. */
  private workedFor = 0
  /** Enter went in while Codex was already working, so its end can start that prompt by itself. */
  private queuedSubmit = false
  /** When the last input without Enter came, or another size. */
  private touchedAt = -Infinity
  /** It is "working", but all it did since then was to answer keys. */
  private echo = false
  /** The screen ended with a prompt and nothing behind it. */
  private bare = false
  /** The screen, as last read, ends with the agent's empty input box and shows no sign of work. */
  private boxOpen = false
  /** Only an unqueued submit followed by its own work indicator can shorten the wait. */
  private turnWork: 'sent' | 'seen' | null = null
  private returnedAt = Infinity
  /** Text of the question currently shown, and of the last question the user answered. */
  private liveQuestion: string | null = null
  private answeredQuestion: string | null = null
  /** The same for a dialog that is known row by row (dialogs.ts). */
  private liveDialog: string | null = null
  private answeredDialog: string | null = null
  private readonly now: () => number
  private readonly quietAfterMs: number
  private readonly submitWindowMs: number
  private readonly hookAuthorityMs: number
  private readonly screenGuesses: boolean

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
    return this.liveDialog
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

  /** Raw output arrived. Only counts as activity. */
  onOutput(chunk: string): SessionStatus | null {
    this.returnedAt = Infinity // even a cursor move invalidates the last screen
    // For a program Regatta does not know, the bell alone is a sign of life too.
    const rang = !this.screenGuesses && chunk.includes('\x07')
    if (this.isFinal() || (!hasVisibleText(chunk) && !rang)) return null
    const t = this.now()
    this.lastOutputAt = t
    if (this.hookAuthority(t)) return null
    const submittedRecently = this.lastSubmitAt > 0 && t - this.lastSubmitAt <= this.submitWindowMs
    const s = this.status.state
    const answers = this.agent !== 'shell' && t >= this.touchedAt && t - this.touchedAt <= ECHO_MS
    if (s === 'working' && this.echo && !answers) {
      this.echo = false
      return this.status
    }
    if (answers && (s === 'quiet' || ((s === 'starting' || s === 'idle') && submittedRecently))) {
      this.set('working', 'printing output', 'output')
      this.echo = true
      return this.status
    }
    if (s === 'quiet') return this.set('working', 'printing output', 'output')
    if ((s === 'starting' || s === 'idle') && submittedRecently && this.agent !== 'shell') {
      return this.set('working', 'printing output', 'output')
    }
    if (s === 'idle' && submittedRecently && this.agent === 'shell') {
      return this.set('working', 'running a command', 'output')
    }
    return null
  }

  /**
   * The text now visible on screen, one entry per row, and the row the cursor is on (-1 if unknown).
   * Called after output settles.
   */
  onScreen(screen: string, cursorRow = -1): SessionStatus | null {
    if (this.isFinal()) return null
    this.returnedAt = Infinity
    const filled = screen
      .split('\n')
      .map((text, row) => ({ text, row }))
      .filter((r) => r.text.trim().length > 0)
    const recent = filled.slice(-8)
    const bottom = recent.map((r) => r.text).join('\n')
    const lastLine = filled[filled.length - 1]?.text ?? ''
    this.bare = looksLikeShellPrompt(this.agent, lastLine) || looksLikeAgentPrompt(this.agent, lastLine)
    this.boxOpen = false
    if (!this.screenGuesses) {
      // A program Regatta does not know may use the same words and prompts for something else entirely.
      // Output activity, the bell, time and the process exit are all its status may use.
      this.bare = false
      return null
    }

    // A dialog can stay on screen for a moment after the answer. Once it is gone, the same words are a new question.
    const dialog = openDialog(
      this.agent,
      (this.agent === 'qwen' || this.agent === 'grok' ? filled.slice(-13) : recent).map((r) => r.text)
    )
    this.liveDialog = dialog?.text ?? null
    if (!dialog) this.answeredDialog = null
    else if (dialog.text !== this.answeredDialog) return this.set('waiting', dialog.label, 'output')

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
      const answered = this.answeredQuestion !== null && line.text.trim().startsWith(this.answeredQuestion)
      if (onCursor || (!resumed && !answered)) {
        this.liveQuestion = line.text.trim()
        return this.set('waiting', pattern.label, 'output')
      }
      break
    }

    if (this.status.state === 'waiting' && this.status.source === 'output') {
      // The question left the screen or was answered.
      return this.set('working', 'answered', 'output')
    }

    const t = this.now()
    const authority = this.hookAuthority(t)
    if (!authority) {
      if (this.turnWork && !dialog) {
        if (TURN_SIGN[this.agent]?.test(screen)) this.turnWork = 'seen'
        else if (this.turnWork === 'seen' && !showsWork(screen) && returnedPrompt(this.agent, bottom)) this.returnedAt = t
      }
      const working = matchWorking(bottom)
      const seconds = working && codexSeconds(bottom)
      const sinceEnd = t - this.turnEndedAt
      if (working && sinceEnd < LAST_PAINT_MS) return null
      if (seconds !== null && seconds >= this.workedFor && sinceEnd < LATE_PAINT_MS && !this.queuedSubmit) return null
      if (seconds !== null) this.workedFor = seconds
      if (working) {
        if (Number.isFinite(this.turnEndedAt)) this.queuedSubmit = false
        return this.set('working', working.label, 'output')
      }
    }

    if (looksLikeShellPrompt(this.agent, lastLine)) return this.set('idle', 'shell prompt', 'output')
    if (!authority && looksLikeAgentPrompt(this.agent, lastLine)) {
      return this.set('idle', this.status.state === 'starting' ? 'at its prompt' : 'back at its prompt', 'output')
    }
    // The rich input boxes of Gemini, Qwen and the others in input-box.ts are no bare prompt. They also stand there
    // while the agent works, and right after a prompt was sent, so alone they say nothing: see tick.
    this.boxOpen = !authority && inputBoxOpen(this.agent, bottom.split('\n')) && matchWorking(screen) === null
    return null
  }

  /** The user typed into the pane, or it got another size (no data). Enter counts as a submit. */
  onInput(data: string, submit = /[\r\n]/.test(data)): SessionStatus | null {
    if (this.isFinal()) return null
    this.boxOpen = false // until the screen is read again
    if (this.turnWork && !isTerminalReport(data)) this.returnedAt = Infinity
    if (!data && this.turnWork) this.turnWork = 'sent' // a resize can hide the work row
    // A key or a click can move Gemini's focus into a command that still runs. It then hides its work row, and the command may be silent.
    // In OpenCode and Grok it can show another chat, which is at rest. Codex keeps its sign: there the end comes from Escape.
    if (this.agent !== 'codex' && data && (!isTerminalReport(data) || data.includes('\x1b[<0;'))) this.turnWork = null
    if (!submit) {
      this.touchedAt = this.now()
      return null
    }
    this.touchedAt = -Infinity
    this.lastSubmitAt = this.now()
    this.turnEndedAt = -Infinity
    const s = this.status.state
    this.turnWork = TURN_SIGN[this.agent] && (s !== 'working' || this.echo) ? 'sent' : null
    if (this.agent === 'codex') this.queuedSubmit = s === 'working' && !this.echo
    if (s === 'waiting') {
      if (this.liveDialog !== null) this.answeredDialog = this.liveDialog
      else this.answeredQuestion = this.liveQuestion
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

  onExit(code: number | null): SessionStatus {
    if (code === 0) this.set('done', 'exited with code 0', 'process')
    else this.set('failed', code === null ? 'process was stopped' : `exited with code ${code}`, 'process')
    return this.status
  }

  /**
   * The agent hit its usage limit, so it is waiting for the reset, not for an answer.
   * `text` is empty, or a reset label such as "resets 6:30 PM" formatted by the caller.
   */
  onLimit(text: string): SessionStatus | null {
    if (this.isFinal()) return null
    const label = text.trim()
    const reason = label ? `hit its usage limit (${label})` : 'hit its usage limit'
    return this.set('waiting', reason, 'output')
  }

  /** Call about once a second for transitions that come from time passing. */
  tick(): SessionStatus | null {
    if (this.isFinal()) return null
    const t = this.now()
    const s = this.status.state
    if (s !== 'working' && s !== 'starting' && !(s === 'quiet' && this.boxOpen)) return null
    if (this.status.source === 'hook' && this.hookAuthority(t)) return null
    if (s === 'working' && t - this.returnedAt >= TURN_OVER_MS) {
      // Only Gemini and Codex have an input box that proves readiness (input-box.ts).
      return this.agent === 'gemini' || this.agent === 'codex'
        ? this.set('idle', 'at its input box', 'timer')
        : this.set('quiet', 'shows no work', 'timer')
    }
    const silentFor = t - Math.max(this.lastOutputAt, this.status.since)
    if (s === 'quiet' ? t - this.lastOutputAt >= this.quietAfterMs : silentFor >= this.quietAfterMs) {
      // Silent for so long, its input box empty and no sign of work on the screen: it is ready for a prompt.
      if (this.boxOpen) return this.set('idle', 'at its input box', 'timer')
      return this.set('quiet', `no output for ${Math.round(silentFor / 1000)} s`, 'timer')
    }
    return null
  }

  /** Agents with hooks are trusted over screen guesses once they have spoken. */
  private hookAuthority(t: number): boolean {
    return this.signals !== 'output' && this.lastHookAt > 0 && t - this.lastHookAt < this.hookAuthorityMs && this.signals === 'hooks'
  }

  private isFinal(): boolean {
    return FINAL.includes(this.status.state)
  }

  private set(state: SessionState, reason: string, source: SessionStatus['source']): SessionStatus | null {
    if (state !== 'working') {
      this.turnWork = null
      this.returnedAt = Infinity
    }
    this.echo = false
    if (this.status.state === state && this.status.reason === reason) return null
    const since = this.status.state === state ? this.status.since : this.now()
    this.status = { state, since, reason, source }
    return this.status
  }
}
