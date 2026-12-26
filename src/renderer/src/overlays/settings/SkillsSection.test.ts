import { expect, it, vi } from 'vitest'
import { SkillsSection } from './SkillsSection'

let editing: unknown = { id: 'saved', name: 'Saved' }
vi.mock('react', async (original) => ({
  ...await original<typeof import('react')>(),
  useEffect: () => {},
  useState: (initial: unknown) => initial === null
    ? [editing, (value: unknown) => { editing = value }]
    : [initial, vi.fn()]
}))
vi.mock('../../store/skills', () => ({ useSkills: () => [] }))
vi.mock('../../store/chat', () => ({ useChat: () => [] }))
vi.mock('./skills/ImportSkills', () => ({ ImportSkills: vi.fn() }))
vi.mock('./skills/SkillEditor', () => ({ SkillEditor: vi.fn() }))

it('starts a fresh editor when New skill is clicked while editing a saved skill', () => {
  const section = SkillsSection().props.children
  const saved = section[1].props.children
  section[0].props.children[2].props.onClick()
  const fresh = SkillsSection().props.children[1].props.children
  expect(fresh.props.skill).toBeNull()
  expect(fresh.key).not.toBe(saved.key)
})
