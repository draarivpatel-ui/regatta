// Chat mode: new chat with the Test Agent, a read turn, then a write request
// approval that edits README.md.

import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { launch } from './lib.mjs'

function invoke(win, channel, ...args) {
  return win.evaluate(([c, a]) => window.regatta.invoke(c, ...a), [channel, args])
}

export default async function chat() {
  const dir = mkdtempSync(join(tmpdir(), 'regatta-chat-'))
  writeFileSync(join(dir, 'README.md'), 'start\n')

  const t = await launch('chat', { cwd: dir })
  const { win } = t

  await t.step('switch to chat mode', async () => {
    await win.keyboard.press('Meta+3')
    await win.waitForSelector('[data-testid="chat-mode"]', { timeout: 8000 })
    t.check('chat mode opens', (await win.locator('[data-testid="chat-mode"]').count()) === 1)
    await t.shot('01-chat-mode')
  })

  await t.step('a long sign-in name does not cover the model picker', async () => {
    const longName = 'signinnamewithoutanybreaksandlongenough'
    const account = await invoke(win, 'accounts:add', 'claude', longName)
    await invoke(win, 'accounts:setDefault', 'claude', account.id)
    await win.selectOption('[data-testid="chat-agent"]', 'claude')
    await win.waitForSelector('[data-testid="chat-account"]', { timeout: 8000 })
    for (const width of [960, 1040]) {
      await t.app.evaluate(({ BrowserWindow }, { pageUrl, width: wanted }) => {
        const target = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL() === pageUrl)
        target?.setSize(wanted, 800)
      }, { pageUrl: win.url(), width })
      await win.waitForTimeout(150)
      const measured = await win.evaluate(() => {
        const accountButton = document.querySelector('[data-testid="chat-account"]')
        const model = document.querySelector('[data-testid="chat-model"]')
        if (!accountButton || !model) return { missing: true, overlap: 999, width: window.innerWidth }
        const one = accountButton.getBoundingClientRect()
        const two = model.getBoundingClientRect()
        return {
          missing: false,
          overlap: Math.max(0, Math.min(one.right, two.right) - Math.max(one.left, two.left)),
          width: window.innerWidth,
          accountRight: one.right,
          modelLeft: two.left
        }
      })
      t.check(`the sign-in button stays off the model picker at ${width} px`, !measured.missing && measured.overlap <= 1, JSON.stringify(measured))
    }
  })

  await t.step('start a new chat', async () => {
    await win.click('[data-testid="chat-new"]')
    // The draft already has a composer. Wait for the new chat before choosing its agent.
    await win.waitForSelector('[data-testid="chat-row"]', { timeout: 8000 })
    t.check('composer appears', (await win.locator('[data-testid="chat-input"]').count()) === 1)
    await t.shot('02-new-chat')
  })

  await t.step('pick the Test Agent', async () => {
    await win.waitForSelector('[data-testid="chat-agent"]', { timeout: 8000 })
    await win.selectOption('[data-testid="chat-agent"]', { label: 'Test Agent' })
    await win.waitForTimeout(500)
    const value = await win.locator('[data-testid="chat-agent"]').inputValue()
    t.check('test agent picked', value === 'fake', value)
    await t.shot('03-agent-picked')
  })

  await t.step('send hello', async () => {
    await win.fill('[data-testid="chat-input"]', 'hello')
    await win.keyboard.press('Enter')
    await win.waitForFunction(
      () => document.querySelector('[data-testid="chat-transcript"]')?.textContent?.includes('Echo: hello'),
      null,
      { timeout: 15000 }
    )
    t.check('transcript contains Echo: hello', true)
    await t.shot('04-sent')
  })

  await t.step('send edit request', async () => {
    await win.waitForSelector('[data-testid="chat-input"]', { timeout: 8000 })
    await win.fill('[data-testid="chat-input"]', 'edit the readme')
    await win.keyboard.press('Enter')
    await t.shot('05-sent')
  })

  await t.step('write request card appears', async () => {
    await win.waitForSelector('[data-testid="chat-write-request"]', { timeout: 15000 })
    t.check('write request card appears', (await win.locator('[data-testid="chat-write-request"]').count()) === 1)
    await t.shot('06-approval-card')
  })

  await t.step('approve workspace edits', async () => {
    await win.click('[data-testid="chat-approve"]')
    await t.shot('07-approved')
  })

  await t.step('wait for edit to finish', async () => {
    await win.waitForFunction(() => document.body.innerText.includes('Edited README.md'), null, {
      timeout: 15000
    })
    t.check('shows Edited README.md', true)
    await t.shot('08-edited')
  })

  await t.step('README file updated', async () => {
    const content = readFileSync(join(dir, 'README.md'), 'utf8')
    t.check('README contains edited by test agent', content.includes('edited by test agent'))
  })

  const row = (title) => win.locator('[data-testid="chat-row"]').filter({ hasText: title })
  const showsChat = (text) =>
    win.waitForFunction(
      (want) => document.querySelector('[data-testid="chat-transcript"]')?.textContent?.includes(want),
      text,
      { timeout: 15000 }
    )

  await t.step('start two more chats', async () => {
    for (const text of ['second chat', 'third chat']) {
      await win.click('[data-testid="chat-new"]')
      // The composer of the last chat stays until the new, empty chat is there.
      await win.waitForFunction(
        () => !document.querySelector('[data-testid="chat-transcript"]')?.textContent?.includes('Echo:'),
        undefined,
        { timeout: 8000 }
      )
      await win.selectOption('[data-testid="chat-agent"]', { label: 'Test Agent' })
      await win.fill('[data-testid="chat-input"]', text)
      await win.keyboard.press('Enter')
      await showsChat(`Echo: ${text}`)
      await row(text).waitFor({ timeout: 8000 })
    }
    t.check('three chats are listed', (await win.locator('[data-testid="chat-row"]').count()) === 3)
  })

  await t.step('Enter and Space on a row select it', async () => {
    for (const [key, title] of [['Enter', 'hello'], ['Space', 'second chat'], ['Enter', 'hello']]) {
      await row(title).focus()
      await win.keyboard.press(key)
      await showsChat(`Echo: ${title}`)
    }
    t.check('selecting removes no chat', (await win.locator('[data-testid="chat-row"]').count()) === 3)
  })

  await t.step('Enter and Space on Remove chat remove that chat only', async () => {
    for (const [key, title] of [['Enter', 'second chat'], ['Space', 'third chat']]) {
      await row(title).focus()
      await win.keyboard.press('Tab')
      await win.keyboard.press(key)
      await row(title).waitFor({ state: 'detached', timeout: 8000 })
      const text = await win.locator('[data-testid="chat-transcript"]').textContent()
      t.check(`${key} keeps the other chat selected`, text.includes('Echo: hello'), text.slice(0, 80))
    }
    t.check('one chat is left', (await win.locator('[data-testid="chat-row"]').count()) === 1)
    await t.shot('09-removed')
  })

  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    // Ignore cleanup errors.
  }

  return t.close()
}
