import { describe, expect, it } from 'vitest'
import { storageInUse } from './storage-in-use'

describe('storageInUse', () => {
  it('keeps live and waiting pane folders', () => {
    expect(
      storageInUse({
        openPanes: [{ worktree: '/lanes/open', cwd: '/lanes/open/app' }],
        savedPaneFolders: ['/lanes/saved'],
        waitingPanes: [{ pane: { worktree: '/lanes/waiting', cwd: '/lanes/waiting/app' } }],
        engines: []
      })
    ).toEqual(['/lanes/open', '/lanes/open/app', '/lanes/saved', '/lanes/waiting', '/lanes/waiting/app'])
  })

  it('does not read finished engine history as work still in use', () => {
    const heat = {
      busyPaths: () => [],
      list: () => [{ status: 'merged', leftovers: false, lanes: [{ worktree: '/lanes/heat-old' }] }]
    }
    const night = {
      busyPaths: () => [],
      state: () => ({ nights: [{ runs: [{ worktree: '/lanes/night-old' }] }] })
    }
    const flow = {
      busyPaths: () => [],
      runs: () => [{ worktree: '/lanes/flow-old' }]
    }
    expect(storageInUse({ openPanes: [], savedPaneFolders: [], waitingPanes: [], engines: [heat, night, flow] })).toEqual([])
  })

  it('keeps what an engine says it owns or holds now', () => {
    const engine = { busyPaths: () => ['/lanes/active', '/lanes/check'] }
    expect(storageInUse({ openPanes: [], savedPaneFolders: [], waitingPanes: [], engines: [engine] })).toEqual(['/lanes/active', '/lanes/check'])
  })
})
