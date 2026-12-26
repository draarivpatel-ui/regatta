import { beforeEach, expect, it, vi } from 'vitest'
import { isValidElement, type ReactNode } from 'react'
import type { StateCreator } from 'zustand'
import { BoardMode } from './board/BoardMode'
import { useBoard } from './board/store'
import { VideoMode } from './video/VideoMode'
import { OnboardingSheet } from '../overlays/Onboarding'
import { useSessions } from '../store/sessions'

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }))
vi.mock('../lib/bridge', () => ({ bridge: { invoke } }))
vi.mock('../terminal/registry', () => ({}))
vi.mock('../lib/useNow', () => ({ useNow: () => 0 }))

// Read the real stores without starting the modes' background subscriptions.
vi.mock('zustand', async (original) => {
  const { createStore } = await original<typeof import('zustand')>()
  return {
    create: (init: StateCreator<unknown>) => {
      const store = createStore(init)
      return Object.assign((select: (state: unknown) => unknown) => select(store.getState()), store)
    }
  }
})
let gate = false
vi.mock('react', async (original) => ({
  ...await original<typeof import('react')>(),
  useCallback: (fn: unknown) => fn,
  useEffect: () => {},
  useMemo: (fn: () => unknown) => fn(),
  useRef: (current: unknown) => ({ current }),
  useState: (initial: unknown) => {
    if (gate && initial === null) {
      gate = false
      return [{ labs: { board: false, video: false } }, vi.fn()]
    }
    return [initial, vi.fn()]
  }
}))

beforeEach(() => {
  useSessions.getState().dismissError()
  invoke.mockReset().mockRejectedValue(new Error('Disk full'))
})

it.each([['board', BoardMode], ['video', VideoMode]] as const)('reports a refused %s switch in the app alert', async (name, mode) => {
  gate = true
  mode().props.onEnable()
  await new Promise((resolve) => setImmediate(resolve))
  expect(invoke).toHaveBeenCalledWith('prefs:set', { labs: expect.objectContaining({ [name]: true }) })
  expect(useSessions.getState().error).toContain('Disk full')
})

it('closes Welcome but warns if the choice could not be saved', async () => {
  const onClose = vi.fn()
  OnboardingSheet({ onClose }).props.onClose()
  await new Promise((resolve) => setImmediate(resolve))
  expect(onClose).toHaveBeenCalledOnce()
  expect(useSessions.getState().error).toContain('Disk full')
})

it('lets the user dismiss a Board save error without changing any cards', async () => {
  await useBoard.getState().archive('card')
  const banner = BoardMode().props.children.find((node: ReactNode) =>
    isValidElement<Record<string, unknown>>(node) && node.props['data-testid'] === 'board-error')
  expect(useBoard.getState().error).toContain('Disk full')
  const dismiss = [banner.props.children].flat().find((child) => child?.props?.['aria-label'] === 'Dismiss error')
  expect(dismiss).toBeDefined()
  dismiss.props.onClick()
  expect(useBoard.getState().error).toBeNull()
  expect(useBoard.getState().data.archived).toEqual([])
})
