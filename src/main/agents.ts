// Finds which agent CLIs are installed and their versions.

import { join } from 'node:path'
import { agentDefinition, AGENT_ORDER, customAgentDefinition } from '../shared/agents'
import type { AgentKind, CustomAgentConfig, DetectedAgent } from '../shared/types'
import { ask } from './ask'

async function run(file: string, args: string[], env: Record<string, string>, timeout = 4000): Promise<string | null> {
  const { stdout, code } = await ask(file, args, { env, timeout })
  return code === 0 ? stdout : null
}

async function which(command: string, env: Record<string, string>): Promise<string | null> {
  const out = await run('/usr/bin/which', [command], env, 3000)
  const path = out?.trim().split('\n')[0]
  return path ? path : null
}

function firstLine(text: string | null): string | null {
  const line = text?.trim().split('\n')[0]?.trim()
  return line ? line.slice(0, 60) : null
}

/** Wraps a task so that a call while it runs gets the answer of that run instead of starting another. */
export function oneAtATime<T>(task: () => Promise<T>): () => Promise<T> {
  let running: Promise<T> | null = null
  return () => (running ??= task().finally(() => (running = null)))
}

export interface DetectOptions {
  /** Adds the internal test agent (used by e2e tests). */
  includeFake: boolean
  /** Folder that holds scripts/fake-agent.mjs. */
  appPath: string
  /** Agents added in Settings. They get no version probe: an unknown program must never run merely because it is configured. */
  customAgents?: CustomAgentConfig[]
}

export async function detectAgents(env: Record<string, string>, opts: DetectOptions): Promise<DetectedAgent[]> {
  const kinds: AgentKind[] = opts.includeFake ? [...AGENT_ORDER, 'fake'] : [...AGENT_ORDER]
  const builtins = await Promise.all(
    kinds.map(async (kind): Promise<DetectedAgent> => {
      const def = agentDefinition(kind)
      if (kind === 'shell') {
        return { ...def, installed: true, path: env['SHELL'] || '/bin/zsh', version: null }
      }
      if (kind === 'fake') {
        const node = await which('node', env)
        return { ...def, args: [join(opts.appPath, 'scripts', 'fake-agent.mjs')], installed: node !== null, path: node, version: 'test' }
      }
      const path = await which(def.command, env)
      const version = path ? firstLine(await run(path, ['--version'], env)) : null
      return { ...def, installed: path !== null, path, version }
    })
  )
  const customs = await Promise.all(
    (opts.customAgents ?? []).map(async (config): Promise<DetectedAgent> => {
      const def = customAgentDefinition(config)
      const path = await which(def.command, env)
      return { ...def, installed: path !== null, path, version: null }
    })
  )
  const shellAt = builtins.findIndex((agent) => agent.kind === 'shell')
  return shellAt === -1 ? [...builtins, ...customs] : [...builtins.slice(0, shellAt), ...customs, ...builtins.slice(shellAt)]
}
