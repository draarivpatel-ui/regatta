import { describe, expect, it, vi } from 'vitest'
import { removeAccountAndMark } from './account-removal'

describe('removeAccountAndMark', () => {
  it('marks panes when the save fails after the sign-in was dropped', async () => {
    const store = { remove: vi.fn().mockRejectedValue(new Error('full disk')), has: vi.fn().mockReturnValue(false) }
    const mark = vi.fn()
    await expect(removeAccountAndMark(store, 'claude:work', mark)).rejects.toThrow('full disk')
    expect(mark).toHaveBeenCalledWith('claude:work')
  })

  it('does not mark panes when the sign-in is still there after the failure', async () => {
    const store = { remove: vi.fn().mockRejectedValue(new Error('cannot delete')), has: vi.fn().mockReturnValue(true) }
    const mark = vi.fn()
    await expect(removeAccountAndMark(store, 'codex:work', mark)).rejects.toThrow('cannot delete')
    expect(mark).not.toHaveBeenCalled()
  })

  it('marks panes after a removal that succeeds', async () => {
    const store = { remove: vi.fn().mockResolvedValue([]), has: vi.fn().mockReturnValue(false) }
    const mark = vi.fn()
    await expect(removeAccountAndMark(store, 'claude:work', mark)).resolves.toEqual([])
    expect(mark).toHaveBeenCalledWith('claude:work')
  })
})
