// A recent project whose folder is gone says so in the New pane menu before it is pressed.

import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launch } from './lib.mjs'

function invoke(win, channel, ...args) {
  return win.evaluate(([c, a]) => window.regatta.invoke(c, ...a), [channel, args])
}

export default async function goneRecent() {
  const fixture = mkdtempSync(join(tmpdir(), 'regatta-e2e-gone-recent-'))
  const project = join(fixture, 'project')
  const present = join(fixture, 'present-recent')
  const gone = join(fixture, 'gone-regatta-stat-slow-missing-recent')
  const held = [1, 2, 3, 4].map((n) => join(fixture, `regatta-stat-never-answers-${n}`))
  const profile = join(fixture, 'profile')
  for (const dir of [project, present, profile]) mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(profile, 'regatta-settings.json'),
    JSON.stringify({ workspaceRoot: project, recent: [gone, present, ...held], prefs: { welcomeSeen: true } })
  )
  const t = await launch('gone-recent', { cwd: project, profile })
  const { win } = t
  let results = []

  try {
    await t.step('the missing recent is marked without holding the menu', async () => {
      await win.click('[data-testid=new-pane-button]')
      await win.waitForSelector('[data-testid=new-pane-menu]', { timeout: 5000 })
      t.check('the menu opens at once', (await win.locator('[data-testid=new-pane-menu]').count()) === 1)
      const terminal = win.locator('[data-testid=new-pane-menu] button', { hasText: 'Terminal' }).first()

      const reason = win.locator('[data-testid=agent-folder-reason]')
      const recent = win.locator('[data-testid=pane-project-choice]', { hasText: 'slow-missing' }).first()
      const current = win.locator('[data-testid=pane-project-choice] span[title]').first()
      const away = `${project}-away`
      renameSync(project, away)
      try {
        await reason.waitFor({ timeout: 5000 })
        t.check('the chosen folder says why it cannot start', await reason.innerText() === 'not there')
        await win.click('[data-testid=pane-recent-projects]')
        await recent.getByText('not there').waitFor({ timeout: 5000 })
        t.check('a missing recent can still be chosen', await recent.isEnabled())
      } finally {
        renameSync(away, project)
      }
      // The recent checks behind the slow one are now stuck. They must not block the selection.
      await reason.waitFor({ state: 'detached', timeout: 6000 })
      t.check('the chosen folder recovers with stalled recents', await terminal.isEnabled())

      await recent.click()
      await reason.waitFor({ timeout: 5000 })
      await terminal.click({ timeout: 3000 })
      await win.getByRole('alert').filter({ hasText: `The folder ${gone} is not there.` }).waitFor({ timeout: 5000 })
      t.check('a refused start leaves the menu open and starts nothing', await terminal.isVisible() && (await invoke(win, 'session:list')).length === 0)
      await current.click()
      await reason.waitFor({ state: 'detached', timeout: 5000 })
      mkdirSync(gone)
      await recent.click()
      await recent.getByText('chosen').waitFor({ timeout: 6000 })
      t.check('choosing the restored recent checks it again', await terminal.isEnabled())

      const rows = await win.locator('[data-testid=pane-project-choice]').evaluateAll((nodes) =>
        nodes.map((row) => ({ text: row.textContent ?? '', disabled: row instanceof HTMLButtonElement && row.disabled }))
      )
      const presentRow = rows.find((row) => row.text.includes('present-recent'))
      t.check('the recent that is there stays ordinary', Boolean(presentRow && !presentRow.disabled && !presentRow.text.includes('not there')), JSON.stringify(rows))
      const heldRows = rows.filter((row) => row.text.includes('regatta-stat-never-answers'))
      t.check(
        'checks that never answer leave their rows ordinary',
        heldRows.length === 4 && heldRows.every((row) => !row.disabled && !row.text.includes('not there')),
        JSON.stringify(rows)
      )
      const started = Date.now()
      await invoke(win, 'files:list', '.')
      const elapsed = Date.now() - started
      t.check('a file operation answers while recents are stalled', elapsed < 2000, `${elapsed} ms`)

    })
  } finally {
    results = await t.close()
    rmSync(fixture, { recursive: true, force: true })
  }

  return results
}
