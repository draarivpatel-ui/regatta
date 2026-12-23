// Lets any feature ask the Files panel to open a file at a line (Find uses this), and holds the file being
// edited: the panel goes away when another side panel opens, and unsaved text must not go with it.

import { create } from 'zustand'
import type { FileContent } from '@shared/types'
import { useUi } from './ui'

interface OpenRequest {
  path: string
  line: number
  /** Changes on every request so the same file can be asked for twice. */
  nonce: number
}

interface FilesState {
  /** The open file as it was last read or saved, or null while the tree shows. */
  file: FileContent | null
  /** What the editor holds. It differs from `file.content` while there are unsaved edits. */
  draft: string
  setFile: (file: FileContent | null) => void
  setDraft: (draft: string) => void
  openRequest: OpenRequest | null
  /** Shows the Files panel and asks it to open `path` at `line` (1-based). */
  requestOpen: (path: string, line?: number) => void
  /** Marks the request as dealt with, so opening the panel again does not repeat it. */
  requestDone: () => void
}

/** True when the open file has edits that are not on disk. */
export function hasUnsavedEdits({ file, draft }: Pick<FilesState, 'file' | 'draft'>): boolean {
  return file !== null && draft !== file.content
}

export const useFiles = create<FilesState>((set) => ({
  file: null,
  draft: '',
  setFile: (file) => set({ file, draft: file?.content ?? '' }),
  setDraft: (draft) => set({ draft }),
  openRequest: null,
  requestOpen: (path, line = 1) => {
    const ui = useUi.getState()
    if (ui.sidePanel !== 'files') ui.toggleSidePanel('files')
    set({ openRequest: { path, line, nonce: Date.now() + Math.random() } })
  },
  requestDone: () => set({ openRequest: null })
}))
