# Regatta: product spec

Regatta is a free, open-source desktop app (macOS first, then Windows and Linux) for people who run
several AI coding agents at once. It runs the agent CLIs the user already has (Claude Code, Codex,
GitHub Copilot, Gemini CLI, Grok, Cursor Agent, OpenCode, Qwen Code, Amp, Aider, or a plain
shell) in real terminals, side by side, and makes three things easy: seeing which agent needs you,
sending work to many agents, and keeping only the work that passes your checks.

Regatta never calls an AI service itself and never adds a markup. The agents use the user's own
accounts and subscriptions.

## Window

- Title bar: logo and name, a workspace sidebar toggle, five mode tabs in the middle (Agents, Code,
  Chat, Flows, Video), and on the right: Skipper, Search (Cmd+K), a menu, the workspace avatar,
  the Inbox bell with a count of agents waiting on you, and the right sidebar toggle.
- Cmd+1 to Cmd+5 switch modes. Every mode stays alive in the background.

## Code mode (phase 1)

- **Toolbar:** pane count and layout menu; Inbox button (amber with a count when something
  waits); a group of panel toggles (Files, Find, Preview, Thread, Flows, Device); Dictate, Broadcast,
  and the accent "New pane" button.
- **Status strip** under the toolbar: counts per state ("1 needs you · 2 working · 1 quiet") and
  total memory used by agents.
- **Grid:** 1 to 16 panes. Layouts: Two + preview, Single, Side by side, Four, Six, Nine, Twelve,
  Sixteen. Until the user picks a layout, the grid grows with the number of panes. Layouts that
  would make panes too small at the current window size are shown dimmed. Text size: Auto,
  Comfortable, Compact, Dense.
- **Pane:** header with agent badge, short name, status chip (state and time in it), a "basic
  signals" note for agents that only offer their screen, the folder name; actions: menu (copy
  everything shown, clear, restart, stop the process, close), maximize, add a pane, close. Body is a
  real terminal. A pane that needs you gets an amber border and glow. A finished pane shows a small
  bar with Restart and Close.
- **Fleet sidebar** (right): every agent grouped by "Waiting on you", "Working", "Quiet",
  "Ready for a prompt", "Finished", with the reason and how long ago; clicking focuses the pane.
  Its other tab is **Preview**: a small browser for the app being built (URL bar, back, forward,
  reload, Desktop / Tablet / Phone sizes).
- **Inbox:** slides in from the right. Every session, most urgent first, with the reason, the
  folder and an Open button that jumps to the pane. "Close finished" removes ended panes.
- **Broadcast:** a dialog with a message box and a checkbox per live session. Agents receive it as a
  prompt, shells as a command. If two or more chosen agents share one folder, a note warns they may
  edit the same files and suggests a crew with worktrees. The send button says how many sessions it
  will reach. Cmd+Enter sends.
- **New pane menu:** a project for the pane (the open project, a recent project or another folder),
  an optional worktree of that project, every installed agent with its version, Terminal, the agents
  not found on this computer (dimmed), "Start a crew…", "Change project folder". A pane names its
  project only when panes from more than one project are open.
- **Start a crew:** pick agents and how many of each, optionally isolate each one in its own git
  worktree and branch so they cannot overwrite each other, then start them all.
- **Files:** a tree of the project with a filter box; opening a file shows it in an editor with
  save (Cmd+S). Hidden heavy folders (.git, node_modules) are skipped.
- **Find:** search the whole project (ripgrep when available), results grouped by file with line
  numbers; clicking opens the file at that line. A search still running stops when Regatta quits.
- **Quick actions (Cmd+K):** one searchable list of every command: switch mode, start any agent,
  pick a layout, open Inbox, Broadcast, Settings, panels, change folder.
- **Panes from before a restart:** off until "Bring my panes back when Regatta opens" is turned on in
  Settings, General. Then the panes that were open come back with their folder, agent, order and
  layout. They have the usual header, one line and one button: "Continue chat" for Claude Code,
  Codex and GitHub Copilot, "Start Gemini CLI" and the like for a new chat with any other agent, "Open a new terminal"
  for a terminal. A pane whose agent was removed from Settings has no button. Nothing starts and
  nothing is sent before the press, and the press sends no prompt. Continuing a chat warns that a
  saved goal or timed task may start again. Codex does not say when a person leaves a chat, so its
  chat is known from the first finished turn until the first key that may lead to another one, such
  as a slash that can begin a command, Arrow Up in an empty input, or a click that Codex gets. From
  then on, until its agent is started again, the pane offers "Choose the chat in Codex", which opens
  Codex's own list of the chats of that folder. For GitHub Copilot, sending the literal `/clear`
  command drops the saved chat id until Copilot names another one. Quitting keeps the id for Continue.
  A chat that is already open stays in that pane. If two panes saved one chat, a later copy
  offers a new chat while an earlier copy that can start is waiting; when the earlier copy cannot
  start, the later one can continue instead. A live pane also keeps every chat it used from being
  continued in another pane, even when the chat to save becomes unsure. A chat in a linked
  worktree continues only while that worktree and the project it was saved with share the same git
  folder. Otherwise the pane starts a new chat and says why. Its branch is asked from git when it
  starts again, and stays unknown when git cannot answer. While the setting is on, a plain left click
  that only gives a Codex pane the keys is not sent to Codex, so it leaves the chat known. A pane that
  was just opened or continued has the keys already, so a click there does go to Codex. When a held
  press becomes a drag, Codex gets all of it and selects text as before. Known limit: `f` in Codex's
  read only view of a chat and `n` after a provider error open another chat, which Regatta notices
  only when a turn there ends. When the folder, the agent
  or the sign-in is gone, or the disk gives no answer, the line says so. The Fleet sidebar shows
  these panes in grey. The saved file holds no text of a chat and no key. After two starts in a row
  where Regatta closed before the panes were in the window, or the window stopped working, it opens
  empty, says why and offers "Try again". The folders of those panes count as in use in Storage
  until the note is closed. A damaged entry in a recovery file does not hide the others there. If a
  file cannot be used, the folder-shaped paths its JSON entries name still count; none can be known
  from one that cannot even be read or parsed. Closing the note keeps
  the newest file with such panes and removes older ones, which its button then says.
- **Settings:** sections General, Appearance, Agents, Skills, Services, MCP, Agent tools, Usage,
  Notifications, Dictation, Servers, Storage, Labs, About.
- **Notifications:** when an agent starts needing you, or finishes, while Regatta is in the
  background, a desktop notification says which one and why; clicking it opens that pane.
- **Shortcuts:** Cmd+K quick actions, Cmd+B broadcast, Cmd+I inbox, Cmd+, settings, Cmd+T new pane
  menu, Cmd+W close the focused pane, Cmd+Enter maximize or restore, Cmd+[ and Cmd+] previous and
  next pane, Cmd+Shift+F find.

## Phase 2: trust the result

- **Heats:** two to four agents take the same task, each in its own worktree. Regatta first runs
  the project's checks on the untouched code (the baseline). Each lane shows agent, phase, time,
  live diff size, tokens where reported, and check results. Gates decide the winner: finished,
  changed something, required checks pass, no regressions against the baseline, and integrity (a
  lane that deletes or weakens tests is disqualified). Lanes within 20% of the fastest are a tie, and you pick. One click merges
  the winner and moves the worktrees to Regatta's trash. One that a program still uses stays, and so does a branch that
  alone holds its last commit.
- **Checkpoints:** when an agent step is recognized Regatta records the project before it. Work
  written after the step has already closed can fall outside every step. Rolling back a step
  restores exactly the files that step was recorded changing, keeps anything the user edited since,
  and never moves HEAD, the index or branches. Redo is available right after. A project is recorded
  when its first agent pane opens, so the first Enter waits only when it comes before that is done,
  and 30 seconds at most. After a second the pane says so.
  What a step changed but could not be recorded (a file over 50 MB, one that cannot be read) is named.
  The last 200 steps of a project stay, also of closed panes and after a restart. Before a roll back Regatta shows which
  files will change, which will be deleted and which stay, with the reason. Steps come off in order: a file that a later step changed stays until that step is rolled back.
- **Skipper:** describe a task; Skipper suggests which agent should lead and which backs it up
  (based on what the task involves and the user's preference for balance, quality or speed), runs
  the checks after each attempt, and hands the work to the backup if the leader gets stuck.
- **Approvals:** agent requests to write files or run commands appear as cards; nothing changes
  until approved.

## Phase 3: more ways to work

- **Agents mode:** long-lived crew members with a name, instructions, skills and memory. Chat with
  them; their write requests come as approval cards.
- **Chat mode:** conversations through Claude Code or Codex in headless mode, with account, model,
  reasoning and mode pickers.
- **Flows mode:** a brief, ready-made recipes, a trigger, and a left-to-right pipeline of up to 16
  steps (agent steps, check steps, approval steps) with an inspector; runs are saved.

## Phase 4: cost and limits

- **Budgets and usage:** per-agent usage from each CLI's own reports, daily budgets that refuse a
  new run at the limit and stop a run when usage reported during it passes the limit. An agent that
  reports only when it finishes can finish over the limit; the next start is refused. A loop guard
  stops a run repeating the same failing step.
- **Relay:** when an agent hits its usage limit, offer to wait for the reset or continue now in
  another agent with a written brief of the work so far.
- **Accounts:** several sign-ins per CLI (work, personal), a default, and a choice per pane.
- **Night watch:** queue tasks for the night; each runs in its own worktree, counts as ready only if
  checks pass, is never pushed, and comes with a morning report.

## Phase 5

Dictation (speak into a pane or composer, never auto-sent), Video (an agent builds a launch video in
code), an MCP server so other tools can drive Regatta, remote SSH, themes, then a full polish pass.
