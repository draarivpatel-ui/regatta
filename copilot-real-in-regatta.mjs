// Drives the built Regatta app with the real GitHub Copilot CLI, an invented home and no sign-in.
// Not part of the app or its CI suite. COPILOT_REAL must name the real copilot executable.

import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { launch } from './scripts/e2e/lib.mjs'

const out = process.env.FLEET_OUT || mkdtempSync(join(tmpdir(), 'regatta-copilot-real-out-'))
mkdirSync(out, { recursive: true })
const results = []
const notes = []

function check(label, ok, detail = '') {
  results.push({ label, ok: Boolean(ok), detail })
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}`)
}

function note(label, text) {
  notes.push({ label, text })
  console.log(`  NOTE  ${label}: ${text}`)
}

function save(name, text) {
  writeFileSync(join(out, `${name}.txt`), text.replace(/\r/g, '\\r\n'))
}

function copyShots(t, prefix) {
  try {
    for (const file of readdirSync(t.shots)) {
      if (file.endsWith('.png')) copyFileSync(join(t.shots, file), join(out, `${prefix}-${file}`))
    }
  } catch {
    // A missing screenshot directory is not one of the product checks.
  }
}

function merge(t, prefix) {
  copyShots(t, prefix)
  return t.close()
}

async function sleep(win, ms) {
  await win.waitForTimeout(ms)
}

async function waitFor(t, label, fn, timeout = 15000) {
  let last = ''
  for (const end = Date.now() + timeout; Date.now() < end; await t.win.waitForTimeout(100)) {
    try {
      const value = await fn()
      if (value) return value
    } catch (err) {
      last = String(err?.message ?? err).split('\n')[0]
    }
  }
  try {
    save(`debug-${label.replace(/\W+/g, '-').slice(0, 48)}`, `state=${await stateOf(t)}\n${await textOf(t)}`)
    const id = await t.sessionId(0)
    const raw = await t.win.evaluate((sessionId) => window.regatta.invoke('session:snapshot', sessionId), id)
    writeFileSync(join(out, `debug-${label.replace(/\W+/g, '-').slice(0, 48)}.raw`), raw.data)
  } catch {
    // Debugging output must never hide the real failure.
  }
  throw new Error(`${label} was not seen${last ? ` (${last})` : ''}`)
}

async function textOf(t, i = 0) {
  try {
    return await t.textOf(i)
  } catch {
    return ''
  }
}

async function waitForText(t, label, re, timeout = 15000) {
  return waitFor(t, label, async () => {
    const text = await textOf(t)
    return re.test(text) ? text : null
  }, timeout)
}

async function stateOf(t) {
  return (await t.stateOf(0)) || 'missing'
}

async function waitForState(t, wanted, timeout = 15000) {
  return waitFor(t, `state ${wanted}`, async () => (await stateOf(t)) === wanted ? wanted : null, timeout)
}

async function waitForStateNot(t, unwanted, timeout = 10000) {
  return waitFor(t, `state other than ${unwanted}`, async () => {
    const state = await stateOf(t)
    return state !== unwanted ? state : null
  }, timeout)
}

async function pressInPane(t, key) {
  await t.pane(0).locator('.xterm').click()
  await t.win.keyboard.press(key)
}

async function snapshot(t, name) {
  const text = await textOf(t)
  save(name, `state=${await stateOf(t)}\n${text}`)
  await t.shot(name).catch(() => undefined)
  return text
}

function flatten(text) {
  return text.replace(/\s+/g, ' ').trim()
}

function differed(before, after) {
  return flatten(before) !== flatten(after)
}

function makeBase(name) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), `regatta-copilot-real-${name}-`)))
  const home = join(base, 'home')
  const profile = join(base, 'profile')
  const project = join(base, 'project')
  for (const dir of [home, profile, project]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(project, 'README.md'), 'invented copilot proof project\n')
  writeFileSync(join(home, '.gitconfig'), '[user]\n\tname = Regatta Test\n\temail = regatta@example.invalid\n[init]\n\tdefaultBranch = main\n')
  return { base, home, profile, project }
}

const copilot = process.env.COPILOT_REAL
if (!copilot) throw new Error('COPILOT_REAL must name the real copilot executable')
const copilotPath = realpathSync(copilot)
const nodeBin = dirname(process.execPath)
const cleanPath = [dirname(copilot), nodeBin, '/usr/local/bin', '/usr/bin', '/bin'].filter((x, i, a) => x && a.indexOf(x) === i).join(delimiter)

function envFor(home) {
  return {
    HOME: home,
    CFFIXED_USER_HOME: home,
    REGATTA_TEST_HOME: home,
    GIT_CONFIG_GLOBAL: join(home, '.gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    PATH: cleanPath,
    SHELL: '/bin/bash'
  }
}

function writeProviderConfig(home, port) {
  const dir = join(home, '.copilot')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'providers.json'), JSON.stringify({
    providers: [{ name: 'probe-provider', type: 'openai', baseUrl: `http://127.0.0.1:${port}/v1` }],
    models: [{ id: 'probe-model', provider: 'probe-provider', maxPromptTokens: 128000, maxOutputTokens: 512, capabilities: { supports: { streaming: true, toolCalls: true } } }]
  }, null, 2))
  writeFileSync(join(dir, 'settings.json'), JSON.stringify({ model: 'probe-provider/probe-model' }, null, 2))
}

function startProvider() {
  const requests = []
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url?.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'probe-model', object: 'model' }] }))
      return
    }
    if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'not found' }))
      return
    }
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      let parsed = null
      try { parsed = JSON.parse(body) } catch { /* The count still proves that Copilot called the provider. */ }
      requests.push({ url: req.url, model: parsed?.model ?? null, messages: parsed?.messages?.length ?? null, tools: Array.isArray(parsed?.tools) ? parsed.tools.length : null })
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive'
      })
      const chunk = (delta, finish = null) => `data: ${JSON.stringify({
        id: 'chatcmpl-probe',
        object: 'chat.completion.chunk',
        created: 1780000000,
        model: 'probe-model',
        choices: [{ index: 0, delta, finish_reason: finish }]
      })}\n\n`
      const write = (text) => {
        try { res.write(text) } catch { /* The CLI may cancel the request. */ }
      }
      write(chunk({ role: 'assistant' }))
      const pieces = ['orchid', ' baseline']
      pieces.forEach((piece, i) => {
        setTimeout(() => write(chunk({ content: piece })), 1800 + i * 500)
      })
      setTimeout(() => {
        write(chunk({}, 'stop'))
        write('data: [DONE]\n\n')
        try { res.end() } catch { /* The CLI may cancel the request. */ }
      }, 3100)
    })
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      resolve({
        port,
        requests,
        close: () => new Promise((done) => {
          server.closeAllConnections?.()
          server.close(() => done())
        })
      })
    })
  })
}

function versionIn(home) {
  return execFileSync(copilot, ['--version'], {
    encoding: 'utf8',
    timeout: 10000,
    env: {
      HOME: home,
      PATH: cleanPath,
      SHELL: '/bin/bash'
    }
  }).trim().split('\n')[0]
}

async function providerTurnRun() {
  const { base, home, profile, project } = makeBase('provider')
  const provider = await startProvider()
  writeProviderConfig(home, provider.port)
  const version = versionIn(home)
  note('provider run copilot version', version)
  const env = envFor(home)
  let t = await launch('copilot-real-provider', { cwd: project, profile, env })
  try {
    await t.step('a real copilot turn through an invented local provider', async () => {
      await t.win.evaluate(() => window.regatta.invoke('prefs:set', { returnPanes: true }))
      await t.startAgent('GitHub Copilot')
      await waitForText(t, 'the provider run trust question', /Do you trust the files in this folder\?/, 45000)
      await waitForState(t, 'waiting', 8000)
      await pressInPane(t, 'Enter')
      await waitFor(t, 'the provider input screen after trust', async () => {
        const text = await textOf(t)
        return !/Do you trust the files in this folder\?/.test(text) && /probe-provider\/probe-model/.test(text) ? text : null
      }, 60000)
      await waitForState(t, 'idle', 45000)
      await snapshot(t, 'provider-01-ready')
      await t.typeInto(0, 'Say only what the model sends.')
      await sleep(t.win, 1400)
      const workingText = await snapshot(t, 'provider-02-working')
      check('the real pane stays working after the first prompt', await stateOf(t) === 'working', `state=${await stateOf(t)}`)
      await waitForText(t, 'the local provider answer', /orchid baseline/i, 30000)
      await snapshot(t, 'provider-03-answer')
      await waitForState(t, 'idle', 30000)
      await snapshot(t, 'provider-04-idle')
      save('provider-requests', JSON.stringify(provider.requests, null, 2))
      check('the real copilot called the invented provider once', provider.requests.length === 1, `${provider.requests.length} requests`)
      check('the working screen was captured', workingText.length > 0, flatten(workingText).slice(0, 120))
      await typeSlash(t, '/exit')
      const state = await waitFor(t, 'provider copilot done after /exit', async () => ['done', 'failed'].includes(await stateOf(t)) ? await stateOf(t) : null, 20000)
      await snapshot(t, 'provider-05-exit')
      check('the provider copilot quits cleanly', state === 'done', `state=${state}`)
    })
  } finally {
    results.push(...await merge(t, 'provider'))
  }

  t = await launch('copilot-real-provider-restart', { cwd: project, profile, env })
  try {
    await t.step('the ended provider chat can be continued after restart', async () => {
      await waitFor(t, 'a returned provider pane', async () => (await t.win.locator('[data-testid=returned-pane]').count()) === 1, 12000)
      const text = await t.win.locator('[data-testid=returned-pane]').innerText()
      save('provider-restart-returned-pane', text)
      await t.shot('provider-restart-returned-pane').catch(() => undefined)
      check('quitting keeps the ended copilot chat for Continue', /Continue chat/i.test(text), flatten(text).slice(0, 180))
    })
  } finally {
    results.push(...await merge(t, 'provider-restart'))
    await provider.close()
    rmSync(base, { recursive: true, force: true })
  }
}

async function escapeTrustRun() {
  const { base, home, profile, project } = makeBase('escape')
  const version = versionIn(home)
  note('escape run copilot version', version)
  const t = await launch('copilot-real-escape', { cwd: project, profile, env: envFor(home) })
  try {
    await t.step('real copilot trust question answered by Escape', async () => {
      await t.startAgent('GitHub Copilot')
      const trust = await waitForText(t, 'the real trust question', /Do you trust the files in this folder\?/, 45000)
      save('escape-01-trust', trust)
      await waitForState(t, 'waiting', 8000)
      await snapshot(t, 'escape-02-waiting')
      await pressInPane(t, 'Escape')
      const state = await waitForStateNot(t, 'waiting', 12000)
      await sleep(t.win, 1000)
      const later = await snapshot(t, 'escape-03-after-escape')
      check('escape does not leave the trust question waiting', (await stateOf(t)) !== 'waiting', `first=${state} later=${await stateOf(t)}`)
      check('escape answer changes the real trust screen', differed(trust, later) || ['done', 'failed'].includes(await stateOf(t)), `state=${await stateOf(t)}`)
    })
  } finally {
    results.push(...await merge(t, 'escape'))
    rmSync(base, { recursive: true, force: true })
  }
}

async function typeSlash(t, command) {
  // The keyboard path can drop letters while Copilot opens its slash menu. This is the same IPC the pane's
  // key handler uses, with the whole command in one write; what runs afterwards is still the real CLI.
  const id = await t.sessionId(0)
  await t.win.evaluate(([session, text]) => window.regatta.send('session:write', session, text), [id, `${command}\r`])
}

async function commandScreen(t, command, name, expectRe) {
  const before = await snapshot(t, `${name}-before`)
  await typeSlash(t, command)
  const shown = await waitFor(t, `${command} screen`, async () => {
    const text = await textOf(t)
    return differed(before, text) && expectRe.test(text) && !expectRe.test(before) ? text : null
  }, 12000)
  save(`${name}-shown`, `state=${await stateOf(t)}\n${shown}`)
  await t.shot(`${name}-shown`).catch(() => undefined)
  await pressInPane(t, 'Escape')
  await sleep(t.win, 900)
  const left = await snapshot(t, `${name}-left`)
  return { shown, left }
}

async function enterAndRestartRun() {
  const { base, home, profile, project } = makeBase('enter')
  const version = versionIn(home)
  note('enter run copilot version', version)
  check('the command is GitHub Copilot CLI', /GitHub Copilot CLI \d+\.\d+\.\d+/.test(version), version)
  const env = envFor(home)
  let t = await launch('copilot-real-enter', { cwd: project, profile, env })
  try {
    await t.step('real copilot starts in the built app and answers trust by Enter', async () => {
      await t.win.evaluate(() => window.regatta.invoke('prefs:set', { returnPanes: true }))
      const agents = await t.win.evaluate(() => window.regatta.invoke('agents:list'))
      const found = agents.find((agent) => agent.kind === 'copilot')
      check('the app detects the real copilot command', Boolean(found?.installed) && /GitHub Copilot CLI/.test(found?.version ?? ''), `${found?.path ?? 'missing'} ${found?.version ?? ''}`)
      await t.startAgent('GitHub Copilot')
      const trust = await waitForText(t, 'the real trust question', /Do you trust the files in this folder\?/, 45000)
      save('enter-01-trust', trust)
      await waitForState(t, 'waiting', 8000)
      await snapshot(t, 'enter-02-trust-waiting')
      await pressInPane(t, 'Enter')
      const ready = await waitFor(t, 'the signed-out input screen after trust', async () => {
        const text = await textOf(t)
        return !/Do you trust the files in this folder\?/.test(text) && /Please use \/login to sign in to use Copilot/i.test(text) ? text : null
      }, 60000)
      save('enter-03-after-trust', ready)
      await waitForState(t, 'idle', 45000)
      await snapshot(t, 'enter-04-idle')
    })

    await t.step('/login is shown and left without signing in', async () => {
      const { shown, left } = await commandScreen(t, '/login', 'enter-05-login', /github enterprise|github\.com|choose.*account|device code|verification code/i)
      check('/login changed the real copilot screen', differed(shown, left) || differed(await textOf(t), shown), '')
      check('no sign-in completed in the invented home', !/signed in|logged in|authentication successful/i.test(await textOf(t)), '')
    })

    await t.step('/help is shown and left', async () => {
      const { shown } = await commandScreen(t, '/help', 'enter-06-help', /show full help|GLOBAL|shortcut/i)
      check('/help showed copilot help', /help|command|shortcut|clear|login|exit/i.test(shown), flatten(shown).slice(0, 120))
    })

    await t.step('/clear is typed in the real pane', async () => {
      const before = await snapshot(t, 'enter-07-clear-before')
      await typeSlash(t, '/clear')
      await sleep(t.win, 2500)
      const after = await snapshot(t, 'enter-08-clear-after')
      check('/clear leaves the pane usable', !['failed', 'missing'].includes(await stateOf(t)) && /fresh session|cleared|new session/i.test(after), `state=${await stateOf(t)} changed=${differed(before, after)}`)
    })

    await t.step('the real copilot quits and Regatta restarts with the pane returned', async () => {
      await typeSlash(t, '/exit')
      const state = await waitFor(t, 'copilot done after /exit', async () => ['done', 'failed'].includes(await stateOf(t)) ? await stateOf(t) : null, 20000)
      const exitText = await snapshot(t, 'enter-09-exit')
      check('the real copilot quits from its own command', state === 'done', `state=${state}`)
      note('exit screen tail', flatten(exitText).slice(-300))
    })
  } finally {
    results.push(...await merge(t, 'enter'))
  }

  t = await launch('copilot-real-restart', { cwd: project, profile, env })
  try {
    await t.step('the restarted app returns the pane', async () => {
      await waitFor(t, 'a returned pane', async () => (await t.win.locator('[data-testid=returned-pane]').count()) === 1, 12000)
      const text = await t.win.locator('[data-testid=returned-pane]').innerText()
      save('restart-01-returned-pane', text)
      await t.shot('restart-01-returned-pane').catch(() => undefined)
      check('the restarted app returns the copilot pane', /copilot/i.test(text), flatten(text).slice(0, 160))
      check('a chat cleared before quitting is not offered for Continue', /Start GitHub Copilot/i.test(text) && !/Continue chat/i.test(text), flatten(text).slice(0, 180))
    })
  } finally {
    results.push(...await merge(t, 'restart'))
    rmSync(base, { recursive: true, force: true })
  }
}

try {
  await escapeTrustRun()
  await enterAndRestartRun()
  await providerTurnRun()
} catch (err) {
  check('the real in-app proof crashed', false, String(err?.message ?? err).split('\n')[0])
}

save('summary', [
  `copilot=${copilot}`,
  `copilotRealpath=${copilotPath}`,
  ...notes.map((x) => `NOTE ${x.label}: ${x.text}`),
  ...results.map((x) => `${x.ok ? 'PASS' : 'FAIL'} ${x.label}${x.detail ? ` (${x.detail})` : ''}`)
].join('\n'))
writeFileSync(join(out, 'result.json'), JSON.stringify({ results, notes }, null, 2))
const failed = results.filter((x) => !x.ok).length
console.log(failed ? `\n${failed} of ${results.length} real copilot checks failed` : `\nAll ${results.length} real copilot checks passed`)
console.log(`out=${out}`)
process.exit(failed ? 1 : 0)
