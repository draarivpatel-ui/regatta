// Screens the agents really draw, copied row by row out of their own repositories at the newest
// release tag, and what Regatta must read them as. The source of each one stands above it.
//
// These are the screens behind the repairs of this branch:
//   - a ready pane of Gemini CLI or Qwen Code (and Codex, and Claude Code with a hint) never went idle,
//     because only a bare "> " row counted as ready although input-box.ts knows their input boxes. The box
//     also stands there while the agent works, so it counts only after eight silent seconds
//   - OpenCode writes "esc interrupt" without the "to", so a turn read as quiet, never as working
//   - the questions Gemini CLI asks with its AskUser tool or its plan approval are no numbered
//     confirmation, so the pane read as working or quiet while the agent stood still
//   - the usage-limit choice of Gemini CLI stands in a tall frame, and the rows of the frame counted
//     against the twelve the limit scan reads, so the message above them went unheard

import { describe, expect, it } from 'vitest'
import type { AgentKind, SignalSource } from '../../shared/types'
import { StatusTracker } from './tracker'
import { detectLimit } from '../relay'

const SIGNALS: Partial<Record<AgentKind, SignalSource>> = { codex: 'notify' }

function tracker(agent: AgentKind, now: () => number = () => 1_000_000): StatusTracker {
  return new StatusTracker(agent, SIGNALS[agent] ?? 'output', { now })
}

/** What a pane is read as when its last screen has stood there for ten silent seconds. */
function rest(agent: AgentKind, ...screens: string[]): string {
  let at = 1_000_000
  const s = tracker(agent, () => at)
  for (const screen of screens) {
    at += 200
    s.onScreen(screen)
  }
  at += 10_000
  s.tick()
  return s.get().state
}

/** What a fresh pane is read as once its first screen is in. */
function start(agent: AgentKind, screen: string): string {
  const s = tracker(agent)
  s.onScreen(screen)
  return s.get().state
}

// Codex 0.180.0, codex-rs/tui/src/app/snapshots/...empty_state_animation_tests__fresh_thread_header.snap,
// the rows of the composer and under it, at 80 columns (the snapshot's width).
const CODEX_READY = `  >_ OpenAI Codex (v0.0.0)
     /tmp/project

› Ask Codex to do anything

  GPT-5.6-Sol default · /tmp/project
  ? for shortcuts`

// Gemini CLI 0.74.1, packages/cli/src/ui/components/__snapshots__/InputPrompt.test.tsx.snap
// ("on an empty line"): the row of rules, the placeholder row, the row of rules.
const GEMINI_READY = `Tips for getting started:
1. Create GEMINI.md files to customize your interactions

${'─'.repeat(80)}
 >   Type your message or @path/to/file
${'─'.repeat(80)}`

// Qwen Code 0.34.0, packages/cli/src/ui/components/__snapshots__/InputPrompt.test.tsx.snap
// ("should not show inverted cursor when shell is focused"): two blank columns on the left.
const QWEN_READY = `Tips: Use /compress when the conversation gets long.

  ${'─'.repeat(76)}
  >   Type your message or @path/to/file
  ${'─'.repeat(76)}`

// Qwen Code 0.34.0, the same file ("should render correctly in yolo mode").
const QWEN_YOLO = `  ${'─'.repeat(76)}
  *   Type your message or @path/to/file
  ${'─'.repeat(76)}`

// Claude Code is not open source; the rows stand in its public issues (input-box.ts names them).
const CLAUDE_HINT = `╭─── Claude Code v2.1.47 ──╮
│      Welcome back!       │
╰──────────────────────────╯

${'─'.repeat(80)}
❯ Try "refactor <filepath>"
${'─'.repeat(80)}
  ? for shortcuts`

// Gemini CLI 0.74.1, packages/cli/src/ui/components/LoadingIndicator.tsx line 81: while a turn runs the
// row of the spinner ends in "(esc to cancel, 5s)", and the input box stays on the screen under it.
const GEMINI_WORKING = `✻ Thinking... (esc to cancel, 5s)

${'─'.repeat(80)}
 >   Type your message or @path/to/file
${'─'.repeat(80)}`

// OpenCode 2.6.7, packages/cli-rs/parity/fixtures/E.2/running-reply/waiting.json, a capture the project
// took of its own screen at 100 columns while a turn runs.
const OPENCODE_RUNNING = ` ⠋ Run echo                      +

  ┃
  ┃  Run the shell command \`echo hello\` and then reply done
  ┃

  ┃
  ┃
  ┃
  ┃
  ╹${'▀'.repeat(93)}
   [⋯] esc interrupt                                             shift+tab agents  ctrl+p commands`

// The same project, fixtures/E.2/interrupt-undo/confirm.json: once esc is armed the hint grows.
const OPENCODE_ARMED = OPENCODE_RUNNING.replace('esc interrupt', 'esc again to interrupt')

// The same project, fixtures/E.15b/turn/running.json at 140 columns: the same words, more keys behind them.
const OPENCODE_WIDE =
  '   [⋯] esc interrupt               shift+tab agents  ctrl+p commands    ctrl+x ← focus prompt                                     ? see all'

// Copilot CLI 1.0.129, the signed-out first screen of the real program in an invented HOME. Signed-in
// screens need an account and are not fixtures here.
const COPILOT_READY = `Please use /login to sign in to use Copilot
/tmp/project Run on: This computer ctrl+e change environment
${'─'.repeat(80)}
❯
${'─'.repeat(80)}
← open sidebar · Interactive · Manual Approval · / commands · ? help · tab next tab`

// The same signed-out screen in the wide in-app capture. The path is shortened; the frame shape is real.
const COPILOT_READY_WIDE = `Please use /login to sign in to use Copilot
/tmp/project Run on: This computer ctrl+e change environment
╻${'▄'.repeat(145)}
┃
╹${'▀'.repeat(145)}
← open sidebar · Interactive · Manual Approval · / commands · ? help · tab next tab`

// The same project, fixtures/E.1/home/wide.json at 100 columns: ready, no turn running.
// OpenCode proves nothing (input-box.ts), so the pane must not read as idle either.
const OPENCODE_HOME = `                               █▀▀█ █▀▀█ █▀▀█ █▀▀▄ █▀▀▀ █▀▀█ █▀▀█ █▀▀█
                               █  █ █  █ █▀▀▀ █  █ █    █  █ █  █ █▀▀▀
                               ▀▀▀▀ █▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀

             ┃
             ┃
             ┃
             ┃
             ╹${'▀'.repeat(76)}
             /tmp/opencode/packages/tui:main           shift+tab agents  ctrl+p commands`

describe('Ctrl+C in an answer is not a working indicator', () => {
  const answer = 'Press Ctrl+C to interrupt it when you are done'
  it.each([
    ['claude', CLAUDE_HINT, 'idle'],
    ['codex', CODEX_READY, 'idle'],
    ['gemini', GEMINI_READY, 'idle'],
    ['qwen', QWEN_READY, 'idle'],
    ['aider', `${'─'.repeat(80)}\n> `, 'idle'],
    ['cursor', '❯', 'idle'],
    ['shell', 'project $ ', 'idle'],
    ['opencode', OPENCODE_HOME, 'quiet'],
    ['grok', '╭──────────────╮\n│ ❯            │\n╰────── Test ──╯\nShift+Tab:mode  │  Ctrl+x:shortcuts', 'quiet']
  ] as Array<[AgentKind, string, string]>)('%s keeps its normal prompt state', (agent, prompt, expected) => {
    const screen = `${answer}\n${prompt}`
    expect(start(agent, screen)).not.toBe('working')
    expect(rest(agent, screen)).toBe(expected)
  })

  it('does not reopen a completed Codex turn', () => {
    let at = 1000
    const s = tracker('codex', () => at)
    s.onHook('notify', { type: 'agent-turn-complete' })
    at += 6000
    s.onScreen(`${answer}\n${CODEX_READY}`)
    expect(s.get()).toMatchObject({ state: 'idle', reason: 'turn finished' })
  })
})

describe('ready panes of agents with a rich input box', () => {
  it.each([
    ['codex', CODEX_READY],
    ['gemini', GEMINI_READY],
    ['qwen', QWEN_READY],
    ['qwen', QWEN_YOLO],
    ['copilot', COPILOT_READY],
    ['copilot', COPILOT_READY_WIDE],
    ['claude', CLAUDE_HINT]
  ] as Array<[AgentKind, string]>)('%s reads as idle, not starting or quiet (%#)', (agent, screen) => {
    expect(rest(agent, screen)).toBe('idle')
    // The box alone says nothing, only the silence with it.
    expect(start(agent, screen)).toBe('starting')
  })

  it.each([
    ['gemini', GEMINI_READY],
    ['qwen', QWEN_READY],
    ['copilot', COPILOT_READY],
    ['copilot', COPILOT_READY_WIDE]
  ] as Array<[AgentKind, string]>)('%s does not fall quiet once output stops (%#)', (agent, screen) => {
    let at = 1_000_000
    const s = tracker(agent, () => at)
    s.onScreen(screen)
    for (let i = 0; i < 4; i++) {
      at += 10_000
      s.tick()
      expect(s.get().state).toBe('idle')
    }
  })
})

describe('a working row beats the input box', () => {
  it('gemini: the box under the spinner does not read as idle', () => {
    expect(start('gemini', GEMINI_WORKING)).toBe('working')
    expect(rest('gemini', GEMINI_WORKING)).not.toBe('idle')
  })

  it('gemini: a sign of work far above the box counts too', () => {
    const list = Array.from({ length: 12 }, (_, i) => `  ☐ step ${i + 1}`).join('\n')
    const screen = GEMINI_WORKING.replace('\n\n', `\n${list}\n\n`)
    expect(rest('gemini', screen)).toBe('quiet')
  })

  it('gemini: a box that is not at the end of the screen is not the one in use', () => {
    const below = Array.from({ length: 9 }, (_, i) => `output ${i + 1}`).join('\n')
    expect(rest('gemini', `${GEMINI_READY}\n${below}`)).toBe('quiet')
  })

  it('gemini: still working right after a prompt was sent, idle again after eight silent seconds', () => {
    let at = 1_000_000
    const s = tracker('gemini', () => at)
    s.onScreen(GEMINI_READY)
    s.onInput('fix the tests\r')
    // The box is empty again and the spinner is not drawn yet.
    at += 200
    s.onOutput('x')
    s.onScreen(GEMINI_READY)
    s.tick()
    expect(s.get().state).toBe('working')
    at += 200
    s.onScreen(GEMINI_WORKING)
    s.tick()
    expect(s.get().state).toBe('working')
    at += 20_000
    s.onOutput('x')
    s.onScreen(GEMINI_READY)
    at += 7_000
    s.tick()
    expect(s.get().state).toBe('working')
    at += 1_000
    s.tick()
    expect(s.get().state).toBe('idle')
  })

  it('gemini: a prompt that brings nothing on the screen does not end as idle', () => {
    let at = 1_000_000
    const s = tracker('gemini', () => at)
    s.onScreen(GEMINI_READY)
    at += 10_000
    s.tick()
    expect(s.get().state).toBe('idle')
    s.onInput('fix the tests\r')
    at += 10_000
    s.tick()
    expect(s.get().state).toBe('quiet')
  })
})

describe('opencode working rows', () => {
  it.each([
    ['a running turn at 100 columns', OPENCODE_RUNNING],
    ['a running turn, esc armed', OPENCODE_ARMED],
    ['a running turn at 140 columns', OPENCODE_WIDE]
  ] as Array<[string, string]>)('opencode works: %s', (_name, screen) => {
    expect(start('opencode', screen)).toBe('working')
  })

  it('an answer that only names the key is no sign of work', () => {
    expect(start('opencode', 'Press esc interrupt to stop it.\nIn OpenCode the key is esc interrupt.')).not.toBe('working')
  })

  it('the ready home screen reads neither as working nor as idle', () => {
    const state = start('opencode', OPENCODE_HOME)
    expect(state).not.toBe('working')
    expect(state).not.toBe('idle')
  })

  it('a finished turn goes quiet once output stops, never back to working from the stale row', () => {
    let at = 1_000_000
    const s = tracker('opencode', () => at)
    s.onInput('run echo and reply done\r')
    s.onScreen(OPENCODE_RUNNING)
    expect(s.get().state).toBe('working')
    // The turn ends: the footer no longer shows the interrupt hint. Nothing proves idle here, so the
    // pane falls quiet after the silence, which is honest, and it never reads as waiting.
    s.onScreen(OPENCODE_HOME)
    at += 30_000
    s.tick()
    expect(s.get().state).toBe('quiet')
  })
})

// Gemini CLI 0.74.1, packages/cli/src/ui/components/__snapshots__/ToolConfirmationQueue.test.tsx.snap
// ("provides more height for ask_user"): the question of the AskUser tool, in its frame, row for row.
const GEMINI_ASK_USER = `╭──────────────────────────────────────────────────────────────────────────────╮
│ Answer Questions                                                             │
│                                                                              │
│ Which authentication method should we use?                                   │
│                                                                              │
│ ● 1.  OAuth 2.0                                                              │
│       Industry standard, supports SSO                                        │
│   2.  JWT tokens                                                             │
│   3.  Enter a custom value                                                   │
│                                                                              │
│ Enter to select · ↑/↓ to navigate · Esc to cancel                            │
╰──────────────────────────────────────────────────────────────────────────────╯`

// The same file ("renders AskUser tool confirmation with Success color"): the review page of the questions.
const GEMINI_REVIEW = `╭──────────────────────────────────────────────────────────────────────────────╮
│ Answer Questions                                                             │
│                                                                              │
│ Review your answers:                                                         │
│                                                                              │
│                                                                              │
│ Enter to submit · Tab/Shift+Tab to edit answers · Esc to cancel              │
╰──────────────────────────────────────────────────────────────────────────────╯`

// The same file ("renders ExitPlanMode tool confirmation with Success color"): the plan approval.
const GEMINI_PLAN = `╭──────────────────────────────────────────────────────────────────────────────╮
│ Ready to start implementation?                                               │
│                                                                              │
│ Plan content goes here                                                       │
│                                                                              │
│ ● 1.  Yes, automatically accept edits                                        │
│       Approves plan and allows tools to run automatically                    │
│   2.  Yes, manually accept edits                                             │
│   3.  Type your feedback...                                                  │
│                                                                              │
│ Enter to select · ↑/↓ to navigate · Ctrl+G to edit plan · Esc to cancel      │
╰──────────────────────────────────────────────────────────────────────────────╯`

describe('the questions gemini asks without a numbered yes or no', () => {
  it.each([
    ['a question of the AskUser tool', GEMINI_ASK_USER],
    ['the review page of the questions', GEMINI_REVIEW],
    ['the approval of a plan', GEMINI_PLAN]
  ] as Array<[string, string]>)('gemini waits: %s', (_name, screen) => {
    const s = tracker('gemini')
    s.onScreen(screen)
    expect(s.get().state).toBe('waiting')
    expect(s.get().reason).toBe('asked a question')
  })

  it('the same words away from the bottom of the screen do not count', () => {
    // The row must be the end of the screen, bar the frame: here the input box stands under it, so
    // no question is open. ("Esc to cancel" still reads as a working row wherever it stands, an older rule.)
    const answer = `Enter to select · ↑/↓ to navigate · Esc to cancel

${'─'.repeat(80)}
 >   Type your message or @path/to/file
${'─'.repeat(80)}`
    const s = tracker('gemini')
    s.onScreen(answer)
    expect(s.get().state).not.toBe('waiting')
  })

  it('an answered question leaves waiting once the frame is gone', () => {
    const s = tracker('gemini')
    s.onInput('whatever you think\r')
    s.onScreen(GEMINI_ASK_USER)
    expect(s.get().state).toBe('waiting')
    s.onInput('1\r')
    s.onScreen(GEMINI_WORKING)
    expect(s.get().state).toBe('working')
  })
})

// Gemini CLI 0.74.1: the usage-limit choice. The rows are built exactly as the source builds them:
// the message of hooks/useQuotaAndFallback.ts lines 162-172 (the model name the free tier gets is
// "all Pro models"), in the round frame of components/ProQuotaDialog.tsx with its padding and the
// margins around the choices, and the choices of lines 79-101 for a terminal quota error.
const GEMINI_PRO_QUOTA = `╭────────────────────────────────────────────────────────╮
│                                                        │
│ Usage limit reached for all Pro models.                │
│ Access resets at 3:45 PM CST.                          │
│ /stats model for usage details                         │
│ /model to switch models.                               │
│ /auth to switch to API key.                            │
│                                                        │
│                                                        │
│ ● 1. Switch to gemini-flash                            │
│   2. Upgrade for higher limits                         │
│   3. Stop                                              │
│                                                        │
│                                                        │
╰────────────────────────────────────────────────────────╯`

describe('the usage-limit choice of gemini', () => {
  it('is heard inside its tall frame', () => {
    const found = detectLimit(GEMINI_PRO_QUOTA, 1_000_000)
    expect(found).not.toBeNull()
    expect(found?.text).toContain('Usage limit reached')
  })

  it('is heard with a row or two below the frame, and not when the frame has scrolled up', () => {
    expect(detectLimit(`${GEMINI_PRO_QUOTA}\n~/project   gemini-pro`, 1_000_000)).not.toBeNull()
    const more = Array.from({ length: 12 }, (_, i) => `answer ${i + 1}`).join('\n')
    expect(detectLimit(`${GEMINI_PRO_QUOTA}\n${more}`, 1_000_000)).toBeNull()
  })

  it('an older message above another dialog does not count again', () => {
    const rows = Array.from({ length: 6 }, (_, i) => `answer ${i + 1}`).join('\n')
    const screen = `Usage limit reached for all Pro models.\n${rows}\n${GEMINI_ASK_USER}`
    expect(detectLimit(screen, 1_000_000)).toBeNull()
  })
})
