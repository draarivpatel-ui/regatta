// Which folder is the project when the one that was opened is not there.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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

/** What Settings shows for the open project is exactly what `projectSetup` answers for it. */
function expectOpenSetup(settings: SettingsStore, command: string): void {
  const open = settings.workspace(home)
  const key = open.canonicalRoot ?? ''
  const shown = settings.prefs().projectSetupCommands?.[key] ?? ''
  expect(shown).toBe(command)
  expect(settings.projectSetup(open.root)).toBe(command)
}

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
  expectOpenSetup(settings, 'npm install')
  settings.setPrefs({ quietAfterSec: 9 })
  expectOpenSetup(new SettingsStore(dir), 'npm install')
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

it('keeps a setup command with its project when only the capitals of its name change', () => {
  if (process.platform !== 'darwin') return
  const before = join(dir, 'CaseApp')
  const after = join(dir, 'caseapp')
  mkdirSync(before)
  const settings = new SettingsStore(dir)
  settings.setWorkspace(before)
  settings.setPrefs({ projectSetupCommands: { [before]: 'npm install' } })
  renameSync(before, after)

  expectOpenSetup(settings, 'npm install')
  expect(settings.projectSetup(before)).toBe('npm install')
  expect(settings.projectSetup(after)).toBe('npm install')
})

it('keeps a setup command with its project when it moves and a link stays at the old place', () => {
  const before = join(dir, 'BeforeProject')
  const moved = join(dir, 'MovedProject')
  mkdirSync(before)
  const settings = new SettingsStore(dir)
  settings.setWorkspace(before)
  settings.setPrefs({ projectSetupCommands: { [before]: 'npm install' } })
  renameSync(before, moved)
  symlinkSync(moved, before, 'dir')

  const key = settings.workspace(home).canonicalRoot ?? ''
  expect(key).toBe(canonical(moved))
  expectOpenSetup(settings, 'npm install')
  expect(settings.projectSetup(before)).toBe('npm install')
  expect(settings.projectSetup(moved)).toBe('npm install')

  rmSync(before)
  mkdirSync(before)
  expectOpenSetup(settings, '')
  expect(settings.projectSetup(moved)).toBe('npm install')
})

it('runs a setup command again when its folder is made again, then follows its move', () => {
  const moved = join(dir, 'project-moved')
  const settings = new SettingsStore(dir)
  settings.setWorkspace(project)
  settings.setPrefs({ projectSetupCommands: { [project]: 'npm install' } })
  rmSync(project, { recursive: true, force: true })
  mkdirSync(project)

  expectOpenSetup(settings, 'npm install')
  renameSync(project, moved)
  symlinkSync(moved, project, 'dir')
  expectOpenSetup(settings, 'npm install')
  expect(settings.projectSetup(moved)).toBe('npm install')

  rmSync(project)
  mkdirSync(project)
  expectOpenSetup(settings, '')
  expect(settings.projectSetup(moved)).toBe('npm install')
})

it('renews a setup command typed through a link when its target is made again', () => {
  const target = join(dir, 'LinkedTarget')
  const moved = join(dir, 'LinkedTargetMoved')
  const link = join(dir, 'current-project')
  mkdirSync(target)
  symlinkSync(target, link, 'dir')
  const settings = new SettingsStore(dir)
  settings.setWorkspace(link)
  settings.setPrefs({ projectSetupCommands: { [link]: 'npm install' } })
  rmSync(target, { recursive: true, force: true })
  mkdirSync(target)

  expectOpenSetup(settings, 'npm install')
  renameSync(target, moved)
  symlinkSync(moved, target, 'dir')
  expectOpenSetup(settings, 'npm install')
  expect(settings.projectSetup(moved)).toBe('npm install')

  rmSync(target)
  mkdirSync(target)
  expectOpenSetup(settings, '')
  expect(settings.projectSetup(moved)).toBe('npm install')
})

it('keeps an edit or a clear made while the project folder is away', () => {
  const disk = join(dir, 'disk')
  const away = `${disk}-away`
  const target = join(disk, 'project')
  const link = join(dir, 'current')
  mkdirSync(target, { recursive: true })
  symlinkSync(disk, link, 'dir')
  const through = join(link, 'project')
  const key = canonical(target)
  const settings = new SettingsStore(dir)
  settings.setWorkspace(through)
  settings.setPrefs({ projectSetupCommands: { [through]: 'old command' } })
  expectOpenSetup(settings, 'old command')
  expect(settings.workspace(home).root).toBe(through)

  renameSync(disk, away)
  const rootKey = settings.workspace(home).canonicalRoot ?? ''
  expect(rootKey).toBe(key)
  expect(settings.prefs().projectSetupCommands?.[rootKey]).toBe('old command')
  settings.setPrefs({ projectSetupCommands: { ...settings.prefs().projectSetupCommands, [rootKey]: 'new command' } })
  expect(settings.prefs().projectSetupCommands).toEqual({ [key]: 'new command' })
  expectOpenSetup(settings, 'new command')
  renameSync(away, disk)
  expectOpenSetup(settings, 'new command')

  renameSync(disk, away)
  const clearing = { ...settings.prefs().projectSetupCommands }
  delete clearing[rootKey]
  settings.setPrefs({ projectSetupCommands: clearing })
  expect(settings.prefs().projectSetupCommands).toEqual({})
  expectOpenSetup(settings, '')
  renameSync(away, disk)
  expectOpenSetup(settings, '')
})

it('follows a chain of links to a project whose disk is away at the first start', () => {
  const disk = join(dir, 'disk')
  const away = `${disk}-away`
  const target = join(disk, 'project')
  const second = join(dir, 'second')
  const first = join(dir, 'first')
  mkdirSync(target, { recursive: true })
  symlinkSync(disk, second, 'dir')
  symlinkSync(second, first, 'dir')
  const spelling = join(first, 'project')
  writeFileSync(join(dir, 'regatta-settings.json'), JSON.stringify({ workspaceRoot: home, recent: [], prefs: { projectSetupCommands: { [spelling]: 'setup' } } }))
  renameSync(disk, away)

  const settings = new SettingsStore(dir)
  renameSync(away, disk)
  expect(settings.projectSetup(spelling)).toBe('setup')
  expect(settings.prefs().projectSetupCommands).toEqual({ [canonical(target)]: 'setup' })
})

describe('a setup command that 0.1.15 saved under a link', () => {
  let file = ''
  let a = ''
  let b = ''
  let link = ''
  const saved = (): { prefs: { projectSetupCommands: Record<string, string> }; [key: string]: unknown } => JSON.parse(readFileSync(file, 'utf8'))
  const retarget = (to: string): void => (rmSync(link), symlinkSync(to, link, 'dir'))
  beforeEach(() => {
    file = join(dir, 'regatta-settings.json')
    for (const name of ['a', 'b']) mkdirSync(join(dir, name))
    a = canonical(join(dir, 'a'))
    b = canonical(join(dir, 'b'))
    link = join(dir, 'current')
    symlinkSync(a, link, 'dir')
    writeFileSync(file, JSON.stringify({ workspaceRoot: link, recent: [link, b], prefs: { projectSetupCommands: { [link]: 'setup a' } } }))
  })

  it.each([false, true])('stays with its project when the link is pointed at another one (app opened again %s)', (again) => {
    let settings = new SettingsStore(dir)
    expect([settings.projectSetup(link), settings.projectSetup(a), settings.projectSetup(b)]).toEqual(['setup a', 'setup a', ''])
    expectOpenSetup(settings, 'setup a')
    settings.setPrefs({ quietAfterSec: 22 })
    retarget(b)
    if (again) settings = new SettingsStore(dir)
    expect([settings.projectSetup(link), settings.projectSetup(a), settings.projectSetup(b)]).toEqual(['', 'setup a', ''])
    expectOpenSetup(settings, '')
    expect(settings.prefs().projectSetupCommands).toEqual({ [a]: 'setup a' })
    // Nor does a change of another command move it.
    settings.setPrefs({ projectSetupCommands: { ...settings.prefs().projectSetupCommands, [b]: 'setup b' } })
    expect([settings.projectSetup(a), settings.projectSetup(b)]).toEqual(['setup a', 'setup b'])
  })

  it('stays with its project when a link to another one takes the place of the folder itself', () => {
    const settings = new SettingsStore(dir)
    renameSync(a, `${a}-old`)
    symlinkSync(b, a, 'dir')
    for (const one of [settings, new SettingsStore(dir)]) {
      expect([one.projectSetup(a), one.projectSetup(b)]).toEqual(['', ''])
      one.setPrefs({ projectSetupCommands: { ...one.prefs().projectSetupCommands } })
      expect(one.projectSetup(b)).toBe('')
    }
  })

  it('keeps a command for a folder that is not there until it is back, also through a link', () => {
    const away = `${a}-away`
    const plain = join(dir, 'plain')
    writeFileSync(file, JSON.stringify({ workspaceRoot: b, recent: [b], prefs: { projectSetupCommands: { [link]: 'setup a', [plain]: 'setup plain' } } }))
    renameSync(a, away)
    const settings = new SettingsStore(dir)
    settings.setPrefs({ quietAfterSec: 22 })
    retarget(b)
    expect(new SettingsStore(dir).projectSetup(b)).toBe('')
    retarget(a)
    renameSync(away, a)
    mkdirSync(plain)
    for (const one of [settings, new SettingsStore(dir)]) expect([one.projectSetup(link), one.projectSetup(plain)]).toEqual(['setup a', 'setup plain'])
  })

  it('leaves what 0.1.15 wrote in its place, so that it still finds it after somebody went back', () => {
    const settings = new SettingsStore(dir)
    settings.setPrefs({ quietAfterSec: 22 })
    expect(saved()).toMatchObject({ workspaceRoot: link, recent: [link, b], prefs: { quietAfterSec: 22, projectSetupCommands: { [link]: 'setup a' } } })
  })

  it('writes the file once and not again when nothing changed', () => {
    new SettingsStore(dir)
    const before = readFileSync(file, 'utf8')
    writeFileSync(file, before + '\n')
    const settings = new SettingsStore(dir)
    settings.prefs()
    settings.projectSetup(b)
    expect(readFileSync(file, 'utf8')).toBe(before + '\n')
  })

  it('takes a command that 0.1.15 wrote under the same link for the project the link leads to by then', () => {
    new SettingsStore(dir)
    retarget(b)
    // 0.1.15 keeps what it does not know.
    const then = saved()
    then.prefs.projectSetupCommands[link] = 'setup b'
    writeFileSync(file, JSON.stringify(then))
    const settings = new SettingsStore(dir)
    expect([settings.projectSetup(a), settings.projectSetup(b)]).toEqual(['', 'setup b'])
  })

  it('opens with a damaged note of those folders', () => {
    for (const setupFolders of [7, null, 'x', [], { [link]: null }, { [link]: { folder: 5, command: 'setup a' } }]) {
      writeFileSync(file, JSON.stringify({ ...saved(), setupFolders }))
      const settings = new SettingsStore(dir)
      expect(settings.projectSetup(a)).toBe('setup a')
      expect(settings.setPrefs({ projectSetupCommands: {} }).projectSetupCommands).toEqual({})
      writeFileSync(file, JSON.stringify({ ...saved(), prefs: { projectSetupCommands: { [link]: 'setup a' } } }))
    }
    expect(saved()).toMatchObject({ workspaceRoot: link })
  })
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
