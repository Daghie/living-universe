# Worktrees: sharing, adding and removing them

Some checkouts keep `dev` and `main` in two worktrees of one bare repository, sharing one history,
one set of tags and one hooks directory. `git worktree list` shows what is checked out, and
`git rev-parse --git-common-dir` names the repository they share.

## Adding and removing one: `tools/worktree.js`

```bash
node tools/worktree.js add ../feature-x            # branch off dev, share the data, install
node tools/worktree.js add ../feature-x --branch fix/y --from main
node tools/worktree.js link                        # share static data into a tree that has none
node tools/worktree.js link ../feature-x --from ../main
node tools/worktree.js check [<tree>]              # what a tree has; exit 1 if it has no data
node tools/worktree.js remove ../feature-x --force # unlinks first, then deletes
```

`add` does four things: `git worktree add`, links the static game data out of a tree that has it,
`npm install` in the root and in `server/` — the root one runs `prepare`, which is what installs
the line-ending guard — and prints what to run next. `--no-install` skips the installs and puts
the guard in anyway; `--no-link` leaves the tree without game data, and says what that costs.

By hand it is `git worktree add`, then `node tools/install-hooks.js` (`--check` reports without
changing), then two `npm install`s, then the link below. The tool exists because forgetting any of
them fails quietly.

**Hooks follow `dev`.** `install-hooks` writes `dev`'s `.claude/settings.json` into every other
worktree and marks it `skip-worktree`, so each tree runs the current hooks and no `git add -A` can
commit an old copy back. If a rebase or checkout refuses to overwrite that file, run
`git update-index --no-skip-worktree .claude/settings.json`, finish the operation, then rerun
`node tools/install-hooks.js` to restore the flag. The installer copies `dev`'s *staged* file, so
a hook change reaches other trees only after it is staged in `dev` and the installer rerun. Hooks
load when a session starts, so a session opened before that runs the old ones until it restarts.

**A tree added this way costs about 240 MB.** Everything that makes this repository large is
generated and gitignored — `_local/`, `server/logs/`, the Rust `target/`, the seeder caches. Only
212 MB across 2,237 files is tracked.

## One worktree takes one agent session at a time

Two sessions authoring in one tree interleave their changelog entries and hand each other "the file
had been modified on disk since you last read it" on files neither expected to be moving. A second
concurrent session takes its own worktree and merges back like any other branch. Only one worktree
can *run* the server — ports collide — which is a separate constraint and not the one that bites
first.

**Start a session in the tree it edits.** Serena binds to the directory a session starts in, and
Questline's commit proposal resolves relative paths against the workspace root. A session working
in another tree uses `Read`, `Edit` and `Grep` on absolute paths and gives the commit proposal
absolute paths. Serena edits made there after `activate_project` have twice reported success
while changing nothing in the target tree and landing in the workspace root instead.

**Leave another session's tree to that session.** Before committing or merging uncommitted work in
someone else's worktree, check that it is idle: a commit in the last hour, or files still changing,
means a live session owns it. Leave it and report it.

## Share the static data, or a green fast lane is missing a sixth of itself

**Donor override:** set `EVEJS_REFDATA_DIR` to the absolute path of a read-only reference data directory (it must hold `itemTypes`)
and `add`/`link` use it ahead of every tree scan, so trees never link into the played checkout (LU owner order 33; on the LU machine:
`lu/refdata-261126.2/gameStore-data` on drive1, same copy `relink-refdata.sh` uses). `link --from <tree>` ignores it.

`server/tests/helpers/referenceData.js` junctions the static tables out of `_local/gameStore/data`
into each test's scratch store, because the fast lane's store is empty and anything validating a
fit needs the item registry. `_local/` is generated and not in git, so a fresh worktree has none of
it, and **16 test files then skip rather than fail** — 164 passing cases of doctrine authoring, fit
legality, hull ladders, defensive modules and ambient traffic, gone from a run that still reports
green. A skip names the missing table, which is how to tell this case from the world-lane skips
every fast-lane run has.

The tables are DatabaseCreator output that the server does not write at runtime — the helper's
table lists say so, and adding a name to one is a statement to that effect — so one link into a
tree that has them is enough, and costs nothing. **Keep the real copy in `dev`, and link every
other tree to it.** A donor that is a feature tree dies with that tree.

Regeneration is the exception to "nothing writes": `SetupEveJS.bat` and `StartServer.bat`
regenerate `_local/gameStore/data` when `_local/gameStore/manifest.json` is missing, and in a
linked tree that writes through the link into the donor. Run setup in the donor, or unlink first.

```powershell
New-Item -ItemType Junction -Path <tree>\_local\gameStore\data -Target <donor>\_local\gameStore\data
```

```bash
ln -s <donor>/_local/gameStore/data <tree>/_local/gameStore/data
```

Both lanes then run whole in a tree carrying no game data of its own: the fast lane skips only its
world-lane cases, and `test:world` runs those too.

`worktree.js add` does this without being asked, choosing the first worktree whose data directory
has `itemTypes` in it, and resolving through any link it finds so the new one points at the real
directory rather than at another link. It refuses when the target is a real *populated* directory:
that is a generated world, and replacing one with a link to somebody else's is the only destructive
thing the tool could do. An **empty** directory there is not a world — that is what a tree added
with `--no-link`, or one whose generation was interrupted, leaves behind — so the link replaces it.

**`worktree.js link` is the same thing as a repair.** A tree can end up without data long after it
was added, and until there was a `link` command the only supported cure was deleting the worktree
and adding it again. It defaults to the tree you are standing in, takes `--from <donor tree>` to
name the donor rather than taking the first one with tables, and finishes by printing `check`, so
the exit code is the same question `check` answers:

```bash
node tools/worktree.js link                   # I am the tree with no data; find me a donor
node tools/worktree.js link ../feature-x --from ../main
```

On 2026-09-05 `dev` was in exactly that state — an empty `_local/gameStore/data`, 232 skips and a
guard test failing on 61 tables at once, and a fast lane still calling itself green. One `link` put
the skips back to 121 and the passes up by 160.

**A link is not the same thing as data, and `link` repairs one that reads nothing.** On 2026-09-08
`dev`'s data directory was a junction into a directory that had since been emptied. `check` called
it `linked`, `link` called it done, every other tree in the checkout linked to `dev` — and all
thirteen reported no reference data, because the donor scan follows a link and then finds no
`itemTypes` behind it. A link whose target has no tables is now repointed rather than reported as
already linked; a link that reads tables is left exactly as it is.

**The donor scan looks at the played world's tables too.** `_local/gameStore-played/data` is the same
DatabaseCreator output, and on 2026-09-08 it was the only copy left in the checkout. A tree's own
`_local/gameStore/data` still wins where it has one — that is the directory `SetupEveJS.bat`
regenerates, and a snapshot can lag it. That lag is not theoretical: the 2026-08-21 snapshot predates
`researchFieldAuthority`, so a tree linked to it skips the nine manufacturer R&D cases with a reason
naming the table. Regenerating the static data is the cure; the skip is how you find out you need it.

**Rebuild into `dev` when no tree has tables.** `worktree.js link` then finds no donor. Delete a
dangling `_local/gameStore/data` junction first with `cmd /c rmdir` — `existsSync` reports one as
absent, so the rebuild would write through it and recreate the removed tree's directory — then run
`tools/DatabaseCreator/CreateDatabase.bat /force` (a 511 MB download) or
[rebuild from an existing SDE](RUNNING.md#rebuilding-the-game-database-by-hand). Setup alone does
nothing while `_local/gameStore/manifest.json` exists.

**The PORT suite provisions its own install.** Run
`node tools/xeve-port/verify-isolated.js --working-tree` before a branch merges. It generates
independent game data and a disposable market and builds its own Rust daemon. It never generates
through this worktree's shared data link or copies a played world.
[Isolation, prerequisites and results](ISOLATED-VERIFICATION.md).

## Removing a donor deletes every other tree's data

On 2026-09-24 a cleanup removed 72 worktrees with raw `git worktree remove` and `rm -rf`. One was
`npc-fight-scenarios`, which every other tree's `_local/gameStore/data` junction pointed into, so
the checkout lost its only copy of the tables. Three sessions then lost time to it, one of them
rebuilding from a 511 MB download.

`worktree.js remove` now refuses to delete a donor, before unlinking anything, and names each
dependent link. `check` lists them on `donor` lines, so run it in a tree before removing it. To
clear the way, copy the tables into `dev` and repoint each dependent with
`node tools/worktree.js link <tree> --from <dev>`, which replaces a working link that resolves
elsewhere. `link` does not manage `_local/sde`; repoint an SDE junction by hand. To remove several
trees, run `remove` once per tree, never a raw `git worktree remove` loop.

## Removing a worktree can delete out of a *sibling* worktree's `node_modules`

A worktree that has ever run a test carries links into another tree — `linkReferenceData()` and
`linkWorldData()` make them by design, a build tree may link `node_modules` outright, and a shared
data directory is one more, pointed at the played world's own tables. `git worktree remove --force`
follows them. On 2026-08-28 it took `@protobufjs/*`, `accepts`, `@types/node` and `base64-js` out of
the sibling tree before aborting with `Invalid argument`, and the breakage surfaced an hour later as
22 verify scripts failing `MODULE_NOT_FOUND` — classified ENV, so it read as a bad machine rather
than as damage. **Delete the links first, then the tree.**

`worktree.js remove` is that ordering: it walks the tree without descending through any link,
unlinks every one it finds, and stops rather than deleting if any of them survives. Expect to need
`--force` — a tree anyone has installed in has untracked `node_modules`, and git will not remove it
otherwise. By that point the links are already gone, which is what makes `--force` safe.

By hand, on Windows they are junctions, and only `rmdir` refuses to follow one:

```powershell
Get-ChildItem <tree> -Recurse -Force -Directory |
  Where-Object { $_.Attributes -band [IO.FileAttributes]::ReparsePoint }   # find them
cmd /c rmdir "<tree>\server\node_modules"                                  # never follows a junction
Remove-Item <tree> -Recurse -Force
```

Elsewhere they are symlinks, and `find -type l` finds them; `rm` unlinks rather than descending, so
the ordering matters less, but check before you delete:

```bash
find <tree> -type l                 # find them
rm <tree>/server/node_modules       # unlinks the symlink, not its target
rm -rf <tree>
```

## `npm ls --all` is the integrity check, not a directory count

Counting entries in `node_modules` misses a partial delete of a few scoped packages entirely;
`npm ls --all` names every one. `npm install` restores them against the existing lock without
touching `package-lock.json`.
