# Updating a full LU install, and undoing it

`tools/lu-update/update.js` (CLI `tools/lu-update.js`) updates a full Living Universe
install to a newer LU release, backs everything up first, puts everything back when a step fails,
and can undo the update later. It is package P5 of the b23 update framework
([spec](specs/b23-update-backup-restore-SPEC.md), sections 4.1, 4.5, 4.6, 5 and 6). Backups
themselves are [LU-UPDATE-BACKUPS.md](LU-UPDATE-BACKUPS.md) (P2/P3), the stamp and world-data level
[LU-UPDATE-STAMP.md](LU-UPDATE-STAMP.md) (P4), the safety checks [LU-UPDATE-TOOL.md](LU-UPDATE-TOOL.md) (P1).

> Short route for testers and researchers (one command path, backups, rollback, times): [LU-UPDATE-HOWTO.md](LU-UPDATE-HOWTO.md).

## Commands

Stop the game server and the market server first. No EVE client needs to be closed, but nobody
can play while the servers are down.

```bash
# From the NEW release (an install made before this tool has no copy of it):
node <new release>/tools/lu-update.js update --install <your install> --dry-run
node <new release>/tools/lu-update.js update --install <your install>
# Afterwards, from the install:
node tools/lu-update.js status
node tools/lu-update.js build-market       # verified native build if market sources changed; Rust required
node tools/lu-update.js confirm-update     # verify the first start and release the backup
node tools/lu-update.js undo-update        # go back: program, data and node_modules
node tools/lu-update.js recover            # finish a run cut off by a power cut or kill
node tools/lu-update.js moon-pack          # make the moon composition pack if the install has none
```

`--yes` skips the question for scripts. `update <release folder>` run from the install works too.
The release is an unpacked folder holding the whole tree (EveJS plus LU) and `config/lu-version.json`.

Native Setup uses the same run lock as LU's update, backup and restore commands for this
installation's Game database. If Setup reports an interrupted LU update or restore, run the recovery
command it prints before retrying Setup.

## What an update keeps and what it replaces

- **Saved data stays with the install.** World, characters, market (orders, stock, prices, wallets),
  images, chat, certificates and logs stay at their existing paths. If the destination uses the
  shared Game schema, LU verifies the conversion against the paired backup before publishing the
  converted database. The original Game and Market stay in the rollback backup. A converter
  that would discard saved assets or wallet history refuses the transition.
- **Program files** are replaced the stock updater's way: what the new release ships replaces the
  old file; what `.evejs-installed-files.json` says the last update installed and the new release
  dropped is removed; anything else (your own tools, notes) is left alone. Without that list (the
  first update), a file in a folder the release fills counts as the release's.
- **Settings** (spec 4.5): `config/{server,gameplay,world,mining,npc,economy}.json`,
  `config/xeve.json`, `config/pos-legacy-production.json`, `evejs.config*.json` (except the play
  profile), `.env`, `.env.local` and `EvEJSConfig.bat` keep your copy.
  `evejs.config.x-eve.json` and `externalservices/market-server/config/market-server.local.toml`
  are carried over: your file stays, with the release's new settings added.
  - A setting the release's file does not list is still yours and is kept, a retired one (ignored by
    the server, listed in `server/src/config/manager.js`) included. It is dropped, and named in the
    plan, only when the new version neither knows nor retired it, because the server refuses to start
    on such a profile key. If that list cannot be read, nothing is dropped.
  - When there is nothing to add or drop, `evejs.config.x-eve.json` is left byte for byte.
  - The market file keeps keys and sections only you have. If a value spans several lines, your
    whole file is kept as it is and the release's new keys are not added.
  - The plan you answer y/n to names every key: your values that differ from the release's, your
    own keys kept, new keys added and keys dropped. The same lines go into `update.log`.
  - A settings file stays when a release stops shipping it. Settings files are never written into
    `.evejs-installed-files.json`, so a later stock EveJS update does not move them out either.
  - `undo-update` puts each settings file back byte for byte.
  - `evejs.config.x-eve.local.json` is never changed. The plan names any setting in it that the new
    version does not know, so you can remove it after the update.
- **A package built from the repository** (a `git archive` of an LU commit) is filtered the way the
  LU installer filters it: `tools/overlay/overlay.config.json`'s `exclude` list and the root
  `package.json` are never added, replaced or removed on older install types. First-time installs
  made with `lu-update.js install` own their root package files, so updates keep the root manifest
  and lockfile together. The repository's developer hook is omitted from the installed root manifest.
- **Dependencies:** only when a `package.json`/`package-lock.json` changed. The old `node_modules`
  (root and `server/`) move into the backup folder, then `npm ci` runs; a failed `npm ci` is a
  failure, and the old folders move back.
- **Versions:** the LU stamp `config/lu-version.json` is written last, from the release's stamp.
  It is never listed in `.evejs-installed-files.json`, so a stock EveJS update leaves it alone.
  An older EveJS release, an older LU release or a world newer than the release is refused. A
  release for a newer EveJS does **not** update an older EveJS install in place (rule of 5 Dec 2026):
  it is installed into a new named folder, `EveJS <EveJS version> with LU <LU release>`.
- **Which folder `update` targets:** only the last-updated LU folder (found by its
  `config/lu-version.json` stamp, its `_local/lu-install` record or its `_local/living-universe-direct-deploy/install.json` receipt, whatever its name) or a new named
  folder, and only when its `config/version.json` holds the EveJS version the release expects. Give it
  with `--install`; with none, the tool's own tree is used when it qualifies. There is no default and no
  fixed folder name. A missing folder, a different EveJS version, or a folder that is neither of the two,
  is refused with exit code 2, a message that says what to name, and
  "Nothing was changed."
- **Never run the LU update tool from the 261126.2 play folder.** Its older updater still allows a
  forward-EveJS update in place. Use the tools of the folder of the release you update to.
- **Launcher receipts:** on a direct-deploy install, `_local/living-universe-direct-deploy/`
  `install.json` and `managed-install.json` are rewritten the way the LU installer writes them, so
  the Linux launcher's "every managed file matches its receipt" check passes. The old pair is kept
  as `*.previous`.
  - Every record keeps the kind the installer gave it.
  - Settings files, and anything already recorded as `seeded-operator-config`, are checked only for
    presence, never by hash, so editing them afterwards does not stop the launcher.
  - New program files are added as `managed`. A new `config/*.json` or settings file is not added,
    the same as the installer's own upgrade, so `config/version.json` stays out if it was out. The integrated-LU record is not rewritten (its format is the installer's).

Exit codes of `update`, `undo-update` and `confirm-update` are the tool's:
- 0: done.
- 1: the run failed (also when it put everything back) or stopped and needs `recover`.
- 2: refused before changing anything.

On a failure the screen shows the message. The technical details go to `update.log` in the
backup folder.

## Order of an update

1. Pre-check, changing nothing: install shape (Git checkouts are refused: backup and restore only),
   servers stopped, `EVEJS_DATA_ROOT`/`EVEJS_GAMESTORE_DATA_DIR` not set, stamps and versions,
   the actual saved contracts and supported migration path, read-only integrity/outbox checks,
   writer-fencing capability and disk space on both drives.
2. The plan is shown; the tool asks "Continue? (y/n)".
3. A pinned `pre-update` backup of all data (P2), verified. Its `program/` folder and
   `program.json` hold every non-database file the update will overwrite or delete, including
   the old stamp, the installed-files list and the launcher receipts.
   All inventoried SQLite writers are fenced continuously. World and market steps are rehearsed
   from this same verified checkpoint before any played store or program file is changed.
4. A state file appears (`_backup/lu-data/.lu-update-state.json`). It stays until the run finishes
   or `recover` ends it.
5. The server-start guard goes in first: `tools/lu-update/`, `tools/lu-update.js`,
   `server/src/gameStore/storeRoot.js`, `server/src/_secondary/luUpdateGuard.js`, then
   `server/index.js`, which switches the guard on. The tool then starts the install's own guard in
   a separate process and requires it to refuse. If it does not, the update fails and everything is
   put back.
6. Only then: the other new files, settings rules, removed files, the new installed-files list.
7. `node_modules` set aside and `npm ci`, when dependencies changed.
8. World steps (`tools/lu-update/migrations/`, P4) and market steps
   (`tools/lu-update/market-steps/NNNN-name.js`: `{ description, check?(db), apply(db) }`, each
   run once in a transaction and recorded in the market's `_lu_market_steps`). Content hashes
   prevent changing an applied step. Whole-state preservation is proved before each commit.
   Pending destructive first-boot sovereignty resets refuse when existing history would be lost.
9. Stamp, migration evidence, stable world identity and a first-start challenge; every written
   file is re-hashed, world/market pass `quick_check`, actual target contracts and complete
   before/after persistence checks pass.
10. Committed: the state file goes; pruning runs by the keep rule (the pinned backup is never
    pruned; each removal is printed with its size).
    [The keep rule](LU-UPDATE-BACKUPS.md#pruning).
11. The moon composition pack (#514), only when the install has none
    (`_local/gameStore/moon-compositions.json`; without it moon probes, refineries and the Metenox
    see no moon ores). The update runs EveJS's own generator the way stock Setup does:
    `tools/moon-data/generate-moon-composition-pack.js --if-missing --out <pack>` with
    `EVEJS_GAMESTORE_DATA_DIR` on the install's `_local/gameStore/data` (the plan notice says about
    100 MB and a few minutes). It runs after the commit and writes only the new pack, so a failure is a warning
    that names `node tools/lu-update.js moon-pack`, never a rollback. An existing pack is never
    replaced: its seed (`EVEJS_MOON_WORLD_SEED`, else the generator's default) is the world's for
    good. Without static game data the plan says so and nothing is made. `moon-pack` does the same
    on an install by hand.

Any failure in 4-9 puts every file back: program files from `program/`, files the update created
deleted, `node_modules` moved back, world and market copied back from the backup when a step
touched them. The guard files are put back last, after the data, and so is every `undo-update`. The message says that nothing was changed. If putting back fails too, the tool
stops with the backup untouched and says to run `recover`; the server will not start meanwhile.
`update.log` in the backup folder has the details.

### A run cut off before the guard is in

This matters most on a first update of an install made before b23, which has no guard of its own.

- **Before `server/index.js` is swapped**, only the new tool and guard files have been written, and
  no old file has changed. The old server starts on its own old files, as before the update. The
  leftover state file only makes backups, restores and updates refuse until `recover` is run.
- **From the moment `server/index.js` is swapped**, the guard refuses to start the server.
- **Every message names a recover command that works at that moment:**
  - `node tools/lu-update.js recover` in the install, once the install has the complete tool.
  - Otherwise `node "<release folder>/tools/lu-update.js" recover --install "<install>"`.
  - While the update is still writing files, the release-folder form comes first, because the
    install's own tool may then be part old, part new.
- The Linux launcher is not changed. On a half-updated install it may refuse with its own version
  message, which does not mention `recover`.
- `StartServer.bat` runs two one-time data-folder moves of the old release before the server
  starts. They do not depend on the update.

## Dry run, plan hash and the fast class

`update --dry-run` changes nothing in the install folder, not one file or timestamp. Opening a database
would already rewrite its `-wal`/`-shm` side files, so it reads private copies (database and `-wal`) in
a `.lu-dry-run-*` folder beside the install (the system temp folder if that cannot be written) and removes
them, also after an error or Ctrl-C. A folder a killed dry run left behind is removed at the next `update`
of that install (only one that carries the dry run's own mark and whose process is gone; any other is only
named). Free space is measured before anything is copied: without reflinks the copies need about the size of
the databases (a trial of a save conversion about four times the world and three times the market). Too
little room is not a refusal: the plan is still printed and what needs a database reads "not checked in a
dry run", including the plan hash. If a server port answers, the dry run refuses before it copies. It only looks at
the run lock. It refuses while another run holds it, while an earlier run is unfinished
(`RUN_UNFINISHED`) or still waits for `confirm-update` (`PREVIOUS_UPDATE_PENDING`), runs the read-only
checks and prints the plan:

- `Update LU <from> -> LU <to> (bundle <n>), EveJS <from> -> <to>.`
- new, changed, unchanged and removed file counts, your settings kept and settings carried over
- the world steps and market steps, or none
- any `BLOCKER:` and `Note:` lines, the backup size and free space
- `Update class: fast (...)` or `Update class: full, because <reasons> (about 30 min)`
- `Plan hash <sha256>`

A dry run is a rehearsal, not a promise. Its first pass only probes queued writes; the full
whole-store continuity audit runs at write time, so a real update can still refuse. A blocker ends the
run with `MIGRATION_BLOCKED` and its text. If world or market steps are pending they are rehearsed on a
private copy of the stores; a failure there is `MIGRATION_DRY_RUN_FAILED` (a full disk is not: the trial
then reads "not checked"). A database that cannot be copied refuses `DRY_RUN_COPY_FAILED`, one that changes
while it is copied `DRY_RUN_STORE_CHANGED`. Not checked in a dry run: the backup itself and the damage
check of the stores, which after you confirm is the full audit for a full update and only a quick check
for a fast one.

- `--expect-plan <hash>` (the 64 characters the dry run printed) runs only that exact plan: file list,
  file contents and release stamp. It does not pin the update class; add `--require-fast` for that. Any difference is `PLAN_CHANGED`, also if the release changes after
  you confirmed. `--expect-plan` belongs to `update` only.
- `--require-fast` refuses with `FAST_REQUIRED` (exit 2, even with `--dry-run`) when the update is not the fast
  class.
- Without a terminal the tool prints `No terminal to ask; run again with --yes to go ahead.` and
  does nothing.

**The fast class** is chosen by the tool from the plan. It applies when no world step, market step,
save conversion, writer-baseline adoption or blocker is pending, the world exists with its identity row
and the same data level and saved-world contract as the release, the EveJS version is unchanged, the
install has its moon pack, and any changed server packages or market sources come with a matching
prebuilt set in the release. A fast update never writes the world or the market. It takes one byte
snapshot of every data file, applies the files guard-first, checks every changed `.js` file compiles and
that the world and market are byte-identical to the snapshot, and records the world file's fingerprint.
A store with a leftover rollback `-journal` refuses the whole update (`STORE_NOT_CLEAN`): start LU once
and stop it normally, then run the update again. A store another process keeps locked stops it with
`LOCKED`; nothing is changed. If the install or release changes after you confirm, it stops with
`FAST_CLASS_CHANGED`.

## First start after an update

- A full-class update leaves the server-start guard in place until the run is finished; a start during
  an unfinished run is refused with a message that names the `recover` command.
- After a fast-class update the guard compares the world file with the fingerprint the update
  recorded. A different world is refused with `WORLD_CHANGED_SINCE_UPDATE` and the start changes
  nothing; run `status`, or `undo-update --backup <name>` and restore the world you want.
- After a fast-class update a watcher follows the first start. It rolls the update back by itself
  (`undo-update --auto-red`) when the boot logs an error before ready, the server exits non-zero before
  ready, readiness is refused, the market exits non-zero, or no ready receipt appears within the longer
  of 15 minutes and three times the last measured ready time. It confirms by itself
  (`confirm-update --auto`) when the server is ready and either still runs 10 minutes later or stops
  cleanly after ready, and the market answers its diagnostics call. A user stop, a clean exit before
  ready or an unknown exit is never rolled back automatically. `status` shows which of these happened.
- `confirm-update` also refuses when a configured second backup folder has no verified copy
  (`SECOND_COPY_MISSING`) or when the market program is not built for the new sources
  (`MARKET_BUILD_NOT_VERIFIED`). Nothing to confirm gives `NOTHING_TO_CONFIRM`.
- `undo-update --backup <name>` works only while that backup is still the newest rollback point
  (`UNDO_WINDOW_CLOSED` otherwise).

## Settings that ship off in the 1.0 public build

Two settings ship OFF: `luCommandWindowEnabled` (hides LU Command: Neocom button, star-map keys and the
"Open LU Command" button in LU Corp) and `luCorpOpsEnabled` (hides the Operations tab in LU Corp and
makes the server refuse to create, schedule, call, reinforce, join or move an op; a running op still
finishes and pays out; a scheduled op that has not been called goes back to draft).

- An existing world keeps the value stored in its `config/xeve.json`. An install that already holds
  `luCommandWindowEnabled: true` keeps LU Command on.
- The update does not add `luCorpOpsEnabled` to an existing `config/xeve.json`, so after the update
  Operations are off. A start with the switch off turns every scheduled op that comes due into a draft.
  To keep Operations on, run this helper after the update and before the first server start:

```bash
python3 -I tools/lu-update/set-corp-ops-on.py <install folder> --add-missing
```

  It adds `"luCorpOpsEnabled": true` to the `luCorpUi` section and changes nothing else. It backs the
  file up first (`<file>.pre-corp-ops-<timestamp>`) and reads the result back. `--dry-run` writes
  nothing. It refuses (exit 2, file untouched) when another `evejs.config.x-eve*.json` pins the key to a
  value other than true or when the file layout is unexpected. Without `--add-missing` a missing key is
  refused; use that form only after the first start. The update tool does not run this helper.

## Refusals worth knowing

`RUN_AS_ROOT` (run the tool as the user who owns the install), `TARGET_MISSING` and `TARGET_VERSION`
(the named folder does not exist or has no readable EveJS version), `SERVER_PORT_OPEN` and
`MARKET_PORT_OPEN` (stop the servers), `LEASE_ACTIVE` (the world is still marked in use; wait the
time the message names), `LU_CONTINUITY_OUTBOX_NOT_EMPTY` (start LU once and stop it normally so
queued writes drain), `BACKUP_UNVERIFIED` (check the disk, run again), `UPDATE_FAILED` (everything was
put back; send `update.log` from the backup folder) and `UPDATE_ROLLBACK_FAILED` (do not start the
server; run `recover`). An error whose code starts with `LU_` shows under its own code only before the
first write; after that it is reported as `UPDATE_FAILED` and rolled back.

The `Next:` line of a `HOT_NOT_ELIGIBLE` refusal (from `hot-apply`) names `update <release folder> --install <install>`.
`update` has no `--package` flag; any option a command does not know is refused with the list it accepts (UPD-03).

## The market program after an update

The market server is a Rust program built from `externalservices/market-server/` (`src/`,
`crates/`, `Cargo.toml`, `Cargo.lock`, `build.rs`). An update that changes those sources leaves
the old program behind. The Linux launcher also ties its build to the EveJS version, so an
update that moves EveJS needs a rebuild too. The plan and the end-of-update text then say "The market program must be
rebuilt" and name the command; `status` prints `Market program out of date` until it is rebuilt
(`tools/lu-update/marketProgram.js`). Not when the release's ready-built program was installed.

| System | Where the program comes from | Rebuild command |
|---|---|---|
| Linux launcher with compatibility helper installed | `../.evejs-linux-runtime/<id>/market-builds/<source digest>/` | Use the command printed by `status` or the installer's “Prepare/Verify Runtime Compatibility” step. |
| Native Linux without the helper | `externalservices/market-server/target/release/market-server` | Run `node tools/lu-update.js build-market` to build and record source/binary proof. [Fresh Linux setup](LU-UPDATE-TOOL.md#linux-runtime-setup) |
| Windows | the LU start (`tools/ServerStack/EnsureMarketServer.ps1`) compares `target/release/market-server.sources.sha256` with the source digest (`status` accepts the digest in code-unit order and in PowerShell's culture order, since `Sort-Object FullName` sorts `phantom_buy_tests.rs` before `phantom_buy.rs`) | none: the next start rebuilds it by itself (Rust needed, takes minutes) |
| Other | `externalservices/market-server/target/release/market-server` | `cargo build --release --locked` in that folder |

The update never builds it (from 1.0.2 it can install the release's ready-built Linux program, see the how-to): cargo may need the network for new crates and takes minutes, and the
Linux build cache belongs to the launcher. No stale program starts silently: the Linux launcher
## After the first start

**If the server stops by itself (1.0.1).** After a full update, if the new release cannot confirm its world is ready, the server prints `[LU update] Stopping. The new LU release could not confirm its world is ready (<code>: <reason>)` and exits with code 1. Nothing is lost: the update is still pending and its backup is kept. Run `node tools/lu-update.js status` to see it, then `node tools/lu-update.js undo-update` to go back, or fix the cause and start again. With Living Universe switched off the server does not stop; it says `LU is off, so this update cannot be confirmed` and runs on (turn LU on and restart, or undo the update).

**Settings (1.0.1).** The update never changes your settings. If a release recommends a settings change, the update prints the exact command to run at its end; this release recommends none.

The update command completes when the files and offline migrations are applied. Its exit code 0
means the apply step completed. Start the Game server normally, then run `confirm-update` to verify
the upgraded save and its enabled LU runtime. For launchers, `node tools/lu-update.js status --json`
includes the pending update's `startup.phase` and `startup.ready`.

LU completes startup and durable boot saves before the Game listener publishes a readiness receipt
for the exact upgraded world and package. The pre-update backup and old `node_modules` stay pinned
until `confirm-update` verifies that receipt. A failed startup keeps both rollback resources and
blocks the next update. Retry startup and confirmation, or run `undo-update` to return to the
previous version.

`undo-update` takes a `pre-restore` safety backup of the current data, puts the pre-update data
back (P3 `restore`), then the program files and `node_modules`. Everything played since the update
is lost; it is in the safety backup. Your second-backup-folder setting
(`_local/lu-update/settings.json`) is kept. At the end the pre-update backup it went back to is
unpinned and the keep rule runs again, naming each removal. When the version it went back to has no
copy of this tool (an install from before it), the last line names the release folder's tool,
`node "<release>/tools/lu-update.js" list --install "<install>"`, which still lists and restores
the backups. If undo is cut off after the data is
back, `recover` finishes the program part and ends the same way.

## Move a world to a new folder

A release for a newer EveJS goes into a new folder (see "Which folder `update` targets"). One command brings the
played world over. Run it in the **new** folder, after Setup and before its first start:

```
node tools/lu-update.js move-world --from "<old LU folder>" --dry-run
node tools/lu-update.js move-world --from "<old LU folder>"
```

The new folder may be an unpacked release or a Git checkout. On Linux build the market program there first
(`node tools/lu-update.js build-market`; the EveJS Linux Setup v1.24.3 has done it already). On Windows the ZIP brings it; without it, it is built at the first start.

- **The old folder is only read.** Its databases are copied as plain files, each with its `-wal`, and are never opened
  there. It stays the way back. Never copy the new save or settings into it.
- **All checks come before the first change** and every problem is named at once: which folders, versions, a running
  server, launcher or game, an unfinished run, Setup not done, a new folder that already has a played world, links,
  settings the new version does not accept, free space, the state of the databases. A save whose newest
  pages are still in the `-wal` is checked on the private copy `_backup/lu-data/.lu-move-world`; on a refusal that copy is
  removed and nothing else was touched.
- **After your answer everything is checked again.** From then on the new folder's server refuses to start. A new folder
  that was played meanwhile is never overwritten. An old folder that was played and stopped meanwhile moves as it is now;
  one that is written to during the copy is refused, and the changed file is named.
- **What moves:** the save, the market, images, chat, and the three LU settings files (`config/xeve.json`,
  `evejs.config.x-eve.json`, `evejs.config.x-eve.local.json`) byte for byte. New LU settings are listed with their normal value.
- **What stays:** game data, certificates, logs, records of the old installation, and EveJS settings in other files. EveJS
  settings that differ from the new folder's are listed, to be set again by hand. Settings you had changed that the new
  version no longer has are named in one line and ignored. The EVE client records, Setup's note and lock, the ready-built program parts and the old folder's
  lists of its program files and mods (`.evejs-installed-files.json`, `_local/.evejs-launcher-*`, `_local/.evejs-mod-*`)
  have lines of their own: the new folder has or makes its own. A file the command does not know is named: "no part of
  the saved world that this command knows, so it is not copied".
- **Then the world data is raised** to the level of this release, by the same code as `migrate`, with its own backup. Nothing is started. Then start the new folder's server once without logging in, let it check the world, stop it the normal way and run `confirm-update` there before you play (steps: [guide](living-universe/guide/71-install-and-updates.md)).
- **Time.** `move-world`, `migrate` and `update` say beforehand how long it takes on this computer, from the size and a
  short speed measurement ("Takes about N to M minutes: ... of saved data, read at ... MB a second just now."). `update`
  says "The saved world takes about N to M minutes: ...", followed by "More time on top for: ..." when the run also installs
  the server packages or converts the saved world. Then
  they name each step ("Step 1 of 6: Reading the saved world as it is now ...") and print a line about every 10 seconds.
  Raising a made-up world of 4 GB took about 10 minutes on the test PC.
- **`--dry-run`** changes neither folder and prints the plan, the sizes and the time. Copies it needs go beside the new folder and are removed.
- **Stopped halfway** (Ctrl+C, power, a full disk): run the same command again. It puts the open step in order and goes on or
  starts over. Until then the server and the market refuse to start in the new folder. `recover` does only the first part.
- **A second run** after a finished move says that the world was already moved and does nothing.
- **Old folder used after the copy?** Then a second run, after a finished move or a stopped one, refuses and writes nothing:
  the old world is newer than the moved one, and what was played there since is not in the new folder. To bring it over, set up another
  new, empty LU folder (Setup, no start) and move into that one. After a finished move keep the first new folder: what was played
  there is only there. The two cannot be joined. The move keeps the sha256 of the old save and market (each with its `-wal`) and compares the bytes, never the time of a
  file: a clock set back or a copied folder changes nothing. Used means played, its server or market
  started, or a backup made with the LU tool: each of them writes into the save or the market.

Which versions fit is a rule, not a list: the old EveJS version must not be newer than the new folder's, the world-data level
must be 1 or higher and not above the level of this release, and the save format must be one the new code can read.
A world without a level goes to LU 1.0.2 in its own folder first. A folder whose `_local/gameStore.root` names another place
for its world is refused, old or new, and the place is named: put the world back into `_local/gameStore` first. Docker installations are not covered.

## New worlds

Before first genesis, a genuinely missing world is fenced and receives its baseline migration
receipts and stable identity. An existing played world is never classified as new merely because
its NPC population is missing. Older `lu-world-birth.json` assertions do not replace migration
evidence; unsupported legacy adoption refuses until a named preserving path exists.

## Recovery by hand

If the tool itself cannot run: the state file names the backup. Copy `<backup>/program/*` back
over the install, delete the files listed under `created` in the state file, move
`<backup>/modules/root` to `node_modules` and `<backup>/modules/server` to `server/node_modules`
when present, copy the world and market from `<backup>/data/` back (delete their `-wal`/`-shm`),
then delete the state file.

## Saved-world preservation

Updates now use LU's [preserving world migration contract](LU-WORLD-MIGRATIONS.md).
The offline result awaits verified first startup; `confirm-update` cannot release the
rollback merely because the command was requested. Source installations can run
`node tools/lu-update.js migrate --yes` without a launcher.
