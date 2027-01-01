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
