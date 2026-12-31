import { expect, it } from 'vitest'
import { FirstClick } from './first-click'

const [press, up, wheel] = ['\x1b[<0;10;5M', '\x1b[<0;10;5m', '\x1b[<64;10;5M']
/** What goes on, when the left button goes down before the reports. */
const sent = (keep: boolean, ...reports: string[]): string[] => {
  const click = new FirstClick()
  click.down(keep)
  return reports.map((data) => click.passes(data))
}

it('keeps the click that gives the keys, and nothing after it', () => {
  expect(sent(true, press, up, press, up)).toEqual(['', '', press, up])
})

it('lets every click go on when the pane has the keys already', () => {
  expect(sent(false, press, up)).toEqual([press, up])
})

it('keeps it too when the mouse trembles, and lets everything else go on meanwhile', () => {
  expect(sent(true, press, '\x1b[<32;10;5M', 'a', wheel, '\x1b[<2;10;5M', up)).toEqual(['', '', 'a', wheel, '\x1b[<2;10;5M', ''])
})

it('gives all of a drag', () => {
  const drag = '\x1b[<32;11;5M'
  expect(sent(true, press, drag, '\x1b[<32;12;5M', '\x1b[<0;12;5m')).toEqual(['', press + drag, '\x1b[<32;12;5M', '\x1b[<0;12;5m'])
})

it('keeps no click with Ctrl, Alt or Shift', () => {
  expect(sent(true, '\x1b[<8;10;5M', '\x1b[<8;10;5m', press)).toEqual(['\x1b[<8;10;5M', '\x1b[<8;10;5m', press])
})

it('forgets a press whose end never came', () => {
  const click = new FirstClick()
  click.down(true)
  click.passes(press)
  click.down(false)
  expect([press, up].map((data) => click.passes(data))).toEqual([press, up])
})
