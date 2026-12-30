// Panes of custom agents: exact argv, and a pane stays usable as text when its setting is removed.

import { afterEach, expect, it, vi } from 'vitest'
import type { AgentKind, DetectedAgent } from '../shared/types'

const spawned: { file: string; args: string[] }[] = []

vi.mock('@lydell/node-pty', () => ({
  spawn: vi.fn((file: string, args: string[]) => {
    spawned.push({ file, args })
    return { pid: 4242, write: vi.fn(), resize: vi.fn(), kill: vi.fn(), onData: () => {}, onExit: () => {} }
  })
}))

const { SessionManager } = await import('./sessions')

function customAgent(): DetectedAgent {
  return {
    kind: 'custom:helper' as AgentKind,
    name: 'My Helper',
    short: 'my-helper',
    command: 'helper-cli',
    args: ['--flag', 'two words'],
    monogram: 'MH',
    color: '#2dd4bf',
    lightColor: '#0f766e',
    signals: 'output',
    installed: true,
    path: '/bin/helper-cli',
    version: null
  }
}

const managers: InstanceType<typeof SessionManager>[] = []
function setup(agents: () => DetectedAgent[]): InstanceType<typeof SessionManager> {
  const manager = new SessionManager({
    env: () => ({}),
    agents,
    hooks: {} as never,
    workspaceRoot: () => '/tmp',
    emit: () => {},
    quietAfterSec: () => 60,
    createWorktree: async () => {
      throw new Error('not used')
    }
  })
  managers.push(manager)
  return manager
}

afterEach(() => {
  for (const manager of managers.splice(0)) manager.disposeAll()
  spawned.length = 0
})

it('starts the custom command directly with every argument intact', async () => {
  await setup(() => [customAgent()]).create({ agent: 'custom:helper' as AgentKind, cols: 80, rows: 24 })
  expect(spawned).toEqual([{ file: '/bin/helper-cli', args: ['--flag', 'two words'] }])
})

it('uses the same clear message for a custom command that is not on PATH', async () => {
  const missing = { ...customAgent(), installed: false, path: null }
  await expect(setup(() => [missing]).create({ agent: 'custom:helper' as AgentKind, cols: 80, rows: 24 })).rejects.toThrow(
    'My Helper is not installed (could not find "helper-cli" on PATH)'
  )
})

it('refuses to restart a pane whose custom agent was removed, and keeps the pane as text', async () => {
  let agents = [customAgent()]
  const manager = setup(() => agents)
  const pane = await manager.create({ agent: 'custom:helper' as AgentKind, cols: 80, rows: 24 })
  agents = []
  await expect(manager.restart(pane.id)).rejects.toThrow('My Helper is not in Settings anymore. The pane stays open as text.')
  expect(manager.get(pane.id)).toBeDefined()
})
