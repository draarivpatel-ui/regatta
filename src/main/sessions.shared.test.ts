// Two agents in one folder, in real terminals with real checkpoints: when is a step shared, so that it cannot be rolled back?

import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import type { DetectedAgent } from '../shared/types'
import { Checkpoints } from './checkpoints'
import { SessionManager } from './sessions'

vi.setConfig({ testTimeout: 60_000 })

/**
 * `hold a b` makes a, is busy until the test says go, and then makes b. `write a b 500` makes the files a and b, 500 ms apart, and is busy as long again, which one can see. `sleep a 3000` says nothing until it makes a.
 * `ask a` makes a once it is told so. Anything else changes nothing. The prompt is a bare "> ", or a line of a program that
 * draws a box with a line under it (Regatta calls that pane quiet), or nothing one could know.
 */
const AGENT = `
const { existsSync, writeFileSync } = require('node:fs')
const look = process.env.AGENT_LOOK
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const out = (text) => process.stdout.write(text)
let typed = '', busy = false, asked = null
const prompt = () => look === 'plain' ? out('\\r\\n> ' + typed) : look === 'box' ? out('\\r\\n\\r\\n  a model, a folder\\x1b[1A\\r\\x1b[2K\\u203a ' + typed) : out('\\r\\nready ' + typed)
async function run(line) {
  busy = true
  out('\\r\\n\\x1b[J')
  const [word, ...rest] = line.split(' ')
  const ms = Number(rest.at(-1))
  if (word === 'hold') {
    writeFileSync(rest[0], line)
    while (!existsSync(process.env.AGENT_GO)) { out('.'); await wait(50) }
    writeFileSync(rest[1], line)
  } else if (word === 'write') for (const name of rest.slice(0, -1)) {
    writeFileSync(name, line)
    out('made ' + name + '\\r\\n')
    for (let i = 0; i < ms; i += 50) { out('.'); await wait(50) }
  } else if (word === 'sleep') {
    await wait(ms)
    writeFileSync(rest[0], line)
    out('made ' + rest[0])
  } else if (word === 'ask') {
    asked = rest[0]
    busy = false
    return out('Do you want to proceed? (y/n) ')
  } else if (asked && word === 'y') {
    writeFileSync(asked, line)
    asked = null
  } else out('nothing to do')
  busy = false
  prompt()
}
process.stdin.setRawMode(true)
out('hello\\x1b[?1004h')
prompt()
process.stdout.on('resize', () => { if (!busy) prompt() })
process.stdin.on('data', (data) => {
  for (const key of String(data).split(/(\\x1b\\[[0-9;<?]*[A-Za-z~]|[^])/).filter(Boolean)) {
    if (key.startsWith('\\x1b')) { if (!busy) prompt() }
    else if (key === '\\r') { const line = typed; typed = ''; void run(line) }
    else if (key === '\\x7f') { typed = typed.slice(0, -1); out('\\b \\b') }
    else { typed += key; out(key) }
  }
})
`
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
const made: string[] = []
const open: (() => Promise<void>)[] = []
function temp(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'regatta-shared-')))
  made.push(dir)
  return dir
}
// The tests run at the same time, each in a project of its own: most of the time goes to waiting for agents.
afterAll(async () => {
  for (const close of open) await close()
  for (const dir of made) rmSync(dir, { recursive: true, force: true })
})

type Look = 'plain' | 'box' | 'unknown'
const QUIET_SEC = 1

/** Two panes in one project, each with a turn behind it. The first one is `a`, the agent at work. */
async function two(look: Look) {
  const cwd = temp()
  const base = temp()
  const script = join(temp(), 'agent.cjs')
  const signal = join(temp(), 'go')
  writeFileSync(script, AGENT)
  writeFileSync(join(cwd, 'page'), '1')
  const c = new Checkpoints({ baseDir: () => base, emitChanged: () => undefined, log: () => undefined })
  const agent = { kind: 'gemini', name: 'g', short: 'g', command: 'g', args: [script], monogram: 'G', color: '#000000', signals: 'output', installed: true, path: process.execPath, version: null } as DetectedAgent
  const manager = new SessionManager({
    env: () => ({ ...(process.env as Record<string, string>), AGENT_LOOK: look, AGENT_GO: signal }),
    agents: () => [agent],
    hooks: {} as never,
    workspaceRoot: () => cwd,
    emit: () => undefined,
    quietAfterSec: () => QUIET_SEC,
    createWorktree: () => Promise.reject(new Error('not used')),
    steps: {
      start: (...args) => c.stepStart(...args).catch(() => undefined),
      ahead: (...args) => c.stepAhead(...args),
      end: (...args) => c.stepEnd(...args).catch(() => undefined),
      relabel: (id, label) => c.relabelStep(id, label),
      unprotected: (id, reason) => c.markUnprotected(id, reason)
    }
  })
  open.push(async () => {
    manager.disposeAll()
    await c.quit()
  })
  const pane = async () => {
    const { id } = await manager.create({ agent: 'gemini', cols: 80, rows: 24, cwd })
    const state = () => manager.get(id)!.status.state
    const type = async (text: string): Promise<void> => {
      for (const key of text) {
        manager.write(id, key)
        await wait(15)
      }
    }
    const send = async (text: string): Promise<void> => {
      await type(text)
      manager.write(id, '\r')
    }
    /** The turn is over, for Regatta too, and what it changed is saved. */
    const over = async (): Promise<void> => {
      await vi.waitUntil(() => state() === 'idle' || state() === 'quiet', { timeout: 20_000, interval: 20 })
      await wait(300)
    }
    await vi.waitUntil(() => manager.screenText(id).includes('hello'), { timeout: 15_000 })
    await wait(300)
    return { id, state, type, send, over, write: (data: string) => manager.write(id, data), resize: (cols: number) => manager.resize(id, cols, 24) }
  }
  const a = await pane()
  const b = await pane()
  for (const [p, name] of [[a, 'a0'], [b, 'b0']] as const) {
    await p.send(`write ${name} 50`)
    await vi.waitUntil(() => existsSync(join(cwd, name)), { timeout: 15_000 })
    await p.over()
    await vi.waitUntil(() => c.project(cwd).some((s) => s.sessionId === p.id), { timeout: 15_000 })
  }
  /** The steps after those first turns, the oldest first: name, files, and whether it is shared. */
  const steps = (): [string, string, boolean][] =>
    c
      .project(cwd)
      .filter((s) => !/ [ab]0 /.test(s.label))
      .reverse()
      .map((s) => [s.label, s.files.map((f) => f.path).join(' '), s.shared === true])
  const read = (name: string): string | null => (existsSync(join(cwd, name)) ? readFileSync(join(cwd, name), 'utf8') : null)
  /** Lets agent A make its second file, once the turn of B is saved if there was one. */
  const go = async (): Promise<void> => {
    await wait(100)
    await vi.waitUntil(() => ![...c['regs']].some((reg) => reg.sessionId === b.id && !reg.toCome), { timeout: 20_000, interval: 20 })
    writeFileSync(signal, '')
  }
  return { a, b, c, cwd, steps, read, go }
}
type Two = Awaited<ReturnType<typeof two>>
type Pane = Two['a']

const A = 'hold a1 a2'
/** Agent A has made one file and is at work until `go`. */
async function atWork({ a, read }: Two): Promise<void> {
  await a.send(A)
  await vi.waitUntil(() => read('a1') !== null, { timeout: 15_000, interval: 20 })
  await wait(200)
}
/** Until agent A is through and both panes are left alone long enough for every step to be saved. */
async function settled({ a, b }: Two): Promise<void> {
  await a.over()
  await b.over()
  await wait(QUIET_SEC * 1000 + 1000)
}
/** The step of agent A comes off as a whole, and nothing else does. */
async function comesOff({ c, cwd, read }: Two, others: string[]): Promise<void> {
  const step = c.project(cwd).find((s) => s.label === A)!
  expect(await c.rollback(step.id)).toMatchObject({ verified: true })
  expect([read('a1'), read('a2')]).toEqual([null, null])
  for (const name of others) expect(read(name)).not.toBeNull()
}

describe.each<Look>(['plain', 'box'])('while agent A works, its step stays its own when the user (prompt: %s)', (look) => {
  it.concurrent.each<[string, (b: Pane) => Promise<void> | void]>([
    ['writes a prompt in the other pane and does not send it', (b) => b.type('a new thought')],
    ['pastes one and does not send it', (b) => b.write('\x1b[200~a new thought\x1b[201~')],
    ['clicks into it, scrolls, moves the cursor and changes its size', async (b) => {
      for (const data of ['\x1b[I', '\x1b[<64;10;10M', '\x1b[A', '\x1b[O']) b.write(data)
      b.resize(100)
      await wait(100)
    }],
    ['presses Enter there on an empty line', (b) => b.write('\r')],
    ['sends a command that changes nothing', (b) => b.send('/status')]
  ])('%s', async (_, use) => {
    const t = await two(look)
    await atWork(t)
    await use(t.b)
    await t.go()
    await settled(t)
    expect(t.steps()).toEqual([[A, 'a1 a2', false]])
    await comesOff(t, ['a0', 'b0'])
  })

  it.concurrent('writes a prompt there and sends it after that turn: each has its own files', async () => {
    const t = await two(look)
    await atWork(t)
    await t.b.type('write b1 ')
    await t.go()
    await t.a.over()
    await vi.waitUntil(() => t.steps().length === 1, { timeout: 10_000 })
    await t.b.send('100')
    await settled(t)
    expect(t.steps()).toEqual([[A, 'a1 a2', false], ['write b1 100', 'b1', false]])
    await comesOff(t, ['a0', 'b0', 'b1'])
  })
})

describe('both steps are shared', () => {
  it.concurrent.each<Look>(['plain', 'box', 'unknown'])('when both agents change files at once (prompt: %s)', async (look) => {
    const t = await two(look)
    await atWork(t)
    await t.b.send('write b1 100')
    await t.go()
    await settled(t)
    expect(t.steps().filter((s) => s[0] === A || s[0] === 'write b1 100').map((s) => s[2])).toEqual([true, true])
    expect((await t.c.rollback(t.c.project(t.cwd).find((s) => s.label === A)!.id)).refused).toBeTruthy()
    expect(t.read('b1')).not.toBeNull()
  })

  it.concurrent('when the first of two prompts changes nothing and the second one does', async () => {
    const t = await two('plain')
    await atWork(t)
    for (const text of ['/status', '\r', 'write b1 100', '\r']) t.b.write(text)
    await vi.waitUntil(() => t.read('b1') !== null, { timeout: 15_000 })
    await t.go()
    await settled(t)
    expect(t.read('b1')).not.toBeNull()
    expect(t.steps().find((s) => s[0] === A)![2]).toBe(true)
  })

  it.concurrent('when the user says yes to an agent that then changes a file', async () => {
    const t = await two('plain')
    await t.b.send('ask b1')
    await vi.waitUntil(() => t.b.state() === 'waiting', { timeout: 10_000 })
    await atWork(t)
    await t.b.send('y')
    await t.go()
    await settled(t)
    expect(t.steps().map((s) => s[2])).toEqual([true, true])
  })

  // Nothing tells a silent command from an agent at rest here, and this one does change a file later.
  it.concurrent.each<Look>(['plain', 'box', 'unknown'])('in doubt: the user writes to an agent that has been silent since its prompt (prompt: %s)', async (look) => {
    const t = await two(look)
    await t.b.send('sleep b1 5000')
    await vi.waitUntil(() => t.b.state() === 'quiet', { timeout: 10_000 })
    await atWork(t)
    await t.b.type('next')
    await vi.waitUntil(() => t.read('b1') !== null, { timeout: 10_000 })
    await t.go()
    await settled(t)
    expect(t.steps().find((s) => s[0] === A)).toEqual([A, expect.any(String), true])
  })
})
