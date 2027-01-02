// Panes from before a restart: they come back without starting anything, a press starts exactly one, and panes that make the app
// close at every start are left out.

import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AGENTS } from '../shared/agents'
import { projectOf as realProjectOf, repositoryIdentity as realRepositoryIdentity } from './git'
import type { DetectedAgent, ReturnedPanes } from '../shared/types'

const disk = vi.hoisted(() => ({ calls: [] as string[], full: false as boolean | string, hang: '', refuse: '', ends: [] as (() => void)[] }))
vi.mock('node:fs', async (original) => {
  const real = await original<typeof import('node:fs')>()
  const watched = Object.fromEntries(
    (['openSync', 'renameSync', 'rmSync', 'readdirSync', 'readFileSync', 'existsSync'] as const).map((name) => [
      name,
      (...args: unknown[]) => {
        disk.calls.push(`${name} ${String(args[0]).split('/').pop()!.replace(/\.tmp-\d+$/, '.tmp')}`)
        if (disk.full && name === 'openSync' && args[1] === 'wx' && (disk.full === true || String(args[0]).includes(disk.full))) throw new Error('ENOSPC')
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
    stat: async (path: string) => {
      if (disk.refuse && path.startsWith(disk.refuse)) throw Object.assign(new Error('not allowed'), { code: 'EPERM' })
      return disk.hang && path.startsWith(disk.hang) ? new Promise((_, end) => disk.ends.push(() => end(new Error('EIO')))) : statSync(path)
    },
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
const SECOND = 'regatta-panes.aside-2.json'
const WINDOW = 'The window stopped working twice with your panes in it, so Regatta left them out this time.'
const BOTH = 'Regatta closed once and its window stopped working once while opening your panes, so it left them out this time.'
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
  disk.hang = disk.refuse = ''
  disk.ends.length = 0
  for (const end of open.splice(0)) end()
  vi.useRealTimers()
  vi.restoreAllMocks()
  rmSync(dir, { recursive: true, force: true })
})

const wait = async (ms: number): Promise<void> => void (await vi.advanceTimersByTimeAsync(ms))
const until = (check: () => void): Promise<void> => vi.waitFor(check, { timeout: 5000 })
const agent = (kind: 'claude' | 'codex' | 'gemini' | 'shell', installed = true): DetectedAgent => ({ ...AGENTS[kind], installed, path: installed ? `/bin/${kind}` : null, version: null })
const pane = (patch: object = {}): object => ({ agent: 'claude', cwd: work, worktree: null, branch: null, account: 'claude:system', chat: CHAT, unsure: false, begun: true, lastUsed: 5, setupDone: true, ...patch })
const git = (cwd: string, ...args: string[]): string => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 3000 }).trim()
const initGit = (root: string): void => {
  git(root, 'init', '-q')
  git(root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture', '--allow-empty')
}
const addWorktree = (root: string, path: string, branch: string): void => {
  git(root, 'worktree', 'add', '-q', '-b', branch, path)
}
const plant = (...panes: object[]): void => writeFileSync(join(dir, PANES_FILE), JSON.stringify({ version: 1, layout: { id: 'six', pinned: true }, panes }), { mode: 0o600 })
const files = (): string[] => readdirSync(dir).filter((name) => name.startsWith('regatta-panes')).sort()
const saved = (name = PANES_FILE): Record<string, unknown>[] => JSON.parse(readFileSync(join(dir, name), 'utf8')).panes

/** The app from its start on. `kill` is a crash, `quit` the normal way out. */
function app({ on = true, locked = true, slow = false, agents = [agent('claude'), agent('codex'), agent('gemini'), agent('shell')], projectOf = undefined as ((folder: string, open: string | null) => Promise<string>) | undefined, repositoryIdentity = undefined as ((folder: string) => Promise<string | null>) | undefined, root = undefined as string | undefined } = {}) {
  let last: ReturnedPanes | null = null
  const said: (string | null | undefined)[] = []
  const list = new PaneList({ dir, codexHome: () => dir, changed: () => back.changed() })
  const manager = new SessionManager({
    env: () => ({}),
    agents: () => agents,
    hooks: { claudeSettings: () => '{}', codexArgs: () => [] } as never,
    workspaceRoot: () => root ?? dir,
    emit: () => undefined,
    quietAfterSec: () => 60,
    createWorktree: async () => { throw new Error('unused') },
    projectOf,
    repositoryIdentity,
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
    emit: (state) => {
      last = state
      said.push(state.panes[0]?.error)
    }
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
  return { back, list, manager, quit, kill, kinds, press, agents, said, last: () => last }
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

  it('say which project they were saved with', () => {
    plant(pane(), pane({ cwd: join(dir, 'lane'), project: work }))
    expect(app().back.state().panes.map((p) => p.project)).toEqual([undefined, work])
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

  it('asks the project of a returned normal pane anew when its folder is another repository now', async () => {
    const alpha = join(dir, 'Alpha')
    const beta = join(dir, 'Beta')
    const link = join(dir, 'current')
    mkdirSync(alpha)
    mkdirSync(beta)
    initGit(alpha)
    initGit(beta)
    symlinkSync(alpha, link)
    plant(pane({ agent: 'gemini', cwd: link, project: alpha, account: null, chat: null }))
    rmSync(link)
    symlinkSync(beta, link)
    const { manager, press } = app({ root: beta, projectOf: realProjectOf, repositoryIdentity: realRepositoryIdentity })

    await press()

    expect(manager.list()).toHaveLength(1)
    expect(manager.list()[0]).toMatchObject({ cwd: link, project: beta })
  })

  it('keeps a returned pane closed when its repository lookup answers after the close', async () => {
    plant(pane({ agent: 'gemini', account: null, chat: null }))
    let looking = false
    let release: (value: null) => void = () => undefined
    const gate = new Promise<null>((resolve) => {
      release = resolve
    })
    const identity = async (): Promise<null> => {
      looking = true
      return gate
    }
    const { back, manager } = app({ repositoryIdentity: identity })
    const { id, kind } = back.state().panes[0]!

    const starting = back.start(id, kind, 80, 24)
    await until(() => expect(looking).toBe(true))
    expect(back.close(id)).toBe(true)
    release(null)
    await starting
    await wait(600)

    expect(spawned).toEqual([])
    expect(manager.get(id)).toBeUndefined()
    expect(back.state().panes).toEqual([])
    expect(saved()).toEqual([])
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
      pane({ chat: null }),
      pane({ chat: null, begun: false })
    )
    const { kinds } = app({ agents: [agent('claude'), agent('codex', false)] })
    await until(() => expect(kinds()).toEqual(['no-folder', 'no-project', 'no-agent', 'not-installed', 'sign-in', 'sign-in', 'setup', 'new', 'unused']))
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

  it('keeps the saved project subfolder when starting a new chat in a returned worktree', async () => {
    initGit(work)
    const lane = join(dir, 'lane')
    addWorktree(work, lane, 'regatta/lane')
    const project = join(work, 'web')
    mkdirSync(project)
    mkdirSync(join(lane, 'web'))
    plant(pane({ cwd: join(lane, 'web'), project, worktree: lane, chat: null, begun: false }))
    const { press, manager, quit } = app()
    await press()
    expect(manager.list()[0]?.project).toBe(project)
    quit()
    expect(saved()[0]?.project).toBe(project)
  })

  it('keep their worktree and branch at the press, and its setup does not run again', async () => {
    initGit(work)
    const lane = join(dir, 'lane')
    addWorktree(work, lane, 'regatta/lane')
    mkdirSync(join(lane, 'app'), { recursive: true })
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
    const { back, press, quit, said } = app()
    terminal.broken = true
    await press()
    expect(back.state().panes).toMatchObject([{ kind: 'chat', error: 'no terminal left' }])
    // The words go away and come again, so that a screen reader says them at every try.
    said.length = 0
    await press()
    expect(said).toEqual([null, 'no terminal left'])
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

  it('open the list of Codex when nobody knows which chat was last, and say nothing to it', async () => {
    const codex = { agent: 'codex', account: 'codex:system', chat: null }
    plant(pane({ ...codex, unsure: true }), pane(codex), pane({ ...codex, begun: false }), pane({ chat: null }))
    const { kinds, press, list, quit } = app()
    expect(kinds()).toEqual(['unsure', 'unnamed', 'unused', 'new'])
    await press(1)
    await press(0)
    expect(spawned.map(({ args }) => args)).toEqual([['resume'], ['resume']])
    expect(written).toEqual([])
    // Nothing was picked yet, so the next start asks again.
    expect(list.list()[0]!.pane).toMatchObject({ chat: null, unsure: false, begun: true })
    quit()
    expect(app().kinds()).toEqual(['unnamed', 'unnamed', 'unused', 'new'])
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
    // Not one of them is said to be gone, as nobody could look.
    await until(() => expect(kinds()).toEqual(Array(6).fill('unlooked')))
    expect(back.state().panes).toHaveLength(6)
    // Once the disk answers they are looked at.
    disk.hang = ''
    for (const end of disk.ends) end()
    await wait(0)
    await back.lookAgain(back.state().panes[0]!.id)
    expect(kinds()).toEqual(Array(6).fill('no-folder'))
  })

  it('do not take a disk that hangs, or that may not be looked at, for a folder that is gone', async () => {
    disk.hang = '/Volumes/net'
    disk.refuse = join(dir, 'locked')
    plant(pane({ cwd: '/Volumes/net/a' }), pane({ cwd: '/Volumes/net/b' }), pane({ cwd: '/Volumes/net/c' }), pane({ cwd: join(dir, 'locked') }), pane({ cwd: join(dir, 'gone') }), pane({ chat: null }))
    const { kinds, press } = app()
    await wait(2000)
    // The panes of one dead disk do not keep the others from being looked at.
    await until(() => expect(kinds()).toEqual(['unlooked', 'unlooked', 'unlooked', 'unlooked', 'no-folder', 'new']))
    await press(5)
    expect(spawned).toHaveLength(1)
  })

  it('say how many could not be kept, once', async () => {
    plant(pane(), pane({ cwd: 'nowhere' }), pane({ cwd: '/a/../b' }))
    const first = app()
    expect(first.back.state().notice).toEqual({ text: '2 panes from last time could not be kept.', again: false, older: false })
    first.back.dismiss()
    expect(first.back.state().notice).toBe(null)
    first.back.drawn()
    first.quit()
    expect(app().back.state().notice).toBe(null)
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
    expect(app().back.state()).toMatchObject({ panes: [], notice: { text: WINDOW, again: true } })
  })

  it('say what happened when it was one of each, also after more starts', () => {
    plant(pane())
    app().kill()
    const second = app()
    second.back.drawn()
    second.back.windowFailed()
    second.kill()
    app().quit()
    expect(app().back.state().notice?.text).toBe(BOTH)
  })

  it('do not count when the window was only slow', async () => {
    plant(pane())
    for (let i = 0; i < 3; i++) {
      const a = app()
      await shown(a, 5000)
      a.back.windowFailed()
      await wait(30_000)
      expect(files()).toContain(COUNT)
      a.back.windowAnswers()
      await wait(19_000)
      expect(files()).toContain(COUNT)
      await wait(1000)
      expect(files()).toEqual([PANES_FILE])
      a.kill()
    }
    // Slow before it showed anything, and quit at once after it did.
    app().kill()
    const slow = app()
    slow.back.windowFailed()
    slow.back.windowAnswers()
    expect(vi.getTimerCount()).toBeGreaterThan(0)
    slow.back.drawn()
    slow.quit()
    expect(files()).toEqual([PANES_FILE])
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
    expect(fourth.back.state().notice).toEqual({ text: TWICE, again: true, older: false })
    // Its folders count as in use as long as the window says why.
    expect(savedFolders(dir)).toContain(work)
    fourth.back.dismiss()
    expect(savedFolders(dir)).toEqual([])
    fourth.quit()
    const fifth = app()
    expect(fifth.back.state().notice).toBe(null)
    expect(files()).toEqual([ASIDE, PANES_FILE])
  })

  it('offer everything that was left out, and keep only the newest file after the note is closed', async () => {
    const leaveOut = (cwd: string): void => {
      plant(pane({ cwd }))
      app().kill()
      app().kill()
      app().quit()
    }
    const other = join(dir, 'other')
    mkdirSync(other)
    leaveOut(work)
    leaveOut(other)
    expect(savedFolders(dir)).toEqual(expect.arrayContaining([work, other]))
    const { back, quit } = app()
    back.tryAgain()
    expect(back.state()).toMatchObject({ notice: null, panes: [{ cwd: work }, { cwd: other }] })
    expect(files()).toEqual([COUNT, PANES_FILE])
    back.drawn()
    quit()

    leaveOut(work)
    app().back.dismiss()
    expect(files()).toEqual([ASIDE, PANES_FILE])
    leaveOut(other)
    const last = app()
    // The older list is not offered any more, but it is there until now.
    expect(last.back.state().notice).toMatchObject({ again: true, older: true })
    last.back.dismiss()
    expect(files()).toEqual([SECOND, PANES_FILE])
    expect(saved(SECOND)[0]).toMatchObject({ cwd: other })
  })

  it('never write over a file that was set aside', () => {
    writeFileSync(join(dir, ASIDE), 'from before')
    writeFileSync(join(dir, PANES_FILE), '{"version":2,"panes":[]}', { mode: 0o600 })
    const { back, quit } = app()
    // The one from before goes with the note, so its button says so.
    const unread = { text: 'Your panes from last time could not be read.', again: true, older: true }
    expect(back.state().notice).toEqual(unread)
    expect(readFileSync(join(dir, ASIDE), 'utf8')).toBe('from before')
    expect(readFileSync(join(dir, SECOND), 'utf8')).toContain('"version":2')
    // A newer Regatta may have written it, so it stays until it can be read or the note is closed.
    back.tryAgain()
    expect(back.state().notice).toEqual(unread)
    plant(pane())
    renameSync(join(dir, PANES_FILE), join(dir, SECOND))
    back.tryAgain()
    expect(back.state()).toMatchObject({ notice: null, panes: [{ kind: 'chat' }] })
    back.close(back.state().panes[0]!.id)
    quit()
    expect(saved()).toEqual([])
  })

  it('go on as they were when Try again brings nothing back', async () => {
    writeFileSync(join(dir, PANES_FILE), '{"version":2,"panes":[]}', { mode: 0o600 })
    app().quit()
    plant(pane())
    const { back, quit } = app()
    back.drawn()
    back.tryAgain()
    // Nothing new is shown, so the window has nothing to say. The start is still a good one.
    quit()
    expect(JSON.parse(readFileSync(join(dir, COUNT), 'utf8'))).toMatchObject({ starts: 0, aside: [ASIDE] })
    const next = app()
    next.back.drawn()
    next.back.tryAgain()
    await wait(20_000)
    next.kill()
    expect(JSON.parse(readFileSync(join(dir, COUNT), 'utf8'))).toMatchObject({ starts: 0, aside: [ASIDE] })
  })

  it('stay in their file when a full disk keeps their new name from being written down', () => {
    plant(pane())
    app().kill()
    app().kill()
    disk.full = true
    const third = app()
    expect(third.back.state()).toMatchObject({ panes: [], notice: { again: false } })
    third.back.dismiss()
    expect(third.back.state().notice).toBe(null)
    third.quit()
    expect(files()).toEqual([COUNT, PANES_FILE])
    disk.full = false
    const fourth = app()
    expect(fourth.back.state().notice).toEqual({ text: TWICE, again: true, older: false })
    fourth.back.tryAgain()
    expect(fourth.kinds()).toEqual(['chat'])
  })

  it.each(['a good start', 'a quit long after it', 'a quit before the panes were shown'])('do not come twice when Try again could not save them at once, but a save worked by %s', async (when) => {
    plant(pane({ agent: 'gemini', chat: null }), pane({ agent: 'shell', chat: null }))
    app().kill()
    app().kill()
    const third = app()
    disk.full = PANES_FILE
    third.back.tryAgain()
    expect(third.kinds()).toEqual(['new', 'terminal'])
    // Nothing holds them but the older file.
    await wait(600)
    expect(files()).toEqual([COUNT, ASIDE])
    if (when === 'a quit long after it') {
      third.back.drawn()
      await wait(20_000)
      expect(files()).toEqual([COUNT, ASIDE])
    }
    third.back.close(third.back.state().panes[0]!.id)
    disk.full = false
    if (when === 'a good start') {
      third.back.drawn()
      await wait(20_000)
      third.kill()
    } else third.quit()
    expect(savedFolders(dir)).toEqual([work])
    const fourth = app()
    expect(fourth.back.state()).toMatchObject({ notice: null, panes: [{ kind: 'terminal' }] })
    expect(JSON.parse(readFileSync(join(dir, COUNT), 'utf8'))).toMatchObject({ starts: when === 'a quit before the panes were shown' ? 2 : 1, aside: [] })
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

describe('release return faults', () => {
  it('keeps an independent manual backup when turning off', () => {
    plant(pane())
    const a = app()
    const manual = join(dir, 'regatta-panes.json.bak')
    writeFileSync(manual, 'my own backup')
    writeFileSync(join(dir, 'regatta-panes.json.tmp-123'), 'half written panes')
    writeFileSync(join(dir, 'regatta-panes.json.tmp-012'), 'manual copy')
    writeFileSync(join(dir, 'regatta-panes.json.tmp-0'), 'manual copy')
    writeFileSync(join(dir, 'regatta-panes-start.json.tmp-456'), 'half written count')
    writeFileSync(join(dir, ASIDE), '{}')
    writeFileSync(join(dir, SECOND), '{}')
    writeFileSync(join(dir, 'regatta-panes.aside-1.json'), 'manual copy')
    writeFileSync(join(dir, 'regatta-panes.aside-01.json'), 'manual copy')
    writeFileSync(join(dir, COUNT), '{}')
    a.back.set(false)
    expect(existsSync(join(dir, PANES_FILE))).toBe(false)
    expect(existsSync(join(dir, 'regatta-panes.json.tmp-123'))).toBe(false)
    expect(existsSync(join(dir, 'regatta-panes-start.json.tmp-456'))).toBe(false)
    expect(existsSync(join(dir, ASIDE))).toBe(false)
    expect(existsSync(join(dir, SECOND))).toBe(false)
    expect(existsSync(join(dir, COUNT))).toBe(false)
    expect(readFileSync(manual, 'utf8')).toBe('my own backup')
    expect(readFileSync(join(dir, 'regatta-panes.json.tmp-012'), 'utf8')).toBe('manual copy')
    expect(readFileSync(join(dir, 'regatta-panes.json.tmp-0'), 'utf8')).toBe('manual copy')
    expect(readFileSync(join(dir, 'regatta-panes.aside-1.json'), 'utf8')).toBe('manual copy')
    expect(readFileSync(join(dir, 'regatta-panes.aside-01.json'), 'utf8')).toBe('manual copy')
  })

  it('restores the pinned layout when recovering into a completely empty window', () => {
    plant(pane(), pane({ agent: 'shell', chat: null }))
    app().kill()
    app().kill()
    const a = app()
    expect(a.back.state().notice?.again).toBe(true)
    expect(a.back.state().order).toEqual([])
    a.back.tryAgain()
    expect(a.kinds()).toEqual(['chat', 'terminal'])
    a.back.drawn()
    a.quit()
    const b = app()
    expect(b.kinds()).toEqual(['chat', 'terminal'])
    expect(b.back.state().layout).toEqual({ id: 'six', pinned: true })
  })

  it.each([
    [{ id: 'one', pinned: false }, { id: 'six', pinned: true }],
    [{ id: 'four', pinned: true }, { id: 'four', pinned: true }]
  ] as const)('lets a pinned recovery layout replace only the automatic one, never a chosen one', (given, expected) => {
    plant(pane())
    app().kill()
    app().kill()
    const a = app()
    a.back.setLayout(given)
    a.back.tryAgain()
    expect(a.back.state().layout).toEqual(expected)
  })

  it('reads the layout of the one recovery file with panes, even beside an empty one', () => {
    writeFileSync(join(dir, ASIDE), JSON.stringify({ version: 1, layout: { id: 'six', pinned: true }, panes: [pane()] }), { mode: 0o600 })
    writeFileSync(join(dir, SECOND), JSON.stringify({ version: 1, layout: { id: 'four', pinned: true }, panes: [] }), { mode: 0o600 })
    writeFileSync(join(dir, COUNT), JSON.stringify({ starts: 0, windows: 0, aside: [ASIDE, SECOND], why: 'closed' }), { mode: 0o600 })
    const a = app()
    a.back.tryAgain()
    expect(a.back.state().layout).toEqual({ id: 'six', pinned: true })
  })

  it('does not bring back a recovery layout the person did not pin', () => {
    writeFileSync(join(dir, ASIDE), JSON.stringify({ version: 1, layout: { id: 'six', pinned: false }, panes: [pane()] }), { mode: 0o600 })
    writeFileSync(join(dir, COUNT), JSON.stringify({ starts: 0, windows: 0, aside: [ASIDE], why: 'closed' }), { mode: 0o600 })
    const a = app()
    a.back.tryAgain()
    expect(a.back.state().layout).toBe(null)
    expect(a.kinds()).toEqual(['chat'])
  })

  it('marks saved and waiting panes when a sign-in is removed, while its id can come back', async () => {
    const { AccountStore } = await import('./accounts')
    const accounts = new AccountStore({ dataDir: dir, home: dir, emit: () => {} })
    const old = await accounts.add('claude', 'Team A')
    plant(pane({ account: old.id }))
    writeFileSync(join(dir, ASIDE), JSON.stringify({ version: 1, layout: null, panes: [pane({ account: old.id })] }), { mode: 0o600 })
    const a = app()
    await accounts.remove(old.id)
    a.back.accountRemoved(old.id)
    expect(saved()[0]?.account).toBe('claude:removed_1')
    expect(saved(ASIDE)[0]?.account).toBe('claude:removed_1')
    expect(a.back.state().panes[0]?.kind).toBe('sign-in')
    const replacement = await accounts.add('claude', 'Team-A')
    expect(replacement.id).toBe(old.id)
    expect(accounts.has('claude', old.id)).toBe(true)
    await a.press()
    expect(spawned[0]?.args).not.toContain(CHAT)
  })

  it('marks a waiting pane for a removed sign-in also while the setting is off', async () => {
    plant(pane({ account: 'claude:system' }))
    const a = app()
    a.back.set(false)
    a.back.accountRemoved('claude:system')
    expect(a.kinds()).toEqual(['sign-in'])
    await a.press()
    expect(spawned[0]?.args).not.toContain(CHAT)
  })

  it('marks an open pane without writing or saying anything when the feature was never used', async () => {
    const a = app({ on: false })
    await a.manager.create({ agent: 'claude', cwd: work, cols: 80, rows: 24, account: 'claude:work' })
    a.back.accountRemoved('claude:work')
    expect(a.list.list()[0]?.pane.account).toBe('claude:removed_1')
    expect(files()).toEqual([])
    expect(a.last()).toBe(null)
  })

  it('sets a pane file aside when the removed sign-in cannot be written into it', async () => {
    plant(pane({ account: 'claude:work' }))
    const a = app()
    disk.full = PANES_FILE
    a.back.accountRemoved('claude:work')
    expect(existsSync(join(dir, PANES_FILE))).toBe(false)
    expect(files().some((name) => name.startsWith(`${PANES_FILE}.removed-account`))).toBe(true)
    expect(a.back.state().panes[0]?.kind).toBe('sign-in')
  })

  it('does not rewrite pane files for a removed sign-in while another copy may hold them', () => {
    plant(pane({ account: 'claude:work' }))
    const a = app({ locked: false })
    a.back.accountRemoved('claude:work')
    expect(saved()[0]?.account).toBe('claude:work')
  })

  it('does not continue a chat in the unrelated checkout now at the old worktree path', async () => {
    initGit(work)
    const lane = join(dir, 'lane')
    addWorktree(work, lane, 'saved-branch')
    plant(pane({ cwd: lane, worktree: lane, branch: 'saved-branch' }))
    const first = app()
    first.back.drawn()
    first.quit()
    git(work, 'worktree', 'move', lane, join(dir, 'moved'))
    mkdirSync(lane)
    initGit(lane)
    git(lane, 'branch', '-M', 'unrelated')
    const b = app()
    await wait(10)
    expect(b.kinds()[0]).toBe('no-project')
    if (b.kinds()[0] === 'chat') await b.press()
    expect(git(lane, 'branch', '--show-current')).toBe('unrelated')
    expect(spawned).toHaveLength(0)
  })

  it('says when a worktree is disconnected from its project, and offers only a new chat after repair elsewhere', async () => {
    initGit(work)
    const lane = join(dir, 'lane')
    addWorktree(work, lane, 'saved-branch')
    plant(pane({ cwd: lane, worktree: lane, project: work, branch: 'saved-branch' }))
    const first = app()
    first.back.drawn()
    first.quit()
    const movedProject = join(dir, 'project-moved')
    renameSync(work, movedProject)
    const b = app()
    await until(() => expect(b.kinds()).toEqual(['no-project']))
    git(movedProject, 'worktree', 'repair', lane)
    await b.back.lookAgain(b.back.state().panes[0]!.id)
    expect(b.kinds()).toEqual(['other-project'])
  })

  it('refuses plus on a returned worktree whose project path was reused', async () => {
    initGit(work)
    const lane = join(dir, 'lane')
    addWorktree(work, lane, 'saved-branch')
    plant(pane({ cwd: lane, worktree: lane, project: work, branch: 'saved-branch' }))
    const moved = join(dir, 'moved')
    const { back, manager } = app({ root: moved, repositoryIdentity: realRepositoryIdentity })
    const fromPane = (await manager.paneProject(back.state().panes[0]!.id))!
    expect(fromPane?.project).toBe(work)
    renameSync(work, moved)
    git(moved, 'worktree', 'repair', lane)
    mkdirSync(work)
    initGit(work)
    await expect(manager.create({ agent: 'shell', cwd: work, fromPane, cols: 80, rows: 24 })).rejects.toThrow('can no longer confirm')
    expect(spawned).toHaveLength(0)
  })

  it.each([true, false])('refuses a returned pane link retargeted after lookup (same repository %s)', async (same) => {
    initGit(work)
    const link = join(dir, 'linked')
    symlinkSync(work, link, 'dir')
    plant(pane({ cwd: link, project: link }))
    const { back, manager } = app({ repositoryIdentity: realRepositoryIdentity })
    const id = back.state().panes[0]!.id
    const fromPane = (await manager.paneProject(id))!
    expect(fromPane?.project).toBe(link)
    const other = join(same ? work : dir, 'other')
    mkdirSync(other)
    if (!same) initGit(other)
    renameSync(link, link + '-old')
    symlinkSync(other, link, 'dir')
    await expect(manager.create({ agent: 'shell', cwd: link, fromPane, cols: 80, rows: 24 })).rejects.toThrow('can no longer confirm')
    expect(spawned).toHaveLength(0)
  })

  it('saves the moved project with the new chat, so that chat continues after the next restart', async () => {
    initGit(work)
    const lane = join(dir, 'lane')
    addWorktree(work, lane, 'saved-branch')
    plant(pane({ cwd: lane, worktree: lane, project: work, branch: 'saved-branch' }))
    const movedProject = join(dir, 'project-moved')
    renameSync(work, movedProject)
    git(movedProject, 'worktree', 'repair', lane)
    const a = app()
    await until(() => expect(a.kinds()).toEqual(['other-project']))
    await a.press()
    const next = '650e8400-e29b-41d4-a716-446655440000'
    await a.manager.onHook(a.manager.list()[0]!.id, 'UserPromptSubmit', { session_id: next, prompt: 'fixture' })
    a.quit()
    expect(saved()[0]).toMatchObject({ chat: next, project: movedProject })
    const b = app()
    await wait(10)
    await b.back.lookAgain(b.back.state().panes[0]!.id)
    expect(b.kinds()).toEqual(['chat'])
    await b.press()
    expect(spawned.at(-1)?.args.slice(0, 2)).toEqual(['--resume', next])
  })

  it('continues in a worktree of a project whose git folder is a link', async () => {
    initGit(work)
    renameSync(join(work, '.git'), join(dir, 'kept-elsewhere'))
    symlinkSync(join(dir, 'kept-elsewhere'), join(work, '.git'))
    const lane = join(dir, 'lane')
    addWorktree(work, lane, 'saved-branch')
    plant(pane({ cwd: lane, worktree: lane, project: work, branch: 'saved-branch' }))
    const a = app()
    await wait(10)
    await a.back.lookAgain(a.back.state().panes[0]!.id)
    expect(a.kinds()).toEqual(['chat'])
  })

  it('does not continue in a repaired worktree when no project was saved, also after its branch changed', async () => {
    initGit(work)
    const lane = join(dir, 'lane')
    addWorktree(work, lane, 'saved-branch')
    git(lane, 'switch', '-q', '-c', 'inside-the-worktree')
    const movedProject = join(dir, 'project-moved')
    renameSync(work, movedProject)
    git(movedProject, 'worktree', 'repair', lane)
    plant(pane({ cwd: lane, worktree: lane, branch: 'saved-branch' }))
    const a = app()
    await wait(10)
    expect(a.kinds()).toEqual(['other-project'])
  })

  it('reads a relative worktree link from the real path of the worktree', async () => {
    const real = join(dir, 'real')
    const projectGit = join(real, 'project', '.git')
    const admin = join(projectGit, 'worktrees', 'lane')
    const lane = join(real, 'parent', 'lane')
    mkdirSync(admin, { recursive: true })
    mkdirSync(lane, { recursive: true })
    writeFileSync(join(admin, 'commondir'), '../..\n')
    writeFileSync(join(admin, 'gitdir'), `${join(lane, '.git')}\n`)
    writeFileSync(join(lane, '.git'), 'gitdir: ../../project/.git/worktrees/lane\n')
    symlinkSync(join(real, 'parent'), join(dir, 'alias'))
    const linkedLane = join(dir, 'alias', 'lane')
    plant(pane({ cwd: linkedLane, worktree: linkedLane, project: join(real, 'project') }))
    const a = app()
    await wait(10)
    expect(a.kinds()).toEqual(['chat'])
  })

  it('knows a worktree made through a linked project path', async () => {
    const real = join(dir, 'real-project')
    mkdirSync(real)
    const linked = join(dir, 'linked-project')
    symlinkSync(real, linked)
    initGit(linked)
    const lane = join(dir, 'lane')
    addWorktree(linked, lane, 'saved-branch')
    plant(pane({ cwd: lane, worktree: lane, project: linked, branch: 'saved-branch' }))
    const a = app()
    await wait(10)
    expect(a.kinds()).toEqual(['chat'])
  })

  it('warns about timed work on the retry of a failed continuation', async () => {
    const { returnedText } = await import('../renderer/src/modes/code/returned')
    plant(pane())
    const a = app()
    terminal.broken = true
    await a.press()
    const retry = returnedText(a.back.state().panes[0]!, Date.now())
    expect(retry.button).toBe('Continue chat')
    terminal.broken = false
    await a.press()
    expect(spawned[0]?.args).toContain(CHAT)
    expect(retry.line).toContain('timed task')
    expect(retry.line).toContain('no terminal left')
  })

  it('discloses a missing sign-in before skipping interrupted setup under the default', async () => {
    initGit(work)
    const lane = join(dir, 'isolated')
    addWorktree(work, lane, 'isolated-setup')
    plant(pane({ cwd: lane, worktree: lane, setupDone: false, account: 'claude:removed', chat: null, begun: false }))
    const { returnedText } = await import('../renderer/src/modes/code/returned')
    const { AccountStore } = await import('./accounts')
    const accounts = new AccountStore({ dataDir: dir, home: dir, emit: () => {} })
    const other = await accounts.add('claude', 'New default')
    await accounts.setDefault('claude', other.id)
    const list = new PaneList({ dir, codexHome: () => dir })
    const requests: unknown[] = []
    const back = new PaneReturn({ dir, list, locked: () => true, agents: () => [agent('claude')],
      hasAccount: (kind, account) => accounts.has(kind, account),
      create: async (opts) => {
        requests.push(accounts.resolve(opts.agent, opts.account ?? null))
        throw new Error('record only')
      }, emit: () => {} })
    back.open()
    const p = back.state().panes[0]!
    const label = returnedText(p, Date.now())
    await back.start(p.id, p.kind, 80, 24)
    expect(requests).toEqual([other.id])
    expect(label.line).toContain('Setup did not finish')
    expect(label.line).toContain('sign-in')
  })

  it('lets the accessible folder continue when the other copy of its chat no longer exists', async () => {
    plant(pane({ cwd: join(dir, 'gone') }), pane())
    const a = app()
    await wait(5)
    expect(a.manager.list()).toEqual([])
    expect(a.kinds()).toEqual(['no-folder', 'chat'])
  })

  it('lets the later copy of a chat continue after the start of the earlier one failed', async () => {
    plant(pane(), pane())
    const a = app()
    expect(a.kinds()).toEqual(['chat', 'open'])
    terminal.broken = true
    await a.press(0)
    expect(a.kinds()).toEqual(['chat', 'chat'])
  })
})

describe('round four returning pane repairs', () => {
  it('does not resume into a different linked project at the same path and branch', async () => {
    initGit(work)
    const lane = join(dir, 'lane'), elsewhere = join(dir, 'elsewhere'), other = join(dir, 'other')
    addWorktree(work, lane, 'regatta/lane')
    const a = app()
    const original = await a.manager.create({ agent: 'claude', cwd: lane, cols: 80, rows: 24, account: 'claude:system' }, undefined,
      { root: work, worktree: lane, branch: 'regatta/lane', held: [], done: true })
    await a.manager.onHook(original.id, 'UserPromptSubmit', { session_id: CHAT, prompt: 'fixture' })
    a.quit()
    expect(saved()[0]!.project).toBe(work)
    git(work, 'worktree', 'move', lane, elsewhere)
    mkdirSync(other)
    initGit(other)
    writeFileSync(join(other, 'distinct'), 'another project')
    git(other, 'add', 'distinct')
    git(other, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'different')
    addWorktree(other, lane, 'regatta/lane')
    const common = (p: string) => git(p, 'rev-parse', '--path-format=absolute', '--git-common-dir')
    expect(common(elsewhere)).toEqual(common(work))
    expect(common(lane)).toEqual(common(other))
    expect(common(lane)).not.toEqual(common(elsewhere))
    const b = app()
    await b.back.lookAgain(b.back.state().panes[0]!.id)
    expect(b.kinds()[0]).toBe('other-project')
    await b.press()
    expect(spawned.slice(1).filter((s) => s.cwd === lane && s.args.includes(CHAT))).toEqual([])
  })

  it('continues a linked pane while it is in the project it was saved with', async () => {
    initGit(work)
    const lane = join(dir, 'lane')
    addWorktree(work, lane, 'regatta/lane')
    const project = join(work, 'packages', 'app')
    mkdirSync(project, { recursive: true })
    const a = app()
    const original = await a.manager.create({ agent: 'claude', cwd: lane, cols: 80, rows: 24, account: 'claude:system' }, undefined,
      { root: project, worktree: lane, branch: 'regatta/lane', held: [], done: true })
    await a.manager.onHook(original.id, 'UserPromptSubmit', { session_id: CHAT, prompt: 'fixture' })
    a.quit()
    expect(saved()[0]!.project).toBe(project)
    const b = app()
    await until(() => expect(b.kinds()).toEqual(['chat']))
    await b.press()
    expect(spawned.filter((one) => one.args.includes(CHAT))).toHaveLength(1)
  })

  it('returns a saved pane to its own project beside another project, and a missing project leaves other panes alone', async () => {
    initGit(work)
    const other = join(dir, 'other-project')
    mkdirSync(other)
    initGit(other)
    const lane = join(dir, 'other-lane')
    addWorktree(other, lane, 'regatta/other')
    const otherChat = '660e8400-e29b-41d4-a716-446655440000'
    const projectOf = async (folder: string): Promise<string> => (folder === lane || folder.startsWith(`${lane}/`) || folder === other || folder.startsWith(`${other}/`) ? other : folder)
    const first = app({ projectOf })
    const linked = await first.manager.create({ agent: 'claude', cwd: lane, cols: 80, rows: 24, account: 'claude:system' }, undefined,
      { root: other, worktree: lane, branch: 'regatta/other', held: [], done: true })
    await first.manager.onHook(linked.id, 'UserPromptSubmit', { session_id: CHAT, prompt: 'linked project' })
    const plain = await first.manager.create({ agent: 'claude', cwd: work, cols: 80, rows: 24, account: 'claude:system' })
    await first.manager.onHook(plain.id, 'UserPromptSubmit', { session_id: otherChat, prompt: 'first project' })
    first.quit()
    expect(saved().find((pane) => pane['cwd'] === lane)?.['project']).toBe(other)

    const away = join(dir, 'other-away')
    renameSync(other, away)
    const second = app({ projectOf })
    await until(() => expect(second.kinds()).toEqual(['no-project', 'chat']))
    await second.press(1)
    expect(spawned.filter((one) => one.cwd === work && one.args.includes(otherChat))).toHaveLength(1)
    expect(spawned.filter((one) => one.cwd === lane && one.args.includes(CHAT))).toEqual([])

    renameSync(away, other)
    await second.back.lookAgain(second.back.state().panes[0]!.id)
    await until(() => expect(second.kinds()[0]).toBe('chat'))
    await second.press(0)
    expect(spawned.filter((one) => one.cwd === lane && one.args.includes(CHAT))).toHaveLength(1)
    const projects = new Map(second.manager.list().map((session) => [session.cwd, session.project]))
    expect(projects.get(work)).toBe(work)
    expect(projects.get(lane)).toBe(other)
  })

  it('does not resume when the saved project path is only a file in the same repository', async () => {
    initGit(work)
    const lane = join(dir, 'lane')
    addWorktree(work, lane, 'regatta/lane')
    const project = join(work, 'packages', 'app')
    mkdirSync(project, { recursive: true })
    const a = app()
    const original = await a.manager.create({ agent: 'claude', cwd: lane, cols: 80, rows: 24, account: 'claude:system' }, undefined,
      { root: project, worktree: lane, branch: 'regatta/lane', held: [], done: true })
    await a.manager.onHook(original.id, 'UserPromptSubmit', { session_id: CHAT, prompt: 'fixture' })
    a.quit()
    rmSync(project, { recursive: true, force: true })
    writeFileSync(project, 'not a folder')
    const b = app()
    await until(() => expect(b.kinds()).toEqual(['other-project']))
    await b.press()
    expect(spawned.filter((one) => one.args.includes(CHAT))).toEqual([])
  })

  it('does not resume when the saved project cannot be read after a repair elsewhere', async () => {
    initGit(work)
    const lane = join(dir, 'lane')
    addWorktree(work, lane, 'regatta/lane')
    const a = app()
    const original = await a.manager.create({ agent: 'claude', cwd: lane, cols: 80, rows: 24, account: 'claude:system' }, undefined,
      { root: work, worktree: lane, branch: 'regatta/lane', held: [], done: true })
    await a.manager.onHook(original.id, 'UserPromptSubmit', { session_id: CHAT, prompt: 'fixture' })
    a.quit()
    const moved = join(dir, 'project-moved')
    renameSync(work, moved)
    git(moved, 'worktree', 'repair', lane)
    const b = app()
    await until(() => expect(b.kinds()).toEqual(['other-project']))
    await b.press()
    expect(spawned.filter((one) => one.args.includes(CHAT))).toEqual([])
  })

  it('saves the current project for a new chat in a pane whose old project was unknown', async () => {
    initGit(work)
    const lane = join(dir, 'lane')
    addWorktree(work, lane, 'regatta/lane')
    plant(pane({ cwd: lane, worktree: lane, branch: 'regatta/lane' }))
    const a = app()
    expect(a.kinds()).toEqual(['other-project'])
    await a.press()
    const live = a.manager.list()[0]!.id
    await a.manager.onHook(live, 'UserPromptSubmit', { session_id: CHAT, prompt: 'fixture' })
    a.quit()
    expect(saved()[0]!.project).toBe(work)
    const b = app()
    await until(() => expect(b.kinds()).toEqual(['chat']))
  })

  it('does not label a restarted session with the branch checked out yesterday', async () => {
    initGit(work)
    const lane = join(dir, 'lane')
    addWorktree(work, lane, 'regatta/yesterday')
    plant(pane({ cwd: lane, worktree: lane, project: work, branch: 'regatta/yesterday' }))
    const a = app()
    a.back.drawn()
    a.quit()
    git(lane, 'switch', '-qc', 'today')
    const b = app()
    await b.press()
    expect(spawned.at(-1)?.cwd).toBe(lane)
    const actual = git(lane, 'branch', '--show-current')
    const live = b.manager.list()[0]!.branch
    b.back.drawn()
    b.quit()
    expect([live, saved()[0]!.branch]).toEqual([actual, actual])
  })

  it('keeps a chat a live pane learned reserved after it becomes unsure', async () => {
    const first = pane({ agent: 'codex', account: 'codex:system', chat: null, begun: false })
    const second = pane({ agent: 'codex', account: 'codex:system' })
    plant(first, second)
    const b = app()
    expect(b.kinds()).toEqual(['unused', 'chat'])
    await b.press(0)
    expect(b.kinds()).toEqual(['chat'])
    const live = b.manager.list()[0]!.id
    b.list.learned(live, CHAT)
    expect(b.kinds()).toEqual(['open'])
    b.manager.write(live, '/')
    b.manager.write(live, '\x7f')
    expect(b.kinds()).toEqual(['open'])
    await b.press(0)
    expect(spawned.filter((one) => one.args.includes(CHAT))).toEqual([])
  })

  it('keeps a live Codex chat reserved after a cancelled slash', async () => {
    const c = pane({ agent: 'codex', account: 'codex:system' })
    plant(c, c)
    const a = app()
    a.back.drawn()
    a.quit()
    const b = app()
    expect(b.kinds()).toEqual(['chat', 'open'])
    await b.press()
    expect(b.kinds()).toEqual(['open'])
    const first = b.manager.list()[0]!.id
    b.manager.write(first, '/')
    b.manager.write(first, '\x7f')
    expect(written).toEqual(['/', '\x7f'])
    if (b.kinds()[0] === 'chat') await b.press()
    expect(spawned.filter((s) => s.args.includes(CHAT))).toHaveLength(1)
  })
})
