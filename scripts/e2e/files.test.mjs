// Files panel: the tree, opening a file, editing it and saving it.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launch } from './lib.mjs'

export default async function files() {
  const project = mkdtempSync(join(tmpdir(), 'rg-e2e-files-'))
  mkdirSync(join(project, 'docs'))
  writeFileSync(join(project, 'notes.txt'), 'hello')
  writeFileSync(join(project, 'docs', 'guide.md'), '# Guide\nline two\nline three\n')

  const t = await launch('files', { cwd: project })
  const { win } = t

  await t.step('tree', async () => {
    await win.click('[data-testid=panel-files]')
    await win.waitForSelector('[data-testid=side-panel-files]', { timeout: 10000 })
    await win.waitForSelector('[data-testid=file-row][data-path="notes.txt"]', { timeout: 10000 })
    t.check('the panel lists files from the project root', true)
    t.check(
      'folders come before files',
      (await win.locator('[data-testid=file-row]').first().getAttribute('data-kind')) === 'dir'
    )
    await t.shot('01-tree')
  })

  await t.step('open and edit', async () => {
    await win.click('[data-testid=file-row][data-path="notes.txt"]')
    await win.waitForSelector('[data-testid=file-editor]', { timeout: 10000 })
    t.check('opening a file shows the editor', (await win.inputValue('[data-testid=file-editor]')) === 'hello')
    await win.fill('[data-testid=file-editor]', 'hello world')
    await win.waitForSelector('[data-testid=file-dirty]', { timeout: 5000 })
    t.check('editing marks the file as changed', true)
    await win.click('[data-testid=file-save]')
    await win.waitForSelector('[data-testid=file-dirty]', { state: 'detached', timeout: 10000 })
    t.check('saving clears the changed dot', readFileSync(join(project, 'notes.txt'), 'utf8') === 'hello world')
    await t.shot('02-editor')
  })

  await t.step('back and expand', async () => {
    await win.click('[data-testid=file-back]')
    await win.waitForSelector('[data-testid=file-editor]', { state: 'detached', timeout: 5000 })
    await win.click('[data-testid=file-row][data-path="docs"]')
    await win.waitForSelector('[data-testid=file-row][data-path="docs/guide.md"]', { timeout: 10000 })
    t.check('opening a folder loads what is inside it', true)
    await t.shot('03-expanded')
  })

  await t.step('filter', async () => {
    await win.fill('[data-testid=files-filter]', 'guide')
    await win.waitForSelector('[data-testid=file-row][data-path="docs/guide.md"]', { timeout: 10000 })
    const paths = await win.locator('[data-testid=file-row]').evaluateAll((rows) => rows.map((r) => r.getAttribute('data-path')))
    t.check('the filter keeps what matches and the folder holding it', paths.includes('docs') && paths.includes('docs/guide.md'), paths.join(', '))
    t.check('the filter drops what does not match', !paths.includes('notes.txt'), paths.join(', '))
    await t.shot('04-filter')
  })

  await t.step('open request', async () => {
    await win.evaluate(() => window.__regattaOpenFile('docs/guide.md', 3))
    await win.waitForFunction(() => document.querySelector('[data-testid=file-editor]')?.value.includes('line three'), null, { timeout: 10000 })
    const picked = await win.evaluate(() => {
      const el = document.querySelector('[data-testid=file-editor]')
      return { text: el.value.slice(el.selectionStart, el.selectionEnd), focused: document.activeElement === el }
    })
    t.check('an open request opens the file', await win.inputValue('[data-testid=file-editor]').then((v) => v.startsWith('# Guide')))
    t.check('it scrolls to the line asked for and selects it', picked.text === 'line three', picked.text)
    t.check('the editor takes the keyboard', picked.focused)
    await t.shot('05-open-request')
  })

  await t.step('cmd s saves', async () => {
    await win.click('[data-testid=file-editor]')
    await win.keyboard.press('End')
    await win.keyboard.type('\nadded from the editor')
    await win.keyboard.press('Meta+s')
    await win.waitForSelector('[data-testid=file-dirty]', { state: 'detached', timeout: 10000 })
    t.check('Cmd+S saves while the editor has focus', readFileSync(join(project, 'docs', 'guide.md'), 'utf8').endsWith('added from the editor'))
  })

  const editor = '[data-testid=file-editor]'
  const askDiscard = '[data-testid=files-discard-dialog]'
  const yes = '[data-testid=flow-confirm-yes]'
  const no = '[data-testid=flow-confirm-cancel]'
  const guide = join(project, 'docs', 'guide.md')
  const edit = async (text) => {
    await win.fill(editor, text)
    await win.waitForSelector('[data-testid=file-dirty]', { timeout: 5000 })
  }

  await t.step('unsaved edits survive another panel', async () => {
    await edit('unsaved work\nline two\n')
    await win.click('[data-testid=panel-git]')
    await win.waitForSelector('[data-testid=side-panel-git]', { timeout: 10000 })
    await win.click('[data-testid=panel-files]')
    await win.waitForSelector('[data-testid=side-panel-files]', { timeout: 10000 })
    const kept = (await win.locator(editor).count()) ? await win.inputValue(editor) : 'the tree'
    t.check('switching to Git and back keeps unsaved edits', kept === 'unsaved work\nline two\n', JSON.stringify(kept))
    t.check('they are still marked as unsaved', (await win.locator('[data-testid=file-dirty]').count()) === 1)
  })

  await t.step('a hit in the same file', async () => {
    await win.evaluate(() => window.__regattaOpenFile('docs/guide.md', 2))
    await win.waitForTimeout(500)
    const picked = await win.evaluate((sel) => {
      const el = document.querySelector(sel)
      return el ? el.value.slice(el.selectionStart, el.selectionEnd) : null
    }, editor)
    t.check('it moves to the line and keeps the edits', picked === 'line two' && (await win.inputValue(editor)).startsWith('unsaved work'), String(picked))
  })

  await t.step('back asks before dropping edits', async () => {
    await win.click('[data-testid=file-back]')
    await win.waitForSelector(askDiscard, { timeout: 5000 })
    await win.waitForTimeout(300) // the dialog fades in
    await t.shot('06-discard')
    await win.click(no)
    await win.waitForSelector(askDiscard, { state: 'detached', timeout: 5000 })
    t.check('Cancel keeps the edits', (await win.inputValue(editor)).startsWith('unsaved work'))
  })

  await t.step('opening another file asks before dropping edits', async () => {
    await win.evaluate(() => window.__regattaOpenFile('notes.txt', 1))
    await win.waitForSelector(askDiscard, { timeout: 5000 })
    await win.click(no)
    await win.waitForSelector(askDiscard, { state: 'detached', timeout: 5000 })
    t.check('Cancel stays in the edited file', (await win.inputValue(editor)).startsWith('unsaved work'))
    await win.evaluate(() => window.__regattaOpenFile('notes.txt', 1))
    await win.waitForSelector(askDiscard, { timeout: 5000 })
    await win.click(yes)
    await win.waitForFunction((sel) => document.querySelector(sel)?.value === 'hello world', editor, { timeout: 5000 })
    t.check('Discard opens the other file, and nothing was written', !readFileSync(guide, 'utf8').includes('unsaved work'))
  })

  await t.step('a change on disk is not overwritten', async () => {
    await edit('mine')
    writeFileSync(join(project, 'notes.txt'), 'written by an agent')
    await win.click('[data-testid=file-save]')
    await win.waitForSelector('[data-testid=files-overwrite-dialog]', { timeout: 5000 })
    await win.waitForTimeout(300) // the dialog fades in
    await t.shot('07-overwrite')
    t.check('saving asks first and leaves the other version alone', readFileSync(join(project, 'notes.txt'), 'utf8') === 'written by an agent')
    await win.click(no)
    await win.waitForSelector('[data-testid=files-overwrite-dialog]', { state: 'detached', timeout: 5000 })
    t.check('Cancel keeps the edits', (await win.inputValue(editor)) === 'mine')
    await win.click('[data-testid=file-save]')
    await win.click(yes)
    await win.waitForSelector('[data-testid=file-dirty]', { state: 'detached', timeout: 5000 })
    t.check('Save anyway writes the edits', readFileSync(join(project, 'notes.txt'), 'utf8') === 'mine')
    await edit('mine again')
    await win.click('[data-testid=file-save]')
    await win.waitForSelector('[data-testid=file-dirty]', { state: 'detached', timeout: 5000 })
    t.check('the next save goes through without a question', readFileSync(join(project, 'notes.txt'), 'utf8') === 'mine again')
  })

  await t.step('cmd s twice in a row', async () => {
    await edit('pressed twice')
    await win.focus(editor)
    await win.evaluate((sel) => {
      const el = document.querySelector(sel)
      for (let i = 0; i < 2; i++) el.dispatchEvent(new KeyboardEvent('keydown', { key: 's', metaKey: true, bubbles: true, cancelable: true }))
    }, editor)
    await win.waitForSelector('[data-testid=file-dirty]', { state: 'detached', timeout: 5000 })
    await win.waitForTimeout(300)
    t.check('it saves once and asks nothing', (await win.locator('[data-testid=files-overwrite-dialog]').count()) === 0)
    t.check('the text is on disk', readFileSync(join(project, 'notes.txt'), 'utf8') === 'pressed twice')
  })

  const results = await t.close()
  rmSync(project, { recursive: true, force: true })
  return results
}