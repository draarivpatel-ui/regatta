// Files beside the panes: the project tree, and a small editor for text files.

import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { FileContent, FileEntry } from '@shared/types'
import { bridge } from '../lib/bridge'
import { ConfirmDialog } from '../modes/flows/ConfirmDialog'
import { hasUnsavedEdits, useFiles } from '../store/files'
import { useSessions } from '../store/sessions'
import { EditorView } from './files/EditorView'
import { TreeView } from './files/TreeView'
import { errorMessage, useFileTree } from './files/useFileTree'

// Lets e2e tests ask the panel to open a file at a line, the way Find does.
;(window as unknown as { __regattaOpenFile: (path: string, line?: number) => void }).__regattaOpenFile = (path, line) =>
  useFiles.getState().requestOpen(path, line)

/** What the panel asks before unsaved edits are dropped, or before a save replaces somebody else's change. */
type Question = { kind: 'discard'; go: () => void } | { kind: 'overwrite'; of: FileContent }

// One save at a time, also when the panel was closed and opened again meanwhile: two writes could land in the wrong order.
let writing = false

export function FilesPanel(): React.JSX.Element {
  const tree = useFileTree()
  const request = useFiles((s) => s.openRequest)
  const { file, draft, setFile, setDraft, requestDone } = useFiles()
  const [line, setLine] = useState<number | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [question, setQuestion] = useState<Question | null>(null)
  // A read that finished after another one started is stale, so drop it.
  // `at` is the line an open request asked for; a click in the tree passes none.
  const wanted = useRef(0)

  const openFile = useCallback(async (path: string, at: number | null) => {
    const ticket = (wanted.current += 1)
    setError(null)
    try {
      const next = await bridge.invoke('files:read', path)
      if (ticket !== wanted.current) return
      setFile(next)
      setLine(at)
    } catch (err) {
      if (ticket !== wanted.current) return
      setFile(null)
      setError(errorMessage(err))
    }
  }, [setFile])

  /** Goes on at once, or asks first when that would drop unsaved edits. */
  const leaveFile = useCallback((go: () => void) => {
    if (hasUnsavedEdits(useFiles.getState())) setQuestion({ kind: 'discard', go })
    else go()
  }, [])

  // Unsaved edits stay in the store while another side panel is open. Without edits the panel starts at the tree again.
  // A read that is still running belongs to the panel that goes away, so it must not change the store later.
  useEffect(
    () => () => {
      wanted.current += 1
      if (!hasUnsavedEdits(useFiles.getState())) useFiles.getState().setFile(null)
    },
    []
  )

  // Find and quick actions ask the panel to open a file at a line.
  useEffect(() => {
    if (!request) return
    requestDone()
    const { file: open } = useFiles.getState()
    const here = open?.path === request.path && open.root === useSessions.getState().workspace?.root
    // A hit in the file being edited only moves the caret: reading it again would drop the edits.
    if (here && hasUnsavedEdits(useFiles.getState())) setLine(request.line)
    else leaveFile(() => void openFile(request.path, request.line))
  }, [request, requestDone, leaveFile, openFile])

  const onOpenEntry = useCallback(
    (entry: FileEntry) => {
      if (entry.kind === 'dir') tree.toggle(entry)
      else void openFile(entry.path, null)
    },
    [tree, openFile]
  )

  const save = useCallback(async (overwrite = false) => {
    if (!file || writing) return
    writing = true
    setSaving(true)
    setError(null)
    try {
      const result = await bridge.invoke('files:write', file.path, draft, file.root, overwrite ? undefined : file.content)
      if (result === 'changed') {
        // The question is about the file that was being saved, so only ask while that one is still open.
        if (useFiles.getState().file === file) setQuestion({ kind: 'overwrite', of: file })
      }
      // Only the saved text is marked as saved: whatever was typed meanwhile stays an unsaved edit.
      else useFiles.setState((s) => (s.file === file ? { file: { ...file, content: draft } } : s))
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      writing = false
      setSaving(false)
    }
  }, [file, draft])

  const message = error ?? tree.error

  return (
    <div className="relative flex h-full flex-col" data-testid="files-panel">
      {file ? (
        <EditorView
          file={file}
          value={draft}
          line={line}
          saving={saving}
          onChange={setDraft}
          onSave={() => void save()}
          onLineShown={() => setLine(null)}
          onBack={() =>
            leaveFile(() => {
              setFile(null)
              setLine(null)
            })
          }
        />
      ) : (
        <TreeView tree={tree} onOpen={onOpenEntry} />
      )}

      {message !== null && (
        <p
          data-testid="files-error"
          role="alert"
          className="shrink-0 border-t border-line bg-panel px-3 py-2 text-[11.5px] leading-relaxed text-st-failed"
        >
          {message}
        </p>
      )}

      {/* Drawn on the page, not in the panel: the panel clips what is inside it. */}
      {/* A question about a file that is no longer open is not shown, so it cannot let a save of another file through. */}
      {question &&
        (question.kind === 'discard' || question.of === file) &&
        createPortal(
          question.kind === 'discard' ? (
            <ConfirmDialog
              testId="files-discard-dialog"
              title="Discard unsaved changes?"
              body={`Your edits to ${file?.path ?? 'this file'} are not saved.`}
              confirmLabel="Discard"
              danger
              onCancel={() => setQuestion(null)}
              onConfirm={() => {
                setQuestion(null)
                question.go()
              }}
            />
          ) : (
            <ConfirmDialog
              testId="files-overwrite-dialog"
              title="This file changed on disk"
              body={`${file?.path ?? 'The file'} was changed after you opened it. Saving replaces that version with yours.`}
              confirmLabel="Save anyway"
              danger
              onCancel={() => setQuestion(null)}
              onConfirm={() => {
                setQuestion(null)
                void save(true)
              }}
            />
          ),
          document.body
        )}
    </div>
  )
}