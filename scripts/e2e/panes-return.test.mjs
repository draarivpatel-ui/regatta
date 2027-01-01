// Panes that come back after a restart: off is as it was, on brings them back without starting anything, and a press starts one.
// Every agent here is a stand-in that writes down each call and every byte it gets.

import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launch, makeWorld, removeWorld, repo } from './lib.mjs'

const AGENT = `
const { appendFileSync, mkdirSync, writeFileSync } = require('node:fs')
const { spawnSync } = require('node:child_process')
const [log, name, ...args] = process.argv.slice(2)
appendFileSync(log + '/calls', JSON.stringify([name, ...args]) + '\\n')
if (args[0] === '--version') { console.log('0.0.0'); process.exit(0) }
const resumed = args[args.findIndex((a) => a === '--resume' || a === 'resume') + 1]
let choosing = args[0] === 'resume' && resumed.startsWith('-')
let chat = !choosing && args.some((a) => a === '--resume' || a === 'resume') ? resumed : null
if (chat && require('node:fs').existsSync(log + '/gone-' + name)) { console.log('No saved session found with ID ' + chat); process.exit(1) }
const send = (command, payload) => spawnSync('/bin/sh', ['-c', command], { input: JSON.stringify(payload) })
const settings = args.includes('--settings') ? JSON.parse(args[args.indexOf('--settings') + 1]) : null
const hook = (event, more) => settings && send(settings.hooks[event][0].hooks[0].command, { hook_event_name: event, session_id: chat, ...more })
if (settings) { const source = chat ? 'resume' : 'startup'; chat ||= require('node:crypto').randomUUID(); hook('SessionStart', { source }) }
if (name === 'codex' && !chat) {
  const now = new Date(), hex = now.getTime().toString(16).padStart(12, '0')
  chat = hex.slice(0, 8) + '-' + hex.slice(8) + '-7000-8000-000000000001'
  const day = process.env.HOME + '/.codex/sessions/' + [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('/')
  mkdirSync(day, { recursive: true })
  writeFileSync(day + '/rollout-x-' + chat + '.jsonl', JSON.stringify({ type: 'session_meta', payload: { id: chat, source: 'cli' } }) + '\\n')
}
process.stdin.setRawMode?.(true)
if (require('node:fs').existsSync(log + '/mouse')) process.stdout.write('\\x1b[?1000h\\x1b[?1002h\\x1b[?1003h\\x1b[?1006h\\x1b]8;;https://example.com/boats\\x07boats\\x1b]8;;\\x07\\r\\n')
let line = ''
process.stdout.write(choosing ? 'Resume a previous session\\r\\n' : name + (resumed && chat === resumed ? ' continues ' + chat : ' is new') + '\\r\\n> ')
process.stdin.on('data', (data) => {
  appendFileSync(log + '/bytes', JSON.stringify([name, String(data)]) + '\\n')
  process.stdout.write(String(data).replace(/\\r/g, '\\r\\n'))
  line += data
  if (!line.includes('\\r')) return
  const quiet = line.startsWith('/new') || choosing
  if (choosing) process.stdout.write('the chat that was picked\\r\\n> ')
  choosing = false
  line = ''
  if (quiet) return
  hook('UserPromptSubmit', { prompt: 'words' })
  hook('Stop')
  const notify = args.find((a) => a.startsWith('notify='))
  if (notify) { const [command, ...rest] = JSON.parse(notify.slice(7)); spawnSync(command, [...rest, JSON.stringify({ type: 'agent-turn-complete', 'thread-id': chat, 'last-assistant-message': 'words' })]) }
  process.stdout.write('done\\r\\n> ')
})
`

export default async function panesReturn() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'regatta-e2e-return-')))
  const at = (...parts) => join(base, ...parts)
  const [profile, log, shop, notes, api] = ['profile', 'log', 'shop', 'notes', 'api'].map((name) => (mkdirSync(at(name)), at(name)))
  // One home for all starts, with the usual stand-ins behind our own.
  const { world, env: worldEnv } = makeWorld()
  mkdirSync(at('bin'))
  writeFileSync(at('agent.cjs'), AGENT)
  for (const name of ['claude', 'codex', 'gemini', 'mine']) {
    writeFileSync(at('bin', name), `#!/bin/sh\nexec node "${at('agent.cjs')}" "${log}" ${name} "$@"\n`)
    chmodSync(at('bin', name), 0o755)
  }
  for (const args of [['init', '-q', '-b', 'main'], ['commit', '-qm', 'first', '--allow-empty']]) execFileSync('git', args, { cwd: api })
  const env = { ...worldEnv, PATH: `${at('bin')}:${worldEnv.PATH}` }

  const file = join(profile, 'regatta-panes.json')
  const count = join(profile, 'regatta-panes-start.json')
  const saved = () => JSON.parse(readFileSync(file, 'utf8')).panes
  const lines = (name) => (existsSync(join(log, name)) ? readFileSync(join(log, name), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [])
  /** Every start of an agent that was more than the question for its version. */
  const starts = () => lines('calls').filter((call) => call[1] !== '--version')
  const others = () => (existsSync(join(world, 'standins.log')) ? readFileSync(join(world, 'standins.log'), 'utf8') : '').split('\n').filter((line) => line && !/ --?version$/.test(line))
  const stamp = (path) => `${statSync(path).mtimeMs} ${readFileSync(path, 'utf8')}`

  /** The checks of each start. A check made after its app was closed still lands in its list. */
  const results = []
  /** Opens the app with the same app data, home and folders as before. */
  const open = (name) => launch(`panes-return-${name}`, { cwd: api, profile, env })
  const quit = async (t) => void results.push(await t.close())
  const shown = (t) => t.win.locator('[data-testid=pane-grid] > section').evaluateAll((panes) => panes.map((p) => `${p.dataset.testid === 'pane' ? 'live' : p.dataset.kind} ${p.querySelector('header .font-mono:not([title])')?.textContent}`))
  const returned = (t, i) => t.win.locator('[data-testid=returned-pane]').nth(i)
  const create = (t, opts) => t.win.evaluate((o) => window.regatta.invoke('session:create', { cols: 80, rows: 24, ...o }), opts)
  const sessions = (t) => t.win.evaluate(() => window.regatta.invoke('session:list'))
  const until = async (t, ok, ms = 10000) => {
    for (const end = Date.now() + ms; Date.now() < end; await t.win.waitForTimeout(50)) if (await ok()) return true
    return false
  }
  /** The window has said by then that it showed the panes. */
  const drawn = (t) => t.win.waitForTimeout(900)

  try {
    let t = await open('off')
    await t.step('off', async () => {
      await t.close()
      const planted = JSON.stringify({ version: 1, layout: null, panes: [{ agent: 'claude', cwd: shop, worktree: null, branch: null, account: 'claude:system', chat: null, lastUsed: 1, setupDone: true }] })
      writeFileSync(file, planted, { mode: 0o600 })
      writeFileSync(count, '{"starts":2}', { mode: 0o600 })
      const before = [file, count].map(stamp).join()
      t = await open('off-planted')
      await t.win.waitForTimeout(1500)
      t.check('off: the app opens empty, whatever lies in its folder', (await t.win.locator('[data-testid=empty-card]').count()) === 1 && (await shown(t)).length === 0)
      t.check('off: no word about it either', (await t.win.locator('[data-testid=return-notice]').count()) === 0)
      await t.startAgent('Terminal')
      await t.win.waitForTimeout(800)
      await quit(t)
      t.check('off: both files keep their bytes and times', [file, count].map(stamp).join() === before)
      t.check('off: agents are only asked for their version', starts().length === 0 && others().length === 0, JSON.stringify([starts(), others()]))
      rmSync(file)
      rmSync(count)
    })

    // One pane of each kind, in four folders.
    t = await open('first')
    await t.step('turning it on', async () => {
      await t.win.evaluate((project) => window.regatta.invoke('prefs:set', { projectSetupCommands: { [project]: 'echo ran >> "$HOME/setup-ran"; exit 0' } }), api)
      await t.win.evaluate((command) => window.regatta.invoke('agents:saveCustom', { name: 'My Agent', command, args: ['--key', 'key-in-an-argument'] }), at('bin', 'mine'))
      await t.win.keyboard.press('Meta+,')
      const toggle = t.win.locator('[data-testid=pref-return-panes]')
      await toggle.waitFor({ timeout: 5000 })
      t.check('the setting is off until it is turned on', (await toggle.getAttribute('aria-checked')) === 'false')
      await toggle.click()
      await t.win.waitForFunction(() => document.querySelector('[data-testid=pref-return-panes]')?.getAttribute('aria-checked') === 'true', null, { timeout: 5000 })
      await t.win.keyboard.press('Escape')
      const agents = await t.win.evaluate(() => window.regatta.invoke('agents:list'))
      const mine = agents.find((a) => a.kind.startsWith('custom:')).kind
      await create(t, { agent: 'claude', cwd: shop })
      await create(t, { agent: 'codex', cwd: notes })
      await create(t, { agent: mine, cwd: shop })
      await create(t, { agent: 'shell', cwd: notes })
      await create(t, { agent: 'gemini', isolate: true })
      await until(t, () => starts().length === 4)
      for (const i of [0, 1, 2]) await t.typeInto(i, 'words of a prompt')
      t.check('the chats of Claude Code and Codex are saved after a prompt', await until(t, () => existsSync(file) && saved().filter((p) => p.chat).length === 2))
      await t.win.click('[data-testid=layout-button]')
      await t.win.click('[data-testid=layout-nine]')
      await t.win.waitForTimeout(700)
    })
    await quit(t)
    const panes = saved()
    t.check('a normal quit leaves all panes in the file', panes.map((p) => p.agent.replace(/:.*/, '')).join() === 'claude,codex,custom,shell,gemini', panes.map((p) => p.agent).join())
    t.check('the file is for this person only and holds no secret and no text', (statSync(file).mode & 0o777) === 0o600 && !/words|key-in|setup-ran|notify|\/bin\//.test(readFileSync(file, 'utf8')))
    t.check('after a normal quit no start is counted', !existsSync(count))
    const lane = panes[4].worktree
    const calls = starts().length
    const bytes = lines('bytes').length
    const setups = readFileSync(join(worldEnv.HOME, 'setup-ran'), 'utf8')
    const places = ['chat claude', 'chat codex', 'new my-agent', 'terminal shell', 'unused gemini']

    t = await open('back')
    await t.step('back', async () => {
      await until(t, async () => (await shown(t)).length === 5)
      t.check('all panes are in their old places', (await shown(t)).join() === places.join(), (await shown(t)).join())
      t.check('and so is the layout', (await t.win.locator('[data-testid=pane-grid]').getAttribute('data-layout')) === 'nine')
      t.check('each says its folder', (await returned(t, 1).locator('header').innerText()).includes('notes'))
      t.check('the chat warns before the press', /^Last used today, .*\. A saved goal or timed task may start again and count toward your usage limit\.$/.test(await returned(t, 0).locator('[data-testid=returned-line]').innerText()))
      t.check('they are listed in the Fleet, but not as agents that run', (await t.win.locator('[data-testid=fleet-returned-row]').count()) === 5 && /^No agents running$/.test(await t.win.locator('[data-testid=fleet-sidebar] .truncate.border-b').innerText()))
      const read = await returned(t, 0).evaluate((pane) => {
        const button = pane.querySelector('[data-testid=returned-start]')
        const line = document.getElementById(button.getAttribute('aria-describedby'))
        return [pane.getAttribute('aria-label'), button.getAttribute('aria-label'), line?.textContent, line?.getAttribute('aria-live')]
      })
      t.check('a screen reader says the pane, and the warning with the button', read[0] === 'Claude Code, shop, from last time' && read[1] === 'Continue chat, Claude Code, shop' && /usage limit\.$/.test(read[2] ?? '') && read[3] === 'polite', JSON.stringify(read))
      t.check('no button has the focus', await t.win.evaluate(() => document.activeElement?.tagName !== 'BUTTON'))
      await t.shot('back')

      const focused = () => t.win.evaluate(() => [...document.querySelectorAll('[data-testid=returned-pane]')].findIndex((p) => p.dataset.focused === 'true'))
      const from = await focused()
      await t.win.keyboard.press('Meta+]')
      t.check('Cmd+] goes on to the next one', from === 4 && (await focused()) === 0)
      await t.win.keyboard.press('Enter')
      await t.win.keyboard.type('x\n')
      await t.win.keyboard.press('Meta+Enter')
      t.check('one of them can fill the grid', (await shown(t)).join() === places[0] && (await t.win.locator('[data-testid=pane-grid]').getAttribute('data-maximized')) !== '')
      await t.win.keyboard.press('Meta+Enter')
      t.check('and goes back to its place', (await shown(t)).join() === places.join())
      // The key goes down somewhere else and is still held when the button gets the focus.
      await returned(t, 0).locator('[data-testid=returned-start]').focus()
      await t.win.evaluate(() => {
        const button = document.activeElement
        for (let i = 0; i < 5; i++) if (button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true }))) button.click()
      })
      await t.win.waitForTimeout(10000)
      t.check('10 seconds later nothing runs', (await sessions(t)).length === 0)
      t.check('no agent was started and none got a byte', starts().length === calls && lines('bytes').length === bytes && others().length === 0, JSON.stringify(starts().slice(calls)))
      t.check('no setup command ran', readFileSync(join(worldEnv.HOME, 'setup-ran'), 'utf8') === setups)
    })
    await quit(t)
    const same = () => JSON.stringify(saved()) === JSON.stringify(panes)
    t.check('nothing pressed, quit: the file is the same', same())
    t = await open('back-again')
    await drawn(t)
    t.check('opened again they are all back again', (await shown(t)).join() === places.join())
    await t.step('a second start', async () => {
      const before = stamp(file)
      const second = spawn(createRequire(import.meta.url)('electron'), ['.'], { cwd: repo, env: await t.app.evaluate(() => ({ ...process.env })), stdio: 'ignore' })
      await new Promise((resolve) => second.once('exit', resolve))
      t.check('a second start changes no file and no pane', stamp(file) === before && (await shown(t)).join() === places.join())
    })
    await quit(t)
    t.check('and after that quit too', same())

    // What is not there any more.
    renameSync(shop, at('shop-moved'))
    rmSync(join(lane, '.git'))
    writeFileSync(join(log, 'gone-codex'), '')
    t = await open('press')
    await t.step('press', async () => {
      const kinds = ['no-folder claude', 'chat codex', 'no-folder my-agent', 'terminal shell', 'no-project gemini']
      t.check('a folder that is gone is said to be gone, and a disconnected worktree is said to be disconnected', await until(t, async () => (await shown(t)).join() === kinds.join()), (await shown(t)).join())
      await returned(t, 0).locator('[data-testid=returned-start]').click()
      await t.win.waitForTimeout(300)
      t.check('looking again starts nothing', starts().length === calls && (await shown(t))[0] === kinds[0])
      renameSync(at('shop-moved'), shop)
      await returned(t, 0).locator('[data-testid=returned-start]').click()
      t.check('once the folder is back, its panes can go on', await until(t, async () => (await shown(t)).join() === [...places.slice(0, 4), kinds[4]].join()), (await shown(t)).join())

      await returned(t, 0).locator('[data-testid=returned-start]').dblclick()
      await until(t, async () => (await shown(t))[0] === 'live claude')
      await t.win.waitForTimeout(2000)
      const [claude, ...more] = starts().slice(calls)
      t.check('a double click starts one agent, with its chat', more.length === 0 && claude?.[1] === '--resume' && claude[2] === panes[0].chat, JSON.stringify([claude?.slice(0, 3), more.length]))
      t.check('the Fleet counts the one that runs', (await t.win.locator('[data-testid=fleet-sidebar] .truncate.border-b').innerText()) === '1 agent running')
      t.check('it stands in its old place', (await shown(t))[0] === 'live claude' && (await sessions(t)).length === 1)
      t.check('nobody typed a word to it', lines('bytes').length === bytes, JSON.stringify(lines('bytes').slice(bytes)))

      // A chat that is not there any more: the agent says so, and Restart opens a new one.
      await returned(t, 0).locator('[data-testid=returned-start]').click()
      await t.waitForState(1, 'failed')
      t.check('Codex says that its chat is gone', (await t.textOf(1)).includes('No saved session found'))
      await t.pane(1).locator('button', { hasText: 'Restart' }).click()
      t.check('Restart opens a new chat', await until(t, () => starts().length === calls + 3) && !starts().at(-1).includes('resume'), JSON.stringify(starts().at(-1).slice(0, 2)))
      rmSync(join(log, 'gone-codex'))

      const agents = await t.win.evaluate(() => window.regatta.invoke('agents:list'))
      await t.win.evaluate((id) => window.regatta.invoke('agents:removeCustom', id), agents.find((a) => a.kind.startsWith('custom:')).kind)
      t.check('an agent that was removed says so and has no button', await until(t, async () => (await shown(t)).some((p) => p.startsWith('no-agent'))) && (await t.win.locator('[data-kind=no-agent] [data-testid=returned-start]').count()) === 0)
      await t.win.locator('[data-kind=no-agent] [aria-label="Close pane"]').click()
      t.check('it can be closed', await until(t, async () => !(await shown(t)).some((p) => p.startsWith('no-agent'))))
      await t.win.waitForTimeout(700)
    })
    await quit(t)
    t.check('a chat that went on is still known, though nothing was typed', saved()[0].chat === panes[0].chat)

    // After a command in Codex nobody knows its chat, so the person picks it in Codex's own list.
    const last = saved().findIndex((p) => p.agent === 'codex')
    t = await open('command')
    await t.step('a command in Codex', async () => {
      await returned(t, last).locator('[data-testid=returned-start]').click()
      await until(t, async () => (await shown(t))[last] === 'live codex' && (await t.textOf(0)).includes('codex is new'))
      await t.typeInto(0, 'words of a prompt')
      t.check('the chat of Codex is known after a turn', await until(t, () => saved()[last].chat !== null))
      await t.typeInto(0, '/new')
      await t.typeInto(0, 'words of a prompt')
      t.check('and not any more after a command, also when a turn ends', await until(t, () => saved()[last].unsure === true) && (await t.win.waitForTimeout(900), saved()[last].chat === null))
    })
    await quit(t)
    t = await open('choose')
    await t.step('choosing the chat', async () => {
      const button = returned(t, last).locator('[data-testid=returned-start]')
      t.check('the pane says why it does not know the chat', (await returned(t, last).locator('[data-testid=returned-line]').innerText()) === 'You may have opened another chat in this pane, so Regatta cannot tell which one was last. A saved goal or timed task may start again and count toward your usage limit.')
      t.check('and offers the list of Codex', (await button.innerText()) === 'Choose the chat in Codex')
      await t.shot('choose')
      const [calls, bytes] = [starts().length, lines('bytes').length]
      await button.click()
      t.check('the press opens the list, with no chat named', await until(t, async () => (await t.textOf(0)).includes('Resume a previous session')) && starts().length === calls + 1 && starts().at(-1)[1] === 'resume' && starts().at(-1)[2] === '-c', JSON.stringify(starts().at(-1).slice(0, 3)))
      await t.win.waitForTimeout(500)
      t.check('and nobody types a word to it', lines('bytes').length === bytes)
      await t.pane(0).locator('.xterm').click()
      for (const key of ['ArrowDown', 'ArrowUp', 'Enter']) await t.win.keyboard.press(key)
      await until(t, async () => (await t.textOf(0)).includes('the chat that was picked'))
      await t.typeInto(0, 'words of a prompt')
      t.check('the chat that was picked is known after its next turn', await until(t, () => saved()[last].chat !== null) && saved()[last].unsure === false)
    })
    await quit(t)

    // The real Codex takes clicks. The one that only gives its pane the keys must not cost it its chat.
    writeFileSync(join(log, 'mouse'), '')
    mkdirSync(at('click'))
    const chat = () => saved().find((p) => p.cwd === at('click') && p.agent === 'codex')
    const pane = (t, agent) => t.win.locator('[data-testid=pane]', { has: t.win.locator('header .font-mono', { hasText: agent }) }).locator('.xterm-screen')
    /** The clicks and drags an agent got since the last time, each by its button and whether it went down. */
    let read = 0
    const clicks = async (t, name) => {
      await t.win.waitForTimeout(500)
      const all = lines('bytes').slice(read)
      read += all.length
      return all.filter(([who]) => who === name).flatMap(([, data]) => [...data.matchAll(/\x1b\[<(\d+);\d+;\d+([Mm])/g)].map(([, button, end]) => button + end)).filter((click) => !/^(35|6\d)/.test(click)).join()
    }
    /** Gives the keys to the terminal pane, and then presses in the pane of the agent, at a place without a text. */
    const press = async (t, agent, { away = true, drag = false, button = 'left', x = 90, y = 60 } = {}) => {
      if (away) await pane(t, 'shell').click()
      await clicks(t, agent)
      const box = await pane(t, agent).boundingBox()
      await t.win.mouse.move(box.x + x, box.y + y)
      await t.win.mouse.down({ button })
      if (drag) await t.win.mouse.move(box.x + x + 60, box.y + y, { steps: 3 })
      await t.win.mouse.up({ button })
      return clicks(t, agent)
    }
    t = await open('click')
    await t.step('the first click', async () => {
      for (const id of saved().map((_, i) => i).reverse()) await returned(t, id).locator('[aria-label="Close pane"]').click()
      for (const agent of ['codex', 'claude', 'shell']) await create(t, { agent, cwd: at('click') })
      await until(t, async () => (await t.textOf(0)).includes('codex is new') && (await t.textOf(1)).includes('claude is new'))
      t.check('a click that gives Claude Code the keys goes on to it', (await press(t, 'claude')) === '0M,0m')
      t.check('one that gives them to Codex does not', (await press(t, 'codex')) === '')
      await t.win.keyboard.type('words of a prompt')
      await t.win.keyboard.press('Enter')
      t.check('and it did give them', await until(t, () => chat()?.chat))
      t.check('nor does it after the keys were somewhere else', (await press(t, 'codex')) === '')
      await t.win.waitForTimeout(700)
    })
    await quit(t)
    t = await open('second-click')
    await t.step('the second click', async () => {
      const button = returned(t, 0).locator('[data-testid=returned-start]')
      t.check('after a restart its chat can go on', (await button.innerText()) === 'Continue chat')
      await button.click()
      await until(t, async () => (await t.win.locator('[data-testid=returned-pane]').count()) === 2)
      await returned(t, 1).locator('[data-testid=returned-start]').click()
      await until(t, async () => (await t.textOf(0)).includes('codex continues ' + chat().chat))
      t.check('a click that gives it the keys is still kept', (await press(t, 'codex')) === '' && chat().chat !== null)
      t.check('the next one in the pane goes on to it', (await press(t, 'codex', { away: false })) === '0M,0m')
      t.check('and after that nobody knows its chat', await until(t, () => chat().unsure === true))
    })
    await quit(t)
    t = await open('drag')
    await t.step('a drag, the right button and the setting off', async () => {
      t.check('so it offers the list', (await returned(t, 0).locator('[data-testid=returned-start]').innerText()) === 'Choose the chat in Codex')
      await create(t, { agent: 'codex', cwd: at('click') })
      await returned(t, 0).locator('[aria-label="Close pane"]').click()
      await returned(t, 1).locator('[data-testid=returned-start]').click()
      await until(t, async () => (await t.pane(1).count()) === 1 && (await t.textOf(1)).includes('codex is new'))
      t.check('the right button goes on as before', (await press(t, 'codex', { button: 'right' })) === '2M,2m')
      t.check('a drag goes on in full', /^0M(,32M)+,0m$/.test(await press(t, 'codex', { drag: true })))
      await t.win.evaluate(() => window.regatta.invoke('prefs:set', { returnPanes: false }))
      t.check('with the setting off every click goes on', (await press(t, 'codex')) === '0M,0m')
    })
    await quit(t)
  } finally {
    removeWorld(world)
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
  return results.flat()
}
