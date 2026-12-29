# Updating EVE.js

**LU worlds: never copy the save or settings by hand; use `move-world`. In the new folder, set up but never started, run `node tools/lu-update.js move-world --from "<old folder>" --dry-run` to look, then the same line without `--dry-run`.**

Open **`SetupEveJSGui.bat` → Update from ZIP** in your existing installation.
This guide covers in-place upgrades on Native Windows and Docker Desktop, plus
manual updates and recovery. See [Setup](SETUP.md#setup-wizard) for a fresh
installation.

## Update from ZIP

1. Download the new EVE.js release ZIP and keep it intact. If the release needs
   a different client build, prepare a separate copy of the full matching
   EVE shared cache first. See [Preparing the cache](SETUP.md#before-you-start).
2. Back up the world before upgrading. For Native Windows, stop the server and
   optional market before copying the game store, market, configuration, and
   certificates. For Docker, record the current project and volume names and
   make a stopped-volume backup with your normal Docker backup tooling. Keep a
   copy of the host configuration, Compose overrides, and certificates.
3. Open **Update from ZIP**, choose the existing installation and the release
   ZIP, and confirm the backend. Choose the **New EVE client copy** if prompted.
   You can **Preview** the file changes before choosing **Update**. Close the
   EVE client and Native Windows server and market windows before applying.
   For Docker, the updater verifies ownership and stops the selected project.
4. The updater backs up the old program files and runs the new release's setup.
   Setup checks dependencies and the save format, refreshes game data when
   needed, and prepares the client. Docker waits for its services to become
   healthy. Existing market data stays in place.
   A Living Universe world of an older LU: Setup stops at **Game save format** and names `migrate`. Run it, then choose **Resume setup**.
5. When setup finishes, open the wizard. Choose **Play** for Docker or **Start
   server + Play** for Native Windows. If you use the Native standalone market,
   start it and wait for it to report ready first. Check your characters and
   market before removing any backups.

The setup refresh compiles four Mercenary Tactical Operation layouts from
the matching installed client. It adds their rooms, scenery and acceleration
gates to the dungeon data. Wave populations and operation completion still
need implementation.

Use `UpdateEveJS.bat` directly if the old installation has the updater but no
wizard. For an older installation with neither, extract **EvEJS-Updater.zip**
into a separate folder, open its `UpdateEveJS.bat`, and browse to the old
installation. Keep the extracted updater scripts together.

## Resume or recover an upgrade

- **Program files installed and setup needs attention.** Open the setup log,
  correct the blocked step, and choose **Resume setup** in the wizard. The
  wizard remembers the backend and client folder. Terminal users can run
  `SetupEveJS.bat -NonInteractive` from that installation. Progress is checked
  against the files and data already present. The command-line updater exits
  with code 3 when setup still needs attention.
- **Program replacement failed.** Check the updater log for the files it
  restored and for anything still in `_backup`. Keep both the backup and your
  world backup until the installation is working.
- **Restore a previous release.** Stop the services. Use a separate copy of
  the old release and your pre-update world backup if the save was migrated.
  `_backup/pre-update-…` contains program files. A save conversion keeps
  the original SQLite save and its sidecars in a separate game-store backup.
  If you manually restore program files in place, move
  `_local/setup-state.json` to your backup folder before starting the restored
  release.
- **Need the startup log?** Use **Open log** in setup. The updater can save its
  log and copies it into the program backup. Run `UpdateEveJS.bat /console`
  if the updater window fails to open.

## What an in-place update keeps

| Data | Native Windows | Docker |
| --- | --- | --- |
| World, characters, installed pack registry, and persistent portraits | `_local/gameStore` | Data volume, normally `evejs-data` |
| Market | `externalservices/market-server/data` | Data volume, normally `evejs-data` |
| Certificates and client configuration | `_local/certs` and `tools/ClientSETUP/scripts/EvEJSConfig.bat` | Same host paths |
| Settings and deployment overrides | `config/*.json` settings and local configuration | Same, plus `.env` and Compose overrides |
| Logs | `_local/logs` | Log volume, normally `evejs-logs` |

The new release supplies `config/version.json`. The server adds new setting
defaults on startup. Keep the same Docker deployment settings across an
upgrade. The project name alone does not isolate a second deployment when its
volumes, network, and image use the same fixed names.

## Upgrade an existing SQLite save

The wizard and terminal setup run **Game save format** before refreshing
static tables. Keep Native Windows services stopped. Docker setup stops the
server and market for the migration and restarts them after setup completes.
The legacy converter preserves the original database and its sidecars in
`backup-<date>-pre-shared-schema` next to the save. A failed conversion
keeps the original save in place. See [Shared game schema](SHARED_GAME_SCHEMA.md)
for the conversion details.

The same step rebuilds a schema 35 save, which every shared-schema release
before schema 36 wrote, in schema 36. The server refuses a schema 35 save
until it is rebuilt. The rebuild removes the retired 24.01 AIR career goal
data: career goal progress moves into the 24.02 Career Program achievements,
and a career reward already claimed stays claimed, so nothing is paid twice.
The original database and its sidecars are kept in
`backup-<date>-pre-schema-36` next to the save. The step can be run again; it
leaves a save in the current format as it is.

Run the save upgrade by itself on Native Windows:

```powershell
.\SetupEveJS.bat -Mode native -Only save-upgrade
```

On Docker, stop the services and run the maintenance command from the selected
installation:

```sh
docker compose build init
docker compose stop server market
docker compose run --rm --no-deps maintenance upgrade-save
```

Continue the remaining upgrade steps before starting the services again.

Some releases add columns to a save that is already in the current format.
The server adds them itself when it opens the save and keeps every existing
row. For example, sovereignty development indices gained a daily-loss record
and a count of points gained since the last loss. Indices that were set before
that release start losing points from the first 11:00 UTC after the update.

## Updating to a release for a newer client build

Read the required client build in the setup wizard or in the update preview.
Choose a separate copy of that build if you play on this PC. For Docker
backend-only deployments, supply the matching exported client records when
game data needs regeneration. CCP's public SDE archive and the game client
have separate build numbers. See [Setup prerequisites](SETUP.md#before-you-start).

## Updating by hand

Use a new folder when moving the installation, keeping a separate copy of the
old version, or deploying manually. Follow the [Git checkout instructions](#from-a-git-checkout)
for a source installation.

### By hand: Native Windows

1. Close the game, server, and standalone market.
2. Extract the new release into a new folder. Copy the data and settings from
   the table above. Include the entire game store with its SQLite sidecars.
   Preserve any old-layout data listed under [Older installations](#older-installations).
3. Open the setup wizard in the new folder, or run:
   ```powershell
   .\SetupEveJS.bat -Mode native -ClientPath '<new EVE shared-cache copy>'
   ```
4. Start the Native server and verify the world. Keep the old folder and backup
   until you have checked your characters, inventory, and market.

### By hand: Docker

1. Record the resolved volume names with `docker compose config`. Stop the
   server and market from the old installation. Keep a stopped-volume backup.
2. Run `docker compose down` from the old folder if moving to a new folder.
   **Omit `--volumes` to retain world and market data.** If an old deployment
   stores portraits or logs only inside its containers, copy those files out
   before removing the containers. See [Older installations](#older-installations).
3. Extract the new release. Copy the host configuration, certificates, and
   Compose overrides. On a Linux Docker host, ensure the container can write
   to `_local/certs`. The standard image runs as UID 1000.
4. Export the matching client records on Windows if you need them. See
   [Manual Docker setup](SETUP.md#manual-docker-setup). Keep the same project
   and data volume settings. Run the upgrade and wait for health:

   ```sh
   docker compose config --quiet
   docker compose build init
   docker compose run --rm --no-deps maintenance upgrade-save
   docker compose run --rm --no-deps maintenance refresh-static-data
   docker compose up --detach
   docker compose ps --all
   ```

5. Confirm the `market` and `server` services are healthy. For local play,
   use `Play.bat` to verify login and chat.

### Older installations

See [the historical migrations](UPDATE_HISTORY.md#older-installations) for
the pre-SQLite store, legacy config, and old portrait locations. For older
Docker installs, [the historical Docker procedure](UPDATE_HISTORY.md#by-hand-docker)
includes commands to rescue container-only portraits and logs before container
replacement.

## From a Git checkout

Stop the services and update the checkout with Git. Run the wizard's setup
or use `SetupEveJS.bat -Mode native` or `SetupEveJS.bat -Mode docker`. Pass
`-ClientPath` for the matching client copy if it changed. Use the manual Docker
procedure for a Linux host.

## Moving to another PC

See [Moving a server to another PC](SETUP.md#moving-a-server-to-another-pc).

[Historical release notes and migrations](UPDATE_HISTORY.md)
