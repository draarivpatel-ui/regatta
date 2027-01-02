// The hook server answers UserPromptSubmit and Stop only after the listener's promise settles.

import { existsSync, readFileSync, statSync } from 'node:fs'
import { connect } from 'node:net'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { HookServer } from './hooks'

const servers: HookServer[] = []
afterEach(() => servers.splice(0).forEach((s) => s.stop()))

async function post(server: HookServer, session: string, event: string): Promise<number> {
  const res = await fetch(server.url(session, event), { method: 'POST', body: '{}' })
  return res.status
}

describe('HookServer', () => {
  it('holds the answer to UserPromptSubmit and Stop until the listener finishes', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const server = new HookServer(() => gate)
    servers.push(server)
    await server.start()

    for (const event of ['UserPromptSubmit', 'Stop']) {
      let answered = false
      const request = post(server, 'abc', event).then((status) => {
        answered = true
        return status
      })
      await new Promise((r) => setTimeout(r, 80))
      expect(answered).toBe(false)
      release()
      expect(await request).toBe(204)
      // arm the next round
      const next = new Promise<void>((r) => (release = r))
      ;(server as unknown as { listener: () => Promise<void> }).listener = () => next
    }
  })

  it('answers 400 to a request target that is not a URL instead of throwing (sol-loop S3)', async () => {
    const server = new HookServer(() => undefined)
    servers.push(server)
    const port = await server.start()
    const firstLine = await new Promise<string>((resolve, reject) => {
      const socket = connect(port, '127.0.0.1', () => socket.write('GET //[ HTTP/1.1\r\nHost: x\r\n\r\n'))
      socket.once('data', (data) => {
        resolve(data.toString().split('\r\n')[0] ?? '')
        socket.destroy()
      })
      socket.once('error', reject)
    })
    expect(firstLine).toBe('HTTP/1.1 400 Bad Request')
    expect(await post(server, 'abc', 'PreToolUse')).toBe(204)
  })

  it('answers other events at once and still answers when the listener fails', async () => {
    const never = new Promise<void>(() => {})
    const server = new HookServer((_id, event) => (event === 'PreToolUse' ? never : Promise.reject(new Error('boom'))))
    servers.push(server)
    await server.start()
    expect(await post(server, 'abc', 'PreToolUse')).toBe(204)
    expect(await post(server, 'abc', 'UserPromptSubmit')).toBe(204)
  })

  it('gives the two awaited hooks a 30 second curl limit and keeps 2 seconds for the rest', async () => {
    const server = new HookServer(() => {})
    await server.start()
    servers.push(server)
    const hooks = JSON.parse(server.claudeSettings('abc', '2.1.358 (Claude Code)')).hooks as Record<string, { hooks: { command: string; timeout?: number }[] }[]>
    for (const [event, entries] of Object.entries(hooks)) {
      const command = entries[0]!.hooks[0]!.command
      if (event === 'UserPromptSubmit' || event === 'Stop') {
        expect(command).toContain('curl -s -m 30 ')
        expect(entries[0]!.hooks[0]!.timeout).toBeGreaterThan(30)
      } else expect(command).toContain('curl -s -m 2 ')
    }
  })

  it.each([
    ['2.1.358 (Claude Code)', ['StopFailure', 'Interrupt']],
    ['2.1.335 (Claude Code)', ['StopFailure', 'Interrupt']],
    ['3.0.0', ['StopFailure', 'Interrupt']],
    ['2.1.334 (Claude Code)', ['StopFailure']],
    ['2.1.77 (Claude Code)', []],
    ['1.9.400', []],
    ['0.0.0 (e2e stand-in)', []],
    [null, []]
  ])('asks Claude Code %s only for the ends of a turn it knows', (version, ends) => {
    const hooks = JSON.parse(new HookServer(() => {}).claudeSettings('abc', version)).hooks as Record<string, unknown>
    expect(Object.keys(hooks).filter((event) => ['StopFailure', 'Interrupt'].includes(event))).toEqual(ends)
    expect(hooks).toHaveProperty('Stop')
  })

  it('writes a temporary Copilot plugin with only low frequency session hooks, then cleans it up', async () => {
    const server = new HookServer(() => {})
    servers.push(server)
    await server.start()
    const plugin = server.copilotPlugin('abc123')
    expect(plugin.dir).not.toContain('.copilot')
    expect(statSync(plugin.dir).mode & 0o777).toBe(0o700)

    const manifest = JSON.parse(readFileSync(join(plugin.dir, 'plugin.json'), 'utf8')) as { name?: string; hooks?: string }
    expect(manifest).toMatchObject({ name: 'regatta-status', hooks: 'hooks.json' })
    const config = JSON.parse(readFileSync(join(plugin.dir, 'hooks.json'), 'utf8')) as {
      version: number
      hooks: Record<string, { type: string; url: string; timeoutSec: number }[]>
    }
    expect(config.version).toBe(1)
    expect(Object.keys(config.hooks).sort()).toEqual(['SessionEnd', 'SessionStart', 'Stop', 'UserPromptSubmit', 'notification'])
    for (const [event, entries] of Object.entries(config.hooks)) {
      expect(entries).toHaveLength(1)
      expect(entries[0]).toMatchObject({ type: 'http', timeoutSec: 1 })
      expect(entries[0]!.url).toBe(server.url('abc123', event === 'notification' ? 'Notification' : event))
    }
    expect(JSON.stringify(config)).not.toMatch(/preToolUse|postToolUse|permissionRequest/)
    expect(config.hooks['notification']![0]).toMatchObject({ matcher: 'permission_prompt|elicitation_dialog' })

    plugin.cleanup()
    expect(existsSync(plugin.dir)).toBe(false)
  })
})
