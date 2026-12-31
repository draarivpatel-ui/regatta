import { expect, it, vi } from 'vitest'
import { SidePanel } from './SidePanel'

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  return { ...actual, useEffect: () => undefined, useState: (initial: unknown) => [initial, vi.fn()] }
})

let root = ''
vi.mock('../store/sessions', () => ({
  useSessions: (select: (state: unknown) => unknown) => select({ workspace: { root } })
}))
vi.mock('../store/ui', () => ({ useUi: () => vi.fn() }))
vi.mock('./FilesPanel', () => ({ FilesPanel: vi.fn() }))
vi.mock('./FindPanel', () => ({ FindPanel: vi.fn() }))
vi.mock('./DevicePanel', () => ({ DevicePanel: vi.fn() }))
vi.mock('./FlowsPanel', () => ({ FlowsPanel: vi.fn() }))
vi.mock('./GitPanel', () => ({ GitPanel: vi.fn() }))
vi.mock('./ThreadPanel', () => ({ ThreadPanel: vi.fn() }))

it.each(['files', 'find'] as const)('gives %s fresh local state only when the project changes', (panel) => {
  const key = () => SidePanel({ panel }).props.children[1].props.children.find(Boolean).key
  root = '/one'
  const first = key()
  expect(key()).toBe(first)
  root = '/two'
  expect(key()).not.toBe(first)
})
