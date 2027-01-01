// The usage limit on a session's screen together with the relay's schedule: what the card says is what happens.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DetectedAgent, LimitInfo } from '../shared/types'

interface FakePty {
  written: string[]
  print: (data: string) => void
}

const ptys: FakePty[] = []

vi.mock('@lydell/node-pty', () => ({
  spawn: vi.fn(() => {
    const listeners: ((data: string) => void)[] = []
    const written: string[] = []
    ptys.push({ written, print: (data) => listeners.forEach((listener) => listener(data)) })
    return {
      pid: 4242,
      write: (data: string) => written.push(data),
      resize: () => undefined,
      kill: () => undefined,
      onData: (listener: (data: string) => void) => listeners.push(listener),
      onExit: () => undefined
    }
  })
}))

const { SessionManager } = await import('./sessions')
const { RelayService } = await import('./relay-service')
import { GEMINI } from './status/input-box.screens'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const managers: InstanceType<typeof SessionManager>[] = []

function agent(kind: DetectedAgent['kind']): DetectedAgent {
  return {
    kind,
    name: kind,
    short: kind,
    command: kind,
    args: [],
    monogram: 'AG',
    color: '#000000',
    signals: 'output',
    installed: true,
    path: `/bin/${kind}`,
    version: null
  }
}

/** A pane with a real screen, and the relay on top of it, as the app has them. */
async function setup(stepStart?: () => Promise<void> | void, stepEnd?: () => Promise<void> | void, kind: DetectedAgent['kind'] = 'codex', rows = 20): Promise<{
  id: string
  manager: InstanceType<typeof SessionManager>
  relay: InstanceType<typeof RelayService>
  limit: () => LimitInfo | null
  pane: FakePty
  statuses: string[]
  print: (text: string) => Promise<void>
  type: (text: string) => void
}> {
  const statuses: string[] = []
  const manager = new SessionManager({
    env: () => ({}),
    agents: () => [agent('codex'), agent('gemini'), agent('aider')],
    hooks: { claudeSettings: () => '{}', codexArgs: () => [] } as never,
    workspaceRoot: () => '/tmp',
    emit: (channel, payload) => {
      if (channel === 'session:status') statuses.push((payload as { status: { state: string } }).status.state)
    },
    quietAfterSec: () => 60,
    createWorktree: async () => {
      throw new Error('not used')
    },
    ...(stepStart ? { stepCeilingMs: 2 * HOUR, steps: { start: stepStart, end: stepEnd ?? (() => undefined) } } : {})
  })
  managers.push(manager)
  const relay = new RelayService({ sessions: manager, emitLimit: () => undefined })
  const { id } = await manager.create({ agent: kind, cols: 100, rows })
  const pane = ptys.at(-1)!
  return {
    id,
    manager,
    relay,
    limit: () => manager.get(id)!.limit,
    pane,
    statuses,
    print: async (text) => {
      pane.print(text)
      await vi.advanceTimersByTimeAsync(500)
    },
    type: (text) => manager.write(id, text)
  }
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date(2026, 9, 14, 10, 0, 0, 0) })
})

afterEach(() => {
  for (const manager of managers.splice(0)) manager.disposeAll()
  ptys.length = 0
  vi.useRealTimers()
})

describe('sending text to an agent', () => {
  it('brackets a broadcast only while the program has paste mode enabled', async () => {
    const { manager, id, print, pane } = await setup()
    await print('\x1b[?2004h> ')
    manager.broadcast([id], 'one\ntwo')
    expect(pane.written).toEqual(['\x1b[200~one\ntwo\x1b[201~'])
    expect(manager.lastPrompt(id)).toBe('')
    // Older agents ignore an Enter that comes too soon after a paste.
    await vi.advanceTimersByTimeAsync(199)
    expect(pane.written).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(pane.written.at(-1)).toBe('\r')
    expect(manager.lastPrompt(id)).toBe('one\ntwo')
    await print('\x1b[?2004l')
    manager.broadcast([id], 'old\nagent')
    await vi.advanceTimersByTimeAsync(200)
    expect(pane.written.slice(-2)).toEqual(['old\nagent', '\r'])
  })

  it('hands off a multiline brief as one paste followed by one Enter', async () => {
    const { id, relay, type } = await setup()
    type('tidy this\r')
    const moved = relay.continueIn(id, 'gemini')
    await vi.waitFor(() => expect(ptys).toHaveLength(2))
    const next = ptys[1]!
    next.print('\x1b[?2004h' + GEMINI.replaceAll('\n', '\r\n'))
    await vi.advanceTimersByTimeAsync(5_000)
    await moved
    expect(next.written).toEqual([expect.stringMatching(/^\x1b\[200~[\s\S]*tidy this[\s\S]*\x1b\[201~$/), '\r'])
  })
})

describe('a scheduled resume and the message on the screen', () => {
  it('stays scheduled, for the same time, while the pane keeps drawing under a relative reset time', async () => {
    const { id, relay, limit, print, pane } = await setup()
    await print('Usage limit reached. Try again in 2h 10m.\r\n')
    const resetsAt = limit()!.resetsAt!
    relay.resumeLater(id)
    await vi.advanceTimersByTimeAsync(5 * MINUTE)
    await print('> \r\n')
    expect(limit()).toMatchObject({ resumeScheduled: true, resetsAt })
    await vi.advanceTimersByTimeAsync(2 * HOUR + 7 * MINUTE)
    expect(pane.written).toEqual(['continue', '\r'])
  })

  it('stays scheduled while the message counts down', async () => {
    const { id, relay, limit, print } = await setup()
    await print('Usage limit reached. Try again in 2h 10m.')
    relay.resumeLater(id)
    await vi.advanceTimersByTimeAsync(MINUTE)
    await print('\r\x1b[2KUsage limit reached. Try again in 2h 9m.')
    expect(limit()?.resumeScheduled).toBe(true)
  })

  it('opens no second step while the agent only draws its box again below the message', async () => {
    const stepStart = vi.fn()
    const { manager, id, print, type } = await setup(stepStart)
    type('fix the tests')
    type('\r')
    await vi.advanceTimersByTimeAsync(0)
    await print('\r\n Working (1s, esc to interrupt)')
    await print('\x1b[2J\x1b[HError: The usage limit has been reached\r\n')
    expect(manager.get(id)!.status.state).toBe('waiting')
    await print('\r\n  ctrl+p commands')
    await print('\r\n  /tmp/project:main')
    await vi.advanceTimersByTimeAsync(60_000)
    // What the person changes meanwhile is theirs.
    expect(stepStart).toHaveBeenCalledTimes(1)
    expect(manager.get(id)!.status).toMatchObject({ state: 'waiting', reason: 'hit its usage limit' })
  })

  it('is cancelled by typing, also after the pane drew something', async () => {
    const { id, relay, print, pane, type } = await setup()
    await print('Usage limit reached. Try again in 1h.\r\n')
    relay.resumeLater(id)
    await vi.advanceTimersByTimeAsync(5 * MINUTE)
    await print('> \r\n')
    type('my own words')
    await vi.advanceTimersByTimeAsync(2 * HOUR)
    expect(pane.written).toEqual(['my own words'])
  })

  it('clears the hold in the tracker when the card is dismissed', async () => {
    const { manager, id, print } = await setup()
    await print('Usage limit reached. Try again in 1h.\r\n\r\n› Ask Codex to do anything\r\n\r\n  GPT-6 Sol default · /tmp/project\r\n')
    expect(manager.get(id)!.status).toMatchObject({ state: 'waiting', reason: expect.stringMatching(/^hit its usage limit/) })
    manager.dismissLimit(id)
    expect(manager.get(id)!.status).toMatchObject({ state: 'idle', reason: 'at its input box' })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(manager.get(id)!.status.state).toBe('idle')
  })

  it('types nothing once the message, and the card with it, is gone', async () => {
    const { id, relay, limit, print, pane } = await setup()
    await print('Usage limit reached. Try again in 1h.\r\n')
    relay.resumeLater(id)
    await print('\x1b[2J\x1b[HWorking again on another account\r\n')
    expect(limit()).toBeNull()
    await vi.advanceTimersByTimeAsync(2 * HOUR)
    expect(pane.written).toEqual([])
  })

  it('types nothing into the old pane after its work went to another agent', async () => {
    const { id, relay, print, pane } = await setup()
    await print('Usage limit reached. Try again in 1h.\r\n')
    relay.resumeLater(id)
    const moved = relay.continueIn(id, 'gemini')
    // Git is asked for the brief first, in real time.
    await vi.waitFor(() => expect(ptys).toHaveLength(2))
    await vi.advanceTimersByTimeAsync(5_000)
    await moved
    await vi.advanceTimersByTimeAsync(2 * HOUR)
    expect(pane.written).toEqual([])
  })

  it('hands the whole of a long request to the other agent, not its first 200 characters', async () => {
    const { id, relay, print, type } = await setup()
    const request = `Fix the login page. ${'Keep the old form working. '.repeat(20)}Do not touch the database.`
    type(request)
    type('\r')
    await print('Usage limit reached. Try again in 1h.\r\n')
    const moved = relay.continueIn(id, 'gemini')
    await vi.waitFor(() => expect(ptys).toHaveLength(2))
    ptys[1]!.print('\x1b[?2004h' + GEMINI.replaceAll('\n', '\r\n'))
    await vi.advanceTimersByTimeAsync(5_000)
    await moved
    expect(ptys[1]!.written.join('')).toContain(`What the user asked last:\n${request}\n`)
  })

  it('takes a second limit for a new one', async () => {
    const { id, relay, limit, print } = await setup()
    await print('Usage limit reached. Try again in 1h.\r\n')
    relay.resumeLater(id)
    await vi.advanceTimersByTimeAsync(HOUR + 2 * MINUTE)
    await print('Usage limit reached. Try again in 5h.\r\n')
    expect(limit()).toMatchObject({ resumeScheduled: false, resetsAt: expect.any(Number) as number })
    expect(limit()!.resetsAt! - Date.now()).toBeGreaterThan(4 * HOUR)
  })
})

describe('a limit of an agent whose retry nobody can see', () => {
  const AIDER_LIMIT = `litellm.RateLimitError: RateLimitError: OpenAIException - The usage limit has been reached\nThe API provider has rate limited you. Try again later or check your quotas.\nRetrying in 2.0 seconds...`

  async function retry(visible: boolean, answer = 'Hello!') {
    let open = false
    const stepStart = vi.fn(() => void (open = true))
    const stepEnd = vi.fn(() => void (open = false))
    const { manager, id, print, type, statuses } = await setup(stepStart, stepEnd, 'aider')
    type('say hello\r')
    await vi.advanceTimersByTimeAsync(0)
    await print(AIDER_LIMIT)
    expect(manager.get(id)!.status.state).toBe('waiting')
    await vi.advanceTimersByTimeAsync(1340)
    await print(`\r\n${answer}`)
    const usage = 'Tokens: 120 sent, 3 received.'
    await print((visible ? '' : `\x1b[2J\x1b[H${answer}`) + `\r\n${usage}\r\n${'─'.repeat(100)}\r\n> `)
    await vi.advanceTimersByTimeAsync(1500)
    return { manager, id, statuses, open: () => open, stepStart }
  }

  it.each([false, true])('ends at its bare prompt after one retry, with the old error visible = %s, and tells once', async (visible) => {
    const { manager, id, statuses, open, stepStart } = await retry(visible)
    expect(manager.get(id)!.status.state).toBe('idle')
    expect(open()).toBe(false)
    expect(stepStart).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(28_500)
    expect(manager.get(id)!.status.state).toBe('idle')
    expect(statuses.filter((state) => state === 'waiting')).toHaveLength(1)
    expect(stepStart).toHaveBeenCalledTimes(2)
  })

  it('does not reopen the step when a long answer pushes the old error out of the rows that are read', async () => {
    let open = false
    const stepStart = vi.fn(() => void (open = true))
    const stepEnd = vi.fn(() => void (open = false))
    const { manager, id, print, type } = await setup(stepStart, stepEnd, 'aider', 30)
    type('list the colors\r')
    await vi.advanceTimersByTimeAsync(0)
    await print(AIDER_LIMIT)
    await vi.advanceTimersByTimeAsync(1340)
    await print('\r\nHere are the colors:')
    const lines = 'red orange yellow green blue indigo violet brown white black pink purple cyan teal'.split(' ')
    await print(`\r\n${lines.join('\r\n')}\r\nTokens: 120 sent, 35 received.\r\n${'─'.repeat(100)}\r\n> `)
    await vi.advanceTimersByTimeAsync(1500)
    expect(manager.get(id)!.status.state).toBe('idle')
    expect(open).toBe(false)
    expect(stepStart).toHaveBeenCalledTimes(2)
  })
})


describe('one planned continue per limit', () => {
  it('does not offer an immediate second continue after the first one was sent', async () => {
    const { id, relay, limit, print, pane } = await setup()
    await print('Usage limit reached. Try again in 1h.\r\n')
    relay.resumeLater(id)
    const wait = limit()!.resetsAt! + 30_000 - Date.now()
    await vi.advanceTimersByTimeAsync(wait + 100)
    expect(pane.written).toEqual(['continue', '\r'])
    expect(limit()).toBeNull()
    await print('Working again.\r\n')
    expect(limit()).toBeNull()

    expect(() => relay.resumeLater(id)).toThrow()
    await vi.advanceTimersByTimeAsync(200)
    expect(pane.written).toEqual(['continue', '\r'])
  })

  it('writes nothing when the pane is closed before the reset', async () => {
    const { id, manager, relay, limit, print, pane } = await setup()
    await print('Usage limit reached. Try again in 1h.\r\n')
    relay.resumeLater(id)
    const wait = limit()!.resetsAt! + 30_000 - Date.now()
    manager.remove(id)
    await vi.advanceTimersByTimeAsync(wait + 200)
    expect(pane.written).toEqual([])
  })

  it('cancels the timer as soon as user input is accepted, even while that input waits for its checkpoint', async () => {
    let releaseStep!: () => void
    const stepReady = new Promise<void>((resolve) => {
      releaseStep = resolve
    })
    const { id, relay, limit, print, pane, type } = await setup(() => stepReady)
    await print('Usage limit reached. Try again in 1h.\r\n')
    relay.resumeLater(id)
    const wait = limit()!.resetsAt! + 30_000 - Date.now()

    await vi.advanceTimersByTimeAsync(wait - 100)
    type('mine\r')
    expect(pane.written).toEqual([])
    await vi.advanceTimersByTimeAsync(150)
    releaseStep()
    await vi.advanceTimersByTimeAsync(200)
    expect(pane.written).toEqual(['mine\r'])
  })

  it('does not press Enter when the person types during the text and Enter gap', async () => {
    const { id, relay, limit, print, pane, type } = await setup()
    await print('Usage limit reached. Try again in 1h.\r\n')
    relay.resumeLater(id)
    const wait = limit()!.resetsAt! + 30_000 - Date.now()
    await vi.advanceTimersByTimeAsync(wait)
    expect(pane.written).toEqual(['continue'])

    type('x')
    await vi.advanceTimersByTimeAsync(100)
    expect(pane.written).toEqual(['continue', 'x'])
  })

  it('keeps waiting when the person only clicks the pane or comes back to the window', async () => {
    const { id, relay, limit, print, pane, type } = await setup()
    await print('Usage limit reached. Try again in 1h.\r\n')
    relay.resumeLater(id)
    const wait = limit()!.resetsAt! + 30_000 - Date.now()
    const reports = ['\x1b[O', '\x1b[I', '\x1b[<0;10;20M', '\x1b[<0;10;20m']
    for (const report of reports) type(report)
    expect(limit()?.resumeScheduled).toBe(true)
    await vi.advanceTimersByTimeAsync(wait + 200)
    expect(pane.written).toEqual([...reports, 'continue', '\r'])
  })

  it('drops every queued part of the plan after user input cancels it', async () => {
    let releaseStep!: () => void
    const stepReady = new Promise<void>((resolve) => {
      releaseStep = resolve
    })
    const { id, manager, relay, limit, print, pane, type } = await setup(() => stepReady)
    manager.write(id, 'seed\r', false)
    await print('Usage limit reached. Try again in 1h.\r\n')
    relay.resumeLater(id)
    const wait = limit()!.resetsAt! + 30_000 - Date.now()
    await vi.advanceTimersByTimeAsync(wait)

    type('x')
    releaseStep()
    await vi.advanceTimersByTimeAsync(200)
    expect(pane.written).toEqual(['seed\r', 'x'])
  })
})
