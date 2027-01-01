// Escape leaves the keyboard on the button that opened a pane menu.

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launch } from './lib.mjs'

export default async function popoverFocus() {
  const fixture = mkdtempSync(join(tmpdir(), 'regatta-e2e-popover-focus-'))
  const project = join(fixture, 'project')
  mkdirSync(project, { recursive: true })
  const t = await launch('popover-focus', { cwd: project })
  const { win } = t
  let results = []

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
    await t.step('Escape in the window New pane menu returns focus', async () => {
      await escapeReturnsFocus(
        '[data-testid=new-pane-button]',
        '[data-testid=new-pane-menu]',
        { testid: 'new-pane-button', label: '' },
        'Escape in the window New pane menu returns focus to its button'
      )
    })

    await t.step('Escape in the menus of a pane returns focus', async () => {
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
  } finally {
    results = await t.close()
    rmSync(fixture, { recursive: true, force: true })
  }

  return results
}
