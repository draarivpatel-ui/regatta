// What a person typed, without the keys and terminal reports between the letters.

import type { AgentKind } from '../shared/types'

/** The start of a key sequence whose end has not arrived yet, and when it came. */
export interface HeldKey {
  text: string
  at: number
  pasting?: boolean
  pastedCR?: boolean
}

/** A whole sequence: ESC [ numbers letter (arrows, Delete, paste marks) or ESC O letter (arrows, Home, End, F1 to F4). */
const KEY = /\x1b(?:\[[0-?]{0,32}[ -/]{0,8}[@-~]|O[A-DFHMP-S])/y
/** The start of one at the end of the data. */
const KEY_START = /\x1b(?:\[[0-?]{0,32}[ -/]{0,8}|O)?$/y
/** Classic mouse reports carry three bytes after CSI M. OSC and DCS replies end with ST (OSC also allows BEL). */
const REPORT_AT = /\x1b(?:\[M[^\x00-\x1f]{3}|\][ -~]{0,1024}(?:\x07|\x1b\\)|P[ -~]{0,1024}\x1b\\)/y
const REPORT_START = /\x1b(?:\[M[^\x00-\x1f]{0,2}|[\]P][ -~]{0,1024}\x1b?)$/y

/** The parts of one key press arrive together. Whatever comes later was typed after the Escape key. */
const SPLIT_MS = 50
/**
 * A paste can arrive in several writes, so it stays open much longer than one key press.
 * A lost closing marker must still not swallow the line breaks of later writes for good.
 * 1000 ms covers slow chunked pastes on a cold machine yet recovers before a user notices.
 */
const PASTE_IDLE_MS = 1000

/**
 * How long after the text Enter is pressed, so a TUI sees a submit and not a paste. Text of several lines goes in as
 * a paste, and Claude Code 2.1.100 ignores Enter for 100 ms after one.
 */
export function enterDelay(text: string): number {
  return /[\r\n]/.test(text) ? 200 : 80
}

/**
 * How long after `before` the held back `next` goes in. Written at once they arrive as one piece, which a TUI takes for a
 * paste: it does not see the Enter, or reads Escape and a letter as an Alt key. Never longer than there was between them.
 */
export function heldGap(before: string, next: string, apart: number): number {
  if (before === '\x1b') return Math.min(apart, 80)
  // The mouse reports every move, and nobody takes that for a paste.
  if (isTerminalReport(next)) return 0
  return Math.min(apart, /^[\r\n]$/.test(next) ? enterDelay(before) : 10)
}

/**
 * Can these keys change a line in a way that typed text does not show? Arrows, Ctrl-U, Ctrl-W, Tab and the like. Text,
 * line ends, Backspace and the marks of a paste are followed, so they do not count.
 */
export function editsLine(data: string): boolean {
  return data === '\t' || /[\x00-\x07\x0b\x0c\x0e-\x1f]/.test(data.replace(/\x1b\[20[01]~/g, ''))
}

export interface TypedKeys {
  /** Whole Escape keypresses found in the input, not escape sequences or Alt keys. */
  escapes: number
  /** When each of those keypresses arrived, in the same order. */
  escapeAts?: number[]
}

/** Removes key sequences, including split ones. CR means submit, LF is a line inside a paste. */
export function typedText(held: HeldKey, data: string, now: number, keys?: TypedKeys): string {
  let out = ''
  let input = data
  if (held.text && now - held.at <= SPLIT_MS) input = held.text + data
  else {
    if (keys && held.text === '\x1b') {
      keys.escapes++
      keys.escapeAts?.push(held.at)
    }
    out = held.text.slice(1)
  }
  held.text = ''
  // xterm sends a paste in one piece with its marks, so a line break that comes alone is the Enter key.
  if (held.pasting && (now - held.at > PASTE_IDLE_MS || /^\x1b?[\r\n]$/.test(data))) held.pasting = held.pastedCR = false

  let i = 0
  while (i < input.length) {
    if (input[i] !== '\x1b') {
      const ch = input[i++]!
      if (held.pasting) {
        if (!(held.pastedCR && ch === '\n')) out += ch === '\r' ? '\n' : ch
        held.pastedCR = ch === '\r'
      } else out += ch === '\n' ? '\r' : ch
      continue
    }
    REPORT_AT.lastIndex = REPORT_START.lastIndex = i
    const report = REPORT_AT.exec(input)
    if (report) {
      i += report[0].length
      continue
    }
    if (REPORT_START.test(input)) {
      held.text = input.slice(i)
      held.at = now
      break
    }
    KEY.lastIndex = KEY_START.lastIndex = i
    const key = KEY.exec(input)
    if (key) {
      if (key[0] === '\x1b[200~' || key[0] === '\x1b[201~') {
        held.pasting = key[0] === '\x1b[200~'
        held.pastedCR = false
      }
      i += key[0].length
      continue
    }
    if (KEY_START.test(input)) {
      held.text = input.slice(i)
      held.at = now
      break
    }
    // A single printable character sent with Escape is an Alt key. Keep longer text after Escape.
    const afterEscape = input.charCodeAt(i + 1)
    if (i + 2 === input.length && afterEscape >= 0x20 && afterEscape < 0x7f) break
    i++ // The Escape key itself. The text after it counts.
    if (keys) {
      keys.escapes++
      keys.escapeAts?.push(now)
    }
  }
  if (held.pasting) held.at = now
  return out
}

/**
 * What a terminal answers or reports by itself: focus, mouse, the cursor's place, its type, its modes and colors.
 * It arrives like typed keys, for example when the person only clicks the pane or comes back to the window.
 */
const REPORT =
  /^(?:\x1b\[(?:[IO]|<[\d;]{1,32}[Mm]|M[^]{3}|\d{1,5};\d{1,5};\d{1,5}M|\??\d{1,5};\d{1,5}(?:;\d{1,5})?R|[?>=][\d;]{0,64}c|0n|\??[\d;]{1,32}\$y|[468];\d{1,6};\d{1,6}t)|\x1b\][\d;]{1,16};rgba?:[\da-fA-F/]{1,32}(?:\x07|\x1b\\)|\x1bP[^\x1b]{0,256}\x1b\\)+$/

/** True when nobody typed this. Arrow keys, Escape and pasted text count as typed. */
export function isTerminalReport(data: string): boolean {
  return data.length <= 4096 && REPORT.test(data)
}

/** Keys that only move about or delete: arrows, Home, End, Page Up and Down, Delete, Backspace. */
const MOVES = /^(?:\x1b(?:\[(?:[\d;]{0,16}[A-DFH]|[1-8](?:;\d{1,3})?~)|O[A-DFH])|[\x7f\b])+$/
/** The left mouse button. OpenCode takes a click on a choice for the answer (packages/tui/src/routes/session/permission.tsx). */
const CLICK = /^(?:\x1b\[<0;\d{1,5};\d{1,5}[Mm])+$/

/** Can this be the answer to a question on the screen, without Enter? Many dialogs take "1", "y", Escape or Shift+Tab at once. */
export function canAnswer(data: string, agent: AgentKind): boolean {
  return (agent === 'opencode' && CLICK.test(data)) || (data !== '' && !isTerminalReport(data) && !MOVES.test(data))
}
