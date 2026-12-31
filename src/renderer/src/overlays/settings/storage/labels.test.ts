import { describe, expect, it } from 'vitest'
import { clock } from '../../../lib/format'
import type { LeftoverWorktree } from '@shared/types'
import { bytesLabel, changedLabel, filesChangedLabel, mergedOlderPaths, movedLabel, removalResult, removeCommand, storageBytesLabel, upToBytesLabel, upToTotalLabel, worktreeStateLabel } from './labels'

describe('removeCommand', () => {
  it('builds the plain command', () => {
    expect(removeCommand('/work/app', '/work/app-wt/one')).toBe('git -C "/work/app" worktree remove "/work/app-wt/one"')
  })

  it('keeps spaces inside the quotes', () => {
    expect(removeCommand('/My Work/app', '/My Work/app wt/one')).toBe('git -C "/My Work/app" worktree remove "/My Work/app wt/one"')
  })

  it('escapes a double quote', () => {
    expect(removeCommand('/work/app', '/work/a"b')).toBe('git -C "/work/app" worktree remove "/work/a\\"b"')
  })

  it('escapes a dollar sign', () => {
    expect(removeCommand('/work/$HOME/app', '/work/$x')).toBe('git -C "/work/\\$HOME/app" worktree remove "/work/\\$x"')
  })

  it('escapes a backtick', () => {
    expect(removeCommand('/work/app', '/work/a`id`b')).toBe('git -C "/work/app" worktree remove "/work/a\\`id\\`b"')
  })

  it('escapes a backslash', () => {
    expect(removeCommand('/work/app', '/work/a\\b')).toBe('git -C "/work/app" worktree remove "/work/a\\\\b"')
  })

  it('escapes every special character together', () => {
    expect(removeCommand('/r', '\\"$`')).toBe('git -C "/r" worktree remove "\\\\\\"\\$\\`"')
  })
})

describe('bytesLabel', () => {
  it('says "not measured" for null', () => {
    expect(bytesLabel(null)).toBe('not measured')
    expect(bytesLabel(null, 'measuring')).toBe('measuring')
  })

  it('formats a measured size', () => {
    expect(bytesLabel(84 * 1024 * 1024)).toMatch(/84(\.0)? ?MB/)
    expect(bytesLabel(0)).not.toBe('not measured')
  })
})

describe('storageBytesLabel', () => {
  it('says "not measured" only for a folder it could not read', () => {
    expect(storageBytesLabel(null)).toBe('not measured')
  })

  it('says "nothing yet" for a folder that does not exist', () => {
    expect(storageBytesLabel(0)).toBe('nothing yet')
  })

  it('formats a measured size', () => {
    expect(storageBytesLabel(84 * 1024 * 1024)).toMatch(/84(\.0)? ?MB/)
  })
})

describe('changedLabel', () => {
  const now = 1_700_000_000_000
  const ago = (seconds: number): number => now - seconds * 1000
  const MIN = 60
  const HOUR = 60 * MIN
  const DAY = 24 * HOUR

  it('handles a missing timestamp', () => {
    expect(changedLabel(null, now)).toBe('no change recorded')
  })

  it('says just now under a minute, and for a time slightly in the future', () => {
    expect(changedLabel(ago(10), now)).toBe('changed just now')
    expect(changedLabel(now + 5000, now)).toBe('changed just now')
  })

  it('counts minutes', () => {
    expect(changedLabel(ago(MIN), now)).toBe('changed 1 minute ago')
    expect(changedLabel(ago(5 * MIN), now)).toBe('changed 5 minutes ago')
  })

  it('counts hours', () => {
    expect(changedLabel(ago(HOUR), now)).toBe('changed 1 hour ago')
    expect(changedLabel(ago(3 * HOUR), now)).toBe('changed 3 hours ago')
  })

  it('says yesterday for one day', () => {
    expect(changedLabel(ago(DAY), now)).toBe('changed yesterday')
  })

  it('counts days', () => {
    expect(changedLabel(ago(3 * DAY), now)).toBe('changed 3 days ago')
    expect(changedLabel(ago(29 * DAY), now)).toBe('changed 29 days ago')
  })

  it('counts months', () => {
    expect(changedLabel(ago(30 * DAY), now)).toBe('changed 1 month ago')
    expect(changedLabel(ago(95 * DAY), now)).toBe('changed 3 months ago')
  })
})

describe('clock', () => {
  it('formats local time as HH:MM with zero padding', () => {
    expect(clock(new Date(2026, 9, 14, 18, 40).getTime())).toBe('18:40')
    expect(clock(new Date(2026, 9, 14, 7, 5).getTime())).toBe('07:05')
    expect(clock(new Date(2026, 9, 14, 0, 0).getTime())).toBe('00:00')
  })
})

describe('upToBytesLabel and movedLabel', () => {
  it('formats upper bound sizes and moved relative times', () => {
    expect(upToBytesLabel(null)).toBe('not measured')
    expect(upToBytesLabel(84 * 1024 * 1024)).toMatch(/^up to 84(\.0)? ?MB$/)
    const now = 1_700_000_000_000
    expect(movedLabel(new Date(now - 5000).toISOString(), now)).toBe('moved just now')
    expect(movedLabel('invalid', now)).toBe('moved at unknown time')
  })
})

describe('removalResult', () => {
  it('reports moving worktrees to trash', () => {
    expect(removalResult(1, 0)).toBe("Moved 1 worktree to Regatta's trash.")
    expect(removalResult(2, 0)).toBe("Moved 2 worktrees to Regatta's trash.")
  })

  it('mentions what was kept', () => {
    expect(removalResult(1, 1)).toBe("Moved 1 worktree to Regatta's trash. 1 was kept, its reason is shown above.")
    expect(removalResult(2, 3)).toBe("Moved 2 worktrees to Regatta's trash. 3 were kept, their reasons are shown above.")
  })

  it('says nothing was moved to trash when everything was kept', () => {
    expect(removalResult(0, 1)).toBe('Nothing was moved to trash. 1 was kept, its reason is shown above.')
    expect(removalResult(0, 2)).toBe('Nothing was moved to trash. 2 were kept, their reasons are shown above.')
  })
})


describe('filesChangedLabel', () => {
  it('says that the date is one of a file', () => {
    expect(filesChangedLabel(0, 3 * 24 * 60 * 60 * 1000)).toBe('files changed 3 days ago')
    expect(filesChangedLabel(null, 0)).toBe('no change recorded')
  })
})

describe('worktreeStateLabel', () => {
  it('uses plain short words for every lane state', () => {
    expect(worktreeStateLabel('merged')).toBe('No work that is only here')
    expect(worktreeStateLabel('unsaved')).toBe('Has unsaved changes')
    expect(worktreeStateLabel('unpublished')).toBe('Has commits nobody else has')
    expect(worktreeStateLabel('unsaved-unpublished')).toBe('Has commits nobody else has and unsaved changes')
    expect(worktreeStateLabel('unknown')).toBe('State unknown, so it is kept')
  })

  it('names ignored files without calling them unsaved work', () => {
    expect(worktreeStateLabel('ignored', ['.env'])).toBe('Has files git ignores (.env)')
    expect(worktreeStateLabel('ignored', ['.env', 'dist'])).toBe('Has files git ignores (.env, dist)')
    expect(worktreeStateLabel('ignored', ['.env', 'dist', 'debug.log'])).toBe('Has files git ignores (.env, dist)')
  })

  it('puts commits first, then unsaved changes, then ignored files', () => {
    expect(worktreeStateLabel('unpublished-ignored', ['.env'])).toBe('Has commits nobody else has and files git ignores (.env)')
    expect(worktreeStateLabel('unsaved-ignored', ['.env'])).toBe('Has unsaved changes and files git ignores (.env)')
    expect(worktreeStateLabel('unsaved-unpublished-ignored', ['.env'])).toBe('Has commits nobody else has, unsaved changes, and files git ignores (.env)')
  })

  it('shows control characters as escapes in ignored names', () => {
    expect(worktreeStateLabel('ignored', ['control\nname.log'])).toBe('Has files git ignores (control\\u000aname.log)')
  })
})

describe('mergedOlderPaths', () => {
  const now = 1_700_000_000_000
  const day = 24 * 60 * 60 * 1000
  const row = (path: string, patch: Partial<LeftoverWorktree> = {}): LeftoverWorktree => ({
    path,
    repo: '/repo',
    branch: `regatta/${path}`,
    bytes: 1,
    changedAt: now - 40 * day,
    sizeState: 'measured',
    state: 'merged',
    ignoredFiles: [],
    removable: true,
    reason: null,
    ...patch
  })

  it('picks only removable merged rows whose measured age is older than the chosen days', () => {
    const rows = [
      row('/lanes/old'),
      row('/lanes/new', { changedAt: now - 2 * day }),
      row('/lanes/unsaved', { state: 'unsaved' }),
      row('/lanes/unpublished', { state: 'unpublished' }),
      row('/lanes/both', { state: 'unsaved-unpublished' }),
      row('/lanes/ignored', { state: 'ignored', ignoredFiles: ['.env'] }),
      row('/lanes/unknown', { state: 'unknown', removable: false }),
      row('/lanes/locked', { removable: false }),
      row('/lanes/unmeasured', { changedAt: null, sizeState: 'measuring' })
    ]
    expect(mergedOlderPaths(rows, now, 30)).toEqual(['/lanes/old'])
  })
})

describe('upToTotalLabel', () => {
  it('adds measured sizes as an upper bound and is honest about what is not measured', () => {
    expect(upToTotalLabel([{ bytes: 1024 }, { bytes: 2048 }])).toBe('up to 3 KB')
    expect(upToTotalLabel([{ bytes: 1024 }, { bytes: null }])).toBe('up to 1 KB, plus what is not measured')
    expect(upToTotalLabel([{ bytes: null }])).toBe('not measured')
  })
})
