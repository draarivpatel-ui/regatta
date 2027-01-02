// Isolated panes prepare their fresh worktree before the agent starts: the project's dependencies are
// copied the way heats copy them, or the project's typed setup command runs first, visibly and stoppably.

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DetectedAgent } from '../shared/types'
import { createWorktree, projectOf, repositoryIdentity } from './git'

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
const spawned: { file: string; args: string[]; cwd: string }[] = []

vi.mock('@lydell/node-pty', () => ({
  spawn: vi.fn((file: string, args: string[], opts: { cwd: string }) => {
    spawned.push({ file, args, cwd: opts.cwd })
    const pty: FakePty = {
      pid: 4242 + ptys.length,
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

const made: string[] = []
const managers: InstanceType<typeof SessionManager>[] = []

function temp(prefix = 'regatta-pane-setup-'): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  made.push(dir)
  return dir
}

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 15000 })
}

function makeRepo(readme = '# made up project\n'): string {
  const repo = temp('regatta-pane-repo-')
  git(['init', '-q', '-b', 'main'], repo)
  writeFileSync(join(repo, 'README.md'), readme)
  git(['add', '.'], repo)
  git(['-c', 'user.name=Regatta Test', '-c', 'user.email=test@example.org', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'first'], repo)
  return repo
}

function testAgent(): DetectedAgent {
  return {
    kind: 'gemini',
    name: 'Made Up Agent',
    short: 'madeup',
    command: 'madeup',
    args: [],
    monogram: 'Mu',
    color: '#000000',
    signals: 'output',
    installed: true,
    path: '/bin/madeup',
    version: null
  }
}

function setupManager(repo: string, setupCommand: string | ((root: string) => string) = '', prepare?: (id: string, cwd: string) => void, quietAfterSec = 60, agents: () => DetectedAgent[] = () => [testAgent()]) {
  const data: string[] = []
  const states: string[] = []
  const steps = {
    prepare: vi.fn(prepare ?? (() => undefined)),
    release: vi.fn(),
    start: vi.fn(),
    end: vi.fn()
  }
  const manager = new SessionManager({
    env: () => ({ PATH: process.env['PATH'] ?? '/usr/bin:/bin' }),
    agents,
    hooks: {} as never,
    workspaceRoot: () => repo,
    emit: (channel: string, payload: unknown) => {
      if (channel === 'session:data') data.push((payload as { data: string }).data)
      if (channel === 'session:status') states.push((payload as { status: { state: string } }).status.state)
    },
    quietAfterSec: () => quietAfterSec,
    createWorktree: (name, root) => createWorktree(root, name),
    projectOf,
    repositoryIdentity,
    projectSetup: (root) => (typeof setupCommand === 'function' ? setupCommand(root) : setupCommand),
    steps
  })
  managers.push(manager)
  return { manager, steps, output: () => data.join(''), states: () => states }
}

afterEach(async () => {
  for (const manager of managers.splice(0)) manager.disposeAll()
  await new Promise((resolve) => setTimeout(resolve, 30))
  ptys.length = 0
  spawned.length = 0
  vi.unstubAllEnvs()
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function waitFor(condition: () => boolean, timeout = 8000): Promise<void> {
  await vi.waitUntil(condition, { timeout, interval: 20 })
  expect(condition()).toBe(true)
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
  } catch {
    return false
  }
  try {
    const stat = execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim()
    return stat !== '' && !stat.startsWith('Z')
  } catch {
    return false
  }
}

describe('preparing an isolated pane', () => {
  it('copies node_modules into the fresh worktree before the agent starts, without copying a root .env', async () => {
    const repo = makeRepo()
    vi.stubEnv('REGATTA_WORKTREES_DIR', join(temp('regatta-pane-worktrees-'), 'worktrees'))
    mkdirSync(join(repo, 'node_modules', 'madeup-package'), { recursive: true })
    writeFileSync(join(repo, 'node_modules', 'madeup-package', 'index.js'), 'module.exports = 1\n')
    writeFileSync(join(repo, '.env'), 'MADE_UP_SECRET=1\n')
    const { manager } = setupManager(repo)

    const info = await manager.create({ agent: 'gemini', cols: 80, rows: 24, isolate: true })
    await waitFor(() => spawned.length === 1)

    expect(readFileSync(join(info.cwd, 'node_modules', 'madeup-package', 'index.js'), 'utf8')).toBe('module.exports = 1\n')
    expect(existsSync(join(info.cwd, '.env'))).toBe(false)
    expect(spawned[0]!.cwd).toBe(info.cwd)
  })

  it('puts the packages of a project in a subfolder of its repository into that subfolder', async () => {
    const repo = makeRepo()
    vi.stubEnv('REGATTA_WORKTREES_DIR', join(temp('regatta-pane-worktrees-'), 'worktrees'))
    const app = join(repo, 'app')
    mkdirSync(join(app, 'node_modules', 'madeup-package'), { recursive: true })
    writeFileSync(join(app, 'package.json'), '{}\n')
    writeFileSync(join(app, 'node_modules', 'madeup-package', 'index.js'), 'module.exports = 1\n')
    git(['add', 'app/package.json'], repo)
    git(['-c', 'user.name=Regatta Test', '-c', 'user.email=test@example.org', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'app'], repo)
    const { manager } = setupManager(app)

    const info = await manager.create({ agent: 'gemini', cols: 80, rows: 24, isolate: true })
    await waitFor(() => spawned.length === 1)

    expect(info.cwd).toBe(join(info.worktree!, 'app'))
    expect(existsSync(join(info.cwd, 'node_modules', 'madeup-package', 'index.js'))).toBe(true)
    expect(existsSync(join(info.worktree!, 'node_modules'))).toBe(false)
  })

  it('does not run a finished setup again on Restart', async () => {
    const repo = makeRepo()
    vi.stubEnv('REGATTA_WORKTREES_DIR', join(temp('regatta-pane-worktrees-'), 'worktrees'))
    const { manager } = setupManager(repo, 'echo ran >> ran.txt')
    const first = await manager.create({ agent: 'gemini', cols: 80, rows: 24, isolate: true })
    await waitFor(() => spawned.length === 1)

    const second = await manager.restart(first.id)
    await waitFor(() => spawned.length === 2)

    expect(second.cwd).toBe(first.cwd)
    expect(second.worktree).toBe(first.worktree)
    expect(readFileSync(join(first.cwd, 'ran.txt'), 'utf8')).toBe('ran\n')
  })

  it('gives the agent what was typed while the setup ran', async () => {
    const repo = makeRepo()
    vi.stubEnv('REGATTA_WORKTREES_DIR', join(temp('regatta-pane-worktrees-'), 'worktrees'))
    const { manager } = setupManager(repo, 'sleep 1')
    const info = await manager.create({ agent: 'gemini', cols: 80, rows: 24, isolate: true })

    manager.write(info.id, 'fix the tests')
    expect(spawned).toHaveLength(0)
    await waitFor(() => spawned.length === 1)
    await waitFor(() => ptys[0]!.write.mock.calls.some(([data]) => data === 'fix the tests'))
  })

  it('leaves out an Enter at the end of what was typed, and says that the text is not sent', async () => {
    const repo = makeRepo()
    vi.stubEnv('REGATTA_WORKTREES_DIR', join(temp('regatta-pane-worktrees-'), 'worktrees'))
    const { manager, states, steps } = setupManager(repo, 'sleep 1')
    const info = await manager.create({ agent: 'gemini', cols: 80, rows: 24, isolate: true })
    for (const data of ['fix the\rtests', '\r', '\r']) manager.write(info.id, data)
    await waitFor(() => (ptys[0]?.write.mock.calls.length ?? 0) > 0)
    await new Promise((resolve) => setTimeout(resolve, 200))

    // The line break in the middle stays, behind a snapshot: an agent that reads lines starts on it.
    expect(steps.start).toHaveBeenCalledTimes(1)
    // Nothing counts as sent, neither for the pane nor for its unsent text.
    expect(ptys[0]!.write.mock.calls.map(([data]) => data)).toEqual(['fix the\rtests'])
    expect(states()).not.toContain('working')
    expect(manager.get(info.id)).toMatchObject({ draft: true, notice: { text: expect.stringContaining('not sent') } })

    manager.write(info.id, '\r')
    await waitFor(() => ptys[0]!.write.mock.calls.length === 2)
    expect(manager.get(info.id)!.notice).toBeUndefined()
    expect(manager.get(info.id)!.status.state).toBe('working')
  })

  it.each([
    ['an arrow after text', ['abc', '\x1b[D', '\r']],
    ['backspaces after an arrow', ['abc', '\x1b[D', '\x7f', '\x7f', '\x7f', '\r']],
    ['Ctrl-U, which may leave a part of the text', ['abc', '\x1b[D', '\x15', '\r']]
  ])('keeps the unsent-text note while text may still be there: %s', async (_name, keys) => {
    const repo = makeRepo()
    vi.stubEnv('REGATTA_WORKTREES_DIR', join(temp('regatta-pane-worktrees-'), 'worktrees'))
    const { manager } = setupManager(repo, 'sleep 1')
    const info = await manager.create({ agent: 'gemini', cols: 80, rows: 24, isolate: true })
    for (const data of keys) manager.write(info.id, data)

    await waitFor(() => manager.get(info.id)?.notice !== undefined)
  })

  it('clears the unsent-text note when the agent ends', async () => {
    const repo = makeRepo()
    vi.stubEnv('REGATTA_WORKTREES_DIR', join(temp('regatta-pane-worktrees-'), 'worktrees'))
    const { manager } = setupManager(repo, 'sleep 1')
    const info = await manager.create({ agent: 'gemini', cols: 80, rows: 24, isolate: true })
    manager.write(info.id, 'abc\r')
    await waitFor(() => manager.get(info.id)?.notice !== undefined)

    ptys[0]!.exit()
    expect(manager.get(info.id)!.notice).toBeUndefined()
  })

  it('does not call a plain Terminal an agent in the unsent-text note', async () => {
    const repo = makeRepo()
    vi.stubEnv('REGATTA_WORKTREES_DIR', join(temp('regatta-pane-worktrees-'), 'worktrees'))
    const terminal: DetectedAgent = { ...testAgent(), kind: 'shell', name: 'Terminal', short: 'terminal', command: 'sh', path: '/bin/sh' }
    const { manager } = setupManager(repo, 'sleep 1', undefined, 60, () => [terminal])
    const info = await manager.create({ agent: 'shell', cols: 80, rows: 24, isolate: true })
    manager.write(info.id, 'abc\r')
    await waitFor(() => manager.get(info.id)?.notice !== undefined)

    expect(manager.get(info.id)!.notice!.text).toBe('Your text is in the pane but not sent. Press Enter when the command is ready.')
  })

  it('keeps what was typed when the setup fails and the pane is restarted', async () => {
    const repo = makeRepo()
    vi.stubEnv('REGATTA_WORKTREES_DIR', join(temp('regatta-pane-worktrees-'), 'worktrees'))
    const { manager } = setupManager(repo, 'sleep 1; test -e again || { touch again; exit 1; }')
    const first = await manager.create({ agent: 'gemini', cols: 80, rows: 24, isolate: true })
    manager.write(first.id, 'fix the tests')
    manager.write(first.id, '\x1b[I')
    await waitFor(() => manager.get(first.id)!.status.state === 'failed')

    await manager.restart(first.id)
    await waitFor(() => spawned.length === 1)
    await waitFor(() => ptys[0]!.write.mock.calls.length > 0)
    expect(ptys[0]!.write.mock.calls.map(([data]) => data)).toEqual(['fix the tests'])
  })

  it('is not called quiet while the setup runs, nor right after it', async () => {
    const repo = makeRepo()
    vi.stubEnv('REGATTA_WORKTREES_DIR', join(temp('regatta-pane-worktrees-'), 'worktrees'))
    const { manager, states } = setupManager(repo, 'sleep 4', undefined, 2)
    await manager.create({ agent: 'gemini', cols: 80, rows: 24, isolate: true })
    await waitFor(() => spawned.length === 1)
    expect(states()).toEqual([])
  })

  it('Ctrl-C stops a running setup command', async () => {
    const repo = makeRepo()
    vi.stubEnv('REGATTA_WORKTREES_DIR', join(temp('regatta-pane-worktrees-'), 'worktrees'))
    const { manager, output } = setupManager(repo, 'echo begun; sleep 30')
    const info = await manager.create({ agent: 'gemini', cols: 80, rows: 24, isolate: true })
    await waitFor(() => output().includes('begun'))

    manager.write(info.id, '\x03')
    await waitFor(() => manager.get(info.id)!.status.state !== 'starting')
    expect(spawned).toHaveLength(0)
  })

  it('does not prepare a pane that is not isolated', async () => {
    const repo = makeRepo()
    mkdirSync(join(repo, 'node_modules', 'madeup-package'), { recursive: true })
    writeFileSync(join(repo, 'node_modules', 'madeup-package', 'index.js'), 'module.exports = 1\n')
    const plain = temp('regatta-pane-plain-')
    const { manager } = setupManager(repo, 'echo setup-ran > setup-ran.txt')

    const info = await manager.create({ agent: 'gemini', cols: 80, rows: 24, cwd: plain })
    expect(spawned).toHaveLength(1)
    expect(info.cwd).toBe(plain)
    expect(existsSync(join(plain, 'node_modules'))).toBe(false)
    expect(existsSync(join(plain, 'setup-ran.txt'))).toBe(false)
  })

  it('runs the typed setup in the worktree, shows its output, and only then starts the agent', async () => {
    const repo = makeRepo()
    vi.stubEnv('REGATTA_WORKTREES_DIR', join(temp('regatta-pane-worktrees-'), 'worktrees'))
    let setupDoneAtPrepare = false
    const { manager, steps } = setupManager(repo, "printf 'setup ready\n'; echo made > setup-made.txt", (_id, cwd) => {
      setupDoneAtPrepare = existsSync(join(cwd, 'setup-made.txt'))
    })

    const info = await manager.create({ agent: 'gemini', cols: 80, rows: 24, isolate: true })
    expect(spawned).toHaveLength(0)
    await waitFor(() => spawned.length === 1)

    expect(readFileSync(join(info.cwd, 'setup-made.txt'), 'utf8')).toBe('made\n')
    expect(manager.snapshot(info.id).data).toContain('setup ready')
    expect(steps.prepare).toHaveBeenCalledWith(info.id, info.cwd)
    expect(setupDoneAtPrepare).toBe(true)
  })

  it('does not copy node_modules when a setup command is typed, as in heats', async () => {
    const repo = makeRepo()
    vi.stubEnv('REGATTA_WORKTREES_DIR', join(temp('regatta-pane-worktrees-'), 'worktrees'))
    mkdirSync(join(repo, 'node_modules', 'madeup-package'), { recursive: true })
    writeFileSync(join(repo, 'node_modules', 'madeup-package', 'index.js'), 'module.exports = 1\n')
    const { manager } = setupManager(repo, 'true')

    const info = await manager.create({ agent: 'gemini', cols: 80, rows: 24, isolate: true })
    await waitFor(() => spawned.length === 1)
    expect(existsSync(join(info.cwd, 'node_modules'))).toBe(false)
  })

  it('makes no copy when the commit brings its own node_modules, as in heats', async () => {
    const repo = makeRepo()
    vi.stubEnv('REGATTA_WORKTREES_DIR', join(temp('regatta-pane-worktrees-'), 'worktrees'))
    mkdirSync(join(repo, 'node_modules', 'madeup-package'), { recursive: true })
    writeFileSync(join(repo, 'node_modules', 'madeup-package', 'index.js'), 'module.exports = 2\n')
    git(['add', '-f', 'node_modules'], repo)
    git(['-c', 'user.name=Regatta Test', '-c', 'user.email=test@example.org', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'track dependencies'], repo)
    const { manager } = setupManager(repo)

    const info = await manager.create({ agent: 'gemini', cols: 80, rows: 24, isolate: true })
    await waitFor(() => spawned.length === 1)

    expect(readFileSync(join(info.cwd, 'node_modules', 'madeup-package', 'index.js'), 'utf8')).toBe('module.exports = 2\n')
    expect(existsSync(join(dirname(info.cwd), '.regatta-tmp'))).toBe(false)
  })

  it('keeps the folder, says the setup failed, and never starts the agent when the command fails', async () => {
    const repo = makeRepo()
    vi.stubEnv('REGATTA_WORKTREES_DIR', join(temp('regatta-pane-worktrees-'), 'worktrees'))
    const { manager } = setupManager(repo, "printf 'half way there\\n'; exit 7")

    const info = await manager.create({ agent: 'gemini', cols: 80, rows: 24, isolate: true })
    await waitFor(() => manager.get(info.id)?.status.state === 'failed')

    expect(spawned).toHaveLength(0)
    expect(existsSync(info.cwd)).toBe(true)
    expect(manager.snapshot(info.id).data).toContain('half way there')
    expect(manager.snapshot(info.id).data).toContain('Setup failed:')
    expect(manager.get(info.id)?.status.reason).toBe('exited with code 7')
  })

  it('never reads idle or done while setup output is still running, even when it looks like a prompt', async () => {
    const repo = makeRepo()
    vi.stubEnv('REGATTA_WORKTREES_DIR', join(temp('regatta-pane-worktrees-'), 'worktrees'))
    const { manager } = setupManager(repo, "printf '> '; sleep 1")

    const info = await manager.create({ agent: 'gemini', cols: 80, rows: 24, isolate: true })
    await waitFor(() => manager.snapshot(info.id).data.includes('> '))
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(['idle', 'done']).not.toContain(manager.get(info.id)?.status.state)
    await waitFor(() => spawned.length === 1)
  })

  it('Restart stops a running setup command and runs it again before the restarted agent', async () => {
    const repo = makeRepo()
    vi.stubEnv('REGATTA_WORKTREES_DIR', join(temp('regatta-pane-worktrees-'), 'worktrees'))
    const pidfile = join(temp('regatta-pane-control-'), 'pids')
    const command = `sleep 30 & echo $! >> '${pidfile}'; printf 'setup started\n'; wait`
    const { manager } = setupManager(repo, command)

    const first = await manager.create({ agent: 'gemini', cols: 80, rows: 24, isolate: true })
    await waitFor(() => existsSync(pidfile) && readFileSync(pidfile, 'utf8').trim().split('\n').filter(Boolean).length === 1)
    const firstPid = Number(readFileSync(pidfile, 'utf8').trim().split('\n').filter(Boolean)[0])
    expect(alive(firstPid)).toBe(true)

    const restarted = await manager.restart(first.id)
    expect(restarted.id).not.toBe(first.id)
    await waitFor(() => existsSync(pidfile) && readFileSync(pidfile, 'utf8').trim().split('\n').filter(Boolean).length === 2)
    const pids = readFileSync(pidfile, 'utf8').trim().split('\n').filter(Boolean).map(Number)
    expect(pids[0]).toBe(firstPid)
    expect(pids[1]).not.toBe(firstPid)
    await waitFor(() => !alive(firstPid), 12_000)
    expect(alive(pids[1]!)).toBe(true)
    expect(spawned).toHaveLength(0)
  })

  it('checks the agent again after the old setup stops before replacing the pane', async () => {
    const repo = makeRepo()
    vi.stubEnv('REGATTA_WORKTREES_DIR', join(temp('regatta-pane-worktrees-'), 'worktrees'))
    let agents = [testAgent()]
    const command = 'test -e once || { touch once; echo begun; sleep 30; }'
    const { manager, output } = setupManager(repo, command, undefined, 60, () => agents)
    const info = await manager.create({ agent: 'gemini', cols: 80, rows: 24, isolate: true })
    manager.write(info.id, 'keep me\r')
    await waitFor(() => output().includes('begun'))

    const restarting = manager.restart(info.id)
    agents = []
    await expect(restarting).rejects.toThrow('is not in Settings anymore')
    expect(manager.get(info.id)?.status.state).toBe('failed')
    await waitFor(() => output().includes('is not in Settings anymore'))
    expect(spawned).toHaveLength(0)

    agents = [testAgent()]
    const retried = await manager.restart(info.id)
    await waitFor(() => (ptys[0]?.write.mock.calls.length ?? 0) > 0)
    expect(retried.id).not.toBe(info.id)
    expect(ptys[0]!.write.mock.calls.map(([data]) => data)).toEqual(['keep me'])
  }, 20_000)

  it('leaves a running setup alone when its agent is gone and cannot be restarted', async () => {
    const repo = makeRepo()
    vi.stubEnv('REGATTA_WORKTREES_DIR', join(temp('regatta-pane-worktrees-'), 'worktrees'))
    let agents = [testAgent()]
    const { manager, output } = setupManager(repo, 'echo begun; sleep 30', undefined, 60, () => agents)
    const info = await manager.create({ agent: 'gemini', cols: 80, rows: 24, isolate: true })
    await waitFor(() => output().includes('begun'))

    agents = []
    await expect(manager.restart(info.id)).rejects.toThrow('is not in Settings anymore')
    // The pane is still at its setup, so Stop has something to stop and the pane says how it ended.
    manager.kill(info.id)
    await waitFor(() => manager.get(info.id)!.status.state === 'failed', 12_000)
    expect(spawned).toHaveLength(0)
  }, 20_000)

  it('Stop process ends a running setup as stopped and stops its children', async () => {
    const repo = makeRepo()
    vi.stubEnv('REGATTA_WORKTREES_DIR', join(temp('regatta-pane-worktrees-'), 'worktrees'))
    const command = "sleep 30 & echo $! > child.pid; printf 'setup started\n'; wait"
    const { manager } = setupManager(repo, command)

    const info = await manager.create({ agent: 'gemini', cols: 80, rows: 24, isolate: true })
    await waitFor(() => manager.snapshot(info.id).data.includes('setup started') && existsSync(join(info.cwd, 'child.pid')))
    const pid = Number(readFileSync(join(info.cwd, 'child.pid'), 'utf8').trim())

    manager.kill(info.id)
    await waitFor(() => manager.get(info.id)?.status.state === 'failed', 12_000)
    expect(manager.get(info.id)?.status.reason).toBe('process was stopped')
    await waitFor(() => !alive(pid), 12_000)
    expect(spawned).toHaveLength(0)
  })

  it('closing the pane stops the setup command and the processes it started', async () => {
    const repo = makeRepo()
    vi.stubEnv('REGATTA_WORKTREES_DIR', join(temp('regatta-pane-worktrees-'), 'worktrees'))
    const command = "sleep 30 & echo $! > child.pid; printf 'setup started\\n'; wait"
    const { manager } = setupManager(repo, command)

    const info = await manager.create({ agent: 'gemini', cols: 80, rows: 24, isolate: true })
    await waitFor(() => manager.snapshot(info.id).data.includes('setup started') && existsSync(join(info.cwd, 'child.pid')))
    const pid = Number(readFileSync(join(info.cwd, 'child.pid'), 'utf8').trim())
    expect(alive(pid)).toBe(true)

    manager.remove(info.id)
    await waitFor(() => !alive(pid), 12_000)
    expect(spawned).toHaveLength(0)
  })
})


describe('a pane in a second project', () => {
  it('isolates and prepares the project named by cwd, not the open project', async () => {
    const open = makeRepo('# open project\n')
    const other = makeRepo('# other project\n')
    for (const repo of [open, other]) git(['checkout', '-qb', 'shared-branch'], repo)
    vi.stubEnv('REGATTA_WORKTREES_DIR', join(temp('regatta-pane-worktrees-'), 'worktrees'))
    const setupFor = (root: string): string =>
      root === other ? "printf 'other setup\n' > setup-proof.txt" : "printf 'open setup\n' > setup-proof.txt"
    const { manager } = setupManager(open, setupFor)

    const info = await manager.create({ agent: 'gemini', cols: 80, rows: 24, cwd: other, isolate: true })
    await waitFor(() => spawned.length === 1)

    expect(info.project).toBe(other)
    expect(info.cwd).not.toBe(other)
    expect(readFileSync(join(info.cwd, 'README.md'), 'utf8')).toBe('# other project\n')
    expect(readFileSync(join(info.cwd, 'setup-proof.txt'), 'utf8')).toBe('other setup\n')
    expect(existsSync(join(other, 'setup-proof.txt'))).toBe(false)
    expect(info.branch).toMatch(/^regatta\/madeup-/)
    expect(git(['branch', '--show-current'], open).trim()).toBe('shared-branch')
    expect(git(['branch', '--show-current'], other).trim()).toBe('shared-branch')
  }, 20_000)

  it('keeps the original project of an isolated pane across restart', async () => {
    const open = makeRepo('# open project\n')
    const other = makeRepo('# other project\n')
    vi.stubEnv('REGATTA_WORKTREES_DIR', join(temp('regatta-pane-worktrees-'), 'worktrees'))
    const { manager } = setupManager(open)

    const first = await manager.create({ agent: 'gemini', cols: 80, rows: 24, cwd: other, isolate: true })
    await waitFor(() => spawned.length === 1)
    const restarted = await manager.restart(first.id)
    await waitFor(() => spawned.length === 2)

    expect(restarted.project).toBe(other)
    expect(restarted.cwd).toBe(first.cwd)
    expect(readFileSync(join(restarted.cwd, 'README.md'), 'utf8')).toBe('# other project\n')
  }, 20_000)

  it('keeps a plain folder as its own project across restart', async () => {
    const open = makeRepo()
    const plain = temp('regatta-pane-plain-')
    const { manager } = setupManager(open)

    const first = await manager.create({ agent: 'gemini', cols: 80, rows: 24, cwd: plain })
    expect(first.project).toBe(plain)
    const restarted = await manager.restart(first.id)

    expect(restarted.project).toBe(plain)
    expect(restarted.cwd).toBe(plain)
  })

  it('refuses a pane folder that is not there before anything starts', async () => {
    const open = makeRepo()
    const missing = join(temp('regatta-pane-gone-'), 'gone')
    const { manager } = setupManager(open)

    await expect(manager.create({ agent: 'gemini', cols: 80, rows: 24, cwd: missing })).rejects.toThrow(/not there|does not exist/)
    await expect(manager.create({ agent: 'gemini', cols: 80, rows: 24, cwd: missing, isolate: true })).rejects.toThrow(/not there|does not exist/)
    expect(spawned).toHaveLength(0)
  })

  it('keeps the pane and its brief when Restart finds the folder gone, and starts once it is back', async () => {
    const open = makeRepo()
    const folder = temp('regatta-pane-away-')
    const { manager } = setupManager(open)
    const pane = await manager.create({ agent: 'gemini', cols: 80, rows: 24, cwd: folder })
    manager.notify(pane.id, { text: 'Not sent.', brief: 'the only copy' })
    renameSync(folder, `${folder}-away`)

    await expect(manager.restart(pane.id)).rejects.toThrow('is not there')
    expect(manager.list().map((s) => [s.id, s.notice?.brief])).toEqual([[pane.id, 'the only copy']])

    renameSync(`${folder}-away`, folder)
    const back = await manager.restart(pane.id)
    expect(back.cwd).toBe(folder)
    expect(back.notice?.brief).toBe('the only copy')
  })

  it('counts a pane in a worktree of the open project as the open project, also after a restart', async () => {
    const open = makeRepo()
    vi.stubEnv('REGATTA_WORKTREES_DIR', join(temp('regatta-pane-worktrees-'), 'worktrees'))
    const tree = await createWorktree(open, 'lane')
    const { manager } = setupManager(open)
    const pane = await manager.create({ agent: 'gemini', cols: 80, rows: 24, cwd: tree.path })
    expect([pane.project, pane.cwd]).toEqual([open, tree.path])
    const again = await manager.restart(pane.id)
    expect([again.project, again.cwd]).toEqual([open, tree.path])
  })
})

describe('pane project identity', () => {
  const options = { agent: 'gemini' as const, cols: 80, rows: 24 }

  it.each(['removed', 'retargeted'])('refuses a start when the project folder is %s after lookup', async (change) => {
    const open = makeRepo('workspace')
    const other = makeRepo('other')
    const folder = join(temp(), 'project')
    if (change === 'removed') renameSync(other, folder)
    else symlinkSync(other, folder, 'dir')
    const trees = join(temp(), 'worktrees')
    vi.stubEnv('REGATTA_WORKTREES_DIR', trees)
    const setup = vi.fn(() => 'echo ran > marker')
    const { manager } = setupManager(open, setup)
    const pane = await manager.create({ ...options, cwd: folder })
    const fromPane = (await manager.paneProject(pane.id))!
    expect(fromPane?.project).toBe(folder)
    const plus = { ...options, cwd: folder, fromPane }
    expect((await manager.create(plus)).cwd).toBe(folder)
    await waitFor(() => spawned.length === 2)

    renameSync(folder, folder + '-old')
    if (change === 'retargeted') symlinkSync(makeRepo('replacement'), folder, 'dir')
    const reason = change === 'removed' ? 'is not there' : 'can no longer confirm'
    await expect(manager.create({ ...plus, isolate: true })).rejects.toThrow(reason)
    await expect(manager.create(plus)).rejects.toThrow(reason)
    expect(manager.list()).toHaveLength(2)
    expect(spawned).toHaveLength(2)
    expect(existsSync(trees)).toBe(false)
    expect(setup).not.toHaveBeenCalled()
    // Picking the same row explicitly is an instruction to use it.
    if (change === 'retargeted') expect((await manager.create({ ...options, cwd: folder })).cwd).toBe(folder)
  }, 20_000)

  it('keeps the old pane and brief when a different repository takes its place', async () => {
    const original = makeRepo('original')
    const replacement = makeRepo('different')
    const { manager } = setupManager(makeRepo())
    const pane = await manager.create({ ...options, cwd: original })
    manager.notify(pane.id, { text: 'Not sent.', brief: 'original instructions' })
    const moved = join(temp(), 'moved')
    renameSync(original, moved)
    renameSync(replacement, original)

    await expect(manager.restart(pane.id)).rejects.toThrow(/repository/)
    expect(spawned).toHaveLength(1)
    expect(manager.get(pane.id)?.notice?.brief).toBe('original instructions')

    renameSync(original, replacement)
    renameSync(moved, original)
    expect((await manager.restart(pane.id)).cwd).toBe(original)
  })

  it.each<[string, (folder: string) => void]>([
    ['its agent made a repository of a folder inside one', (folder) => void git(['init', '-q'], folder)],
    ['its repository was begun again in the same folder', (folder) => {
      rmSync(join(folder, '..', '.git'), { recursive: true })
      git(['init', '-q'], join(folder, '..'))
    }],
    ['git packed the repository', (folder) => void git(['gc', '-q', '--prune=now'], folder)]
  ])('restarts a pane in its own folder after %s', async (_, change) => {
    const outer = makeRepo('outer')
    const folder = join(outer, 'app')
    mkdirSync(folder)
    const { manager } = setupManager(makeRepo())
    const pane = await manager.create({ ...options, cwd: folder })
    change(folder)
    expect((await manager.restart(pane.id)).cwd).toBe(folder)
  }, 20_000)

  it('remembers the repository it found at the restart, not the one before', async () => {
    const outer = makeRepo('outer')
    const folder = join(outer, 'app')
    mkdirSync(folder)
    const { manager } = setupManager(makeRepo())
    const pane = await manager.create({ ...options, cwd: folder })
    git(['init', '-q'], folder)
    const again = await manager.restart(pane.id)
    // The folder is made again around the same history.
    renameSync(folder, `${folder}-old`)
    mkdirSync(folder)
    renameSync(join(`${folder}-old`, '.git'), join(folder, '.git'))
    const third = await manager.restart(again.id)
    // And a second time the agent begins anew.
    rmSync(join(folder, '.git'), { recursive: true })
    git(['init', '-q'], folder)
    expect((await manager.restart(third.id)).cwd).toBe(folder)
  }, 20_000)

  it('restarts a pane in a worktree once git knows where its moved project is', async () => {
    const other = makeRepo('moves')
    vi.stubEnv('REGATTA_WORKTREES_DIR', join(temp(), 'worktrees'))
    const { manager } = setupManager(makeRepo())
    const pane = await manager.create({ ...options, cwd: other, isolate: true })
    await waitFor(() => spawned.length === 1)
    const moved = join(temp(), 'moved')
    renameSync(other, moved)
    await expect(manager.restart(pane.id)).rejects.toThrow('cannot confirm')
    git(['worktree', 'repair', pane.cwd], moved)
    const again = await manager.restart(pane.id)
    expect([again.cwd, again.project]).toEqual([pane.cwd, moved])
  }, 20_000)

  it('restarts a manually linked checkout under its moved project, not a replacement at the old path', async () => {
    const alpha = makeRepo('alpha project')
    const beta = makeRepo('beta project')
    const tree = join(temp('regatta-manual-tree-'), 'tree')
    git(['worktree', 'add', '-q', '-b', 'side', tree], alpha)
    const { manager } = setupManager(beta)
    const pane = await manager.create({ ...options, cwd: tree })
    expect(pane.project).toBe(alpha)

    const moved = join(temp('regatta-moved-project-'), 'Moved')
    renameSync(alpha, moved)
    git(['worktree', 'repair', pane.cwd], moved)
    const replacement = makeRepo('replacement project')
    renameSync(replacement, alpha)
    const again = await manager.restart(pane.id)

    expect(again.cwd).toBe(pane.cwd)
    expect(again.project).toBe(moved)
  }, 20_000)

  it('identifies the same background project when Git opens a second pane in its worktree', async () => {
    const other = makeRepo('background')
    vi.stubEnv('REGATTA_WORKTREES_DIR', join(temp(), 'worktrees'))
    const { manager } = setupManager(makeRepo())
    const first = await manager.create({ ...options, cwd: other, isolate: true })
    await waitFor(() => spawned.length === 1)
    const second = await manager.create({ ...options, cwd: first.cwd })
    expect(second.cwd).toBe(first.cwd)
    expect(second.project).toBe(other)
  }, 20_000)

  it('runs the exact link spelling setup in a pane of the project opened by that link', async () => {
    const target = makeRepo('linked open')
    const parent = temp('regatta-link-parent-')
    const link = join(parent, 'open-project')
    symlinkSync(target, link, 'dir')
    vi.stubEnv('REGATTA_WORKTREES_DIR', join(temp(), 'worktrees'))
    const { manager } = setupManager(link, (root) => (root === link ? 'echo link > marker' : 'echo wrong > marker'))

    const pane = await manager.create({ ...options, cwd: link, isolate: true })
    await waitFor(() => spawned.length === 1)

    expect(pane.project).toBe(link)
    expect(readFileSync(join(pane.cwd, 'marker'), 'utf8').trim()).toBe('link')
  }, 20_000)

  it('runs the exact open spelling in a pane inside a worktree of a project opened by a link', async () => {
    const target = makeRepo('linked worktree open')
    const parent = temp('regatta-link-parent-')
    const link = join(parent, 'open-project')
    symlinkSync(target, link, 'dir')
    vi.stubEnv('REGATTA_WORKTREES_DIR', join(temp(), 'worktrees'))
    const lane = await createWorktree(target, 'lane')
    const { manager } = setupManager(link, (root) => {
      if (root === link) return 'echo open > marker'
      if (root === lane.path) return ''
      return 'echo wrong > marker'
    })

    const pane = await manager.create({ ...options, cwd: lane.path, isolate: true })
    await waitFor(() => spawned.length === 1)

    expect(pane.project).toBe(link)
    expect(readFileSync(join(pane.cwd, 'marker'), 'utf8').trim()).toBe('open')
  }, 20_000)

  it('runs different exact setup commands in two projects side by side', async () => {
    const one = makeRepo('one project')
    const two = makeRepo('two project')
    vi.stubEnv('REGATTA_WORKTREES_DIR', join(temp(), 'worktrees'))
    const { manager } = setupManager(one, (root) => {
      if (root === one) return 'echo one > marker'
      if (root === two) return 'echo two > marker'
      return ''
    })

    const first = await manager.create({ ...options, cwd: one, isolate: true })
    const second = await manager.create({ ...options, cwd: two, isolate: true })
    await waitFor(() => spawned.length === 2)

    expect(readFileSync(join(first.cwd, 'marker'), 'utf8').trim()).toBe('one')
    expect(readFileSync(join(second.cwd, 'marker'), 'utf8').trim()).toBe('two')
  }, 20_000)

  it.each([true, false])('uses the linked checkout setup if present and the owning project otherwise (own command %s)', async (own) => {
    const other = makeRepo('background')
    vi.stubEnv('REGATTA_WORKTREES_DIR', join(temp(), 'worktrees'))
    const linked = await createWorktree(other, 'linked')
    const { manager } = setupManager(makeRepo(), (root) => {
      if (root === linked.path) return own ? 'echo linked > marker' : ''
      return root === other ? 'echo project > marker' : 'echo wrong > marker'
    })
    const pane = await manager.create({ ...options, cwd: linked.path, isolate: true })
    await waitFor(() => spawned.length === 1)
    expect(readFileSync(join(pane.cwd, 'marker'), 'utf8').trim()).toBe(own ? 'linked' : 'project')
    expect(pane.project).toBe(other)
  }, 20_000)

  it.each([true, false])('never runs the setup command of a sibling folder in a linked checkout (own folder in the main checkout %s)', async (there) => {
    const main = makeRepo('siblings')
    const [web, api] = [join(main, 'web'), join(main, 'api')]
    mkdirSync(web)
    if (there) mkdirSync(api)
    vi.stubEnv('REGATTA_WORKTREES_DIR', join(temp(), 'worktrees'))
    const copy = (await createWorktree(main, 'copy')).path
    mkdirSync(join(copy, 'api'))
    writeFileSync(join(copy, 'api', 'name.txt'), 'api')
    git(['add', '.'], copy)
    git(['-c', 'user.name=T', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'api'], copy)
    const { manager } = setupManager(web, (root) => (root === web ? 'echo web > marker' : root === api ? 'echo api > marker' : ''))
    const pane = await manager.create({ ...options, cwd: join(copy, 'api'), isolate: true })
    await waitFor(() => spawned.length === 1)
    expect(readFileSync(join(pane.cwd, 'name.txt'), 'utf8')).toBe('api')
    expect(pane.project).toBe(there ? api : join(copy, 'api'))
    expect(existsSync(join(pane.cwd, 'marker')) ? readFileSync(join(pane.cwd, 'marker'), 'utf8').trim() : null).toBe(there ? 'api' : null)
  }, 20_000)

  it('does not make a pane again when it is closed during the project identity check', async () => {
    const folder = temp('regatta-pane-plain-')
    const { manager } = setupManager(makeRepo())
    const oldIdentity = JSON.stringify(['/old', '1', '2'])
    const checked = JSON.stringify(['/new', '1', '2'])
    let calls = 0
    let release: (value: string) => void = () => undefined
    const gate = new Promise<string>((resolve) => {
      release = resolve
    })
    const deps = (manager as unknown as { deps: { repositoryIdentity?: (folder: string) => Promise<string | null> } }).deps
    deps.repositoryIdentity = async () => {
      calls += 1
      if (calls === 1) return oldIdentity
      if (calls === 2) return checked
      if (calls === 3) return gate
      return checked
    }
    const pane = await manager.create({ ...options, cwd: folder })
    expect(spawned).toHaveLength(1)
    rmSync(folder, { recursive: true, force: true })
    mkdirSync(folder)

    const restarting = manager.restart(pane.id)
    await waitFor(() => calls === 3)
    manager.remove(pane.id)
    release(checked)

    await expect(restarting).rejects.toThrow(`No session ${pane.id}`)
    expect(spawned).toHaveLength(1)
    expect(manager.get(pane.id)).toBeUndefined()
    expect(manager.list()).toEqual([])
  })
})
