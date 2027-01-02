// Tests for the command line a pane starts an agent with: extra arguments (agent tools) come last,
// after the hook settings and the Codex notify arguments.

import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWorktree } from './git'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DetectedAgent } from '../shared/types'

const spawned: { file: string; args: string[]; env?: Record<string, string> }[] = []

vi.mock('@lydell/node-pty', () => ({
  spawn: vi.fn((file: string, args: string[], opts?: { env?: Record<string, string> }) => {
    spawned.push({ file, args, env: opts?.env })
    return { pid: 4242, write: vi.fn(), resize: vi.fn(), kill: vi.fn(), onData: () => {}, onExit: () => {} }
  })
}))

const { SessionManager } = await import('./sessions')

function agent(kind: DetectedAgent['kind'], signals: DetectedAgent['signals']): DetectedAgent {
  return {
    kind,
    name: kind,
    short: kind,
    command: kind,
    args: ['--base'],
    monogram: kind.slice(0, 2).toUpperCase(),
    color: '#000000',
    signals,
    installed: true,
    path: `/bin/${kind}`,
    version: kind === 'copilot' ? 'GitHub Copilot CLI 1.0.129.' : null
  }
}

const managers: InstanceType<typeof SessionManager>[] = []

function setup(a: DetectedAgent, extraArgs?: (kind: DetectedAgent['kind']) => string[]) {
  const manager = new SessionManager({
    env: () => ({}),
    agents: () => [a],
    hooks: { claudeSettings: () => '{"hooks":{}}', codexArgs: () => ['-c', 'notify=["x"]'] } as never,
    workspaceRoot: () => '/tmp',
    emit: () => {},
    quietAfterSec: () => 60,
    createWorktree: async () => {
      throw new Error('not used')
    },
    ...(extraArgs ? { extraArgs } : {})
  })
  managers.push(manager)
  return manager
}

afterEach(() => {
  for (const m of managers.splice(0)) m.disposeAll()
  spawned.length = 0
})

describe('extra arguments for a pane', () => {
  it('puts them after --settings for Claude Code', async () => {
    const extra = vi.fn(() => ['--mcp-config', '/data/claude.json'])
    await setup(agent('claude', 'hooks'), extra).create({ agent: 'claude', cols: 80, rows: 24 })
    expect(extra).toHaveBeenCalledWith('claude')
    expect(spawned[0]!.args).toEqual(['--base', '--settings', '{"hooks":{}}', '--mcp-config', '/data/claude.json'])
  })

  it('puts them after the notify arguments for Codex', async () => {
    await setup(agent('codex', 'notify'), () => ['-c', 'mcp_servers.x.command="x"']).create({ agent: 'codex', cols: 80, rows: 24 })
    expect(spawned[0]!.args).toEqual(['--base', '-c', 'notify=["x"]', '-c', 'mcp_servers.x.command="x"'])
  })

  it('adds nothing without the dependency', async () => {
    await setup(agent('claude', 'hooks')).create({ agent: 'claude', cols: 80, rows: 24 })
    expect(spawned[0]!.args).toEqual(['--base', '--settings', '{"hooks":{}}'])
  })

  it('starts Copilot with its temporary hook plugin and localhost hooks enabled only in that pane', async () => {
    const cleanup = vi.fn()
    const copilotPlugin = vi.fn(() => ({ dir: '/tmp/regatta-copilot-test-plugin', cleanup }))
    const manager = new SessionManager({
      env: () => ({}),
      agents: () => [agent('copilot', 'hooks')],
      hooks: { copilotPlugin } as never,
      workspaceRoot: () => '/tmp',
      emit: () => {},
      quietAfterSec: () => 60,
      createWorktree: async () => {
        throw new Error('not used')
      },
      extraArgs: () => ['--additional-mcp-config', '{}']
    })
    managers.push(manager)
    await manager.create({ agent: 'copilot', cols: 80, rows: 24 })
    expect(copilotPlugin).toHaveBeenCalledOnce()
    expect(spawned[0]!.args).toEqual(['--base', '--plugin-dir', '/tmp/regatta-copilot-test-plugin', '--additional-mcp-config', '{}'])
    expect(spawned[0]!.env).toMatchObject({ COPILOT_HOOK_ALLOW_LOCALHOST: '1' })
    manager.disposeAll()
    expect(cleanup).toHaveBeenCalledOnce()
  })

  it.each([
    [null, 'not GitHub Copilot CLI'],
    ['copilot version: v1.34.0', 'not GitHub Copilot CLI'],
    ['GitHub Copilot CLI 0.0.420', 'too old']
  ])('says in the pane when copilot cannot be used (%s)', async (version, problem) => {
    const events: unknown[] = []
    const copilotPlugin = vi.fn(() => ({ dir: '/tmp/regatta-copilot-test-plugin', cleanup: () => {} }))
    const found = agent('copilot', 'hooks')
    found.version = version
    const manager = new SessionManager({
      env: () => ({}),
      agents: () => [found],
      hooks: { copilotPlugin } as never,
      workspaceRoot: () => '/tmp',
      emit: (_channel, payload) => events.push(payload),
      quietAfterSec: () => 60,
      createWorktree: async () => {
        throw new Error('not used')
      }
    })
    managers.push(manager)
    const info = await manager.create({ agent: 'copilot', cols: 80, rows: 24 })
    expect(spawned).toHaveLength(0)
    expect(copilotPlugin).not.toHaveBeenCalled()
    expect(manager.get(info.id)?.status.state).toBe('failed')
    expect(JSON.stringify(events)).toContain(problem)
  })
})

it('does not restore a pane that failed to start when the window reloads', async () => {
  const { spawn } = await import('@lydell/node-pty')
  vi.mocked(spawn).mockImplementationOnce(() => {
    throw new Error('Failed to spawn terminal')
  })
  const manager = setup(agent('claude', 'hooks'))
  await expect(manager.create({ agent: 'claude', cols: 80, rows: 24 })).rejects.toThrow(/Failed to spawn/)
  expect(manager.list()).toEqual([])
})

it('does not launch an isolated pane when the app quits during checkout', async () => {
  const manager = new SessionManager({
    env: () => ({}),
    agents: () => [agent('codex', 'output')],
    hooks: {} as never,
    workspaceRoot: () => '/tmp',
    emit: () => {},
    quietAfterSec: () => 60,
    createWorktree: async () => ({ path: '/tmp/work', cwd: '/tmp/work', branch: 'work' })
  })
  managers.push(manager)
  const opening = manager.create({ agent: 'codex', cols: 80, rows: 24, isolate: true })
  manager.disposeAll()
  await expect(opening).rejects.toThrow(/quitting/)
  expect(spawned).toHaveLength(0)
  expect(manager.list()).toEqual([])
})

it('keeps an isolated crew in the original project if the workspace switches during checkout', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rg-crew-'))
  vi.stubEnv('REGATTA_WORKTREES_DIR', join(dir, 'worktrees'))
  try {
    const repo = (name: string): string => {
      const cwd = join(dir, name)
      execFileSync('git', ['init', '-q', cwd])
      writeFileSync(join(cwd, 'project'), name)
      execFileSync('git', ['add', 'project'], { cwd })
      execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'init'], { cwd })
      return cwd
    }
    let active = repo('first')
    const other = repo('second')
    const manager = new SessionManager({
      env: () => ({}),
      agents: () => [agent('codex', 'output')],
      hooks: {} as never,
      workspaceRoot: () => active,
      emit: () => {},
      quietAfterSec: () => 60,
      createWorktree: (name, root = active) => createWorktree(root, name)
    })
    managers.push(manager)
    const crew = manager.launchSet({ agents: [{ kind: 'codex', count: 2 }], isolate: true, cols: 80, rows: 24 })
    active = other
    expect((await crew).map((pane) => readFileSync(join(pane.cwd, 'project'), 'utf8'))).toEqual(['first', 'first'])
  } finally {
    vi.unstubAllEnvs()
    rmSync(dir, { recursive: true, force: true })
  }
}, 30000)
