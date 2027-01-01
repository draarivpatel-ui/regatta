// What an agent says itself about its state.
//
// Codex, Qwen Code, OpenCode and Grok report it with OSC 7501 (https://www.superlogical.com/rex/docs/build/program-status):
//
//   ESC ] 7501 ; state=blocked:kind=permission:app=codex ESC \
//
// It is only data from a program. Whatever can write to the pane's terminal can write the same bytes, so nothing here
// decides alone: the tracker goes by it only where the screen does not say otherwise (see StatusTracker.onWord).
//
// Gemini CLI only has the window title for it: "◇  Ready (folder)".
//
// Checked with Codex 0.180.0 (codex-rs/tui/src/terminal_program_status.rs), Qwen Code 0.35.1
// (packages/cli/src/ui/hooks/use-program-status.ts), OpenCode 2.7.0, Gemini CLI 0.74.1
// (packages/cli/src/utils/windowTitle.ts) and Grok 2.0.31.

import type { AgentKind } from '../../shared/types'

/** `silent`: it took back what it said, for example before it hands the terminal to an editor. */
export type Word = 'works' | 'asks' | 'rests' | 'silent'

/** The name each agent reports under. Others are not listened to, also not when they say the same. */
const APPS: Partial<Record<AgentKind, string>> = { codex: 'codex', qwen: 'qwen-code', opencode: 'opencode', grok: 'grok' }

/** What to answer when it asks whether anybody listens (`7501;?`). Without an answer Grok says nothing. */
export const LISTENS = '\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\'

const STATES: Record<string, Word> = { working: 'works', blocked: 'asks', idle: 'rests', done: 'rests', error: 'rests', clear: 'silent' }

/** Reads the body of an OSC 7501 sequence. Null when it says nothing about this agent as a whole. */
export function readWord(agent: AgentKind, body: string): Word | null {
  const app = APPS[agent]
  if (!app || body.length > 4096) return null
  const said = new Map<string, string>()
  for (const pair of body.split(':')) {
    const at = pair.indexOf('=')
    if (at > 0) said.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim())
  }
  // A record with an id is about a part of it, such as one session. Before its first screen Codex asks with one.
  const id = said.get('id')
  if (id !== undefined && !(agent === 'codex' && id.startsWith('startup/'))) return null
  const state = said.get('state') ?? ''
  const word = (Object.hasOwn(STATES, state) ? STATES[state] : undefined) ?? null
  return word !== 'silent' && said.get('app') !== app ? null : word
}

/** Gemini CLI can show its thought in place of "Working…". Without the dynamic title it always says "Gemini CLI". */
const TITLES: [RegExp, Word][] = [
  [/^◇ {2}Ready \(/u, 'rests'],
  [/^✋ {2}Action Required \(/u, 'asks'],
  [/^[✦⏲] {2}\S/u, 'works']
]

/** Reads a window title (OSC 0). Null when it says nothing about the state. */
export function readTitle(agent: AgentKind, title: string): Word | null {
  return (agent === 'gemini' && TITLES.find(([pattern]) => pattern.test(title))?.[1]) || null
}
