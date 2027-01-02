import { describe, expect, it } from 'vitest'
import { StatusTracker } from './tracker'

function clock(start = 1_000_000) {
  let t = start
  return { now: () => t, advance: (ms: number) => (t += ms) }
}

describe('StatusTracker: shell', () => {
  it('goes idle at a prompt and working while a command prints', () => {
    const c = clock()
    const s = new StatusTracker('shell', 'output', { now: c.now })
    expect(s.get().state).toBe('starting')
    s.onScreen('user@host ~ % ')
    expect(s.get().state).toBe('idle')
    s.onInput('ls\r')
    c.advance(100)
    s.onOutput('file-a\r\nfile-b\r\n')
    expect(s.get().state).toBe('working')
    s.onScreen('file-a\nfile-b\nuser@host ~ % ')
    expect(s.get().state).toBe('idle')
  })
})

describe('StatusTracker: Claude Code with hooks', () => {
  it('keeps the time of a usage limit when the hook reports the same error', () => {
    const s = new StatusTracker('claude', 'hooks')
    s.onHook('UserPromptSubmit', {})
    s.onLimit('resets 6:30 PM')
    expect(s.onHook('StopFailure', { error: 'rate_limit', last_assistant_message: 'API Error: Rate limit reached' })).toBeNull()
    expect(s.get()).toMatchObject({ state: 'waiting', reason: 'hit its usage limit (resets 6:30 PM)' })
  })

  it('follows hooks and catches permission prompts', () => {
    const c = clock()
    const s = new StatusTracker('claude', 'hooks', { now: c.now })
    s.onHook('SessionStart', {})
    expect(s.get().state).toBe('idle')
    s.onHook('UserPromptSubmit', {})
    expect(s.get().state).toBe('working')
    s.onScreen('Edit src/a.ts\nDo you want to proceed?\n❯ 1. Yes\n  2. No')
    expect(s.get().state).toBe('waiting')
    s.onInput('1\r')
    expect(s.get().state).toBe('working')
    s.onHook('Stop', {})
    expect(s.get().state).toBe('idle')
    expect(s.get().reason).toBe('turn finished')
  })

  it('ignores stale busy text on screen while hooks say idle', () => {
    const c = clock()
    const s = new StatusTracker('claude', 'hooks', { now: c.now })
    s.onHook('Stop', {})
    s.onScreen('✻ Thinking… (esc to interrupt)')
    expect(s.get().state).toBe('idle')
  })

  it('stays working through a long silent hook-reported turn', () => {
    const c = clock()
    const s = new StatusTracker('claude', 'hooks', { now: c.now })
    s.onHook('PreToolUse', {})
    c.advance(60_000)
    expect(s.tick()).toBeNull()
    expect(s.get().state).toBe('working')
  })

  it('maps the idle notification to idle, other notifications to waiting', () => {
    const s = new StatusTracker('claude', 'hooks')
    s.onHook('Notification', { message: 'Claude is waiting for your input' })
    expect(s.get().state).toBe('idle')
    s.onHook('Notification', { message: 'Claude needs your permission to use Bash' })
    expect(s.get().state).toBe('waiting')
    expect(s.get().reason).toContain('permission')
  })

  it.each([
    'auth_success',
    'auth_storage_failure',
    'agent_completed',
    'elicitation_complete',
    'elicitation_response',
    'quota_auto_resume_fired',
    'plugin_notification',
  ])('keeps the current state for %s notifications', (notification_type) => {
    const s = new StatusTracker('claude', 'hooks')
    s.onHook('PreToolUse', {})
    expect(s.onHook('Notification', { message: 'Update', notification_type })).toBeNull()
    expect(s.get().state).toBe('working')
  })

  it.each([
    'permission_prompt',
    'elicitation_dialog',
    'elicitation_url_dialog',
    'agent_needs_input',
    'quota_auto_resume_stale',
    'quota_auto_resume_disabled',
  ])('marks %s notifications as waiting', (notification_type) => {
    const s = new StatusTracker('claude', 'hooks')
    s.onHook('Notification', { message: 'Please respond', notification_type })
    expect(s.get().state).toBe('waiting')
  })

  it('uses the message for an unrecognized notification type', () => {
    const s = new StatusTracker('claude', 'hooks')
    s.onHook('PreToolUse', {})
    s.onHook('Notification', { message: 'Please respond', notification_type: 'future_prompt' })
    expect(s.get().state).toBe('waiting')
    expect(s.get().reason).toBe('Please respond')
    s.onHook('Notification', { message: 'Claude is waiting for your input', notification_type: 'future_idle' })
    expect(s.get().state).toBe('idle')
  })

  it('uses the typed idle signal without relying on message wording', () => {
    const s = new StatusTracker('claude', 'hooks')
    s.onHook('Notification', { message: 'Ready', notification_type: 'idle_prompt' })
    expect(s.get().state).toBe('idle')
  })
})


describe('StatusTracker: GitHub Copilot with hooks', () => {
  const rule = '─'.repeat(80)
  const input = `${rule}\n❯\n${rule}\n← open sidebar · Interactive · Manual Approval · / commands · ? help · tab next tab`
  const wideInput = `╻${'▄'.repeat(145)}\n┃\n╹${'▀'.repeat(145)}\n← open sidebar · Interactive · Manual Approval · / commands · ? help · tab next tab`
  const permission = `│ Do you want to run this command?\n│ ❯ 1. Yes\n│   2. Yes, and do not ask again\n│   3. No (Esc)\n│ ↑/↓ to navigate · enter to select · esc to cancel\n╰${'─'.repeat(78)}`

  it('lets the screen decide working, waiting and ready, and keeps only SessionEnd from hooks', () => {
    const s = new StatusTracker('copilot', 'hooks')
    expect(s.onHook('SessionStart', { session_id: '550e8400-e29b-41d4-a716-446655440000' })).toBeNull()
    expect(s.get().state).toBe('starting')
    s.onInput('fix the failing test\r')
    expect(s.get().state).toBe('working')
    expect(s.onHook('UserPromptSubmit', { prompt: 'fix the failing test', session_id: '550e8400-e29b-41d4-a716-446655440000' })).toBeNull()
    expect(s.get().state).toBe('working')
    s.onScreen(permission)
    expect(s.get()).toMatchObject({ state: 'waiting', reason: 'asked a question' })
    expect(s.onHook('Notification', { message: 'Permission needed', notification_type: 'permission_prompt' })).toBeNull()
    s.onInput('\x1b')
    s.onScreen(input)
    expect(s.get().state).toBe('working')
    s.onHook('SessionEnd', { session_id: '550e8400-e29b-41d4-a716-446655440000', reason: 'user_exit' })
    expect(s.get()).toMatchObject({ state: 'idle', reason: 'session ended' })
  })

  it.each(['shell_completed', 'shell_detached_completed', 'agent_completed', 'agent_idle'])('keeps the screen state through %s about a background job', (notification_type) => {
    const s = new StatusTracker('copilot', 'hooks')
    s.onInput('fix it\r')
    expect(s.onHook('Notification', { message: 'Background work changed', notification_type })).toBeNull()
    expect(s.get().state).toBe('working')
  })

  it.each(['\x1b', '3'])('a copilot dialog answered by %s leaves waiting and rests at the input box', (key) => {
    const c = clock()
    const s = new StatusTracker('copilot', 'hooks', { now: c.now, quietAfterMs: 8000 })
    s.onInput('fix it\r')
    s.onScreen(permission)
    expect(s.get().state).toBe('waiting')
    s.onInput(key)
    expect(s.get().state).toBe('working')
    c.advance(100)
    s.onOutput(' ● Operation cancelled by user\r\n')
    s.onScreen(input)
    expect(s.get().state).toBe('working')
    c.advance(8000)
    expect(s.tick()).toMatchObject({ state: 'idle', reason: 'at its input box' })
  })

  it('rests at Copilot\'s wide input box after a dialog answer', () => {
    const c = clock()
    const s = new StatusTracker('copilot', 'hooks', { now: c.now, quietAfterMs: 8000 })
    s.onInput('fix it\r')
    s.onScreen(permission)
    expect(s.get().state).toBe('waiting')
    s.onInput('\x1b')
    c.advance(100)
    s.onOutput(' ● Operation cancelled by user\r\n')
    s.onScreen(wideInput)
    expect(s.get().state).toBe('working')
    c.advance(8000)
    expect(s.tick()).toMatchObject({ state: 'idle', reason: 'at its input box' })
  })

  it('does not take a digit without a choice in the copilot dialog as its answer', () => {
    const s = new StatusTracker('copilot', 'hooks')
    s.onInput('fix it\r')
    s.onScreen(permission)
    expect(s.get().state).toBe('waiting')
    s.onInput('4')
    expect(s.get().state).toBe('waiting')
  })

  it('reads a copilot working screen after output as work again, without a hook or key', () => {
    const c = clock()
    const s = new StatusTracker('copilot', 'hooks', { now: c.now, quietAfterMs: 8000 })
    s.onInput('fix it\r')
    s.onOutput('done\r\n')
    s.onScreen(input)
    c.advance(8000)
    expect(s.tick()).toMatchObject({ state: 'idle' })
    c.advance(1000)
    s.onOutput('background answer\r\n')
    expect(s.get().state).toBe('idle')
    s.onScreen(`background answer\n${input.replace(/←.*/, '◉ Working ctrl+c interrupt')}`)
    expect(s.get()).toMatchObject({ state: 'working', reason: 'busy (shows a working footer)' })
    c.advance(7000)
    s.onOutput('still going\r\n')
    s.onScreen(`background answer\nstill going\n${wideInput.replace(/←.*/, '● Working · 139 B ctrl+c interrupt')}`)
    expect(s.get()).toMatchObject({ state: 'working', reason: 'busy (shows a working footer)' })
    c.advance(7000)
    expect(s.tick()).toBeNull()
    expect(s.get().state).toBe('working')
  })

  it.each([
    ['cut after the key hint begins', '◉ Working · 12 B ctrl+c int…'],
    ['without any key hint', '● Working']
  ])('reads Copilot working when its footer is %s', (_name, footer) => {
    const c = clock()
    const s = new StatusTracker('copilot', 'hooks', { now: c.now, quietAfterMs: 8000 })
    s.onInput('fix it\r')
    s.onScreen(input)
    c.advance(8000)
    expect(s.tick()).toMatchObject({ state: 'idle' })
    s.onScreen(input.replace(/←.*/, footer))
    expect(s.get()).toMatchObject({ state: 'working', reason: 'busy (shows a working footer)' })
  })

  it.each([
    'I was thinking about the parser',
    'The reasoning is in docs/notes.md',
    'The screen reads: esc to cancel',
    'Press Ctrl+C to interrupt it when you are done',
    '◉ Working ctrl+c interrupt'
  ])('rests after an answer even as the welcome picture moves: %s', (answer) => {
    const c = clock()
    const s = new StatusTracker('copilot', 'hooks', { now: c.now })
    s.onInput('hello\r')
    for (let i = 0; i < 12; i++) {
      c.advance(1000)
      const frame = i % 2 ? '█ ▘▝ ▐' : ' ▘▝ █'
      s.onOutput(`\x1b[5;6H${frame}`)
      s.onScreen(`${frame}\n${answer}\n/tmp/project\n${wideInput}`)
      s.tick()
    }
    expect(s.get().state).toBe('idle')
  })

  it('waits at the unsigned account picker, not at an answer quoting it', () => {
    const s = new StatusTracker('copilot', 'hooks')
    const login = 'What account do you want to log into?\n❯ 1. GitHub.com\n  2. GitHub Enterprise Cloud with data residency (*.ghe.com)\n↑/↓ to navigate · enter to select'
    s.onInput('/login\r')
    s.onScreen(login)
    expect(s.get().state).toBe('waiting')
    s.onInput('\x1b')
    s.onScreen(`${login}\n${input}`)
    expect(s.get().state).not.toBe('waiting')
  })

  it('does not read a quoted question above a draft as a permission request', () => {
    const s = new StatusTracker('copilot', 'hooks')
    s.onScreen(`The program asks (y/n)\n${wideInput.replace('┃', '┃ draft')}`)
    expect(s.get().state).not.toBe('waiting')
  })

  it('does not take the copilot welcome picture that never stops moving for work', () => {
    const c = clock()
    const s = new StatusTracker('copilot', 'hooks', { now: c.now, quietAfterMs: 8000 })
    s.onInput('hello\r')
    for (const frame of ['█ ▘▝ ▐', ' ▘▝ █', '╴╶', '  ']) {
      c.advance(1000)
      s.onOutput(`\x1b[5;6H${frame}`)
      s.onScreen(`${frame}\n${wideInput}`)
    }
    c.advance(4000)
    expect(s.tick()).toMatchObject({ state: 'idle', reason: 'at its input box' })
    s.onOutput('\x1b[7;6H▘▝')
    s.onScreen(`▘▝\n${wideInput}`)
    expect(s.get().state).toBe('idle')
  })
})

describe('StatusTracker: question words inside an answer', () => {
  const boxes: Array<[('claude' | 'qwen'), string]> = [
    ['claude', `${'─'.repeat(80)}\n❯\n${'─'.repeat(80)}\n  ? for shortcuts`],
    ['qwen', `  ${'─'.repeat(76)}\n  >   Type your message or @path/to/file\n  ${'─'.repeat(76)}`]
  ]

  it.each(boxes)('%s: its open input box below proves the question is over', (agent, box) => {
    const s = new StatusTracker(agent, agent === 'claude' ? 'hooks' : 'output')
    if (agent === 'claude') s.onHook('UserPromptSubmit', {})
    else s.onInput('do the task\r')
    s.onScreen(`The prompt I saw was: Do you want to proceed?\nI answered it already.\n${box}`)
    expect(s.get().state).toBe('working')
  })

  it.each([
    ['claude', '⏺'],
    ['qwen', '◆︎']
  ] as Array<[('claude' | 'qwen'), string]>)('%s: answer words behind its answer mark are not a question', (agent, mark) => {
    const s = new StatusTracker(agent, agent === 'claude' ? 'hooks' : 'output')
    if (agent === 'claude') s.onHook('UserPromptSubmit', {})
    else s.onInput('do the task\r')
    s.onScreen(`${mark} Do you want to proceed? That is what the program would ask. Press enter to continue is another one.`)
    expect(s.get().state).toBe('working')
  })
})

describe('StatusTracker: Codex with notify', () => {
  it('uses screen busy markers and notify for the end of a turn', () => {
    const c = clock()
    const s = new StatusTracker('codex', 'notify', { now: c.now })
    s.onScreen('• Working (3s • esc to interrupt)')
    expect(s.get().state).toBe('working')
    s.onHook('notify', { type: 'agent-turn-complete' })
    expect(s.get().state).toBe('idle')
    s.onInput('fix the tests\r')
    expect(s.get().state).toBe('working')
    s.onScreen('Allow command? (y/n)')
    expect(s.get().state).toBe('waiting')
  })
})

describe('StatusTracker: agents with output only', () => {
  it('does not treat the startup banner as work, then goes quiet', () => {
    const c = clock()
    const s = new StatusTracker('grok', 'output', { now: c.now, quietAfterMs: 8000 })
    s.onOutput('Welcome to the agent\r\n> ')
    expect(s.get().state).toBe('starting')
    c.advance(8000)
    s.tick()
    expect(s.get().state).toBe('quiet')
  })

  it('counts output after a submit as work and silence as quiet, never done', () => {
    const c = clock()
    const s = new StatusTracker('grok', 'output', { now: c.now, quietAfterMs: 8000 })
    s.onInput('add a test\r')
    expect(s.get().state).toBe('working')
    c.advance(1000)
    s.onOutput('Reading files...\r\n')
    expect(s.get().state).toBe('working')
    c.advance(9000)
    s.tick()
    expect(s.get().state).toBe('quiet')
    s.onScreen('Overwrite package.json? [y/N]')
    expect(s.get().state).toBe('waiting')
  })

  it('does not fall back to needs-you once a question was answered', () => {
    const s = new StatusTracker('grok', 'output')
    s.onScreen('Overwrite package.json? (y/n) ', 0)
    expect(s.get().state).toBe('waiting')
    s.onInput('y\r')
    expect(s.get().state).toBe('working')
    s.onScreen('Overwrite package.json? (y/n) y\n', 1)
    expect(s.get().state).toBe('working')
    s.onScreen('Overwrite package.json? (y/n) y\nOverwriting.\n⠋ Reading the project… (1s, esc to interrupt)', 2)
    expect(s.get().state).toBe('working')
    s.onScreen('Overwrite package.json? (y/n) y\nOverwriting.\n✓ Finished.\n> ', 3)
    expect(s.get().state).toBe('idle')
    s.onScreen('Overwrite package.json? (y/n) y\nOverwriting.\n✓ Finished.\n> \nOverwrite package.json? (y/n) ', 4)
    expect(s.get().state).toBe('waiting')
  })

  it('shows ready when the agent is back at a bare prompt after working', () => {
    const c = clock()
    const s = new StatusTracker('grok', 'output', { now: c.now })
    s.onScreen('Welcome\n> ')
    expect(s.get().state).toBe('idle')
    expect(s.get().reason).toBe('at its prompt')
    s.onInput('do it\r')
    s.onScreen('do it\n⠋ Editing files… (2s, esc to interrupt)')
    expect(s.get().state).toBe('working')
    s.onScreen('do it\n✓ Finished.\n> ')
    expect(s.get().state).toBe('idle')
  })

  it('goes to work with the echo of a key as with any output, but does not say so until there is more', () => {
    const c = clock()
    const s = new StatusTracker('grok', 'output', { now: c.now, quietAfterMs: 8000 })
    s.onInput('go\r')
    expect([s.shown().state, s.onlyAnswersKeys()]).toEqual(['working', false])
    s.onScreen('done\n> ')
    for (const state of ['idle', 'quiet']) {
      expect(s.shown().state).toBe(state)
      s.onInput('n')
      c.advance(300)
      expect(s.onOutput('n')?.state).toBe('working')
      expect([s.shown().state, s.shown().reason, s.onlyAnswersKeys()]).toEqual(['quiet', 'answers what you type', true])
      // It goes on after the last key: that is the agent.
      c.advance(900)
      expect(s.onOutput('Reading files')?.state).toBe('working')
      expect([s.shown().state, s.onlyAnswersKeys()]).toEqual(['working', false])
      c.advance(8000)
      s.tick()
    }
    // A click into the pane or another size may only make the program draw itself again.
    s.onInput('')
    s.onOutput('the same screen')
    expect([s.get().state, s.shown().state]).toEqual(['working', 'quiet'])
    // After an Enter whatever it prints is work, however soon.
    expect(s.onInput('\r')?.state).toBe('working')
    expect(s.shown().state).toBe('working')
  })

  it('says at once what the screen says while it answers keys', () => {
    for (const [screen, state] of [['Allow command? (y/n)', 'waiting'], ['Working (3s, esc to interrupt)', 'working'], ['done\n> ', 'idle']] as const) {
      const s = new StatusTracker('grok', 'output')
      s.onInput('go\r')
      s.onScreen('done\n> ')
      s.onInput('y')
      s.onOutput('y')
      expect(s.shown().state).toBe('quiet')
      s.onScreen(screen)
      expect([s.get().state, s.shown().state, s.onlyAnswersKeys()]).toEqual([state, state, false])
    }
  })

  it('ignores escape-only chunks such as cursor blinks', () => {
    const c = clock()
    const s = new StatusTracker('grok', 'output', { now: c.now, quietAfterMs: 8000 })
    s.onInput('go\r')
    c.advance(9000)
    s.onOutput('\x1b[?25l\x1b[?25h')
    s.tick()
    expect(s.get().state).toBe('quiet')
  })
})

describe('StatusTracker: usage limit', () => {
  it('waits with the reset label when the agent said when it resets', () => {
    const s = new StatusTracker('claude', 'output')
    s.onInput('fix the tests\r')
    expect(s.get().state).toBe('working')
    const status = s.onLimit('resets 6:30 PM')
    expect(status?.state).toBe('waiting')
    expect(s.get().reason).toBe('hit its usage limit (resets 6:30 PM)')
  })

  it('waits without a label when the agent gave no reset time', () => {
    const s = new StatusTracker('claude', 'output')
    s.onInput('fix the tests\r')
    expect(s.onLimit('')?.state).toBe('waiting')
    expect(s.get().reason).toBe('hit its usage limit')
  })

  it('keeps the pane waiting while the limit line is still on screen', () => {
    const c = clock()
    const s = new StatusTracker('claude', 'output', { now: c.now })
    // The session manager reads the screen first, then reports the limit it found.
    s.onScreen('Claude usage limit reached. Your limit will reset 3am\n> ')
    expect(s.onLimit('resets 3am')?.state).toBe('waiting')
    expect(s.get().reason).toBe('hit its usage limit (resets 3am)')
    // New output would clear a question, so the caller reports the limit again.
    s.onScreen('Claude usage limit reached. Your limit will reset 3am\nReading files\n> ')
    expect(s.onLimit('resets 3am')?.state).toBe('waiting')
    expect(s.get().reason).toBe('hit its usage limit (resets 3am)')
  })

  it('works again once the limit line scrolled away', () => {
    const s = new StatusTracker('claude', 'output')
    s.onLimit('resets 3am')
    expect(s.get().state).toBe('waiting')
    s.onScreen('Reading files… (2s, esc to interrupt)')
    expect(s.get().state).toBe('working')
  })

  it('does nothing once the process has exited', () => {
    const s = new StatusTracker('claude', 'output')
    s.onExit(0)
    expect(s.onLimit('resets 6:30 PM')).toBeNull()
    expect(s.get().state).toBe('done')
  })
})

describe('StatusTracker: exit', () => {
  it('ends as done or failed and then ignores everything', () => {
    const ok = new StatusTracker('claude', 'hooks')
    expect(ok.onExit(0).state).toBe('done')
    expect(ok.onHook('Stop', {})).toBeNull()
    const bad = new StatusTracker('codex', 'notify')
    expect(bad.onExit(1).state).toBe('failed')
    const killed = new StatusTracker('shell', 'output')
    expect(killed.onExit(null).reason).toBe('process was stopped')
  })
})
