import { execFileSync } from 'node:child_process'
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { Checkpoints, type CheckpointsDeps } from './checkpoints'

const cleanup: string[] = []
afterAll(() => cleanup.forEach((dir) => rmSync(dir, { recursive: true, force: true })))
function temp(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'regatta-unicode-')))
  cleanup.push(dir)
  return dir
}

function start(base: string, more: Partial<CheckpointsDeps> = {}) {
  return new Checkpoints({ baseDir: () => base, emitChanged: () => undefined, log: () => undefined, retryDelayMs: 1, ...more })
}

function setup(files: Record<string, string>) {
  const cwd = temp()
  const base = temp()
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(cwd, name, '..'), { recursive: true })
    writeFileSync(join(cwd, name), text)
  }
  return { cwd, base, c: start(base) }
}

async function renamedTurn(c: Checkpoints, cwd: string, label: string, from: string, to: string, text: string): Promise<string> {
  await c.stepStart(`pane-${label}`, 'fake', cwd, label)
  writeFileSync(join(cwd, from), text)
  renameSync(join(cwd, from), join(cwd, to))
  await c.stepEnd(`pane-${label}`)
  return c.list(`pane-${label}`).find((s) => s.label === label)!.id
}

async function folderTurn(c: Checkpoints, cwd: string, label: string, fromDir: string, toDir: string, file: string, text: string): Promise<string> {
  await c.stepStart(`pane-${label}`, 'fake', cwd, label)
  writeFileSync(join(cwd, fromDir, file), text)
  renameSync(join(cwd, fromDir), join(cwd, toDir))
  await c.stepEnd(`pane-${label}`)
  return c.list(`pane-${label}`).find((s) => s.label === label)!.id
}

async function writtenTurn(c: Checkpoints, cwd: string, label: string, path: string, text: string): Promise<string> {
  await c.stepStart(`pane-${label}`, 'fake', cwd, label)
  writeFileSync(join(cwd, path), text)
  await c.stepEnd(`pane-${label}`)
  return c.list(`pane-${label}`).find((s) => s.label === label)!.id
}

const NFC_FILE = 'café.txt'
const NFD_FILE = 'café.txt'
const NFC_DIR = 'café-dir'
const NFD_DIR = 'café-dir'
const read = (cwd: string, name: string): string | null => (existsSync(join(cwd, name)) ? readFileSync(join(cwd, name), 'utf8') : null)
const aliases = (cwd: string, from: string): boolean => {
  const other = from.normalize('NFC') === from ? from.normalize('NFD') : from.normalize('NFC')
  return existsSync(join(cwd, other)) && readdirSync(cwd).length === 1
}

describe('rollback on a disk that folds Unicode spellings', () => {
  it.each([
    [NFC_FILE, NFD_FILE],
    [NFD_FILE, NFC_FILE]
  ])('restores content before deleting either spelling, %s to %s', async (from, to) => {
    const { c, cwd } = setup({ [from]: 'before' })
    if (!aliases(cwd, from)) return
    const id = await renamedTurn(c, cwd, 'one', from, to, 'after')

    const back = await c.rollback(id)
    expect(back.verified).toBe(true)
    expect(back.files.every((file) => file.action === 'rewound')).toBe(true)
    expect(readdirSync(cwd)).toHaveLength(1)
    expect(read(cwd, from)).toBe('before')

    const forward = await c.redo(id)
    expect(forward.verified).toBe(true)
    expect(forward.files.every((file) => file.action === 'restored')).toBe(true)
    expect(readdirSync(cwd)).toHaveLength(1)
    expect(read(cwd, to)).toBe('after')
  })


  it('restores the only spelling after a rename without a content edit', async () => {
    const { c, cwd } = setup({ [NFC_FILE]: 'same' })
    if (!aliases(cwd, NFC_FILE)) return
    const id = await renamedTurn(c, cwd, 'one', NFC_FILE, NFD_FILE, 'same')

    expect((await c.rollback(id)).verified).toBe(true)
    expect(readdirSync(cwd)).toHaveLength(1)
    expect(read(cwd, NFC_FILE)).toBe('same')
    expect((await c.redo(id)).verified).toBe(true)
    expect(readdirSync(cwd)).toHaveLength(1)
    expect(read(cwd, NFD_FILE)).toBe('same')
  })

  it('does not invent a change in the next step when the disk keeps the other spelling', async () => {
    const { c, cwd } = setup({ [NFC_FILE]: 'before' })
    if (!aliases(cwd, NFC_FILE)) return
    const id = await renamedTurn(c, cwd, 'one', NFC_FILE, NFD_FILE, 'after')
    expect((await c.rollback(id)).verified).toBe(true)

    await c.stepStart('pane-idle', 'fake', cwd, 'idle')
    await c.stepEnd('pane-idle')
    expect(c.list('pane-idle')).toEqual([])
  })

  it('rolls back and redoes steps in a store written with the released precompose setting', async () => {
    const { c, cwd } = setup({ [NFD_FILE]: 'base' })
    if (!aliases(cwd, NFD_FILE)) return
    const one = await writtenTurn(c, cwd, 'one', NFD_FILE, 'one')
    const two = await writtenTurn(c, cwd, 'two', NFD_FILE, 'two')

    expect((await c.rollback(two)).verified).toBe(true)
    expect(read(cwd, NFD_FILE)).toBe('one')
    expect((await c.rollback(one)).verified).toBe(true)
    expect(read(cwd, NFD_FILE)).toBe('base')
    expect((await c.redo(one)).verified).toBe(true)
    expect(read(cwd, NFD_FILE)).toBe('one')
    expect((await c.redo(two)).verified).toBe(true)
    expect(read(cwd, NFD_FILE)).toBe('two')
    expect(readdirSync(cwd)).toHaveLength(1)
  })

  it('keeps the files in a folder whose own spelling changed', async () => {
    const beforePath = `${NFC_DIR}/item.txt`
    const afterPath = `${NFD_DIR}/item.txt`
    const { c, cwd } = setup({ [beforePath]: 'before' })
    if (!existsSync(join(cwd, afterPath)) || readdirSync(cwd).length !== 1) return
    const id = await folderTurn(c, cwd, 'one', NFC_DIR, NFD_DIR, 'item.txt', 'after')

    expect((await c.rollback(id)).verified).toBe(true)
    expect(readdirSync(cwd)).toHaveLength(1)
    expect(read(cwd, beforePath)).toBe('before')
    expect((await c.redo(id)).verified).toBe(true)
    expect(readdirSync(cwd)).toHaveLength(1)
    expect(read(cwd, afterPath)).toBe('after')
  })


  it('finishes both spellings on Retry after a crash between journal lines', async () => {
    const { c, cwd, base } = setup({ [NFC_FILE]: 'before' })
    if (!aliases(cwd, NFC_FILE)) return
    const id = await renamedTurn(c, cwd, 'one', NFC_FILE, NFD_FILE, 'after')
    expect((await c.rollback(id)).verified).toBe(true)

    const store = join(base, readdirSync(base)[0]!, 'steps.json')
    const steps = JSON.parse(readFileSync(store, 'utf8')) as Record<string, unknown>[]
    const step = steps.find((item) => item['id'] === id)!
    step['partial'] = true
    step['partialDirection'] = 'rollback'
    step['rewoundPaths'] = [NFD_FILE]
    writeFileSync(store, JSON.stringify(steps))

    const retry = await start(base).rollback(id, false, true)
    expect(retry.verified).toBe(true)
    expect(retry.files.every((file) => file.action === 'rewound')).toBe(true)
    expect(read(cwd, NFC_FILE)).toBe('before')
  })

  it('does not claim an aliased spelling that Retry did not write', async () => {
    const { c, cwd, base } = setup({ [NFC_FILE]: 'before' })
    if (!aliases(cwd, NFC_FILE)) return
    const id = await renamedTurn(c, cwd, 'one', NFC_FILE, NFD_FILE, 'after')
    expect((await c.rollback(id)).verified).toBe(true)

    const store = join(base, readdirSync(base)[0]!, 'steps.json')
    const steps = JSON.parse(readFileSync(store, 'utf8')) as Record<string, unknown>[]
    const step = steps.find((item) => item['id'] === id)!
    step['partial'] = true
    step['partialDirection'] = 'rollback'
    step['rewoundPaths'] = []
    writeFileSync(store, JSON.stringify(steps))

    const retry = await start(base).rollback(id, false, true)
    expect(retry.files.find((file) => file.path === NFD_FILE)?.action).toBe('kept')
    expect(read(cwd, NFC_FILE)).toBe('before')
  })

  it('keeps the shared file when another spelling belongs to a later step', async () => {
    const { c, cwd, base } = setup({ [NFC_FILE]: 'base' })
    if (!aliases(cwd, NFC_FILE)) return
    const one = await renamedTurn(c, cwd, 'one', NFC_FILE, NFD_FILE, 'after')
    await writtenTurn(c, cwd, 'two', NFD_FILE, 'other')
    await writtenTurn(c, cwd, 'three', NFD_FILE, 'after')

    // An old store can know only one spelling of a later step. The kept spelling still protects the shared entry.
    const store = join(base, readdirSync(base)[0]!, 'steps.json')
    const steps = JSON.parse(readFileSync(store, 'utf8')) as Record<string, any>[]
    for (const step of steps.filter((item) => item['label'] === 'two' || item['label'] === 'three')) {
      step['files'] = (step['files'] as { path: string }[]).filter((file) => file.path === NFC_FILE)
    }
    writeFileSync(store, JSON.stringify(steps))

    const back = await start(base).rollback(one)
    expect(back.files.every((file) => file.action === 'kept')).toBe(true)
    expect(read(cwd, NFD_FILE)).toBe('after')
  })

  it('keeps conflicting spellings that one folding disk cannot hold', async () => {
    const { c, cwd, base } = setup({ [NFC_FILE]: 'base' })
    if (!aliases(cwd, NFC_FILE)) return
    const one = await renamedTurn(c, cwd, 'one', NFC_FILE, NFD_FILE, 'one')
    const shadow = join(base, readdirSync(base)[0]!)
    const git = (args: string[], input?: string): string =>
      execFileSync('git', ['--git-dir', join(shadow, 'git'), ...args], { input, encoding: 'utf8' }).trim()
    const first = git(['hash-object', '-w', '--stdin'], 'first')
    const second = git(['hash-object', '-w', '--stdin'], 'second')
    const tree = git(['mktree'], `100644 blob ${first}	${NFC_FILE}
100644 blob ${second}	${NFD_FILE}
`)
    const startCommit = git(['-c', 'user.name=Regatta Test', '-c', 'user.email=test@regatta.local', 'commit-tree', tree, '-m', 'conflict'])

    const store = join(shadow, 'steps.json')
    const steps = JSON.parse(readFileSync(store, 'utf8')) as Record<string, unknown>[]
    steps.find((item) => item['id'] === one)!['start'] = startCommit
    writeFileSync(store, JSON.stringify(steps))

    const back = await start(base).rollback(one)
    expect(back.files.every((file) => file.action === 'kept')).toBe(true)
    expect(back.files.some((file) => file.note.includes('both spellings'))).toBe(true)
    expect(read(cwd, NFD_FILE)).toBe('one')
  })

  it('handles the two spellings as independent files when the disk keeps both', async () => {
    const { c, cwd } = setup({ [NFC_FILE]: 'nfc-before', [NFD_FILE]: 'nfd-before' })
    const nfc = lstatSync(join(cwd, NFC_FILE))
    const nfd = lstatSync(join(cwd, NFD_FILE))
    if (nfc.dev === nfd.dev && nfc.ino === nfd.ino) return

    await c.stepStart('pane-independent', 'fake', cwd, 'independent')
    rmSync(join(cwd, NFC_FILE))
    renameSync(join(cwd, NFD_FILE), join(cwd, NFC_FILE))
    writeFileSync(join(cwd, NFC_FILE), 'nfc-after')
    await c.stepEnd('pane-independent')
    const id = c.list('pane-independent')[0]!.id

    expect((await c.rollback(id)).verified).toBe(true)
    expect(read(cwd, NFC_FILE)).toBe('nfc-before')
    expect(read(cwd, NFD_FILE)).toBe('nfd-before')
    expect(readdirSync(cwd)).toHaveLength(2)
    expect((await c.redo(id)).verified).toBe(true)
    expect(read(cwd, NFC_FILE)).toBe('nfc-after')
    expect(existsSync(join(cwd, NFD_FILE))).toBe(false)
  })

  it('takes back a hard link whose name differs only in its Unicode form', async () => {
    const { c, cwd } = setup({ [NFC_FILE]: 'text' })
    if (aliases(cwd, NFC_FILE)) return
    await c.stepStart('pane-link', 'fake', cwd, 'link')
    linkSync(join(cwd, NFC_FILE), join(cwd, NFD_FILE))
    await c.stepEnd('pane-link')
    const id = c.list('pane-link')[0]!.id

    expect((await c.rollback(id)).verified).toBe(true)
    expect(readdirSync(cwd)).toEqual([NFC_FILE])
    expect(read(cwd, NFC_FILE)).toBe('text')
  })

  it('keeps a file with a second hard link whose spelling changed', async () => {
    const { c, cwd, base } = setup({ [NFC_FILE]: 'before' })
    if (!aliases(cwd, NFC_FILE)) return
    linkSync(join(cwd, NFC_FILE), join(base, 'second-link'))
    await c.stepStart('pane-linked', 'fake', cwd, 'linked')
    renameSync(join(cwd, NFC_FILE), join(cwd, NFD_FILE))
    await c.stepEnd('pane-linked')
    const id = c.list('pane-linked')[0]!.id

    expect((await c.rollback(id)).verified).toBe(true)
    expect(read(cwd, NFC_FILE)).toBe('before')
  })

  it('does not remove either spelling from an old store whose snapshot holds both', async () => {
    const { c, cwd, base } = setup({ [NFC_FILE]: 'base' })
    if (!aliases(cwd, NFC_FILE)) return
    const one = await renamedTurn(c, cwd, 'one', NFC_FILE, NFD_FILE, 'one')
    const two = await writtenTurn(c, cwd, 'two', NFD_FILE, 'two')
    const step = c.project(cwd).find((item) => item.id === one)!
    const tree = execFileSync('git', ['--git-dir', join(base, readdirSync(base)[0]!, 'git'), 'ls-tree', '-r', '-z', '--name-only', step.end])
    expect(tree.toString('utf8').split('\0')).toEqual(expect.arrayContaining([NFC_FILE, NFD_FILE]))

    expect((await c.rollback(two)).verified).toBe(true)
    expect(read(cwd, NFD_FILE)).toBe('one')
    expect((await c.rollback(one)).verified).toBe(true)
    expect(readdirSync(cwd)).toHaveLength(1)
    expect(read(cwd, NFC_FILE)).toBe('base')
    expect((await c.redo(one)).verified).toBe(true)
    expect(readdirSync(cwd)).toHaveLength(1)
    expect(read(cwd, NFD_FILE)).toBe('one')
  })
})
