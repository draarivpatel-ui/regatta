// A modal question before a pane closes. Replaces window.confirm, which blocks the whole
// renderer and is dismissed by a test driver without an answer. Enter confirms, Escape cancels.

import { useEffect, useLayoutEffect, useRef } from 'react'
import { useUi } from '../store/ui'
import { useSessions } from '../store/sessions'
import { Modal } from '../components/overlay'
import { Button } from '../components/ui'

export function CloseConfirmDialog(): React.JSX.Element | null {
  const closeConfirm = useUi((s) => s.closeConfirm)
  const open = closeConfirm !== null
  const gone = useSessions((s) => closeConfirm !== null && !s.sessions[closeConfirm.sessionId] && !s.returned[closeConfirm.sessionId])
  const ref = useRef<HTMLDialogElement>(null)

  // A modal dialog of the browser: nothing behind it takes a key, and the focus goes back when it closes.
  useLayoutEffect(() => {
    const dialog = ref.current
    if (!open || !dialog) return
    dialog.showModal()
    dialog.querySelector<HTMLElement>('[data-testid=close-confirm-ok]')?.focus()
    return () => dialog.close()
  }, [open])

  // The pane went away by itself: there is nothing left to ask.
  useEffect(() => {
    if (!gone) return
    const { resolve } = useUi.getState().closeConfirm ?? {}
    useUi.getState().setCloseConfirm(null)
    resolve?.(false)
  }, [gone])

  useEffect(() => {
    if (!closeConfirm) return
    const onKey = (e: KeyboardEvent): void => {
      // On a button, Enter presses that button: Cancel must not close the pane.
      if (e.key === 'Enter' && !(e.target instanceof HTMLButtonElement)) {
        e.preventDefault()
        e.stopPropagation()
        const { resolve } = useUi.getState().closeConfirm ?? {}
        useUi.getState().setCloseConfirm(null)
        resolve?.(true)
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [closeConfirm])

  if (!closeConfirm) return null
  const { message, confirmLabel, resolve } = closeConfirm

  const done = (confirmed: boolean): void => {
    useUi.getState().setCloseConfirm(null)
    resolve(confirmed)
  }

  return (
    <dialog ref={ref} className="m-0 h-screen max-h-none w-screen max-w-none border-0 bg-transparent p-0 text-fg backdrop:bg-transparent">
      <Modal
        title="Close pane"
        onClose={() => done(false)}
        testId="close-confirm-dialog"
        width={400}
        footer={
          <>
            <Button variant="ghost" size="sm" data-testid="close-confirm-cancel" onClick={() => done(false)}>
              Cancel
            </Button>
            <Button variant="accent" size="sm" data-testid="close-confirm-ok" onClick={() => done(true)}>
              {confirmLabel}
            </Button>
          </>
        }
      >
        <p className="text-[12.5px] leading-relaxed text-muted" data-testid="close-confirm-message">
          {message}
        </p>
      </Modal>
    </dialog>
  )
}
