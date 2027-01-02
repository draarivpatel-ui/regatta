// Which pane serves a localhost port, answered from real listener and process data.

import { execFile } from 'node:child_process'
import type { SessionInfo } from '../shared/types'

export interface PortProbe {
  /** Process ids listening on one TCP port. */
  listeners(port: number): Promise<number[]>
  /** The process table as pid to parent pid. */
  parents(): Promise<Map<number, number>>
  /** The working folder of one listener process, when it can be read. */
  cwd?(pid: number): Promise<string | null>
}

export interface ServingPane extends SessionInfo {
  /** The folder the listener process itself is running in, when the system could read it. */
  serverCwd?: string
}

function run(file: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { encoding: 'utf8', timeout: 2500, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      if (err && stdout === '') reject(err)
      else resolve(stdout)
    })
  })
}

/** The port a local URL is on, with the protocol's default when none is written. */
export function localUrlPort(raw: string): number | null {
  try {
    const url = new URL(raw)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    if (url.port) {
      const port = Number(url.port)
      return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null
    }
    return url.protocol === 'https:' ? 443 : 80
  } catch {
    return null
  }
}

async function systemListeners(port: number): Promise<number[]> {
  const out = await run('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fp'])
  return [...new Set(out.split('\n').filter((line) => /^p\d+$/.test(line)).map((line) => Number(line.slice(1))))]
}

async function systemCwd(pid: number): Promise<string | null> {
  try {
    const out = await run('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'])
    const line = out.split('\n').find((x) => x.startsWith('n/'))
    return line ? line.slice(1) : null
  } catch {
    return null
  }
}

async function systemParents(): Promise<Map<number, number>> {
  const out = await run('ps', ['-axo', 'pid=,ppid='])
  const parents = new Map<number, number>()
  for (const line of out.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line)
    if (match) parents.set(Number(match[1]), Number(match[2]))
  }
  return parents
}

const systemProbe: PortProbe = { listeners: systemListeners, parents: systemParents, cwd: systemCwd }

/**
 * The live panes whose own process or one of its descendants listens on this URL's port. Anything else
 * is unknown: a server that was detached, started outside Regatta, or whose process table cannot be read.
 */
export async function panesServingUrl(raw: string, sessions: SessionInfo[], probe: PortProbe = systemProbe): Promise<ServingPane[]> {
  const port = localUrlPort(raw)
  if (port === null) return []
  let pids: number[]
  let parents: Map<number, number>
  try {
    pids = await probe.listeners(port)
    if (pids.length === 0) return []
    parents = await probe.parents()
  } catch {
    return []
  }

  const byPid = new Map<number, SessionInfo>()
  for (const session of sessions) {
    if (typeof session.pid === 'number' && session.exitCode === null && session.status.state !== 'done' && session.status.state !== 'failed') byPid.set(session.pid, session)
  }
  const found = new Map<string, ServingPane>()
  for (const first of pids) {
    const seen = new Set<number>()
    let pid: number | undefined = first
    for (let depth = 0; pid !== undefined && depth < 64 && !seen.has(pid); depth++) {
      seen.add(pid)
      const session = byPid.get(pid)
      if (session) {
        const serverCwd = probe.cwd ? await probe.cwd(first).catch(() => null) : null
        found.set(`${session.id}:${first}`, serverCwd ? { ...session, serverCwd } : session)
        break
      }
      pid = parents.get(pid)
    }
  }
  return [...found.values()]
}
