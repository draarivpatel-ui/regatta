// What an agent says about its own state (OSC 7501), from the bytes of the pane to the status and the steps of a session.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentKind, DetectedAgent } from '../shared/types'
import { CODEX, type Recorded } from './status/word.screens'

let print: (data: string) => void = () => {}

vi.mock('@lydell/node-pty', () => ({
  spawn: () => ({
    pid: 4242,
    write: () => undefined,
    resize: () => undefined,
    kill: () => undefined,
    onData: (listener: (data: string) => void) => void (print = listener),
    onExit: () => undefined
  })
}))

const { SessionManager } = await import('./sessions')
let manager: InstanceType<typeof SessionManager> | undefined

beforeEach(() => void vi.useFakeTimers())
afterEach(() => {
  manager?.disposeAll()
  vi.useRealTimers()
})

/** A pane of this agent. `steps` counts what goes into a step: opened and closed. */
async function pane(kind: AgentKind) {
  const agent = { kind, name: kind, short: kind, command: kind, args: [], monogram: 'AG', color: '#000000', installed: true, path: `/bin/${kind}`, version: null, signals: kind === 'codex' ? 'notify' : 'output' } as DetectedAgent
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
    async works(r: Recorded, word: string, ms = 3000) {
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
