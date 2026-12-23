// A save that dies half way (full disk, crash) must leave the file that was there before.

import { chmodSync, lstatSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync } from 'node:fs'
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
