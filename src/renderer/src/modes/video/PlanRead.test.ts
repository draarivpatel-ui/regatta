import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import type { VideoProject } from '@shared/video'
import { useVideo } from '../../store/video'
import { PlanTab } from './PlanTab'

vi.mock('../../lib/bridge', () => ({
  bridge: { invoke: vi.fn().mockRejectedValueOnce(new Error('Cannot read PLAN.md')).mockResolvedValue('Recovered') }
}))
vi.mock('../../store/video', async (original) => {
  const { useVideo: store } = await original<typeof import('../../store/video')>()
  return { useVideo: Object.assign((select: (s: ReturnType<typeof store.getState>) => unknown) => select(store.getState()), store) }
})

it('offers another read after a failed first plan read without enabling Save', async () => {
  const video = { id: 'movie', status: 'planned' } as VideoProject
  const render = () => renderToStaticMarkup(createElement(PlanTab, { video }))
  await useVideo.getState().readPlan(video.id)
  const failed = render()
  expect(failed).not.toContain('Loading')
  expect(failed).toContain('Try again')
  expect(failed.match(/<button[^>]*data-testid="video-plan-save"[^>]*>/)?.[0]).toContain(' disabled=')
  await useVideo.getState().readPlan(video.id)
  expect(render()).toContain('Recovered')
  expect(render()).not.toContain('Cannot read PLAN.md')
})
