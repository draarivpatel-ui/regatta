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

const { PaneList, PANES_FILE, isOwnCodexChat, markRemovedAccount, readPanesFile, removePanesFiles, resumeArgs, savedFolders } = await import('./saved-panes')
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
const agent = (kind: 'claude' | 'codex' | 'copilot' | 'gemini' | 'shell'): DetectedAgent => ({ ...AGENTS[kind], installed: true, path: `/bin/${kind}`, version: kind === 'copilot' ? 'GitHub Copilot CLI 1.0.129.' : null })

/** The app from its start to its quit, as far as panes go. */
function app(saving = true, codexHome = join(dir, 'codex')) {
  const list = new PaneList({ dir, codexHome: () => codexHome })
  const manager = new SessionManager({
    env: () => ({ SECRET_TOKEN: 'key-in-the-environment' }),
    agents: () => [agent('claude'), agent('codex'), agent('copilot'), agent('gemini'), agent('shell')],
    hooks: { claudeSettings: () => '{}', codexArgs: () => ['-c', 'notify=["x"]'], copilotPlugin: () => ({ dir: '/tmp/regatta-copilot-test-plugin', cleanup: () => {} }) } as never,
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
    const beforeText = readFileSync(file, 'utf8')
    expect(before.map((p) => p.agent)).toEqual(['claude', 'shell', 'gemini'])
    for (let i = 0; i < 2; i++) {
      const next = app()
      await wait(600)
      expect(next.manager.list()).toEqual([])
      next.quit()
      await wait(600)
      expect(saved()).toEqual(before)
      expect(readFileSync(file, 'utf8')).toBe(beforeText)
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


  it('knows how Copilot resumes a chat by id', () => {
    expect(resumeArgs('copilot', CHAT)).toEqual([`--resume=${CHAT}`])
  })

  it('learns a Copilot chat id from its hook and saves it', async () => {
    const first = app()
    const id = await first.start('copilot')
    first.manager.onHook(id, 'UserPromptSubmit', { session_id: CHAT, prompt: 'x' })
    first.quit()
    expect(saved().map((p) => [p.agent, p.chat])).toEqual([['copilot', CHAT]])
  })

  it('forgets a Copilot chat on /clear without needing a SessionEnd hook', async () => {
    const first = app()
    const id = await first.start('copilot')
    first.manager.onHook(id, 'UserPromptSubmit', { session_id: CHAT, prompt: 'x' })
    first.manager.write(id, '/clear')
    expect(first.list.list()[0]!.pane.chat).toBe(CHAT)
    first.manager.write(id, '\r')
    first.quit()
    expect(saved().map((p) => [p.agent, p.chat])).toEqual([['copilot', null]])
  })

  it.each([
    ['Ctrl+U', ['\x15']],
    ['double Escape', ['\x1b', '\x1b']]
  ] as const)('keeps a Copilot chat when %s erased an unsent /clear', async (_name, keys) => {
    const first = app()
    const id = await first.start('copilot')
    first.manager.onHook(id, 'UserPromptSubmit', { session_id: CHAT, prompt: 'x' })
    first.manager.write(id, '/clear')
    for (const key of keys) first.manager.write(id, key)
    first.manager.write(id, '\r')
    first.quit()
    expect(saved().map((p) => [p.agent, p.chat])).toEqual([['copilot', CHAT]])
  })

  it('keeps the draft note when double Escape interrupts working Copilot', async () => {
    const first = app()
    const id = await first.start('copilot')
    first.manager.write(id, 'run\r')
    expect(first.manager.get(id)!.status.state).toBe('working')
    first.manager.write(id, 'next')
    expect(first.manager.get(id)!.draft).toBe(true)
    first.manager.write(id, '\x1b')
    first.manager.write(id, '\x1b')
    // A focus report only makes the parser count the second Escape; it types nothing itself.
    first.manager.write(id, '\x1b[I')
    expect(first.manager.get(id)!.draft).toBe(true)
  })

  it('keeps /clear in the line when the second Escape comes a minute later', async () => {
    const first = app()
    const id = await first.start('copilot')
    first.manager.onHook(id, 'UserPromptSubmit', { session_id: CHAT, prompt: 'x' })
    first.manager.write(id, '/clear')
    first.manager.write(id, '\x1b')
    await wait(60_000)
    first.manager.write(id, '\x1b')
    first.manager.write(id, '\r')
    first.quit()
    expect(saved().map((p) => [p.agent, p.chat])).toEqual([['copilot', null]])
  })

  it('forgets the chat when Home and Ctrl+U leave /clear there to run', async () => {
    const first = app()
    const id = await first.start('copilot')
    first.manager.onHook(id, 'UserPromptSubmit', { session_id: CHAT, prompt: 'x' })
    first.manager.write(id, '/clear')
    first.manager.write(id, '\x1b[H')
    first.manager.write(id, '\x15')
    first.manager.write(id, '\r')
    first.quit()
    expect(saved().map((p) => [p.agent, p.chat])).toEqual([['copilot', null]])
  })

  it('keeps the next Copilot chat through a slow quit', async () => {
    const { start, manager, quit } = app()
    const id = await start('copilot')
    manager.onHook(id, 'UserPromptSubmit', { session_id: CHAT })
    manager.write(id, '/clear\r')
    manager.onHook(id, 'UserPromptSubmit', { session_id: OTHER })
    manager.onHook(id, 'SessionEnd', { session_id: OTHER, reason: 'user_exit' })
    await wait(1000)
    quit()
    expect(saved()[0]!.chat).toBe(OTHER)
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
    expect(Object.keys(saved()[0]!).sort()).toEqual(['account', 'agent', 'begun', 'branch', 'chat', 'cwd', 'lastUsed', 'setupDone', 'unsure', 'worktree'])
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
  const slot = (i: number, cwd = '/work/shop') => ({ id: `p${i}`, pane: { agent: 'shell' as const, cwd, worktree: null, branch: null, account: null, chat: null, unsure: false, begun: true, lastUsed: 1, setupDone: true } })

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

  it('goes on in the copy that /branch makes in Claude Code', async () => {
    const { start, manager, list } = app()
    const id = await start('claude')
    manager.onHook(id, 'UserPromptSubmit', { session_id: CHAT })
    manager.onHook(id, 'SessionStart', { session_id: OTHER, source: 'fork' })
    expect(list.list()[0]!.pane.chat).toBe(OTHER)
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

describe('the chat of a Codex pane', () => {
  const [own, helper, second, unfiled] = [1, 2, 3, 4].map((n) => `019b7000-0000-7000-8000-00000000000${n}`) as [string, string, string, string]
  let day = ''
  const chatFile = (id: string, more: object = {}): void => writeFileSync(join(day, `rollout-x-${id}.jsonl`), `${JSON.stringify({ type: 'session_meta', payload: { id, source: 'cli', ...more } })}\n{"text":"words"}\n`)
  beforeEach(() => {
    const made = new Date(parseInt('019b70000000', 16))
    day = join(dir, 'codex', 'sessions', String(made.getFullYear()), String(made.getMonth() + 1).padStart(2, '0'), String(made.getDate()).padStart(2, '0'))
    mkdirSync(day, { recursive: true })
    chatFile(own)
    chatFile(helper, { source: { subagent: { thread_spawn: { parent_thread_id: own } } } })
    chatFile(second)
  })
  /** A pane, what is typed into it, a turn that ends, and what is known of its chat after a look at the files. */
  const codex = async (saving = true, chat: string | null = null, choose = false) => {
    const { manager, list, quit } = app(saving)
    const { id } = await manager.create({ agent: 'codex', cols: 80, rows: 24, cwd: dir }, undefined, null, { id: 'pane', chat, choose })
    const type = (...keys: string[]): void => keys.forEach((key) => manager.write(id, key))
    const ends = (chat: string): void => void manager.onHook(id, 'notify', { type: 'agent-turn-complete', 'thread-id': chat })
    const looked = async (): Promise<string | null> => {
      // Looking up the chat files is asynchronous. Wait for the queue itself, not for a fixed number of
      // milliseconds that a loaded CI machine can exceed.
      const inside = list as unknown as { slots?: { checking?: boolean; unchecked: string[] }[] }
      for (let n = 0; n < 200 && inside.slots?.some((slot) => slot.checking || slot.unchecked.length > 0); n++) {
        await new Promise((r) => setTimeout(r, 5))
      }
      const { chat, unsure } = list.list()[0]!.pane
      return unsure ? `unsure${chat ?? ''}` : chat
    }
    return { manager, list, quit, type, ends, looked, id }
  }

  it('is the one its first finished turn names, and not one of a helper', async () => {
    expect(await isOwnCodexChat(join(dir, 'codex'), own)).toBe(true)
    chatFile(second, { parent_thread_id: helper })
    expect(await isOwnCodexChat(join(dir, 'codex'), second)).toBe(false)
    const { type, ends, looked } = await codex()
    expect(await looked()).toBe(null)
    type('fix the list', '\r')
    // Codex gives each chat its name in one of its own, of which it keeps no file.
    for (const chat of [helper, unfiled, own, helper, unfiled, own]) ends(chat)
    expect(await looked()).toBe(own)
  })

  it('does not let the title helper of Codex name another chat of the person', async () => {
    const { type, ends, looked, manager, id } = await codex()
    type('fix the list', '\r')
    ends(own)
    expect(await looked()).toBe(own)
    const title = 'Generate a concise, single-line task title of at most 36 characters and under five words where possible. Start with an imperative verb. Do not answer the request.\n\nUser prompt:\n'
    manager.onHook(id, 'notify', { type: 'agent-turn-complete', client: 'codex-tui', 'input-messages': [`${title}fix the list`], 'thread-id': second })
    expect(await looked()).toBe(own)
  })

  it('is unsure for good from the first key that may leave it, whatever Codex names after that', async () => {
    const { type, ends, looked, quit, manager, list, id } = await codex()
    type('fix the list', '\r')
    ends(own)
    expect(await looked()).toBe(own)
    // Seen while it is typed, not only at Enter.
    type('/')
    expect(await looked()).toBe('unsure')
    type('new', '\r', 'hello', '\r')
    ends(second)
    expect(await looked()).toBe('unsure')
    // The turn in the chat that was left ends late.
    ends(own)
    expect(await looked()).toBe('unsure')
    list.saveNow()
    expect(saved()[0]).toMatchObject({ chat: null, unsure: true, begun: true })
    // Until its agent is started again.
    await manager.restart(id)
    expect(await looked()).toBe(null)
    quit()
  })

  // Each of these went on with the older chat once.
  it.each([
    ['a turn of the chat that was left ends late', ['/new', '\r', 'hello', '\r'], [own]],
    ['a refused command is put right with Backspace', [...'/nwe', '\r', '\x7f', '\x7f', 'e', 'w', '\r'], []],
    ['"?" stands before the command', [...'?/new', '\r'], []],
    ['Tab completes the command', [...'/ne', '\t', ...'boats', '\r'], []],
    ['Tab queues the command during a turn, which ends after it', [...'/new', '\t', '\t'], [own]]
  ])('is not the one from before when %s', async (_name, keys, late) => {
    const { type, ends, looked, list } = await codex()
    type('fix the list', '\r')
    ends(own)
    expect(await looked()).toBe(own)
    type(...keys)
    late.forEach(ends)
    await looked()
    expect(list.list()[0]!.pane.chat).toBe(null)
  })

  it('is unsure when a key came while the file was still looked at', async () => {
    const { type, ends, looked } = await codex()
    ends(own)
    type('/')
    expect(await looked()).toBe('unsure')
  })

  it('is unsure when another one of the person comes, though no key was seen', async () => {
    const { ends, looked } = await codex()
    ends(own)
    ends(second)
    expect(await looked()).toBe('unsure')
  })

  it('stays the one it goes on with after the start', async () => {
    const { type, ends, looked } = await codex(true, own)
    expect(spawned[0]!.args.slice(0, 2)).toEqual(['resume', own])
    type('go on', '\r')
    for (const chat of [helper, unfiled, own]) ends(chat)
    expect(await looked()).toBe(own)
  })

  it('is unsure at a click, and while the setting is off too', async () => {
    const { type, ends, looked, list } = await codex(false)
    ends(own)
    type('\x1b[<0;10;5M')
    list.setSaving(true)
    expect(await looked()).toBe('unsure')
  })

  it.each(['[tui]\nvim_mode_default = true\n', '[tui.keymap.composer]\nsubmit = "ctrl-s"\n'])('is unsure at any other key when keys are set up in Codex: %j', async (config) => {
    for (const saving of [true, false]) {
      writeFileSync(join(dir, 'codex', 'config.toml'), config)
      const { type, ends, looked, list, quit } = await codex(saving)
      type('fix the list', '\r')
      ends(own)
      type('\x1b', 'k', '\r')
      if (!saving) list.setSaving(true)
      expect(await looked()).toBe('unsure')
      quit()
      rmSync(file)
      if (saving) writeFileSync(join(dir, 'codex', 'config.toml'), 'model = "gpt"\n')
      else rmSync(join(dir, 'codex', 'config.toml'))
      const usual = await codex(saving)
      usual.type('\x1b', 'k', '\r')
      usual.ends(own)
      if (!saving) usual.list.setSaving(true)
      expect(await usual.looked()).toBe(own)
      usual.quit()
      rmSync(file)
    }
  })

  it('does not matter for another agent', async () => {
    const { start, manager, list } = app()
    const id = await start('claude')
    manager.onHook(id, 'UserPromptSubmit', { session_id: CHAT })
    for (const key of ['/', '\x1b[A', '\x1b[<0;10;5M']) manager.write(id, key)
    expect(list.list()[0]!.pane).toMatchObject({ chat: CHAT, unsure: false })
  })

  it('can be chosen in the list of Codex, where no key makes it unsure', async () => {
    const { type, ends, looked } = await codex(true, null, true)
    expect(spawned[0]!.args).toEqual(['resume', '-c', 'notify=["x"]'])
    type('b', '\x7f', '\t', '\x1b[B', '\x1b[A', '\x1b[<0;10;5M', '/', '\x1b[B', '\r')
    expect(await looked()).toBe(null)
    type('go on', '\r')
    ends(second)
    expect(await looked()).toBe(second)
    type('\x1b[A')
    expect(await looked()).toBe('unsure')
  })

  it('is unsure when a turn ends though no Enter was seen in the list, as half a command may be typed by then', async () => {
    const { type, ends, looked } = await codex(true, null, true)
    type('/', 'n')
    ends(second)
    expect(await looked()).toBe('unsure')
    type('e', 'w', '\r')
    ends(second)
    expect(await looked()).toBe('unsure')
  })

  it.each([
    ['Enter sent a prompt instead', ['\x1b', 'hello', '\r', '/']],
    ['Tab sent one', ['\x1b', 'hello', '\t', '/']],
    ['a command came in one piece with it', ['hello\r/new\r']]
  ])('is unsure at a command after the list when %s', async (_name, keys) => {
    const { type, looked } = await codex(true, null, true)
    type(...keys)
    expect(await looked()).toBe('unsure')
  })
})

describe('a file of panes', () => {
  const good = { agent: 'claude', cwd: '/work/shop', worktree: null, branch: null, account: 'claude:system', chat: CHAT, unsure: false, begun: true, lastUsed: 5, setupDone: true }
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
    ['a worktree the folder is not in', { worktree: '/work/other' }],
    ['a project that is no folder', { project: 'project' }]
  ])('leaves out a pane with %s, and keeps the others', (_name, patch) => {
    expect(readOne(patch)).toBeUndefined()
  })

  it.each([
    ['a chat that is an option', { chat: '--dangerously-skip-permissions' }, { chat: null }],
    ['a chat with more behind it', { chat: `${CHAT} --flag` }, { chat: null }],
    ['a chat of an agent that cannot continue one', { agent: 'gemini' }, { agent: 'gemini', chat: null }],
    ['a chat of a pane that is unsure', { agent: 'codex', unsure: true }, { agent: 'codex', chat: null, unsure: true }],
    ['an agent other than Codex that is unsure', { chat: null, unsure: true }, { chat: null }],
    ['a word for unsure', { agent: 'codex', unsure: 'yes' }, { agent: 'codex' }],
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
    for (const name of [
      PANES_FILE,
      'regatta-panes.aside.json',
      'regatta-panes-start.json',
      `${PANES_FILE}.tmp-1`,
      `${PANES_FILE}.removed-account`,
      `${PANES_FILE}.removed-account-2`,
      'regatta-panes.aside.json.removed-account',
      'regatta-panes.aside-2.json.removed-account-3',
      `${PANES_FILE}.removed-account.bak`,
      `${PANES_FILE}.removed-account-extra`,
      'regatta-panes-start.json.removed-account',
      `${PANES_FILE}.removed-account-1`,
      `${PANES_FILE}.removed-account-01`,
      'regatta-panes.aside-1.json.removed-account',
      'regatta-settings.json',
      'my-regatta-panes.json'
    ])
      writeFileSync(join(dir, name), '{}')
    linkSync(join(dir, PANES_FILE), join(dir, 'kept'))
    removePanesFiles(dir)
    expect(readdirSync(dir).sort()).toEqual([
      'kept',
      'my-regatta-panes.json',
      'regatta-panes-start.json.removed-account',
      'regatta-panes.aside-1.json.removed-account',
      'regatta-panes.json.removed-account-01',
      'regatta-panes.json.removed-account-1',
      'regatta-panes.json.removed-account-extra',
      'regatta-panes.json.removed-account.bak',
      'regatta-settings.json'
    ])
  })

  it('names a pane file it can neither mark nor put out of use', () => {
    const name = 'regatta-panes.aside.json'
    mkdirSync(join(dir, name))
    for (let n = 1; n < 100; n++) {
      const target = join(dir, `${name}.removed-account${n === 1 ? '' : `-${n}`}`)
      mkdirSync(target)
      writeFileSync(join(target, 'full'), 'x')
    }
    expect(markRemovedAccount(dir, 'claude:work', 'claude:removed_1')).toEqual([name])
  })
})
