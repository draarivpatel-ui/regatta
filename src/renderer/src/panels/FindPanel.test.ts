import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, expect, it, vi } from 'vitest'
import { FindPanel } from './FindPanel'
import { ResultList } from './find/ResultList'

const { search } = vi.hoisted(() => ({ search: vi.fn() }))
vi.mock('../lib/bridge', () => ({ bridge: { invoke: search } }))

// Keep state across renders while driving the actual input and option handlers.
const state: unknown[] = []
let slot = 0
vi.mock('react', async (original) => ({
  ...await original<typeof import('react')>(),
  useCallback: (fn: unknown) => fn,
  useState: (initial: unknown) => {
    const index = slot++
    if (!(index in state)) state[index] = initial
    return [state[index], (next: unknown) => {
      state[index] = typeof next === 'function' ? next(state[index]) : next
    }]
  }
}))

const matches = [{ path: 'app.ts', line: 1, column: 7, text: 'const answer = 42' }]
const settle = () => new Promise((resolve) => setImmediate(resolve))
function render() {
  slot = 0
  const [header, body] = FindPanel().props.children
  const [controls, status] = header.props.children
  const [input, matchCase, regex] = controls.props.children
  return {
    change: (value: string) => input.props.onChange({ target: { value } }),
    run: () => input.props.onKeyDown({ key: 'Enter' }),
    toggleCase: matchCase.props.onClick,
    toggleRegex: regex.props.onClick,
    status: status.props.children,
    rows: body.props.children
  }
}

beforeEach(() => {
  state.length = 0
  search.mockReset().mockResolvedValue({ matches, truncated: false })
})

it('keeps the submitted highlights until cleared, then allows another search', async () => {
  render().change('answer')
  render().run()
  await settle()
  render().change('const')
  render().toggleCase()
  render().toggleRegex()
  expect(render().rows.props.query).toMatchObject({ text: 'answer', regex: false, caseSensitive: false })
  render().change('')
  expect(render().rows).toBeFalsy()
  expect(render().status).toBe('Search every text file in the project.')
  render().change('42')
  render().run()
  await settle()
  expect(render().rows.props.query.text).toBe('42')
})

it('ignores a result that arrives after clearing the search', async () => {
  render().change('answer')
  render().run()
  render().change('')
  await settle()
  expect(render().rows).toBeFalsy()
  expect(render().status).toBe('Search every text file in the project.')
})

it('renders plain text without looking for an empty match at the end of the line', () => {
  // Bound the regression: indexOf('', pastEnd) returns the line length forever.
  const indexOf = String.prototype.indexOf
  const spy = vi.spyOn(String.prototype, 'indexOf').mockImplementation(function (this: string, text, start) {
    if (this === matches[0]!.text && text === '' && (start ?? 0) > this.length) throw new Error('Search cannot advance')
    return indexOf.call(this, text, start)
  })
  try {
    const query = { text: '', regex: false, caseSensitive: true }
    expect(renderToStaticMarkup(createElement(ResultList, { matches, query }))).toContain('const answer = 42')
  } finally {
    spy.mockRestore()
  }
})
