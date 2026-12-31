// The visible rows of a session's hidden screen.
//
// Aider prints plain lines, so in a narrow pane the terminal breaks its questions in two. Those rows are
// put together again. Every other agent draws its own rows, and there the terminal's mark for a broken line
// can be left over from an earlier drawing, so they stay as they are.

/** The part of a terminal buffer that is read here. */
export interface RowBuffer {
  viewportY: number
  baseY: number
  cursorY: number
  getLine(y: number): {
    isWrapped: boolean
    translateToString(trimRight: boolean, startColumn?: number, endColumn?: number): string
  } | undefined
}

/** The visible rows, and which of them the cursor is on (-1 when none). */
export function readRows(buf: RowBuffer, rowCount: number, joinBroken: boolean, width: number): { rows: string[]; cursorRow: number } {
  const rows: string[] = []
  let cursorRow = -1
  const end = buf.viewportY + rowCount
  for (let y = buf.viewportY; y < end; y++) {
    const line = buf.getLine(y)
    // A row that goes on below keeps the blank at its edge, or two words grow together.
    const goesOn = joinBroken && y + 1 < end && buf.getLine(y + 1)?.isWrapped === true
    const text = line?.translateToString(!goesOn, 0, width) ?? ''
    if (joinBroken && line?.isWrapped && rows.length > 0) rows[rows.length - 1] += text
    else rows.push(text)
    if (y === buf.baseY + buf.cursorY) cursorRow = rows.length - 1
  }
  return { rows, cursorRow }
}
