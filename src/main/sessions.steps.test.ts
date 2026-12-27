// Tests for how SessionManager drives checkpoint steps: the opening snapshot comes before submitted input
// reaches the agent (finding 8), and Claude Code steps follow hook events, not status changes (finding 16).

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DetectedAgent } from '../shared/types'

interface FakePty {
  pid: number
  write: ReturnType<typeof vi.fn>
  resize: ReturnType<typeof vi.fn>
  kill: ReturnType<typeof vi.fn>
  onData: (cb: (d: string) => void) => void
  onExit: (cb: (e: { exitCode: number; signal: number }) => void) => void
  /** Prints something, as the program in the pane would. */
  data: (text: string) => void
  exit: () => void
}

const ptys: FakePty[] = []

vi.mock('@lydell/node-pty', () => ({
  spawn: vi.fn(() => {
    const pty: FakePty = {
      pid: 4242,
      write: vi.fn(),
      resize: vi.fn(),
      kill: vi.fn(),
      onData: (cb) => {
        pty.data = cb
      },
      onExit: (cb) => {
        pty.exit = () => cb({ exitCode: 0, signal: 0 })
      },
      data: () => {},
      exit: () => {}
    }
    ptys.push(pty)
    return pty
  })
}))

const { SessionManager } = await import('./sessions')

function agent(kind: DetectedAgent['kind'], signals: DetectedAgent['signals']): DetectedAgent {
  return {
    kind,
    name: kind,
    short: kind,
    command: kind,
    args: [],
    monogram: kind.slice(0, 2).toUpperCase(),
    color: '#000000',
    signals,
    installed: true,
    path: `/bin/${kind}`,
    version: null
  }
}

function deferred(): { promise: Promise<void>; resolve: () => void; reject: (e: Error) => void } {
  let resolve!: () => void
  let reject!: (e: Error) => void
  const promise = new Promise<void>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const managers: InstanceType<typeof SessionManager>[] = []

function setup(a: DetectedAgent, start: (...args: unknown[]) => Promise<void> | void, stepCeilingMs?: number, quietAfterSec = 60) {
  const calls: string[] = []
  const drafts: boolean[] = []
  const steps = {
    prepare: vi.fn(),
    release: vi.fn(),
    start: vi.fn((...args: unknown[]) => {
      calls.push('start')
      return start(...args)
    }),
    end: vi.fn(() => {
      calls.push('end')
    }),
    relabel: vi.fn(),
    unprotected: vi.fn()
  }
  const manager = new SessionManager({
    env: () => ({}),
    agents: () => [a],
    hooks: { claudeSettings: () => '{}', codexArgs: () => [] } as never,
    workspaceRoot: () => '/tmp',
    emit: (channel, payload) => {
      if (channel === 'session:draft') drafts.push((payload as { draft: boolean }).draft)
    },
    quietAfterSec: () => quietAfterSec,
    createWorktree: async () => {
      throw new Error('not used')
    },
    steps,
    ...(stepCeilingMs ? { stepCeilingMs } : {})
  })
  managers.push(manager)
  return { manager, steps, calls, drafts }
}

afterEach(() => {
  for (const m of managers.splice(0)) m.disposeAll()
  ptys.length = 0
})

const flush = () => new Promise((r) => setTimeout(r, 10))

describe('something written that the agent did not get yet', () => {
  /** A pane whose first turn is over, back at this prompt. */
  async function back(kind: DetectedAgent['kind'] = 'gemini', start: () => Promise<void> | void = () => undefined) {
    let turn = 0
    const { manager, drafts } = setup(agent(kind, 'output'), () => (turn++ === 0 ? undefined : start()))
    const { id } = await manager.create({ agent: kind, cols: 80, rows: 24 })
    const pty = ptys[0]!
    manager.write(id, 'one\r')
    await flush()
    pty.data('done\r\n> ')
    await vi.waitUntil(() => manager.get(id)!.status.state === 'idle')
    drafts.length = 0
    return { manager, drafts, id, pty }
  }

  it.each([
    ['sent', ['\r']],
    ['deleted', ['\x7f', '\x7f', '\x7f']],
    ['cancelled', ['\x03']]
  ])('is known while the pane is idle, once, until it is %s', async (_, after) => {
    const { manager, drafts, id, pty } = await back()
    for (const key of 'two') {
      manager.write(id, key)
      pty.data(key)
    }
    expect([manager.get(id)!.status.state, manager.get(id)!.draft, drafts]).toEqual(['idle', true, [true]])
    for (const key of after) manager.write(id, key)
    await vi.waitUntil(() => manager.get(id)!.draft === false)
    expect(drafts).toEqual([true, false])
  })

  it('is so also when it was sent and waits for its snapshot', async () => {
    const gate = deferred()
    const { manager, id, pty } = await back('gemini', () => gate.promise)
    manager.write(id, 'two\r')
    await flush()
    expect([pty.write.mock.lastCall, manager.get(id)!.draft]).toEqual([['one\r'], true])
    gate.resolve()
    await vi.waitUntil(() => manager.get(id)!.draft === false)
    expect(pty.write.mock.lastCall).toEqual(['two\r'])
  })

  it('is no click, no arrow key and no answer to a question', async () => {
    const { manager, drafts, id, pty } = await back()
    for (const data of ['\x1b[I', '\x1b[<0;10;10M', '\x1b[A']) manager.write(id, data)
    pty.data('\r\nDo you want to proceed? (y/n) ')
    await vi.waitUntil(() => manager.get(id)!.status.state === 'waiting')
    manager.write(id, 'y')
    expect([manager.get(id)!.draft ?? false, drafts]).toEqual([false, []])
  })

  it('is over when the prompt is back with nothing behind it, as after a key that ended a program', async () => {
    const { manager, drafts, id, pty } = await back('shell')
    manager.write(id, 'q')
    expect(manager.get(id)!.draft).toBe(true)
    pty.data('\r\nuser@host $ ')
    await vi.waitUntil(() => manager.get(id)!.draft === false)
    expect(drafts).toEqual([true, false])
  })
})

describe('step names from terminal input', () => {
  it.each([
    { chunks: ['fix\x1b[D\x1b[A it\r'], name: 'fix it' },
    { chunks: ['a\x1b[H\x1b[F\x1b[3~\x1bOH\x1bOFb\r'], name: 'ab' },
    { chunks: ['p\x1b', '[20', '0~asted text\x1b[201', '~\r'], name: 'pasted text' },
    { chunks: ['\x1b', 'Open it\r'], name: 'Open it' },
    { chunks: ['\x1bOpen it\r'], name: 'Open it' },
    { chunks: ['\x1b', 'O', 'p', 'e', 'n\r'], name: 'Open' },
    { chunks: ['\x1b', '[', 'D', 'a\x1b', 'O', 'A', 'bc\r'], name: 'abc' },
    { chunks: ['\x1bO', 'a\r'], name: 'Oa' },
    { chunks: ['\x1b', '[200~pasted\x1b[201~\r'], name: 'pasted' },
    { chunks: ['test\x1b[', '1;5D\x1bO', 'A!\r'], name: 'test!' },
    { chunks: ['ab\x7f\x1b[', '\x03', 'new [text]\r'], name: 'new [text]' },
    { chunks: ['\x1b[M!! abc\r'], name: 'abc' },
    { chunks: ['\x1b[M!', '! abc\r'], name: 'abc' },
    { chunks: ['\x1b]4;1;rgb:ff/00/00\x07abc\r'], name: 'abc' },
    { chunks: ['\x1b]4;1;rgb:', 'ff/00/00\x1b', '\\abc\r'], name: 'abc' },
    { chunks: ['\x1bP1$r0m\x1b\\abc\r'], name: 'abc' },
    { chunks: ['\x1bP1$r0m\x1b', '\\abc\r'], name: 'abc' },
    { chunks: ['\x1bb', 'rest\r'], name: 'rest' },
    { chunks: ['\x1b', 'b', 'rest\r'], name: 'rest' },
    { chunks: ['ab\x03new\r'], name: 'new' },
    { chunks: ['ab', 'cd\x03new\r'], name: 'new' }
  ])('filters controls only from the label "$name"', async ({ chunks, name }) => {
    const { manager, steps } = setup(agent('gemini', 'output'), () => {})
    const info = await manager.create({ agent: 'gemini', cols: 80, rows: 24 })
    for (const chunk of chunks) manager.write(info.id, chunk)
    await flush()
    expect(steps.start.mock.calls[0]?.[3]).toBe(name)
    expect(manager.lastPrompt(info.id)).toBe(name)
    expect(ptys[0]!.write.mock.calls.map(([data]) => data).join('')).toBe(chunks.join(''))
  })
})

describe('the name of a step that opens while the next prompt is being typed', () => {
  it('is that prompt, although its echo already looked like work', async () => {
    const { manager, steps } = setup(agent('gemini', 'output'), () => {})
    const info = await manager.create({ agent: 'gemini', cols: 80, rows: 24 })
    const pty = ptys[0]!
    manager.write(info.id, 'build the header\r')
    await flush()
    pty.data('done\r\n> ')
    await vi.waitUntil(() => steps.end.mock.calls.length === 1)

    for (const key of 'add a cart') {
      manager.write(info.id, key)
      pty.data(key)
    }
    await flush()
    expect(steps.start.mock.calls.map((call) => call[3])).toEqual(['build the header', 'A prompt that was not sent'])
    expect(manager.get(info.id)!.status.state).toBe('idle')
    manager.write(info.id, '\r')
    expect(steps.relabel.mock.calls).toEqual([[info.id, 'add a cart']])
    // What is typed while the agent works on it belongs to that turn.
    manager.write(info.id, 'and make it blue\r')
    expect(steps.relabel).toHaveBeenCalledTimes(1)
  })
})

describe('a prompt being typed for an agent that waits for one', () => {
  /** A pane whose first turn is over, back at its prompt, with the next one typed and echoed. */
  async function typed(screen = '> ', quietAfterSec?: number) {
    const { manager, steps, calls } = setup(agent('gemini', 'output'), () => undefined, undefined, quietAfterSec)
    const ahead = vi.fn(() => undefined)
    Object.assign(steps, { ahead })
    const { id } = await manager.create({ agent: 'gemini', cols: 80, rows: 24 })
    const pty = ptys[0]!
    manager.write(id, 'one\r')
    await flush()
    pty.data(`done\r\n${screen}`)
    await vi.waitUntil(() => steps.end.mock.calls.length === 1, { timeout: 5000 })
    manager.write(id, 'two')
    pty.data('two')
    await flush()
    return { manager, steps, calls, ahead, id, pty }
  }

  it('is announced, and its step starts with the Enter, under its own name', async () => {
    const { manager, steps, ahead, id, pty } = await typed()
    expect(ahead.mock.calls).toEqual([[id, 'gemini', '/tmp']])
    expect(steps.start).toHaveBeenCalledTimes(1)
    expect(steps.end.mock.calls).toEqual([[id, true]])
    manager.write(id, '\r')
    await flush()
    expect(steps.start.mock.calls.slice(1)).toEqual([[id, 'gemini', '/tmp', 'two', true]])
    expect(steps.relabel).not.toHaveBeenCalled()
    expect(pty.write.mock.lastCall).toEqual(['\r'])
  })

  it('ends without a start when it is not sent', async () => {
    const { steps, ahead } = await typed('> ', 1)
    await vi.waitUntil(() => steps.end.mock.calls.length === 2, { timeout: 5000 })
    expect([ahead.mock.calls.length, steps.start.mock.calls.length]).toEqual([1, 1])
  })

  it('is a turn from the start in a pane that is only silent', async () => {
    const { steps, ahead, id } = await typed('ready', 1)
    expect(ahead).not.toHaveBeenCalled()
    expect(steps.end.mock.calls[0]).toEqual([id, false])
    expect(steps.start.mock.calls[1]).toEqual([id, 'gemini', '/tmp', 'A prompt that was not sent', false])
  })

  it('starts under the name of the prompt before when the agent goes on by itself', async () => {
    const { steps, id, pty } = await typed()
    pty.data('\r\nWorking (3s, esc to interrupt)')
    await vi.waitUntil(() => steps.start.mock.calls.length === 2, { timeout: 5000 })
    expect(steps.start.mock.calls[1]).toEqual([id, 'gemini', '/tmp', 'one', false])
  })
})

describe('an Enter while the step of a prompt being typed still opens', () => {
  /** A pane whose first turn is over, with the next prompt typed and echoed. Its snapshot runs until `gate`. */
  async function typed(stepCeilingMs?: number, quietAfterSec?: number) {
    const gate = deferred()
    let turn = 0
    const { manager, steps, calls } = setup(agent('gemini', 'output'), () => (turn++ === 0 ? undefined : gate.promise), stepCeilingMs, quietAfterSec)
    const { id } = await manager.create({ agent: 'gemini', cols: 80, rows: 24 })
    const pty = ptys[0]!
    manager.write(id, 'one\r')
    await flush()
    pty.data('done\r\n> ')
    await vi.waitUntil(() => steps.end.mock.calls.length === 1)
    pty.write.mockClear()
    manager.write(id, 'two')
    pty.data('two')
    await flush()
    expect(steps.start).toHaveBeenCalledTimes(2)
    const written = (): string[] => pty.write.mock.calls.map(([data]) => data as string)
    return { manager, steps, calls, id, pty, gate, written }
  }

  it.each([
    ['a key', ['\r']],
    ['a paste that ends with it', [' and more\nlast line\r']],
    ['behind a Ctrl-C, in one piece', ['\x03three\r']]
  ])('waits for that snapshot, and what follows stays behind it: %s', async (_, pieces) => {
    const { manager, steps, id, gate, written } = await typed()
    for (const piece of [...pieces, 'next', '\r']) manager.write(id, piece)
    await flush()
    expect(written().join('')).toBe(pieces[0]!.startsWith('\x03') ? 'two\x03' : 'two')
    gate.resolve()
    await vi.waitUntil(() => written().join('').endsWith('next\r'))
    expect(written().join('')).toBe(['two', ...pieces, 'next', '\r'].join(''))
    expect(steps.start).toHaveBeenCalledTimes(2)
  })

  it('goes on after the same time and with the same words as before when the snapshot does not come', async () => {
    const { manager, steps, id, written } = await typed(60)
    manager.write(id, '\r')
    await flush()
    expect(written()).toEqual(['two'])
    await vi.waitUntil(() => written().length === 2)
    expect(steps.unprotected.mock.calls).toEqual([[id, expect.stringContaining('the opening snapshot was still running after')]])
    // An answer to a question of the agent in this turn does not wait again.
    manager.write(id, 'y\r')
    expect(written()).toEqual(['two', '\r', 'y\r'])
    expect(steps.unprotected).toHaveBeenCalledTimes(1)
  })

  it('does not wait at all once the snapshot is there', async () => {
    const { manager, steps, id, gate, written } = await typed()
    gate.resolve()
    await flush()
    manager.write(id, '\r')
    expect(written()).toEqual(['two', '\r'])
    expect(steps.relabel.mock.calls).toEqual([[id, 'two']])
    expect(manager.get(id)!.status.state).toBe('working')
  })

  it('is dropped by Ctrl-C, and the next prompt has a step with its own name', async () => {
    const { manager, steps, id, gate, written } = await typed()
    manager.write(id, '\r')
    manager.write(id, '\x03')
    manager.write(id, 'three')
    manager.write(id, '\r')
    gate.resolve()
    await vi.waitUntil(() => written().at(-1) === '\r')
    expect(written()).toEqual(['two', '\x03', 'three', '\r'])
    expect(steps.start.mock.calls.at(-1)?.[3]).toBe('three')
  })

  it('never comes: the step closes when the typing has stopped, and when the program ends', async () => {
    const { manager, steps, id, gate } = await typed(undefined, 1)
    gate.resolve()
    await vi.waitUntil(() => steps.end.mock.calls.length === 2, { timeout: 4000 })
    expect(steps.relabel).not.toHaveBeenCalled()
    // More of the same prompt opens it again.
    manager.write(id, ' more')
    ptys[0]!.data(' more')
    await flush()
    expect(steps.start).toHaveBeenCalledTimes(3)
    ptys[0]!.exit()
    await flush()
    expect(steps.end).toHaveBeenCalledTimes(3)
  })

  it('after a pause opens a step of its own, and what is typed while the agent works does not rename that', async () => {
    const { manager, steps, id, gate } = await typed(undefined, 1)
    gate.resolve()
    await vi.waitUntil(() => steps.end.mock.calls.length === 2, { timeout: 4000 })
    manager.write(id, '\r')
    await flush()
    expect(steps.start.mock.calls.at(-1)?.[3]).toBe('two')
    manager.write(id, 'also this\r')
    expect(steps.relabel).not.toHaveBeenCalled()
  })

  it('is about the prompt before as long as the agent goes on by itself', async () => {
    const { manager, steps, id, pty, gate } = await typed()
    await new Promise((r) => setTimeout(r, 1100))
    pty.data('Reading files')
    expect(manager.get(id)!.status.state).toBe('working')
    expect(steps.relabel.mock.calls).toEqual([[id, 'one']])
    // That step stays when the Enter is taken back, so it gets the name of the prompt that is sent.
    manager.write(id, '\r')
    manager.write(id, '\x03')
    manager.write(id, 'three\r')
    gate.resolve()
    await vi.waitUntil(() => pty.write.mock.calls.at(-1)?.[0] === 'three\r')
    expect(steps.relabel.mock.calls.map((call) => call[1])).toEqual(['one', 'two', 'three'])
    expect(steps.start).toHaveBeenCalledTimes(2)
  })

  it('is not needed for a pane that only draws itself again in another size', async () => {
    const { manager, steps } = setup(agent('gemini', 'output'), () => {}, undefined, 1)
    const { id } = await manager.create({ agent: 'gemini', cols: 80, rows: 24 })
    await vi.waitUntil(() => manager.get(id)!.status.state === 'quiet', { timeout: 4000 })
    manager.resize(id, 90, 30)
    ptys[0]!.data('the same screen')
    expect(manager.get(id)!.status.state).toBe('quiet')
    await flush()
    expect(steps.start).not.toHaveBeenCalled()
  })

  it('without any text belongs to the prompt before', async () => {
    const { manager, steps, id, gate } = await typed()
    gate.resolve()
    await flush()
    for (const key of ['\x7f', '\x7f', '\x7f', '\r']) manager.write(id, key)
    expect(steps.relabel.mock.calls).toEqual([[id, 'one']])
  })
})

describe('recording the folder when a pane opens', () => {
  it('asks for it with the folder of an agent pane, never for a terminal', async () => {
    const { manager, steps, calls } = setup(agent('gemini', 'output'), () => {})
    const info = await manager.create({ agent: 'gemini', cols: 80, rows: 24, cwd: '/tmp/project' })
    expect(steps.prepare.mock.calls).toEqual([[info.id, '/tmp/project']])
    expect(calls).toEqual([])
    expect(steps.release).not.toHaveBeenCalled()
    manager.remove(info.id)
    expect(steps.release.mock.calls).toEqual([[info.id]])

    const terminal = setup(agent('shell', 'output'), () => {})
    await terminal.manager.create({ agent: 'shell', cols: 80, rows: 24 })
    expect(terminal.steps.prepare).not.toHaveBeenCalled()
  })
})

describe('a snapshot that takes too long', () => {
  it('holds only the first prompt; the next ones wait again once it is through', async () => {
    const gate = deferred()
    const { manager, steps } = setup(agent('gemini', 'output'), () => gate.promise, 300)
    const info = await manager.create({ agent: 'gemini', cols: 80, rows: 24 })
    const pty = ptys[0]!
    const enters = (): number => pty.write.mock.calls.filter(([data]) => data === '\r').length
    const endTurn = (): void => pty.data('\r\n> ')

    manager.write(info.id, 'one')
    manager.write(info.id, '\r')
    await flush()
    expect(enters()).toBe(0)
    await vi.waitUntil(() => enters() === 1)
    expect(steps.unprotected.mock.calls[0]?.[1]).toContain('still running after')
    endTurn()
    await vi.waitUntil(() => steps.end.mock.calls.length === 1)

    const pressed = Date.now()
    manager.write(info.id, 'two')
    manager.write(info.id, '\r')
    await vi.waitUntil(() => enters() === 2)
    expect(Date.now() - pressed).toBeLessThan(250)
    expect(steps.unprotected.mock.calls[1]?.[1]).toContain('earlier prompt')
    endTurn()
    await vi.waitUntil(() => steps.end.mock.calls.length === 2)

    gate.resolve()
    await flush()
    const slow = deferred()
    steps.start.mockImplementation(() => slow.promise)
    manager.write(info.id, 'three')
    manager.write(info.id, '\r')
    await flush()
    expect(enters()).toBe(2)
    slow.resolve()
    await vi.waitUntil(() => enters() === 3)
    expect(steps.unprotected).toHaveBeenCalledTimes(2)
  })
})

describe('finding 8: the opening snapshot comes before submitted input', () => {
  it('holds Enter back until the step start has finished', async () => {
    const gate = deferred()
    const { manager, steps } = setup(agent('gemini', 'output'), () => gate.promise)
    const info = await manager.create({ agent: 'gemini', cols: 80, rows: 24 })
    const pty = ptys[0]!

    manager.write(info.id, 'build it')
    expect(pty.write).toHaveBeenCalledWith('build it')
    manager.write(info.id, '\r')
    manager.write(info.id, 'more')
    await flush()

    expect(steps.start).toHaveBeenCalledTimes(1)
    expect(steps.start.mock.calls[0]?.[3]).toBe('build it')
    expect(pty.write).not.toHaveBeenCalledWith('\r')
    expect(pty.write).not.toHaveBeenCalledWith('more')

    gate.resolve()
    await flush()

    expect(pty.write.mock.calls.map((c) => c[0])).toEqual(['build it', '\r', 'more'])
    expect(steps.start).toHaveBeenCalledTimes(1)
  })

  it('still delivers the input if the snapshot fails', async () => {
    const gate = deferred()
    const { manager } = setup(agent('gemini', 'output'), () => gate.promise)
    const info = await manager.create({ agent: 'gemini', cols: 80, rows: 24 })
    manager.write(info.id, 'go')
    manager.write(info.id, '\r')
    gate.reject(new Error('index.lock'))
    await flush()
    expect(ptys[0]!.write).toHaveBeenCalledWith('\r')
  })

  it('types ordinary keys straight through without waiting', async () => {
    const gate = deferred()
    const { manager, steps } = setup(agent('gemini', 'output'), () => gate.promise)
    const info = await manager.create({ agent: 'gemini', cols: 80, rows: 24 })
    manager.write(info.id, 'a')
    manager.write(info.id, 'b')
    expect(ptys[0]!.write).toHaveBeenCalledTimes(2)
    expect(steps.start).not.toHaveBeenCalled()
  })
})

describe('finding 16: Claude Code steps follow hooks, not status changes', () => {
  it('keeps a permission prompt inside one step and ends it on Stop', async () => {
    const { manager, steps } = setup(agent('claude', 'hooks'), () => {})
    const info = await manager.create({ agent: 'claude', cols: 80, rows: 24 })

    manager.onHook(info.id, 'UserPromptSubmit', { prompt: 'refactor the parser' })
    await flush()
    expect(steps.start).toHaveBeenCalledTimes(1)
    expect(steps.start.mock.calls[0]?.[3]).toBe('refactor the parser')

    manager.onHook(info.id, 'Notification', { message: 'Claude needs your permission to use Bash' })
    expect(manager.get(info.id)?.status.state).toBe('waiting')
    manager.onHook(info.id, 'PreToolUse', {})
    expect(manager.get(info.id)?.status.state).toBe('working')
    manager.onHook(info.id, 'PostToolUse', {})
    await flush()
    expect(steps.start).toHaveBeenCalledTimes(1)
    expect(steps.end).not.toHaveBeenCalled()

    manager.onHook(info.id, 'Stop', {})
    await flush()
    expect(steps.end).toHaveBeenCalledTimes(1)

    manager.onHook(info.id, 'UserPromptSubmit', { prompt: 'next' })
    await flush()
    expect(steps.start).toHaveBeenCalledTimes(2)
  })

  it('opens the step on Enter before the prompt is delivered, then adopts the hook label', async () => {
    const gate = deferred()
    const { manager, steps } = setup(agent('claude', 'hooks'), () => gate.promise)
    const info = await manager.create({ agent: 'claude', cols: 80, rows: 24 })
    const pty = ptys[0]!

    manager.write(info.id, 'fix the bug')
    manager.write(info.id, '\r')
    await flush()
    expect(steps.start).toHaveBeenCalledTimes(1)
    expect(pty.write).not.toHaveBeenCalledWith('\r')
    gate.resolve()
    await flush()
    expect(pty.write).toHaveBeenCalledWith('\r')

    manager.onHook(info.id, 'UserPromptSubmit', { prompt: 'fix the bug please' })
    await flush()
    expect(steps.start).toHaveBeenCalledTimes(1)
    expect(steps.relabel).toHaveBeenCalledWith(info.id, 'fix the bug please')
  })

  it('does not open a step for a slash command', async () => {
    const { manager, steps } = setup(agent('claude', 'hooks'), () => {})
    const info = await manager.create({ agent: 'claude', cols: 80, rows: 24 })
    manager.onHook(info.id, 'SessionStart', {})
    manager.write(info.id, '/help')
    manager.write(info.id, '\r')
    await flush()
    expect(steps.start).not.toHaveBeenCalled()
    expect(ptys[0]!.write).toHaveBeenCalledWith('\r')
  })

  it('keeps status-based steps for other agents', async () => {
    const { manager, steps } = setup(agent('gemini', 'output'), () => {})
    const info = await manager.create({ agent: 'gemini', cols: 80, rows: 24 })
    manager.write(info.id, 'x')
    manager.write(info.id, '\r')
    await flush()
    expect(steps.start).toHaveBeenCalledTimes(1)
    expect(manager.get(info.id)?.status.state).toBe('working')
  })
})

describe('finding 4: a slow opening snapshot does not hold the terminal forever', () => {
  it('releases Enter after the ceiling and records the step as unprotected', async () => {
    const never = deferred()
    const { manager, steps } = setup(agent('gemini', 'output'), () => never.promise, 60)
    const info = await manager.create({ agent: 'gemini', cols: 80, rows: 24 })
    manager.write(info.id, 'go')
    manager.write(info.id, '\r')
    await flush()
    expect(ptys[0]!.write).not.toHaveBeenCalledWith('\r')

    await new Promise((r) => setTimeout(r, 120))

    expect(ptys[0]!.write).toHaveBeenCalledWith('\r')
    expect(steps.unprotected).toHaveBeenCalledTimes(1)
    expect(steps.unprotected.mock.calls[0]?.[1]).toMatch(/still running/)
    expect(steps.end).not.toHaveBeenCalled()
  })

  it('does not mark a step unprotected when the snapshot finishes in time', async () => {
    const { manager, steps } = setup(agent('gemini', 'output'), () => {}, 200)
    const info = await manager.create({ agent: 'gemini', cols: 80, rows: 24 })
    manager.write(info.id, 'go')
    manager.write(info.id, '\r')
    await new Promise((r) => setTimeout(r, 300))
    expect(steps.unprotected).not.toHaveBeenCalled()
    expect(ptys[0]!.write).toHaveBeenCalledWith('\r')
  })
})

describe('finding 6: Claude uses status boundaries until its first hook, and no timer ends a turn', () => {
  it('opens a step on Enter before any hook has arrived, and never ends it by timer', async () => {
    vi.useFakeTimers()
    try {
      const { manager, steps } = setup(agent('claude', 'hooks'), () => {})
      const info = await manager.create({ agent: 'claude', cols: 80, rows: 24 })
      manager.write(info.id, 'refactor')
      manager.write(info.id, '\r')
      await vi.advanceTimersByTimeAsync(5)
      expect(steps.start).toHaveBeenCalledTimes(1)
      // Past the old 15 second fallback timer, well inside the quiet limit.
      await vi.advanceTimersByTimeAsync(40_000)
      expect(manager.get(info.id)?.status.state).toBe('working')
      expect(steps.end).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('after the first hook, the hooks decide: a working turn stays one step', async () => {
    vi.useFakeTimers()
    try {
      const { manager, steps } = setup(agent('claude', 'hooks'), () => {})
      const info = await manager.create({ agent: 'claude', cols: 80, rows: 24 })
      manager.onHook(info.id, 'SessionStart', {})
      manager.onHook(info.id, 'UserPromptSubmit', { prompt: 'work' })
      await vi.advanceTimersByTimeAsync(40_000)
      expect(steps.start).toHaveBeenCalledTimes(1)
      expect(steps.end).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('findings 13 and 14: queued input is cancelled by removal and by Ctrl-C', () => {
  it('does not open a checkpoint for a queued submit after the session was removed', async () => {
    const gate = deferred()
    const { manager, steps } = setup(agent('gemini', 'output'), () => gate.promise)
    const info = await manager.create({ agent: 'gemini', cols: 80, rows: 24 })
    manager.write(info.id, 'one')
    manager.write(info.id, '\r')
    manager.write(info.id, 'two')
    manager.write(info.id, '\r')
    await flush()
    expect(steps.start).toHaveBeenCalledTimes(1)

    manager.remove(info.id)
    gate.resolve()
    await flush()

    expect(steps.start).toHaveBeenCalledTimes(1)
    expect(steps.end).toHaveBeenCalledTimes(1)
    expect(ptys[0]!.write).not.toHaveBeenCalledWith('\r')
  })

  it('lets Ctrl-C through at once and cancels the pending submit', async () => {
    const gate = deferred()
    const { manager, steps } = setup(agent('gemini', 'output'), () => gate.promise)
    const info = await manager.create({ agent: 'gemini', cols: 80, rows: 24 })
    manager.write(info.id, 'oops')
    manager.write(info.id, '\r')
    manager.write(info.id, 'after')
    await flush()
    expect(ptys[0]!.write).not.toHaveBeenCalledWith('\r')

    manager.write(info.id, '\x03')
    expect(ptys[0]!.write).toHaveBeenCalledWith('\x03')

    gate.resolve()
    await flush()

    const written = ptys[0]!.write.mock.calls.map((c) => c[0])
    expect(written).toEqual(['oops', '\x03'])
    // The unused checkpoint is closed.
    expect(steps.end).toHaveBeenCalledTimes(1)
  })
})

describe('menu keys after the hooks are known', () => {
  it('does not open a step for an Enter that is not a prompt; the awaited hook does', async () => {
    const { manager, steps } = setup(agent('claude', 'hooks'), () => {})
    const info = await manager.create({ agent: 'claude', cols: 80, rows: 24 })
    manager.onHook(info.id, 'SessionStart', {})
    manager.write(info.id, '\x1b[B')
    manager.write(info.id, '\r')
    await flush()
    expect(steps.start).not.toHaveBeenCalled()
    expect(ptys[0]!.write).toHaveBeenCalledWith('\r')

    await manager.onHook(info.id, 'UserPromptSubmit', { prompt: 'real prompt' })
    expect(steps.start).toHaveBeenCalledTimes(1)
    expect(steps.start.mock.calls[0]?.[3]).toBe('real prompt')
  })
})

describe('the first hook waits for a baseline that an Enter already started', () => {
  it('holds the UserPromptSubmit answer until the opening snapshot exists', async () => {
    const gate = deferred()
    const { manager, steps } = setup(agent('claude', 'hooks'), () => gate.promise)
    const info = await manager.create({ agent: 'claude', cols: 80, rows: 24 })
    manager.write(info.id, 'build it')
    manager.write(info.id, '\r') // no hook seen yet: the output-based path starts the step
    await flush()
    expect(steps.start).toHaveBeenCalledTimes(1)

    let answered = false
    const answer = Promise.resolve(manager.onHook(info.id, 'UserPromptSubmit', { prompt: 'build it please' })).then(() => {
      answered = true
    })
    await flush()
    expect(answered).toBe(false)
    expect(steps.relabel).toHaveBeenCalledWith(info.id, 'build it please')
    expect(steps.start).toHaveBeenCalledTimes(1)

    gate.resolve()
    await answer
    expect(answered).toBe(true)
  })
})
