# Regatta

Regatta is a macOS desktop app I built with Electron, React, TypeScript, and `node-pty` to run multiple terminal sessions and git worktrees side by side without losing track of which pane needs input or accidentally clobbering uncommitted git work.

![Regatta running three terminal panes with live status and Fleet sidebar](docs/screenshot-panes.png)

## Download and Try It

* **Download macOS Release (v0.1.19 DMG & ZIP):** [https://github.com/draarivpatel-ui/regatta/releases/tag/v0.1.19](https://github.com/draarivpatel-ui/regatta/releases/tag/v0.1.19)
* **Video Walkthrough:** [https://aariv.xyz/regatta/docs/demo-720p.mp4](https://aariv.xyz/regatta/docs/demo-720p.mp4)

### Opening the Downloaded App on macOS

Because I built and packaged this as a student without a paid $99/year Apple Developer ID account, the `.dmg` and `.zip` builds in the GitHub Release are ad-hoc signed (`codesign -s -`). The first time you open `Regatta.app` after downloading it, macOS Gatekeeper will block it because of the download quarantine flag.

To open it:
1. Drag `Regatta.app` to `/Applications`.
2. Run this in Terminal to clear the quarantine attribute:
   ```sh
   xattr -cr /Applications/Regatta.app
   ```
   (Or try to open `Regatta.app` once, then go to **System Settings > Privacy & Security** and click **Open Anyway**.)

| Platform | Architecture | Status |
| :--- | :--- | :--- |
| macOS 13+ | Apple Silicon (`arm64`) | Supported and tested (`.dmg` and `.zip` on Releases page) |
| macOS 13+ | Intel (`x64`) | No download and not tested; you can try running it from source (`npm run dev`) |
| Windows / Linux | `x64` / `arm64` | Not supported yet (worktree safety checks use macOS `lsof` and APFS clonefile) |

## Why I Built This

Whenever I had three or four terminal tabs open on different git branches or worktrees, I kept running into two problems:
1. I couldn't tell at a glance which terminal was still compiling/running tests versus waiting at a prompt for a `y/n` confirmation.
2. Cleaning up temporary `git worktree` folders when switching branches is surprisingly easy to mess up. If you delete a worktree directory before checking whether it has unmerged commits or staged files, or while a background process is still writing to it, you can lose work.

So I built Regatta around two main ideas: a live multi-pane terminal grid that tracks process state per pane, and a worktree runner ("Heats") that isolates parallel runs in separate git worktrees and moves finished worktrees to a recoverable trash folder instead of deleting them.

![Regatta Heats view after running two isolated git worktree lanes and running checks](docs/screenshot-heats.png)

## What Is Inside

* **Pane agents** include Claude Code, Codex, GitHub Copilot, Gemini CLI, Grok, Cursor Agent, OpenCode, Qwen Code, Amp, Aider and a plain shell.
* **GitHub Copilot** runs in an interactive pane. Install it with `npm install -g @github/copilot` on Node.js 22 or later. It needs Copilot CLI 1.0.49 or newer. Open a pane and type `/login` for a Copilot account, or configure your own model provider. Regatta does not run Copilot in Tasks, Heats or Flows or track its accounts and usage. Regatta has not been tried with a signed-in Copilot account.
* **Multi-pane terminal grid (`1` to `16` panes):** Real PTY terminals (`@lydell/node-pty` + `@xterm/xterm`) with a layout picker, a Fleet sidebar that groups panes by what they need (`Waiting on you`, `Working`, `Quiet`, `Ready for a prompt`, `Finished`), and a cross-project Inbox.
* **Worktree Heats and Checkpoints:** Spin up 2 to 4 isolated git worktrees to test different approaches on the same task, run your project's test/lint commands against each lane, and merge the winning lane. If your branch has advanced, Regatta builds the merge in a temporary worktree first. It stops if it sees the branch or commit change while the merge waits. Regatta can miss a branch switch before Git first reads the branch or during the final check before writing. Checkpoints roll back the recorded file changes of a single agent step, also one from a closed pane or from before a restart: files you or a later step changed since are kept. Work an agent writes after its step has already closed can fall outside every step. Work inside another git repository in the folder (a submodule, a clone) is not recorded, and the step says so (when there is no time to look for changes in one, the step says that instead, and a turn that only changed files there, without a commit, leaves no step). When another agent worked in such a repository at the same time, check the file list before you roll back. A build there may have written outside it. The question names the folder and the result reminds you that Redo brings the files back. A step tells you when a `.env` or `.dev.vars` file left out by the project's `.gitignore` changed, except inside a wholly ignored folder; Regatta never opens that file. Files saved before the rule was added, or ignored only in `.git/info/exclude`, can still be saved and rolled back.
* **Non-destructive Worktree Trash (`.regatta-trash`):** Instead of running `rm -rf` on finished worktrees, Regatta saves unmerged commits under `refs/regatta/discarded/*`, checks `lsof` so it never moves or empties a directory with an open process, and keeps trashed worktrees in `Settings > Storage` until you explicitly empty them. Storage lists unused worktrees with their size, age and work state in plain words, and can select lanes with no work that is only here whose files did not change for a number of days you choose; nothing moves by itself. An ignored `node_modules` folder is no unsaved work, unless a Git clone or tracked files are in it; Regatta also looks through nested `node_modules` to a bounded depth, and a scan it cannot finish leaves the lane unknown. A clone deeper inside a package folder is outside that scan. Other files git ignores are named in the row and keep the lane out of that selection. A lane with a checked-out submodule, or one that could not be read in time, is unknown and is kept. Emptying deletes each folder. The branch of a heat, flow or night run goes with it when it still points at the commit Regatta recorded, nobody uses it (no checkout, unfinished rebase or bisect) and it has neither an upstream nor a copy of the same name on a remote. A push under another name, or from a shallow or single branch clone, may leave no such trace. Its commits stay under `refs/regatta/discarded/*`. A branch you added commits to stays, and the result says why.
* **Built-in Git, Files, Find, and Preview panels:** Inspect diffs, search files, and preview a local dev server beside your terminal panes. The Git panel runs git with hooks pointed at the null device (`-c core.hooksPath=...`) and every remote protocol switched off (`GIT_ALLOW_PROTOCOL`), so background status checks never trigger unexpected hooks or contact remotes, and Git LFS cannot fill a hooks folder Regatta uses.
* **Daily budgets:** Heats, flows and night watch will not start an agent that has reached its daily token budget. A live usage report over the limit stops the run, but an agent that reports only at the end can go over. Agents you start in a pane yourself are not stopped.

![Regatta layout menu and pane controls](docs/screenshot-layout.png)

## Building and Running from Source

You need macOS on Apple Silicon (Intel is untested), Node.js 22 (22.22.2 or newer) or 24.15 or newer, and `git`.

```sh
git clone https://github.com/draarivpatel-ui/regatta.git
cd regatta
npm ci
npm run dev
```

Quit an installed Regatta first: both use the same app data, so only one of them can be open. [CONTRIBUTING.md](CONTRIBUTING.md) says how to have both open.

Other scripts in `package.json`:

```sh
npm test        # run unit tests with Vitest
npm run check   # run TypeScript typecheck + unit tests
npm run e2e     # build and run the Playwright Electron end-to-end test suite
npm run dist    # package dist/Regatta-0.1.19-arm64.dmg and .zip via electron-builder
```

## Repository Layout

* `src/main/` - Electron main process: PTY manager, git worktree engine (`heats/`), checkpoint journal, storage & trash safety checks, local MCP server, and IPC handlers.
* `src/preload/` - Context-isolated preload bridge exposing typed IPC methods to the renderer.
* `src/renderer/` - React 19 + Tailwind CSS + Zustand UI (pane grid, Fleet sidebar, Heats view, Git diff viewer, Settings).
* `src/shared/` - Shared TypeScript types and theme contrast calculations.
* `scripts/e2e/` - Playwright end-to-end tests that launch the built Electron app in an isolated temp home folder.
* `docs/` - Design notes on the repository safety rules (`docs/design/safety.md`) and packaging (`docs/PACKAGING.md`).

## License

MIT License. See [LICENSE](LICENSE).
