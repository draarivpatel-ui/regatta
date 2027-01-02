// RelayService against a fake session manager: schedules, cancels and the carry-over brief.

import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { LimitInfo, PaneNotice, SessionInfo, SessionStatus } from '../shared/types'
import type { SessionManager } from './sessions'
import { RelayService } from './relay-service'
import { CODEX } from './status/input-box.screens'

interface Written {
  id: string
  text: string
  fromUser: boolean
}

/** A SessionManager stand-in: sessions in a map, writes recorded, no pty, no Electron. */
function fakeSessions(
  sessions: SessionInfo[],
  created: SessionInfo[] = [],
  emitted: (LimitInfo | null)[] = []
): SessionManager & { written: Written[]; dismissed: string[]; notices: { id: string; notice: PaneNotice | null }[]; notReady: Set<string>; holdEnter: boolean; newStatus: SessionStatus | null; hold: boolean; held: { id: string; data: string; fromUser: boolean; control?: { cancelled?: () => boolean; delivered?: () => void } }[]; release: () => void } {
  const map = new Map(sessions.map((s) => [s.id, s]))
  const manager = {
    written: [] as Written[],
    dismissed: [] as string[],
    notices: [] as { id: string; notice: PaneNotice | null }[],
    /** Panes whose agent has not switched bracketed paste on yet. */
    notReady: new Set<string>(),
    /** When true, only an Enter waits in `held`, like a submit queued behind a checkpoint. */
    holdEnter: false,
    /** When set, a created pane starts in this status and stays there, like a question on screen. */
    newStatus: null as SessionStatus | null,
    /** When true, writes wait in `held` instead of reaching the pane, like input queued behind a checkpoint. */
    hold: false,
    held: [] as { id: string; data: string; fromUser: boolean; control?: { cancelled?: () => boolean; delivered?: () => void } }[],
    onUserInput: null as ((id: string) => void) | null,
    onUserSubmit: null as ((id: string, text: string, edited: boolean) => void) | null,
    get: (id: string) => map.get(id),
    lastPrompt: (id: string) => map.get(id)?.title === 'ask-me' ? 'fix the failing auth test' : '',
    screenText: (id: string) =>
      id === 'new01' ? CODEX : map.has(id) ? 'Test Agent 1.0\n> fix the tests\nDone. 21 tests pass.' : '',
    size: (id: string) => (map.has(id) ? { cols: 120, rows: 30 } : { cols: 100, rows: 30 }),
    pasteReady: (id: string) => map.has(id) && !manager.notReady.has(id),
    notify: (id: string, notice: PaneNotice | null) => {
      manager.notices.push({ id, notice })
      const info = map.get(id)
      if (info) info.notice = notice
    },
    paste: (id: string, data: string, fromUser = true, control?: { cancelled?: () => boolean; delivered?: () => void }) =>
      manager.write(id, data, fromUser, control),
    write: (id: string, data: string, fromUser = true, control?: { cancelled?: () => boolean; delivered?: () => void }) => {
      if (manager.hold || (manager.holdEnter && data === '\r')) {
        manager.held.push({ id, data, fromUser, control })
        return
      }
      if (control?.cancelled?.()) return
      manager.written.push({ id, text: data, fromUser })
      control?.delivered?.()
    },
    /** Lets the held writes reach the pane, in order, like a drained input queue. */
    release: () => {
      manager.hold = false
      manager.holdEnter = false
      for (const job of manager.held.splice(0)) {
        if (job.control?.cancelled?.()) continue
        manager.written.push({ id: job.id, text: job.data, fromUser: job.fromUser })
        job.control?.delivered?.()
      }
    },
    dismissLimit: (id: string) => {
      const info = map.get(id)
      manager.dismissed.push(id)
      if (!info) return
      info.limit = null
      emitted.push(null)
    },
    create: async (opts: { agent: string; cols: number; rows: number; cwd?: string }, project?: string) => {
      const info: SessionInfo = {
        id: 'new01',
        agent: opts.agent as SessionInfo['agent'],
        title: 'codex',
        cwd: opts.cwd ?? '/tmp',
        project: project ?? opts.cwd ?? '/tmp',
        command: 'codex',
        args: [],
        createdAt: Date.now(),
        pid: 1,
        status: manager.newStatus ?? { state: 'starting', since: Date.now(), reason: 'launched', source: 'process' },
        exitCode: null,
        signals: 'notify',
        worktree: null,
        branch: null,
        limit: null,
        transcriptPath: null,
        account: null
      }
      map.set(info.id, info)
      created.push(info)
      // The new pane leaves "starting" a moment later, like a real agent does, unless a test
      // holds it in a status of its own (a question on screen).
      if (!manager.newStatus) {
        setTimeout(() => {
          info.status = { state: 'working', since: Date.now(), reason: 'launched', source: 'process' }
        }, 20)
      }
      return info
    }
  }
  return manager as unknown as SessionManager & { written: Written[]; dismissed: string[]; notices: { id: string; notice: PaneNotice | null }[]; notReady: Set<string>; holdEnter: boolean; newStatus: SessionStatus | null; hold: boolean; held: { id: string; data: string; fromUser: boolean; control?: { cancelled?: () => boolean; delivered?: () => void } }[]; release: () => void }
}

function session(id: string, limit: LimitInfo | null): SessionInfo {
  return {
    id,
    agent: 'fake',
    title: 'ask-me',
    cwd: '/tmp',
    command: 'node',
    args: [],
    createdAt: 0,
    pid: 1,
    status: { state: 'waiting', since: 0, reason: 'hit its usage limit', source: 'output' },
    exitCode: null,
    signals: 'output',
    worktree: null,
    branch: null,
    limit,
    transcriptPath: null,
    account: null
  }
}

const LIMIT: LimitInfo = { text: "You've hit your usage limit.", resetsAt: 1_000_000, resumeScheduled: false }

describe('RelayService: resume at reset', () => {
  it('waits for the reset after the clock moves back', async () => {
    vi.useFakeTimers()
    try {
      const hour = 3_600_000
      const s = fakeSessions([session('aaa', { ...LIMIT, resetsAt: Date.now() + hour })])
      const relay = new RelayService({ sessions: s, emitLimit: () => undefined })
      relay.resumeLater('aaa')
      vi.setSystemTime(Date.now() - hour)
      await vi.advanceTimersByTimeAsync(hour + 30_000)
      expect(s.written).toEqual([])
      expect(s.get('aaa')?.limit?.resumeScheduled).toBe(true)
      await vi.advanceTimersByTimeAsync(hour + 100)
      expect(s.written.map((w) => w.text)).toEqual(['continue', '\r'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('marks the session scheduled and types continue when the reset time comes', async () => {
    const emitted: (LimitInfo | null)[] = []
    const s = fakeSessions([session('aaa', LIMIT)], [], emitted)
    const relay = new RelayService({ sessions: s, emitLimit: (_id, limit) => emitted.push(limit) })
    relay.resumeLater('aaa')
    expect(s.get('aaa')?.limit?.resumeScheduled).toBe(true)
    expect(emitted.at(-1)?.resumeScheduled).toBe(true)

    await new Promise((done) => setTimeout(done, 150))
    expect(s.written.map((w) => w.text)).toEqual(['continue', '\r'])
    expect(s.written.every((w) => w.fromUser === false)).toBe(true)
    expect(s.get('aaa')?.limit).toBeNull()
  })

  it('refuses to schedule without a reset time', () => {
    const s = fakeSessions([session('aaa', { text: 'usage limit reached', resetsAt: null, resumeScheduled: false })])
    const relay = new RelayService({ sessions: s, emitLimit: () => undefined })
    expect(() => relay.resumeLater('aaa')).toThrow(/did not say when its limit resets/)
  })

  it('cancels a scheduled resume and forgets a dismissed card', () => {
    const emitted: (LimitInfo | null)[] = []
    const s = fakeSessions([session('aaa', LIMIT)], [], emitted)
    const relay = new RelayService({ sessions: s, emitLimit: (_id, limit) => emitted.push(limit) })

    relay.resumeLater('aaa')
    relay.cancel('aaa')
    expect(s.get('aaa')?.limit?.resumeScheduled).toBe(false)
    expect(s.get('aaa')?.limit?.text).toBe(LIMIT.text)

    relay.cancel('aaa')
    expect(s.get('aaa')?.limit).toBeNull()
    expect(emitted.at(-1)).toBeNull()
  })

  it('cancels the schedule when the user types in the pane', async () => {
    const s = fakeSessions([session('aaa', LIMIT)])
    const relay = new RelayService({ sessions: s, emitLimit: () => undefined })
    relay.resumeLater('aaa')
    s.onUserInput?.('aaa')
    expect(s.get('aaa')?.limit?.resumeScheduled).toBe(false)
    // The card itself stays: only the waiting was cancelled.
    expect(s.dismissed).toHaveLength(0)
    await new Promise((done) => setTimeout(done, 30))
    expect(s.written).toHaveLength(0)
  })
})

describe('RelayService: a reset more than 24 days away', () => {
  it('waits for it instead of typing at once', async () => {
    vi.useFakeTimers()
    try {
      const day = 24 * 3_600_000
      const s = fakeSessions([session('aaa', { ...LIMIT, resetsAt: Date.now() + 40 * day })])
      const relay = new RelayService({ sessions: s, emitLimit: () => undefined })
      relay.resumeLater('aaa')
      await vi.advanceTimersByTimeAsync(39 * day)
      expect(s.written).toEqual([])
      expect(s.get('aaa')?.limit?.resumeScheduled).toBe(true)
      await vi.advanceTimersByTimeAsync(2 * day)
      expect(s.written.map((w) => w.text)).toEqual(['continue', '\r'])
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('RelayService: continue in another agent', () => {
  it('refuses the plain shell', async () => {
    const s = fakeSessions([session('aaa', LIMIT)])
    const relay = new RelayService({ sessions: s, emitLimit: () => undefined })
    await expect(relay.continueIn('aaa', 'shell')).rejects.toThrow(/not the Terminal/)
  })

  it('keeps the original project when a pane in its worktree is handed over', async () => {
    const created: SessionInfo[] = []
    const from = session('aaa', LIMIT)
    from.cwd = '/tmp/project-worktree'
    from.project = '/tmp/project'
    const s = fakeSessions([from], created)
    const relay = new RelayService({ sessions: s, emitLimit: () => undefined })

    const info = await relay.continueIn('aaa', 'codex')

    expect(info.cwd).toBe('/tmp/project-worktree')
    expect(info.project).toBe('/tmp/project')
  })

  it('builds the brief, opens a new pane and clears the old limit', async () => {
    const created: SessionInfo[] = []
    const emitted: (LimitInfo | null)[] = []
    const s = fakeSessions([session('aaa', LIMIT)], created, emitted)
    const relay = new RelayService({ sessions: s, emitLimit: (_id, limit) => emitted.push(limit) })

    const info = await relay.continueIn('aaa', 'codex')
    expect(info.id).toBe('new01')
    expect(info.agent).toBe('codex')
    expect(created[0]?.cwd).toBe('/tmp')
    // The old pane keeps its card until the brief has arrived.
    expect(s.get('aaa')?.limit).not.toBeNull()

    await vi.waitFor(() => expect(s.written.at(-1)?.text).toBe('\r'), { timeout: 5000 })
    // The old pane forgets its limit once the brief is there, so its card goes away.
    expect(s.get('aaa')?.limit).toBeNull()
    expect(emitted.at(-1)).toBeNull()
    const typed = s.written.map((w) => w.text).join('')
    expect(typed).toContain('Continuing work that Test Agent started. It stopped at its usage limit.')
    expect(typed).toContain('What the user asked last:\nfix the failing auth test')
    expect(typed).toContain('The end of its screen:\nTest Agent 1.0')
    expect(typed).toContain('Carry on from here.')
    expect(typed.endsWith('\r')).toBe(true)
  })


  it('cancels the old pane timer as soon as a handoff starts, even while git is slow', async () => {
    vi.useFakeTimers({ now: new Date(2026, 9, 14, 10, 0, 0) })
    const bin = mkdtempSync(join(tmpdir(), 'regatta-relay-git-'))
    const oldPath = process.env['PATH']
    try {
      const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
      const wrapper = `#!/bin/sh
case "$1" in
  status|diff) sleep 0.5; exit 0 ;;
esac
exec '${realGit}' "$@"
`
      const wrapperPath = join(bin, 'git')
      writeFileSync(wrapperPath, wrapper)
      chmodSync(wrapperPath, 0o755)
      process.env['PATH'] = `${bin}:${oldPath ?? ''}`

      const info = { ...session('aaa', { ...LIMIT, resetsAt: Date.now() + 3_600_000 }) }
      const s = fakeSessions([info])
      const relay = new RelayService({ sessions: s, emitLimit: () => undefined })
      relay.resumeLater('aaa')
      const wait = info.limit!.resetsAt! + 30_000 - Date.now()

      const moving = relay.continueIn('aaa', 'codex')
      await vi.advanceTimersByTimeAsync(wait)
      expect(s.written).toEqual([])
      vi.useRealTimers()
      await moving
    } finally {
      vi.useRealTimers()
      if (oldPath === undefined) delete process.env['PATH']
      else process.env['PATH'] = oldPath
      rmSync(bin, { recursive: true, force: true })
    }
  }, 30000)

  it('preserves the leading status column for both unstaged files in the brief', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'regatta-relay-status-'))
    try {
      execFileSync('git', ['init', '-q'], { cwd: repo })
      const files = ['a.txt', 'b.txt']
      for (const file of files) writeFileSync(join(repo, file), 'one\n')
      execFileSync('git', ['add', ...files], { cwd: repo })
      execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init'], { cwd: repo })
      for (const file of files) writeFileSync(join(repo, file), 'two\n')

      const s = fakeSessions([{ ...session('aaa', LIMIT), cwd: repo }])
      const relay = new RelayService({ sessions: s, emitLimit: () => undefined })
      await relay.continueIn('aaa', 'codex')
      await vi.waitFor(() => expect(s.written.map((w) => w.text).join('')).toContain('\n M a.txt\n M b.txt\n'), { timeout: 5000 })
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('waits for the new agent to switch bracketed paste on before typing the brief', async () => {
    const s = fakeSessions([session('aaa', LIMIT)])
    s.notReady.add('new01')
    const relay = new RelayService({ sessions: s, emitLimit: () => undefined, readyCeilingMs: 5000 })
    const moving = relay.continueIn('aaa', 'codex')
    await new Promise((done) => setTimeout(done, 300))
    // Nothing is typed while the agent has not opened its input, and the old card stays.
    expect(s.written).toEqual([])
    expect(s.get('aaa')?.limit).not.toBeNull()
    s.notReady.delete('new01')
    await moving
    await vi.waitFor(() => expect(s.written.at(-1)?.text).toBe('\r'), { timeout: 5000 })
    const typed = s.written.map((w) => w.text).join('')
    expect(typed).toContain('Carry on from here.')
    expect(s.get('aaa')?.limit).toBeNull()
    expect(s.notices).toEqual([])
  })

  it('offers the brief when the new agent never opens its input', async () => {
    const s = fakeSessions([session('aaa', LIMIT)])
    s.notReady.add('new01')
    const relay = new RelayService({ sessions: s, emitLimit: () => undefined, readyCeilingMs: 300 })
    await relay.continueIn('aaa', 'codex')
    await new Promise((done) => setTimeout(done, 600))
    // Nothing was typed: a raw brief would reach the agent as loose lines.
    expect(s.written).toEqual([])
    expect(s.notices.at(-1)?.id).toBe('new01')
    expect(s.notices.at(-1)?.notice).toMatchObject({ text: expect.stringContaining('did not show its input box'), brief: expect.stringContaining('Carry on from here.'), send: true })
    // The old pane keeps its card, so the handover can be tried again.
    expect(s.get('aaa')?.limit).not.toBeNull()
    expect(s.dismissed).toEqual([])
  })

  it('types nothing into the new pane when the user types there first', async () => {
    const s = fakeSessions([session('aaa', LIMIT)])
    s.notReady.add('new01')
    const relay = new RelayService({ sessions: s, emitLimit: () => undefined, readyCeilingMs: 5000 })
    await relay.continueIn('aaa', 'codex')
    s.onUserInput?.('new01')
    s.notReady.delete('new01')
    await new Promise((done) => setTimeout(done, 300))
    expect(s.written).toEqual([])
    expect(s.notices.at(-1)?.notice?.brief).toContain('Carry on from here.')
    expect(s.get('aaa')?.limit).not.toBeNull()
  })

  it('types nothing when the new pane is closed while the brief is waiting', async () => {
    const s = fakeSessions([session('aaa', LIMIT)])
    s.notReady.add('new01')
    const relay = new RelayService({ sessions: s, emitLimit: () => undefined, readyCeilingMs: 5000 })
    await relay.continueIn('aaa', 'codex')
    s.onSessionRemoved?.('new01')
    s.notReady.delete('new01')
    await new Promise((done) => setTimeout(done, 300))
    expect(s.written).toEqual([])
    // The pane is gone, so there is no one to tell; the old pane keeps its card.
    expect(s.notices).toEqual([])
    expect(s.get('aaa')?.limit).not.toBeNull()
  })

  it('keeps the old pane card until Enter has gone out', async () => {
    const s = fakeSessions([session('aaa', LIMIT)])
    s.holdEnter = true
    const relay = new RelayService({ sessions: s, emitLimit: () => undefined })
    await relay.continueIn('aaa', 'codex')
    await vi.waitFor(() => expect(s.written.map((w) => w.text).join('')).toContain('Carry on from here.'), { timeout: 5000 })
    // The brief stands in the pane and Enter still waits: the old card is not dismissed yet.
    expect(s.get('aaa')?.limit).not.toBeNull()
    expect(s.dismissed).toEqual([])
    s.release()
    await vi.waitFor(() => expect(s.written.at(-1)?.text).toBe('\r'), { timeout: 5000 })
    expect(s.get('aaa')?.limit).toBeNull()
  })

  it('says the brief stands in the pane but was not sent when the user types before Enter', async () => {
    const s = fakeSessions([session('aaa', LIMIT)])
    s.holdEnter = true
    const relay = new RelayService({ sessions: s, emitLimit: () => undefined })
    await relay.continueIn('aaa', 'codex')
    await vi.waitFor(() => expect(s.written.map((w) => w.text).join('')).toContain('Carry on from here.'), { timeout: 5000 })
    // The user types before Enter goes out.
    s.onUserInput?.('new01')
    s.release()
    await new Promise((done) => setTimeout(done, 150))
    // Enter never went out; the pane says the text stands there but was not sent; the old card stays.
    expect(s.written.map((w) => w.text)).toEqual([expect.stringContaining('Carry on from here.')])
    expect(s.notices.at(-1)?.id).toBe('new01')
    expect(s.notices.at(-1)?.notice?.text).toContain('stands in this pane but was not sent')
    expect(s.notices.at(-1)?.notice?.brief).toContain('Carry on from here.')
    // The text is in the input already, so there is no button that would put it there again.
    expect(s.notices.at(-1)?.notice?.send).toBeUndefined()
    expect(s.get('aaa')?.limit).not.toBeNull()
    expect(s.dismissed).toEqual([])
  })

  it('does not press Enter when a question comes up behind the paste', async () => {
    const s = fakeSessions([session('aaa', LIMIT)])
    const relay = new RelayService({ sessions: s, emitLimit: () => undefined })
    const paste = s.paste.bind(s)
    s.paste = (id, ...rest) => {
      paste(id, ...rest)
      s.get(id)!.status = { state: 'waiting', since: Date.now(), reason: 'asks', source: 'output' }
    }
    await relay.continueIn('aaa', 'codex')
    await vi.waitFor(() => expect(s.notices.at(-1)?.notice?.text).toContain('Enter was not pressed'), { timeout: 5000 })
    expect(s.written.map((w) => w.text)).toEqual([expect.stringContaining('Carry on from here.')])
    // The text may be in the input already, so there is no button that would put it there again.
    expect(s.notices.at(-1)?.notice?.send).toBeUndefined()
    expect(s.notices.at(-1)?.notice?.brief).toContain('Carry on from here.')
    expect(s.dismissed).toEqual([])
  })

  it('keeps the brief when the new agent ends before it could get it', async () => {
    const s = fakeSessions([session('aaa', LIMIT)])
    s.newStatus = { state: 'failed', since: Date.now(), reason: 'exited', source: 'process' }
    const relay = new RelayService({ sessions: s, emitLimit: () => undefined })
    await relay.continueIn('aaa', 'codex')
    expect(s.notices.at(-1)?.notice?.text).toContain('ended before it got the handover brief')
    relay.sendBrief('new01')
    expect(s.written).toEqual([])
    expect(s.notices.at(-1)?.notice?.brief).toContain('Carry on from here.')
    expect(s.dismissed).toEqual([])
  })

  it('never sends a brief twice when it waited in the queue and the person took over', async () => {
    const s = fakeSessions([session('aaa', LIMIT)])
    s.hold = true
    const relay = new RelayService({ sessions: s, emitLimit: () => undefined })
    await relay.continueIn('aaa', 'codex')
    await vi.waitFor(() => expect(s.held).toHaveLength(1), { timeout: 5000 })
    s.onUserInput?.('new01')
    expect(s.notices.at(-1)?.notice?.send).toBe(true)
    relay.sendBrief('new01')
    relay.sendBrief('new01')
    s.release()
    await vi.waitFor(() => expect(s.written.at(-1)?.text).toBe('\r'), { timeout: 5000 })
    expect(s.written.map((w) => w.text)).toEqual([expect.stringContaining('Carry on from here.'), '\r'])
    expect(s.notices.at(-1)?.notice).toBeNull()
    expect(s.get('aaa')?.limit).toBeNull()
  })

  it('presses Enter only after the brief has gone out', async () => {
    const s = fakeSessions([session('aaa', LIMIT)])
    const relay = new RelayService({ sessions: s, emitLimit: () => undefined })
    await relay.continueIn('aaa', 'codex')
    await vi.waitFor(() => expect(s.written.at(-1)?.text).toBe('\r'), { timeout: 5000 })
    // The brief is one write, and the Enter comes after it, never before.
    expect(s.written.map((w) => w.text)).toEqual([expect.stringContaining('Carry on from here.'), '\r'])
    expect(s.written.every((w) => w.fromUser === false)).toBe(true)
  })

  it('presses Enter only after the brief has gone out, even when the brief waited in the queue', async () => {
    const s = fakeSessions([session('aaa', LIMIT)])
    s.hold = true
    const relay = new RelayService({ sessions: s, emitLimit: () => undefined })
    await relay.continueIn('aaa', 'codex')
    await vi.waitFor(() => expect(s.held).toHaveLength(1), { timeout: 5000 })
    await new Promise((done) => setTimeout(done, 500))
    // The brief still waits in the queue, so no Enter may have been written after it.
    expect(s.written).toEqual([])
    expect(s.held.map((h) => h.data)).toEqual([expect.stringContaining('Carry on from here.')])
    s.release()
    await vi.waitFor(() => expect(s.written.at(-1)?.text).toBe('\r'), { timeout: 5000 })
    expect(s.written.map((w) => w.text)).toEqual([expect.stringContaining('Carry on from here.'), '\r'])
  })

  it('ignores inherited git routing variables when reading status and diff for the brief', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'regatta-relay-repo-'))
    const decoy = mkdtempSync(join(tmpdir(), 'regatta-relay-decoy-'))
    const savedDir = process.env['GIT_DIR']
    const savedTree = process.env['GIT_WORK_TREE']
    try {
      for (const dir of [repo, decoy]) {
        execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir })
        writeFileSync(join(dir, 'base.txt'), 'one\n')
        execFileSync('git', ['add', 'base.txt'], { cwd: dir })
        execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init'], { cwd: dir })
      }
      writeFileSync(join(repo, 'base.txt'), 'two\n')
      writeFileSync(join(repo, 'session-file.txt'), 'real work\n')
      writeFileSync(join(decoy, 'decoy-file.txt'), 'wrong repo\n')

      process.env['GIT_DIR'] = join(decoy, '.git')
      process.env['GIT_WORK_TREE'] = decoy

      const from = { ...session('aaa', LIMIT), cwd: repo }
      const s = fakeSessions([from])
      const relay = new RelayService({ sessions: s, emitLimit: () => undefined })
      await relay.continueIn('aaa', 'codex')
      await vi.waitFor(() => expect(s.written.map((w) => w.text).join('')).toContain('session-file.txt'), { timeout: 5000 })
      const typed = s.written.map((w) => w.text).join('')
      expect(typed).toContain('session-file.txt')
      expect(typed).toContain('base.txt')
      expect(typed).not.toContain('decoy-file.txt')
    } finally {
      if (savedDir === undefined) delete process.env['GIT_DIR']
      else process.env['GIT_DIR'] = savedDir
      if (savedTree === undefined) delete process.env['GIT_WORK_TREE']
      else process.env['GIT_WORK_TREE'] = savedTree
      rmSync(repo, { recursive: true, force: true })
      rmSync(decoy, { recursive: true, force: true })
    }
  })
})

describe('RelayService: a handover the new pane cannot finish', () => {
  it('says on the ended pane what happened when the agent ends while the brief is offered', async () => {
    const s = fakeSessions([session('aaa', LIMIT)])
    s.notReady.add('new01')
    const relay = new RelayService({ sessions: s, emitLimit: () => undefined, readyCeilingMs: 300 })
    await relay.continueIn('aaa', 'codex')
    await new Promise((done) => setTimeout(done, 600))
    expect(s.notices.at(-1)?.notice?.send).toBe(true)
    // The agent exits while the note is on offer.
    s.get('new01')!.status = { state: 'done', since: Date.now(), reason: 'exited with code 0', source: 'process' }
    s.onSessionExit?.('new01')
    expect(s.notices.at(-1)?.notice?.text).toContain('had not sent it the handover brief')
    expect(s.notices.at(-1)?.notice?.brief).toContain('Carry on from here.')
    // A dead pane takes no input, so the note offers no button.
    expect(s.notices.at(-1)?.notice?.send).toBeUndefined()
    // The old pane keeps its card, and nothing was typed into the dead pane.
    expect(s.get('aaa')?.limit).not.toBeNull()
    expect(s.dismissed).toEqual([])
    relay.sendBrief('new01')
    await new Promise((done) => setTimeout(done, 300))
    expect(s.written).toEqual([])
  })

  it('says the brief was not sent when the agent ends after the paste but before Enter', async () => {
    const s = fakeSessions([session('aaa', LIMIT)])
    // Enter waits in the queue, like a submit held behind a checkpoint.
    s.holdEnter = true
    const relay = new RelayService({ sessions: s, emitLimit: () => undefined })
    await relay.continueIn('aaa', 'codex')
    await vi.waitFor(() => expect(s.written.map((w) => w.text).join('')).toContain('Carry on from here.'), { timeout: 5000 })
    // The agent exits now, while Enter is still on its way.
    s.get('new01')!.status = { state: 'failed', since: Date.now(), reason: 'process was stopped', source: 'process' }
    s.onSessionExit?.('new01')
    expect(s.notices.at(-1)?.notice?.text).toContain('before Enter was pressed')
    expect(s.notices.at(-1)?.notice?.text).toContain('so it was not sent')
    expect(s.notices.at(-1)?.notice?.brief).toContain('Carry on from here.')
    expect(s.notices.at(-1)?.notice?.send).toBeUndefined()
    // Even when the held Enter is released, it never goes out: the handover is over.
    s.release()
    await new Promise((done) => setTimeout(done, 400))
    expect(s.written.map((w) => w.text)).toEqual([expect.stringContaining('Carry on from here.')])
    expect(s.get('aaa')?.limit).not.toBeNull()
    expect(s.dismissed).toEqual([])
  })

  it('says nothing was sent when the agent ends while the paste still waits in the queue', async () => {
    const s = fakeSessions([session('aaa', LIMIT)])
    s.hold = true
    const relay = new RelayService({ sessions: s, emitLimit: () => undefined })
    await relay.continueIn('aaa', 'codex')
    await vi.waitFor(() => expect(s.held).toHaveLength(1), { timeout: 5000 })
    s.get('new01')!.status = { state: 'failed', since: Date.now(), reason: 'process was stopped', source: 'process' }
    s.onSessionExit?.('new01')
    expect(s.notices.at(-1)?.notice?.text).toContain('ended before the handover brief went in')
    expect(s.notices.at(-1)?.notice?.brief).toContain('Carry on from here.')
    s.release()
    await new Promise((done) => setTimeout(done, 300))
    expect(s.written).toEqual([])
    expect(s.get('aaa')?.limit).not.toBeNull()
    expect(s.dismissed).toEqual([])
  })

  it('ends the offer when the person pastes the brief and sends it', async () => {
    const s = fakeSessions([session('aaa', LIMIT)])
    s.notReady.add('new01')
    const relay = new RelayService({ sessions: s, emitLimit: () => undefined, readyCeilingMs: 300 })
    await relay.continueIn('aaa', 'codex')
    await vi.waitFor(() => expect(s.notices.at(-1)?.notice?.send).toBe(true), { timeout: 5000 })
    const brief = s.notices.at(-1)!.notice!.brief!
    // Another message leaves the offer alone, and so does an Enter that answers a question.
    s.onUserSubmit?.('new01', 'hello', false)
    s.get('new01')!.status = { state: 'waiting', since: Date.now(), reason: 'asks', source: 'output' }
    s.onUserSubmit?.('new01', brief, false)
    expect(s.notices.at(-1)?.notice?.send).toBe(true)
    // The person sends it in the open input box, with other line ends and a word of their own.
    s.get('new01')!.status = { state: 'idle', since: Date.now(), reason: 'ready', source: 'output' }
    s.onUserSubmit?.('new01', brief.replace(/\n/g, '\r\n') + ' Thanks.', false)
    expect(s.notices.at(-1)?.notice).toBeNull()
    // Neither a late click nor the end of the agent says or does anything more.
    relay.sendBrief('new01')
    s.onSessionExit?.('new01')
    expect(s.notices.at(-1)?.notice).toBeNull()
    expect(s.written).toEqual([])
    expect(s.dismissed).toEqual([])
  })

  it('knows that the brief was sent when the person presses the last Enter', async () => {
    const s = fakeSessions([session('aaa', LIMIT)])
    s.holdEnter = true
    const relay = new RelayService({ sessions: s, emitLimit: () => undefined })
    await relay.continueIn('aaa', 'codex')
    await vi.waitFor(() => expect(s.held.map((h) => h.data)).toEqual(['\r']), { timeout: 5000 })
    const brief = s.written[0]!.text
    s.get('new01')!.status = { state: 'idle', since: Date.now(), reason: 'ready', source: 'output' }
    s.onUserInput?.('new01')
    expect(s.notices.at(-1)?.notice?.text).toContain('was not sent')
    s.onUserSubmit?.('new01', brief, false)
    expect(s.notices.at(-1)?.notice).toBeNull()
    s.onSessionExit?.('new01')
    expect(s.notices.at(-1)?.notice).toBeNull()
    // Regatta's own Enter stays cancelled.
    s.release()
    expect(s.written).toHaveLength(1)
  })

  it('asks the person to check when they edited the line before they sent it', async () => {
    const s = fakeSessions([session('aaa', LIMIT)])
    s.notReady.add('new01')
    const relay = new RelayService({ sessions: s, emitLimit: () => undefined, readyCeilingMs: 300 })
    await relay.continueIn('aaa', 'codex')
    await vi.waitFor(() => expect(s.notices.at(-1)?.notice?.send).toBe(true), { timeout: 5000 })
    s.get('new01')!.status = { state: 'idle', since: Date.now(), reason: 'ready', source: 'output' }
    s.onUserSubmit?.('new01', s.notices.at(-1)!.notice!.brief!, true)
    expect(s.notices.at(-1)?.notice?.text).toContain('Check whether it was sent')
    expect(s.notices.at(-1)?.notice?.brief).toContain('Carry on from here.')
    // No button: it could send the brief a second time.
    expect(s.notices.at(-1)?.notice?.send).toBeUndefined()
    expect(s.get('aaa')?.limit).not.toBeNull()
  })

  it('claims nothing when the brief stood in the input and the person sent something it cannot place', async () => {
    const s = fakeSessions([session('aaa', LIMIT)])
    s.holdEnter = true
    const relay = new RelayService({ sessions: s, emitLimit: () => undefined })
    await relay.continueIn('aaa', 'codex')
    await vi.waitFor(() => expect(s.held.map((h) => h.data)).toEqual(['\r']), { timeout: 5000 })
    s.onUserInput?.('new01')
    s.onUserSubmit?.('new01', 'something else', false)
    expect(s.notices.at(-1)?.notice?.text).toContain('Check whether it was sent')
    expect(s.notices.at(-1)?.notice?.brief).toContain('Carry on from here.')
    s.onSessionExit?.('new01')
    expect(s.notices.at(-1)?.notice?.text).toContain('Check whether it was sent')
  })

  it('ends the offer cleanly when the person closes the note', async () => {
    const s = fakeSessions([session('aaa', LIMIT)])
    s.notReady.add('new01')
    const relay = new RelayService({ sessions: s, emitLimit: () => undefined, readyCeilingMs: 300 })
    await relay.continueIn('aaa', 'codex')
    await new Promise((done) => setTimeout(done, 600))
    expect(s.notices.at(-1)?.notice?.send).toBe(true)
    // The person closes the note, as the pane's Close button does.
    relay.closeNotice('new01')
    expect(s.notices.at(-1)?.notice).toBeNull()
    // Nothing is left waiting for a button that is gone: a later click sends nothing.
    relay.sendBrief('new01')
    await new Promise((done) => setTimeout(done, 300))
    expect(s.written).toEqual([])
    // The old pane keeps its card, so a fresh handover can be started from there.
    expect(s.get('aaa')?.limit).not.toBeNull()
    expect(s.dismissed).toEqual([])
  })

  it('holds Enter back when a question is already on the screen as the brief goes in', async () => {
    const s = fakeSessions([session('aaa', LIMIT)])
    s.notReady.add('new01')
    const relay = new RelayService({ sessions: s, emitLimit: () => undefined, readyCeilingMs: 300 })
    await relay.continueIn('aaa', 'codex')
    await new Promise((done) => setTimeout(done, 600))
    expect(s.notices.at(-1)?.notice?.send).toBe(true)
    // A question shares the screen with the empty input box, and the person presses the button.
    s.notReady.delete('new01')
    s.get('new01')!.status = { state: 'waiting', since: Date.now(), reason: 'asks', source: 'output' }
    relay.sendBrief('new01')
    await vi.waitFor(() => expect(s.notices.at(-1)?.notice?.text).toContain('Enter was not pressed'), { timeout: 5000 })
    // The brief went into the box, but Enter would answer the question, so it was not pressed.
    expect(s.written.map((w) => w.text)).toEqual([expect.stringContaining('Carry on from here.')])
    expect(s.notices.at(-1)?.notice?.send).toBeUndefined()
    expect(s.notices.at(-1)?.notice?.brief).toContain('Carry on from here.')
    expect(s.get('aaa')?.limit).not.toBeNull()
    expect(s.dismissed).toEqual([])
  })
})
