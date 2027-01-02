// Which folder is the project when the one that was opened is not there.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SettingsStore } from './settings'

let dir: string
let home: string
let project: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'regatta-settings-'))
  home = join(dir, 'home')
  project = join(dir, 'project')
  mkdirSync(home)
  mkdirSync(project)
  new SettingsStore(dir).setWorkspace(project)
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

it('never takes the home folder for a project that goes away while it is open', () => {
  const settings = new SettingsStore(dir)
  expect(settings.workspace(home).root).toBe(project)
  renameSync(project, `${project}-old`)
  expect(settings.workspace(home).root).toBe(project)
  expect(() => settings.root(home)).toThrow(`The project folder ${project} is not there.`)
  renameSync(`${project}-old`, project)
  expect(settings.root(home)).toBe(project)
  renameSync(project, `${project}-new`)
  settings.setWorkspace(`${project}-new`)
  expect(settings.root(home)).toBe(`${project}-new`)
})

it('opens the home folder when the project is not there at the start, and starts nothing unattended in it', () => {
  renameSync(project, `${project}-old`)
  const cameBack = vi.fn()
  const settings = new SettingsStore(dir, cameBack)
  expect(settings.workspace(home)).toMatchObject({ root: home, recent: [project] })
  expect(settings.root(home)).toBe(home)
  expect(() => settings.root(home, true)).toThrow(`The project ${project} is not open`)
  expect(cameBack).not.toHaveBeenCalled()
  // Its disk is connected: it is the project again, and the window hears of it.
  renameSync(`${project}-old`, project)
  expect(settings.root(home, true)).toBe(project)
  expect(settings.workspace(home).root).toBe(project)
  expect(cameBack).toHaveBeenCalledOnce()
  // From then on it stays, also when it goes away again.
  renameSync(project, `${project}-old`)
  expect(settings.workspace(home).root).toBe(project)
})

it('stays with the folder the person opened instead', () => {
  renameSync(project, `${project}-old`)
  const cameBack = vi.fn()
  const settings = new SettingsStore(dir, cameBack)
  expect(settings.workspace(home).root).toBe(home)
  settings.setWorkspace(home)
  renameSync(`${project}-old`, project)
  expect(settings.root(home, true)).toBe(home)
  expect(cameBack).not.toHaveBeenCalled()
})

it('lets unattended work run in the home folder when no project was ever opened', () => {
  rmSync(join(dir, 'regatta-settings.json'))
  expect(existsSync(home)).toBe(true)
  expect(new SettingsStore(dir).root(home, true)).toBe(home)
})

it('keeps per-project setup commands when other preferences change', () => {
  const file = join(dir, 'regatta-settings.json')
  mkdirSync(dir, { recursive: true })
  writeFileSync(file, JSON.stringify({ workspaceRoot: project, recent: [], prefs: { projectSetupCommands: { [project]: 'npm install' } } }))
  const settings = new SettingsStore(dir)
  expect(settings.prefs().projectSetupCommands?.[project]).toBe('npm install')
  settings.setPrefs({ quietAfterSec: 9 })
  expect(new SettingsStore(dir).prefs().projectSetupCommands?.[project]).toBe('npm install')
})

it('opens the settings of 0.1.11 with everything in them, and with the panes from last time off', () => {
  const file = join(dir, 'regatta-settings.json')
  // As 0.1.11 wrote them.
  const old = {
    workspaceRoot: project,
    recent: [project],
    prefs: { notifications: false, quietAfterSec: 20, confirmClosePane: true, theme: 'harbor', accent: null, labs: { video: false, board: true, anywhere: false }, welcomeSeen: true }
  }
  writeFileSync(file, JSON.stringify(old, null, 2))
  const settings = new SettingsStore(dir)
  expect(settings.prefs()).toEqual(old.prefs)
  expect(settings.prefs().returnPanes).toBeUndefined()
  settings.setPrefs({ returnPanes: true })
  expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ ...old, prefs: { ...old.prefs, returnPanes: true } })
})
