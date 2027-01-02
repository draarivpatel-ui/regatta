// The questions agents draw on the screen and wait on until somebody answers.
//
// While such a dialog is open it takes the place of the agent's input box, so it is the last thing on the
// screen. That tells it from an answer that only talks about one: below an answer stands the input box.
// So every rule here starts at the lowest row and wants whole rows, never words inside a sentence. When in
// doubt it says nothing, and the patterns in patterns.ts decide as before.
//
// The rows are those of the released sources:
//   Codex 0.180.0        codex-rs/tui/src/bottom_pane (approval_overlay.rs, request_user_input, mcp_server_elicitation.rs)
//   Gemini CLI 0.74.1    packages/cli/src/ui/components/messages/ToolConfirmationMessage.tsx, AskUserDialog.tsx
//   Qwen Code 0.35.1     screens, ToolConfirmationMessage.tsx and LoadingIndicator.tsx
//   OpenCode 2.7.0       packages/tui/src/routes/session/permission.tsx and form.tsx
//   Aider 0.86.2         aider/io.py, confirm_ask
// Those of Grok 2.0.31 are from its screen.

import type { AgentKind } from '../../shared/types'
import { inputBoxOpen } from './input-box'

export interface Dialog {
  /** Short reason shown to the user. */
  label: string
  /** What stands on the screen, without the pointer and a typed answer. Another question has another text. */
  text: string
}

const PERMISSION = 'asked for permission'
const QUESTION = 'asked a question'

/** A row that only draws the frame around a dialog, or the scroll bar beside it, which can end in half a cell. */
const FRAME = /^[\s\u2500-\u257f█▀▄]*$/u
/** One choice of a numbered list, with the pointer in front of the chosen one. */
const CHOICE = /^\s*([●›❯]?)\s*(\d+)\. (\S.*)$/u
/** How the choices of a Gemini or Qwen confirmation begin. The last one always says no. */
const CONFIRMATION = /^(?:yes|no|allow|always allow|modify with|switch to)\b/i

/** Without the left and right line of a frame. */
const unframed = (row: string): string => row.replace(/^\s*[│┃]/u, '').replace(/[│┃]?[█▀▄]?\s*$/u, '').trimEnd()

/** Gemini and Qwen: "● 1. Allow once" down to "3. No, suggest changes (esc)", at the very end. */
function confirmation(rows: string[]): boolean {
  let i = rows.length - 1
  while (i >= 0 && FRAME.test(rows[i]!)) i--
  let next = 0
  let count = 0
  let pointers = 0
  for (; i >= 0; i--) {
    const choice = CHOICE.exec(unframed(rows[i]!))
    if (!choice) return false
    const n = Number(choice[2])
    const words = choice[3]!
    if (count === 0 ? !/^no\b/i.test(words) : n !== next || !CONFIRMATION.test(words)) return false
    if (choice[1]) pointers++
    count++
    next = n - 1
    if (n === 1) break
  }
  return count > 1 && pointers === 1
}

/**
 * Gemini ends its other questions (AskUserDialog.tsx, the plan approval) with one row of key hints:
 * the first part is "Enter to select" or "Enter to submit", the last "Esc to cancel", joined by " · "
 * (shared/DialogFooter.tsx). Neither matches the numbered confirmations above, so they need their own row.
 */
const GEMINI_QUESTION = /^Enter to (?:select|submit)(?: · [^·]+)* · Esc to cancel\s*$/

/** Copilot's numbered selection dialogs end in these key hints, wrapped onto several rows in a narrow pane. */
const COPILOT_KEYS_TEXT = '↑/↓ to navigate · enter to select · esc to cancel'
const COPILOT_KEYS_COMPACT = COPILOT_KEYS_TEXT.replace(/\s+/gu, '')
const COPILOT_SCROLL_KEYS_COMPACT = '↑/↓tonavigate·pgup/pgdntoscroll·entertoselect·esctocancel'
const copilotCompact = (row: string): string => unframed(row).replace(/\s+/gu, '')
const copilotRule = (row: string | undefined): boolean =>
  row !== undefined && (/^[─━\s]+$/u.test(unframed(row).trim()) || /^(?:╻▄+|╹▀+)$/u.test(row.trim()))
const copilotInput = (row: string | undefined): boolean => row !== undefined && /^(?:❯|┃)(?:\s|$)/u.test(row.trim())
const copilotBottomFrame = (row: string): boolean => row.trimStart().startsWith('╰')

/** The rows a key hint stands on, or null. The wrap can split it inside a word. */
function copilotJoinedKeys(rows: string[], compact: string): { start: number; end: number } | null {
  for (let end = 0; end < rows.length; end++) {
    let text = ''
    for (let start = end; start >= 0 && end - start < 3; start--) {
      text = copilotCompact(rows[start]!) + text
      if (text === compact) return { start, end }
      if (text.length >= compact.length) break
    }
  }
  return null
}

function copilotKeys(rows: string[]): { start: number; end: number; scrolled: boolean } | null {
  const scrolled = copilotJoinedKeys(rows, COPILOT_SCROLL_KEYS_COMPACT)
  if (scrolled) return { ...scrolled, scrolled: true }
  const plain = copilotJoinedKeys(rows, COPILOT_KEYS_COMPACT)
  return plain ? { ...plain, scrolled: false } : null
}

/** The first row of a wrapped Copilot question before `end`, or null. Output above it is no part of it. */
function copilotQuestionStart(rows: string[], end: number, compact: string): number | null {
  for (let start = 0; start < end; start++) {
    let text = ''
    for (let row = start; row < end && row - start < 3; row++) {
      text += copilotCompact(rows[row]!).toLowerCase()
      if (text === compact) return start
      if (text.length >= compact.length) break
    }
  }
  return null
}

/** Copilot's sign-in picker has no cancel hint. Its rows can wrap in a narrow pane, so join them before matching. */
function copilotAccountPicker(rows: string[]): { rows: string[] } | null {
  const keys = copilotJoinedKeys(rows, '↑/↓tonavigate·entertoselect')
  if (!keys || keys.end !== rows.length - 1) return null
  const question = copilotQuestionStart(rows, keys.start, 'whataccountdoyouwanttologinto?')
  if (question === null) return null
  const before = rows.slice(question, keys.start).map(copilotCompact).join('').toLowerCase()
  if (!before.includes('1.github.com') || !before.includes('2.githubenterprisecloud')) return null
  return { rows: rows.slice(question, keys.end + 1) }
}

/**
 * Copilot draws numbered choices inside its frame, with one pointer. The trust question, permission menus and
 * pickers share that shape; all of them wait for the person, whatever the exact choice words are. The return
 * is cut to the dialog itself: Copilot's input and status rows below it change while the same question waits.
 * A scrollable menu can show only some of its choices, and the theme menu puts the keys under the bottom frame.
 */
function copilotNumberedDialog(rows: string[]): { rows: string[] } | null {
  const keys = copilotKeys(rows)
  if (!keys) return null

  // The live dialog usually ends at its own bottom frame after the keys. The color mode menu puts
  // the keys under that frame instead, so both orders count. A permission menu can leave Copilot's
  // awaiting-approval status on the bottom row or just under it.
  let bottom = -1
  for (let i = keys.end + 1; i < rows.length; i++) {
    if (copilotBottomFrame(rows[i]!)) {
      bottom = i
      break
    }
    if (!FRAME.test(rows[i]!) && rows[i]!.trim() !== '') break
  }
  if (bottom === -1 && keys.start > 0 && copilotBottomFrame(rows[keys.start - 1]!)) bottom = keys.start - 1
  if (bottom === -1) return null

  const choicesEnd = bottom < keys.start ? bottom : keys.start
  let next = 0
  let count = 0
  let pointers = 0
  let first = -1
  let highest = -1
  let i = choicesEnd - 1
  while (i >= 0 && FRAME.test(rows[i]!)) i--
  for (; i >= 0; i--) {
    const choice = CHOICE.exec(unframed(rows[i]!))
    if (!choice) {
      // A narrow pane wraps a long choice onto rows of their frame that have no number.
      if (rows[i]!.trimStart().startsWith('│')) continue
      break
    }
    const n = Number(choice[2])
    if (count === 0) next = n
    else if (n !== next - 1) return null
    if (choice[1]) pointers++
    count++
    next = n
    highest = i
    if (n === 1) {
      first = i
      break
    }
  }
  // Scrolled down in a short pane, the first choice is out of view and the question still waits.
  if (keys.scrolled && first === -1) first = highest
  if (first === -1 || pointers !== 1 || (count < 2 && !keys.scrolled)) return null

  const trust = rows.slice(0, bottom).map(copilotCompact).join('').toLowerCase().includes('doyoutrustthefiles')
  let inputAt = -1
  for (let at = bottom + 1; at + 2 < rows.length; at++) {
    if (copilotRule(rows[at]) && copilotInput(rows[at + 1]) && copilotRule(rows[at + 2])) {
      inputAt = at
      break
    }
  }
  const interfaceRow = (index: number): boolean => index < keys.start || index > keys.end
  if (inputAt !== -1) {
    // Copilot leaves at most two interface rows (the sign-in line and the folder line) above its input box.
    // In a narrow pane those rows wrap. A signed-out trust question is before the first turn, so when those
    // rows begin with its sign-in line they are still its chrome however often they wrapped. Output before
    // them means that the question was answered. Any other question keeps the two-row rule: more rows are
    // output and the frame is only what an answer left behind.
    const between = rows
      .slice(bottom + 1, inputAt)
      .filter((row, at) => interfaceRow(bottom + 1 + at) && row.trim() !== '' && !FRAME.test(row))
    const signedOutTrust = trust && copilotCompact(between.join('')).toLowerCase().startsWith('pleaseuse/logintosignintousecopilot')
    if (!signedOutTrust && between.length > 2) return null
  } else if (
    !rows
      .slice(bottom + 1)
      .every((row, at) => !interfaceRow(bottom + 1 + at) || row.trim() === '' || FRAME.test(row) || unframed(row).includes('awaiting approval'))
  ) {
    return null
  }

  let top = first
  for (let at = first - 1; at >= 0; at--) {
    if (rows[at]!.trimStart().startsWith('╭')) {
      top = at
      break
    }
  }
  const cut = rows.slice(top, bottom + 1)
  const frameEnd = /^[\s\u2500-\u257f█▀▄]+/u.exec(rows[bottom]!)?.[0].trimEnd()
  if (frameEnd) cut[cut.length - 1] = frameEnd
  if (keys.start > bottom) cut.push(...rows.slice(keys.start, keys.end + 1))
  return { rows: cut }
}

function geminiQuestion(rows: string[]): boolean {
  let i = rows.length - 1
  while (i >= 0 && FRAME.test(rows[i]!)) i--
  return i >= 0 && GEMINI_QUESTION.test(unframed(rows[i]!).trim())
}

/** Qwen shows this frame of its spinner, standing still, while it waits. A narrow pane cuts the words. */
const QWEN_WAITS = /^\s*⠏ (Waiting for user c[a-z]*)(?:\.{1,3}|…)?\s*$/u
const qwenWaits = (row: string): boolean => 'Waiting for user confirmation'.startsWith(QWEN_WAITS.exec(row)?.[1] ?? '-')
const QWEN_QUEUE_HINT = /^\s*Ctrl\+Q to queue · ↑ to edit queued messages\s*$/u
const QWEN_QUEUE_OVERFLOW = /^\s*\.\.\. \(\+\d+ more\)\s*$/u
const QWEN_MCP_QUESTION = /^\s*Allow execution of MCP tool .+ from server .+\?\s*$/u

/** Qwen can draw up to three queued messages and two queue markers after the waiting row. */
function qwenQueuedDialog(rows: string[]): string[] | null {
  let end = rows.length
  if (QWEN_QUEUE_HINT.test(rows[end - 1] ?? '')) end--
  if (QWEN_QUEUE_OVERFLOW.test(rows[end - 1] ?? '')) end--
  for (let i = end - 2; i >= Math.max(0, end - 4); i--) {
    if (!qwenWaits(rows[i]!)) continue
    const below = rows.slice(i + 1, end)
    if (below.some((row) => FRAME.test(row) || /^\s*>\s*$/.test(row)) || inputBoxOpen('qwen', below)) return null
    // The choices identify an open confirmation even when the composer is hidden.
    const above = rows.slice(0, i)
    if (above.some((row) => QWEN_MCP_QUESTION.test(row)) && confirmation(above)) {
      return rows.slice(0, i + 1).slice(-8)
    }
  }
  return null
}

const CODEX_CONFIRM = /^\s*Press \S+ to confirm or \S+ to (?:cancel|go back)(?: or \S+ to open thread)?\s*$/
const CODEX_SUBMIT = /^.{1,12} to submit(?: answer| all)?$/u
const CODEX_TIP =
  /^(?:option \d+\/\d+|tab to add notes|tab or esc to clear notes|←\/→ to navigate (?:questions|fields)|.{1,20} change (?:question|field)|.{1,12} to (?:interrupt|decline|cancel))$/u

/**
 * The key hints under the questions Codex asks. In a narrow pane they take several rows, broken only between two
 * hints. A form of an MCP server always ends with "esc to cancel", and a wrong answer puts its error before the hints.
 */
function codexForm(rows: string[]): boolean {
  let cancel = false
  for (let i = rows.length - 1; i >= 0; i--) {
    let tips = rows[i]!.trim().split(' | ')
    if (tips.length > 1 && CODEX_SUBMIT.test(tips[1]!) && (cancel || tips.includes('esc to cancel'))) tips = tips.slice(1)
    if (!tips.every(codexTip)) return false
    cancel ||= tips.includes('esc to cancel')
    if (tips.some((tip) => / to submit (?:answer|all)$/.test(tip) || (cancel && CODEX_SUBMIT.test(tip)))) return true
  }
  return false
}

function codexTip(tip: string): boolean {
  return CODEX_SUBMIT.test(tip) || CODEX_TIP.test(tip)
}

const CODEX_MODEL_MENU_KEYS = /^\s*enter\/esc confirm · (?:⌃|\^|ctrl\+)c quit\s*$/u
const CODEX_TRY_NEW_MODEL = /^\s*(?:›\s*)?1\. Try new model\s*$/u
const CODEX_USE_EXISTING_MODEL = /^\s*(?:›\s*)?2\. Use existing model\s*$/u

/** The menu Codex shows before its first prompt when a newer model is out. */
function codexModelMenu(rows: string[]): boolean {
  if (!CODEX_MODEL_MENU_KEYS.test(rows[rows.length - 1] ?? '')) return false
  const choices = rows.slice(0, -1)
  return choices.some((row) => CODEX_TRY_NEW_MODEL.test(row)) && choices.some((row) => CODEX_USE_EXISTING_MODEL.test(row))
}

/** The choices of an OpenCode permission and its key hints, on one row or, in a narrow pane, on two. */
const OPENCODE_PERMISSION =
  /^[\s\u2500-\u257f]*(?:(?:Allow once|Always allow|Reject|Confirm|Cancel)\s{2,})*(?:\S+ (?:fullscreen|minimize)\s+)?⇆ select\s+enter confirm\s*$/u
const OPENCODE_BEFORE_ENTER =
  /^[\s\u2500-\u257f]*(?:(?:Allow once|Always allow|Reject|Confirm|Cancel)\s{2,})*(?:\S+ (?:fullscreen|minimize)\s+)?⇆ select\s+/u
const OPENCODE_ENTER_CONFIRM = 'enter confirm'

/** Whether the right edge cut the enter key after the full shape of the permission keys. */
function openCodeEnterConfirmCut(row: string): boolean {
  const end = row.trimEnd()
  const before = OPENCODE_BEFORE_ENTER.exec(end)
  if (!before) return false
  const tail = end.slice(before[0].length)
  return tail.length >= 'enter'.length && tail.length < OPENCODE_ENTER_CONFIRM.length && OPENCODE_ENTER_CONFIRM.startsWith(tail)
}

/** OpenCode draws its questions beside a line and leaves one row below the key hints empty but for that line. */
const OPENCODE_EDGE = /^\s*┃\s*$/u
/**
 * The last row when the side bar stands beside the question: the line, blanks and the folder.
 * The side bar is 42 columns wide and appears only past 120 columns, so it never begins before column 79.
 */
const OPENCODE_DOCKED = /^\s*┃ {76,}(?=\S)/u
/** The key hints where OpenCode asks why a permission was rejected. In a wide pane they stand behind the answer. */
const OPENCODE_REASON = /^(?:[\s\u2500-\u257f]*|\s*┃.*\s{2,})enter confirm\s+esc cancel\s*$/u
/** The key hints under the forms of OpenCode. An error may stand behind them. */
const OPENCODE_FORM =
  /^[\s\u2500-\u257f]*(?:⇆ tab\s+)?(?:↑↓ (?:select|scroll)\s+)?enter (?:submit|confirm|toggle|done|edit|continue|open link|I finished)\s+(?:c copy\s+)?esc (?:dismiss|close)(?:\s{3,}\S.*)?\s*$/u

/** The dialog in the lowest OpenCode rows and the rows that identify it, or null. */
function openCodeDialog(rows: string[]): { label: string; rows: string[] } | null {
  rows = OPENCODE_EDGE.test(rows[rows.length - 1] ?? '') ? rows.slice(0, -1) : rows.slice(-7)
  const hints = rows[rows.length - 1] ?? ''
  if (OPENCODE_PERMISSION.test(hints) || openCodeEnterConfirmCut(hints) || OPENCODE_REASON.test(hints)) return { label: PERMISSION, rows }
  if (OPENCODE_FORM.test(hints)) return { label: QUESTION, rows }
  return null
}

/** The key hints in the last row of Grok, below a question or its input box. */
const GROK_HINTS = /^\s*(?:Tab|Enter|Esc|\d+\/\d+):\S/u
/** Grok draws a question beside a line. An error has that line too, but the input box stands below it. */
const GROK_EDGE = /^\s*┃/u
const GROK_CHOICE = /^\s*┃.*\([○●]\) /u
const GROK_REJECT = /^\s*┃\s+\d+ \([○●]\) No, reject\b/u

/** The question right above the lowest row of Grok, or null. */
function grokDialog(rows: string[]): { label: string; rows: string[] } | null {
  if (!GROK_HINTS.test(rows[rows.length - 1]!)) return null
  let i = rows.length - 1
  while (i > 0 && GROK_EDGE.test(rows[i - 1]!)) i--
  // Not the hints: they change with the place of the keys.
  const asked = rows.slice(i, -1)
  if (!asked.some((row) => GROK_CHOICE.test(row))) return null
  return { label: asked.some((row) => GROK_REJECT.test(row)) ? PERMISSION : QUESTION, rows: asked }
}

/**
 * Aider asks on one line and reads the answer on the same one. It has no input box while an answer comes in,
 * so any other line can be the lowest one for a moment. Only its own questions count, from the start of the row.
 */
const AIDER_QUESTIONS = [
  'Create new file',
  "No files matched '.+'\\. Do you want to create .+",
  'Allow edits to file that has not been added to the chat',
  'Edit the files',
  'Add (?:file|URL|command output|[\\d.]+k tokens of command output) to the chat',
  'Add .+ to \\.gitignore \\(recommended\\)',
  'Run (?:shell commands?|pip install)',
  'Install playwright',
  'Attempt to fix (?:lint|test) errors',
  'Fix lint errors in .+',
  'Try to proceed anyway',
  "No git repo found, create one to track aider's changes \\(recommended\\)",
  'Login to OpenRouter or create a free account',
  'Allow collection of anonymous analytics to help improve aider',
  'Open (?:documentation )?url for more info',
  'Open documentation about edit formats',
  "Would you like to see what's new in this version"
]
const AIDER_ASKS = new RegExp(
  `^(?:${AIDER_QUESTIONS.join('|')})\\? \\(Y\\)es/\\(N\\)o(?:/\\(A\\)ll)?(?:/\\(S\\)kip all)?(?:/\\(D\\)on't ask again)?` +
    ` \\[(?:Yes|No)\\]:([ \\w']{0,14})$`,
  'i'
)

/** The question the agent waits on, from the lowest rows of its screen that are not blank, or null. */
export function openDialog(agent: AgentKind, rows: string[]): Dialog | null {
  const last = rows[rows.length - 1]
  if (last === undefined) return null
  let label: string | null = null
  let typed = 0
  switch (agent) {
    case 'codex':
      if (CODEX_CONFIRM.test(last)) label = PERMISSION
      else if (codexForm(rows) || codexModelMenu(rows)) label = QUESTION
      break
    case 'gemini':
      if (confirmation(rows)) label = PERMISSION
      else if (geminiQuestion(rows)) label = QUESTION
      break
    case 'qwen': {
      const queued = qwenQueuedDialog(rows)
      if (queued) rows = queued
      else rows = rows.slice(-8)
      if (queued || qwenWaits(last) || confirmation(rows)) label = PERMISSION
      break
    }
    case 'copilot': {
      const open = copilotNumberedDialog(rows)
      if (open) {
        rows = open.rows
        label = QUESTION
      } else {
        const account = copilotAccountPicker(rows)
        if (account) {
          rows = account.rows
          label = QUESTION
        }
      }
      break
    }
    case 'opencode': {
      // Only this one row: its input box has more of them, before its lower edge is drawn.
      // The caller gives a fixed number of rows, so the same question has the same rows with and without it.
      let open = openCodeDialog(rows)
      if (!open) {
        // The folder in the last row shows where the side bar begins. A row with wide characters can keep the first
        // letters of the side bar, which only matters when they change in the moment after an answer.
        const side = OPENCODE_DOCKED.exec(last)?.[0].length
        if (side !== undefined) open = openCodeDialog(rows.map((row) => row.slice(0, side).trimEnd()))
      }
      if (open) ({ label, rows } = open)
      break
    }
    case 'grok': {
      const open = grokDialog(rows)
      if (open) ({ label, rows } = open)
      break
    }
    case 'aider': {
      const asks = AIDER_ASKS.exec(last)
      if (asks) {
        label = 'asked a yes or no question'
        typed = asks[1]!.length
      }
      break
    }
  }
  if (label === null) return null
  const text = rows.join('\n')
  return { label, text: text.slice(0, text.length - typed).replace(/[●○›❯]/gu, ' ') }
}
