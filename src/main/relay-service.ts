// Relay actions on live sessions: resume at reset, or continue now in another agent.

import { execFile } from 'node:child_process'
import { agentDefinition, isCustomAgentKind } from '../shared/agents'
import type { AgentKind, LimitInfo, SessionInfo } from '../shared/types'
import type { SessionManager } from './sessions'
import { withoutRepoRouting } from './env'
import { buildBrief } from './relay'
import { enterDelay } from './typed-text'
import { inputBoxOpen, knowsInputBox } from './status/input-box'

/** How long after the reset time the agent is told to carry on. */
const RESUME_DELAY_MS = 30_000

/** The longest a timer can wait: anything longer fires after one millisecond. */
const MAX_TIMER_MS = 2 ** 31 - 1

/** Git never needs longer than this to describe the work so far. */
const GIT_TIMEOUT_MS = 5_000

/** How long a fresh pane gets to show its input box before the person is asked to send the brief. */
const READY_TIMEOUT_MS = 30_000
/** The input box must stay on the screen this long. A question can still come up right after the first drawing. */
const SETTLE_MS = 1_000

export interface RelayDeps {
  sessions: SessionManager
  emitLimit: (id: string, limit: LimitInfo | null) => void
  /** Longest a new pane gets to show its input box before the person is asked to send the brief (default 30 s). */
  readyCeilingMs?: number
}

type PlanState = 'waiting' | 'typing' | 'done' | 'cancelled'

/** The one automatic continue a session can have planned at a time. */
interface ContinuePlan {
  state: PlanState
  limitText: string
  resetsAt: number
  timer: NodeJS.Timeout | null
  enterTimer: NodeJS.Timeout | null
  /** The timer fired and the automatic continue was accepted. That is the one this limit gets. */
  consumed: boolean
}

/** A handover brief on its way into a new pane. */
interface Handover {
  /** The pane that hit its limit. It keeps its card until the brief was sent. */
  fromId: string
  brief: string
  /**
   * Waiting for the input box, left to the person (the note has the button), given to the pane, standing in
   * its input with Enter still to come, or standing there with Enter left to the person.
   */
  phase: 'watching' | 'offered' | 'sending' | 'typed' | 'placed'
}

function sameLimit(plan: ContinuePlan, limit: LimitInfo): boolean {
  return plan.limitText === limit.text && plan.resetsAt === limit.resetsAt
}

/** Was the brief part of what the person sent? Line ends differ between a copy and a paste, so blanks do not count. */
function sentBrief(text: string, brief: string): boolean {
  const flat = (t: string): string => t.replace(/\s+/g, '')
  // The session keeps the first 16 KB of a prompt.
  return flat(text).includes(flat(brief).slice(0, 8000))
}

/** The agent's process is gone, so nothing can be typed into its pane. */
const ended = ({ status }: SessionInfo): boolean => status.state === 'done' || status.state === 'failed'

export class RelayService {
  private readonly plans = new Map<string, ContinuePlan>()
  /** By the new pane's id. A write belongs to one entry, so it is cancelled once the entry is another one or gone. */
  private readonly handovers = new Map<string, Handover>()

  constructor(private readonly deps: RelayDeps) {
    // Typing in the pane cancels a resume the user was waiting for, and a brief still on its way.
    this.deps.sessions.onUserInput = (id) => {
      this.cancelPlan(id)
      this.interruptHandover(id)
    }
    this.deps.sessions.onUserSubmit = (id, text, edited) => this.personSubmitted(id, text, edited)
    // A pane whose process ended can never finish its handover: say what happened instead of waiting forever.
    this.deps.sessions.onSessionExit = (id) => this.handoverEnded(id)
    this.deps.sessions.onSessionRemoved = (id) => {
      this.cancelPlan(id)
      this.plans.delete(id)
      this.handovers.delete(id)
    }
  }

  /** Waits for the reset, then types "continue" into the pane and presses Enter. */
  resumeLater(sessionId: string): void {
    const info = this.deps.sessions.get(sessionId)
    const limit = info?.limit
    if (!info || !limit || limit.resetsAt === null) {
      throw new Error('This agent did not say when its limit resets, so there is no time to wait for')
    }
    const existing = this.plans.get(sessionId)
    if (existing && sameLimit(existing, limit)) {
      // A limit that already had its automatic continue never gets a second one.
      if (existing.consumed) return
      if (existing.state === 'waiting') {
        if (!limit.resumeScheduled) this.setLimit(sessionId, { ...limit, resumeScheduled: true })
        return
      }
    }
    if (existing && (existing.state === 'waiting' || existing.state === 'typing')) this.cancelPlan(sessionId)
    const plan: ContinuePlan = {
      state: 'waiting',
      limitText: limit.text,
      resetsAt: limit.resetsAt,
      timer: null,
      enterTimer: null,
      consumed: false
    }
    this.plans.set(sessionId, plan)
    this.setLimit(sessionId, { ...limit, resumeScheduled: true })
    this.arm(sessionId, plan, limit.resetsAt + RESUME_DELAY_MS)
  }

  /** Waits until `at`. A time more than about 24 days away is waited for in steps. */
  private arm(sessionId: string, plan: ContinuePlan, at: number): void {
    this.clearTimer(plan)
    const wait = Math.max(0, at - Date.now())
    const timer = setTimeout(() => {
      if (plan.timer === timer) plan.timer = null
      if (plan.state !== 'waiting') return
      if (Date.now() < at) this.arm(sessionId, plan, at)
      else this.resume(sessionId, plan)
    }, Math.min(wait, MAX_TIMER_MS))
    plan.timer = timer
  }

  /** Stops a scheduled resume, or drops the card when nothing was scheduled. */
  cancel(sessionId: string): void {
    const limit = this.deps.sessions.get(sessionId)?.limit
    const wasScheduled = limit?.resumeScheduled === true
    this.endPlan(sessionId)
    if (wasScheduled && limit) this.setLimit(sessionId, { ...limit, resumeScheduled: false })
    else if (limit) this.deps.sessions.dismissLimit(sessionId)
  }

  /** Ends the session's plan, if it has not finished, and stops both of its timers. */
  private endPlan(sessionId: string): void {
    const plan = this.plans.get(sessionId)
    if (!plan || plan.state === 'done' || plan.state === 'cancelled') return
    plan.state = 'cancelled'
    this.clearTimer(plan)
    if (plan.enterTimer) {
      clearTimeout(plan.enterTimer)
      plan.enterTimer = null
    }
  }

  /**
   * Ends the session's plan, if it has not finished. The card itself stays when it is still there:
   * typing, a failed handoff or a cancelled wait is not a reason to hide the limit.
   */
  private cancelPlan(sessionId: string): void {
    this.endPlan(sessionId)
    const limit = this.deps.sessions.get(sessionId)?.limit
    if (limit?.resumeScheduled) this.setLimit(sessionId, { ...limit, resumeScheduled: false })
  }

  /**
   * Opens a new pane with another agent in the same folder and hands it a brief built from records.
   * The old pane keeps its limit until the brief was sent.
   */
  async continueIn(sessionId: string, agent: AgentKind): Promise<SessionInfo> {
    if (agent === 'shell') throw new Error('Pick an agent, not the Terminal')
    if (isCustomAgentKind(agent)) throw new Error('Custom agents cannot take over a limit yet.')
    const from = this.deps.sessions.get(sessionId)
    if (!from) throw new Error(`No session ${sessionId}`)
    // The handoff has started: nothing the old plan had waiting may write into this pane after now.
    this.cancelPlan(sessionId)
    const [gitStatus, diffStat] = await Promise.all([this.git(['status', '--short'], from.cwd), this.git(['diff', '--stat'], from.cwd)])
    const brief = buildBrief({
      agentName: agentDefinition(from.agent).name,
      lastPrompt: this.deps.sessions.lastPrompt(sessionId),
      gitStatus,
      diffStat,
      screenTail: this.deps.sessions.screenText(sessionId)
    })
    const { cols, rows } = this.deps.sessions.size(sessionId)
    const created = await this.deps.sessions.create({ agent, cols, rows, cwd: from.cwd }, from.project ?? from.cwd)
    this.watchInput(created.id, { fromId: sessionId, brief, phase: 'watching' })
    return created
  }

  /**
   * The reset time came: tell the agent to carry on. Not when the card no longer says it is scheduled:
   * the message left the screen, or the work went to another agent.
   */
  private resume(sessionId: string, plan: ContinuePlan): void {
    const limit = this.deps.sessions.get(sessionId)?.limit
    if (!limit?.resumeScheduled || !sameLimit(plan, limit)) {
      this.cancelPlan(sessionId)
      return
    }
    plan.state = 'typing'
    plan.consumed = true
    this.writePlanned(sessionId, plan, 'continue')
    // The automatic answer was made, so the card is done even when the person stops the delayed Enter.
    this.deps.sessions.dismissLimit(sessionId)
    const enterTimer = setTimeout(() => {
      if (plan.enterTimer === enterTimer) plan.enterTimer = null
      if (plan.state !== 'typing') return
      this.writePlanned(sessionId, plan, '\r', true)
    }, enterDelay('continue'))
    plan.enterTimer = enterTimer
  }

  /** Writes one piece of the plan, never after the plan was cancelled or replaced. */
  private writePlanned(sessionId: string, plan: ContinuePlan, text: string, enter = false): void {
    this.deps.sessions.write(sessionId, text, false, {
      cancelled: () => this.plans.get(sessionId) !== plan || plan.state === 'cancelled',
      delivered: enter
        ? () => {
            if (this.plans.get(sessionId) === plan && plan.state === 'typing') plan.state = 'done'
          }
        : undefined
    })
  }

  /**
   * Sends the brief once the agent's normal input box has stood on the screen for a moment. Nothing else may
   * get it: typed into a question or a sign-in, it would answer that. So after a question, without a box in
   * time, or with an agent whose box nobody knows, sending is left to the person.
   */
  private watchInput(id: string, handover: Handover): void {
    this.handovers.set(id, handover)
    const ceiling = this.deps.readyCeilingMs ?? READY_TIMEOUT_MS
    const startedAt = Date.now()
    let openSince: number | null = null
    const check = (): void => {
      const info = this.deps.sessions.get(id)
      if (!info || this.handovers.get(id) !== handover) return
      const { agent, status } = info
      const { name } = agentDefinition(agent)
      const now = Date.now()
      openSince = this.deps.sessions.pasteReady(id) && this.boxOpen(info) ? (openSince ?? now) : null
      if (ended(info)) this.offerBrief(id, handover, `${name} ended before it got the handover brief.`)
      else if (!knowsInputBox(agent)) this.offerBrief(id, handover, `Regatta cannot tell when ${name} is ready, so the handover brief was not sent.`)
      else if (status.state === 'waiting') this.offerBrief(id, handover, `${name} asked something first, so the handover brief was not sent.`)
      else if (openSince !== null && now - openSince >= SETTLE_MS) this.sendHandover(id, handover)
      else if (openSince === null && now - startedAt >= ceiling) {
        this.offerBrief(id, handover, `${name} did not show its input box within ${Math.round(ceiling / 1000)} seconds, so the handover brief was not sent.`)
      } else setTimeout(check, 100)
    }
    check()
  }

  /** Is the empty input box of the pane's agent on the screen right now? */
  private boxOpen({ id, agent }: SessionInfo): boolean {
    return inputBoxOpen(agent, this.deps.sessions.screenText(id).split('\n'))
  }

  /** Leaves the brief to the person: a note in the pane with the text and a button that sends it. */
  private offerBrief(id: string, { fromId, brief }: Handover, text: string): void {
    this.handovers.set(id, { fromId, brief, phase: 'offered' })
    // A dead pane takes no input, so its note offers no button that could only refuse.
    const info = this.deps.sessions.get(id)
    this.deps.sessions.notify(id, { text, brief, send: !info || !ended(info) })
  }

  /**
   * The pane's process ended while a handover was on. A brief the person sent by hand ended it before, so
   * this one was not sent in any phase: the note says what happened and keeps the brief to copy, without a button
   * that could send it twice. The old pane keeps its card, so the handover can be started again from there.
   */
  private handoverEnded(id: string): void {
    const handover = this.handovers.get(id)
    if (!handover) return
    this.handovers.delete(id)
    const info = this.deps.sessions.get(id)
    const name = info ? agentDefinition(info.agent).name : 'The agent'
    const again = 'Copy the brief and paste it into a restarted pane, or hand over again from the old pane.'
    const text =
      handover.phase === 'typed' || handover.phase === 'placed'
        ? `${name} ended after the handover brief went in but before Enter was pressed, so it was not sent. ${again}`
        : handover.phase === 'sending'
          ? `${name} ended before the handover brief went in, so nothing was sent. ${again}`
          : `${name} ended. Regatta had not sent it the handover brief. ${again}`
    this.deps.sessions.notify(id, { text, brief: handover.brief })
  }

  /**
   * The person sent something in the pane while the brief was theirs to send. When it was the brief, the
   * handover is done: no note may say it was not sent, and no button may send it again. The old pane keeps
   * its card, because what stood in the input is only known from the keys. After keys that change the line,
   * such as Ctrl-U, it is not known at all, and the note asks the person to check.
   */
  private personSubmitted(id: string, text: string, edited: boolean): void {
    const handover = this.handovers.get(id)
    if (handover?.phase !== 'offered' && handover?.phase !== 'placed') return
    const { sessions } = this.deps
    // Enter on a question answers the question, whatever stands in the input.
    const sent = sessions.get(id)?.status.state !== 'waiting' && sentBrief(text, handover.brief)
    if (sent && !edited) {
      this.handovers.delete(id)
      sessions.notify(id, null)
    } else if (sent || handover.phase === 'placed') {
      this.handovers.delete(id)
      sessions.notify(id, { text: 'The handover brief stood in this pane when you pressed Enter. Check whether it was sent.', brief: handover.brief })
    }
  }

  /**
   * The person closed the note in the pane. An offer still open ends with it, so nothing waits for a
   * button that is gone; the old pane keeps its card, which starts a fresh handover.
   */
  closeNotice(id: string): void {
    this.deps.sessions.notify(id, null)
    const handover = this.handovers.get(id)
    if (handover?.phase === 'offered' || handover?.phase === 'placed') this.handovers.delete(id)
  }

  /** The person pressed the button. A second click finds nothing left to send. */
  sendBrief(id: string): void {
    const handover = this.handovers.get(id)
    const info = this.deps.sessions.get(id)
    if (handover?.phase !== 'offered' || !info) return
    const { name } = agentDefinition(info.agent)
    const wait = ((): string | null => {
      if (ended(info)) return `${name} ended before it got the handover brief.`
      // Without paste every line of the brief would be a message of its own.
      if (!this.deps.sessions.pasteReady(id)) return `${name} does not take pasted text yet, so the handover brief was not sent.`
      // Into the empty input box the brief may go. Otherwise it must not join text somebody typed or answer a question.
      if (this.boxOpen(info)) return null
      if (info.draft || info.saving) return 'There is unsent text in this pane, so the handover brief was not sent. Send or clear that text first.'
      if (info.status.state === 'waiting') return `${name} is asking something, so the handover brief was not sent. Answer it first.`
      return null
    })()
    if (wait) {
      this.offerBrief(id, handover, wait)
      return
    }
    this.deps.sessions.notify(id, null)
    this.sendHandover(id, handover)
  }

  /** Types the brief as one paste and presses Enter once it has gone out, also when it had to wait in the input queue. */
  private sendHandover(id: string, handover: Handover): void {
    const { sessions } = this.deps
    const cancelled = (): boolean => this.handovers.get(id) !== handover
    const asking = (): boolean => sessions.get(id)?.status.state === 'waiting'
    handover.phase = 'sending'
    sessions.paste(id, handover.brief, false, {
      cancelled,
      delivered: () => {
        handover.phase = 'typed'
        setTimeout(() => {
          if (cancelled()) return
          if (asking()) {
            // A question owns the keyboard, whenever it came up. Enter would answer it. A usage limit also counts.
            this.handovers.delete(id)
            sessions.notify(id, {
              text: 'The agent shows a question or a limit, so Enter was not pressed. Look at that first, then check that the brief is there.',
              brief: handover.brief
            })
            return
          }
          sessions.write(id, '\r', false, {
            cancelled,
            delivered: () => {
              this.handovers.delete(id)
              sessions.dismissLimit(handover.fromId)
            }
          })
        }, enterDelay(handover.brief))
      }
    })
  }

  /** The person typed in the pane while the brief was on its way, so nothing more of it may go out by itself. */
  private interruptHandover(id: string): void {
    const handover = this.handovers.get(id)
    if (!handover || handover.phase === 'offered' || handover.phase === 'placed') return
    if (handover.phase !== 'typed') {
      this.offerBrief(id, handover, 'You typed in this pane first, so the handover brief was not sent.')
      return
    }
    // The text is in the input already. Without a button it cannot get there twice. The new entry cancels
    // Regatta's own Enter, and the person's Enter ends the handover once it has gone out.
    this.handovers.set(id, { ...handover, phase: 'placed' })
    this.deps.sessions.notify(id, {
      text: 'The handover brief stands in this pane but was not sent, because you typed before Enter went out.',
      brief: handover.brief
    })
  }

  /** Runs git in the session's folder. Empty on failure: a brief is never worth an error. */
  private git(args: string[], cwd: string): Promise<string> {
    return new Promise((done) => {
      execFile('git', args, { cwd, env: withoutRepoRouting({ ...process.env }), timeout: GIT_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
        done(err ? '' : String(stdout).trimEnd())
      })
    })
  }

  private clearTimer(plan: ContinuePlan): void {
    if (!plan.timer) return
    clearTimeout(plan.timer)
    plan.timer = null
  }

  private setLimit(sessionId: string, limit: LimitInfo | null): void {
    const info = this.deps.sessions.get(sessionId)
    if (!info) return
    info.limit = limit
    this.deps.emitLimit(sessionId, limit)
  }
}
