import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const spec = readFileSync(new URL('../docs/SPEC.md', import.meta.url), 'utf8')

describe('the specification text', () => {
  it('keeps the rule for two panes of one chat in a readable wrapped paragraph', () => {
    const lines = spec.split('\n')
    const start = lines.findIndex((line) => line.includes('A chat that is already open stays in that pane.'))
    expect(start).toBeGreaterThanOrEqual(0)
    const wrapped = lines.slice(start, start + 3)
    for (const line of wrapped) expect(line.length).toBeLessThanOrEqual(100)
    expect(wrapped.join(' ').replace(/\s+/g, ' ')).toContain(
      'If two panes saved one chat, a later copy offers a new chat while an earlier copy that can start is waiting; when the earlier copy cannot start, the later one can continue instead.'
    )
  })
})
