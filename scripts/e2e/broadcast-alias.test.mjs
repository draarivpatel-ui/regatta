// Broadcast: a pane opened through a symlink shares the real folder it points at.

import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launch } from './lib.mjs'

export default async function broadcastAlias() {
  const dir = mkdtempSync(join(tmpdir(), 'regatta-broadcast-alias-'))
  const source = join(dir, 'source')
  const link = join(dir, 'link')
  mkdirSync(source)
  writeFileSync(join(source, 'readme'), 'base')
  symlinkSync(source, link, 'dir')

  const t = await launch('broadcast-alias', { cwd: source })
  const { win } = t
  const invoke = (channel, ...args) => win.evaluate(([c, a]) => window.regatta.invoke(c, ...a), [channel, args])

  await t.step('two panes in one physical folder', async () => {
    await t.startAgent('Test Agent')
    await t.waitForState(0, 'idle', 15000)
    await invoke('session:create', { agent: 'fake', cols: 80, rows: 24, cwd: link })
    await win.waitForFunction(() => document.querySelectorAll('[data-testid=pane]').length === 2, undefined, { timeout: 15000 })
    await t.waitForState(1, 'idle', 15000)
    t.check('both panes are live', true)
  })

  await t.step('the warning follows the real folder', async () => {
    await win.click('[data-testid=broadcast-button]')
    await win.waitForSelector('[data-testid=broadcast-dialog]', { timeout: 5000 })
    t.check('both live panes are checked', (await win.locator('[data-testid=broadcast-target][data-checked=true]').count()) === 2)
    await win.waitForSelector('[data-testid=broadcast-shared-warning]', { timeout: 5000 })
    const note = await win.locator('[data-testid=broadcast-shared-warning]').first().textContent()
    t.check('the shared folder warning appears', note?.includes('2 agents share source') === true, note ?? '')
    await t.shot('01-shared-through-link')
  })

  return t.close()
}
