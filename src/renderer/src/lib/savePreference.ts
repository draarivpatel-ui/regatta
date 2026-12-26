import type { Prefs } from '@shared/types'
import { useSessions } from '../store/sessions'
import { bridge } from './bridge'
import { cleanError } from './format'

/** Use the app alert for saves outside Settings, even after the sheet has closed. */
export function savePreference(patch: Partial<Prefs>, failure: string): void {
  void bridge.invoke('prefs:set', patch).catch((err) => {
    useSessions.setState({ error: `${failure} ${cleanError(err)}` })
  })
}
