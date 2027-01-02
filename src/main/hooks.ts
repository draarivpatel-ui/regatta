// A tiny local HTTP server that agents report their events to.
// Claude Code gets hooks through --settings; Codex gets a notify command through -c.

import { createServer, type Server } from 'node:http'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** May return a promise; for the events in AWAITED_EVENTS the server answers only once it settles. */
export type HookListener = (sessionId: string, event: string, payload: unknown) => void | Promise<void>

const CLAUDE_EVENTS = [
  'SessionStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'Notification',
  'Stop',
  'SubagentStop',
  'PreCompact',
  'SessionEnd'
] as const

/**
 * A turn that is interrupted or ends with an error of the server has no Stop, but one of these. A Claude Code from before
 * an event warns about its name at every start, so it is only asked for it from the version on that has it.
 */
const NEWER_CLAUDE_EVENTS: [event: string, since: [number, number, number]][] = [
  ['StopFailure', [2, 1, 78]],
  ['Interrupt', [2, 1, 335]]
]

/** Whether `version`, as in "2.1.358 (Claude Code)", is this one or newer. Not when it is not known. */
function isSince(version: string | null, since: [number, number, number]): boolean {
  const parts = /^(\d+)\.(\d+)\.(\d+)/.exec(version ?? '')?.slice(1).map(Number)
  if (!parts) return false
  const at = since.findIndex((n, i) => parts[i] !== n)
  return at === -1 || parts[at]! > since[at]!
}

const TOOL_EVENTS = new Set(['PreToolUse', 'PostToolUse'])

/** The session hook events Copilot CLI shares with the shape Claude Code uses. */
const COPILOT_EVENTS = ['SessionStart', 'UserPromptSubmit', 'Stop', 'SessionEnd'] as const

export interface CopilotPlugin {
  dir: string
  cleanup: () => void
}

/**
 * Hooks the agent waits for: Claude Code does not start a turn until UserPromptSubmit returns, and does
 * not stop until Stop returns, so the checkpoint snapshot can complete inside them.
 */
const AWAITED_EVENTS = new Set(['UserPromptSubmit', 'Stop'])
const AWAITED_CURL_SECONDS = 30
const DEFAULT_CURL_SECONDS = 2

export class HookServer {
  readonly token = randomBytes(16).toString('hex')
  private server: Server | null = null
  port = 0

  constructor(private readonly listener: HookListener) {}

  start(): Promise<number> {
    this.server = createServer((req, res) => {
      // Any local program can connect: a request target that is not a URL is refused, never thrown.
      let url: URL
      try {
        url = new URL(req.url ?? '/', 'http://127.0.0.1')
      } catch {
        res.writeHead(400).end()
        return
      }
      const match = /^\/hook\/([\w-]+)\/([\w-]+)$/.exec(url.pathname)
      if (req.method !== 'POST' || !match || url.searchParams.get('t') !== this.token) {
        res.writeHead(404).end()
        return
      }
      let body = ''
      req.setEncoding('utf8')
      req.on('data', (chunk: string) => {
        body += chunk
        if (body.length > 256 * 1024) req.destroy()
      })
      req.on('end', () => {
        let payload: unknown = {}
        try {
          payload = body ? JSON.parse(body) : {}
        } catch {
          payload = { raw: body.slice(0, 2000) }
        }
        const answer = (): void => {
          if (!res.writableEnded) res.writeHead(204).end()
        }
        let pending: void | Promise<void>
        try {
          pending = this.listener(match[1]!, match[2]!, payload)
        } catch {
          answer()
          return
        }
        if (AWAITED_EVENTS.has(match[2]!) && pending) void Promise.resolve(pending).then(answer, answer)
        else answer()
      })
    })
    return new Promise((resolve, reject) => {
      this.server!.once('error', reject)
      this.server!.listen(0, '127.0.0.1', () => {
        const addr = this.server!.address()
        this.port = typeof addr === 'object' && addr ? addr.port : 0
        resolve(this.port)
      })
    })
  }

  stop(): void {
    this.server?.close()
  }

  url(sessionId: string, event: string): string {
    return `http://127.0.0.1:${this.port}/hook/${sessionId}/${event}?t=${this.token}`
  }

  /** JSON for `claude --settings` that reports every hook event this version has to this server. */
  claudeSettings(sessionId: string, version: string | null): string {
    const hooks: Record<string, unknown[]> = {}
    const newer = NEWER_CLAUDE_EVENTS.filter(([, since]) => isSince(version, since)).map(([event]) => event)
    for (const event of [...CLAUDE_EVENTS, ...newer]) {
      const seconds = AWAITED_EVENTS.has(event) ? AWAITED_CURL_SECONDS : DEFAULT_CURL_SECONDS
      const command = `curl -s -m ${seconds} -X POST -H 'Content-Type: application/json' --data-binary @- '${this.url(sessionId, event)}' >/dev/null 2>&1 || true`
      const hook: Record<string, unknown> = { type: 'command', command }
      if (AWAITED_EVENTS.has(event)) hook['timeout'] = AWAITED_CURL_SECONDS + 5
      const entry: Record<string, unknown> = { hooks: [hook] }
      if (TOOL_EVENTS.has(event)) entry['matcher'] = '*'
      hooks[event] = [entry]
    }
    return JSON.stringify({ hooks })
  }

  /** Arguments for `codex` so it calls us when a turn completes. Codex appends the event JSON. */
  codexArgs(sessionId: string): string[] {
    const parts = ['curl', '-s', '-m', '2', '-X', 'POST', '-H', 'Content-Type: application/json', this.url(sessionId, 'notify'), '--data-binary']
    return ['-c', `notify=[${parts.map((p) => JSON.stringify(p)).join(',')}]`]
  }

  /**
   * A hook plugin for one Copilot pane. It is a legacy plugin because that format reads a root hooks.json;
   * nothing is written under COPILOT_HOME or ~/.copilot. Every event has a one second cap: Copilot never waits
   * on Regatta for a checkpoint, and a timeout is fail-open by Copilot's own rules.
   */
  copilotPlugin(sessionId: string): CopilotPlugin {
    const dir = mkdtempSync(join(tmpdir(), 'regatta-copilot-'))
    try {
      writeFileSync(join(dir, 'plugin.json'), JSON.stringify({
        name: 'regatta-status',
        version: '1.0.0',
        description: 'Reports Copilot session events to this Regatta window.',
        hooks: 'hooks.json'
      }), { mode: 0o600 })
      const hooks: Record<string, unknown[]> = {}
      for (const event of COPILOT_EVENTS) {
        hooks[event] = [{ type: 'http', url: this.url(sessionId, event), timeoutSec: 1 }]
      }
      // Background shell and subagent notifications are not useful pane states. The two user dialogs are.
      hooks['notification'] = [{
        type: 'http',
        url: this.url(sessionId, 'Notification'),
        timeoutSec: 1,
        matcher: 'permission_prompt|elicitation_dialog'
      }]
      writeFileSync(join(dir, 'hooks.json'), JSON.stringify({ version: 1, hooks }), { mode: 0o600 })
    } catch (err) {
      rmSync(dir, { recursive: true, force: true })
      throw err
    }
    let cleaned = false
    return {
      dir,
      cleanup: () => {
        if (cleaned) return
        cleaned = true
        rmSync(dir, { recursive: true, force: true })
      }
    }
  }
}
