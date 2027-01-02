import { expect, it } from 'vitest'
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
