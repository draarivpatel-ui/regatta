// Custom command line agents in Settings: stored as data, found on PATH, never run for detection.

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { detectAgents } from './agents'
import { SettingsStore } from './settings'

const made: string[] = []
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'regatta-custom-agents-'))
  made.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true })
})

type CustomAgent = { id: string; name: string; command: string; args: string[] }
type CustomSettings = SettingsStore & {
  customAgents(): CustomAgent[]
  saveCustomAgent(draft: { id?: string; name: string; command: string; args: string[] }): CustomAgent[]
  removeCustomAgent(id: string): CustomAgent[]
}

it('keeps a custom agent as a name, a command and a list of arguments', () => {
  const dir = temp()
  const settings = new SettingsStore(dir) as CustomSettings
  const saved = settings.saveCustomAgent({ name: 'My Helper', command: 'helper-cli', args: ['--flag', 'two words'] })
  expect(saved).toHaveLength(1)
  expect(saved[0]).toMatchObject({ name: 'My Helper', command: 'helper-cli', args: ['--flag', 'two words'] })
  expect(saved[0]!.id).toMatch(/^custom:/)

  const openedAgain = new SettingsStore(dir) as CustomSettings
  expect(openedAgain.customAgents()).toEqual(saved)

  const edited = openedAgain.saveCustomAgent({ id: saved[0]!.id, name: 'My Helper 2', command: 'helper-next', args: ['one arg'] })
  expect(edited[0]).toMatchObject({ id: saved[0]!.id, name: 'My Helper 2', command: 'helper-next', args: ['one arg'] })
  expect(openedAgain.removeCustomAgent(saved[0]!.id)).toEqual([])
  expect(new SettingsStore(dir).workspace(dir).root).toBe(dir)
})

it('finds a custom command on PATH without executing it for a version', async () => {
  const dir = temp()
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'helper-cli'), '#!/bin/sh\necho ran >> "$HELPER_MARK"\n', { mode: 0o755 })
  const mark = join(dir, 'ran')
  const customAgents = [{ id: 'custom:helper', name: 'My Helper', command: 'helper-cli', args: ['--flag', 'two words'] }]
  const agents = await detectAgents(
    { PATH: bin, HELPER_MARK: mark },
    { includeFake: false, appPath: dir, customAgents } as never
  )
  const custom = agents.find((agent) => agent.kind === 'custom:helper')
  expect(custom).toMatchObject({ name: 'My Helper', command: 'helper-cli', args: ['--flag', 'two words'], installed: true, version: null, signals: 'output' })
  expect(custom?.path).toBe(join(bin, 'helper-cli'))
  expect(existsSync(mark)).toBe(false)
})

it('marks a missing custom command as not installed with no version lookup', async () => {
  const dir = temp()
  const customAgents = [{ id: 'custom:missing', name: 'Missing Helper', command: 'no-such-regatta-helper', args: [] }]
  const agents = await detectAgents({ PATH: join(dir, 'bin') }, { includeFake: false, appPath: dir, customAgents } as never)
  expect(agents.find((agent) => agent.kind === 'custom:missing')).toMatchObject({ installed: false, path: null, version: null })
})
