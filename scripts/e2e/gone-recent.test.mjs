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

      const away = `${project}-away`
      renameSync(project, away)
      try {
        await win
          .waitForFunction(
            () => [...document.querySelectorAll('[data-testid=new-pane-menu] button')].some((row) => row.textContent?.includes('Terminal') && row instanceof HTMLButtonElement && row.disabled),
            undefined,
            { timeout: 5000 }
          )
          .catch(() => undefined)
        const terminalDisabledAway = await terminal.evaluate((button) => button instanceof HTMLButtonElement && button.disabled)
        t.check('agent rows disable by themselves when the chosen folder goes away', terminalDisabledAway, `Terminal disabled: ${terminalDisabledAway}`)
        const reasonAway = await win.locator('[data-testid=agent-folder-reason]').innerText().catch(() => '')
        t.check('the disabled agent rows use the folder row words', reasonAway === 'not there', reasonAway || 'no reason shown')
      } finally {
        renameSync(away, project)
      }
      await win
        .waitForFunction(
          () => [...document.querySelectorAll('[data-testid=new-pane-menu] button')].some((row) => row.textContent?.includes('Terminal') && row instanceof HTMLButtonElement && !row.disabled),
          undefined,
          { timeout: 6000 }
        )
        .catch(() => undefined)
      const terminalEnabledBack = await terminal.evaluate((button) => button instanceof HTMLButtonElement && !button.disabled)
      t.check('agent rows come back by themselves when the chosen folder returns', terminalEnabledBack, `Terminal enabled: ${terminalEnabledBack}`)
      const reasonBack = await win.locator('[data-testid=agent-folder-reason]').count()
      t.check('the reason leaves when the folder answer is good again', reasonBack === 0, `reason rows: ${reasonBack}`)

      await win.click('[data-testid=pane-recent-projects]')
      await win.locator('[data-testid=pane-project-choice]', { hasText: 'slow-missing' }).first().click({ force: true })
      await win.waitForFunction(
        () =>
          [...document.querySelectorAll('[data-testid=pane-project-choice]')].some(
            (row) => row.textContent?.includes('slow-missing') && row.textContent.includes('not there') && row instanceof HTMLButtonElement && row.disabled
          ),
        undefined,
        { timeout: 5000 }
      )
      const rows = await win.locator('[data-testid=pane-project-choice]').evaluateAll((nodes) =>
        nodes.map((row) => ({ text: row.textContent ?? '', disabled: row instanceof HTMLButtonElement && row.disabled }))
      )
      const goneRow = rows.find((row) => row.text.includes('slow-missing'))
      const presentRow = rows.find((row) => row.text.includes('present-recent'))
      t.check('the missing recent says not there before the press', Boolean(goneRow?.disabled && goneRow.text.includes('not there')), JSON.stringify(rows))
      t.check('the recent that is there stays ordinary', Boolean(presentRow && !presentRow.disabled && !presentRow.text.includes('not there')), JSON.stringify(rows))
      const heldRows = rows.filter((row) => row.text.includes('regatta-stat-never-answers'))
      t.check(
        'checks that never answer leave their rows ordinary',
        heldRows.length === 4 && heldRows.every((row) => !row.disabled && !row.text.includes('not there')),
        JSON.stringify(rows)
      )
      const terminalDisabled = await terminal.evaluate((button) => button instanceof HTMLButtonElement && button.disabled)
      t.check('agent rows cannot start in a chosen folder that is known to be gone', terminalDisabled, `Terminal disabled: ${terminalDisabled}`)
      const reason = await win.locator('[data-testid=agent-folder-reason]').innerText().catch(() => '')
      t.check('the disabled agent rows use the folder row words', reason === 'not there', reason || 'no reason shown')
      const started = Date.now()
      await invoke(win, 'files:list', '.')
      const elapsed = Date.now() - started
      t.check('a file operation answers while four folder checks never do', elapsed < 2000, `${elapsed} ms`)

    })
  } finally {
    results = await t.close()
    rmSync(fixture, { recursive: true, force: true })
  }

  return results
}
