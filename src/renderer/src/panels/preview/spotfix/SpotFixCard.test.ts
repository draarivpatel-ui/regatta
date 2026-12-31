// What the Spot fix card says about an Undo that could not bring everything back.

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import type { SpotFix } from '@shared/spotfix'

vi.mock('../../../lib/bridge', () => ({ bridge: { invoke: async () => null, on: () => () => undefined } }))

import { SpotFixCard } from './SpotFixCard'

const nothing = (): void => undefined

function card(more: Partial<SpotFix>, props: Record<string, unknown> = {}): string {
  const fix: SpotFix = {
    id: 'f1',
    cwd: '/project',
    agent: 'fake',
    pick: {} as SpotFix['pick'],
    status: 'review',
    rounds: [],
    latest: '',
    hasBefore: false,
    hasAfter: false,
    undo: null,
    undoNote: null,
    createdAt: 1,
    updatedAt: 1,
    ...more
  }
  return renderToStaticMarkup(
    createElement(SpotFixCard, { fix, onKeep: nothing, onUndo: nothing, onRefine: nothing, onStop: nothing, onRemove: nothing, onClose: nothing, ...props } as never)
  )
}

it('shows the note of an Undo that rolled nothing back', () => {
  const html = card({ undo: [], undoNote: 'Stopped at round 2: it did not finish, so older rounds were left as they are.' })
  expect(html).toContain('data-testid="spotfix-undo-note"')
  expect(html).toContain('Stopped at round 2')
})

it('says Undone together with what stays', () => {
  const html = card({ status: 'undone', undo: [], undoNote: 'Round 1 changed only what Regatta could not record: film.mov (larger than 50 MB). It stays as it is.' })
  expect(html).toContain('film.mov')
  expect(html).toContain('Undone.')
  expect(html).not.toContain('stopped part way')
})

it('uses the distinct project name it is given', () => {
  const html = card({}, { projectName: 'plain/inner-project' })
  expect(html).toContain('Changes plain/inner-project')
})

it('has no Undo section before an Undo', () => {
  expect(card({})).not.toContain('spotfix-undo-note')
  expect(card({})).not.toContain('spotfix-undo-result')
})
