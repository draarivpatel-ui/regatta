// A missing folder and a missing git program can both give spawn ENOENT.

import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, expect, it } from 'vitest'
import { GitFolderError, gitOverview, gitStage, setGitFolderChecker, setHooksSandbox } from './gitview'
import { createFolderExistsChecker, type FolderStat } from './folder-exists'

const dirs: string[] = []
function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
function sh(args: string[], cwd: string): void {
  execFileSync('git', args, { cwd, stdio: 'ignore', timeout: 15000 })
}
function makeRepo(): string {
  const dir = temp('regatta-missing-repo-')
  sh(['init', '-b', 'main'], dir)
  sh(['config', 'user.name', 'Regatta Test'], dir)
  sh(['config', 'user.email', 'test@regatta.local'], dir)
  sh(['config', 'commit.gpgsign', 'false'], dir)
  writeFileSync(join(dir, 'README.md'), '# regatta\n')
  sh(['add', '.'], dir)
  sh(['-c', 'user.name=Regatta Test', '-c', 'user.email=test@regatta.local', '-c', 'commit.gpgsign=false', 'commit', '-m', 'first commit'], dir)
  return dir
}

setHooksSandbox(join(temp('regatta-missing-hooks-'), 'empty-hooks'))
afterAll(() => {
  setHooksSandbox(null)
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

it('says when the folder of the Git panel is not there', async () => {
  const gone = join(temp('regatta-missing-parent-'), 'gone')
  await expect(gitOverview(gone)).rejects.toMatchObject({ message: `The folder ${gone} is not there.`, problem: 'folder-missing' })
})


it('says when the Git panel path is a file instead of a folder', async () => {
  const file = join(temp('regatta-file-path-'), 'project')
  writeFileSync(file, 'not a folder\n')
  await expect(gitOverview(file)).rejects.toMatchObject({ message: `The path ${file} is not a folder.`, problem: 'path-not-folder' })
  await expect(gitOverview(file)).rejects.toBeInstanceOf(GitFolderError)
})


function heldChecker(): ReturnType<typeof createFolderExistsChecker> {
  const stat: FolderStat = () => new Promise(() => {})
  const checker = createFolderExistsChecker(stat, 2)
  void checker.check('/held-one')
  void checker.check('/held-two')
  return checker
}

async function bounded<T>(work: Promise<T>): Promise<{ kind: 'done'; value: T } | { kind: 'late' }> {
  return Promise.race([
    work.then((value) => ({ kind: 'done' as const, value })),
    new Promise<{ kind: 'late' }>((resolve) => setTimeout(() => resolve({ kind: 'late' }), 6000))
  ])
}

it('a plain folder still says it is not a repository while two folder stats never answer', async () => {
  setGitFolderChecker(heldChecker())
  try {
    const plain = temp('regatta-plain-folder-')
    const outcome = await bounded(gitOverview(plain))
    expect(outcome).toEqual({ kind: 'done', value: null })
  } finally {
    setGitFolderChecker(null)
  }
}, 8000)

it('stage on a vanished folder ends and says the folder did not answer', async () => {
  setGitFolderChecker(heldChecker())
  try {
    const repo = makeRepo()
    rmSync(repo, { recursive: true, force: true })
    const outcome = await bounded(
      gitStage(repo, ['README.md']).then(
        () => '',
        (err: unknown) => (err as Error).message
      )
    )
    expect(outcome).toEqual({ kind: 'done', value: `The folder ${repo} did not answer.` })
  } finally {
    setGitFolderChecker(null)
  }
}, 8000)

it('does not blame Git when a folder returns between spawn and the folder check', async () => {
  const repo = makeRepo()
  const away = join(temp('regatta-away-'), 'repo')
  renameSync(repo, away)
  setGitFolderChecker(createFolderExistsChecker(async (path) => {
    renameSync(away, repo)
    return statSync(path)
  }))
  try {
    await expect(gitOverview(repo)).rejects.toThrow('Git could not start. Try again. If this keeps happening, check that Git is installed.')
  } finally {
    setGitFolderChecker(null)
  }
  expect((await gitOverview(repo))?.branch).toBe('main')
})

it('reports a failed start with an empty PATH', async () => {
  const repo = makeRepo()
  const empty = temp('regatta-empty-path-')
  mkdirSync(empty, { recursive: true })
  const saved = process.env['PATH']
  process.env['PATH'] = empty
  try {
    await expect(gitOverview(repo)).rejects.toThrow('Git could not start. Try again. If this keeps happening, check that Git is installed.')
  } finally {
    if (saved === undefined) delete process.env['PATH']
    else process.env['PATH'] = saved
  }
})
