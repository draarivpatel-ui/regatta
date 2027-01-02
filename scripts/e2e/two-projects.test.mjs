// Two projects side by side: pane identity, checkpoints, isolation, setup, trash and missing folders.

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launch } from './lib.mjs'

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 15000 })
}

function makeRepo(path) {
  mkdirSync(path, { recursive: true })
  git(['init', '-q', '-b', 'shared-branch'], path)
  writeFileSync(join(path, 'same.txt'), `${path.endsWith('inner-project') ? 'inner' : 'outer'} one`)
  git(['add', '.'], path)
  git(['-c', 'user.name=Regatta Test', '-c', 'user.email=test@regatta.local', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'first'], path)
  return path
}

function invoke(win, channel, ...args) {
  return win.evaluate(([c, a]) => window.regatta.invoke(c, ...a), [channel, args])
}

async function invokeCatch(win, channel, ...args) {
  try {
    return { value: await invoke(win, channel, ...args) }
  } catch (err) {
    return { error: String(err instanceof Error ? err.message : err) }
  }
}

async function waitForText(file, expected, timeout = 10000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    if (existsSync(file) && readFileSync(file, 'utf8') === expected) return true
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return existsSync(file) && readFileSync(file, 'utf8') === expected
}

function read(file) {
  return existsSync(file) ? readFileSync(file, 'utf8') : ''
}

function real(path) {
  try {
    return path ? realpathSync(path) : null
  } catch {
    return path
  }
}

async function freePort() {
  const server = createServer()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  await new Promise((resolve) => server.close(resolve))
  return port
}

async function waitForUrl(url, timeout = 10000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    try {
      const answer = await fetch(url)
      if (answer.ok) return true
    } catch {
      // The server is not up yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 120))
  }
  return false
}

export default async function twoProjects() {
  const fixture = mkdtempSync(join(tmpdir(), 'regatta-e2e-two-projects-'))
  const outer = makeRepo(join(fixture, 'outer'))
  const inner = makeRepo(join(outer, 'inner-project'))
  const plain = join(fixture, 'plain', 'inner-project')
  const gone = join(fixture, 'gone-project')
  mkdirSync(plain, { recursive: true })
  mkdirSync(gone, { recursive: true })
  const profile = join(fixture, 'profile')
  mkdirSync(profile, { recursive: true })
  writeFileSync(
    join(profile, 'regatta-settings.json'),
    JSON.stringify({
      workspaceRoot: outer,
      recent: [plain, inner],
      prefs: {
        welcomeSeen: true,
        projectSetupCommands: {
          [outer]: "printf 'open setup\\n' > setup-proof.txt",
          [inner]: "printf 'inner setup\\n' > setup-proof.txt"
        }
      }
    })
  )

  const t = await launch('two-projects', { cwd: outer, profile })
  const { win } = t
  let results = []

  try {
    await t.step('panes can start in the open project and in a recent project', async () => {
      await t.startAgent('Test Agent')
      await t.waitForState(0, 'idle', 12000)

      await win.click('[data-testid=new-pane-button]')
      const firstMenuText = await win.locator('[data-testid=new-pane-menu]').innerText()
      t.check(
        'with one project the agents come before the project choices',
        firstMenuText.indexOf('Test Agent') !== -1 && firstMenuText.indexOf('Project for this pane') !== -1 && firstMenuText.indexOf('Test Agent') < firstMenuText.indexOf('Project for this pane'),
        firstMenuText.replace(/\n/g, ' | ')
      )
      t.check(
        'recent projects are behind one entry while only one project is open',
        firstMenuText.includes('Show recent projects') && !firstMenuText.includes('outer/inner-project'),
        firstMenuText.replace(/\n/g, ' | ')
      )
      await win.click('[data-testid=pane-recent-projects]')
      const choice = win.locator('[data-testid=pane-project-choice]', { hasText: 'outer/inner-project' }).first()
      await choice.waitFor({ timeout: 5000 })
      await choice.click()
      await win.waitForFunction(
        () => [...document.querySelectorAll('[data-testid=pane-project-choice]')].some((row) => row.textContent?.includes('outer/inner-project') && row.textContent.includes('chosen')),
        undefined,
        { timeout: 5000 }
      )
      const chosen = await win.locator('[data-testid=pane-project-choice]', { hasText: 'outer/inner-project' }).first().innerText()
      t.check('the chosen project is visible before the agent starts', chosen.includes('outer/inner-project') && chosen.includes('chosen'), chosen.replace(/\n/g, ' | '))
      await win.locator('[data-testid=new-pane-menu] button', { hasText: 'Test Agent' }).first().click()
      await win.waitForFunction(() => document.querySelectorAll('[data-testid=pane]').length === 2, undefined, { timeout: 10000 })
      await t.waitForState(1, 'idle', 12000)

      await win.waitForSelector('[data-testid=pane-project]', { timeout: 5000 })
      const labels = (await win.locator('[data-testid=pane-project]').allInnerTexts()).map((text) => text.trim())
      t.check('both panes name their projects', labels.join('|') === 'outer|inner-project', labels.join('|'))
      const wideChip = await t.pane(0).locator('[data-testid=status-chip]').innerText()
      t.check('a wider pane keeps its status time', wideChip.includes('·'), wideChip)
      await win.waitForTimeout(500)
      await t.pane(1).locator('[data-testid=pane-new-button]').click()
      await win.locator('[data-testid=new-pane-menu]').getByText('Start an agent in outer/inner-project', { exact: true }).waitFor({ timeout: 5000 })
      t.check('the pane plus selects its own repository', await win.locator('[data-testid=pane-project-choice]', { hasText: 'outer/inner-project' }).getByText('chosen').isVisible())
      await win.keyboard.press('Escape')
      await t.shot('01-two-projects-dark')
    })

    await t.step('the same file name rolls back in one project while the other works', async () => {
      await t.typeInto(0, 'change outer shared file')
      await t.waitForState(0, 'working', 8000)
      await win.waitForTimeout(1200)
      writeFileSync(join(outer, 'same.txt'), 'outer changed')
      await t.waitForState(0, 'idle', 12000)

      await t.typeInto(1, 'change inner shared file')
      await t.waitForState(1, 'working', 8000)
      await win.waitForTimeout(1200)
      writeFileSync(join(inner, 'same.txt'), 'inner changed')
      await t.waitForState(1, 'idle', 12000)

      await t.typeInto(0, 'outer keeps working')
      await t.waitForState(0, 'working', 8000)
      const otherWasWorking = (await t.stateOf(0)) === 'working'

      await t.pane(1).locator('button[aria-label="Pane actions"]').click()
      await t.pane(1).locator('button', { hasText: 'Checkpoints' }).click()
      await win.waitForSelector('[data-testid=checkpoints-panel]', { timeout: 8000 })
      const checkpointText = await win.locator('[data-testid=checkpoints-panel]').innerText()
      t.check('Checkpoints names the project while several are open', checkpointText.includes('Test Agent in inner-project'), checkpointText.split('\n').slice(0, 5).join(' | '))
      const step = win.locator('[data-testid=checkpoint-step]', { hasText: 'change inner shared file' }).first()
      await step.waitFor({ timeout: 8000 })
      await step.locator('[data-testid=checkpoint-rollback]').click()
      await win.waitForSelector('[data-testid=checkpoint-confirm]:enabled', { timeout: 8000 })
      await win.locator('[data-testid=checkpoint-confirm]').first().click()
      await win.waitForSelector('[data-testid=checkpoint-result]', { timeout: 10000 })

      t.check('the other pane really was working during the roll back', otherWasWorking)
      t.check('the nested project file went back', read(join(inner, 'same.txt')) === 'inner one', read(join(inner, 'same.txt')))
      t.check('the open project file stayed as its own step left it', read(join(outer, 'same.txt')) === 'outer changed', read(join(outer, 'same.txt')))

      await win.keyboard.press('Escape')
      writeFileSync(join(outer, 'outer-later.txt'), 'done')
      await t.waitForState(0, 'idle', 12000)
      const closeCheckpoints = win.locator('[data-testid=checkpoints-panel] button[aria-label=Close]')
      if ((await closeCheckpoints.count()) > 0) await closeCheckpoints.click()
      await win.waitForSelector('[data-testid=checkpoints-panel]', { state: 'detached', timeout: 5000 })
    })

    await t.step('an isolated pane uses the nested project, its branch and its setup command', async () => {
      await win.click('[data-testid=new-pane-button]')
      await win.locator('[data-testid=pane-project-choice]', { hasText: 'outer/inner-project' }).first().click()
      await win.click('[data-testid=pane-isolate-choice]')
      await win.locator('[data-testid=new-pane-menu] button', { hasText: 'Test Agent' }).first().click()
      await win.waitForFunction(() => document.querySelectorAll('[data-testid=pane]').length === 3, undefined, { timeout: 10000 })
      const sessionsBefore = await invoke(win, 'session:list')
      const isolated = sessionsBefore.find((session) => session.project === inner && session.cwd !== inner)
      t.check('the pane reports the nested project', isolated?.project === inner, String(isolated?.project))
      t.check('the pane runs in a worktree', typeof isolated.cwd === 'string' && isolated.cwd !== inner && isolated.cwd.includes('worktrees'), String(isolated.cwd))
      t.check('the original repository stays on the branch both repositories share', git(['branch', '--show-current'], inner).trim() === 'shared-branch')
      t.check("the worktree branch is Regatta's own", typeof isolated.branch === 'string' && isolated.branch.startsWith('regatta/test-agent-'), String(isolated.branch))

      const proofFile = join(isolated.cwd, 'setup-proof.txt')
      t.check('the setup command finished', await waitForText(proofFile, 'inner setup\n'), proofFile)
      const proof = read(proofFile)
      t.check('the nested project setup command ran', proof === 'inner setup\n', proof)
      t.check('the open project setup command did not run there', proof !== 'open setup\n', proof)
      t.check('the worktree has the nested project file', read(join(isolated.cwd, 'same.txt')) === 'inner one', read(join(isolated.cwd, 'same.txt')))

      const restarted = await invoke(win, 'session:restart', isolated.id)
      t.check('restart keeps the nested project', restarted.project === inner, String(restarted.project))
      t.check('restart keeps the same worktree', restarted.cwd === isolated.cwd, `${restarted.cwd} != ${isolated.cwd}`)

      const handed = await invoke(win, 'relay:continueIn', restarted.id, 'fake')
      t.check('handover keeps the nested project', handed.project === inner, String(handed.project))
      t.check('handover stays in the same worktree', handed.cwd === restarted.cwd, `${handed.cwd} != ${restarted.cwd}`)

      await invoke(win, 'session:remove', handed.id)
      await invoke(win, 'session:remove', restarted.id)
      let leftover = null
      const scanEnd = Date.now() + 10000
      while (Date.now() < scanEnd) {
        const scan = await invoke(win, 'storage:scan')
        leftover = (scan.leftovers ?? []).find((item) => item.path === isolated.cwd) ?? null
        if (leftover?.removable) break
        await win.waitForTimeout(300)
      }
      t.check('storage finds the leftover worktree', Boolean(leftover), String(leftover?.path))
      t.check('storage attributes it to the nested repository', real(leftover?.repo) === real(inner), String(leftover?.repo))
      t.check('nothing running in it keeps it', leftover?.removable === true, String(leftover?.reason))
      if (leftover?.removable) {
        const { path, repo, identity, state, branch } = leftover
        const removed = await invoke(win, 'storage:removeWorktrees', [path], { [path]: { repo, identity, state, branch } })
        t.check('the worktree moves to Regatta trash', (removed.moved ?? []).includes(leftover.path) && !existsSync(leftover.path), JSON.stringify({ moved: removed.moved, state: leftover.state }))
      }
    })

    await t.step('setup commands follow the same project through links and capitals', async () => {
      const linked = join(fixture, 'outer-through-a-link')
      symlinkSync(outer, linked, 'dir')
      const linkedPane = await invoke(win, 'session:create', { agent: 'fake', cols: 80, rows: 24, cwd: linked, isolate: true })
      t.check('a linked spelling of the open project opens as that project', linkedPane.project === outer, `${linkedPane.project} != ${outer}`)
      const linkedProof = join(linkedPane.cwd, 'setup-proof.txt')
      t.check('its setup command runs through the link', await waitForText(linkedProof, 'open setup\n'), read(linkedProof))
      await invoke(win, 'session:remove', linkedPane.id)

      const capitals = join(fixture, 'OUTER')
      if (existsSync(capitals)) {
        const capitalPane = await invoke(win, 'session:create', { agent: 'fake', cols: 80, rows: 24, cwd: capitals, isolate: true })
        t.check('another capitalization of the open project opens as that project', capitalPane.project === outer, `${capitalPane.project} != ${outer}`)
        const capitalProof = join(capitalPane.cwd, 'setup-proof.txt')
        t.check('its setup command runs through the capitalization', await waitForText(capitalProof, 'open setup\n'), read(capitalProof))
        await invoke(win, 'session:remove', capitalPane.id)
      }
    })

    await t.step('a Spot fix refuses a page served by another project', async () => {
      writeFileSync(join(plain, 'index.html'), '<h1>Plain project</h1>\n')
      const shellPane = await invoke(win, 'session:create', { agent: 'shell', cols: 80, rows: 24, cwd: plain })
      await win.waitForSelector(`[data-session="${shellPane.id}"] .xterm`, { timeout: 5000 })
      await win.waitForFunction((id) => /[$%#]\s*$/.test(window.__regattaText(id)), shellPane.id, { timeout: 10000 })
      const paneIds = await win.locator('[data-testid=pane]').evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-session')))
      const shellIndex = paneIds.indexOf(shellPane.id)
      t.check('the shell pane is visible', shellIndex !== -1, paneIds.join('|'))
      const port = await freePort()
      const serverCommand = `python3 -c "import http.server as h, socketserver as s; s.TCPServer(('127.0.0.1', ${port}), h.SimpleHTTPRequestHandler).serve_forever()"`
      await t.pane(shellIndex).locator('.xterm').click()
      await win.keyboard.type(serverCommand)
      await win.waitForFunction(([id, want]) => window.__regattaText(id).replace(/\s/g, '').includes(want.replace(/\s/g, '')), [shellPane.id, serverCommand], { timeout: 5000 })
      await win.keyboard.press('Enter')
      const url = `http://127.0.0.1:${port}/`
      const serverUp = await waitForUrl(url)
      const shellText = await win.evaluate((id) => window.__regattaText(id), shellPane.id)
      t.check('the server command reached the shell', shellText.replace(/\s/g, '').includes(serverCommand.replace(/\s/g, '')), shellText.slice(-300))
      t.check('the plain project server is up', serverUp, `${url} ${shellText.slice(-500)}`)
      const refused = await invokeCatch(win, 'spotfix:start', {
        pick: { url, selector: 'h1', text: 'Plain project', tag: 'h1', rect: { x: 1, y: 1, width: 20, height: 8 } },
        note: 'Change the heading',
        agent: 'fake',
        before: null
      })
      t.check(
        'the refusal plainly names the project it would otherwise change',
        Boolean(refused.error) && refused.error.includes('served by a pane in plain/inner-project') && refused.error.includes('would have to change that project'),
        refused.error ?? 'started'
      )
      const fixes = await invoke(win, 'spotfix:list')
      t.check('nothing starts in the wrong project', fixes.length === 0, String(fixes.length))
      await invoke(win, 'session:remove', shellPane.id)
    })

    await t.step('a plain folder works and a missing folder is refused cleanly', async () => {
      const plainPane = await invoke(win, 'session:create', { agent: 'fake', cols: 80, rows: 24, cwd: plain })
      t.check('a folder that is no repository opens', plainPane.cwd === plain && plainPane.project === plain, `${plainPane.cwd} project ${plainPane.project}`)

      const gonePane = await invoke(win, 'session:create', { agent: 'fake', cols: 80, rows: 24, cwd: gone })
      t.check('a second missing candidate opens while it is there', gonePane.project === gone, String(gonePane.project))
      renameSync(gone, join(fixture, 'gone-away'))
      const refused = await invokeCatch(win, 'session:create', { agent: 'fake', cols: 80, rows: 24, cwd: gone })
      t.check('the missing folder is refused before a pane starts', Boolean(refused.error) && /not there|does not exist/.test(refused.error), refused.error ?? 'started')
      const sessions = await invoke(win, 'session:list')
      t.check('the other panes are still there after the refusal', sessions.some((s) => s.id === plainPane.id) && sessions.some((s) => s.cwd === inner), `${sessions.length} sessions`)
    })

    await t.step('panels say they belong to the open project', async () => {
      await win.click('[data-testid=panel-files]')
      const filesScope = win.locator('[data-testid=side-panel-project]')
      await filesScope.waitFor({ timeout: 5000 })
      const filesText = await filesScope.innerText()
      t.check('Files names the open project', filesText.includes('Open project') && filesText.includes('outer'), filesText)

      const projectLabels = await win.locator('[data-testid=pane-project]').evaluateAll((nodes) =>
        nodes.map((node) => ({ text: node.textContent ?? '', box: node.getBoundingClientRect().toJSON() }))
      )
      t.check(
        'project labels stay visible in the smaller panes',
        projectLabels.length === 4 && projectLabels.every((label) => label.text.length > 0 && label.box.width > 18 && label.box.height > 8),
        JSON.stringify(projectLabels)
      )
      const labelTexts = projectLabels.map((label) => label.text)
      t.check(
        'same named projects use enough of their path in pane headers',
        labelTexts.includes('outer/inner-project') && labelTexts.includes('plain/inner-project'),
        labelTexts.join('|')
      )
      const fleetText = await win.locator('[data-testid=fleet-sidebar]').innerText()
      t.check(
        'the Fleet uses the same project names',
        fleetText.includes('outer/inner-project') && fleetText.includes('plain/inner-project'),
        fleetText.replace(/\n/g, ' | ')
      )
      const narrowChip = await t.pane(0).locator('[data-testid=status-chip]').innerText()
      t.check('a smaller pane gives the status time to its project name', !narrowChip.includes('·'), narrowChip)

      await win.click('[data-testid=panel-git]')
      const gitScope = win.locator('[data-testid=side-panel-project]')
      await win.waitForFunction(() => document.querySelector('[data-testid=side-panel-project]')?.textContent?.includes('Open project'), undefined, { timeout: 5000 })
      const projectText = await gitScope.innerText()
      t.check('Git stays on the open project and names it where Files does', projectText.includes('Open project') && projectText.includes('outer'), projectText)
      t.check('the Git header itself does not spend branch width on the project', (await win.locator('[data-testid=git-scope]').count()) === 0)
      const branchBox = await win.locator('[data-testid=git-branch]').boundingBox()
      t.check('the branch keeps readable width', Boolean(branchBox && branchBox.width > 90), JSON.stringify(branchBox))
      await t.pane(2).click()
      await win.waitForFunction(() => document.querySelectorAll('[data-testid=pane]')[2]?.getAttribute('data-focused') === 'true', undefined, { timeout: 5000 })
      await win.click('[data-testid=git-view-pane]')
      await win.waitForFunction(() => document.querySelector('[data-testid=side-panel-project]')?.textContent?.includes('Pane project'), undefined, { timeout: 5000 })
      const paneText = await gitScope.innerText()
      t.check('the pane choice names its project before touching it', paneText.includes('Pane project') && paneText.includes('plain/inner-project'), paneText)

      await win.click('[data-testid=inbox-button]')
      const inbox = win.locator('[data-testid=inbox-panel]')
      await inbox.waitFor({ timeout: 5000 })
      const inboxText = await inbox.innerText()
      t.check(
        'the Inbox uses project names',
        inboxText.includes('4 projects') && inboxText.includes('outer/inner-project') && inboxText.includes('plain/inner-project'),
        inboxText.replace(/\n/g, ' | ')
      )
      await win.keyboard.press('Escape')
      await inbox.waitFor({ state: 'detached', timeout: 5000 })

      await win.click('[data-testid=broadcast-button]')
      const broadcast = win.locator('[data-testid=broadcast-dialog]')
      await broadcast.waitFor({ timeout: 5000 })
      const broadcastText = await broadcast.innerText()
      t.check(
        'Broadcast targets use project names',
        broadcastText.includes('outer/inner-project') && broadcastText.includes('plain/inner-project'),
        broadcastText.replace(/\n/g, ' | ')
      )
      await win.keyboard.press('Escape')
      await broadcast.waitFor({ state: 'detached', timeout: 5000 })
    })

    await t.step('light, dark and magnified project controls stay readable', async () => {
      await t.app.evaluate(({ BrowserWindow }, pageUrl) => {
        const target = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL() === pageUrl)
        target?.webContents.setZoomFactor(2)
      }, win.url())
      await win.waitForTimeout(500)
      await win.click('[data-testid=new-pane-button]')
      await win.waitForSelector('[data-testid=new-pane-menu]', { timeout: 5000 })
      await win.waitForFunction(() => document.querySelector('[data-testid=new-pane-menu]')?.matches(':popover-open'), undefined, { timeout: 5000 })
      await win.locator('[data-testid=pane-project-choice]', { hasText: 'plain/inner-project' }).first().click()
      await win.waitForTimeout(250)
      const menuText = await win.locator('[data-testid=new-pane-menu]').innerText()
      t.check(
        'the magnified menu action names the same named project',
        menuText.includes('Start an agent in plain/inner-project'),
        menuText.replace(/\n/g, ' | ')
      )
      await t.shot('02-new-pane-dark-200')
      const menuBox = await win.locator('[data-testid=new-pane-menu]').boundingBox()
      const viewport = await win.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }))
      t.check(
        'the magnified menu fits the window',
        Boolean(menuBox && menuBox.x >= 0 && menuBox.y >= 0 && menuBox.x + menuBox.width <= viewport.width + 1 && menuBox.y + menuBox.height <= viewport.height + 1),
        JSON.stringify({ menuBox, viewport })
      )
      const rowBox = await win.locator('[data-testid=pane-project-choice]').first().boundingBox()
      t.check('a project row is visible at 200 percent', Boolean(rowBox && rowBox.width > 100 && rowBox.height > 10), JSON.stringify(rowBox))
      await win.keyboard.press('Escape')
      await t.app.evaluate(({ BrowserWindow }, pageUrl) => {
        const target = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL() === pageUrl)
        target?.webContents.setZoomFactor(1)
      }, win.url())

      await invoke(win, 'prefs:set', { theme: 'paper' })
      await win.click('[data-testid=panel-files]')
      await win.waitForTimeout(700)
      await t.shot('03-side-panel-light')
      const bg = await win.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--color-bg').trim())
      t.check('the light theme is really on', bg.toLowerCase() !== '#0b0e13', bg)

      const remaining = await invoke(win, 'session:list')
      for (const session of remaining.filter((pane) => pane.cwd !== plain)) await invoke(win, 'session:remove', session.id)
      await win.waitForFunction(() => document.querySelectorAll('[data-testid=pane]').length === 1, undefined, { timeout: 10000 })
      await win.waitForTimeout(300)
      const remainingFleet = await win.locator('[data-testid=fleet-sidebar]').innerText()
      t.check(
        'the Fleet heading follows the remaining project rather than the open project',
        remainingFleet.includes('1 agent in inner-project') && !remainingFleet.includes('1 agent in outer'),
        remainingFleet.replace(/\n/g, ' | ')
      )
    })

    await t.step('panes with a sign-in menu keep their name and their project', async () => {
      const shops = ['client-one', 'client-two'].map((client) => join(fixture, client, 'shop'))
      for (const shop of shops) mkdirSync(shop, { recursive: true })
      for (const session of await invoke(win, 'session:list')) await invoke(win, 'session:remove', session.id)
      for (const cwd of [...shops, inner, ...shops, plain]) await invoke(win, 'session:create', { agent: 'claude', cols: 80, rows: 24, cwd })
      await t.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1600, 1000))
      const heads = () => win.locator('[data-testid=pane]').evaluateAll((panes) => {
        // What a person can read of a text that is cut with "…" at the end.
        const seen = (el) => {
          const box = el?.getBoundingClientRect()
          if (!box?.width) return ''
          const text = el.firstChild
          if (el.scrollWidth <= el.clientWidth || getComputedStyle(el).display === 'inline') return text.data
          const range = document.createRange()
          range.selectNodeContents(el)
          const room = box.right - parseFloat(getComputedStyle(el).fontSize)
          let length = 0
          while (length < text.length && (range.setStart(text, length), range.setEnd(text, length + 1), range.getBoundingClientRect().right <= room)) length++
          return text.data.slice(0, length) + '…'
        }
        return panes.map((pane) => ({
          width: Math.round(pane.getBoundingClientRect().width),
          name: seen(pane.querySelector('[data-testid=pane-title]')),
          project: seen(pane.querySelector('[data-testid=pane-project]')),
          folder: pane.querySelector('[data-testid=pane-project]')?.title ?? ''
        }))
      })
      const settled = async (panes) => {
        await win.waitForFunction((count) => document.querySelectorAll('[data-testid=pane-project]').length === count, panes, { timeout: 10000 })
        let last = ''
        for (let i = 0; i < 40; i++) {
          const now = JSON.stringify(await heads())
          if (now === last) return JSON.parse(now)
          last = now
          await win.waitForTimeout(150)
        }
        return JSON.parse(last)
      }
      const apart = (all) => all.every((one) => one.project.length > 4 && all.every((other) => one.folder === other.folder || one.project !== other.project))
      const told = (all) => JSON.stringify(all.map(({ width, name, project }) => `${width}: ${name} ${project}`))

      const beside = await settled(6)
      t.check('beside the open Files panel two projects named shop read differently', apart(beside), told(beside))
      await win.click('[data-testid=panel-files]')
      await win.waitForTimeout(400)
      const wide = await settled(6)
      await t.shot('04-sign-in-menus-1600')
      t.check('at 1600 px each pane says its whole name', wide.every((head) => head.name === 'claude'), told(wide))
      t.check('at 1600 px two projects named shop read differently', apart(wide), told(wide))
      await t.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1280, 800))
      await win.waitForTimeout(400)
      const narrow = await settled(6)
      await t.shot('05-sign-in-menus-1280')
      t.check('at 1280 px two projects named shop read differently', apart(narrow), told(narrow))

      const first = win.locator('[data-testid=pane]').first()
      t.check('the narrow pane has no sign-in button', !(await first.locator('[data-testid=pane-account]').isVisible()))
      await first.locator('[aria-label="Pane actions"]').click()
      await win.click('[data-testid=pane-actions-account]')
      await win.waitForTimeout(300)
      await t.shot('06-sign-in-from-the-pane-menu')
      const choices = await win.locator('[data-testid=pane-actions-menu] [popover]').innerText().catch((e) => e.message.slice(0, 80))
      t.check('its menu offers the sign-ins instead', choices.includes('Default'), choices.replace(/\n/g, ' | '))
      await win.keyboard.press('Escape')
    })
  } finally {
    results = await t.close()
    rmSync(fixture, { recursive: true, force: true })
  }

  return results
}
