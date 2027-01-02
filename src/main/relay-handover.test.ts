// The handover brief of "Continue in <agent>": it goes out by itself only into the agent's normal input box, as one
// paste. In front of anything else nothing is typed and the pane offers it with a button.
// Drives the real SessionManager, with its real status tracker, and RelayService against a fake agent in a real terminal.

import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import type { AgentKind, DetectedAgent } from '../shared/types'
import { Checkpoints } from './checkpoints'
import { RelayService } from './relay-service'
import { SessionManager } from './sessions'
import { CODEX, COPILOT, COPILOT_TRUST, GEMINI, GEMINI_API_KEY, GEMINI_SIGN_IN, QWEN, QWEN_SIGN_IN, READY, UNKNOWN_MENU } from './status/input-box.screens'

vi.setConfig({ testTimeout: 60_000 })

/**
 * A fake agent CLI. It draws the first screen of AGENT_SCREENS (a JSON file) and the next one after every submitted
 * input. It switches bracketed paste on after AGENT_PASTE_DELAY_MS, never when that is -1. A bracketed paste is one
 * input; a line break outside a paste submits the line. Every submitted input is appended to AGENT_LOG as a JSON line.
 */
const AGENT = String.raw`
const { appendFileSync, readFileSync } = require('node:fs')
const delay = Number(process.env.AGENT_PASTE_DELAY_MS)
const screens = JSON.parse(readFileSync(process.env.AGENT_SCREENS, 'utf8'))
const MARKS = ['\x1b[200~', '\x1b[201~']
const draw = () => { if (screens.length) process.stdout.write('\x1b[2J\x1b[H' + screens.shift().replaceAll('\n', '\r\n')) }
let data = '', buf = '', pasting = false
function submit(line) {
  appendFileSync(process.env.AGENT_LOG, JSON.stringify(line) + '\n')
  draw()
}
function heldBack(s) {
  for (let len = Math.min(5, s.length); len > 0; len--) {
    const suf = s.slice(-len)
    if (MARKS.some((m) => m !== suf && m.startsWith(suf))) return len
  }
  return 0
}
function pump() {
  const keep = heldBack(data)
  const run = keep ? data.slice(0, data.length - keep) : data
  data = keep ? data.slice(data.length - keep) : ''
  let i = 0
  while (i < run.length) {
    if (run.startsWith('\x1b[200~', i)) { pasting = true; i += 6; continue }
    if (run.startsWith('\x1b[201~', i)) { pasting = false; i += 6; continue }
    const ch = run[i++]
    if (pasting) { buf += ch; continue }
    if (ch === '\r' || ch === '\n') { submit(buf); buf = ''; continue }
    buf += ch
  }
}
process.stdin.on('data', (chunk) => { data += chunk.toString(); pump() })
process.stdin.setRawMode(true)
draw()
if (delay >= 0) setTimeout(() => process.stdout.write('\x1b[?2004h'), delay)
`

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
const made: string[] = []
const open: (() => Promise<void>)[] = []

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'regatta-handover-'))
  made.push(dir)
  return dir
}

afterAll(async () => {
  // Panes first, then their folders: a live process must not lose its cwd under it.
  await Promise.all(open.map((close) => close()))
  for (const dir of made) rmSync(dir, { recursive: true, force: true })
})

/** Hands over from a pane at its limit to a new one of `kind` that draws `screens`, one after the other. */
async function handover(kind: AgentKind, screens: string[], opts: { pasteDelay?: number; ceiling?: number; cols?: number } = {}) {
  const base = temp()
  const script = join(base, 'agent.cjs')
  writeFileSync(script, AGENT)
  let env: Record<string, string> = {}
  const next = (name: string, show: string[], pasteDelay: number): string => {
    writeFileSync(join(base, `${name}.json`), JSON.stringify(show))
    env = { AGENT_SCREENS: join(base, `${name}.json`), AGENT_LOG: join(base, `${name}.log`), AGENT_PASTE_DELAY_MS: String(pasteDelay) }
    return env['AGENT_LOG']!
  }
  const agent = (of: AgentKind): DetectedAgent =>
    ({ kind: of, name: of, short: of, command: of, args: [script], monogram: 'T', color: '#000000', signals: 'output', installed: true, path: process.execPath, version: of === 'copilot' ? 'GitHub Copilot CLI 1.0.129.' : null }) as DetectedAgent
  const checkpoints = new Checkpoints({ baseDir: () => join(base, 'checkpoints'), emitChanged: () => undefined, log: () => undefined })
  const manager = new SessionManager({
    env: () => ({ ...(process.env as Record<string, string>), ...env }),
    agents: () => (['aider', kind] as AgentKind[]).map(agent),
    hooks: {} as never,
    workspaceRoot: () => base,
    emit: () => undefined,
    // A first screen that stands still turns quiet long before anybody has read it.
    quietAfterSec: () => 1,
    createWorktree: () => Promise.reject(new Error('not used')),
    steps: {
      start: (id, of, cwd, label) => checkpoints.stepStart(id, of, cwd, label),
      end: (id) => checkpoints.stepEnd(id),
      relabel: (id, label) => checkpoints.relabelStep(id, label),
      unprotected: (id, reason) => checkpoints.markUnprotected(id, reason)
    }
  })
  open.push(async () => {
    manager.disposeAll()
    await checkpoints.quit()
  })
  const cwd = temp()
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd })
  writeFileSync(join(cwd, 'note.txt'), 'one\n')
  execFileSync('git', ['add', 'note.txt'], { cwd })
  execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init'], { cwd })
  next('old', ["You've hit your usage limit."], 0)
  const old = await manager.create({ agent: 'aider', cols: opts.cols ?? 80, rows: 40, cwd })
  await vi.waitUntil(() => manager.get(old.id)?.limit, { timeout: 15_000, interval: 50 })
  const log = next('new', screens, opts.pasteDelay ?? 0)
  const relay = new RelayService({ sessions: manager, emitLimit: () => undefined, readyCeilingMs: opts.ceiling })
  const { id } = await relay.continueIn(old.id, kind)
  return {
    manager,
    relay,
    id,
    /** Every input the new agent got, one entry per submitted line. An entry still being written has no line break yet. */
    inputs: (): string[] => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').slice(0, -1).map((l) => JSON.parse(l) as string) : []),
    card: () => manager.get(old.id)?.limit ?? null,
    notice: () => manager.get(id)?.notice,
    shows: (text: string) => vi.waitUntil(() => manager.screenText(id).includes(text), { timeout: 15_000, interval: 50 })
  }
}
type Handed = Awaited<ReturnType<typeof handover>>

/** The whole brief came as one input with its line breaks, Enter went out, and the old pane dropped its card. */
async function arrived(h: Handed, before = 0): Promise<void> {
  await vi.waitUntil(() => h.inputs().length > before, { timeout: 25_000, interval: 50 })
  await vi.waitUntil(() => h.card() === null, { timeout: 5000, interval: 50 })
  await wait(500)
  expect(h.inputs()).toHaveLength(before + 1)
  expect(h.inputs()[before]).toMatch(/^Continuing work that[^]*\n[^]*Carry on from here\.$/)
  expect(h.notice()).toBeUndefined()
}

/** Nothing but `typed` reached the agent, the old pane has its card, and the new one offers the brief. */
async function offered(h: Handed, text: string, typed: string[] = []): Promise<void> {
  await vi.waitUntil(() => h.notice() || h.inputs().length > typed.length, { timeout: 25_000, interval: 50 })
  await wait(2500)
  expect(h.inputs()).toEqual(typed)
  expect(h.notice()).toMatchObject({ text: expect.stringContaining(text), brief: expect.stringContaining('Carry on from here.'), send: true })
  expect(h.card()).not.toBeNull()
}

describe.concurrent('a handover', () => {
  it.each(READY)('%s: goes out by itself at a normal start', async (kind, screen) => {
    await arrived(await handover(kind, [screen]))
  })

  it('waits for an agent that takes its time, and still arrives as one paste', async () => {
    const h = await handover('codex', [CODEX], { pasteDelay: 6000 })
    await wait(4500)
    expect(h.inputs()).toEqual([])
    await arrived(h)
  })

  // The three points of the review of 8f8924d.
  it('is never typed into a menu nobody knows, also after the pane turned quiet', async () => {
    const h = await handover('codex', [UNKNOWN_MENU], { ceiling: 5000 })
    await vi.waitUntil(() => h.manager.get(h.id)?.status.state === 'quiet', { timeout: 10_000, interval: 50 })
    await offered(h, 'did not show its input box within 5 seconds')
  })

  it('is never typed into the first sign-in screen of Qwen Code', async () => {
    await offered(await handover('qwen', [QWEN_SIGN_IN, QWEN], { ceiling: 5000 }), 'did not show its input box')
  })

  it('never becomes the API key after the sign-in question of Gemini CLI', async () => {
    const h = await handover('gemini', [GEMINI_SIGN_IN, GEMINI_API_KEY, GEMINI])
    await h.shows('Get started')
    // Nobody answers before the tracker has read the question.
    await wait(500)
    h.manager.write(h.id, '\r')
    await h.shows('Enter Gemini API Key')
    await offered(h, 'You typed in this pane first', [''])
    // Also not once the key is in and the input box is there. Now it is the person who sends it.
    h.manager.write(h.id, 'key\r')
    await h.shows('Type your message')
    await wait(2000)
    expect(h.inputs()).toEqual(['', 'key'])
    h.relay.sendBrief(h.id)
    h.relay.sendBrief(h.id)
    await arrived(h, 2)
  })

  it('is left to the person when a question was there first', async () => {
    await offered(await handover('codex', ['Do you trust the files in this folder?\nPress enter to continue']), 'asked something first')
  })

  it('is never typed into the Copilot trust question above the empty box', async () => {
    await offered(await handover('copilot', [`${COPILOT_TRUST}\n${COPILOT}`]), 'asked something first')
  })

  it('is left to the person when a narrow pane breaks the row of the input box', async () => {
    await offered(await handover('gemini', [GEMINI], { cols: 30, ceiling: 4000 }), 'did not show its input box')
  })

  it('is left to the person with an agent whose input box nobody knows', async () => {
    const h = await handover('grok', ['❯ '])
    await offered(h, 'cannot tell when Grok is ready')
    h.relay.sendBrief(h.id)
    await arrived(h)
  })

  it('does not join text that somebody typed, also when the button is pressed', async () => {
    const h = await handover('grok', ['❯ '])
    await offered(h, 'cannot tell when Grok is ready')
    h.manager.write(h.id, 'please ')
    h.relay.sendBrief(h.id)
    await offered(h, 'There is unsent text in this pane')
    h.manager.write(h.id, '\r')
    await vi.waitUntil(() => h.inputs().length === 1, { timeout: 15_000, interval: 50 })
    h.relay.sendBrief(h.id)
    await arrived(h, 1)
  })

  it('does not answer a question, also when the button is pressed', async () => {
    const h = await handover('codex', ['Do you trust the files in this folder?\nPress enter to continue', CODEX])
    await offered(h, 'asked something first')
    h.relay.sendBrief(h.id)
    await offered(h, 'is asking something')
    h.manager.write(h.id, '\r')
    await h.shows('Ask Codex to do anything')
    h.relay.sendBrief(h.id)
    await arrived(h, 1)
  })

  it('is never typed line by line, also when the person sends it', async () => {
    const h = await handover('codex', [CODEX], { pasteDelay: -1, ceiling: 1500 })
    await offered(h, 'did not show its input box')
    h.relay.sendBrief(h.id)
    await offered(h, 'does not take pasted text yet')
  })
})
