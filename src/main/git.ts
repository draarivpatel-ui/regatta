// Git helpers: status and worktrees.

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, realpathSync, rmdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, relative, resolve, sep } from 'node:path'
import { withoutRepoRouting } from './env'
import { canonical } from './paths'
import { createBranchIfFree, deleteOwnedBranch, GIT_TIMEOUT_MS, sandboxGitArgs, stripGitNewline, trashOwnedWorktree, worktreeIdentity, worktreeProjectFolder } from './heats/git-ops'
import { withRepoLock } from './heats/repo-lock'
import type { GitChange, GitStatus, WorktreeInfo } from '../shared/types'

/** Git never needs longer than this here; anything slower is a hang, not a slow disk. */
const TIMEOUT_MS = 15_000

const NEED_COMMIT = 'Worktrees need a git repository with at least one commit'

const SANDBOX_ENV_OVERRIDES = {
  GIT_NO_REPLACE_OBJECTS: '1',
  GIT_NO_LAZY_FETCH: '1',
  GIT_ALLOW_PROTOCOL: ''
}

/** Making a worktree writes every file and runs the project's post-checkout hook, so it gets as long as a heat's does. */
const ADD_TIMEOUT_MS = GIT_TIMEOUT_MS

/** Runs git with an argument list (never a shell string) and returns its stdout. */
function git(args: string[], cwd: string, extraEnv?: NodeJS.ProcessEnv, timeout = TIMEOUT_MS): Promise<string> {
  const env = { ...withoutRepoRouting({ ...process.env }), ...(extraEnv ?? {}) }
  return new Promise((done, fail) => {
    execFile('git', args, { cwd, env, timeout, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const lines = String(stderr).trim().split('\n').filter((line) => line.trim().length > 0)
        // The line that says what is wrong, not the "Preparing worktree" git prints before it.
        const detail = lines.find((line) => /^(fatal|error):/.test(line)) ?? lines.find((line) => !line.startsWith('Preparing worktree'))
        fail(new Error(detail || `git ${args[0]} failed`))
        return
      }
      done(String(stdout))
    })
  })
}

/** Runs git and returns null instead of throwing when git says no. */
async function tryGit(args: string[], cwd: string, extraEnv?: NodeJS.ProcessEnv): Promise<string | null> {
  try {
    return await git(args, cwd, extraEnv)
  } catch {
    return null
  }
}

/** True when `root` sits inside a git work tree (a plain folder returns false). */
export async function inWorkTree(root: string): Promise<boolean> {
  return (await tryGit(['rev-parse', '--is-inside-work-tree'], root))?.trim() === 'true'
}

/** True when `root` is inside a work tree that has at least one commit. */
async function isRepo(root: string): Promise<boolean> {
  if (!(await inWorkTree(root))) return false
  return (await tryGit(['rev-parse', '--verify', '--quiet', 'HEAD'], root)) !== null
}

/** The top level folder of the repository `root` is in, or `root` itself. */
export async function repoTop(root: string): Promise<string> {
  const top = await tryGit(['rev-parse', '--show-toplevel'], root)
  if (top === null) return resolve(root)
  return stripGitNewline(top) || resolve(root)
}

/** Parses `git status --porcelain=v1 -z`: two-letter code, then the path, NUL separated. */
export function parsePorcelain(text: string): GitChange[] {
  const fields = text.split('\0')
  const changes: GitChange[] = []
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i]!
    if (field.length < 4) continue
    const status = field.slice(0, 2)
    changes.push({ status, path: field.slice(3) })
    // A rename or copy is followed by its old path in a second field.
    if (status.includes('R') || status.includes('C')) i++
  }
  return changes
}

/** Branch and changed files of the repository at `root`, or null when `root` is not a git repo. */
export async function gitStatus(root: string): Promise<GitStatus | null> {
  const baseSettings = await sandboxGitArgs(root, SANDBOX_ENV_OVERRIDES, true)
  if ((await tryGit([...baseSettings, 'rev-parse', '--is-inside-work-tree'], root, SANDBOX_ENV_OVERRIDES))?.trim() !== 'true') {
    return null
  }
  const settings = await sandboxGitArgs(root, SANDBOX_ENV_OVERRIDES)
  const branch = (await tryGit([...settings, 'rev-parse', '--abbrev-ref', 'HEAD'], root, SANDBOX_ENV_OVERRIDES))?.trim() ?? null
  // A read must not run user programs or fetch: sandboxGitArgs disables hooks, fsmonitor and filter drivers,
  // --no-optional-locks skips writing the index, and SANDBOX_ENV_OVERRIDES disables lazy fetch and transport.
  // Submodules are not entered: their own config (a clean filter) is out of reach of the sandbox flags.
  const changes = parsePorcelain(
    await git(
      ['--no-optional-locks', ...settings, '-c', 'submodule.recurse=false', '-c', 'diff.ignoreSubmodules=all', 'status', '--porcelain=v1', '-z', '--ignore-submodules=all'],
      root,
      SANDBOX_ENV_OVERRIDES
    )
  )
  return { branch, changes }
}

/** The folder every worktree Regatta creates lives under. */
export function worktreesDir(): string {
  const configured = process.env['REGATTA_WORKTREES_DIR']
  return resolve(configured && configured.trim() ? configured : join(homedir(), '.regatta', 'worktrees'))
}

/** Lowercase letters, digits and dashes only, so a name is always a legal folder. */
function cleanName(name: string): string {
  const cleaned = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return cleaned || 'agent'
}

/** Root of the worktrees for the repository at `root`: the repo folder name plus a path hash. */
async function repoWorktreesDir(root: string): Promise<string> {
  const top = await repoTop(root)
  const hash = createHash('sha256').update(top).digest('hex').slice(0, 8)
  const folder = `${cleanName(basename(top))}-${hash}`
  return join(worktreesDir(), folder)
}

async function branchExists(root: string, branch: string): Promise<boolean> {
  return (await tryGit(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], root)) !== null
}

/**
 * Git can report an error after it made the worktree and the branch: a post-checkout hook that fails does
 * that, and a checkout that fails leaves the branch. No pane will ever use them, so the folder goes to the
 * trash with whatever the hook wrote, and a branch without a folder is deleted. Returns what was done.
 * Only for a folder this call made itself, under the repository lock: any other one is somebody's work.
 */
async function clearFailedWorktree(root: string, path: string, branch: string, base: string, branchCreated: boolean): Promise<string> {
  try {
    rmdirSync(path)
  } catch {
    // Git removed it, or it holds something.
  }
  const retired = await trashOwnedWorktree({ root, path, branch, identity: worktreeIdentity(path), dir: worktreesDir() })
  if (retired.status === 'trashed') return "The worktree git had made was moved to Regatta's trash (Settings > Storage)."
  if (retired.status === 'gone') {
    if (!branchCreated) return `Branch ${branch} was left alone: Regatta did not create it.`
    return (await deleteOwnedBranch(root, branch, base)).reason ?? ''
  }
  return retired.reason ?? ''
}

/** The same repository through a link or worktree, but not a new clone at the old path. */
export async function repositoryIdentity(folder: string): Promise<string | null> {
  const common = await tryGit(['rev-parse', '--path-format=absolute', '--git-common-dir'], folder)
  if (!common) return null
  try {
    const path = realpathSync.native(stripGitNewline(common))
    const st = statSync(path, { bigint: true })
    return st.isDirectory() ? JSON.stringify([path, String(st.ino), String(st.birthtimeNs)]) : null
  } catch {
    return null
  }
}

/**
 * Keep the open project's spelling when possible. Any other folder of a linked checkout belongs to the same folder of the
 * main checkout, and is a project of its own when that one is not there.
 */
export async function projectOf(folder: string, open: string | null): Promise<string> {
  try {
    const here = realpathSync.native(folder)
    const there = open ? canonical(open) : null
    if (open && here === there) return open
    const ask = async (dir: string): Promise<string[] | null> =>
      (await tryGit(['rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel'], dir))?.split('\n') ?? null
    const [a, b] = await Promise.all([ask(here), there ? ask(there) : null])
    if (!a) return folder
    const [top, place] = [a[1]!, relative(a[1]!, here)]
    if (open && there && b && a[0] === b[0]) {
      // The open folder as it is in this checkout.
      const same = join(top, relative(b[1]!, there))
      if (here === same || here.startsWith(same + sep)) return open
    }

    // Git lists the main worktree first. A plain folder in the main checkout remains its own project.
    const first = (await tryGit(['worktree', 'list', '--porcelain', '-z'], here))?.split('\0', 1)[0]
    if (!first?.startsWith('worktree ')) return folder
    const main = realpathSync.native(first.slice('worktree '.length))
    // For a submodule, a git folder kept elsewhere and a bare repository it names the git folder, which is nobody's project.
    if (main === top || !existsSync(join(main, '.git'))) return folder
    const counterpart = join(main, place)
    return existsSync(counterpart) ? counterpart : folder
  } catch {
    return folder
  }
}

/** Creates a new worktree of `root` on a new branch and returns where it lives. */
export async function createWorktree(root: string, name: string): Promise<WorktreeInfo> {
  if (!(await isRepo(root))) throw new Error(NEED_COMMIT)
  // One at a time per repository, so that two panes of the same name do not both find it free.
  return withRepoLock(root, () => addPaneWorktree(root, cleanName(name)))
}

async function addPaneWorktree(root: string, folder: string): Promise<WorktreeInfo> {
  const parent = await repoWorktreesDir(root)
  mkdirSync(parent, { recursive: true })
  const base = (await git(['rev-parse', 'HEAD'], root)).trim()

  // A name already taken gets -2, -3 and so on, for the branch and the folder together. The branch is
  // created atomically before git fills the folder, so cleanup can never mistake somebody else's for it.
  for (let n = 1; n <= 50; n++) {
    const slug = n === 1 ? folder : `${folder}-${n}`
    const branch = `regatta/${slug}`
    const path = join(parent, slug)
    if ((await branchExists(root, branch)) || existsSync(path)) continue
    try {
      // Fails when anything is there by now, so the folder is this call's own from here on. Git fills an empty one.
      mkdirSync(path)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue
      throw err
    }

    let created = false
    try {
      created = await createBranchIfFree(root, branch, base)
    } catch (err) {
      try {
        rmdirSync(path)
      } catch {
        // Best effort only: the folder is still empty unless somebody else changed it.
      }
      throw err
    }
    if (!created) {
      try {
        rmdirSync(path)
      } catch {
        // Best effort only: the folder is still empty unless somebody else changed it.
      }
      continue
    }

    try {
      await git(['worktree', 'add', path, branch], root, undefined, ADD_TIMEOUT_MS)
      const prefix = (await git(['rev-parse', '--show-prefix'], root)).replace(/\r?\n$/, '')
      return { path, cwd: worktreeProjectFolder(path, prefix), branch }
    } catch (err) {
      const said = err instanceof Error ? err.message : String(err)
      // What went wrong first is what the person needs to know, also when clearing up fails.
      const cleared = await clearFailedWorktree(root, path, branch, base, true).catch(() => `${path} may have been left behind.`)
      throw new Error(cleared ? `${said.replace(/\.$/, '')}. ${cleared}` : said)
    }
  }
  throw new Error(`Could not find a free worktree name for ${folder}.`)
}
