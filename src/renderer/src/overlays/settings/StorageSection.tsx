// Settings > Storage: what Regatta keeps on disk, leftover worktrees nothing uses, and Regatta's trash.

import { useCallback, useEffect, useRef, useState } from 'react'
import { FolderOpen, RefreshCw } from 'lucide-react'
import type { EmptyTrashEntryReport, TrashSelection, StorageMeasurement, StorageReport } from '@shared/types'
import { bridge } from '../../lib/bridge'
import { cleanError, clock } from '../../lib/format'
import { useNow } from '../../lib/useNow'
import { Button, IconButton } from '../../components/ui'
import { SectionTitle } from './common'
import { LeftoverRow } from './storage/LeftoverRow'
import { RemoveConfirm } from './storage/RemoveConfirm'
import { TrashBlock } from './storage/TrashBlock'
import { mergedOlderPaths, removalSummary, storageBytesLabel, upToTotalLabel } from './storage/labels'

function withMeasurement(report: StorageReport, measurement: StorageMeasurement): StorageReport {
  const patch = { bytes: measurement.bytes, changedAt: measurement.changedAt, sizeState: measurement.sizeState }
  return {
    ...report,
    items: report.items.map((item) => (item.path === measurement.path ? { ...item, ...patch } : item)),
    leftovers: report.leftovers.map((leftover) => (leftover.path === measurement.path ? { ...leftover, ...patch } : leftover))
  }
}

export function StorageSection(): React.JSX.Element {
  const now = useNow()
  const [report, setReport] = useState<StorageReport | null>(null)
  const [scanning, setScanning] = useState(true)
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const [showConfirm, setShowConfirm] = useState(false)
  const [branchCounts, setBranchCounts] = useState<Record<string, number> | null>(null)
  const [removing, setRemoving] = useState(false)
  const [removeError, setRemoveError] = useState<string | null>(null)
  const [scanError, setScanError] = useState<string | null>(null)
  const [result, setResult] = useState<string | null>(null)

  const [showEmptyConfirm, setShowEmptyConfirm] = useState(false)
  const [emptying, setEmptying] = useState(false)
  const [emptyError, setEmptyError] = useState<string | null>(null)
  const [emptyOutcomes, setEmptyOutcomes] = useState<EmptyTrashEntryReport[] | null>(null)
  const [olderDays, setOlderDays] = useState('30')
  const earlyMeasurements = useRef(new Map<number, StorageMeasurement[]>())

  const listedStates = useRef(new Map<string, StorageReport['leftovers'][number]>())

  // Keep only selections that are still listed, still safe to move to trash and in the state they were chosen in.
  const pruneSelection = useCallback((next: StorageReport) => {
    const before = listedStates.current
    listedStates.current = new Map(next.leftovers.map((l) => [l.path, l]))
    const keep = new Set(next.leftovers.filter((l) => {
      const prior = before.get(l.path)
      return l.removable && prior && prior.identity === l.identity && prior.repo === l.repo && prior.state === l.state
    }).map((l) => l.path))
    setSelected((prev) => {
      const filtered = new Set<string>()
      for (const path of prev) if (keep.has(path)) filtered.add(path)
      return filtered
    })
  }, [])

  const acceptReport = useCallback(
    (next: StorageReport) => {
      setReport(() => {
        let merged = next
        for (const measurement of earlyMeasurements.current.get(next.scanId) ?? []) merged = withMeasurement(merged, measurement)
        earlyMeasurements.current.delete(next.scanId)
        return merged
      })
      pruneSelection(next)
    },
    [pruneSelection]
  )

  const load = useCallback(() => {
    setScanning(true)
    setResult(null)
    setEmptyOutcomes(null)
    void bridge
      .invoke('storage:scan')
      .then((next) => {
        acceptReport(next)
        setScanError(null)
      })
      .catch((err) => setScanError(cleanError(err)))
      .finally(() => setScanning(false))
  }, [acceptReport])

  useEffect(() => {
    load()
    return () => void bridge.invoke('storage:close').catch(() => undefined)
  }, [load])

  useEffect(
    () =>
      bridge.on('storage:measured', (measurement) => {
        setReport((current) => {
          if (current?.scanId === measurement.scanId) return withMeasurement(current, measurement)
          const pending = earlyMeasurements.current.get(measurement.scanId) ?? []
          pending.push(measurement)
          earlyMeasurements.current.set(measurement.scanId, pending)
          if (earlyMeasurements.current.size > 8) earlyMeasurements.current.delete(earlyMeasurements.current.keys().next().value!)
          return current
        })
      }),
    []
  )

  const leftovers = report?.leftovers ?? []
  const trash = report?.trash ?? []

  const reveal = (path: string): void => {
    void bridge.invoke('storage:reveal', path).catch(() => undefined)
  }

  const toggle = (path: string, next: boolean): void => {
    setResult(null)
    setSelected((prev) => {
      const copy = new Set(prev)
      if (next) copy.add(path)
      else copy.delete(path)
      return copy
    })
  }

  const removable = leftovers.filter((l) => l.removable)
  const allSelected = removable.length > 0 && removable.every((l) => selected.has(l.path))
  const toggleAll = (): void => {
    setResult(null)
    setSelected(allSelected ? new Set() : new Set(removable.map((l) => l.path)))
  }

  const selectMergedOlder = (): void => {
    setResult(null)
    const paths = mergedOlderPaths(leftovers, Date.now(), olderDays.trim() === '' ? Number.NaN : Number(olderDays))
    setSelected((prev) => new Set([...prev, ...paths]))
  }

  const openConfirm = (): void => {
    setRemoveError(null)
    setShowConfirm(true)
  }

  const doRemove = (): void => {
    const chosen = removable.filter((l) => selected.has(l.path))
    const paths = chosen.map((l) => l.path)
    if (paths.length === 0) return
    setRemoving(true)
    setRemoveError(null)
    void bridge
      .invoke('storage:removeWorktrees', paths, Object.fromEntries(chosen.map(({ path, repo, identity, state, branch }) => [path, { repo, identity, state, branch }])))
      .then((next) => {
        acceptReport(next)
        setSelected(new Set())
        setShowConfirm(false)
        setResult(removalSummary(paths, next))
      })
      .catch((err) => setRemoveError(cleanError(err)))
      .finally(() => setRemoving(false))
  }

  const openEmptyConfirm = (): void => {
    setEmptyError(null)
    setShowEmptyConfirm(true)
    // Counted only now, never on a scan: the sentence fills in when the counting comes back,
    // and the confirmation never waits for it.
    setBranchCounts(null)
    void bridge
      .invoke('storage:countTrashBranches')
      .then((counts) => setBranchCounts(counts))
      .catch(() => setBranchCounts({}))
  }

  const doEmptyTrash = (entries: TrashSelection[]): void => {
    setEmptying(true)
    setEmptyError(null)
    void bridge
      .invoke('storage:emptyTrash', entries.map(({ entryPath, confirmation }) => ({ entryPath, confirmation })))
      .then((res) => {
        acceptReport(res.report)
        setShowEmptyConfirm(false)
        setEmptyOutcomes(res.outcomes)
      })
      .catch((err) => setEmptyError(cleanError(err)))
      .finally(() => setEmptying(false))
  }

  return (
    <div className="max-w-[620px]">
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <SectionTitle>Storage</SectionTitle>
          <p className="mt-1 text-[12.5px] leading-relaxed text-muted">What Regatta keeps on this computer.</p>
        </div>
        <Button variant="subtle" size="sm" data-testid="storage-scan" onClick={load} disabled={scanning}>
          <RefreshCw size={13} className={scanning ? 'animate-spin' : undefined} />
          {scanning ? 'Scanning' : 'Scan again'}
        </Button>
      </div>

      <div className="mt-3 space-y-1.5" data-testid="storage-items">
        {(report?.items ?? []).map((item) => (
          <div key={item.id} data-testid={`storage-item-${item.id}`} data-size-state={item.sizeState} className="flex items-center gap-3 rounded-lg border border-line bg-panel px-3 py-2">
            <span className="min-w-0 flex-1 truncate text-[12.5px]">{item.label}</span>
            <span className="shrink-0 text-[12px] tabular-nums text-muted">{storageBytesLabel(item.bytes, item.sizeState)}</span>
            <IconButton aria-label={`Show ${item.label} in Finder`} data-testid={`storage-reveal-${item.id}`} onClick={() => reveal(item.path)}>
              <FolderOpen size={13} />
            </IconButton>
          </div>
        ))}
      </div>

      {report && <p className="mt-3 text-[11.5px] text-faint">Scanned {clock(report.scannedAt)}</p>}

      <div className="mt-5">
        <h4 className="text-[13px] font-medium">Worktrees nothing uses</h4>

        {scanError !== null && !scanning && (
          <p className="mt-2 text-[12.5px] leading-relaxed text-st-failed" data-testid="storage-scan-error">
            Could not look for leftover worktrees: {scanError}
          </p>
        )}

        {scanError === null && report !== null && leftovers.length === 0 && !scanning && (
          <p className="mt-2 text-[12.5px] leading-relaxed text-muted" data-testid="storage-empty">
            No leftover worktrees.
          </p>
        )}

        {leftovers.length > 0 && (
          <>
            <div className="mt-2 space-y-1.5" data-testid="storage-leftovers">
              {leftovers.map((leftover, index) => (
                <LeftoverRow
                  key={leftover.path}
                  leftover={leftover}
                  index={index}
                  now={now}
                  checked={selected.has(leftover.path)}
                  disabled={removing}
                  onToggle={(next) => toggle(leftover.path, next)}
                  onReveal={() => reveal(leftover.path)}
                />
              ))}
            </div>

            <div className="mt-2.5 flex items-center gap-1.5">
              <Button variant="ghost" size="sm" data-testid="storage-select-all" onClick={toggleAll} disabled={removable.length === 0 || removing}>
                {allSelected ? 'Clear' : 'Select all'}
              </Button>
              <Button variant="ghost" size="sm" data-testid="storage-select-old" onClick={selectMergedOlder} disabled={leftovers.length === 0 || removing}>
                Select unchanged for
              </Button>
              <input
                type="number"
                min="0"
                inputMode="numeric"
                aria-label="Days since the last file change"
                data-testid="storage-age-days"
                value={olderDays}
                onChange={(event) => setOlderDays(event.target.value)}
                className="h-7 w-14 rounded-md border border-line bg-panel px-1.5 text-[12px] text-fg outline-none focus:border-accent/60"
              />
              <span className="text-[11.5px] text-faint">days</span>
              <Button
                variant="subtle"
                size="sm"
                data-testid="storage-remove"
                onClick={openConfirm}
                disabled={selected.size === 0 || removing}
              >
                Move to trash
              </Button>
            </div>

            <p className="mt-2 text-[11.5px] leading-relaxed text-faint" data-testid="storage-hint">
              Select unchanged picks only worktrees with no work that is only here, by the dates of the files in them. Selected worktrees move into Regatta&apos;s trash with their files and commits kept. When you empty the trash, Regatta checks which branches it can delete.
            </p>

            {showConfirm && (
              <RemoveConfirm
                count={selected.size}
                space={upToTotalLabel(leftovers.filter((leftover) => selected.has(leftover.path)))}
                busy={removing}
                error={removeError}
                onConfirm={doRemove}
                onCancel={() => setShowConfirm(false)}
              />
            )}
          </>
        )}

        {result && (
          <p className="mt-1.5 text-[12px] text-muted" data-testid="storage-result">
            {result}
          </p>
        )}
      </div>

      <TrashBlock
        trash={trash}
        now={now}
        scanning={scanning}
        emptying={emptying}
        branchCounts={branchCounts}
        showConfirm={showEmptyConfirm}
        emptyError={emptyError}
        outcomes={emptyOutcomes}
        onOpenConfirm={openEmptyConfirm}
        onCancelConfirm={() => setShowEmptyConfirm(false)}
        onConfirmEmpty={doEmptyTrash}
        onReveal={reveal}
      />
    </div>
  )
}
