import { describe, expect, it } from 'vitest'
import type { HeatState } from '../../../../shared/heats'
import { heatStatusText } from './helpers'

function heat(partial: Record<string, unknown>): HeatState {
  return partial as unknown as HeatState
}

describe('heatStatusText', () => {
  it('says 1 attempt when the first handoff agent wins', () => {
    const text = heatStatusText(
      heat({
        mode: 'handoff',
        status: 'decided',
        lanes: [{ startedAt: 1 }, { startedAt: null }]
      }),
      0
    )
    expect(text).toContain('1 attempt')
    expect(text).not.toContain('1 attempts')
  })

  it('says attempts for more than one started lane', () => {
    const text = heatStatusText(
      heat({
        mode: 'handoff',
        status: 'decided',
        lanes: [{ startedAt: 1 }, { startedAt: 2 }]
      }),
      0
    )
    expect(text).toContain('2 attempts')
  })

  it('keeps lane singular and plural for races', () => {
    expect(
      heatStatusText(heat({ status: 'racing', lanes: [{ startedAt: 1 }] }), 0)
    ).toContain('1 lane')
    expect(
      heatStatusText(
        heat({ status: 'racing', lanes: [{ startedAt: 1 }, { startedAt: 2 }] }),
        0
      )
    ).toContain('2 lanes')
  })
})
