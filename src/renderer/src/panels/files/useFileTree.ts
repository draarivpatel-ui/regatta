// Tree state for the Files panel: lazy folder loading, what is open, and the filter.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { FileEntry } from '@shared/types'
import { bridge } from '../../lib/bridge'

/** How many folders the filter walks into before it stops looking. */
const MAX_FILTER_DIRS = 500

/** The first folder in the tree. */
export const ROOT = ''

/** Electron wraps errors from main; the message the panel shows is the part after the wrapper. */
export function errorMessage(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err)
  return text.replace(/^Error invoking remote method '[^']*':\s*(Error:\s*)?/, '').trim()
}

export interface FileTree {
  /** Folder path to its entries, "" for the root. */
  entries: Record<string, FileEntry[]>
  open: Record<string, true>
  loading: Record<string, true>
  filter: string
  /** True when the filter walk hit its limit, so the view is not the whole project. */
  limited: boolean
  error: string | null
  setFilter: (text: string) => void
  isOpen: (path: string) => boolean
  /** Opens a folder, loading it the first time; closes it when it is already open. */
  toggle: (entry: FileEntry) => void
}

export function useFileTree(): FileTree {
  const [entries, setEntries] = useState<Record<string, FileEntry[]>>({})
  const [open, setOpen] = useState<Record<string, true>>({})
  const [filter, setFilter] = useState('')
  const [limited, setLimited] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const cache = useRef(new Map<string, FileEntry[]>())
  /** The open folders for the walk, which must not start again on every click. */
  const opened = useRef(open)

  /** Reads one folder. Returns null when main refused it, so callers can stay quiet. */
  const fetchDir = useCallback(async (dir: string): Promise<FileEntry[] | null> => {
    const folders = cache.current
    const hit = folders.get(dir)
    if (hit) return hit
    setError(null)
    try {
      const list = await bridge.invoke('files:list', dir)
      if (folders !== cache.current) return null
      folders.set(dir, list)
      return list
    } catch (err) {
      if (folders !== cache.current) return null
      folders.set(dir, [])
      setError(errorMessage(err))
      return null
    }
  }, [])

  const publish = useCallback((batch: Record<string, FileEntry[]>) => {
    setEntries((prev) => ({ ...prev, ...batch }))
  }, [])

  // Browse open folders only, except when the filter needs matches under closed folders.
  const walk = useCallback(() => {
    const filtering = Boolean(filter.trim())
    const folders = cache.current
    let cancelled = false
    setLimited(false)
    let visited = 0
    let pending: Record<string, FileEntry[]> = {}
    const flush = (): void => {
      if (cancelled || folders !== cache.current || Object.keys(pending).length === 0) return
      const batch = pending
      pending = {}
      publish(batch)
    }
    const visit = async (dir: string): Promise<void> => {
      if (cancelled || folders !== cache.current) return
      // An open folder is always read again, or it would keep showing its old files.
      if (filtering && visited >= MAX_FILTER_DIRS && !opened.current[dir]) {
        setLimited(true)
        return
      }
      visited += 1
      const list = await fetchDir(dir)
      if (cancelled || folders !== cache.current) return
      if (!list) {
        if (dir !== ROOT) publish({ [dir]: [] })
        return
      }
      // fetchDir caches before returning, even when the tree has never shown this folder.
      pending[dir] = list
      if (visited % 64 === 0) flush()
      for (const entry of list) if (entry.kind === 'dir' && (filtering || opened.current[entry.path])) await visit(entry.path)
    }
    void visit(ROOT).then(flush)
    return () => {
      cancelled = true
    }
  }, [filter, fetchDir, publish])

  useEffect(() => {
    let cancel = walk()
    let timer: ReturnType<typeof setTimeout> | undefined
    const off = bridge.on('session:status', ({ status }) => {
      if (status.state === 'working' || status.state === 'starting' || timer) return
      timer = setTimeout(() => {
        timer = undefined
        cancel()
        cache.current = new Map()
        cancel = walk()
      }, 300)
    })
    return () => {
      off()
      clearTimeout(timer)
      if (timer) cache.current = new Map()
      cancel()
    }
  }, [walk])

  /** Loads a folder that was just opened, and the open folders inside it. */
  const load = useCallback(async (dir: string): Promise<void> => {
    const folders = cache.current
    const list = await fetchDir(dir)
    // A refresh started in the meantime and reads every open folder itself.
    if (folders !== cache.current) return
    publish({ [dir]: list ?? [] })
    for (const entry of list ?? []) if (entry.kind === 'dir' && opened.current[entry.path]) await load(entry.path)
  }, [fetchDir, publish])

  const toggle = useCallback(
    (entry: FileEntry) => {
      if (entry.kind !== 'dir') return
      const next = { ...opened.current }
      if (next[entry.path]) delete next[entry.path]
      else next[entry.path] = true
      opened.current = next
      setOpen(next)
      if (next[entry.path]) void load(entry.path)
    },
    [load]
  )

  const loading = useMemo(() => {
    const paths: Record<string, true> = {}
    for (const path of Object.keys(open)) if (!entries[path]) paths[path] = true
    return paths
  }, [open, entries])

  return useMemo(
    () => ({
      entries,
      open,
      loading,
      filter,
      limited,
      error,
      setFilter,
      isOpen: (path: string) => Boolean(open[path]),
      toggle
    }),
    [entries, open, loading, filter, limited, error, toggle]
  )
}