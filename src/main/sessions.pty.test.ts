// Prompts to a program in a real terminal that changes a file the moment it gets a line, with real checkpoints.

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest'
import type { DetectedAgent } from '../shared/types'
import { Checkpoints } from './checkpoints'
import { SessionManager } from './sessions'

vi.setConfig({ testTimeout: 60_000 })

/** Line n makes file-n and goes to the log, which is not in the project. */
const AGENT = `
const { createInterface } = require('node:readline')
const { appendFileSync, writeFileSync } = require('node:fs')
const prompt = process.env.AGENT_PROMPT
let n = 0
process.stdout.write('hello\\r\\n' + prompt)
createInterface({ input: process.stdin, output: process.stdout, terminal: true, prompt: '' }).on('line', (line) => {
  writeFileSync('file-' + ++n, line)
  appendFileSync(process.env.AGENT_LOG, JSON.stringify(line) + '\\n')
  process.stdout.write('done\\r\\n' + prompt)
})
`
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
const made: string[] = []
const open: (() => Promise<void>)[] = []
const path = process.env['PATH']
function temp(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'regatta-pty-')))
  made.push(dir)
  return dir
}

// Every snapshot takes a while, as in a large project.
beforeAll(() => {
  const bin = temp()
  const git = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
  writeFileSync(join(bin, 'git'), `#!/bin/sh\nfor a in "$@"; do [ "$a" = add ] && sleep 0.4; done\nexec '${git}' "$@"\n`, { mode: 0o755 })
  process.env['PATH'] = `${bin}${delimiter}${path}`
})
afterEach(async () => {
  for (const close of open.splice(0)) await close()
})
afterAll(() => {
  process.env['PATH'] = path
  for (const dir of made) rmSync(dir, { recursive: true, force: true })
})

function start(prompt = '> ', quietAfterSec = 60) {
  const base = temp()
  const script = join(temp(), 'agent.cjs')
  writeFileSync(script, AGENT)
  const logs = new Map<string, string>()
  const c = new Checkpoints({ baseDir: () => base, emitChanged: () => undefined, log: () => undefined })
  const agent = { kind: 'gemini', name: 'g', short: 'g', command: 'g', args: [script], monogram: 'G', color: '#000000', signals: 'output', installed: true, path: process.execPath, version: null } as DetectedAgent
  let log = ''
  const manager = new SessionManager({
    env: () => ({ ...(process.env as Record<string, string>), AGENT_PROMPT: prompt, AGENT_LOG: log }),
    agents: () => [agent],
    hooks: {} as never,
    workspaceRoot: () => base,
    emit: () => undefined,
    quietAfterSec: () => quietAfterSec,
    createWorktree: () => Promise.reject(new Error('not used')),
    steps: {
      start: (id, kind, cwd, label) => c.stepStart(id, kind, cwd, label),
      end: (id) => c.stepEnd(id),
      relabel: (id, label) => c.relabelStep(id, label),
      unprotected: (id, reason) => c.markUnprotected(id, reason)
    }
  })
  open.push(async () => {
    manager.disposeAll()
    await c.quit()
  })
  /** A pane in a project of its own. Its first turn is over and saved. */
  const pane = async () => {
    const cwd = temp()
    mkdirSync(join(cwd, 'src'))
    writeFileSync(join(cwd, 'src', 'page'), '1')
    log = join(temp(), 'log')
    const { id } = await manager.create({ agent: 'gemini', cols: 80, rows: 24, cwd })
    logs.set(id, log)
    const lines = (): string[] => (existsSync(logs.get(id)!) ? readFileSync(logs.get(id)!, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string) : [])
    /** The steps that changed something, the oldest first, once there are as many files in them as lines came in. */
    const steps = async (count: number) => {
      await vi.waitUntil(() => lines().length === count, { timeout: 15_000 })
      const all = () => c.list(id).filter((s) => !s.id.startsWith('notice')).reverse()
      await vi.waitUntil(() => all().flatMap((s) => s.files).length >= count, { timeout: 15_000 }).catch(() => undefined)
      return all().map((s) => ({ label: s.label, files: s.files.map((f) => f.path) }))
    }
    await vi.waitUntil(() => manager.screenText(id).includes('hello'), { timeout: 15_000 })
    manager.write(id, 'first')
    await wait(80)
    manager.write(id, '\r')
    expect(await steps(1)).toEqual([{ label: 'first', files: ['file-1'] }])
    return { id, cwd, lines, steps }
  }
  return { manager, c, pane }
}

type Way = (manager: SessionManager, id: string) => Promise<void> | void
const ways: [string, Way][] = [
  ['typed', async (m, id) => {
    for (const key of 'second prompt') {
      m.write(id, key)
      await wait(15)
    }
    m.write(id, '\r')
  }],
  ['pasted, then Enter', async (m, id) => {
    m.write(id, '\x1b[200~second prompt\x1b[201~')
    await wait(60)
    m.write(id, '\r')
  }],
  ['pasted with the line break', (m, id) => m.write(id, 'second prompt\r')],
  ['a broadcast', (m, id) => void m.broadcast([id], 'second prompt')],
  ['written by Regatta itself', async (m, id) => {
    m.write(id, 'second prompt', false)
    await wait(150)
    m.write(id, '\r', false)
  }]
]

it.each(ways)('a prompt soon after the last one is in its own step, with its name: %s', async (_, send) => {
  const { manager, c, pane } = start()
  const { id, cwd, steps, lines } = await pane()
  await send(manager, id)
  expect(await steps(2)).toEqual([
    { label: 'first', files: ['file-1'] },
    { label: 'second prompt', files: ['file-2'] }
  ])
  expect(lines()).toEqual(['first', 'second prompt'])
  expect((await c.rollback(c.list(id)[0]!.id)).verified).toBe(true)
  expect(readdirSync(cwd).sort()).toEqual(['file-1', 'src'])
})

it('so is one in a pane that Regatta calls quiet, because it does not know the prompt of the program', async () => {
  const { manager, pane } = start('ready', 1)
  const { id, steps } = await pane()
  expect(manager.get(id)!.status.state).toBe('quiet')
  // A click into the pane and another size are no prompt.
  manager.write(id, '\x1b[I')
  manager.resize(id, 90, 30)
  await wait(100)
  await ways[0]![1](manager, id)
  expect(await steps(2)).toEqual([
    { label: 'first', files: ['file-1'] },
    { label: 'second prompt', files: ['file-2'] }
  ])
})

it('a broadcast to several panes is a step in each', async () => {
  const { manager, pane } = start()
  const panes = [await pane(), await pane()]
  manager.broadcast(panes.map((p) => p.id), 'both of you')
  for (const { steps } of panes) expect((await steps(2))[1]).toEqual({ label: 'both of you', files: ['file-2'] })
})

it('two prompts sent at once arrive in order, and what both change is in a step', async () => {
  const { manager, pane } = start()
  const { id, steps, lines } = await pane()
  for (const text of ['second', '\r', 'third', '\r']) manager.write(id, text)
  const saved = await steps(3)
  expect(lines()).toEqual(['first', 'second', 'third'])
  expect(saved.flatMap((s) => s.files).sort()).toEqual(['file-1', 'file-2', 'file-3'])
  expect(saved[1]!.label).toBe('second')
})
