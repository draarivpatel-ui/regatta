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

it('keeps New skill closed while an editor with possibly unsaved text is open', () => {
  const button = () => SkillsSection().props.children[0].props.children[2].props
  expect(button().disabled).toBe(true)
  editing = null
  expect(button().disabled).toBe(false)
})
