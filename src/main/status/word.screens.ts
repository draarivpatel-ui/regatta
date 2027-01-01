// What the agents sent when their state changed, recorded from the released versions at 100 columns and 30 rows: the screen
// right before, and then the very bytes. Only the name of the folder is another one.

export interface Recorded {
  /** The row of the terminal the first row of `screen` stands on, and where the cursor is, both from 1. */
  top: number
  screen: string
  cursor: [row: number, column: number]
  bytes: string
}

/** Codex 0.180.0 after Escape. */
export const CODEX = {
  stopped: {
    top: 2,
    screen: `  >_ OpenAI Codex (v0.180.0)
     /tmp/project


› T:write a.txt hi


▸ Worked for 1s • 7:32 PM

• Wrote a.txt.


› T:slow 20








• Working (3s • esc to interrupt)


› Ask Codex to do anything

  GPT-6 Sol default fast · /tmp/project ·
  T:write a.txt hi
  ← for agents · ? for shortcuts                                           ⚠ 1 warning · f2 to view`,
    cursor: [26, 3],
    bytes:
      '\x1b]0;T:write a.txt hi | project\x07\x1b]7501;state=idle:app=codex\x1b\\\x1b[?2026h\x1b[?25l\x1b[17;67H\x1b[0m\x1b[K\x1b[23;2H\x1b[0m\x1b[K\x1b[17;1H\x1b[38;2;142;143;145;49m■ Conversation interrupted - use /feedback if something went wrong\x1b[23;1H\x1b[39;49m \x1b[39m\x1b[49m\x1b[0m\x1b[26;3H\x1b[?25h\x1b[?2026l'
  },
} satisfies Record<string, Recorded>

/** The end of a turn, with the folder's name changed and the rows above left out. */
export interface Turn {
  /** At work, and 0.4 s after the end. */
  works: string
  over: string
  /** The recorded bytes in which it said that it works, that it asks and that it rests. */
  says: { works: string; asks: string; rests: string }
}

/** Qwen Code 0.35.1 has ended its turn and said so, and its helper agent goes on. */
export const QWEN_HELPER = `  > T:bg helper h.txt 9
  ✓ Agent Helper task
  ◆︎ Started a helper, it goes on in the background.

  ${'─'.repeat(96)}
  *   Type your message or @path/to/file
  ${'─'.repeat(60)} YOLO mode (shift + tab to cycle) ──
  ➜ project · git:(main) · test-model · 200.0k Context 0.6% used
   · 1 local agent

    main
    ○︎ Helper task (Shell perl -e 'select(undef,undef,undef,9)'; echo helper > h.… ▶ 3s · 60 tokens`

export const TURNS = {
  /** Qwen Code 0.35.1, stopped with Escape. Afterwards it suggests a next prompt in its box. */
  qwen: {
    works: `  > T:write a.txt hi

  ◆︎ I will write it.

  ✓ WriteFile Writing to a.txt
    1 hi

  ⠴ (1s · ↑ 30 tokens · esc to cancel)

  ${'─'.repeat(96)}
  >   Type your message or @path/to/file
  ${'─'.repeat(52)} auto-accept edits (shift + tab to cycle) ──
  ➜ project · git:(main) · test-model · 200.0k Context 0.6% used
  Enter to steer · Ctrl+Q to queue`,
    over: `  > T:write a.txt hi

  ◆︎ I will write it.

  ✓ WriteFile Writing to a.txt
    1 hi

  ◆︎ Wrote a.txt.

  ●︎ Request cancelled.

  ${'─'.repeat(96)}
  > Short title
  ${'─'.repeat(52)} auto-accept edits (shift + tab to cycle) ──
  ➜ project · git:(main) · test-model · 200.0k Context 0.6% used`,
    says: {
      works: '\x1b]7501;state=working:app=qwen-code\x1b\\\x1b]0;◐︎ Qwen - project\x07',
      asks: '\x1b]7501;state=blocked:kind=permission:app=qwen-code:msg=UGVybWlzc2lvbiBuZWVkZWQ6IFNoZWxs\x1b\\\x1b]0;✳︎ Qwen - project\x07',
      rests: '\x1b]7501;state=idle:app=qwen-code\x1b\\\x1b]0;Qwen - project\x07'
    }
  },
  /** OpenCode 2.7.0. Its own record is the one without an id, each session has one too. */
  opencode: {
    works: ` ⠋ Short title                   +

  ┃
  ┃  T:sh cat log.txt
  ┃

     Running it.

     + 1 command

     Command f

  ┃
  ┃
  ┃
  ┃  Build · Test Model Mine
  ╹${'▀'.repeat(96)}
   ⬝⬝⬝⬝■■■■ esc interrupt                                               1.3K (1%)  ctrl+p commands`,
    over: `   Short title                   +

  ┃
  ┃  T:sh cat log.txt
  ┃

     Running it.

     + 1 command

     Command finished.

     Build · Test Model · 5.0s · 109.3 tok/s

  ┃
  ┃
  ┃
  ┃  Build · Test Model Mine
  ╹${'▀'.repeat(96)}
  /tmp/project  1.3K (1%)  ctrl+p commands`,
    says: {
      works:
        '\x1b]7501;state=working:app=opencode:title=U2hvcnQgdGl0bGU=\x1b\\' +
        '\x1b]7501;state=working:id=ses_d3129cd5dffeOnO92Tg5Zluezq:app=opencode:title=U2hvcnQgdGl0bGU=\x1b\\',
      asks:
        '\x1b]7501;state=blocked:kind=permission:app=opencode:title=U2hvcnQgdGl0bGU=:msg=UGVybWlzc2lvbiBuZWVkcyBpbnB1dA==\x1b\\' +
        '\x1b]7501;state=blocked:id=ses_d3129cd5dffeOnO92Tg5Zluezq:kind=permission:app=opencode:title=U2hvcnQgdGl0bGU=:msg=UGVybWlzc2lvbiBuZWVkcyBpbnB1dA==\x1b\\',
      rests: '\x1b]7501;state=clear:id=ses_d3129cd5dffeOnO92Tg5Zluezq\x1b\\\x1b]7501;state=idle:app=opencode\x1b\\'
    }
  },
  /** Gemini CLI 0.74.1. It sends no OSC 7501, only its window title. */
  gemini: {
    works: ` > T:say two
${'▀'.repeat(100)}
✦ The answer is t


 ⠦ Thinking... (esc to cancel, 2s)                                                  ? for shortcuts
${'─'.repeat(100)}
 Shift+Tab to accept edits
${'▄'.repeat(100)}
 >   Type your message or @path/to/file
${'▀'.repeat(100)}
 workspace (/directory)                                       branch   sandbox               /model
 /tmp/project    main     no sandbox    gemini-2.5-pro`,
    over: ` > T:say two
${'▀'.repeat(100)}
✦ The answer is two.


                                                                                    ? for shortcuts
${'─'.repeat(100)}
 Shift+Tab to accept edits
${'▄'.repeat(100)}
 >   Type your message or @path/to/file
${'▀'.repeat(100)}
 workspace (/directory)                                       branch   sandbox               /model
 /tmp/project    main     no sandbox    gemini-2.5-pro`,
    says: {
      works: `\x1b]0;${'✦  Working… (project)'.padEnd(80)}\x07`,
      asks: `\x1b]0;${'✋  Action Required (project)'.padEnd(80)}\x07`,
      rests: `\x1b]0;${'◇  Ready (project)'.padEnd(80)}\x07`
    }
  },
  /** Grok 2.0.31, once its question was answered. Afterwards it suggests a next prompt in its box. */
  grok: {
    works: `
  main /tmp/project                                                                 0k / 200k │ [Dashboard]

     ❯ T:say hi                                                                          7:35 PM

     The answer is h                                                                     7:35 PM

   ⠦ Responding… 2.2s                                                                  9.2s [stop]

  ╭${'─'.repeat(94)}╮
  │ ❯                                                                                            │
  ╰${'─'.repeat(87)} Test ─╯

  Shift+Tab:mode  │  Ctrl+c:cancel  │  Ctrl+x:shortcuts                                  [unified]`,
    over: `
  main /tmp/project                                                               1.3k / 200k │ [Dashboard]

     ❯ T:say hi                                                                          7:35 PM

     The answer is hi.                                                                   7:35 PM

     Worked for 9.7s

  ╭${'─'.repeat(94)}╮
  │ ❯ Short title                                                                                │
  ╰${'─'.repeat(87)} Test ─╯

  Tab/→:accept suggestion  │  Shift+Tab:mode  │  Ctrl+x:shortcuts                        [unified]`,
    says: {
      works: '\x1b]7501;state=working:app=grok:msg=UmVzcG9uZGluZw==\x1b\\',
      asks: '\x1b]7501;state=blocked:kind=permission:app=grok:msg=UnVuIGEgY29tbWFuZA==\x1b\\',
      rests: '\x1b]7501;state=done:app=grok:msg=VHVybiBjb21wbGV0ZSBpbiA5LjdzLg==\x1b\\'
    }
  }
} satisfies Record<string, Turn>
