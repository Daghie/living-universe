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
  - A setting the release's file does not list is still yours and is kept. It is dropped only when
    the new version's settings list (`server/src/config/schema`) no longer knows it, because the
    server refuses to start on an unknown profile key. If that list cannot be read, nothing is
    dropped.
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
  forward-EveJS update in place. Use the tools of the new 261130.2 folder.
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
    `EVEJS_GAMESTORE_DATA_DIR` on the install's `_local/gameStore/data` (about 57 MB, about
    6 seconds in real runs). It runs after the commit and writes only the new pack, so a failure is a warning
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

## The market program after an update

The market server is a Rust program built from `externalservices/market-server/` (`src/`,
`crates/`, `Cargo.toml`, `Cargo.lock`, `build.rs`). An update that changes those sources leaves
the old program behind. The Linux launcher also ties its build to the EveJS version, so an
update that moves EveJS needs a rebuild too. The plan and the end-of-update text then say "The market program must be
rebuilt" and name the command; `status` prints `Market program out of date` until it is rebuilt
(`tools/lu-update/marketProgram.js`).

| System | Where the program comes from | Rebuild command |
|---|---|---|
| Linux launcher with compatibility helper installed | `../.evejs-linux-runtime/<id>/market-builds/<source digest>/` | Use the command printed by `status` or the installer's “Prepare/Verify Runtime Compatibility” step. |
| Native Linux without the helper | `externalservices/market-server/target/release/market-server` | Run `node tools/lu-update.js build-market` to build and record source/binary proof. [Fresh Linux setup](LU-UPDATE-TOOL.md#linux-runtime-setup) |
| Windows | the LU start (`tools/ServerStack/EnsureMarketServer.ps1`) compares `target/release/market-server.sources.sha256` with the source digest (`status` accepts the digest in code-unit order and in PowerShell's culture order, since `Sort-Object FullName` sorts `phantom_buy_tests.rs` before `phantom_buy.rs`) | none: the next start rebuilds it by itself (Rust needed, takes minutes) |
| Other | `externalservices/market-server/target/release/market-server` | `cargo build --release --locked` in that folder |

The update never builds it: cargo may need the network for new crates and takes minutes, and the
Linux build cache belongs to the launcher. No stale program starts silently: the Linux launcher
## After the first start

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
