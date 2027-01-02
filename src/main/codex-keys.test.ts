// Which keys may take a person to another chat in Codex.

import { describe, expect, it } from 'vitest'
import { CodexKeys } from './codex-keys'

const [up, down, left, right, home, end] = ['A', 'B', 'D', 'C', 'H', 'F'].map((letter) => `\x1b[${letter}`) as [string, string, string, string, string, string]
const back = '\x7f'
const letters = (text: string): string[] => [...text]
/** Whether one of these may leave the chat, and which was the first. */
const first = (keys: string[]): number => {
  const codex = new CodexKeys()
  return keys.findIndex((key) => codex.leaves(key))
}

describe('a key that may leave the chat', () => {
  it.each([
    ['a slash', ['/']],
    ['a slash after spaces', [' ', ' ', '/']],
    ['a slash after "?", which shows the help', ['?', '/']],
    ['a slash after an answer that a question took', ['y', '/']],
    ['a pasted command', ['\x1b[200~/new\x1b[201~']],
    ['a pasted command after a line break', ['\x1b[200~\r\n/new\x1b[201~']],
    ['a command that was written at once', ['/new\r']],
    ['a command after a paste whose end got lost', ['\x1b[200~many words', '\r', '/']],
    ['a second line with a command', [...letters('fix it'), '\r', '/']],
    ['a slash with Alt', ['\x1b/']],
    ['a slash after Home', [...letters('new boats'), home, '/']],
    ['a slash after the other Home', [...letters('new boats'), '\x1bOH', '/']],
    ['a slash after Ctrl-A', [...letters('new boats'), '\x01', '/']],
    ['a slash after Ctrl-U', [...letters('fix the list'), '\x15', '/']],
    ['a slash after Ctrl-C', [...letters('fix the list'), '\x03', '/']],
    ['a slash after Tab sent the line', [...letters('fix the list'), '\t', '/']],
    ['a slash after Escape', [...letters('fix the list'), '\x1b', '/']],
    ['a slash after a Backspace on an empty line', [back, ...letters('fix a'), '/']],
    ['Home, when the slash is there already', [...letters('fix a/new'), home]],
    ['Up', [up]],
    ['Down', [down]],
    ['the other Up', ['\x1bOA']],
    ['Up in two parts', ['\x1b', '[A']],
    ['Up after one word, which a question may have taken', ['y', up]],
    ['Up after the line was emptied', [...letters('fix the list'), '\x15', up]],
    ['Up after the text was deleted letter by letter', [...letters('no'), back, back, up]],
    ['Up after one Backspace took all of a paste', ['\x1b[200~many words here\x1b[201~', back, up]],
    ['Up after Enter', [...letters('fix the list'), '\r', up]],
    ['Left', [left]],
    ['Alt and Left', ['\x1b[1;3D']],
    ['Alt and Right', ['\x1b[1;3C']],
    ['Alt-B, which is the same', ['\x1bb']],
    ['Ctrl-P', ['\x10']],
    ['Ctrl-X, the leader key', ['\x18']],
    ['Ctrl-N', ['\x0e']],
    ['Ctrl-B', ['\x02']],
    ['Ctrl-R', ['\x12']],
    ['Ctrl-R, also with a text', [...letters('fix the list'), '\x12']],
    ['Ctrl-G, an editor of its own', ['\x07']],
    ['Ctrl-/, a side chat', ['\x1f']],
    ['Shift-Tab, the mode that offers a fresh start', ['\x1b[Z']],
    ['a click', ['\x1b[<0;10;5M']],
    ['a click among moves', ['\x1b[<35;9;5M\x1b[<0;10;5M\x1b[<0;10;5m']],
    ['a right click, which pastes', ['\x1b[<2;10;5M']],
    ['a click in the old way', ['\x1b[M !!']],
    ['a click in the other old way', ['\x1b[32;10;5M']]
  ])('%s', (_name, keys) => {
    expect(first(keys)).toBe(keys.length - 1)
  })

  // What the second reading found. The first key of each is enough.
  it.each([
    ['a wrong command put right with Backspace', [...letters('/nwe'), '\r', back, back, ...letters('ew'), '\r'], 0],
    ['a command behind "?"', [...letters('?/new'), '\r'], 1],
    ['a command that Tab completed', [...letters('/ne'), '\t', ...letters('boats'), '\r'], 0],
    ['a command that Tab queued during a turn', [...letters('/new'), '\t', '\t'], 0]
  ])('%s', (_name, keys, at) => {
    expect(first(keys)).toBe(at)
  })
})

describe('no key that may leave it', () => {
  it.each([
    ['a prompt', [...letters('fix the list? yes'), '\r']],
    ['a prompt with a slash behind the first word', [...letters('look at src/main'), '\r']],
    ['the next prompt after one with a slash', [...letters('look at src/main'), '\r', ...letters('and fix'), home, end, '\r']],
    ['the next prompt after one with other keys', [...letters('fix it all'), home, '\x15', ...letters('fix it all'), '\r', ...letters('look at src/main'), '\r']],
    ['a prompt that was put right', [...letters('fix teh'), back, back, back, ...letters('the list'), '\r']],
    ['moves in a text', [...letters('fix the list'), left, left, right, '\x1b[1;3D', '\x1bb', home, end, up, down]],
    ['a pasted text', ['\x1b[200~fix the list in src/main\nand the test\x1b[201~', '\r']],
    ['letters of several parts', ['für', ' ', 'dich 👍', '\r']],
    ['Escape, which stops a turn', ['\x1b', ...letters('fix the list'), '\r']],
    ['Enter alone', ['\r', '\r']],
    ['the wheel', ['\x1b[<64;10;5M', '\x1b[<65;10;5M']],
    ['moves of the mouse, and a button that goes up', ['\x1b[<35;10;5M', '\x1b[<32;10;5M', '\x1b[<0;10;5m', '\x1b[M#!!']],
    ['the window that comes and goes', ['\x1b[I', '\x1b[O', ...letters('look at src/main'), '\r']],
    ['what the terminal answers', ['\x1b[?62;4c', '\x1b[24;80R', '\x1b[?2004;1$y', '\x1b]11;rgb:0b0b/0f0f/1414\x07', '\x1b]10;rgb:ffff/ffff/ffff\x1b\\', '\x1bP1+r544e\x1b\\', ...letters('look at src/main'), '\r']]
  ])('%s', (_name, keys) => {
    expect(first(keys)).toBe(-1)
  })
})
