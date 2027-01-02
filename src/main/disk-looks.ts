// Looks at paths on disks that may not answer, such as a network share that is gone. No look is waited for longer than a moment.

/** How long one look may take. A disk that does not answer must not hold up anything else. */
const LOOK_MS = 2000
/** Each look that never ends keeps one of the few threads all file work shares, so not more than this many at a time. */
const MAX_HANGING = 2

export class DiskLooks {
  /** The disk of each look that did not end. Null for the one of the system. */
  private readonly hanging: (string | null)[] = []

  /** What `question` found out, or null when the disk gives no answer in time. */
  async ask<T>(path: string, question: (path: string) => Promise<T>): Promise<T | null> {
    // Not again on a disk that hangs already, so that it does not use up the looks at the others.
    const disk = /^\/Volumes\/[^/]+/.exec(path)?.[0] ?? null
    if (this.hanging.length >= MAX_HANGING || (disk && this.hanging.includes(disk))) return null
    let late: NodeJS.Timeout | undefined
    let over = false
    const answer = question(path).finally(() => {
      if (over) this.hanging.splice(this.hanging.indexOf(disk), 1)
    })
    const limit = new Promise<null>((resolve) => {
      late = setTimeout(() => {
        over = true
        this.hanging.push(disk)
        resolve(null)
      }, LOOK_MS)
    })
    return Promise.race([answer, limit]).finally(() => clearTimeout(late))
  }
}

/** One for all of the app, as they share the threads. */
export const diskLooks = new DiskLooks()
