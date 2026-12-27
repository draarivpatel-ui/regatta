// Two sessions in one folder: which of their steps are shared, and what a prompt that is still being written means for the others.

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { Checkpoints } from './checkpoints'

vi.setConfig({ testTimeout: 60_000 })

const made: string[] = []
afterAll(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true })))
function temp(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'regatta-together-')))
  made.push(dir)
  return dir
}

function setup() {
  const cwd = temp()
  const base = temp()
  mkdirSync(join(cwd, 'app'))
  const put = (name: string, text: string): void => writeFileSync(join(cwd, name), text)
  const read = (name: string): string | null => (existsSync(join(cwd, name)) ? readFileSync(join(cwd, name), 'utf8') : null)
  put('page', '1')
  put('app/style', '1')
  const c = new Checkpoints({ baseDir: () => base, emitChanged: () => undefined, log: () => undefined, retryDelayMs: 1 })
  /** Name, files and whether it is shared, the oldest first. */
  const steps = () => c.project(cwd).reverse().map((s) => [s.label, s.files.map((f) => f.path).join(' '), s.shared === true])
  const id = (label: string): string => c.project(cwd).find((s) => s.label === label)!.id
  return { cwd, base, c, put, read, steps, id }
}
const start = (c: Checkpoints, name: string, cwd: string, rested = true): Promise<void> => c.stepStart(`pane ${name}`, 'fake', cwd, name, rested)
const ahead = (c: Checkpoints, name: string, cwd: string): Promise<void> => c.stepAhead(`pane ${name}`, 'fake', cwd)
const end = (c: Checkpoints, name: string, rested = true): Promise<void> => c.stepEnd(`pane ${name}`, rested)

describe('a prompt that is still being written', () => {
  it('takes nothing from the agent at work, and leaves no step when it is not sent', async () => {
    const { cwd, base, c, put, read, steps, id } = setup()
    await start(c, 'a', cwd)
    put('page', '2')
    await ahead(c, 'b', cwd)
    put('page', '3')
    await end(c, 'a')
    await end(c, 'b')
    expect(steps()).toEqual([['a', 'page', false]])
    const store = join(base, readdirSync(base)[0]!, 'git')
    expect(execFileSync('git', ['--git-dir', store, 'for-each-ref', '--format=%(refname)', 'refs/regatta/s/'], { encoding: 'utf8' }).trim().split('\n')).toHaveLength(2)
    expect(await c.rollback(id('a'))).toMatchObject({ verified: true })
    expect(read('page')).toBe('1')
  })

  it.each([['began before it', false], ['began after it', true]])('and is sent after a turn that %s: each step has its own changes', async (_, first) => {
    const { cwd, c, put, read, steps, id } = setup()
    if (first) await ahead(c, 'b', cwd)
    await start(c, 'a', cwd)
    if (!first) await ahead(c, 'b', cwd)
    put('page', '2')
    await end(c, 'a')
    await start(c, 'b', cwd)
    put('app/style', '2')
    await end(c, 'b')
    expect(steps()).toEqual([['a', 'page', false], ['b', 'app/style', false]])
    await c.rollback(id('b'))
    expect([read('page'), read('app/style')]).toEqual(['2', '1'])
  })

  it('and is sent while the other one works: both are shared, also with a third that is over by then', async () => {
    const { cwd, c, put, steps } = setup()
    await start(c, 'a', cwd)
    await start(c, 'third', join(cwd, 'app'))
    await ahead(c, 'b', cwd)
    put('app/style', '2')
    await end(c, 'third')
    await start(c, 'b', cwd)
    put('page', '2')
    await end(c, 'a')
    await end(c, 'b')
    expect(steps()).toEqual([['third', 'style', true], ['a', 'app/style page', true], ['b', 'page', true]])
  })

  it('and is sent when nobody else worked: its snapshot is the one made ahead', async () => {
    const { cwd, c, put, steps } = setup()
    await ahead(c, 'b', cwd)
    // By the user. Without a second snapshot this counts to the step.
    put('page', 'by hand')
    await start(c, 'b', cwd)
    put('app/style', '2')
    await end(c, 'b')
    expect(steps()).toEqual([['b', 'app/style page', false]])
  })

  it('is not in the way of a roll back, whose changes are not taken for those of the agent', async () => {
    const { cwd, c, put, read, steps, id } = setup()
    await start(c, 'a', cwd)
    put('page', '2')
    await end(c, 'a')
    await ahead(c, 'b', cwd)
    expect(await c.rollback(id('a'))).toMatchObject({ verified: true })
    await start(c, 'b', cwd)
    put('app/style', '2')
    await end(c, 'b')
    expect(steps()).toEqual([['a', 'page', false], ['b', 'app/style', false]])
    expect(read('page')).toBe('1')
  })

  it('is not recorded when the agent had to be let run without a new snapshot', async () => {
    const { cwd, c, put, steps } = setup()
    await start(c, 'a', cwd)
    await ahead(c, 'b', cwd)
    put('page', '2')
    await end(c, 'a')
    const opening = start(c, 'b', cwd)
    c.markUnprotected('pane b', 'too slow')
    await opening
    put('page', '3')
    await end(c, 'b')
    expect(steps()).toEqual([['a', 'page', false], ['b', '', false]])
    expect(c.list('pane b')).toHaveLength(1)
  })

  it('in two panes at once is no work in either', async () => {
    const { cwd, c, put, steps } = setup()
    await ahead(c, 'a', cwd)
    await ahead(c, 'b', cwd)
    await start(c, 'a', cwd)
    put('page', '2')
    await end(c, 'a')
    await start(c, 'b', cwd)
    put('page', '3')
    await end(c, 'b')
    expect(steps()).toEqual([['a', 'page', false], ['b', 'page', false]])
  })

  it('gets a snapshot when it is sent if the one made ahead failed, and nothing is said about that before', async () => {
    const { cwd, base, c, put, steps } = setup()
    await start(c, 'a', cwd)
    put('page', '2')
    await end(c, 'a')
    const lock = join(base, readdirSync(base)[0]!, 'index.lock')
    writeFileSync(lock, '')
    await ahead(c, 'b', cwd)
    rmSync(lock)
    expect(c.list('pane b')).toEqual([])
    await start(c, 'b', cwd)
    put('page', '3')
    await end(c, 'b')
    expect(steps()).toEqual([['a', 'page', false], ['b', 'page', false]])
  })
})

describe('a turn that changed nothing', () => {
  /** B has its whole turn while A works. */
  async function during(from: { rested?: boolean; restedAtEnd?: boolean; folder?: string; meanwhile?: (put: (name: string, text: string) => void) => void }) {
    const t = setup()
    await start(t.c, 'a', t.cwd)
    t.put('page', '2')
    await start(t.c, 'b', join(t.cwd, from.folder ?? ''), from.rested ?? true)
    from.meanwhile?.(t.put)
    await end(t.c, 'b', from.restedAtEnd ?? true)
    t.put('page', '3')
    await end(t.c, 'a')
    return t.steps()
  }

  it('does not make the step of the agent at work a shared one', async () => {
    expect(await during({})).toEqual([['a', 'page', false]])
  })

  it.each<[string, Parameters<typeof during>[0]]>([
    ['its agent may have been at work before its snapshot', { rested: false }],
    ['its agent may still be at work', { restedAtEnd: false }],
    ['it looked only at a part of the folder', { folder: 'app' }]
  ])('does when %s', async (_, from) => {
    expect(await during(from)).toEqual([['a', 'page', true]])
  })

  it('cannot be told from one that did when the other agent changed something meanwhile', async () => {
    expect(await during({ meanwhile: (put) => put('app/style', '2') })).toEqual([['b', 'app/style', true], ['a', 'app/style page', true]])
  })
})
