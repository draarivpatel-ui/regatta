// Isolated crew panes: a per-project setup command is typed once, runs visibly before the agent,
// and a failing setup keeps the agent from starting.

import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launch } from './lib.mjs'

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 15000 })
}

function makeRepo() {
  const repo = mkdtempSync(join(tmpdir(), 'regatta-e2e-setup-repo-'))
  git(['init', '-q', '-b', 'main'], repo)
  writeFileSync(join(repo, 'README.md'), '# made up setup project\n')
  git(['add', '.'], repo)
  git(['-c', 'user.name=Regatta Test', '-c', 'user.email=test@regatta.local', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'first commit'], repo)
  return repo
}

async function setCount(win, kind, target) {
  const row = win.locator(`[data-testid=crew-row][data-agent="${kind}"]`)
  for (let i = 0; i < 8; i++) {
    const now = Number((await row.locator('[data-testid=crew-count]').innerText()).trim())
    if (now === target) return
    await row.locator(`[data-testid=${now < target ? 'crew-plus' : 'crew-minus'}]`).click()
    await win.waitForTimeout(60)
  }
  throw new Error(`${kind} never reached ${target}`)
}

async function pickOnlyFake(win) {
  const kinds = await win.locator('[data-testid=crew-row]').evaluateAll((rows) => rows.map((r) => r.dataset.agent))
  for (const kind of kinds) await setCount(win, kind, kind === 'fake' ? 1 : 0)
}

async function openCrew(win) {
  await win.click('[data-testid=new-pane-button]')
  await win.locator('[data-testid=new-pane-menu] button', { hasText: 'Start a crew' }).first().click()
  await win.waitForSelector('[data-testid=launchset-dialog]', { timeout: 10000 })
  await win.waitForSelector('[data-testid=crew-isolate][data-git="ready"]', { timeout: 10000 })
}

function worktreeFor(repo) {
  const lines = git(['worktree', 'list'], repo).trim().split('\n')
  if (lines.length < 2) return null
  return lines[1].match(/^(.*?)\s+[0-9a-f]{7,}\s/)?.[1] ?? null
}

function keepShots(t, name) {
  if (existsSync(t.shots)) cpSync(t.shots, join(process.cwd(), 'shots', name), { recursive: true })
}

async function waitForSavedSetup(profile, repo, command) {
  let saved
  const root = realpathSync(repo)
  const end = Date.now() + 6000
  while (Date.now() < end && saved !== command) {
    try {
      const settings = JSON.parse(readFileSync(join(profile, 'regatta-settings.json'), 'utf8'))
      saved = settings.prefs?.projectSetupCommands?.[root] ?? settings.prefs?.projectSetupCommands?.[repo]
    } catch {
      // The settings writer renames the file into place, so a read can catch the moment before it.
    }
    if (saved !== command) await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return saved
}

async function typeSetupInSettings(t, repo, command, shot) {
  const { win } = t
  await win.keyboard.press('Meta+,')
  await win.waitForSelector('[data-testid=settings-screen]', { timeout: 8000 })
  await win.fill('[data-testid=settings-project-setup]', command)
  const saved = await waitForSavedSetup(t.profile, repo, command)
  await win.waitForTimeout(200)
  await t.shot(shot)
  await win.keyboard.press('Escape')
  await win.waitForFunction(() => !document.querySelector('[data-testid=settings-screen]'), null, { timeout: 8000 })
  return saved
}

async function startIsolatedFake(win) {
  await openCrew(win)
  await win.click('[data-testid=crew-isolate]')
  await pickOnlyFake(win)
  await win.click('[data-testid=crew-start]')
  await win.waitForFunction(() => document.querySelectorAll('[data-testid=pane]').length === 1, null, { timeout: 10000 })
}

export default async function isolatedSetup() {
  const results = []

  const repo = makeRepo()
  const control = mkdtempSync(join(tmpdir(), 'regatta-e2e-setup-control-'))
  const gate = join(control, 'gate')
  const command = `printf 'visible setup\\n'; while [ ! -f '${gate}' ]; do sleep 0.05; done; echo setup > setup-output.txt`
  const t = await launch('isolated-setup', { cwd: repo })
  const { win } = t
  try {
    await t.step('type the project setup in the project settings', async () => {
      const saved = await typeSetupInSettings(t, repo, command, '01-setup-command-dark')
      t.check('the typed command is saved for this project', saved === command, String(saved))
      const settings = JSON.parse(readFileSync(join(t.profile, 'regatta-settings.json'), 'utf8'))
      t.check('the rest of the settings file stays readable', settings.prefs?.welcomeSeen === true)
    })

    await t.step('setup output is visible before the test agent starts', async () => {
      await startIsolatedFake(win)
      await win.waitForFunction(
        (id) => window.__regattaText(id).includes('visible setup'),
        await t.sessionId(0),
        { timeout: 10000 }
      )
      const before = await t.textOf(0)
      t.check('the agent banner is not there yet', !before.includes('Test Agent'))
      const state = await t.stateOf(0)
      t.check('the pane is not idle or done during setup', state !== 'idle' && state !== 'done', String(state))
      await t.shot('02-setup-running-dark')
      writeFileSync(gate, 'go\n')
      await win.waitForFunction(
        (id) => window.__regattaText(id).includes('Test Agent'),
        await t.sessionId(0),
        { timeout: 10000 }
      )
      const worktree = worktreeFor(repo)
      t.check('the worktree exists', typeof worktree === 'string', String(worktree))
      t.check('setup finished in the worktree', worktree !== null && existsSync(join(worktree, 'setup-output.txt')), String(worktree))
      await t.shot('03-agent-after-setup-dark')

      await t.typeInto(0, 'build the app')
      await t.waitForState(0, 'working', 6000)
      await win.waitForTimeout(1200)
      writeFileSync(join(worktree, 'agent-output.txt'), 'written during the agent step\n')
      await t.waitForState(0, 'idle', 12000)
      await win.locator('[data-testid=pane] button[aria-label="Pane actions"]').first().click()
      await win.locator('[data-testid=pane] button', { hasText: 'Checkpoints' }).first().click()
      await win.waitForSelector('[data-testid=checkpoints-pane]', { timeout: 10000 })
      if ((await win.locator('[data-testid=checkpoints-pane]').getAttribute('aria-pressed')) !== 'true') {
        await win.locator('[data-testid=checkpoints-pane]').click()
      }
      await win.waitForSelector('[data-testid=checkpoint-file-name]', { timeout: 10000 })
      const fileNames = await win.locator('[data-testid=checkpoint-file-name]').allInnerTexts()
      t.check('the agent step names its own file', fileNames.includes('agent-output.txt'), fileNames.join(', '))
      t.check('the agent step does not name the setup file', !fileNames.includes('setup-output.txt'), fileNames.join(', '))
      await win.waitForTimeout(300)
      const stepCard = win.locator('[data-testid=checkpoint-step]', { hasText: 'build the app' }).first()
      await stepCard.locator('[data-testid=checkpoint-rollback]').click()
      await stepCard.locator('[data-testid=checkpoint-confirm]:enabled').waitFor({ timeout: 10000 })
      await stepCard.locator('[data-testid=checkpoint-confirm]').click()
      await win.waitForSelector('[data-testid=checkpoint-result]', { timeout: 10000 })
      const resultText = await win.locator('[data-testid=checkpoint-result]').innerText()
      t.check('the roll back answers for the one listed file', /Rewound 1 of 1 files/.test(resultText), resultText.replace(/\n/g, ' '))
      t.check('rolling back removes the agent file', !existsSync(join(worktree, 'agent-output.txt')), resultText.split('\n')[0])
      t.check('rolling back keeps what setup wrote', existsSync(join(worktree, 'setup-output.txt')))
    })
  } finally {
    results.push(...(await t.close()))
    keepShots(t, 'isolated-setup')
    rmSync(repo, { recursive: true, force: true })
    rmSync(control, { recursive: true, force: true })
  }

  const failingRepo = makeRepo()
  const profile = mkdtempSync(join(tmpdir(), 'regatta-e2e-setup-profile-'))
  mkdirSync(profile, { recursive: true })
  writeFileSync(join(profile, 'regatta-settings.json'), JSON.stringify({ prefs: { welcomeSeen: true, theme: 'paper' } }))
  const light = await launch('isolated-setup-light', { cwd: failingRepo, profile })
  try {
    await light.step('a failing setup says so and the agent never starts', async () => {
      const failureCommand = "printf 'setup broke\\n'; exit 9"
      const saved = await typeSetupInSettings(light, failingRepo, failureCommand, '04-setup-command-light')
      light.check('the light profile saves the typed command', saved === failureCommand, String(saved))
      await startIsolatedFake(light.win)
      await light.win.waitForFunction(
        (id) => window.__regattaText(id).includes('Setup failed:'),
        await light.sessionId(0),
        { timeout: 10000 }
      )
      const text = await light.textOf(0)
      light.check('the failure output is visible', text.includes('setup broke'))
      light.check('the agent banner never appears', !text.includes('Test Agent'))
      light.check('the pane is failed', (await light.stateOf(0)) === 'failed', String(await light.stateOf(0)))
      const worktree = worktreeFor(failingRepo)
      light.check('the folder stays', worktree !== null && existsSync(worktree), String(worktree))
      await light.shot('05-setup-failed-light')
    })
  } finally {
    results.push(...(await light.close()))
    keepShots(light, 'isolated-setup-light')
    rmSync(failingRepo, { recursive: true, force: true })
    rmSync(profile, { recursive: true, force: true })
  }

  return results
}
