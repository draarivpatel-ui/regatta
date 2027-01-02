// Electron main process entry: window, services and IPC wiring.

import { app, BrowserWindow, dialog, ipcMain, powerSaveBlocker, shell, systemPreferences } from 'electron'
import { spawn } from 'node:child_process'
import { readlinkSync, symlinkSync, unlinkSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { INVOKE_CHANNELS, type EventChannels, type InvokeChannels, type SendChannels } from '../shared/ipc'
import type { DetectedAgent, SessionStatus } from '../shared/types'
import { isCustomAgentKind } from '../shared/agents'
import { detectAgents, oneAtATime } from './agents'
import { cleanEnv, findOnPath, loadShellEnv, stripRepoRoutingFromProcess } from './env'
import { listDir, readFile, writeFile } from './files'
import { createWorktree, gitStatus, projectOf, repositoryIdentity, worktreesDir } from './git'
import { detectChecks, runChecks } from './heats/checks'
import { stopAllGroups } from './heats/procgroup'
import { setGitOpsHooksSandbox } from './heats/git-ops'
import { GitFolderError, gitCommit, gitDiff, gitLog, gitOverview, gitStage, gitUnstage, gitWorktrees, setGitFolderChecker, setHooksSandbox } from './gitview'
import { createFolderExistsChecker, type FolderStat } from './folder-exists'
import { ServerStore } from './servers'
import { AccountStore } from './accounts'
import { removeAccountAndMark } from './account-removal'
import { AgentToolStore } from './agent-tools'
import { BudgetGuard } from './budgets'
import { SpotFixEngine } from './spotfix'
import { folderIdentity, related } from './paths'
import { closeStorage, emptyStorageTrash, licenseNotices, removeWorktrees, scanStorage, type StorageDeps } from './storage'
import { originalPaneFoldersInUse, storageInUse } from './storage-in-use'
import { countCommitsOnlyOnBranch } from './heats/git-ops'
import type { StorageReport } from '../shared/types'
import type { RunOptions } from './heats/runner'
import { SkillStore } from './skills'
import { McpBridge } from './mcp/bridge'
import { regattaTools } from './mcp/tools'
import { ScheduleEngine } from './schedules'
import { scheduleTools } from './mcp/schedule-tools'
import { TaskStore } from './tasks'
import { BoardStore } from './board'
import { taskTools } from './mcp/task-tools'
import { Dictation } from './dictation'
import { Anywhere } from './anywhere'
import { VideoEngine } from './video/engine'
import { handleVideoProtocol, registerVideoScheme } from './video/protocol'
import { renderJobFromArgv, runRenderJob } from './video/render-child'
import { checkServices } from './services'
import { HookServer } from './hooks'
import { MemoryMonitor } from './memory'
import { buildMenu } from './menu'
import { Checkpoints } from './checkpoints'
import { HeatEngine } from './heats/engine'
import { runAgent } from './heats/runner'
import { ChatEngine } from './chat/engine'
import { FlowEngine } from './flows/engine'
import { readUsage } from './usage'
import { RelayService } from './relay-service'
import { NightWatch } from './nightwatch/engine'
import { bootDevice, listDevices, openSimulator, screenshotDevice, shutdownDevice } from './device'
import { readThread } from './thread'
import { Notifier } from './notifier'
import { panesServingUrl } from './ports'
import { runSearch } from './search'
import { PaneReturn } from './pane-return'
import { PaneList, savedFolders } from './saved-panes'
import { SessionManager } from './sessions'
import { SettingsStore } from './settings'
import { inTurn } from './start-turn'

// Git variables that point at one repository (GIT_DIR, GIT_WORK_TREE and the rest) must never reach the git,
// agents and checks Regatta starts, or they would read and change a different folder than the one shown.
stripRepoRoutingFromProcess()

const isTest = process.env['REGATTA_TEST'] === '1'
// Tests record from Chromium's fake microphone (a tone) and never see a permission prompt.
if (isTest) {
  app.commandLine.appendSwitch('use-fake-device-for-media-stream')
  app.commandLine.appendSwitch('use-fake-ui-for-media-stream')
}
if (process.env['REGATTA_USER_DATA']) app.setPath('userData', process.env['REGATTA_USER_DATA'])
// A render process (see src/main/video/render-child.ts) renders one video and exits; it never opens
// the app window.
/** Tells an engine to start no new work, when it can be told. */
function quitEngine(engine: object): Promise<void> {
  const quit = (engine as { quit?: () => Promise<void> | void }).quit
  if (typeof quit !== 'function') return Promise.resolve()
  // Some engines finish closing after their agents stop (Spot fix ends its open checkpoint steps then).
  return Promise.resolve(quit.call(engine)).then(() => undefined)
}

const renderJobFile = renderJobFromArgv(process.argv)
if (!renderJobFile) registerVideoScheme()
/** What a second start tells the copy that is open already. */
interface SecondStart {
  /** The full path of the project it was to open, if any. */
  project?: string
}
function askForLock(): boolean {
  const project = process.env['REGATTA_CWD']
  // In turn, or two starts at the same moment can both be told that they are the first.
  return inTurn(app.getPath('userData'), () => app.requestSingleInstanceLock({ project: project ? resolve(project) : undefined } satisfies SecondStart))
}
/** Whether the lock names another program that runs. It is a link to "<computer>-<process id>", and a crash leaves it behind. */
function otherCopyRuns(): boolean {
  try {
    const pid = Number(readlinkSync(join(app.getPath('userData'), 'SingletonLock')).split('-').pop())
    return pid > 0 && pid !== process.pid && process.kill(pid, 0)
  } catch {
    return false
  }
}
/** Whether the app data folder takes a link, which is what the lock is. */
function lockCanBeMade(): boolean {
  const link = join(app.getPath('userData'), `lock-test-${process.pid}`)
  try {
    symlinkSync('x', link)
    unlinkSync(link)
    return true
  } catch {
    return false
  }
}
// One app data folder belongs to one copy, or both would overwrite each other's settings and run the same schedules. A
// second start hands over to the first and ends before it reads or writes the app data. Copies with other app data can run
// beside it, and a render process has its own.
// Electron also says no when the lock cannot be made, for example on a full disk. Only then Regatta opens without one, unless
// the lock names a program that runs: two copies are possible then, a Regatta that never opens is worse. That no other copy
// can be seen is not enough: of two that start at the same moment, one can delete the lock of the other and still get a no.
const isFirst = Boolean(renderJobFile) || askForLock() || (!lockCanBeMade() && !otherCopyRuns())

let win: BrowserWindow | null = null
let shellEnv: Record<string, string> = cleanEnv(process.env)
let agents: DetectedAgent[] = []
/** Set once main is ready; prefs changes turn Dictate anywhere's shortcut on or off. */
let anywhereRef: Anywhere | null = null
/** Hears from the window when it crashes. */
let returnedRef: PaneReturn | null = null

function send<K extends keyof EventChannels>(channel: K, payload: EventChannels[K]): void {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) w.webContents.send(channel, payload)
  }
}

const handlers = new Map<string, (...args: unknown[]) => unknown>()

/**
 * Answers the window from the moment it opens. The login shell and the agents take up to a few seconds to say who they are;
 * until `started` everything the window asks for waits, so no pane starts in the wrong environment and no agent is called
 * missing. Only `atOnce` is answered before that.
 */
function answer(started: Promise<void>, atOnce: (keyof InvokeChannels)[]): void {
  for (const channel of INVOKE_CHANNELS) {
    ipcMain.handle(channel, async (_event, ...args) => {
      if (!atOnce.includes(channel)) await started
      const fn = handlers.get(channel)
      if (!fn) throw new Error(`Nothing answers ${channel}.`)
      return fn(...args)
    })
  }
}

function handle<K extends keyof InvokeChannels>(
  channel: K,
  fn: (...args: Parameters<InvokeChannels[K]>) => ReturnType<InvokeChannels[K]> | Promise<ReturnType<InvokeChannels[K]>>
): void {
  handlers.set(channel, (...args) => fn(...(args as Parameters<InvokeChannels[K]>)))
}

function listen<K extends keyof SendChannels>(channel: K, fn: (...args: Parameters<SendChannels[K]>) => void): void {
  ipcMain.on(channel, (_event, ...args) => fn(...(args as Parameters<SendChannels[K]>)))
}

/** Tests run with REGATTA_HIDDEN=1: the window still renders (and can be screenshotted) but never appears. */
const hidden = process.env['REGATTA_HIDDEN'] === '1'

function createWindow(): void {
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 960,
    minHeight: 600,
    show: false,
    paintWhenInitiallyHidden: true,
    backgroundColor: '#0b0e13',
    title: 'Regatta',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: { x: 16, y: 17 },
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      sandbox: true,
      webviewTag: true,
      backgroundThrottling: !hidden
    }
  })
  if (!hidden) win.once('ready-to-show', () => win?.show())
  // A closed window takes its Storage section with it and never says so.
  win.once('closed', closeStorage)
  win.webContents.on('render-process-gone', () => returnedRef?.windowFailed())
  win.on('unresponsive', () => returnedRef?.windowFailed())
  win.on('responsive', () => returnedRef?.windowAnswers())
  if (process.env['ELECTRON_RENDERER_URL']) win.loadURL(process.env['ELECTRON_RENDERER_URL'])
  else win.loadFile(join(__dirname, '../renderer/index.html'))
}

/** Brings the window to the front, also when it is minimised, hidden or closed. */
function showWindow(): void {
  if (!win || win.isDestroyed()) return createWindow()
  if (process.platform === 'darwin') app.show()
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
  app.focus({ steal: true })
}

/** The window is open but nothing would ever answer it, so say what went wrong and end, with whatever has already begun. */
async function startFailed(err: unknown): Promise<void> {
  console.error('Regatta could not start:', err)
  const reason = err instanceof Error ? err.message : String(err)
  dialog.showErrorBox('Regatta could not start', `${reason}\n\nOpen it again. If this keeps happening, report it with the text above at github.com/draarivpatel-ui/regatta/issues.`)
  await stopAllGroups(2000).catch(() => null)
  app.exit(1)
}

if (renderJobFile) runRenderJob(renderJobFile)
else if (!isFirst) {
  console.log('Regatta is open already with the same app data, so its window comes to the front. To run both, set REGATTA_USER_DATA to another folder.')
  app.exit(0)
} else app.whenReady().then(async () => {
  if (!app.hasSingleInstanceLock()) console.error('The app data folder cannot be locked, so nothing keeps a second Regatta from opening beside this one.')
  const settings: SettingsStore = new SettingsStore(app.getPath('userData'), () => send('workspace:changed', settings.workspace(defaultRoot)))
  const defaultRoot = process.env['REGATTA_CWD'] || app.getPath('home')
  if (process.env['REGATTA_CWD']) settings.setWorkspace(process.env['REGATTA_CWD'])
  const root = (): string => settings.root(defaultRoot)
  const detectAll = async (): Promise<void> => {
    agents = await detectAgents(shellEnv, { includeFake: isTest, appPath: app.getAppPath(), customAgents: settings.customAgents() })
    returnedRef?.changed()
  }

  // The theme is known already: without it a light window would open dark.
  handle('prefs:get', () => settings.prefs())
  let started = (): void => undefined
  answer(new Promise((resolve) => (started = resolve)), ['prefs:get'])

  // The window's loaders are chosen when its page first commits, so the video address must already be there.
  const videoResources = app.isPackaged ? join(process.resourcesPath, 'video') : join(app.getAppPath(), 'resources', 'video')
  let videoFolderOf: (id: string) => string | null = () => null
  handleVideoProtocol((id) => videoFolderOf(id), videoResources)

  buildMenu((command) => send('app:command', { command }))
  createWindow()

  let shutdown: 'none' | 'running' | 'done' = 'none'
  let again = false
  app.on('second-instance', (_event, _args, _folder, start) => {
    const { project } = (start ?? {}) as SecondStart
    if (project) {
      settings.setWorkspace(project)
      send('workspace:changed', settings.workspace(defaultRoot))
    }
    if (shutdown === 'none') return showWindow()
    // This copy is about to end, so it opens once more after that. The next one gets the variables of this one.
    if (project) process.env['REGATTA_CWD'] = project
    if (!again) app.relaunch()
    again = true
  })

  shellEnv = await loadShellEnv()
  await detectAll()

  let sessions: SessionManager | null = null
  const hooks = new HookServer((id, event, payload) => sessions?.onHook(id, event, payload))
  await hooks.start()

  const lastStatus = new Map<string, SessionStatus>()
  const notifier = new Notifier({
    prefs: () => settings.prefs(),
    session: (id) => sessions?.get(id),
    sessions: () => sessions?.list() ?? [],
    openProject: () => settings.openFolder(defaultRoot),
    windowFocused: () => Boolean(win && !win.isDestroyed() && win.isFocused()),
    focusSession: (id) => {
      if (win && !win.isDestroyed()) {
        if (win.isMinimized()) win.restore()
        win.show()
        win.focus()
      }
      send('session:focus', { id })
    }
  })

  // Every event goes to the window; status changes also go to the notifier.
  const emit = <K extends keyof EventChannels>(channel: K, payload: EventChannels[K]): void => {
    send(channel, payload)
    if (channel === 'session:status') {
      const { id, status } = payload as EventChannels['session:status']
      notifier.onStatus(id, status, lastStatus.get(id) ?? null)
      lastStatus.set(id, status)
    }
    if (channel === 'session:removed') lastStatus.delete((payload as EventChannels['session:removed']).id)
  }

  // A copy with app data of its own keeps its checkpoints there, so that no two copies ever write one store.
  const ownCheckpoints = process.env['REGATTA_USER_DATA'] ? join(app.getPath('userData'), 'checkpoints') : null
  const checkpoints = new Checkpoints({
    ...(ownCheckpoints ? { baseDir: () => ownCheckpoints } : {}),
    emitChanged: (sessionId) => send('checkpoints:changed', { sessionId }),
    log: (message) => console.error(`[checkpoints] ${message}`)
  })

  const accounts = new AccountStore({
    dataDir: app.getPath('userData'),
    accountsDir: process.env['REGATTA_ACCOUNTS_DIR'] || undefined,
    // Tests point the computer's own sign-in at a temp folder, so they never read the real one.
    home: isTest ? process.env['REGATTA_TEST_HOME'] || undefined : undefined,
    emit: (list) => {
      send('accounts:changed', list)
      returnedRef?.changed()
    }
  })
  const agentTools = new AgentToolStore({
    dataDir: app.getPath('userData'),
    env: () => shellEnv,
    root,
    version: app.getVersion(),
    emit: (list) => send('agentTools:changed', list)
  })
  // Two ways to start a headless agent. `runWithAccount` is the plain one: the default sign-in of each CLI,
  // no agent tools, no budget. Spot fix uses it behind the budget guard only, because it must not get MCP servers.
  // `runHeadless` (defined below, once the budget guard exists) is the full one for heats, flows, night watch
  // and video: the budget guard around a run that also gets the agent tools that are on.
  const runWithAccount = (opts: RunOptions): ReturnType<typeof runAgent> =>
    runAgent({ ...opts, env: { ...opts.env, ...accounts.envFor(opts.agent, null) } })
  const dataDir = app.getPath('userData')
  const panes = new PaneList({
    dir: dataDir,
    codexHome: (account) => accounts.envFor('codex', account)['CODEX_HOME'] ?? shellEnv['CODEX_HOME'] ?? join(app.getPath('home'), '.codex'),
    changed: () => returned.changed(),
    log: (message) => console.error(`[panes] ${message}`)
  })
  sessions = new SessionManager({
    panes,
    extraArgs: (agent) => agentTools.argsFor(agent),
    accounts: { resolve: (agent, account) => accounts.resolve(agent, account), envFor: (agent, account) => accounts.envFor(agent, account) },
    env: () => shellEnv,
    agents: () => agents,
    hooks,
    workspaceRoot: root,
    emit,
    quietAfterSec: () => settings.prefs().quietAfterSec,
    createWorktree: (name, project) => createWorktree(project, name),
    projectOf,
    repositoryIdentity,
    projectSetup: (project) => settings.projectSetup(project),
    steps: {
      prepare: (id, cwd) => void checkpoints.prepare(id, cwd),
      release: (id) => checkpoints.release(id),
      // The step start is awaited by the session before it delivers submitted input, so it must settle
      // either way. Failures are logged and kept as failed steps in the history by the checkpoint store.
      start: (id, agent, cwd, label, maybe) =>
        checkpoints.stepStart(id, agent, cwd, label, maybe).catch((err) => console.error('[checkpoints] step start failed:', err)),
      answered: (id) => checkpoints.stepAnswered(id),
      end: (id, unanswered, missedEnd) => checkpoints.stepEnd(id, unanswered, missedEnd).catch((err) => console.error('[checkpoints] step end failed:', err)),
      relabel: (id, label) => checkpoints.relabelStep(id, label),
      unprotected: (id, reason) => checkpoints.markUnprotected(id, reason)
    }
  })
  const s = sessions
  const returned: PaneReturn = (returnedRef = new PaneReturn({
    dir: dataDir,
    list: panes,
    locked: () => app.hasSingleInstanceLock(),
    agents: () => agents,
    hasAccount: (agent, account) => accounts.has(agent, account),
    create: (...args) => s.create(...args),
    emit: (state) => send('panes:changed', state)
  }))

  // The budget guard needs the sessions (for Usage), so it comes after them, and before every engine that runs
  // agents headless. Usage is read lazily, when a run starts or states are asked for.
  const budgets = new BudgetGuard({
    isQuitting: () => shutdown !== 'none',
    dataDir: app.getPath('userData'),
    usage: () => readUsage({ sessions: () => s.list(), home: () => app.getPath('home'), codexHomes: () => accounts.codexHomes() }),
    agentName: (agent) => agents.find((a) => a.kind === agent)?.name ?? agent,
    emit: (states) => send('budgets:changed', states)
  })
  const runHeadless = budgets.wrap((opts) =>
    runWithAccount({ ...opts, baseArgs: [...opts.baseArgs, ...agentTools.argsFor(opts.agent)] })
  )

  // Tasks are built after the heats engine (they need night, chat and skills), so the engine reaches them
  // through this reference: a task rides the status of the heat it is running.
  let tasksRef: TaskStore | null = null
  const heats = new HeatEngine({
    // Keeps each project's hand-off history (who won or failed here), which orders Skipper's suggestions.
    dataDir: app.getPath('userData'),
    root,
    env: () => shellEnv,
    agents: () => agents,
    run: runHeadless,
    emit: (heat) => {
      send('heats:update', heat)
      tasksRef?.onHeat(heat)
    }
  })

  const skills = new SkillStore({
    dataDir: app.getPath('userData'),
    home: app.getPath('home'),
    emit: (list) => send('skills:changed', list)
  })
  const chat = new ChatEngine({
    skills: () => skills.list(),
    accountEnv: (agent, account) => accounts.envFor(agent, account),
    resolveAccount: (agent, account) => accounts.resolve(agent, account),
    extraArgs: (agent) => agentTools.argsFor(agent),
    dataDir: app.getPath('userData'),
    root,
    env: () => shellEnv,
    agents: () => agents,
    emit: (conversation) => send('chat:changed', conversation),
    emitRemoved: (id) => send('chat:removed', { id }),
    emitTeammates: (list) => send('teammates:changed', list)
  })

  const flows = new FlowEngine({
    dataDir: app.getPath('userData'),
    root,
    env: () => shellEnv,
    agents: () => agents,
    run: runHeadless,
    emitFlows: (list) => send('flows:changed', list),
    emitRun: (run) => send('flows:run-update', run)
  })

  let awakeId: number | null = null
  const night = new NightWatch({
    dataDir: app.getPath('userData'),
    root,
    env: () => shellEnv,
    agents: () => agents,
    run: runHeadless,
    emit: (state) => send('night:update', state),
    keepAwake: (on) => {
      if (on && awakeId === null) awakeId = powerSaveBlocker.start('prevent-app-suspension')
      if (!on && awakeId !== null) {
        powerSaveBlocker.stop(awakeId)
        awakeId = null
      }
    }
  })

  const spotfix = new SpotFixEngine({
    dataDir: app.getPath('userData'),
    root,
    env: () => shellEnv,
    agents: () => agents,
    // The budget applies, agent tools do not: a Spot fix must not get MCP servers.
    run: budgets.wrap(runWithAccount),
    checkpoints: {
      start: (id, agent, cwd, label) => checkpoints.stepStart(id, agent, cwd, label),
      end: (id) => checkpoints.stepEnd(id),
      list: (id) => checkpoints.list(id),
      rollback: (stepId, deleteAll, retry) => checkpoints.rollback(stepId, deleteAll, retry)
    },
    detectChecks: (cwd) => detectChecks(cwd),
    runChecks: (specs, cwd, env, opts) => runChecks(specs, cwd, env, opts),
    emit: (fix) => send('spotfix:changed', fix),
    servingPanes: (url) => panesServingUrl(url, s.list()),
    projects: () => [...new Set([root(), ...s.list().map((pane) => pane.project ?? pane.cwd)])],
    // A Spot fix refuses to start while another agent may be changing the same folder: a pane there that is
    // working, waiting or quiet, a running Chat turn there, or a flow run that works in the project itself.
    // Folders are compared canonically (realpath, same/inside/holding), so a pane in a subfolder of the
    // project, or the same folder reached through a symlink, counts too.
    othersWorking: (cwd) => {
      const names: string[] = []
      for (const x of s.list()) {
        const busy = ['starting', 'working', 'waiting', 'quiet'].includes(x.status.state)
        if (busy && related(x.cwd, cwd)) names.push(x.title)
      }
      for (const c of chat.list()) if (c.status === 'running' && related(c.cwd, cwd)) names.push(`Chat: ${c.title}`)
      for (const r of flows.runs()) {
        if (!r.isolated && (r.status === 'running' || r.status === 'waiting') && related(root(), cwd)) names.push(`Flow: ${r.flowName}`)
      }
      return [...new Set(names)]
    }
  })

  const memory = new MemoryMonitor({
    sessions: () => s.list().map((x) => ({ id: x.id, pid: x.pid })),
    emit: (samples) => send('session:memory', samples)
  })
  memory.start()

  handle('app:info', () => ({ version: app.getVersion(), platform: process.platform, home: app.getPath('home'), hookPort: hooks.port }))
  handle('app:openExternal', async (url) => {
    if (/^https?:\/\//.test(url)) await shell.openExternal(url)
  })
  handle('agents:list', () => agents)
  handle('agents:saveCustom', async (draft) => {
    settings.saveCustomAgent(draft)
    await detectAll()
    return agents
  })
  handle('agents:removeCustom', async (id) => {
    if (!isCustomAgentKind(id)) throw new Error('That is not a custom agent.')
    settings.removeCustomAgent(id)
    await detectAll()
    return agents
  })
  handle(
    'agents:rescan',
    oneAtATime(async () => {
      let problem: string | null = null
      // An installer may have put its folder on the PATH after Regatta started.
      shellEnv = await loadShellEnv(shellEnv, () => {
        problem = 'Your login shell could not be read, so an agent you just installed can be missing here.'
      })
      await detectAll()
      return { agents, problem }
    })
  )
  handle('session:project', async (id) => (await s.paneProject(id))?.project ?? null)
  handle('session:create', (opts) => s.create(opts))
  handle('session:list', () => s.list())
  handle('session:snapshot', (id) => s.snapshot(id))
  handle('session:kill', (id) => s.kill(id))
  handle('session:remove', (id) => {
    if (!returned.close(id)) s.remove(id)
  })
  handle('session:foreground', (id) => s.foreground(id))
  handle('session:restart', (id) => s.restart(id))
  handle('session:broadcast', (ids, text) => s.broadcast(ids, text))
  handle('session:setAccount', (id, account) => s.setAccount(id, account))
  handle('session:notice', (id, notice) => (notice === null ? relay.closeNotice(id) : s.notify(id, notice)))
  handle('panes:returned', () => returned.state())
  handle('panes:drawn', () => returned.drawn())
  handle('panes:start', (id, kind, cols, rows) => returned.start(id, kind, cols, rows))
  handle('panes:look', (id) => returned.lookAgain(id))
  handle('panes:tryAgain', () => returned.tryAgain())
  handle('panes:dismiss', () => returned.dismiss())
  listen('panes:layout', (layout) => returned.setLayout(layout))
  handle('accounts:list', async () => accounts.list())
  handle('accounts:add', async (cli, name) => accounts.add(cli, name))
  handle('accounts:remove', async (id) => removeAccountAndMark(accounts, id, (removed) => returned.accountRemoved(removed)))
  handle('accounts:setDefault', async (cli, id) => accounts.setDefault(cli, id))
  handle('launchset:start', (opts) => s.launchSet(opts))
  handle('workspace:get', () => settings.workspace(defaultRoot))
  handle('workspace:set', (next) => {
    settings.setWorkspace(next)
    const ws = settings.workspace(defaultRoot)
    send('workspace:changed', ws)
    return ws
  })
  handle('workspace:pick', async () => {
    const result = win
      ? await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'], title: 'Choose a project folder' })
      : await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'] })
    if (result.canceled || !result.filePaths[0]) return null
    settings.setWorkspace(result.filePaths[0])
    const ws = settings.workspace(defaultRoot)
    send('workspace:changed', ws)
    return ws
  })
  handle('folder:pick', async () => {
    const result = win
      ? await dialog.showOpenDialog(win, { properties: ['openDirectory'], title: 'Choose a folder for this pane' })
      : await dialog.showOpenDialog({ properties: ['openDirectory'] })
    const picked = result.canceled ? null : (result.filePaths[0] ?? null)
    if (picked) {
      settings.rememberFolder(picked)
      send('workspace:changed', settings.workspace(defaultRoot))
    }
    return picked
  })
  handle('folders:identities', async (paths) => {
    const known = new Set([resolve(root()), ...s.list().map((pane) => resolve(pane.cwd))])
    for (const path of paths) {
      if (!known.has(resolve(path))) throw new Error('Folder identities are only answered for the project and pane folders')
    }
    return Object.fromEntries(await Promise.all(paths.map(async (path) => [path, await folderIdentity(path)] as const)))
  })
  // fs.promises uses worker threads, so folder checks are shared and capped: two dead disks cannot take every worker.
  const statForTest: FolderStat = (path) => {
    if (path.includes('regatta-stat-never-answers')) return new Promise<never>(() => {})
    if (path.includes('regatta-stat-slow-missing')) {
      return new Promise<{ isDirectory: () => boolean }>((resolve, reject) => setTimeout(() => stat(path).then(resolve, reject), 2900))
    }
    return stat(path)
  }
  // Reserve one of the two places for the selection, even when a recent folder never answers.
  const folderExists = createFolderExistsChecker(isTest ? statForTest : undefined, 1)
  const selectedFolder = createFolderExistsChecker(isTest ? statForTest : undefined, 1)
  setGitFolderChecker(folderExists)
  handle('folder:exists', (path) => {
    if (typeof path !== 'string' || path.length === 0 || path.length > 4096) return false
    return folderExists.check(path)
  })
  handle('folder:state', (path, selected) => {
    if (typeof path !== 'string' || path.length === 0 || path.length > 4096) return 'unknown'
    return (selected ? selectedFolder : folderExists).checkState(path)
  })
  handle('files:list', (dir) => listDir(root(), dir))
  handle('files:read', (path) => readFile(root(), path))
  handle('files:write', (path, content, openedIn, opened) => writeFile(root(), path, content, openedIn, opened))
  handle('search:run', (query) => runSearch(root(), query, shellEnv))
  handle('git:status', () => gitStatus(root()))
  // The Git panel opens the project folder or a folder a pane runs in (its worktree), nothing else.
  const gitCwd = (cwd: string | null): string => {
    // The shown project path stays known when its folder is gone; git then says that plainly instead of
    // the longer refusal that keeps work from starting in a moved project.
    const project = settings.workspace(defaultRoot).root
    if (!cwd) return project
    const target = resolve(cwd)
    if (s.list().some((x) => resolve(x.cwd) === target) || target === resolve(project)) return target
    throw new Error('The Git panel only opens the project folder or a folder a pane runs in')
  }
  // The Git panel and git-ops check this legacy folder, then run git with a hooks path no hook can be
  // reached through, so a hook added while git runs can never run during preservation, removal or Git panel operations.
  const emptyHooks = join(app.getPath('userData'), 'git-empty-hooks')
  setHooksSandbox(emptyHooks)
  setGitOpsHooksSandbox(emptyHooks)
  handle('git:overview', async (cwd) => {
    try {
      return { ok: true as const, overview: await gitOverview(gitCwd(cwd)) }
    } catch (err) {
      if (err instanceof GitFolderError) return { ok: false as const, code: err.problem, message: err.message }
      throw err
    }
  })
  handle('git:diff', (cwd, path, staged) => gitDiff(gitCwd(cwd), path, staged))
  handle('git:stage', async (cwd, paths) => {
    const dir = gitCwd(cwd)
    await gitStage(dir, paths)
    return gitOverview(dir)
  })
  handle('git:unstage', async (cwd, paths) => {
    const dir = gitCwd(cwd)
    await gitUnstage(dir, paths)
    return gitOverview(dir)
  })
  handle('git:commit', (cwd, message, expected) => gitCommit(gitCwd(cwd), message, expected))
  handle('git:log', (cwd, limit) => gitLog(gitCwd(cwd), limit))
  handle('git:worktrees', (cwd) => gitWorktrees(gitCwd(cwd)))
  handle('worktree:create', (name) => createWorktree(root(), name))
  handle('prefs:set', (patch) => {
    const before = settings.prefs().returnPanes === true
    const prefs = settings.setPrefs(patch)
    if (before !== (prefs.returnPanes === true)) returned.set(!before)
    anywhereRef?.apply(prefs)
    send('prefs:changed', prefs)
    return prefs
  })
  handle('heats:list', () => heats.list())
  handle('heats:detectChecks', () => heats.detectChecks())
  handle('heats:start', (opts) => heats.start(opts))
  handle('heats:cancel', (id) => heats.cancel(id))
  handle('heats:merge', (id, laneId) => heats.merge(id, laneId))
  handle('heats:discard', (id) => heats.discard(id))
  handle('heats:continue', (id) => heats.continue(id))
  handle('checkpoints:list', (sessionId) => checkpoints.list(sessionId))
  handle('checkpoints:project', (cwd) => checkpoints.project(cwd))
  handle('checkpoints:preview', (stepId) => checkpoints.preview(stepId))
  handle('checkpoints:rollback', (stepId, deleteAll, agreed) => checkpoints.rollback(stepId, deleteAll === true, false, agreed))
  handle('checkpoints:redo', (stepId) => checkpoints.redo(stepId))
  handle('chat:list', () => chat.list())
  handle('chat:create', (opts) => chat.create(opts))
  handle('chat:send', (id, text, access) => chat.send(id, text, access))
  handle('chat:stop', (id) => chat.stop(id))
  handle('chat:approve', (id, requestId) => chat.approve(id, requestId))
  handle('chat:deny', (id, requestId) => chat.deny(id, requestId))
  handle('chat:delete', (id) => chat.remove(id))
  handle('chat:update', (id, patch) => chat.update(id, patch))
  handle('teammates:list', () => chat.teammates())
  handle('teammates:save', (teammate) => chat.saveTeammate(teammate))
  handle('teammates:delete', (id) => chat.deleteTeammate(id))
  handle('skills:list', () => skills.list())
  handle('skills:save', (skill) => skills.save(skill))
  handle('skills:remove', (id) => skills.remove(id))
  handle('skills:importable', () => skills.importable())
  handle('skills:import', (path) => skills.import(path))
  handle('flows:list', () => flows.list())
  handle('flows:save', (flow) => flows.save(flow))
  handle('flows:delete', (id) => flows.remove(id))
  handle('flows:runs', () => flows.runs())
  handle('flows:run', (flowId) => flows.run(flowId))
  handle('flows:stop', (runId) => flows.stop(runId))
  handle('flows:approve', (runId) => flows.approve(runId))
  handle('flows:merge', (runId) => flows.merge(runId))
  handle('flows:discard', (runId) => flows.discard(runId))
  const relay = new RelayService({ sessions: s, emitLimit: (id, limit) => send('session:limit', { id, limit }) })
  handle('relay:resumeLater', (id) => relay.resumeLater(id))
  handle('relay:cancel', (id) => relay.cancel(id))
  handle('relay:continueIn', (id, agent) => relay.continueIn(id, agent))
  handle('relay:sendBrief', (id) => relay.sendBrief(id))
  handle('usage:summary', () => readUsage({ sessions: () => s.list(), home: () => app.getPath('home'), codexHomes: () => accounts.codexHomes() }))
  handle('night:state', () => night.getState())
  handle('night:addTask', (task) => night.addTask(task))
  handle('night:removeTask', (id) => night.removeTask(id))
  handle('night:schedule', (startAt) => night.schedule(startAt))
  handle('night:cancel', () => night.cancel())
  handle('night:merge', (runId) => night.merge(runId))
  handle('night:discard', (runId) => night.discard(runId))
  handle('services:check', () => checkServices({ env: () => shellEnv, home: app.getPath('home') }))
  const storageDeps: StorageDeps = {
    dataDir: app.getPath('userData'),
    worktreesDir: worktreesDir(),
    checkpointsDir: ownCheckpoints ?? join(app.getPath('home'), '.regatta', 'checkpoints'),
    accountsDir: accounts.root(),
    inUse: () =>
      storageInUse({
        openPanes: s.list(),
        savedPaneFolders: settings.prefs().returnPanes === true ? savedFolders(dataDir) : [],
        waitingPanes: panes.list(),
        engines: [heats, night, flows, spotfix]
      }),
    inUseOriginal: () =>
      originalPaneFoldersInUse({
        savedPaneFolders: settings.prefs().returnPanes === true ? savedFolders(dataDir) : [],
        waitingPanes: panes.list()
      })
  }
  let lastScan: StorageReport | null = null
  const scanOptions = { background: true, onMeasured: (measurement: EventChannels['storage:measured']) => send('storage:measured', measurement) }
  handle('storage:scan', async () => (lastScan = await scanStorage(storageDeps, scanOptions)))
  handle('storage:removeWorktrees', async (paths, shown) => (lastScan = await removeWorktrees(storageDeps, paths, scanOptions, shown ?? {})))
  handle('storage:countTrashBranches', async () => {
    // Counted only when the person opens the Empty trash confirmation, never on a scan, and one git
    // process at a time: a big repository pays nothing for a panel it only looks at.
    const out: Record<string, number> = {}
    for (const entry of lastScan?.trash ?? []) {
      if (!entry.branch?.startsWith('regatta/') || !entry.root) continue
      try {
        out[entry.trashPath] = await countCommitsOnlyOnBranch(entry.root, entry.branch)
      } catch {
        // A branch that cannot be counted simply adds nothing to the sentence.
      }
    }
    return out
  })
  handle('storage:emptyTrash', async (confirmed) => {
    const res = await emptyStorageTrash(storageDeps, scanOptions, confirmed)
    lastScan = res.report
    return res
  })
  handle('storage:close', () => closeStorage())
  handle('storage:reveal', (path) => {
    const known =
      lastScan &&
      [
        ...lastScan.items.map((i) => i.path),
        ...lastScan.leftovers.map((l) => l.path),
        ...lastScan.trash.flatMap((t) => [t.trashPath, t.entryPath, t.originalPath])
      ].includes(path)
    if (!known) throw new Error('Scan again first.')
    shell.showItemInFolder(path)
  })
  handle('about:licenses', () => licenseNotices(app.getAppPath()))
  const video = new VideoEngine({
    dataDir: app.getPath('userData'),
    resourcesDir: videoResources,
    root,
    env: () => shellEnv,
    agents: () => agents,
    run: runHeadless,
    spawnRender: (jobFile) => {
      // The same app binary in render mode; in development the app folder comes first.
      // sRGB on the command line: set at runtime it does not reach the browser process, and frames came out
      // in the display's P3 colors now and then (pure red read as 234,51,35).
      const flags = [`--regatta-render=${jobFile}`, '--force-color-profile=srgb']
      const args = app.isPackaged ? flags : [app.getAppPath(), ...flags]
      const env = { ...cleanEnv(process.env) }
      delete env['ELECTRON_RUN_AS_NODE']
      const child = spawn(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'] })
      // Chromium can be chatty on stderr; reading it keeps the pipe from filling up and blocking the render.
      child.stderr?.resume()
      const done = new Promise<number | null>((resolve) => {
        child.once('close', (code) => resolve(code))
        child.once('error', () => resolve(null))
      })
      return {
        done,
        stop: () => {
          if (child.exitCode === null) child.kill('SIGTERM')
        },
        output: (fn) => {
          let buffer = ''
          child.stdout?.on('data', (chunk: Buffer) => {
            buffer += chunk.toString()
            const lines = buffer.split('\n')
            buffer = lines.pop() ?? ''
            for (const line of lines) if (line.trim()) fn(line)
          })
        }
      }
    },
    emit: (v) => send('video:changed', v),
    emitRemoved: (id) => send('video:removed', { id })
  })
  videoFolderOf = (id) => video.folderOf(id)
  handle('video:list', () => video.list())
  handle('video:create', (opts) => video.create(opts))
  handle('video:remove', (id) => video.remove(id))
  handle('video:plan', (id) => video.plan(id))
  handle('video:build', (id) => video.build(id))
  handle('video:readPlan', (id) => video.readPlan(id))
  handle('video:savePlan', (id, text, tell) => video.savePlan(id, text, tell))
  handle('video:changeAt', (id, note) => video.changeAt(id, note))
  handle('video:undo', (id) => video.undo(id))
  handle('video:stop', (id) => video.stop(id))
  handle('video:render', (id) => video.render(id))
  handle('video:reveal', (id, renderId) => {
    const folder = video.folderOf(id)
    const file = video.list().find((v) => v.id === id)?.renders.find((r) => r.id === renderId)?.path
    if (!folder || !file) throw new Error('That render no longer exists.')
    const target = resolve(folder, file)
    if (!target.startsWith(resolve(folder, 'renders') + '/')) throw new Error('Only finished renders can be shown.')
    shell.showItemInFolder(target)
  })
  handle('video:ffmpeg', () => findOnPath('ffmpeg', shellEnv))
  const dictation = new Dictation({
    dataDir: app.getPath('userData'),
    env: () => shellEnv,
    emit: (status) => send('dictation:changed', status)
  })
  handle('dictation:status', () => dictation.status())
  handle('dictation:download', (id) => dictation.download(id))
  handle('dictation:cancelDownload', () => dictation.cancelDownload())
  handle('dictation:setModel', (id) => dictation.setModel(id))
  handle('dictation:transcribe', (wav) => dictation.transcribe(wav))
  const anywhere = (anywhereRef = new Anywhere({
    dictation,
    preload: join(__dirname, '../preload/index.js'),
    load: (w, query) => {
      if (process.env['ELECTRON_RENDERER_URL']) void w.loadURL(`${process.env['ELECTRON_RENDERER_URL']}?${new URLSearchParams(query)}`)
      else void w.loadFile(join(__dirname, '../renderer/index.html'), { query })
    }
  }))
  anywhere.apply(settings.prefs())
  handle('anywhere:status', () => anywhere.status())
  handle('anywhere:openAccessibility', () => anywhere.openAccessibility())
  handle('anywhere:deliver', (wav) => anywhere.deliver(wav))
  handle('dictation:microphone', async () => {
    if (isTest) return 'granted'
    if (process.platform !== 'darwin') return 'unknown'
    const now = systemPreferences.getMediaAccessStatus('microphone')
    if (now !== 'not-determined') return now
    return (await systemPreferences.askForMediaAccess('microphone')) ? 'granted' : 'denied'
  })
  const schedules = new ScheduleEngine({
    dataDir: app.getPath('userData'),
    runCrew: async (teammateId, prompt) => {
      settings.root(defaultRoot, true)
      const mate = chat.teammates().find((t) => t.id === teammateId)
      if (!mate) throw new Error('That crew member no longer exists.')
      const conversation = chat.create({ agent: mate.agent, teammateId })
      // The turn runs on; its reply lands in the crew member's conversation.
      void chat.send(conversation.id, prompt).catch(() => undefined)
      return { conversationId: conversation.id }
    },
    runFlow: async (flowId) => {
      settings.root(defaultRoot, true)
      return { flowRunId: (await flows.run(flowId)).id }
    },
    emit: (list) => send('schedules:changed', list)
  })
  schedules.start()
  handle('schedules:list', () => schedules.list())
  handle('schedules:save', (schedule) => schedules.save(schedule))
  handle('schedules:remove', (id) => schedules.remove(id))
  handle('schedules:runNow', (id) => schedules.runNow(id))
  const tasks = new TaskStore({
    dataDir: app.getPath('userData'),
    startHeat: (opts) => heats.start(opts),
    night: { addTask: (task) => night.addTask(task) },
    teammates: () => chat.teammates(),
    skills: () => skills.list(),
    emit: (list) => send('tasks:changed', list)
  })
  tasksRef = tasks
  handle('tasks:list', () => tasks.list())
  handle('tasks:create', (task) => tasks.create(task, 'you'))
  handle('tasks:update', (id, patch) => tasks.update(id, patch))
  handle('tasks:remove', (id) => tasks.remove(id))
  handle('tasks:run', (id) => tasks.run(id))
  handle('tasks:done', (id) => tasks.markDone(id))
  handle('tasks:tonight', (id) => tasks.addToTonight(id))
  const board = new BoardStore({
    dataDir: app.getPath('userData'),
    emit: () => undefined
  })
  handle('board:state', () => board.list())
  handle('board:archive', (id) => board.archive(id))
  handle('board:unarchive', (id) => board.unarchive(id))
  handle('board:sendBack', (id, note) => board.sendBack(id, note))
  const mcpTools = [
    ...regattaTools({
      workspace: () => {
        const folder = settings.openFolder(defaultRoot)
        return { root: folder, name: basename(folder) || folder }
      },
      gitStatus: () => gitStatus(root()),
      sessions: () => s.list(),
      output: (id) => s.snapshot(id).data,
      crew: () => chat.teammates(),
      search: (query) => runSearch(root(), query, shellEnv),
      heats: () => heats.list()
    }),
    ...scheduleTools(schedules),
    ...taskTools(tasks)
  ]
  const mcp = new McpBridge({
    dataDir: app.getPath('userData'),
    tools: () => mcpTools,
    version: app.getVersion(),
    emit: (state) => send('mcp:changed', state)
  })
  void mcp.init()
  handle('mcp:state', () => mcp.state())
  handle('mcp:setEnabled', (on) => mcp.setEnabled(on))
  handle('mcp:setPort', (port) => mcp.setPort(port))
  handle('mcp:token', () => mcp.token())
  handle('mcp:regenerate', () => mcp.regenerate())
  handle('agentTools:list', () => agentTools.list())
  handle('agentTools:save', (draft) => agentTools.save(draft))
  handle('agentTools:remove', (id) => agentTools.remove(id))
  handle('agentTools:verify', (id) => agentTools.verify(id))
  handle('agentTools:setEnabled', (id, on) => agentTools.setEnabled(id, on))
  handle('budgets:get', () => budgets.prefs())
  handle('budgets:set', (agent, tokens) => budgets.set(agent, tokens))
  handle('budgets:states', () => budgets.states())
  handle('spotfix:list', () => spotfix.list())
  handle('spotfix:start', (req) => spotfix.start(req))
  handle('spotfix:after', (id, png) => spotfix.after(id, png))
  handle('spotfix:refine', (id, note) => spotfix.refine(id, note))
  handle('spotfix:undo', (id) => spotfix.undo(id))
  handle('spotfix:keep', (id) => spotfix.keep(id))
  handle('spotfix:stop', (id) => spotfix.stop(id))
  handle('spotfix:remove', (id) => spotfix.remove(id))
  handle('spotfix:image', (id, which) => spotfix.image(id, which))
  handle('spotfix:runChecks', (id) => spotfix.runChecks(id))
  const servers = new ServerStore({ dataDir: app.getPath('userData'), home: app.getPath('home'), env: () => shellEnv })
  handle('servers:list', () => servers.list())
  handle('servers:configHosts', () => servers.configHosts())
  handle('servers:save', (server) => servers.save(server))
  handle('servers:remove', (id) => servers.remove(id))
  handle('servers:scan', (id) => servers.scan(id))
  handle('servers:trust', (id, fingerprint) => servers.trust(id, fingerprint))
  handle('servers:test', (id) => servers.test(id))
  handle('device:list', () => listDevices())
  handle('device:boot', (udid) => bootDevice(udid))
  handle('device:shutdown', (udid) => shutdownDevice(udid))
  handle('device:screenshot', (udid) => screenshotDevice(udid))
  handle('device:openSimulator', () => openSimulator())
  handle('thread:get', async (sessionId) => {
    const info = s.get(sessionId)
    return info ? readThread(info, app.getPath('home')) : []
  })
  if (isTest) handle('test:hook', (id, event, payload) => s.onHook(id, event, payload))
  listen('session:write', (id, data) => s.write(id, data))
  listen('session:resize', (id, cols, rows) => s.resize(id, cols, rows))

  // 'running' while engines and their process groups are being stopped; every quit request in that time
  // is held, or a second Cmd+Q would end the app before the groups are gone. 'done' lets the last one through.
  app.on('before-quit', (event) => {
    if (shutdown === 'done') return
    event.preventDefault()
    if (shutdown === 'running') return
    shutdown = 'running'
    anywhereRef?.dispose()
    schedules.stop()
    void mcp.stop()
    memory.stop()
    agentTools.dispose()
    // Before the panes are closed, or the list would be saved empty.
    returned.finish()
    s.disposeAll()
    hooks.stop()
    // First the engines stop starting new work (a check begun now would outlive the app). Then their
    // agents and checks, which run in their own process groups, are stopped (SIGTERM, then SIGKILL after
    // 2 seconds), and the app quits once they are gone, or after 6 seconds at most.
    const closing = Promise.allSettled([heats, night, flows, spotfix, chat, video, checkpoints].map((engine) => quitEngine(engine)))
    const settled = Promise.all([closing, stopAllGroups(2000).catch(() => null)])
    const limit = new Promise((done) => setTimeout(done, 6000))
    void Promise.race([settled, limit]).finally(() => {
      shutdown = 'done'
      checkpoints.stop()
      app.quit()
    })
  })

  if (settings.prefs().returnPanes === true) returned.open()
  started()
}).catch(startFailed)

if (!renderJobFile) app.on('window-all-closed', () => app.quit())
