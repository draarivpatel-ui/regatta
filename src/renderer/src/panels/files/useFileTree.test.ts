import { expect, it, vi } from 'vitest'
import { useFileTree } from './useFileTree'

// Run the hook with an active filter and collect the state updates sent to the tree.
const updates: unknown[] = []
let file = 'guide.md'
let filter = 'guide'
let deleted = false
let big = false
const reads: string[] = []
/** A project whose first folder alone has more folders than the filter walks into. */
const listBig = (dir: string): unknown[] => {
  reads.push(dir)
  if (dir === '') return [{ kind: 'dir', name: 'a', path: 'a' }, { kind: 'dir', name: 'guide', path: 'guide' }]
  if (dir === 'a') return Array.from({ length: 600 }, (_, i) => ({ kind: 'dir', name: `${i}`, path: `a/${i}` }))
  return dir === 'guide' ? [{ kind: 'file', name: file, path: `guide/${file}` }] : []
}
let status: ((event: { status: { state: string } }) => void) | undefined
vi.mock('react', () => ({
  useCallback: (fn: unknown) => fn,
  useMemo: (fn: () => unknown) => fn(),
  useRef: (current: unknown) => ({ current }),
  useEffect: (fn: () => void) => fn(),
  useState: (initial: unknown) => [
    initial === '' ? filter : initial,
    (value: unknown) => updates.push(typeof value === 'function' ? value(initial) : value)
  ]
}))
vi.mock('../../lib/bridge', () => ({
  bridge: {
    on: (channel: string, listener: typeof status) => {
      if (channel === 'session:status') status = listener
      return () => { status = undefined }
    },
    invoke: async (_channel: string, dir: string) => big
      ? listBig(dir)
      : dir === ''
      ? deleted ? [] : [{ kind: 'dir', name: 'docs', path: 'docs' }]
      : [{ kind: 'file', name: file, path: `docs/${file}` }]
  }
}))

it('publishes filter hits in folders the user has never expanded', async () => {
  useFileTree()
  await new Promise((resolve) => setImmediate(resolve))
  expect(updates).toContainEqual(expect.objectContaining({
    docs: [expect.objectContaining({ path: 'docs/guide.md' })]
  }))
})

it('replaces stale filter results when an agent finishes work', async () => {
  vi.useFakeTimers()
  try {
    updates.length = 0
    useFileTree()
    await vi.advanceTimersByTimeAsync(0)
    expect(updates).toContainEqual(expect.objectContaining({ docs: [expect.objectContaining({ name: file })] }))
    updates.length = 0
    file = 'new-guide.md'
    status?.({ status: { state: 'idle' } })
    await vi.advanceTimersByTimeAsync(1000)
    expect(updates).toContainEqual(expect.objectContaining({ docs: [expect.objectContaining({ name: file })] }))
  } finally {
    file = 'guide.md'
    vi.useRealTimers()
  }
})

it('removes a deleted root entry without a filter', async () => {
  vi.useFakeTimers()
  try {
    filter = ''
    updates.length = 0
    useFileTree()
    await vi.advanceTimersByTimeAsync(0)
    expect(updates).toContainEqual({ '': [expect.objectContaining({ name: 'docs' })] })
    deleted = true
    status?.({ status: { state: 'done' } })
    await vi.advanceTimersByTimeAsync(1000)
    expect(updates).toContainEqual({ '': [] })
  } finally {
    filter = 'guide'
    deleted = false
    vi.useRealTimers()
  }
})

it('opens a folder the filter did not reach, without walking the project again', async () => {
  vi.useFakeTimers()
  try {
    big = true
    updates.length = 0
    const tree = useFileTree()
    await vi.advanceTimersByTimeAsync(0)
    expect(reads).toHaveLength(500)
    expect(reads).not.toContain('guide')
    tree.toggle({ kind: 'dir', name: 'guide', path: 'guide' } as Parameters<typeof tree.toggle>[0])
    await vi.advanceTimersByTimeAsync(0)
    expect(updates).toContainEqual({ guide: [expect.objectContaining({ path: 'guide/guide.md' })] })
    expect(reads).toHaveLength(501)

    updates.length = 0
    file = 'new-guide.md'
    status?.({ status: { state: 'idle' } })
    await vi.advanceTimersByTimeAsync(1000)
    expect(updates).toContainEqual(expect.objectContaining({ guide: [expect.objectContaining({ name: 'new-guide.md' })] }))
  } finally {
    big = false
    file = 'guide.md'
    vi.useRealTimers()
  }
})
