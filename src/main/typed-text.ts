// What a person typed, without the keys and terminal reports between the letters.

/** The start of a key sequence whose end has not arrived yet, and when it came. */
export interface HeldKey {
  text: string
  at: number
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

/** Removes key sequences from terminal input, also when one is split over several writes. */
export function typedText(held: HeldKey, data: string, now: number): string {
  let out = ''
  let input = data
  if (held.text && now - held.at <= SPLIT_MS) input = held.text + data
  else out = held.text.slice(1)
  held.text = ''

  let i = 0
  while (i < input.length) {
    if (input[i] !== '\x1b') {
      out += input[i++]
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
  }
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
