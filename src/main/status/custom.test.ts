// A custom agent offers only output, the terminal bell and its exit. Its screen is never guessed at.

import { expect, it } from 'vitest'
import type { AgentKind } from '../../shared/types'
import { StatusTracker } from './tracker'

const custom = 'custom:helper' as AgentKind

it('never takes a bare prompt of an unknown program for ready', () => {
  const tracker = new StatusTracker(custom, 'output', { now: () => 0 })
  tracker.onInput('do work\r')
  tracker.onOutput('working\r\n> ')
  tracker.onScreen('working\n> ', 1)
  expect(tracker.get().state).not.toBe('idle')
})

it('never guesses that a question of an unknown program is waiting on the user', () => {
  const tracker = new StatusTracker(custom, 'output', { now: () => 0 })
  tracker.onInput('do work\r')
  tracker.onOutput('Continue? (y/n)\r\n')
  expect(tracker.onScreen('Continue? (y/n)', 0)?.state).not.toBe('waiting')
  expect(tracker.get().state).not.toBe('waiting')
})

it('counts the terminal bell as output without turning it into a guess', () => {
  let now = 0
  const tracker = new StatusTracker(custom, 'output', { now: () => now, quietAfterMs: 1000 })
  tracker.onInput('do work\r')
  now = 2000
  expect(tracker.tick()?.state).toBe('quiet')
  expect(tracker.onOutput('\x07')?.state).toBe('working')
  now = 4000
  expect(tracker.tick()?.state).toBe('quiet')
})

it('leaves a quiet built-in agent quiet when only the bell rings', () => {
  let now = 0
  const tracker = new StatusTracker('codex', 'output', { now: () => now, quietAfterMs: 1000 })
  tracker.onInput('do work\r')
  now = 2000
  expect(tracker.tick()?.state).toBe('quiet')
  expect(tracker.onOutput('\x07')).toBe(null)
  expect(tracker.get().state).toBe('quiet')
})
