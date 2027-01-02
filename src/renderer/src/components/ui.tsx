// Small UI primitives shared by every mode.

import { useEffect, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type ReactNode, type Ref } from 'react'

function cx(...parts: (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(' ')
}
export { cx }

type Variant = 'ghost' | 'outline' | 'accent' | 'subtle'

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant
  active?: boolean
  size?: 'sm' | 'md'
  ref?: Ref<HTMLButtonElement>
}

const VARIANTS: Record<Variant, string> = {
  ghost: 'text-muted hover:text-fg hover:bg-hover',
  subtle: 'text-fg bg-raised hover:bg-hover border border-line',
  outline: 'text-fg border border-line-strong hover:bg-hover',
  accent: 'text-accent-ink bg-accent hover:bg-accent-bright font-semibold shadow-[0_0_0_1px_rgba(94,234,212,0.25),0_6px_20px_-8px_rgba(45,212,191,0.6)]'
}

export function Button({ variant = 'ghost', active, size = 'md', className, children, ...rest }: ButtonProps): React.JSX.Element {
  return (
    <button
      type="button"
      className={cx(
        'no-drag inline-flex items-center gap-1.5 rounded-md whitespace-nowrap transition-colors duration-150 outline-none',
        'focus-visible:ring-2 focus-visible:ring-accent/50 disabled:opacity-40 disabled:pointer-events-none',
        size === 'sm' ? 'h-7 px-2 text-[12px]' : 'h-8 px-2.5 text-[12.5px]',
        VARIANTS[variant],
        active && 'bg-press text-fg',
        className
      )}
      {...rest}
    >
      {children}
    </button>
  )
}

export function IconButton({ className, children, ...rest }: ButtonProps): React.JSX.Element {
  return (
    <Button className={cx('!px-0 w-7 justify-center', className)} size="sm" {...rest}>
      {children}
    </Button>
  )
}

export function Kbd({ children }: { children: ReactNode }): React.JSX.Element {
  return (
    <kbd className="rounded border border-line-strong bg-panel px-1.5 py-px font-mono text-[10.5px] text-faint">{children}</kbd>
  )
}

interface PopoverProps {
  button: (props: { open: boolean; toggle: () => void }) => ReactNode
  children: (close: () => void) => ReactNode
  align?: 'start' | 'end'
  width?: number
  testId?: string
  open?: boolean
  onOpenChange?: (open: boolean) => void
  /** Where Escape puts the keys when the opening button itself is not shown. */
  focusFallback?: () => HTMLElement | null
  className?: string
}

/**
 * A click-to-open panel under its button. It is drawn in the browser's top layer, so a narrow
 * pane cannot cut it off, and stays next to its button in the page, so Tab goes from one to the
 * other. Kept inside the window. Closes on outside click or Escape.
 */
export function Popover({ button, children, align = 'start', width = 260, testId, open: controlledOpen, onOpenChange, focusFallback, className }: PopoverProps): React.JSX.Element {
  const [innerOpen, setInnerOpen] = useState(false)
  const open = controlledOpen ?? innerOpen
  const setOpen = (next: boolean | ((now: boolean) => boolean)): void => {
    const value = typeof next === 'function' ? next(open) : next
    if (controlledOpen === undefined) setInnerOpen(value)
    onOpenChange?.(value)
  }
  const ref = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState({ top: 0, left: 0 })

  useLayoutEffect(() => {
    const anchor = ref.current
    const menu = menuRef.current
    if (!open || !anchor || !menu) return
    const place = (): void => {
      const rect = anchor.getBoundingClientRect()
      const margin = 8
      const left = align === 'end' ? rect.right - menu.offsetWidth : rect.left
      const below = rect.bottom + 6
      // Above the button when there is no room below.
      const top = below + menu.offsetHeight > window.innerHeight - margin ? rect.top - menu.offsetHeight - 6 : below
      const next = {
        top: Math.max(margin, top),
        left: Math.max(margin, Math.min(left, window.innerWidth - menu.offsetWidth - margin))
      }
      setPos((now) => (now.top === next.top && now.left === next.left ? now : next))
    }
    // No event tells that the button moved: a side panel opens, a pane is maximized, the list in
    // the menu arrives late. So look once per frame while the menu is open.
    let frame = 0
    const follow = (): void => {
      place()
      frame = requestAnimationFrame(follow)
    }
    menu.showPopover()
    follow()
    return () => cancelAnimationFrame(frame)
  }, [open, align])

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent): void => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      setOpen(false)
      // The top-layer panel is gone with the key, so give the keys back to the button that opened it.
      window.setTimeout(() => {
        const anchor = ref.current?.querySelector(':scope > button')
        const shown = anchor instanceof HTMLElement && anchor.getClientRects().length > 0 && !(anchor instanceof HTMLButtonElement && anchor.disabled)
        const target = shown ? anchor : focusFallback?.()
        if (target instanceof HTMLElement) target.focus()
      }, 0)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [open, focusFallback])

  return (
    <div ref={ref} className={cx('relative no-drag', className)}>
      {button({ open, toggle: () => setOpen((o) => !o) })}
      {open && (
        <div
          ref={menuRef}
          popover="manual"
          data-testid={testId}
          style={{ width, ...pos }}
          className={cx(
            // block: a field with autoFocus takes the focus before the panel is shown.
            'fixed inset-auto m-0 block no-drag overflow-visible rounded-xl border border-line-strong bg-raised/95 p-1.5 text-fg backdrop-blur-xl',
            'shadow-[0_18px_50px_-12px_rgba(0,0,0,0.75)] animate-pop-in origin-top'
          )}
        >
          {children(() => setOpen(false))}
        </div>
      )}
    </div>
  )
}

export function MenuItem({
  icon,
  label,
  hint,
  onClick,
  disabled,
  danger,
  testId,
  pressed
}: {
  icon?: ReactNode
  label: ReactNode
  hint?: ReactNode
  onClick?: () => void
  disabled?: boolean
  danger?: boolean
  testId?: string
  pressed?: boolean
}): React.JSX.Element {
  return (
    <button
      type="button"
      data-testid={testId}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
      className={cx(
        'flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left text-[12.5px] transition-colors',
        'hover:bg-hover disabled:opacity-40 disabled:hover:bg-transparent',
        danger ? 'text-st-failed' : 'text-fg'
      )}
    >
      {icon && <span className="flex w-5 justify-center text-muted">{icon}</span>}
      <span className="flex-1 truncate">{label}</span>
      {hint && <span className="text-[11px] text-faint">{hint}</span>}
    </button>
  )
}

export function MenuLabel({ children }: { children: ReactNode }): React.JSX.Element {
  return <div className="px-2 pt-1.5 pb-1 text-[11px] font-medium text-faint">{children}</div>
}

export function MenuDivider(): React.JSX.Element {
  return <div className="my-1 h-px bg-line" />
}
