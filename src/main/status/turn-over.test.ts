// The end of a turn of the agents that report none: their sign of work is gone and they send nothing any more.
//
// The screens are captured from the released agents at 100 columns, only the folder is another one. In all of their turns
// (long tools, stalled answers, retries, narrow panes) none of them sent nothing for more than 0.4 s, so 1.5 s is the end.

import { describe, expect, it } from 'vitest'
import type { AgentKind } from '../../shared/types'
import { StatusTracker } from './tracker'
import { QWEN_HELPER, TURNS } from './word.screens'

const row = (ch: string): string => ch.repeat(100)
const GEMINI_BOX = (width = 100): string => `${'─'.repeat(width)}
 YOLO Ctrl+Y
${'▄'.repeat(width)}
 *   Type your message or @path/to/file
${'▀'.repeat(width)}
 workspace (/directory)                                     branch    sandbox                /model`
const QWEN_BOX = `  ${'─'.repeat(96)}
  *   Type your message or @path/to/file
  ${'─'.repeat(60)} YOLO mode (shift + tab to cycle) ──
  ➜ qwen · git:(main) · test-model`
const GROK_BOX = `  ╭${'─'.repeat(94)}╮
  │ ❯                                                                                            │
  ╰${'─'.repeat(70)} Test · always-approve ─╯`
const CODEX_BOX = `› Ask Codex to do anything

  GPT-6 Sol default fast · /tmp/project · T:slow 9
  ← for agents · ? for shortcuts                                           ⚠ 1 warning · f2 to view`

interface Case {
  works: string
  over: string
  /** Gemini, Qwen and Codex have an input box that proves that they are ready. */
  rests: 'idle' | 'quiet'
}
const AGENTS: Partial<Record<AgentKind, Case>> = {
  gemini: {
    works: `${row('▀')}\n\n ⠋ Thinking... (esc to cancel, 6s)                                                  ? for shortcuts\n${GEMINI_BOX()}`,
    over: `✦ Slow answer done 9.\n\n                                                                                    ? for shortcuts\n${GEMINI_BOX()}`,
    rests: 'idle'
  },
  qwen: {
    works: `  > T:slow 9\n\n  ⠏ (6s · esc to cancel)\n\n${QWEN_BOX}\n  Enter to steer · Ctrl+Q to queue`,
    over: `  > T:slow 9\n\n  ◆︎ Slow answer done 9.\n\n${QWEN_BOX} · 200.0k Context 0.6% used`,
    rests: 'idle'
  },
  opencode: {
    works: `  ┃  T:slow 9\n  ┃\n  ┃  Build · Test Model Mine\n  ╹${'▀'.repeat(96)}\n   ■■■■■⬝⬝⬝ esc interrupt                                        shift+tab agents  ctrl+p commands`,
    over: `     Slow answer done 9.\n\n     Build · Test Model · 10.6s · 39.9 tok/s\n  ┃\n  ┃  Build · Test Model Mine\n  ╹${'▀'.repeat(96)}\n  /tmp/project:main  1.3K (1%)  ctrl+p commands`,
    rests: 'quiet'
  },
  grok: {
    works: `     ❯ T:slow 9\n\n   ⠹ Waiting for response… 7.6s                                                        7.6s [stop]\n${GROK_BOX}\n  Shift+Tab:mode  │  Ctrl+c:cancel  │  Ctrl+x:shortcuts`,
    over: `     ❯ T:slow 9\n\n     Slow answer done 9.\n     Worked for 11s\n${GROK_BOX}\n  Enter:send  │  Opt+Enter:newline  │  Shift+Tab:mode  │  Ctrl+x:shortcuts`,
    rests: 'quiet'
  },
  // After Escape Codex reports no end.
  codex: {
    works: `› T:slow 12\n\n• Working (1s • esc to interrupt)\n\n${CODEX_BOX}`,
    over: `› T:slow 12\n\n■ Conversation interrupted - use /feedback if something went wrong\n\n${CODEX_BOX}`,
    rests: 'idle'
  }
}

function pane(agent: AgentKind, quietAfterMs = 8000) {
  let at = 1_000_000
  const s = new StatusTracker(agent, agent === 'codex' ? 'notify' : 'output', { now: () => at, quietAfterMs })
  return {
    s,
    state: () => s.get().state,
    /** It draws the screen, which is read a moment later. */
    draws(screen: string) {
      s.onOutput(screen)
      at += 120
      s.onScreen(screen)
    },
    /** Time without a byte, with the tick of every second. */
    silent(ms: number) {
      for (const end = at + ms; at < end; s.tick()) at = Math.min(at + 1000, end)
    }
  }
}

describe.each(Object.entries(AGENTS) as [AgentKind, Case][])('the end of a turn of %s', (agent, { works, over, rests }) => {
  it('is known soon after the sign of work is gone', () => {
    const p = pane(agent)
    p.s.onInput('fix the tests\r')
    p.draws(works)
    p.draws(over)
    p.silent(1000)
    expect(p.state()).toBe('working')
    p.silent(1000)
    expect(p.state()).toBe(rests)
  })

  it('is not there while the sign of work stands, however silent it is: it may be frozen', () => {
    const p = pane(agent)
    p.s.onInput('fix the tests\r')
    p.draws(works)
    p.silent(7000)
    expect(p.state()).toBe('working')
  })

  it('is not there while it still draws, even without a sign that is known', () => {
    const p = pane(agent)
    p.s.onInput('fix the tests\r')
    p.draws(works)
    for (let i = 0; i < 40; i++) {
      p.draws(over)
      p.silent(400)
      expect(p.state()).toBe('working')
    }
  })

  it('is not there when the next prompt is in and its sign of work is still to come', () => {
    const p = pane(agent)
    p.s.onInput('fix the tests\r')
    p.draws(works)
    p.draws(over)
    p.s.onInput('and the docs\r')
    p.draws(over)
    p.silent(7000)
    expect(p.state()).toBe('working')
    p.draws(works)
    p.draws(over)
    p.silent(2000)
    expect(p.state()).toBe(rests)
  })

  it.each(['thinking', 'reasoning'])('is not held back by the bare word %s in the answer', (word) => {
    const p = pane(agent)
    p.s.onInput('fix the tests\r')
    p.draws(works)
    p.draws(`The answer mentions ${word}.\n\n${over}`)
    p.silent(2000)
    expect(p.state()).toBe(rests)
  })
})

it.each(Object.entries(AGENTS) as [AgentKind, Case][])('a focus report does not keep the turn of %s open', (agent, { works, over, rests }) => {
  const p = pane(agent)
  p.s.onInput('fix the tests\r')
  p.draws(works)
  p.draws(over)
  p.silent(1000)
  p.s.onInput('\x1b[I')
  p.silent(1000)
  expect(p.state()).toBe(rests)
})

it('stays at work when the clock of a Qwen helper is late to be drawn again', () => {
  let at = 1_000_000
  const s = new StatusTracker('qwen', 'output', { now: () => at })
  s.onInput('run the helper\r')
  s.onOutput('x')
  s.onScreen(TURNS.qwen.works)
  s.onWord('rests')
  s.onScreen(QWEN_HELPER)
  for (const end = at + 1700; at < end; s.tick()) at = Math.min(at + 100, end)
  expect(s.get().state).toBe('working')
})

it('does not end the turn when the clock of a Qwen helper is missing from one read', () => {
  let at = 1_000_000
  const s = new StatusTracker('qwen', 'output', { now: () => at })
  s.onInput('run the helper\r')
  s.onOutput('x')
  s.onScreen(TURNS.qwen.works)
  expect(s.get().state).toBe('working')
  s.onWord('rests')
  s.onScreen(QWEN_HELPER)
  at += 800
  const row = QWEN_HELPER.split('\n').at(-1)!
  s.onScreen(QWEN_HELPER.replace(row, row.slice(0, row.indexOf('3s'))))
  at += 35
  s.onScreen(QWEN_HELPER.replace(row, row.replace('3s', '4s')))
  expect(s.get().state).toBe('working')
})

it('a narrow pane that cuts the sign of work off does not end the turn: the spinner is still there', () => {
  const cut = ` ⠸ This is taking a bit longer, we're still on it. (esc to c\n${GEMINI_BOX(60)}`
  const p = pane('gemini')
  p.s.onInput('fix the tests\r')
  p.draws(AGENTS.gemini!.works)
  p.draws(cut)
  p.silent(7000)
  expect(p.state()).toBe('working')
})

it('a tool of Grok has another sign of work', () => {
  const p = pane('grok')
  p.s.onInput('fix the tests\r')
  p.draws(AGENTS.grok!.works)
  p.draws(`     ◆ Running a command\n\n   ⠸ Run a command… 9.8s                                                      10s ⇣1.26k [↓][stop]\n${GROK_BOX}`)
  p.silent(7000)
  expect(p.state()).toBe('working')
})

it('an agent that was not measured keeps the long wait', () => {
  const p = pane('cursor')
  p.s.onInput('fix the tests\r')
  p.draws(AGENTS.grok!.works)
  p.draws('Done.')
  p.silent(7000)
  expect(p.state()).toBe('working')
  p.silent(1000)
  expect(p.state()).toBe('quiet')
})

// Ink sends a long screen in parts. The screen was read between two of them, 85 ms apart, at 44 columns.
describe('a screen of which only the upper part is there yet', () => {
  const upper = `  > T:slow 6 x

  ⠴ (4s · esc to cancel)

  ${'─'.repeat(40)}
  >`
  const mid = `  saved prompts.
  > T:slow 6 x
  ◆︎ Slow
  >`

  it('is no prompt of Qwen Code, which has a rule below its box', () => {
    for (const screen of [upper, mid]) {
      const s = new StatusTracker('qwen', 'output')
      s.onInput('T:slow 6 x\r')
      s.onScreen(screen)
      expect(s.get().state).toBe('working')
      expect(s.atBarePrompt()).toBe(false)
    }
  })

  it('leaves the bare prompt of other agents as it is', () => {
    const s = new StatusTracker('aider', 'output')
    s.onInput('go\r')
    s.onScreen('Done.\n>')
    expect(s.get().state).toBe('idle')
  })
})
