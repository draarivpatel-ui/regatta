// A usage limit holds the pane at "waiting" for as long as its message stands there and the agent does nothing.
//
// The screens are captured from the released agents at 100 columns, only the folder is another one. The exception is the last
// word of Qwen Code: it tried again for more than four minutes, so how it gives up is a guess.

import { describe, expect, it } from 'vitest'
import { StatusTracker } from './tracker'

const OPENCODE = (said: string, hints: string): string => `  ┃  T:limit
  ┃

${said}

  ┃
  ┃  Build · Test Model Mine
  ╹${'▀'.repeat(96)}
  ${hints}`
const ERROR = '     Error: The usage limit has been reached\n\n     Build · Test Model · 527ms'
const WORKS = OPENCODE('', '■■■■■⬝⬝⬝ esc interrupt                                        shift+tab agents  ctrl+p commands')
const LIMIT = OPENCODE(ERROR, '/tmp/project:main  shift+tab agents  ctrl+p commands')

const QWEN = (said: string, hint = ''): string => `  > T:limit

${said}

  ${'─'.repeat(96)}
  *   Type your message or @path/to/file
  ${'─'.repeat(60)} YOLO mode (shift + tab to cycle) ──
  ➜ qwen · git:(main) · test-model${hint}`
const retry = (left: number): string =>
  QWEN(
    `  ✕ HTTP 429: The usage limit has been reached (Retrying in ${left}s… (attempt 2/7))\n  ↻ Retrying in ${left} seconds… (attempt 2/7)\n\n  ⠏ (2s · esc to cancel)`,
    '\n  Enter to steer · Ctrl+Q to queue'
  )

const AIDER = `litellm.RateLimitError: RateLimitError: OpenAIException - The usage limit has been reached
The API provider has rate limited you. Try again later or check your quotas.
Retrying in 2.0 seconds...`

function pane(agent: 'opencode' | 'qwen' | 'aider') {
  let t = 1_000_000
  const s = new StatusTracker(agent, 'output', { now: () => t })
  return {
    s,
    wait: (ms: number) => {
      for (const end = t + ms; t < end; ) {
        t += 250
        s.tick()
      }
      return s.get().state
    },
    draw: (screen: string) => {
      s.onOutput('x')
      t += 120
      s.onScreen(screen)
      return s.get()
    }
  }
}

describe('at its usage limit', () => {
  it('goes on waiting while OpenCode still draws its box, and until something is sent', () => {
    const { s, wait, draw } = pane('opencode')
    s.onInput('T:limit\r')
    expect(draw(WORKS).state).toBe('working')
    draw(LIMIT)
    expect(s.onLimit('')).toMatchObject({ state: 'waiting', reason: 'hit its usage limit' })
    expect(draw(LIMIT).state).toBe('waiting')
    expect(wait(60_000)).toBe('waiting')
    // A letter into its box is no answer.
    s.onInput('c')
    expect(draw(LIMIT).state).toBe('waiting')
    s.onInput('\r')
    expect(s.get().state).toBe('working')
    expect(draw(WORKS).state).toBe('working')
    // The old message may stand above the new answer. It counts once.
    draw(LIMIT)
    expect(wait(3000)).toBe('quiet')
  })

  it('works while Qwen Code tries again by itself, and waits once it has given up', () => {
    const { s, wait, draw } = pane('qwen')
    const states = new Set<string>()
    s.onInput('T:limit\r')
    for (const left of [4, 3, 2, 1, 8, 7, 6]) {
      states.add(draw(retry(left)).state)
      expect(s.onLimit('')).toBeNull()
      states.add(draw(retry(left)).state)
    }
    // After half a minute a tip breaks its sign of work over two rows.
    states.add(
      draw(
        QWEN(
          `  ✕ HTTP 429: The usage limit has been reached (Retrying in 25s… (attempt 5/7))
  ↻ Retrying in 25 seconds… (attempt 5/7)

  ⠏Tip: Use /btw to ask a quick side question without interrupting the curren (1m 14s · esc to
                                                                              cancel)`,
          '\n  Enter to steer · Ctrl+Q to queue'
        )
      ).state
    )
    expect(s.onLimit('')).toBeNull()
    expect([...states]).toEqual(['working'])
    draw(QWEN('  ✕ [API Error: 429 The usage limit has been reached]'))
    expect(wait(3000)).toBe('waiting')
    expect(s.get().reason).toBe('hit its usage limit')
  })

  it('does not change with each message of Aider, of which nobody can tell whether it tries again', () => {
    const { s, wait, draw } = pane('aider')
    s.onInput('T:limit\r')
    draw(AIDER)
    expect(s.onLimit('')?.state).toBe('waiting')
    // What it writes now would be in no step if the pane kept waiting.
    expect(draw(`${AIDER}\n░█       Waiting for openai/test-model`).state).toBe('working')
    expect(s.onLimit('')).toBeNull()
    draw(`${AIDER}\n${'─'.repeat(100)}\n>`)
    expect(s.get()).toMatchObject({ state: 'waiting', reason: 'hit its usage limit' })
    expect(wait(20_000)).toBe('waiting')
  })

  it('goes on once the message has left the screen without a prompt, as after a choice in a dialog', () => {
    const { s, draw } = pane('opencode')
    s.onInput('T:limit\r')
    draw(LIMIT)
    s.onLimit('resets 6:30 PM')
    draw(OPENCODE('', ''))
    expect(s.onLimitGone()).toMatchObject({ state: 'working', reason: 'answered' })
    expect(s.onLimitGone()).toBeNull()
  })

  it('lets Aider work again when a silent retry succeeds after the quiet timer made the hold', () => {
    const { s, wait, draw } = pane('aider')
    s.onInput('T:limit\r')
    draw(`⠋ Waiting for openai/test-model\n${AIDER}`)
    expect(s.onLimit('')).toBeNull()
    expect(wait(9000)).toBe('waiting')
    draw(`${AIDER}\nwrote a.ts\n${'─'.repeat(100)}\n>`)
    expect(s.get().state).toBe('working')
  })
})
