# Updating an existing LU setup: one command path

For testers, researchers and anyone who runs their own LU folder. This page is the short route.
The details behind each step are in [LU-UPDATE-UPDATE.md](LU-UPDATE-UPDATE.md) (update, undo, recover),
[LU-UPDATE-BACKUPS.md](LU-UPDATE-BACKUPS.md) (backups) and [LU-UPDATE-TOOL.md](LU-UPDATE-TOOL.md) (checks).
Claims are tagged **V** (read in code or a real log, 15 Dec 2026) or **I** (inferred, not run).

What an update keeps: world, characters, market (orders, stock, prices, wallets), your settings and
certificates. What it replaces: the program files the release ships. Nothing is written until a
verified backup exists.

**LU needs a new world. A world already played in plain EveJS cannot be taken over yet; the server stops and leaves it unchanged. Planned for 1.0.4.1.**
A release on a newer EveJS version is not an update: `update` refuses the folder, and the world moves to a new one.

## 0. What you need

- **Node 26.13.1 or a later 26.x** (`package.json` "engines" is `^26.13.1`: below 27). V
- **Run as the user who owns the install**; as root the tool refuses with `RUN_AS_ROOT`. V
- **The servers stopped** (game server and market). No EVE client has to be closed. V (LU-UPDATE-UPDATE.md)
- **Free disk space** for one more backup (the dry run prints the backup folder size and the free space). V
- **A release folder**: an unpacked folder that holds the whole LU tree *and* `config/lu-version.json`
  (the stamp). A plain `git archive` zip has no stamp, so the tool refuses it as "not a complete
  release" (missing files in `releaseMarkers`, `tools/Updater/update-policy.json`). V
  - If you are given a release package with a `.sha256` file: check the checksum, unpack into a NEW empty folder. I (no published LU release download was found in code or docs; ask where it is published)
  - Building one yourself from a commit (what our own kit does, steps P2): V (kit script read, not run; the `stamp.js` flags are I until checked in `tools/lu-update/stamp.js`)
    ```bash
    mkdir <new empty package folder>
    git archive <commit> | tar -x -C <package folder>
    ( cd <package folder> && node tools/lu-update/stamp.js write --release <yymmdd.n> --bundle <n> --commit <commit> --root <package folder> )
    ```
- **Your install folder**: the folder you already play from. It must hold ONE of these markers: `config/lu-version.json`,
  `_local/lu-install/install.json` or `_local/living-universe-direct-deploy/install.json`, and its
  `config/version.json` EveJS version must equal the release's. Otherwise the tool refuses with
  `TARGET_KIND` / `TARGET_VERSION` and changes nothing. V (`tools/lu-update/linuxConf.js:170-190`)
  - Folders made by the LU launcher (piece P8, shipped in this update) are accepted by the receipt
    `.evejs-lu-prototype-install.json` (the launcher's own receipt for this folder; a copied folder is not accepted). Without that receipt the tool refuses them as `TARGET_KIND`. I
- **Do not set `EVEJS_DATA_ROOT` or `EVEJS_GAMESTORE_DATA_DIR`** in the shell that runs the tool: the tool
  refuses with `DATA_ROOT_OVERRIDE` because the world would be outside the install. V

An install older than the tool has no copy of it. Always run the tool from the NEW release folder and
name your install with `--install`. Never run an update from an older release's tool. V

## 1. The commands

All commands are `node <release>/tools/lu-update.js <command> --install "<your install>"`.
Inside an install that already has the tool you can write `node tools/lu-update.js <command>`.

| Step | Command | What it does | Prints (last lines) | Time (real, see 3) |
| --- | --- | --- | --- | --- |
| 1 Precheck / dry run | `update --install <install> --dry-run` | Changes nothing. Checks install shape, servers stopped, stamps, versions, world and market contracts, disk space. Shows the plan. | `Update LU a -> LU b`, file counts, settings kept, `World steps: ...`, the backup folder size and free space, `Plan hash <sha256>`, `Dry run: nothing was changed.` | 22 min measured BEFORE the fast path (V); now faster, not re-measured (I) |
| 2 Update | `update --install <install> [--yes] [--label <text>] [--expect-plan <hash>]` | Asks "Continue? (y/n)" (`--yes` skips). Takes a verified `pre-update` backup, puts in the server guard first, then the files, then world/market steps if any, then the stamp. A failure puts every file back. `--expect-plan <hash>` (fw5 piece D) refuses `PLAN_CHANGED` unless the plan that runs hashes to exactly the value a dry run printed, so a script binds its approval to the executed plan. Every step is timed (see 3b). | `Backed up to .../_backup/lu-data/<ts>-pre-update.`, `Files: n new, n changed ...`, `LU <release> files applied. Waiting for verified Game startup.`, `Steps: checked ... ms, ... (wall N s).`, `To go back: 'node tools/lu-update.js undo-update'.` | 71 min measured BEFORE the fast path (V); now faster, not re-measured (I) |
| 3 Start | start the Game server and market normally | The first start writes a readiness receipt for the exact upgraded world. | (server log) | ~6 min to game ready (V) |
| 4 Check | `status` | Shows an unfinished run, the update waiting for confirmation, startup readiness, backup size, free space, whether the market program must be rebuilt. | message lines; exit 1 when a run is unfinished | seconds |
| 5 Confirm | `confirm-update` | (A fast-class update confirms itself after a good first start, see 1b.) Checks the receipt, then releases the pinned pre-update backup and old `node_modules`. | `Update confirmed. <backup> is now an ordinary backup ...` | seconds |
| Undo | `undo-update [--backup <name>] [--yes]` | Takes a `pre-restore` safety backup of the current data, puts the pre-update data, program files and `node_modules` back. Everything played since the update is only in the safety backup. | `Safety backup of the played data: <name>.`, `Back to LU <release> as it was before the update. Everything played since the update is lost; it is kept in backup <name>.` | minutes (I) |
| Recover | `recover` | Finishes or undoes a run that was cut off (power cut, kill). The server will not start until it is done. | `The cut-off update was undone: every file is back as it was before it.` / `The cut-off update had already finished its work. It is complete now.` / `Recovered: <action>.` / `Nothing to recover.` | seconds-minutes (I) |
| Market | `build-market` | Verified native market build when market sources changed and no ready-built program could be installed (Rust needed). Linux with the compatibility helper: run the command `status` prints; a new, copied or moved folder still needs Prepare/Verify Runtime Compatibility there. | `Market program ...` | minutes |
| Backups | `backup`, `list`, `verify [<backup>]`, `restore <backup>`, `backup-folder <folder>`, `prune --unfinished` | Manual backups and restores of data. `backup-folder` adds a second copy of every backup on another disk (use it). | | |
| **Repair** | `repair [<release>] --install <install> [--dry-run] [--yes]`, `undo-repair [--backup <name>] [--yes]` | Shipped in this update (piece P5). Run from the MATCHING release (same release AND commit as the install's stamp; else `PACKAGE_MISMATCH` / `NO_STAMP` / `NO_MANIFEST`); it is not "re-download the newest". Re-verifies installed program files against the manifest: changed or missing files are restored, extra files are listed and left alone, a folder where a file belongs is refused (`PATH_IS_FOLDER`). Never opens world or market. Needs servers and launcher stopped (`SERVER_RUNNING` / `LAUNCHER_RUNNING`) and no unfinished run. Backup of replaced files: `_backup/lu-repair/<name>/` (files + `repair.json`), NOT `_backup/lu-data`. No confirm step. `undo-repair` puts the replaced files back (refused `REPAIR_STALE` if they changed since). On a folder made by the LU launcher, repair and `undo-repair` keep the launcher's install receipt consistent: repair rewrites it only when it no longer matches the setup script, and `undo-repair` puts the exact pre-repair bytes back. Do not run `update` with the same release as a repair (not tried, not supported). | `N changed, N missing, N extra.`, per-file lines, `Repaired N file(s). The replaced files are saved in <dir>; 'undo-repair' puts them back.` / `Nothing to repair: every file the release installed matches the package.` | not measured |
| **Hot apply** | `update --require-fast --install <install>` (the old `hot-apply` command is still shipped and `node tools/lu-update.js hot-apply` routes it; see 1b) | One path now (fw5 combined): a small fix is a FAST-class `update`. `--require-fast` refuses `FAST_REQUIRED` (exit 2, nothing written, even with `--dry-run`) when the update would not be fast, so a small fix never turns into a full run by surprise. The fast class takes the same byte snapshot, pins it and checks the first start, as in 1b. The old `hot-apply` command keeps its own allow-list and its own manual `confirm-update`; it is not retired yet. | `Update class: fast (...)` | see 3 |

The order is always 1, 2, 3, 5. Do not skip 1: it is the only step that tells you what will change, and
it refuses with a clear message before anything is written.

## 1b. The one fast `update` path, end to end (fw5, combined branch)

Claims are tagged **V** (read in code or in a gate row of the combined branch, 15 Dec 2026) or **I** (inferred, not run). The
5-minute target was **not measured on the combined branch**; the timed rehearsal on a copy of the 10k world comes after game-off (I).

**One command, two classes.** `update` decides the class itself and prints it in the plan:
`Update class: fast (no world or market change; ...)` or `Update class: full, because <reason> (about N min)`. No separate dry
run is needed for the fast class: the plan, the refusals and the confirm all happen inside the run before anything is written; scripts
bind to the approved plan with `--expect-plan <hash>`. V (`fastUpdate.fastClass`, rows A1-A13, D1)

**What is the fast class.** Every one of these holds, else the full path runs unchanged and names the reason: no pending world or
market step; no save conversion or writer-baseline adoption; a world with its identity row, at the release's data level; the
saved-world contract and the EveJS version equal the release's; the moon composition pack present (or no generator); no store left
with an unresolved `-journal`. Changed server packages and a changed market program are fast **only** when the release carries a
matching prebuilt set (below); without one the update is full and runs `npm ci` / asks for the market rebuild as before. V

**What the fast class does.**
1. Writes the run state first (from then on the server start guard and the market fence refuse every writer), no lease, no fence rows.
2. One byte snapshot of every data file into `_backup/lu-data/<ts>-pre-update/` (SQLite mains copied **with their `-wal`**; sha256 on
   the copy stream; each source's stat before and after; a source that changed while it was copied aborts the run), pinned.
3. Verifies the snapshot, starts the read-only `quick_check` of world and market and the saved-population check in the background.
4. Applies the release's files (guard first), then swaps the prebuilt server packages (step `node-modules`) and the prebuilt market
   program (step `market-binary`) when the plan needs them. The old trees and binary ride the backup, so undo restores them.
5. Checks every written file's sha, the removed files, the stamp, and that each changed `.js` compiles; proves the world and market
   files are byte- and stat-identical to the snapshot; waits for the background checks. Any red puts the program files back,
   exits 1 and changes nothing. A cut-off run is finished or undone by `recover`.
6. Leaves a pending receipt that carries the world file's fingerprint (inode, size, times, sha256, `-wal` sha256). The world and
   market are **never written** by this class. V

**First start, automatic rollback, automatic confirm.** The first normal start is the verification:
- The start guard compares the world file with the fingerprint **before the store opens** (stat equal: trusted; stat differs: re-hash;
  bytes differ: the server refuses to start with `WORLD_CHANGED_SINCE_UPDATE`, no write). V
- A detached watcher (`first-start-watch`, spawned by the guard, so it works with every launcher) follows this start.
- **Red start** (positive evidence only: exit before ready with a non-zero code and no user stop, ready refused, or an uncaught
  exception before ready): once the process is gone the watcher runs `undo-update --auto-red` (the fast undo; a safety backup of
  the current data is taken first) and `status` shows `rolled-back-red-start`. A start with no exit record (kill -9, power cut) is
  "unknown": never rolled back automatically; start again or run `undo-update`. Never after ready, never after `confirm-update`,
  never twice for one start. V
- **Slow start** (the AI pilots are not up within 2 minutes, or their saves are still writing): nothing is refused; the start is checked once the pilots are up and saved (the game can stand still while it is checked: about a minute on a normal PC, several minutes on a very slow one, and more than once), and if you stop the server before that the update stays pending and the next start checks it. But a fast update whose start is still not checked after 15 minutes (or 3 times the last start) and is then stopped IS undone, and what was played is in the safety backup. On a very slow PC a save that hangs for over a minute counts as an error, and an error undoes a fast update that is not confirmed yet. V
- **Green start** = ready receipt published AND (the server is still up 10 minutes after ready, or it stopped cleanly after ready).
  The watcher then runs `confirm-update` itself (`--auto`), releases the pin and writes one `update.log` line naming the backup.
  If the watcher died (reboot), the next `status` or `update` catches up with the same check. A crash after ready is never rolled
  back automatically: `status` names the backup and the undo command. V
- **Undo window:** `undo-update --backup <name>` also accepts an auto-confirmed fast backup while it is the newest pre-update
  backup and no later update ran. V

**Prebuilt server packages and market program (release side).** A release carries `prebuilt/manifest.json` (`lu-prebuilt.v1`) with
the server packages built by `npm ci --omit=dev` and the market binary built by `cargo build --release --locked`. Build them with
`node tools/lu-update/make-prebuilt.js --release <release folder> --source <clean checkout of the release commit>`; npm ci runs
in the **clean checkout** (`--source`), never inside the release folder, so the package carries `prebuilt/node_modules/` and no
`node_modules` of its own (the manifest-less step is refused: `--only market` needs no `--source`). An update uses them only when the
manifest matches this install (lockfile sha256, platform, arch, Node ABI; market source digest and capability probe; Linux market only)
and verifies every installed file against the manifest. V

**The prebuilt market program in the public release (from 1.0.2).** The package carries one for **Linux x86-64** only
(`prebuilt/market/linux-x64/market-server`, licences next to it), needing glibc 2.34 or newer (Ubuntu 22.04, Debian 12 or later). You need no Rust
for it. It is installed when an update changes the market sources, and also when the program in your folder is missing or not verified for
it (never built, built with plain `cargo build`, folder copied or moved, an older build record). A verified program is left alone; 1.0,
1.0.1 and 1.0.2 have the same market sources. With the Linux launcher (evejs-linux-launcher.sh) a new, copied or moved folder still needs
Prepare/Verify Runtime Compatibility as before. If the file is damaged, is for another system or does not start on yours, the update still
goes through and tells you to build the program locally as before (`build-market`, Rust needed). **Windows:** no prebuilt binary; the
next server start builds or rebuilds it (Rust needed: `tools\InstallRustForMarket.bat`).

**When the full path is used.** A world or market step is pending; the data level or contract or EveJS version changes; the
saved-world has no identity row yet; the moon pack must be made; changed packages or market sources with no matching prebuilt set; an
unclosed `-journal`. The plan says which. The full path keeps the VACUUM backup, the audits and the manual first-start confirm of
sections 1-5. V

**Not done / not measured here.** The retirement of `hot-apply` and its allow-list; the timing of the combined path on the 10k world;
a real first start on a real install (the rows drive the watcher and guard with fakes and real files). I

## 2. What is backed up, where, and for how long

- **Where:** `<install>/_backup/lu-data/<yyyy-mm-dd_hhmmss>-pre-update/`. V
  Inside: `manifest.json` (sha256 of every file), `data/` (world, market, characters, certificates,
  taken with a consistent copy), `program/` (every program file the update overwrites or deletes,
  the old stamp, the installed-files list, launcher receipts), `modules/` (old `node_modules` when
  `npm ci` ran), `update.log` (the details of the run). V
- **Pinned:** the pre-update backup stays until `confirm-update`. A failed first start keeps it and
  blocks the next update. V
- **Kept after that:** the 2 newest `pre-update` backups and the 2 newest `pre-restore` backups; the keep rule never counts pinned (unconfirmed) backups.
  Backups you take with `backup` are never removed by the tool. Every removal is printed with its size
  and written to `update.log`. V
- **Second copy:** `backup-folder <folder>` copies every new backup to another disk too (do this; the
  install's own disk may be the one that fails). V A fast-class update makes this copy right after the
  apply (its own `second-copy` step; the byte snapshot's `-wal` files are copied and verified too). If it
  fails you get a warning and the pre-update backup stays pinned: `confirm-update` (also the automatic
  one) retries the copy and will not release or prune the primary until a second copy verified.
- **Size:** about 3.5 GB for one pre-update backup on the owner's install; the whole backup folder was 10.4 GB. V
- **Not backed up:** logs (unless `--with-logs`) and files outside the install.

## 3. Time: what is measured and what is not

Measured on the owner's real install on 15 Dec 2026 (log `update-u261210-run-20261215-012432.log`,
BEFORE the fast path): dry run 22 min (01:24:57 to 01:47:07), update 71 min (01:47:08 to
02:58:28), game ready 337 s after the start. V
The dry run and the update spend most of their time in the world audits and the backup copy of a
10 GB world. A new setup with a small world is much faster. I
The fast path (framework piece P1, merged to dev as #784 on 15 Dec) makes four checks cheaper. A dry run of an update that only changes program files
(no world step, no market step, no save conversion) is now plan-only: it reads and trials the data but copies nothing. The review estimated about 7 min
saved on the dry run and about 13 min on the update. **Measured on a copy of the owner install (15 Dec 2026):** the update before the fast path took 99.1 min (dry run 27.9 + update 71.2); with the fast path 33.2 min (dry run 4.6 + update 28.6), which is 66% less. The old tool ran 13 world audits, the fast path 3; each audit takes 5.6-8.0 min and is CPU-bound (it does not get faster with more disk speed). The review's estimate was 6-8 min too low because the backup and file work outside the audits costs about 14 min in both. An update with a world step
still runs the full rehearsal and takes as long as before.
The goal of the update framework (about 5 min for a files-only fix, about 10 min for a normal update) is **not met yet**
(owner goals 1; hot-apply above is the route for the 5 min case).

## 3b. Watching an update run: step timings and the progress file

Both shipped in this update (fw5 piece D). V (code: `tools/lu-update/update.js`, `tools/lu-update/progress.js`).

- **Step timings.** Every step marker the update passes is timed. The result carries
  `steps: [{ step, ms }]` (one entry per marker, `apply-file` once per file, closed by a `finished`
  tail) plus `wallMs`, and update.log gets one line:
  `Steps: checked 344 ms, preparing 2100 ms, backed-up 276800 ms, apply-file x67 45120 ms, ... (wall 2890.1 s).`
  The ms values sum to the wall time (the same clock, so the table is the measurement source for
  update-time work; `--json` prints the raw array for scripts). The timer takes any step name: the
  fast update class (fw5) adds `node-modules` (prebuilt server packages) and `market-binary`
  (prebuilt market program) markers through the same path. V
- **Progress file.** While the update runs, `<install>/_backup/lu-data/.lu-update-progress.json`
  exists and names `op`, `phase`, the current `step` and `stepInfo` (the file being applied, when
  applicable), `startedAt` / `updatedTs`, the plan hash, the backup path once known, and the steps
  so far. It is rewritten atomically (temp file + rename) on every step, so reading it never shows a
  torn write, and it is removed when the run exits — ok, refused or failed. One still there with an
  old `updatedTs` means a run was cut off (power cut): run `status` / `recover`; the next run
  overwrites it. Watching it is optional; nothing in the update waits on it. V
- **One run for scripts.** A kit or launcher does not need the separate dry run: run
  `update --dry-run --json` once (nothing is changed), read `planSha256`, then run
  `update --install <install> --yes --expect-plan <that hash>`. The run refuses `PLAN_CHANGED`
  (exit 2, nothing changed) when the plan it is about to execute is not the approved one, and
  checks the hash AGAIN at write time, so a release whose files changed after approval is refused
  even when its stamp and migration steps look the same (PACKAGE_CHANGED alone checks only stamps
  and step pins). What the hash binds: the plan summary (file lists, settings carried, world/market
  steps), the release's stamp (release, bundle, commit, versions) and the sha256 of every file the
  plan writes (add, replace, carry), so swapped bytes under the same names change it. It does not
  cover files the plan leaves alone. Only `update` takes `--expect-plan` (the equals form
  `--expect-plan=<hash>` works; `install`, `repair`, `undo-update` and the rest refuse it). The plan hash is printed in every plan (`Plan hash <sha256>`). V

## 4. Rolling back

1. Anything refused or failed before the files changed: nothing to do, the message says "Nothing was changed."
2. The run failed or was cut off: `status` names it; run `recover`. The tool puts every file back from the
   backup, or finishes if the work was already done. If the tool itself cannot run, the by-hand steps are
   in [LU-UPDATE-UPDATE.md](LU-UPDATE-UPDATE.md#recovery-by-hand).
   2b. A repair went wrong (piece P5): `undo-repair`.
3. The update worked but the game misbehaves: before `confirm-update`, run `undo-update`. After
   `confirm-update` the backup is an ordinary backup: `restore <backup>` puts its data back (a safety
   backup of the current data is taken first), and the program files come from the previous release.
4. Never start an older build on a newer world: an older build does not refuse it, it quietly resets
   parts of the economy and the AI pilots. Use `undo-update`, not a downgrade. V (guide 71)

## 5. Exit codes

`0` done. `1` the run failed (also when it put everything back) or stopped and needs `recover`;
for `status`, a run is unfinished. `2` refused, nothing changed. `--json` prints the whole result as one JSON line
on stdout (field set not yet fixed, see the launcher spec). V (`updateCli.js` exitCodeOf)

## 6. Which of our kit's steps are tool steps (input for a later "kit-lite")

Our own install kit (`update-u261210.sh`) wraps the tool in about 25 steps. Most are owner-folder
rules that only matter to us. Some are things any user needs and the tool should do itself.

| Kit step | What it does | Class |
| --- | --- | --- |
| P0 frozen-set sha256 check, `PINS.env`, GO / coord / owner words, rehearsal and undo-test PASS files | Pins and approvals of our process | OWNER-ONLY |
| P1 commit is installed commit + N, "save/update-tool files changed since", receipt fix present | Release governance (what we ship) | OWNER-ONLY |
| P2 build package: `git archive` + `stamp.js write` + file-count check | Makes a release folder | TOOL (a `make-package` command; today a documented recipe, see 0) |
| P3 carry simulation of the two carried settings files | Preview of what `update` already prints | TOOL (already in the plan; kit copy can go) |
| P4 flips scan: new default-ON keys arrive pinned `false` in a boot-filled `config/xeve.json` and need an explicit flip before the first start; keys the new schema dropped must be removed | Per-release settings changes | TOOL (a release-carried `flips` list the update applies and prints; none ships yet. For 1.0 run `python3 -I tools/lu-update/set-corp-ops-on.py <install> --add-missing` after the update and before the first start, see LU-UPDATE-UPDATE.md) |
| P4b / S6b native market binary check before and after | Market program proof | TOOL (`status` / `build-market` cover part of it) |
| S1 guard: no EVE client, no HOLD file, 0 processes, 0 ports | Our "owner is playing" rule | OWNER-ONLY for client/HOLD; processes, ports and leases are already TOOL (refusals `SERVER_PORT_OPEN`, `MARKET_PORT_OPEN`, `LEASE_ACTIVE`) |
| S1 slot locks, memory caps, IO-quiet wait | Our test-machine discipline | OWNER-ONLY |
| S2 off-disk copy of store and market files to the Storage disk | Second backup | TOOL (`backup-folder` does it; kit-lite sets it once) |
| S2c a previous update still waiting for `confirm-update` | Precondition | TOOL (already refused as `PREVIOUS_UPDATE_PENDING`; kit copy is a duplicate) |
| S3 dry run compared with the rehearsal's plan | Rehearsal discipline | OWNER-ONLY |
| S4 prune guard (what the release tool would prune) | Backup safety | TOOL (already part of the plan's backup size and keep rule) |
| S4 `update --yes` | The update | TOOL |
| S5 player settings byte-exact before and after | Proof settings survived | TOOL (the update should print "your 5 settings files unchanged" itself) |
| S5f xeve.json flips | See P4 | TOOL |
| S6 `evejs-linux-lu-compat.py prepare` (Linux market program) | Linux next step | TOOL (print as the next step; run it with `--yes`) |
| S7 boot check, error classification against a pinned bar | Our acceptance of a boot | OWNER-ONLY (the tool's own part is `status --json` `startup.ready`) |
| S7c `confirm-update` | Release the backup | TOOL |
| S8 old folder metadata unchanged | Our protected old folder | OWNER-ONLY |
| S9 install record | Our paperwork | OWNER-ONLY |

V for the step list: `update-u261210.sh` STEP markers (P0-P4b, S1-S9, C1-C4, U1-U2, R1, A1-A2, X1). The class column is a proposal (I).

### Kit-lite with the one-run CLI (owner-only notes, fw5 piece D)

With `--expect-plan`, the timings and the progress file (section 3b), a kit-lite around `update`
keeps only the steps that are genuinely ours:

1. **Ours:** the "owner is playing" guard (no EVE client, no HOLD file) and the slot / IO-quiet
   discipline of the machine the rehearsal runs on. Everything else in old S1 is already a tool
   refusal (`SERVER_PORT_OPEN`, `MARKET_PORT_OPEN`, `LEASE_ACTIVE`).
2. **Once per install:** name the second-copy disk with `backup-folder <folder on another disk>`;
   the tool copies every new backup there (old S2). V
3. **The approval:** `update --dry-run --json` (or a rehearsal's log) gives `planSha256`; then
   `update --yes --expect-plan <planSha256>` runs exactly that plan or refuses `PLAN_CHANGED`. The hash binds the plan summary, the release stamp (commit) and the bytes of every file the plan writes.
   The kit's own plan comparison (old S3) can go: the tool now binds the approval at write time. V
4. **Watching:** read `_backup/lu-data/.lu-update-progress.json` instead of tailing the terminal;
   it is gone when the run exits. The `Steps:` line in update.log is the timing record. V
5. **Still ours:** the per-release settings flips (P4) until a release-carried flips list ships,
   and the boot acceptance (old S7) for full-class updates. V
6. Everything the update itself does — backup, verify, guard-first apply, keep rule, receipts,
   undo — was always tool work; a kit-lite never reimplements it. V
