import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { SECONDS, shardOf } from './shards.mts'

const files = [...Object.keys(SECONDS), ...Array.from({ length: 90 }, (_, i) => `src/other/${i}.test.ts`)]

describe('shardOf', () => {
  it.each([1, 2, 3, 4, 7, 200])('gives every file to exactly one of %i machines, whatever the order it is given', (count) => {
    const all = Array.from({ length: count }, (_, i) => shardOf(i % 2 === 0 ? files : [...files].reverse(), i + 1, count)).flat()
    expect(all.sort()).toEqual([...files].sort())
  })

  it('keeps the machines within a tenth of each other', () => {
    const seconds = [1, 2, 3, 4].map((i) => shardOf(files, i, 4).reduce((sum, file) => sum + (SECONDS[file] ?? 2), 0))
    expect(Math.max(...seconds)).toBeLessThan(Math.min(...seconds) * 1.1)
  })

  it('lists only files that exist', () => {
    const gone = Object.keys(SECONDS).filter((file) => !existsSync(fileURLToPath(new URL(`../${file}`, import.meta.url))))
    expect(gone).toEqual([])
  })
})
