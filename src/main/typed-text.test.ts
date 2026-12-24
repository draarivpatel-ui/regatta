import { describe, expect, it } from 'vitest'
import { isTerminalReport, typedText, type HeldKey } from './typed-text'

/** Reads the writes, `gap` milliseconds apart. */
function read(writes: string[], gap = 0): string {
  const held: HeldKey = { text: '', at: 0 }
  return writes.map((write, i) => typedText(held, write, 1000 + i * gap)).join('')
}

describe('typedText', () => {
  const input = 'a\x1b[Db\x1bOAc\x1b[1;5Dd\x1b[200~[Done] \u{1f600}\x1b[201~e\x1b[3~f\x1bOPg\x1b[<0;10;20Mh\r'
  const text = 'abcd[Done] \u{1f600}efgh\r'

  it('reads the same text wherever the input is split', () => {
    expect(read([input])).toBe(text)
    expect(read(input.split(''))).toBe(text)
    for (let i = 0; i <= input.length; i++) {
      for (let j = i; j <= input.length; j++) {
        expect(read([input.slice(0, i), input.slice(i, j), input.slice(j)])).toBe(text)
      }
    }
  })

  it.each([
    '\x1b[M!! ',
    '\x1b]4;1;rgb:ff/00/00\x07',
    '\x1b]4;1;rgb:ff/00/00\x1b\\',
    '\x1bP1$r0m\x1b\\'
  ])('filters a terminal report across any split', (report) => {
    for (let i = 0; i <= report.length; i++) {
      expect(read([report.slice(0, i), report.slice(i) + 'typed\r'])).toBe('typed\r')
    }
    expect(read([...report, 'typed\r'])).toBe('typed\r')
  })

  it('keeps text that only looks like the start of a key', () => {
    expect(read(['\x1bO', 'a\r'])).toBe('Oa\r')
    expect(read(['\x1b', 'O', 'p', 'e', 'n\r'])).toBe('Open\r')
    expect(read(['\x1b[', '\r'])).toBe('[\r')
    expect(read(['\x1b', 'Look'])).toBe('Look')
  })

  it('keeps what is typed after the Escape key', () => {
    expect(read(['\x1b', 'O', 'P', 'E', 'N\r'], 100)).toBe('OPEN\r')
    expect(read(['\x1b', '[Done] next\r'], 100)).toBe('[Done] next\r')
    expect(read(['\x1bO', 'A'], 100)).toBe('OA')
  })

  it('holds back only a short start, and stays fast on hostile input', () => {
    const held: HeldKey = { text: '', at: 0 }
    for (let i = 0; i < 200; i++) typedText(held, i === 0 ? '\x1b[' : '0', 0)
    expect(held.text.length).toBeLessThan(50)
    const start = performance.now()
    read(['\x1b['.repeat(200_000), '\x1b[0000'.repeat(100_000)])
    expect(performance.now() - start).toBeLessThan(2000)
  })
})

describe('isTerminalReport', () => {
  it('knows what a terminal sends without a key press', () => {
    const reports = [
      '\x1b[I', '\x1b[O', '\x1b[<0;10;20M', '\x1b[<35;1;1m', '\x1b[M !!', '\x1b[32;10;20M', '\x1b[24;80R', '\x1b[?1;2c',
      '\x1b[>0;276;0c', '\x1b[0n', '\x1b[?2026;2$y', '\x1b[8;40;120t', '\x1b]11;rgb:1a1a/1a1a/1a1a\x07', '\x1bP>|xterm.js\x1b\\'
    ]
    for (const report of reports) expect(isTerminalReport(report), JSON.stringify(report)).toBe(true)
    expect(isTerminalReport(reports.join(''))).toBe(true)
  })

  it('counts everything a person can type', () => {
    for (const typed of ['a', '\r', '\x03', '\x1b', '\x1b[A', '\x1bOA', '\x1b[1;5D', '\x1b[3~', '\x1b[Z', '\x1b[200~x\x1b[201~', '\x1b[Ix', 'x\x1b[I', '']) {
      expect(isTerminalReport(typed), JSON.stringify(typed)).toBe(false)
    }
  })

  it('stays fast on a long write', () => {
    const start = performance.now()
    for (const part of ['\x1b[M', '\x1b[<0;1;1M', '\x1b[1;1;1', '\x1bP', '\x1b]1;rgb:']) {
      expect(typeof isTerminalReport(part.repeat(1_000_000 / part.length))).toBe('boolean')
      expect(typeof isTerminalReport(part.repeat(4000 / part.length) + 'x')).toBe('boolean')
    }
    expect(performance.now() - start).toBeLessThan(500)
  })
})
