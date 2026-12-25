// A save that fails half way puts the old bytes back when it can, and keeps the copy when it cannot.

import { promises as fs, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const disk = vi.hoisted(() => ({ target: '', writes: 0, fail: false, failRestore: false }))

vi.mock('node:fs', async (original) => {
  const real = await original<typeof import('node:fs')>()
  const writeFileSync: typeof real.writeFileSync = (file, data, options) => {
    const isTarget = String(file) === disk.target
    if (isTarget) disk.writes += 1
    if (disk.fail && isTarget && (disk.failRestore || disk.writes === 1)) {
      real.writeFileSync(file, String(data).slice(0, 10))
      throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' })
    }
    return real.writeFileSync(file, data, options)
  }
  return { ...real, writeFileSync, default: { ...real, writeFileSync } }
})

const { writeFile } = await import('./files')

let dir = ''
let target = ''

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'rg-files-failed-save-'))
  target = join(dir, 'notes.txt')
  writeFileSync(target, 'the old text')
  disk.target = realpathSync(target)
})

afterEach(() => {
  disk.target = ''
  disk.writes = 0
  disk.fail = false
  disk.failRestore = false
  rmSync(dir, { recursive: true, force: true })
})

describe('a failed save in place', () => {
  it('puts the old bytes back and removes the copy when that works', async () => {
    disk.fail = true
    await expect(writeFile(dir, 'notes.txt', 'the new text is here', dir)).rejects.toThrow(/ENOSPC/)
    expect(readFileSync(target, 'utf8')).toBe('the old text')
    expect(readdirSync(dir)).toEqual(['notes.txt'])
  })

  it('keeps the copy and names it when the old bytes cannot go back', async () => {
    disk.fail = true
    disk.failRestore = true
    await expect(writeFile(dir, 'notes.txt', 'the new text is here', dir)).rejects.toThrow(/\.tmp-/)
    const names = readdirSync(dir)
    const copy = names.find((name) => name.includes('.tmp-'))
    expect(copy).toBeTruthy()
    expect(readFileSync(join(dir, copy ?? ''), 'utf8')).toBe('the new text is here')
  })
})

it('keeps an agent edit made while the editor checks write access', async () => {
  const access = fs.access
  const check = vi.spyOn(fs, 'access').mockImplementationOnce(async (path, mode) => {
    await access(path, mode)
    writeFileSync(target, 'agent changes')
  })
  try {
    expect(await writeFile(dir, 'notes.txt', 'editor changes', dir, 'the old text')).toBe('changed')
    expect(readFileSync(target, 'utf8')).toBe('agent changes')
  } finally {
    check.mockRestore()
  }
})
