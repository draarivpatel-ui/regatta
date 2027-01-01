// The questions of Claude Code 2.1.358, captured from its screen at 100, 60 and 44 columns (only the folder is another one).
// Its Notification hook tells of them about six seconds later, and no hook tells that they were answered.

import { describe, expect, it, vi } from 'vitest'
import type { SessionInfo, SessionStatus } from '../../shared/types'
import { Notifier, type NotificationFactory } from '../notifier'
import { StatusTracker } from './tracker'

const row = (ch: string, width = 100): string => ch.repeat(width)
const WRITE = `⏺ Write(m1.txt)

${row('─')}
 Create file
 m1.txt
${row('╌')}
  1 one
${row('╌')}
 Do you want to create m1.txt?
 ❯ 1. Yes
   2. Yes, and switch to accept edits (auto-approve file edits and common file commands) for this
      session (shift+tab)
   3. No

 tab to amend · esc to cancel`
const COMMAND_60 = `${row('─', 60)}
 Bash command
 Run a command
${row('╌', 60)}
 sleep 9; echo x > z.txt
${row('╌', 60)}
 Do you want to proceed?
 ❯ 1. Yes
   2. Yes, and always allow access to /tmp/project/of
      /boats from this
      project
   3. Yes, and switch to auto mode · auto mode handles
      these prompts for you
   4. No

 tab to amend · esc to cancel`
const ASK_44 = `❯ T:ask

${row('─', 44)}
  Ask · Color

  Which color do you like?

  ❯ 1. Red
       Like fire
    2. Blue
       Like the sea
    3. Type something else

  enter to select · esc to cancel`
const MODEL_60 = `    4. Sonnet                   Sonnet 5.6
    5. Haiku                    Haiku 5.5

  $4/$20 per Mtok
  ◐ Medium effort (default) ←/→ to adjust

  s to use this session only · enter to save · esc to
  cancel`
const BOX = `${row('─', 60)}\n❯\n${row('─', 60)}\n`
const WORKS = `✽ Beaming… (5s · ↓ 60 tokens)\n\n${BOX}  ⏸ manual mode on · esc to interrupt`
const READY = `${BOX}  ⏸ manual mode on · ? for shortcuts`
const ASKED = { notification_type: 'permission_prompt', message: 'Claude needs your permission' }

function atWork() {
  let at = 1_000_000
  const s = new StatusTracker('claude', 'hooks', { now: () => at })
  s.onHook('SessionStart', {})
  s.onHook('UserPromptSubmit', {})
  s.onHook('PreToolUse', {})
  s.onScreen(WORKS)
  return { s, state: () => s.get().state, pass: (ms: number) => void ((at += ms), s.tick()) }
}

describe('Claude Code asks', () => {
  it.each([
    ['to write a file', WRITE, 'asked for permission'],
    ['to run a command, at 60 columns', COMMAND_60, 'asked for permission'],
    ['a question, at 44 columns', ASK_44, 'asked a question'],
    ['in a menu whose last row is broken in two', MODEL_60, 'asked a question']
  ])('%s: waits at once, and works again once the answer is in', (_, screen, reason) => {
    const { s, state, pass } = atWork()
    expect(state()).toBe('working')
    s.onScreen(screen)
    expect([state(), s.get().reason]).toEqual(['waiting', reason])
    // The late hook brings nothing new.
    expect(s.onHook('Notification', ASKED)).toBeNull()
    // "1" has no Enter. The tool runs for minutes now, and nothing but the screen says so.
    s.onInput('1')
    s.onScreen(WORKS)
    expect(state()).toBe('working')
    pass(170_000)
    expect(state()).toBe('working')
  })

  it.each(['PreToolUse', 'PostToolUse', 'SubagentStop'] as const)('%s of another tool ends no unanswered dialog', (event) => {
    const { s, state } = atWork()
    s.onScreen(WRITE)
    expect(state()).toBe('waiting')
    expect(s.onHook(event, {})).toBeNull()
    expect(state()).toBe('waiting')
  })

  it('rings once while helper hooks come every 2.7 seconds and the same dialog stands', async () => {
    vi.useFakeTimers()
    try {
      let at = 1_000_000
      const tracker = new StatusTracker('claude', 'hooks', { now: () => at })
      const session: SessionInfo = {
        id: 's1',
        agent: 'claude',
        title: 'Claude',
        cwd: '/home/user/my-project',
        command: 'claude',
        args: [],
        createdAt: at,
        pid: 123,
        status: { state: 'starting', since: at, reason: 'launched', source: 'process' },
        exitCode: null,
        signals: 'hooks',
        worktree: null,
        branch: null,
        limit: null,
        transcriptPath: null,
        account: null
      }
      const notices: Array<{ title: string; body: string }> = []
      const factory: NotificationFactory = (opts) => {
        notices.push({ title: opts.title, body: opts.body })
        return { show: vi.fn(), onclick: opts.onClick }
      }
      const notifier = new Notifier(
        {
          prefs: () => ({ notifications: true }),
          session: (id) => (id === session.id ? session : undefined),
          windowFocused: () => false,
          focusSession: vi.fn(),
          now: () => at
        },
        factory
      )
      let previous: SessionStatus | null = null
      const hear = (status: SessionStatus | null) => {
        if (!status) return
        notifier.onStatus(session.id, status, previous)
        previous = status
      }
      const pass = async (ms: number) => {
        at += ms
        await vi.advanceTimersByTimeAsync(ms)
      }

      tracker.onHook('SessionStart', {})
      tracker.onHook('UserPromptSubmit', {})
      hear(tracker.onHook('PreToolUse', {}))
      tracker.onScreen(WORKS)
      hear(tracker.onScreen(WRITE))
      expect(notices).toHaveLength(1)

      const events = ['PreToolUse', 'PostToolUse', 'SubagentStop']
      for (let i = 0; i < 16; i++) {
        await pass(2700)
        hear(tracker.onHook(events[i % events.length]!, {}))
        hear(tracker.onScreen(WRITE))
      }
      await pass(1000)
      expect(notices).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not answer itself when a repaint is read in two parts', () => {
    const { s, state, pass } = atWork()
    expect(s.onScreen(ASK_44)?.state).toBe('waiting')
    pass(35)
    expect(s.onScreen(ASK_44.slice(0, -14))).toBeNull()
    expect(state()).toBe('waiting')
    pass(35)
    expect(s.onScreen(ASK_44)).toBeNull()
    expect(state()).toBe('waiting')
  })

  it('ends an unanswered question only after it has been gone for a second', () => {
    const { s, state, pass } = atWork()
    s.onScreen(ASK_44)
    pass(35)
    s.onScreen(ASK_44.slice(0, -14))
    pass(900)
    expect(state()).toBe('waiting')
    pass(100)
    expect(state()).toBe('working')
  })

  it('and the hook can be first, when the screen was not known yet', () => {
    const { s, state } = atWork()
    s.onHook('Notification', ASKED)
    expect(state()).toBe('waiting')
    s.onScreen(WRITE)
    expect([state(), s.get().reason]).toEqual(['waiting', ASKED.message])
    s.onInput('1')
    s.onScreen(WORKS)
    expect(state()).toBe('working')
  })

  it('a question that only the hook knows stays until a hook ends it, as before', () => {
    const { s, state } = atWork()
    s.onHook('Notification', ASKED)
    s.onScreen(WORKS)
    expect(state()).toBe('waiting')
    s.onHook('PostToolUse', {})
    expect(state()).toBe('working')
  })

  it('an error after an answered question waits for the person', () => {
    const { s, state } = atWork()
    s.onScreen(WRITE)
    s.onInput('1')
    s.onScreen(WORKS)
    s.onHook('StopFailure', { last_assistant_message: 'API Error' })
    s.onScreen(READY)
    expect(state()).toBe('waiting')
  })
})

describe('Claude Code does not ask', () => {
  it('in a menu that the person opened while it was ready', () => {
    const { s, state } = atWork()
    s.onHook('Stop', {})
    s.onScreen(MODEL_60)
    s.onScreen(READY)
    expect(state()).toBe('idle')
  })

  it('in an answer that names the keys: its own last row stands below', () => {
    const { s, state } = atWork()
    s.onScreen(`⏺ The row says: tab to amend · esc to cancel\n${WORKS}`)
    expect(state()).toBe('working')
  })
})
