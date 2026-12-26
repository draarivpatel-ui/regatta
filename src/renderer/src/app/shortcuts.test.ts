import { beforeEach, expect, it, vi } from 'vitest'

vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useEffect: (effect: () => void) => effect(),
  useRef: (current: unknown) => ({ current })
}))
const invoke = vi.hoisted(() => vi.fn(async () => ({})))
vi.mock('../terminal/registry', () => ({}))
vi.mock('../lib/bridge', () => ({ bridge: { invoke, on: () => () => undefined } }))

import { useSessions } from '../store/sessions'
import { useUi } from '../store/ui'
import { useShortcuts } from './shortcuts'

let press: (key: string, held: Partial<KeyboardEvent>) => boolean
const removeSession = vi.fn(async () => undefined)

beforeEach(() => {
  let listener = (_e: KeyboardEvent): void => undefined
  vi.stubGlobal('window', {
    addEventListener: (_type: string, fn: typeof listener) => (listener = fn),
    removeEventListener: () => undefined
  })
  removeSession.mockClear()
  useSessions.setState({ order: ['a', 'b'], focusedId: 'a', removeSession } as never)
  useUi.setState({ overlay: null })
  useShortcuts()
  press = (key, held) => {
    const preventDefault = vi.fn()
    listener({ key, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, preventDefault, stopPropagation: () => undefined, ...held } as never)
    return preventDefault.mock.calls.length > 0
  }
})

it('leaves the Control keys to the terminal', () => {
  for (const key of ['w', 'b', 'k', 'i', 't', '[', ']', 'Enter', '1']) {
    expect(press(key, { ctrlKey: true }), `Ctrl+${key}`).toBe(false)
    expect(press(key, { ctrlKey: true, metaKey: true }), `Ctrl+Command+${key}`).toBe(false)
  }
  expect(removeSession).not.toHaveBeenCalled()
  expect(useSessions.getState().focusedId).toBe('a')
})

it('still takes the Command keys', () => {
  expect(press('k', { metaKey: true })).toBe(true)
  expect(useUi.getState().overlay).toBe('quick')
  useUi.setState({ overlay: null })
  expect(press('w', { metaKey: true })).toBe(true)
  expect(removeSession).toHaveBeenCalledWith('a')
})

it('leaves Cmd+Enter to video notes and cannot close or switch a hidden terminal', () => {
  useUi.getState().setMode('video')
  try {
    press('w', { metaKey: true })
    expect(removeSession).not.toHaveBeenCalled()
    expect(press('Enter', { metaKey: true })).toBe(false)
    expect(useUi.getState().maximizedId).toBeNull()
    expect(press(']', { metaKey: true })).toBe(false)
    expect(useSessions.getState().focusedId).toBe('a')
  } finally {
    useUi.getState().setMode('code')
  }
})
