// Text patterns that reveal what an agent is doing when it offers no other signal.
// Each pattern is checked against the last few lines of plain text the agent printed.

import type { AgentKind } from '../../shared/types'

export interface Pattern {
  re: RegExp
  /** Short reason shown to the user. */
  label: string
}

/** The agent is asking the user something and is blocked until they answer. */
export const WAITING: Pattern[] = [
  { re: /\(y\/n\)|\[y\/N\]|\[Y\/n\]|\(yes\/no\)/i, label: 'asked a yes or no question' },
  { re: /do you want to (?:proceed|continue|make this edit|create|run|allow|apply)/i, label: 'asked to proceed' },
  { re: /allow (?:this|edits?|command|access|the tool)\b/i, label: 'asked for permission' },
  { re: /(?:needs?|requires?) (?:your )?(?:approval|permission)/i, label: 'needs approval' },
  { re: /waiting for (?:your )?(?:approval|confirmation|input)/i, label: 'waiting for input' },
  { re: /press enter to (?:continue|confirm)/i, label: 'press Enter to continue' },
  { re: /approve\?|\bapprove (?:this|the) (?:command|change|edit)/i, label: 'asked for approval' }
]

/** Agents write so at work. Menus and answers have these words as well. */
const THINKING: Pattern = { re: /\bthinking\b|\breasoning\b/i, label: 'thinking' }

/** The agent says it is busy right now. */
export const WORKING: Pattern[] = [
  { re: /esc to (?:interrupt|cancel)/i, label: 'busy (shows esc to interrupt)' },
  // OpenCode 2.6.7 drops the "to": "esc interrupt" while a turn runs, "esc again to interrupt" once armed
  // (packages/tui/src/component/prompt/index.tsx). Its row starts with that, behind the spinner at most.
  { re: /^\s*(?:[^\sA-Za-z]{1,12}\s+)?esc (?:again to )?interrupt(?:\s{2}|\s*$)/im, label: 'busy (shows esc interrupt)' },
  { re: /\bworking\b.*\(\d+s/i, label: 'busy (shows a timer)' },
  THINKING,
  { re: /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏✻✶✳✢·]\s+\w+(?:ing|…)/u, label: 'busy (spinner)' }
]

/** A shell prompt at the end of the output: the shell is ready for a command. */
const SHELL_PROMPT = /(?:[%$#❯➜>]\s*)$/u

export function matchWaiting(text: string): Pattern | null {
  return WAITING.find((p) => p.re.test(text)) ?? null
}

/** `signOnly`: a sign of work and not only words that can also be about something else. */
export function matchWorking(text: string, signOnly = false): Pattern | null {
  return WORKING.find((p) => p.re.test(text) && !(signOnly && p === THINKING)) ?? null
}

export function matchWorkingSign(text: string): Pattern | null {
  return matchWorking(text, true)
}

export function looksLikeShellPrompt(agent: AgentKind, lastLine: string): boolean {
  return agent === 'shell' && SHELL_PROMPT.test(lastLine.trimEnd() + ' ')
}

/**
 * An agent's own input prompt with nothing typed yet, for example a bare "> " line. Qwen Code always has a rule below its
 * box (input-box.ts), so there it is the upper part of a screen of which the rest is still to come.
 */
export function looksLikeAgentPrompt(agent: AgentKind, lastLine: string): boolean {
  return agent !== 'shell' && agent !== 'qwen' && /^\s*[>❯›]\s*$/u.test(lastLine)
}
