// Custom command line agents: add one in Settings, run it without a shell, keep its status honest,
// roll back its work, and keep its pane as text after the setting is removed.

import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launch } from './lib.mjs'

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 15000 })
}

function makeRepo() {
  const repo = mkdtempSync(join(tmpdir(), 'regatta-e2e-custom-'))
  git(['init', '-b', 'main'], repo)
  writeFileSync(join(repo, 'notes.txt'), 'one')
  git(['add', '.'], repo)
  git(['-c', 'user.name=Regatta Test', '-c', 'user.email=test@regatta.local', '-c', 'commit.gpgsign=false', 'commit', '-m', 'first commit'], repo)
  return repo
}

async function openAgentSettings(win) {
  await win.keyboard.press('Meta+,')
  await win.waitForSelector('[data-testid=settings-screen]', { timeout: 8000 })
  await win.click('[data-testid=settings-nav-agents]')
  await win.locator('[data-testid=settings-custom-add]').waitFor({ timeout: 8000 })
}

async function closeSettings(win) {
  await win.keyboard.press('Escape')
  await win.waitForFunction(() => !document.querySelector('[data-testid=settings-screen]'), null, { timeout: 8000 })
}

export default async function customAgents() {
  const repo = makeRepo()
  const script = join(repo, 'made-up-agent.mjs')
  const outputDir = mkdtempSync(join(tmpdir(), 'regatta-e2e-custom-output-'))
  const argvFile = join(outputDir, 'argv.txt')
  writeFileSync(
    script,
    `import { writeFileSync } from 'node:fs'\n` +
      `writeFileSync(${JSON.stringify(argvFile)}, process.argv.slice(1).join('|'))\n` +
      `process.stdout.write('made-up ready\\r\\nargv:' + process.argv.slice(1).join('|') + '\\r\\n')\n` +
      `let line = ''\n` +
      `process.stdin.on('data', (chunk) => {\n` +
      `  line += chunk\n` +
      `  if (!/[\\r\\n]/.test(chunk)) return\n` +
      `  const heard = line.replace(/[\\r\\n]+/g, '')\n` +
      `  if (heard.includes('make file')) writeFileSync('custom-made.txt', 'made')\n` +
      `  if (heard.includes('still here')) writeFileSync('after-delete.txt', 'still')\n` +
      `  process.stdout.write('heard:' + heard + '\\r\\n')\n` +
      `  line = ''\n` +
      `})\n`
  )
  const t = await launch('custom-agents', { cwd: repo })
  const { win } = t
  let results = []

  try {
    await t.step('add a custom agent in Settings', async () => {
      await openAgentSettings(win)
      await win.click('[data-testid=settings-custom-add]')
      await win.fill('[data-testid=settings-custom-name]', 'Made Up Agent')
      await win.fill('[data-testid=settings-custom-command]', 'node')
      await win.fill('[data-testid=settings-custom-args]', `${script}\ntwo words`)
      await win.click('[data-testid=settings-custom-save]')
      const row = win.locator('[data-testid=settings-agent-row][data-agent^="custom:"]')
      await row.waitFor({ timeout: 8000 })
      t.check('the row is in the same agents list', (await row.count()) === 1)
      t.check('the row uses its name', (await row.innerText()).includes('Made Up Agent'))
      const stored = JSON.parse(readFileSync(join(t.profile, 'regatta-settings.json'), 'utf8'))
      t.check('settings store it as data', Array.isArray(stored.customAgents) && stored.customAgents.length === 1)
      t.check('the command and arguments are exact', stored.customAgents?.[0]?.command === 'node' && stored.customAgents?.[0]?.args?.join('|') === `${script}|two words`)
      copyFileSync(join(t.profile, 'regatta-settings.json'), join(t.shots, 'new-settings.json'))
      await t.shot('01-settings-dark')
    })

    await t.step('inspect the row in a light theme', async () => {
      await win.evaluate(() => window.regatta.invoke('prefs:set', { theme: 'daylight' }))
      await win.waitForFunction(() => getComputedStyle(document.documentElement).getPropertyValue('--color-bg').trim() === '#f2f5f8', null, { timeout: 8000 })
      await win.waitForTimeout(300)
      await t.shot('02-settings-light')
      await win.evaluate(() => window.regatta.invoke('prefs:set', { theme: 'harbor' }))
      await win.waitForFunction(() => getComputedStyle(document.documentElement).getPropertyValue('--color-bg').trim() === '#0b0e13', null, { timeout: 8000 })
      t.check('light and dark screenshots were captured', existsSync(join(t.shots, '01-settings-dark.png')) && existsSync(join(t.shots, '02-settings-light.png')))
    })

    await t.step('start it from New pane with exact arguments', async () => {
      await closeSettings(win)
      t.check('saving and scanning it did not start it', !existsSync(argvFile))
      await win.click('[data-testid=new-pane-button]')
      const item = win.locator('[data-testid=new-pane-menu] button', { hasText: 'Made Up Agent' })
      t.check('New pane offers it', (await item.count()) === 1)
      await item.first().click()
      await win.waitForSelector('[data-testid=pane]', { timeout: 10000 })
      const started = Date.now()
      let text = ''
      while (Date.now() - started < 8000 && !(existsSync(argvFile) && text.includes('made-up ready'))) {
        await win.waitForTimeout(250)
        text = await t.textOf(0)
      }
      t.check('the program started', text.includes('made-up ready'), text.replace(/\s+/g, ' ').slice(0, 180))
      t.check('the argument with a space stayed one argument', existsSync(argvFile) && readFileSync(argvFile, 'utf8') === `${script}|two words`, existsSync(argvFile) ? readFileSync(argvFile, 'utf8') : 'missing argv.txt')
      await t.shot('03-pane')
    })

    await t.step('its state never guesses ready', async () => {
      await t.typeInto(0, 'make file')
      await t.waitForState(0, 'working', 8000)
      const started = Date.now()
      let sawIdle = false
      let state = ''
      while (Date.now() - started < 12000) {
        state = String(await t.stateOf(0))
        if (state === 'idle') sawIdle = true
        if (state === 'quiet' && Date.now() - started > 1000) break
        await win.waitForTimeout(300)
      }
      t.check('the made-up program wrote in the project', existsSync(join(repo, 'custom-made.txt')))
      t.check('it never became idle', !sawIdle)
      t.check('silence becomes quiet', state === 'quiet', state)
    })

    await t.step('checkpoints roll its step back', async () => {
      await win.locator('[data-testid=pane] button[aria-label="Pane actions"]').first().click()
      await win.locator('[data-testid=pane] button', { hasText: 'Checkpoints' }).first().click()
      await win.waitForSelector('[data-testid=checkpoint-step]', { timeout: 10000 })
      const text = await win.locator('[data-testid=checkpoint-step]').first().innerText()
      t.check('the step names the file', text.includes('custom-made.txt'), text.replace(/\n/g, ' '))
      await win.locator('[data-testid=checkpoint-rollback]').first().click()
      await win.locator('[data-testid=checkpoint-confirm]').first().click()
      await win.waitForSelector('[data-testid=checkpoint-result]', { timeout: 8000 })
      await win.waitForTimeout(300)
      t.check('the file is rolled back', !existsSync(join(repo, 'custom-made.txt')))
      await t.shot('04-rollback')
      await win.keyboard.press('Escape')
      await win.waitForSelector('[data-testid=checkpoints-panel]', { state: 'detached', timeout: 5000 })
    })

    await t.step('removing the setting keeps the pane as text', async () => {
      await openAgentSettings(win)
      await win.locator('[data-testid=settings-custom-remove][data-agent^="custom:"]').click()
      await win.click('[data-testid=settings-custom-remove-confirm]')
      await win.waitForFunction(() => !document.querySelector('[data-testid=settings-agent-row][data-agent^="custom:"]'), null, { timeout: 8000 })
      t.check('the row is gone', true)
      await closeSettings(win)
      t.check('the pane is still open', (await win.locator('[data-testid=pane]').count()) === 1)
      const before = await t.textOf(0)
      await t.typeInto(0, 'still here')
      const started = Date.now()
      let text = before
      while (Date.now() - started < 5000 && !text.includes('heard:still here')) {
        await win.waitForTimeout(250)
        text = await t.textOf(0)
      }
      t.check('the terminal still answers as text and output', text.includes('heard:still here'))
      t.check('the running program was not disturbed', existsSync(join(repo, 'after-delete.txt')))
      await t.shot('05-pane-after-remove')
    })

    await t.step('a removed agent cannot restart but the pane stays', async () => {
      await win.locator('[data-testid=pane] button[aria-label="Pane actions"]').first().click()
      await win.locator('[data-testid=pane] button', { hasText: /^Restart/ }).first().click()
      await win.waitForFunction(() => document.body.innerText.includes('is not in Settings anymore. The pane stays open as text.'), null, { timeout: 8000 })
      t.check('the restart error is clear', true)
      t.check('the same pane remains', (await win.locator('[data-testid=pane]').count()) === 1)
      await t.shot('06-restart-refused')
    })
  } finally {
    results = await t.close()
    rmSync(repo, { recursive: true, force: true })
    rmSync(outputDir, { recursive: true, force: true })
  }

  return results
}
