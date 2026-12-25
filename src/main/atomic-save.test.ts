// A save that dies half way (full disk, crash) must leave the file that was there before.

import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Conversation, Teammate } from '../shared/chat'

const disk = vi.hoisted(() => ({ full: false }))

// What a full disk does: the file is opened (and emptied) first, some of the text goes in, then the write fails.
vi.mock('node:fs', async (original) => {
  const real = await original<typeof import('node:fs')>()
  const writeFileSync: typeof real.writeFileSync = (file, data, options) => {
    if (!disk.full) return real.writeFileSync(file, data, options)
    real.writeFileSync(file, String(data).slice(0, 10))
    throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' })
  }
  return { ...real, writeFileSync, default: { ...real, writeFileSync } }
})

const { loadConversations, loadTeammates, saveConversation, saveTeammates } = await import('./chat/store')
const { SettingsStore } = await import('./settings')
const { FlowEngine } = await import('./flows/engine')
const { SpotFixEngine } = await import('./spotfix')

let dir = ''
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'rg-atomic-'))
})
afterEach(() => {
  disk.full = false
  rmSync(dir, { recursive: true, force: true })
})

const chat = (title: string): Conversation => ({
  id: 'c1',
  title,
  agent: 'claude',
  model: '',
  cwd: '/work',
  access: 'read',
  cliSessionId: null,
  teammateId: null,
  messages: [{ id: 'm1', role: 'user', text: 'keep me', at: 1 }],
  status: 'idle',
  pending: null,
  tokens: null,
  createdAt: 1,
  updatedAt: 2,
  error: null
})

describe('a save on a full disk', () => {
  it('keeps the chat that was saved before, and leaves nothing else in the folder', () => {
    saveConversation(dir, chat('First'))
    disk.full = true
    saveConversation(dir, chat('Second'))
    disk.full = false
    expect(loadConversations(dir).map((c) => c.title)).toEqual(['First'])
    expect(readdirSync(join(dir, 'chats'))).toEqual(['c1.json'])
  })

  it('keeps the crew', () => {
    const mate = { id: 't1', name: 'Reviewer', role: '', instructions: '', agent: 'claude', memory: '', createdAt: 1 } as Teammate
    saveTeammates(dir, [mate])
    disk.full = true
    saveTeammates(dir, [mate, { ...mate, id: 't2' }])
    disk.full = false
    expect(loadTeammates(dir).map((t) => t.id)).toEqual(['t1'])
  })

  it('keeps the settings and the recent projects', () => {
    new SettingsStore(dir).setWorkspace(dir)
    disk.full = true
    expect(() => new SettingsStore(dir).setPrefs({ quietAfterSec: 20 })).toThrow(/ENOSPC/)
    disk.full = false
    expect(new SettingsStore(dir).workspace('/nowhere').root).toBe(dir)
  })

  it('keeps the saved flows on disk and in memory when an update or removal fails', () => {
    const deps = {
      dataDir: dir, root: () => dir, env: () => ({}), agents: () => [],
      run: vi.fn(), emitFlows: vi.fn(), emitRun: vi.fn()
    }
    const engine = new FlowEngine(deps)
    const flow = engine.save({
      id: '', name: 'First', brief: '', trigger: 'manual', isolate: false, steps: [], createdAt: 0, updatedAt: 0
    })
    const before = readFileSync(join(dir, 'flows.json'), 'utf8')
    deps.emitFlows.mockClear()
    disk.full = true
    expect(() => engine.save({ ...flow, name: 'Second' })).toThrow(/ENOSPC/)
    expect(() => engine.remove(flow.id)).toThrow(/ENOSPC/)
    disk.full = false
    expect(readFileSync(join(dir, 'flows.json'), 'utf8')).toBe(before)
    expect(engine.list()).toEqual([flow])
    expect(new FlowEngine(deps).list()).toEqual([flow])
    expect(deps.emitFlows).not.toHaveBeenCalled()
    expect(readdirSync(dir)).toEqual(['flows.json'])
    engine.remove(flow.id)
    expect(new FlowEngine(deps).list()).toEqual([])
  })

  it('keeps the Spot Fix index and its referenced screenshot when a removal fails', () => {
    const deps = {
      dataDir: dir, root: () => dir, env: () => ({}), agents: () => [], run: vi.fn(),
      checkpoints: { start: vi.fn(), end: vi.fn(), list: vi.fn(), rollback: vi.fn() },
      detectChecks: () => [], runChecks: vi.fn(), emit: vi.fn()
    }
    const id = '00000000-0000-4000-8000-000000000001'
    const folder = join(dir, 'spotfix', id)
    const index = join(dir, 'spotfix', 'index.json')
    const screenshot = join(folder, 'before.png')
    mkdirSync(folder, { recursive: true })
    writeFileSync(screenshot, 'fixture')
    writeFileSync(index, JSON.stringify([{
      id, cwd: dir, agent: 'fake', pick: { url: 'http://localhost' },
      status: 'review', hasBefore: true, createdAt: 1, updatedAt: 1
    }]))
    const engine = new SpotFixEngine(deps)
    expect(engine.list().map((fix) => fix.id)).toEqual([id])
    const before = readFileSync(index, 'utf8')
    disk.full = true
    expect(() => engine.remove(id)).toThrow(/ENOSPC/)
    disk.full = false
    expect(readFileSync(index, 'utf8')).toBe(before)
    expect(readFileSync(screenshot, 'utf8')).toBe('fixture')
    expect(engine.list().map((fix) => fix.id)).toEqual([id])
    expect(readdirSync(join(dir, 'spotfix')).sort()).toEqual([id, 'index.json'])
    engine.remove(id)
    expect(new SpotFixEngine(deps).list()).toEqual([])
    expect(readdirSync(join(dir, 'spotfix'))).toEqual(['index.json'])
  })
})

describe('a normal save', () => {
  it('keeps the permissions of the file', () => {
    saveConversation(dir, chat('First'))
    const file = join(dir, 'chats', 'c1.json')
    for (const mode of [0o600, 0o664]) {
      chmodSync(file, mode)
      saveConversation(dir, chat('Second'))
      expect(statSync(file).mode & 0o777).toBe(mode)
    }
  })

  it('writes to the file behind a link and leaves the link in place', () => {
    saveConversation(dir, chat('First'))
    const file = join(dir, 'chats', 'c1.json')
    const elsewhere = join(dir, 'elsewhere.json')
    renameSync(file, elsewhere)
    symlinkSync(elsewhere, file)
    saveConversation(dir, chat('Second'))
    expect(lstatSync(file).isSymbolicLink()).toBe(true)
    expect(JSON.parse(readFileSync(elsewhere, 'utf8')).title).toBe('Second')
    // Also when the file behind the link is gone.
    rmSync(elsewhere)
    saveConversation(dir, chat('Third'))
    expect(lstatSync(file).isSymbolicLink()).toBe(true)
    expect(JSON.parse(readFileSync(elsewhere, 'utf8')).title).toBe('Third')
  })
})

it('keeps the active project and preferences when saving settings fails', () => {
  const settings = new SettingsStore(dir)
  settings.setWorkspace(dir)
  const next = join(dir, 'next')
  mkdirSync(next)
  disk.full = true
  expect(() => settings.setWorkspace(next)).toThrow(/ENOSPC/)
  expect(() => settings.setPrefs({ quietAfterSec: 20 })).toThrow(/ENOSPC/)
  disk.full = false
  expect(settings.workspace('/fallback')).toEqual(new SettingsStore(dir).workspace('/fallback'))
  settings.setPrefs({ notifications: false })
  expect(new SettingsStore(dir).prefs().quietAfterSec).toBe(8)
})

it('does not carry a failed skill deletion into the next successful save', async () => {
  const { SkillStore } = await import('./skills')
  const deps = { dataDir: dir, home: dir, emit: vi.fn() }
  const store = new SkillStore(deps)
  const first = store.save({ name: 'Release', description: '', instructions: 'Run checks' })[0]!
  disk.full = true
  expect(() => store.remove(first.id)).toThrow(/ENOSPC/)
  disk.full = false
  store.save({ name: 'Review', description: '', instructions: 'Read changes' })
  expect(new SkillStore(deps).list().map((s) => s.name)).toEqual(['Release', 'Review'])
  expect(readdirSync(dir)).toEqual(['skills.json'])
})

it('reports an unsaved board note and keeps the previous board', async () => {
  const { BoardStore } = await import('./board')
  const deps = { dataDir: dir, emit: vi.fn() }
  const board = new BoardStore(deps)
  const before = board.sendBack('card', 'Keep this note')
  deps.emit.mockClear()
  disk.full = true
  expect(() => board.sendBack('card', 'Replacement')).toThrow(/ENOSPC/)
  expect(board.list()).toEqual(before)
  expect(deps.emit).not.toHaveBeenCalled()
  expect(new BoardStore(deps).list()).toEqual(before)
})

it('keeps saved MCP servers when the Claude config cannot be regenerated at startup', async () => {
  const { AgentToolStore } = await import('./agent-tools')
  const deps = { dataDir: dir, env: () => ({}), root: () => dir, version: 'test', emit: vi.fn() }
  const draft = { name: 'first', command: process.execPath, args: [], env: {}, agents: [] }
  new AgentToolStore(deps).save(draft)
  disk.full = true
  const reopened = new AgentToolStore(deps)
  disk.full = false
  reopened.save({ ...draft, name: 'second' })
  expect(new AgentToolStore(deps).list().map((s) => s.name)).toEqual(['first', 'second'])
})
