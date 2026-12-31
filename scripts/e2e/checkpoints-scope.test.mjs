// Checkpoints scope: an automatic project choice follows the pane's first step; a chosen one stays.

import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launch } from './lib.mjs'

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 15000 })
}

function makeRepo() {
  const repo = mkdtempSync(join(tmpdir(), 'regatta-e2e-cpscope-'))
  git(['init', '-b', 'main'], repo)
  writeFileSync(join(repo, 'notes.txt'), 'one')
  git(['add', '.'], repo)
  git(
    ['-c', 'user.name=Regatta Test', '-c', 'user.email=test@regatta.local', '-c', 'commit.gpgsign=false', 'commit', '-m', 'first commit'],
    repo
  )
  return repo
}

/** Makes the checkpoint git wait at `git add` until the test removes `hold`. */
function holdGit(t, hold) {
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
  writeFileSync(
    join(t.world, 'bin', 'git'),
    `#!/bin/sh\nfor a in "$@"; do\n  if [ "$a" = add ] && [ -e '${hold}' ]; then\n    while [ -e '${hold}' ]; do sleep 1; done\n  fi\ndone\nexec '${real}' "$@"\n`,
    { mode: 0o755 }
  )
}

async function openPanel(t, pane) {
  await t.pane(pane).locator('button[aria-label="Pane actions"]').click()
  await t.pane(pane).locator('button', { hasText: 'Checkpoints' }).click()
  await t.win.waitForSelector('[data-testid=checkpoints-panel]', { timeout: 8000 })
}

async function closePanel(t) {
  await t.win.keyboard.press('Escape')
  await t.win.waitForSelector('[data-testid=checkpoints-panel]', { state: 'detached', timeout: 5000 })
}

async function beginHeldStep(t, pane, label, hold) {
  writeFileSync(hold, '')
  holdGit(t, hold)
  await t.typeInto(pane, label)
  const line = t.win.locator('[data-testid=pane-saving]')
  await line.waitFor({ timeout: 8000 })
  return line
}

async function finishHeldStep(t, repo, pane, line, hold, file) {
  rmSync(hold)
  await line.waitFor({ state: 'detached', timeout: 12000 })
  await t.waitForState(pane, 'working', 12000)
  writeFileSync(join(repo, file), file)
  await t.waitForState(pane, 'idle', 12000)
}

export default async function checkpointsScope() {
  const repo = makeRepo()
  const t = await launch('checkpoints-scope', { cwd: repo })
  const { win } = t
  let results = []

  try {
    await t.step('a project scope the person chose stays', async () => {
      const hold = join(t.world, 'hold-manual')
      await t.startAgent('Test Agent')
      const line = await beginHeldStep(t, 0, 'manual scope step', hold)
      await openPanel(t, 0)
      const project = win.locator('[data-testid=checkpoints-project]')
      await project.waitFor({ timeout: 8000 })
      await project.click()
      await finishHeldStep(t, repo, 0, line, hold, 'manual.txt')
      const step = win.locator('[data-testid=checkpoint-step]', { hasText: 'manual scope step' })
      await step.waitFor({ timeout: 8000 })
      t.check('the chosen project scope stays', (await project.getAttribute('aria-pressed')) === 'true')
      const text = await step.innerText()
      t.check('the project step keeps its files folded', !text.includes('manual.txt'), text.replace(/\n/g, ' '))
    })

    await closePanel(t)

    await t.step('an automatic project scope follows the pane step', async () => {
      const hold = join(t.world, 'hold-auto')
      await t.startAgent('Test Agent')
      const line = await beginHeldStep(t, 1, 'automatic scope step', hold)
      await openPanel(t, 1)
      const project = win.locator('[data-testid=checkpoints-project]')
      const pane = win.locator('[data-testid=checkpoints-pane]')
      await project.waitFor({ timeout: 8000 })
      t.check('the panel begins on the project', (await project.getAttribute('aria-pressed')) === 'true')
      await finishHeldStep(t, repo, 1, line, hold, 'automatic.txt')
      await win.waitForFunction(() => document.querySelector('[data-testid=checkpoints-pane]')?.getAttribute('aria-pressed') === 'true', undefined, { timeout: 8000 })
      t.check('the panel moves to this pane', (await pane.getAttribute('aria-pressed')) === 'true')
      const step = win.locator('[data-testid=checkpoint-step]', { hasText: 'automatic scope step' })
      await step.waitFor({ timeout: 8000 })
      const text = await step.innerText()
      t.check('the pane step shows its file names', text.includes('automatic.txt'), text.replace(/\n/g, ' '))
    })
  } finally {
    results = await t.close()
    rmSync(repo, { recursive: true, force: true })
  }

  return results
}
