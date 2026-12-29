# LU update tool - agent guide

Status: written 19 Dec 2026, checked against an earlier dev build (1.0.1). Audience: coding agents and developers who change the LU
install/update tool (`lu-update`), the server-start guards, world migration steps, or anything a release must carry so an
existing world survives an update. Read this before touching any file in section 1. This page is the map; the detailed
operator texts are the docs in section 11 (link them, do not copy them here).

Tags: **V** = read in code at an earlier commit, cited as `file:line`; **I** = inferred (reason given). Sections changed for 1.0.2 cite a 1.0.2 build. Line numbers drift:
search by function name first, use the number as a hint. Short names: `U/` = `tools/lu-update/`, `CLI` = `tools/lu-update.js`,
`UG` = `server/src/_secondary/luUpdateGuard.js`, `WG` = `server/src/_secondary/luWriterStartGuard.js`,
`XEVE` = `server/src/config/schema/xeve.js`. "Install" = the folder being updated; "release" = the unpacked new LU folder.

## 0. Rules before you edit

1. The tool must never leave a server able to start on half-swapped files. The state file `_backup/lu-data/.lu-update-state.json`
   is written BEFORE the first change and deleted LAST; while it exists the start guard and every SQLite writer refuse
   (V `U/state.js:35-37`, `U/guard.js:91-105`, `WG:48-62`). Keep that order in any new step.
2. Files are applied guard-first and rolled back guard-last: the `GUARD_FIRST` list (V `U/update.js:69-77`). A new file the
   guard or `recover` needs at start goes into that list, or a cut-off update can leave an unguarded server.
3. A refusal before the first write is marked `nothingChanged`, prints "Nothing was changed." and exits 2; an unexpected error before the
   first write is `UPDATE_FAILED` "stopped before changing anything" and exits 1 although nothing changed; anything after the first write
   is wrapped as `UPDATE_FAILED` and rolled back (exit 1) (V `U/updateCli.js:158-176`, `U/update.js:1650-1690`). Keep this split:
   launchers read the exit code.
4. A world step may not change protected data: each step runs inside a continuity proof and only the bookkeeping tables may
   differ (V `U/worldUpgrade.js:17`, `:43-49`). SQL schema changes cannot be a step in this release
   (`LU_SQL_SCHEMA_MIGRATION_UNSUPPORTED`, V `U/worldLevel.js:62-64`).
5. A shipped step file is immutable: its sha256 is stored as a receipt and a changed or missing applied step refuses the update
   and the server start (V `U/worldLevel.js:65`, `:237-262`). Add a new `NNNN-name.js`; never edit `0001`.
6. Settings are never flipped by the tool. Player settings files are kept (`LU_KEEP_PLAYER`, V `U/fullTree.js:49-58`); a new
   default never reaches a key that already exists. A feature that must be ON on old installs needs a flip helper run by hand
   (section 6).
7. The CLI front door is `CLI`, but it routes only `RELEASE_COMMANDS` to `U/updateCli.js` (V `CLI:39-42`, `:110-120`). A new
   update-side command must be added to that list too (flaw UPD-04: `hot-apply` was missing; fixed in 1.0.1).
8. The tool source has hard-coded machine paths in `U/linuxConf.js` and `U/trim-telemetry-snapshots.js` (flaw UPD-06). Do not add
   more; take folders from arguments.
9. Tests: never run the tool on a real install; the test helpers build fake installs (section 8). Prove a fix with a test that
   FAILS on today's code.

## 1. Module map (V `wc -l` at an earlier commit)

### 1.1 Command line and planning
| File | Lines | Job |
|---|---:|---|
| `CLI` | 385 | Front door. Runs backup, list, verify, backup-folder, restore, status, prune, recover, moon-pack itself (strict parser, unknown `--x` -> exit 2, V `CLI:87`); hands `RELEASE_COMMANDS` to updateCli (V `:39-42`). |
| `U/updateCli.js` | 441 | install, update, hot-apply, repair, undo-repair, migrate, move-world, build-market, undo-update/undo-migration, confirm-update, first-start-watch, recover, status, create-receipts, rewrite-linux-conf. Parser with a per-command option list (V `:55`, `:92-122`), confirmation (`:143-156`), exit codes (`:167-176`). |
| `U/update.js` | 3062 | `precheck` (:669), full update `updateInstall` (:1142), `hotApply` (:1758), `undoUpdate` (:2142), `confirmUpdate` (:2753), `buildMarket` (:2823), `recover` (:2844), status (:2931), rollback `putBack` (:1014), `planHash` (:930), `migrateSavedWorld` (:2555). |
| `U/dryRunView.js` (1.0.2) | 241 | Private copies of the databases for a dry run, the space check before copying (`isNoRoom`), and the removal of leftovers of a killed dry run (`sweepLeftovers`) (V 1.0.2). |
| `U/moveWorld.js` | 812 | `move-world`: brings a played world from an older LU folder into this new one. Checks (`checkBothFolders`, asked again once the journal stands), private copy (`hotBackup.js`), `restoreBackup` with `putOnly`, then `migrateSavedWorld`. Journal op `move-world` (phases `copying`, `placed`; from `placed` on with `oldSaves`, the sha256 of the old databases, kept in `_local/lu-update/world-move.json`: a second run refuses with `OLD_WORLD_PLAYED_SINCE` when they differ), carried through the restore and the migration (`state.js` `moveOf`). |
| `U/fastUpdate.js` | 815 | Fast class decision `fastClass` (:204) and flow `runFastUpdate` (:412); journal refusal (:149-168). |
| `U/fullTree.js` | 958 | File plan `planUpdate` (:549): add / replace / carry-json / carry-toml / keep-player / remove; `carryJson` (:361-369). |
| `U/inventory.js` | 1017 | What is data (`buildInventory` :331), install shape (`detectInstallShape` :656), servers stopped (:801), disk (:894). |
| `U/linuxConf.js` | 283 | Update target rule (`resolveTarget`), `rewrite-linux-conf`. |
| `U/recommendedFlips.js` | 21 | Settings flips a release recommends; printed after a finished `update`, never applied (empty in 1.0.1, V :11). |
| `U/make-package.js` | 131 | Builds the release package, including `lu-<release>-files.sha256` and `SHA256SUMS` (1.0.1; `planUpdate` never lays them into the install, V `U/fullTree.js:566`, `:805`). |
| `U/hotGate.js` | 89 | `hot-apply` eligibility (allow-list, size caps). |
| `U/stamp.js` | 279 | Version stamp `config/lu-version.json` (format, compare). |
| `U/state.js`, `U/progress.js` | 111, 38 | Run state file + `recoverHint`; live progress file. |

### 1.2 Backups, restore, other commands
| File | Lines | Job |
|---|---:|---|
| `U/backup.js` | 1429 | createBackup (:683), verifyBackup (:981), list (:1114), prune (:1171), run lock, second folder, pins. |
| `U/hotBackup.js` | 241 | Byte snapshot for hot-apply and fast class (SQLite main + `-wal`). |
| `U/restore.js` | 827 | restore (verify, stage, swap, commit), `recoverInterruptedRun` (:757). |
| `U/install.js` | 211 | Fresh install into a NEW folder (staging `.lu-install-*` then rename). |
| `U/repair.js` | 535 | `repair` / `undo-repair`: program files only. |
| `U/launcherReceipt.js` | 79 | Linux launcher receipt check and rewrite. |
| `U/prebuiltModules.js`, `U/prebuiltMarket.js`, `U/make-prebuilt.js` | 627, 610, 159 | Prebuilt `node_modules` and market binary carried by a release (keep an update fast). |
| `U/marketProgram.js`, `U/standardMarket.js` | 405, 177 | Market program build state / writer-fence probe; Standard Market carry file. |
| `U/moonPack.js` | 79 | Moon composition pack (made after commit when missing). |

### 1.3 World checks, migrations, first start
| File | Lines | Job |
|---|---:|---|
| `UG` | 190 | Server hook: `enforceAtStart` (:37) before the store opens; `publishAfterBind` (:104) after the listener binds. |
| `U/guard.js` | 170 | Start rules `checkServerStart` (:91). Read-only. Loaded by `UG` from the install. |
| `WG` | 70 | SQLite writer admission: refuses while the state file exists. |
| `U/worldLevel.js` | 421 | World-data level table, step loader/runner, save-format check, pristine-store test. |
| `U/worldContract.js` | 105 | Population/territory/storage contract: read, plan a path, validate. |
| `U/worldUpgrade.js` | 246 | The one migration backend: plan, migrate with before/after proof, identity, fresh-world init, writer baseline, upgrade challenge. |
| `U/continuityAudit.js`, `U/storeFence.js` | 572, 261 | Before/after table digest; leases and fences on stores. |
| `U/storeJob.js` | 45 | Long SQLite calls (copy, check) in a thread, so that locks and progress lines go on. |
| `U/migrationTransaction.js` | 23 | SQLite authorizer inside a step (no BEGIN/COMMIT/ATTACH, no async). |
| `U/migrations/0001-world-continuity-baseline.js` | 28 | World step 1 (level 1): population storage to layout 6. |
| `U/migrations/0002-evejs-261223-store.js` | 12 | World step 2 (level 2): changes no data; makes LU 1.0.2 refuse a world of EveJS 261223.2. |
| `U/worldReadiness.js` | 413 | Pending/ready receipts, package binding hash, post-boot witness. |
| `U/firstStart.js` | 757 | Fast class: fingerprint check, attempt record, detached watcher, auto rollback/confirm. |
| `U/startupReadiness.js`, `server/luUpdateStartup.js` | 175, 111 | Older readiness protocol, still wired but never started by new updates (flaw UPD-10). |
| `U/savedPopulation.js`, `U/populationCompatibility.js` | 234, 411 | Read the saved NPC population for the checks above. |
| `U/set-corp-ops-on.py`, `U/set-custody-bounded-on.py`, `U/set-belt-keep-all.py` | 94, 61, 76 | Settings flip helpers, run by hand only (section 6). |

## 2. Data model and files the tool owns

All paths relative to the install (V where cited).
- Backups: `_backup/lu-data/<YYYY-MM-DD_HHMMSS>-<kind>[-N]/`, kinds `manual`, `pre-update`, `pre-restore` (V `U/backup.js:30`, `:38`, `:43`).
  A backup = `data/` + `manifest.json` written LAST, atomically (no manifest = unfinished, never trusted) (V `U/backup.js:856-858`). A `pre-update` backup also holds `program/` (every file the update overwrites or deletes),
  `program.json` (V `saveProgram`, `U/update.js:982-998`), `modules/` (old `node_modules`, V `U/update.js:1476`) and `update.log`
  (V `U/update.js:1708`).
- Run lock `_backup/lu-data/.run.lock`; state file `_backup/lu-data/.lu-update-state.json` (V `U/backup.js:43-44`, `U/state.js:35-37`).
- Tool settings `_local/lu-update/settings.json` (second backup folder) (V `U/backup.js:42`).
- Stamp `config/lu-version.json`: `luRelease`, `bundle`, `commit`, `evejsVersion`, `worldDataLevel` (V `U/stamp.js:5`). The
  EveJS version that counts is the live `config/version.json` (V `U/stamp.js:103-107`).
- Installed-files list `.evejs-installed-files.json` (used by `repair`) (V name `U/fullTree.js:30`; I for the writer line, not traced).
- First-start files `_local/lu-update/`: `world-upgrade-pending.json`, `world-upgrade-ready.json` (V `U/worldReadiness.js:14-15`);
  fast class adds `first-start-attempt.json`, `first-start-exit.json`, `auto-rollback.json`, `auto-confirm.json` (V `U/firstStart.js:24-28`).
- In the WORLD database (`gamestore.sqlite`): `_lu_world_level` (one row id=1), `_lu_world_steps` (id, level, applied_at,
  content_hash), `_lu_world_identity` (world UUID), `_lu_world_upgrades` (one row per update nonce); `_lu_market_steps` in the
  market store (V `U/worldUpgrade.js:13-17`, `U/update.js:114`). The ready witness is a row in `npcRuntimeState` under
  `/luWorldUpgradeReady/<nonce>` (I from a partial read of `U/worldReadiness.js:16-17`).
- Saved-world contract shipped with the code: `server/src/space/npc/ambientTraffic/livingUniverseCompatibility.json` =
  populationRevision 21, territoryVersion 1, storageSchemaVersion 6, legacy storage 2-5, rowSplitRevision 2 (V file content).
- Update policy `tools/Updater/update-policy.json`: `releaseMarkers`, `requireStandardMarket: true`, keep lists (V keys).

## 3. What runs when

There is no tick. Everything runs at a command or at server start.
- **Server start** (`server/index.js`): (1) `UG.enforceAtStart(null, {journalOnly:true})` = state-file check only (V `server/index.js:13-16`);
  (2) prepare the shared store; (3) full guard `UG.enforceAtStart(storeRoot)` before `bootstrap`/`gameStore` load (V `:48-49`, `:62-63`).
  An install without `U/guard.js` starts as stock (V `UG:42`). Any error inside the guard refuses the start (fail closed, V `UG:88-95`).
- **After the listener binds**: `publishAfterBind` writes the readiness receipt only if a pending receipt exists; a refusal logs
  `[LU update] NPC world readiness unconfirmed` and then, for a FULL-class update, stops the server (`stopOnRefusedReadiness`, exit 1) with the code, the reason and `undo-update`. It does not stop when LU start-up was skipped on purpose (`bootOutcome.ran === false` without an error: LU off or the boot-start env switch); it warns "LU is off, so this update cannot be confirmed" and runs on. A fast class is never stopped here (its watcher rolls back) (V `server/src/_secondary/luUpdateGuard.js` `stopOnRefusedReadiness`, `server/src/network/tcp/index.js` call after the warning).
  The check reads the save with the server's own SQLite library (`openWorldReadOnly`), never with `node:sqlite`: file locks belong to the
  process, so a second library there drops the server's locks (V rows RA7, RA1). A read that fails (I/O error, busy, locked, cannot open)
  is asked again for 60 s (anew after a good answer), then refused with SQLite's code, also in `first-start-exit.json` (`readyRefused`) and `auto-rollback.json` (`refused`); a real refusal counts at once.
  A game stopped before the check is done (the listener is closed) refused nothing: no note, no undo, no exit 1; the update stays pending and
  the next start checks again (V rows F3g, F3h). A process that ends badly stays red by its exit code (V row F3i).
  A start that is only slow is not refused: after the 120 s boot cap, with boot saves still writing, or with a witness save over 30 s, the answer is `waiting`, the server ticks, and `checkLater` runs the same check once `livingBootStart.whenUp` reports the start done and saved. The watcher's not-ready time still runs: past it a fast first start that is then stopped is undone, unless this boot's ready receipt is there before the undo (`tools/lu-update/firstStart.js` `readyOfThisBoot`). A refusal after the wait in a full update ends the server by its normal stop, exit 1. More than 3 failed start-up passes in a row, a refused save or any refusal of the check is red as before (V `server/src/_secondary/luUpdateGuard.js` `checkLater`, `server/src/space/npc/ambientTraffic/livingBootStart.js` `whenUp`).
- **Config boot-fill** (first start after any update): every key missing in a `config/*.json` file is written with its schema default
  (V `server/src/config/manager.js:1060-1066`). This is why a flip must happen BEFORE the first start (section 6).
- **Fast class first start**: the guard spawns a detached watcher process (`first-start-watch`) that confirms or rolls back by itself
  (section 4.4). The watcher, `status`, `update` and the next start run a catch-up confirm if the watcher died (V `U/firstStart.js:31-33`,
  `CLI:261`, `U/updateCli.js:289`).
- **Start-time world migrations** outside the step registry guard themselves with markers (belt redraw marker row `beltGenerationsKept`,
  roster/wormhole/industry migrations) (I: only the belt one was traced). They are not update steps.

## 4. Main flows

### 4.1 Target and pre-check (both dry run and real run)
- `update` is run from the NEW release with `--install <install>`, or from the install with `<release folder>` as argument
  (V `U/updateCli.js:272-286`). The folder must exist, hold `config/version.json` with the RELEASE's EveJS version, and be an LU
  folder (stamp, install record, direct-deploy record or launcher receipt) or be named `EveJS <v> with LU <rel>` (V `U/linuxConf.js:183-192`).
  Nothing is searched; there is no default.
- Install shapes (V `U/inventory.js:656-713`): git checkout (refused), integrated LU, direct deploy, xeve-patch (refused
  `ADAPTER_NOT_READY`, V `U/update.js:680-682`), full install, launcher package, stock (refused `NO_LU_INSTALLED`), unknown.
- Launcher receipt `.evejs-lu-prototype-install.json` is accepted only from an allow-list of official sources (exact repository and branch pairs, no forks); plus schema, 40-hex commit, known source, and `target` equal to
  this folder (V `U/launcherReceipt.js:16-22`, `:32-40`). After a good update only `commit`, `setup_sha256` and a `lu_update` block change.
- Pre-check order (V `U/update.js:669-891`): package folder -> shape -> root -> data-root env vars -> preservation inventory ->
  leftover `-journal` (`STORE_NOT_CLEAN`) -> servers stopped (ports + leases) -> stamps -> world level and save format -> stamp
  compatibility -> file plan, release markers, Standard Market carry, steps -> legacy birth record -> saved-world contract -> queued-writes
  probe -> writer baselines -> notices -> disk space (margin 1.1).

### 4.2 Dry run and plan hash
- `update --dry-run` writes nothing into the install (it reads private database copies beside it), only reads the run lock, refuses an unfinished or unconfirmed earlier run, runs the pre-check, prints the plan and the
  class line and `Plan hash <sha256>` (V `U/update.js:1188` on at an earlier commit). With no pending data step it does a read-only trial; otherwise the steps
  are rehearsed on COPIES of world and market (heavy IO, flaw UPD-09) (V `U/update.js:1360-1400`). A database that cannot be copied
  refuses `DRY_RUN_COPY_FAILED`, one that changes while copied `DRY_RUN_STORE_CHANGED` (V `U/update.js:686-687`). Too little room
  for the copies is not a refusal: what needs a database, the plan hash included, reads "not checked in a dry run".
  Only `update --dry-run` is like this: `hot-apply --dry-run` and `migrate --dry-run` still open the live world. Ctrl-C removes
  the copies at once, but the process ends only when the file being copied is done.
- The dry run only probes queued writes; the full continuity audit runs at write time, so a real run can still refuse (V `U/update.js:822-828`).
- Plan hash = sha256 of `{summary, release stamp (with commit), per planned file: path, from, action, sha256 of release bytes}`
  (V `U/update.js:918-932`). It does NOT include the class line or notices (flaw UPD-11). `--expect-plan <64 hex>` refuses `PLAN_CHANGED`
  when the plan differs, checked again after confirmation (V `U/update.js:1286-1293`, `:1363`).

### 4.3 Real run: fast or full class
- Class decided from the plan (V `U/fastUpdate.js:204-260`). FAST only when: no world/market step, no save conversion, no writer-baseline
  adoption, no blocker; world exists with identity row and the same level and contract as the release; moon pack present; EveJS unchanged;
  changed server packages / market sources come with a matching prebuilt set. Every unmet reason is printed after `Update class: full, because`. From 1.0.2 the release's prebuilt market binary is also installed (fast and full class) when the installed program is missing or not verified for this folder; hash check first, and a bad binary falls back to the local build without rolling the update back (V `U/prebuiltMarket.js`, `U/fastUpdate.js`, `U/update.js` at an earlier commit).
  `--require-fast` refuses `FAST_REQUIRED` (exit 2, also with `--dry-run`) (V `U/update.js:1276-1282`).
- **Fast**: state file first, re-check, one byte snapshot of every data file, `quick_check` in workers, apply guard-first, prebuilt
  modules/market binary, verify (hashes, stamp, every changed `.js` compiles, world and market byte-identical), pending receipt carrying the
  world file fingerprint, commit. World and market are never written (V `U/fastUpdate.js:4-12`, `:412-700`).
- **Full** (V `U/update.js:1322-1636`): state file `preparing` -> full re-check -> maintenance lease on world + fences on other stores ->
  pinned `pre-update` backup + verify -> save conversion if needed, rehearse steps on a copy -> save program part -> state `applying` ->
  apply guard group, then spawn the installed guard and require it refuses (V `U/update.js:94-108`) -> other files -> `npm ci` if packages
  changed (old `node_modules` kept in the backup) -> world steps, market steps -> stamp, launcher receipts -> verify (hashes, quick_check,
  level, continuity proof) -> pending receipt + upgrade row -> commit, clear state, prune, moon pack. Ends "Waiting for verified Game startup."
- Any failure after the state file exists -> `putBack` (program, modules, data, guard last), `UPDATE_FAILED`, exit 1 (V `U/update.js:1014-1088`, `:1674-1690`).

### 4.4 First start, confirm, undo, recover
- Start guard decisions (V `U/guard.js:91-169`): state file -> `run-unfinished`; missing or pristine world + contract -> fresh world
  (initialised by `initializeFreshWorld`, level 1 + identity, V `UG:82-87`); else level/format check (`world-newer`), migration history,
  population check (`population-unreadable`, `population-incompatible`, `migration-required`), level behind -> `migration-required`.
  Every refusal ends "This start changed nothing." and exits 1. The guard never migrates or resets.
- Fast class only: before the store opens the world file must match the recorded fingerprint, else `WORLD_CHANGED_SINCE_UPDATE`; then the
  watcher decides red (auto `undo-update --auto-red`), green (auto `confirm-update --auto`) or none (V `U/firstStart.js:1-33`). Red includes an
  error line before ready, a non-zero exit before ready, a refused readiness publish, a market exit != 0, or no ready receipt within
  max(15 min, 3 x last ready time). Green = ready + 10 stable minutes or a clean stop after ready + market diagnostics 200.
- Full class: no watcher. The operator runs `confirm-update` after a good start; it needs the readiness receipt, a verified backup, a verified
  second copy if configured, and a built market program (V `U/update.js:2730-2822`). A refused readiness publish stops the server at start (fixed in 1.0.1: `stopOnRefusedReadiness`, V `UG:171`), so the update never sits pending unseen.
- `undo-update [--backup <name>]` restores data, program files and `node_modules` from the newest committed `pre-update` backup after a
  `pre-restore` safety backup; a named older backup is refused `UNDO_WINDOW_CLOSED` (V `U/update.js:2142-2312`).
- `recover` finishes a cut-off run from the state file: `preparing` -> cleared, `committed` -> finished, applying -> put back
  (V `U/update.js:2844-2930`). Run it through `CLI`; note flaw UPD-05 (prints `undefined` for the `preparing` case).
- `hot-apply` (code-only fix, own allow-list in `U/hotGate.js:11-33`, manual confirm) is superseded by `update --require-fast` but still
  shipped; it is routed by `node tools/lu-update.js hot-apply` (flaw UPD-04, fixed in 1.0.1).

## 5. Money and item moves

None. The tool never moves ISK or items. It keeps the market store byte-for-byte (fast) or proves continuity (full) (V `U/fastUpdate.js:4-12`,
`U/worldUpgrade.js:43-49`). What it can lose is a whole world state on a bad undo/restore choice: `undo-update` discards everything
played since the update (kept in the safety backup) (V `U/update.js:2187-2188`, `:2288`).

## 6. Switches and flips

The tool has no xeve settings of its own. Inputs that change behaviour (V where cited):
| Input | Default | Effect |
|---|---|---|
| `--dry-run`, `--yes`, `--require-fast`, `--expect-plan <hash>`, `--json`, `--install` | off | See section 4. An option a command does not know is refused with the valid list and nothing runs; `--help`/`-h` only print usage (UPD-03, fixed in 1.0.1) (V `U/updateCli.js` `COMMAND_OPTIONS`). |
| `EVEJS_DATA_ROOT`, `EVEJS_GAMESTORE_DATA_DIR` | unset | Set -> refused `DATA_ROOT_OVERRIDE` (V `U/update.js:687-699`). |
| `LU_FAST_LOCK_WAIT_MS` (env) | 15000 | Fast class retry budget on "database is locked" (V `U/fastUpdate.js:76`). |
| `_local/lu-update/settings.json` `secondBackupFolder` | none | Copy each backup there; `confirm-update` then needs a verified copy (V `U/backup.js:42`, `U/update.js:2730-2751`). |

**Settings carry at update** (V `U/fullTree.js:48-60`): `config/xeve.json`, `config/pos-legacy-production.json`,
`evejs.config.x-eve.local.json`, `evejs.config.json`, `evejs.config.local.json`, `.env`, `.env.local`, `EvEJSConfig.bat` keep the player's
copy. A key unknown to the new schema in `evejs.config.x-eve.local.json` is only warned about; if it is not on the retired list the server
refuses to start (`contains unknown setting`, V `server/src/config/manager.js:873-881`, `U/update.js:869-875`).
Since 1.0.2 the carry of `evejs.config.x-eve.json` keeps retired keys too, drops only a key that is neither known nor retired, and leaves
the file byte for byte when nothing changes (V `U/fullTree.js:297-320` at an earlier commit).

**Flips that ship with 1.0** (XEVE, both default false, operator text in `docs/LU-UPDATE-UPDATE.md`):
- `luCommandWindowEnabled` (section `industrialHirelings`, V `XEVE:731-739`): restart to take effect. An install whose file already holds
  `true` keeps it.
- `luCorpOpsEnabled` (section `luCorpUi`, V `XEVE:740-752`): read live. The update does not add it; the first start boot-fills it `false`,
  and a start with it off turns due scheduled ops into drafts. Turn on BEFORE the first start with
  `python3 -I tools/lu-update/set-corp-ops-on.py <install> --add-missing` (V `U/set-corp-ops-on.py:1-15`). No update or server code calls this
  helper (V `git grep set-corp-ops-on`: schema comment, the helper, `docs/CLIENT-UI-DELIVERY.md`, `CHANGELOG.md`, and the test
  `luHideCommandOps` that runs it). Corp side of this switch:
  `docs/LU-CORP-AGENT-GUIDE.md` sections 6 and 10.
- Older helpers with the same shape: `set-custody-bounded-on.py` (`livingUniverseStockCustodyBounded`), `set-belt-keep-all.py`
  (`asteroidBeltBootKeep`) (I: headers only).

## 7. Invariants the code relies on (break one = bug)

1. State file present <=> a run is unfinished; guard and writers refuse; `recover` decides from it alone (V `U/guard.js:93-105`, `WG:59-61`, `U/update.js:2844-2930`).
2. Writer guard checks the state file in the install root AND every ancestor of the DB path and its realpath (V `WG:52`). A stale state file
   in a parent folder blocks every writer below it (V `WG:52-60`; pinned by `server/tests/luWriterStartGuard.test.js:190`).
3. Guard group in first, out last (V `U/update.js:62-78`); `server/index.js` is the last file of the group.
4. World level = highest step `level` in `U/migrations/` = 2 today (V `U/migrations/0002-evejs-261223-store.js:8`, `U/worldLevel.js:77-79`).
   A world above it is refused at update and at start.
5. Only bookkeeping tables may change in a step; the population is compared through the `livingUniverseV6` projection (V `U/worldUpgrade.js:17`, `:22-24`).
6. A pending readiness receipt binds one update, one backup, one world and a hash of a fixed list of 26 named program files (V `U/worldReadiness.js:19-33`);
   other program files are not bound (flaw UPD-12).
7. Backups: manifest written last; `pre-update` stays pinned until `confirm-update`; keep rule = 2 newest unpinned per automatic kind; manual
   and pinned never pruned (V `U/backup.js:30-38`).
8. Node: `engines` is `^26.13.1` in `package.json`; the tool itself does not check the version (I from `git grep process.version`: only
   recording). The continuity audit message still says "requires Node 24" (V `U/continuityAudit.js:63`).

## 8. How to test

- Fast lane from `server/`: `npm test`; one file: `node --env-file=tests/quiet.env --test tests/<file>.test.js` (I: same env as the corp guide
  section 8). Never point a test at a real install; helpers `server/tests/helpers/luUpdateFakeInstall.js`, `luUpdateP5Fakes.js` build fakes.
- Update/backup: `luUpdateUpdate`, `luUpdateOneRun`, `luUpdateBackup`, `luUpdateRestore`, `luUpdateInstall`, `luUpdateInventory`,
  `luUpdateRepair`, `luUpdateLinuxConf`, `luUpdateLauncherReceipt`, `luUpdateMarketProgram`, `luStandardMarketPackaging` (V `git ls-files`).
- Fast class: `luFastUpdate*`, `luUpdateFastPath*` (Challenge, DryRun, FinalProof, Identity, Lease, Precheck), `luUpdateFastUndo`, `luFirstStart` (V).
- World checks: `luUpdateStartGuard`, `luWriterStartGuard`, `luUpdateStampWorldLevel`, `luWorldContinuityAudit`, `luWorldUpgrade{Boot,Integration,Mining}`,
  `luUpdateSavedPopulation`, `luUpdateWriterAdoption`; `luWorldMigrationCoverage` pins that an unsupported population is refused (I: 2 tests read).
- Hot-apply: `luHotApply`, `luHotApplyR2` (they call `updateCli` / the functions). Corp-ops flip helper: `luHideCommandOps` runs `set-corp-ops-on.py`.
- 1.0.1 CLI and update fixes: `luUpdateCliFlags101` (refused options, `--help`, `hot-apply` routing through `CLI` main, stop on refused readiness,
  printed flips) (V test names).
- No test was found that checks the `recover` text for `preparing` (I: tests not read in full; flaw UPD-05 exists).

## 9. Seams

With stock EveJS: `server/index.js` start order (two guard calls), `server/bootstrap.js` (config boot-fill, older readiness module),
`server/src/network/tcp/index.js` (readiness after bind), `server/src/gameStore/sqliteStore.js` (writer guard called at persistence-owner acquire, writable
open and schema init; the tool checks for at least 3 calls, V `U/worldUpgrade.js:98-107`), `server/src/config/manager.js` (boot-fill,
retired keys). With the rest of LU: saved NPC population and contract (pilot logic), market program and Standard Market (market area,
see `docs/LU-UPDATE-UPDATE.md` "The market program after an update"), corp ops switch (corp guide), moon pack (mining).
With the Linux launcher: launcher receipt and `rewrite-linux-conf`.

## 10. Known flaws (short; full list kept with the LU team, ids UPD-nn)

| Id | Sev | Flaw (V file:line) | Workaround |
|---|---|---|---|
| UPD-01 | S | The update never edits settings: new default-ON keys and `luCorpOpsEnabled` stay off on old installs, and boot-fill writes `false` before anyone runs the helper (V `server/src/config/manager.js:1060-1066`). Since 1.0.1 a release's `recommendedFlips.js` list is printed after a finished update, one command per flip; the 1.0.1 list is empty. | Run the flip helper after `update`, before the first start. |
| UPD-05 | W | `recover` of a cut-off update in `preparing` prints `undefined` (V `U/update.js:2895` returns no `op`; `CLI:318-338`). | Read `--json`; the run was cleared. |
| UPD-06 | X | Machine-specific absolute paths hard-coded in the tool source (V `U/linuxConf.js:40`, `:47-48`; `U/trim-telemetry-snapshots.js:331`); tool hygiene only. | None needed for `update` (always given a folder). |
| UPD-07 | X | EveJS-moving update is accepted by `precheck` (V `U/update.js:738-746`) but refused earlier by the target rule `TARGET_VERSION` (V `U/updateCli.js:44-48`, `U/linuxConf.js:185-187`). | Release for the same EveJS. |
| UPD-09 | P | `--dry-run` copies every database outside the install first (about their size without reflinks; a save-conversion trial about 4x world + 3x market). Too little room: facts read "not checked in a dry run", no plan hash (V `U/dryRunView.js`). | Free space, then dry run again. |
| - | W | `hot-apply --dry-run` and `migrate --dry-run` still open the live world and take the run lock; `migrate` puts its rehearsal copies inside the install. | Stop the server first; use `update --dry-run` where it fits. |
| - | X | A dry-run leftover of an install reached through a symlink (or renamed) is neither removed nor named. | Delete the `.lu-dry-run-*` folder by hand. |
| UPD-10 | X | Older readiness protocol still wired but nothing writes `startup-request.json` (V grep: readers only). | Ignore `startup-ready.json`. |
| UPD-11 | W | Plan hash omits class line and notices (V `U/update.js:918-932`). | Use `--require-fast` to pin the class. |
| UPD-12 | X | Readiness binds only a fixed list of 26 named files (V `U/worldReadiness.js:19-33`). | - |

## 11. Other docs for this area (link, do not repeat)

- `docs/LU-UPDATE-HOWTO.md` - operator command path for testers (install, update, undo, timings). Current except its P4 flips row, which says the update
  applies and prints a flips list (the code only prints it, section 6).
- `docs/LU-UPDATE-UPDATE.md` - the update command in detail: dry run, plan hash, fast class, first start, 1.0 flips, refusals, market program.
  Most current operator text for `update`.
- `docs/LU-UPDATE-BACKUPS.md` - backup, list, verify, restore, pruning. Current.
- `docs/LU-UPDATE-TOOL.md` - inventory and safety checks, first-time install, Docker. Current for what it covers; no update-time refusals.
- `docs/LU-UPDATE-STAMP.md` - stamp and world-data level. Current on the level (1, step `0001`).
- `docs/LU-WORLD-MIGRATIONS.md` - save compatibility, step authoring, offline adoption, first-start confirm. Current; read before writing a step.
- `docs/living-universe/guide/71-install-and-updates.md` - PLAYER text. Its Standard Market paragraph is stale (releases now carry the file).
- `docs/living-universe/technical/71-install-and-updates.md` - stale (early Dec, no fast class, plan hash or first-start watcher); history only.
- `docs/specs/b23-update-backup-restore-SPEC.md` - historical design; code and the pages above win.
- `docs/LU-CORP-AGENT-GUIDE.md` - corp side of `luCorpOpsEnabled` (sections 6, 10).
- `docs/LU-PERF-AGENT-GUIDE.md` - population row layout, torn-save refusal, config layers (what the world checks and settings carry protect).
