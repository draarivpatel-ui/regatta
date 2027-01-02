# Design: Checkpoints (roll back one agent step)

Regatta tries to record each agent turn. Rollback compares the files on disk with the end of the step
and keeps later edits. Redo puts back the step's version of the files that were rolled back. Neither
operation moves the project's HEAD or writes to its index or branches.

## Storage

A private shadow repository per workspace at `~/.regatta/checkpoints/<sha1(workspace path) first 12>/`, or in `checkpoints/` of
the app data folder when `REGATTA_USER_DATA` names one.
The path is the one the folder has on disk (`realpathSync.native`), so a project opened with other capitals has the same
store. Up to 0.1.6 it got one for each spelling. Those stay where they are, and their steps can still be rolled back.
Snapshot writes use `GIT_DIR=<shadow>/git`, `GIT_WORK_TREE=<session cwd>` and
`GIT_INDEX_FILE=<shadow>/index`. Some reads use the project's own repository. Its `.gitignore`
rules still apply. Regatta stages the files, writes the tree, creates a parentless commit with
`git commit-tree` and pins it with `git update-ref`.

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

**A big first snapshot.** One git needs 10 to 40 seconds to store 80,000 files. It reads and packs one after the other, looks
through its folder of packs for each and compares each with all it has packed before. So from 1,000 new or changed files or
32 MB on, `storeAhead` does most of the work before the `git add`, in several gits side by side. Half the cores work on it, 2 to
4 gits for all folders together; what a prompt waits for goes first, and when no prompt waits these gits have a lower priority than
other programs. For a folder that has no index yet:

1. **Read every file once.** On a Mac this is most of the time that is left, since files that are not in memory come from the
   disk again at every pass. `git update-index` gets the files in parts of at most 2,000 files or 16 MB, each with an index of
   its own. For a file that the project's own repository has in a pack it only works out the id. Others it also stores, each
   part in a pack.
2. **Copy** what that repository has, at the same time. Regatta reads the names and ids from the project's index.
   `git pack-objects` writes the objects to a file, compressed as they are, and `git index-pack` takes that in and works out
   every id from the content again: a damaged object of the project never gets in under a wrong name. The folder objects of the
   last commit come along. Each of these gits runs with the store as its repository and has the project's object folder only as
   a second place to look in. So nothing in the project is written, and its settings, hooks and filters are not used. A
   partial clone is left out: its index names content that is not there, and git would fetch it. So is a sparse index, which git
   would complete first and then mark packs of the project as used. The copy is complete, so the project may tidy up or be
   deleted later.
3. **Store what is missing.** The id of a file says whether its content came with the copy. It did not when the file was edited,
   or when git keeps it in another form (other line ends, large file storage). These files are stored from the disk.
4. **The index** is made from those of the parts, entry by entry as git wrote them. An entry of another kind than expected is not
   used. It gets a time just before the start, and what was touched since is marked, so git reads each of those files again, also
   one that looks the same. After the `git add` they are marked once more, for the next snapshot.

A big change later (another branch, for example) is stored in parts too, without the copy.

The `git add -A` after that is the same as always and decides alone what is in the snapshot: it compares every file with the
index, as at each later step. So when something fails before it, only time is lost, and it stores everything itself. A git
before 2.37 would make a pack for every file in the parts, so there one git does it all.

Why every file is read, although the project's index says which ones have not changed: that index holds what git made of them. With
a filter, or a small file in large file storage, that can be something else of the same size, and a roll back would restore it.

**A `git add` that fails or is stopped** leaves its unfinished pack (`objects/pack/tmp_*`), as big as what it had written.
Regatta removes it at once. One that a crash left goes before a later snapshot, once it is a minute old, no program has it
open, no index lock is there and no other Regatta is storing in that folder. The gits of a big first snapshot take no index lock,
so each Regatta keeps a file `storing.<process id>-*.tmp` there meanwhile.

**A file cut short during a snapshot.** When another program cuts a file of more than 32 KB short while git has it mapped
into memory, git can die. With `core.bigFileThreshold=0`, as at every big snapshot, git reads
it piece by piece instead, and only that snapshot can fail.

**Two copies of Regatta.** One app data folder belongs to one open copy: a second start brings the window that is open to the
front and ends. A copy with app data of its own (`REGATTA_USER_DATA`) runs beside it and has its own checkpoints. But the
agents of both see the same project folder. If they work in it at the same time, a step of one copy can take in what the
agent of the other did, and its roll back undoes that too. So give them different folders or lanes.

Where the lock cannot be made (a full disk, a read-only app data folder), Regatta opens without it and cannot tell whether
another copy is open. An older version does not know the rule at all. Both can still write the same store, so no file of the
store that a call needs for itself has a fixed name: the copy of the index, the ignore rules of one
snapshot and the files of a roll back are called `<what>.<pid>-<random>.tmp`, and a snapshot removes those whose process no
longer runs. Files that two copies read (`info/attributes`, `info/exclude`, the history) are replaced as a whole and only when
they change. `git gc` keeps what is younger than an hour, since a snapshot has no ref until it is finished.

**Snapshots of one store take turns.** Regatta keeps an exclusive lock on the file `snapshot` from before it reads the index
until it has saved the tree and read the names of ignored files. On macOS it opens the file with `O_EXLOCK` and
`O_NONBLOCK`. On Linux the system's `flock` command takes the lock on the open file. A second snapshot waits up to
30 seconds, and the end of a turn does not try again after that. The file stays where it is, so both copies lock the same
file. A disk without file locks is used without this one.

Each git inherits a copy of the open descriptor. If Regatta dies first, even a paused git keeps the lock, including the
moment between closing `index.lock` and renaming it. Once all the owners die, the system releases the lock.

**An `index.lock` that was left behind.** The first byte of the file `snapshot` is 1 while a snapshot runs and 0 after it. If the
next one finds the 1, the snapshot before was cut off and the leftover is its own, so it goes at once. So does the lock of a
git that Regatta had to end by force. Any other lock has to be a minute old, since a git can close its lock and still need it
(`git commit` waiting in its editor). That is also the rule when the mark could not be written, on a disk without file locks,
and after a crash of a version that does not write it. A lock that a program has open always stays, and so does one that
changes meanwhile or that `lsof` cannot check. `config.lock` and `HEAD.lock` of a store go by the same rules.

**A tree that lost its files.** git takes a missing index for an empty one and writes an empty tree without an error, and
rolling back to that would delete the project. So every tree is counted (from the header of the index it was written from,
read before and after; the empty tree counts as none) and compared with what the folder holds at the least: the files git
listed as new or changed, or those in the index that it found unchanged. Less than half of that is an error, and the turn is
not protected. A roll back that would leave less than a tenth of the files in the folder asks a second time, whatever the
record says.

**What git cannot record.** An unreadable file or a repository without a commit in a subfolder
can make `git add -A` fail. Regatta tries to exclude these and files over 50 MB before staging.
Names with newlines cannot go in the temporary ignore file and bypass the size and access checks.
Rollback leaves excluded files alone.
An ignored file can still be recorded when the shadow repository already tracks it, for example when the
ignore rule was added after an earlier snapshot, or when only the project's `.git/info/exclude` ignores it
(that file is not read). Rolling back a step can restore such a recorded version even though git ignores the
file now.

**What a step says about them.** `skipped` names what was left out, `changed` marks what the step made, changed or
removed, and `skippedChanged` counts those, also past the hundred names that are kept. Changed means that device, inode,
mode, size or time of the last change differ between the two snapshots; for a repository inside the folder the same over its
files. The panel names only those: a large video that is there at every turn says nothing. A turn that changed nothing else
is recorded as not protected, since otherwise it would leave no step at all. If git says it could not open a folder at
either end of the step, its contents stay out of the file list. A change in access is reported under the folder's name.
By default Regatta skips dependency and build folders (`node_modules`, `dist`, `build`, `.next`, `target`) at any depth.

**Source in a folder named like output.** When the project's git tracks a file in such a folder (`src/build/`, the `dist/`
of a GitHub Action), it holds source and is recorded like any other, new files in it too. When the project also ignores the
folder in a `.gitignore`, the files that git tracks are recorded, and others in it are not. `node_modules` stays out,
tracked or not. Regatta asks for this at each snapshot, with a `git ls-files` that only reads the index of the project.
Rules in the project's `.git/info/exclude` are not read, so what only they ignore there is recorded.

**A git repository inside the folder.** Git records which commit it is at and none of its files. So a submodule, a clone or
a linked worktree is in `skipped` as `inner/ (a git repository of its own)`, and marked when the step changed a file in it
or its commit. Regatta lists its files with `git ls-files` and looks at their size and time; it never writes to its index,
refs or stash, and never opens a file. A repository inside that one counts as part of it. Files that the inner repository
ignores are not looked at. A prompt waits for this, so those with a commit get 2 seconds together, counted from when
Regatta begins with them, those without one 2 of their own, and those that the folder ignores 2 more. In 2 seconds a Mac
gets through about 150,000 files, fewer when it is busy. One that there was no time for is `unseen`: the step says that
Regatta had no time to look for changes in it, and only a new commit there still counts, and in one that the folder
ignores not even that. One that took more than half of the time and was not through is not tried again for 10 minutes.
A turn that only changed files there, without a commit, leaves no step. One that git cannot read, such as a worktree
whose repository is gone, counts as changed only when the entry of its folder did: a new file at its top does that, an edit
does not. If the folder ignores the whole inner repository, it counts when it was there as the step began. One further down
in an ignored folder, in `node_modules` or in a build folder is not looked for, and neither is an ignored one that was made
during the step. A roll back leaves all of it as it is, and the panel says so on the step, in the question before the roll
back and on the result. When another agent worked in such a repository at the same time but its own files stayed inside it,
the roll back can still happen. A build there may have written outside it. The question names the inner folder and asks
the person to check the file list before rolling back. When files went back, the result says Redo brings them back.
This warning is not shown on a refusal or on Redo.

**A few ignored files people write by hand.** Most ignored files that change during a turn are logs, caches and build
output, so Regatta looks only at a short list of names. The base name has to begin with `.env`, except exactly
`.env.example`, `.env.sample` and `.env.template`, or be `.dev.vars` or `.dev.vars.<environment>` except an example, sample
or template. `*.local.json` is not in the list: programs write some files of that shape, for example Claude Code writes
`.claude/settings.local.json` when the user allows it a command for good. The list is a heuristic. A tool that rewrites
`.env` counts as a change, and Cloudflare's build can copy `.dev.vars` into output, so a copy in a visible folder can count
too.

For these names, and only when the checkpoint actually leaves the file out, Regatta compares device, inode, mode, size and
the time of the last change. More than 200 matches count as a generated fixture or output tree, and the look says nothing.
It never opens the file. A symbolic link counts its own metadata, and also the metadata of what it leads to outside the
project; a target inside the project counts for itself. The start of a step uses the list of ignored names that rollback
already needs, and only the metadata look is extra. The end
reads the list again as an extra. The extra work has 200 ms at most in one snapshot, whether that is the end listing and
metadata together or only the start metadata. It is not done at all for a safety copy before a roll back or redo, and a
failure or timeout in it never fails a snapshot, a roll back or a redo. When the look does not finish, the step says nothing
about ignored files rather than something wrong. Metadata that cannot be read is unknown, never treated as proof that the
file is missing or changed.

A turn in which only such files changed is recorded as not protected so the loss is visible. These informational records
have their own limit of 5 and count neither toward the 200 steps nor toward the 20 failed and unprotected records. The
notice still has narrow coverage: names outside the list, wholly ignored folders, repositories inside the folder, files the
shadow repository already tracks (including because a rule was added later), and files ignored only through `.git/info/exclude`
are not covered. A change that leaves the compared metadata the same is invisible too. Nothing here means that an ignored file
is never recorded in those cases, and an old record can still be restored when the shadow repository tracked the file or
the rule is only in `.git/info/exclude`.

**Before the first step.** When a pane with an agent opens in a folder that has no record yet, `prepare` stores its files
in the background, one folder at a time. It makes no step and no ref: the first step still takes its own snapshot of what
is there when the user presses Enter, and only has to store what changed since. Closing the last pane of the folder or
quitting stops it. What it has stored by then stays, and the first step goes on from there. Until the first step the store holds `unused.txt`; when no pane was opened there for a week and no step
came, the store is removed the next time a pane opens anywhere.

**Quitting during a turn.** Closing the panes ends their turns. The closing snapshots share the six
seconds allowed for quitting. An unfinished save can leave an opening note for the next start.

**A crash during a turn.** After a protected opening snapshot succeeds, Regatta tries to write
`open-<id>.json` in the store. A crash before that write can leave no record. The note includes
the process number and, when available, its start time. On first reading the store Regatta leaves
another live owner's note alone. If it cannot verify the start time, it treats a live number as
the same owner. It leaves unreadable or invalid notes for a later start.

When the owner appears to have exited and the history lacks the step, Regatta lists the turn as
failed. It offers no rollback because a snapshot taken now could include the user's work. If the
history cannot be saved, the note stays. Regatta retries a failed recovery save the next time it
loads the list. A normal end with no changes or a confirmed non-answer needs no history entry
and removes the note.

**A snapshot that takes too long.** After a second the pane says what the prompt waits for, also when Claude Code has the prompt
already and waits for the answer to its hook. It is only a line. Keys go on as always: they reach the agent in order after the
prompt, Escape too, and Ctrl-C drops what waits. A Cancel there could not keep every text: what waits can be a paste or a
hand-over of several lines, and typing that into the agent would send a part of it. The first prompt waits 30 seconds at most,
then the agent starts without a checkpoint, and so do the next prompts in that folder, at once, until the snapshot is through.
When git reaches its time limit (120 seconds, not counting the time in line behind the gits of other folders), the next prompt
tries again if the folder was recorded in time before: then the computer was
probably busy. The second time in a row, or in a folder that was never recorded, the panel says that Regatta could not
record it in time, prompts no longer wait, and one more try runs in the background at a prompt 10 minutes or more later.
Git is asked to stop (SIGTERM) so it can remove its own `index.lock`. If it still runs 5 seconds later, Regatta sends SIGKILL.

## Steps

A step normally covers one turn of one session. A missing end hook can leave several prompts
in one step, including edits made between them.

- For Claude Code, `UserPromptSubmit` opens or labels the step and `Stop` ends it. Regatta also
  asks for `Interrupt` from version 2.1.335 and `StopFailure` from 2.1.78. It requests neither
  when it cannot read the version. Without the matching hook, Escape or a server error can leave
  the step open until a later end hook or the pane closes.
  A helper's `agent_id` or a different known prompt ID keeps either event from ending the current
  turn. If the late event belongs to an earlier prompt in this open step, the pane keeps working
  and Regatta refuses rollback of that step. If either prompt ID is missing, as with older
  versions, Regatta accepts the end only while the step has one prompt. With several it cannot tell the
  turns apart, so the pane keeps working and the step cannot be rolled back.
  A late event that arrives only after the shared step has closed changes nothing, so such a step can
  still be rolled back with an edit made between its prompts.
  Before hooks start, answering the folder trust question can open a step. When `SessionStart`
  is the first hook it closes that step so edits before the first prompt stay out of it.
- Claude Code can end its turn while helper agents go on in the background, and it lists them in
  `Stop`. The step then stays open and the pane stays at work until a `Stop` without them, or until
  the next prompt of the person, `/compact` or Escape in the middle of an answer. Once it has answered, Escape
  does not stop the helpers and Claude Code reports nothing, so the step stays open. Such a step can hold several turns, and like in
  any open step a roll back also takes what the person changes in that time. What a helper writes after
  the step has closed is in the next step or in none. A command in the background keeps no step open: it may never end.
- Other agents: start when the user presses Enter in the pane or answers a question, end when the status leaves `working`.
  Codex reports the end of a turn, but not after Escape. The turns of its own helpers (one thinks of a title for the task) are
  left out, and what it still paints right after the end opens no new step.
- A key without Enter can be the whole answer to a question of the agent ("1", "y", Escape, Shift+Tab, a click in OpenCode). While
  the pane is waiting it starts a step like Enter and waits for the snapshot in the same way: Regatta passes it on once, also when the
  snapshot fails or takes too long, and the step is then not protected. Keys that only move about (arrows, Backspace) and what the
  terminal reports by itself go through at once.
  If the question is still there after the pane was silent for as long as makes it quiet, the key is taken for no answer, and
  the step closes. The next key that can be one gets a new step.
- Such a step is a guess until the question is gone, so it does not make the step of another agent in the folder a shared one
  before that, and is not made one itself. Nothing is rolled back there meanwhile. When the question goes, both are shared, also
  when the other step is over and saved by then. If Regatta ends before it is known, a step that was saved by then counts as
  shared after the restart. When the question stays, there are two cases:
  - All of the screen is as it was before the key, but for the pointer, and the question is a dialog that is known row by row
    (`dialogs.ts`). These go when they have their answer, so the key was none, and the step leaves nothing behind.
  - Otherwise the agent may be at work behind a question that stays on the screen. If any file changed since the key, whoever
    did that, it counts as a step and both are shared: rather one roll back too few than work lost. If none did, it leaves nothing.
    Text typed into the field of a dialog is such a case, and so is a second dialog that follows the first.
- Every Enter that starts or joins a step waits until the opening snapshot of its step is there, however it arrives: a key, a paste, a broadcast, a
  hand-over. What comes after it waits behind it, in order. An agent that writes at once would otherwise change files that are
  in no step.
- What a program prints right after a key can be its echo, or work: a `y` may have been a yes. Nothing outside the program tells
  the two apart, so for the steps it is work. Soon after a prompt, or in a quiet pane, it opens a step, which also makes the
  step of another agent in the folder a shared one. Only what the user sees differs: the pane says "quiet" and not "working"
  while it only answers keys, and the step is called "Between two prompts" until an Enter gives it a name.
- So the snapshot is mostly there when Enter comes. In a pane at its prompt, more than 30 s after the last one, it starts at
  the Enter.
- On start: `start = snapshot("step start")`. On end: `end = snapshot("step end")`, then
  `files = git diff --numstat start end` (renames count as delete plus add). Unchanged turns normally leave no step. A turn that
  changed only excluded files can leave an unprotected record.
- `Step { id, sessionId, agent, label, startedAt, endedAt, start, end, files: { path, added, removed }[] }`,
  kept in memory and in `<shadow>/steps.json` (last 200 per workspace).

## Roll back

Rollback requires the original real path and a saved `rootId` with the device number and inode.
After a device number changes, the folder must still have its original inode and the creation time
recorded in `rootMade`. Without that time, the original device number is required. A copy that
preserves both the inode and creation time at the same path can pass this check.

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

Names that differ only in Unicode form stay byte exact in the store. Before roll back or redo unlinks one, Regatta asks
the disk whether another spelling in the target snapshot is the same entry (`dev` and `ino`). Only then the target bytes are
written instead of unlinking the last copy; on a disk that keeps both spellings, each path is handled on its own. A kept
spelling protects that shared entry, and the spelling of the directory entry is not rewritten.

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
- A later unrecorded turn has no files to compare. A preview that would change files warns about
  it (`unrecorded`). The result includes the warning if files were applied. For several such turns
  the warning names the newest and counts the others.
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
The list combines saved history, recovered opening notes and finished steps not saved yet. Unsaved steps say so. A lane or another folder
has its own list. But a step of a folder inside or around this one is listed here as well, with that folder, when it changed the
same files, or when it is a later one that could not be recorded: a roll back never names a step that is not in the list.

A step that changed files it did not record says which in one line: "Not recorded: a.mov (larger than 50 MB) and 2 more.
A roll back leaves them as they are.", in quiet text when it is only about the size limit and in the waiting colour
otherwise. The Spot fix card says the same about Undo. "Roll back" opens a confirmation with the preview: what goes
back, what will be deleted and what stays, with the reason and the later step it belongs to. When it would delete nearly every file, the panel says how many and has a "Delete 120 files" button
for it. The result card shows "Rewound 3 of 4 files +21 -25", each file with a "rewound" or "kept: you edited it since"
badge, a note that HEAD, the index and branches were not touched, and a Redo button.
