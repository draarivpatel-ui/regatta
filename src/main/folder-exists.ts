// Bounded folder checks for the New pane menu: a disk that never answers cannot take every worker thread.

import { stat } from 'node:fs/promises'

export type FolderStat = (path: string) => Promise<{ isDirectory: () => boolean }>
export type FolderState = 'folder' | 'missing' | 'not-folder' | 'unknown'

const defaultStat: FolderStat = (path) => stat(path)
const WAITING_ROW_MS = 3000
const FOLDER_READS_AT_ONCE = 2

interface FolderRead {
  run: () => Promise<unknown>
  resolve: (value: unknown) => void
  reject: (err: unknown) => void
}

const waitingFolderReads: FolderRead[] = []
let activeFolderReads = 0

function pumpFolderReads(): void {
  while (activeFolderReads < FOLDER_READS_AT_ONCE && waitingFolderReads.length > 0) {
    const read = waitingFolderReads.shift()!
    activeFolderReads++
    let answer: Promise<unknown>
    try {
      answer = read.run()
    } catch (err) {
      activeFolderReads--
      read.reject(err)
      continue
    }
    void answer.then(
      (value) => {
        activeFolderReads--
        read.resolve(value)
        pumpFolderReads()
      },
      (err) => {
        activeFolderReads--
        read.reject(err)
        pumpFolderReads()
      }
    )
  }
}

/**
 * Runs one folder question behind the limit every such question shares. Two dead disks can hold their own
 * reads, never the file workers the Files panel and the editor need as well.
 */
export function runFolderRead<T>(run: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    waitingFolderReads.push({ run: run as () => Promise<unknown>, resolve: (value) => resolve(value as T), reject })
    pumpFolderReads()
  })
}

/** The answer for one stat call. Only a missing path, a missing parent or a non-folder is "not there". */
export function folderStateAnswer<T>(run: () => Promise<T>, isFolder: (value: T) => boolean): Promise<FolderState> {
  return run().then(
    (value) => (isFolder(value) ? 'folder' : 'not-folder'),
    (err: unknown) => (['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '') ? 'missing' : 'unknown')
  )
}

/** The menu's ordinary-row answer: only a known missing or non-folder path is false. Unknown is ordinary. */
export function folderAnswer<T>(run: () => Promise<T>, isFolder: (value: T) => boolean): Promise<boolean> {
  return folderStateAnswer(run, isFolder).then((state) => state === 'folder' || state === 'unknown')
}

export interface FolderExistsChecker {
  check: (path: string) => Promise<boolean>
  /** The detailed answer. By default a wait over 3 seconds is unknown for this caller. */
  checkState: (path: string, timeoutMs?: number) => Promise<FolderState>
}

interface Entry {
  path: string
  raw: Promise<FolderState>
  resolve: (answer: FolderState) => void
  booleanPromise?: Promise<boolean>
  booleanSettled: boolean
  /** Callers still waiting for this answer. A queued entry with none is stale and is dropped. */
  waiters: number
  queued: boolean
}

/**
 * Shares one answer with every caller of the same path, and starts at most `limit` stats at once.
 * Queued paths keep their order; a caller of a queued or running path joins that same answer.
 * The disk reads share one limit of two with folder identities. Two dead disks stop later checks until
 * one answers: a timeout only ends the caller's wait, never the stat.
 */
export function createFolderExistsChecker(statFn: FolderStat = defaultStat, limit = 2): FolderExistsChecker {
  const pending = new Map<string, Entry>()
  const queue: Entry[] = []
  let active = 0

  const pump = (): void => {
    while (active < limit && queue.length > 0) {
      const entry = queue.shift()!
      entry.queued = false
      active++
      void runFolderRead(() => folderStateAnswer(() => statFn(entry.path), (value) => value.isDirectory())).then(
        (answer) => {
          active--
          pending.delete(entry.path)
          entry.resolve(answer)
          pump()
        },
        () => {
          // folderStateAnswer already turns stat errors into an answer; this only keeps a programming mistake from sticking the queue.
          active--
          pending.delete(entry.path)
          entry.resolve('unknown')
          pump()
        }
      )
    }
  }

  const entryFor = (path: string): Entry => {
    const already = pending.get(path)
    if (already) return already
    let resolveWith!: (answer: FolderState) => void
    const raw = new Promise<FolderState>((resolve) => {
      resolveWith = resolve
    })
    const entry: Entry = { path, raw, resolve: resolveWith, booleanSettled: true, waiters: 0, queued: true }
    pending.set(path, entry)
    queue.push(entry)
    pump()
    return entry
  }

  const dropQueued = (entry: Entry): void => {
    const index = queue.indexOf(entry)
    if (index === -1) return
    queue.splice(index, 1)
    entry.queued = false
    pending.delete(entry.path)
    // Nothing has reached the disk for this entry, so ending its logical answer is safe.
    entry.resolve('unknown')
  }

  const waiterDone = (entry: Entry): void => {
    entry.waiters--
    if (entry.queued && entry.waiters === 0) dropQueued(entry)
  }

  const checkState = (path: string, timeoutMs?: number): Promise<FolderState> => {
    const entry = entryFor(path)
    entry.waiters++
    const wait = timeoutMs ?? WAITING_ROW_MS
    return new Promise((resolve) => {
      let settled = false
      const settle = (answer: FolderState): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        waiterDone(entry)
        resolve(answer)
      }
      const timer = setTimeout(() => settle('unknown'), wait)
      void entry.raw.then(
        (answer) => settle(answer),
        () => settle('unknown')
      )
    })
  }

  return {
    check(path) {
      const entry = entryFor(path)
      if (entry.booleanPromise !== undefined && !entry.booleanSettled) return entry.booleanPromise
      const answer = checkState(path).then((state) => state === 'folder' || state === 'unknown')
      entry.booleanPromise = answer
      entry.booleanSettled = false
      void answer.then(() => {
        entry.booleanSettled = true
      })
      return answer
    },
    checkState
  }
}
