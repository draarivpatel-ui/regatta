import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

it('says plainly that a signed-in Copilot account was not tried', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8')
  expect(readme).toContain('Regatta has not been tried with a signed-in Copilot account.')
})
