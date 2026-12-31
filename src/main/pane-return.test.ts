// Panes from before a restart: they come back without starting anything, a press starts exactly one, and panes that make the app
// close at every start are left out.

import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AGENTS } from '../shared/agents'
import type { DetectedAgent, ReturnedPanes } from '../shared/types'

const disk = vi.hoisted(() => ({ calls: [] as string[], full: false, hang: '' }))
vi.mock('node:fs', async (original) => {
  const real = await original<typeof import('node:fs')>()
  const watched = Object.fromEntries(
    (['openSync', 'renameSync', 'rmSync', 'readdirSync', 'readFileSync', 'existsSync'] as const).map((name) => [
      name,
      (...args: unknown[]) => {
        disk.calls.push(`${name} ${String(args[0]).split('/').pop()!.replace(/\.tmp-\d+$/, '.tmp')}`)
        if (disk.full && name === 'openSync' && args[1] === 'wx') throw new Error('ENOSPC')
        return (real[name] as (...a: unknown[]) => unknown)(...args)
      }
    ])
  )
  return { ...real, ...watched }
})
vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof import('node:fs/promises')>()
  // At once, because the clock of these tests is set by hand and would run ahead of the disk.
  return {
    ...real,
    stat: async (path: string) => (disk.hang && path.startsWith(disk.hang) ? new Promise(() => undefined) : statSync(path)),
    lstat: async (path: string) => lstatSync(path)
  }
})

const spawned: { file: string; args: string[]; cwd: string }[] = []
const written: string[] = []
const terminal = { broken: false }
vi.mock('@lydell/node-pty', () => ({
  spawn: (file: string, args: string[], { cwd }: { cwd: string }) => {
    if (terminal.broken) throw new Error('no terminal left')
    spawned.push({ file, args, cwd })
    return { pid: 1, onData() {}, onExit() {}, write: (data: string) => written.push(data), kill() {}, resize() {} }
  }
}))

const { PaneList, PANES_FILE, savedFolders } = await import('./saved-panes')
const { PaneReturn } = await import('./pane-return')
const { SessionManager } = await import('./sessions')

const CHAT = '550e8400-e29b-41d4-a716-446655440000'
const COUNT = 'regatta-panes-start.json'
const ASIDE = 'regatta-panes.aside.json'
const TWICE = 'Regatta closed twice while opening your panes, so it left them out this time.'
let dir = ''
let work = ''
const open: (() => void)[] = []

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'regatta-return-')))
  work = join(dir, 'shop')
  mkdirSync(work)
  spawned.length = written.length = 0
})
afterEach(() => {
  disk.full = terminal.broken = false
  disk.hang = ''
  for (const end of open.splice(0)) end()
  vi.useRealTimers()
  vi.restoreAllMocks()
  rmSync(dir, { recursive: true, force: true })
})

const wait = async (ms: number): Promise<void> => void (await vi.advanceTimersByTimeAsync(ms))
const until = (check: () => void): Promise<void> => vi.waitFor(check, { timeout: 5000 })
const agent = (kind: 'claude' | 'codex' | 'gemini' | 'shell', installed = true): DetectedAgent => ({ ...AGENTS[kind], installed, path: installed ? `/bin/${kind}` : null, version: null })
const pane = (patch: object = {}): object => ({ agent: 'claude', cwd: work, worktree: null, branch: null, account: 'claude:system', chat: CHAT, lastUsed: 5, setupDone: true, ...patch })
const plant = (...panes: object[]): void => writeFileSync(join(dir, PANES_FILE), JSON.stringify({ version: 1, layout: { id: 'six', pinned: true }, panes }), { mode: 0o600 })
const files = (): string[] => readdirSync(dir).filter((name) => name.startsWith('regatta-panes')).sort()
const saved = (name = PANES_FILE): Record<string, unknown>[] => JSON.parse(readFileSync(join(dir, name), 'utf8')).panes

/** The app from its start on. `kill` is a crash, `quit` the normal way out. */
function app({ on = true, locked = true, slow = false, agents = [agent('claude'), agent('codex'), agent('gemini'), agent('shell')] } = {}) {
  let last: ReturnedPanes | null = null
  const list = new PaneList({ dir, codexHome: () => dir, changed: () => back.changed() })
  const manager = new SessionManager({
    env: () => ({}),
    agents: () => agents,
    hooks: { claudeSettings: () => '{}', codexArgs: () => [] } as never,
    workspaceRoot: () => dir,
    emit: () => undefined,
    quietAfterSec: () => 60,
    createWorktree: async () => { throw new Error('unused') },
    projectSetup: () => 'touch setup-ran',
    accounts: { resolve: (_, account) => account ?? 'the-default', envFor: () => ({}) },
    panes: list
  })
  const back: InstanceType<typeof PaneReturn> = new PaneReturn({
    dir,
    list,
    locked: () => locked,
    agents: () => agents,
    hasAccount: (kind, account) => account === `${kind}:system`,
    create: async (...args) => {
      if (slow) await new Promise((r) => setTimeout(r, 100))
      return manager.create(...args)
    },
    emit: (state) => (last = state)
  })
  if (on) back.open()
  let ended = false
  const end = (how: () => void) => (): void => {
    if (!ended) how()
    ended = true
  }
  const quit = end(() => (back.finish(), manager.disposeAll()))
  // Nothing of a killed app runs on.
  const kill = end(() => (vi.clearAllTimers(), clearInterval((manager as unknown as { ticker: NodeJS.Timeout }).ticker)))
  open.push(kill)
  const kinds = (): string[] => back.state().panes.map((p) => p.kind)
  const press = async (i = 0): Promise<void> => {
    const { id, kind } = back.state().panes[i]!
    await back.start(id, kind, 80, 24)
  }
  return { back, list, manager, quit, kill, kinds, press, agents, last: () => last }
}

describe('with the setting off', () => {
  it('no file is touched and the window hears nothing, whatever lies in the folder', async () => {
    plant(pane())
    writeFileSync(join(dir, COUNT), '{"starts":2}')
    disk.calls.length = 0
    const { manager, back, quit, last } = app({ on: false })
    await manager.create({ agent: 'shell', cols: 80, rows: 24, cwd: work })
    back.drawn()
    await wait(30_000)
    quit()
    expect(disk.calls).toEqual([])
    expect(last()).toBe(null)
    expect(saved()).toHaveLength(1)
  })
})

describe('panes that came back', () => {
  it('stand in their old places and start nothing by themselves', async () => {
    plant(pane(), pane({ agent: 'gemini', chat: null, account: null }), pane({ agent: 'shell', chat: null, account: null }))
    const { back, manager } = app()
    await wait(60_000)
    expect(back.state()).toMatchObject({ layout: { id: 'six', pinned: true }, notice: null, attempt: 1 })
    expect(back.state().panes).toMatchObject([
      { agent: 'claude', cwd: work, lastUsed: 5, kind: 'chat', error: null },
      { agent: 'gemini', kind: 'new' },
      { agent: 'shell', kind: 'terminal' }
    ])
    expect(manager.list()).toEqual([])
    expect(spawned).toEqual([])
  })

  it('start one agent with its chat at a press, also when it is pressed twice, in the same place and without a word to it', async () => {
    plant(pane({ agent: 'shell', chat: null, account: null }), pane(), pane({ agent: 'gemini', chat: null, account: null }))
    const { back, manager, press } = app()
    const { order } = back.state()
    await Promise.all([press(1), press(1)])
    await wait(5000)
    expect(spawned).toEqual([{ file: '/bin/claude', args: ['--resume', CHAT, '--settings', '{}'], cwd: work }])
    expect(written).toEqual([])
    expect(back.state().order).toEqual(order)
    expect(manager.list().map((s) => s.id)).toEqual([order[1]])
    expect(back.state().panes.map((p) => p.id)).toEqual([order[0], order[2]])
  })

  it('start only one when a second press comes while the first is still at it', async () => {
    plant(pane())
    const { back } = app({ slow: true })
    const { id } = back.state().panes[0]!
    const first = back.start(id, 'chat', 80, 24)
    await until(() => expect(vi.getTimerCount()).toBeGreaterThan(1))
    void back.start(id, 'chat', 80, 24)
    await until(() => expect(spawned).toHaveLength(1))
    await first
    await wait(1000)
    expect(spawned).toHaveLength(1)
  })

  it('do nothing when they are not what the button said any more', async () => {
    plant(pane(), pane({ agent: 'shell', chat: null, account: null }))
    const { back, kinds } = app()
    const [first, second] = back.state().panes
    renameSync(work, `${work}-moved`)
    await back.start(first!.id, 'chat', 80, 24)
    await back.start(second!.id, 'terminal', 80, 24)
    expect(spawned).toEqual([])
    expect(kinds()).toEqual(['no-folder', 'no-folder'])
    // Not in another folder instead, and looking again starts nothing. The other pane of the folder hears of it too.
    renameSync(`${work}-moved`, work)
    await back.lookAgain(second!.id)
    expect(kinds()).toEqual(['chat', 'terminal'])
    expect(spawned).toEqual([])
  })

  it('say what is missing', async () => {
    const lane = join(dir, 'lane')
    mkdirSync(lane)
    plant(
      pane({ cwd: join(dir, 'gone') }),
      pane({ cwd: lane, worktree: lane }),
      pane({ agent: 'custom:was-removed', chat: null, account: null }),
      pane({ agent: 'codex' }),
      pane({ account: 'claude:work' }),
      pane({ account: 'codex:system' }),
      pane({ setupDone: false, chat: null }),
      pane({ chat: null })
    )
    const { kinds } = app({ agents: [agent('claude'), agent('codex', false)] })
    await until(() => expect(kinds()).toEqual(['no-folder', 'no-folder', 'no-agent', 'not-installed', 'sign-in', 'sign-in', 'setup', 'new']))
    writeFileSync(join(lane, '.git'), 'gitdir: elsewhere')
    expect(spawned).toEqual([])
  })

  it('never open a chat under another sign-in, and keep the saved one until the press', async () => {
    plant(pane({ account: 'codex:system' }))
    const first = app()
    first.quit()
    expect(saved()[0]!['account']).toBe('codex:system')
    const { press, manager } = app()
    await press()
    expect(spawned[0]!.args).not.toContain(CHAT)
    expect(manager.list()[0]!.account).toBe('the-default')
  })

  it('keep their worktree and branch at the press, and its setup does not run again', async () => {
    const lane = join(dir, 'lane')
    mkdirSync(join(lane, 'app'), { recursive: true })
    writeFileSync(join(lane, '.git'), 'gitdir: elsewhere')
    plant(pane({ cwd: join(lane, 'app'), worktree: lane, branch: 'regatta/lane', setupDone: false, chat: null }))
    const { press, manager, quit, kinds } = app()
    expect(kinds()).toEqual(['setup'])
    await press()
    expect(manager.list()[0]).toMatchObject({ worktree: lane, branch: 'regatta/lane', cwd: join(lane, 'app') })
    expect(spawned).toHaveLength(1)
    expect(existsSync(join(lane, 'app', 'setup-ran'))).toBe(false)
    quit()
    expect(saved()[0]).toMatchObject({ worktree: lane, branch: 'regatta/lane', setupDone: true })
  })

  it('stay and say why when the start fails', async () => {
    plant(pane())
    const { back, press, quit } = app()
    terminal.broken = true
    await press()
    expect(back.state().panes).toMatchObject([{ kind: 'chat', error: 'no terminal left' }])
    terminal.broken = false
    await press()
    expect(spawned).toHaveLength(1)
    quit()
    expect(saved()[0]!['chat']).toBe(CHAT)
  })

  it('do not open one chat twice', async () => {
    plant(pane(), pane())
    const { kinds, press, back, manager } = app()
    expect(kinds()).toEqual(['chat', 'open'])
    await press(0)
    expect(kinds()).toEqual(['open'])
    manager.remove(manager.list()[0]!.id)
    expect(kinds()).toEqual(['chat'])
    expect(back.close(back.state().panes[0]!.id)).toBe(true)
    expect(back.close('nobody')).toBe(false)
    await wait(600)
    expect(saved()).toEqual([])
  })

  it('do not wait for a disk that does not answer', async () => {
    disk.hang = join(dir, 'net')
    plant(...['a', 'b', 'c', 'd', 'e'].map((name) => pane({ cwd: join(dir, 'net', name), chat: null })), pane({ cwd: join(dir, 'gone') }), pane())
    const { back, kinds, press } = app()
    // The press on a good pane does not wait for the others.
    await press(6)
    expect(spawned).toHaveLength(1)
    await wait(2000)
    await wait(2000)
    await until(() => expect(kinds()).toEqual(Array(6).fill('no-folder')))
    expect(back.state().panes).toHaveLength(6)
  })
})

describe('starts that go wrong', () => {
  /** What the window does once it shows the panes. */
  const shown = async (a: ReturnType<typeof app>, ms = 0): Promise<void> => {
    a.back.drawn()
    await wait(ms)
  }

  it('are counted before the file with the panes is opened', () => {
    plant(pane())
    disk.calls.length = 0
    app()
    expect(disk.calls.indexOf(`renameSync ${COUNT}.tmp`)).toBeGreaterThan(-1)
    expect(disk.calls.indexOf(`renameSync ${COUNT}.tmp`)).toBeLessThan(disk.calls.indexOf(`openSync ${PANES_FILE}`))
  })

  it('twice in a row: the third opens empty, says why and can bring the panes back', async () => {
    plant(pane(), pane({ agent: 'shell', chat: null, account: null }))
    app().kill()
    app().kill()
    const third = app()
    expect(third.back.state()).toMatchObject({ panes: [], notice: { text: TWICE, again: true } })
    expect(files()).toEqual([COUNT, ASIDE])
    expect(savedFolders(dir)).toContain(work)
    await third.manager.create({ agent: 'shell', cols: 80, rows: 24, cwd: dir })
    await wait(600)
    expect(saved(ASIDE)).toHaveLength(2)

    third.back.tryAgain()
    expect(third.kinds()).toEqual(['chat', 'terminal'])
    expect(third.back.state()).toMatchObject({ notice: null, attempt: 1 })
    // All three are in one file now, and it counts as a new attempt.
    expect(files()).toEqual([COUNT, PANES_FILE])
    expect(saved()).toHaveLength(3)
    expect(spawned).toHaveLength(1)
    third.kill()
    app().kill()
    expect(app().back.state()).toMatchObject({ panes: [], notice: { again: true } })
  })

  it('do not go on for ever when the window stays blank and the person quits it', () => {
    plant(pane())
    app().quit()
    app().quit()
    expect(app().back.state().notice?.text).toBe(TWICE)
  })

  it('also count when the window crashes after it showed the panes', async () => {
    plant(pane())
    for (let i = 0; i < 2; i++) {
      const a = app()
      await shown(a, 5000)
      a.back.windowFailed()
      await wait(30_000)
      a.quit()
    }
    expect(app().back.state().panes).toEqual([])
  })

  it('are forgotten after 20 seconds, or at a normal quit once the panes were shown', async () => {
    plant(pane())
    app().kill()
    const second = app()
    await shown(second, 19_000)
    expect(files()).toContain(COUNT)
    await wait(1000)
    expect(files()).toEqual([PANES_FILE])
    second.kill()
    app().kill()
    const quick = app()
    await shown(quick)
    quick.quit()
    expect(files()).toEqual([PANES_FILE])
    expect(app().kinds()).toEqual(['chat'])
  })

  it('leave the question open until it is answered, and the set aside file in any case', async () => {
    plant(pane())
    app().kill()
    app().kill()
    app().quit()
    const fourth = app()
    expect(fourth.back.state().notice).toEqual({ text: TWICE, again: true })
    fourth.back.dismiss()
    fourth.quit()
    const fifth = app()
    expect(fifth.back.state().notice).toBe(null)
    expect(files()).toEqual([ASIDE, PANES_FILE])
  })

  it('never write over a file that was set aside', () => {
    writeFileSync(join(dir, ASIDE), 'from before')
    writeFileSync(join(dir, PANES_FILE), '{"version":2,"panes":[]}', { mode: 0o600 })
    const { back, quit } = app()
    expect(back.state().notice).toEqual({ text: 'Your panes from last time could not be read.', again: false })
    expect(readFileSync(join(dir, ASIDE), 'utf8')).toBe('from before')
    expect(readFileSync(join(dir, 'regatta-panes.aside-2.json'), 'utf8')).toContain('"version":2')
    quit()
    expect(saved()).toEqual([])
  })

  it('do not come from a counter somebody else put there', () => {
    plant(pane())
    execFileSync('mkfifo', [join(dir, COUNT)])
    expect(app().kinds()).toEqual(['chat'])
  })

  it('bring nothing back and save nothing when they cannot be counted', async () => {
    plant(pane())
    disk.full = true
    const { back, manager, quit } = app()
    expect(back.state()).toMatchObject({ panes: [], notice: { again: false } })
    disk.full = false
    await manager.create({ agent: 'shell', cols: 80, rows: 24, cwd: dir })
    quit()
    expect(saved()).toEqual([pane()])
  })
})

describe('without the lock on the app data', () => {
  it('nothing is read, nothing is saved, and the window says so', async () => {
    plant(pane())
    disk.calls.length = 0
    const { back, manager, quit } = app({ locked: false })
    await manager.create({ agent: 'shell', cols: 80, rows: 24, cwd: dir })
    await wait(600)
    back.set(false)
    back.set(true)
    quit()
    expect(disk.calls).toEqual([])
    expect(back.state()).toMatchObject({ panes: [], notice: { again: false } })
    expect(back.state().notice?.text).toMatch(/not saved/)
    expect(savedFolders(dir)).toContain(work)
  })
})

describe('the setting', () => {
  it('saves the open panes when it is turned on, and removes every file when it is turned off', async () => {
    const { back, manager } = app({ on: false })
    await manager.create({ agent: 'shell', cols: 80, rows: 24, cwd: work })
    back.set(true)
    await wait(600)
    expect(saved()).toHaveLength(1)
    writeFileSync(join(dir, ASIDE), '{}')
    back.set(false)
    await manager.create({ agent: 'shell', cols: 80, rows: 24, cwd: work })
    await wait(600)
    expect(files()).toEqual([])
  })

  it('leaves panes that wait where they are when it is turned off', async () => {
    plant(pane())
    const { back, press } = app()
    back.set(false)
    await press()
    expect(spawned).toHaveLength(1)
    await wait(30_000)
    expect(files()).toEqual([])
  })
})
