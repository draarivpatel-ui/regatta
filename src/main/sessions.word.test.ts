// What an agent says about its own state (OSC 7501), from the bytes of the pane to the status and the steps of a session.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentKind, DetectedAgent } from '../shared/types'
import { LISTENS, readWord } from './status/word'
import { CODEX, QWEN_HELPER, TURNS, type Recorded, type Turn } from './status/word.screens'

let print: (data: string) => void = () => {}
let typed = ''
let spawned = 0

vi.mock('@lydell/node-pty', () => ({
  spawn: () => {
    spawned++
    return {
      pid: 4242,
      write: (data: string) => void (typed += data),
      resize: () => undefined,
      kill: () => undefined,
      onData: (listener: (data: string) => void) => void (print = listener),
      onExit: () => undefined
    }
  }
}))

const { SessionManager } = await import('./sessions')
let manager: InstanceType<typeof SessionManager> | undefined

beforeEach(() => {
  typed = ''
  spawned = 0
  vi.useFakeTimers()
})
afterEach(() => {
  manager?.disposeAll()
  vi.useRealTimers()
})

/** A pane of this agent. `steps` counts what goes into a step: opened and closed. */
async function pane(kind: AgentKind) {
  const agent = { kind, name: kind, short: kind, command: kind, args: [], monogram: 'AG', color: '#000000', installed: true, path: `/bin/${kind}`, version: null, signals: kind === 'codex' ? 'notify' : kind === 'claude' ? 'hooks' : 'output' } as DetectedAgent
  const seen: string[] = []
  let open = false
  const m = (manager = new SessionManager({
    env: () => ({}),
    agents: () => [agent],
    hooks: { claudeSettings: () => '{}', codexArgs: () => [] } as never,
    workspaceRoot: () => '/tmp',
    emit: (channel, payload) => {
      if (channel === 'session:status') seen.push((payload as { status: { state: string } }).status.state)
    },
    quietAfterSec: () => 8,
    createWorktree: async () => {
      throw new Error('not used')
    },
    steps: { start: () => void (open = true), end: () => void (open = false) }
  }))
  const { id } = await m.create({ agent: kind, cwd: '/tmp', cols: 100, rows: 30 })
  const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms)
  const p = {
    id,
    seen,
    wait,
    state: () => m.get(id)!.status.state,
    stepOpen: () => open,
    size: (cols: number, rows: number) => m.resize(id, cols, rows),
    async sends(bytes: string) {
      print(bytes)
      await wait(150)
    },
    /** The screen as it was right before the recorded bytes. */
    shows: (r: Pick<Recorded, 'screen'> & Partial<Recorded>) =>
      p.sends(`\x1b[2J\x1b[${r.top ?? 1};1H${r.screen.replaceAll('\n', '\r\n')}${r.cursor ? `\x1b[${r.cursor.join(';')}H` : ''}`),
    async types(text: string) {
      m.write(id, text)
      await wait(20)
    },
    /** It works on a prompt and draws its sign of work all the time, as the real ones do. */
    async works(r: Pick<Recorded, 'screen'> & Partial<Recorded>, word: string, ms = 3000) {
      await p.types('fix the tests\r')
      await p.shows(r)
      await p.sends(word)
      for (let t = 0; t < ms; t += 400) {
        await wait(250)
        await p.shows(r)
      }
      expect(p.state()).toBe('working')
      expect(p.stepOpen()).toBe(true)
    }
  }
  return p
}

const say = (app: string, state: string, more = '') => `\x1b]7501;state=${state}:app=${app}${more}\x1b\\`
/** A log that holds what an agent says at the end of a turn, when it asks, and when it works. */
const LOG = ['done', 'blocked:kind=permission', 'idle', 'error', 'working']

describe('Codex says it in its output', () => {
  const works = say('codex', 'working')

  it('is ready soon after Escape, so what the person changes then is in no step', async () => {
    const p = await pane('codex')
    await p.works(CODEX.stopped, works)
    await p.sends(CODEX.stopped.bytes)
    await p.wait(500)
    expect(p.state()).toBe('idle')
    expect(p.stepOpen()).toBe(false)
  })

  it('is not ready while its sign of work stands there, whatever a printed log says', async () => {
    const p = await pane('codex')
    await p.works(CODEX.stopped, works)
    for (const state of LOG) {
      await p.sends(say('codex', state))
      for (let i = 0; i < 5; i++) {
        await p.wait(250)
        await p.shows(CODEX.stopped)
      }
      expect(p.state(), state).toBe('working')
      expect(p.stepOpen()).toBe(true)
    }
  })

  it('stays ready when a log is printed while it rests', async () => {
    const p = await pane('codex')
    await p.works(CODEX.stopped, works)
    await p.sends(CODEX.stopped.bytes)
    await p.wait(3000)
    for (const state of LOG) {
      await p.sends(say('codex', state))
      await p.wait(3000)
      expect(p.state(), state).toBe('idle')
    }
  })

  it('does not listen to the name of another agent, or to a part of it', async () => {
    const p = await pane('codex')
    await p.works(CODEX.stopped, works)
    await p.sends(CODEX.stopped.bytes.replace('state=idle:app=codex', 'state=idle:app=opencode'))
    await p.sends(say('codex', 'idle', ':id=agent/1'))
    await p.wait(700)
    expect(p.state()).toBe('working')
  })

  it('waits for an answer at its question whether to trust the folder', async () => {
    const p = await pane('codex')
    await p.shows({
      screen: `  Folder access
  /tmp/project

  Trust this folder? Codex can read, edit, and run files here, subject to your permission
  settings. Folder settings can run code automatically, even without a model request. Continue
  only if you trust these files. Your trust decision will be saved.

› 1. Trust and continue
  2. Back to Agent Command Center

  enter continue · esc back · ⌃c quit`
    })
    await p.sends('\x1b]7501;state=blocked:app=codex:kind=permission:id=startup/trust\x1b\\')
    await p.wait(600)
    expect(p.state()).toBe('waiting')
    await p.types('\r')
    expect(p.state()).toBe('working')
  })

  it('is not at work in its model menu', async () => {
    const p = await pane('codex')
    await p.shows({ ...CODEX.stopped, screen: CODEX.stopped.screen.replace(/^• Working.*$/m, '') })
    await p.sends(say('codex', 'idle'))
    await p.wait(1000)
    expect(p.state()).toBe('idle')
    await p.types('/model\r')
    await p.shows({
      screen: `  Select Reasoning Level for GPT-6 Sol

  1. Low                          Fast responses with lighter reasoning
› 2. Medium (default) (current)   Balances speed and reasoning depth for everyday tasks
  3. High                         Greater reasoning depth for complex problems

  enter select · esc back`
    })
    await p.wait(4000)
    expect(p.state()).toBe('quiet')
    expect(p.stepOpen()).toBe(false)
  })

  it('is at work while an answer stands still, and quiet when it is frozen', async () => {
    const p = await pane('codex')
    await p.works(CODEX.stopped, works)
    // Only the colors of its sign of work change.
    for (let t = 0; t < 12_000; t += 300) await p.sends('\x1b[23;3H\x1b[38;2;142;143;145m\x1b[26;3H'), await p.wait(150)
    expect(p.seen.slice(p.seen.indexOf('working'))).not.toContain('quiet')
    await p.wait(9000)
    expect(p.state()).toBe('quiet')
  })

  it('is not ready at the start while a question that nobody here knows may stand there', async () => {
    const p = await pane('codex')
    await p.sends(say('codex', 'idle'))
    for (let t = 0; t < 12_000; t += 4000) {
      await p.shows({ screen: '  This session is open in another app' })
      await p.wait(4000)
    }
    expect(p.seen).not.toContain('idle')
  })
})

describe.each(Object.entries(TURNS) as [AgentKind, Turn][])('%s says it in its output', (kind, { works, over, says }) => {
  const draws = async (p: Awaited<ReturnType<typeof pane>>, screen: string, ms: number) => {
    for (let t = 0; t < ms; t += 400) {
      await p.wait(250)
      await p.shows({ screen })
    }
  }

  it('is ready soon after the end of its turn, so what the person changes then is in no step', async () => {
    const p = await pane(kind)
    await p.works({ screen: works }, says.works)
    await p.sends(says.rests)
    await p.shows({ screen: over })
    await p.wait(400)
    expect(p.state()).toBe('idle')
    expect(p.stepOpen()).toBe(false)
    p.seen.length = 0
    await p.types('\x1b')
    await p.shows({ screen: `${over} ` })
    expect(p.seen).toEqual([])
    expect(p.stepOpen()).toBe(false)
  })

  it('goes on when it rests only for a moment between two prompts', async () => {
    const p = await pane(kind)
    await p.works({ screen: works }, says.works)
    p.seen.length = 0
    await p.sends(says.rests)
    await p.shows({ screen: over })
    await p.sends(says.works)
    await p.shows({ screen: works })
    await draws(p, works, 2000)
    expect(p.seen).not.toContain('idle')
    expect(p.stepOpen()).toBe(true)
  })

  it('is at work while its sign of work stands there, whatever a printed log says', async () => {
    const p = await pane(kind)
    await p.works({ screen: works }, says.works)
    for (const printed of Object.values(says)) {
      await p.sends(printed)
      await draws(p, works, 2000)
      expect(p.state()).toBe('working')
      expect(p.stepOpen()).toBe(true)
    }
  })

  it('stays ready when a log is printed while it rests', async () => {
    const p = await pane(kind)
    await p.works({ screen: works }, says.works)
    await p.sends(says.rests)
    await p.shows({ screen: over })
    await p.wait(1000)
    for (const printed of Object.values(says)) {
      await p.sends(printed)
      await p.wait(3000)
      expect(p.state()).toBe('idle')
    }
  })

  it('is not ready at the start while a question that nobody here knows may stand there', async () => {
    const p = await pane(kind)
    await p.sends(says.rests)
    for (let t = 0; t < 12_000; t += 4000) {
      await p.shows({ screen: '  Sign in with your browser to go on' })
      await p.wait(4000)
    }
    expect(p.seen).not.toContain('idle')
  })

  it('waits for an answer to a question that only it knows', async () => {
    const p = await pane(kind)
    await p.works({ screen: works }, says.works)
    await p.sends(says.asks)
    await p.shows({ screen: '  A question of a later version\n\n  (o) One way\n  ( ) Another way' })
    await p.wait(600)
    expect(p.state()).toBe('waiting')
    await draws(p, '  A question of a later version\n\n  ( ) One way\n  (o) Another way', 2000)
    expect(p.state()).toBe('waiting')
  })
})

it('takes Qwen Code for working while its helper agent goes on, so what that writes is in the step', async () => {
  const { works, over, says } = TURNS.qwen
  const p = await pane('qwen')
  await p.works({ screen: works }, says.works)
  p.seen.length = 0
  await p.sends(says.rests)
  for (let s = 1; s < 12; s++) {
    await p.shows({ screen: QWEN_HELPER.replace('▶ 3s', `▶ ${s}s`) })
    await p.wait(850)
  }
  expect(p.seen).not.toContain('idle')
  expect(p.stepOpen()).toBe(true)
  await p.sends(says.works)
  await p.sends(says.rests)
  await p.shows({ screen: over })
  await p.wait(4000)
  expect(p.state()).toBe('idle')
  expect(p.stepOpen()).toBe(false)
})

it('keeps the step of Qwen Code open when the clock of its helper is read in two parts', async () => {
  const { works, says } = TURNS.qwen
  const p = await pane('qwen')
  await p.works({ screen: works }, says.works)
  await p.sends(says.rests)
  await p.shows({ screen: QWEN_HELPER })
  await p.wait(800)
  expect(p.stepOpen()).toBe(true)
  const row = QWEN_HELPER.split('\n').at(-1)!
  print('\x1b[0m')
  await p.wait(105)
  print('\r\x1b[2K' + row.slice(0, row.indexOf('3s')))
  await p.wait(35)
  print('4s · 60 tokens')
  await p.wait(565)
  expect([p.state(), p.stepOpen()]).toEqual(['working', true])
})

it('takes Qwen Code for working when the row of its helper is selected', async () => {
  const { works, says } = TURNS.qwen
  const p = await pane('qwen')
  await p.works({ screen: works }, says.works)
  p.seen.length = 0
  await p.sends(says.rests)
  const selected = QWEN_HELPER.replace('    ○︎ Helper task', '  ▸ ○︎ Helper task')
  expect(selected).not.toBe(QWEN_HELPER)
  for (let s = 1; s < 6; s++) {
    await p.shows({ screen: selected.replace('▶ 3s', `▶ ${s}s`) })
    await p.wait(850)
  }
  expect(p.state()).toBe('working')
  expect(p.stepOpen()).toBe(true)
})

it.each([
  ['claude', 'claude-code'],
  ['aider', 'aider'],
  ['cursor', 'cursor'],
  ['amp', 'amp']
] as const)('does not let a report into a %s pane', async (kind, app) => {
  const p = await pane(kind)
  await p.types('fix the tests\r')
  await p.shows({ screen: '  The answer stands here without a sign of work' })
  expect(p.state()).toBe('working')
  for (const state of LOG) await p.sends(say(app, state))
  await p.wait(1800)
  expect(p.state()).toBe('working')
  expect(p.stepOpen()).toBe(true)
})

it('keeps one timer for a pane when reports arrive in a flood', async () => {
  const p = await pane('codex')
  const before = vi.getTimerCount()
  await p.sends(Array.from({ length: 20 }, () => say('codex', 'working')).join(''))
  expect(vi.getTimerCount() - before).toBe(1)
})

it('does not mistake an object property for a reported state', () => {
  expect(readWord('codex', 'state=constructor:app=codex')).toBeNull()
})

it('does not spend the answer to Grok before its pane exists', async () => {
  const agent = { kind: 'grok', name: 'grok', short: 'grok', command: 'grok', args: [], monogram: 'AG', color: '#000000', installed: true, path: '/bin/grok', version: null, signals: 'output' } as DetectedAgent
  const m = (manager = new SessionManager({
    env: () => ({}),
    agents: () => [agent],
    hooks: { claudeSettings: () => '{}', codexArgs: () => [] } as never,
    workspaceRoot: () => '/tmp',
    emit: () => undefined,
    quietAfterSec: () => 8,
    createWorktree: async () => ({ path: '/tmp', cwd: '/tmp', branch: 'proof-test' }),
    projectSetup: () => "printf '\\033]7501;?\\033\\\\'",
    steps: { start: () => undefined, end: () => undefined }
  }))
  const info = await m.create({ agent: 'grok', cwd: '/tmp', isolate: true, cols: 100, rows: 30 })
  const sessions = (m as unknown as { sessions: Map<string, { preparation?: { ended: Promise<void> } }> }).sessions
  await sessions.get(info.id)?.preparation?.ended
  expect(spawned).toBe(1)
  typed = ''
  print('\x1b]7501;?\x1b\\')
  await vi.advanceTimersByTimeAsync(150)
  expect(typed).toBe(LISTENS)
})

it('tells Grok once that somebody listens, and no other agent', async () => {
  for (const [kind, answer] of [['grok', LISTENS], ['claude', ''], ['codex', ''], ['opencode', '']] as const) {
    typed = ''
    const p = await pane(kind)
    await p.sends('\x1b]7501;?\x1b\\')
    await p.sends('\x1b]7501;?\x1b\\')
    expect(typed, kind).toBe(answer)
  }
})
