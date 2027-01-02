import { describe, expect, it } from 'vitest'
import type { ReturnedKind, ReturnedPane, SessionInfo } from '@shared/types'
import { returnedText, runningText } from './returned'

const now = new Date(2026, 11, 31, 9, 0).getTime()
const at = (day: number, hour: number): number => new Date(2026, 11, day, hour, 40).getTime()
const text = (kind: ReturnedKind, patch: Partial<ReturnedPane> = {}) => returnedText({ id: 'a', agent: 'claude', cwd: '/work/shop', lastUsed: at(30, 18), kind, error: null, ...patch }, now)
const clock = (ms: number): string => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })

describe('what a pane from before a restart says', () => {
  it('warns before the press that a chat can go on by itself', () => {
    const more = 'A saved goal or timed task may start again and count toward your usage limit.'
    expect(text('chat')).toEqual({ line: `Last used yesterday, ${clock(at(30, 18))}. ${more}`, button: 'Continue chat', looks: false })
    expect(text('chat', { lastUsed: at(31, 8) }).line).toBe(`Last used today, ${clock(at(31, 8))}. ${more}`)
    expect(text('chat', { lastUsed: at(20, 8) }).line).toMatch(/^Last used (?!today|yesterday).*20/)
    expect(text('chat', { lastUsed: null }).line).toBe(more)
  })

  it('has a button that says what it does', () => {
    expect(text('new', { agent: 'gemini' })).toEqual({ line: 'Regatta cannot reopen this chat. This starts a new one.', button: 'Start Gemini CLI', looks: false })
    expect(text('unused')).toEqual({ line: 'This starts a new chat.', button: 'Start Claude Code', looks: false })
    const warning = 'A saved goal or timed task may start again and count toward your usage limit.'
    expect(text('unsure', { agent: 'codex' })).toEqual({ line: `You may have opened another chat in this pane, so Regatta cannot tell which one was last. ${warning}`, button: 'Choose the chat in Codex', looks: false })
    expect(text('unnamed', { agent: 'codex' })).toEqual({ line: `Regatta does not know which chat was last in this pane. ${warning}`, button: 'Choose the chat in Codex', looks: false })
    expect(text('unlooked')).toEqual({ line: 'Regatta could not look at this folder yet. Its disk may be slow or not connected.', button: 'Look again', looks: true })
    expect(text('open')).toMatchObject({ line: 'This chat is open in another pane.', button: 'Start a new chat' })
    expect(text('other-project')).toEqual({ line: 'This folder belongs to another project, or the saved project cannot be read. This starts a new chat.', button: 'Start Claude Code', looks: false })
    expect(text('sign-in')).toMatchObject({ line: 'The sign-in for this chat was removed. A new chat uses your default sign-in.', button: 'Start a new chat' })
    expect(text('terminal', { agent: 'shell' })).toEqual({ line: `Last used yesterday, ${clock(at(30, 18))}.`, button: 'Open a new terminal', looks: false })
    expect(text('setup')).toMatchObject({ line: 'Setup did not finish. Starting now skips it.', button: 'Start Claude Code' })
    expect(text('no-folder')).toEqual({ line: 'Regatta cannot find this folder. It may be moved or deleted, or its disk is unplugged.', button: 'Look again', looks: true })
    expect(text('no-project')).toEqual({ line: 'This folder is no longer connected to its project. The project may be on a disk that is not connected. If you moved the project, move it back or run git worktree repair in the project, then look again.', button: 'Look again', looks: true })
    expect(text('not-installed', { agent: 'codex' })).toEqual({ line: 'Codex is not installed.', button: 'Look again', looks: true })
    expect(text('no-agent', { agent: 'custom:gone' })).toEqual({ line: 'This agent was removed from Settings.', button: null, looks: false })
  })

  it('says why a start failed, and can be pressed again', () => {
    const retry = text('chat', { error: 'no terminal left' })
    expect(retry.button).toBe('Continue chat')
    expect(retry.line).toContain('timed task')
    expect(retry.line).toContain('no terminal left')
  })
})

const agents = (...states: string[]): SessionInfo[] => states.map((state) => ({ status: { state } }) as SessionInfo)

it('counts only the agents that run above the panes from last time', () => {
  expect(runningText([])).toBe('No agents running')
  expect(runningText(agents('done'))).toBe('No agents running')
  expect(runningText(agents('failed', 'idle'))).toBe('1 agent running')
  expect(runningText(agents('starting', 'working', 'waiting', 'quiet', 'done'))).toBe('4 agents running')
})
