import { spawnSync } from 'node:child_process'

/** Older Git silently ignores worktree.useRelativePaths, so check the corresponding option. */
export function supportsRelativeWorktrees(repo: string): boolean {
  const help = spawnSync('git', ['worktree', 'add', '-h'], { cwd: repo, encoding: 'utf8', timeout: 15000 })
  if (help.status !== 129 && help.status !== 0) throw help.error ?? new Error(help.stderr)
  return (help.stdout + help.stderr).includes('relative-paths')
}
