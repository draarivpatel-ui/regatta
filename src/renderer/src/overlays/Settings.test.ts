import { isValidElement, type ReactNode } from 'react'
import { beforeEach, expect, it, vi } from 'vitest'
import type { Skill } from '@shared/chat'
import { SettingsScreen } from './Settings'
import { SkillEditor } from './settings/skills/SkillEditor'

// Keep the component's hook slots across renders and drive its real button handlers.
let slot = 0
const state: unknown[] = []
vi.mock('react', async (original) => ({
  ...await original<typeof import('react')>(),
  useEffect: () => {},
  useState: (initial: unknown) => {
    const index = slot++
    if (!(index in state)) state[index] = initial
    return [state[index], (value: unknown) => {
      state[index] = typeof value === 'function' ? value(state[index]) : value
    }]
  }
}))
vi.mock('../lib/bridge', () => ({
  bridge: { invoke: async () => { throw new Error('Disk full') } }
}))
vi.mock('../terminal/registry', () => ({}))
vi.mock('../store/skills', async (original) => {
  const { useSkills } = await original<typeof import('../store/skills')>()
  return { useSkills: (select: (s: ReturnType<typeof useSkills.getState>) => unknown) => select(useSkills.getState()) }
})

function find(node: ReactNode, key: string, value?: string): Record<string, unknown> | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const match = find(child, key, value)
      if (match) return match
    }
  } else if (isValidElement<Record<string, unknown>>(node)) {
    if (key in node.props && (!value || node.props[key] === value)) return node.props
    return find(node.props.children as ReactNode, key, value)
  }
}

beforeEach(() => {
  slot = 0
  state.length = 0
})

it('keeps the last saved preference and explains a refused change', async () => {
  const render = () => {
    slot = 0
    return SettingsScreen({ onClose: vi.fn() })
  }
  state.push('general', { quietAfterSec: 8 })
  const patch = find(render(), 'onPatch')!.onPatch as (patch: { quietAfterSec: number }) => void
  patch({ quietAfterSec: 9 })
  await new Promise((resolve) => setImmediate(resolve))
  const screen = render()
  expect(find(screen, 'role', 'alert')?.children).toContain('Disk full')
  expect(find(screen, 'onPatch')?.prefs).toEqual({ quietAfterSec: 8 })
  const openAbout = find(screen, 'data-testid', 'settings-nav-about')!.onClick as () => void
  openAbout()
  expect(find(render(), 'role', 'alert')).toBeUndefined()
})

it('keeps the skill editor open when deletion cannot be saved', async () => {
  const onClose = vi.fn()
  const render = () => {
    slot = 0
    return SkillEditor({ skill: { id: 'skill' } as Skill, usedBy: '', onClose })
  }
  const click = (id: string) => (find(render(), 'data-testid', id)!.onClick as () => void)()
  click('skills-delete')
  click('skills-delete-confirm')
  await new Promise((resolve) => setImmediate(resolve))
  expect(onClose).not.toHaveBeenCalled()
  expect(find(render(), 'role', 'alert')?.children).toBe('Disk full')
})
