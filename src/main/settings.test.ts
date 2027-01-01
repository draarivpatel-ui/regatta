// Which folder is the project when the one that was opened is not there.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { canonical } from './paths'
import { SettingsStore } from './settings'

/** Every folder that was looked at. A disk that does not answer holds up the whole app for each look. */
const looks = vi.hoisted((): string[] => [])
vi.mock('./paths', async (orig) => {
  const actual = await orig<typeof import('./paths')>()
  return { ...actual, canonical: (path: string) => (looks.push(path), actual.canonical(path)) }
})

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
  expect(settings.prefs().projectSetupCommands?.[canonical(project)]).toBe('npm install')
  settings.setPrefs({ quietAfterSec: 9 })
  expect(new SettingsStore(dir).prefs().projectSetupCommands?.[canonical(project)]).toBe('npm install')
})

it('finds a setup command for the same project through a link or other capitals, never for another project', () => {
  const real = join(dir, 'RealProject')
  const link = join(dir, 'linked-project')
  const other = join(dir, 'other-project')
  mkdirSync(real)
  mkdirSync(other)
  symlinkSync(real, link, 'dir')
  const settings = new SettingsStore(dir)
  settings.setPrefs({ projectSetupCommands: { [real]: 'npm install' } })

  const probe = settings as SettingsStore & { projectSetup?: (project: string) => string }
  expect(probe.projectSetup?.(real) ?? '').toBe('npm install')
  expect(probe.projectSetup?.(link) ?? '').toBe('npm install')
  const capitals = join(dir, 'realproject')
  if (existsSync(capitals)) expect(probe.projectSetup?.(capitals) ?? '').toBe('npm install')
  expect(probe.projectSetup?.(other) ?? '').toBe('')
  expect(probe.projectSetup?.(join(other, 'inside')) ?? '').toBe('')
})

it('keeps one visible setup command for duplicate spellings of a project', () => {
  const real = join(dir, 'RealProject')
  const link = join(dir, 'linked-project')
  mkdirSync(real)
  symlinkSync(real, link, 'dir')
  const settings = new SettingsStore(dir)

  const key = canonical(real)
  settings.setPrefs({ projectSetupCommands: { [link]: 'old command', [real]: 'new command' } })
  expect(settings.projectSetup(real)).toBe('new command')
  expect(settings.prefs().projectSetupCommands).toEqual({ [key]: 'new command' })

  const linkedParent = join(dir, 'linked-parent')
  symlinkSync(dir, linkedParent, 'dir')
  settings.setPrefs({ projectSetupCommands: { [join(linkedParent, 'RealProject')]: 'parent link command', [real]: 'direct command' } })
  expect(settings.projectSetup(real)).toBe('direct command')

  settings.setPrefs({ projectSetupCommands: { [link]: 'linked command' } })
  expect(settings.projectSetup(real)).toBe('linked command')
  expect(settings.prefs().projectSetupCommands).toEqual({ [key]: 'linked command' })
  settings.setPrefs({ projectSetupCommands: {} })
  expect(settings.projectSetup(real)).toBe('')
})

it('treats two spellings of one folder as one recent project', () => {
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
  expect(recent.filter((r) => canonical(r) === canonical(real))).toEqual([link])
  expect(recent).not.toContain(real)
})

it('does not look at recent projects to find the open one, nor at one on another disk for the list', () => {
  const near = join(dir, 'near')
  const away = '/Volumes/regatta-no-such-disk/project'
  mkdirSync(near)
  writeFileSync(join(dir, 'regatta-settings.json'), JSON.stringify({ workspaceRoot: project, recent: [project, away, near] }))
  const settings = new SettingsStore(dir)
  looks.length = 0
  expect(settings.root(home)).toBe(project)
  expect(looks).toEqual([])
  expect(settings.workspace(home).recent).toEqual([away, near])
  expect(looks).not.toContain(away)
})

it('remembers a chosen folder with the recent projects without changing the open one', () => {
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
  expect(settings.workspace(home).recent.filter((r) => r === chosen || r === chosenLink)).toEqual([chosenLink])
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
