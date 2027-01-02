// Missing folders and a missing git program are different answers, although spawn gives both ENOENT.

import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, expect, it } from 'vitest'
import { GitFolderError, gitOverview, setHooksSandbox } from './gitview'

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

it('keeps a missing git program as its own answer', async () => {
  const repo = makeRepo()
  const empty = temp('regatta-empty-path-')
  mkdirSync(empty, { recursive: true })
  const saved = process.env['PATH']
  process.env['PATH'] = empty
  try {
    await expect(gitOverview(repo)).rejects.toThrow('The git program is not there.')
  } finally {
    if (saved === undefined) delete process.env['PATH']
    else process.env['PATH'] = saved
  }
})
