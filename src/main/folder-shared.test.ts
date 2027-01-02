// Folder identities and folder state use the same file workers, so they share one small pool.

import { realpath } from 'node:fs/promises'
import { expect, it, vi } from 'vitest'
import { createFolderExistsChecker, type FolderStat } from './folder-exists'
import { folderIdentity } from './paths'

vi.mock('node:fs/promises', { spy: true })

function deferred<T>(answer: T): { promise: Promise<T>; open: () => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, open: () => resolve(answer) }
}

it('puts folder identities and folder state behind one shared limit of two', async () => {
  const realGates = new Map<string, { promise: Promise<string>; open: () => void }>()
  vi.mocked(realpath).mockImplementation((path) => {
    const gate = deferred(String(path))
    realGates.set(String(path), gate)
    return gate.promise
  })
  const statGates = new Map<string, { promise: Promise<{ isDirectory: () => boolean }>; open: () => void }>()
  const started: string[] = []
  const stat: FolderStat = (path) => {
    started.push(path)
    const gate = deferred({ isDirectory: () => true })
    statGates.set(path, gate)
    return gate.promise
  }

  const first = folderIdentity('/dead-one')
  const second = folderIdentity('/dead-two')
  const healthy = createFolderExistsChecker(stat).checkState('/healthy')
  await new Promise((resolve) => setImmediate(resolve))
  expect([...realGates.keys()].sort()).toEqual(['/dead-one', '/dead-two'])
  expect(started).toEqual([])

  realGates.get('/dead-one')!.open()
  await vi.waitFor(() => expect(started).toEqual(['/healthy']))
  statGates.get('/healthy')!.open()
  await expect(healthy).resolves.toBe('folder')

  realGates.get('/dead-two')!.open()
  await Promise.allSettled([first, second])
  vi.mocked(realpath).mockReset()
})
