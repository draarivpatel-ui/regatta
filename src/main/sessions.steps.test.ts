// Tests for how SessionManager drives checkpoint steps: the opening snapshot comes before submitted input
// reaches the agent (finding 8), and Claude Code steps follow hook events, not status changes (finding 16).

import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { DetectedAgent } from '../shared/types'
import { Checkpoints } from './checkpoints'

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
    version: kind === 'copilot' ? 'GitHub Copilot CLI 1.0.129.' : null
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
  const output: unknown[] = []
  const steps = {
    prepare: vi.fn(),
    release: vi.fn(),
    start: vi.fn((...args: unknown[]) => {
      calls.push('start')
      return start(...args)
    }),
    end: vi.fn((..._: unknown[]) => {
      calls.push('end')
    }),
    answered: vi.fn(),
    relabel: vi.fn(),
    unprotected: vi.fn()
  }
  const manager = new SessionManager({
    env: () => ({}),
    agents: () => [a],
    hooks: { claudeSettings: () => '{}', codexArgs: () => [], copilotPlugin: () => ({ dir: '/tmp/regatta-copilot-test-plugin', cleanup: () => {} }) } as never,
    workspaceRoot: () => '/tmp',
    emit: (channel, payload) => {
      if (channel === 'session:data') output.push(payload)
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
  return { manager, steps, calls, drafts, output }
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
    expect([manager.get(id)!.status.state, manager.get(id)!.draft, drafts]).toEqual(['quiet', true, [true]])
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
    expect(drafts).toEqual([])
    // Like a prompt it is one only until the snapshot is there.
    manager.write(id, 'y')
    await flush()
    expect([pty.write.mock.lastCall, manager.get(id)!.draft]).toEqual([['y'], false])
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

describe('multiline paste', () => {
  it('keeps the draft until Enter and waits for its snapshot only then', async () => {
    const gate = deferred()
    const { manager, steps } = setup(agent('codex', 'notify'), () => gate.promise)
    const { id } = await manager.create({ agent: 'codex', cols: 80, rows: 24 })
    const pty = ptys[0]!
    const chunks = ['\x1b[20', '0~fix it\r', 'keep tests\x1b[201', '~']
    for (const chunk of chunks) manager.write(id, chunk)
    await flush()
    expect(steps.start).not.toHaveBeenCalled()
    expect(pty.write.mock.calls.flat()).toEqual(chunks)
    expect(manager.get(id)).toMatchObject({ draft: true, status: { state: 'starting' } })
    expect(manager.lastPrompt(id)).toBe('')
    manager.write(id, '\r')
    await flush()
    expect(steps.start.mock.calls[0]?.[3]).toBe('fix it\nkeep tests')
    expect(pty.write.mock.calls.flat()).toEqual(chunks)
    gate.resolve()
    await vi.waitUntil(() => manager.get(id)?.draft === false)
    expect(pty.write.mock.calls.flat()).toEqual([...chunks, '\r'])
    expect(manager.lastPrompt(id)).toBe('fix it\nkeep tests')
    expect(steps.start).toHaveBeenCalledTimes(1)
  })

  it('distinguishes a final Enter in the same write from pasted line breaks', async () => {
    const { manager, steps } = setup(agent('gemini', 'output'), () => {})
    const { id } = await manager.create({ agent: 'gemini', cols: 80, rows: 24 })
    const data = 'prefix \x1b[200~one\r\ntwo\nthree\x1b[201~!\r'
    manager.write(id, data)
    await flush()
    expect(manager.lastPrompt(id)).toBe('prefix one\ntwo\nthree!')
    expect(steps.start).toHaveBeenCalledTimes(1)
    expect(ptys[0]!.write).toHaveBeenCalledWith(data)
  })
})

describe('output for the window', () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  async function pane(manager: ReturnType<typeof setup>['manager']) {
    const { id } = await manager.create({ agent: 'gemini', cols: 80, rows: 24 })
    return { id, pty: ptys.at(-1)! }
  }

  it('sends what follows a key as soon as it pauses, with the output before it, and then collects again', async () => {
    const { manager, output } = setup(agent('gemini', 'output'), () => undefined)
    const { id, pty } = await pane(manager)
    pty.data('log\r\n')
    manager.write(id, 'a')
    pty.data('a')
    await vi.advanceTimersByTimeAsync(1)
    expect(output).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(output).toEqual([{ id, data: 'log\r\na', end: 6 }])
    pty.data('b')
    await vi.advanceTimersByTimeAsync(7)
    pty.data('c')
    expect(output).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(output.slice(1)).toEqual([{ id, data: 'bc', end: 8 }])
    expect(manager.snapshot(id)).toEqual({ data: 'log\r\nabc', end: 8 })
    await vi.advanceTimersByTimeAsync(50)
    expect(output).toHaveLength(2)
  })

  it('still sends the echo early when older output went out after the key', async () => {
    const { manager, output } = setup(agent('gemini', 'output'), () => undefined)
    const { id, pty } = await pane(manager)
    pty.data('log')
    await vi.advanceTimersByTimeAsync(7)
    manager.write(id, 'a')
    await vi.advanceTimersByTimeAsync(1)
    expect(output).toEqual([{ id, data: 'log', end: 3 }])
    pty.data('a')
    await vi.advanceTimersByTimeAsync(2)
    expect(output.slice(1)).toEqual([{ id, data: 'a', end: 4 }])
  })

  it('keeps a screen in one piece that a program writes in several parts after a key', async () => {
    const { manager, output } = setup(agent('gemini', 'output'), () => undefined)
    const { id, pty } = await pane(manager)
    manager.write(id, 'a')
    pty.data('\x1b[2J')
    await vi.advanceTimersByTimeAsync(1)
    pty.data('text')
    await vi.advanceTimersByTimeAsync(1)
    pty.data('> a')
    await vi.advanceTimersByTimeAsync(1)
    expect(output).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(output).toEqual([{ id, data: '\x1b[2Jtext> a', end: 11 }])
  })

  it('waits no longer than the timer for output that does not pause after a key', async () => {
    const { manager, output } = setup(agent('gemini', 'output'), () => undefined)
    const { id, pty } = await pane(manager)
    manager.write(id, 'a')
    for (let i = 0; i < 8; i++) {
      pty.data('x')
      await vi.advanceTimersByTimeAsync(1)
    }
    expect(output).toEqual([{ id, data: 'x'.repeat(8), end: 8 }])
  })

  it('keeps a long redraw after a key in one piece, also when its reads come slowly', async () => {
    const { manager, output } = setup(agent('gemini', 'output'), () => undefined)
    const { id, pty } = await pane(manager)
    manager.write(id, 'a')
    // Reads of 1024 bytes, the first without the start of a character that was split.
    pty.data('─'.repeat(341))
    await vi.advanceTimersByTimeAsync(3)
    pty.data('─'.repeat(341) + 'xx')
    await vi.advanceTimersByTimeAsync(2)
    pty.data('> a')
    expect(output).toEqual([])
    await vi.advanceTimersByTimeAsync(2)
    expect(output).toEqual([{ id, data: '─'.repeat(682) + 'xx> a', end: 687 }])
    await vi.advanceTimersByTimeAsync(50)
    expect(output).toHaveLength(1)
  })

  it.each([[1020, 2], [1021, 8]])('sends a read of %i bytes after a key in %i ms', async (bytes, ms) => {
    const { manager, output } = setup(agent('gemini', 'output'), () => undefined)
    const { id, pty } = await pane(manager)
    manager.write(id, 'a')
    // Bytes count, not characters.
    const data = '─'.repeat(300) + 'x'.repeat(bytes - 900)
    pty.data(data)
    await vi.advanceTimersByTimeAsync(ms - 1)
    expect(output).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(output).toEqual([{ id, data, end: data.length }])
  })

  it('keeps to the timer after input that no person typed', async () => {
    const { manager, output } = setup(agent('gemini', 'output'), () => undefined)
    const { id, pty } = await pane(manager)
    for (const send of [() => manager.write(id, 'x', false), () => manager.write(id, '\x1b[1;1R')]) {
      output.length = 0
      send()
      pty.data('y')
      await vi.advanceTimersByTimeAsync(7)
      expect(output).toEqual([])
      await vi.advanceTimersByTimeAsync(1)
      expect(output).toHaveLength(1)
    }
  })

  it('leaves the timer of other panes alone', async () => {
    const { manager, output } = setup(agent('gemini', 'output'), () => undefined)
    const a = await pane(manager)
    const b = await pane(manager)
    b.pty.data('b')
    await vi.advanceTimersByTimeAsync(5)
    manager.write(a.id, 'x')
    b.pty.data('b')
    a.pty.data('x')
    await vi.advanceTimersByTimeAsync(2)
    expect(output).toEqual([{ id: a.id, data: 'x', end: 1 }])
    await vi.advanceTimersByTimeAsync(1)
    expect(output.slice(1)).toEqual([{ id: b.id, data: 'bb', end: 2 }])
  })

  it('sends the last output once, before the exit', async () => {
    const { manager, output } = setup(agent('gemini', 'output'), () => undefined)
    const { id, pty } = await pane(manager)
    manager.write(id, 'q')
    pty.data('bye')
    pty.exit()
    expect(output).toEqual([{ id, data: 'bye', end: 3 }])
    await vi.advanceTimersByTimeAsync(50)
    expect(output).toHaveLength(1)
  })

  it('sees the question that an answered key brings up', async () => {
    const { manager } = setup(agent('gemini', 'output'), () => undefined)
    const { id, pty } = await pane(manager)
    manager.write(id, 'a')
    pty.data('Apply patch? [y/N]')
    await vi.advanceTimersByTimeAsync(121)
    expect(manager.list()[0]!.status.state).toBe('waiting')
  })

  it('sends nothing of a pane that was closed', async () => {
    const { manager, output } = setup(agent('gemini', 'output'), () => undefined)
    const { id, pty } = await pane(manager)
    manager.write(id, 'q')
    pty.data('held')
    manager.remove(id)
    // The agent still says goodbye after the hangup.
    pty.data('bye')
    await vi.advanceTimersByTimeAsync(50)
    pty.exit()
    expect(output).toEqual([])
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
    expect(steps.start.mock.calls.map((call) => call[3])).toEqual(['build the header', 'Between two prompts'])
    expect(manager.get(info.id)!.status.state).toBe('quiet')
    manager.write(info.id, '\r')
    expect(steps.relabel.mock.calls).toEqual([[info.id, 'add a cart']])
    // What is typed while the agent works on it belongs to that turn.
    manager.write(info.id, 'and make it blue\r')
    expect(steps.relabel).toHaveBeenCalledTimes(1)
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
    expect(steps.relabel.mock.calls.at(-1)).toEqual([id, 'three'])
  })

  it('loses nothing that is written while it waits: all of it reaches the agent, in order', async () => {
    const { manager, id, gate, written } = await typed()
    const pieces = [' a paste\rof two lines', '\r', '\x1b', 'more', '\x1b[A', '\r']
    for (const piece of pieces) manager.write(id, piece)
    expect(manager.broadcast([id], 'to\nall')).toBe(1)
    await flush()
    expect(written()).toEqual(['two'])
    await new Promise((r) => setTimeout(r, 250))
    gate.resolve()
    await vi.waitUntil(() => written().length === 9)
    expect(written()).toEqual(['two', ...pieces, 'to\nall', '\r'])
  })

  it('says so in the pane after a second, for as long as anything is held back', async () => {
    const { manager, id, gate, written } = await typed()
    const saving = (): boolean => manager.get(id)!.saving === true
    manager.write(id, '\r')
    await flush()
    expect(saving()).toBe(false)
    await vi.waitUntil(saving, { timeout: 3000 })
    // Ctrl-C drops the Enter. The undo point is still being made, and what comes next waits for it.
    manager.write(id, '\x03')
    manager.write(id, 'three')
    await flush()
    expect([saving(), written()]).toEqual([true, ['two', '\x03']])
    gate.resolve()
    await vi.waitUntil(() => written().at(-1) === 'three')
    expect(saving()).toBe(false)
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
    expect(steps.relabel.mock.calls.map((call) => call[1])).toEqual(['one', 'three'])
    expect(steps.start).toHaveBeenCalledTimes(2)
  })

  it('waits for a step of its own when the one it joined ends meanwhile', async () => {
    const { manager, steps, id, pty, gate, written } = await typed()
    manager.write(id, '\r')
    // The agent draws its bare prompt.
    pty.data('\r\n> ')
    await vi.waitUntil(() => steps.end.mock.calls.length === 2)
    const own = deferred()
    steps.start.mockImplementation(() => own.promise)
    gate.resolve()
    await flush()
    expect(written()).toEqual(['two'])
    expect(steps.start.mock.calls.slice(2).map((call) => call[3])).toEqual(['two'])
    own.resolve()
    await flush()
    expect(written()).toEqual(['two', '\r'])
    // The step that ended without the prompt never had its name.
    expect(steps.relabel).not.toHaveBeenCalled()
  })

  it('gives the step the name of the prompt it waited for, not of one typed behind it', async () => {
    const { manager, steps, id, pty, gate, written } = await typed()
    manager.write(id, '\r')
    manager.write(id, 'three\r')
    expect(manager.lastPrompt(id)).toBe('one')
    pty.data('\r\n> ')
    await vi.waitUntil(() => steps.end.mock.calls.length === 2)
    const own = deferred()
    steps.start.mockImplementation(() => own.promise)
    gate.resolve()
    await flush()
    expect(steps.start.mock.calls.slice(2).map((call) => call[3])).toEqual(['two'])
    own.resolve()
    await flush()
    expect(written()).toEqual(['two', '\r', 'three\r'])
    expect(manager.lastPrompt(id)).toBe('three')
  })

  it('names the step after the prompt before when the agent goes on by itself while the Enter waits', async () => {
    const { manager, steps, id, pty, gate } = await typed()
    manager.write(id, '\r')
    await new Promise((r) => setTimeout(r, 1100))
    pty.data('Reading files')
    expect(steps.relabel.mock.calls).toEqual([[id, 'one']])
    gate.resolve()
    await flush()
    expect(steps.relabel.mock.calls).toEqual([[id, 'one'], [id, 'two']])
  })

  it('is dropped by a Ctrl-C that comes in one piece with it', async () => {
    const { manager, id, gate, written } = await typed()
    manager.write(id, '\r\x03three')
    gate.resolve()
    await flush()
    expect(written()).toEqual(['two', '\x03', 'three'])
  })

  // Nobody can tell from outside whether it only did that, or took the key for a yes and works.
  it('opens as well when a pane only draws itself again, under a name that claims nothing', async () => {
    const { manager, steps } = setup(agent('gemini', 'output'), () => {}, undefined, 1)
    const { id } = await manager.create({ agent: 'gemini', cols: 80, rows: 24 })
    await vi.waitUntil(() => manager.get(id)!.status.state === 'quiet', { timeout: 4000 })
    manager.resize(id, 90, 30)
    ptys[0]!.data('the same screen')
    expect(manager.get(id)!.status).toMatchObject({ state: 'quiet', reason: 'answers what you type' })
    await flush()
    expect(steps.start.mock.calls[0]?.[3]).toBe('Between two prompts')
    await vi.waitUntil(() => steps.end.mock.calls.length === 1, { timeout: 4000 })
  })

  it('has the name of the prompt before once the agent goes on after a click', async () => {
    const now = Date.now
    let ahead = 0
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now() + ahead)
    onTestFinished(() => clock.mockRestore())
    const { manager, steps, id, pty } = await typed(undefined, 1)
    await vi.waitUntil(() => steps.end.mock.calls.length === 2, { timeout: 4000 })
    for (const _ of 'two') manager.write(id, '\x7f')
    manager.write(id, '\x1b[I')
    pty.data('the same screen')
    await flush()
    expect(steps.start.mock.calls.at(-1)?.[3]).toBe('Between two prompts')
    // Only the clock moves on. A real wait can also reach the second without output that ends the step.
    ahead = 1100
    pty.data('Reading files')
    expect(steps.relabel.mock.calls).toEqual([[id, 'one']])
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
    const info = await manager.create({ agent: 'gemini', cols: 80, rows: 24, cwd: '/tmp' })
    expect(steps.prepare.mock.calls).toEqual([[info.id, '/tmp']])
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
    // A wide ceiling: the bound below sits between "sent at once" and "held for the whole ceiling",
    // so a busy machine cannot fake the wait and a regression cannot hide inside the margin.
    const { manager, steps } = setup(agent('gemini', 'output'), () => gate.promise, 3000)
    const info = await manager.create({ agent: 'gemini', cols: 80, rows: 24 })
    const pty = ptys[0]!
    const enters = (): number => pty.write.mock.calls.filter(([data]) => data === '\r').length
    const endTurn = (): void => pty.data('\r\n> ')

    manager.write(info.id, 'one')
    manager.write(info.id, '\r')
    await flush()
    expect(enters()).toBe(0)
    await vi.waitUntil(() => enters() === 1, { timeout: 10000 })
    expect(steps.unprotected.mock.calls[0]?.[1]).toContain('still running after')
    endTurn()
    await vi.waitUntil(() => steps.end.mock.calls.length === 1)

    const pressed = Date.now()
    manager.write(info.id, 'two')
    manager.write(info.id, '\r')
    await vi.waitUntil(() => enters() === 2, { timeout: 10000 })
    expect(Date.now() - pressed).toBeLessThan(1500)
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
  }, 30000)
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

  describe('helpers that go on after the answer (the payloads of Claude Code 2.1.358)', () => {
    const helper = (id: string) => ({ id, type: 'subagent', status: 'running', description: 'Helper task', agent_type: 'general-purpose' })
    const note = (id: string) => `<task-notification>\n<task-id>${id}</task-id>\n<status>completed</status>\n</task-notification>`
    async function answered(...helpers: string[]) {
      const made = setup(agent('claude', 'hooks'), () => {})
      const { id } = await made.manager.create({ agent: 'claude', cols: 80, rows: 24 })
      await made.manager.onHook(id, 'UserPromptSubmit', { prompt: 'write it with helpers', prompt_id: 'one' })
      await made.manager.onHook(id, 'Stop', { prompt_id: 'one', background_tasks: helpers.map(helper) })
      return { ...made, id, state: () => made.manager.get(id)?.status.state }
    }

    it('keeps the pane working and their files in the step of the prompt, until the last one is done', async () => {
      const { manager, steps, calls, id, state } = await answered('a', 'b')
      expect([state(), calls]).toEqual(['working', ['start']])
      await manager.onHook(id, 'SubagentStop', { prompt_id: 'one', agent_id: 'a', background_tasks: [helper('a'), helper('b')] })
      await manager.onHook(id, 'UserPromptSubmit', { prompt: note('a'), prompt_id: 'two' })
      await manager.onHook(id, 'Stop', { prompt_id: 'two', background_tasks: [helper('b')] })
      expect([state(), calls]).toEqual(['working', ['start']])
      await manager.onHook(id, 'UserPromptSubmit', { prompt: note('b'), prompt_id: 'three' })
      await manager.onHook(id, 'Stop', { prompt_id: 'three', background_tasks: [] })
      expect([state(), calls]).toEqual(['idle', ['start', 'end']])
      // What Claude Code tells itself is not what the person asked for.
      expect(manager.lastPrompt(id)).toBe('write it with helpers')
      for (const call of steps.relabel.mock.calls) expect(call[1]).toBe('write it with helpers')
    })

    it('gives the next prompt of the person a step of its own', async () => {
      const { manager, steps, calls, id, state } = await answered('a')
      await manager.onHook(id, 'UserPromptSubmit', { prompt: 'something else', prompt_id: 'two' })
      expect(calls).toEqual(['start', 'end', 'start'])
      expect(steps.start.mock.calls[1]?.[3]).toBe('something else')
      // One more that is sent while Claude Code is at work stays in the same step, as before.
      await manager.onHook(id, 'UserPromptSubmit', { prompt: 'and this', prompt_id: 'three' })
      expect(calls).toEqual(['start', 'end', 'start'])
      await manager.onHook(id, 'Stop', { prompt_id: 'three', background_tasks: [] })
      expect([state(), calls]).toEqual(['idle', ['start', 'end', 'start', 'end']])
    })

    it('closes the step when the person compacts the chat or presses Escape, because the pane is ready then', async () => {
      for (const events of [[['PreCompact', { trigger: 'manual' }], ['SessionStart', { source: 'compact' }]], [['Interrupt', { reason: 'stop' }]]] as const) {
        const { manager, calls, id, state } = await answered('a')
        for (const [event, payload] of events) await manager.onHook(id, event, payload)
        expect([state(), calls]).toEqual(['idle', ['start', 'end']])
        // The helper is done: Claude Code goes on, in a step of its own.
        await manager.onHook(id, 'UserPromptSubmit', { prompt: note('a'), prompt_id: 'two' })
        await manager.onHook(id, 'Stop', { prompt_id: 'two', background_tasks: [] })
        expect([state(), calls]).toEqual(['idle', ['start', 'end', 'start', 'end']])
      }
    })

    it('does not wait for a command in the background, which may be a server that never ends', async () => {
      const { manager, calls, id, state } = await answered()
      await manager.onHook(id, 'UserPromptSubmit', { prompt: 'start the server', prompt_id: 'two' })
      await manager.onHook(id, 'Stop', { prompt_id: 'two', background_tasks: [{ id: 'c', type: 'shell', status: 'running', command: 'npm run dev' }] })
      expect([state(), calls]).toEqual(['idle', ['start', 'end', 'start', 'end']])
    })
  })

  it.each([
    ['Interrupt', { source: 'user', reason: 'stop' }, 'idle', 'interrupted'],
    ['StopFailure', { error: 'server_error', last_assistant_message: 'API Error: Overloaded' }, 'waiting', 'API Error: Overloaded'],
    ['StopFailure', { error: 'unknown' }, 'waiting', 'stopped by an error']
  ])('%s ends the step as well, and the next prompt gets one of its own', async (event, payload, state, reason) => {
    const { manager, steps, calls } = setup(agent('claude', 'hooks'), () => {})
    const { id } = await manager.create({ agent: 'claude', cols: 80, rows: 24 })
    manager.onHook(id, 'UserPromptSubmit', { prompt: 'first' })
    await flush()
    manager.onHook(id, event, payload)
    expect(manager.get(id)?.status).toMatchObject({ state, reason })
    await flush()
    manager.onHook(id, 'UserPromptSubmit', { prompt: 'second' })
    await flush()
    expect(calls).toEqual(['start', 'end', 'start'])
    expect(steps.start.mock.calls[1]?.[3]).toBe('second')
    expect(manager.get(id)?.status.state).toBe('working')
  })

  it.each([
    ['Interrupt', { prompt_id: 'older' }],
    ['Interrupt', { prompt_id: 'one', agent_id: 'helper' }],
    ['Interrupt', { prompt_id: 'one' }],
    ['StopFailure', { prompt_id: 'one', error: 'server_error' }],
    ['Interrupt', { prompt_id: 'two', agent_id: 'helper' }],
    ['StopFailure', { prompt_id: 'two', agent_id: 'helper', error: 'server_error' }]
  ])('%s of another turn or of a helper agent (%o) ends nothing', async (event, payload) => {
    const { manager, calls, steps } = setup(agent('claude', 'hooks'), () => {})
    const { id } = await manager.create({ agent: 'claude', cols: 80, rows: 24 })
    manager.onHook(id, 'UserPromptSubmit', { prompt: 'first', prompt_id: 'one' })
    await flush()
    manager.onHook(id, 'UserPromptSubmit', { prompt: 'sent while the first was at work', prompt_id: 'two' })
    await flush()
    manager.onHook(id, event, payload)
    await flush()
    expect(manager.get(id)?.status.state).toBe('working')
    expect(calls).toEqual(['start'])
    manager.onHook(id, event, { ...payload, prompt_id: 'two', agent_id: undefined })
    await flush()
    expect(calls).toEqual(['start', 'end'])
    expect(steps.end.mock.calls[0]).toEqual([id, false, payload.prompt_id === 'one' && !('agent_id' in payload)])
    await manager.onHook(id, 'UserPromptSubmit', { prompt: 'third', prompt_id: 'three' })
    await manager.onHook(id, event, { prompt_id: 'one' })
    await manager.onHook(id, 'Stop', {})
    expect(steps.end.mock.calls[1]).toEqual([id, false, false])
  })

  it.each([
    [{ prompt: 'first' }, { prompt_id: 'one' }],
    [{ prompt: 'first', prompt_id: 'one' }, {}]
  ])('Interrupt without an id to compare ends the step (%o, %o)', async (submit, payload) => {
    const { manager, calls } = setup(agent('claude', 'hooks'), () => {})
    const { id } = await manager.create({ agent: 'claude', cols: 80, rows: 24 })
    manager.onHook(id, 'UserPromptSubmit', submit)
    await flush()
    manager.onHook(id, 'Interrupt', payload)
    await flush()
    expect(calls).toEqual(['start', 'end'])
  })

  it.each([
    ['StopFailure', {}],
    ['Interrupt', { prompt_id: 'one' }]
  ])('%s without ids to compare (%o) ends nothing when the step has two prompts, and blocks its rollback', async (event, payload) => {
    const { manager, calls, steps } = setup(agent('claude', 'hooks'), () => {})
    const { id } = await manager.create({ agent: 'claude', cols: 80, rows: 24 })
    await manager.onHook(id, 'UserPromptSubmit', { prompt: 'first' })
    await manager.onHook(id, 'UserPromptSubmit', { prompt: 'second' })
    await manager.onHook(id, event, payload)
    expect(manager.get(id)?.status.state).toBe('working')
    expect(calls).toEqual(['start'])
    await manager.onHook(id, 'Stop', {})
    expect(steps.end.mock.calls[0]).toEqual([id, false, true])

    // The next step has one prompt again, so an end without an id is its own.
    await manager.onHook(id, 'UserPromptSubmit', { prompt: 'third' })
    await manager.onHook(id, event, payload)
    expect(steps.end.mock.calls[1]).toEqual([id, false, false])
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

describe('a step that was opened for a prompt the agent never got', () => {
  type Manager = InstanceType<typeof SessionManager>
  it.each<[string, (manager: Manager, id: string, cancel: () => void) => void]>([
    ['Ctrl-C', (manager, id) => manager.write(id, '\x03')],
    ['a cancelled hand-over', (_, __, cancel) => cancel()],
    ['the pane being removed', (manager, id) => manager.remove(id)],
    ['the end of the program', () => ptys[0]!.exit()]
  ])('does not keep the name of that prompt after %s', async (_, stop) => {
    const gate = deferred()
    const { manager, steps } = setup(agent('gemini', 'output'), () => gate.promise)
    const { id } = await manager.create({ agent: 'gemini', cols: 80, rows: 24 })
    let cancelled = false
    manager.write(id, 'two\r', false, { cancelled: () => cancelled })
    await flush()
    expect(steps.start.mock.calls.map((call) => call[3])).toEqual(['two'])
    stop(manager, id, () => { cancelled = true })
    gate.resolve()
    await flush()
    manager.remove(id)
    await flush()
    expect(ptys[0]!.write).not.toHaveBeenCalledWith('two\r')
    expect(steps.relabel.mock.calls).toEqual([[id, 'Between two prompts']])
    expect(steps.relabel.mock.invocationCallOrder[0]).toBeLessThan(steps.end.mock.invocationCallOrder[0]!)
  })

  it('keeps the name when the prompt was delivered, and has that of the next one when it was not', async () => {
    const gate = deferred()
    const { manager, steps } = setup(agent('gemini', 'output'), () => gate.promise)
    const { id } = await manager.create({ agent: 'gemini', cols: 80, rows: 24 })
    let cancelled = false
    manager.write(id, 'two\r', false, { cancelled: () => cancelled })
    manager.write(id, 'three\r')
    await flush()
    cancelled = true
    gate.resolve()
    await flush()
    expect(steps.relabel.mock.calls).toEqual([[id, 'three']])
    manager.remove(id)
    expect(steps.relabel).toHaveBeenCalledTimes(1)
    expect(steps.start).toHaveBeenCalledTimes(1)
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
  it('says in the pane that a prompt waits which Claude Code already has', async () => {
    const gate = deferred()
    const { manager } = setup(agent('claude', 'hooks'), () => gate.promise)
    const info = await manager.create({ agent: 'claude', cols: 80, rows: 24 })
    manager.onHook(info.id, 'SessionStart', {})
    const first = manager.onHook(info.id, 'UserPromptSubmit', { prompt: 'build it' })
    await vi.waitUntil(() => manager.get(info.id)!.saving === true, { timeout: 3000 })
    gate.resolve()
    await first
    expect(manager.get(info.id)!.saving).toBe(false)
  })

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

describe('an answer without Enter to a question of the agent', () => {
  /** A pane that asks something. The snapshots from here on run until `gate`. */
  async function asked(stepCeilingMs?: number, quietAfterSec?: number, kind: 'gemini' | 'opencode' = 'gemini', question?: string) {
    const gate = deferred()
    let turn = 0
    const { manager, steps, calls } = setup(agent(kind, 'output'), () => (turn++ === 0 ? undefined : gate.promise), stepCeilingMs, quietAfterSec)
    const { id } = await manager.create({ agent: kind, cols: 80, rows: 24 })
    const pty = ptys[0]!
    manager.write(id, 'one\r')
    await flush()
    const ask = async (question = 'Do you want to proceed? (y/n) '): Promise<void> => {
      pty.data(`\x1b[2J\x1b[H${question}`)
      await vi.waitUntil(() => manager.get(id)!.status.state === 'waiting')
      await flush()
    }
    await ask(question)
    expect([steps.start.mock.calls.length, steps.end.mock.calls.length]).toEqual([1, 1])
    pty.write.mockClear()
    const written = (): string[] => pty.write.mock.calls.map(([data]) => data as string)
    /** The question goes and the agent works on. */
    const goesOn = async (): Promise<void> => {
      pty.data('\x1b[2J\x1b[Hdoing it')
      await vi.waitUntil(() => manager.get(id)!.status.state === 'working')
    }
    return { manager, steps, calls, id, pty, gate, written, ask, goesOn }
  }

  it.each([
    ['a letter', 'y'],
    ['a number', '1'],
    ['Space', ' '],
    ['Tab', '\t'],
    ['Shift+Tab', '\x1b[Z'],
    ['Escape', '\x1b'],
    ['a pasted key', '\x1b[200~1\x1b[201~'],
    ['a click in OpenCode', '\x1b[<0;10;10M']
  ])('waits for the snapshot, comes once, and what follows stays behind it: %s', async (_, key) => {
    const { manager, steps, id, gate, written, goesOn } = await asked(undefined, undefined, key.startsWith('\x1b[<') ? 'opencode' : 'gemini')
    for (const data of [key, 'more', '\x1b[A']) manager.write(id, data)
    await flush()
    expect([steps.start.mock.calls.length, written()]).toEqual([2, []])
    gate.resolve()
    await flush()
    expect(written()).toEqual([key, 'more', '\x1b[A'])
    await goesOn()
    await flush()
    expect(written()).toHaveLength(3)
    expect([steps.start.mock.calls.length, steps.end.mock.calls.length]).toEqual([2, 1])
  })

  it.each(['\x1b[A', '\x1b[B', '\x1bOC', '\x1b[1;5D', '\x1b[H', '\x1b[6~', '\x7f', '\x1b[I', '\x1b[<0;10;10M', '\x1b[<35;10;10M', '\x1b[<64;10;10M', '\x1b[12;40R'])(
    'is no key that only moves about, and no report of the terminal: %j',
    async (data) => {
      const { manager, steps, id, written } = await asked()
      manager.write(id, data)
      expect(written()).toEqual([data])
      await flush()
      expect(steps.start).toHaveBeenCalledTimes(1)
    }
  )

  it('reaches the agent once when the snapshot fails', async () => {
    const { manager, id, gate, written, goesOn } = await asked()
    manager.write(id, '1')
    gate.reject(new Error('index.lock'))
    await flush()
    expect(written()).toEqual(['1'])
    await goesOn()
    expect(written()).toEqual(['1'])
  })

  it('reaches the agent once when the snapshot does not come, and the step is not called protected', async () => {
    const { manager, steps, id, gate, written, goesOn } = await asked(60)
    manager.write(id, '1')
    manager.write(id, '2')
    await flush()
    expect(written()).toEqual([])
    await vi.waitUntil(() => written().length > 0)
    expect(written()).toEqual(['1', '2'])
    expect(steps.unprotected.mock.calls).toEqual([[id, expect.stringContaining('the opening snapshot was still running after')]])
    await goesOn()
    gate.resolve()
    await flush()
    expect(written()).toEqual(['1', '2'])
  })

  it('says so in the pane when it waits for longer, and Ctrl-C drops it', async () => {
    const { manager, steps, id, gate, written } = await asked()
    manager.write(id, '1')
    await vi.waitUntil(() => manager.get(id)!.saving === true, { timeout: 3000 })
    manager.write(id, '\x03')
    gate.resolve()
    await vi.waitUntil(() => manager.get(id)!.saving === false)
    expect(written()).toEqual(['\x03'])
    expect(steps.end).toHaveBeenCalledTimes(2)
  })

  it('needs no other snapshot for the next question, as long as the step is open', async () => {
    const { manager, steps, id, gate, written, ask } = await asked()
    gate.resolve()
    manager.write(id, '1')
    await flush()
    await ask('Allow this command? (y/n) ')
    const before = steps.start.mock.calls.length - steps.end.mock.calls.length
    manager.write(id, '2')
    await flush()
    expect(written()).toEqual(['1', '2'])
    expect(before === 1 ? steps.start.mock.calls.length : 2).toBe(2)
  })

  it('that was none: the step closes when the pane is silent, and the next key gets a new one', async () => {
    const { manager, steps, id, gate, written } = await asked(undefined, 1)
    gate.resolve()
    manager.write(id, 'x')
    await flush()
    expect([steps.start.mock.calls.length, steps.end.mock.calls.length]).toEqual([2, 1])
    await vi.waitUntil(() => steps.end.mock.calls.length === 2, { timeout: 4000 })
    expect(manager.get(id)!.status.state).toBe('waiting')
    manager.write(id, 'y')
    await flush()
    expect(steps.start).toHaveBeenCalledTimes(3)
    expect(written()).toEqual(['x', 'y'])
  })

  it('has the name of the prompt before, and is no part of the next one', async () => {
    const { manager, steps, id, pty, gate, goesOn } = await asked()
    gate.resolve()
    manager.write(id, '1')
    await flush()
    expect(steps.start.mock.calls[1]?.[3]).toBe('one')
    await goesOn()
    // Sent while the agent works, so it is not what this step is about.
    manager.write(id, 'then this\r')
    expect(steps.relabel).not.toHaveBeenCalled()
    pty.data('\r\n> ')
    await vi.waitUntil(() => steps.end.mock.calls.length === 2)
    expect(manager.lastPrompt(id)).toBe('then this')
  })

  it('of several letters gives the step its name when Enter sends it', async () => {
    const { manager, steps, id, gate, written } = await asked()
    gate.resolve()
    for (const key of 'use tabs') manager.write(id, key)
    await flush()
    manager.write(id, '\r')
    expect(written().join('')).toBe('use tabs\r')
    expect(steps.start).toHaveBeenCalledTimes(2)
    expect(steps.relabel.mock.calls).toEqual([[id, 'use tabs']])
  })

  it('stays apart from the Enter behind it, as it was typed, or a TUI takes both for a paste', async () => {
    const { manager, id, pty, gate, written } = await asked()
    const at: number[] = []
    pty.write.mockImplementation(() => void at.push(performance.now()))
    manager.broadcast([id], '1')
    manager.write(id, '\x1b[B')
    await new Promise((r) => setTimeout(r, 120))
    gate.resolve()
    await vi.waitUntil(() => written().length === 3)
    expect(written()).toEqual(['1', '\x1b[B', '\r'])
    // Timers can be a little early.
    expect(at[2]! - at[0]!).toBeGreaterThan(70)
  })

  it('drops what Ctrl-C cancels between two held back keys', async () => {
    const { manager, id, gate, written } = await asked()
    manager.broadcast([id], '1')
    await new Promise((r) => setTimeout(r, 120))
    gate.resolve()
    await vi.waitUntil(() => written().length === 1)
    manager.write(id, '\x03')
    await new Promise((r) => setTimeout(r, 120))
    expect(written()).toEqual(['1', '\x03'])
  })

  it('of Claude Code before its first hook does not end the turn at a silent permission question later', async () => {
    const { manager, steps } = setup(agent('claude', 'hooks'), () => {}, undefined, 1)
    const { id } = await manager.create({ agent: 'claude', cols: 80, rows: 24 })
    ptys[0]!.data('Do you want to proceed? ')
    await vi.waitUntil(() => manager.get(id)!.status.state === 'waiting')
    manager.write(id, '1')
    await flush()
    expect(steps.start).toHaveBeenCalledTimes(1)
    await manager.onHook(id, 'UserPromptSubmit', { prompt: 'build it' })
    manager.onHook(id, 'Notification', { message: 'Claude needs your permission to use Bash' })
    await new Promise((r) => setTimeout(r, 2200))
    expect(steps.end).not.toHaveBeenCalled()
  })

  const CHOICE = 'Apply this change?\r\n● 1. Allow once\r\n  2. No, suggest changes (esc)'
  it.each<[string, string, boolean]>([
    ['nothing on the screen changed', CHOICE, true],
    ['only the pointer moved', CHOICE.replace('●', ' ').replace('  2', '● 2'), true],
    ['the dialog is there, but something else changed', `Done.\r\n${CHOICE}`, false],
    ['the question is one that nobody knows', 'Do you want to proceed? (y/n) ', false]
  ])('is said to be none only when that is sure: %s', async (_, after, sure) => {
    const { manager, steps, id, pty, gate } = await asked(undefined, 1, 'gemini', sure || after.includes(CHOICE) ? CHOICE : after)
    gate.resolve()
    manager.write(id, 'x')
    await flush()
    expect(steps.start.mock.calls.map((call) => call[4])).toEqual([false, true])
    pty.data(`\x1b[2J\x1b[H${after}`)
    await vi.waitUntil(() => steps.end.mock.calls.length === 2, { timeout: 4000 })
    expect(steps.end.mock.calls[1]).toEqual([id, sure, false])
    expect(steps.answered).not.toHaveBeenCalled()
  })

  it('is said to be one when the question goes, and none when the pane is closed before it went in', async () => {
    const first = await asked()
    first.gate.resolve()
    first.manager.write(first.id, '1')
    await flush()
    expect(first.steps.answered).not.toHaveBeenCalled()
    await first.goesOn()
    expect(first.steps.answered.mock.calls).toEqual([[first.id]])

    ptys.length = 0
    const second = await asked()
    second.manager.write(second.id, '1')
    await flush()
    second.manager.remove(second.id)
    second.gate.resolve()
    await vi.waitUntil(() => second.steps.end.mock.calls.length === 2)
    expect(second.steps.end.mock.calls[1]).toEqual([second.id, true, false])

    ptys.length = 0
    const third = await asked()
    third.manager.write(third.id, '1')
    third.manager.write(third.id, '\x03')
    third.gate.resolve()
    await vi.waitUntil(() => third.steps.end.mock.calls.length === 2)
    // Ctrl-C goes in at once, and the agent can go on after that.
    expect(third.steps.end.mock.calls[1]).toEqual([third.id, false, false])
  })

  it('is not taken back when more dialogs follow, whatever they show, and later ones get a step too', async () => {
    const dialog = (text: string): string => `\x1b[2J\x1b[H${text}\r\n\r\n${CHOICE}`
    const { manager, steps, id, pty, gate, written } = await asked(undefined, 1, 'gemini', dialog('page.ts\r\n 3 + one').slice(7))
    gate.resolve()
    for (const next of ['page.ts\r\n 7 + two', 'page.ts\r\n11 + three']) {
      manager.write(id, '1')
      await flush()
      pty.data(dialog(next))
      await vi.waitUntil(() => manager.screenText(id).includes(next.slice(-5)))
      await new Promise((r) => setTimeout(r, 100))
    }
    expect([steps.start.mock.calls.length, steps.end.mock.calls.length]).toEqual([2, 1])
    // The pane is silent now. The two edits stay in a step.
    await vi.waitUntil(() => steps.end.mock.calls.length === 2, { timeout: 4000 })
    expect(steps.end.mock.calls[1]).toEqual([id, false, false])
    manager.write(id, '1')
    await flush()
    expect([steps.start.mock.calls.length, written().join('')]).toEqual([3, '111'])
  })

  it('ends its step also when the agent never seemed to work', async () => {
    const { manager, steps } = setup(agent('codex', 'notify'), () => {})
    const { id } = await manager.create({ agent: 'codex', cols: 80, rows: 24 })
    manager.onHook(id, 'notify', { type: 'approval-requested' })
    expect(manager.get(id)!.status.state).toBe('waiting')
    manager.write(id, 'y')
    await flush()
    expect(steps.start).toHaveBeenCalledTimes(1)
    manager.onHook(id, 'notify', { type: 'agent-turn-complete' })
    await flush()
    // Or the next turn would begin with what the user did in between.
    expect(steps.end).toHaveBeenCalledTimes(1)
    manager.write(id, 'next\r')
    await flush()
    expect(steps.start).toHaveBeenCalledTimes(2)
  })

  it('does not wait in a terminal, nor once the hooks of Claude Code mark the steps', async () => {
    const shell = setup(agent('shell', 'output'), () => {})
    const terminal = await shell.manager.create({ agent: 'shell', cols: 80, rows: 24 })
    ptys[0]!.data('Overwrite? (y/n) ')
    await vi.waitUntil(() => shell.manager.get(terminal.id)!.status.state === 'waiting')
    shell.manager.write(terminal.id, 'y')
    expect(ptys[0]!.write.mock.calls).toEqual([['y']])

    const { manager, steps } = setup(agent('claude', 'hooks'), () => {})
    const { id } = await manager.create({ agent: 'claude', cols: 80, rows: 24 })
    await manager.onHook(id, 'UserPromptSubmit', { prompt: 'build it' })
    manager.onHook(id, 'Notification', { message: 'Claude needs your permission to use Bash' })
    manager.write(id, '1')
    expect(ptys[1]!.write.mock.calls).toEqual([['1']])
    expect([steps.start.mock.calls.length, steps.end.mock.calls.length]).toEqual([1, 0])
  })
})

describe('the question Claude Code asks before its hooks run', () => {
  it('leaves no step open: what the user changes before the first prompt is no part of that turn', async () => {
    const { manager, steps, calls } = setup(agent('claude', 'hooks'), () => {})
    const { id } = await manager.create({ agent: 'claude', cols: 80, rows: 24 })
    // Whether to trust the folder. Nobody can tell from outside that this Enter starts no work.
    ptys[0]!.data('Do you want to proceed? ')
    await vi.waitUntil(() => manager.get(id)!.status.state === 'waiting')
    manager.write(id, '\r')
    await flush()
    expect(calls).toEqual(['start'])
    await manager.onHook(id, 'SessionStart', { source: 'startup' })
    await flush()
    expect(calls).toEqual(['start', 'end'])
    await manager.onHook(id, 'UserPromptSubmit', { prompt: 'build it' })
    expect(calls).toEqual(['start', 'end', 'start'])
    expect(steps.start.mock.calls[1]?.[3]).toBe('build it')
  })

  it('does not end a turn when the session starts again in the middle of it, as after a compact', async () => {
    const { manager, calls } = setup(agent('claude', 'hooks'), () => {})
    const { id } = await manager.create({ agent: 'claude', cols: 80, rows: 24 })
    await manager.onHook(id, 'SessionStart', { source: 'startup' })
    await manager.onHook(id, 'UserPromptSubmit', { prompt: 'build it' })
    await manager.onHook(id, 'SessionStart', { source: 'compact' })
    await flush()
    expect(calls).toEqual(['start'])
  })

  it('makes a prompt that waits for its snapshot at that moment wait for a new one', async () => {
    const gate = deferred()
    const { manager, calls } = setup(agent('claude', 'hooks'), () => gate.promise)
    const { id } = await manager.create({ agent: 'claude', cols: 80, rows: 24 })
    manager.write(id, 'build it\r')
    await flush()
    await manager.onHook(id, 'SessionStart', { source: 'startup' })
    gate.resolve()
    await flush()
    expect(ptys[0]!.write.mock.calls).toEqual([['build it\r']])
    await manager.onHook(id, 'UserPromptSubmit', { prompt: 'build it' })
    expect(calls).toEqual(['start', 'end', 'start'])
  })
})

describe('the end of a turn of Codex (as 0.180.0 reports and paints it)', () => {
  const BUSY = '\x1b[2J\x1b[H• Working (2s • esc to interrupt)\r\n\r\n› Ask Codex to do anything\r\n'
  const DONE = '\x1b[2J\x1b[H• Wrote a.txt.\r\n\r\n› Ask Codex to do anything\r\n'
  const TITLE =
    'Generate a concise, single-line task title of at most 36 characters and under five words where possible. Start with an imperative verb. Do not answer the request.\n\nUser prompt:\n'
  const end = (messages: string[], client: object = { client: 'codex-tui' }) => ({ type: 'agent-turn-complete', ...client, 'input-messages': messages })

  async function atWork(screen = BUSY) {
    const made = setup(agent('codex', 'notify'), () => {})
    const { id } = await made.manager.create({ agent: 'codex', cols: 80, rows: 24 })
    const pty = ptys[0]!
    made.manager.write(id, 'write a.txt\r')
    await flush()
    pty.data(screen)
    await vi.waitUntil(() => made.manager.get(id)!.status.reason.startsWith('busy'))
    return { ...made, id, pty, state: () => made.manager.get(id)!.status.state }
  }

  it.each([
    ['the one that thinks of a title', end([`${TITLE}write a.txt`])],
    // Regatta knows the prompt from the keys only: an arrow, a completed file name or an older prompt makes it another one.
    ['the one that thinks of a title, when Codex got another text than the keys say', end([`${TITLE}write @src/a.txt\nand b.txt`])],
    ['the one that thinks of a title, in other words', end(['Name this task.\nUser prompt:\nwrite a.txt'])],
    ['a helper agent', end([], {})]
  ])('is not the end of %s', async (_, payload) => {
    const { manager, calls, id, state } = await atWork()
    manager.onHook(id, 'notify', payload)
    await flush()
    expect([state(), calls]).toEqual(['working', ['start']])
    manager.onHook(id, 'notify', end(['write a.txt']))
    await flush()
    expect([state(), calls]).toEqual(['idle', ['start', 'end']])
  })

  it('stays the end while the screen is painted for the last time, so what the person changes then is in no step', async () => {
    const { manager, calls, id, pty, state } = await atWork()
    manager.onHook(id, 'notify', end(['write a.txt']))
    pty.data(BUSY)
    await new Promise((r) => setTimeout(r, 200)) // the screen is read with the old line on it
    pty.data(DONE)
    await new Promise((r) => setTimeout(r, 200))
    expect([state(), calls]).toEqual(['idle', ['start', 'end']])
  })

  it('stays the end when a busy computer paints the last sign of work late, but not when the next turn counts from 0', async () => {
    const at = (seconds: number) => BUSY.replace('2s', `${seconds}s`)
    const { manager, calls, id, pty, state } = await atWork()
    manager.onHook(id, 'notify', end(['write a.txt']))
    await new Promise((r) => setTimeout(r, 600))
    pty.data(at(3))
    await new Promise((r) => setTimeout(r, 200))
    pty.data(DONE)
    await new Promise((r) => setTimeout(r, 200))
    expect([state(), calls]).toEqual(['idle', ['start', 'end']])
    pty.data(at(0))
    await vi.waitUntil(() => state() === 'working')
    expect(calls).toEqual(['start', 'end', 'start'])
  })

  it('does not read ready when a queued turn first appears at the seconds of the one before', async () => {
    const one = BUSY.replace('2s', '1s')
    const { manager, calls, id, pty, state } = await atWork(one)
    manager.write(id, 'next\r')
    manager.onHook(id, 'notify', end(['write a.txt']))
    await new Promise((r) => setTimeout(r, 1100))
    pty.data(one)
    await vi.waitUntil(() => state() === 'working')
    expect(calls).toEqual(['start', 'end', 'start'])
  })

  it('still ignores a late paint at the same seconds when no turn waited', async () => {
    const one = BUSY.replace('2s', '1s')
    const { manager, calls, id, pty, state } = await atWork(one)
    manager.onHook(id, 'notify', end(['write a.txt']))
    await new Promise((r) => setTimeout(r, 1100))
    pty.data(one)
    await new Promise((r) => setTimeout(r, 200))
    expect([state(), calls]).toEqual(['idle', ['start', 'end']])
  })

  it('is over when Codex goes on with a prompt that waited, or with the next one', async () => {
    const { manager, calls, id, pty, state } = await atWork()
    manager.onHook(id, 'notify', end(['write a.txt']))
    await new Promise((r) => setTimeout(r, 600))
    pty.data(BUSY.replace('2s', '0s')) // the next turn counts from 0
    await vi.waitUntil(() => state() === 'working')
    expect(calls).toEqual(['start', 'end', 'start'])
    manager.onHook(id, 'notify', end(['write a.txt', 'the one that waited']))
    manager.write(id, 'next\r')
    await vi.waitUntil(() => state() === 'working')
    expect(calls).toEqual(['start', 'end', 'start', 'end', 'start'])
  })
})

it('gives the next Copilot prompt its own step after an answer describing the interrupt key', async () => {
  vi.useFakeTimers()
  try {
    const { manager, calls } = setup(agent('copilot', 'hooks'), () => {}, undefined, 8)
    const info = await manager.create({ agent: 'copilot', cols: 80, rows: 24 })
    manager.write(info.id, 'explain the shortcut\r')
    await vi.advanceTimersByTimeAsync(200)
    const box = `╻${'▄'.repeat(79)}\r\n┃\r\n╹${'▀'.repeat(79)}\r\n Interactive · Manual Approval`
    ptys[0]!.data(`Press Ctrl+C to interrupt it when you are done\r\n${box}`)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(manager.get(info.id)?.status.state).toBe('idle')
    manager.write(info.id, 'change a file\r')
    await vi.advanceTimersByTimeAsync(200)
    expect(calls).toEqual(['start', 'end', 'start'])
  } finally {
    vi.useRealTimers()
  }
})

it('the first Copilot prompt makes one undo step that holds every edit', async () => {
  const project = mkdtempSync(join(tmpdir(), 'regatta-copilot-step-'))
  const base = mkdtempSync(join(tmpdir(), 'regatta-copilot-step-store-'))
  onTestFinished(() => {
    for (const dir of [project, base]) rmSync(dir, { recursive: true, force: true })
  })
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: project, timeout: 5000 })
  writeFileSync(join(project, 'a.txt'), 'before a\n')
  writeFileSync(join(project, 'b.txt'), 'before b\n')
  const store = new Checkpoints({ baseDir: () => base, emitChanged() {} })
  const { manager, steps } = setup(agent('copilot', 'hooks'), () => {})
  steps.prepare.mockImplementation((id: unknown, cwd: unknown) => void store.prepare(String(id), String(cwd)))
  steps.release.mockImplementation((id: unknown) => store.release(String(id)))
  steps.start.mockImplementation((id: unknown, kind: unknown, cwd: unknown, label: unknown) => store.stepStart(String(id), kind as DetectedAgent['kind'], String(cwd), String(label)))
  steps.end.mockImplementation((id: unknown) => store.stepEnd(String(id)))
  const info = await manager.create({ agent: 'copilot', cwd: project, cols: 80, rows: 24 })
  const pty = ptys[0]!
  manager.write(info.id, 'change both files\r')
  await vi.waitUntil(() => pty.write.mock.calls.flat().includes('change both files\r'), { timeout: 5000 })

  const chat = '550e8400-e29b-41d4-a716-446655440000'
  await manager.onHook(info.id, 'SessionStart', { session_id: chat, source: 'new', initial_prompt: 'change both files' })
  expect(manager.get(info.id)?.status.state).toBe('working')
  await manager.onHook(info.id, 'UserPromptSubmit', { session_id: chat, prompt: 'change both files' })
  expect(manager.get(info.id)?.status.state).toBe('working')
  writeFileSync(join(project, 'a.txt'), 'agent a\n')
  writeFileSync(join(project, 'b.txt'), 'agent b\n')
  pty.data('Both files are changed.\r\n❯\r\n')
  await vi.waitUntil(() => manager.get(info.id)?.status.state === 'idle', { timeout: 5000 })
  await vi.waitUntil(() => store.list(info.id).length === 1, { timeout: 5000 })

  expect(steps.start).toHaveBeenCalledTimes(1)
  expect(steps.end).toHaveBeenCalledTimes(1)
  const [step] = store.list(info.id)
  expect(step?.files.map((file) => file.path).sort()).toEqual(['a.txt', 'b.txt'])
  expect((await store.rollback(step!.id)).verified).toBe(true)
  expect(readFileSync(join(project, 'a.txt'), 'utf8')).toBe('before a\n')
  expect(readFileSync(join(project, 'b.txt'), 'utf8')).toBe('before b\n')
}, 20_000)

it('keeps hook-ended undo points in the repository of each project', async () => {
  const projectA = mkdtempSync(join(tmpdir(), 'regatta-project-a-'))
  const projectB = mkdtempSync(join(tmpdir(), 'regatta-project-b-'))
  const base = mkdtempSync(join(tmpdir(), 'regatta-project-steps-'))
  onTestFinished(() => {
    for (const dir of [projectA, projectB, base]) rmSync(dir, { recursive: true, force: true })
  })
  for (const [dir, file, text] of [[projectA, 'a.txt', 'before a\n'], [projectB, 'b.txt', 'before b\n']] as const) {
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir, timeout: 5000 })
    writeFileSync(join(dir, file), text)
  }
  const store = new Checkpoints({ baseDir: () => base, emitChanged() {} })
  const { manager, steps } = setup(agent('claude', 'hooks'), () => {})
  steps.prepare.mockImplementation((id: unknown, cwd: unknown) => void store.prepare(String(id), String(cwd)))
  steps.release.mockImplementation((id: unknown) => store.release(String(id)))
  steps.start.mockImplementation((id: unknown, _kind: unknown, cwd: unknown, label: unknown) => store.stepStart(String(id), 'claude', String(cwd), String(label)))
  steps.end.mockImplementation((id: unknown) => store.stepEnd(String(id)))
  const first = await manager.create({ agent: 'claude', cwd: projectA, cols: 80, rows: 24 })
  const second = await manager.create({ agent: 'claude', cwd: projectB, cols: 80, rows: 24 })
  expect(manager.get(first.id)?.project).toBe(projectA)
  expect(manager.get(second.id)?.project).toBe(projectB)

  await manager.onHook(first.id, 'UserPromptSubmit', { prompt: 'change project a', prompt_id: 'a' })
  writeFileSync(join(projectA, 'a.txt'), 'agent a\n')
  await manager.onHook(first.id, 'Stop', { prompt_id: 'a' })
  await manager.onHook(second.id, 'UserPromptSubmit', { prompt: 'change project b', prompt_id: 'b' })
  writeFileSync(join(projectB, 'b.txt'), 'agent b\n')
  await manager.onHook(second.id, 'Stop', { prompt_id: 'b' })

  const stepA = store.list(first.id)[0]
  const stepB = store.list(second.id)[0]
  expect(stepA?.files.map((file) => file.path)).toEqual(['a.txt'])
  expect(stepB?.files.map((file) => file.path)).toEqual(['b.txt'])
  expect((await store.rollback(stepA!.id)).verified).toBe(true)
  expect(readFileSync(join(projectA, 'a.txt'), 'utf8')).toBe('before a\n')
  expect(readFileSync(join(projectB, 'b.txt'), 'utf8')).toBe('agent b\n')
  expect((await store.rollback(stepB!.id)).verified).toBe(true)
  expect(readFileSync(join(projectB, 'b.txt'), 'utf8')).toBe('before b\n')
}, 20_000)
