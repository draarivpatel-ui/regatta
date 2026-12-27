# Design: Checkpoints (roll back one agent step)

Every agent step leaves a checkpoint. Rolling a step back restores exactly the files that step
changed, keeps anything the user edited since, and never touches the project's own HEAD, index or
branches. Redo puts the step's version back.

## Storage

A private shadow repository per workspace at `~/.regatta/checkpoints/<sha1(workspace path) first 12>/`, or in `checkpoints/` of
the app data folder when `REGATTA_USER_DATA` names one.
The path is the one the folder has on disk (`realpathSync.native`), so a project opened with other capitals has the same
store. Up to 0.1.5 it got one for each spelling. Those stay where they are, and their steps can still be rolled back.
All commands run with `GIT_DIR=<shadow>/git`, `GIT_WORK_TREE=<session cwd>` and
`GIT_INDEX_FILE=<shadow>/index`, so the project's `.git` is never read or written. The project's
`.gitignore` rules still apply. `snapshot(label)` is `git add -A` then
`git commit --allow-empty --no-verify -m <label>` and returns the commit sha.

**The lists** (`steps.json`) are what a roll back needs after a restart, so a save never replaces one this run has not read.
Regatta remembers which version of each it read or wrote last. When another one is there, it reads that first and adds its
steps: the disk was connected later or came back, the storage leads somewhere else now, or another Regatta wrote it. Every
save begins with what is in the list then, and takes a step out only when this run dropped exactly that one (the limit, an old
failed record, a turn that changed nothing). This does not depend on where Regatta thinks a step belongs: a store can be known
by its link while its disk is away and by its real folder later. A record that Regatta cannot read stays in the list too.

A list that cannot be read at the moment stays as it is. When a save fails for that or another reason, such as a full disk, the
steps that are not in the list say so in the panel until a later save takes them in. A roll back whose result could not be saved
blocks the other steps of the folder until it is. Regatta tries that again first, and asks for a restart only when nothing
unsaved would be lost with it.

A damaged list is moved aside and its backup is used. When the storage was there and is gone, or a link leads to a disk that is not
connected, Regatta makes no new one in its place. The turn is shown as not protected, with that reason.

**Many files at once.** From 100 new or changed files on, `git add` runs with `core.bigFileThreshold=0`, so git writes
their content into one pack and flushes it to the disk once. Without that it writes and flushes one file per object, about
6 ms each on a Mac: 20 seconds for the first snapshot of 3,000 files, and a project of 20,000 files never got one.
`pack.compression=1` is the level git uses for single objects; the usual 6 for packs takes three times as long for large
files. A small step stays as it was, so there is no pack per step.

The folder objects of such a snapshot (`git write-tree`) are written with `core.fsyncMethod=writeout-only` on macOS. That
is safe because git ends the commit object that follows with `F_FULLFSYNC`, which empties the whole cache of the drive and
not only that file; git's own `batch` mode rests on the same step. The index keeps its own full flush: that `write-tree`
works on a copy of it.

**A `git add` that fails or is stopped** leaves its unfinished pack (`objects/pack/tmp_*`), as big as what it had written.
Regatta removes it at once. One that a crash left goes before a later snapshot, once it is a minute old, no program has it
open and no index lock is there.

**Two copies of Regatta.** One app data folder belongs to one open copy: a second start brings the window that is open to the
front and ends. A copy with app data of its own (`REGATTA_USER_DATA`) runs beside it and has its own checkpoints. But the
agents of both see the same project folder. If they work in it at the same time, a step of one copy can take in what the
agent of the other did, and its roll back undoes that too. So give them different folders or lanes.

Where the lock cannot be made (a full disk, a read-only app data folder), Regatta opens without it and cannot tell whether
another copy is open. An older version does not know the rule at all. Both can still write the same store, so no file of the
store that a call needs for itself has a fixed name: the copy of the index, the ignore rules of one
snapshot and the files of a roll back are called `<what>.<pid>-<random>.tmp`, and a snapshot removes those whose process no
longer runs. Files that two copies read (`info/attributes`, `info/exclude`, the history) are replaced as a whole and only when
they change. `git gc` keeps what is younger than an hour, since a snapshot has no ref until it is finished. The index has
git's own lock: when two copies add at the same moment, one of the turns is recorded as not protected.

**A tree that lost its files.** git takes a missing index for an empty one and writes an empty tree without an error, and
rolling back to that would delete the project. So every tree is counted (from the header of the index it was written from,
read before and after; the empty tree counts as none) and compared with what the folder holds at the least: the files git
listed as new or changed, or those in the index that it found unchanged. Less than half of that is an error, and the turn is
not protected. A roll back that would leave less than a tenth of the files in the folder asks a second time, whatever the
record says.

**What git cannot record.** One file that cannot be read, or a git repository without a commit in a subfolder, makes
`git add -A` give up on everything. Both are left out of the snapshot like files over the size limit (50 MB). Ignored files
and these are never deleted or replaced by a roll back; the other files of the step are rolled back as usual.

**What a step says about them.** `skipped` names what was left out, `changed` marks what the step made, changed or
removed, and `skippedChanged` counts those, also past the hundred names that are kept. Changed means that device, inode,
mode, size or time of the last change differ between the two snapshots; for a repository without a commit the same over its
files. The panel names only those: a large video that is there at every turn says nothing. A turn that changed nothing else
is recorded as not protected, since otherwise it would leave no step at all. If git says it could not open a folder at
either end of the step, its contents stay out of the file list. A change in access is reported under the folder's name.
Changes inside a nested repository that has a commit go unnoticed (git records the commit only). Top-level dependency
and build folders (`node_modules`, `dist`, ...) are never recorded and never marked as changed.

**Before the first step.** When a pane with an agent opens in a folder that has no record yet, `prepare` stores its files
in the background, one folder at a time. It makes no step and no ref: the first step still takes its own snapshot of what
is there when the user presses Enter, and only has to store what changed since. Closing the last pane of the folder or
quitting stops it. Until the first step the store holds `unused.txt`; when no pane was opened there for a week and no step
came, the store is removed the next time a pane opens anywhere.

**Quitting in the middle of a turn.** The panes close, so their turns end there. Quitting waits for their closing snapshots,
as part of the 6 seconds it gives everything at most. Cut short, the turn would be a failed checkpoint after the restart.

**A snapshot that takes too long.** The first prompt waits 30 seconds at most, then the agent starts without a
checkpoint, and so do the next prompts in that folder, at once, until the snapshot is through. When git reaches its time
limit (120 seconds), the next prompt tries again if the folder was recorded in time before: then the computer was
probably busy. The second time in a row, or in a folder that was never recorded, the panel says that Regatta could not
record it in time, prompts no longer wait, and one more try runs in the background at a prompt 10 minutes or more later.
Git is asked to stop (SIGTERM) and killed 5 seconds later, so it removes its own `index.lock`. A lock that is a minute
old and that no program has open is removed before the next snapshot. If `lsof` cannot say, it stays.

## Steps

A step is one turn of one session.

- Agents with hooks (Claude Code): start on `UserPromptSubmit` (the payload's prompt becomes the step
  label), end on `Stop`.
- Other agents: start when the user presses Enter in the pane, end when the status leaves `working`.
- Every Enter waits until the opening snapshot of its step is there, however it arrives: a key, a paste, a broadcast, a
  hand-over. What comes after it waits behind it, in order. An agent that writes at once would otherwise change files that are
  in no step.
- What a program prints right after a key is its echo and not work, so the pane does not say "working" while the user writes.
  Soon after a prompt, or in a quiet pane, that echo opens the step ahead: then the snapshot is mostly there when Enter comes.
  The step gets its name with the Enter. Without one it closes again after the time a pane takes to become quiet.
- Two steps are **shared** when both agents may have changed files at the same time, in one folder or in one inside the other.
  Nobody can tell then whose change is whose, so neither can be rolled back. In doubt they are shared: a wrong roll back is
  worse than none.
  - A prompt that is still being written is no work. When the agent surely waits for it, the snapshot is made ahead
    (`stepAhead`), but that step shares nothing, stands in the way of no roll back, and leaves no record if the prompt is not
    sent. The Enter makes it a step (`stepStart`). If another agent finished a turn since that snapshot, or something was
    rolled back, Enter waits for a new one. Otherwise the changes of the other would end up in this step.
  - "Surely waits" (`StatusTracker.resting`) means the bare prompt of the agent, or a silent pane with the cursor in a line that
    begins like a prompt and no sign of work on the screen. A pane that is only silent may run a long command without a word.
    There the step opened while typing is a full one, as if the agent worked.
  - A turn that changed nothing took no part. That is certain only when the agent surely waited before it, got the prompt after
    the snapshot, surely waits again, and nothing at all changed in the folder from the one snapshot to the other. If the
    other agent changed a file meanwhile, it cannot be told whose it was, and both stay shared. The same when the two worked
    in different folders, since each step sees only its own.
- On start: `start = snapshot("step start")`. On end: `end = snapshot("step end")`, then
  `files = git diff --numstat start end` (renames count as delete plus add). Steps with no files are
  dropped.
- `Step { id, sessionId, agent, label, startedAt, endedAt, start, end, files: { path, added, removed }[] }`,
  kept in memory and in `<shadow>/steps.json` (last 200 per workspace).

## Roll back

For each file in the step:

| Current content | Action |
|---|---|
| equals the content at `end` (or both absent) | write the content at `start` (delete if it did not exist): "rewound" |
| differs from `end` | leave it: "kept: you edited it since" |
| there, but left out of a snapshot of this step | leave it: "kept: not touched: checkpoints left it out (larger than 50 MB)" |

A file that was on disk when the step began but not in `start` (ignored, so not recorded) is never
deleted: at the start the step lists those names (`git ls-files -o -i --exclude-standard --directory`,
a wholly ignored folder as one `dir/` entry, nothing read) and keeps, as `existedPaths`, the step's
files among them.

When a file or link takes the place of a folder, or the other way round, the name and everything recorded under it is one
group. Roll back removes a blocking file or link before restoring the children. In the other direction it removes only
empty folders, after checking and removing each recorded file. Redo and Spot fix Undo use the same checks.

- What had to go and is gone already is no conflict: the group is restored. What the user has put back by hand counts as
  kept, not as rewound. A folder counts as put back when the recorded files in it are the same by content. If some are
  missing, they are added, but only when nothing else is in the folder. Any other folder at that name, also an empty one,
  is in the way. This is asked as long as Regatta has not put the folder back itself. Once it has, Retry looks at each file
  alone and adds the missing ones, also when the user has put another folder there meanwhile.
- An edit, a link or an extra file, even an ignored one, keeps the whole group and only that. The other files of the step
  roll back. The result names the path in the way, `heldBack` is set, and the step stays `partial`: when the user has
  moved it away, Retry finishes the group. The same goes for a folder of the user where a deleted file belongs.
- A nested git repository in the folder is not in a checkpoint. It is named as kept, and nothing waits for it. Only a
  folder that has to go is kept as long as the repository is in it.

Retry of a roll back, and each further Spot fix Undo, looks at each file the first try rewound and compares it with what
the roll backs left there: the `start` of this step, or that of an older step which was rolled back after it.

- The same, or as the `start` of this step has it: it counts as rewound. A file that an older step took further back is not
  touched again.
- The version of this step is back: it is rewound again.
- Anything else: the file is kept and named as changed after the roll back. It holds nothing up, since its part was done,
  and it stays in `rewoundPaths`, so that Redo still has it when the change is taken back. Only something else at the name
  of a folder whose files are not all back yet still counts as in the way.

A restore writes a copy beside the file (`.regatta-<12 hex>.tmp`) and then puts it in place. After a crash the next start
removes such copies from the folders of the unfinished operation, before anything takes them for a file of the user.

**Steps come off a file in order.** Any step that is kept can be rolled back, also one of last week with others after it. For
each file, Regatta looks which steps changed it later. If what is on disk is what such a step left, and that step is not
rolled back, the file stays and the result names the step. The other files go back.

- This holds as well when the later step left the same content as this one: a file that a second agent wrote again is the
  work of that agent, although it looks like the version of the first.
- A later change that the user took back by hand is not on disk any more, so it holds nothing up. What the user changed is
  kept as before, and called that.
- "Later" is the order in which the steps were recorded, not the clock, which can be changed. Each step gets a number when it
  is saved (`order`), and a roll back notes the next one (`rolledBackOrder`). Within one store that decides.
- Steps of other stores of the folder count, and those of folders inside and around it. Two stores have no common order that is
  certain, for example with a second Regatta. There a step came before only when both the number and the clock say so.
- When it cannot be told, the other step counts as later. A file that is kept without need is still there. One that is
  overwritten is not.
- What the other steps left is asked from git as one list of names per store, by blob id, without reading a file. If a store
  cannot answer, the files its later steps changed stay.
- A later turn that could not be recorded has no files to compare. It holds nothing up, since then nothing could be rolled back
  any more, but the preview and the result name it (`unrecorded`), and it is in the list of the project.
- The step remembers which files it waits for (`laterPaths`). When the later step is rolled back, Retry gives back the rest.
  Until then the step names the newest one that holds them. When that one is rolled back, it only offers Retry.
- A later step that cannot be rolled back itself, such as one of two agents that worked at once, never comes off. The file stays
  for good, also when others changed it after that. The step says so and offers no Retry for it. The same goes for a later
  step that is not kept any more. A redo does not wait for such a step either.
- Redo goes the other way. If an older step that changed the same file is rolled back too, the redo is refused and names it:
  that one first. What a step made that began after the roll back stays. The step remains rolled back for the files a redo
  left to a later step, so Retry can finish it once that one is rolled back.

Why not refuse a step in the middle altogether: often the later steps have nothing to do with it, and the user would have to
undo a good day of work to get rid of one bad step. Why not write over the later version after a question: Redo of the older
step could not bring the later one back, only the hidden safety copy has it.

**The preview** is the roll back itself, stopped before the safety copy, with the same lookups and
checks. It reads the saved copies too, so a damaged one is found here. It changes no file of the project and no step. The roll back gets the list of files the user agreed to. If another one would change by then, all of
it is refused. A file that was edited in between stays, and the result says so.

`order`, `rolledBackAt`, `rolledBackOrder`, `unsure` and `laterPaths` are new in `steps.json`. Versions up to 0.1.7 do not know
them, and drop them when they save the list. Such a list was sorted by the time the steps ended, so their place in it gives
the order (`order` of 0 and less). A step whose times overlap those of another one there is `unsure`: it counts as later than
any other step. Not so two `shared` steps of different panes: they overlap because two agents worked at once, which says
nothing against the clock. If the end of one of them is before its own start, both stay `unsure`. `order` of 0 and less alone
never makes a step an earlier one, the times have to agree: it could be damage. A number that is not whole or far too large
counts as missing. When the time of a roll back is missing, a redo counts every step as later that is not surely older than
the step itself: of the same store, before it in the list, and over before it began.

Before writing, take `pre = snapshot("before roll back")` so nothing is ever lost. After writing,
read every rewound file back and compare bytes; any mismatch is reported. The result lists each file
with its action and line counts. **Redo** applies the same rule in reverse (content at `start` goes
back to `end`) for the files that were rewound.

## IPC

`checkpoints:list (sessionId) -> Step[]`, `checkpoints:project (cwd) -> Step[]`, `checkpoints:preview (stepId) -> RollbackResult`,
`checkpoints:rollback (stepId, deleteAll, agreed) -> RollbackResult`,
`checkpoints:redo (stepId) -> RollbackResult`, event `checkpoints:changed { sessionId }`.

## UI

Pane menu item "Checkpoints…" opens a slide-over for that pane: steps newest first (label, time, files and +/- totals).
"Whole project" shows every step that is kept for the folder of the pane: of the other panes, of closed ones and from before a
restart, in one list, since the order matters for a roll back. Each says which agent it was, and its files open on request. A
pane without steps of its own opens on that list. Quick actions (Cmd+K) has it too, for the project folder, without a pane.
Only what is in `steps.json` is read for it. A step that could not be saved is in it too, and says so. A lane or another folder
has its own list. But a step of a folder inside or around this one is listed here as well, with that folder, when it changed the
same files, or when it is a later one that could not be recorded: a roll back never names a step that is not in the list.

A step that changed files it did not record says which in one line: "Not recorded: a.mov (larger than 50 MB) and 2 more.
A roll back leaves them as they are.", in quiet text when it is only about the size limit and in the waiting colour
otherwise. The Spot fix card says the same about Undo. "Roll back" opens a confirmation with the preview: what goes
back, what will be deleted and what stays, with the reason and the later step it belongs to. When it would delete nearly every file, the panel says how many and has a "Delete 120 files" button
for it. The result card shows "Rewound 3 of 4 files +21 -25", each file with a "rewound" or "kept: you edited it since"
badge, a note that HEAD, the index and branches were not touched, and a Redo button.
