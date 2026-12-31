// The click that only gives a pane the keys. Codex asks for every click, and a click there can open another chat. So the one
// that brings the keys to a Codex pane stays here, and Regatta still knows which chat the pane is in.

/** A report of the mouse, in the way Codex asks for it: button, place, down or up. */
const REPORT = /^\x1b\[<(\d+);(\d+;\d+)([Mm])$/

export class FirstClick {
  /** The left button goes down right now, in a pane that does not have the keys. */
  private expected = false
  /** The press that was not sent, and where it was. */
  private press: { data: string; place: string } | null = null

  /** The left button goes down. The terminal reports it right after this. */
  down(keep: boolean): void {
    this.expected = keep
    this.press = null
  }

  /** What of this goes on to the agent. */
  passes(data: string): string {
    const [, button, place = '', end] = REPORT.exec(data) ?? []
    if (button === undefined) return data
    const { expected, press } = this
    this.expected = false
    if (expected && button === '0' && end === 'M') {
      this.press = { data, place }
      return ''
    }
    if (!press) return data
    if (button === '0' && end === 'm') {
      this.press = null
      return ''
    }
    if (button !== '32') return data
    if (place === press.place) return ''
    // It becomes a drag, with which Codex selects text. It gets all of it from the start, and that counts like any click.
    this.press = null
    return press.data + data
  }
}
