import { expect, it, vi } from 'vitest'
import { useFileTree } from './useFileTree'

// Run the hook with an active filter and collect the state updates sent to the tree.
const updates: unknown[] = []
let file = 'guide.md'
let filter = 'guide'
let deleted = false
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
    invoke: async (_channel: string, dir: string) => dir === ''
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
