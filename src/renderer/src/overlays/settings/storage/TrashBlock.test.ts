import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import type { TrashEntry } from '@shared/types'
import { TrashBlock } from './TrashBlock'

it('confirms folder deletion without promising to delete the branch', () => {
  const entry = {
    entryId: 'mine', entryPath: '/trash/mine', originalPath: '/lanes/mine',
    branch: 'regatta/mine', inUse: [], movedAt: new Date().toISOString(), bytes: 0
  } as unknown as TrashEntry
  const html = renderToStaticMarkup(createElement(TrashBlock, {
    trash: [entry], now: Date.now(), scanning: false, emptying: false, showConfirm: true,
    emptyError: null, outcomes: null, onOpenConfirm: vi.fn(), onCancelConfirm: vi.fn(),
    onConfirmEmpty: vi.fn(), onReveal: vi.fn()
  }))
  const confirm = html.split('data-testid="storage-empty-trash-confirm-panel"')[1]!
  expect(confirm).toContain('Folders to delete (1)')
  expect(confirm).toContain('regatta/mine')
  expect(confirm).toContain('Branches may be kept')
})
