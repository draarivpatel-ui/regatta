import { describe, expect, it } from 'vitest'
import type { AgentKind } from '../../shared/types'
import { inputBoxOpen, knowsInputBox } from './input-box'
import { CLAUDE, CODEX, COPILOT, GEMINI, OPENCODE, QWEN, AIDER, TEST_AGENT, READY } from './input-box.screens'

const opens = (agent: AgentKind, screen: string): boolean => inputBoxOpen(agent, screen.split('\n'))

describe('the input box of a fresh agent', () => {
  it.each(READY)('%s: open at a normal start', (agent, screen) => {
    expect(opens(agent, screen)).toBe(true)
  })

  it.each([
    ['claude', CLAUDE.replace('Try "refactor <filepath>"', '')],
    ['gemini', GEMINI.replaceAll(/[▄▀](?=[▄▀]{9})/gu, '─')],
    ['qwen', QWEN.replace('Type your message or @path/to/file', 'Type your request, or /usage')]
  ] as Array<[AgentKind, string]>)('%s: open in its other form', (agent, screen) => {
    expect(opens(agent, screen)).toBe(true)
  })

  it.each([
    ['claude', CLAUDE.replace('Try "refactor <filepath>"', 'fix the tests')],
    ['codex', CODEX.replace('Ask Codex to do anything', 'fix the tests')],
    ['gemini', GEMINI.replace('  Type your message or @path/to/file', 'fix the tests')],
    ['qwen', QWEN.replace('  Type your message or @path/to/file', 'fix the tests')],
    ['copilot', COPILOT.replace('\n❯\n', '\n❯ fix the tests\n')],
    ['aider', `${AIDER}fix the tests`],
    ['fake', `${TEST_AGENT}fix the tests`]
  ] as Array<[AgentKind, string]>)('%s: not open with something typed into it', (agent, screen) => {
    expect(opens(agent, screen)).toBe(false)
  })

  it.each([
    ['codex', 'while it still starts', CODEX.replaceAll(/^.*GPT.*\n/gmu, '')],
    ['claude', 'in a menu', '  Do you trust the files in this folder?\n\n❯ 1. Yes, I trust this folder\n  2. No, exit\n\n  Enter to confirm · Esc to cancel'],
    ['aider', 'in a question', `${'─'.repeat(80)}\nAdd .aider* to .gitignore (recommended)? (Y)es/(N)o [Yes]: `]
  ] as Array<[AgentKind, string, string]>)('%s: not open %s', (agent, _name, screen) => {
    expect(opens(agent, screen)).toBe(false)
  })

  it.each([
    ['codex', CODEX.replace('to do anything', 'to do\n  anything')],
    ['gemini', GEMINI.replace('or @path', 'or\n     @path')],
    ['qwen', QWEN.replace('or @path', 'or\n    @path')]
  ] as Array<[AgentKind, string]>)('%s: not open when a narrow pane breaks its row', (agent, screen) => {
    expect(opens(agent, screen)).toBe(false)
  })

  it.each(['grok', 'cursor', 'amp', 'opencode', 'shell'] as AgentKind[])('%s: never open, its box proves nothing', (agent) => {
    expect(knowsInputBox(agent)).toBe(false)
    for (const screen of [OPENCODE, ...READY.map(([, ready]) => ready)]) expect(opens(agent, screen)).toBe(false)
  })
})
