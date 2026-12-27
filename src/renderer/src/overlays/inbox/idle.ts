// Which panes "Close idle" removes: the ones ready for a prompt (idle) or already done.
// Waiting, working, quiet and failed panes stay, and one with a prompt that is not sent. Pure so it can be unit tested.

import type { SessionInfo } from '@shared/types'

export function idleOrDone(sessions: SessionInfo[]): SessionInfo[] {
  return sessions.filter((s) => s.status.state === 'done' || (s.status.state === 'idle' && !s.draft))
}
