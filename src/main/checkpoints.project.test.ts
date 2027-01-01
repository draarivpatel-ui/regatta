// The steps of a whole project: of closed panes, from before a restart, and in which order they may come off.

import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import type { CheckpointStep, RollbackResult } from '../shared/checkpoints'
import { Checkpoints, type CheckpointsDeps } from './checkpoints'

vi.setConfig({ testTimeout: 60_000 })

const cleanup: string[] = []
afterAll(() => cleanup.forEach((dir) => rmSync(dir, { recursive: true, force: true })))
function temp(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'regatta-project-')))
  cleanup.push(dir)
  return dir
}

/** Files of a folder by name, null for one that goes. */
type Files = Record<string, string | null>
const put = (cwd: string, files: Files): void => {
  for (const [name, text] of Object.entries(files)) {
    if (text === null) rmSync(join(cwd, name))
    else {
      mkdirSync(join(cwd, name, '..'), { recursive: true })
      writeFileSync(join(cwd, name), text)
    }
  }
}
const read = (cwd: string, name: string): string | null => (existsSync(join(cwd, name)) ? readFileSync(join(cwd, name), 'utf8') : null)

/** Regatta as after a start. `turn` is one step of an agent in a pane of its own, so none of them is the same session. */
function start(base: string, more: Partial<CheckpointsDeps> = {}) {
  const c = new Checkpoints({ baseDir: () => base, emitChanged: () => undefined, log: () => undefined, retryDelayMs: 1, ...more })
  const turn = async (cwd: string, label: string, files: Files): Promise<string> => {
    const pane = `pane-${label}`
    await c.stepStart(pane, 'fake', cwd, label)
    put(cwd, files)
    await c.stepEnd(pane)
    return c.list(pane).find((s) => s.label === label)!.id
  }
  return { c, turn }
}

function setup(files: Files) {
  const cwd = temp()
  const base = temp()
  put(cwd, files)
  return { cwd, base, ...start(base) }
}

const labels = (steps: CheckpointStep[]): string[] => steps.map((s) => s.label)
/** What a result says about each file, with the step that was named. */
const said = (result: RollbackResult): Record<string, string> =>
  Object.fromEntries(result.files.map((f) => [f.path, f.later ? `${f.note}: ${f.later.label}` : f.action === 'kept' ? f.note : f.action]))
const LATER = 'a later step changed it'
const key = (path: string): string => createHash('sha1').update(path).digest('hex').slice(0, 12)

const now = Date.now.bind(Date)
/** The user changes the clock of the Mac. */
const setClock = (time: () => number): void => void vi.spyOn(Date, 'now').mockImplementation(time)
afterEach(() => void vi.restoreAllMocks())

type Saved = Record<string, unknown> & { label: string }
/** The list as a version up to 0.1.7 leaves it, which keeps only the fields it knows. */
function saveAsOld(cwd: string, base: string, change: (steps: Saved[]) => Saved[] = (steps) => steps): void {
  const file = join(base, key(cwd), 'steps.json')
  const list = JSON.parse(readFileSync(file, 'utf8')) as Saved[]
  for (const step of list) for (const name of ['order', 'unsure', 'laterPaths', 'rolledBackAt', 'rolledBackOrder']) delete step[name]
  writeFileSync(file, JSON.stringify(change(list)))
}

/** Two agents at work in the folder at once. The files change under both, and neither step can be rolled back. */
async function together(c: Checkpoints, cwd: string, files: Files, agents = ['agent A', 'agent B']): Promise<void> {
  for (const name of agents) await c.stepStart(`pane-${name}`, 'fake', cwd, name)
  put(cwd, files)
  for (const name of agents) await c.stepEnd(`pane-${name}`)
}

/** A turn whose end cannot be recorded, since another git holds the index. */
async function failedTurn(c: Checkpoints, base: string, cwd: string, label: string, files: Files): Promise<void> {
  await c.stepStart(`pane-${label}`, 'fake', cwd, label)
  put(cwd, files)
  const lock = join(base, key(cwd), 'index.lock')
  writeFileSync(lock, '')
  await expect(c.stepEnd(`pane-${label}`)).rejects.toThrow()
  rmSync(lock)
}

describe('the steps of a project', () => {
  it('are those of every pane, also after a restart, newest first and of this folder only', async () => {
    const { cwd, base, turn } = setup({ page: '1' })
    await turn(cwd, 'one', { page: '2' })
    await turn(cwd, 'two', { page: '3' })
    const other = temp()
    await turn(other, 'elsewhere', { page: '1' })
    const { c } = start(base)
    expect(c.list('a new pane')).toEqual([])
    const steps = c.project(cwd)
    expect(labels(steps)).toEqual(['two', 'one'])
    expect(steps[1]).toMatchObject({ agent: 'fake', sessionId: 'pane-one', files: [{ path: 'page', added: 1, removed: 1 }], endedAt: expect.any(Number) })
    expect(labels(c.project(other))).toEqual(['elsewhere'])
    expect(c.project(temp())).toEqual([])
  })

  it('come from every store and name of the folder, each once', async () => {
    const { cwd, base, turn } = setup({ page: '1' })
    await turn(cwd, 'one', { page: '2' })
    // Another store of the same folder, as an older version made one for another spelling, and a copy of the first.
    renameSync(join(base, key(cwd)), join(base, key('older')))
    const { c, turn: next } = start(base)
    await next(cwd, 'two', { page: '3' })
    cpSync(join(base, key('older')), join(base, key('copy')), { recursive: true })
    const link = join(temp(), 'link')
    symlinkSync(cwd, link)
    expect(readdirSync(base)).toHaveLength(3)
    expect(labels(start(base).c.project(link))).toEqual(['two', 'one'])
    expect(labels(c.project(cwd))).toEqual(['two', 'one'])
  })

  it('include what was saved with other capitals', async () => {
    const parent = temp()
    mkdirSync(join(parent, 'Work'))
    if (!existsSync(join(parent, 'work'))) return
    const { base, turn } = setup({})
    await turn(join(parent, 'Work'), 'one', { page: '1' })
    const store = join(base, key(join(parent, 'Work')))
    for (const name of ['steps.json', 'cwd.txt']) writeFileSync(join(store, name), readFileSync(join(store, name), 'utf8').replaceAll('/Work', '/work'))
    expect(labels(start(base).c.project(join(parent, 'Work')))).toEqual(['one'])
  })
})

describe('an overlap while a key is undecided', () => {
  it('remembers the inner repository when it is moved and replaced before the key is settled', async () => {
    const { cwd: home, base, c } = setup({ page: 'before' })
    const inner = join(home, 'inner')
    mkdirSync(inner)
    const git = (cwd: string, ...args: string[]): void => void execFileSync('git', args, { cwd, timeout: 5000 })
    git(inner, 'init', '-q')

    await c.stepStart('outer', 'fake', home, 'outer', true)
    await c.stepStart('inner', 'fake', inner, 'inner')
    put(inner, { note: 'inner work' })
    await c.stepEnd('inner')
    renameSync(join(inner, '.git'), join(temp(), 'away-git'))
    const library = join(home, 'library')
    renameSync(inner, library)
    mkdirSync(inner)
    git(inner, 'init', '-q')
    c.stepAnswered('outer')
    put(home, { page: 'after' })
    await c.stepEnd('outer')

    const step = c.list('outer').find((s) => s.label === 'outer')
    const undo = await start(base).c.rollback(step!.id)
    expect(undo.verified).toBe(false)
    expect(step?.shared).toBe(true)
    expect(read(library, 'note')).toBe('inner work')
    expect(read(home, 'page')).toBe('after')
  }, 20_000)
})

describe('an earlier step after a restart', () => {
  it('rolls back and is redone after one more restart', async () => {
    const { cwd, base, turn } = setup({ page: '1', old: 'x' })
    const id = await turn(cwd, 'one', { page: '2', made: 'y', old: null })
    expect((await start(base).c.rollback(id)).summary).toContain('Rewound 3 of 3 files')
    expect([read(cwd, 'page'), read(cwd, 'made'), read(cwd, 'old')]).toEqual(['1', null, 'x'])
    const { c } = start(base)
    expect(c.project(cwd)[0]).toMatchObject({ rolledBack: true })
    expect((await c.redo(id)).summary).toContain('Restored 3 of 3 files')
    expect([read(cwd, 'page'), read(cwd, 'made'), read(cwd, 'old')]).toEqual(['2', 'y', null])
  })

  it('is recorded to its end when the app quits in the middle of the turn', async () => {
    const { cwd, base, c } = setup({ page: '1' })
    await c.stepStart('pane', 'fake', cwd, 'one')
    put(cwd, { page: '2' })
    // The panes close first, and the app does not wait for the answer.
    c.stepEnd('pane').catch(() => undefined)
    await c.quit()
    c.stop()
    const { c: again } = start(base)
    const [step] = again.project(cwd)
    expect(step!.failed).toBeUndefined()
    expect((await again.rollback(step!.id)).verified).toBe(true)
    expect(read(cwd, 'page')).toBe('1')
  })

  it('works on a list that has none of the newer fields, and leaves nothing an older version stumbles over', async () => {
    const { cwd, base, turn } = setup({ page: '1', notes: '1' })
    const one = await turn(cwd, 'one', { page: '2', notes: '2' })
    await turn(cwd, 'two', { page: '3' })
    const { c: before, turn: next } = start(base)
    await before.rollback(one)
    await next(cwd, 'three', { notes: '5' })
    await next(cwd, 'four', { notes: '1' })
    const list = JSON.parse(readFileSync(join(base, key(cwd), 'steps.json'), 'utf8')) as Saved[]
    expect(list.map((s) => [s.label, s['order']])).toEqual([['four', 4], ['three', 3], ['two', 2], ['one', 1]])
    expect(list[3]).toMatchObject({ rolledBack: true, rewoundPaths: ['notes'], laterPaths: ['page'], rolledBackAt: expect.any(Number), rolledBackOrder: 3 })
    saveAsOld(cwd, base)
    // It does not know any more when the first step was rolled back. The work of the fourth looks like that roll back.
    const { c } = start(base)
    expect(said(await c.redo(one))).toEqual({ page: 'not rolled back', notes: `${LATER}: four` })
    expect(read(cwd, 'notes')).toBe('1')
    for (const label of ['four', 'three']) await c.rollback(c.project(cwd).find((s) => s.label === label)!.id)
    expect((await c.redo(one)).verified).toBe(true)
    expect([read(cwd, 'page'), read(cwd, 'notes')]).toEqual(['3', '2'])
  })

  it('that an older version rolled back is redone when only the step before it left the file like that', async () => {
    const { cwd, base, c, turn } = setup({ page: '1' })
    await turn(cwd, 'one', { page: '2' })
    const two = await turn(cwd, 'two', { page: '3' })
    await c.rollback(two)
    saveAsOld(cwd, base)
    expect((await start(base).c.redo(two)).verified).toBe(true)
    expect(read(cwd, 'page')).toBe('3')
  })
})

describe('a rename that changes only the capitals', () => {
  it('keeps a file another agent renamed after its creation', async () => {
    const { c, cwd, base, turn } = setup({ keep: 'here' })
    execFileSync('git', ['init', '-q'], { cwd })
    if (!existsSync(join(cwd, 'KEEP'))) return
    const one = await turn(cwd, 'one', { readme: 'new' })
    await c.stepStart('two', 'claude', cwd, 'rename')
    renameSync(join(cwd, 'readme'), join(cwd, 'README'))
    await c.stepEnd('two')

    const again = start(base).c
    expect((await again.preview(one)).files[0]).toMatchObject({ action: 'kept', note: expect.stringContaining('capitals') })
    expect((await again.rollback(one)).files[0]!.action).toBe('kept')
    expect(readdirSync(cwd)).toContain('README')
    expect(read(cwd, 'README')).toBe('new')
  })

  it('does not redo a deletion through a renamed folder', async () => {
    const { c, cwd, turn } = setup({ 'lib/thing': 'mine', keep: 'here' })
    if (!existsSync(join(cwd, 'LIB'))) return
    const one = await turn(cwd, 'one', { 'lib/thing': null })
    await c.rollback(one)
    renameSync(join(cwd, 'lib'), join(cwd, 'LIB'))
    expect((await c.redo(one)).files[0]!.action).toBe('kept')
    expect(read(cwd, 'LIB/thing')).toBe('mine')
    expect(c.project(cwd)[0]!.rolledBack).toBe(true)
  })

  it('takes a file that has a second name for the one that it is', async () => {
    const { c, cwd, turn } = setup({ first: 'old' })
    linkSync(join(cwd, 'first'), join(cwd, 'second'))
    const one = await turn(cwd, 'one', { first: 'new' })
    const result = await c.rollback(one)
    expect(result.verified).toBe(true)
    expect(said(result)).toEqual({ first: 'rewound', second: 'rewound' })
    expect(result.files.filter((f) => f.note.includes('capitals'))).toEqual([])
    expect([read(cwd, 'first'), read(cwd, 'second')]).toEqual(['old', 'old'])
  })

  it('restores a link whose target has another basename', async () => {
    const { c, cwd } = setup({ target: 'old' })
    symlinkSync('target', join(cwd, 'leaf'))
    await c.stepStart('pane-one', 'fake', cwd, 'one')
    rmSync(join(cwd, 'leaf'))
    symlinkSync('other', join(cwd, 'leaf'))
    await c.stepEnd('pane-one')
    const one = c.list('pane-one').find((s) => s.label === 'one')!.id

    const result = await c.rollback(one)
    expect(result.verified).toBe(true)
    expect(said(result)).toEqual({ leaf: 'rewound' })
    expect(readlinkSync(join(cwd, 'leaf'))).toBe('target')
  })
})

describe('a later step exchanges a file and a folder', () => {
  it.each(['lib', 'lib/a'])('keeps Retry for %s in both directions after a restart', async (path) => {
    for (const redo of [false, true]) {
      const { c, base, cwd, turn } = setup({ [path]: 'old', page: 'old' })
      execFileSync('git', ['init', '-q'], { cwd })
      const one = await turn(cwd, 'one', { [path]: 'one', page: 'one' })
      if (redo) await c.rollback(one)
      await c.stepStart('second', 'codex', cwd, 'two')
      rmSync(join(cwd, 'lib'), { recursive: true })
      const other = path === 'lib' ? 'lib/a' : 'lib'
      put(cwd, { [other]: 'two' })
      await c.stepEnd('second')
      const two = c.list('second')[0]!.id

      const result = redo ? await c.redo(one) : await c.rollback(one)
      expect(said(result)).toEqual({ [path]: `${LATER}: two`, page: redo ? 'restored' : 'rewound' })
      expect(read(cwd, other)).toBe('two')
      const again = start(base).c
      expect(again.list('pane-one')[0]).toMatchObject(redo ? { partialDirection: 'redo' } : { waiting: 1 })
      await again.rollback(two)
      expect((redo ? await again.redo(one) : await again.rollback(one)).verified).toBe(true)
      expect(read(cwd, path)).toBe(redo ? 'one' : 'old')
    }
  })

  it.each([
    { redo: false, old: 'old', more: true }, { redo: true, old: 'old', more: true },
    { redo: true, old: 'old', more: false }, { redo: false, old: 'bin\0ary', more: true }, { redo: true, old: 'bin\0ary', more: true }
  ])('does not wait for a nested git repository at the name of a file %j', async ({ redo, old, more }) => {
    const { c, base, cwd, turn } = setup({ lib: old, page: 'old' })
    const one = await turn(cwd, 'one', { lib: `${old} one`, ...(more ? { page: 'one' } : {}) })
    if (redo) await c.rollback(one)
    await c.stepStart('second', 'codex', cwd, 'two')
    rmSync(join(cwd, 'lib'))
    put(cwd, { 'lib/a': 'two' })
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: join(cwd, 'lib') })
    git('init', '-q')
    git('add', 'a')
    git('commit', '-qm', 'a')
    await c.stepEnd('second')
    expect(c.list('second')[0]!.files.map((f) => f.path)).toEqual(['lib'])

    const again = start(base).c
    const first = redo ? await again.redo(one) : await again.rollback(one)
    expect(said(first)).toEqual({ lib: 'not touched: a folder is in the way', ...(more ? { page: redo ? 'restored' : 'rewound' } : {}) })
    expect(first.verified).toBe(false)
    renameSync(join(cwd, 'lib'), join(cwd, 'moved'))
    // The file is gone and belongs to nobody, so it is left as it is, and there is nothing to retry.
    const last = redo ? await again.redo(one) : await again.rollback(one)
    expect(last.files.find((f) => f.path === 'lib')).toMatchObject({ action: 'kept' })
    expect(last.files.find((f) => f.path === 'lib')!.later).toBeUndefined()
    expect(existsSync(join(cwd, 'lib'))).toBe(false)
    expect(start(base).c.list('pane-one')[0]!.partial).toBeFalsy()
    expect(again.project(cwd).find((s) => s.id === one)!.waitsFor).toBeUndefined()
    expect([read(cwd, 'page'), read(cwd, 'moved/a')]).toEqual([more && redo ? 'one' : 'old', 'two'])
  })

  it('keeps a redo available when the user put a folder at the name of an edited file', async () => {
    const { c, cwd, turn } = setup({ page: 'old' })
    const one = await turn(cwd, 'one', { page: 'new' })
    await c.rollback(one)
    renameSync(join(cwd, 'page'), join(cwd, 'saved'))
    put(cwd, { 'page/draft': 'mine' })
    const first = await c.redo(one)
    expect(first.verified).toBe(false)
    expect(first.summary).toContain('Move page away and put the file back, then use Retry')
    expect(c.project(cwd)[0]!.partialDirection).toBe('redo')
    renameSync(join(cwd, 'page'), join(cwd, 'notes'))
    // The folder is away, the file is not back yet.
    await c.redo(one)
    expect(c.project(cwd)[0]!.partialDirection).toBe('redo')
    renameSync(join(cwd, 'saved'), join(cwd, 'page'))
    await c.redo(one)
    expect([read(cwd, 'page'), read(cwd, 'notes/draft')]).toEqual(['new', 'mine'])
  })

  it('says to put the file back when a folder stands where a rollback must write it', async () => {
    const { c, cwd, turn } = setup({ page: 'old' })
    const one = await turn(cwd, 'one', { page: 'new' })
    renameSync(join(cwd, 'page'), join(cwd, 'saved'))
    put(cwd, { 'page/draft': 'mine' })

    const first = await c.rollback(one)
    expect(first.verified).toBe(false)
    expect(first.summary).toContain('Move page away and put the file back, then use Retry')
    rmSync(join(cwd, 'page'), { recursive: true })
    renameSync(join(cwd, 'saved'), join(cwd, 'page'))
    expect((await c.rollback(one)).verified).toBe(true)
    expect(read(cwd, 'page')).toBe('old')
  })

  it.each([
    { names: ['a'], words: 'put a back' },
    { names: ['a', 'c'], words: 'put a and c back' },
    { names: ['a', 'c', 'd', 'e'], words: 'put a, c, d and e back' }
  ])('names the files that must be put back when only some held files need it', async ({ names, words }) => {
    const initial: Files = { basket: 'file' }
    for (const name of names) initial[name] = 'old'
    const { c, cwd, turn } = setup(initial)
    const changes: Files = {}
    for (const name of names) changes[name] = 'new'
    changes['basket'] = null
    changes['basket/inner'] = 'made'
    const one = await turn(cwd, 'one', changes)
    for (const name of names) {
      renameSync(join(cwd, name), join(cwd, `${name}.saved`))
      mkdirSync(join(cwd, name))
      writeFileSync(join(cwd, name, 'block'), 'mine')
    }
    writeFileSync(join(cwd, 'basket', 'inner'), 'mine')

    const first = await c.rollback(one)
    expect(first.verified).toBe(false)
    expect(first.summary).toContain(`Move them away and ${words}, then use Retry`)
  })
})

describe('steps come off in order', () => {
  it('a file that a later step changed stays and that step is named, the others go back', async () => {
    const { cwd, base, turn } = setup({ page: '1', style: '1' })
    const one = await turn(cwd, 'one', { page: '2', style: '2' })
    const two = await turn(cwd, 'two', { page: '3' })
    const { c } = start(base)
    expect(said(await c.rollback(one))).toEqual({ page: `${LATER}: two`, style: 'rewound' })
    expect([read(cwd, 'page'), read(cwd, 'style')]).toEqual(['3', '1'])
    expect(c.project(cwd)[1]).toMatchObject({ rolledBack: true, waiting: 1 })
    // Once the later step is rolled back, the rest can follow, also after a restart.
    expect(c.project(cwd)[1]!.waitsFor).toEqual({ files: 1, label: 'two' })
    await c.rollback(two)
    expect(c.project(cwd)[1]).toMatchObject({ waiting: 1 })
    expect(c.project(cwd)[1]!.waitsFor).toBeUndefined()
    const { c: again } = start(base)
    expect(said(await again.preview(one))).toEqual({ page: 'rewound', style: 'rolled back already' })
    expect((await again.rollback(one)).verified).toBe(true)
    expect([read(cwd, 'page'), read(cwd, 'style')]).toEqual(['1', '1'])
    expect(again.project(cwd)[1]!.waiting).toBeUndefined()
    // And back again, the older one first.
    expect((await again.redo(two)).refused).toContain('"one" came before this step, changed page too and is rolled back. Redo that step first.')
    expect(again.project(cwd)[0]!.rolledBack).toBe(true)
    await again.redo(one)
    await again.redo(two)
    expect([read(cwd, 'page'), read(cwd, 'style')]).toEqual(['3', '2'])
  })

  it.each([
    ['a file', { page: '1' }, { page: '2' }, { page: '3' }],
    ['a file it made', {}, { page: '2' }, { page: null }],
    ['a file it deleted', { page: '1' }, { page: null }, { page: '3' }]
  ])('the work of a later step stays when it happens to look like that of this step: %s', async (_, before, after, between) => {
    const { cwd, base, turn } = setup({ other: '1', ...before })
    const one = await turn(cwd, 'one', after)
    const two = await turn(cwd, 'two', between)
    const three = await turn(cwd, 'three', after)
    const { c } = start(base)
    const now = read(cwd, 'page')
    expect(said(await c.preview(one))).toEqual({ page: `${LATER}: three` })
    expect(said(await c.rollback(one))).toEqual({ page: `${LATER}: three` })
    expect(read(cwd, 'page')).toBe(now)
    expect((await c.rollback(three)).verified).toBe(true)
    expect(read(cwd, 'page')).toBe(Object.values(between)[0])
    // Rolled back, it holds up nothing any more, although its version is the one that comes to light.
    await c.rollback(two)
    expect(read(cwd, 'page')).toBe(now)
    expect((await c.rollback(one)).verified).toBe(true)
    expect(read(cwd, 'page')).toBe((before as Files)['page'] ?? null)
  })

  it('a change of a later step that the user took back by hand is in nobody\'s way', async () => {
    const { cwd, base, turn } = setup({ page: '1' })
    const one = await turn(cwd, 'one', { page: '2' })
    await turn(cwd, 'two', { page: '3' })
    put(cwd, { page: '2' })
    expect(said(await start(base).c.rollback(one))).toEqual({ page: 'rewound' })
    expect(read(cwd, 'page')).toBe('1')
  })

  it('an edit of the user stays and is not blamed on a step', async () => {
    const { cwd, base, turn } = setup({ page: '1' })
    const one = await turn(cwd, 'one', { page: '2' })
    await turn(cwd, 'two', { page: '3' })
    put(cwd, { page: 'mine' })
    expect(said(await start(base).c.rollback(one))).toEqual({ page: 'you edited it since' })
    expect(read(cwd, 'page')).toBe('mine')
  })

  it('counts the steps of other stores and of folders inside and around this one', async () => {
    const { cwd, base, turn } = setup({ 'app/page': '1', 'app/style': '1' })
    const inner = await turn(join(cwd, 'app'), 'inner', { page: '2', style: '2' })
    await turn(cwd, 'around', { 'app/page': '3' })
    await turn(cwd, 'around again', { 'app/page': '2' })
    const { c } = start(base)
    const result = await c.rollback(inner)
    expect(said(result)).toEqual({ page: `${LATER}: around again`, style: 'rewound' })
    expect(result.files[0]!.later!.folder).toBe(cwd)
    const outer = await turn(cwd, 'outer', { 'app/style': '5' })
    await turn(join(cwd, 'app'), 'inside', { style: '6' })
    expect(said(await start(base).c.preview(outer))).toEqual({ 'app/style': `${LATER}: inside` })
  })

  it('lists every step it can name, also of other folders, and says where those worked', async () => {
    const { cwd, base, turn } = setup({ 'app/page': '1', 'lib/util': '1' })
    const app = join(cwd, 'app')
    const inner = await turn(app, 'inner', { page: '2' })
    // It holds the page of the first step, and is held itself by a step of a third folder.
    const around = await turn(cwd, 'around', { 'app/page': '3', 'lib/util': '2' })
    await turn(join(cwd, 'lib'), 'beside', { util: '3' })
    await turn(join(cwd, 'lib'), 'nothing to do with it', { other: '1' })
    const { c } = start(base)
    const steps = c.project(app)
    expect(steps.map((s) => [s.label, s.folder])).toEqual([['beside', join(cwd, 'lib')], ['around', cwd], ['inner', undefined]])
    expect(said(await c.preview(inner))).toEqual({ page: `${LATER}: around` })
    expect(said(await c.preview(around))).toEqual({ 'app/page': 'rewound', 'lib/util': `${LATER}: beside` })
  })

  it('names a step that is not saved yet, and lists it with that mark', async () => {
    const { cwd, base, turn } = setup({ page: '1', style: '1' })
    const one = await turn(cwd, 'one', { page: '2', style: '2' })
    const { c, turn: next } = start(base)
    c.project(cwd)
    // Every save fails from here on, as on a full disk.
    const blocked = join(base, key(cwd), `steps.json.${process.pid}.tmp`)
    mkdirSync(blocked)
    const two = await next(cwd, 'two', { page: '3' })
    expect(c.project(cwd).map((s) => [s.label, s.unsaved])).toEqual([['two', true], ['one', undefined]])
    expect(said(await c.preview(one))).toEqual({ page: `${LATER}: two`, style: 'rewound' })
    rmSync(blocked, { recursive: true })
    await c.rollback(one)
    expect(c.project(cwd).map((s) => [s.label, s.unsaved, s.waitsFor?.label])).toEqual([['two', undefined, undefined], ['one', undefined, 'two']])
    const { c: again } = start(base)
    await again.rollback(two)
    expect((await again.rollback(one)).verified).toBe(true)
    expect([read(cwd, 'page'), read(cwd, 'style')]).toEqual(['1', '1'])
  })

  it('sends nobody to a later step that is gone with Regatta', async () => {
    const { cwd, base, turn } = setup({ page: '1', style: '1' })
    const one = await turn(cwd, 'one', { page: '2', style: '2' })
    // The older step is in the store of another spelling, so it is saved while the later one is not.
    renameSync(join(base, key(cwd)), join(base, key('older')))
    const { c, turn: next } = start(base)
    await c.prepare('pane', cwd)
    mkdirSync(join(base, key(cwd), `steps.json.${process.pid}.tmp`))
    await next(cwd, 'two', { page: '3' })
    await c.rollback(one)
    expect(c.project(cwd).map((s) => [s.label, s.unsaved, s.waitsFor?.label])).toEqual([['two', true, undefined], ['one', undefined, 'two']])
    const { c: again } = start(base)
    const step = again.project(cwd).find((s) => s.id === one)
    expect(step).toMatchObject({ label: 'one', rolledBack: true, staying: [{ files: 1 }] })
    expect([step!.waiting, step!.waitsFor]).toEqual([undefined, undefined])
    // Its work is still on disk and stays. It is not from this step, and nobody is named for it.
    expect(said(await again.preview(one))).toEqual({ page: 'you edited it since', style: 'rolled back already' })
    expect((await again.redo(one)).verified).toBe(true)
    expect([read(cwd, 'page'), read(cwd, 'style')]).toEqual(['3', '2'])
  })

  it('keeps the files of other steps when what they left cannot be read', async () => {
    const { cwd, base, turn } = setup({ page: '1', style: '1' })
    const one = await turn(cwd, 'one', { page: '2', style: '2' })
    renameSync(join(base, key(cwd)), join(base, key('older')))
    const { turn: next } = start(base)
    await next(cwd, 'two', { page: '3' })
    await next(cwd, 'three', { page: '2' })
    rmSync(join(base, key(cwd), 'git'), { recursive: true })
    expect(said(await start(base).c.preview(one))).toEqual({ page: `${LATER}: three`, style: 'rewound' })
  })
})

describe('a file that never goes back', () => {
  const state = (c: Checkpoints, cwd: string): Partial<CheckpointStep> => {
    const { waiting, waitsFor, staying } = c.project(cwd).find((s) => s.label === 'one')!
    return { waiting, waitsFor, staying }
  }

  it('is said to stay because of two agents that worked at once, and only the others wait', async () => {
    const { cwd, c, turn } = setup({ page: '1', style: '1', text: '1' })
    const one = await turn(cwd, 'one', { page: '2', style: '2', text: '2' })
    await together(c, cwd, { page: '3' })
    // Above that one, so the version of the two agents is what comes to light when it is rolled back.
    const two = await turn(cwd, 'two', { page: '4' })
    await c.rollback(one)
    expect(state(c, cwd)).toEqual({ waiting: undefined, waitsFor: undefined, staying: [{ files: 1, label: 'agent B' }] })
    await c.rollback(two)
    expect(said(await c.preview(one))).toMatchObject({ page: `${LATER}: agent B` })
    await c.redo(one)
    const three = await turn(cwd, 'three', { style: '3' })
    await c.rollback(one)
    expect(state(c, cwd)).toEqual({ waiting: 1, waitsFor: { files: 1, label: 'three' }, staying: [{ files: 1, label: 'agent B' }] })
    await c.rollback(three)
    expect(state(c, cwd)).toEqual({ waiting: 1, waitsFor: undefined, staying: [{ files: 1, label: 'agent B' }] })
  })
})

it('several later steps that changed different files are not mixed up', async () => {
  const { cwd, c, turn } = setup({ a: '1', b: '1', c: '1', d: '1', e: '1' })
  const one = await turn(cwd, 'one', { a: '2', b: '2', c: '2', d: '2', e: '2' })
  await turn(cwd, 'L', { a: '3' })
  const m = await turn(cwd, 'M', { b: '3' })
  await together(c, cwd, { c: '3' })
  await together(c, cwd, { d: '3' }, ['agent C', 'agent D'])
  await c.rollback(one)
  const state = (): CheckpointStep => c.project(cwd).find((s) => s.label === 'one')!
  const staying = [{ files: 2, label: 'agent D', several: true }]
  expect(state()).toMatchObject({ waiting: 2, waitsFor: { files: 2, label: 'M', several: true }, staying })
  await c.rollback(m)
  expect(state()).toMatchObject({ waiting: 2, staying })
  expect(state().waitsFor).toEqual({ files: 1, label: 'L' })
})

describe('the order is that of the recording', () => {
  it('also when the clock is set back between two steps', async () => {
    const { cwd, base, turn } = setup({ page: '1', style: '1' })
    const one = await turn(cwd, 'one', { page: '2', style: '2' })
    await turn(cwd, 'two', { page: '3' })
    setClock(() => now() - 60_000)
    await turn(cwd, 'three', { page: '2' })
    const { c } = start(base)
    expect(said(await c.preview(one))).toEqual({ page: `${LATER}: three`, style: 'rewound' })
    await c.rollback(one)
    expect([read(cwd, 'page'), read(cwd, 'style')]).toEqual(['2', '1'])
    expect(c.project(cwd).find((s) => s.label === 'one')!.waitsFor?.label).toBe('three')
  })

  it('also when the clock is set back after a roll back', async () => {
    const { cwd, base, c, turn } = setup({ page: '1' })
    const one = await turn(cwd, 'one', { page: '2' })
    await c.rollback(one)
    setClock(() => now() - 60_000)
    await turn(cwd, 'two', { page: '3' })
    await turn(cwd, 'three', { page: '1' })
    expect(said(await start(base).c.redo(one))).toEqual({ page: `${LATER}: three` })
    expect(read(cwd, 'page')).toBe('1')
  })

  it.each([['with numbers', false], ['in an old list', true]])('also when all times are the same, %s', async (_, old) => {
    const { cwd, base, turn } = setup({ page: '1' })
    const time = now()
    setClock(() => time)
    const one = await turn(cwd, 'one', { page: '2' })
    await turn(cwd, 'two', { page: '3' })
    await turn(cwd, 'three', { page: '2' })
    if (old) saveAsOld(cwd, base)
    expect(said(await start(base).c.preview(one))).toEqual({ page: `${LATER}: three` })
  })

  it('and between two stores a step counts as later when the clock and the numbers do not agree', async () => {
    const { cwd, base, turn } = setup({ 'app/page': '1' })
    const inner = await turn(join(cwd, 'app'), 'inner', { page: '2' })
    await turn(cwd, 'around', { 'app/page': '3' })
    setClock(() => now() - 60_000)
    await turn(cwd, 'around again', { 'app/page': '2' })
    expect(said(await start(base).c.preview(inner))).toEqual({ page: `${LATER}: around again` })
  })

  it('and a step of an old list counts as later when its times do not fit in', async () => {
    const { cwd, base, turn } = setup({ page: '1' })
    await turn(cwd, 'first', { other: '1' })
    const one = await turn(cwd, 'one', { page: '2' })
    await turn(cwd, 'two', { page: '3' })
    await turn(cwd, 'three', { page: '2' })
    // The clock was set back before the last one, and the list was sorted by it. Only the first one shows that.
    const times: Record<string, [number, number]> = { first: [1000, 2000], one: [3000, 4000], two: [5000, 6000], three: [1500, 2500] }
    saveAsOld(cwd, base, (steps) =>
      steps.map((s) => ({ ...s, startedAt: times[s.label]![0], endedAt: times[s.label]![1] })).sort((a, b) => b.endedAt - a.endedAt)
    )
    const { c } = start(base)
    expect(labels(c.project(cwd))).toEqual(['two', 'one', 'three', 'first'])
    expect(said(await c.preview(one))).toEqual({ page: `${LATER}: three` })
  })

  describe('and two agents that worked at once, in an old list,', () => {
    const NEWER = [['recorded since', false], ['of the old list, too', true]] as const
    it.each(NEWER)('came before the steps after them, %s', async (_, old) => {
      const { cwd, base, c, turn } = setup({ page: '1', notes: '1' })
      await together(c, cwd, { page: '2' })
      if (!old) saveAsOld(cwd, base)
      const { turn: next } = old ? { turn } : start(base)
      const one = await next(cwd, 'one', { page: '3', notes: '2' })
      const two = await next(cwd, 'two', { page: '4' })
      if (old) saveAsOld(cwd, base)
      const { c: later } = start(base)
      expect(said(await later.rollback(one))).toEqual({ page: `${LATER}: two`, notes: 'rewound' })
      await later.rollback(two)
      const { c: again } = start(base)
      const { waiting, waitsFor, staying } = again.project(cwd).find((s) => s.id === one)!
      expect({ waiting, waitsFor, staying }).toEqual({ waiting: 1, waitsFor: undefined, staying: undefined })
      expect(said(await again.rollback(one))).toEqual({ page: 'rewound', notes: 'rewound' })
      expect([read(cwd, 'page'), read(cwd, 'notes')]).toEqual(['2', '1'])
    })

    it.each(NEWER)('also hold up nothing that left the same text, %s', async (_, old) => {
      const { cwd, base, c, turn } = setup({ page: '1' })
      await together(c, cwd, { page: '2' })
      await turn(cwd, 'between', { page: '3' })
      if (!old) saveAsOld(cwd, base)
      const one = await (old ? turn : start(base).turn)(cwd, 'one', { page: '2' })
      if (old) saveAsOld(cwd, base)
      expect(said(await start(base).c.preview(one))).toEqual({ page: 'rewound' })
    })

    it('are not named as unrecorded by later steps when they were not protected', async () => {
      const { cwd, base, c } = setup({ page: '1' })
      await together(c, cwd, { page: '2' })
      saveAsOld(cwd, base, (steps) =>
        steps.map((s) => (s.label === 'agent B' ? { ...s, files: [], unprotected: 'too large', blockedReason: 'This turn is not protected: too large' } : s))
      )
      const one = await start(base).turn(cwd, 'one', { page: '3' })
      const plan = await start(base).c.preview(one)
      expect(said(plan)).toEqual({ page: 'rewound' })
      expect(plan.unrecorded).toBeUndefined()
    })

    // They came after the step "one", and only their times say that something is wrong.
    it.each<[string, Record<string, [number, number]>, string]>([
      ['one overlaps another step of its own pane', { earlier: [1000, 2000], 'agent A': [500, 2500], one: [3000, 4000] }, 'agent A'],
      ['the clock was set back while they ran', { 'agent A': [5000, 1100], 'agent B': [1000, 1200], one: [3000, 4000] }, 'agent B'],
      ['they overlap a step that ran alone', { earlier: [1500, 1600], 'agent A': [1000, 2000], 'agent B': [1100, 2100], one: [3000, 4000] }, 'agent B']
    ])('count as later when %s', async (name, times, holder) => {
      const { cwd, base, c, turn } = setup({ page: '1' })
      await turn(cwd, 'earlier', { other: '1' })
      const one = await turn(cwd, 'one', { page: '2' })
      await turn(cwd, 'two', { page: '3' })
      await together(c, cwd, { page: '2' })
      const own = name.includes('own pane') ? { shared: true, sessionId: 'pane-agent A' } : {}
      saveAsOld(cwd, base, (steps) =>
        steps
          .filter((s) => times[s.label])
          .map((s) => ({ ...s, startedAt: times[s.label]![0], endedAt: times[s.label]![1], ...(s.label === 'earlier' ? own : {}) }))
          .sort((a, b) => b.endedAt - a.endedAt)
      )
      expect(said(await start(base).c.preview(one))).toEqual({ page: `${LATER}: ${holder}` })
    })
  })

  it('and goes on after an old list', async () => {
    const { cwd, base, turn } = setup({ page: '1', style: '1' })
    const one = await turn(cwd, 'one', { page: '2' })
    await turn(cwd, 'two', { page: '3' })
    saveAsOld(cwd, base)
    const { turn: next } = start(base)
    setClock(() => now() - 60_000)
    await next(cwd, 'three', { page: '2' })
    expect(said(await start(base).c.preview(one))).toEqual({ page: `${LATER}: three` })
  })

  it('and a step of an old list is not later than those recorded since, also after a restart', async () => {
    const { cwd, base, turn } = setup({ page: '1' })
    const one = await turn(cwd, 'one', { page: '2' })
    saveAsOld(cwd, base)
    const { turn: next } = start(base)
    await next(cwd, 'two', { page: '3' })
    const three = await next(cwd, 'three', { page: '2' })
    const { c } = start(base)
    expect(said(await c.preview(three))).toEqual({ page: 'rewound' })
    expect(said(await c.preview(one))).toEqual({ page: `${LATER}: three` })
  })

  it.each([-Number.MAX_SAFE_INTEGER, -5, 1.5, 1e15, '1'])('and a number that was damaged (%s) makes no step an earlier one', async (order) => {
    const { cwd, base, turn } = setup({ page: '1' })
    const one = await turn(cwd, 'one', { page: '2' })
    await turn(cwd, 'two', { page: '3' })
    await turn(cwd, 'three', { page: '2' })
    const file = join(base, key(cwd), 'steps.json')
    const saved = readFileSync(file, 'utf8')
    for (const label of ['three', 'one']) {
      writeFileSync(file, JSON.stringify((JSON.parse(saved) as Saved[]).map((s) => (s.label === label ? { ...s, order } : s))))
      expect(said(await start(base).c.preview(one)), label).toEqual({ page: `${LATER}: three` })
    }
  })

  it.each([-5, 1e15])('and neither does it after a roll back (%s)', async (order) => {
    const { cwd, base, c, turn } = setup({ page: '1' })
    const one = await turn(cwd, 'one', { page: '2' })
    await c.rollback(one)
    await turn(cwd, 'two', { page: '3' })
    await turn(cwd, 'three', { page: '1' })
    const file = join(base, key(cwd), 'steps.json')
    const saved = readFileSync(file, 'utf8')
    for (const change of [{ label: 'three', order }, { label: 'one', rolledBackOrder: order }]) {
      writeFileSync(file, JSON.stringify((JSON.parse(saved) as Saved[]).map((s) => (s.label === change.label ? { ...s, ...change } : s))))
      expect(said(await start(base).c.redo(one)), change.label).toEqual({ page: `${LATER}: three` })
    }
  })

  it('and decides which step the limit drops', async () => {
    const { cwd, base } = setup({ page: '1' })
    const { c, turn } = start(base, { maxSteps: 2 })
    await turn(cwd, 'one', { page: '2' })
    await turn(cwd, 'two', { page: '3' })
    setClock(() => now() - 60_000)
    await turn(cwd, 'three', { page: '4' })
    expect(labels(c.project(cwd)).sort()).toEqual(['three', 'two'])
  })

  it('and a step recorded while the list could not be read comes after all in it', async () => {
    if (process.getuid?.() === 0) return
    const { cwd, base, turn } = setup({ page: '1' })
    const one = await turn(cwd, 'one', { page: '2' })
    await turn(cwd, 'two', { page: '3' })
    const file = join(base, key(cwd), 'steps.json')
    chmodSync(file, 0o000)
    setClock(() => now() - 60_000)
    const { c, turn: next } = start(base)
    const three = await next(cwd, 'three', { page: '2', style: '2' })
    await next(cwd, 'four', { style: '3' })
    await next(cwd, 'five', { style: '2' })
    expect(said(await c.preview(three))).toEqual({ page: 'rewound', style: `${LATER}: five` })
    chmodSync(file, 0o644)
    await next(cwd, 'six', { other: '1' })
    expect(said(await c.preview(one))).toEqual({ page: `${LATER}: three` })
    expect(said(await start(base).c.preview(one))).toEqual({ page: `${LATER}: three` })
  })
})

describe('a later turn that could not be recorded', () => {
  const sentence = (who: string): string => `${who} ran later and could not be recorded, so Regatta cannot tell whether one of these files holds that work.`

  it('holds nothing up, but the preview and the result name it', async () => {
    const { cwd, base, c, turn } = setup({ page: '1' })
    await failedTurn(c, base, cwd, 'before', { page: '1' })
    const one = await turn(cwd, 'one', { page: '2' })
    expect((await c.preview(one)).unrecorded).toBeUndefined()
    await failedTurn(c, base, cwd, 'two', { page: '2' })
    const { c: again } = start(base)
    expect(again.project(cwd)[0]).toMatchObject({ label: 'two', failed: expect.any(String) })
    const plan = await again.preview(one)
    expect(said(plan)).toEqual({ page: 'rewound' })
    expect(plan.unrecorded).toBe(sentence('"two"'))
    await failedTurn(again, base, cwd, 'three', { page: '2' })
    const result = await again.rollback(one)
    expect(result).toMatchObject({ verified: true, unrecorded: sentence('"three" and 1 other step') })
    // From before the roll back, so a redo passes over nothing of theirs.
    const redone = await again.redo(one)
    expect(redone.verified).toBe(true)
    expect(redone.unrecorded).toBeUndefined()
    // Nothing changes, so there is nothing to say.
    put(cwd, { page: 'mine' })
    expect((await again.preview(one)).unrecorded).toBeUndefined()
  })

  it('is in the list when it worked in a folder inside this one', async () => {
    const { cwd, base, c, turn } = setup({ 'app/page': '1' })
    await failedTurn(c, base, join(cwd, 'app'), 'long before', { page: '1' })
    const one = await turn(cwd, 'one', { 'app/page': '2' })
    await failedTurn(c, base, join(cwd, 'app'), 'inside', { page: '2' })
    expect(c.project(cwd).map((s) => [s.label, s.folder])).toEqual([['inside', join(cwd, 'app')], ['one', undefined]])
    expect((await c.preview(one)).unrecorded).toBe(sentence('"inside"'))
  })

  it('is not one that only changed files checkpoints leave out', async () => {
    const { cwd, base } = setup({ page: '1' })
    const { c, turn } = start(base, { maxFileBytes: 100 })
    const one = await turn(cwd, 'one', { page: '2' })
    await turn(cwd, 'film', { 'film.mov': 'x'.repeat(200) })
    expect(c.project(cwd)[0]).toMatchObject({ label: 'film', unprotected: expect.any(String) })
    expect((await c.preview(one)).unrecorded).toBeUndefined()
  })
})

it('a prompt that comes while the step before is still being saved names only the new step', async () => {
  const { cwd, c } = setup({ page: '1' })
  await c.stepStart('pane', 'fake', cwd, 'first')
  put(cwd, { page: '2' })
  const end = c.stepEnd('pane')
  c.relabelStep('pane', 'too late')
  const next = c.stepStart('pane', 'fake', cwd, 'a time')
  c.relabelStep('pane', 'second')
  await Promise.all([end, next])
  put(cwd, { page: '3' })
  await c.stepEnd('pane')
  expect(labels(c.project(cwd))).toEqual(['second', 'first'])
})

describe('a redo', () => {
  it('leaves what a step made that began after the roll back, and stays on offer', async () => {
    const { cwd, base, turn } = setup({ page: '1' })
    const one = await turn(cwd, 'one', { page: '2' })
    await start(base).c.rollback(one)
    const { c, turn: next } = start(base)
    await next(cwd, 'two', { page: '3' })
    const three = await next(cwd, 'three', { page: '1' })
    expect(said(await c.redo(one))).toEqual({ page: `${LATER}: three` })
    expect(read(cwd, 'page')).toBe('1')
    expect(c.project(cwd)[2]).toMatchObject({ rolledBack: true })
    await c.rollback(three)
    await c.rollback(c.project(cwd)[1]!.id)
    expect((await c.redo(one)).verified).toBe(true)
    expect(read(cwd, 'page')).toBe('2')
  })

  it('leaves it also when the rest of the step was rolled back after that', async () => {
    const { cwd, base, turn } = setup({ page: '1', style: '1' })
    const one = await turn(cwd, 'one', { page: '2', style: '2' })
    const two = await turn(cwd, 'two', { page: '3' })
    const { c, turn: next } = start(base)
    await c.rollback(one)
    await next(cwd, 'three', { style: '5' })
    await next(cwd, 'four', { style: '1' })
    await c.rollback(two)
    await c.rollback(one)
    expect(read(cwd, 'page')).toBe('1')
    const part = await start(base).c.redo(one)
    expect(said(part)).toEqual({ page: 'restored', style: `${LATER}: four` })
    expect(part.verified).toBe(false)
    expect([read(cwd, 'page'), read(cwd, 'style')]).toEqual(['2', '1'])
    // It goes on once the later steps are rolled back, also after a restart.
    const { c: again } = start(base)
    const step = (label: string): CheckpointStep => again.project(cwd).find((s) => s.label === label)!
    expect(step('one')).toMatchObject({ rolledBack: true, partial: true, partialDirection: 'redo' })
    expect(said(await again.redo(one))).toEqual({ page: 'restored', style: `${LATER}: four` })
    await again.rollback(step('four').id)
    await again.rollback(step('three').id)
    expect(await again.redo(one)).toMatchObject({ verified: true, files: [{ action: 'restored' }, { action: 'restored' }] })
    expect([read(cwd, 'page'), read(cwd, 'style')]).toEqual(['2', '2'])
    expect(step('one').rolledBack).toBe(false)
    expect(step('one').partial).toBeUndefined()
  })

  it('does not report an edit after a partial redo as restored on Retry', async () => {
    const { cwd, base, c, turn } = setup({ page: 'old', style: 'old' })
    execFileSync('git', ['init', '-q'], { cwd })
    const one = await turn(cwd, 'one', { page: 'new', style: 'new' })
    await c.rollback(one)
    const two = await turn(cwd, 'two', { style: 'later' })
    expect(said(await c.redo(one))).toEqual({ page: 'restored', style: `${LATER}: two` })
    put(cwd, { page: 'mine' })
    const again = start(base).c
    await again.rollback(two)
    const retry = await again.redo(one)
    expect(said(retry)).toEqual({ page: 'it changed after the redo', style: 'restored' })
    expect(retry.summary).toContain('Restored 1 of 2 files')
    expect([read(cwd, 'page'), read(cwd, 'style')]).toEqual(['mine', 'new'])
  })

  it('that left a file to a later step can be taken back', async () => {
    const { cwd, c, turn } = setup({ page: '1', style: '1' })
    const one = await turn(cwd, 'one', { page: '2', style: '2' })
    await c.rollback(one)
    await turn(cwd, 'two', { style: '5' })
    await turn(cwd, 'three', { style: '1' })
    await c.redo(one)
    expect(read(cwd, 'page')).toBe('2')
    expect((await c.rollback(one)).verified).toBe(true)
    expect([read(cwd, 'page'), read(cwd, 'style')]).toEqual(['1', '1'])
    expect(c.project(cwd)[2]).toMatchObject({ rolledBack: true })
    expect(c.project(cwd)[2]!.partial).toBeUndefined()
  })

  it.each(['1', '5'])('leaves the file of a later step that is rolled back only in part, with %s in it', async (text) => {
    const { cwd, c, turn } = setup({ page: '1', style: '1' })
    const one = await turn(cwd, 'one', { page: '2' })
    await c.rollback(one)
    await turn(cwd, 'two', { page: '3' })
    const three = await turn(cwd, 'three', { page: text, style: '2' })
    const four = await turn(cwd, 'four', { page: '4' })
    expect(said(await c.rollback(three))).toEqual({ page: `${LATER}: four`, style: 'rewound' })
    await c.rollback(four)
    expect(read(cwd, 'page')).toBe(text)
    expect(said(await c.redo(one))).toEqual({ page: `${LATER}: three` })
    expect(read(cwd, 'page')).toBe(text)
  })

  it('leaves the file of a later step also when an older one that is rolled back had the same text', async () => {
    const { cwd, base, c, turn } = setup({ 'app/page': '1' })
    const one = await turn(cwd, 'one', { 'app/page': '2' })
    const two = await turn(cwd, 'two', { 'app/page': '3' })
    await c.rollback(two)
    await c.rollback(one)
    // By an older version, in a store of its own, so these have no numbers.
    await turn(join(cwd, 'app'), 'three', { page: '5' })
    await turn(join(cwd, 'app'), 'four', { page: '1' })
    saveAsOld(join(cwd, 'app'), base)
    expect(said(await start(base).c.redo(two))).toEqual({ 'app/page': `${LATER}: four` })
  })

  it('does not wait for a later step that never comes off', async () => {
    const { cwd, c, turn } = setup({ page: '1', style: '1' })
    const one = await turn(cwd, 'one', { page: '2', style: '2' })
    await c.rollback(one)
    await together(c, cwd, { style: '5' })
    expect(said(await c.redo(one))).toEqual({ page: 'restored', style: `${LATER}: agent B` })
    const step = c.project(cwd).find((s) => s.label === 'one')!
    expect(step.rolledBack).toBe(false)
    expect(step.partial).toBeUndefined()
  })

  it('is not held up by a step from before the roll back', async () => {
    const { cwd, base, turn } = setup({ page: '1' })
    const one = await turn(cwd, 'one', { page: '2' })
    await turn(cwd, 'two', { page: '1' })
    put(cwd, { page: '2' })
    const { c } = start(base)
    await c.rollback(one)
    expect((await c.redo(one)).verified).toBe(true)
    expect(read(cwd, 'page')).toBe('2')
  })

  it('is not held up by such a step either when the app stopped before the roll back was saved', async () => {
    const { cwd, base, turn } = setup({ page: '1' })
    const one = await turn(cwd, 'one', { page: '2' })
    await turn(cwd, 'two', { page: '1' })
    put(cwd, { page: '2' })
    const { c } = start(base)
    c.project(cwd)
    const blocked = join(base, key(cwd), `steps.json.${process.pid}.tmp`)
    mkdirSync(blocked)
    await c.rollback(one)
    rmSync(blocked, { recursive: true })
    expect(read(cwd, 'page')).toBe('1')
    expect((await start(base).c.redo(one)).verified).toBe(true)
    expect(read(cwd, 'page')).toBe('2')
  })

  it('is over when the user has put everything back by hand', async () => {
    const { cwd, base, turn } = setup({ page: '1' })
    const one = await turn(cwd, 'one', { page: '2' })
    const { c } = start(base)
    await c.rollback(one)
    put(cwd, { page: '2' })
    await c.redo(one)
    expect(c.project(cwd)[0]!.rolledBack).toBe(false)
  })
})

describe('the preview', () => {
  /** Everything a roll back could change: the project, the saved list and the snapshots. */
  const state = (cwd: string, base: string): unknown => [
    readdirSync(cwd).sort().map((name) => [name, read(cwd, name)]),
    readdirSync(join(base, key(cwd))).sort(),
    readFileSync(join(base, key(cwd), 'steps.json'), 'utf8'),
    execFileSync('git', ['for-each-ref'], { env: { ...process.env, GIT_DIR: join(base, key(cwd), 'git') }, encoding: 'utf8' })
  ]

  it('changes nothing and says what the roll back then does', async () => {
    const { cwd, base, turn } = setup({ page: '1', style: '1', gone: '1', mine: '1' })
    const one = await turn(cwd, 'one', { page: '2', style: '2', gone: null, made: '2', mine: '2' })
    await turn(cwd, 'two', { page: '3' })
    put(cwd, { mine: 'edited' })
    const { c } = start(base)
    const before = state(cwd, base)
    const plan = await c.preview(one)
    expect(state(cwd, base)).toEqual(before)
    expect(plan.files.map((f) => [f.path, f.action, f.note])).toEqual([
      ['gone', 'rewound', 'goes back'],
      ['made', 'rewound', 'will be deleted'],
      ['mine', 'kept', 'you edited it since'],
      ['page', 'kept', LATER],
      ['style', 'rewound', 'goes back']
    ])
    const done = await c.rollback(one, false, false, ['gone', 'made', 'style'])
    expect(done.files.map((f) => f.action)).toEqual(plan.files.map((f) => f.action))
  })

  it('binds the roll back: a file it did not name does not change, and then nothing does', async () => {
    const { cwd, base, turn } = setup({ page: '1', style: '1' })
    const one = await turn(cwd, 'one', { page: '2', style: '2' })
    put(cwd, { page: 'mine' })
    const { c } = start(base)
    const plan = await c.preview(one)
    const agreed = plan.files.filter((f) => f.action === 'rewound').map((f) => f.path)
    expect(agreed).toEqual(['style'])
    put(cwd, { page: '2' })
    expect((await c.rollback(one, false, false, agreed)).refused).toContain('not as they were when you looked')
    expect([read(cwd, 'page'), read(cwd, 'style')]).toEqual(['2', '2'])
    expect(c.project(cwd)[0]!.rolledBack).toBe(false)
  })

  it('does not promise a file whose saved copy is damaged', async () => {
    const text = randomBytes(100_000).toString('base64')
    const { cwd, base, turn } = setup({ page: text })
    const one = await turn(cwd, 'one', { page: '2' })
    const id = execFileSync('git', ['hash-object', '--stdin'], { input: text, encoding: 'utf8' }).trim()
    const object = join(base, key(cwd), 'git', 'objects', id.slice(0, 2), id.slice(2))
    chmodSync(object, 0o644)
    truncateSync(object, 50_000)
    const { c } = start(base)
    expect((await c.preview(one)).refused).toContain('could not read the saved copy of page')
    expect(read(cwd, 'page')).toBe('2')
  })

  it('says at once that an agent is still working in the folder', async () => {
    const { cwd, base, turn } = setup({ page: '1' })
    const one = await turn(cwd, 'one', { page: '2' })
    const { c } = start(base)
    await c.stepStart('busy', 'fake', cwd, 'two')
    expect((await c.preview(one)).refused).toContain('An agent is still working in this folder')
    await c.stepEnd('busy')
    expect((await c.preview(one)).refused).toBeUndefined()
  })
})

it('a crash in the middle of rolling back an earlier step leaves it to be finished or redone, the later step untouched', async () => {
  const { cwd, base, turn } = setup({ page: '1', style: '1', text: '1' })
  const one = await turn(cwd, 'one', { page: '2', style: '2', text: '2' })
  await turn(cwd, 'two', { page: '3' })
  // The list cannot be saved, so the record of the operation stays, as after a crash. One file had not been written yet.
  const blocked = join(base, key(cwd), `steps.json.${process.pid}.tmp`)
  const { c } = start(base)
  c.project(cwd)
  mkdirSync(blocked)
  await c.rollback(one)
  rmSync(blocked, { recursive: true })
  put(cwd, { text: '2' })
  const { c: again } = start(base)
  expect(again.project(cwd)[1]).toMatchObject({ rolledBack: true, partial: true, partialDirection: 'rollback' })
  await again.rollback(one)
  expect([read(cwd, 'page'), read(cwd, 'style'), read(cwd, 'text')]).toEqual(['3', '1', '1'])
  expect(again.project(cwd)[1]).toMatchObject({ rolledBack: true, waiting: 1 })
  expect((await again.redo(one)).verified).toBe(true)
  expect([read(cwd, 'page'), read(cwd, 'style'), read(cwd, 'text')]).toEqual(['3', '2', '2'])
})
