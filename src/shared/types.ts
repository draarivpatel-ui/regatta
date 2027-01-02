// Types shared by the main process, the preload bridge and the renderer.

import type { LayoutId } from './layouts'

export type BuiltInAgentKind =
  | 'claude'
  | 'codex'
  | 'copilot'
  | 'gemini'
  | 'grok'
  | 'cursor'
  | 'aider'
  | 'opencode'
  | 'qwen'
  | 'amp'
  | 'shell'
  | 'fake'

/** A command line agent the person added in Settings. The part after `custom:` is generated and stable. */
export type CustomAgentKind = `custom:${string}`

export type AgentKind = BuiltInAgentKind | CustomAgentKind

/** What Settings keeps for one custom agent. This is data only: reading it never starts the command. */
export interface CustomAgentConfig {
  id: CustomAgentKind
  name: string
  command: string
  args: string[]
}

/** The fields the custom agent form sends. An existing id means edit that row. */
export interface CustomAgentDraft {
  id?: CustomAgentKind
  name: string
  command: string
  args: string[]
}

/** How Regatta learns what an agent is doing. */
export type SignalSource = 'hooks' | 'notify' | 'output'

export interface AgentDefinition {
  kind: AgentKind
  /** Display name, for example "Claude Code". */
  name: string
  /** Short lowercase name shown in pane headers, for example "claude". */
  short: string
  /** Executable to run. Empty for the user's shell. */
  command: string
  args: string[]
  /** Two letter mark drawn in our own badge style. */
  monogram: string
  /** Badge color (hex) in the dark themes. */
  color: string
  /** The same for the light themes, where that one would be too pale to read. */
  lightColor?: string
  /** Best signal this agent offers. "output" means Regatta reads the terminal only. */
  signals: SignalSource
  /** The command from the agent's official page that installs it. Only shown and copied, never run. */
  install?: string
  /** Hidden from menus unless running tests. */
  internal?: boolean
}

export interface DetectedAgent extends AgentDefinition {
  installed: boolean
  path: string | null
  version: string | null
}

export type SessionState =
  | 'starting' // launched, nothing heard yet
  | 'working' // producing output or reported busy
  | 'waiting' // asked the user something (approval, y/n)
  | 'idle' // finished its turn, ready for a prompt
  | 'quiet' // no signal for a while; unknown, never assumed finished
  | 'done' // process exited with code 0
  | 'failed' // process exited with an error

export interface SessionStatus {
  state: SessionState
  /** Epoch ms when this state began. */
  since: number
  /** Human readable reason, for example "Claude hook: Stop". */
  reason: string
  source: 'hook' | 'output' | 'process' | 'input' | 'timer'
}

/** The program in front in a pane's terminal. */
export interface ForegroundProgram {
  name: string
  /** The pane's own shell, so no command runs in front of it. */
  isShell: boolean
  /** Paused with Ctrl+Z behind the shell's prompt. */
  paused?: boolean
}

/** What makes two folder spellings the same physical folder, with the canonical path for display. */
export interface FolderIdentity {
  key: string
  path: string
}

export interface SessionInfo {
  id: string
  agent: AgentKind
  title: string
  cwd: string
  /** The project folder this pane belongs to. In a worktree this differs from cwd. */
  project?: string
  command: string
  args: string[]
  createdAt: number
  pid: number | null
  status: SessionStatus
  exitCode: number | null
  signals: SignalSource
  worktree: string | null
  branch: string | null
  /** Set when the agent hit its usage limit (see docs/design/phase4.md, Relay). */
  limit: LimitInfo | null
  /** The user has written something here that the agent did not get yet, so the pane is not idle for them. */
  draft?: boolean
  /** A prompt has waited a moment by now, because the undo point of its step is still being made. */
  saving?: boolean
  /** A notice shown in the pane, for example a handover brief that could not be delivered and is kept here. */
  notice?: PaneNotice | null
  /** Claude Code's transcript file for this session, from its hook payloads. */
  transcriptPath: string | null
  /** The sign-in this pane runs with (an AccountInfo id); null for agents without accounts. */
  account: string | null
}

/** A notice shown in a pane: the sentence on screen, and optionally a text kept for the user to copy. */
export interface PaneNotice {
  /** The sentence shown in the pane. */
  text: string
  /** Kept with the notice so the user keeps it; a Copy button copies only this, not the sentence. */
  brief?: string
  /** The brief has not reached the pane, so the notice has a button that sends it. */
  send?: boolean
}

/** A sign-in for Claude Code or Codex. The computer's own sign-in has the id "<cli>:system". */
export interface AccountInfo {
  id: string
  cli: 'claude' | 'codex'
  name: string
  /** The folder used as CLAUDE_CONFIG_DIR or CODEX_HOME; null for the computer's own sign-in. */
  dir: string | null
  isDefault: boolean
  /** True when the CLI's files in that folder show a sign-in, false when not, null when unknown. */
  signedIn: boolean | null
  /** The account's email when the CLI recorded one. */
  email: string | null
}

export interface LimitInfo {
  /** The line on screen that reported the limit. */
  text: string
  /** Epoch ms when the limit resets, when the agent said. */
  resetsAt: number | null
  /** Set when the user chose to resume automatically at reset. */
  resumeScheduled: boolean
}

export interface PaneProject {
  id: string
  project: string
  folder: string
  repository: string
}

export interface CreateSessionOptions {
  agent: AgentKind
  cols: number
  rows: number
  /** The folder the pane runs in. With `isolate`, the project folder the worktree is made from. */
  cwd?: string
  /** The pane and repository confirmed when the menu chose its default. */
  fromPane?: PaneProject
  title?: string
  /** Extra arguments appended after the agent's defaults. */
  args?: string[]
  /** Run in a new git worktree of the pane's project, on its own branch. */
  isolate?: boolean
  /** An AccountInfo id; absent means the default sign-in for that CLI. */
  account?: string | null
}

/** Start several agents at once (a "crew"). */
export interface LaunchSetOptions {
  agents: { kind: AgentKind; count: number }[]
  isolate: boolean
  cols: number
  rows: number
}

export interface FileEntry {
  name: string
  /** Path relative to the workspace root, with forward slashes. */
  path: string
  kind: 'file' | 'dir'
  size: number | null
}

export interface FileContent {
  path: string
  /** The project folder it was read from: saving is refused once another project is open. */
  root: string
  content: string
  size: number
  /** True when the file looks binary; content is then empty. */
  binary: boolean
  /** True when the file is over the read limit; content is then empty. */
  tooLarge: boolean
}

export interface SearchQuery {
  text: string
  regex?: boolean
  caseSensitive?: boolean
  /** Maximum matches returned. Default 500. */
  limit?: number
}

export interface SearchMatch {
  path: string
  line: number
  column: number
  text: string
}

export interface SearchResult {
  matches: SearchMatch[]
  truncated: boolean
  engine: 'rg' | 'git-grep' | 'node'
}

export interface GitChange {
  path: string
  /** Two-letter porcelain status, for example " M", "??", "A ". */
  status: string
}

export interface GitStatus {
  branch: string | null
  changes: GitChange[]
}

export interface WorktreeInfo {
  path: string
  /** The project's folder in it: the worktree itself, or the same folder below it when the project is below the top of its repository. */
  cwd: string
  branch: string
}

/** One changed file in the Git panel, from `git status --porcelain=v1 -z`. */
export interface GitFileChange {
  path: string
  /** The old path of a rename or copy. */
  from: string | null
  /** Index letter (X): what is staged. ' ' when nothing is staged, '?' when untracked. */
  staged: string
  /** Work tree letter (Y): what is not staged yet. */
  unstaged: string
}

/** What the Git panel shows for one folder (the project, or the worktree a pane runs in). */
export interface GitOverview {
  cwd: string
  branch: string | null
  detached: boolean
  hasCommits: boolean
  /** "merge", "rebase", "cherry-pick", "revert" or "sequencer" while one is in progress, or "unknown" when the
   *  state could not be read; committing is then off. */
  busy: string | null
  upstream: string | null
  ahead: number
  behind: number
  files: GitFileChange[]
  /**
   * Hooks a commit would run, such as "pre-commit" or "commit-msg (lint)" (the Git panel does not run
   * hooks, so it refuses to commit while any exist). Absent when git could not be asked.
   */
  hooks?: string[]
}

/** The Git overview, or a folder problem the panel can present without parsing an error sentence. */
export type GitOverviewAnswer =
  | { ok: true; overview: GitOverview | null }
  | { ok: false; code: 'folder-missing' | 'path-not-folder'; message: string }

export interface GitDiff {
  path: string
  staged: boolean
  /** Unified diff text. Empty when binary or too large. */
  text: string
  binary: boolean
  tooLarge: boolean
  untracked: boolean
}

export interface GitCommit {
  hash: string
  subject: string
  author: string
  /** Epoch ms. */
  at: number
}

export interface GitWorktree {
  path: string
  branch: string | null
  head: string
  /** The repository's main working folder. */
  main: boolean
  /** Created by Regatta (inside its worktrees folder). */
  regatta: boolean
}

export interface Prefs {
  notifications: boolean
  quietAfterSec: number
  confirmClosePane: boolean
  /** A theme id from src/shared/themes.ts, or "system" to follow macOS light or dark. */
  theme: string
  /** A custom accent color (#rrggbb), or null for the theme's own. */
  accent: string | null
  /** Early features, each off until turned on in Settings > Labs. */
  labs: { video: boolean; board: boolean; anywhere: boolean }
  /** True once the first-run welcome sheet was closed. */
  welcomeSeen: boolean
  /** One shell command per project folder, run in isolated panes before the agent starts. */
  projectSetupCommands?: Record<string, string>
  /** Saves the open panes and shows them again when Regatta opens. Absent means off. */
  returnPanes?: boolean
}

export interface MemorySample {
  id: string
  rssBytes: number
}

/** What can be done with a pane from before a restart. `chat` goes on with its chat, the last three wait for something. */
export type ReturnedKind =
  | 'chat'
  | 'new' // the agent did not tell us which chat it was
  | 'unused' // nothing was ever sent to the agent
  | 'unsure' // the person may have left the chat, so they pick it in Codex
  | 'unnamed' // Codex had not said yet which chat it was, so they pick it too
  | 'open' // another pane has this chat open
  | 'other-project' // the folder is not certainly in the project the chat was saved with
  | 'terminal'
  | 'sign-in' // the sign-in of the chat was removed
  | 'setup' // the folder of an isolated pane was not finished
  | 'no-folder'
  | 'no-project' // the folder is there, but its worktree is no longer connected to its project
  | 'unlooked' // the disk of the folder gave no answer
  | 'no-agent' // removed from Settings
  | 'not-installed'

/** A pane from before a restart that nobody pressed yet. It is no session: nothing runs in it. */
export interface ReturnedPane {
  id: string
  agent: AgentKind
  cwd: string
  /** The project it was saved with, when that is another folder. */
  project?: string
  /** Epoch ms, or null when it is not known. */
  lastUsed: number | null
  kind: ReturnedKind
  /** Why it could not be started. */
  error: string | null
  /** The sign-in saved for it is gone, also when another state decides what the button does. */
  signInMissing?: boolean
}

export interface ReturnedPanes {
  panes: ReturnedPane[]
  /** The ids of all panes in the order of the grid, those that run too. */
  order: string[]
  layout: { id: LayoutId; pinned: boolean } | null
  /** Why panes did not come back. `again`: the person can ask for them once more. `older`: closing the note removes older saves. */
  notice: { text: string; again: boolean; older: boolean } | null
  /** Goes up each time panes are brought back, and the window answers once it has shown them. */
  attempt: number
}

export interface WorkspaceInfo {
  root: string
  name: string
  recent: string[]
}

export interface AppInfo {
  version: string
  platform: NodeJS.Platform
  home: string
  hookPort: number | null
}

/** A server saved in Settings > Servers. */
export interface SshServer {
  id: string
  /** Display name, for example "Build box". */
  name: string
  /** Host name, address, or a Host alias from ~/.ssh/config. */
  host: string
  user: string | null
  port: number | null
  /** The host key fingerprint the user accepted, for example "SHA256:abc...". */
  trusted: string | null
  lastTest: { ok: boolean; at: number; message: string } | null
}

export type NewSshServer = Pick<SshServer, 'name' | 'host' | 'user' | 'port'> & { id?: string }

/** What a server offered when asked for its host keys, compared with what is already known. */
export interface HostKeyScan {
  keys: { type: string; fingerprint: string }[]
  /** Against ~/.ssh/known_hosts: every offered key known, a key differs, or no entry. */
  knownHosts: 'match' | 'mismatch' | 'unknown'
  /** Against the fingerprint saved in Regatta. */
  saved: 'match' | 'mismatch' | 'none'
  /** Why no keys came back, when none did. */
  error: string | null
}

/** A service CLI (GitHub, Stripe, ...) and whether it is signed in. Settings > Services. */
export interface ServiceStatus {
  id: 'gh' | 'glab' | 'stripe' | 'wrangler' | 'supabase' | 'vercel' | 'shopify'
  /** For example "GitHub CLI". */
  name: string
  installed: boolean
  version: string | null
  /** "unknown" when the CLI has no safe way to tell, or the check failed. */
  signedIn: 'yes' | 'no' | 'unknown'
  /** Account name or email when the CLI says it. */
  account: string | null
  /** One short line on how this was decided, for example "gh auth status" or "No status command". */
  detail: string
  checkedAt: number
}

/** Where a size measurement stands. */
export type StorageSizeState = 'measuring' | 'measured' | 'unreadable'

/** One finished size measurement, sent while a scan's remaining folders are still being measured. */
export interface StorageMeasurement {
  /** The scan this measurement belongs to. Events from an older scan never update a newer report. */
  scanId: number
  path: string
  bytes: number | null
  changedAt: number | null
  sizeState: Exclude<StorageSizeState, 'measuring'>
}

/** One kind of data Regatta keeps, for Settings > Storage. */
export interface StorageItem {
  id: 'worktrees' | 'checkpoints' | 'conversations' | 'nights' | 'videos' | 'models' | 'accounts'
  label: string
  path: string
  /** Total size, or null while it is being measured or when it could not be measured. */
  bytes: number | null
  changedAt: number | null
  sizeState: StorageSizeState
}

/** What git can say about the work in a leftover worktree. Ignored files are their own fact, never unsaved work. */
export type LeftoverWorktreeState =
  | 'merged'
  | 'unsaved'
  | 'unpublished'
  | 'unsaved-unpublished'
  | 'ignored'
  | 'unsaved-ignored'
  | 'unpublished-ignored'
  | 'unsaved-unpublished-ignored'
  | 'unknown'

/** A worktree Regatta made that nothing uses anymore. */
export interface LeftoverWorktree {
  /** The private git folder of the listed worktree. Only a matching identity may move. */
  identity?: string
  path: string
  /** The repository it belongs to, when git can tell. */
  repo: string | null
  branch: string | null
  bytes: number | null
  /** Newest change inside it, epoch ms. */
  changedAt: number | null
  sizeState: StorageSizeState
  /** Work state: merged or nothing new, unsaved changes, commits no other ref has, ignored files, a combination, or unknown. */
  state: LeftoverWorktreeState
  /** Up to two ignored untracked files or folders, exactly as git names them relative to the worktree. Empty when there are none or the state is unknown. */
  ignoredFiles: string[]
  /** True when nothing is running inside it and its identity is intact, so it can move to Regatta's trash. */
  removable: boolean
  /** Why it is kept, in a sentence for the user. Null when it is removable. */
  reason: string | null
}

export type TrashSelection = Pick<TrashEntry, 'entryPath' | 'confirmation'>

export type WorktreeSelection = Pick<LeftoverWorktree, 'state' | 'repo' | 'identity' | 'branch'>

/** One retired worktree inside <worktreesDir>/.regatta-trash/<entryId>/<name>. */
export interface TrashEntry {
  /** Which entry and worktree folders were shown, including for trash made by older versions. */
  confirmation?: string
  entryId: string
  entryPath: string
  trashPath: string
  originalPath: string
  root: string
  branch: string | null
  identity: string | null
  /** ISO timestamp from entry.json. */
  movedAt: string
  keepRef: string
  repaired: boolean
  repairError?: string | null
  /** Upper bound from `du -sk`, shown as "up to <size>". */
  bytes: number | null
  /** Program names running inside the entry right now. */
  inUse: string[]
  changedSinceMoved: 'no' | 'yes' | 'unknown'
  emptyError?: string | null
  lastEmptyError?: string | null
}

export interface EmptyTrashEntryReport {
  entryId: string
  entryPath: string
  originalPath: string
  trashPath: string
  branch: string | null
  status: 'deleted' | 'skipped' | 'error'
  reason: string | null
  keepRef?: string
  branchDeleted?: boolean
  branchParked?: string
  /** Commits only the branch held, counted just before it was deleted. */
  branchUniqueCommits?: number
  branchOutcome?: string | null
}

export interface EmptyTrashResult {
  report: StorageReport
  outcomes: EmptyTrashEntryReport[]
}

export interface StorageReport {
  /** Increases for every scan, including the scan returned after moving or emptying. */
  scanId: number
  items: StorageItem[]
  leftovers: LeftoverWorktree[]
  trash: TrashEntry[]
  scannedAt: number
}

export interface LicenseNotice {
  name: string
  version: string
  license: string
}

/** An iOS simulator from `xcrun simctl list devices available -j`. */
export interface SimDevice {
  udid: string
  name: string
  /** For example "iOS 26.0". */
  runtime: string
  state: 'Booted' | 'Shutdown' | 'Booting' | 'ShuttingDown' | string
}

/** One entry of an agent conversation, read from the CLI's own transcript. */
export interface ThreadMessage {
  role: 'user' | 'assistant' | 'tool'
  text: string
  at: number | null
}
