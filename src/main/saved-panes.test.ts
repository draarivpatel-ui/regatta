// The panes that can come back after a restart: what is saved of them, when, and what is taken from a file.

import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AGENTS } from '../shared/agents'
import type { AgentKind, DetectedAgent } from '../shared/types'

const disk = vi.hoisted(() => ({ calls: [] as string[], stopAt: '' }))
vi.mock('node:fs', async (original) => {
  const real = await original<typeof import('node:fs')>()
  const watched = Object.fromEntries(
    (['openSync', 'writeFileSync', 'fsyncSync', 'renameSync', 'rmSync', 'readdirSync', 'readFileSync'] as const).map((name) => [
      name,
      (...args: unknown[]) => {
        disk.calls.push(name)
        if (disk.stopAt === name) throw new Error(`stopped at ${name}`)
        return (real[name] as (...a: unknown[]) => unknown)(...args)
      }
    ])
  )
  return { ...real, ...watched }
})

const spawned: { file: string; args: string[] }[] = []
const fail = { launch: false }
vi.mock('@lydell/node-pty', () => ({
  spawn: (file: string, args: string[]) => {
    if (fail.launch) throw new Error('no terminal')
    spawned.push({ file, args })
    return { pid: 1, onData() {}, onExit() {}, write() {}, kill() {}, resize() {} }
  }
}))

const { PaneList, PANES_FILE, isOwnCodexChat, opensOtherChat, readPanesFile, removePanesFiles, savedFolders } = await import('./saved-panes')
const { SessionManager } = await import('./sessions')

const CHAT = '550e8400-e29b-41d4-a716-446655440000'
const OTHER = '6fa459ea-ee8a-4ca4-894e-db77e160355e'
let dir = ''
let file = ''
const open: (() => void)[] = []

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'regatta-panes-')))
  file = join(dir, PANES_FILE)
  disk.calls.length = spawned.length = 0
})
afterEach(() => {
  disk.stopAt = ''
  fail.launch = false
  vi.useRealTimers()
  for (const end of open.splice(0)) end()
  rmSync(dir, { recursive: true, force: true })
})

/** The clock of these tests is set by hand, so a busy computer changes nothing. */
const wait = async (ms: number): Promise<void> => void (await vi.advanceTimersByTimeAsync(ms))
const agent = (kind: 'claude' | 'codex' | 'gemini' | 'shell'): DetectedAgent => ({ ...AGENTS[kind], installed: true, path: `/bin/${kind}`, version: null })

/** The app from its start to its quit, as far as panes go. */
function app(saving = true, codexHome = join(dir, 'codex')) {
  const list = new PaneList({ dir, codexHome: () => codexHome })
  const manager = new SessionManager({
    env: () => ({ SECRET_TOKEN: 'key-in-the-environment' }),
    agents: () => [agent('claude'), agent('codex'), agent('gemini'), agent('shell')],
    hooks: { claudeSettings: () => '{}', codexArgs: () => ['-c', 'notify=["x"]'] } as never,
    workspaceRoot: () => dir,
    emit: () => undefined,
    quietAfterSec: () => 60,
    createWorktree: async () => ({ path: join(dir, 'lane'), cwd: join(dir, 'lane', 'app'), branch: 'regatta/lane' }),
    projectSetup: () => 'sleep 5',
    panes: list
  })
  const read = readPanesFile(file)
  if (read) list.bringBack(read.panes.map((pane, i) => ({ id: `back-${i}`, pane })))
  if (saving) list.setSaving(true)
  const quit = (): void => {
    list.finish()
    manager.disposeAll()
  }
  open.push(quit)
  const start = async (kind: AgentKind, extra = {}): Promise<string> => (await manager.create({ agent: kind, cols: 80, rows: 24, cwd: dir, ...extra })).id
  return { list, manager, quit, start }
}
const saved = (): { agent: string; chat: string | null; setupDone: boolean; lastUsed: number }[] => JSON.parse(readFileSync(file, 'utf8')).panes

describe('the list of panes', () => {
  beforeEach(() => void vi.useFakeTimers())

  it('is still whole after open, press nothing, quit, open, quit, open', async () => {
    const first = app()
    await first.start('claude')
    await first.start('shell')
    await first.start('gemini')
    first.quit()
    const before = saved()
    expect(before.map((p) => p.agent)).toEqual(['claude', 'shell', 'gemini'])
    for (let i = 0; i < 2; i++) {
      const next = app()
      await wait(600)
      expect(next.manager.list()).toEqual([])
      next.quit()
      await wait(600)
      expect(saved()).toEqual(before)
    }
    expect(app().list.list().map((s) => [s.pane.agent, s.live])).toEqual([['claude', false], ['shell', false], ['gemini', false]])
    expect(spawned).toHaveLength(3)
  })

  it('is not emptied by the quit, which closes every pane and takes up to 6 seconds', async () => {
    const { start, quit } = app()
    await start('claude')
    await start('shell')
    quit()
    await wait(700)
    expect(saved().map((p) => p.agent)).toEqual(['claude', 'shell'])
  })

  it('keeps the place and the chat of a pane that is started again', async () => {
    const first = app()
    const id = await first.start('claude')
    await first.start('shell')
    first.manager.onHook(id, 'UserPromptSubmit', { session_id: CHAT, prompt: 'x' })
    first.quit()

    const second = app()
    const [claude] = second.list.list()
    await second.manager.create({ agent: 'claude', cols: 80, rows: 24, cwd: dir }, undefined, null, { id: claude!.id, chat: claude!.pane.chat })
    expect(second.list.list().map((s) => [s.id, s.pane.agent, s.live])).toEqual([['back-0', 'claude', true], ['back-1', 'shell', false]])
    // Not a word was sent, and it is known from the press on.
    second.quit()
    expect(saved().map((p) => p.chat)).toEqual([CHAT, null])
  })

  it('saves a change half a second later, with rights for nobody else', async () => {
    const { start, manager } = app()
    const id = await start('shell')
    expect(existsSync(file)).toBe(false)
    await wait(600)
    expect(saved()).toHaveLength(1)
    expect(statSync(file).mode & 0o777).toBe(0o600)
    manager.remove(id)
    await wait(600)
    expect(saved()).toEqual([])
  })

  it('touches no file while the setting is off, and still knows the chats when it is turned on', async () => {
    const { start, manager, list } = app(false)
    disk.calls.length = 0
    const id = await start('claude')
    manager.onHook(id, 'UserPromptSubmit', { session_id: CHAT })
    manager.onHook(await start('codex'), 'notify', { 'thread-id': OTHER })
    await wait(600)
    expect(disk.calls).toEqual([])
    list.setSaving(true)
    await wait(600)
    expect(saved().map((p) => p.chat)).toEqual([CHAT, null])
    list.setSaving(false)
    await start('shell')
    await wait(600)
    expect(saved()).toHaveLength(2)
  })

  it('holds no argument, prompt, command, environment or transcript', async () => {
    const { start, manager, quit } = app()
    const id = await start('claude', { args: ['--key', 'key-in-an-argument'], title: 'title-of-mine' })
    manager.write(id, 'words of a prompt\r')
    manager.onHook(id, 'UserPromptSubmit', { session_id: CHAT, prompt: 'words of a prompt', transcript_path: '/transcript/path' })
    manager.onHook(await start('codex'), 'notify', { 'thread-id': OTHER, 'last-assistant-message': 'words of an answer' })
    quit()
    const text = readFileSync(file, 'utf8')
    expect(text).toContain(CHAT)
    expect(text).not.toMatch(/key-in|words of|title-of|transcript|sleep 5|\/bin\/|notify/)
    expect(Object.keys(saved()[0]!).sort()).toEqual(['account', 'agent', 'begun', 'branch', 'chat', 'cwd', 'lastUsed', 'setupDone', 'worktree'])
  })

  it.each(['openSync', 'writeFileSync', 'fsyncSync', 'renameSync'])('keeps the file from before when a save stops at %s', async (step) => {
    const { start, quit } = app()
    await start('shell')
    await wait(600)
    const before = readFileSync(file, 'utf8')
    disk.calls.length = 0
    disk.stopAt = step
    await start('gemini')
    await wait(600)
    expect(disk.calls).toContain(step)
    expect(readFileSync(file, 'utf8')).toBe(before)
    disk.stopAt = ''
    expect(readdirSync(dir)).toEqual([PANES_FILE])
    // The next chance takes what the failed save left.
    quit()
    expect(saved().map((p) => p.agent)).toEqual(['shell', 'gemini'])
  })

  it('writes the new file to the disk before it takes the place of the old one', async () => {
    const { start, quit } = app()
    await start('shell')
    disk.calls.length = 0
    quit()
    expect(disk.calls.filter((c) => /open|write|fsync|rename/.test(c))).toEqual(['openSync', 'writeFileSync', 'fsyncSync', 'renameSync'])
  })

  it('knows a folder whose setup did not finish', async () => {
    const { start, quit } = app()
    mkdirSync(join(dir, 'lane', 'app'), { recursive: true })
    await start('gemini', { cwd: undefined, isolate: true })
    quit()
    expect(JSON.parse(readFileSync(file, 'utf8')).panes[0]).toMatchObject({ setupDone: false, worktree: join(dir, 'lane'), cwd: join(dir, 'lane', 'app'), branch: 'regatta/lane' })
  })

  it('says a pane was used when it opened, at a prompt and when it last changed before the quit', async () => {
    vi.setSystemTime(1_000_000)
    const { start, manager, quit } = app()
    const id = await start('shell')
    vi.setSystemTime(2_000_000)
    manager.write(id, 'ls\r')
    vi.advanceTimersByTime(600)
    expect(saved()[0]!.lastUsed).toBe(2_000_000)
    vi.setSystemTime(3_000_000)
    quit()
    expect(saved()[0]!.lastUsed).toBeGreaterThanOrEqual(2_000_000)
    expect(saved()[0]!.lastUsed).toBeLessThan(2_100_000)
  })
})

describe('panes that cannot be kept', () => {
  beforeEach(() => void vi.useFakeTimers())
  const slot = (i: number, cwd = '/work/shop') => ({ id: `p${i}`, pane: { agent: 'shell' as const, cwd, worktree: null, branch: null, account: null, chat: null, begun: true, lastUsed: 1, setupDone: true } })

  it('are none when there are 200 of them', () => {
    const { list, quit } = app()
    list.bringBack(Array.from({ length: 200 }, (_, i) => slot(i, `/work/${'a'.repeat(1000)}`)))
    quit()
    expect(readPanesFile(file)).toMatchObject({ lost: 0, panes: { length: 200 } })
  })

  it('are counted: more than 256, and folders with a name that is not safe to show', () => {
    const { list, quit } = app()
    list.bringBack([slot(0, '/work/a\nb'), ...Array.from({ length: 258 }, (_, i) => slot(i + 1))])
    quit()
    expect(saved()).toHaveLength(256)
    expect(readPanesFile(file)!.lost).toBe(3)
    // They are gone by the next start, so that one says it, and no other.
    const next = app()
    next.quit()
    expect(readPanesFile(file)!.lost).toBe(0)
  })
})

describe('a line that can take a Codex pane to another chat', () => {
  it.each([
    ['/new', false],
    ['/clear', false],
    ['/resume', false],
    ['/fork', false],
    ['/new boat list', false],
    ['/', false],
    ['/re', false],
    ['/ne', false],
    ['', true],
    ['/', true],
    ['some words/new', true],
    ['/new a/b', true]
  ])('%j, with other keys: %s', (line, edited) => {
    expect(opensOtherChat(line, edited, false)).toBe(true)
  })

  it.each([
    ['', false],
    ['/newfoo bar', false],
    ['/newer', false],
    ['/ne boats', false],
    ['/resumes the work', false],
    ['/status', false],
    ['/compact', false],
    ['make a /new page', false],
    ['new', false],
    ['fix the list', true]
  ])('is not %j, with other keys: %s', (line, edited) => {
    expect(opensOtherChat(line, edited, false)).toBe(false)
  })

  it('can be a wrong one from before that was put right with other keys', () => {
    expect(opensOtherChat('ew', true, true)).toBe(true)
    expect(opensOtherChat('fix the list', false, true)).toBe(false)
  })
})

describe('the chat of a pane', () => {
  it('continues only at the one launch it is asked for: a restart or another sign-in opens a new one', async () => {
    const { manager, list } = app()
    const { id } = await manager.create({ agent: 'claude', cols: 80, rows: 24, cwd: dir }, undefined, null, { id: 'old', chat: CHAT })
    expect(spawned[0]!.args.slice(0, 2)).toEqual(['--resume', CHAT])
    const again = await manager.restart(id)
    expect(spawned[1]!.args).not.toContain(CHAT)
    expect(list.list()[0]!.pane.chat).toBe(null)
    await manager.create({ agent: 'claude', cols: 80, rows: 24, cwd: dir }, undefined, null, { id: 'two', chat: OTHER })
    await manager.setAccount('two', 'claude:work')
    expect(spawned[3]!.args).not.toContain(OTHER)
    expect(again.id).not.toBe('old')
  })

  it('is passed to Codex before our own arguments', async () => {
    const { manager } = app()
    await manager.create({ agent: 'codex', cols: 80, rows: 24, cwd: dir }, undefined, null, { id: 'old', chat: CHAT })
    expect(spawned[0]!.args).toEqual(['resume', CHAT, '-c', 'notify=["x"]'])
  })

  it('counts for Claude Code from its first prompt, is forgotten at /clear and changes at /resume', async () => {
    const { start, manager, list } = app()
    const id = await start('claude')
    const chat = (): string | null => list.list()[0]!.pane.chat
    manager.onHook(id, 'SessionStart', { session_id: CHAT, source: 'startup' })
    expect(chat()).toBe(null)
    manager.onHook(id, 'UserPromptSubmit', { session_id: CHAT })
    expect(chat()).toBe(CHAT)
    manager.onHook(id, 'SessionStart', { session_id: CHAT, source: 'compact' })
    manager.onHook(id, 'UserPromptSubmit', { session_id: OTHER, agent_id: 'helper' })
    manager.onHook(id, 'UserPromptSubmit', { session_id: '--dangerous' })
    expect(chat()).toBe(CHAT)
    manager.onHook(id, 'SessionStart', { session_id: OTHER, source: 'clear' })
    expect(chat()).toBe(null)
    manager.onHook(id, 'SessionStart', { session_id: OTHER, source: 'resume' })
    // It says so itself, so what was typed does not matter.
    for (const data of ['/resume', '\r']) manager.write(id, data)
    expect(chat()).toBe(OTHER)
  })

  it('counts for Codex when its file says it is no helper', async () => {
    const own = '019b7000-0000-7000-8000-000000000001'
    const helper = '019b7000-0000-7000-8000-000000000002'
    const lost = '019b7000-0000-7000-8000-000000000003'
    const made = new Date(parseInt('019b70000000', 16))
    const day = join(dir, 'codex', 'sessions', String(made.getFullYear()), String(made.getMonth() + 1).padStart(2, '0'), String(made.getDate()).padStart(2, '0'))
    mkdirSync(day, { recursive: true })
    const meta = (id: string, more: object): string => `${JSON.stringify({ type: 'session_meta', payload: { id, source: 'cli', ...more } })}\n{"text":"words"}\n`
    writeFileSync(join(day, `rollout-2025-12-30T10-00-00-${own}.jsonl`), meta(own, {}))
    writeFileSync(join(day, `rollout-2025-12-30T10-00-00-${helper}.jsonl`), meta(helper, { source: { subagent: { thread_spawn: { parent_thread_id: own } } } }))
    expect(await isOwnCodexChat(join(dir, 'codex'), own)).toBe(true)
    writeFileSync(join(day, `rollout-2025-12-30T10-00-00-${own}.jsonl`), meta(own, { parent_thread_id: helper }))
    expect(await isOwnCodexChat(join(dir, 'codex'), own)).toBe(false)
    writeFileSync(join(day, `rollout-2025-12-30T10-00-00-${own}.jsonl`), meta(own, {}))
    const { start, manager, list } = app()
    const id = await start('codex')
    for (const chat of [own, helper, lost]) manager.onHook(id, 'notify', { type: 'agent-turn-complete', 'thread-id': chat })
    await vi.waitFor(() => expect(list.list()[0]!.pane.chat).toBe(own))
    await new Promise((r) => setTimeout(r, 50))
    expect(list.list()[0]!.pane.chat).toBe(own)

    // Another chat opens. What Codex said about the one before does not count, also when it is still being looked at.
    const type = (text: string): void => [text, '\r'].forEach((data) => manager.write(id, data))
    const chat = (): string | null => list.list()[0]!.pane.chat
    type('fix the list')
    expect(chat()).toBe(own)
    type('/new')
    expect(chat()).toBe(null)
    manager.onHook(id, 'notify', { 'thread-id': own })
    type('/clear')
    await new Promise((r) => setTimeout(r, 50))
    expect(chat()).toBe(null)
    // It counts again after the next turn in it.
    manager.onHook(id, 'notify', { 'thread-id': own })
    await vi.waitFor(() => expect(chat()).toBe(own))
    // Codex does not know /nwe and leaves it there. The person goes to its end and puts it right.
    type('/nwe')
    expect(chat()).toBe(own)
    for (const key of ['\x1b[F', '\x7f', '\x7f', 'ew', '\r']) manager.write(id, key)
    expect(chat()).toBe(null)
    manager.onHook(id, 'notify', { 'thread-id': own })
    await vi.waitFor(() => expect(chat()).toBe(own))
    // Chosen with the arrow keys, from the menu or the list of agents.
    for (const key of ['\x1b[D', '\x1b[B', '\r']) manager.write(id, key)
    expect(chat()).toBe(null)
  })

  it('is forgotten at /new in Codex also while the setting is off', async () => {
    const own = '019b7000-0000-7000-8000-000000000001'
    const { start, manager, list } = app(false)
    const id = await start('codex')
    manager.onHook(id, 'notify', { 'thread-id': own })
    for (const data of ['/new', '\r']) manager.write(id, data)
    const made = new Date(parseInt('019b70000000', 16))
    const day = join(dir, 'codex', 'sessions', String(made.getFullYear()), String(made.getMonth() + 1).padStart(2, '0'), String(made.getDate()).padStart(2, '0'))
    mkdirSync(day, { recursive: true })
    writeFileSync(join(day, `rollout-x-${own}.jsonl`), JSON.stringify({ type: 'session_meta', payload: { id: own, source: 'cli' } }))
    list.setSaving(true)
    await new Promise((r) => setTimeout(r, 50))
    expect(list.list()[0]!.pane.chat).toBe(null)
  })

  it('is one that never began until something is sent, and again after /clear', async () => {
    const { start, manager, list } = app()
    const id = await start('claude')
    const begun = (): boolean => list.list()[0]!.pane.begun
    manager.onHook(id, 'SessionStart', { session_id: CHAT, source: 'startup' })
    expect(begun()).toBe(false)
    manager.write(id, 'hello\r')
    expect(begun()).toBe(true)
    manager.onHook(id, 'UserPromptSubmit', { session_id: CHAT })
    manager.onHook(id, 'SessionStart', { session_id: OTHER, source: 'clear' })
    expect(begun()).toBe(false)
  })
})

describe('a file of panes', () => {
  const good = { agent: 'claude', cwd: '/work/shop', worktree: null, branch: null, account: 'claude:system', chat: CHAT, begun: true, lastUsed: 5, setupDone: true }
  const write = (panes: unknown, rest: object = {}): void => writeFileSync(file, JSON.stringify({ version: 1, layout: { id: 'four', pinned: true }, panes, ...rest }), { mode: 0o600 })
  const readOne = (patch: object): object | undefined => {
    write([{ ...good, ...patch }, good])
    const { panes, lost } = readPanesFile(file, 10)!
    expect(panes.at(-1)).toEqual(good)
    expect(lost).toBe(2 - panes.length)
    return panes.length === 2 ? panes[0] : undefined
  }

  it('gives back the panes and the layout', () => {
    write([good])
    expect(readPanesFile(file, 10)).toEqual({ panes: [good], layout: { id: 'four', pinned: true }, lost: 0 })
    rmSync(file)
    expect(readPanesFile(file)).toBe(null)
  })

  it.each([
    ['an unknown agent', { agent: 'rm' }],
    ['an agent that is no text', { agent: { kind: 'claude' } }],
    ['a folder that is not absolute', { cwd: 'shop' }],
    ['a folder with a way out', { cwd: '/work/../etc' }],
    ['a folder with a control character', { cwd: '/work/\u001b[2Jshop' }],
    ['a folder that turns the text around', { cwd: '/work/\u202epohs' }],
    ['a folder that is too long', { cwd: `/${'a'.repeat(1024)}` }],
    ['a worktree that is no folder', { worktree: '--force' }],
    ['a worktree the folder is not in', { worktree: '/work/other' }]
  ])('leaves out a pane with %s, and keeps the others', (_name, patch) => {
    expect(readOne(patch)).toBeUndefined()
  })

  it.each([
    ['a chat that is an option', { chat: '--dangerously-skip-permissions' }, { chat: null }],
    ['a chat with more behind it', { chat: `${CHAT} --flag` }, { chat: null }],
    ['a chat of an agent that cannot continue one', { agent: 'gemini' }, { agent: 'gemini', chat: null }],
    ['a branch with a line break', { branch: 'a\nb' }, { branch: null }],
    ['a sign-in that is a path', { account: 'claude:../../x' }, { account: null }],
    ['a time that has not come', { lastUsed: 11 }, { lastUsed: null }],
    ['a setup that is not said to be done', { setupDone: 'yes' }, { setupDone: false }],
    ['fields nobody knows', { args: ['--yes'], command: 'rm' }, {}]
  ])('does not believe %s', (_name, patch, expected) => {
    expect(readOne(patch)).toEqual({ ...good, ...expected })
  })

  it('takes 256 panes at most and says how many are not there, and takes no layout it does not know', () => {
    write(Array.from({ length: 260 }, () => good), { layout: { id: 'hundred', pinned: true }, lost: 2 })
    const { panes, layout, lost } = readPanesFile(file, 10)!
    expect(panes).toHaveLength(256)
    expect(lost).toBe(6)
    expect(layout).toBe(null)
  })

  it.each([
    ['half a file', () => writeFileSync(file, '{"version":1,"pan', { mode: 0o600 })],
    ['a newer version', () => write([good], { version: 2 })],
    ['more than 1 MB', () => write([good], { more: 'x'.repeat(1024 * 1024) })],
    ['a file others can write', () => (write([good]), chmodSync(file, 0o620))],
    ['a link', () => (write([good]), renameSync(file, join(dir, 'elsewhere')), symlinkSync(join(dir, 'elsewhere'), file))],
    ['a folder', () => mkdirSync(file)],
    ['a pipe', () => execFileSync('mkfifo', [file])]
  ])('cannot be used when it is %s', (_name, make) => {
    make()
    expect(() => readPanesFile(file)).toThrow()
  })

  it('names the folders that are in use, also when it was set aside or is of a newer version, but not once nothing offers it', () => {
    write([{ ...good, cwd: '/lanes/old' }])
    renameSync(file, join(dir, 'regatta-panes.aside-3.json'))
    writeFileSync(join(dir, 'regatta-panes-start.json'), JSON.stringify({ starts: 0, aside: ['regatta-panes.aside.json', 'regatta-panes.aside-2.json', '../regatta-panes.aside.json'] }), { mode: 0o600 })
    write([{ ...good, cwd: '/lanes/a/app', worktree: '/lanes/a' }])
    renameSync(file, join(dir, 'regatta-panes.aside.json'))
    write([{ ...good, cwd: '/lanes/b', from: 'later' }], { version: 9 })
    renameSync(file, join(dir, 'regatta-panes.aside-2.json'))
    execFileSync('mkfifo', [file])
    expect(savedFolders(dir).sort()).toEqual(['/lanes/a', '/lanes/a/app', '/lanes/b'])
    expect(savedFolders(join(dir, 'nowhere'))).toEqual([])
  })

  it('goes with everything that belongs to it when the setting is turned off', () => {
    for (const name of [PANES_FILE, 'regatta-panes.aside.json', 'regatta-panes-start.json', `${PANES_FILE}.tmp-1`, 'regatta-settings.json', 'my-regatta-panes.json']) writeFileSync(join(dir, name), '{}')
    linkSync(join(dir, PANES_FILE), join(dir, 'kept'))
    removePanesFiles(dir)
    expect(readdirSync(dir).sort()).toEqual(['kept', 'my-regatta-panes.json', 'regatta-settings.json'])
  })
})
