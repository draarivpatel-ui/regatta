// Panes that come back after a restart, when a start goes wrong: crashes, too many panes and a file that cannot be read.

import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launch } from './lib.mjs'

export default async function panesReturnStarts() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'regatta-e2e-starts-')))
  const profile = join(base, 'profile')
  const file = join(profile, 'regatta-panes.json')
  const pane = (agent) => ({ agent, cwd: base, worktree: null, branch: null, account: agent === 'claude' ? 'claude:system' : null, chat: null, lastUsed: 1, setupDone: true })
  const plant = (panes) => writeFileSync(file, JSON.stringify({ version: 1, layout: null, panes }), { mode: 0o600 })
  const saved = () => JSON.parse(readFileSync(file, 'utf8')).panes
  const files = () => readdirSync(profile).filter((name) => name.startsWith('regatta-panes')).join()

  /** The checks of each start. A check made after its app was closed still lands in its list. */
  const results = []
  const open = (name) => launch(`panes-return-${name}`, { cwd: base, profile })
  const quit = async (t) => void results.push(await t.close())
  /** Ends the app the way a crash does. */
  const kill = async (t) => {
    const gone = new Promise((resolve) => t.app.process().once('exit', resolve))
    t.app.process().kill('SIGKILL')
    await gone
    await quit(t)
  }
  /** Whether so many panes are in the grid, all of them waiting. */
  const shows = (t, n) =>
    t.win
      .waitForFunction((count) => document.querySelectorAll('[data-testid=returned-pane]').length === count && !document.querySelector('[data-testid=pane]'), n, { timeout: 8000 })
      .then(() => true)
      .catch(() => false)
  const noteText = (t) => t.win.locator('[data-testid=return-notice]').innerText({ timeout: 5000 }).catch(() => '')
  // The window has said by then that it showed the panes.
  const drawn = (t) => t.win.waitForTimeout(900)

  try {
    let t = await open('on')
    await t.win.evaluate(() => window.regatta.invoke('prefs:set', { returnPanes: true }))
    await quit(t)

    plant([pane('claude'), pane('shell'), pane('gemini')])
    for (const n of [1, 2]) {
      t = await open(`crash-${n}`)
      t.check(`start ${n} brings the panes`, await shows(t, 3))
      await kill(t)
      t.check('a crash leaves the file whole', saved().length === 3)
    }
    t = await open('third')
    await t.step('third', async () => {
      const notice = t.win.locator('[data-testid=return-notice]')
      await notice.waitFor({ timeout: 5000 })
      t.check('the third start opens empty and says why', (await shows(t, 0)) && (await t.win.locator('[data-testid=empty-card]').count()) === 1 && (await notice.innerText()).includes('Regatta closed twice while opening your panes, so it left them out this time.'))
      await t.shot('third')
      await t.win.click('[data-testid=return-again]')
      t.check('Try again brings them back', (await shows(t, 3)) && (await notice.count()) === 0)
      await drawn(t)
    })
    await quit(t)
    t.check('and they stay', saved().length === 3 && files() === 'regatta-panes.json', files())

    const count = join(profile, 'regatta-panes-start.json')
    const failed = () => JSON.parse(readFileSync(count, 'utf8')).windows
    // A window that was only slow is fine again once it answers, and so is a quit right after the panes came.
    t = await open('slow')
    await shows(t, 3)
    const tell = (event) => t.app.evaluate(({ BrowserWindow }, name) => void BrowserWindow.getAllWindows()[0].emit(name), event)
    await tell('unresponsive')
    t.check('a window that does not answer is noted', failed() === 1)
    await tell('responsive')
    t.check('and not any more when it answers', failed() === 0)
    await quit(t)
    t.check('that was a good start', !existsSync(count))

    // The window goes blank and the person quits: that is no good start.
    for (const n of [1, 2]) {
      t = await open(`blank-${n}`)
      await shows(t, 3)
      await t.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.forcefullyCrashRenderer())
      await new Promise((resolve) => setTimeout(resolve, 500))
      await quit(t)
      t.check('a window that crashed leaves the start counted, also after a normal quit', existsSync(count) && failed() === n && saved().length === 3, files())
    }
    t = await open('after-blank')
    const note = t.win.locator('[data-testid=return-notice]')
    await note.waitFor({ timeout: 5000 })
    t.check('the note says that it was the window', (await note.innerText()).includes('The window stopped working twice with your panes in it, so Regatta left them out this time.'))
    t.check('its button only closes it, as there is no older list', (await t.win.locator('[data-testid=return-notice-close]').innerText()) === 'Close')
    await t.win.click('[data-testid=return-notice-close]')
    t.check('closing the note keeps the file', (await note.waitFor({ state: 'detached', timeout: 5000 }).then(() => true, () => false)) && files().includes('regatta-panes.aside.json') && !existsSync(count), files())
    await quit(t)

    plant([...Array.from({ length: 18 }, () => pane('shell')), { ...pane('shell'), cwd: '/a/../b' }])
    t = await open('many')
    t.check('a pane that could not be kept is said to be so', (await noteText(t)).includes('1 pane from last time could not be kept.'))
    t.check('of 18 panes the grid shows 16 and the Fleet all', (await shows(t, 16)) && (await t.win.locator('[data-testid=fleet-returned-row]').count()) === 18)
    t.check('and no terminal was made for them', (await t.win.locator('.xterm').count()) === 0 && (await t.win.evaluate(() => window.regatta.invoke('session:list'))).length === 0)
    await drawn(t)
    await quit(t)

    writeFileSync(file, '{"version":1,"pan')
    t = await open('broken')
    t.check('a file that cannot be read is said to be so, and kept', (await t.win.locator('[data-testid=return-notice]').innerText()).includes('Your panes from last time could not be read.') && readFileSync(join(profile, 'regatta-panes.aside-2.json'), 'utf8') === '{"version":1,"pan')
    t.check('the button of the note says that older saves go with it', (await t.win.locator('[data-testid=return-notice-close]').innerText()) === 'Close and remove older saves')
    await t.win.evaluate(() => window.regatta.invoke('prefs:set', { returnPanes: false }))
    t.check('turned off, every file of it is gone', files() === '', files())
    await quit(t)
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
  return results.flat()
}
