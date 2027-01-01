// A recent project whose folder is gone says so in the New pane menu before it is pressed.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launch } from './lib.mjs'

export default async function goneRecent() {
  const fixture = mkdtempSync(join(tmpdir(), 'regatta-e2e-gone-recent-'))
  const project = join(fixture, 'project')
  const present = join(fixture, 'present-recent')
  const gone = join(fixture, 'gone-recent')
  const profile = join(fixture, 'profile')
  for (const dir of [project, present, profile]) mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(profile, 'regatta-settings.json'),
    JSON.stringify({ workspaceRoot: project, recent: [gone, present], prefs: { welcomeSeen: true } })
  )
  const t = await launch('gone-recent', { cwd: project, profile })
  const { win } = t
  let results = []

  try {
    await t.step('the missing recent is marked without holding the menu', async () => {
      await win.click('[data-testid=new-pane-button]')
      await win.waitForSelector('[data-testid=new-pane-menu]', { timeout: 5000 })
      t.check('the menu opens at once', (await win.locator('[data-testid=new-pane-menu]').count()) === 1)
      await win.click('[data-testid=pane-recent-projects]')
      await win.waitForFunction(
        () =>
          [...document.querySelectorAll('[data-testid=pane-project-choice]')].some(
            (row) => row.textContent?.includes('gone-recent') && row.textContent.includes('not there') && row instanceof HTMLButtonElement && row.disabled
          ),
        undefined,
        { timeout: 5000 }
      )
      const rows = await win.locator('[data-testid=pane-project-choice]').evaluateAll((nodes) =>
        nodes.map((row) => ({ text: row.textContent ?? '', disabled: row instanceof HTMLButtonElement && row.disabled }))
      )
      const goneRow = rows.find((row) => row.text.includes('gone-recent'))
      const presentRow = rows.find((row) => row.text.includes('present-recent'))
      t.check('the missing recent says not there before the press', Boolean(goneRow?.disabled && goneRow.text.includes('not there')), JSON.stringify(rows))
      t.check('the recent that is there stays ordinary', Boolean(presentRow && !presentRow.disabled && !presentRow.text.includes('not there')), JSON.stringify(rows))
    })
  } finally {
    results = await t.close()
    rmSync(fixture, { recursive: true, force: true })
  }

  return results
}
