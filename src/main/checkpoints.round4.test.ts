// Round 4 safety tests: concurrent writers, durable operations, directions, registration and retention.

import { execFileSync, spawn } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import type { CheckpointStep } from '../shared/checkpoints'
import { Checkpoints, type CheckpointsDeps } from './checkpoints'

vi.setConfig({ testTimeout: 60_000 })

const cleanup: string[] = []
const children: number[] = []

function temp(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  cleanup.push(dir)
  return dir
}

afterAll(() => {
  for (const pid of children) {
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {
      // already gone
    }
  }
  for (const dir of cleanup) {
    try {
      chmodSync(join(dir, 'sub'), 0o755)
    } catch {
      // not every folder has one
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

function workspace(files: Record<string, string | Buffer> = { 'a.txt': 'a original\n', 'c.txt': 'c original\n' }): string {
  const dir = temp('regatta-ws4-')
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true })
    writeFileSync(join(dir, name), content)
  }
  return dir
}

function make(extra: Partial<CheckpointsDeps> = {}, base = temp('regatta-base4-')) {
  const logs: string[] = []
  const c = new Checkpoints({ baseDir: () => base, emitChanged: () => {}, log: (m) => logs.push(m), retryDelayMs: 1, ...extra })
  return { c, base, logs }
}

async function turn(c: Checkpoints, sessionId: string, cwd: string, label: string, mutate: () => void | Promise<void>): Promise<CheckpointStep> {
  await c.stepStart(sessionId, 'fake', cwd, label)
  await mutate()
  await c.stepEnd(sessionId)
  const step = c.list(sessionId).find((s) => s.label === label)
  if (!step) throw new Error(`no step recorded for ${label}`)
  return step
}

function shadowDirOf(base: string): string {
  const dirs = readdirSync(base).filter((name) => statSync(join(base, name)).isDirectory())
  if (dirs.length !== 1) throw new Error(`expected one shadow folder, found ${dirs.length}`)
  return join(base, dirs[0]!)
}

function shadowGit(base: string, args: string[]): string {
  const dir = shadowDirOf(base)
  return execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_DIR: join(dir, 'git') } })
}

async function withFakeCommand(name: string, script: string, fn: () => Promise<void>): Promise<void> {
  const dir = temp('regatta-fake4-')
  writeFileSync(join(dir, name), script, { mode: 0o755 })
  const oldPath = process.env['PATH']
  process.env['PATH'] = `${dir}:${oldPath}`
  try {
    await fn()
  } finally {
    process.env['PATH'] = oldPath
  }
}

async function until(check: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting')
    await new Promise((r) => setTimeout(r, 25))
  }
}

/** A detached program that keeps `file` open for appending until it is killed. */
async function holdOpenForAppend(file: string): Promise<number> {
  const child = spawn('sh', ['-c', `exec 3>>'${file}'; sleep 120`], { detached: true, stdio: 'ignore' })
  child.unref()
  children.push(child.pid!)
  await new Promise((r) => setTimeout(r, 400))
  return child.pid!
}

describe('P1-1: the final check includes the change time', () => {
  it('keeps a same-length edit whose modification time was put back during the slow part', async () => {
    const cwd = workspace()
    const { c } = make()
    const step = await turn(c, 's1', cwd, 'edit', () => writeFileSync(join(cwd, 'a.txt'), 'agent-1\n'))
    const target = join(cwd, 'a.txt')
    const before = statSync(target)
    const dir = temp('regatta-hold4-')
    const reference = join(dir, 'reference')
    execFileSync('cp', ['-p', target, reference]) // keeps the exact modification time
    const hold = join(dir, 'hold')
    const entered = join(dir, 'entered')
    const counter = join(dir, 'count')
    writeFileSync(hold, '')
    const real = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
    // The second hash of the workspace file (the one inside the write step) is held after git computed it.
    const script = `#!/bin/sh
case "$*" in *hash-object*'${cwd}'*)
  n=$(cat '${counter}' 2>/dev/null || echo 0); n=$((n+1)); echo $n > '${counter}'
  if [ "$n" -eq 2 ] && [ -e '${hold}' ]; then
    out=$('${real}' "$@"); touch '${entered}'
    while [ -e '${hold}' ]; do sleep 0.05; done
    printf '%s\\n' "$out"; exit 0
  fi;;
esac
exec '${real}' "$@"
`
    await withFakeCommand('git', script, async () => {
      const pending = c.rollback(step.id)
      await until(() => existsSync(entered))
      writeFileSync(target, 'agent-X\n') // same length
      execFileSync('touch', ['-r', reference, target]) // modification time restored exactly
      expect(statSync(target).mtimeMs).toBe(before.mtimeMs)
      rmSync(hold)
      const res = await pending
      expect(res.files.find((f) => f.path === 'a.txt')?.action).toBe('kept')
    })
    expect(readFileSync(target, 'utf8')).toBe('agent-X\n')
  })
})

describe('P1-2: files that a program has open for writing are not replaced', () => {
  it('keeps an edited file and a deleted-by-rollback file while a program appends to it', async () => {
    const cwd = workspace({ 'a.txt': 'a original\n', 'new.txt': '' })
    const { c } = make()
    const step = await turn(c, 's1', cwd, 'edit and create', () => {
      writeFileSync(join(cwd, 'a.txt'), 'a agent\n')
      writeFileSync(join(cwd, 'new.txt'), 'new agent\n')
    })
    const pid = await holdOpenForAppend(join(cwd, 'a.txt'))

    const res = await c.rollback(step.id)

    const a = res.files.find((f) => f.path === 'a.txt')!
    expect(a.action).toBe('kept')
    expect(a.note).toBe('a program has this file open')
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('a agent\n')
    expect(res.files.find((f) => f.path === 'new.txt')?.action).toBe('rewound')

    process.kill(-pid, 'SIGKILL')
    await new Promise((r) => setTimeout(r, 200))
    const again = await c.rollback(step.id)
    expect(again.files.find((f) => f.path === 'a.txt')?.action).toBe('rewound')
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('a original\n')
  })

  it('refuses the whole operation when the open-file check cannot run', async () => {
    const cwd = workspace()
    const { c } = make()
    const step = await turn(c, 's1', cwd, 'edit', () => writeFileSync(join(cwd, 'a.txt'), 'a agent\n'))
    await withFakeCommand('lsof', '#!/bin/sh\necho broken >&2\nexit 2\n', async () => {
      const res = await c.rollback(step.id)
      expect(res.refused).toMatch(/which programs have these files open/)
    })
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('a agent\n')
  })
})

describe('P1-4: durability settings', () => {
  it('writes the fsync settings into the shadow repository config', async () => {
    const cwd = workspace()
    const { c, base } = make()
    await turn(c, 's1', cwd, 'edit', () => writeFileSync(join(cwd, 'a.txt'), 'a agent\n'))
    const config = readFileSync(join(shadowDirOf(base), 'git', 'config'), 'utf8')
    expect(config).toMatch(/fsync\s*=\s*objects,pack-metadata,reference,index/)
    expect(config).toMatch(/fsyncMethod\s*=\s*fsync/i)
    expect(shadowGit(base, ['config', '--get', 'core.fsync']).trim()).toBe('objects,pack-metadata,reference,index')
  })
})

describe('P2-6: retry continues the unfinished direction', () => {
  it.each([
    ['incomplete or stale', '["old","c.txt"]\n["new","c.txt"]'],
    ['refused', '\n["new","c.txt"]\n\n["new","c.txt","refused"]\n']
  ])('ignores %s rollback writes after a crash', async (_name, lines) => {
    const cwd = workspace()
    const { c, base } = make()
    const manual = join(cwd, 'c.txt')
    const step = await turn(c, 's1', cwd, 'delete', () => rmSync(manual))
    const dir = shadowDirOf(base)
    writeFileSync(join(dir, 'op.json'), JSON.stringify({
      v: 2, kind: 'rollback', stepId: step.id, opId: 'new', paths: ['c.txt'], rewoundBefore: [], pre: step.end, startedAt: 1
    }))
    writeFileSync(join(dir, 'op.applied'), lines)
    writeFileSync(manual, 'c original\n')
    const restarted = make({}, base).c
    await withFakeCommand('lsof', '#!/bin/sh\nexit 1\n', async () => {
      const redo = await restarted.redo(step.id)
      expect(redo.files[0]?.action).toBe('kept')
      expect(readFileSync(manual, 'utf8')).toBe('c original\n')
    })
  })

  it('recovers writes from both rollback attempts when neither history save succeeds', async () => {
    const cwd = workspace()
    const { c, base } = make()
    const edited = join(cwd, 'a.txt')
    const deleted = join(cwd, 'c.txt')
    const step = await turn(c, 's1', cwd, 'edit and delete', () => {
      writeFileSync(edited, 'agent\n')
      rmSync(deleted)
    })
    const blocked = join(shadowDirOf(base), `steps.json.${process.pid}.tmp`)
    mkdirSync(blocked)
    // The writer holds a.txt until Retry. Only c.txt is restored on the first attempt.
    await withFakeCommand('lsof', "#!/bin/sh\nprintf 'p123\\nf3\\naw\\n'\n", async () => {
      expect((await c.rollback(step.id)).summary).toContain('history could not be saved')
      expect(readFileSync(edited, 'utf8')).toBe('agent\n')
      expect(readFileSync(deleted, 'utf8')).toBe('c original\n')
    })
    await withFakeCommand('lsof', '#!/bin/sh\nexit 1\n', async () => {
      expect((await c.rollback(step.id)).summary).toContain('history could not be saved')
      expect(readFileSync(edited, 'utf8')).toBe('a original\n')
      rmSync(blocked, { recursive: true })
      await make({}, base).c.redo(step.id)
      expect(readFileSync(edited, 'utf8')).toBe('agent\n')
      expect(existsSync(deleted)).toBe(false)
    })
  })

  it('recovers only actual rollback writes when the history save fails', async () => {
    const cwd = workspace()
    const { c, base } = make()
    const manual = join(cwd, 'c.txt')
    const step = await turn(c, 's1', cwd, 'edit and delete', () => {
      writeFileSync(join(cwd, 'a.txt'), 'agent\n')
      rmSync(manual)
    })
    const dir = shadowDirOf(base)
    const blocked = join(dir, `steps.json.${process.pid}.tmp`)
    mkdirSync(blocked)
    // Restore c.txt by hand during the final writer check on a.txt, after the plan was saved.
    await withFakeCommand('lsof', `#!/bin/sh
if test -f "${join(dir, 'op.json')}"; then printf 'c original\\n' > "${manual}"; fi
exit 1
`, async () => {
      const result = await c.rollback(step.id)
      expect(result.summary).toContain('history could not be saved')
      expect(result.files.find((f) => f.path === 'c.txt')?.action).toBe('kept')
    })
    rmSync(blocked, { recursive: true })
    const restarted = make({}, base).c
    await withFakeCommand('lsof', '#!/bin/sh\nexit 1\n', async () => {
      const redo = await restarted.redo(step.id)
      expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('agent\n')
      expect(existsSync(manual)).toBe(true)
      expect(redo.files.find((f) => f.path === 'c.txt')?.action).toBe('kept')
    })
  })

  it('recovers the writes of a rollback that follows a crash in the middle of a record', async () => {
    const cwd = workspace()
    const { c, base } = make()
    const step = await turn(c, 's1', cwd, 'edit', () => writeFileSync(join(cwd, 'a.txt'), 'agent\n'))
    const dir = shadowDirOf(base)
    writeFileSync(join(dir, 'op.applied'), '["old","c.txt"]')
    const blocked = join(dir, `steps.json.${process.pid}.tmp`)
    mkdirSync(blocked)
    await withFakeCommand('lsof', '#!/bin/sh\nexit 1\n', async () => {
      expect((await c.rollback(step.id)).summary).toContain('history could not be saved')
      rmSync(blocked, { recursive: true })
      const redo = await make({}, base).c.redo(step.id)
      expect(redo.files.find((f) => f.path === 'a.txt')?.action).not.toBe('kept')
      expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('agent\n')
    })
  })

  it('does not touch a file whose write cannot be recorded first', async () => {
    const cwd = workspace()
    const { c, base } = make()
    const step = await turn(c, 's1', cwd, 'edit', () => writeFileSync(join(cwd, 'a.txt'), 'agent\n'))
    const blocked = join(shadowDirOf(base), 'op.applied')
    mkdirSync(blocked)
    await withFakeCommand('lsof', '#!/bin/sh\nexit 1\n', async () => {
      const res = await c.rollback(step.id)
      expect(res.files.find((f) => f.path === 'a.txt')?.note).toMatch(/could not be written/)
      expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('agent\n')
      rmSync(blocked, { recursive: true })
      expect((await c.rollback(step.id)).verified).toBe(true)
      expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('a original\n')
    })
  })

  it('has the record of a rollback write before the file changes', async () => {
    const cwd = workspace()
    const { c, base } = make()
    const step = await turn(c, 's1', cwd, 'edit', () => {
      writeFileSync(join(cwd, 'a.txt'), 'agent\n')
      writeFileSync(join(cwd, 'c.txt'), 'agent c\n')
    })
    const dir = shadowDirOf(base)
    const killed = join(workspace(), 'copy')
    // The second file is checked for writers after the first one was written: keep the state on disk at that moment.
    await withFakeCommand('lsof', `#!/bin/sh
if test -f "${join(dir, 'op.json')}" && grep -q original "${join(cwd, 'a.txt')}" && ! test -d "${killed}"; then
  mkdir "${killed}"; cp "${join(dir, 'op.json')}" "${join(dir, 'op.applied')}" "${killed}/"
fi
exit 1
`, async () => {
      await c.rollback(step.id)
    })
    expect(readFileSync(join(killed, 'op.applied'), 'utf8')).toContain('"a.txt"]')
    expect(readFileSync(join(killed, 'op.applied'), 'utf8')).not.toContain('"c.txt"]')
  })

  it('keeps the writes of an unrecorded rollback when the next record cannot be written', async () => {
    const cwd = workspace()
    const { c, base } = make()
    const step = await turn(c, 's1', cwd, 'edit', () => writeFileSync(join(cwd, 'a.txt'), 'agent\n'))
    const dir = shadowDirOf(base)
    const blockedHistory = join(dir, `steps.json.${process.pid}.tmp`)
    const blockedRecord = join(dir, `op.json.${process.pid}.tmp`)
    mkdirSync(blockedHistory)
    await withFakeCommand('lsof', '#!/bin/sh\nexit 1\n', async () => {
      expect((await c.rollback(step.id)).summary).toContain('history could not be saved')
      mkdirSync(blockedRecord)
      await c.redo(step.id)
      expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('a original\n')
      rmSync(blockedRecord, { recursive: true })
      rmSync(blockedHistory, { recursive: true })
      const redo = await make({}, base).c.redo(step.id)
      expect(redo.files.find((f) => f.path === 'a.txt')?.action).not.toBe('kept')
      expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('agent\n')
    })
  })

  it('never deletes a manually restored file on redo after a partial rollback', async () => {
    const cwd = workspace()
    const { c, base } = make()
    const manual = join(cwd, 'c.txt')
    const step = await turn(c, 's1', cwd, 'edit and delete', () => {
      writeFileSync(join(cwd, 'a.txt'), 'agent\n')
      rmSync(manual)
    })
    writeFileSync(manual, 'c original\n')

    // Only a.txt is eligible. Report an open writer for the first attempt.
    await withFakeCommand('lsof', "#!/bin/sh\nprintf 'p123\\nf3\\naw\\n'\n", async () => {
      await c.rollback(step.id)
      expect(c.list('s1')[0]?.partial).toBe(true)
    })
    const restarted = make({}, base).c
    await withFakeCommand('lsof', '#!/bin/sh\nexit 1\n', async () => {
      expect((await restarted.rollback(step.id)).verified).toBe(true)
      const redo = await restarted.redo(step.id)
      expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('agent\n')
      expect(existsSync(manual)).toBe(true)
      expect(redo.files.find((f) => f.path === 'c.txt')?.action).toBe('kept')
    })
  })

  it('counts only files actually restored across redo retries', async () => {
    const cwd = workspace()
    const { c, base } = make()
    const step = await turn(c, 's1', cwd, 'edit and create', () => {
      for (const path of ['a.txt', 'b.txt', 'c.txt']) writeFileSync(join(cwd, path), 'agent\n')
    })
    writeFileSync(join(cwd, 'c.txt'), 'my edit\n')
    await withFakeCommand('lsof', '#!/bin/sh\nexit 1\n', async () => {
      expect((await c.rollback(step.id)).verified).toBe(true)
    })
    // Only a.txt has a writer. Redo creates b.txt and leaves the user's c.txt alone.
    await withFakeCommand('lsof', "#!/bin/sh\nprintf 'p123\\nf3\\naw\\n'\n", async () => {
      const first = await c.redo(step.id)
      expect(first.verified).toBe(false)
      expect(first.files.find((f) => f.path === 'b.txt')?.action).toBe('restored')
    })
    const restarted = make({}, base).c
    await withFakeCommand('lsof', '#!/bin/sh\nexit 1\n', async () => {
      const retry = await restarted.redo(step.id)
      expect(readFileSync(join(cwd, 'c.txt'), 'utf8')).toBe('my edit\n')
      expect(retry.files.find((f) => f.path === 'c.txt')?.action).toBe('kept')
      expect(retry.summary).toContain('Restored 2 of 3 files')
    })
  })

  it('keeps "redo" as the direction of a partly finished redo, also after a restart', async () => {
    if (typeof process.getuid === 'function' && process.getuid() === 0) return
    const cwd = workspace({ 'a.txt': 'a original\n' })
    const { c, base } = make()
    const step = await turn(c, 's1', cwd, 'edit and create', () => {
      writeFileSync(join(cwd, 'a.txt'), 'a agent\n')
      mkdirSync(join(cwd, 'sub'))
      writeFileSync(join(cwd, 'sub', 'new.txt'), 'new agent\n')
    })
    const rolled = await c.rollback(step.id)
    expect(rolled.direction).toBe('rollback')
    chmodSync(join(cwd, 'sub'), 0o555)

    const partial = await c.redo(step.id)

    expect(partial.direction).toBe('redo')
    expect(partial.verified).toBe(false)
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('a agent\n')
    expect(existsSync(join(cwd, 'sub', 'new.txt'))).toBe(false)
    const mid = c.list('s1')[0]!
    expect(mid.partial).toBe(true)
    expect(mid.partialDirection).toBe('redo')

    const { c: after } = make({}, base)
    expect(after.list('s1')[0]?.partialDirection).toBe('redo')

    chmodSync(join(cwd, 'sub'), 0o755)
    const done = await after.redo(step.id)
    expect(done.verified).toBe(true)
    expect(done.files.every((f) => f.action === 'restored')).toBe(true)
    expect(readFileSync(join(cwd, 'sub', 'new.txt'), 'utf8')).toBe('new agent\n')
    expect(after.list('s1')[0]?.partial).toBeFalsy()
    expect(after.list('s1')[0]?.rolledBack).toBe(false)
  })

  it('records the direction after a recovered interrupted redo', async () => {
    const cwd = workspace()
    const { c, base } = make()
    const step = await turn(c, 's1', cwd, 'edit', () => writeFileSync(join(cwd, 'a.txt'), 'a agent\n'))
    await c.rollback(step.id)
    writeFileSync(
      join(shadowDirOf(base), 'op.json'),
      JSON.stringify({ v: 1, kind: 'redo', stepId: step.id, opId: 'x', paths: ['a.txt'], rewoundBefore: ['a.txt'], pre: step.start, startedAt: 1 })
    )
    const { c: after } = make({}, base)
    expect(after.list('s1')[0]).toMatchObject({ rolledBack: true, partial: true, partialDirection: 'redo' })
  })
})

describe('P2-7: records without a folder identity are not restorable', () => {
  it('refuses an older record and says why', async () => {
    const cwd = workspace()
    const { c, base } = make()
    const step = await turn(c, 's1', cwd, 'edit', () => writeFileSync(join(cwd, 'a.txt'), 'a agent\n'))
    const file = join(shadowDirOf(base), 'steps.json')
    const stored = JSON.parse(readFileSync(file, 'utf8'))
    delete stored[0].rootId
    writeFileSync(file, JSON.stringify(stored))
    const { c: after } = make({}, base)

    const res = await after.rollback(step.id)

    expect(res.refused).toMatch(/older version/)
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('a agent\n')
  })
})

describe('P2-8: a step that cannot be registered is shown as not protected', () => {
  it('shows the reason, and keeps the folder registered so a nested step cannot be rolled back', async () => {
    const parent = workspace({ 'p.txt': 'p\n' })
    const child = join(parent, 'child')
    mkdirSync(child)
    writeFileSync(join(child, 'x.txt'), 'x\n')
    const { c } = make({}, join(parent, '.store'))

    await expect(c.stepStart('s1', 'fake', parent, 'inside')).rejects.toThrow(/checkpoint storage/)

    const notice = c.list('s1')[0]!
    expect(notice.unprotected).toMatch(/checkpoint storage/)
    expect(notice.blockedReason).toMatch(/This turn is not protected/)
    expect(notice.id.startsWith('notice-')).toBe(true)

    const other = await turn(c, 's2', child, 'nested work', () => writeFileSync(join(child, 'x.txt'), 'x2\n'))
    expect(other.shared).toBe(true)
    expect((await c.rollback(other.id)).refused).toBeTruthy()

    await c.stepEnd('s1')
    const later = await turn(c, 's2', child, 'after', () => writeFileSync(join(child, 'x.txt'), 'x3\n'))
    expect(later.shared).toBeFalsy()
  })

  it('shows a notice when the folder cannot be read at all', async () => {
    const { c } = make()
    await expect(c.stepStart('s1', 'fake', join(tmpdir(), 'regatta-missing-folder-xyz'), 'gone')).rejects.toThrow()
    expect(c.list('s1')[0]?.unprotected).toMatch(/cannot be read/)
  })

  it('names it after the prompt when that is sent only after the step opened', async () => {
    const parent = workspace({ 'p.txt': 'p\n' })
    const { c, base } = make({}, join(parent, '.store'))
    const labels = (id: string): string[] => c.list(id).map((s) => s.label)
    // It holds the storage, it cannot be read, or its snapshot failed.
    await expect(c.stepStart('s1', 'fake', parent, 'not sent')).rejects.toThrow()
    await expect(c.stepStart('s2', 'fake', join(tmpdir(), 'regatta-missing-folder-xyz'), 'not sent')).rejects.toThrow()
    const cwd = workspace()
    await turn(c, 's3', cwd, 'before', () => writeFileSync(join(cwd, 'a.txt'), '1\n'))
    const lock = join(shadowDirOf(base), 'index.lock')
    writeFileSync(lock, '')
    await expect(c.stepStart('s3', 'fake', cwd, 'not sent')).rejects.toThrow()
    rmSync(lock)
    for (const id of ['s1', 's2', 's3']) c.relabelStep(id, 'the prompt')
    expect([labels('s1'), labels('s2'), labels('s3')]).toEqual([['the prompt'], ['the prompt'], ['the prompt', 'before']])

    // The turn is over: the next prompt is not its name.
    for (const id of ['s1', 's2', 's3']) {
      const ending = c.stepEnd(id)
      c.relabelStep(id, 'the next one')
      await ending
    }
    expect([labels('s1')[0], labels('s2')[0], labels('s3')[0]]).toEqual(['the prompt', 'the prompt', 'the prompt'])
  })
})

describe('P2-9: failed records are pruned as they are created', () => {
  it('keeps the newest two failed records and frees the snapshots of the others', async () => {
    const cwd = workspace()
    const { c, base } = make({ maxFailedRecords: 2 })
    for (let i = 0; i < 4; i++) {
      await c.stepStart('s1', 'fake', cwd, `t${i}`)
      writeFileSync(join(cwd, 'a.txt'), `${i}\n`)
      const lock = join(shadowDirOf(base), 'index.lock')
      writeFileSync(lock, '')
      await expect(c.stepEnd('s1')).rejects.toThrow()
      rmSync(lock)
    }
    expect(c.list('s1').filter((s) => s.failed)).toHaveLength(2)
    await until(() => {
      const ids = new Set(shadowGit(base, ['for-each-ref', '--format=%(refname)', 'refs/regatta/s/']).split('\n').filter(Boolean).map((r) => r.split('/')[3]))
      return ids.size <= 2
    })
  })
})
