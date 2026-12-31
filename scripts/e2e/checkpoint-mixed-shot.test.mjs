// Temporary proof picture: a partial rollback names only the held files that must be put back.

import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launch } from './lib.mjs'

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 15000 })
}

function makeRepo() {
  const repo = mkdtempSync(join(tmpdir(), 'regatta-e2e-mixed-'))
  git(['init', '-b', 'main'], repo)
  for (const name of ['a', 'c', 'basket', 'ok']) writeFileSync(join(repo, name), 'old')
  git(['add', '.'], repo)
  git(
    ['-c', 'user.name=Regatta Test', '-c', 'user.email=test@regatta.local', '-c', 'commit.gpgsign=false', 'commit', '-m', 'first commit'],
    repo
  )
  return repo
}

async function setWidth(t, width) {
  await t.app.evaluate(({ BrowserWindow }, w) => {
    const target = BrowserWindow.getAllWindows()[0]
    target?.setMinimumSize(1, 1)
    target?.setContentSize(w, 800)
  }, width)
  await t.win.waitForFunction((w) => window.innerWidth === w, width, { timeout: 8000 })
  await t.win.waitForTimeout(250)
}

async function setTheme(t, theme, bg) {
  await t.win.evaluate((next) => window.regatta.invoke('prefs:set', { theme: next }), theme)
  await t.win.waitForFunction(
    (want) => getComputedStyle(document.documentElement).getPropertyValue('--color-bg').trim() === want,
    bg,
    { timeout: 8000 }
  )
  await t.win.waitForTimeout(250)
}

export default async function checkpointMixedShot() {
  const repo = makeRepo()
  const t = await launch('checkpoint-mixed-shot', { cwd: repo })
  const { win } = t
  let results = []

  try {
    await t.step('a step edits two files and turns a file into a folder', async () => {
      await t.startAgent('Test Agent')
      await win.waitForTimeout(800)
      await t.typeInto(0, 'make mixed files')
      await t.waitForState(0, 'working', 6000)
      await win.waitForTimeout(1200)
      writeFileSync(join(repo, 'a'), 'new')
      writeFileSync(join(repo, 'c'), 'new')
      writeFileSync(join(repo, 'ok'), 'new')
      rmSync(join(repo, 'basket'))
      mkdirSync(join(repo, 'basket'))
      writeFileSync(join(repo, 'basket', 'inner'), 'made')
      await t.waitForState(0, 'idle', 12000)

      // The pane can turn idle while the end of the step is still being stored. Wait for the saved step before
      // changing files as the user.
      let stored = ''
      for (let i = 0; i < 40 && !stored.includes('basket/inner'); i++) {
        try {
          const store = join(t.profile, 'checkpoints')
          stored = readFileSync(join(store, readdirSync(store)[0], 'steps.json'), 'utf8')
        } catch {
          stored = ''
        }
        if (!stored.includes('basket/inner')) await win.waitForTimeout(250)
      }
      t.check('the step is stored before the user edits', stored.includes('make mixed files') && stored.includes('basket/inner'))
    })

    await t.step('the user puts folders in the way and writes inside the basket', async () => {
      for (const name of ['a', 'c']) {
        renameSync(join(repo, name), join(repo, `${name}.saved`))
        mkdirSync(join(repo, name))
        writeFileSync(join(repo, name, 'block'), 'mine')
      }
      writeFileSync(join(repo, 'basket', 'inner'), 'mine')
    })

    await t.step('rollback names the two files that must be put back', async () => {
      await win.locator('[data-testid=pane] button[aria-label="Pane actions"]').first().click()
      await win.locator('[data-testid=pane] button', { hasText: 'Checkpoints' }).first().click()
      await win.waitForSelector('[data-testid=checkpoint-step]', { timeout: 8000 })
      await win.locator('[data-testid=checkpoint-rollback]').first().click()
      await win.waitForSelector('[data-testid=checkpoint-confirm]:enabled', { timeout: 8000 })
      await win.locator('[data-testid=checkpoint-confirm]').first().click()
      await win.waitForSelector('[data-testid=checkpoint-result]', { timeout: 8000 })
      const text = await win.locator('[data-testid=checkpoint-result]').innerText()
      t.check(
        'the retry line names only a and c',
        text.includes('Move them away and put a and c back, then use Retry'),
        text.replace(/\n/g, ' | ')
      )
      t.check('the retry control is there', (await win.locator('[data-testid=checkpoint-result] [data-testid=checkpoint-retry]').count()) === 1)
    })

    await t.step('pictures in light and dark', async () => {
      for (const [theme, bg, label] of [
        ['paper', '#f8f4ec', '01-light'],
        ['harbor', '#0b0e13', '02-dark']
      ]) {
        await setWidth(t, 900)
        await setTheme(t, theme, bg)
        await t.shot(label)
      }
    })
  } finally {
    results = await t.close()
    rmSync(repo, { recursive: true, force: true })
  }

  return results
}
