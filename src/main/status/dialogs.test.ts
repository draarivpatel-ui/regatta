import { describe, expect, it } from 'vitest'
import { Terminal as HeadlessTerminal } from '@xterm/headless'
import type { AgentKind, SignalSource } from '../../shared/types'
import { readRows } from './rows'
import { StatusTracker } from './tracker'

// The screens of Codex and Gemini are the rendered snapshots in their own repositories, with other commands
// in some. Those of Qwen Code, OpenCode and Aider are put together from their sources (see dialogs.ts),
// but for the one that OpenCode captured itself.

const CODEX_COMMAND = `  Would you like to run the following command?

  Reason: need filesystem access

  $ cat /tmp/readme.txt


› 1. Yes, proceed (y)
  2. No, and tell Codex what to do differently (esc)

  Press enter to confirm or esc to cancel`

const CODEX_OTHER_THREAD = `  Would you like to run the following command?

  Thread: Robie [explorer]

  $ echo hi


› 1. Yes, proceed (y)
  2. No, and tell Codex what to do differently (esc)

  Press enter to confirm or esc to cancel or o to open thread`

const CODEX_FORM = `  Question 1/2 (2 unanswered)
  Choose an option.

  › 1. Option 1  First choice.
    2. Option 2  Second choice.
    3. Option 3  Third choice.

  tab to add notes | enter to submit answer | ←/→ to navigate questions | esc to interrupt`

const CODEX_FORM_NARROW = `  Question 1/2 (2 unanswered)
  Choose an option.

    1. Option 1  First choice.
  › 2. Option 2  Second choice.
    3. Option 3  Third choice.

  tab to add notes | enter to submit answer
  ←/→ to navigate questions | esc to interrupt`

const CODEX_FORM_NOTES = `  Question 1/1 (1 unanswered)
  Choose an option.

  › 1. Option 1  First choice.
    2. Option 2  Second choice.

  › Add notes

  tab or esc to clear notes | enter to submit answer`

const CODEX_FORM_TEXT = `  Question 2/2 (2 unanswered)
  Share details.

  › Type your answer (optional)

  enter to submit all | ⌃p / ⌃n change question | esc to interrupt`

const CODEX_MCP_APPROVAL = `  Field 1/1
  Allow this request?

  › 1. Allow                   Run the tool and continue
    2. Allow for this session  Run the tool and remember this choice for this session
    3. Always allow            Run the tool and remember this choice for future tool calls
    4. Cancel                  Cancel this tool call

  enter to submit | esc to cancel`

const CODEX_MCP_BOOLEAN = `  Field 1/1 (1 required unanswered)
  Server: server-1 (environment env-b)

  Allow this request?
  Confirm
  Approve the pending action.

  › 1. True
    2. False

  enter to submit | f6 to decline | esc to cancel`

const CODEX_MCP_TEXT = `  Field 1/1 (1 required unanswered)
  Server: server-1

  Enter a name

  › Type your answer

  ⌃x enter to submit | f6 to decline | esc to cancel`

const CODEX_FORM_UNANSWERED = `  Submit with unanswered questions?
  2 unanswered questions

  › 1. Proceed  Submit with 2 unanswered questions
    2. Go back  Return to the first unanswered question

  Press enter to confirm or esc to go back`

const CODEX_MODEL_MENU = `  Codex just got an upgrade. Introducing gpt-next-codex.

  gpt-next-codex is recommended for better performance and reliability.

  You can continue using gpt-current-codex if you prefer.

› 1. Try new model
  2. Use existing model

  enter/esc confirm · ⌃c quit`

const GEMINI_EDIT = `╭──────────────────────────────────────────────────────────────────────────────╮
│  No changes detected.                                                        │
╰──────────────────────────────────────────────────────────────────────────────╯
Apply this change?

● 1. Allow once
  2. Allow for this session
  3. Allow for this file in all future sessions ~/.gemini/policies/auto-saved.toml
  4. Modify with external editor
  5. No, suggest changes (esc)`

const GEMINI_SHELL = `Allow execution of [Shell]?

● 1. Allow once
  2. Allow for this session
  3. No, suggest changes (esc)`

// ToolConfirmationQueue.tsx draws its frame around the same rows, with a scroll bar beside it when the edit is long.
const GEMINI_FRAMED = `│ Apply this change?                                                │█
│                                                                   │█
│   1. Allow once                                                   │█
│ ● 2. Allow for this session                                       │█
│   3. Allow for this file in all future sessions ~/.gemini/polici… │█
│   4. Modify with external editor                                  │█
│   5. No, suggest changes (esc)                                    │█
╰───────────────────────────────────────────────────────────────────╯█`

// The end of the scroll bar can be half a cell, also below the frame.
const GEMINI_SCROLLED = `${GEMINI_FRAMED.replace(/█$/u, '▄')}\n${' '.repeat(69)}▀`

const GEMINI_MCP = `Allow execution of MCP tool "grep" from server "docs"?

● 1. Allow once
  2. Allow tool for this session
  3. Allow all server tools for this session
  4. No, suggest changes (esc)`

const QWEN_EDIT = `Apply this change?

› 1. Yes, allow once
  2. Yes, allow always
  3. Modify with external editor
  4. No, suggest changes (esc)`

const QWEN_LINE = `${QWEN_EDIT}

  ⠏ Waiting for user confirmation...`

const QWEN_LINE_CUT = '  1. Yes, allow once\n  ⠏ Waiting for user confirma…'

// A screen that OpenCode 2.6.7 captured of itself (packages/cli-rs/parity/fixtures/E.13b/child-permission/prompted.json).
// Grok 2.0.31, as it stood in a pane of 100 and of 44 columns.
const GROK_EDIT = `    ◆ Create a.txt +1
      1  hi
  ◆ Running Write \`/src/app/a.txt\` 7.6s                                             8.0s ⇣1.26k [stop]
 ┃
 ┃  ›  Allow Edit to /src/app/a.txt?
 ┃
 ┃  2 (○) Yes, allow edits in app/ and memory for this session
 ┃  3 (●) Yes
 ┃  4 (○) No, reject (type to add feedback)
 ┃    (○) Yes, and don't ask again for anything (always-approve mode)
 ┃
 2/4:select  │  Tab:next option  │  Ctrl+c:cancel  │  Esc:scrollback                    [unified]`

const GROK_EDIT_NARROW = `  ◆ Running Write \`…   3.0s ⇣1.26k [stop]
 ┃
 ┃  ›  Allow Edit to /src/…/a.txt?
 ┃
 ┃  2 (○) Yes, allow edits in app/ and
 ┃        memory for this session
 ┃  3 (●) Yes
 ┃  4 (○) No, reject (type to add feedb
 ┃    (○) Yes, and don't ask again for
 ┃        anything (always-approve
 ┃        mode)
 2/4:select  │  Tab:next option [unified]`

const GROK_QUESTION = `  ◆ Waiting for answers: Which color do you like?…                             0.1s ⇣1.26k [stop]
 ┃
 ┃  Which color do you like?
 ┃
 ┃
 ┃  1 (○) Red
 ┃  2 (○) Blue
 ┃  z (○) Type your answer here
 ┃
 ┃  ↑/↓ navigate · y copy                                                        Enter:submit
 ┃
 Tab:next answer  │  Esc:scrollback  │  Shift+x:dismiss                                 [unified]`

const GROK_QUESTION_TYPED = GROK_QUESTION.replace('z (○) Type your answer here', 'z (●) ❯ green please').replace(
  /Tab:next.*/,
  'Enter:submit  │  Esc:back                                                              [unified]'
)

const GROK_INPUT = ` ╭──────────────────────────────────────────────────────────────────────────────────────────────╮
 │ ❯                                                                                            │
 ╰─────────────────────────────────────────────────────────────────────────────────────── Test ─╯
 Shift+Tab:mode  │  Ctrl+x:shortcuts                                                    [unified]`

const OPENCODE_CAPTURED = `     Build · provider/model · 1.0s

  ┃
  ┃  △ Permission required
  ┃
  ┃  - rg parser
  ┃
  ┃
  ┃   Allow once   Reject                            ctrl+f fullscreen  ⇆ select  enter confirm
  ┃
`

/** The line OpenCode draws beside its questions, also beside the empty row at their end. */
const beside = (screen: string): string => `${screen}\n`.replace(/^/gm, '  ┃ ').replace(/ +$/gm, '')

const OPENCODE_INPUT = `  ┃\n  ┃\n  ┃\n  ╹${'▀'.repeat(60)}`

const OPENCODE_WIDE = `△ Permission required
  → Edit src/a.ts

   Allow once   Always allow   Reject                    ctrl+f fullscreen  ⇆ select  enter confirm`

const OPENCODE_NARROW = `△ Permission required
  → Edit src/a.ts

   Allow once   Always allow   Reject
  ⇆ select  enter confirm`

const OPENCODE_ALWAYS = `△ Always allow

   Confirm   Cancel        ⇆ select  enter confirm`

const OPENCODE_REASON = `△ Reject permission
  Tell OpenCode what to do differently

  enter confirm  esc cancel`

const OPENCODE_REASON_TYPED = `  ┃  Reject permission
  ┃  Tell OpenCode what to do differently
  ┃  not yet                                      enter confirm  esc cancel`

const OPENCODE_FORM = `  Format the output
  Field 1 of 2 · 0/2 completed
  Choose a format
  1. JSON
  2. Text
  ⇆ tab  ↑↓ select  enter confirm  esc dismiss`

const OPENCODE_FORM_SINGLE = `  What is the name?
  enter submit  esc dismiss`

const OPENCODE_KEYS = 'ctrl+f fullscreen  ⇆ select  enter confirm'

/** The permission footer of OpenCode 2.7.0, laid out as its SessionQuestion source lays it out. */
const opencode270PermissionRows = (width: number): string[] => {
  const side = width > 120 ? width - 42 : null
  const main = side ?? width
  const keys = 'ctrl+f fullscreen  ⇆ select  enter confirm'
  const choices = '  ┃   Allow once   Always allow   Reject'
  const footer = main < 80
    ? `  ┃  ${keys}`
    : `${choices}${' '.repeat(Math.max(2, main - choices.length - keys.length))}${keys}`
  const rows = [
    '  ┃',
    '  ┃  △ Permission required',
    '  ┃',
    '  ┃  - rg parser',
    '  ┃',
    '  ┃',
    footer.slice(0, main).trimEnd(),
    '  ┃'
  ]
  if (side === null) return rows
  return rows.map((row, i) => {
    const text = i === rows.length - 1 ? '/tmp/opencode/packages/tui:main' : ''
    return text ? row.padEnd(side) + text : row
  })
}

/** The permission row as OpenCode's space-between footer lays it out. */
const opencodePermissionRow = (width: number, docked: boolean): string => {
  const choices = '  ┃   Allow once   Reject'
  const main = width - (docked ? 42 : 0)
  const at = main - 47
  return `${choices}${' '.repeat(Math.max(2, at - choices.length))}${OPENCODE_KEYS}`
}

const opencodePermissionRows = (width: number, docked: boolean): string[] => [
  '  ┃',
  '  ┃  △ Permission required',
  '  ┃',
  '  ┃  - rg parser',
  '  ┃',
  '  ┃',
  opencodePermissionRow(width, docked),
  '  ┃'
]

/** The same screen with the docked sidebar beside it. Its folder is on the last row. */
const dockedOpenCode = (width: number, folder = '/tmp/opencode/packages/tui:main'): string => {
  const side = width - 38
  const rows = opencodePermissionRows(width, true)
  return rows
    .map((row, i) => {
      const notice = i === rows.length - 2 ? 'A notice Regatta does not know' : ''
      const text = i === rows.length - 1 ? folder : notice
      return text ? row.padEnd(side) + text.slice(0, width - side) : row
    })
    .join('\n')
}

/** The same screen with sidebar text that changes above the key hints. */
const dockedOpenCodeNotice = (width: number, notice: string): string => {
  const side = width - 38
  const rows = opencodePermissionRows(width, true)
  return rows
    .map((row, i) => {
      const text = i === 2 ? notice : i === rows.length - 1 ? '/tmp/opencode/packages/tui:main' : ''
      return text ? row.padEnd(side) + text.slice(0, width - side) : row
    })
    .join('\n')
}

const AIDER_CREATE = 'src/new_feature.py\nCreate new file? (Y)es/(N)o [Yes]: '
const AIDER_SHELL = "npm test\nRun shell command? (Y)es/(N)o/(S)kip all/(D)on't ask again [Yes]: "
const AIDER_URL = "https://example.com\nAdd URL to the chat? (Y)es/(N)o/(A)ll/(S)kip all/(D)on't ask again [Yes]: "
const AIDER_OUTPUT = 'Add 1.2k tokens of command output to the chat? (Y)es/(N)o [Yes]: '
const AIDER_NEWS = "Would you like to see what's new in this version? (Y)es/(N)o [Yes]: "
const AIDER_TYPING = 'Attempt to fix lint errors? (Y)es/(N)o [Yes]: n'


// Copilot CLI's folder trust dialog: framed rows, three numbered choices and its key hints at the bottom.
// The wide rows are cut down to the shape the real capture showed; the narrow rows are wrapped by the tests.
const COPILOT_TRUST = `│ Do you trust the files in this folder?                                       │
│                                                                              │
│ ❯ 1. Yes                                                                     │
│   2. Yes, and remember this folder for future sessions                       │
│   3. No (Esc)                                                                │
│                                                                              │
│ ↑/↓ to navigate · enter to select · esc to cancel                            │
╰──────────────────────────────────────────────────────────────────────────────╯`

const COPILOT_CHROME = `Please use /login to sign in to use Copilot
/tmp/projectRun on: This computer ctrl+e change environment
────────────────────────────────────────────────────────────────────────────────────────────────────
❯
────────────────────────────────────────────────────────────────────────────────────────────────────
← open sidebar · Interactive · Manual Approval · / commands · ? help · tab next tab`

// Copilot's wide input frame, from the real in-app capture with the path and width shortened.
const COPILOT_WIDE_CHROME = `Please use /login to sign in to use Copilot
/tmp/project Run on: This computer ctrl+e change environment
╻${'▄'.repeat(99)}
┃
╹${'▀'.repeat(99)}
← open sidebar · Interactive · Manual Approval · / commands · ? help · tab next tab`

// Copilot 1.0.129's trust question in shorter panes: scrolling is in the keys, and only the first choice may fit.
const COPILOT_TRUST_SCROLL_WIDE = `[Current] Sessions Issues Pull requests Gists
 ┃
╭──────────────────────────────────────────────────────────────────────────────╮
│ Confirm folder trust                                                         │
│ ──────────────────────────────────────────────────────────────────────────── │
│ or run code and shell commands. It will remember your permissions for the    │
│ rest of this session.                                                        │
│                                                                              │
│ Git commands run in this folder may use configuration from the enclosing     │
│ repository and execute programs configured by that repository.               │
│                                                                              │
│ Do you trust the files in this folder?                                       │
│                                                                              │
│ ❯ 1. Yes                                                                     │
│                                                                              │
│ ↑/↓ to navigate · pgup/pgdn to scroll · enter to select · esc to cancel      │
╰──────────────────────────────────────────────────────────────────────────────╯`

const COPILOT_TRUST_SCROLL_NARROW = `[Current] Sessions Issues Pull requests Gists
 ┃
╭──────────────────────────────────────────────────────────╮
│ Confirm folder trust                                     │
│ ──────────────────────────────────────────────────────── │
│ Do you trust the files in this folder?                   │
│                                                          │
│ ❯ 1. Yes                                                 │
│                                                          │
│ ↑/↓ to navigate · pgup/pgdn to scroll · enter to select  │
│ · esc to cancel                                          │
╰──────────────────────────────────────────────────────────╯`

const COPILOT_TRUST_SCROLL_SHORT = `[Current] Sessions Issues Pull requests Gists
 ┃
╭──────────────────────────────────────────────────────────────────────────────────────────────────╮
│ Confirm folder trust                                                                             │
│ ──────────────────────────────────────────────────────────────────────────────────────────────── │
│ ❯ 1. Yes                                                                                         │
│                                                                                                  │
│ ↑/↓ to navigate · pgup/pgdn to scroll · enter to select · esc to cancel                          │
╰──────────────────────────────────────────────────────────────────────────────────────────────────╯`

// Copilot 1.0.129's color mode menu draws the key hints below the bottom frame.
const COPILOT_THEME = `[Current] Sessions Issues Pull requests Gists
 Defaults for future sessions: unchanged. ┃
 ┃
 ● MCP Servers reloaded: 0 servers connected ┃
 ┃
╭──────────────────────────────────────────────────────────────────────────────╮
│ Select a Color Mode                                                          │
│ Color modes control Copilot's semantic colors.                               │
│ ──────────────────────────────────────────────────────────────────────────── │
│   1. Default                                                                 │
│ ❯ 2. GitHub ✓                                                                │
│   3. Dim                                                                     │
│   4. Contrast                                                                │
│   5. Colorblind                                                              │
│                                                                              │
│ GitHub Dark & Light theme                                                    │
╰──────────────────────────────────────────────────────────────────────────────╯
 ↑/↓ to navigate · enter to select · esc to cancel`

// The permission menu of the real Copilot 1.0.129 capture, with Copilot's approval note on the frame row.
const COPILOT_PERMISSION_CAPTURED = `╭──────────────────────────────────────────────────────────────────────────────────────────────────╮
│ Probe permission prompt│
│ ──────────────────────────────────────────────────────────────────────────────────────────────── │
│ ╭──────────────────────────────────────────────────────────────────────────────────────────────╮ │
│ │ touch probe-permission.txt│ │
│ ╰──────────────────────────────────────────────────────────────────────────────────────────────╯ │
││
│ Do you want to run this command?│
││
│ ❯ 1. Yes│
│   2. Yes, and don't ask again for \`touch\` in this directory (/tmp/project)│
│   3. No, and tell Copilot what to do differently (Esc to stop)                                   │
││
│ ↑/↓ to navigate · enter to select · esc to cancel                                                │
╰──────────────────────────────────────────────────────────────────────────────────────────────────╯! Probe permission prompt · awaiting approval`

const hardWrap = (text: string, width: number): string[] => {
  const rows: string[] = []
  for (let at = 0; at < text.length; at += width) rows.push(text.slice(at, at + width))
  return rows
}

const copilotTrustAt = (width: number): string => {
  const inner = width - 4
  const rows = [
    'Do you trust the files in this folder?',
    '❯ 1. Yes',
    '2. Yes, and remember this folder for future sessions',
    '3. No (Esc)',
    '↑/↓ to navigate · enter to select · esc to cancel'
  ].flatMap((row) => hardWrap(row, inner))
  return `${rows.map((row) => `│ ${row.padEnd(inner)} │`).join('\n')}\n╰${'─'.repeat(width - 2)}╯`
}

const copilotChromeAt = (width: number): string =>
  [
    'Please use /login to sign in to use Copilot',
    '/tmp/project Run on: This computer ctrl+e change environment',
    '─'.repeat(width),
    '❯',
    '─'.repeat(width),
    '← open sidebar · Interactive · Manual Approval · / commands · ? help · tab next tab'
  ].flatMap((row) => hardWrap(row, width)).join('\n')

const copilotAccountAt = (width: number): string => {
  const inner = width - 4
  const rows = [
    'What account do you want to log into?',
    '❯ 1. GitHub.com',
    '2. GitHub Enterprise Cloud with data residency (*.ghe.com)',
    '↑/↓ to navigate · enter to select'
  ].flatMap((row) => hardWrap(row, inner))
  return rows.map((row) => `│ ${row.padEnd(inner)} │`).join('\n')
}

const SIGNALS: Partial<Record<AgentKind, SignalSource>> = { codex: 'notify' }

function tracker(agent: AgentKind): StatusTracker {
  return new StatusTracker(agent, SIGNALS[agent] ?? 'output', { now: () => 1_000_000 })
}

/** What a screen is read as while the agent has a prompt to work on. */
function read(agent: AgentKind, screen: string): string {
  const s = tracker(agent)
  s.onInput('do the task\r')
  s.onScreen(screen)
  return s.get().state
}

describe('open dialogs', () => {
  it.each([
    ['permission', beside(OPENCODE_WIDE.replace('   Always allow', '')), 'asked for permission'],
    ['rejection reason', beside(OPENCODE_REASON), 'asked for permission'],
    ['form', beside(OPENCODE_FORM), 'asked a question'],
  ])('reads an OpenCode %s beside its docked sidebar', (_name, screen, reason) => {
    const rows = screen.split('\n')
    for (const alongsideHints of [false, true]) {
      const docked = rows.map((row, i) => i === rows.length - 1
        ? row.padEnd(104) + '/tmp/opencode/packages/tui:main'
        : alongsideHints && i === rows.length - 2 ? row.padEnd(104) + 'Connect provider' : row).join('\n')
      const s = tracker('opencode')
      s.onInput('do the task\r')
      s.onScreen(docked)
      expect(s.get()).toMatchObject({ state: 'waiting', reason })
      s.onInput('\r')
      s.onScreen(docked)
      expect(s.get().state).toBe('working')
    }
  })

  it('ignores an answered OpenCode permission above an input box and sidebar', () => {
    const screen = [beside(OPENCODE_WIDE), OPENCODE_INPUT].join('\n').split('\n')
      .map((row) => row.padEnd(104) + 'sidebar').join('\n')
    expect(read('opencode', screen)).toBe('working')
  })

  it.each([121, 168, 169, 200, 240])('reads an OpenCode permission beside the docked sidebar at %s columns', (width) => {
    const screen = dockedOpenCode(width)
    const s = tracker('opencode')
    s.onInput('do the task\r')
    s.onScreen(screen)
    expect(s.get()).toMatchObject({ state: 'waiting', reason: 'asked for permission' })
    s.onInput('\r')
    s.onScreen(screen)
    expect(s.get().state).toBe('working')
  })

  it.each([
    ['short', '/x:main'],
    ['long', '/tmp/opencode/packages/a-very-long-folder-name/and/even-more/tui:main'],
    ['blanks', '/tmp/opencode/a folder with blanks/tui:main'],
    ['wide characters', '/tmp/opencode/宽い 文件夹/😀:main']
  ])('reads the docked OpenCode sidebar when its folder is %s', (_name, folder) => {
    expect(read('opencode', dockedOpenCode(200, folder))).toBe('waiting')
  })

  it.each(['⌃c', '^c', 'ctrl+c'])('reads the first model menu of Codex with %s', (ctrl) => {
    expect(read('codex', CODEX_MODEL_MENU.replace('⌃c', ctrl))).toBe('waiting')
  })

  it.each([80, 100, 120])('reads an OpenCode permission without a sidebar at %s columns', (width) => {
    expect(read('opencode', opencodePermissionRows(width, false).join('\n'))).toBe('waiting')
  })

  it.each(Array.from({ length: 121 }, (_row, i) => i + 40))(
    'reads an OpenCode 2.7.0 permission at %s columns',
    (width) => {
      expect(read('opencode', opencode270PermissionRows(width).join('\n'))).toBe('waiting')
    }
  )

  it('does not take eight blanks in an OpenCode answer for the sidebar', () => {
    const screen = [
      '  ┃  Reject permission',
      '  ┃  Tell OpenCode what to do differently',
      '  ┃        not yet                                      enter confirm  esc cancel'
    ].join('\n')
    expect(read('opencode', screen)).toBe('waiting')
  })

  it('does not take the right-aligned keys of an empty OpenCode answer for the sidebar', () => {
    const keys = 'enter confirm  esc cancel'
    const screen = [
      '  ┃  Reject permission',
      '  ┃  Tell OpenCode what to do differently',
      `  ┃${' '.repeat(200 - 3 - keys.length)}${keys}`
    ].join('\n')
    const s = tracker('opencode')
    s.onInput('do the task\r')
    s.onScreen(screen)
    expect(s.get()).toMatchObject({ state: 'waiting', reason: 'asked for permission' })
  })

  it('does not take a changed sidebar notice for a new OpenCode question', () => {
    const s = tracker('opencode')
    s.onInput('do the task\r')
    s.onScreen(dockedOpenCodeNotice(200, 'Connect provider'))
    expect(s.get().state).toBe('waiting')
    s.onInput('\r')
    s.onScreen(dockedOpenCodeNotice(200, 'A notice Regatta does not know'))
    expect(s.get().state).toBe('working')
  })

  const qwenMcp = [
    '   MCP Server: docs', '   Tool: grep',
    ' Allow execution of MCP tool "grep" from server "docs"?',
    ' › 1. Yes, allow once', '   2. Always allow in this project',
    '   3. Always allow for this user', '   4. No, suggest changes (esc)',
    '  ⠏ Waiting for user confirmation...',
  ].join('\n')
  const queueHint = '  Ctrl+Q to queue · ↑ to edit queued messages'

  it.each([
    ['one message and hint', ['Also update the readme', queueHint]],
    ['one message without hint', ['Also update the readme']],
    ['three messages, overflow and hint', ['First', 'Second', 'Third', '... (+2 more)', queueHint]],
  ] as const)('reads a Qwen MCP dialog above %s', (_name, suffix) => {
    const s = tracker('qwen')
    s.onInput('do the task\r')
    const screen = [qwenMcp, ...suffix].join('\n')
    s.onScreen(screen)
    expect(s.get()).toMatchObject({ state: 'waiting', reason: 'asked for permission' })
    s.onInput('\r')
    s.onScreen(screen)
    expect(s.get().state).toBe('working')
  })

  it('ignores an answered Qwen dialog above the normal input box', () => {
    const input = ['────────────────────', '>   Type your request, or /usage', '────────────────────']
    expect(read('qwen', [qwenMcp, ...input, 'model · footer'].join('\n'))).toBe('working')
  })
  const open: Array<[AgentKind, string, string]> = [
    ['codex', 'a command', CODEX_COMMAND],
    ['codex', 'a command of another thread', CODEX_OTHER_THREAD],
    ['codex', 'an MCP approval', CODEX_MCP_APPROVAL],
    ['codex', 'an MCP boolean field', CODEX_MCP_BOOLEAN],
    ['codex', 'an MCP text field with a key chord', CODEX_MCP_TEXT],
    ['codex', 'a narrow MCP approval', CODEX_MCP_APPROVAL.replace(' | esc', '\n  esc')],
    ['codex', 'a narrow MCP boolean field', CODEX_MCP_BOOLEAN.replaceAll(' | ', '\n  ')],
    ['codex', 'a narrow MCP text field', CODEX_MCP_TEXT.replace(' | f6', '\n  f6')],
    ['codex', 'several MCP fields', 'enter to submit all | ←/→ to navigate fields | ⌃p / ⌃n change field | esc to cancel'],
    ['codex', 'an MCP form with an error', CODEX_MCP_TEXT.replace('⌃x enter', 'Answer required fields before submitting. | enter')],
    ['codex', 'a narrow MCP form with an error', CODEX_MCP_TEXT.replace('⌃x enter', 'Answer required fields before submitting. | enter').replace(' | esc', '\n  esc')],
    ['codex', 'an answer that ends with a bar', CODEX_FORM_TEXT.replace('Type your answer (optional)', 'ls |')],
    ['codex', 'a question form', CODEX_FORM],
    ['codex', 'a question form in a narrow pane', CODEX_FORM_NARROW],
    ['codex', 'a question form with notes', CODEX_FORM_NOTES],
    ['codex', 'a question to write an answer to', CODEX_FORM_TEXT],
    ['codex', 'the question about open questions', CODEX_FORM_UNANSWERED],
    ['gemini', 'an edit', GEMINI_EDIT],
    ['gemini', 'a command', GEMINI_SHELL],
    ['gemini', 'a long edit in a frame with a scroll bar', GEMINI_FRAMED],
    ['gemini', 'a long edit, scrolled', GEMINI_SCROLLED],
    ['gemini', 'an MCP tool', GEMINI_MCP],
    ['qwen', 'an edit', QWEN_EDIT],
    ['qwen', 'the waiting line', QWEN_LINE],
    ['qwen', 'the waiting line in a narrow pane', QWEN_LINE_CUT],
    ['opencode', 'a permission, as captured', OPENCODE_CAPTURED],
    ['opencode', 'a permission', OPENCODE_WIDE],
    ['opencode', 'a permission in a narrow pane', OPENCODE_NARROW],
    ['opencode', 'the second question of always allow', OPENCODE_ALWAYS],
    ['opencode', 'the reason for a rejection', OPENCODE_REASON],
    ['opencode', 'the reason being typed', OPENCODE_REASON_TYPED],
    ['opencode', 'a form', OPENCODE_FORM],
    ['opencode', 'a form with one field', OPENCODE_FORM_SINGLE],
    ['opencode', 'a permission beside the line', beside(OPENCODE_WIDE)],
    ['opencode', 'a permission in a narrow pane beside the line', beside(OPENCODE_NARROW)],
    ['opencode', 'the second question of always allow beside the line', beside(OPENCODE_ALWAYS)],
    ['opencode', 'the reason for a rejection beside the line', beside(OPENCODE_REASON)],
    ['opencode', 'the reason being typed beside the line', `${OPENCODE_REASON_TYPED}\n  ┃`],
    ['opencode', 'a form beside the line', beside(OPENCODE_FORM)],
    ['opencode', 'a form with one field beside the line', beside(OPENCODE_FORM_SINGLE)],
    ['copilot', 'the folder trust question', COPILOT_TRUST],
    ['grok', 'an edit', GROK_EDIT],
    ['grok', 'an edit in a narrow pane', GROK_EDIT_NARROW],
    ['grok', 'a question', GROK_QUESTION],
    ['grok', 'a question while the keys are elsewhere', GROK_QUESTION.replace(/Tab:next.*/, 'Tab:question                   [unified]')],
    ['grok', 'a question with an answer being typed', GROK_QUESTION_TYPED],
    ['aider', 'a new file', AIDER_CREATE],
    ['aider', 'a command', AIDER_SHELL],
    ['aider', 'a web page', AIDER_URL],
    ['aider', 'the output of a command', AIDER_OUTPUT],
    ['aider', 'the news', AIDER_NEWS],
    ['aider', 'an answer being typed', AIDER_TYPING]
  ]
  it.each(open)('%s waits: %s', (agent, _name, screen) => {
    expect(read(agent, screen)).toBe('waiting')
  })

  it.each(open)('%s does not wait when an answer shows: %s', (agent, _name, screen) => {
    // patterns.ts has always read these words as a question, wherever they stand.
    if (/press enter to confirm|allow edits/i.test(screen)) return
    for (const end of ['\n> ', '\nAll done.\n> ']) expect(read(agent, screen + end)).not.toBe('waiting')
  })

  it('copilot reads the trust question above either live input frame', () => {
    expect(read('copilot', `${COPILOT_TRUST}\n${COPILOT_CHROME}`)).toBe('waiting')
    expect(read('copilot', `${COPILOT_TRUST}\n${COPILOT_WIDE_CHROME}`)).toBe('waiting')
  })

  it('copilot does not read an answered trust question above the live input rows', () => {
    expect(read('copilot', `${COPILOT_TRUST}\nAll done.\n${COPILOT_CHROME}`)).not.toBe('waiting')
    expect(read('copilot', `${COPILOT_TRUST}\nAll done.\n${COPILOT_WIDE_CHROME}`)).not.toBe('waiting')
  })

  it.each([40, 60, 80, 120])('copilot reads the trust question in a %i column pane', (width) => {
    expect(read('copilot', `${copilotTrustAt(width)}\n${copilotChromeAt(width)}`)).toBe('waiting')
  })

  it('copilot keeps a scrolled trust question waiting through the resize sizes', () => {
    const s = tracker('copilot')
    s.onInput('do the task\r')
    for (const screen of [COPILOT_TRUST, COPILOT_TRUST_SCROLL_WIDE, COPILOT_TRUST_SCROLL_NARROW, COPILOT_TRUST_SCROLL_SHORT, COPILOT_TRUST]) {
      s.onScreen(screen)
      expect(s.get().state).toBe('waiting')
    }
  })

  it('copilot keeps a question waiting when its first choice is scrolled out of view', () => {
    const s = tracker('copilot')
    s.onInput('do the task\r')
    s.onScreen(COPILOT_TRUST_SCROLL_SHORT)
    const waiting = s.get()
    s.onScreen(COPILOT_TRUST_SCROLL_SHORT.replace('❯ 1. Yes', '❯ 2. Yes'))
    expect(s.get()).toEqual(waiting)
    expect(s.get().state).toBe('waiting')
  })

  it('copilot reads the color mode menu with its keys below the frame', () => {
    expect(read('copilot', COPILOT_THEME)).toBe('waiting')
  })

  it.each([40, 50, 125])('copilot reads the account picker in a %i column pane', (width) => {
    expect(read('copilot', copilotAccountAt(width))).toBe('waiting')
  })

  it('keeps the account picker identity when a banner above it changes', () => {
    const s = tracker('copilot')
    s.onInput('/login\r')
    s.onScreen(`first banner\n${copilotAccountAt(50)}`)
    expect(s.get().state).toBe('waiting')
    s.onInput('\x1b')
    expect(s.get().state).toBe('working')
    s.onScreen(`second banner\n${copilotAccountAt(50)}`)
    expect(s.get().state).toBe('working')
  })

  it('copilot reads the captured permission menu with its approval status on or under the frame', () => {
    expect(read('copilot', COPILOT_PERMISSION_CAPTURED)).toBe('waiting')
    expect(read('copilot', `${COPILOT_PERMISSION_CAPTURED}\n! Probe permission prompt · awaiting approval`)).toBe('waiting')
  })

  it('copilot does not read the captured permission menu after it was cancelled', () => {
    const closed = `${COPILOT_PERMISSION_CAPTURED}\n ● Operation cancelled by user\n${COPILOT_CHROME}`
    expect(read('copilot', closed)).not.toBe('waiting')
  })

  it('copilot dialog identity leaves the changing input and status rows out', () => {
    const s = tracker('copilot')
    s.onInput('do the task\r')
    s.onScreen(`${COPILOT_TRUST}\n${COPILOT_CHROME}`)
    expect(s.get().state).toBe('waiting')
    expect(s.dialog()).toContain('1. Yes')
    expect(s.dialog()).not.toContain('open sidebar')
    expect(s.dialog()).not.toContain('Please use /login')
  })
})

describe('answers about dialogs', () => {
  it('keeps Codex working when the cancel hint appears without a submit hint', () => {
    expect(read('codex', 'Working (3s • esc to cancel)')).toBe('working')
    expect(read('codex', 'f6 to decline | esc to cancel')).not.toBe('waiting')
    expect(read('codex', 'Fill in the form and then\nPress enter to submit')).not.toBe('waiting')
  })

  const closed: Array<[AgentKind, string]> = [
    // The three screens of the last review.
    ['gemini', 'The prompt ended this way:\nApply this change?\n❯ Allow once\nYes, I applied it and verified the result.\n> '],
    ['opencode', 'The form showed this exact status row:\nField 1 of 2 · 0/2 completed\nThen I chose JSON and submitted it.\nAll done.\n> '],
    ['codex', 'The prompt ended this way:\nWould you like to run the following command?\n› 1. Yes, proceed (y)\n2. Run the tests first\n3. Review the diff second\n> '],
    // Still being written, so there is no input box below yet.
    ['gemini', 'The steps:\n1. Allow once\n2. No, suggest changes (esc)'],
    ['gemini', '● 1. Allow once\n  2. Then run the tests\n  3. No changes are needed'],
    ['gemini', '● 1. Allow once\n  3. No, suggest changes (esc)'],
    ['gemini', '● 1. Allow once\n  2. No, suggest changes (esc)\n     That was the last choice.'],
    ['qwen', 'It says ⠏ Waiting for user confirmation... while it waits.'],
    ['qwen', '  ⠏ Waiting for user comments'],
    ['opencode', 'Allow once  Always allow  Reject are the three actions.'],
    ['opencode', 'Press enter confirm or esc dismiss in the form.'],
    ['opencode', '  ┃  output ctrl+f fullscreen  ⇆ select  enter con'],
    ['opencode', `  ┃  ctrl+f fullscreen  ⇆ select  enter con\n${OPENCODE_INPUT}`],
    // The input box of OpenCode stands below an answer that shows a question, with and without its last row, or half drawn.
    ['opencode', `${OPENCODE_CAPTURED}\n${OPENCODE_INPUT}`],
    ['opencode', `${OPENCODE_CAPTURED}\n  ┃`],
    ['opencode', `${OPENCODE_CAPTURED}\n  ┃\n  ┃\n  ┃`],
    ['opencode', `${OPENCODE_CAPTURED}\n${OPENCODE_INPUT}\n  /src/app:main      ctrl+p commands`],
    // The input box of Grok stands below an answer that shows a question, and below an error, which has the same line beside it.
    ['grok', `${GROK_QUESTION}\n${GROK_INPUT}`],
    ['grok', ` ┃  Retry failed: the server is overloaded\n${GROK_INPUT}`],
    ['grok', ' ┃  A quoted line of an answer that still comes in\n Shift+Tab:mode  │  Ctrl+c:cancel      [unified]'],
    ['codex', 'Use tab to add notes | enter to submit answer'],
    ['codex', 'The menu offered Try new model, and I kept the existing one.'],
    ['codex', `${CODEX_MODEL_MENU}\n› Ask Codex to do anything\ngpt-current-codex · /src/app`],
    ['aider', '- Create new file? (Y)es/(N)o [Yes]: '],
    ['aider', 'Aider prints "Create new file? (Y)es/(N)o [Yes]: " and reads a line.'],
    // An answer that still comes in, without an input box below it.
    ['aider', 'The prompt to write is Create new file? (Y)es/(N)o [Yes]:'],
    ['aider', 'Shall I go on? (Y)es/(N)o [Yes]:'],
    // Another agent's dialog, for example in the output of a test.
    ['gemini', AIDER_CREATE],
    ['aider', GEMINI_SHELL]
  ]
  it.each(closed)('%s does not wait: %j', (agent, screen) => {
    expect(read(agent, screen)).not.toBe('waiting')
  })
})

describe('one dialog after another', () => {
  it.each([
    ['codex', CODEX_COMMAND, CODEX_COMMAND.replace('readme', 'other')],
    ['codex', CODEX_FORM, CODEX_FORM_TEXT],
    ['gemini', GEMINI_SHELL, GEMINI_MCP],
    ['opencode', OPENCODE_WIDE, OPENCODE_WIDE.replace('a.ts', 'b.ts')],
    ['opencode', OPENCODE_WIDE, OPENCODE_ALWAYS],
    ['opencode', OPENCODE_CAPTURED, OPENCODE_CAPTURED.replace('rg parser', 'rg lexer')],
    ['opencode', beside(OPENCODE_WIDE), beside(OPENCODE_FORM)],
    ['grok', GROK_EDIT, GROK_EDIT.replaceAll('a.txt', 'b.txt')],
    ['grok', GROK_EDIT_NARROW, GROK_EDIT_NARROW.replace('a.txt', 'b.txt')],
    ['grok', GROK_EDIT, GROK_QUESTION],
    ['aider', AIDER_CREATE, `${AIDER_CREATE}y\nsrc/b.py\nCreate new file? (Y)es/(N)o [Yes]: `]
  ] as Array<[AgentKind, string, string]>)('%s: an answered one is over, the next one waits (%#)', (agent, first, second) => {
    const s = tracker(agent)
    s.onInput('do the task\r')
    s.onScreen(first)
    expect(s.get().state).toBe('waiting')
    s.onInput('\r')
    expect(s.get().state).toBe('working')
    s.onScreen(first)
    expect(s.get().state).toBe('working')
    s.onScreen(second)
    expect(s.get().state).toBe('waiting')
  })

  it.each([
    ['codex', CODEX_COMMAND],
    ['gemini', GEMINI_SHELL],
    ['opencode', OPENCODE_NARROW],
    ['aider', AIDER_CREATE]
  ] as Array<[AgentKind, string]>)('%s: the very same one waits again once the first is gone', (agent, screen) => {
    const s = tracker(agent)
    s.onInput('do the task\r')
    s.onScreen(screen)
    s.onInput('\r')
    s.onScreen('Reading a file')
    expect(s.get().state).toBe('working')
    s.onScreen(screen)
    expect(s.get().state).toBe('waiting')
  })

  it('an answered question of OpenCode stays answered while its last row comes or goes', () => {
    const s = tracker('opencode')
    s.onInput('do the task\r')
    s.onScreen(OPENCODE_CAPTURED)
    expect(s.get().state).toBe('waiting')
    s.onInput('\r')
    s.onScreen(OPENCODE_CAPTURED.replace(/\n {2}┃\n$/, ''))
    expect(s.get().state).toBe('working')
    s.onScreen(OPENCODE_CAPTURED)
    expect(s.get().state).toBe('working')
  })

  it('moving the pointer does not make an answered dialog a new one', () => {
    const s = tracker('gemini')
    s.onScreen(GEMINI_SHELL)
    s.onInput('\r')
    s.onScreen(GEMINI_SHELL.replace('● 1', '  1').replace('  3', '● 3'))
    expect(s.get().state).toBe('working')
  })
})

describe('rows of a narrow pane', () => {
  async function terminal(cols: number, ...writes: string[]): Promise<HeadlessTerminal> {
    const term = new HeadlessTerminal({ cols, rows: 10, allowProposedApi: true })
    for (const text of writes) await new Promise<void>((done) => term.write(text, done))
    return term
  }

  it('aider: puts a broken question together, with the cursor on it', async () => {
    const term = await terminal(40, AIDER_SHELL.replaceAll('\n', '\r\n'))
    const { rows, cursorRow } = readRows(term.buffer.active, term.rows, true, term.cols)
    expect(rows[1]!.trimEnd()).toBe("Run shell command? (Y)es/(N)o/(S)kip all/(D)on't ask again [Yes]:")
    expect(cursorRow).toBe(1)
    expect(read('aider', rows.join('\n'))).toBe('waiting')
  })

  it('aider: keeps the blank at the edge', async () => {
    const line = `${'x'.repeat(39)} next word`
    const term = await terminal(40, line)
    expect(readRows(term.buffer.active, term.rows, true, term.cols).rows[0]!.trimEnd()).toBe(line)
  })

  it('reads only up to the width of the pane after it got narrower', () => {
    const full = 'abcdefghij-old-cells-beyond-the-edge'
    const line = {
      isWrapped: false,
      translateToString: (_trimRight: boolean, startColumn = 0, endColumn = full.length) => full.slice(startColumn, endColumn)
    }
    const buf = {
      viewportY: 0,
      baseY: 0,
      cursorY: 0,
      getLine: (y: number) => (y === 0 ? line : undefined)
    }
    expect(readRows(buf, 1, false, 10).rows).toEqual(['abcdefghij'])
  })

  it('drops old cells beyond the edge in the alternate screen after a resize', async () => {
    const term = await terminal(
      100,
      '\x1b[?1049h',
      `\x1b[1;1H${'A'.repeat(96)} tail-after-edge`,
      `\x1b[2;1H${'宽'.repeat(48)} widetail`
    )
    term.resize(40, 10)
    const { rows } = readRows(term.buffer.active, term.rows, false, term.cols)
    expect(rows[0]!.trimEnd()).toBe('A'.repeat(40))
    expect(rows[1]!.trimEnd()).toBe('宽'.repeat(20))
    expect(rows[2]!.trimEnd()).toBe('etail')
  })

  it('keeps wide characters and wrapped rows inside the width of the pane', async () => {
    const term = await terminal(41, `${'宽'.repeat(21)}end`)
    const { rows } = readRows(term.buffer.active, term.rows, false, term.cols)
    expect(rows[0]!.trimEnd()).toBe('宽'.repeat(20))
    expect(rows[1]!.trimEnd()).toBe('宽end')
  })

  it('the others: a mark left from an earlier drawing joins nothing', async () => {
    // 26 letters break at 20 columns. Then both rows are written over, and the mark on the second one stays.
    const term = await terminal(20, 'abcdefghijklmnopqrstuvwxyz', '\x1b[1;1Hthe answer          \x1b[2;1H>     ')
    expect(term.buffer.active.getLine(1)?.isWrapped).toBe(true)
    const { rows, cursorRow } = readRows(term.buffer.active, term.rows, false, term.cols)
    expect(rows.slice(0, 2).map((row) => row.trimEnd())).toEqual(['the answer', '>'])
    expect(cursorRow).toBe(1)
    expect(read('gemini', rows.join('\n'))).toBe('idle')
  })
})
