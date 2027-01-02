// Worktree helpers against real git repositories in temp folders.

import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createWorktree, gitStatus, parsePorcelain, projectOf, repositoryIdentity, worktreesDir } from './git'
import { emptyConfirmedTrash as emptyTrash } from '../../test/confirm-trash'
import { listTrash } from './heats/git-ops'

const IDENTITY = ['-c', 'user.name=Regatta Test', '-c', 'user.email=test@regatta.local', '-c', 'commit.gpgsign=false']

function sh(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 15000 })
}

/** A fresh repository with one commit and a README. */
function makeRepo(): string {
  const dir = temp('regatta-repo-')
  sh(['init', '-b', 'main'], dir)
  writeFileSync(join(dir, 'README.md'), '# regatta\n')
  sh(['add', '.'], dir)
  sh([...IDENTITY, 'commit', '-m', 'first commit'], dir)
  return dir
}

const dirs: string[] = []
function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

let previousWorktreesDir: string | undefined

beforeAll(() => {
  previousWorktreesDir = process.env['REGATTA_WORKTREES_DIR']
  process.env['REGATTA_WORKTREES_DIR'] = temp('regatta-worktrees-')
})

afterAll(() => {
  if (previousWorktreesDir === undefined) delete process.env['REGATTA_WORKTREES_DIR']
  else process.env['REGATTA_WORKTREES_DIR'] = previousWorktreesDir
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

describe('createWorktree', () => {
  const repo = makeRepo()

  it('makes a folder with the code on its own branch', async () => {
    const info = await createWorktree(repo, 'Fix The Parser!')
    expect(info.branch).toBe('regatta/fix-the-parser')
    expect(info.path.startsWith(`${worktreesDir()}/`)).toBe(true)
    expect(info.path.endsWith('/fix-the-parser')).toBe(true)
    expect(readFileSync(join(info.path, 'README.md'), 'utf8')).toBe('# regatta\n')
    expect(sh(['rev-parse', '--abbrev-ref', 'HEAD'], info.path).trim()).toBe('regatta/fix-the-parser')
    expect(sh(['status', '--porcelain'], repo).trim()).toBe('')
  }, 30000)

  it('gives a name already taken the next branch and folder', async () => {
    const first = await createWorktree(repo, 'twin')
    const second = await createWorktree(repo, 'twin')
    expect(first.branch).toBe('regatta/twin')
    expect(second.branch).toBe('regatta/twin-2')
    expect(second.path).not.toBe(first.path)
    expect(second.path.endsWith('/twin-2')).toBe(true)
    expect(existsSync(second.path)).toBe(true)
  }, 30000)

  it('never deletes a branch another actor created in the worktree-add race', async () => {
    const repo = makeRepo()
    const bin = temp('regatta-git-race-bin-')
    const oldPath = process.env['PATH']
    try {
      const head = sh(['rev-parse', 'HEAD'], repo).trim()
      const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
      const wrapper = `#!/bin/sh
case " $* " in
  *" update-ref refs/heads/regatta/racey "*)
    '${realGit}' branch regatta/racey HEAD 2>/dev/null || true
    ;;
esac
if [ "$1" = worktree ] || [ "$3" = worktree ]; then
  branch=""
  want=""
  for arg in "$@"; do
    if [ "$want" = yes ]; then branch="$arg"; want=""; fi
    if [ "$arg" = -b ]; then want=yes; fi
  done
  if [ "$branch" = regatta/racey ]; then
    '${realGit}' branch "$branch" HEAD 2>/dev/null || true
  fi
fi
exec '${realGit}' "$@"
`
      const wrapperPath = join(bin, 'git')
      writeFileSync(wrapperPath, wrapper)
      chmodSync(wrapperPath, 0o755)
      process.env['PATH'] = `${bin}:${oldPath ?? ''}`

      try {
        await createWorktree(repo, 'racey')
      } catch {
        // A collision may make the creation fail. What matters is whose branch survives.
      }
      expect(sh(['rev-parse', 'refs/heads/regatta/racey'], repo).trim()).toBe(head)
    } finally {
      if (oldPath === undefined) delete process.env['PATH']
      else process.env['PATH'] = oldPath
    }
  }, 30000)
})

describe('createWorktree in a project below the top of its repository', () => {
  it.each(['packages', 'packages/app'])('refuses a committed link at %s before making the pane folder', async (name) => {
    const repo = makeRepo()
    const other = temp('regatta-other-project-')
    const link = join(repo, name)
    mkdirSync(join(link, '..'), { recursive: true })
    symlinkSync(other, link)
    sh(['add', '.'], repo)
    sh([...IDENTITY, 'commit', '-m', 'link another project'], repo)
    rmSync(link)
    const project = join(repo, 'packages', 'app')
    mkdirSync(project, { recursive: true })

    const branch = name === 'packages' ? 'linked-parent' : 'linked-app'
    await expect(createWorktree(project, branch)).rejects.toThrow(/symlink/)
    expect(existsSync(join(other, 'app'))).toBe(false)
    const retired = (await listTrash(worktreesDir())).find((entry) => entry.branch === 'regatta/' + branch)
    expect(retired).toBeDefined()
  }, 30000)

  it('retires the checkout when a committed file blocks the project folder', async () => {
    const repo = makeRepo()
    const project = join(repo, 'README.md')
    rmSync(project)
    mkdirSync(project)
    await expect(createWorktree(project, 'blocked')).rejects.toThrow(/README.md/)
    const retired = (await listTrash(worktreesDir())).find((entry) => entry.branch === 'regatta/blocked')
    expect(retired).toBeDefined()
    expect(existsSync(retired!.originalPath)).toBe(false)
    expect(readFileSync(join(retired!.trashPath, 'README.md'), 'utf8')).toBe('# regatta\n')
  }, 30000)

  it('says which folder of the worktree is the project', async () => {
    const repo = makeRepo()
    mkdirSync(join(repo, 'packages', 'app'), { recursive: true })
    writeFileSync(join(repo, 'packages', 'app', 'index.js'), 'app\n')
    sh(['add', '.'], repo)
    sh([...IDENTITY, 'commit', '-m', 'add an app'], repo)
    const info = await createWorktree(join(repo, 'packages', 'app'), 'below')
    expect(info.cwd).toBe(join(info.path, 'packages', 'app'))
    expect(readFileSync(join(info.cwd, 'index.js'), 'utf8')).toBe('app\n')
  }, 30000)
})

describe('createWorktree when a hook of the project fails', () => {
  it('says what went wrong, not what git was doing', async () => {
    const repo = makeRepo()
    writeFileSync(join(repo, '.git', 'hooks', 'post-checkout'), '#!/bin/sh\necho "error: no such tool" >&2\nexit 1\n', { mode: 0o755 })
    await expect(createWorktree(repo, 'hooked')).rejects.toThrow('error: no such tool')
  }, 30000)

  it('moves what git had made to the trash, with what the hook wrote, and the next try gets the same name', async () => {
    const repo = makeRepo()
    const hook = join(repo, '.git', 'hooks', 'post-checkout')
    writeFileSync(hook, '#!/bin/sh\necho half > half.txt\necho "error: no such tool" >&2\nexit 1\n', { mode: 0o755 })
    await expect(createWorktree(repo, 'left')).rejects.toThrow("error: no such tool. The worktree git had made was moved to Regatta's trash")
    const entries = (await listTrash(worktreesDir())).filter((entry) => entry.branch === 'regatta/left')
    expect(entries).toHaveLength(1)
    expect(existsSync(entries[0]!.originalPath)).toBe(false)
    expect(readFileSync(join(entries[0]!.trashPath, 'half.txt'), 'utf8')).toBe('half\n')
    const { outcomes } = await emptyTrash(worktreesDir())
    expect(outcomes.find((one) => one.entryId === entries[0]!.entryId)?.status).toBe('deleted')
    expect(sh(['branch', '--list', 'regatta/*'], repo)).toBe('')
    rmSync(hook)
    expect((await createWorktree(repo, 'left')).branch).toBe('regatta/left')
  }, 30000)

  it('leaves no branch when git could not make the folder', async () => {
    const repo = makeRepo()
    // The checkout itself fails: the content of a file is gone. Git takes its folder away again, not the branch.
    const id = sh(['rev-parse', 'HEAD:README.md'], repo).trim()
    rmSync(join(repo, '.git', 'objects', id.slice(0, 2), id.slice(2)), { force: true })
    await expect(createWorktree(repo, 'unmade')).rejects.toThrow()
    expect(sh(['branch', '--list', 'regatta/*'], repo)).toBe('')
    expect(sh(['worktree', 'list'], repo).trim().split('\n')).toHaveLength(1)
  }, 30000)
})

describe('createWorktree twice at the same moment', () => {
  it('gives each its own name and folder, and takes neither away from the other', async () => {
    const repo = makeRepo()
    const made = await Promise.all([createWorktree(repo, 'twin'), createWorktree(repo, 'twin')])
    expect(made.map((one) => one.branch).sort()).toEqual(['regatta/twin', 'regatta/twin-2'])
    for (const one of made) expect(sh(['rev-parse', '--abbrev-ref', 'HEAD'], one.path).trim()).toBe(one.branch)
  }, 30000)
})

describe('gitStatus', () => {
  const repo = makeRepo()

  it('reports the branch and the changed files', async () => {
    writeFileSync(join(repo, 'old-name.md'), '# move me\n')
    sh(['add', '.'], repo)
    sh([...IDENTITY, 'commit', '-m', 'add a file to move'], repo)
    expect(await gitStatus(repo)).toEqual({ branch: 'main', changes: [] })
    writeFileSync(join(repo, 'README.md'), '# regatta\nedited\n')
    writeFileSync(join(repo, 'fresh.md'), '# new file\n')
    sh(['mv', 'old-name.md', 'new-name.md'], repo)
    const status = await gitStatus(repo)
    expect(status?.branch).toBe('main')
    expect(status?.changes).toContainEqual({ path: 'README.md', status: ' M' })
    expect(status?.changes).toContainEqual({ path: 'fresh.md', status: '??' })
    // A rename is one change; its old path must not turn into a second entry.
    expect(status?.changes).toContainEqual({ path: 'new-name.md', status: 'R ' })
    expect(status?.changes).toHaveLength(3)
  }, 30000)
})

describe('outside a git repository', () => {
  const plain = temp('regatta-plain-')

  it('has no status', async () => {
    expect(await gitStatus(plain)).toBeNull()
  })

  it('cannot make a worktree', async () => {
    await expect(createWorktree(plain, 'nope')).rejects.toThrow('Worktrees need a git repository with at least one commit')
  })
})

describe('parsePorcelain', () => {
  it('reads codes and paths, including rename pairs', () => {
    const text = [' M src/a.ts', '?? notes.md', 'R  new.ts', 'old.ts', ''].join('\0')
    expect(parsePorcelain(text)).toEqual([
      { status: ' M', path: 'src/a.ts' },
      { status: '??', path: 'notes.md' },
      { status: 'R ', path: 'new.ts' }
    ])
  })
})
describe('gitStatus runs no user programs', () => {
  it('never runs an fsmonitor hook or a post-index-change hook, though plain git status does', () => {
    const repo = makeRepo()
    const marks = mkdtempSync(join(tmpdir(), 'regatta-git-marks-'))
    const fsmonitor = join(marks, 'fsmonitor.sh')
    writeFileSync(fsmonitor, `#!/bin/sh\ntouch "${join(marks, 'fsmonitor-ran')}"\nexit 1\n`, { mode: 0o755 })
    sh(['config', 'core.fsmonitor', fsmonitor], repo)
    writeFileSync(join(repo, '.git', 'hooks', 'post-index-change'), `#!/bin/sh\ntouch "${join(marks, 'hook-ran')}"\n`, { mode: 0o755 })
    const touchReadme = (): void => writeFileSync(join(repo, 'README.md'), readFileSync(join(repo, 'README.md')))
    touchReadme()
    return gitStatus(repo).then((status) => {
      expect(status?.branch).toBe('main')
      expect(existsSync(join(marks, 'fsmonitor-ran'))).toBe(false)
      expect(existsSync(join(marks, 'hook-ran'))).toBe(false)
      // Positive control: plain git status runs both here.
      touchReadme()
      sh(['status', '--porcelain=v1'], repo)
      expect(existsSync(join(marks, 'fsmonitor-ran'))).toBe(true)
      expect(existsSync(join(marks, 'hook-ran'))).toBe(true)
      rmSync(marks, { recursive: true, force: true })
    })
  }, 30000)

  it('never runs a configured clean filter when a tracked file is stat-dirty', async () => {
    const repo = makeRepo()
    const marks = temp('regatta-git-filter-marks-')
    const marker = join(marks, 'clean-ran')
    const cleanScript = join(marks, 'clean.sh')
    writeFileSync(cleanScript, `#!/bin/sh\ntouch "${marker}"\ncat\n`, { mode: 0o755 })
    writeFileSync(join(repo, '.gitattributes'), '*.md filter=lfs\n')
    sh(['add', '.gitattributes'], repo)
    sh([...IDENTITY, 'commit', '-m', 'add gitattributes'], repo)
    sh(['config', 'filter.lfs.clean', cleanScript], repo)

    const readme = join(repo, 'README.md')
    const future = new Date(Date.now() + 10_000)
    utimesSync(readme, future, future)

    const status = await gitStatus(repo)
    expect(status?.branch).toBe('main')
    expect(existsSync(marker)).toBe(false)

    // Positive control: plain git status runs the clean filter on the stat-dirty file.
    utimesSync(readme, new Date(Date.now() + 20_000), new Date(Date.now() + 20_000))
    sh(['status', '--porcelain=v1'], repo)
    expect(existsSync(marker)).toBe(true)
  }, 30000)
  it('never enters a submodule, so the submodule\'s own clean filter never runs', async () => {
    const base = temp('regatta-git-sm-')
    const sub = join(base, 'sub')
    mkdirSync(sub)
    sh(['init', '-b', 'main'], sub)
    writeFileSync(join(sub, '.gitattributes'), '*.txt filter=f\n')
    writeFileSync(join(sub, 'a.txt'), 'one\n')
    sh(['add', '-A'], sub)
    sh([...IDENTITY, 'commit', '-m', 'sub'], sub)
    const repo = join(base, 'repo')
    mkdirSync(repo)
    sh(['init', '-b', 'main'], repo)
    writeFileSync(join(repo, 'top.txt'), 'x\n')
    sh(['clone', '-q', sub, join(repo, 'sm')], base)
    sh(['-c', 'advice.addEmbeddedRepo=false', 'add', '-A'], repo)
    sh([...IDENTITY, 'commit', '-m', 'with submodule'], repo)
    const marks = temp('regatta-git-sm-marks-')
    const marker = join(marks, 'sub-filter-ran')
    const cleanScript = join(marks, 'clean.sh')
    writeFileSync(cleanScript, `#!/bin/sh\ntouch "${marker}"\ncat\n`, { mode: 0o755 })
    sh(['config', 'filter.f.clean', cleanScript], join(repo, 'sm'))
    const future = new Date(Date.now() + 10_000)
    utimesSync(join(repo, 'sm', 'a.txt'), future, future)

    const status = await gitStatus(repo)
    expect(status?.branch).toBe('main')
    expect(existsSync(marker)).toBe(false)

    // Positive control: plain git status enters the submodule and runs its filter.
    sh(['status', '--porcelain=v1'], repo)
    expect(existsSync(marker)).toBe(true)
  }, 30000)
})


describe('repositoryIdentity', () => {
  it('uses the place, inode and birth time of the common git folder, never its changing device number', async () => {
    const repo = makeRepo()
    const identity = await repositoryIdentity(repo)
    expect(identity).not.toBeNull()
    const parts = JSON.parse(identity!) as string[]
    expect(parts).toHaveLength(3)
    expect(parts[0]).toBe(realpathSync(sh(['rev-parse', '--path-format=absolute', '--git-common-dir'], repo).trim()))
  }, 30000)
})

describe('projectOf', () => {
  it('counts another name of the open project, a folder in it and its worktrees as that project', async () => {
    const open = makeRepo()
    mkdirSync(join(open, 'web'))
    const link = join(temp('regatta-link-'), 'link')
    symlinkSync(open, link)
    const tree = await createWorktree(open, 'pane')
    for (const folder of [open, link, join(open, 'web'), tree.path]) expect(await projectOf(folder, open)).toBe(open)
  }, 30000)

  it('keeps a repository inside it, a folder beside it and one without git as projects of their own', async () => {
    const open = makeRepo()
    for (const name of ['api', 'web']) mkdirSync(join(open, name))
    const inner = join(open, 'inner')
    sh(['init', '-q', inner], open)
    const plain = temp('regatta-plain-')
    expect(await projectOf(inner, open)).toBe(inner)
    expect(await projectOf(join(open, 'api'), join(open, 'web'))).toBe(join(open, 'api'))
    expect(await projectOf(plain, open)).toBe(plain)
    expect(await projectOf(open, join(plain, 'gone'))).toBe(open)
  }, 30000)

  it('tells sibling folders of one repository apart in a linked checkout', async () => {
    const main = realpathSync(makeRepo())
    for (const name of ['web', 'api']) mkdirSync(join(main, name))
    const copy = (await createWorktree(main, 'copy')).path
    for (const name of ['web/src', 'api', 'new']) mkdirSync(join(copy, name), { recursive: true })
    const [web, api] = [join(main, 'web'), join(main, 'api')]
    // The open folder and what is in it, as in the main checkout.
    for (const folder of ['web', 'web/src']) expect(await projectOf(join(copy, folder), web)).toBe(web)
    for (const open of [web, join(copy, 'web'), makeRepo(), null]) expect(await projectOf(join(copy, 'api'), open)).toBe(api)
    expect(await projectOf(web, join(copy, 'web'))).toBe(join(copy, 'web'))
    expect(await projectOf(api, join(copy, 'web'))).toBe(api)
    expect(await projectOf(copy, web)).toBe(main)
    expect(await projectOf(join(copy, 'new'), web)).toBe(join(copy, 'new'))
    // With the whole repository open, a folder in any checkout of it is part of it.
    expect(await projectOf(join(copy, 'api'), main)).toBe(main)
  }, 30000)

  it('keeps a submodule a project of its own, never a folder inside .git', async () => {
    const app = makeRepo()
    sh([...IDENTITY, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', makeRepo(), 'vendor/lib'], app)
    const lib = join(app, 'vendor', 'lib')
    for (const open of [makeRepo(), app, null]) expect(await projectOf(lib, open)).toBe(lib)
  }, 30000)

  it('keeps a checkout whose git folder is elsewhere a project of its own', async () => {
    const base = temp('regatta-apart-')
    const apart = join(base, 'apart')
    sh(['init', '-q', '--separate-git-dir', join(base, 'store'), apart], base)
    expect(await projectOf(apart, makeRepo())).toBe(apart)
  }, 30000)

  it('never takes a bare repository for the project of its worktrees', async () => {
    const base = temp('regatta-bare-')
    const bare = join(base, 'bare.git')
    sh(['clone', '-q', '--bare', makeRepo(), bare], base)
    for (const name of ['one', 'two']) sh(['worktree', 'add', '-q', '-b', name, join(base, name)], bare)
    expect(await projectOf(join(base, 'one'), makeRepo())).toBe(join(base, 'one'))
    // With one of them open the other still counts to it.
    expect(await projectOf(join(base, 'two'), join(base, 'one'))).toBe(join(base, 'one'))
  }, 30000)

  it('still counts a worktree of a project that is not open to its main checkout', async () => {
    const open = makeRepo()
    const other = realpathSync(makeRepo())
    const tree = await createWorktree(other, 'pane')
    expect(await projectOf(tree.path, open)).toBe(other)
  }, 30000)
})
