import { copyFileSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { listSnapshots, restoreSnapshot, snapshotFolder } from './store'

vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>()
  return { ...fs, copyFileSync: vi.fn(fs.copyFileSync), renameSync: vi.fn(fs.renameSync) }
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

it('keeps the current edit and allows retry when Undo cannot copy a file', () => {
  const folder = mkdtempSync(join(tmpdir(), 'rg-video-restore-'))
  try {
    const index = join(folder, 'index.html')
    writeFileSync(index, 'first')
    snapshotFolder(folder, '1')
    writeFileSync(index, 'second')
    writeFileSync(join(folder, 'new.txt'), 'new')
    vi.mocked(copyFileSync).mockImplementationOnce(() => {
      throw new Error('ENOSPC')
    })
    expect(() => restoreSnapshot(folder, '1')).toThrow(/ENOSPC/)
    expect(readFileSync(index, 'utf8')).toBe('second')
    expect(readFileSync(join(folder, 'new.txt'), 'utf8')).toBe('new')
    expect(listSnapshots(folder)).toEqual(['1'])
    restoreSnapshot(folder, '1')
    expect(readFileSync(index, 'utf8')).toBe('first')
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
})

it('rolls back an interrupted swap after installing part of the snapshot', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'rg-video-swap-'))
  try {
    const index = join(folder, 'index.html')
    const plan = join(folder, 'PLAN.md')
    writeFileSync(index, 'first')
    writeFileSync(plan, 'first plan')
    snapshotFolder(folder, '1')
    writeFileSync(index, 'second')
    writeFileSync(plan, 'second plan')
    const fs = await vi.importActual<typeof import('node:fs')>('node:fs')
    vi.mocked(renameSync)
      .mockImplementationOnce(fs.renameSync)
      .mockImplementationOnce(fs.renameSync)
      .mockImplementationOnce(fs.renameSync)
      .mockImplementationOnce(() => { throw new Error('EIO') })
    expect(() => restoreSnapshot(folder, '1')).toThrow(/EIO/)
    expect(readFileSync(index, 'utf8')).toBe('second')
    expect(readFileSync(plan, 'utf8')).toBe('second plan')
    expect(listSnapshots(folder)).toEqual(['1'])
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
})

it('puts back the other files and names the folder when one file cannot go back', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'rg-video-back-'))
  try {
    const index = join(folder, 'index.html')
    const plan = join(folder, 'PLAN.md')
    writeFileSync(index, 'first')
    writeFileSync(plan, 'first plan')
    snapshotFolder(folder, '1')
    writeFileSync(index, 'second')
    writeFileSync(plan, 'second plan')
    const fs = await vi.importActual<typeof import('node:fs')>('node:fs')
    // Both files are moved away, the first new one fails, and so does the first move back.
    vi.mocked(renameSync)
      .mockImplementationOnce(fs.renameSync)
      .mockImplementationOnce(fs.renameSync)
      .mockImplementationOnce(() => { throw new Error('EIO') })
      .mockImplementationOnce(() => { throw new Error('EBUSY') })
    let message = ''
    try {
      restoreSnapshot(folder, '1')
    } catch (err) {
      message = (err as Error).message
    }
    const previous = message.slice(message.indexOf(folder))
    const [left, back] = existsSync(index) ? [plan, index] : [index, plan]
    expect(readFileSync(back, 'utf8')).toMatch(/^second/)
    expect(readFileSync(join(previous, basename(left)), 'utf8')).toMatch(/^second/)
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
})
