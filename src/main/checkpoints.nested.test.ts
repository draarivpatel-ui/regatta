// A git repository inside the folder of an agent. Checkpoints never record its files, so a step that changed them says so.

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { leftOutFiles, unseenSentence, type CheckpointStep } from '../shared/checkpoints'
import { Checkpoints, type CheckpointsDeps } from './checkpoints'

vi.setConfig({ testTimeout: 60_000 })

const cleanup: string[] = []
function temp(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'regatta-nested-')))
  cleanup.push(dir)
  return dir
}
afterAll(() => {
  for (const dir of cleanup) rmSync(dir, { recursive: true, force: true })
})

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false', '-c', 'protocol.file.allow=always', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })

/** A repository with one commit that holds `src/a.txt`, and one file git does not know yet. */
function repository(dir: string): string {
  mkdirSync(join(dir, 'src'), { recursive: true })
  git(dir, 'init', '-q')
  writeFileSync(join(dir, 'src', 'a.txt'), 'committed\n')
  git(dir, 'add', '.')
  git(dir, 'commit', '-q', '-m', 'one')
  writeFileSync(join(dir, 'draft.txt'), 'only copy\n')
  return dir
}

/** A folder with `page.txt`, and the repository `inner` in it. */
function project(): { cwd: string; inner: string } {
  const cwd = temp()
  writeFileSync(join(cwd, 'page.txt'), 'before\n')
  return { cwd, inner: repository(join(cwd, 'inner')) }
}

function make(base = temp(), extra: Partial<CheckpointsDeps> = {}) {
  return new Checkpoints({ baseDir: () => base, emitChanged: () => {}, log: () => {}, retryDelayMs: 1, ...extra })
}

let turns = 0
/** One turn. The step it left, if there is one. */
async function turn(c: Checkpoints, cwd: string, work: () => void): Promise<CheckpointStep | undefined> {
  const label = `turn ${++turns}`
  await c.stepStart('s1', 'fake', cwd, label)
  work()
  await c.stepEnd('s1')
  return c.list('s1').find((s) => s.label === label)
}

/** Every file below a folder with its content and the time it was changed. */
function contents(dir: string): Record<string, string> {
  const all: Record<string, string> = {}
  for (const entry of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue
    const file = join(entry.parentPath, entry.name)
    all[file.slice(dir.length + 1)] = `${lstatSync(file).mtimeMs} ${readFileSync(file).toString('base64')}`
  }
  return all
}

const INNER = { text: 'inner/ (a git repository of its own)', count: 1 }

describe('a git repository in the folder', () => {
  it.each<[string, (inner: string) => void]>([
    ['a file it has committed', (inner) => writeFileSync(join(inner, 'src', 'a.txt'), 'agent\n')],
    ['a file git does not know there', (inner) => writeFileSync(join(inner, 'draft.txt'), 'agent\n')],
    ['a new file', (inner) => writeFileSync(join(inner, 'new.txt'), 'agent\n')],
    ['a removed file', (inner) => rmSync(join(inner, 'draft.txt'))],
    ['a commit of what was there', (inner) => { git(inner, 'add', '.'); git(inner, 'commit', '-q', '-m', 'two') }],
    ['the whole repository, removed', (inner) => rmSync(inner, { recursive: true })]
  ])('is named when the step changed something in it: %s', async (_, change) => {
    const { cwd, inner } = project()
    const base = temp()
    const c = make(base)
    const step = await turn(c, cwd, () => {
      writeFileSync(join(cwd, 'page.txt'), 'agent\n')
      change(inner)
    })
    expect(leftOutFiles(step!)).toEqual(INNER)
    // Still there after a restart.
    expect(leftOutFiles(make(base).list('s1')[0]!)).toEqual(INNER)
    const after = existsSync(inner) ? contents(inner) : null
    expect((await c.rollback(step!.id)).verified).toBe(true)
    expect(readFileSync(join(cwd, 'page.txt'), 'utf8')).toBe('before\n')
    expect(existsSync(inner) ? contents(inner) : null).toEqual(after)
  })

  it('does not pass for a turn that changed nothing when all the work was in it', async () => {
    const { cwd, inner } = project()
    const c = make()
    const step = await turn(c, cwd, () => writeFileSync(join(inner, 'src', 'a.txt'), 'agent\n'))
    expect(step).toMatchObject({
      files: [],
      skippedChanged: 1,
      blockedReason: 'This turn is not protected: only changes to excluded files were detected, inner/ (a git repository of its own)'
    })
    expect((await c.rollback(step!.id)).refused).toContain('This turn is not protected')
    expect(readFileSync(join(inner, 'src', 'a.txt'), 'utf8')).toBe('agent\n')
  })

  it('says nothing when nothing in it changed, also when git only looked at it', async () => {
    const { cwd, inner } = project()
    const c = make()
    expect(await turn(c, cwd, () => void git(inner, 'status'))).toBeUndefined()
    const step = await turn(c, cwd, () => writeFileSync(join(cwd, 'page.txt'), 'agent\n'))
    expect(leftOutFiles(step!)).toBeNull()
  })

  it('is found again in every turn, not only in the first', async () => {
    const { cwd, inner } = project()
    const c = make()
    for (const text of ['one', 'two', 'three']) {
      const step = await turn(c, cwd, () => {
        writeFileSync(join(cwd, 'page.txt'), text)
        writeFileSync(join(inner, 'draft.txt'), text)
      })
      expect(leftOutFiles(step!)).toEqual(INNER)
    }
  })

  it('counts as well as a submodule, one inside another, a linked worktree, a new clone and an ignored folder', async () => {
    const lib = repository(temp())
    const mid = repository(temp())
    git(mid, 'submodule', 'add', '-q', lib, 'lib')
    git(mid, 'commit', '-q', '-m', 'lib')
    const cwd = repository(temp())
    git(cwd, 'submodule', 'add', '-q', mid, 'mid')
    git(cwd, 'submodule', 'update', '-q', '--init', '--recursive')
    writeFileSync(join(cwd, '.gitignore'), '/hidden/\n')
    repository(join(cwd, 'hidden'))
    git(cwd, 'worktree', 'add', '-q', 'tree')
    const c = make()
    const named = async (work: () => void): Promise<string | undefined> => leftOutFiles((await turn(c, cwd, work)) ?? {})?.text
    expect(await named(() => {})).toBeUndefined()
    expect(await named(() => writeFileSync(join(cwd, 'mid', 'src', 'a.txt'), 'agent\n'))).toBe('mid/ (a git repository of its own)')
    expect(await named(() => writeFileSync(join(cwd, 'mid', 'lib', 'src', 'a.txt'), 'agent\n'))).toBe('mid/ (a git repository of its own)')
    expect(await named(() => writeFileSync(join(cwd, 'tree', 'src', 'a.txt'), 'agent\n'))).toBe('tree/ (a git repository of its own)')
    expect(await named(() => writeFileSync(join(cwd, 'hidden', 'src', 'a.txt'), 'agent\n'))).toBe('hidden/ (a git repository of its own)')
    expect(await named(() => git(cwd, 'clone', '-q', lib, 'fresh'))).toBe('fresh/ (a git repository of its own)')
    expect(await named(() => {})).toBeUndefined()
  })

  it('has the same index, refs, stash and files after a step, its roll back and its redo', async () => {
    const { cwd, inner } = project()
    writeFileSync(join(inner, 'src', 'a.txt'), 'stashed\n')
    git(inner, 'stash')
    // Staged, and changed again: a git that refreshes the index would write it.
    appendFileSync(join(inner, 'src', 'a.txt'), 'staged\n')
    git(inner, 'add', 'src/a.txt')
    appendFileSync(join(inner, 'src', 'a.txt'), 'not staged\n')
    const before = contents(inner)
    const c = make()
    const step = await turn(c, cwd, () => writeFileSync(join(cwd, 'page.txt'), 'agent\n'))
    await c.rollback(step!.id)
    await c.redo(step!.id)
    expect(contents(inner)).toEqual(before)
  })

  it('keeps its files when the step made it a plain folder and is rolled back', async () => {
    const { cwd, inner } = project()
    const c = make()
    const step = await turn(c, cwd, () => {
      writeFileSync(join(cwd, 'page.txt'), 'agent\n')
      renameSync(join(inner, '.git'), join(temp(), 'moved.git'))
    })
    const before = contents(inner)
    await c.rollback(step!.id)
    expect(readFileSync(join(cwd, 'page.txt'), 'utf8')).toBe('before\n')
    // They were there before the step, and no checkpoint holds what they were.
    expect(contents(inner)).toEqual(before)
    expect(leftOutFiles(step!)).toEqual(INNER)
  })

  /** Both agents work at the same time: `first` begins. What each step left. */
  async function together(c: Checkpoints, cwd: string, inner: string, work: () => void, first: 'outer' | 'inner' = 'outer') {
    const begin = { outer: () => c.stepStart('outer', 'fake', cwd, 'outer work'), inner: () => c.stepStart('inner', 'fake', inner, 'inner work') }
    await begin[first]()
    await begin[first === 'outer' ? 'inner' : 'outer']()
    work()
    await c.stepEnd('inner')
    await c.stepEnd('outer')
    const step = (id: string, label: string): CheckpointStep => c.list(id).find((s) => s.label === label)!
    return { outer: step('outer', 'outer work'), inner: step('inner', 'inner work') }
  }

  it('rolls the folder back while an agent works in its repository, and leaves that work alone', async () => {
    const { cwd, inner } = project()
    const c = make()
    const steps = await together(c, cwd, inner, () => {
      writeFileSync(join(cwd, 'page.txt'), 'outer agent\n')
      writeFileSync(join(inner, 'draft.txt'), 'inner agent\n')
    })
    expect(steps.outer.shared).not.toBe(true)
    await c.stepStart('inner', 'fake', inner, 'inner keeps working')
    expect((await c.rollback(steps.outer.id)).verified).toBe(true)
    await c.stepEnd('inner')
    expect(readFileSync(join(cwd, 'page.txt'), 'utf8')).toBe('before\n')
    expect(readFileSync(join(inner, 'draft.txt'), 'utf8')).toBe('inner agent\n')
  })

  it('warns in preview and result when overlapping inner work leaves outside files hard to attribute', async () => {
    const { cwd, inner } = project()
    const base = temp()
    const c = make(base)
    const steps = await together(c, cwd, inner, () => {
      writeFileSync(join(cwd, 'page.txt'), 'outer agent\n')
      mkdirSync(join(cwd, 'public'), { recursive: true })
      writeFileSync(join(cwd, 'public', 'widget.js'), 'perhaps the inner build\n')
      writeFileSync(join(inner, 'draft.txt'), 'inner agent\n')
    })
    expect(steps.outer.shared).not.toBe(true)
    const reloaded = make(base)
    const preview = await reloaded.preview(steps.outer.id)
    expect.soft(preview.innerWork).toBe('Another agent worked in inner/ at the same time. Some files below may be its work, such as build output. Check the file list before you roll back.')
    expect(preview.files.find((f) => f.path === 'public/widget.js')).toMatchObject({ action: 'rewound', note: 'will be deleted' })
    const refused = await reloaded.rollback(steps.outer.id, false, false, [])
    expect(refused.refused).toBeTruthy()
    expect.soft(refused.innerWork).toBeUndefined()
    const result = await reloaded.rollback(steps.outer.id)
    expect.soft(result.innerWork).toBe('Some of these files may have been the work of the agent in inner/, and Redo brings them back.')
    expect(result.verified).toBe(true)
    expect(existsSync(join(cwd, 'public', 'widget.js'))).toBe(false)
    expect(readFileSync(join(inner, 'draft.txt'), 'utf8')).toBe('inner agent\n')
    const redo = await reloaded.redo(steps.outer.id)
    expect(redo.innerWork).toBeUndefined()
    expect(readFileSync(join(cwd, 'public', 'widget.js'), 'utf8')).toBe('perhaps the inner build\n')
  })

  it.each([false, true])('does not count an unanswered key as inner work (outer ended first: %s)', async (outerFirst) => {
    const { cwd, inner } = project()
    const base = temp()
    const c = make(base)
    await c.stepStart('outer', 'fake', cwd, 'outer work')
    await c.stepStart('inner', 'fake', inner, 'key', true)
    writeFileSync(join(cwd, 'page.txt'), 'outer agent\n')
    if (outerFirst) await c.stepEnd('outer')
    await c.stepEnd('inner', true)
    if (!outerFirst) await c.stepEnd('outer')
    const preview = await make(base).preview(c.list('outer')[0]!.id)
    expect(preview.refused).toBeUndefined()
    expect(preview.innerWork).toBeUndefined()
  })

  it('does not count an unanswered key that arrived while the outer end snapshot was pending', async () => {
    const { cwd, inner } = project()
    const base = temp()
    const c = make(base)
    await c.stepStart('outer', 'fake', cwd, 'outer work')
    writeFileSync(join(cwd, 'page.txt'), 'outer agent\n')
    const key = (path: string): string => createHash('sha1').update(path).digest('hex').slice(0, 12)
    const queues = c as unknown as { queueFor(store: string): { enqueue(task: () => Promise<void>): Promise<void> } }
    let go = (): void => undefined
    const blocker = queues.queueFor(join(realpathSync(base), key(cwd))).enqueue(() => new Promise<void>((done) => (go = done)))
    const ending = c.stepEnd('outer')
    await c.stepStart('inner', 'fake', inner, 'key', true)
    go()
    await blocker
    await ending
    await c.stepEnd('inner', true)

    const preview = await make(base).preview(c.list('outer')[0]!.id)
    expect(preview.refused).toBeUndefined()
    expect(preview.innerWork).toBeUndefined()
  })

  it('keeps a confirmed inner warning when a later key in the same repository is no answer', async () => {
    const { cwd, inner } = project()
    const c = make()
    await c.stepStart('outer', 'fake', cwd, 'outer work')
    await c.stepStart('inner', 'fake', inner, 'answer', true)
    c.stepAnswered('inner')
    writeFileSync(join(inner, 'draft.txt'), 'inner agent\n')
    await c.stepEnd('inner')
    await c.stepStart('inner', 'fake', inner, 'key', true)
    await c.stepEnd('inner', true)
    writeFileSync(join(cwd, 'page.txt'), 'outer agent\n')
    await c.stepEnd('outer')
    expect((await c.preview(c.list('outer')[0]!.id)).innerWork).toContain('inner/')
  })

  it('uses the plural when agents in several inner repositories overlapped', async () => {
    const { cwd, inner } = project()
    const other = repository(join(cwd, 'other'))
    const c = make()
    await c.stepStart('outer', 'fake', cwd, 'outer work')
    await c.stepStart('inner', 'fake', inner, 'inner work')
    await c.stepStart('other', 'fake', other, 'other work')
    writeFileSync(join(cwd, 'page.txt'), 'outer agent\n')
    writeFileSync(join(inner, 'draft.txt'), 'inner agent\n')
    writeFileSync(join(other, 'draft.txt'), 'other agent\n')
    await c.stepEnd('inner')
    await c.stepEnd('other')
    await c.stepEnd('outer')

    const step = c.list('outer')[0]!
    expect((await c.preview(step.id)).innerWork).toBe('Other agents worked in inner/ and other/ at the same time. Some files below may be their work, such as build output. Check the file list before you roll back.')
    expect((await c.rollback(step.id)).innerWork).toBe('Some of these files may have been the work of the agents in inner/ and other/, and Redo brings them back.')
  })

  it('rolls the repository back while the agent of the folder works on something new', async () => {
    const { cwd, inner } = project()
    const c = make()
    await c.stepStart('inner', 'fake', inner, 'inner work')
    writeFileSync(join(inner, 'draft.txt'), 'inner agent\n')
    await c.stepEnd('inner')
    await c.stepStart('outer', 'fake', cwd, 'outer work')
    expect((await c.rollback(c.list('inner')[0]!.id)).verified).toBe(true)
    await c.stepEnd('outer')
    expect(readFileSync(join(inner, 'draft.txt'), 'utf8')).toBe('only copy\n')
  })

  it.each(['outer', 'inner'] as const)('does not take back what the agent of the folder wrote in the repository meanwhile (%s began first)', async (first) => {
    const { cwd, inner } = project()
    const base = temp()
    const c = make(base)
    const steps = await together(c, cwd, inner, () => {
      writeFileSync(join(inner, 'src', 'a.txt'), 'inner agent\n')
      writeFileSync(join(inner, 'draft.txt'), 'outer agent\n')
    }, first)
    expect((await c.rollback(steps.inner.id)).refused).toContain('cannot tell whose changes are whose')
    expect((await make(base).rollback(steps.inner.id)).refused).toContain('cannot tell whose changes are whose')
    expect(readFileSync(join(inner, 'draft.txt'), 'utf8')).toBe('outer agent\n')
  })

  it.each<[string, (inner: string) => void]>([
    ['was made one after the folder was recorded', (inner) => { git(inner, 'init', '-q'); git(inner, 'add', '.'); git(inner, 'commit', '-q', '-m', 'one') }],
    ['only has an empty .git folder', (inner) => mkdirSync(join(inner, '.git'))],
    ['only has a .git file that leads nowhere', (inner) => writeFileSync(join(inner, '.git'), 'gitdir: /nowhere/at/all\n')]
  ])('shares its files with the folder when it %s', async (_, mark) => {
    const cwd = temp()
    const inner = join(cwd, 'inner')
    mkdirSync(inner)
    writeFileSync(join(cwd, 'page.txt'), 'before\n')
    writeFileSync(join(inner, 'draft.txt'), 'before\n')
    const c = make()
    await turn(c, cwd, () => writeFileSync(join(cwd, 'page.txt'), 'first\n'))
    mark(inner)
    const steps = await together(c, cwd, inner, () => {
      writeFileSync(join(cwd, 'page.txt'), 'outer agent\n')
      writeFileSync(join(inner, 'draft.txt'), 'inner agent\n')
    }, 'inner')
    rmSync(join(inner, '.git'), { recursive: true })
    expect((await c.rollback(steps.outer.id)).refused).toContain('cannot tell whose changes are whose')
    expect(readFileSync(join(inner, 'draft.txt'), 'utf8')).toBe('inner agent\n')
  })

  it('shares what an agent in a folder of the repository writes beside that folder, when the folder around it holds those files', async () => {
    const cwd = temp()
    const inner = join(cwd, 'inner')
    mkdirSync(join(inner, 'web'), { recursive: true })
    writeFileSync(join(cwd, 'page.txt'), 'before\n')
    writeFileSync(join(inner, 'draft.txt'), 'before\n')
    const c = make()
    await turn(c, cwd, () => writeFileSync(join(cwd, 'page.txt'), 'first\n'))
    git(inner, 'init', '-q')
    const steps = await together(c, cwd, join(inner, 'web'), () => {
      writeFileSync(join(cwd, 'page.txt'), 'outer agent\n')
      writeFileSync(join(inner, 'draft.txt'), 'inner agent\n')
    })
    rmSync(join(inner, '.git'), { recursive: true })
    expect((await c.rollback(steps.outer.id)).refused).toContain('cannot tell whose changes are whose')
    expect(readFileSync(join(inner, 'draft.txt'), 'utf8')).toBe('inner agent\n')
  })

  it('does not count an agent that was done, or had not begun, while a last snapshot is taken', async () => {
    const { cwd, inner } = project()
    const c = make()
    await c.stepStart('outer', 'fake', cwd, 'outer work')
    writeFileSync(join(cwd, 'page.txt'), 'outer agent\n')
    const outerEnds = c.stepEnd('outer')
    await c.stepStart('inner', 'fake', inner, 'inner work')
    writeFileSync(join(inner, 'draft.txt'), 'inner agent\n')
    await outerEnds
    const innerEnds = c.stepEnd('inner')
    const outerStarts = c.stepStart('outer', 'fake', cwd, 'outer again')
    await innerEnds
    await outerStarts
    expect((await c.rollback(c.list('inner')[0]!.id)).verified).toBe(true)
    await c.stepEnd('outer')
    expect((await c.rollback(c.list('outer').find((s) => s.label === 'outer work')!.id)).verified).toBe(true)
  })

  it('counts an agent that was let run before a last snapshot was taken', async () => {
    const { cwd, inner } = project()
    const c = make()
    await c.stepStart('inner', 'fake', inner, 'inner work')
    writeFileSync(join(inner, 'draft.txt'), 'inner agent\n')
    const ends = c.stepEnd('inner')
    const starts = c.stepStart('outer', 'fake', cwd, 'outer work')
    c.markUnprotected('outer', 'let run')
    writeFileSync(join(inner, 'draft.txt'), 'outer agent\n')
    await ends
    await starts
    expect((await c.rollback(c.list('inner')[0]!.id)).refused).toContain('cannot tell whose changes are whose')
    await c.stepEnd('outer')
    expect(readFileSync(join(inner, 'draft.txt'), 'utf8')).toBe('outer agent\n')
  })

  it('settles a key that may have been an answer the same way', async () => {
    const { cwd, inner } = project()
    const base = temp()
    const c = make(base)
    await c.stepStart('inner', 'fake', inner, 'an answer?', true)
    await c.stepStart('outer', 'fake', cwd, 'outer work')
    writeFileSync(join(cwd, 'page.txt'), 'outer agent\n')
    writeFileSync(join(inner, 'draft.txt'), 'inner agent\n')
    await c.stepEnd('outer')
    c.stepAnswered('inner')
    await c.stepEnd('inner')
    expect(c.list('inner')[0]!.shared).toBe(true)
    // Also after a restart: nothing is left open about it.
    expect((await make(base).rollback(c.list('outer')[0]!.id)).verified).toBe(true)
    expect(readFileSync(join(inner, 'draft.txt'), 'utf8')).toBe('inner agent\n')
  })

  // A repository that was folded into the project, or moved away: its files can be anywhere by now.
  it.each<[string, (inner: string) => string]>([
    ['its .git taken away and the folder renamed', (inner) => { renameSync(join(inner, '.git'), join(temp(), 'history')); renameSync(inner, join(inner, '..', 'library')); return join(inner, '..', 'library') }],
    ['only its .git taken away', (inner) => { renameSync(join(inner, '.git'), join(temp(), 'history')); return inner }],
    ['its folder renamed, .git and all', (inner) => { renameSync(inner, join(inner, '..', 'library')); return join(inner, '..', 'library') }],
    ['its folder renamed and a new repository in its place', (inner) => {
      const library = join(inner, '..', 'library')
      renameSync(join(inner, '.git'), join(temp(), 'history'))
      renameSync(inner, library)
      repository(inner)
      return library
    }],
    ['its folder moved out of the project', (inner) => { const away = join(temp(), 'inner'); renameSync(inner, away); return away }]
  ])('shares the step of the folder when the repository of the other agent is not where it was: %s', async (_, move) => {
    const { cwd, inner } = project()
    const base = temp()
    const c = make(base)
    let now = inner
    await c.stepStart('outer', 'fake', cwd, 'outer work')
    await c.stepStart('inner', 'fake', inner, 'inner work')
    writeFileSync(join(cwd, 'page.txt'), 'outer agent\n')
    writeFileSync(join(inner, 'note.txt'), 'inner agent\n')
    await c.stepEnd('inner')
    now = move(inner)
    await c.stepEnd('outer')
    const step = c.list('outer').find((s) => s.label === 'outer work')!
    expect(step.shared).toBe(true)
    for (const one of [c, make(base)]) expect((await one.rollback(step.id)).refused).toContain('cannot tell whose changes are whose')
    expect(readFileSync(join(cwd, 'page.txt'), 'utf8')).toBe('outer agent\n')
    expect(readFileSync(join(now, 'note.txt'), 'utf8')).toBe('inner agent\n')
  })

  it('still rolls the step of the folder back and redoes it when the repository moves later, or has a new history', async () => {
    const { cwd, inner } = project()
    const c = make()
    await c.stepStart('outer', 'fake', cwd, 'outer work')
    await c.stepStart('inner', 'fake', inner, 'inner work')
    writeFileSync(join(cwd, 'page.txt'), 'outer agent\n')
    writeFileSync(join(inner, 'note.txt'), 'inner agent\n')
    await c.stepEnd('inner')
    rmSync(join(inner, '.git'), { recursive: true })
    git(inner, 'init', '-q')
    await c.stepEnd('outer')
    const step = c.list('outer').find((s) => s.label === 'outer work')!
    expect(step.shared).not.toBe(true)
    const library = join(cwd, 'library')
    renameSync(inner, library)
    expect((await c.rollback(step.id)).verified).toBe(true)
    expect(readFileSync(join(cwd, 'page.txt'), 'utf8')).toBe('before\n')
    expect((await c.redo(step.id)).verified).toBe(true)
    expect(readFileSync(join(cwd, 'page.txt'), 'utf8')).toBe('outer agent\n')
    expect(readFileSync(join(library, 'note.txt'), 'utf8')).toBe('inner agent\n')
  })

  it('still keeps overlapping steps shared in a plain folder inside it', async () => {
    const { cwd } = project()
    const plain = join(cwd, 'plain')
    mkdirSync(plain)
    writeFileSync(join(cwd, 'same.txt'), 'outer before\n')
    writeFileSync(join(plain, 'same.txt'), 'plain before\n')
    const c = make()
    await c.stepStart('outer-pane', 'fake', cwd, 'outer work')
    writeFileSync(join(cwd, 'same.txt'), 'outer after\n')
    await c.stepStart('plain-pane', 'fake', plain, 'plain work')
    writeFileSync(join(plain, 'same.txt'), 'plain after\n')
    await c.stepEnd('plain-pane')
    await c.stepEnd('outer-pane')
    const outerStep = c.list('outer-pane').find((step) => step.label === 'outer work')!
    const plainStep = c.list('plain-pane').find((step) => step.label === 'plain work')!
    expect(outerStep.shared).toBe(true)
    expect(plainStep.shared).toBe(true)
    expect((await c.rollback(plainStep.id)).refused).toContain('cannot tell whose changes are whose')
    expect(readFileSync(join(plain, 'same.txt'), 'utf8')).toBe('plain after\n')
  })

})

describe('a repository in the folder that takes too long to look into', () => {
  const SAID = 'Regatta had no time to look for changes in inner/. A roll back leaves it as it is.'
  /** A git that needs longer for some commands: 20 seconds to list the files of a repository inside the folder, if nothing else is said. */
  async function withSlowGit(task: () => Promise<void>, slow = "*'ls-files -z -c -o'*) exec sleep 20;;"): Promise<void> {
    const bin = temp()
    const real = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
    writeFileSync(join(bin, 'git'), `#!/bin/sh\ncase "$*" in ${slow} esac\nexec '${real}' "$@"\n`, { mode: 0o755 })
    const before = process.env['PATH']
    process.env['PATH'] = `${bin}${delimiter}${before}`
    try {
      await task()
    } finally {
      process.env['PATH'] = before
    }
  }

  it('does not hold up the prompt, and the step is protected and says it, also after a restart', async () => {
    const { cwd, inner } = project()
    const base = temp()
    const c = make(base, { innerLookMs: 300 })
    await withSlowGit(async () => {
      const began = performance.now()
      const step = await turn(c, cwd, () => {
        writeFileSync(join(cwd, 'page.txt'), 'agent\n')
        writeFileSync(join(inner, 'draft.txt'), 'agent\n')
      })
      expect(performance.now() - began).toBeLessThan(8000)
      expect([step!.unprotected, leftOutFiles(step!), unseenSentence(step!)]).toEqual([undefined, null, SAID])
      expect(unseenSentence(make(base).list('s1')[0]!)).toBe(SAID)
      expect((await c.rollback(step!.id)).verified).toBe(true)
      expect(readFileSync(join(cwd, 'page.txt'), 'utf8')).toBe('before\n')
      // Nobody knows whether anything changed in a turn like this, so it is not called unprotected each time.
      expect(await turn(c, cwd, () => {})).toBeUndefined()
      // A commit shows without a look at the files.
      const commit = await turn(c, cwd, () => void git(inner, 'commit', '-q', '--allow-empty', '-m', 'two'))
      expect([leftOutFiles(commit!), unseenSentence(commit!)]).toEqual([INNER, null])
    })
  })

  it('is not one that only had to wait for the files of the project', async () => {
    const { cwd, inner } = project()
    git(cwd, 'init', '-q', 'new')
    const c = make(temp(), { innerLookMs: 1500 })
    await withSlowGit(
      async () => {
        for (const name of ['inner/', 'new/']) {
          const step = await turn(c, cwd, () => writeFileSync(join(name === 'new/' ? join(cwd, 'new') : inner, 'draft.txt'), 'agent\n'))
          expect(leftOutFiles(step!)?.text).toContain(name)
          expect(unseenSentence(step!)).toBeNull()
        }
      },
      "*' add '*|*'ls-files -z -m -o'*) sleep 2;;"
    )
  })

  it('is not tried again at the next prompt, and stops when the app ends', async () => {
    const { cwd } = project()
    await withSlowGit(async () => {
      const c = make(temp(), { innerLookMs: 1500 })
      await c.stepStart('s1', 'fake', cwd, 'one')
      await c.stepEnd('s1')
      const began = performance.now()
      await c.stepStart('s1', 'fake', cwd, 'two')
      expect(performance.now() - began).toBeLessThan(1500)

      const other = make(temp(), { innerLookMs: 15_000 })
      const start = other.stepStart('s1', 'fake', cwd, 'one').catch((err: Error) => err.message)
      await new Promise((r) => setTimeout(r, 2500))
      const stopped = performance.now()
      other.stop()
      expect(await start).toContain('stopped')
      expect(performance.now() - stopped).toBeLessThan(6000)
    })
  })

  it('is no change when git cannot read it, unless it could before', async () => {
    const { cwd, inner } = project()
    writeFileSync(join(cwd, '.gitignore'), 'gone/\ninner/\n')
    mkdirSync(join(cwd, 'gone'))
    writeFileSync(join(cwd, 'gone', '.git'), 'gitdir: /nowhere/at/all\n')
    const c = make()
    expect(await turn(c, cwd, () => {})).toBeUndefined()
    expect(leftOutFiles((await turn(c, cwd, () => writeFileSync(join(cwd, 'page.txt'), 'agent\n')))!)).toBeNull()
    expect(leftOutFiles((await turn(c, cwd, () => writeFileSync(join(inner, '.git', 'HEAD'), 'broken')))!)).toEqual(INNER)
  })
})
