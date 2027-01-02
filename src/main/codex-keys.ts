// Follows the keys that go to a Codex pane, to see the first one that may take it to another chat.
//
// Codex does not say when a person leaves its chat. Nothing here knows a command or guesses what one does: the first key that
// could run any command, bring back an older line, open a list or a menu, or press something with the mouse is enough. When it
// is not sure what stands in Codex's input, that counts as well. Read in the source of Codex 0.180.0.

/** One key, one report of the terminal, or a run of letters. */
const TOKEN =
  /\x1b\[M[^]{3}|\x1b\[[0-?]*[ -/]*[@-~]|\x1bO[A-Za-z]|\x1b[\]P][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[^]|[\x00-\x09\x0b-\x1f\x7f]|[^\x00-\x09\x0b-\x1f\x7f]+/g
/** What the terminal says by itself: focus, colours, its place, type and modes. Not a click. */
const REPORT = /^\x1b(?:\[(?:[IO]|[\d;?>=]*[cnRty]|\??[\d;]*\$y)$|[\]P].)/
/** Up, Down and Left open an older line or the list of agents when the input is empty. So do these with Ctrl. */
const BRINGS = /^(?:\x1b(?:\[[\d;]*[ABD]|O[ABD]|\[\d+;\d+C|[bfBF])|[\x02\x0e\x10])$/
/**
 * An editor of its own, a search in older lines, the leader key, which can run a saved command, a side chat, a slash with Alt,
 * the mode that offers a fresh start, unknown ways to say a key.
 */
const OPENS = /^(?:[\x07\x12\x18\x1f]|\x1b\/|\x1b\[(?:[\d;]*Z|[\d;:]*u))$/
/** These only move the cursor. */
const MOVES = /^(?:\x1b(?:\[[\d;]*[CFH]|O[CFH]|\[[1-8](?<!3)(?:;\d+)?~)|[\x01\x05\x06])$/

/** A button of the mouse went down. Not its move, and not the wheel. */
function isClick(key: string): boolean {
  const sgr = /^\x1b\[<(\d+);\d+;\d+M$/.exec(key)
  const button = sgr ? Number(sgr[1]) : key.startsWith('\x1b[M') ? key.charCodeAt(3) - 32 : Number(/^\x1b\[(\d+);\d+;\d+M$/.exec(key)?.[1] ?? NaN) - 32
  return Number.isInteger(button) && (button & 0b1100000) === 0 && (sgr !== null || (button & 3) !== 3)
}

export class CodexKeys {
  /** What was typed since the last Enter, as far as it can be followed. */
  private text = ''
  /** Other keys came as well, so Codex may have another text. */
  private changed = false
  /** Some of them can have removed all of it. */
  private removed = false
  /** Codex takes one Backspace for all of a long paste, and for a letter of several parts. */
  private lumps = false
  private pasting = false
  /** The beginning of a key that came without its end. */
  private rest = ''
  /** There was a key that means something else once the person set up keys of their own. */
  special = false

  /** Something was typed since the last Enter. */
  get typed(): boolean {
    return this.text !== ''
  }

  /** Whether one of these keys may take the person to another chat. */
  leaves(data: string): boolean {
    // A paste whose end got lost must not hide the Enter key.
    if (data === '\r') this.pasting = false
    const split = this.rest ? /^\x1b(?:\[[\d;]*|O)[A-Za-z]/.exec(this.rest + data) : null
    this.rest = /\x1b(?:\[[\d;]*|O)?$/.exec(data)?.[0] ?? ''
    let leaves = split !== null && this.key(split[0])
    for (const [key] of data.matchAll(TOKEN)) leaves = this.key(key) || leaves
    return leaves
  }

  private key(key: string): boolean {
    if (key === '\x1b[200~' || key === '\x1b[201~') {
      this.pasting = key === '\x1b[200~'
      this.lumps = true
      return false
    }
    if (REPORT.test(key)) return false
    if (key.startsWith('\x1b[M') || /^\x1b\[[<\d][\d;]*[Mm]$/.test(key)) return isClick(key)
    if (key === '\r' && !this.pasting) {
      this.text = ''
      this.changed = this.removed = this.lumps = false
      return false
    }
    if (this.pasting || /^[^\x00-\x09\x0b-\x1f\x7f]/.test(key)) {
      if (key.length > 1 || key > '~') this.lumps = true
      this.text += key
    } else if ((key === '\x7f' || key === '\b') && this.text !== '') {
      this.text = this.text.slice(0, -1)
      this.removed ||= this.lumps
    } else {
      this.special = this.changed = true
      if (OPENS.test(key) || (this.mayBeEmpty() && BRINGS.test(key))) return true
      if (!BRINGS.test(key) && !MOVES.test(key)) this.removed = true
    }
    return this.slash()
  }

  /** A question of Codex takes single letters for its answer, so the first word may not stand in the input. */
  private mayBeEmpty(): boolean {
    return this.removed || !/\S\s+\S/.test(this.text)
  }

  /** Codex reads a command only at the start of the input. It does not put a "?" there, which shows its help. */
  private slash(): boolean {
    return this.changed ? this.text.includes('/') : /^[\s?]*[^\s/]*\//.test(this.text)
  }
}
