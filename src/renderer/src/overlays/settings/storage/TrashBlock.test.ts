import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import type { TrashEntry } from '@shared/types'
import { TrashBlock } from './TrashBlock'

it('names the branches plainly in the confirmation and says the unique commits once', () => {
  const entry = {
    entryId: 'mine', confirmation: 'first', entryPath: '/trash/mine', originalPath: '/lanes/mine', trashPath: '/trash/mine-e1',
    branch: 'regatta/mine', inUse: [], movedAt: new Date().toISOString(), bytes: 0
  } as unknown as TrashEntry
  const second = { ...entry, entryId: 'two', confirmation: 'second', entryPath: '/trash/two', originalPath: '/lanes/two', trashPath: '/trash/two-e2', branch: 'regatta/two' } as unknown as TrashEntry
  const html = renderToStaticMarkup(createElement(TrashBlock, {
    trash: [entry, second], now: Date.now(), scanning: false, emptying: false,
    branchCounts: { '/trash/mine-e1': 2, '/trash/two-e2': 1 }, showConfirm: true,
    emptyError: null, outcomes: null, onOpenConfirm: vi.fn(), onCancelConfirm: vi.fn(),
    onConfirmEmpty: vi.fn(), onReveal: vi.fn()
  }))
  const confirm = html.split('data-testid="storage-empty-trash-confirm-panel"')[1]!
  expect(confirm).toContain('Folders to delete (2)')
  expect(confirm).toContain('mine (regatta/mine)')
  expect(confirm).not.toContain('mine (regatta/mine,')
  expect(confirm).toContain('2 of these branches hold commits that are in no other branch or remote')
  expect(confirm).toContain('Regatta keeps those commits under refs/regatta/discarded')
})

it('says nothing about unique commits while the counting is still out', () => {
  const entry = {
    entryId: 'mine', confirmation: 'first', entryPath: '/trash/mine', originalPath: '/lanes/mine', trashPath: '/trash/mine-e1',
    branch: 'regatta/mine', inUse: [], movedAt: new Date().toISOString(), bytes: 0
  } as unknown as TrashEntry
  const html = renderToStaticMarkup(createElement(TrashBlock, {
    trash: [entry], now: Date.now(), scanning: false, emptying: false, branchCounts: null, showConfirm: true,
    emptyError: null, outcomes: null, onOpenConfirm: vi.fn(), onCancelConfirm: vi.fn(),
    onConfirmEmpty: vi.fn(), onReveal: vi.fn()
  }))
  const confirm = html.split('data-testid="storage-empty-trash-confirm-panel"')[1]!
  expect(confirm).not.toContain('in no other branch or remote')
})

it('says in the result how many commits only a deleted branch held', () => {
  const outcome = {
    entryId: 'mine', entryPath: '/trash/mine', originalPath: '/lanes/mine', trashPath: '/trash/mine/mine',
    branch: 'regatta/mine', status: 'deleted' as const, reason: null, keepRef: 'refs/regatta/discarded/mine',
    branchDeleted: true, branchUniqueCommits: 1
  }
  const html = renderToStaticMarkup(createElement(TrashBlock, {
    trash: [], now: Date.now(), scanning: false, emptying: false, branchCounts: null, showConfirm: false,
    emptyError: null, outcomes: [outcome], onOpenConfirm: vi.fn(), onCancelConfirm: vi.fn(),
    onConfirmEmpty: vi.fn(), onReveal: vi.fn()
  }))
  const result = html.split('data-testid="storage-empty-trash-result"')[1]!
  expect(result).toContain('Deleted folder and branch regatta/mine')
  expect(result).toContain('1 commit in no other branch or remote')
  expect(result).toContain('refs/regatta/discarded/mine')
})

it('leaves a folder out of the delete list if the scan could not identify it', () => {
  const entry = {
    entryId: 'unknown', entryPath: '/trash/unknown', originalPath: '/lanes/unknown', trashPath: '/trash/unknown/lane',
    branch: null, inUse: [], movedAt: new Date().toISOString(), bytes: 0
  } as unknown as TrashEntry
  const html = renderToStaticMarkup(createElement(TrashBlock, {
    trash: [entry], now: Date.now(), scanning: false, emptying: false,
    branchCounts: null, showConfirm: true, emptyError: null, outcomes: null,
    onOpenConfirm: vi.fn(), onCancelConfirm: vi.fn(), onConfirmEmpty: vi.fn(), onReveal: vi.fn()
  }))
  expect(html).toContain('Nothing will be deleted')
  expect(html).toContain('Will skip (1)')
})
