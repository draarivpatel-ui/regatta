import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { VideoProject } from '@shared/video'
import { PlanTab } from './PlanTab'

const state = vi.hoisted(() => ({ plans: {} as Record<string, string>, planErrors: {}, drafts: {} }))
vi.mock('../../store/video', () => ({ useVideo: (select: (s: typeof state) => unknown) => select(state) }))

describe('Plan tab', () => {
  it('allows saving an empty plan only after the first read', () => {
    const video = { id: 'movie', status: 'planned', renders: [] } as unknown as VideoProject
    const saveButton = () => renderToStaticMarkup(createElement(PlanTab, { video }))
      .match(/<button[^>]*data-testid="video-plan-save"[^>]*>/)?.[0]
    expect(saveButton()).toContain(' disabled=')
    state.plans[video.id] = ''
    expect(saveButton()).not.toContain(' disabled=')
  })
})
