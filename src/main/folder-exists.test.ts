import { expect, it, vi } from 'vitest'
import { createFolderExistsChecker, folderAnswer, type FolderStat } from './folder-exists'

const statLike = (isDirectory: boolean) => ({ isDirectory: () => isDirectory })

it('answers false only for a missing path, a missing parent or something that is not a folder', async () => {
  await expect(folderAnswer(() => Promise.resolve(statLike(false)), (value) => value.isDirectory())).resolves.toBe(false)
  for (const code of ['ENOENT', 'ENOTDIR']) {
    const err = Object.assign(new Error(code), { code })
    await expect(folderAnswer(() => Promise.reject(err), () => true)).resolves.toBe(false)
  }
  for (const code of ['EACCES', 'EPERM', 'EIO']) {
    const err = Object.assign(new Error(code), { code })
    await expect(folderAnswer(() => Promise.reject(err), () => true)).resolves.toBe(true)
  }
  await expect(folderAnswer(() => Promise.resolve(statLike(true)), (value) => value.isDirectory())).resolves.toBe(true)
})

it('shares a waiting path and starts at most two checks', async () => {
  const started: string[] = []
  const gates = new Map<string, (value: { isDirectory: () => boolean }) => void>()
  const stat: FolderStat = (path) => {
    started.push(path)
    return new Promise((resolve) => gates.set(path, resolve))
  }
  const checker = createFolderExistsChecker(stat, 2)

  const one = checker.check('/one')
  const again = checker.check('/one')
  const two = checker.check('/two')
  const three = checker.check('/three')
  expect(started).toEqual(['/one', '/two'])
  expect(one).toBe(again)

  gates.get('/one')!({ isDirectory: () => true })
  await expect(one).resolves.toBe(true)
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(started).toEqual(['/one', '/two', '/three'])
  gates.get('/two')!({ isDirectory: () => true })
  gates.get('/three')!({ isDirectory: () => false })
  await expect(two).resolves.toBe(true)
  await expect(three).resolves.toBe(false)
})

it('counts a check over 3 seconds as unknown for that caller without freeing its running place', async () => {
  vi.useFakeTimers()
  try {
    const started: string[] = []
    const gates = new Map<string, (value: { isDirectory: () => boolean }) => void>()
    const stat: FolderStat = (path) => {
      started.push(path)
      return new Promise((resolve) => gates.set(path, resolve))
    }
    const checker = createFolderExistsChecker(stat, 2)
    let first: boolean | undefined
    let second: boolean | undefined
    void checker.check('/one').then((answer) => {
      first = answer
    })
    void checker.check('/two').then((answer) => {
      second = answer
    })
    await vi.advanceTimersByTimeAsync(2999)
    expect(first).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    expect(first).toBe(true)
    await vi.advanceTimersByTimeAsync(3000)
    expect(second).toBe(true)

    void checker.check('/three')
    await vi.advanceTimersByTimeAsync(6100)
    expect(started).toEqual(['/one', '/two'])

    // Let everything finish so the shared limiter is empty for the next test.
    gates.get('/one')!({ isDirectory: () => true })
    gates.get('/two')!({ isDirectory: () => true })
    await vi.advanceTimersByTimeAsync(0)
    gates.get('/three')?.({ isDirectory: () => true })
    await vi.advanceTimersByTimeAsync(0)
  } finally {
    vi.useRealTimers()
  }
})


it('drops a queued check after its waiting caller times out', async () => {
  vi.useFakeTimers()
  try {
    const started: string[] = []
    const gates = new Map<string, (value: { isDirectory: () => boolean }) => void>()
    const stat: FolderStat = (path) => {
      started.push(path)
      return new Promise((resolve) => gates.set(path, resolve))
    }
    const checker = createFolderExistsChecker(stat, 2)
    void checker.check('/one')
    void checker.check('/two')
    let stale: boolean | undefined
    void checker.check('/three').then((answer) => {
      stale = answer
    })
    await vi.advanceTimersByTimeAsync(3000)
    expect(stale).toBe(true)

    gates.get('/one')!({ isDirectory: () => true })
    await vi.advanceTimersByTimeAsync(0)
    expect(started).toEqual(['/one', '/two'])

    void checker.check('/three')
    await vi.advanceTimersByTimeAsync(0)
    expect(started).toEqual(['/one', '/two', '/three'])

    gates.get('/two')!({ isDirectory: () => true })
    gates.get('/three')!({ isDirectory: () => true })
    await vi.advanceTimersByTimeAsync(0)
  } finally {
    vi.useRealTimers()
  }
})
