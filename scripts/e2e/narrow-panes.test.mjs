// Pane headers: state, actions and close stay inside and clear of each other. Long sign-in names are measured every 2 px.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launch } from './lib.mjs'

const WIDTHS = Array.from({ length: 18 }, (_, i) => 180 + i * 20)


function fineWidths() {
  return Array.from({ length: 111 }, (_, i) => 340 + i * 2)
}

function transitionSummary(readings) {
  const first = (control) => readings.find((reading) => reading.controls[control])?.wanted ?? 'never'
  const badWidths = readings.filter((reading) => reading.missing.length > 0 || reading.outside.length > 0 || reading.overlaps.length > 0).map((reading) => reading.wanted)
  return `sign-in ${first('signin')}, budget ${first('budget')}, maximize ${first('maximize')}, plus ${first('plus')}, bad widths ${badWidths.length === 0 ? 'none' : badWidths.join(',')}`
}

function invoke(win, channel, ...args) {
  return win.evaluate(([c, a]) => window.regatta.invoke(c, ...a), [channel, args])
}

async function resizeToPaneWidth(t, selector, wanted) {
  let actual = 0
  for (let attempt = 0; attempt < 12; attempt++) {
    actual = await t.win.locator(selector).first().evaluate((pane) => pane.getBoundingClientRect().width)
    if (Math.abs(actual - wanted) <= 1.5) break
    const size = await t.app.evaluate(({ BrowserWindow }, pageUrl) => {
      const target = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL() === pageUrl)
      return target?.getSize() ?? [0, 0]
    }, t.win.url())
    await t.app.evaluate(({ BrowserWindow }, { pageUrl, width, height }) => {
      const target = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL() === pageUrl)
      target?.setSize(Math.max(180, Math.round(width)), height)
    }, { pageUrl: t.win.url(), width: size[0] + wanted - actual, height: Math.max(size[1], 620) })
    await t.win.waitForTimeout(100)
  }
  return actual
}

async function measurePane(t, selector, kind) {
  return t.win.locator(selector).first().evaluate((pane, paneKind) => {
    const header = pane.querySelector('header')
    const headerBox = header.getBoundingClientRect()
    const visible = (el) => {
      if (!el) return false
      const style = getComputedStyle(el)
      const box = el.getBoundingClientRect()
      return style.display !== 'none' && style.visibility !== 'hidden' && box.width > 0.5 && box.height > 0.5
    }
    const nameOf = (el) => el?.getAttribute('aria-label') || el?.getAttribute('data-testid') || el?.textContent?.trim().slice(0, 30) || el?.tagName || 'missing'
    const close = [...header.querySelectorAll('button[aria-label="Close pane"]')].filter(visible).at(-1) ?? null
    const actions = header.querySelector('button[aria-label="Pane actions"]')
    const returnedNeedsActions = paneKind === 'returned' && pane.getBoundingClientRect().width < 192
    const required = [
      ...(paneKind === 'returned' ? [] : [header.querySelector('[data-testid=status-chip]')]),
      ...(paneKind === 'returned' && !returnedNeedsActions ? [] : [actions]),
      close
    ]
    const missing = required.filter((el) => !visible(el)).map((el) => (el ? nameOf(el) : paneKind === 'returned' ? 'returned pane control' : 'required control'))
    const controls = [...header.querySelectorAll('button')].filter(visible)
    const outside = []
    const top = [...header.children].filter(visible)
    for (const el of [...top, ...controls]) {
      const box = el.getBoundingClientRect()
      if (box.left < headerBox.left - 1 || box.right > headerBox.right + 1) outside.push({ name: nameOf(el), left: box.left - headerBox.left, right: box.right - headerBox.right })
    }
    const compare = [...top, ...controls]
    const overlaps = []
    for (let a = 0; a < compare.length; a++) {
      for (let b = a + 1; b < compare.length; b++) {
        const one = compare[a]
        const other = compare[b]
        if (one.contains(other) || other.contains(one)) continue
        const x = one.getBoundingClientRect()
        const y = other.getBoundingClientRect()
        const across = Math.min(x.right, y.right) - Math.max(x.left, y.left)
        const down = Math.min(x.bottom, y.bottom) - Math.max(x.top, y.top)
        if (across > 1 && down > 1) overlaps.push(`${nameOf(one)} over ${nameOf(other)}`)
      }
    }
    const controlsVisible = {
      title: visible(header.querySelector('[data-testid=pane-title]')),
      elapsed: visible(header.querySelector('[data-testid=status-elapsed]')),
      budget: visible(header.querySelector('[data-testid^="pane-budget-"]')),
      signin: visible(header.querySelector('[data-testid=pane-account]')),
      project: visible(header.querySelector('[data-testid=pane-project]')),
      actions: visible(header.querySelector('button[aria-label="Pane actions"]')),
      maximize: visible(header.querySelector('button[aria-label="Maximize pane"],button[aria-label="Restore pane"]')),
      plus: visible(header.querySelector('[data-testid=pane-new-button]')),
      close: visible(close)
    }
    return {
      width: Math.round(pane.getBoundingClientRect().width),
      missing,
      outside,
      overlaps,
      controls: controlsVisible,
      state: pane.getAttribute('data-state') ?? pane.getAttribute('data-kind') ?? ''
    }
  }, kind)
}

export default async function narrowPanes() {
  const fixture = mkdtempSync(join(tmpdir(), 'regatta-e2e-narrow-panes-'))
  const project = join(fixture, 'project')
  const shopOne = join(fixture, 'client-one', 'shop')
  const shopTwo = join(fixture, 'client-two', 'shop')
  const profile = join(fixture, 'profile')
  for (const dir of [project, shopOne, shopTwo, profile]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(profile, 'regatta-settings.json'), JSON.stringify({ workspaceRoot: project, prefs: { welcomeSeen: true, returnPanes: true } }))
  const day = new Date()
  const dayKey = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`
  writeFileSync(join(profile, 'budgets.json'), JSON.stringify({ daily: { claude: 1 }, ledger: { [dayKey]: { claude: 2 } } }))
  writeFileSync(
    join(profile, 'regatta-panes.json'),
    JSON.stringify({ version: 1, layout: null, panes: [{ agent: 'shell', cwd: project, worktree: null, branch: null, account: null, chat: null, lastUsed: 1, setupDone: true }] }),
    { mode: 0o600 }
  )

  const t = await launch('narrow-panes', { cwd: project, profile })
  const { win } = t
  let results = []

  const prepareWindow = async () => {
    await t.app.evaluate(({ BrowserWindow }, pageUrl) => {
      const target = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL() === pageUrl)
      target?.setMinimumSize(180, 500)
    }, win.url())
  }

  const measureRange = async (selector, kind, label, shotPrefix = null) => {
    const readings = []
    for (const width of WIDTHS) {
      await resizeToPaneWidth(t, selector, width)
      const reading = await measurePane(t, selector, kind)
      reading.wanted = width
      readings.push(reading)
      if (shotPrefix && [180, 260, 420].includes(width)) await t.shot(`${shotPrefix}-${width}`)
    }
    const bad = readings.filter((reading) => Math.abs(reading.width - reading.wanted) > 2 || reading.missing.length > 0 || reading.outside.length > 0 || reading.overlaps.length > 0)
    t.check(label, bad.length === 0, JSON.stringify(bad.slice(0, 3)))
    return readings
  }

  const at = (readings, width) => readings.find((reading) => reading.wanted === width)
  const widthsAtLeast = (readings, width) => readings.filter((reading) => reading.wanted >= width)

  try {
    await prepareWindow()

    await t.step('a returning pane keeps its controls inside at every width', async () => {
      await win.waitForSelector('[data-testid=returned-pane]', { timeout: 10000 })
      const returned = await measureRange('[data-testid=returned-pane]', 'returned', 'a returning pane keeps its controls clear from 180 to 520 px', '01-returned-dark')
      t.check(
        'a returning pane keeps maximize and plus from 200 px as 0.1.16 did',
        widthsAtLeast(returned, 200).every((reading) => reading.controls.maximize && reading.controls.plus),
        JSON.stringify(returned.map((reading) => [reading.wanted, reading.controls]))
      )
      t.check(
        'the returned pane menu button appears only when the other buttons are gone',
        at(returned, 180).controls.actions && widthsAtLeast(returned, 200).every((reading) => !reading.controls.actions),
        JSON.stringify(returned.map((reading) => [reading.wanted, reading.controls.actions]))
      )
      const returnedId = await win.locator('[data-testid=returned-pane]').first().getAttribute('data-session')
      await invoke(win, 'session:remove', returnedId)
    })

    await t.step('a running pane in one project keeps its controls inside at every width', async () => {
      await invoke(win, 'session:create', { agent: 'fake', cols: 80, rows: 24, cwd: project })
      await win.waitForSelector('[data-testid=pane]', { timeout: 10000 })
      await t.typeInto(0, 'work on the project')
      await t.waitForState(0, 'working', 8000)
      const running = await measureRange('[data-testid=pane]', 'live', 'a running pane in one project keeps state, actions and close clear from 180 to 520 px', '02-running-dark')
      t.check(
        'elapsed time stays from 220 px in one project',
        widthsAtLeast(running, 220).every((reading) => reading.controls.elapsed),
        JSON.stringify(running.map((reading) => [reading.wanted, reading.controls.elapsed]))
      )
      t.check(
        'maximize and plus return where they fitted in 0.1.16',
        widthsAtLeast(running, 300).every((reading) => reading.controls.maximize) && widthsAtLeast(running, 360).every((reading) => reading.controls.plus),
        JSON.stringify(running.map((reading) => [reading.wanted, reading.controls.maximize, reading.controls.plus]))
      )
      const panes = await invoke(win, 'session:list')
      for (const session of panes) await invoke(win, 'session:remove', session.id)
    })

    await t.step('a waiting pane with a sign-in and several projects keeps its controls inside at every width', async () => {
      await t.app.evaluate(({ BrowserWindow }, pageUrl) => {
        const target = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL() === pageUrl)
        target?.setSize(1280, 800)
      }, win.url())
      await win.waitForTimeout(200)
      const account = await invoke(win, 'accounts:add', 'claude', 'Work')
      await invoke(win, 'accounts:setDefault', 'claude', account.id)
      const waitingSession = await invoke(win, 'session:create', { agent: 'claude', cols: 80, rows: 24, cwd: shopOne })
      await invoke(win, 'session:create', { agent: 'claude', cols: 80, rows: 24, cwd: shopTwo })
      await win.waitForFunction(() => document.querySelectorAll('[data-testid=pane]').length === 2, undefined, { timeout: 10000 })
      await t.waitForState(0, 'idle', 12000)
      await invoke(win, 'test:hook', waitingSession.id, 'Notification', { notification_type: 'permission_prompt', message: 'needs approval' })
      await t.waitForState(0, 'waiting', 8000)
      const waiting = await measureRange('[data-testid=pane]', 'live', 'a waiting pane with a sign-in and several projects keeps state, actions and close clear from 180 to 520 px', '03-waiting-dark')
      t.check(
        'the sign-in and budget warning stay where they fitted without cutting close in 0.1.16',
        widthsAtLeast(waiting, 320).every((reading) => reading.controls.budget) && widthsAtLeast(waiting, 360).every((reading) => reading.controls.signin),
        JSON.stringify(waiting.map((reading) => [reading.wanted, reading.controls.budget, reading.controls.signin]))
      )
      t.check(
        'elapsed time returns in several projects where it fitted in 0.1.16',
        widthsAtLeast(waiting, 500).every((reading) => reading.controls.elapsed),
        JSON.stringify(waiting.map((reading) => [reading.wanted, reading.controls.elapsed]))
      )
      await resizeToPaneWidth(t, '[data-testid=pane]', 180)
      await win.locator('[data-testid=pane]').first().locator('[aria-label="Pane actions"]').click()
      await win.waitForSelector('[data-testid=pane-actions-menu]', { timeout: 5000 })
      const menuText = await win.locator('[data-testid=pane-actions-menu]').innerText()
      t.check('the narrow actions menu holds the moved controls', menuText.includes('Add a pane') && menuText.includes('Maximize') && menuText.includes('Switch sign-in') && menuText.includes('Over budget'), menuText.replace(/\n/g, ' | '))
      await t.shot('04-waiting-actions-dark-180')
      await win.locator('[data-testid=pane-actions-menu] button', { hasText: 'Add a pane' }).click()
      await win.waitForSelector('[data-testid=new-pane-menu]', { timeout: 5000 })
      t.check('Add a pane in the narrow actions menu opens the new pane menu', (await win.locator('[data-testid=new-pane-menu]').count()) === 1)
      await win.keyboard.press('Escape')
      await invoke(win, 'prefs:set', { theme: 'paper' })
      await win.waitForTimeout(500)
      await t.shot('05-waiting-light-180')
      const bg = await win.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--color-bg').trim())
      t.check('the light picture really uses the light theme', bg.toLowerCase() !== '#0b0e13', bg)
    })

    await t.step('long unbroken sign-in names in one project keep close inside every 2 px', async () => {
      for (const session of await invoke(win, 'session:list')) await invoke(win, 'session:remove', session.id)
      await win.waitForFunction(() => document.querySelectorAll('[data-testid=pane]').length === 0, undefined, { timeout: 10000 })
      const longName = 'signinname-without-any-breaks-and-long-enough-to-fill-the-header'
      const account = await invoke(win, 'accounts:add', 'claude', longName)
      await invoke(win, 'accounts:setDefault', 'claude', account.id)
      await invoke(win, 'budgets:set', 'claude', null)
      const working = await invoke(win, 'session:create', { agent: 'claude', cols: 80, rows: 24, cwd: project })
      await invoke(win, 'test:hook', working.id, 'PreToolUse', {})
      await t.waitForState(0, 'working', 10000)
      await win.waitForSelector('[data-testid^="pane-budget-"]', { state: 'detached', timeout: 8000 }).catch(() => undefined)

      const measureFine = async (label) => {
        const readings = []
        for (const width of fineWidths()) {
          await resizeToPaneWidth(t, '[data-testid=pane]', width)
          const reading = await measurePane(t, '[data-testid=pane]', 'live')
          reading.wanted = width
          readings.push(reading)
        }
        const bad = readings.filter((reading) => Math.abs(reading.width - reading.wanted) > 2 || reading.missing.length > 0 || reading.outside.length > 0 || reading.overlaps.length > 0)
        console.log(`  measured ${label}: ${transitionSummary(readings)}`)
        t.check(label, bad.length === 0, JSON.stringify(bad.slice(0, 4)))
        return readings
      }

      const plain = await measureFine('a working long-sign-in pane without a budget warning keeps state, actions and close inside from 340 to 560 px every 2 px')
      t.check(
        'the long-sign-in pane without a budget warning was measured at every 2 px',
        plain.length === 111 && plain[0].wanted === 340 && plain.at(-1).wanted === 560,
        `${plain.length} readings`
      )
      await invoke(win, 'budgets:set', 'claude', 1)
      await win.waitForSelector('[data-testid^="pane-budget-"]', { timeout: 8000 })
      const crowded = await measureFine('a working long-sign-in pane with a budget warning keeps state, actions and close inside from 340 to 560 px every 2 px')
      t.check(
        'the long-sign-in budget pane was measured at every 2 px',
        crowded.length === 111 && crowded[0].wanted === 340 && crowded.at(-1).wanted === 560,
        `${crowded.length} readings`
      )
    })
  } finally {
    results = await t.close()
    rmSync(fixture, { recursive: true, force: true })
  }

  return results
}
