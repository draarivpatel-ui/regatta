// Escape leaves the keyboard on the button that opened a pane menu.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launch } from './lib.mjs'

function invoke(win, channel, ...args) {
  return win.evaluate(([c, a]) => window.regatta.invoke(c, ...a), [channel, args])
}

async function resizeToPaneWidth(t, selector, wanted) {
  for (let attempt = 0; attempt < 12; attempt++) {
    const actual = await t.win.locator(selector).first().evaluate((pane) => pane.getBoundingClientRect().width)
    if (Math.abs(actual - wanted) <= 1.5) return
    const size = await t.app.evaluate(({ BrowserWindow }, pageUrl) => {
      const target = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL() === pageUrl)
      return target?.getSize() ?? [0, 0]
    }, t.win.url())
    await t.app.evaluate(({ BrowserWindow }, { pageUrl, width, height }) => {
      const target = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL() === pageUrl)
      target?.setSize(Math.max(180, Math.round(width)), height)
    }, { pageUrl: t.win.url(), width: size[0] + wanted - actual, height: Math.max(size[1], 620) })
    await t.win.waitForTimeout(80)
  }
}

export default async function popoverFocus() {
  const fixture = mkdtempSync(join(tmpdir(), 'regatta-e2e-popover-focus-'))
  const project = join(fixture, 'project')
  const profile = join(fixture, 'profile')
  mkdirSync(project, { recursive: true })
  mkdirSync(profile, { recursive: true })
  writeFileSync(join(profile, 'regatta-settings.json'), JSON.stringify({ workspaceRoot: project, prefs: { welcomeSeen: true, returnPanes: true } }))
  writeFileSync(
    join(profile, 'regatta-panes.json'),
    JSON.stringify({ version: 1, layout: null, panes: [{ agent: 'shell', cwd: project, worktree: null, branch: null, account: null, chat: null, lastUsed: 1, setupDone: true }] }),
    { mode: 0o600 }
  )
  const t = await launch('popover-focus', { cwd: project, profile })
  const { win } = t
  let results = []
  await t.app.evaluate(({ BrowserWindow }, pageUrl) => {
    const target = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL() === pageUrl)
    target?.setMinimumSize(180, 500)
  }, win.url())

  const escapeReturnsFocus = async (openSelector, menuSelector, expected, label) => {
    await win.locator(openSelector).first().click()
    await win.waitForSelector(menuSelector, { timeout: 5000 })
    await win.locator(`${menuSelector} button`).first().focus()
    await win.keyboard.press('Escape')
    await win.waitForSelector(menuSelector, { state: 'detached', timeout: 5000 })
    await win.waitForTimeout(100)
    const active = await win.evaluate(() => ({
      testid: document.activeElement?.getAttribute('data-testid') ?? '',
      label: document.activeElement?.getAttribute('aria-label') ?? ''
    }))
    t.check(label, active.testid === expected.testid && active.label === expected.label, JSON.stringify(active))
  }

  try {

    await t.step('Escape from Add a pane in a narrow returned pane reaches Pane actions', async () => {
      await win.waitForSelector('[data-testid=returned-pane]', { timeout: 10000 })
      await resizeToPaneWidth(t, '[data-testid=returned-pane]', 180)
      await win.locator('[data-testid=returned-pane] [aria-label="Pane actions"]').click()
      await win.waitForSelector('[data-testid=returned-pane-actions-menu]', { timeout: 5000 })
      await win.locator('[data-testid=returned-pane-actions-menu] button', { hasText: 'Add a pane' }).click()
      await win.waitForSelector('[data-testid=new-pane-menu]', { timeout: 5000 })
      await win.keyboard.press('Escape')
      await win.waitForTimeout(100)
      const active = await win.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? '')
      t.check('Escape from Add a pane in a narrow returned pane reaches Pane actions', active === 'Pane actions', active)
      const returnedId = await win.locator('[data-testid=returned-pane]').first().getAttribute('data-session')
      await invoke(win, 'session:remove', returnedId)
    })

    await t.step('Escape in the window New pane menu returns focus', async () => {
      await escapeReturnsFocus(
        '[data-testid=new-pane-button]',
        '[data-testid=new-pane-menu]',
        { testid: 'new-pane-button', label: '' },
        'Escape in the window New pane menu returns focus to its button'
      )
    })

    await t.step('Escape in the menus of a pane returns focus', async () => {
      await t.app.evaluate(({ BrowserWindow }, pageUrl) => {
        const target = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL() === pageUrl)
        target?.setSize(1280, 800)
      }, win.url())
      await win.waitForTimeout(150)
      await t.startAgent('Test Agent')
      await t.waitForState(0, 'idle', 12000)
      await escapeReturnsFocus(
        '[data-testid=pane-new-button]',
        '[data-testid=new-pane-menu]',
        { testid: 'pane-new-button', label: 'Add a pane' },
        'Escape in the pane New pane menu returns focus to its plus'
      )
      await escapeReturnsFocus(
        '[data-testid=pane] [aria-label="Pane actions"]',
        '[data-testid=pane-actions-menu]',
        { testid: '', label: 'Pane actions' },
        'Escape in the pane actions menu returns focus to its button'
      )
    })

    await t.step('Escape from Add a pane in a narrow live pane reaches Pane actions', async () => {
      await resizeToPaneWidth(t, '[data-testid=pane]', 300)
      await win.locator('[data-testid=pane] [aria-label="Pane actions"]').first().click()
      await win.waitForSelector('[data-testid=pane-actions-menu]', { timeout: 5000 })
      await win.locator('[data-testid=pane-actions-menu] button', { hasText: 'Add a pane' }).click()
      await win.waitForSelector('[data-testid=new-pane-menu]', { timeout: 5000 })
      await win.keyboard.press('Escape')
      await win.waitForTimeout(100)
      const active = await win.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? '')
      t.check('Escape from Add a pane in a narrow live pane reaches Pane actions', active === 'Pane actions', active)
    })

  } finally {
    results = await t.close()
    rmSync(fixture, { recursive: true, force: true })
  }

  return results
}
