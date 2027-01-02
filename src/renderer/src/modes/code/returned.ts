// What a pane from before a restart says, and what its button does.

import { agentDefinition } from '@shared/agents'
import type { ReturnedPane, SessionInfo } from '@shared/types'
import { stepTime } from '../../overlays/checkpoints/state'

export interface ReturnedText {
  line: string
  /** Null when there is nothing to press. */
  button: string | null
  /** The button only looks again. It starts nothing. */
  looks: boolean
}

/** The project of every pane, those from before the restart too, to tell projects of one name apart. */
export function openPaths(s: { sessions: Record<string, SessionInfo>; returned: Record<string, ReturnedPane> }): string[] {
  return [...Object.values(s.sessions), ...Object.values(s.returned)].map((pane) => pane.project ?? pane.cwd)
}

/** The folder of every pane, those from before the restart too, to tell same named copies apart. */
export function openCwds(s: { sessions: Record<string, SessionInfo>; returned: Record<string, ReturnedPane> }): string[] {
  return [...Object.values(s.sessions), ...Object.values(s.returned)].map((pane) => pane.cwd)
}

/** What the Fleet says above panes from last time. An agent that has ended, for example because its chat is gone, does not run any more. */
export function runningText(sessions: SessionInfo[]): string {
  const count = sessions.filter((s) => s.status.state !== 'done' && s.status.state !== 'failed').length
  return count === 1 ? '1 agent running' : `${count || 'No'} agents running`
}

function lastUsed(ms: number | null, now: number): string {
  if (ms === null) return ''
  const today = new Date(ms).toDateString() === new Date(now).toDateString()
  return `Last used ${today ? 'today, ' : ''}${stepTime(ms, now).replace(/^Yesterday/, 'yesterday')}.`
}

export function returnedText(pane: ReturnedPane, now: number): ReturnedText {
  const { name } = agentDefinition(pane.agent)
  const start = pane.agent === 'shell' ? 'Open a new terminal' : `Start ${name}`
  const say = (line: string, button: string | null, looks = false): ReturnedText => ({
    line: [line, pane.error ? `The last try failed. ${pane.error}` : ''].filter(Boolean).join(' '),
    button,
    looks
  })
  const warning = 'A saved goal or timed task may start again and count toward your usage limit.'
  switch (pane.kind) {
    case 'chat':
      return say(`${lastUsed(pane.lastUsed, now)} ${warning}`.trim(), 'Continue chat')
    case 'unsure':
      return say(`You may have opened another chat in this pane, so Regatta cannot tell which one was last. ${warning}`, `Choose the chat in ${name}`)
    case 'unnamed':
      return say(`Regatta does not know which chat was last in this pane. ${warning}`, `Choose the chat in ${name}`)
    case 'new':
      return say('Regatta cannot reopen this chat. This starts a new one.', start)
    case 'unused':
      return say('This starts a new chat.', start)
    case 'open':
      return say('This chat is open in another pane.', 'Start a new chat')
    case 'other-project':
      return say('This folder belongs to another project, or the saved project cannot be read. This starts a new chat.', start)
    case 'terminal':
      return say(lastUsed(pane.lastUsed, now), start)
    case 'sign-in':
      return say('The sign-in for this chat was removed. A new chat uses your default sign-in.', 'Start a new chat')
    case 'setup': {
      const line = 'Setup did not finish. Starting now skips it.'
      return say(pane.signInMissing ? `${line} The saved sign-in was removed, so it uses your default sign-in.` : line, start)
    }
    case 'no-folder':
      return say('Regatta cannot find this folder. It may be moved or deleted, or its disk is unplugged.', 'Look again', true)
    case 'no-project':
      return say('This folder is no longer connected to its project. The project may be on a disk that is not connected. If you moved the project, move it back or run git worktree repair in the project, then look again.', 'Look again', true)
    case 'unlooked':
      return say('Regatta could not look at this folder yet. Its disk may be slow or not connected.', 'Look again', true)
    case 'not-installed':
      return say(`${name} is not installed.`, 'Look again', true)
    case 'no-agent':
      // An agent that is added again is another one, so looking again could never find it.
      return say('This agent was removed from Settings.', null)
  }
}
