# b23 O3: LU update + backup/restore framework (spec, revision 2)

Design paper, written before the code; the tool now exists (`tools/lu-update.js`), and where the two differ the code and the `docs/LU-UPDATE-*.md` pages win. Facts come from code and docs in this tree and from the owner's
Linux launcher (`launcher-lu-dev-v1.17/`, outside the repo). No world or market database was
opened. **(unconfirmed)** marks what reading did not prove and the first build package must check.
Goal: nothing is lost between updates. Character, world and market data survive every update, and
a failed update, or one whose first start goes wrong, can be undone completely.

**Owner decisions.** (D1) DECIDED: `update` handles full LU installs laid down by the installer
(Linux and Windows) first, and public stock-plus-patch installs second, with the same tool. Git
checkouts get backup and restore only. (D2) DECIDED: an update keeps the running market (orders,
stock, prices, wallets); it backs the market up first and applies any needed format change. A
market reset is only ever a separate manual action. This replaces the 6 Nov "replace the market
on every install" rule for updates; fresh installs still get the LU standard market seed.
(D3) DECIDED: backups go inside the install by default, with an optional second folder or drive
(section 4.3).
Docker installs are out of scope (`docs/RUNNING.md` calls them unsupported on this tree).

## 1. The stock EveJS updater

`UpdateEveJS.bat:40` -> `tools/Updater/Update-EvEJS.ps1` (PowerShell 5.1, window or `-NoGui`),
driven by `tools/Updater/update-policy.json`. Guide: `doc/UPDATING.md`.

- **Input:** a release zip the player downloaded (`Read-ReleaseZip`); it downloads nothing.
- **Versions:** `evejsVersion` in `config/version.json`, fallback `package.json` (`:459-476`).
  No downgrade unless allowed; the same version is a repair (`:1134-1139`).
- **Refuses** (`:1108-1123`, `:1141-1150`): no install markers, a `.git` folder, a world in the
  source tree, or a running server. The port check covers only `network.serverPort` and
  `gateway.microservicesPort` (`:486-503`), **not the market ports**.
- **Keeps in place:** the policy's `keepTrees`, `keepFiles`, `keepGlobs` (all `**/*.sqlite*`,
  certs) and six `keepMine` configs.
- **Replaces** program files; old ones go to `_backup/pre-update-<v>-<stamp>/` with
  `manifest.json` and `update.log`. Only a failure while moving or copying is rolled back
  (`:1180-1196`). `npm ci` and the sovereignty tool failures only warn (`:1316`, `:1265`).
- **Tracks** installed files in `.evejs-installed-files.json` (`:1207`).

It copies no player data, is Windows-only, has no restore and knows nothing about LU.
**Reuse:** `update-policy.json` as the one list of "what is data" (read it, never fork it), its
release-file-list method, `.evejs-installed-files.json`, the `_backup/` root and its refusals.

## 2. What exists today for LU

- **Install shapes.** The owner's Linux launcher tells five install records apart
  (`new-compat.py:26-33`): `_local/evejs-linux-setup/release.json` (stock from the installer),
  `_local/evejs-linux-integrated-lu/install.json` (full LU tree), `_local/x-eve-patch/install.json`
  (stock + overlay), `_local/living-universe-direct-deploy/install.json` and its
  `managed-install.json` (full LU tree, dev edition). The owner plays on full LU trees.
- **xeve-patch** (`packaging/`, Go, six platforms): `install`, `verify`, `repair`, `uninstall`,
  `status`, plus manifest/modules/audit. Replaced stock files go to
  `_local/x-eve-patch/backups/`; a failed install rolls back. Uninstall refuses an edited patched
  file (`installer/uninstall.go:66`) and needs the **old release `manifest.json`**, whose SHA must
  match the record's `manifestSha256` (`:42`). The record keeps only the SHA and the file list
  (`installer/common.go:29-46`), so no install today can be undone without the old package.
- **No LU-to-LU update exists.** `packaging/docs/INSTALL.md` says uninstall, then install.
- **World tools:** `tools/living-universe/backupStore.js` (VACUUM INTO, sidecar, restore
  rehearsal, keeps 5, `lu-backups/`; opens through better-sqlite3 at `:44`).
  `tools/Maintenance/vacuum-gamestore.js` holds an exclusive maintenance lease for 10 minutes
  (`:34`); the server's own lease is 2 minutes (`persistenceLeasePolicy.js:9`).
- **Launchers:** Windows `.bat` files (`SetupEveJS`, `StartServer`, `StartMarketServer`, `Play`,
  `PlayDebug`, `ProfileServer`, `UpdateEveJS`, `ResetNPCWorld`, `BuildMarketSeed`,
  `ContentPacks`). Linux runs through the external Universal Linux Setup launcher
  (`new-launcher.sh`, `new-compat.py`); the repo has only `LUMonitor.sh` and
  `docker/entrypoint.sh`. Launcher changes need the owner's separate approval.

## 3. Data inventory

The include list is computed, not fixed: **every path the stock policy keeps and that exists**
(`keepTrees`, `keepFiles`, `keepGlobs`, `keepMine`), minus generated paths, plus the LU list below.
A fixed `_local` list is not enough: the one-time data-root move leaves legacy source-tree data in
place when it skips an entry (`dataRootMigration.js`, `left`).

| Data | Paths | Rule |
|---|---|---|
| World + characters | `_local/gameStore/gamestore.sqlite` (+ `-wal`, `-shm`), any legacy `server/src/gameStore/*.sqlite` | back up (VACUUM INTO) |
| Market | file at `database_path` in `externalservices/market-server/config/market-server.local.toml` (default `data/generated/market.sqlite`) | back up (VACUUM INTO; plain SQLite) |
| Images, chat | `_local/gameStore/images/`, `_local/images/`, `_local/chat/`, `_local/skinr/`, `server/src/gameStore/images`, `server/src/_secondary/data/chat`, `server/src/_secondary/image/generated/{Alliance,Character}` | back up |
| Store marker | `_local/gameStore/manifest.json` (launcher and stock updater require it) | back up |
| Legacy tables | `server/src/gameStore/data/*/data.json` | back up |
| Content packs | `_local/gameStore/content-packs/` | back up |
| Settings | every file in section 4.5, plus `.env`, `.env.local`, `evejs.config.json`, `evejs.config.local.json`, `EvEJSConfig.bat` | back up |
| Certificates | `_local/certs/` and every cert glob in the policy (old locations too) | back up |
| LU records | `_local/x-eve-patch/`, `_local/world-reset/`, `_local/config-backups/`, `_local/luMonitor/` except `bridge.json`, the five install records | back up |
| Logs | `_local/logs/` | only with `--with-logs` |
| Reference data | `_local/sde/`, `_local/gameStore/data/` | not backed up; fingerprint recorded |
| Generated | `node_modules`, Rust `target/`, seeder caches, Monitor `names.json`/`map.json`, `_local/luMonitor/bridge.json` (token rebuilt at each start) | not backed up |
| Never touch | `lu-backups/` (repo root), `.evejs-linux-runtime/` (parent folder of the install) | not backed up, never deleted |

**Reference data is not purely generated.** Editor-written static tables (e.g. `newEdenStore`)
can live in `_local/gameStore/data/` (policy `comment_sourceTreeStore`; gameStore README
"static-sourced, not regenerable"). The manifest records a fingerprint of the reference data, and
edited static tables are backed up **(unconfirmed: package P1 decides how to tell them apart)**.

**Links.** Dev and owner trees link `_local/sde` and `_local/gameStore/data`. The walk uses
`lstat` and never follows a link; generated paths are excluded *before* walking. A link is
recorded as a link (path + target) in the manifest, and restore never writes through one. Windows
junctions are treated the same way. Node handles long absolute Windows paths; a deep-path test on
Windows replaces any "short folder names" idea.

**Size and space:** sum `lstat` sizes over the include list (main + `-wal` is the upper bound per
SQLite file). Needed = estimate x 1.1, checked with `fs.statfs` on the **backup** drive; an
update also needs room for the replaced program files and the set-aside `node_modules` on the
**install** drive. Both numbers are printed; the tool stops if either is short.

## 4. v1 design

One tool, `node tools/lu-update.js <command>`: CommonJS, Node 24, no new dependencies. Every
SQLite check opens a copy through `node:sqlite` with `readOnly: true` (project rule), never
better-sqlite3, so the tool works while `node_modules` is half-swapped. A check is
`PRAGMA quick_check` plus the expected-tables check.

| Command | Does |
|---|---|
| `backup [--label x] [--with-logs]` | take a full data backup now |
| `list` | backups: date, kind, LU/EveJS version, size, verified, pinned |
| `verify [<backup>]` | re-hash, open each SQLite copy, check tables |
| `restore <backup>` | put data back, after a safety backup of the current data |
| `update <package> [--dry-run] [--yes]` | LU-to-LU update with automatic backup and rollback |
| `undo-update` | go back to the state before the last update, program **and** data |
| `confirm-update` | the first start was fine: unpin the pre-update backup |
| `status` | report an unfinished update/restore (the server guard reads the same state) |

### 4.1 Install shapes and adapters

`update` detects the shape from the five install records (section 2) and refuses an unknown one
or a Git checkout ("backup and restore work here; update does not"). "Apply new files" is a
module with two adapters:

- **Full-tree adapter (main path).** A Node port of the stock updater's own method: the release's
  file list, `update-policy.json` keep rules, `.evejs-installed-files.json`, old files moved to
  `program/`. Serves full LU installs on Linux and Windows now, and EveJS self-update (step 2)
  almost for free. The install record of that shape is rewritten at the end.
- **xeve-patch adapter (second).** Undo the old overlay, install the new one. Undo needs the old
  release manifest, so `xeve-patch install` must keep a copy of it in `_local/x-eve-patch/`
  (small Go change). An install without that copy needs the old package named on the command
  line, or the update refuses.

### 4.2 LU version stamp

New file `config/lu-version.json`, written by every install path (installer, both adapters,
direct deploy): `{ format: 1, luRelease, bundle, commit, evejsVersion, worldDataLevel }`.
`worldDataLevel` is the highest level this code understands (section 6). Today's stamps do not
agree: `packaging/VERSION` is `0.3.0`, the stale `packaging/patches/manifest.json` on dev says
`release.evejs` `0.12.6`, while `config/version.json` says `261108.1`.

**Comparing versions:** `YYMMDD.N` compares the date number, then `N`; `x.y.z` compares each part
as a number. Two values in different formats are not compared: the tool compares the stamps'
`bundle` numbers instead. An install with no stamp (every install today) counts as bundle 0: it
may be updated, and the update writes its stamp, but it is never the target of a downgrade.

### 4.3 Backup format and location

A plain folder, readable without the tool: `<root>/<YYYY-MM-DD_HHMMSS>-<kind>/`, kind = `manual`,
`pre-update` or `pre-restore`. It holds `data/` (same layout as the install), `program/`
(pre-update only: replaced program files and the old `config/lu-version.json`) and
`manifest.json`, **written last**. A folder without a finished manifest is never restored from.

**Location (D3, DECIDED):** `<root>` = `_backup/lu-data/` inside the install by default, plus an
optional setting "also copy each backup to another folder or drive". Warning in the player guide:
`_backup/` sits inside the install, so deleting the install, or a disk failure, deletes the
backups there; the second folder is the protection against that.

**Manifest:** format version, tool version, time, kind, label, OS, install shape, LU stamp, EveJS
version, world-data level, `configSchemaVersion`, reference-data fingerprint; per entry: path,
type (file or link + target), size, SHA-256, copy method (`vacuum-into` or `copy`); what was left
out on purpose; total size; `pinned` (section 4.6).

### 4.4 Safety rules (before any command that reads or writes data)

1. *Servers stopped*, same method on both OSes: loopback TCP connect to the game ports
   (`config/server.json`) **and the market ports** from the market toml (40110/40111 by default);
   a read-only look at `_persistence_owners` for an active, unexpired lease; then hold an
   exclusive maintenance lease for the whole run. The market database has no lease, so its port
   check is its only guard. After a crash an old lease lasts up to 2 minutes (server) or
   10 minutes (maintenance tool); the message says how long to wait.
2. *No client connected:* a stopped server guarantees it; an open EVE client only warns.
3. *Consistent SQLite copy:* `VACUUM INTO` into a scratch file (includes `-wal` content). Then, in
   the scratch copy only, mark the tool's own lease row released (`active = 0`,
   `lease_expires_at = 0`, `released_at` set), then check, then hash. Otherwise a restore within
   the lease time would make the server refuse to start with "store in use". `-wal`/`-shm` are
   never copied alone; on restore they are removed together with the main file.
4. *Disk space* per section 3. 5. *One run at a time* (lock file).
6. *Swap, not overwrite:* restored content is written beside the old, verified, then renamed into
   place. Old content is deleted only after the swap worked. Links are never written through.

### 4.5 Settings files

Every settings file in a release is named in one list shipped with the release, each with a rule.
Anything not on the list is a program file.

| File | Rule |
|---|---|
| `config/{server,gameplay,world,mining,npc,economy}.json` | keep the player's copy (stock `keepMine`) |
| `config/xeve.json` | keep the player's copy; the server tops it up from the schema at start |
| `evejs.config.x-eve.json` (LU play profile) | carry over: player values for keys in both, new keys from the release, retired keys dropped and logged |
| `evejs.config.x-eve.local.json`, `evejs.config.json`, `evejs.config.local.json`, `.env`, `.env.local`, `EvEJSConfig.bat` | keep the player's copy |
| `externalservices/market-server/config/market-server.local.toml` | carry over (ports, `database_path`) |
| `config/pos-legacy-production.json` | keep the player's copy **(unconfirmed: P1 checks whether players edit it)** |
| `config/version.json`, `config/lu-version.json` | take the release's |

This matters most for the xeve-patch adapter: the overlay ships `config/mining.json` as
*modified* and `evejs.config.x-eve.json` as *added* (`packaging/internal/manifest/manifest.go:37-56`),
so an edited mining file blocks uninstall and a reinstall overwrites the profile. The adapter sets
the player's copies aside, puts the bytes the old manifest expects in place, undoes and installs,
then applies the rules above. (The stale dev `packaging/patches/manifest.json` still lists
`config/xeve.json` as `added`; current `manifest.go` seeds it.)

### 4.6 Update flow

One plain log line per step; a failure after step 3 rolls back.

1. Pre-check: shape known, servers stopped, package valid, versions compatible, migrations known,
   population-revision blocker named, disk space. Nothing is changed.
2. Show the plan; ask "Continue? (y/n)" (`--yes` for scripts).
3. Backup data + `program/`, then verify. No verified backup, no update. Mark it **pinned**.
4. Apply new files through the shape's adapter, settings rules included.
5. Dependencies: only if dependency files changed. First rename `node_modules` (root and
   `server/`) aside on the same drive, then `npm ci`; a later failure renames them back, so the old
   code never runs on new packages (e.g. a different better-sqlite3). A failed `npm ci` is a
   failure, not a warning.
6. Migrate world data (section 6); apply any market format change the release names (section 5).
7. Verify: adapter verify, world and market copies open, expected tables, stamp written.
8. Done: say what changed, that the pre-update backup stays pinned until `confirm-update`, and
   that `undo-update` goes back. If the market sources changed, say "Run 'Prepare/Verify Runtime
   Compatibility' in the Linux installer before starting" (section 7).

**Rollback** (any failure in 4-7): restore `program/`, `node_modules` and `data/`, verify, say that
nothing was changed. If rollback itself fails, the tool stops, leaves the backup untouched and
prints the exact `restore` command. A state file lets the next run detect a power cut and finish
the rollback; the server guard (section 7) refuses to start meanwhile.

**After the first start.** Start-time feature migrations cannot be seen by step 7. So the
pre-update backup stays pinned (never pruned) until the owner runs `confirm-update`.
`undo-update` restores the newest pre-update backup, program **and** data (and `node_modules`
when it was swapped), after a safety backup, and says plainly: "Everything played since the
update is lost."

**Compatibility:** compare the installed stamp with the package's stamp (section 4.2). Refuse a
different EveJS version (step 2 covers that), an older package (use `undo-update` or `restore`),
or a world-data level above the package's. `restore` of data alone refuses a backup whose
recorded program versions differ from the installed ones; going back to an old version is
always `undo-update` or restoring a pre-update backup including its `program/`.

**Retention:** keep the newest 5 automatic backups; never auto-delete `manual`, pinned, or the
newest verified one. Pruning runs only after success and names what it removed.

**Messages:** short sentences; stack traces go to `update.log` in the run's backup folder. Every
refusal says what is wrong, that nothing was changed, and the one next step.

## 5. Market on update (D2)

- An update keeps the market database as it is: orders, stock, prices, wallets. It is backed up
  with everything else (step 3) and restored on rollback or `undo-update`.
- If a release changes the market format, the release names a market step; the tool applies it to
  the live file after the backup, checks it, and rolls back on failure.
- Resetting the market to the LU standard market seed is a separate manual action (existing
  seed tooling), never part of `update`. Fresh installs still get the LU standard market seed.
- The market process is guarded only by its ports (rule 4.4.1).

## 6. World-data migrations

Today there is no single world version: `gameStore` rows are `key`/`json`; `_migrations` records
only the legacy `data.json` import; each feature migrates its own records at start behind its own
marker (`schemaVersion`, `gasPolicyVersion`, roster `REVISION`, ...), forward-only. The NPC
population has `populationRevision` (old revision = server refuses, reset workflow in
`docs/NPC-WORLD-RESET.md`). Config has `configSchemaVersion`. Nothing refuses a world newer than
the code, and nothing can go back.

The framework adds: a **world-data level** (one integer per LU release, stored in the world and in
every manifest; missing = level 0); **ordered steps** `tools/lu-update/migrations/NNNN-name.js`,
each with a description, a read-only `check` and an `apply` in one transaction, run up to the
package's level (start-time migrations stay; a step is written only when start-time is not safe
enough); a **dry run** of every `check` against a scratch copy; a **refusal** of a world level
above the code's, in `update` and at server start (section 7); and **blockers told up front**
(a population-revision raise is named in the pre-check).

## 7. Windows vs Linux

| Topic | Windows | Linux | One tool covers it by |
|---|---|---|---|
| Paths | `\`, case-insensitive | `/`, case-sensitive | `node:path`, comparing as `worldFilePolicy.js` does; deep-path test |
| Links | junctions | symlinks | `lstat`, recorded, never followed (section 3) |
| Open files | server or antivirus blocks rename | rename works while open | port + lease check, brief rename retries |
| Permissions | rarely matter | owner and mode matter | restore keeps mode; refuse root on a user-owned install |
| Process list | `tasklist` | `ps` | client warning only, never the safety gate |
| Patch binary | `.exe` | ELF | chosen by `process.platform` and `arch` |

**No launcher edits.** The tool adds no hooks to `StartServer.bat`/`Play.bat` and no Linux start
scripts. Instead, one small **server-start guard** (anchored insertion where the server boots)
refuses to start while the update/restore state file says a run is unfinished, or when the
world-data level is above the code's stamp. That covers both systems and the external Linux
launcher. A thin `UpdateLU.bat` / `update-lu.sh` that only calls the Node tool is an optional
extra.

**Linux launcher runtime.** The launcher refuses to start when no market runtime build matches
the source digest (`new-compat.py:364-372`). If an update changes market sources, the tool says
"Run 'Prepare/Verify Runtime Compatibility' in the Linux installer". It never touches
`.evejs-linux-runtime/`. Teaching the launcher this is step 2, with owner approval.

## 8. Step 2 outline: updating EveJS itself

Trigger: a new EveJS release exists **and** an LU release names it. Flow: v1 backup -> full-tree
adapter replaces stock files by the new release's policy -> install matching LU -> migrate ->
verify -> roll back on failure; xeve-patch installs undo and redo the overlay around it. Risks:
stock world migrations run at first start (hence pinning + `undo-update`); the policy file
changes between versions (read the new release's); `.evejs-installed-files.json` must stay
correct; dependency and Rust market rebuilds can fail after the swap.

## 9. Tests, docs, risks

All tests build tiny SQLite files in a temp folder with `node:sqlite` (two or three dummy tables
plus a fake `_persistence_owners`, a fake market file). They never copy or open a real gamestore
or market and never boot a server. Fast lane only, inside the test slice.

**Docs:** player guide "Back up, restore and update" in `packaging/docs/`; operator guide in
`docs/` (manifest format, recovery by hand); pointer from `doc/UPDATING.md`; CHANGELOG entry with
the first package players can use.

**Risks:** large worlds make backups slow and big; a stale lease blocks a run for up to 10
minutes; edited static reference tables may be missed until P1 settles detection; xeve-patch
installs made before the manifest copy need the old package; backups inside the install die with
it (D3).

## 10. Build packages

Each package is one worker's job. "Real machine" = needs the owner's PC or a Windows box, not
cloud CI.

| # | Package | Size | Acceptance rows | Real machine |
|---|---|---|---|---|
| P1 | **Inventory + safety checks.** `tools/lu-update/inventory.js`: policy + LU list, `lstat` walk, size, `statfs` (backup and install drive), shape detection from the five records, stopped-server check (game + market ports, lease row) | S/M | fake install with symlinked `sde`/`data`, legacy source-tree data and settings files: right include/exclude lists, links recorded not followed; open listener on a test market port refuses; active lease refuses, expired passes; low-disk stub refuses; unknown shape and `.git` refuse | no |
| P2 | **backup / list / verify.** Folder + manifest (written last), VACUUM INTO, own-lease release in the copy, `node:sqlite` quick_check + tables, pruning (newest 5 automatic; manual and pinned kept), location setting (D3) | M | round trip hash-equal; corrupted file caught; no-manifest folder refused; lease row inactive in the copy; WAL-only change present in the copy; pruning keeps manual + pinned | no |
| P3 | **restore + server guard.** Safety backup, write beside, verify, rename, delete old; state file for power cuts; server-start guard reading it | M | restore equals start; failure injected at each step leaves start untouched; interrupted run detected and finished; guard refuses during an unfinished run | no |
| P4 | **LU stamp + world-data level + migration runner.** `config/lu-version.json` writers, version compare (both formats), level in world, ordered steps, dry run, newer-level refusal in tool and guard | M | compare table (YYMMDD.N, x.y.z, mixed -> bundle, no stamp -> bundle 0, updatable); steps run in order once; dry run leaves the file unchanged; newer level refused at update and start | no |
| P5 | **Full-tree adapter + `update` + rollback.** Node port of the stock method, settings rules (4.5), `node_modules` set-aside, pinning, `undo-update`, `confirm-update`, market-runtime notice | L | every settings file edited before update still matches after; failure injected at apply, `npm ci`, migrate, verify and inside rollback ends equal to start or stops with backup intact; `undo-update` restores program + data + modules; pinned backup survives pruning | **yes:** one full-tree round trip on the owner's Linux install copy and one on Windows |
| P6 | **xeve-patch adapter.** Keep the release manifest at install (Go), set aside / restore settings around undo, old-package fallback | M | edited `mining.json` no longer blocks; profile values carried; install without kept manifest refuses unless old package given | **yes:** Windows stock+patch round trip |
| P7 | **Docs + messages.** Player and operator guides, `doc/UPDATING.md` pointer, CHANGELOG, optional `UpdateLU.bat`/`update-lu.sh` | S | every refusal names what is wrong, "nothing was changed" and one next step | no |

b23 takes P1-P3 (no world database needed). P4-P7 follow in b24+.
