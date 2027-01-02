# Architecture

Regatta is an Electron app with three parts that only talk through a typed contract.

```
main process (Node)            preload (bridge)              renderer (React)
  sessions.ts  pty + status  <-- window.regatta.invoke -->  stores, modes, panels, overlays
  hooks.ts     agent events  --> window.regatta.on    -->   terminal/registry.ts (xterm)
  files.ts, search.ts, git.ts, memory.ts, notifier.ts, settings.ts
```

## The contract: `src/shared/ipc.ts`

- `InvokeChannels`: request and response calls (renderer asks, main answers).
- `SendChannels`: fire and forget messages from the renderer (terminal input, resize).
- `EventChannels`: events main pushes to the renderer.
- The channel name lists at the bottom are the runtime allowlist used by the preload bridge.

Every channel the first build wave needs is already declared and already has a handler in
`src/main/index.ts` that calls a module function. Your job is usually to fill in that module
function and the UI that uses it. If you truly need a new channel, add it to `ipc.ts` (types and
the channel list) and register it in `src/main/index.ts`, and say so in your report.

The window opens before main has read the login shell and looked for the agents. Until that is done every
request waits, except `prefs:get`. If a step of the start fails, a dialog says why and the app ends. A second start
with the same app data opens no window of its own: it brings the open one to the front and ends.

Renderer code calls main like this:

```ts
import { bridge } from '../lib/bridge'
const entries = await bridge.invoke('files:list', '')
const off = bridge.on('session:status', ({ id, status }) => { ... })
```

## Sessions and status

- `SessionManager` (`src/main/sessions.ts`) starts each agent in a pty (`@lydell/node-pty`), keeps a
  hidden copy of its screen (`@xterm/headless`) and a `StatusTracker`.
- `StatusTracker` (`src/main/status/tracker.ts`) is pure logic with unit tests. States:
  `starting`, `working`, `waiting` (needs you), `idle` (ready), `quiet` (no signal), `done`, `failed`.
  Silence never counts as finished. The empty input box of an agent Regatta knows counts as ready only after
  eight silent seconds, with no sign of work. OpenCode's `esc interrupt` counts as work. For GitHub Copilot,
  only the working row under the input box counts, not words in the answer or the moving welcome picture.
- Claude Code reports events through hooks injected with `--settings`; Codex through `notify`. `Interrupt` and
  `StopFailure` are only asked for when the installed version has them, since an older one warns about the name.
  GitHub Copilot gets a temporary per-pane plugin through `--plugin-dir`; it only reports the session facts its
  screen cannot show (the chat id and the end of a session), with a one-second timeout, and nothing is written in
  the person's Copilot settings. Its working, waiting and ready states are read from the screen alone. All post to
  the local `HookServer` (`src/main/hooks.ts`). `COPILOT_HOOK_ALLOW_LOCALHOST=1` is limited to that pane process,
  but the person's hooks and repository hooks in that Copilot session can also reach localhost while it is present,
  and child processes inherit the same allowance.
  The Linux check used a local provider, not a signed-in GitHub model, account or usage data, background work,
  agent question forms, MCP sharing or the real CLI on macOS.
  Other agents are read from their screen.

## Renderer layout

```
src/renderer/src/
  App.tsx                 title bar, the five modes, overlays
  app/TitleBar.tsx        logo, mode tabs, right-side controls
  app/shortcuts.ts        app-wide keyboard shortcuts
  modes/code/             Code mode: Toolbar, CodeMode (grid), Pane, FleetSidebar
  panels/                 panels docked beside the grid (Files, Find, Device, Thread, Flows) and Preview
  overlays/               dialogs and slide-overs (Inbox, Broadcast, QuickActions, Settings, LaunchSet)
  components/ui.tsx       Button, IconButton, Kbd, Popover, MenuItem, MenuLabel, MenuDivider, cx
  components/overlay.tsx  Modal, SlideOver, NotBuiltYet
  components/marks.tsx    Logo, AgentBadge, StatusDot, StatusChip
  store/sessions.ts       sessions, agents, workspace, focus (Zustand)
  store/ui.ts             mode, layout, panels, overlay, density (Zustand)
  terminal/registry.ts    one xterm per session, outside React
```

Zustand rule: a selector must return the same value when nothing changed. Never return a new array
or object from a selector (`s.order.map(...)` inside `useSessions(...)` causes an infinite render
loop). Select the raw pieces and compute in the component, or use `useShallow`.

## Tests

- Unit tests: Vitest, files named `*.test.ts` next to the code. Run `npm test`.
- End-to-end: `scripts/e2e/<name>.test.mjs`, each exporting a default async function that uses
  `launch()` from `scripts/e2e/lib.mjs` and returns `t.close()`. The app window renders hidden.
  Run one file: `npm run build && env -u ELECTRON_RUN_AS_NODE node scripts/e2e/run.mjs <name>`.
  Run all: `npm run e2e`.
- CI runs the unit tests in three parts and the end-to-end tests in two weighted parts on macOS; the packaged
  smoke test runs on main and release branches.
- The test agent (`scripts/fake-agent.mjs`, menu label "Test Agent", only present in tests) never
  calls any AI service. Type a task and it works for about 3 seconds; `ask` makes it ask a yes or no
  question; `fail` exits with code 3; `limit` prints a usage limit; `quit` exits with code 0.
- Use `data-testid` attributes for anything a test needs to find.

## Commands

```
npm install          also downloads the Electron binary
npm run dev          run the app with hot reload (quit an installed Regatta first, see CONTRIBUTING.md)
npm run typecheck    TypeScript, no emit
npm test             unit tests
npm run e2e          build, then every end-to-end test
```
