import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { noticeFor } from '../../renderer/src/modes/video/notice'
import { VideoEngine } from './engine'
import { listSnapshots, recoverUndo, restoreSnapshot, snapshotFolder, trimSnapshots } from './store'

// Keep the real disk state at the selected boundary. A dead process cannot run its catch or finally writes.
let stopped = false
let stopAfter: (from: string, to: string) => boolean = () => false
let before: (from: string, to: string) => void = () => {}
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>()
  const guard = <Args extends unknown[]>(fn: (...args: Args) => unknown) => (...args: Args) => {
    if (stopped) throw new Error('stopped')
    before(String(args[0]), String(args[1]))
    const result = fn(...args)
    if (stopAfter(String(args[0]), String(args[1]))) {
      stopped = true
      throw new Error('stopped')
    }
    return result
  }
  return {
    ...fs, renameSync: guard(fs.renameSync), linkSync: vi.fn(guard(fs.linkSync)), unlinkSync: guard(fs.unlinkSync),
    rmSync: guard(fs.rmSync), writeFileSync: guard(fs.writeFileSync), copyFileSync: guard(fs.copyFileSync)
  }
})

let dataDir: string
afterEach(() => {
  vi.mocked(linkSync).mockReset()
  stopped = false
  stopAfter = () => false
  before = () => {}
  rmSync(dataDir, { recursive: true, force: true })
})

function video() {
  dataDir = mkdtempSync(join(tmpdir(), 'rg-undo-restart-'))
  const folder = join(dataDir, 'videos', 'clip')
  const history = join(folder, '.history')
  mkdirSync(join(folder, 'assets'), { recursive: true })
  writeFileSync(join(folder, 'video.json'), JSON.stringify({
    id: 'clip', title: 'Clip', aspect: '16:9', agent: 'fake', status: 'ready', duration: 8,
    scenes: [{ id: 'opening' }]
  }))
  const index = join(folder, 'index.html')
  const logo = join(folder, 'assets', 'logo')
  writeFileSync(index, 'old')
  writeFileSync(logo, 'old logo')
  writeFileSync(join(folder, 'old.txt'), 'only in the snapshot')
  snapshotFolder(folder, '1')
  rmSync(join(folder, 'old.txt'))
  writeFileSync(index, 'current')
  writeFileSync(logo, 'current logo')
  writeFileSync(join(folder, 'new.txt'), 'only in the video')
  const restart = () => new VideoEngine({
    dataDir, resourcesDir: dataDir, root: () => '', env: () => ({}), agents: () => [],
    emit: () => {}, emitRemoved: () => {},
    run: () => { throw new Error('Unexpected agent turn') },
    spawnRender: () => { throw new Error('Unexpected render') }
  })
  const undo = () => restoreSnapshot(folder, '1')
  const scratch = () => join(history, readdirSync(history).find((name) => name.startsWith('.restore-'))!)
  return { folder, history, index, logo, restart, undo, scratch }
}

function interrupt(run: () => unknown, at: typeof stopAfter): void {
  stopAfter = at
  try { run() } catch { /* The process stopped. */ }
  expect(stopped).toBe(true)
  stopped = false
  stopAfter = () => false
}

it.each([1, 2, 3])('puts the current video back after moving original %i', (step) => {
  const { folder, index, logo, restart, undo } = video()
  interrupt(undo, (_, to) => basename(dirname(to)) === 'previous' && --step === 0)
  restart()
  expect(readFileSync(index, 'utf8')).toBe('current')
  expect(readFileSync(logo, 'utf8')).toBe('current logo')
  expect(readFileSync(join(folder, 'new.txt'), 'utf8')).toBe('only in the video')
  expect(existsSync(join(folder, 'old.txt'))).toBe(false)
  expect(listSnapshots(folder)).toEqual(['1'])
  writeFileSync(index, 'later')
  expect(restart().list()[0]?.canUndo).toBe(true)
  expect(readFileSync(index, 'utf8')).toBe('later')
})

const committed = (_: string, to: string) => basename(to) === 'used'
const published = (_: string, to: string) => basename(to).startsWith('.restore-')
const originalsMoved = (_: string, to: string) => basename(to) === 'new.txt' && basename(dirname(to)) === 'previous'

it.each(['undo', 'recover before', 'recover after', 'roll back'])('can %s on a volume without hard links', (step) => {
  const { folder, index, logo, restart, undo } = video()
  vi.mocked(linkSync).mockImplementation(() => {
    throw Object.assign(new Error('No hard links'), { code: 'EOPNOTSUPP' })
  })
  if (step === 'undo') undo()
  else if (step === 'roll back') {
    before = (_, to) => { if (to === join(folder, 'old.txt')) throw new Error('EIO') }
    expect(undo).toThrow('EIO')
  } else interrupt(undo, step === 'recover before' ? originalsMoved : committed)
  const installed = step === 'undo' || step === 'recover after'
  expect(restart().list()[0]?.undoWarning).toBeUndefined()
  expect(readFileSync(index, 'utf8')).toBe(installed ? 'old' : 'current')
  expect(readFileSync(logo, 'utf8')).toBe(installed ? 'old logo' : 'current logo')
  expect(listSnapshots(folder)).toEqual(installed ? [] : ['1'])
})

it('treats a linked file as installed even if removing its staging name fails', () => {
  const { folder, index, restart, undo } = video()
  before = (from, to) => {
    if (basename(from) === 'index.html' && to === 'undefined') throw new Error('EBUSY')
  }
  undo()
  expect(readFileSync(index, 'utf8')).toBe('old')
  expect(listSnapshots(folder)).toEqual([])
  expect(restart().list()[0]?.undoWarning).toBeUndefined()
})

it('records symlinks without following them and can return them after a stop', () => {
  const { folder, history, index, restart, undo } = video()
  const outside = join(dataDir, 'outside')
  writeFileSync(outside, 'untouched')
  const link = join(folder, 'alias')
  const loop = join(folder, 'assets', 'loop')
  symlinkSync(outside, link)
  symlinkSync('loop', loop)
  interrupt(undo, originalsMoved)
  expect(restart().list()[0]?.undoWarning).toBeUndefined()
  expect(readlinkSync(link)).toBe(outside)
  expect(readlinkSync(loop)).toBe('loop')
  const elsewhere = join(dataDir, 'elsewhere')
  mkdirSync(elsewhere)
  writeFileSync(join(elsewhere, '.DS_Store'), 'unrelated')
  symlinkSync(elsewhere, join(folder, 'assets', 'linked-folder'))
  const retired = readdirSync(history).filter((name) => name.startsWith('.recovered-'))
  undo()
  expect(readdirSync(history)).toEqual(retired)
  expect(readFileSync(index, 'utf8')).toBe('old')
  expect(readFileSync(outside, 'utf8')).toBe('untouched')
})

it.each(['.DS_Store', '._index.html', 'Thumbs.db', 'desktop.ini'])('leaves system file %s in place during Undo', (name) => {
  const { folder, index, undo } = video()
  stopAfter = (from, to) => {
    if (published(from, to)) writeFileSync(join(folder, name), 'mine')
    return false
  }
  undo()
  expect(readFileSync(index, 'utf8')).toBe('old')
  expect(readFileSync(join(folder, name), 'utf8')).toBe('mine')
})

it.each([originalsMoved, committed])('ignores desktop metadata on either side of the decision at %s', (at) => {
  const { folder, index, restart, scratch, undo } = video()
  interrupt(undo, at)
  const dir = scratch()
  writeFileSync(join(dir, 'desktop.ini'), 'mine')
  writeFileSync(join(folder, 'Thumbs.db'), 'thumbs')
  expect(restart().list()[0]?.undoWarning).toBeUndefined()
  expect(readFileSync(index, 'utf8')).toBe(at === committed ? 'old' : 'current')
  expect(readFileSync(join(folder, 'Thumbs.db'), 'utf8')).toBe('thumbs')
})

it.each(['publish', 'install', 'rollback'])('keeps a late file in the live folder during %s', (step) => {
  const { folder, index, undo } = video()
  const notes = join(folder, 'my notes')
  stopAfter = (from, to) => {
    if (step === 'publish' ? published(from, to) : committed(from, to)) writeFileSync(notes, 'later')
    return false
  }
  if (step === 'rollback') {
    before = (_, to) => { if (to === join(folder, 'old.txt')) throw new Error('EIO') }
    expect(undo).toThrow('EIO')
  } else undo()
  expect(readFileSync(notes, 'utf8')).toBe('later')
  expect(readFileSync(index, 'utf8')).toBe(step === 'rollback' ? 'current' : 'old')
})

it.each([originalsMoved, committed])('returns missing files beside a late file on restart at %s', (at) => {
  const { folder, index, logo, restart, undo } = video()
  interrupt(undo, at)
  const notes = join(folder, 'my notes')
  writeFileSync(notes, 'later')
  expect(restart().list()[0]?.undoWarning).toBeUndefined()
  expect(readFileSync(notes, 'utf8')).toBe('later')
  expect(readFileSync(index, 'utf8')).toBe(at === committed ? 'old' : 'current')
  expect(readFileSync(logo, 'utf8')).toBe(at === committed ? 'old logo' : 'current logo')
})

it.each([originalsMoved, committed])('fills other gaps without replacing a late file with the same name at %s', (at) => {
  const { folder, index, logo, restart, scratch, undo } = video()
  interrupt(undo, at)
  writeFileSync(index, 'newer')
  const dir = scratch()
  for (let i = 0; i < 2; i++) {
    expect(restart().list()[0]?.undoWarning).toContain(dir)
    expect(readFileSync(index, 'utf8')).toBe('newer')
    expect(readFileSync(logo, 'utf8')).toBe(at === committed ? 'old logo' : 'current logo')
    expect(readFileSync(join(folder, at === committed ? 'old.txt' : 'new.txt'), 'utf8')).toMatch(/only in/)
    expect(readFileSync(join(dir, 'previous', 'index.html'), 'utf8')).toBe('current')
  }
})

it.each(['staged', 'used'])('leaves a late file in %s without leaving the live video empty', (side) => {
  const { index, logo, scratch, undo } = video()
  stopAfter = (from, to) => {
    if (committed(from, to)) writeFileSync(join(dirname(to), side, 'a-note'), 'mine')
    return false
  }
  expect(undo).toThrow('Undo could not finish safely')
  expect(readFileSync(join(scratch(), side, 'a-note'), 'utf8')).toBe('mine')
  expect(readFileSync(index, 'utf8')).toBe('old')
  expect(readFileSync(logo, 'utf8')).toBe('old logo')
})

it.each([originalsMoved, committed])('ignores nested Finder files on restart at %s', (at) => {
  const { index, restart, scratch, undo } = video()
  interrupt(undo, at)
  const dir = scratch()
  const side = at === committed ? 'staged' : 'previous'
  writeFileSync(join(dir, '.DS_Store'), 'finder')
  writeFileSync(join(dir, side, 'assets', '._logo'), 'mine')
  expect(restart().list()[0]?.undoWarning).toBeUndefined()
  expect(readFileSync(join(dirname(index), 'assets', '._logo'), 'utf8')).toBe('mine')
  expect(readFileSync(index, 'utf8')).toBe(at === committed ? 'old' : 'current')
})

it('keeps a sidecar that arrived inside the originals during a successful Undo', () => {
  const { history, index, undo } = video()
  before = (from, to) => {
    if (committed(from, to)) writeFileSync(join(dirname(to), 'previous', 'assets', '._logo'), 'mine')
  }
  undo()
  const saved = readdirSync(history).find((name) => name.startsWith('.recovered-'))!
  expect(readFileSync(join(history, saved, 'previous', 'assets', '._logo'), 'utf8')).toBe('mine')
  expect(readFileSync(index, 'utf8')).toBe('old')
})

it.each(['copy', 'journal', 'publish'])('does not touch live files after a stop at %s', (step) => {
  const { restart, undo, index, history } = video()
  interrupt(undo, (from, to) => {
    if (step === 'copy') return basename(dirname(to)) === 'staged'
    if (step === 'journal') return basename(from) === 'op.json'
    return published(from, to)
  })
  const pending = readdirSync(history).filter((name) => name.startsWith('.pending-'))
  expect(restart().list()[0]?.canUndo).toBe(true)
  expect(readFileSync(index, 'utf8')).toBe('current')
  for (const name of pending) expect(existsSync(join(history, name))).toBe(true)
})

it.each(['decision', 'assets', 'index.html', 'old.txt', 'unlink', 'retire'])('finishes Undo once after a stop at %s', (step) => {
  const { folder, index, logo, restart, undo } = video()
  interrupt(undo, (from, to) => {
    if (step === 'decision') return committed(from, to)
    if (step === 'retire') return basename(to).startsWith('.recovered-')
    if (step === 'unlink') return basename(from) === 'index.html' && to === 'undefined'
    return dirname(to) === folder && basename(to) === step
  })
  expect(restart().list()[0]?.canUndo).toBe(false)
  expect(readFileSync(index, 'utf8')).toBe('old')
  expect(readFileSync(logo, 'utf8')).toBe('old logo')
  expect(readFileSync(join(folder, 'old.txt'), 'utf8')).toBe('only in the snapshot')
  expect(existsSync(join(folder, 'new.txt'))).toBe(false)
  expect(listSnapshots(folder)).toEqual([])
  writeFileSync(index, 'later')
  restart()
  expect(readFileSync(index, 'utf8')).toBe('later')
})

it.each([originalsMoved, committed])('can stop again during recovery from %s', (boundary) => {
  const { folder, index, logo, restart, undo } = video()
  interrupt(undo, boundary)
  interrupt(restart, (_, to) => to === index)
  const expected = boundary === committed ? 'old' : 'current'
  restart()
  expect(readFileSync(index, 'utf8')).toBe(expected)
  expect(readFileSync(logo, 'utf8')).toBe(`${expected} logo`)
  expect(listSnapshots(folder)).toEqual(boundary === committed ? [] : ['1'])
})

it.each(['retract', 'reverse decision', 'put back'])('recovers a stop during error handling at %s', (step) => {
  const { folder, index, logo, restart, undo } = video()
  let reversing = false
  before = (_, to) => {
    if (to === join(folder, 'old.txt') && !reversing) {
      reversing = true
      throw new Error('ENOSPC')
    }
  }
  interrupt(undo, (from, to) => {
    if (!reversing) return false
    if (step === 'retract') return basename(dirname(to)) === 'staged'
    if (step === 'reverse decision') return basename(from) === 'used'
    return to === index
  })
  const expected = step === 'retract' ? 'old' : 'current'
  expect(restart().list()[0]?.undoWarning).toBeUndefined()
  expect(readFileSync(index, 'utf8')).toBe(expected)
  expect(readFileSync(logo, 'utf8')).toBe(`${expected} logo`)
  expect(listSnapshots(folder)).toEqual(step === 'retract' ? [] : ['1'])
})

it('does not overwrite a file created between the recovery scan and the write', () => {
  const { index, restart, undo, scratch } = video()
  interrupt(undo, committed)
  before = (_, to) => {
    if (to === index) writeFileSync(index, 'newer')
  }
  expect(restart().list()[0]?.undoWarning).toContain(scratch())
  expect(readFileSync(index, 'utf8')).toBe('newer')
  expect(readFileSync(join(scratch(), 'staged', 'index.html'), 'utf8')).toBe('old')
})

it('checks the destination again when a volume refuses the hard link', () => {
  const { index, restart, undo, scratch } = video()
  interrupt(undo, committed)
  vi.mocked(linkSync).mockImplementationOnce(() => {
    writeFileSync(index, 'later')
    throw Object.assign(new Error('No hard links'), { code: 'EPERM' })
  })
  expect(restart().list()[0]?.undoWarning).toContain(scratch())
  expect(readFileSync(index, 'utf8')).toBe('later')
  expect(readFileSync(join(scratch(), 'staged', 'index.html'), 'utf8')).toBe('old')
})

it('does not reuse passing checks for the old video after the engine commits Undo', async () => {
  const { restart, index } = video()
  const engine = restart()
  stopAfter = committed
  await expect(engine.undo('clip')).rejects.toThrow()
  expect(stopped).toBe(true)
  stopped = false
  stopAfter = () => false
  const loaded = restart().list()[0]!
  expect(loaded.status).toBe('failed')
  expect(loaded.duration).toBeNull()
  expect(loaded.undoWarning).toBeUndefined()
  expect(readFileSync(index, 'utf8')).toBe('old')
})

it.each(['same name', 'nested edit', 'link', 'second swap', 'bad journal', 'lost snapshot'])(
  'keeps every file and shows the location for %s', async (problem) => {
    const { folder, index, logo, restart, undo, history, scratch } = video()
    interrupt(undo, problem === 'nested edit' ? (_, to) => to === join(folder, 'assets') : originalsMoved)
    const dir = scratch()
    const original = join(dir, 'previous', 'index.html')
    switch (problem) {
      case 'same name': writeFileSync(index, 'newer'); break
      case 'nested edit': writeFileSync(logo, 'new logo'); break
      case 'link': symlinkSync(join(folder, 'absent'), index); break
      case 'second swap': mkdirSync(join(history, '.restore-other')); break
      case 'bad journal': writeFileSync(join(dir, 'op.json'), '{'); break
      case 'lost snapshot': renameSync(join(history, '1'), join(history, '2')); break
    }
    const engine = restart()
    const project = engine.list()[0]!
    expect(project.status).toBe('failed')
    expect(project.canUndo).toBe(false)
    expect(project.duration).toBeNull()
    const notice = noticeFor(project, false, 'ready')
    expect(notice?.title).toBe('Undo needs attention')
    expect(notice?.line).toContain(problem === 'second swap' ? history : dir)
    await expect(engine.savePlan('clip', 'unsafe', false)).rejects.toThrow(history)
    await expect(engine.undo('clip')).rejects.toThrow(history)
    expect(readFileSync(original, 'utf8')).toBe('current')
    if (problem === 'same name') expect(readFileSync(index, 'utf8')).toBe('newer')
    if (problem === 'nested edit') expect(readFileSync(logo, 'utf8')).toBe('new logo')
    if (problem === 'same name' || problem === 'link') expect(readFileSync(join(folder, 'new.txt'), 'utf8')).toBe('only in the video')
    if (problem === 'nested edit') expect(readFileSync(index, 'utf8')).toBe('old')
  }
)

it('keeps legacy and pending folders even when history is trimmed', () => {
  const { folder, history, restart } = video()
  const legacy = join(history, '.restore-old', 'previous')
  const pending = join(history, '.pending-old')
  for (const dir of [legacy, pending]) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'notes'), 'mine')
  }
  trimSnapshots(folder, 0)
  expect(restart().list()[0]?.undoWarning).toContain(dirname(legacy))
  for (const dir of [legacy, pending]) expect(readFileSync(join(dir, 'notes'), 'utf8')).toBe('mine')
})

it('leaves the original video and snapshot alone if the journal cannot be written', () => {
  const { folder, history, index, undo } = video()
  before = (file) => { if (basename(file) === 'op.json') throw new Error('ENOSPC') }
  expect(undo).toThrow('ENOSPC')
  expect(readFileSync(index, 'utf8')).toBe('current')
  expect(readdirSync(history)).toEqual(['1'])
  expect(listSnapshots(folder)).toEqual(['1'])
})

it('never cleans up another folder that took the old staging name', () => {
  const { undo, index } = video()
  let pending = ''
  before = (from, to) => {
    if (published(from, to)) pending = from
    if (committed(from, to)) {
      mkdirSync(pending)
      writeFileSync(join(pending, 'notes'), 'mine')
      throw new Error('EIO')
    }
  }
  expect(undo).toThrow('EIO')
  expect(readFileSync(join(pending, 'notes'), 'utf8')).toBe('mine')
  expect(readFileSync(index, 'utf8')).toBe('current')
})

it.each(['EROFS', 'ENOSPC'])('retries after a recovery write failed with %s', (code) => {
  const { restart, undo, index, scratch } = video()
  interrupt(undo, originalsMoved)
  before = (_, to) => { if (to === index) throw new Error(code) }
  expect(restart().list()[0]?.undoWarning).toContain(scratch())
  expect(readFileSync(join(scratch(), 'previous', 'index.html'), 'utf8')).toBe('current')
  before = () => {}
  expect(restart().list()[0]?.canUndo).toBe(true)
  expect(readFileSync(index, 'utf8')).toBe('current')
})

it('does not recreate a missing video or follow a replacement history link', () => {
  const { folder, history, undo, restart } = video()
  interrupt(undo, originalsMoved)
  const moved = join(dataDir, 'moved')
  renameSync(history, moved)
  symlinkSync(moved, history)
  expect(restart().list()[0]?.undoWarning).toContain(history)
  renameSync(folder, join(dataDir, 'gone'))
  expect(recoverUndo(folder)).toContain(folder)
  expect(existsSync(folder)).toBe(false)
})
