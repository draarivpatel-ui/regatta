import { expect, it } from 'vitest'
import type { SessionInfo } from '../shared/types'
import { localUrlPort, panesServingUrl, type PortProbe } from './ports'

function pane(pid: number, project: string, cwd = project): SessionInfo {
  return {
    id: `s${pid}`,
    agent: 'shell',
    title: 'Terminal',
    cwd,
    project,
    command: 'sh',
    args: [],
    createdAt: 1,
    pid,
    status: { state: 'working', since: 1, reason: 'working', source: 'process' },
    exitCode: null,
    signals: 'output',
    worktree: null,
    branch: null,
    limit: null,
    transcriptPath: null,
    account: null
  }
}

function probe(listeners: number[], pairs: [number, number][], cwds: Record<number, string> = {}): PortProbe {
  return {
    listeners: async () => listeners,
    parents: async () => new Map(pairs),
    cwd: async (pid) => cwds[pid] ?? null
  }
}

it('reads written and default ports of local URLs', () => {
  expect(localUrlPort('http://127.0.0.1:5173/')).toBe(5173)
  expect(localUrlPort('http://localhost/')).toBe(80)
  expect(localUrlPort('https://localhost/')).toBe(443)
  expect(localUrlPort('file:///tmp/page.html')).toBeNull()
})

it('finds the pane whose descendant serves the port', async () => {
  const server = pane(100, '/projects/open')
  const other = pane(200, '/projects/other')
  const found = await panesServingUrl('http://127.0.0.1:5173/', [server, other], probe([431], [[431, 130], [130, 100], [100, 1], [200, 1]]))
  expect(found.map((x) => x.id)).toEqual([server.id])
})

it('keeps the working folder of the listener process with the owning pane', async () => {
  const server = pane(100, '/projects/open')
  const found = await panesServingUrl('http://127.0.0.1:5173/', [server], probe([431], [[431, 100]], { 431: '/projects/other' }))
  expect(found[0]?.id).toBe(server.id)
  expect(found[0]?.serverCwd).toBe('/projects/other')
})

it('keeps each listener of one pane instead of letting the last one overwrite the rest', async () => {
  const server = pane(100, '/projects/open')
  const found = await panesServingUrl('http://127.0.0.1:5173/', [server], probe([431, 432], [[431, 100], [432, 100]], { 431: '/projects/one', 432: '/projects/two' }))
  expect(found.map((x) => x.serverCwd)).toEqual(['/projects/one', '/projects/two'])
})

it('asks the system for listeners on the URL port', async () => {
  const server = pane(100, '/projects/open')
  let asked = 0
  const portProbe: PortProbe = {
    listeners: async (port) => {
      asked = port
      return [431]
    },
    parents: async () => new Map([[431, 100]])
  }
  const found = await panesServingUrl('http://127.0.0.1:5173/', [server], portProbe)
  expect(asked).toBe(5173)
  expect(found.map((x) => x.id)).toEqual([server.id])
})

it('returns no pane when the server is outside Regatta or detached from it', async () => {
  const open = pane(100, '/projects/open')
  expect(await panesServingUrl('http://127.0.0.1:5173/', [open], probe([431], [[431, 1]]))).toEqual([])
  expect(await panesServingUrl('http://127.0.0.1:5173/', [open], probe([], []))).toEqual([])
})

it('does not follow the pid of a pane whose process already exited', async () => {
  const dead = { ...pane(100, '/projects/open'), exitCode: 0 }
  const stopped = { ...pane(101, '/projects/open'), status: { ...pane(101, '/projects/open').status, state: 'done' as const } }
  expect(await panesServingUrl('http://127.0.0.1:5173/', [dead, stopped], probe([100, 101], [[100, 1], [101, 1]]))).toEqual([])
})

it('returns every pane when a port has listeners in several panes', async () => {
  const one = pane(100, '/projects/one')
  const two = pane(200, '/projects/two')
  const found = await panesServingUrl('http://localhost:3000/', [one, two], probe([101, 202], [[101, 100], [202, 200]]))
  expect(new Set(found.map((x) => x.id))).toEqual(new Set([one.id, two.id]))
})
