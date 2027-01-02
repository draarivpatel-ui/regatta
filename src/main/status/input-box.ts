// The normal input box of an agent, empty and ready for a prompt.
//
// The handover brief is typed by itself only while this box is on the screen. Whatever else a new agent
// shows (a trust question, a sign-in, a field for an API key, a menu nobody knows) is not this box. Copilot
// is the exception that needs a rule here: it keeps drawing its empty box under its trust question, so that
// box does not count while the question or its key hint stands above it. A box that does not look exactly
// like this, for example wrapped in a narrow pane, is no box: then the person sends the brief with a button.
//
// Where the rows come from:
//   Claude Code          not open source. Screens people posted in its public issues: 18357, 26781, 52172 and 92449
//   Codex 0.180.0        codex-rs/tui/src/chatwidget.rs (PLACEHOLDER, DEFAULT_STATUS_LINE_ITEMS) and the
//                        snapshots of chatwidget. The box of startup_draft.rs has no model row below it, and
//                        questions can still follow, so it does not count
//   Gemini CLI 0.74.1    packages/cli/src/ui/components/Composer.tsx and InputPrompt.tsx
//   Qwen Code 0.35.1     packages/cli/src/ui/components/Composer.tsx and BaseTextInput.tsx
//   Aider 0.86.2         aider/io.py (rule and get_input)
//   Copilot CLI 1.0.129  real terminal and in-app captures in invented homes
//   Test Agent           scripts/fake-agent.mjs
// Cursor and Amp are not open source. Grok Build 1.0.45 is, but its empty box is a bare "❯", which its
// questions draw as well. OpenCode 2.7.0 leaves its box on the screen while a form of an MCP server has the
// keyboard (packages/tui/src/routes/home.tsx), so there the box proves nothing.

import type { AgentKind } from '../../shared/types'

interface InputBox {
  input: RegExp
  /** What stands on the next row above and below that is not blank. */
  above?: RegExp
  below?: RegExp
  /** Agents with more than one frame shape decide whether these two rows are one frame. */
  frame?: (above: string, input: string, below: string) => boolean
}

const RULE = /^[─▄▀]{10}/u
const COPILOT_WIDE_ABOVE = /^╻▄{9}/u
const COPILOT_WIDE_BELOW = /^╹▀{9}/u
const COPILOT_TRUST = 'doyoutrustthefiles'
const COPILOT_KEYS = '↑/↓tonavigate'

/** The last row of Copilot CLI 1.0.129, below the composer. Tool calls add a byte count before the key. */
export function copilotWorking(rows: string[]): boolean {
  const footer = rows.at(-1)?.trim() ?? ''
  if (!/^[◉◎●○]\s+Working\b.*\bctrl\+c interrupt\b/iu.test(footer)) return false
  const edge = rows.at(-2)?.trim() ?? ''
  return COPILOT_WIDE_BELOW.test(edge) || (RULE.test(edge) && rows.at(-3)?.trimStart().startsWith('❯') === true)
}

/** Rows with their spaces and frame sides out, so a wrap that splits inside a word still reads as one. */
const compact = (rows: string[]): string => rows.join('\n').replace(/[\s│┃]/gu, '').toLowerCase()

/** Copilot draws a ruled box in a narrower terminal and a block-framed one in a wide terminal. */
const copilotFrame = (above: string, input: string, below: string): boolean =>
  input === '┃' ? COPILOT_WIDE_ABOVE.test(above) && COPILOT_WIDE_BELOW.test(below) : RULE.test(above) && RULE.test(below)

const BOXES: Partial<Record<AgentKind, InputBox>> = {
  claude: { above: RULE, input: /^❯(?:\s+Try ".+")?$/u, below: RULE },
  codex: { input: /^[›»] Ask Codex to do anything$/u, below: /^\S.* · \S/u },
  gemini: { above: RULE, input: /^[>*] {3}Type your message or @path\/to\/file$/u, below: RULE },
  qwen: { above: RULE, input: /^[>*] {3}Type your (?:message or @path\/to\/file|request, or \/usage)$/u, below: RULE },
  copilot: { input: /^(?:❯|┃)$/u, frame: copilotFrame },
  aider: { above: RULE, input: /^>$/u },
  fake: { above: /^Type a task\. .*quit to exit\.$/u, input: /^>$/u }
}

/** Does Regatta know what the input box of this agent looks like? */
export const knowsInputBox = (agent: AgentKind): boolean => BOXES[agent] !== undefined

/** Is the agent's normal input box on the screen, with nothing typed into it? */
export function inputBoxOpen(agent: AgentKind, rows: string[]): boolean {
  const box = BOXES[agent]
  if (!box) return false
  const filled = rows.map((row) => row.trim()).filter((row) => row !== '')
  const at = filled.findLastIndex((row) => box.input.test(row))
  if (at === -1) return false
  if (agent === 'copilot') {
    const before = compact(filled.slice(0, at))
    if (before.includes(COPILOT_TRUST) || before.includes(COPILOT_KEYS) || copilotWorking(filled)) return false
  }
  if (box.frame) return box.frame(filled[at - 1] ?? '', filled[at]!, filled[at + 1] ?? '')
  if (box.above && !box.above.test(filled[at - 1] ?? '')) return false
  // Without a row below the box is the last thing on the screen.
  return box.below ? box.below.test(filled[at + 1] ?? '') : at === filled.length - 1
}
