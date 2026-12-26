import type { Prefs } from '@shared/types'
import { useSessions } from '../store/sessions'
import { bridge } from './bridge'

/** Use the app alert for saves outside Settings, even after the sheet has closed. */
export function savePreference(patch: Partial<Prefs>, failure: string): void {
  void bridge.invoke('prefs:set', patch).catch((err) => {
    const message = err instanceof Error ? err.message : String(err)
    useSessions.setState({ error: `${failure} ${message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')}` })
  })
}
