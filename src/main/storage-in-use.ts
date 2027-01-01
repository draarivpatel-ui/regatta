// Which folders Storage must treat as spoken for. Engine histories are not part of it: a merged heat,
// flow or night run still names the worktree it had, long after the folder was retired. Only the
// engine's busyPaths answer says what it owns or holds now.

/** The folders an engine reports as owned or held (`busyPaths()`), or none when it has no such report. */
export function busyPathsOf(engine: object): string[] {
  const report = (engine as { busyPaths?: () => string[] }).busyPaths
  return typeof report === 'function' ? report.call(engine) : []
}

interface FolderBearer {
  worktree?: string | null
  cwd?: string | null
}

/** The folders of saved panes and of panes still waiting in the window. Open panes are not part of this answer. */
export function originalPaneFoldersInUse(input: {
  savedPaneFolders: readonly string[]
  waitingPanes: readonly { pane: FolderBearer; live?: boolean }[]
}): string[] {
  return [
    ...input.savedPaneFolders,
    ...input.waitingPanes.filter((slot) => slot.live !== true).flatMap(({ pane }) => [pane.worktree, pane.cwd])
  ].filter((path): path is string => typeof path === 'string' && path.length > 0)
}

/** The live and waiting pane folders, plus what each engine owns or holds right now. */
export function storageInUse(input: {
  openPanes: readonly FolderBearer[]
  savedPaneFolders: readonly string[]
  waitingPanes: readonly { pane: FolderBearer }[]
  engines: readonly object[]
}): string[] {
  return [
    // A pane's folder, not only the worktree it was made with: one opened from the Git panel, or
    // restarted, runs in a worktree without that field.
    ...input.openPanes.flatMap((pane) => [pane.worktree, pane.cwd]),
    // Those of panes that wait to be started again, also in a file that could not be used.
    ...input.savedPaneFolders,
    ...input.waitingPanes.flatMap(({ pane }) => [pane.worktree, pane.cwd]),
    // Every folder an engine owns or holds right now, temporary ones included (baselines, checks).
    ...input.engines.flatMap((engine) => busyPathsOf(engine))
  ].filter((path): path is string => typeof path === 'string' && path.length > 0)
}
