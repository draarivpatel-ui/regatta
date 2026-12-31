// Settings > Storage tells the state of leftover worktrees, selects only finished old lanes for
// cleanup, never moves anything by itself, and says honestly that only Empty trash frees space.
// Screenshots go to /tmp/regatta-e2e/storage-space/.

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launch } from './lib.mjs'

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 15000 })
}

function makeRepo() {
  const repo = mkdtempSync(join(tmpdir(), 'regatta-e2e-space-repo-'))
  git(['init', '-b', 'main'], repo)
  writeFileSync(join(repo, 'README.md'), '# storage space\n')
  git(['add', '.'], repo)
  git(['-c', 'user.name=Regatta Test', '-c', 'user.email=test@regatta.local', '-c', 'commit.gpgsign=false', 'commit', '-m', 'first commit'], repo)
  return repo
}

function addWorktree(repo, home, name) {
  mkdirSync(join(home, 'proj'), { recursive: true })
  const path = join(home, 'proj', name)
  git(['worktree', 'add', '-b', `regatta/${name}`, path, 'HEAD'], repo)
  return path
}

/** Gives a small tree one modification time, including its folders, without following links. */
function ageTree(path, when) {
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const child = join(path, entry.name)
    if (entry.isDirectory()) ageTree(child, when)
    if (!entry.isSymbolicLink()) utimesSync(child, when, when)
  }
  utimesSync(path, when, when)
}

export default async function storageSpace() {
  const repo = makeRepo()
  const worktreesHome = mkdtempSync(join(tmpdir(), 'regatta-e2e-space-wt-'))

  const merged = addWorktree(repo, worktreesHome, 'merged-old')
  git(['-c', 'user.name=Regatta Test', '-c', 'user.email=test@regatta.local', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'merged lane work'], merged)
  git(['merge', '--ff-only', 'regatta/merged-old'], repo)
  ageTree(merged, new Date(Date.now() - 40 * 24 * 60 * 60 * 1000))

  const dirty = addWorktree(repo, worktreesHome, 'dirty')
  writeFileSync(join(dirty, 'notes.txt'), 'unsaved\n')

  const unpublished = addWorktree(repo, worktreesHome, 'unpublished')
  git(['-c', 'user.name=Regatta Test', '-c', 'user.email=test@regatta.local', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'only on this lane'], unpublished)

  const t = await launch('storage-space', { env: { REGATTA_WORKTREES_DIR: worktreesHome } })
  const { win } = t
  let results = []
  const rowFor = (name) => win.locator(`[data-testid=storage-leftover][data-path$="/proj/${name}"]`)
  const text = async (locator) => (await locator.innerText()).replace(/\s+/g, ' ').trim()

  try {
    await t.step('lists size, age and state in plain words', async () => {
      await win.keyboard.press('Meta+,')
      await win.waitForSelector('[data-testid=settings-screen]', { timeout: 8000 })
      await win.click('[data-testid=settings-nav-storage]')
      await win.waitForSelector('[data-testid=storage-leftover]', { timeout: 20000 })
      t.check('three leftovers are listed', (await win.locator('[data-testid=storage-leftover]').count()) === 3)
      await win.waitForFunction(
        () => {
          const rows = [...document.querySelectorAll('[data-testid=storage-leftover]')]
          return rows.length === 3 && rows.every((row) => row.getAttribute('data-size-state') === 'measured')
        },
        null,
        { timeout: 30000 }
      )
      const mergedText = await text(rowFor('merged-old'))
      const dirtyText = await text(rowFor('dirty'))
      const unpublishedText = await text(rowFor('unpublished'))
      t.check('the merged row says so and shows size and age', mergedText.includes('Merged or nothing new') && mergedText.includes('changed'), mergedText)
      t.check('the dirty row says unsaved work skips age selection', dirtyText.includes('Has unsaved changes, so age selection skips it'), dirtyText)
      t.check('the unpublished row says its commits skip age selection', unpublishedText.includes('Has commits nobody else has, so age selection skips it'), unpublishedText)
    })

    await t.step('age selection picks only the finished old lane and nothing moves by itself', async () => {
      await win.fill('[data-testid=storage-age-days]', '7')
      await win.click('[data-testid=storage-select-old]')
      t.check('the merged old lane is checked', await rowFor('merged-old').locator('input[type=checkbox]').isChecked())
      t.check('the dirty lane is not checked', !(await rowFor('dirty').locator('input[type=checkbox]').isChecked()))
      t.check('the unpublished lane is not checked', !(await rowFor('unpublished').locator('input[type=checkbox]').isChecked()))
      await win.waitForTimeout(800)
      t.check('nothing moved away by age', existsSync(merged) && existsSync(dirty) && existsSync(unpublished))
      t.check('no trash entry appeared by itself', !existsSync(join(worktreesHome, '.regatta-trash')))
    })

    await t.step('the move confirmation says moving frees no space and emptying is what can free it', async () => {
      await win.click('[data-testid=storage-remove]')
      await win.waitForSelector('[data-testid=storage-confirm-panel]', { timeout: 8000 })
      const confirmText = await text(win.locator('[data-testid=storage-confirm-panel]'))
      t.check('the confirmation is honest about the space', confirmText.includes('Moving to trash frees no space') && confirmText.includes('Emptying the trash later can free up to'), confirmText)
      await win.click('[data-testid=storage-cancel]')
      t.check('the lanes stay when the confirmation is cancelled', existsSync(merged) && existsSync(dirty) && existsSync(unpublished))
    })

    await t.step('captures the view in light and dark', async () => {
      await win.evaluate(() => window.regatta.invoke('prefs:set', { theme: 'paper' }))
      await win.waitForTimeout(400)
      await t.shot('reg-space-light')
      await win.evaluate(() => window.regatta.invoke('prefs:set', { theme: 'harbor' }))
      await win.waitForTimeout(400)
      await t.shot('reg-space-dark')
      t.check('both screenshots were written', existsSync(join(t.shots, 'reg-space-light.png')) && existsSync(join(t.shots, 'reg-space-dark.png')))
    })
  } finally {
    results = await t.close()
    rmSync(repo, { recursive: true, force: true })
    rmSync(worktreesHome, { recursive: true, force: true })
  }

  return results
}
