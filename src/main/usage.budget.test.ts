import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import type { SessionInfo } from '../shared/types'
import { BudgetGuard } from './budgets'
import { readUsage } from './usage'

const disk = vi.hoisted(() => ({ unreadable: '', code: 'EIO', removeOnOpen: '' }))
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>()
  return {
    ...fs,
    createReadStream(path: string, options: BufferEncoding) {
      if (path === disk.removeOnOpen) fs.rmSync(path)
      if (path !== disk.unreadable) return fs.createReadStream(path, options)
      // The file exists and stat works, but the read fails before the token record.
      return Readable.from((async function* () {
        yield '{}\n'
        throw Object.assign(new Error('read failed'), { code: disk.code })
      })())
    }
  }
})

let home: string
afterEach(() => {
  disk.unreadable = ''
  disk.code = 'EIO'
  disk.removeOnOpen = ''
  rmSync(home, { recursive: true, force: true })
})

// ENOENT after the first line: the file went away while it was read, for example on a network volume.
it.each([['claude', 'EIO'], ['codex', 'EIO'], ['claude', 'ENOENT'], ['codex', 'ENOENT']] as const)('refuses a budgeted %s start on a read error (%s) and retries the same file', async (agent, code) => {
  disk.code = code
  home = mkdtempSync(join(tmpdir(), 'regatta-usage-budget-'))
  const now = new Date(2026, 5, 15, 12).getTime()
  const folder = join(home, '.codex', 'sessions', '2026', '06', '15')
  mkdirSync(folder, { recursive: true })
  const path = agent === 'claude' ? join(home, 'session.jsonl') : join(folder, 'rollout-test.jsonl')
  const usage = { input_tokens: 1100 }
  const line = agent === 'claude' ? { message: { usage } } : { info: { total_token_usage: usage } }
  writeFileSync(path, JSON.stringify({ ...line, timestamp: now }) + '\n')
  disk.unreadable = path
  const guard = new BudgetGuard({
    dataDir: home, now: () => now, agentName: (kind) => kind, emit: () => {},
    usage: () => readUsage({
      home: () => home, now: () => now,
      sessions: () => agent === 'claude' ? [{ agent, transcriptPath: path } as SessionInfo] : []
    })
  })
  guard.set(agent, 1000)
  await guard.states()
  const run = vi.fn(() => ({
    done: Promise.resolve({ exitCode: 0, durationMs: 1, tokens: null, stopped: false }),
    stop: () => {}
  }))
  const start = (kind: 'claude' | 'codex' = agent) => guard.wrap(run)({
    agent: kind, command: 'echo', baseArgs: [], prompt: 'test', cwd: home, env: {}, allowCommands: false,
    onActivity: () => {}, onTokens: () => {}
  }).done
  const result = await start()
  expect(run).not.toHaveBeenCalled()
  expect(result.refused).toMatch(/could not read/i)
  expect(result.refused).toContain(dirname(path))
  const other = agent === 'claude' ? 'codex' : 'claude'
  guard.set(other, 1000)
  expect((await start(other)).stopped).toBe(false)
  disk.unreadable = ''
  expect((await start()).refused).toContain('1100 of 1000')
  expect(run).toHaveBeenCalledTimes(1)
})

it('distinguishes missing history from inaccessible transcripts and saved Codex folders', async () => {
  home = mkdtempSync(join(tmpdir(), 'regatta-usage-budget-'))
  const folder = join(home, 'history')
  const scan = () => readUsage({
    home: () => home,
    sessions: () => [{ agent: 'claude', transcriptPath: join(folder, 'session.jsonl') } as SessionInfo],
    codexHomes: () => [folder]
  })
  expect((await scan()).incomplete).toBeUndefined()
  // A file in place of the parent folder makes stat and readdir fail even when run as root.
  writeFileSync(folder, '')
  const broken = await scan()
  expect(broken.incomplete).toEqual(['claude', 'codex'])
  expect(broken.unreadable).toEqual({ claude: folder, codex: join(folder, 'sessions') })
})

it.each(['claude', 'codex'] as const)('does not count a %s transcript deleted just before it is opened as unreadable', async (agent) => {
  home = mkdtempSync(join(tmpdir(), 'regatta-usage-budget-'))
  const now = new Date(2026, 5, 15, 12).getTime()
  const folder = join(home, '.codex', 'sessions', '2026', '06', '15')
  mkdirSync(folder, { recursive: true })
  const path = agent === 'claude' ? join(home, 'session.jsonl') : join(folder, 'rollout-test.jsonl')
  writeFileSync(path, '{}\n')
  // Listing and stat still see the file. It is gone when the read opens it.
  disk.removeOnOpen = path
  const summary = await readUsage({
    home: () => home, now: () => now,
    sessions: () => agent === 'claude' ? [{ agent, transcriptPath: path } as SessionInfo] : []
  })
  expect(existsSync(path)).toBe(false)
  expect(summary.incomplete).toBeUndefined()
})
