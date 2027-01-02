// First screens of the agents, for the tests of the input box and of the handover. input-box.ts names the sources.
// Codex and Gemini are the rows of snapshots in their repositories, the others are put together from the code or,
// for Claude Code, from the screens in its public issues.

import type { AgentKind } from '../../shared/types'

const bar = (mark: string, width = 80): string => mark.repeat(width)

/** Issue 26781. */
export const CLAUDE = `╭─── Claude Code v2.1.47 ──────────────────────────────────────────────────────╮
│                              Welcome back!                                   │
╰──────────────────────────────────────────────────────────────────────────────╯

${bar('─')}
❯\u00a0Try "refactor <filepath>"
${bar('─')}
  ? for shortcuts`

export const CODEX = `  >_ OpenAI Codex (v0.180.0)
     GPT-5.6-Sol default
     /tmp/project


› Ask Codex to do anything

  GPT-5.6-Sol default · /tmp/project
  ? for shortcuts`

export const GEMINI = ` Gemini CLI v0.74.1

Tips for getting started:
1. Create GEMINI.md files to customize your interactions
2. /help for more information
3. Ask coding questions, edit code or run commands
4. Be specific for the best results

                                                                 ? for shortcuts
${bar('▄')}
 >   Type your message or @path/to/file
${bar('▀')}
 workspace (/directory)                    sandbox       /model        context
 ~/project                                 no sandbox    gemini-pro        14%`

export const QWEN = `  Tips: Use /compress when the conversation gets long.

  ${bar('─', 76)}
  >   Type your message or @path/to/file
  ${bar('─', 76)}
  ? for shortcuts                                            0.1% context used`

export const OPENCODE = `  ┃
  ┃  Ask anything… "Fix broken tests"
  ┃
  ┃  Build · Claude Sonnet 5.6 Anthropic
  ╹${bar('▀', 74)}
  ~/project:main`

export const COPILOT = `Please use /login to sign in to use Copilot
/tmp/project Run on: This computer ctrl+e change environment
${bar('─')}
❯
${bar('─')}
← open sidebar · Interactive · Manual Approval · / commands · ? help · tab next tab`

// The same signed-out screen in a wide pane, as captured inside the built app. Its path is shortened;
// the frame rows and status row are the real shape.
export const COPILOT_WIDE = `Please use /login to sign in to use Copilot
/tmp/project Run on: This computer ctrl+e change environment
╻${bar('▄', 145)}
┃
╹${bar('▀', 145)}
← open sidebar · Interactive · Manual Approval · / commands · ? help · tab next tab`

const copilotFrame = (rows: string[]): string =>
  [`╭${bar('─', 78)}╮`, ...rows.map((r) => `│ ${r.padEnd(77)}│`), `╰${bar('─', 78)}╯`].join('\n')

/** Copilot CLI 1.0.129's folder trust question, shortened to 80 columns after the real capture. It draws the input box below it. */
export const COPILOT_TRUST = copilotFrame([
  'Confirm folder trust',
  '',
  'Do you trust the files in this folder?',
  '',
  '❯ 1. Yes',
  '  2. Yes, and remember this folder for future sessions',
  '  3. No (Esc)',
  '',
  '↑/↓ to navigate · enter to select · esc to cancel'
])

export const AIDER = `Aider v0.86.2
Main model: gpt-5 with diff edit format
Git repo: .git with 12 files
Repo-map: using 4096 tokens, auto refresh
${bar('─')}
> `

export const TEST_AGENT = `Test Agent 1.0  (no AI, for trying Regatta)
Type a task. Try ask for a question, quit to exit.

> `

export const READY: Array<[AgentKind, string]> = [
  ['claude', CLAUDE],
  ['codex', CODEX],
  ['gemini', GEMINI],
  ['qwen', QWEN],
  ['copilot', COPILOT],
  ['aider', AIDER],
  ['fake', TEST_AGENT]
]

const box = (corners: string, side: string, rows: string[]): string =>
  [`${corners[0]}${bar('─', 78)}${corners[1]}`, ...rows.map((r) => `${side} ${r.padEnd(77)}${side}`), `${corners[2]}${bar('─', 78)}${corners[3]}`].join('\n')

/** auth/AuthDialog.tsx, the first page of ProviderMenu. */
export const QWEN_SIGN_IN = box('┌┐└┘', '│', [
  '',
  'Connect a Provider',
  '',
  '› Qwen Account with Subscription New',
  '  Unlock Qwen Code + Agent with Plus/Pro Plan at chat.qwen.ai',
  '',
  '  QwenCloud',
  '  Official recommended setup: Token Plan or Standard API Key',
  '',
  '  Alibaba ModelStudio',
  '  Official recommended setup: Coding Plan, Token Plan, or Standard API Key',
  '',
  '  Third-party Providers',
  '  Choose a built-in provider and connect with an API key',
  '',
  '  Custom Provider',
  '  Manually connect a local server, proxy, or unsupported provider',
  '',
  bar('─', 76),
  '',
  'Terms of Services and Privacy Notice:',
  'https://qwenlm.github.io/qwen-code-docs/en/users/support/tos-privacy/',
  ''
])

/** auth/AuthDialog.tsx, the first question of a sign-in. */
export const GEMINI_SIGN_IN = box('╭╮╰╯', '│', [
  '',
  '? Get started',
  '',
  '  How would you like to authenticate for this project?',
  '',
  '  ● 1. Sign in with Google',
  '    2. Use Gemini API Key',
  '    3. Vertex AI',
  '',
  '  (Use Enter to select)',
  ''
])

/** auth/ApiAuthDialog.tsx, what comes after "Use Gemini API Key". */
export const GEMINI_API_KEY = box('╭╮╰╯', '│', [
  '',
  'Enter Gemini API Key',
  '',
  'Please enter your Gemini API key. It will be securely stored in your',
  'system keychain.',
  'You can get an API key from https://aistudio.google.com/app/apikey',
  '',
  `╭${bar('─', 74)}╮`,
  `│ ${'Paste your API key here'.padEnd(73)}│`,
  `╰${bar('─', 74)}╯`,
  '',
  '(Press Enter to submit, Esc to cancel, Ctrl+C to clear stored key)',
  ''
])

/** A first menu nobody wrote a rule for. */
export const UNKNOWN_MENU = `  Pick a workspace profile

  ❯ 1. Work
    2. Private`
