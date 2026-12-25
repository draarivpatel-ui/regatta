import { expect, it, vi } from 'vitest'
import { useFileTree } from './useFileTree'

// Run the hook with an active filter and collect the state updates sent to the tree.
const updates: unknown[] = []
vi.mock('react', () => ({
  useCallback: (fn: unknown) => fn,
  useMemo: (fn: () => unknown) => fn(),
  useRef: (current: unknown) => ({ current }),
  useEffect: (fn: () => void) => fn(),
  useState: (initial: unknown) => [
    initial === '' ? 'guide' : initial,
    (value: unknown) => updates.push(typeof value === 'function' ? value(initial) : value)
  ]
}))
vi.mock('../../lib/bridge', () => ({
  bridge: {
    invoke: async (_channel: string, dir: string) => dir === ''
      ? [{ kind: 'dir', name: 'docs', path: 'docs' }]
      : [{ kind: 'file', name: 'guide.md', path: 'docs/guide.md' }]
  }
}))

it('publishes filter hits in folders the user has never expanded', async () => {
  useFileTree()
  await new Promise((resolve) => setImmediate(resolve))
  expect(updates).toContainEqual(expect.objectContaining({
    docs: [expect.objectContaining({ path: 'docs/guide.md' })]
  }))
})
