import { describe, expect, it } from 'vitest'
import type { AgentKind } from '../../shared/types'
import { inputBoxOpen, knowsInputBox } from './input-box'
import { CLAUDE, CODEX, COPILOT, COPILOT_WIDE, GEMINI, OPENCODE, QWEN, AIDER, TEST_AGENT, READY } from './input-box.screens'

const opens = (agent: AgentKind, screen: string): boolean => inputBoxOpen(agent, screen.split('\n'))

describe('the input box of a fresh agent', () => {
  it.each(READY)('%s: open at a normal start', (agent, screen) => {
    expect(opens(agent, screen)).toBe(true)
  })

  it('copilot: open in its wide block frame', () => {
    expect(opens('copilot', COPILOT_WIDE)).toBe(true)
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
    ['copilot', COPILOT_WIDE.replace('\n┃\n', '\n┃ fix the tests\n')],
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

  const hardWrap = (text: string, width: number): string[] => {
    const rows: string[] = []
    for (let at = 0; at < text.length; at += width) rows.push(text.slice(at, at + width))
    return rows
  }
  const copilotTrust = (width: number): string => {
    const inner = width - 4
    const rows = [
      'Do you trust the files in this folder?',
      '❯ 1. Yes',
      '2. Yes, and remember this folder for future sessions',
      '3. No (Esc)',
      '↑/↓ to navigate · enter to select · esc to cancel'
    ].flatMap((row) => hardWrap(row, inner))
    return rows.map((row) => `│ ${row.padEnd(inner)} │`).join('\n')
  }
  const copilotInput = (width: number): string => [
    'Please use /login to sign in to use Copilot',
    '─'.repeat(width),
    '❯',
    '─'.repeat(width),
    '← open sidebar · Interactive · Manual Approval · / commands · ? help · tab next tab'
  ].join('\n')
  const copilotWideInput = (width: number): string => [
    'Please use /login to sign in to use Copilot',
    `╻${'▄'.repeat(width - 1)}`,
    '┃',
    `╹${'▀'.repeat(width - 1)}`,
    '← open sidebar · Interactive · Manual Approval · / commands · ? help · tab next tab'
  ].join('\n')

  it.each([40, 60, 80, 120])('copilot: not open under its trust question at %i columns', (width) => {
    expect(opens('copilot', `${copilotTrust(width)}\n${copilotInput(width)}`)).toBe(false)
    expect(opens('copilot', `${copilotTrust(width)}\n${copilotWideInput(width)}`)).toBe(false)
  })

  it('copilot: not open when the two frame shapes are mixed', () => {
    expect(opens('copilot', COPILOT_WIDE.replace('┃', '❯'))).toBe(false)
    expect(opens('copilot', COPILOT.replace('❯', '┃'))).toBe(false)
  })

  it('copilot: not open when the key hint wraps inside a word', () => {
    const trust = copilotTrust(16)
    expect(trust.split('\n').some((row) => row.includes('navigate'))).toBe(false)
    expect(opens('copilot', `${trust}\n${copilotInput(16)}`)).toBe(false)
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
