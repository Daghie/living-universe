# Install and updates: technical reference

Plain-words page: [install and updates](../guide/71-install-and-updates.md). Full file list: [file index](90-file-index.md).

> Stale (early Dec 2026). For the current update tool read docs/LU-UPDATE-UPDATE.md, LU-UPDATE-HOWTO.md and docs/LU-UPDATE-AGENT-GUIDE.md; keep this page as history.

- **Baseline:** b4252629, the installed b20.1. Settings defaults on this page were re-checked against bundle 27 (`696a1919`) on 18 Nov 2026.
- **Source:** code and install-record reading, 6 Nov 2026; 6 claims sampled against the code and install record, including the seeded-settings verify bug; all were correct.

## Update after the report

On 6 Nov 2026 the LU launcher helper `8427f65e` was swapped into the b20.1 install, and applying it is an owner rule for all future installs (`internal-docs/INTERNAL-RULE-lu-launcher-helper-20261106.md`). So the report's "launcher may still reject LU" gap below is superseded. Source: coordinator cd4255ce; the folder itself was not read.

## Second-pass corrections and additions

From the second-pass audits (`reports/second-pass/gap-a.md`, `gap-b.md`, `gap-c.md`), re-checked against the code at an earlier commit. The first-pass report below is unchanged; where this section disagrees with it, this section wins. Fold-in table: `reports/second-pass/fold-in.md`.

| Topic | Addition or correction | file:line |
| --- | --- | --- |
| Repair behaviour | Repair overlays patch-owned files, logs every file whose installed hash differed ("any edits to them are gone"), and for seeded files writes only if missing, logging those as re-seeded. State root `_local/x-eve-patch` (`InstallRootName`, `StateSchemaVersion` 2). The "installer verify refuses edited settings" claim stays **unverified**: no Go toolchain was available for the second-pass test. | `packaging/internal/installer/repair.go:55-112`; `packaging/internal/installer/common.go:23-26` |

## LU Standard Market v1 (sealed 8 Nov 2026)

| Topic | Fact | Source |
| --- | --- | --- |
| Rule | Every LU install or market reset uses the latest sealed Standard Market version; no generated or bare seed. Owner-approved changes make v2+ with a change-log entry. | owner rule 7 Nov 2026; `<workspace>/internal-docs/standard-market/README.md` |
| v1 content | Owner-approved (7 Nov) pre-bundle-21 b20.2 market (R2 restore) run on `e28b3cb4` (daemon 6e8bf404); orders stripped: 78,230 stocked seed sells (73,041 skillbook + 5,189 other), 37 regions; `seed_stock` 817,437 rows; carries the `starter_seed_removal` marker. | `<workspace>/internal-docs/standard-market/v1/MANIFEST.md`, `manifest.json` |
| File | Cold `market.sqlite` (no -wal/-shm, mode 0400), 293,535,744 B, SHA-256 `9b1042cd6f06e48350f22d0db2363c9a9c0bba062903cfd35d6970a64f977099`. | `v1/SHA256SUMS` |
| Fresh-world limit | Resets of existing worlds work with the bundle 21 daemon. A fresh install needs a market-server with the marker check of commit `1f72b535` (not in the installed build): older daemons answer `database_in_use` and the starter vendor is skipped. Also needs `livingEconomyLocalPricing` not off (default auto). | `v1/MANIFEST.md`; `git merge-base --is-ancestor 1f72b535` false for `e28b3cb4` and `35c4d037` |

## Bundle 22 additions and corrections (installed 9 Nov 2026)

Code `6a309ae6` (bundle 22 stack), installed on a fresh owner world on 9 Nov 2026 with LU Standard Market v1 and NPC restock on. Sources: `reports/second-pass/bundle-22-report-A.md` and `-B.md` (LU Docs bundle 22 Specialists, read from git objects); 14 numbers re-checked by the Docs Orchestrator, all correct. Where this section disagrees with older text on this page, it wins.

| Topic | Fact | file:line |
| --- | --- | --- |
| Fresh-world install | Bundle 22 installed on a fresh owner world on 9 Nov 2026 (old world backed up first) with Standard Market v1; v1's fresh-world limit is resolved (`1f72b535` merged). | bundle 22 install record (installer folder in the workspace) |
| Save rollback | Tested rollback = `EVEJS_PERSISTENCE_DIRECT=0` + `EVEJS_DURABLE_FENCE_QUEUE=0`; bundle 21 code needs the pre-install backup (capsuleerRecoveryState). | bundle-22 report A, A2 section |

## EveJS 261108.1 install (10 Nov 2026)

| Topic | Fact | file:line |
| --- | --- | --- |
| 261108.1 fresh-world install | Code `5e1ab913` installed into a new owner game folder on stock EveJS 261108.1 (launcher v1.19) on 10 Nov 2026: stock state backed up first, overlay matches the git tree exactly, fresh world seeded with Standard Market v1, NPC restock, phantom buy orders and station trading on; belt reset at startup and organic high-sec incursions are on through the shipped config. Servers left stopped after a server-only boot; install checks green. | 261108.1 install record (installer folder in the workspace) |

## EveJS 261115.2 port (16 Nov 2026, installed the same day)

| Topic | Fact | file:line |
| --- | --- | --- |
| New stock base | LU is carried onto stock EveJS 261115.2 (`stock-261115.2`, the release zip byte for byte; normalised as `upstream-eol-normalised` 303d71d3). Worlds and markets carry over: no market daemon or database layout change; two new save tables appear at first start. | `docs/changelog/evejs-261115.2.md`; `config/version.json` |
| Port pins | `CURRENT_STOCK` 261115.2 and the new tag in `TAGS`; `verify-config.js` `STOCK_KEY_COUNT` 186 (`serverHealthWindowEnabled` is the one new stock setting); `verify-merged.js` `BASELINE_REV` 303d71d3, so the flatten check counts endings against the tree the port merged. | `tools/xeve-port/paths.js:55`; `tools/xeve-port/verify-config.js`; `tools/xeve-port/verify-merged.js` |
| Installing it on Linux | An update onto this code moves the EveJS version, so the update tool says the market program must be rebuilt (see Market program after an update below). | `tools/lu-update/marketProgram.js` |

## Bundle 23 additions: update, backup and restore tool

| Topic | Fact | file |
| --- | --- | --- |
| Entry point | `node tools/lu-update.js <command> [--install <folder>]`; commands `backup [--label] [--with-logs]`, `list`, `verify [<backup>]`, `backup-folder [<folder> \| --off]`, `restore <backup> [--yes]`, `status [--json]`, `recover`, `update [<release>] [--dry-run] [--yes]`, `undo-update [--backup <name>] [--yes]`, `confirm-update`, `prune --unfinished [--yes]`, `moon-pack`. Node only, same on Windows and Linux. | `tools/lu-update.js`; `tools/lu-update/updateCli.js` |
| Backup and restore | Backups go to `_backup/lu-data/` (optional second folder). Restore takes a safety backup first, swaps the data in and puts every file back on failure; a cut-off restore blocks the server start until `recover`. Keep rule: the current `pre-update` backup is pinned until `confirm-update`; then the 2 newest unpinned `pre-update` and 2 newest `pre-restore` stay (`KEEP_PER_KIND`); manual backups, the newest verified one and unfinished folders are never removed automatically; each removal is printed with name and size and logged in `_backup/lu-data/update.log`; `status` and the update plan show backup size and free space. | `tools/lu-update/backup.js`, `restore.js`, `state.js`, `guard.js`; `docs/LU-UPDATE-BACKUPS.md` |
| Update | Run from the new release with `--install`: full backup, program files swapped, world, market and settings kept; failure puts every file back; `undo-update` returns to the pre-update backup, `confirm-update` unpins it. | `tools/lu-update/update.js`, `fullTree.js`, `worldLevel.js`; `tools/lu-update/migrations/README.md`; `docs/LU-UPDATE-UPDATE.md` |
| Market program after an update | Read-only check: when the update changes `externalservices/market-server/` sources (`src/`, `crates/`, `Cargo.toml`, `Cargo.lock`, `build.rs`), or on Linux changes the EveJS version (the launcher ties its build to it), the plan and the end-of-update text say the market program must be rebuilt and name the command; `status` prints `Market program out of date` until rebuilt (Linux: no launcher build for the source digest, or a build made for an older EveJS; Windows: `target/release/market-server.sources.sha256` differs from the source digest; otherwise `target/release` older than the sources), also after `undo-update`. Never built by the tool; since 1.0.2 a release's prebuilt Linux x86-64 binary is installed when the sources changed or the installed program is not verified for this folder. V0nCleef's launcher accepts the ready-built program at once; the Linux launcher (`evejs-linux-launcher.sh`) accepts it when its `market-builds` cache already existed, and in a new, copied or moved folder it still asks for Prepare/Verify Runtime Compatibility as before (to be improved in a later version). Commands: Linux launcher `evejs-linux-lu-compat.py prepare`, Windows none (the LU start `tools/ServerStack/EnsureMarketServer.ps1` rebuilds by itself; Rust needed, takes minutes), other `cargo build --release --locked`. | `tools/lu-update/marketProgram.js`; `tools/lu-update/update.js`; `server/tests/luUpdateMarketProgram.test.js`; `docs/LU-UPDATE-UPDATE.md` |
| Moon composition pack (#514) | When `_local/gameStore/moon-compositions.json` is missing, `update` (after its commit) and `moon-pack` run the install's `tools/moon-data/generate-moon-composition-pack.js --if-missing --out <pack>` with `EVEJS_GAMESTORE_DATA_DIR` = `_local/gameStore/data`, as stock Setup does; about 57 MB in about 6 seconds in real runs. An existing pack is kept. A failure in `update` is a warning naming `moon-pack`, not a rollback. No static data: the plan says so, `moon-pack` refuses (exit 2). | `tools/lu-update/moonPack.js`, `update.js`, `tools/lu-update.js`; `server/tests/luUpdateUpdate.test.js` (#514 rows) |
| Safety check | `node tools/lu-update/inventory.js` lists what a backup would take and refuses while a server, the market or a lease is active, or space is short. | `tools/lu-update/inventory.js`; `docs/LU-UPDATE-TOOL.md` |
| Version stamp | `config/lu-version.json` records the LU release, bundle and world-data level; `node tools/lu-update/stamp.js` writes and shows it. | `tools/lu-update/stamp.js`; `docs/LU-UPDATE-STAMP.md` |
| Telemetry trim step | `node tools/lu-update/trim-telemetry-snapshots.js <store>/gamestore.sqlite --keep N [--dry-run]` cuts the saved telemetry row (1,008 to 24 snapshots) offline before a new folder's first start. It only runs on a new owner folder named `EveJS <version> with LU <release>` whose version equals the tool's own stock version (so an older play folder is refused by name). It refuses (exit 2, no stack) while another process holds the store's persistence lease, including when the lease shows up while the runtime loads (the runtime's module load reads the store before the explicit lease check). | `tools/lu-update/trim-telemetry-snapshots.js` |

## Bundle 24 additions: update tool

| Topic | Fact | file |
| --- | --- | --- |
| Backup left pinned by a cut-off update | A `pre-update` backup pinned while no update waits for `confirm-update` is named by `status` with its size; `recover`, `confirm-update` and the next update unpin it (on screen and in `_backup/lu-data/update.log`); unpinning deletes nothing. | `tools/lu-update/update.js`, `backup.js`; `docs/LU-UPDATE-BACKUPS.md` (Pruning) |
| Keep rule after undo | `undo-update` unpins the backup it went back to and applies the keep rule again, so 2 `pre-update` backups stay, not 3; each removal is named. When the version it went back to has no copy of the tool, the last line names the release folder's tool (`node "<release>/tools/lu-update.js" list --install "<install>"`). | `tools/lu-update/update.js`; `docs/LU-UPDATE-UPDATE.md` |
| Sizes and leftovers | `list` shows each backup's whole size on disk. A command that changed nothing leaves no empty `_backup/` folder. A restored world or market is often much smaller (`VACUUM INTO` drops free pages; real test: market 293 MB + 34 MB `-wal` before, 130 MB after). | `tools/lu-update.js`, `tools/lu-update/backup.js`; `docs/LU-UPDATE-BACKUPS.md` |
| Market program digest on Windows | `status` accepts the source digest in code-unit order and in PowerShell's culture order (`Sort-Object FullName` sorts `phantom_buy_tests.rs` before `phantom_buy.rs`). | `tools/lu-update/marketProgram.js`; `docs/LU-UPDATE-UPDATE.md` |

## 1.0.2 additions and corrections

Facts below cite a 1.0.2 build; the rest of the page keeps the versions it names.

| Topic | Fact | file |
| --- | --- | --- |
| Dry run | Writes nothing into the install; reads private database copies, only looks at the run lock. Too little space: not a refusal, the parts needing a database read "not checked in a dry run". New refusals `DRY_RUN_COPY_FAILED`, `DRY_RUN_STORE_CHANGED`. `hot-apply --dry-run` and `migrate --dry-run` still open the live world. | `tools/lu-update/dryRunView.js`, `update.js:686-687` |
| Settings carry | Retired keys in `evejs.config.x-eve.json` are kept; only a key that is neither known nor retired is dropped; an unchanged file stays byte for byte. | `tools/lu-update/fullTree.js:297-320` |

## Evidence for the guide page

Evidence, matching the numbered points:

- 1: `packaging/docs/INSTALL.md:47`; `packaging/internal/installer/install.go:91`; `packaging/internal/cli/cli.go:45`; `internal-docs/reviewers/installer/INSTALL-RECORD-b4252629-20261106.md:17`, `:22`, `:24`.
- 2: `internal-docs/reviewers/installer/INSTALL-RECORD-b4252629-20261106.md:23`, `:33`, `:37`, `:50`.
- 3: `internal-docs/INTERNAL-RULE-market-seed-on-install-20261106.md:5`; `internal-docs/reviewers/installer/INSTALL-RECORD-b4252629-20261106.md:27`, `:44`, `:48`. The order/history qualification is a limit on what these byte-copy receipts prove.
- 4: `internal-docs/INTERNAL-RULE-market-seed-on-install-20261106.md:7`; `internal-docs/reviewers/installer/INSTALL-RECORD-b4252629-20261106.md:5`.
- 5: `internal-docs/reviewers/installer/INSTALL-RECORD-b4252629-20261106.md:7`, `:56`, `:64`.
- 6: `packaging/internal/installer/install.go:37`, `:204`; `packaging/internal/installer/uninstall.go:38`; `packaging/internal/cli/cli.go:45`; `internal-docs/reviewers/installer/INSTALL-RECORD-b4252629-20261106.md:33`, `:39`, `:42`. The generic update sequence is an inference from the command set and refusal rules, not a tested upgrade here.
- 7: `docs/PORTING.md:8`, `:28`, `:41`, `:62`, `:268`; `packaging/internal/installer/install.go:224`.
- 8: `packaging/internal/installer/repair.go:45`, `:58`, `:82`; `packaging/internal/installer/uninstall.go:66`, `:71`, `:131`, `:144`, `:173`; `packaging/internal/safepath/safepath.go:45`, `:54`; `packaging/internal/verify/verify.go:42`.
- 9: `docs/PORTING.md:150`, `:270`, `:310`, `:330`, `:347`, `:354`, `:363`, `:368`.

## Settings and limits.

These are installation and porting controls. Gameplay settings described by the bundled feature guides belong in those features' reports. No owner environment or private configuration file was inspected.

| Plain meaning | Setting key or constant | Value at the baseline; unit | Evidence |
| --- | --- | --- | --- |
| Current code's underlying EveJS release | `EVEJS_VERSION` | `261115.2` since the port (installed in the owner's folders on 16 Nov 2026); release identifier | `server/src/config/manager.js:6`; `config/version.json` |
| Older generated public package identity | `release.version`, `release.evejs`; `packaging/VERSION` | LU `0.3.0` for EveJS `0.12.6`; release identifiers | `packaging/patches/manifest.json:5`; `packaging/VERSION:1` |
| Manifest formats accepted by Go tooling | `SchemaVersion`, `SchemaVersionV2` | `3` and `2`; format numbers | `packaging/internal/manifest/manifest.go:22` |
| Go install receipt format and location | `StateSchemaVersion`, `InstallRootName` | `2`; `_local/x-eve-patch/install.json` | `packaging/internal/installer/common.go:24`, `:55` |
| Module index format | `SchemaVersion` | `1`; format number | `packaging/internal/modules/modules.go:16` |
| Operator-owned settings seed | `SeededPaths` | Only `config/xeve.json`; kept when present, supplied when absent | `packaging/internal/manifest/manifest.go:54`; `packaging/internal/installer/install.go:107` |
| Release-owned play profile | `evejs.config.x-eve.json` | Not seeded; generic package treats it as owned content | `packaging/internal/manifest/manifest.go:45` |
| Effective setting resolution | `loadState`, `loadXEveProfiles` | Highest first: `EVEJS_*`, LU local profile, LU shipped profile, domain JSON, schema defaults | `server/src/config/manager.js:838`, `:874`, `:905`, `:916` |
| Existing settings versus newly introduced keys | `initializeConfigFiles` | Install keeps existing owner configs; normal initialization may add missing keys | install record `:42`; `server/src/config/manager.js:1019`, `:1037` |
| Recorded owner training rate | Existing gameplay configuration | `1x`; multiplier recorded as kept, not freshly measured here | install record `:25` |
| World and market preservation rule | Standing install rule | Keep world/reference/settings; back up and replace market on every LU install or market reset; an update with the update tool keeps the market (owner ruling, 14 Nov 2026) | `internal-docs/INTERNAL-RULE-market-seed-on-install-20261106.md:5` |
| Where a generic release finds its data | `ResolveDataRoot` | Explicit flag, beside executable, then current directory; ordered lookup | `packaging/internal/patch/patch.go:19` |
| Overlay precedence | `Generate`; `Install` | Docker layer wins after ordinary overlay, including native installs | `packaging/internal/manifest/generate.go:78`; `packaging/internal/installer/install.go:129` |
| Repeated or incompatible installs | `LoadState`; `VerifyBaselineState` | Existing receipt, occupied added path, or wrong modified-file bytes cause refusal | `packaging/internal/installer/install.go:37`, `:213`, `:224` |
| Protected content | `ValidateRel` | Refuses runtime `_local`, SQLite, secrets, logs and certificates; allows only the named live-event source default under source data | `packaging/internal/safepath/safepath.go:44` |
| Public overlay generator's default inputs | `baselineTag`, `sourceRef`, `evejsVersion` | `stock-0.12.6`, `main`, `0.12.6`; historical packaging pins | `tools/overlay/overlay.config.json:4` |
| Port harness's current stock pin | `CURRENT_STOCK` | `261115.2`; release identifier | `tools/xeve-port/paths.js:55` |
| Isolated verifier defaults, development only | `parseArgs` | Timeout `120` seconds per script; retain `2` installs; queue wait `3600` seconds | `tools/xeve-port/verify-isolated.js:16`, `:213`, `:220` |
| Installer build targets | `PLATFORMS` | Linux, macOS and Windows, each amd64/arm64; `6` combinations | `packaging/Makefile:12` |
| Generated container overlay's data location | `EVEJS_DATA_ROOT` | Environment override, else `/var/lib/evejs`; directory | `packaging/patches/docker-overlay/docker/entrypoint.sh:4` |
| Generated container overlay's static-data release | `SDE_BUILD` | `3396210`; build identifier | `packaging/patches/docker-overlay/docker/entrypoint.sh:10` |
| Generated container overlay's server heap flag | `--max-old-space-size` | `8192` MiB; V8 old-space flag, not total process RAM | `packaging/patches/docker-overlay/docker/entrypoint.sh:125` |
| Generated container overlay's market readiness wait | `run_all` loop | Up to `300` attempts, `1` second sleep between failed checks | `packaging/patches/docker-overlay/docker/entrypoint.sh:154`, `:163` |

“Install record” above means `internal-docs/reviewers/installer/INSTALL-RECORD-b4252629-20261106.md`. Container rows describe the checked-in generated overlay, not the owner's Linux launcher or measured effective runtime.

## Files.

- The Go installer reads release JSON and source payload bytes. It writes its own JSON receipt, lock, source backups, and uninstall staging. It does not open world or market databases.
- The owner installation record describes a separate full deployment with preserved world/settings, direct receipts, qualified dependencies and market service, and a backed-up market replacement. Do not substitute the old generated public manifest for that record.
- Generated payloads are snapshots of their configured release source. They do not establish the content of the current development tree. The three Docker-layer payloads are included below because the owner's byte-copy coverage exception covers only `packaging/patches/files/`.
- Bundled feature guides are indexed by purpose below. Their gameplay claims were not independently re-audited as part of this installation report.
- Development tools can create stores or mutate source. In particular, isolated verification creates disposable stores, and the economy-journal reset edits saved data. Listing those tools is not an installation instruction.

**Release metadata, packaging guides and workflow descriptions**

| File | Job | Data read or written, or information held |
| --- | --- | --- |
| `.github/workflows/close-linked-issues.yml` | Closes issues linked by closing keywords when pull requests merge into dev. | GitHub workflow events, issue permissions, closing-keyword handling |
| `.github/workflows/test.yml` | Runs repository checks that can work without generated world data. | Fast lane, restart tests, route geometry typecheck, tooling checks |
| `docs/PACKAGING.md` | Explains overlay generation, file ownership, release verification, and packaging pitfalls. | Generated overlay workflow; modified, added, seeded file semantics; older baseline examples |
| `docs/RELEASING.md` | Describes selecting, checking, packaging, and publishing a numbered LU release. | Release branches, overlay validation, changelog, archive checks; historical command recipes |
| `packaging/.gitattributes` | Prevents Git from rewriting hash-sensitive overlay and legacy release bytes. | Binary-text handling and whitespace rules for generated payloads |
| `packaging/.github/workflows/build.yml` | Describes standalone installer checks and release-platform builds. | Nested GitHub workflow; Go vet, tests, audit, build matrix |
| `packaging/.github/workflows/release.yml` | Describes building and publishing standalone installer archives from version tags. | Nested GitHub workflow; tag trigger, platform binaries, release archives |
| `packaging/CHANGELOG.md` | Lists operator-visible changes in older public patch releases. | Public version history through v0.3.2; compatibility and upgrade notes |
| `packaging/go.mod` | Declares the installer Go module and required language version. | github.com/AosakiReiya/evejs-living-universe; Go 1.25; no listed external dependencies |
| `packaging/LICENSE` | States licensing scope for original patch contributions and third-party exclusions. | License and attribution text; older compatibility wording |
| `packaging/Makefile` | Defines installer builds, audits, metadata generation, checks, and release archive assembly. | packaging/VERSION; six platform targets; generated dist output; older baseline recipe |
| `packaging/README.md` | Introduces the installable overlay, generic setup, Docker deployment, and included components. | Public compatibility, installation, launch and persistence guidance; older examples |
| `packaging/scripts/README.md` | Describes CLI development, metadata regeneration, and local installer checking. | Manifest and module-generation commands; historical baseline examples |
| `packaging/VERSION` | Pins the public packaging version used by installer builds and archive names. | 0.3.0 at baseline; distinct from b20.1 owner deployment identity |

**Bundled operator and feature guides**

| File | Job | Data read or written, or information held |
| --- | --- | --- |
| `packaging/docs/CONFIGURATION.md` | Explains operator settings, override precedence, feature gates, and play-profile choices. | Config domains, LU profiles, environment variables; some older behavior claims |
| `packaging/docs/GAS-SITES.md` | Describes authored gas sites and their gameplay rules. | Public gas-site guide |
| `packaging/docs/HUNTING.md` | Explains hunter sightings, searches, tackle, shared knowledge, and runtime budgets. | Public hunting behavior and verification guide |
| `packaging/docs/INSTALL.md` | Explains generic patch installation, verification, repair, uninstall, and legacy upgrades. | Older compatibility examples; source backups; settings ownership; startup instructions |
| `packaging/docs/MODULES.md` | Explains module ownership, feature gates, file roles, and complete overlay installation. | core and optional subsystem map; verify scripts; no selective installation |
| `packaging/docs/PERFORMANCE.md` | Explains performance measurements, capacity checks, scaling choices, and accelerated testing. | Tick and memory guidance; roaming capacity; optional simulation acceleration |
| `packaging/docs/PIRATE-MINING.md` | Explains pirate home mining, backup deposits, supply targets, and existing-world behavior. | Public pirate mining and supply guide |
| `packaging/docs/X_EVE.md` | Describes the experimental economic kernel, accounting, scheduling, and staged roadmap. | X-Eve state, ledger invariants, inbox/outbox, gates and acceptance guidance |

**Command dispatch, release lookup and byte identity**

| File | Job | Data read or written, or information held |
| --- | --- | --- |
| `packaging/cmd/xeve-patch/main.go` | Starts the patch CLI and returns its exit status. | Command-line arguments; process exit code |
| `packaging/internal/buildinfo/version.go` | Holds the CLI version replaced by the build linker. | Version defaults to dev; release build reads packaging/VERSION |
| `packaging/internal/cli/cli.go` | Dispatches CLI commands, parses flags, and resolves release metadata. | install, verify, repair, uninstall, status, manifest, modules, audit, version |
| `packaging/internal/cli/commands.go` | Connects operator commands to installation, verification, repair, uninstall, and test runners. | Target paths, release manifest, local install state, module verification selections |
| `packaging/internal/cli/interactive.go` | Presents the patch manager menu when launched without arguments. | Interactive command and target selection |
| `packaging/internal/cli/manifest.go` | Generates and validates release manifests and audits package metadata. | Baseline directory, archive identity, manifest, module index, symlink audit |
| `packaging/internal/cli/modules.go` | Displays, generates, and checks subsystem file ownership and reported feature gates. | modules.json, manifest paths, shipped profile and local boolean overrides |
| `packaging/internal/hashutil/hashutil.go` | Computes and normalizes SHA-256 hashes for payloads and receipts. | Uppercase hexadecimal hashes and byte sizes |
| `packaging/internal/patch/patch.go` | Finds release data and safely resolves the content supplying each installed file. | Explicit data root, executable-adjacent patches, working-directory fallback, overlay precedence |

**Install, repair, uninstall, safety and verification**

| File | Job | Data read or written, or information held |
| --- | --- | --- |
| `packaging/internal/installer/common.go` | Shares install receipts, operation locks, path checks, hashing, and atomic JSON writes. | _local/x-eve-patch/install.json; install.lock; state schema 2; file hashes and backup root |
| `packaging/internal/installer/install.go` | Checks the baseline, backs up originals, applies overlays, and records installation. | Modified originals, added files, seeded settings, backup tree, install state; rollback |
| `packaging/internal/installer/installer_test.go` | Exercises installation, repair, uninstall, settings preservation, refusal messages, and retained backups. | Temporary fake EveJS trees; seeded settings cases omit verify.Installed |
| `packaging/internal/installer/repair.go` | Restores patch-owned bytes while keeping present seeded settings. | Matching manifest hash required; missing seeds restored; original backup root retained |
| `packaging/internal/installer/status.go` | Reports recorded installation identity and whether touched paths match the clean baseline. | Install state, plugin/EveJS versions, backup root, file count; no health probe |
| `packaging/internal/installer/uninstall.go` | Checks installed bytes and backups, restores originals, and removes patch-owned additions. | Manifest identity, uninstall staging, modified-file refusals, retained edited seeded settings |
| `packaging/internal/safepath/safepath_test.go` | Exercises protected-path rejection, child-path containment, symlink checks, and root validation. | Temporary directories; unsafe and protected manifest-path fixtures |
| `packaging/internal/safepath/safepath.go` | Rejects unsafe paths, symlinks, runtime data, secrets, and inappropriate target roots. | Protected _local, SQLite files, logs, certificates, environment files; one static-data exception |
| `packaging/internal/verify/run_tests_test.go` | Exercises verifier subprocess results, output capture, failure handling, and script ordering. | Self-executing Go helper process replaces shell-only fake Node binaries |
| `packaging/internal/verify/run_tests.go` | Runs selected verification scripts separately and formats their results. | Node executable, server directory, script list, captured output, exit codes |
| `packaging/internal/verify/verify.go` | Checks recorded installed files, clean baselines, and manifest-listed release content. | Installed verification also hashes seeded settings; static reference checks |

**Manifest and subsystem ownership**

| File | Job | Data read or written, or information held |
| --- | --- | --- |
| `packaging/internal/manifest/generate.go` | Measures overlay and baseline bytes to generate file-state metadata. | Docker precedence, added/modified/seeded kinds, SHA-256 and byte sizes |
| `packaging/internal/manifest/manifest_test.go` | Exercises manifest validation, persistence, generation, module assignments, and seeded-file rules. | Temporary manifests and overlays; schema and generated-note checks |
| `packaging/internal/manifest/manifest.go` | Defines and validates release metadata, file ownership, hashes, and safe paths. | Manifest schemas 3 and 2; only config/xeve.json is seeded |
| `packaging/internal/modules/classify_drift_test.go` | Checks overlay classification and documented exclusions against repository source changes. | Overlay configuration, stock baseline, classification rules, exclusion reasons |
| `packaging/internal/modules/classify.go` | Assigns overlay paths to subsystems and explains unclassified-file failures. | Ordered path-prefix rules; canonical module order; names, gates and descriptions |
| `packaging/internal/modules/modules_test.go` | Exercises module consistency, classification, effective gates, helpful errors, and deterministic output. | Module index fixtures, manifest membership and gate metadata |
| `packaging/internal/modules/modules.go` | Loads, saves, validates, and summarizes subsystem ownership metadata. | Module index schema 1; files, verification scripts, helper scripts and gates |

**Generated metadata and Docker-layer payloads**

| File | Job | Data read or written, or information held |
| --- | --- | --- |
| `packaging/patches/docker-overlay/.dockerignore` | Limits Docker build context to runtime inputs and excludes local generated data. | Allowed application trees; excluded dependencies, database images, secrets, certificates and logs |
| `packaging/patches/docker-overlay/docker/entrypoint.sh` | Dispatches container initialization, server startup, market startup, and offline market maintenance. | Persistent gameStore and market paths, SDE identity, seed engines, backups and candidate swaps |
| `packaging/patches/docker-overlay/server/src/gameStore/sqliteStore.js` | Supplies the generated overlay's SQLite persistence adapter for runtime tables. | JSON rows, _migrations, _persistence_owners, _persistence_outbox; wrapper-row handling |
| `packaging/patches/manifest.json` | Describes generated overlay paths, source layers, ownership, before hashes, and installed hashes. | Schema 3; recorded package 0.3.0 for EveJS 0.12.6; not current owner deployment |
| `packaging/patches/modules.json` | Groups generated overlay files, helpers, and verification scripts by subsystem. | Schema 1; module descriptions, gates, files, verify and scripts arrays |
| `packaging/patches/README.md` | Warns that overlay content is generated and explains rebuilding and classification. | Generation ownership, verification commands; stale prod default wording |

**Historical PowerShell deployment**

| File | Job | Data read or written, or information held |
| --- | --- | --- |
| `packaging/legacy/Install-XEvePatch.ps1` | Applies the historical PowerShell patch with baseline checks, backups, and rollback. | v0.2.3 manifest pair, monolithic patch, legacy install.json and Docker overlay |
| `packaging/legacy/Install.bat` | Passes a Windows target directory to the historical PowerShell installer. | EveJSPath argument and installer exit code |
| `packaging/legacy/patches/baseline-manifest.json` | Records original touched-file hashes for the historical patch baseline. | Schema 1; v0.2.3; EveJS v0.12.3.1 archive identity and before-state files |
| `packaging/legacy/patches/installed-manifest.json` | Records expected installed hashes and patch identity for the historical installer. | Schema 1; v0.2.3; monolithic patch hash, added and modified paths |
| `packaging/legacy/patches/x-eve-living-universe.patch` | Stores the historical monolithic source patch applied by legacy scripts. | Unified source diff against the old EveJS baseline; no live database image |
| `packaging/legacy/README.md` | Explains retained PowerShell tooling and removal of installations using its older receipts. | Legacy v0.2.3 layout and transition to Go installer |
| `packaging/legacy/Test-PatchRepository.ps1` | Audits the historical package for manifest consistency, and unsafe content. | Allowed package layout, old manifests, patch paths, private-data detection |
| `packaging/legacy/Uninstall-XEvePatch-Manual.ps1` | Provides a separate historical uninstall path using the saved backup and manifest. | Legacy install.json, baseline manifest, backup files and patch-added paths |
| `packaging/legacy/Uninstall-XEvePatch.ps1` | Restores verified historical originals and removes unchanged legacy patch additions. | Legacy receipt, original backups, uninstall staging and rollback |
| `packaging/legacy/Uninstall.bat` | Passes a Windows target directory to the historical PowerShell uninstaller. | EveJSPath argument and uninstaller exit code |
| `packaging/legacy/Verify-XEvePatch.ps1` | Verifies historical patch files and optionally invokes their integration scripts. | Legacy manifests, patch integrity, runtime data references, optional RunTests |
| `packaging/legacy/Verify.bat` | Passes a Windows target and optional test flag to historical verification. | EveJSPath, optional --run-tests, verification exit code |

**Port process, source reconciliation and recorded measurements**

| File | Job | Data read or written, or information held |
| --- | --- | --- |
| `docs/PORTING.md` | Explains carrying LU across EveJS releases while preserving behavior and exact bytes. | Stock tags, archive provenance, merge strategy, line endings, stock-edit costs |
| `docs/SEAM-PILOT.md` | Records measured results and limits of the extension-host refactor pilot. | Hook counts, reverted conversions, surviving host, limits of extension seams |
| `PORT-NOTES.md` | Records historical port decisions, failures, deliberate edits, and later engine integration gotchas. | Old port steps, verification evidence, line-ending findings, removal and actor-profile notes |
| `SEAM-NOTES.md` | Records extension-host experiments, reverted hook conversions, measurements, and remaining targets. | Historical seam pilot decisions and verification records |
| `tools/xeve-port/.gitignore` | Excludes regenerated verification and port-measurement output from source control. | verify-run, inline-sites, inline-shape and drift output names |
| `tools/xeve-port/.spawnwing.tmp` | Stores an incomplete drone-wing function signature; no consumer was found. | Scratch fragment; operational purpose unverified |
| `tools/xeve-port/anchors.js` | Measures whether overlay hook contexts survive in another EveJS baseline. | Baseline tags, overlay manifest, per-file anchored, weak and lost sites; anchors.json |
| `tools/xeve-port/anchors.json` | Stores a historical census of overlay hook locations and surviving context. | Path, module, hunk counts, anchor classes, source line counts and lost samples |
| `tools/xeve-port/apply-conflict.js` | Replaces one numbered merge conflict with explicit replacement text. | Target source, conflict number, replacement file or stdin; source rewrite |
| `tools/xeve-port/characterization-baseline.json` | Pins observed engine-hook calls and driver outcomes for behavior comparisons. | hooks, calls and drivers arrays; argument shapes and characterization outcomes |
| `tools/xeve-port/check-dupe-keys.js` | Detects duplicate object keys and function declarations that conflict resolution can introduce. | JavaScript ASTs of selected overlay-managed files; duplicate locations |
| `tools/xeve-port/classify-hooks.js` | Classifies overlay JavaScript changes by hook shape and containing function. | Overlay manifest and old baseline; inline-sites.json measurements |
| `tools/xeve-port/classify-inline-shape.js` | Separates whole added definitions from logic inserted inside existing functions. | Overlay manifest and historical diffs; brace shapes; additive and entangled inline-shape.json sites |
| `tools/xeve-port/classify-verify.js` | Classifies verifier results and distinguishes product failures from environment or cleanup problems. | Captured output, assertions, service/lease and teardown patterns |
| `tools/xeve-port/classify-verify.test.js` | Checks verification-result classification, including assertions hidden by connection or cleanup messages. | Synthetic exit-status and output fixtures; no game data |
| `tools/xeve-port/dump-living-world.js` | Compares deterministic LU population rules without loading a world. | Source population revision, synthetic route/governance fixtures, living-world.baseline.json |
| `tools/xeve-port/extract-schema.js` | Extracts historical LU config entries and separates additions from stock-setting changes. | Old flat CONFIG_ENTRY_DEFINITIONS, stock schema, xeve-entries and key-list outputs |
| `tools/xeve-port/gen-xeve.js` | Generates the LU schema module from extracted historical config definitions. | xeve-entries.json, section rules, stock tombstones; schema source output |
| `tools/xeve-port/imports.js` | Checks added overlay files for relative imports missing from the target baseline. | Overlay manifest, added files, require paths and target source tree |
| `tools/xeve-port/isolated-filesystem.js` | Guards verification filesystem writes so they stay inside the disposable run. | Wrapped filesystem write calls, permitted verification root; trusted-code mistake guard |
| `tools/xeve-port/isolated-fixtures.js` | Creates minimal tables and actors inside a fresh disposable verification installation. | Private gameStore tables and population state; actors and synthetic default-JPEG portraits |
| `tools/xeve-port/isolated-network.js` | Restricts verification network and SQLite access to the owned test environment. | Loopback endpoint checks, listener refusals, native SQLite constructor path checks |
| `tools/xeve-port/isolated-paths.js` | Validates disposable-run ownership, link safety, cleanup paths, and inherited environment. | Owned roots, realpath containment, install markers, cleaned process environment |
| `tools/xeve-port/living-world.baseline.json` | Pins deterministic population, affiliation, equipment, and route-planning rules for comparison. | Schema, population revision, families, emit/plan ordering and population plans |
| `tools/xeve-port/measure-drift.js` | Measures how upstream functions touched by LU changed between historical baselines. | Entangled hook list, old/new function bodies, drift.json; missing-function findings |
| `tools/xeve-port/merge-modified.js` | Attempts three-way merges of overlay changes into the target source tree. | Old stock, overlay, target source, conflict output and merge-report.json |
| `tools/xeve-port/merge-report.json` | Stores a historical merge result rather than current installation status. | One recorded Rust state.rs conflict result with line-ending and hunk metadata |
| `tools/xeve-port/patch-modified.js` | Applies historical overlay hunks by context and reports rejected placements. | Old baseline, overlay and target source; patch fuzz option; ending restoration |
| `tools/xeve-port/paths.js` | Locates this worktree, generated overlay, stock tags, and cached pristine baselines. | CURRENT_STOCK 261115.2; TAGS; packaging/tmp/baselines; lazy Git archive extraction |
| `tools/xeve-port/place-hunk.js` | Places replacement text only where its anchor occurs exactly once. | Target, anchor and inserted text; before/after/replace modes; preserved unchanged endings |
| `tools/xeve-port/reset-living-economy-journal.js` | Resets an invalid development economy journal after intrusive verification runs. | Writes npcRuntimeState key livingEconomy and clears livingEconomyEventJournal; --check reads only |
| `tools/xeve-port/resolve-conflict.js` | Resolves one numbered merge conflict using an explicit side-selection strategy. | Target source, conflict index, selected conflict blocks and line endings |
| `tools/xeve-port/restore-eol.js` | Restores original terminators on unchanged lines after a source edit or merge. | Per-line endings, Git diff alignment, HEAD or explicit original; optional dry run |
| `tools/xeve-port/run-verify.js` | Runs integration scripts sequentially and preserves complete, incomplete, and classified results. | Tree-discovered verify scripts, module ownership, verify-run.json, optional JUnit; process timeouts |
| `tools/xeve-port/seam-baseline.json` | Stores historical verifier outcomes used as the extension-host pilot control. | Capture date, old tree, passed/total, known failures and per-script status |
| `tools/xeve-port/seam-census.js` | Ranks overlay hunks by whether optional extension points could replace them. | Config-gated insertions, declarations, unconditional changes; seam-census.json |
| `tools/xeve-port/seam-census.json` | Stores historical per-file counts of optional, additive, and unconditional overlay changes. | File, groupA/groupB/groupC, total hunks and seam share |
| `tools/xeve-port/size-hooks.js` | Measures inserted and rewritten overlay hunks to estimate stock-code entanglement. | Historical baseline diffs, hook sizes, feature-gate and module-name patterns |
| `tools/xeve-port/verification-queue.js` | Queues isolated verification ownership and locates active or completed run reports. | Ticket JSON, owner metadata, process liveness, install lock and report identity |
| `tools/xeve-port/verify-added.js` | Checks added overlay files, exact bytes, syntax, imports, and Git tracking. | Generated manifest, added content, target tree, stock baseline; no runtime proof |
| `tools/xeve-port/verify-config.js` | Checks LU configuration wiring, profile precedence, generated defaults, and recorded stock deviations. | Schema keys, generated config/xeve.json, profile, baseline probes; stock-key pin |
| `tools/xeve-port/verify-isolated.js` | Builds a disposable installation and records integration verification with isolated services and stores. | Fresh game/market stores, run receipts, source hashes, logs, JUnit, queue and caches |
| `tools/xeve-port/verify-merged.js` | Checks merged source for lost hooks, conflicts, invalid imports, and ending damage. | Overlay manifest, recorded no-ops, current stock and older BASELINE_REV comparison |
| `tools/xeve-port/verify-patched.js` | Checks whether distinctive added patch blocks survived their source placement. | Historical baseline-to-overlay diff; target source; short blocks reported unverifiable |
| `tools/xeve-port/verify-rust.js` | Checks Rust source merges, formatting, all targets, named tests, and dependent consumers. | Market and seed Rust sources, historical baseline, expected test names, compiler output |
| `tools/xeve-port/win-temp-cleanup-shim.js` | Prevents narrow Windows temporary-directory cleanup failures from hiding verifier results. | Wrapped rmSync; EPERM handling for temporary SQLite test directories |
| `tools/xeve-port/wire-config.js` | Records one-shot edits that connected historical LU config to EveJS schema loading. | Unique source anchors; schema registration, config domains, profiles and provenance mapping |
| `tools/xeve-port/xeve-entries.json` | Holds extracted schema-entry source text for historical config generation. | Empty array at baseline; consumed by gen-xeve.js |
| `tools/xeve-port/xeve-keys.txt` | Holds extracted added setting names for historical config-port analysis. | Empty text file at baseline; generated by extract-schema.js |
| `tools/xeve-port/xeve-modified-keys.txt` | Lists stock mining settings changed by the historical LU config port. | Miner/hauler cargo capacities and startup fleet/profile-pool keys |

**Developer line-ending and worktree protection**

| File | Job | Data read or written, or information held |
| --- | --- | --- |
| `docs/WORKTREES.md` | Explains safe worktree creation, shared reference data, dependencies, and removal. | Reference-data and SDE links; donor protection; dependency integrity; session ownership |
| `tools/eol-guard.js` | Detects and repairs unintended line-ending changes during edits and commits. | Per-line CRLF/LF profiles, Git baselines, hook payloads, project routing |
| `tools/eol-guard.test.js` | Exercises line-ending decisions, repairs, hooks, and project routing in temporary repositories. | Disposable source files, Git fixtures and edit-tool payloads |
| `tools/install-hooks.js` | Installs or checks Git line-ending protection across supported developer platforms. | Shared Git hooks, guard copy, core.autocrlf; Windows PowerShell handoff |
| `tools/install-hooks.ps1` | Installs Windows commit and edit hooks for line-ending protection. | Shared pre-commit hook, guard copy, worktree editor-hook configuration |
| `tools/worktree.js` | Manages worktrees, reference-data links, dependencies, and safe removal of shared-data donors. | Git worktree metadata, node_modules links, _local/gameStore/data and _local/sde donor relationships |
| `tools/worktree.test.js` | Checks that worktree removal protects direct, indirect, and repaired shared-data links. | Temporary Git repositories, donor trees, junctions and symlinks |

## Known gaps and bugs.

| Finding | Evidence and classification | Can a player notice? |
| --- | --- | --- |
| Edited seeded settings can fail generic installed-file verification. | **Source-confirmed; not executed here.** Install records seeded files with the shipped hash even when existing bytes are kept (`packaging/internal/installer/install.go:151`, `:160`). `verify.Installed` hashes every recorded file without a seeded exception (`packaging/internal/verify/verify.go:42`). Repair and uninstall do have exceptions (`packaging/internal/installer/repair.go:82`; `packaging/internal/installer/uninstall.go:219`). The lifecycle test does not call `verify.Installed` (`packaging/internal/installer/installer_test.go:240`). | Yes: an operator can receive a refusal after keeping or editing legitimate settings. This finding does not show loss of those settings. |
| Checked-in public packaging is older than the recorded owner deployment. | The public manifest says LU `0.3.0`/EveJS `0.12.6` (`packaging/patches/manifest.json:5`); the code uses EveJS `261115.2` (`server/src/config/manager.js:6`) and the recorded deployment EveJS `261108.1` (install record `:5`). The generated Docker payload blob IDs also differ from the corresponding baseline source blobs, as checked with `git ls-tree b4252629`. | Yes: the generic package is not evidence of compatibility with the current owner installation and can refuse it. No current public archive was built or qualified here. |
| The recorded owner launcher may still reject LU. | The protected Linux helper was deliberately unchanged and its separate candidate was not deployed (install record `:7`, `:60`, `:64`). This is the record's disclosed limit, not a new live observation. | Potentially: launching through that helper may be refused. Current launch success is unverified. |
| The generic source installer does not implement the owner's complete backup and market-replacement procedure. | It backs up only modified source originals (`packaging/internal/installer/install.go:91`, `:231`), and rejects database paths (`packaging/internal/safepath/safepath.go:54`). The owner's full backup plus opaque market replacement is an additional procedure (`internal-docs/INTERNAL-RULE-market-seed-on-install-20261106.md:5`; install record `:17`, `:44`). | Yes: following the old generic instructions alone does not carry out the owner rule. This is a workflow boundary, not evidence that this recorded install omitted the seed. |
| Repair and uninstall are not a saved-world rollback. | Repair copies manifest payloads (`packaging/internal/installer/repair.go:63`); uninstall restores source originals/removes additions (`packaging/internal/installer/uninstall.go:123`). Database targets are protected (`packaging/internal/safepath/safepath.go:45`, `:54`). | Yes: source removal does not rewind economic activity or recover an earlier market image. |
| Known movement/combat checks remain red on the baseline. | #349, #350, and #351 record failures matched between the pinned underlying LU dev and this candidate. Read with `gh issue view`; all were open when read. Install record `:68` does not convert them into passes. | Actual player impact remains unclassified in those issues. File installation does not establish a fix. |
| Freight restart proof is incomplete. | #352 records fixed child-heap exhaustion before a qualified restart; functional proof is **NO SAMPLE**. Install record `:68` retains that limit. | A reliability claim cannot be made from that attempted proof. It is not a demonstrated freight data-loss defect. |
| Historical port artifacts are not current acceptance results. | `tools/xeve-port/seam-baseline.json:2` identifies an older capture/tree; `tools/xeve-port/verify-merged.js:13` retains an old baseline revision; `docs/PORTING.md:107` warns that pins must move with each port. | Indirectly: using stale results can give the wrong upgrade decision. Their current execution was not checked. |

## For agents.

| Main entry point | Connection and responsibility |
| --- | --- |
| `packaging/cmd/xeve-patch/main.go:main` → `packaging/internal/cli/cli.go:Run` | Generic operator command dispatch; the menu is in `cli/interactive.go:interactive`. No automatic update command. |
| `packaging/internal/cli/commands.go:cmdInstall` → `packaging/internal/installer/install.go:Install` | Resolves release data; checks the exact touched baseline; backs up originals; copies ordinary then Docker payloads; verifies files/static references; writes receipt. |
| `packaging/internal/installer/repair.go:Repair` | Requires the same manifest hash; restores owned content and only missing seeds. It does not supply an upgrade to a different release. |
| `packaging/internal/installer/uninstall.go:Uninstall` | Requires matching metadata and backups; refuses changed owned content; stages installed files before source restoration. |
| `packaging/internal/installer/status.go:GetStatus` | Reads receipt identity and baseline comparison. “Installed” is receipt presence, not a running-game or health result. |
| `packaging/internal/verify/verify.go:Installed`, `Baseline`, `Integrity` | File/static-reference verification. Keep the seeded-settings bug visible. A file-integrity pass is not a gameplay or restart pass. |
| `packaging/internal/manifest/generate.go:Generate`; `manifest/manifest.go:Validate` | Compute expected before/after bytes; reject unsafe paths and invalid ownership metadata. |
| `packaging/internal/modules/classify.go:Generate` / `classifyPath`; `modules/modules.go:EffectiveGates` | Classify every payload and describe module gates. Gates do not selectively copy files. The Go gate summary considers shipped/local booleans; it is not the server's full environment-aware effective configuration. |
| `tools/overlay/build-overlay.js`; `tools/overlay/verify-overlay.js` | Actual source-to-overlay generator and clean-install equivalence checker, missing from this assignment list. Do not run them in this docs task. |
| `tools/xeve-port/paths.js:baseline`; `anchors.js`; `merge-modified.js`; `patch-modified.js` | Materialize pristine baselines, measure hook context, and help reconcile source. Old-version references and generated artifacts need contextual review before operational use. |
| `tools/xeve-port/restore-eol.js`; `tools/eol-guard.js` | Preserve unchanged lines' exact endings so manifest hashes and merge reviews remain meaningful. |
| `tools/xeve-port/run-verify.js`; `verify-isolated.js:main`; `verification-queue.js:acquire` | Sequential integration verification; isolated runner creates fresh stores/services, records source identity, and keeps incomplete/failed evidence. Not suitable as a transparent check on a played installation. |
| `tools/worktree.js:commandAdd`, `commandRemove`, `findDependents` | Development-tree setup and protected removal; reference donors must survive. This task created no worktree or helper. |

Port sequence, described for future maintenance; none of these operations ran here:

- Preserve the actual new upstream archive as an exact stock baseline. The archive can differ from a source commit or a rebuilt archive (`docs/PORTING.md:41`).
- Prepare a separate merge aid that changes line endings only. Keep the untouched stock baseline honest, then merge the normalized history into LU (`docs/PORTING.md:51`, `:84`, `:258`).
- Resolve real behavior changes. Adapt configuration, carry LU additions, reconcile modified engine code and the Rust market side. A surviving text anchor does not prove that an engine function still has the same contract (`docs/PORTING.md:127`, `:185`, `:270`).
- Update the stock/version pins and verify source behavior with appropriate controls and disposable worlds. Old passing snapshots do not qualify the new port (`docs/PORTING.md:107`, `:268`; `docs/RELEASING.md:41`).
- Regenerate an overlay for the chosen committed release, classify its paths, and compare a clean baseline plus the real installer against that release. Package only after that reproduction check. This proves delivery of source bytes; the owner's kept-world and market-image procedure remains separate (`docs/PACKAGING.md:35`, `:58`; `docs/RELEASING.md:97`; install record `:22`, `:48`).

Tests read as source only:

- `packaging/internal/installer/installer_test.go`: lifecycle, settings preservation, missing seeds, changed-file refusals, repair reporting, retained backups. The settings test does not cover the public `verify.Installed` path.
- `packaging/internal/manifest/manifest_test.go`: schema, generation, module assignments, seeded rules, generated notices.
- `packaging/internal/modules/modules_test.go` and `classify_drift_test.go`: ownership consistency, gate metadata, deterministic output, new-file classification and exclusion reasons.
- `packaging/internal/safepath/safepath_test.go`: protected paths, target roots, traversal and symlinks.
- `packaging/internal/verify/run_tests_test.go`: subprocess result/output handling with a portable helper binary.
- `tools/eol-guard.test.js`, `tools/worktree.test.js`, `tools/xeve-port/classify-verify.test.js`: line endings, donor-safe removal, and result classification.
- `.github/workflows/test.yml` describes repository CI. Files under `packaging/.github/workflows/` describe standalone packaging workflows; their nested location does not make them root workflows in this combined repository.

Binding documentation and evidence:

- `docs/PORTING.md`, `docs/PACKAGING.md`, `docs/WORKTREES.md`, and current repository agent/contribution rules govern development procedures. Historical recipes are not authority to bypass the current worktree, branch or verification rules.
- `packaging/docs/INSTALL.md`, `CONFIGURATION.md`, and `MODULES.md` describe the generic package; disagreements are listed below.
- `internal-docs/INTERNAL-RULE-market-seed-on-install-20261106.md` controls world/settings preservation and market replacement.
- `internal-docs/reviewers/installer/INSTALL-RECORD-b4252629-20261106.md` is the completed deployment record. `MARKET-SEED-STEP-b20-1-ondev-20261106.md` is a planning document: its early “not generated” status is historical, superseded by the completed record's sealed-image evidence at `:44` and `:48`.

## Docs that disagree with code.

| Document and claim | Baseline evidence and correction |
| --- | --- |
| `packaging/docs/INSTALL.md:11`, `:48`, `:195` instruct installation on EveJS `0.12.3.1`. | The checked-in generated manifest says `0.12.6` (`packaging/patches/manifest.json:6`), while current source uses `261115.2` (`server/src/config/manager.js:6`) and the owner deployment `261108.1` (install record `:5`). Generic checks use manifest hashes (`packaging/internal/installer/install.go:204`). Do not present the old command examples as the current owner recipe. |
| `packaging/docs/INSTALL.md:150` says editing operator settings never invalidates verification; `packaging/internal/manifest/manifest.go:38` makes the same promise. | `packaging/internal/verify/verify.go:42` hashes seeded entries too. The preservation behavior in repair/uninstall is implemented, but the generic installed-file verification promise is false. |
| `docs/PACKAGING.md:99` and `packaging/patches/README.md:39` can read as if a module's files disappear when its gate is off. | `packaging/internal/installer/install.go:97` and `:129` install the full overlay without consulting gates. Module metadata never moves files (`packaging/internal/modules/modules.go:1`). Runtime gates control behavior; selective installation is unsupported, as `packaging/docs/MODULES.md:107` explains. |
| `packaging/patches/README.md:24` and `packaging/internal/manifest/manifest.go:93` name `prod` as the generator default. | Actual baseline config selects `main`, with `stock-0.12.6` (`tools/overlay/overlay.config.json:4`). Descriptive generated notices are stale here. |
| `packaging/CHANGELOG.md:3` leads with public `v0.3.2`, while the package version and manifest remain older. | Build reads `packaging/VERSION`, which is `0.3.0` (`packaging/Makefile:4`; `packaging/VERSION:1`); generated manifest also says `0.3.0` (`packaging/patches/manifest.json:5`). A changelog heading does not establish the archive being built. |
| `packaging/docs/INSTALL.md:134` describes preserving existing market rows during normal startup, but gives no current owner install-time replacement rule. | This is a **coverage gap, not a contradiction about ordinary startup**. Every owner LU install now backs up and replaces the market image (`internal-docs/INTERNAL-RULE-market-seed-on-install-20261106.md:5`; install record `:44`). Do not reuse that startup sentence as an install-preservation promise. |
| Early seed planning still says the image is not generated (`internal-docs/reviewers/installer/MARKET-SEED-STEP-b20-1-ondev-20261106.md:22`). | Completed deployment record reports the sealed artifact and equal canonical/staged/installed hashes (`INSTALL-RECORD-b4252629-20261106.md:44`, `:48`). Preserve plan history but document the later completed state. |

