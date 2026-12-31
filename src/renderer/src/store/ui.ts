import { create } from 'zustand'
import type { LayoutId } from '@shared/layouts'

export type Mode = 'agents' | 'code' | 'chat' | 'flows' | 'video' | 'board'
export type SidePanel = 'files' | 'find' | 'git' | 'browser' | 'thread' | 'flows' | 'simulator'
export type Overlay = 'inbox' | 'broadcast' | 'quick' | 'settings' | 'launchset' | 'skipper' | 'checkpoints' | 'night' | 'welcome' | null
export type Density = 'auto' | 'comfortable' | 'compact' | 'dense'

export const DENSITY_FONT: Record<Exclude<Density, 'auto'>, number> = {
  comfortable: 13.5,
  compact: 12.5,
  dense: 11.5
}

interface CloseConfirmState {
  sessionId: string
  message: string
  confirmLabel: string
  resolve: (confirmed: boolean) => void
}

interface UiState {
  mode: Mode
  layoutId: LayoutId
  /** True once the user picks a layout; until then it grows with the number of panes. */
  layoutPinned: boolean
  maximizedId: string | null
  sidebarOpen: boolean
  sidebarTab: 'preview' | 'fleet'
  /** True once the person chose the tab, so a restored layout must not replace it. */
  sidebarTabChosen: boolean
  sidePanel: SidePanel | null
  overlay: Overlay
  density: Density
  /** Session whose checkpoints are shown. Without one, those of the project folder. */
  checkpointsFor: string | null
  /** A pending close confirmation dialog, or null when none is shown. */
  closeConfirm: CloseConfirmState | null
  openCheckpoints: (sessionId: string | null) => void
  setMode: (mode: Mode) => void
  setLayout: (id: LayoutId, pinned?: boolean) => void
  toggleMaximize: (id: string) => void
  setSidebarOpen: (open: boolean) => void
  setSidebarTab: (tab: 'preview' | 'fleet') => void
  /** Used when a layout comes back at the start: it does not count as the person's own choice. */
  restoreSidebarTab: (tab: 'preview' | 'fleet') => void
  toggleSidePanel: (panel: SidePanel) => void
  openOverlay: (overlay: Overlay) => void
  setDensity: (density: Density) => void
  setCloseConfirm: (confirm: CloseConfirmState | null) => void
}

export const useUi = create<UiState>((set) => ({
  mode: 'code',
  layoutId: 'four',
  layoutPinned: false,
  maximizedId: null,
  sidebarOpen: true,
  sidebarTab: 'fleet',
  sidebarTabChosen: false,
  sidePanel: null,
  overlay: null,
  density: 'auto',
  checkpointsFor: null,
  closeConfirm: null,
  openCheckpoints: (sessionId) => set({ checkpointsFor: sessionId, overlay: 'checkpoints' }),
  setMode: (mode) => set({ mode }),
  setLayout: (layoutId, pinned = true) => set({ layoutId, layoutPinned: pinned, maximizedId: null }),
  toggleMaximize: (id) => set((s) => ({ maximizedId: s.maximizedId === id ? null : id })),
  setSidebarOpen: (sidebarOpen) => set({ sidebarOpen }),
  setSidebarTab: (sidebarTab) => set({ sidebarTab, sidebarOpen: true, sidebarTabChosen: true }),
  restoreSidebarTab: (sidebarTab) => set((s) => (s.sidebarTabChosen ? {} : { sidebarTab, sidebarOpen: true })),
  toggleSidePanel: (panel) => set((s) => ({ sidePanel: s.sidePanel === panel ? null : panel })),
  openOverlay: (overlay) => set({ overlay }),
  setDensity: (density) => set({ density }),
  setCloseConfirm: (closeConfirm) => set({ closeConfirm })
}))
