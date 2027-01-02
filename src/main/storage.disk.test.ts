// Storage and a disk that gives no answer: the scan ends all the same, and the folders there stay in use. The disk of the Mac is waited for.

import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest'

const disk = vi.hoisted(() => ({ looks: [] as string[], ends: [] as (() => void)[] }))
vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof import('node:fs/promises')>()
  const realpath = (path: string): Promise<string> => {
    if (/slow$/.test(path)) return new Promise((end) => setTimeout(() => end(real.realpath(path)), 2300))
    if (!path.startsWith('/Volumes/')) return real.realpath(path)
    disk.looks.push(path)
    return new Promise((_, end) => disk.ends.push(() => end(new Error('EIO'))))
  }
  return { ...real, realpath }
})
const { scanStorage } = await import('./storage')
const { DiskLooks } = await import('./disk-looks')

afterEach(() => {
  vi.useRealTimers()
  for (const end of disk.ends.splice(0)) end()
  disk.looks.length = 0
})

let dir = ''
let worktreesDir = ''
beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'regatta-storage-disk-')))
  worktreesDir = join(dir, 'worktrees')
  const git = (cwd: string, ...args: string[]): void => void execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@regatta.local', '-c', 'commit.gpgsign=false', ...args], { cwd })
  const repo = join(dir, 'repo')
  for (const folder of [repo, join(worktreesDir, 'shop')]) mkdirSync(folder, { recursive: true })
  git(repo, 'init', '-q', '-b', 'main')
  writeFileSync(join(repo, 'a'), 'a')
  git(repo, 'add', '.')
  git(repo, 'commit', '-qm', 'first')
  for (const lane of ['used', 'free']) git(repo, 'worktree', 'add', '-q', '-b', lane, join(worktreesDir, 'shop', lane))
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

/** The worktrees Storage offers while these folders are in use. */
const offered = async (...inUse: string[]): Promise<(string | undefined)[]> => {
  const at = (name: string): string => join(dir, name)
  const report = await scanStorage({ dataDir: at('data'), checkpointsDir: at('checkpoints'), accountsDir: at('accounts'), worktreesDir, inUse: () => inUse, inUseOriginal: () => [] })
  return report.leftovers.map(({ path }) => path.split('/').pop())
}

it('ends the scan when the folder of a pane is on a disk that gives no answer, and asks that disk once', async () => {
  expect(await offered('/Volumes/net/a', '/Volumes/net/b', join(worktreesDir, 'shop', 'used'))).toEqual(['free'])
  expect(disk.looks).toEqual(['/Volumes/net/a'])
}, 15_000)

it('waits for a slow folder on the disk of the Mac, also when it leads to a worktree through a link', async () => {
  symlinkSync(join(worktreesDir, 'shop', 'used'), join(dir, 'slow'))
  expect(await offered(join(dir, 'slow'))).toEqual(['free'])
}, 15_000)

it('keeps a worktree in use when the folder of a pane in it is gone, also when its name went through a link', async () => {
  symlinkSync(join(worktreesDir, 'shop'), join(dir, 'link'))
  expect(await offered(join(dir, 'link', 'used', 'gone', 'deeper'))).toEqual(['free'])
})

it('looks again once the disk has answered, and never waits for more than two', async () => {
  vi.useFakeTimers()
  const looks = new DiskLooks()
  const ends: (() => void)[] = []
  const hang = (): Promise<string> => new Promise((end) => ends.push(() => end('late')))
  const found = async (): Promise<string> => 'here'
  const first = looks.ask('/Volumes/net/a', hang)
  await vi.advanceTimersByTimeAsync(2000)
  expect(await first).toBe(null)
  expect(await looks.ask('/Volumes/net/b', found)).toBe(null)
  expect(await looks.ask('/Volumes/other/b', found)).toBe('here')
  const second = looks.ask('/Volumes/other/b', hang)
  await vi.advanceTimersByTimeAsync(2000)
  expect(await second).toBe(null)
  expect(await looks.ask('/work/shop', found)).toBe(null)
  for (const end of ends) end()
  await vi.advanceTimersByTimeAsync(0)
  expect(await looks.ask('/Volumes/net/b', found)).toBe('here')
  await expect(looks.ask('/work/shop', () => Promise.reject(new Error('EPERM')))).rejects.toThrow('EPERM')
})
