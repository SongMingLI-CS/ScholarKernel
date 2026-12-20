"use client"

import { useLayoutEffect, useRef, type ReactNode } from "react"

/** Mount only while open. Native top-layer placement escapes clipped split panes.
 * Close before unmounting so the browser can restore focus to the trigger. */
export function WorkspaceDialog({ label, className, onDismiss, children }: {
  label: string
  className: string
  onDismiss: () => void
  children: ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])
  return (
    <dialog ref={ref} aria-label={label} className={className}
      onCancel={event => {
        // React propagates a nested dialog's cancel to its parent.
        event.preventDefault()
        event.stopPropagation()
        if (event.target === event.currentTarget) onDismiss()
      }}
      onClick={event => { if (event.target === event.currentTarget) onDismiss() }}>
      {children}
    </dialog>
  )
}
