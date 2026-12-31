// The panel docked to the left of the pane grid (Files, Find, Git, Thread, Flows, Device).

import { useEffect, useState } from 'react'
import { X } from 'lucide-react'
import { useSessions } from '../store/sessions'
import { useUi, type SidePanel as PanelId } from '../store/ui'
import { IconButton } from '../components/ui'
import { basename } from '../lib/format'
import { DevicePanel } from './DevicePanel'
import { FilesPanel } from './FilesPanel'
import { FindPanel } from './FindPanel'
import { FlowsPanel } from './FlowsPanel'
import { GitPanel } from './GitPanel'
import { ThreadPanel } from './ThreadPanel'

const TITLES: Record<PanelId, string> = {
  files: 'Files',
  find: 'Find',
  git: 'Git',
  browser: 'Preview',
  thread: 'Thread',
  flows: 'Flows',
  simulator: 'Device'
}

export function SidePanel({ panel }: { panel: PanelId }): React.JSX.Element {
  const toggle = useUi((s) => s.toggleSidePanel)
  // Paths in the tree and search results are relative. Unsaved text lives in the Files store.
  const root = useSessions((s) => s.workspace?.root)
  const [gitScope, setGitScope] = useState<{ text: string; title: string } | null>(null)
  useEffect(() => setGitScope(null), [panel])
  const scope =
    panel === 'git'
      ? gitScope
      : (panel === 'files' || panel === 'find' || panel === 'flows') && root
        ? { text: `Open project: ${basename(root)}`, title: `Open project: ${root}` }
        : null
  return (
    <section
      data-testid={`side-panel-${panel}`}
      className="flex w-[340px] shrink-0 flex-col overflow-hidden rounded-[11px] border border-line bg-panel animate-dock-in"
    >
      <header className="flex h-[38px] shrink-0 items-center border-b border-line px-3">
        <span className="shrink-0 text-[12.5px] font-medium">{TITLES[panel]}</span>
        {scope && (
          <span data-testid="side-panel-project" className="ml-2 min-w-0 flex-1 truncate text-[11px] text-faint" title={scope.title}>
            {scope.text}
          </span>
        )}
        <IconButton className="ml-auto" onClick={() => toggle(panel)} aria-label={`Close ${TITLES[panel]}`} title="Close">
          <X size={14} />
        </IconButton>
      </header>
      <div className="min-h-0 flex-1 overflow-hidden">
        {panel === 'files' && <FilesPanel key={root} />}
        {panel === 'find' && <FindPanel key={root} />}
        {panel === 'git' && <GitPanel onScope={setGitScope} />}
        {panel === 'thread' && <ThreadPanel />}
        {panel === 'flows' && <FlowsPanel />}
        {panel === 'simulator' && <DevicePanel />}
      </div>
    </section>
  )
}
