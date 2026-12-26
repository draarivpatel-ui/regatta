// Relay actions on live sessions: resume at reset, or continue now in another agent.

import { execFile } from 'node:child_process'
import { AGENTS } from '../shared/agents'
import type { AgentKind, LimitInfo, SessionInfo } from '../shared/types'
import type { SessionManager } from './sessions'
import { withoutRepoRouting } from './env'
import { buildBrief } from './relay'

/** How long after the reset time the agent is told to carry on. */
const RESUME_DELAY_MS = 30_000

/** How long after the text Enter is pressed, so a TUI sees a submit and not a paste. */
const ENTER_DELAY_MS = 80

/** The longest a timer can wait: anything longer fires after one millisecond. */
const MAX_TIMER_MS = 2 ** 31 - 1

/** Git never needs longer than this to describe the work so far. */
const GIT_TIMEOUT_MS = 5_000

/** How long a fresh pane gets to leave "starting" before the brief is typed into it. */
const START_TIMEOUT_MS = 4_000

export interface RelayDeps {
  sessions: SessionManager
  emitLimit: (id: string, limit: LimitInfo | null) => void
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

function sameLimit(plan: ContinuePlan, limit: LimitInfo): boolean {
  return plan.limitText === limit.text && plan.resetsAt === limit.resetsAt
}

export class RelayService {
  private readonly plans = new Map<string, ContinuePlan>()

  constructor(private readonly deps: RelayDeps) {
    // Typing in the pane cancels a resume the user was waiting for.
    this.deps.sessions.onUserInput = (id) => this.cancelPlan(id)
    this.deps.sessions.onSessionRemoved = (id) => {
      this.cancelPlan(id)
      this.plans.delete(id)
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
   * Opens a new pane with another agent in the same folder, sends it a brief built from
   * records, and forgets the old pane's limit.
   */
  async continueIn(sessionId: string, agent: AgentKind): Promise<SessionInfo> {
    if (agent === 'shell') throw new Error('Pick an agent, not the Terminal')
    const from = this.deps.sessions.get(sessionId)
    if (!from) throw new Error(`No session ${sessionId}`)
    // The handoff has started: nothing the old plan had waiting may write into this pane after now.
    this.cancelPlan(sessionId)
    const [gitStatus, diffStat] = await Promise.all([this.git(['status', '--short'], from.cwd), this.git(['diff', '--stat'], from.cwd)])
    const brief = buildBrief({
      agentName: AGENTS[from.agent].name,
      lastPrompt: this.deps.sessions.lastPrompt(sessionId),
      gitStatus,
      diffStat,
      screenTail: this.deps.sessions.screenText(sessionId)
    })
    const { cols, rows } = this.deps.sessions.size(sessionId)
    const created = await this.deps.sessions.create({ agent, cols, rows, cwd: from.cwd })
    await this.waitForStart(created.id)
    this.type(created.id, brief)
    this.deps.sessions.dismissLimit(sessionId)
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
    }, ENTER_DELAY_MS)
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

  /** Types text, then presses Enter a moment later. */
  private type(id: string, text: string): void {
    this.deps.sessions.write(id, text, false)
    setTimeout(() => this.deps.sessions.write(id, '\r', false), ENTER_DELAY_MS)
  }

  /** Waits until a fresh pane is past "starting", or four seconds, whichever comes first. */
  private waitForStart(id: string): Promise<void> {
    const startedAt = Date.now()
    return new Promise((done) => {
      const check = (): void => {
        const info = this.deps.sessions.get(id)
        if (!info || info.status.state !== 'starting' || Date.now() - startedAt >= START_TIMEOUT_MS) {
          done()
          return
        }
        setTimeout(check, 100)
      }
      check()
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
