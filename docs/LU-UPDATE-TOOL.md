# LU update and backup tool

The design is [the update/backup/restore spec](specs/b23-update-backup-restore-SPEC.md). This
page covers the inventory and safety checks. Backups and restores are
[LU-UPDATE-BACKUPS.md](LU-UPDATE-BACKUPS.md), updates [LU-UPDATE-UPDATE.md](LU-UPDATE-UPDATE.md).

## First-time install

Use Node.js 26.13.1 or a later 26.x release (the `engines` field of `package.json`) and an unpacked, numbered LU release. Run its tool from the release folder and
choose a new installation folder inside an existing directory. Paths can contain spaces.

```powershell
# Windows
node tools/lu-update.js install --install "D:\Games\Living Universe" --dry-run
node tools/lu-update.js install --install "D:\Games\Living Universe"
```

```bash
# Linux
node tools/lu-update.js install --install "$HOME/Games/Living Universe" --dry-run
node tools/lu-update.js install --install "$HOME/Games/Living Universe"
```

You can also pass an unpacked release path after `install`. Use `--yes` for a scripted install.
The tool checks the release, copies its program and default settings, and verifies the copy
before making the new folder available. Existing folders are refused, including empty folders.
The new copy has its own LU stamp and install record and starts with a fresh world.

On Windows, open the new folder and run `SetupEveJS.bat` to prepare the server, market and
your separate EVE client copy. On Linux, follow [Linux runtime setup](#linux-runtime-setup).
The copy only checks space for the release files. Leave extra space for runtime dependencies,
reference data, the market database and any container images or Rust build files.
Use the same LU tool for backups and run future updates from the newer release folder.

If the installer is killed during the copy, `node tools/lu-update.js status --install <target>`
from the unpacked release lists any `.lu-install-*` staging folders beside your target.
Check which folder belongs to the interrupted run after the installer has stopped. An incomplete
staging folder is safe to remove manually once you have identified it. `status` never deletes it.

### Linux runtime setup

On Linux you can prepare the server and market using the Compose files in the new installation.
Install Docker Engine and the Docker Compose plugin, then run these commands in the new folder.
Use your own unique project name in place of `lu-fresh`. Stop any other stack using the same
loopback ports before starting this one.

```bash
docker compose -p lu-fresh build init
docker compose -p lu-fresh --profile tools run --rm market-tools rebuild v1
docker compose -p lu-fresh up -d server
docker compose -p lu-fresh ps
```

`init` prepares the server's static data. The `v1` seed is for a **new** market and the seed
command replaces the market database in this Compose project. See [Docker usage](../doc/SETUP.md)
for other seed choices and client setup. Use your own separate EVE client copy.
The Compose world and market live in its data volume. Back up that volume before replacing
or reseeding an existing Compose deployment.

For a native Linux deployment managed outside Compose, `status` prints the Rust market build
command for your installation. It uses the Linux compatibility helper only when it is already
installed. Otherwise, install Rust and run the printed `cargo build --release --locked` command.
Building the market binary alone does not prepare static data or patch a client.

## Inventory and safety checks (`tools/lu-update/inventory.js`)

Reads only; changes nothing.

```bash
node tools/lu-update/inventory.js [<install folder>] [--with-logs]
```

It prints the install shape, how much a backup would take and every reason it would refuse.
Exit code 0 means every check passed, 2 means at least one refused.

**What counts as data.** Every path `tools/Updater/update-policy.json` keeps (`keepTrees`,
`keepFiles`, `keepGlobs`, `keepMine`) that exists, minus generated paths, plus the LU settings
files (`config/xeve.json`, `config/pos-legacy-production.json`, the `evejs.config*.json`
profiles, `.env*`, the market toml). Legacy data left in `server/src/` by the data-root move is
found the same way. Left out on purpose, each with a reason in `excluded`: `node_modules`, Rust
`target/`, seeder caches, `_local/luMonitor/bridge.json`, `_local/runtime-performance/`
(performance telemetry), `_local/downloads/` (download cache),
`_local/gameStore/moon-compositions.index.bin` (the moon pack's index cache, rebuilt from the
pack; the pack itself is backed up) (generated); logs unless `--with-logs`; `_backup/` (backup root); `lu-backups/`, `.evejs-linux-runtime/`, `_local/backups/`
(old world copies the sovereignty reset writes) (never touched); `.git`.

**Reference data.** `_local/sde` and `_local/gameStore/data` are not backed up. Inside a real
(not linked) `_local/gameStore/data`, a table the table ownership map
(`server/src/gameStore/tableOwnership.js`) calls engine-owned static data is only fingerprinted
(name, size, modified time); operator tables such as `newEdenStore` and tables the map does not
know are backed up. A linked data folder is recorded as a link and nothing in it is copied; its
operator and unclassified tables are listed in `reference.unsavedTables` and in a warning.

**Links.** The walk uses `lstat` and never follows a link or junction. A link inside a kept tree is
an entry of type `link` with its target; nothing behind it is counted.

**Refusals.** Each refusal has a `code`, a `message` saying what is wrong, `nothingChanged: true`
and one `next` step:

| Code | When |
|---|---|
| `SERVER_PORT_OPEN` | a game port from `config/server.json` (server, gateway, image server) answers on loopback |
| `MARKET_PORT_OPEN` | a market port from `externalservices/market-server/config/market-server.local.toml` answers; this is the market's only guard |
| `LEASE_ACTIVE` | the world's `_persistence_owners` holds an active, unexpired lease; the message says how long to wait (server lease up to 2 minutes, maintenance tools up to 10) |
| `LEASE_LOST` | "The LU tool lost its lock on the saved world or market, so it stopped (...)": the computer slept or stood still for over ten minutes, or another program took the file. Nothing is half done; run the command again. |
| `WORLD_UNREADABLE` | the world file cannot be opened read-only to check the lease |
| `LOW_DISK_BACKUP`, `LOW_DISK_INSTALL` | free space is below the estimate x 1.1 (both needs add up when backup and install share a drive) |
| `UNKNOWN_SHAPE`, `NO_LU_INSTALLED`, `GIT_CHECKOUT_NO_UPDATE` | install shape (below) |
| `DATA_ROOT_OVERRIDE` | `EVEJS_DATA_ROOT` or `EVEJS_GAMESTORE_DATA_DIR` is set, so the server's world is not the install's `_local` one; the tool refuses rather than check or copy the wrong world (`inventory.dataRootOverride` names the variables) |
| `POLICY_MISSING`, `INSTALL_ROOT_MISSING` | the inventory cannot be built |

**Install shape.** `_local/lu-install/install.json` is the full-tree install record from this tool. A folder made by the Linux launcher is recognised by its receipt `.evejs-lu-prototype-install.json` (official source, exact commit, and written for this very folder; a copied folder is not accepted). A xeve-patch install is recognised but cannot be updated yet (`ADAPTER_NOT_READY`).
The existing `_local/evejs-linux-integrated-lu/install.json`
and `_local/living-universe-direct-deploy/{install,managed-install}.json` are full LU trees,
`_local/x-eve-patch/install.json` is stock plus the overlay, `_local/evejs-linux-setup/release.json`
alone is stock EveJS without LU. A `.git` folder or file makes it a Git checkout: backup yes,
update no. No record: unknown, and update is refused. Backup and restore still work when the stock
install markers `server/index.js` and `StartServer.bat` are both there (`stockMarkers: true`), as
on a Windows install kept current by the stock updater; with neither record nor markers, backup is
refused too.

The world lease is read through `node:sqlite` with `readOnly: true`. The tool does not take the
maintenance lease; the backup package does, for its whole run.
