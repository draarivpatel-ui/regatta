import { isValidElement, type ReactNode } from 'react'
import { expect, it, vi } from 'vitest'
import type { VideoProject } from '@shared/video'
import { PlayerPanel } from './PlayerPanel'
import { PointBox } from './PointBox'

const state = vi.hoisted(() => ({ changeAt: vi.fn(), setTab: vi.fn(), setNote: vi.fn() }))
vi.mock('../../store/video', () => ({ useVideo: (select: (s: typeof state) => unknown) => select(state) }))
vi.mock('./useSize', () => ({ useSize: () => [{}, { width: 640, height: 360 }] }))
vi.mock('./usePlayer', () => ({
  usePlayer: () => ({ time: 1, total: 2, stage: { width: 640, height: 360 }, phase: 'ready' })
}))
vi.mock('react', async (original) => ({
  ...await original<typeof import('react')>(),
  useState: (initial: unknown) => {
    if (initial === '') return ['Move the title', state.setNote]
    if (initial === null) return [{ time: 1, x: 15, y: 25 }, vi.fn()]
    return [true, vi.fn()]
  }
}))

function noteBox(node: ReactNode): React.ComponentProps<typeof PointBox> | undefined {
  if (Array.isArray(node)) return node.map(noteBox).find(Boolean)
  if (!isValidElement<{ children?: ReactNode }>(node)) return
  if (node.type === PointBox) return node.props as React.ComponentProps<typeof PointBox>
  return noteBox(node.props.children)
}

it('keeps an open point note when a render starts and lets the user send it afterwards', () => {
  const video = { id: 'movie', status: 'ready', scenes: [{}], duration: 2, renders: [{ status: 'rendering' }] } as unknown as VideoProject
  noteBox(PlayerPanel({ video }))!.onSend()
  expect(state.setNote).not.toHaveBeenCalled()
  expect(state.changeAt).not.toHaveBeenCalled()
  video.renders = []
  noteBox(PlayerPanel({ video }))!.onSend()
  expect(state.changeAt).toHaveBeenCalledWith('movie', expect.objectContaining({ note: 'Move the title' }))
})
