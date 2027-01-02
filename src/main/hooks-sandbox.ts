// The private hooks answer behind every git call Regatta makes.
// Git and git-lfs both accept the null device as core.hooksPath: hooks are never looked up there, and the
// hook files git-lfs writes when a filter starts have nowhere to go. The old folder is still inspected so
// a file nobody expects keeps git stopped, while a folder an older Regatta let git-lfs fill heals itself.

import { lstatSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const GIT_LFS_HOOKS = new Set(['post-checkout', 'post-commit', 'post-merge', 'pre-push'])
const NO_HOOKS = process.platform === 'win32' ? 'NUL' : '/dev/null'

/** True for the small shell files git-lfs writes for its four hooks. Anything else is left unknown. */
function isGitLfsHook(file: string, name: string): boolean {
  try {
    const info = lstatSync(file)
    if (!info.isFile() || info.size > 16_384) return false
    const text = readFileSync(file, 'utf8')
    return text.startsWith('#!/bin/sh') && text.includes('git-lfs') && text.includes(`git lfs ${name}`)
  } catch {
    return false
  }
}

/**
 * Prepares the folder older versions used and answers the hooks path git gets now. `.DS_Store` and the
 * known git-lfs hook files are accepted: the files stay where they are, but nothing points git at them.
 * Any other file still means that Regatta cannot know what is in there, so git is not run.
 */
export function hooksSandboxPath(dir: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const info = lstatSync(dir)
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Regatta's empty git hooks folder is not a folder.")
  const entries = readdirSync(dir)
  const unknown = entries.filter((name) => name !== '.DS_Store' && (!GIT_LFS_HOOKS.has(name) || !isGitLfsHook(join(dir, name), name)))
  if (unknown.length > 0) throw new Error("Regatta's empty git hooks folder is not empty, so git was not run.")
  return NO_HOOKS
}
