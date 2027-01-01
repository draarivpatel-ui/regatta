// Captured at 100 columns from Gemini CLI 0.74.1, OpenCode 2.7.0, Grok 2.0.31 and Codex 0.180.0.
// Only the project folder is different. These are the visible rows, without terminal reports. OpenCode and Grok paint
// every cell of the pane, so there each row goes on with blanks up to its edge: see pane().

import { describe, expect, it } from 'vitest'
import type { AgentKind } from '../../shared/types'
import { StatusTracker } from './tracker'

const row = (ch: string): string => ch.repeat(100)
const GEMINI_BOX = (width = 100): string => `${'─'.repeat(width)}
 YOLO Ctrl+Y
${'▄'.repeat(width)}
 *   Type your message or @path/to/file
${'▀'.repeat(width)}
 workspace (/directory)                                     branch    sandbox                /model`
const GROK_BOX = `  ╭${'─'.repeat(94)}╮
  │ ❯                                                                                            │
  ╰${'─'.repeat(70)} Test · always-approve ─╯`
const CODEX_BOX = `› Ask Codex to do anything

  GPT-6 Sol default fast · /tmp/project · T:slow 9
  ← for agents · ? for shortcuts                                           ⚠ 1 warning · f2 to view`

interface Case {
  works: string
  over: string
  /** Gemini and Codex have an input box that proves that they are ready. */
  rests: 'idle' | 'quiet'
}
const AGENTS: Partial<Record<AgentKind, Case>> = {
  gemini: {
    works: `${row('▀')}\n\n ⠋ Thinking... (esc to cancel, 6s)                                                  ? for shortcuts\n${GEMINI_BOX()}`,
    over: `✦ Slow answer done 9.\n\n                                                                                    ? for shortcuts\n${GEMINI_BOX()}`,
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

function pane(agent: AgentKind) {
  let at = 1_000_000
  const s = new StatusTracker(agent, agent === 'codex' ? 'notify' : 'output', { now: () => at })
  s.onInput('fix the tests\r')
  const painted = (screen: string): string =>
    agent === 'opencode' || agent === 'grok' ? screen.split('\n').map((text) => text.padEnd(100)).join('\n') : screen
  return {
    s,
    read: (screen: string) => s.onScreen(painted(screen)),
    draw(screen: string) {
      s.onOutput(screen)
      at += 100
      s.onScreen(painted(screen))
    },
    after(ms: number) {
      at += ms
      s.tick()
      return s.get().state
    }
  }
}

describe.each(Object.entries(AGENTS) as [AgentKind, Case][])('%s at the end of a turn', (agent, { works, over, rests }) => {
  it('needs a work sign, the returned prompt and 1.5 seconds without a byte', () => {
    const p = pane(agent)
    p.draw(over)
    expect(p.after(3000)).toBe('working')
    p.draw(works)
    expect(p.after(7000)).toBe('working')
    p.draw('Half a repaint')
    expect(p.after(3000)).toBe('working')
    p.draw(over)
    expect(p.after(1400)).toBe('working')
    p.s.onOutput('\x1b[0m')
    expect(p.after(200)).toBe('working')
    p.read(over)
    expect(p.after(1500)).toBe(rests)
  })

  it('waits through redraws and ignores a mention of thinking or reasoning in the answer', () => {
    const p = pane(agent)
    p.draw(works)
    for (let i = 0; i < 20; i++) {
      p.draw(`The answer mentions thinking and reasoning.\n${over}`)
      expect(p.after(400)).toBe('working')
    }
    p.s.onInput('\x1b[O') // focus moved to another pane
    expect(p.after(1200)).toBe(rests)
  })

  it('cannot use the previous sign after Enter, even when the old screen is still there', () => {
    const p = pane(agent)
    p.draw(works)
    p.s.onInput('next\r')
    p.draw(works)
    p.draw(over)
    expect(p.after(7000)).toBe('working')
  })

  it('does not carry the sign into a step opened by later output', () => {
    const p = pane(agent)
    p.draw(works)
    p.draw(over)
    expect(p.after(2000)).toBe(rests)
    p.draw(over)
    expect(p.after(3000)).toBe('working')
  })
})

it('does not infer an end from prose, a clipped spinner, a draft or a resize', () => {
  const p = pane('gemini')
  p.draw('Thinking about reasoning')
  p.draw(GEMINI_BOX())
  expect(p.after(3000)).toBe('working')
  p.draw(AGENTS.gemini!.works)
  p.draw(` ⠸ This is taking a bit longer, we're still on it. (esc to c\n${GEMINI_BOX(60)}`)
  expect(p.after(3000)).toBe('working')
  p.draw(GEMINI_BOX())
  p.s.onInput('')
  expect(p.after(3000)).toBe('working')
  p.draw(AGENTS.gemini!.works)
  p.s.onInput('draft')
  p.draw(GEMINI_BOX().replace('Type your message or @path/to/file', 'draft'))
  expect(p.after(3000)).toBe('working')
})

it.each([
  ['Tab', '\t'],
  ['a click', '\x1b[<0;12;5M']
])('keeps the usual wait when %s moved the focus of Gemini into a silent command', (_, input) => {
  const p = pane('gemini')
  p.draw(AGENTS.gemini!.works)
  p.s.onInput(input)
  // Gemini 0.74.1 shows no loading row while the command has the focus (Composer.tsx).
  p.draw(` ⊶  Shell sleep 3; echo x > f (Shift+Tab to unfocus)\n\n${GEMINI_BOX()}`)
  expect(p.after(7000)).toBe('working')
  expect(p.after(1000)).toBe('idle')
})

it('does not treat a Codex prompt by itself as proof that a helper stopped', () => {
  const p = pane('codex')
  p.draw(AGENTS.codex!.works)
  p.draw(`• Started a helper.\n${CODEX_BOX}`)
  expect(p.after(3000)).toBe('working')
})

it('keeps the usual wait after Escape in Codex while a helper can still go on', () => {
  const p = pane('codex')
  p.draw(AGENTS.codex!.works)
  p.s.onInput('\x1b')
  // Codex 0.180.0 names the chat in its status line once it has started a helper. Escape does not stop that one.
  p.draw(AGENTS.codex!.over.replace('T:slow 9', 'T:slow 9 · Main [default]'))
  expect(p.after(7000)).toBe('working')
  expect(p.after(1000)).toBe('idle')
})

it('leaves a question waiting and requires new work after the answer', () => {
  const p = pane('gemini')
  p.draw(AGENTS.gemini!.works)
  p.draw('Allow this command? (y/n)')
  expect(p.after(3000)).toBe('waiting')
  p.s.onInput('y\r')
  p.draw(GEMINI_BOX())
  expect(p.after(3000)).toBe('working')
})

it('leaves Qwen on the long timer because its helper may still be working', () => {
  const p = pane('qwen')
  p.draw('  ⠏ (6s · esc to cancel)')
  p.draw(GEMINI_BOX())
  expect(p.after(7000)).toBe('working')
  expect(p.after(1000)).toBe('idle')
})

it('waits for another work sign after a resize that hid the spinner', () => {
  const p = pane('gemini')
  p.draw(AGENTS.gemini!.works)
  p.s.onInput('')
  p.draw(GEMINI_BOX(44))
  expect(p.after(3000)).toBe('working')
  p.draw(AGENTS.gemini!.works)
  p.draw(AGENTS.gemini!.over)
  expect(p.after(2000)).toBe('idle')
})

it('does not close a Grok step at a draft or a command still running', () => {
  const p = pane('grok')
  p.draw(AGENTS.grok!.works)
  p.draw(`   ⠸ Run a command… 9.8s                  10s ⇣1.26k [↓][stop]\n${GROK_BOX}`)
  expect(p.after(3000)).toBe('working')
  p.s.onInput('draft')
  p.draw(AGENTS.grok!.over.replace('│ ❯     ', '│ ❯draft'))
  expect(p.after(3000)).toBe('working')
})

it('does not close an OpenCode step at the command hints alone', () => {
  const p = pane('opencode')
  p.draw(AGENTS.opencode!.works)
  p.draw(AGENTS.opencode!.over.replace('┃\n  ┃  Build', '┃  draft\n  ┃  Build'))
  expect(p.after(3000)).toBe('working')
})

it('closes an OpenCode step sooner in a project inside the home folder', () => {
  const p = pane('opencode')
  p.draw(AGENTS.opencode!.works)
  p.draw(AGENTS.opencode!.over.replace('/tmp/project:main', '~/project:main'))
  expect(p.after(1500)).toBe('quiet')
})

it('keeps the usual wait while OpenCode still counts a command in the background', () => {
  const p = pane('opencode')
  p.draw(AGENTS.opencode!.works)
  p.draw(AGENTS.opencode!.over.replace('1.3K (1%)', '↓ 1 shell · 1.3K (1%)'))
  expect(p.after(7000)).toBe('working')
  expect(p.after(1000)).toBe('quiet')
})

it.each([
  ['opencode', 'a key', '\x1b[1;3A'],
  ['opencode', 'a click', '\x1b[<0;12;1M'],
  ['grok', 'a key', '\t'],
  ['grok', 'a click', '\x1b[<0;90;1M']
] as [AgentKind, string, string][])('keeps the usual wait in %s after %s that can show another chat', (agent, _, input) => {
  const p = pane(agent)
  p.draw(AGENTS[agent]!.works)
  p.s.onInput(input)
  p.draw(AGENTS[agent]!.over)
  expect(p.after(7000)).toBe('working')
  expect(p.after(1000)).toBe('quiet')
})
