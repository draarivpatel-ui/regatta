import { expect, it } from 'vitest'
import { paneFolder } from './format'

const pane = (project: string, cwd = project) => ({ project, cwd })
const names = (panes: { project: string; cwd: string }[]): string[] => panes.map((p) => paneFolder(p, panes.map((o) => o.project)))

it('tells the worktrees of one project apart', () => {
  expect(names([pane('/code/app'), pane('/code/app', '/trees/claude-1'), pane('/code/app', '/trees/claude-2')])).toEqual(['app', 'claude-1', 'claude-2'])
})

it('names the project as well when there are several', () => {
  expect(names([pane('/code/app'), pane('/other/app', '/trees/claude-1')])).toEqual(['code/app', 'other/app · claude-1'])
})
