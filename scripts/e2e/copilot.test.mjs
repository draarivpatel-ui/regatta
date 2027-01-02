// GitHub Copilot as a built-in pane agent: menu, launch arguments, status fallback and both themes.
// The command is the ordinary e2e stand-in, never the real Copilot service.

import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { launch } from './lib.mjs'

async function pickPaper(win) {
  await win.keyboard.press('Meta+,')
  await win.waitForSelector('[data-testid=settings-screen]', { timeout: 8000 })
  await win.click('[data-testid=settings-nav-appearance]')
  await win.click('[data-testid=theme-paper]')
  await win.waitForFunction(
    () => getComputedStyle(document.documentElement).getPropertyValue('--color-bg').trim() === '#f8f4ec',
    null,
    { timeout: 8000 }
  )
  await win.keyboard.press('Escape')
  await win.waitForFunction(() => !document.querySelector('[data-testid=settings-screen]'), null, { timeout: 8000 })
}

export default async function copilot() {
  const dir = mkdtempSync(join(tmpdir(), 'regatta-copilot-'))
  writeFileSync(join(dir, 'README.md'), 'start\n')
  const t = await launch('copilot', { cwd: dir, visible: true })
  const { win } = t
  await win.setViewportSize({ width: 1100, height: 760 })

  await t.step('the menu offers GitHub Copilot in the dark theme', async () => {
    await win.click('[data-testid=new-pane-button]')
    const item = win.locator('[data-testid=new-pane-menu] button', { hasText: 'GitHub Copilot' }).first()
    await item.waitFor({ timeout: 8000 })
    const texts = await item.locator('span').allInnerTexts()
    t.check('the menu names GitHub Copilot', texts.some((x) => x.includes('GitHub Copilot')), texts.join(' | '))
    t.check('the mark is our own two letters', texts.some((x) => x.trim() === 'Co'), texts.join(' | '))
    await t.shot('01-menu-harbor')
    await item.click()
    await win.waitForSelector('[data-testid=pane]', { timeout: 10000 })
  })

  await t.step('the pane starts with hook plugin arguments and reads ready', async () => {
    await t.waitForState(0, 'idle', 12000)
    const text = await t.textOf(0)
    t.check('the stand-in is running in the pane', text.includes('Type a task'), text.replace(/\s+/g, ' ').slice(0, 100))
    const calls = t.standinCalls().join('\n')
    t.check('Copilot gets a plugin dir for this pane', /copilot --plugin-dir \/\S+/.test(calls), calls)
    t.check('nothing was written as Copilot settings in the fake home', !existsSync(join(t.home, '.copilot')))
    await t.shot('02-pane-harbor')
  })

  await t.step('the menu and pane keep their colors in the light theme', async () => {
    await pickPaper(win)
    await win.click('[data-testid=new-pane-button]')
    const item = win.locator('[data-testid=new-pane-menu] button', { hasText: 'GitHub Copilot' }).first()
    await item.waitFor({ timeout: 8000 })
    await t.shot('03-menu-paper')
    await win.keyboard.press('Escape')
    await win.waitForFunction(() => !document.querySelector('[data-testid=new-pane-menu]'), null, { timeout: 8000 })
    await t.shot('04-pane-paper')
    t.check('the Copilot pane is still ready in the light theme', (await t.stateOf(0)) === 'idle', String(await t.stateOf(0)))
  })

  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    // Ignore cleanup error
  }
  return t.close()
}
