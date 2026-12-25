import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { listSnapshots, snapshotFolder } from './store'

vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>()
  return { ...fs, copyFileSync: vi.fn(fs.copyFileSync) }
})

it('does not offer a failed snapshot for Undo after reopening the video', () => {
  const folder = mkdtempSync(join(tmpdir(), 'rg-video-undo-'))
  try {
    const index = join(folder, 'index.html')
    writeFileSync(index, 'first')
    snapshotFolder(folder, '1')
    writeFileSync(index, 'second')
    vi.mocked(copyFileSync).mockImplementationOnce(() => {
      throw new Error('ENOSPC')
    })
    expect(() => snapshotFolder(folder, '2')).toThrow(/ENOSPC/)
    expect(listSnapshots(folder)).toEqual(['1'])
    expect(readFileSync(index, 'utf8')).toBe('second')
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
})
