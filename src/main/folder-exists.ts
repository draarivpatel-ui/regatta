// Bounded folder checks for the New pane menu: a disk that never answers cannot take every worker thread.

import { stat } from 'node:fs/promises'

export type FolderStat = (path: string) => Promise<{ isDirectory: () => boolean }>

const defaultStat: FolderStat = (path) => stat(path)

/** The answer for one stat call. Only a missing path, a missing parent or a non-folder is "not there". */
export function folderAnswer<T>(run: () => Promise<T>, isFolder: (value: T) => boolean): Promise<boolean> {
  return run().then(
    (value) => isFolder(value),
    (err: unknown) => !['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '')
  )
}

export interface FolderExistsChecker {
  check: (path: string) => Promise<boolean>
}

interface Job {
  path: string
  resolve: (answer: boolean) => void
}

/**
 * Shares one answer with every caller of the same path, and starts at most `limit` stats at once.
 * Queued paths keep their order; a caller of a queued or running path joins that same answer.
 */
export function createFolderExistsChecker(statFn: FolderStat = defaultStat, limit = 2): FolderExistsChecker {
  const pending = new Map<string, Promise<boolean>>()
  const queue: Job[] = []
  let active = 0

  const pump = (): void => {
    while (active < limit && queue.length > 0) {
      const job = queue.shift()!
      active++
      void folderAnswer(() => statFn(job.path), (value) => value.isDirectory()).then(
        (answer) => {
          active--
          pending.delete(job.path)
          job.resolve(answer)
          pump()
        },
        () => {
          // folderAnswer already turns stat errors into an answer; this only keeps a programming mistake from sticking the queue.
          active--
          pending.delete(job.path)
          job.resolve(true)
          pump()
        }
      )
    }
  }

  return {
    check(path) {
      const already = pending.get(path)
      if (already) return already
      let resolveWith!: (answer: boolean) => void
      const answer = new Promise<boolean>((resolve) => {
        resolveWith = resolve
      })
      pending.set(path, answer)
      queue.push({ path, resolve: resolveWith })
      pump()
      return answer
    }
  }
}
