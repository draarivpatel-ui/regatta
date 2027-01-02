import { expect, it } from 'vitest'
import { paneFolder } from './format'

const pane = (project: string, cwd = project) => ({ project, cwd })
const names = (panes: { project: string; cwd: string }[]): string[] =>
  panes.map((p) => paneFolder(p, panes.map((o) => o.project), panes.map((o) => o.cwd), panes.map((o) => o.project)))

it('tells the worktrees of one project apart', () => {
  expect(names([pane('/code/app'), pane('/code/app', '/trees/claude-1'), pane('/code/app', '/trees/claude-2')])).toEqual(['app', 'claude-1', 'claude-2'])
})

it('names the project as well when there are several', () => {
  expect(names([pane('/code/app'), pane('/other/app', '/trees/claude-1')])).toEqual(['code/app', 'other/app · claude-1'])
})


it('uses the smallest part of a folder path that tells same named copies apart', () => {
  expect(names([pane('/repo/web', '/trees/copy-one/web'), pane('/repo/web', '/trees/copy-two/web'), pane('/other/app')])).toEqual(['web · copy-one/web', 'web · copy-two/web', 'app'])
})

it('uses no more folder path when the project names already tell rows apart', () => {
  expect(names([pane('/clients/one/web', '/trees/copy-one/web'), pane('/clients/two/web', '/trees/copy-two/web')])).toEqual(['one/web · web', 'two/web · web'])
})

it('leaves a project row and one copy as they were when their whole rows already differ', () => {
  expect(names([pane('/repo/web'), pane('/repo/web', '/trees/copy-one/web'), pane('/other/app')])).toEqual(['web', 'web · web', 'app'])
})

it('lengthens a copy only when its whole row would equal the project row', () => {
  expect(names([pane('/repo/web'), pane('/repo/web', '/trees/copy-one/web')])).toEqual(['web', 'copy-one/web'])
})
