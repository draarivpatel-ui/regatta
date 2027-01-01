// Which folder is the project when the one that was opened is not there.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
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

it('finds a setup command only under the exact spelling it was written for', () => {
  const real = join(dir, 'RealProject')
  const link = join(dir, 'linked-project')
  const other = join(dir, 'other-project')
  mkdirSync(real)
  mkdirSync(other)
  symlinkSync(real, link, 'dir')
  const settings = new SettingsStore(dir)
  settings.setPrefs({ projectSetupCommands: { [link]: 'npm install' } })

  expect(settings.projectSetup(link)).toBe('npm install')
  expect(settings.projectSetup(real)).toBe('')
  expect(settings.projectSetup(join(dir, 'realproject'))).toBe('')
  expect(settings.projectSetup(other)).toBe('')
  expect(settings.prefs().projectSetupCommands).toEqual({ [link]: 'npm install' })
})

it('keeps a command at the exact spelling it had before a rename', () => {
  const before = join(dir, 'CaseApp')
  const after = join(dir, 'caseapp')
  mkdirSync(before)
  const settings = new SettingsStore(dir)
  settings.setPrefs({ projectSetupCommands: { [before]: 'npm install' } })
  renameSync(before, after)

  expect(settings.projectSetup(before)).toBe('npm install')
  expect(settings.projectSetup(after)).toBe('')
  expect(settings.prefs().projectSetupCommands).toEqual({ [before]: 'npm install' })
})

it('does not give a retargeted link target a command under its own path', () => {
  const a = join(dir, 'a')
  const b = join(dir, 'b')
  const link = join(dir, 'current')
  mkdirSync(a)
  mkdirSync(b)
  symlinkSync(a, link, 'dir')
  const settings = new SettingsStore(dir)
  settings.setPrefs({ projectSetupCommands: { [link]: 'setup a' } })
  rmSync(link)
  symlinkSync(b, link, 'dir')

  expect(settings.projectSetup(link)).toBe('setup a')
  expect(settings.projectSetup(a)).toBe('')
  expect(settings.projectSetup(b)).toBe('')
  expect(settings.prefs().projectSetupCommands).toEqual({ [link]: 'setup a' })
})

it('edits and clears a command under its exact spelling without re-keying it', () => {
  const real = join(dir, 'RealProject')
  const link = join(dir, 'linked-project')
  mkdirSync(real)
  symlinkSync(real, link, 'dir')
  const settings = new SettingsStore(dir)

  settings.setPrefs({ projectSetupCommands: { [link]: 'first' } })
  expect(settings.prefs().projectSetupCommands).toEqual({ [link]: 'first' })
  settings.setPrefs({ projectSetupCommands: { [link]: 'second' } })
  expect(settings.prefs().projectSetupCommands).toEqual({ [link]: 'second' })
  settings.setPrefs({ projectSetupCommands: {} })
  expect(settings.prefs().projectSetupCommands).toEqual({})
})

it('opens settings written by 0.1.15 without changing the file', () => {
  const file = join(dir, 'regatta-settings.json')
  const real = join(dir, 'RealProject')
  const link = join(dir, 'linked-project')
  mkdirSync(real)
  symlinkSync(real, link, 'dir')
  writeFileSync(file, JSON.stringify({ workspaceRoot: link, recent: [link], prefs: { projectSetupCommands: { [link]: 'setup' } } }))
  const before = readFileSync(file, 'utf8')

  const settings = new SettingsStore(dir)
  settings.prefs()
  settings.projectSetup(link)
  settings.projectSetup(real)
  expect(readFileSync(file, 'utf8')).toBe(before)
})

it('ignores a setup value that is not text', () => {
  const file = join(dir, 'regatta-settings.json')
  writeFileSync(file, JSON.stringify({ workspaceRoot: project, recent: [], prefs: { projectSetupCommands: { [project]: 7 } } }))
  const settings = new SettingsStore(dir)
  expect(settings.projectSetup(project)).toBe('')
  expect((settings.prefs().projectSetupCommands as Record<string, unknown>)[project]).toBe(7)
})

it('treats two spellings of one folder as different recent projects by their text', () => {
  const real = join(dir, 'RealProject')
  const link = join(dir, 'linked-real')
  const other = join(dir, 'other')
  mkdirSync(real)
  mkdirSync(other)
  symlinkSync(real, link, 'dir')
  const settings = new SettingsStore(dir)

  settings.setWorkspace(real)
  settings.setWorkspace(other)
  settings.setWorkspace(link)
  settings.setWorkspace(project)

  const recent = settings.workspace(home).recent
  expect(recent).toContain(real)
  expect(recent).toContain(link)
  expect(recent[0]).toBe(project)
})

it('does not look at recent projects to find the open one', () => {
  const near = join(dir, 'near')
  const away = '/Volumes/regatta-no-such-disk/project'
  mkdirSync(near)
  writeFileSync(join(dir, 'regatta-settings.json'), JSON.stringify({ workspaceRoot: project, recent: [project, away, near] }))
  const settings = new SettingsStore(dir)
  expect(settings.root(home)).toBe(project)
  expect(settings.workspace(home).recent).toEqual([away, near])
})

it('remembers a chosen folder with the recent projects by its exact spelling', () => {
  const chosen = join(dir, 'chosen')
  const later = join(dir, 'later')
  mkdirSync(chosen)
  mkdirSync(later)
  const settings = new SettingsStore(dir)
  settings.setWorkspace(project)

  const memory = settings as SettingsStore & { rememberFolder?: (root: string) => void }
  memory.rememberFolder?.(chosen)
  expect(settings.workspace(home)).toMatchObject({ root: project, recent: [chosen] })
  memory.rememberFolder?.(later)
  expect(settings.workspace(home).recent.slice(0, 2)).toEqual([later, chosen])
  memory.rememberFolder?.(chosen)
  expect(settings.workspace(home).recent.slice(0, 2)).toEqual([chosen, later])
  const chosenLink = join(dir, 'chosen-link')
  symlinkSync(chosen, chosenLink, 'dir')
  memory.rememberFolder?.(chosenLink)
  expect(settings.workspace(home).recent.filter((r) => r === chosen || r === chosenLink)).toEqual([chosenLink, chosen])
  expect(settings.root(home)).toBe(project)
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
