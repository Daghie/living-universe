# EVE.js setup and operations

This guide covers first-time setup, daily operation, configuration, maintenance,
and upgrades. Run commands from the repository root unless a section says
otherwise.

[Back to the project overview](../README.md).

## Before you start

Extract the EVE.js release ZIP into a writable local folder, or clone the
release's matching source branch. Open `SetupEveJSGui.bat` in the extracted
folder. The command-line examples below use PowerShell from the same folder.

For local play you need a separate, complete copy of **EVE 24.02 build
`3724492`**. Open the official EVE launcher's **Settings → EVE Online →
Browse Game Files** to locate the cache. When the launcher has the required
build, enable **Download the full EVE client** before copying it. If the live
launcher has moved to a different build, use a saved cache for the required
build. Check the `build` field in `tq\start.ini`. The cache copy should
contain `tq`, `ResFiles`, and `index_tranquility.txt` side by side. The
`tq` folder must also contain `resfileindex.txt` and
`resfileindex_Windows.txt`.

Keep the EVE.js folder and the client copy apart: do not extract EVE.js into
the client copy's folder (the one that holds `tq`) or any folder inside it.
Setup writes game data under the EVE.js folder and refuses to write into the
client. For example, use `E:\EVE\tq` for the client and `E:\EvEJS` for EVE.js.

Install the latest patch of **[Node.js 26 LTS](https://nodejs.org/en/download)**
for native setup or any setup that prepares the Windows client. Use at least
Node.js 26.13.1, which includes SQLite 3.54.1.
Docker supplies its own Node.js and SQLite. Docker backend-only setup needs
matching exported client records when it generates game data. You can export
them on another Windows PC with Node.js and 64-bit Python 3.10 or later.
Local-play setup checks for Python when it needs to extract those records.

The pinned client build is **3724492**. CCP published SDE archive **3720952**
on November 19, 2026. Setup uses that archive with records from the November 20
client and keeps both build numbers in the data provenance.

## Setup wizard

1. Choose **Docker** or **Native Windows** and select **Play on this PC**.
   Choose the separate cache copy and confirm the folder before setup patches
   it. The wizard offers recommended client firewall rules. **Backend only
   (localhost)**, offered with Docker, skips preparing the Windows client.
   The server still listens on
   [localhost](#localhost-only).
2. Choose a market. Both backends offer all four seeds. Docker defaults to the
   v1 starter market, and Native Windows defaults to **No standalone market**.
   If native market tools are missing, use **Install market build tools**,
   allow the installer to finish, and recheck.
3. **Check this PC** runs when the wizard opens or you switch between Docker
   and Native Windows. Docker checks the CLI, Compose, the Linux engine, and
   ownership of the deployment and its data volumes.
   Native Windows checks Windows Node.js and npm. **Play on this PC** also
   checks Windows Node.js and npm with Docker because client certificate
   setup uses them. Use the buttons next to blocked checks to download
   software, open Docker Desktop, install optional market build tools, or
   browse for the client copy. Reopen the wizard after installing Node.js
   or Docker Desktop so it picks up PATH changes. Select **Recheck** after
   fixing other blockers or changing the remaining setup options.
   Checks leave the installation unchanged. The wizard keeps a diagnostic log
   in the Windows temporary folder and can open it for you.
4. Select **Install**. The window shows the current step and its output.
   Long steps, such as building the Docker image, the game database, the
   market, or upgrading an old saved game, show "This can take up to 15
   minutes" with the time spent so far. Keep the window open until they finish.
   Setup installs the static game data and [generates the moon composition
   pack](#moon-composition-pack) if it is missing. It first upgrades a saved
   game from an older release, with either backend; see
   [Upgrade an existing SQLite save](UPDATING.md#upgrade-an-existing-sqlite-save).
   **Stop after this step** lets the current step finish before setup stops.
   **Retry** keeps completed steps and checks the prerequisites again.
5. For Docker, the wizard waits for healthy services and offers **Play** if
   you configured a client. For Native Windows, start the standalone market
   first if you selected it, then choose **Start server** or **Start server +
   Play**. For an existing installation, select **Repair setup** to recheck
   it or **Update from ZIP** to open the updater.

`SetupEveJS.bat` remains available for a terminal session or an unattended
install. Use `-MarketSeed v1` to select the starter market explicitly, or use
`v2`, `v3`, or `v4` for another seed. The wizard uses the same PowerShell setup engine.

## Localhost only

> **EVE.js is a localhost-only project. Run the server and EVE client on the same computer.** It is not hardened for a LAN, the public Internet, port forwarding, shared hosting, or untrusted users.

The supported address is `127.0.0.1`. The Docker configuration publishes every required port specifically on `127.0.0.1`, and native listener defaults are also loopback-only. Do not remove the `127.0.0.1:` prefixes from `compose.yaml`, change bind settings to `0.0.0.0` on the host, or forward these ports through your router.

## Recommended setup: Docker

Docker is the easiest backend setup. It builds a Linux image containing:

- the Node.js game server;
- the Rust market daemon and all four seed types: synthetic, Tranquility snapshot, cost-priced Jita and Iron Man;
- automatic first-run static game-data initialization;
- persistent game and market SQLite databases.

The Windows EVE client still runs directly on your computer; it does not run inside the Linux container.

### Guided first-time setup

Start [Docker Desktop](https://docs.docker.com/desktop/setup/install/windows-install/)
in **Linux containers** mode. First setup needs Internet access for image
dependencies and the EVE static data. Keep the default ports free
(`443`, `5222`, `26000`–`26002`, `26400`, `40110`, and `40111`).

Open **`SetupEveJSGui.bat`** and select **Docker → Play on this PC**.
Browse to the copied cache. Choose **v1 Synthetic starter** for a quick
Jita + New Caldari market, then select **Install** after the checks pass.
Setup builds the image, initializes data, starts the services, and prepares
the Windows client. Choose **Play** when setup finishes. For server-only
setup, choose **Backend only (localhost)**. Supply the client records from
[Manual Docker setup](#manual-docker-setup) for the first database build.

Setup requires the Compose `server` service to be enabled. If a local
`compose.override.yaml` places it in a profile, enable that profile before
running Docker setup. Stop any native game server first; do not run both game
servers against the same ports or world. For example, if the profile is named
`docker-server`, run `$env:COMPOSE_PROFILES = 'docker-server'` in PowerShell
before starting `.\SetupEveJSGui.bat` from that terminal.

Use a copied EVE installation. Do not patch the same installation you use for normal live play.

Release setup needs 64-bit Python 3.10 or later and access to the matching EVE
cache to generate the client tables. To initialize a backend-only release
without access to an EVE cache on that machine, follow the export step below.

### Configuration used by Docker

A fresh checkout or release already contains the complete `config/` directory. Compose bind-mounts that host directory at `/app/config`, so the container and Config Editor use the same files and configuration changes survive image rebuilds. Server startup creates any missing domain files, adds newly introduced defaults without overwriting saved values, and rejects unknown or invalid settings.

The shipped settings work without a `.env` file. To customize Docker-published ports or the browser-companion token, copy the example first and edit `.env`:

```powershell
Copy-Item .env.example .env
```

Use `config/*.json` for server, gameplay, world, mining, NPC, and economy behavior. Use `.env` only for Docker deployment values described in `.env.example`; supported `EVEJS_*` values passed by Compose override the corresponding JSON setting. Check the resolved mount, ports, and environment before building or starting:

```powershell
docker compose config --quiet
```

Editing an ordinary JSON setting requires only `docker compose restart server`. Changing a published port in `.env` requires `docker compose up --detach --force-recreate server` so Docker recreates the port mapping.

### Manual Docker setup

Export the client records from a matching EVE cache on Windows.
Run this from the same release with Node.js and 64-bit Python 3.10 or later.

```powershell
.\tools\DatabaseCreator\CreateDatabase.bat --export-client-records --client-root "<EVE shared cache>"
```

Copy the resulting `_local/client-records/<build>` to the same relative path
on the Docker host. Repeat the export after changing client builds or when
Docker asks for an updated dataset list. Running the same export command
reuses a valid export or replaces an outdated one after validating the new
records. Docker generates the tables from those records and the matching CCP SDE.

#### 1. Build the Linux image

Open PowerShell in this project folder and confirm Docker is using Linux containers:

```powershell
docker info --format '{{.OSType}}'
```

It should print `linux`. Build the shared local image:

```powershell
docker compose build init
```

The equivalent image-only build command is:

```powershell
docker build --tag evejs-local .
```

#### 2. Choose and build the market once

There is one Rust market daemon and four ways to populate its SQLite database. Docker never chooses or replaces a market during normal startup. List the choices:

```powershell
docker compose run --rm --no-deps market-tools engines
```

For the recommended fast, repeatable synthetic market:

```powershell
docker compose run --rm --no-deps market-tools rebuild v1 --preset jita_new_caldari
```

Alternatively, use the latest EVE Ref Tranquility station-market snapshot:

```powershell
docker compose run --rm --no-deps market-tools rebuild v2 `
  --order-filter market-scope-with-npc `
  --market-solar-system-id 30000142
```

Or seed Jita 4-4 from the game's own manufacturing cost, with the Tranquility NPC catalog underneath it:

```powershell
docker compose run --rm --no-deps market-tools rebuild v3
```

Or start an Iron Man run with only authentic NPC stock and buybacks (BPOs, skillbooks, command centers and trade goods):

```powershell
docker compose run --rm --no-deps market-tools rebuild v4
```

The first rebuild generates the static game tables. Docker uses a complete
extracted SDE for the pinned build if one is already in the data volume.
Otherwise it extracts a cached ZIP or downloads about 100 MB from CCP. V2, v3 and v4 additionally download the current market snapshot.

#### 3. Start the backend

```powershell
docker compose up --detach
```

Follow progress with:

```powershell
docker compose logs --follow init market server
```

Press `Ctrl+C` to stop following logs; the containers keep running. The backend is ready when `docker compose ps --all` shows `market` and `server` as healthy and `init` as exited with code `0`:

```powershell
docker compose ps --all
```

#### 4. Prepare the Windows client once

After the Docker server is healthy, open `SetupEveJSGui.bat`, choose
**Docker → Play on this PC**, and browse to your copied cache. After the checks
pass, select **Install**.

Setup reuses the existing image, game database, and market. It patches the
selected client copy, points it at `127.0.0.1`, and installs trust for the Docker
CA. Compose mounts the project's `_local\certs` directory so the same CA survives
container recreation.

#### 5. Play

Keep the Docker backend running, then launch the client on Windows:

```text
Play.bat
```

### Daily Docker use

```powershell
# Start or resume the backend
docker compose up --detach

# Check health
docker compose ps

# Follow server and market logs
docker compose logs --follow server market

# Stop the backend but keep all data
docker compose down
```

After pulling project updates, rebuild without resetting data:

```powershell
docker compose up --build --detach
```

The initializer prepares static game data and creates the moon composition pack
if it is missing. Market creation and replacement use the explicit
`market-tools rebuild` commands below because the market database also contains
player orders and history.

### Market seed engines and maintenance

V1, v2, v3 and v4 are seed types for the same Rust market daemon. All four produce `market.sqlite`.

| Engine | Source | Best use |
|---|---|---|
| `v1` | Deterministic synthetic prices and quantities from local static data | Fast, repeatable local worlds |
| `v2` | Latest EVE Ref Tranquility station-order snapshot | TQ-like station liquidity and NPC stock |
| `v3` | Manufacturing cost computed from local static data, plus the Tranquility NPC catalog | A cost-anchored Jita trade hub with authentic NPC blueprints and skillbooks |
| `v4` | Only authentic NPC orders from the Tranquility snapshot | Iron Man runs: NPC BPOs, skillbooks and other NPC stock; players produce the rest |

V1 supports `jita_new_caldari`, `jita_only`, `new_caldari_only`, and `full_universe`. List them with:

```powershell
docker compose run --rm --no-deps market-tools presets
```

For a full-universe synthetic market on Native Windows, open
`tools\market-seed\BuildMarketSeedGui.bat` and choose **Full Universe**.
For a fresh Docker market, run the following after building the image. For
an existing database, follow [the market rebuild instructions](#rebuild-an-existing-market).

```powershell
docker compose run --rm --no-deps market-tools rebuild v1 --preset full_universe
```

> **Size warning:** `full_universe` can produce hundreds of millions of rows. It is not recommended for ordinary local use.

V2 supports `all-station`, `npc-only`, `player-only`, `market-scope`, and `market-scope-with-npc`. It imports station orders only; player-structure orders are excluded. Inspect the currently published source snapshot without rebuilding:

```powershell
docker compose run --rm --no-deps market-tools snapshot-info
```

V2 reuses the current matching snapshot from the persistent download cache by default. Add `--fresh-download` to a v2 rebuild command to ignore that cache and download the snapshot again.

V4 reuses the v2 importer and cache with a strict Iron Man filter: NPC orders only,
at original stations, prices and quantities, including NPC buybacks. Custom-station
stock is disabled. Run `docker compose run --rm --no-deps market-tools rebuild v4`
with `server` and `market` stopped. Add `--fresh-download` to fetch the snapshot again.

V3 is new. It prices Jita 4-4 from the game's own manufacturing cost — each type costed bottom-up through its blueprint tree, then asked at 3x that cost and bid at 1x — and lays the Tranquility NPC catalog underneath it: T1 blueprint originals, skillbooks, planetary command centers, and the trade goods NPCs buy back, at the stations, prices, and volumes TQ itself uses. Its prices come from a manifest committed to this repository, so every deployment seeds identical economics and a build is deterministic and offline once the snapshot is cached. V3 takes no preset or order filter; `rebuild v3` is the whole command. Add `--skip-overlay` to build the Jita seed without the NPC catalog, or `--fresh-download` to ignore the cached snapshot.

A money-pump audit gates a v3 rebuild. If any loop would let a player turn seed-bought goods back into more ISK than they cost, the candidate is not installed and the live market database is left exactly as it was. See [the v3 seeder guide](../tools/market-seederv3/README.md) for the detail and [Readme](../tools/market-seederv3/README.md) for the design.

#### Rebuild an existing market

> **Destructive operation:** a market rebuild replaces seeded liquidity, player orders, order events, consumed stock, and market history. The tool automatically retains a timestamped backup of the previous valid database, but you should still treat this as maintenance and log players out first.

Stop both runtime services, run exactly one rebuild, then start them again:

```powershell
docker compose stop server market

# Synthetic v1 example
docker compose run --rm --no-deps market-tools rebuild v1 --preset jita_only

# OR snapshot-based v2 example
docker compose run --rm --no-deps market-tools rebuild v2 `
  --order-filter market-scope-with-npc `
  --market-solar-system-id 30000142

# OR cost-priced Jita v3 example
docker compose run --rm --no-deps market-tools rebuild v3

docker compose up --detach market server
```

The market daemon and rebuild command use a volume lock. A rebuild refuses to run while the market container still has the database open. Candidates are built and validated separately, the existing database is backed up, and only then is the candidate installed. A v3 rebuild adds its money-pump audit to that sequence, between the build and the validation, and stops there when the audit fails.

#### Inspect, back up, and restore the market

```powershell
# Manifest, row counts, SQLite validation, and backup count
docker compose run --rm --no-deps market-tools status

# Full Rust daemon validation; stop server and market first
docker compose stop server market
docker compose run --rm --no-deps market-tools doctor

# Create a named backup while they remain stopped
docker compose run --rm --no-deps market-tools backup before-experiment

# List retained backups
docker compose run --rm --no-deps market-tools backups

# Restore the newest backup, then restart
docker compose run --rm --no-deps market-tools restore latest
docker compose up --detach market server

# Show every market-tools command
docker compose run --rm --no-deps market-tools help
```

Backups live under `/var/lib/evejs/market/backups` in the persistent `evejs-data` volume.

Runtime market inspection is also available while the backend is running:

```powershell
curl.exe http://127.0.0.1:40110/health
curl.exe http://127.0.0.1:40110/v1/manifest
curl.exe http://127.0.0.1:40110/v1/diagnostics
```

The `/v1/` URL is the HTTP API version; it is unrelated to the v1/v2/v3 seed-engine choice.

### Docker command reference

| Task | Command |
|---|---|
| Build the image | `docker compose build init` |
| Start everything | `docker compose up --detach` |
| Show all service states | `docker compose ps --all` |
| Follow runtime logs | `docker compose logs --follow server market` |
| Restart Node only | `docker compose restart server` |
| Stop runtime services | `docker compose stop server market` |
| Stop containers but retain data | `docker compose down` |
| Open a shell in Node | `docker compose exec server sh` |

### Content packs

Every release ships its content packs in a folder called `content-packs` inside
the installation, and **the server installs whatever is in there when it
starts**. There is nothing to run: set up, start the server, and the optional
content is in.

To run without a pack, delete its file from that folder and start the server
again. That is the only control, and it works the same way on native and Docker.
Deleting a file only deactivates the pack — the copy in your game store is kept,
so putting the file back switches it on again without another download.

The server says what it did, for example:

```text
[ContentPacks] installed 9 content pack(s): evejs.booster-production@1.0.0, ...
```

Packs are read once, at startup, so a change needs a restart. If the folder holds
two versions of the same pack the newer one wins and the log names the older file
as safe to delete.

Installed packs live with the persistent game store, so upgrades and container
replacement retain them. `.\ContentPacks.bat status` or
`docker compose run --rm --no-deps content-tools status` inspects the active set,
and the command line can still install and remove by hand — useful on a headless
host, though the folder wins again on the next start. See
[Installing and removing content packs](CONTENT_PACKS.md) for the
complete native and Docker procedures. The
[content-pack tool guide](../tools/ContentPacks/README.md) contains the compact CLI
reference.

### Reset all player missions

Run `tools\Maintenance\ResetMissions.bat`. It detects whether the live game
database is Docker-backed or native, asks for an explicit confirmation, and resets
mission state for every character. In Docker mode it stops the game-server container
for the offline write and restarts it afterward if it was running. In native mode,
close the game-server window before running it.

The reset clears offered and accepted missions, mission history, decline timers,
career-agent completion, Storyline progress, and Epic Arc progress. It does not delete
characters, items, wallets, standings, or mission rewards already received.

For unattended maintenance, the same launcher accepts `-Yes`. Use
`-Deployment Docker` or `-Deployment Native` only when you need to override its safe
auto-detection, and `-NoRestart` to leave a previously running Docker server stopped.

Run `tools\Maintenance\ResetActiveMissions.bat` to clear current offers,
accepted missions, and pending Storyline offers for all characters. This keeps
mission history, decline timers, Career Agent progress, Storyline counters and
past outcomes, and Epic Arc progress. Both launchers accept the same options.

To clear a single mission instead, give the character and the agent:
`tools\Maintenance\ResetMissions.bat -CharacterID <character ID> -AgentID <agent ID>`.
It removes that character's offered or accepted mission with that agent and the
mission's journal bookmarks, so the agent offers it again. Mission history, Epic Arc
progress and every other mission stay. Use it when one mission was saved in a broken
state, for example a Tevis Jak mission (agent 3019369) from before 2026-11-09.

If your Docker image predates the mission reset tools, run
`docker compose build init` before using either launcher.

### Compact the game database

`_local\gameStore\gamestore.sqlite` never shrinks on its own: SQLite keeps the space
that deleted and rewritten rows leave behind, and over time most of the file can be
free space. To give it back, stop the server and run:

```text
node tools\Maintenance\vacuum-gamestore.js
```

It takes the store's exclusive maintenance lease first, so it refuses while the server
or another tool is using the store, and it prints the size before and after.
`--dry-run` only reports the size and how much of it is free; it changes nothing and is
safe while the server runs. `--store-root <folder>` points it at another gameStore
folder. A 796 MB development store came down to 37 MB this way.

The tool is not in the Docker image yet, so Docker installs cannot run it.

### Changing server configuration

Server configuration lives in the repository-root `config/` directory. The version and configuration schema are recorded in `config/version.json`. The following files group settings by purpose.

| File | Settings | Contents |
|---|---:|---|
| `config/version.json` | — | EvEJS release and config-schema versions; managed by EvEJS, not a gameplay setting |
| `config/server.json` | 35 | Development login, logging, listeners, sockets, presence, proxy, and service endpoints |
| `config/gameplay.json` | 14 | Characters, skills, subscriptions, structures, missions, and login rewards |
| `config/world.json` | 22 | Abyssal space, wormholes, system loading, simulation, and scenery |
| `config/mining.json` | 56 | Mining mechanics, resource sites, NPC mining fleets, compression, and ledgers |
| `config/npc.json` | 27 | Belt rats, authored NPCs, CONCORD, and Crimewatch |
| `config/economy.json` | 18 | Industry, market-daemon client, HyperNet, and New Eden Store settings |

The files use standard JSON with nested sections; comments and trailing commas are not valid. Unknown settings, invalid types, and out-of-range values stop startup with the exact file and property path instead of being silently ignored. On first run, all seven files are seeded with suitable defaults; later releases add newly introduced settings without overwriting values you already saved. Existing `evejs.config.json` or `evejs.config.local.json` files are accepted only as one-time migration inputs and are archived under `_local/config-backups/` after a successful migration.

#### Using the Config Editor

On Windows, launch the graphical editor from the repository root:

```powershell
.\tools\ConfigEditor\OpenServerConfig.bat
```

The editor detects native and Docker deployments. Check the detected mode and database status on the Bridge page before editing player data. Use **Build database** there to create a missing database. If Docker is unavailable, start Docker Desktop or select **Native** in Preferences to use the native database deliberately.

The Settings page lists Server, Gameplay, World, Mining, NPC, and Economy settings from the same schema used by the server. It shows their descriptions, persisted values, and effective environment overrides. Saving uses the central config manager and its validation rules. The release version is shown as read-only metadata.

For a non-graphical schema/config diagnostic, run:

```powershell
node .\tools\ConfigEditor\core\cli.js settings-export
```

For ordinary Docker-side setting changes, restart the server container after saving:

```powershell
docker compose restart server
```

The `config/` directory is mounted into the container, so an image rebuild is no longer required. If you change a published Docker port, edit the matching value in `.env` and recreate the container with `docker compose up --detach --force-recreate server`; a restart cannot change an existing port publication.

Configuration precedence is:

```text
schema defaults < config/<domain>.json < supported EVEJS_* environment variables
```

Compose intentionally overrides container-only plumbing such as bind hosts, the market daemon address, and the persistent data path. Its configurable public ports come from `.env` (`EVEJS_SERVER_PORT`, `EVEJS_IMAGE_SERVER_PORT`, `EVEJS_MICROSERVICES_PORT`, and `EVEJS_REDSHIFT_MONITOR_PORT`). Their shipped defaults mirror `config/server.json`; keep the two aligned when changing Docker ports. XMPP remains fixed at the packaged client's protocol port, `5222`. Host publications remain bound to `127.0.0.1`.

The development-friendly behavior from earlier releases remains enabled by default: automatic account creation and password bypass, fake-cash purchasing, and HyperNet development grants/seeding are all available on a fresh local server. Treat those defaults as local-development defaults; review them before exposing a modified deployment beyond loopback.

Rust market runtime and seeder tuning are separate from the Node JSON configuration. Routine seed selection belongs in the `market-tools rebuild` arguments; advanced defaults live in `docker/market-server.toml`, `docker/market-seed.toml`, `docker/market-seed-v2.toml`, and `docker/market-seed-v3.toml` and require an image rebuild.

### Docker persistence

Both SQLite databases, retained market backups, downloaded snapshots, generated static data, and uploaded character portraits and alliance logos live in the named volume `evejs-data`. Server log files and Node diagnostic reports live in the separate named volume `evejs-logs`. Normal `stop`, `down`, image rebuild, and container replacement operations preserve both volumes. See [Upgrading and moving your server](#upgrading-and-moving-your-server) for the steps to carry them to a new version, folder, or PC.

> **Data-loss warning:** `docker compose down --volumes` deletes the entire Docker world state, including accounts, characters, inventory, and market state. Use it only when you intentionally want a completely fresh server.

Docker data is separate from the native `_local\gameStore` and `externalservices\market-server\data\generated` paths. Existing native state is not imported automatically.

> **Upgrading from a version whose `compose.yaml` bind-mounted `./_local/gameStore`:** on those versions the live game store was the `_local/gameStore` folder in the install directory, not the volume. Before starting this version, import that folder into the volume once (from the old install folder, with everything stopped):
>
> ```
> docker run --rm -v evejs-data:/data -v "${PWD}/_local/gameStore:/src" alpine sh -c "mkdir -p /data/gameStore && find /data/gameStore -mindepth 1 -delete && cp -a /src/. /data/gameStore/ && chown -R 1000:1000 /data/gameStore"
> ```
>
> Skip this on fresh installs, or if your `_local/gameStore` has no `gamestore.sqlite`.

### Default local ports

| Local address | Purpose |
|---|---|
| `127.0.0.1:26000` | Main game TCP server |
| `127.0.0.1:26001` | Image server |
| `127.0.0.1:26002` | Local HTTP proxy and gateway |
| `127.0.0.1:443` | Local HTTPS assets used by the client |
| `127.0.0.1:5222` | XMPP chat |
| `127.0.0.1:26400` | Redshift monitor endpoint |
| `127.0.0.1:40110` | Rust market health and diagnostics |
| `127.0.0.1:40111` | Rust market RPC |

The containerised server reaches the market over the compose network, so it does
not need either published port. `40111` is published for the case where the game
server runs on the host against a market running in Docker: point the host
server at `127.0.0.1:40111` (the `marketDaemonHost`/`marketDaemonPort` defaults).
Only one server may use the market database at a time — the market holds an
exclusive lock — so do not run the containerised `server` service and a host
server together.

## Browser companion

The browser client in the sibling repo `evejs-web-poc` talks to the `/_evejs-web/v1`
gateway on port `26002`. It runs natively or in Docker, independently of how this server
runs, and every combination works — but two of the four need one setting here.

**You do not have to do any of this by hand.** Start this server however you normally do,
then run `SetupWebClient.bat` in the `evejs-web-poc` folder. It detects how this server is
running, writes the shared secret into `.env` in *both* folders, and starts the client. The
rest of this section is what that script does, and what to change if you would rather do it
yourself.

### The gateway is loopback-only unless you give it a token

The gateway authorizes a token-less caller **only when the peer's socket address is
`127.0.0.1` or `::1`** (`authorizeGatewayRequest` in
`server/src/_secondary/express/evejsWebGateway.js`). That is the address this server
observes on the socket, not the address the caller dialled — and Docker rewrites it:

| Direction | Address this server sees | Token-less? |
|---|---|---|
| host process → native server | `127.0.0.1` | yes |
| host process → published port of the `server` container | `172.x.0.1` (bridge gateway) | **no** |
| another container → the `server` container | `172.x.0.3` (peer container) | **no** |
| container → native server via `host.docker.internal` | `127.0.0.1` (Docker Desktop) | yes |

So moving this server into Docker breaks a companion that was working a minute ago, on the
same `http://127.0.0.1:26002/...` URL, with the port published and the container healthy.
The gateway simply answers `401`.

Set a shared secret. Copy `.env.example` to `.env` in this folder and fill it in, then use
the **same** value in `evejs-web-poc/.env`:

```powershell
Copy-Item .env.example .env
powershell -Command "[Convert]::ToBase64String((1..32|%{Get-Random -Max 256}))"
```

`compose.yaml` passes `EVEJS_WEB_GATEWAY_TOKEN` into the `server` container; a native run
picks it up from the process environment. Leaving it empty is safe and keeps the gateway
loopback-only, which is correct when nothing outside this machine's loopback talks to it.

This does **not** relax the localhost-only rule at the top of this file. The token is what
lets a *local* container reach the gateway now that its peer address is no longer loopback;
the published ports stay bound to `127.0.0.1`.

### Reaching this server from a container

`compose.yaml` names its network `evejs-net` and gives the `server` service the alias
`evejs-server`, so a sibling compose project can attach to that same bridge and reach
`http://evejs-server:26002/_evejs-web/v1` directly. Container-to-container traffic never
touches a published host port. `evejs-web-poc/compose.evejs-docker.yaml` does exactly this
and joins `evejs-net` as an **external** network — this project owns it, so bring this one
up first.

The companion also reads static gameStore tables and the SDE off disk for type, station and
system names. In Docker those live in the `evejs-data` volume, which the companion mounts
read-only; see that repo's README for the details.

## Native Windows setup

Install the latest patch of Node.js 26 LTS and prepare the matching EVE client
copy as described above. The first native setup needs Internet access for npm
and the static data. Windows may ask for elevation when adding the recommended
firewall rules or installing the optional market build tools.

### First-time setup

Install 64-bit Python 3.10 or later before setting up a release. Database setup
reads the selected EVE cache and the matching CCP SDE.

Open **`SetupEveJSGui.bat`** and select **Native Windows → Play on this PC**.
Browse to the copied cache and choose whether to include the standalone market.
Select **Install** after the checks pass. Once setup finishes, start the market
if you selected it, then choose **Start server + Play**.

### Command-line setup and diagnostics

```powershell
# Install from PowerShell.
.\SetupEveJS.bat -Mode native -ClientPath 'D:\EVEJS Client'
.\SetupEveJS.bat -Mode docker -ClientPath 'D:\EVEJS Client'

# Check prerequisites without installing anything.
.\SetupEveJS.bat -Mode native -Preflight -ClientPath 'D:\EVEJS Client'

# Check the progress of an existing installation.
.\SetupEveJS.bat -Mode native -Status

# Set up a backend without a client or standalone market.
.\SetupEveJS.bat -Mode native -SkipClient -SkipMarket -NonInteractive
```

The same `-Preflight` and `-Status` switches work with `-Mode docker`. Preflight
reports blockers and exits before making changes. Status inspects installed
components. For Docker it can verify volume contents through a running market
container. Run setup again to continue after correcting a blocker. An
unattended install needs `-SkipClient` or a usable client path supplied
with `-ClientPath` or from your existing launcher configuration.

The Rust installer (offered by the optional market step) may install the MSVC Rust toolchain, Visual Studio C++ Build Tools, and a Windows SDK. Native server listeners default to `127.0.0.1`; keep all bind-host settings on loopback.

<details>
<summary>The individual launchers, if you prefer to run them yourself</summary>

```powershell
npm ci
npm --prefix server ci
```

1. `tools\ClientSETUP\StartClientSetup.bat`
2. `tools\DatabaseCreator\CreateDatabase.bat`
3. `tools\InstallRustForMarket.bat`
4. `BuildMarketSeed.bat` — choose a seed type; for a quick starter market, choose **v1**, then **Jita + New Caldari**
5. `StartMarketServer.bat` — choose the release-server option
6. `StartServer.bat` — choose **Server + Play**

</details>

### Daily native use

1. If you installed the standalone market, run `StartMarketServer.bat` and leave it open.
2. Run `StartServer.bat` and choose **Server + Play**.
3. Use `Play.bat` when the backend is already running.

Choose **Server only** in `StartServer.bat` when you do not want to launch the
client.

To regenerate the static tables in the native game database, stop the server
and run the following. The command uses the configured EVE cache. You can also
pass `--client-root "<EVE shared cache>"`.

```text
tools\DatabaseCreator\CreateDatabase.bat /force
```

Market reseeding replaces the market SQLite database, including live player market state. Back it up before deliberately reseeding.

## Moon composition pack

Both setup launchers generate the pack after installing static game data. An
existing pack is kept on subsequent runs, so each moon keeps its assigned ores.
The pack is generated from the installed moon mining points using the default
seed `EveJS`. On native installs, you can set `EVEJS_MOON_WORLD_SEED` before
the first setup to choose a different world.

- **Native Windows** stores the pack in `_local\gameStore\moon-compositions.json`.
- **Docker** stores it in `/var/lib/evejs/gameStore/moon-compositions.json` inside
  the persistent `evejs-data` volume.

To fill in a missing pack on an existing native install, run setup again or run
the generator directly after the static data is installed.

```powershell
node tools\moon-data\generate-moon-composition-pack.js --if-missing --out _local\gameStore\moon-compositions.json
```

For an existing Docker install, run setup again or initialize the volume with
the current image. Restart any running game server after adding the pack so it
can load the new data.

```powershell
docker compose run --build --rm init
```

Keep the pack with your [server data backups](#upgrading-and-moving-your-server).

## Upgrading and moving your server

Everything your server remembers — accounts, characters, ships, wallets, uploaded portraits, and market state — is kept separately from the program files. Upgrading is therefore always the same idea: **replace the program files, keep the data.** You never need to rebuild the game database to install a new version.

This section covers where that data lives and how to move a server to another
PC. For the upgrade itself — with the updater or by hand — see
[Updating EvEJS](UPDATING.md).

### Where your data actually lives

**Docker** keeps world state in the named volume `evejs-data` and post-mortem server diagnostics in `evejs-logs`. Volumes are found by name, not by folder, so you can move or replace the install folder freely and retain both the world and its recent diagnostic history.

| Volume path | What it holds |
|---|---|
| `evejs-data:/var/lib/evejs/gameStore/` | game database, characters, and uploaded portraits and alliance logos |
| `evejs-data:/var/lib/evejs/market/` | market database and its retained backups |
| `evejs-data:/var/lib/evejs/sde/` and `/var/lib/evejs/downloads/` | static data and cached downloads |
| `evejs-logs:/` | `server.log`, process-lifecycle/TiDi logs, captures, and Node diagnostic reports |

Server settings are deliberately host files rather than world state. Carry the
`config/` directory too, plus `.env` when you customized Docker ports or the web
gateway token.

**Native Windows** keeps everything inside the install folder. These are the parts to carry forward:

| In the install folder | What it holds |
|---|---|
| `_local\gameStore\` | game database, characters, and uploaded portraits and alliance logos |
| `externalservices\market-server\data\generated\` | market database |
| `config\` | your versioned server settings |

> **Upgrading from a version released before 25 July 2026:** uploaded character portraits used to be written into the program files, at `server\src\_secondary\image\generated\Character`. That is why they were left behind whenever an install was copied to a new folder, and why rebuilding a Docker container erased them. They now live in `_local\gameStore\images`, beside the game database, so they travel with everything else. The server keeps reading the old location in the meantime, so nothing breaks if you upgrade first and migrate later; [Older installations](UPDATING.md#older-installations) has the one-time copy that brings old portraits across.

### Doing the upgrade

In your current installation, open **`SetupEveJSGui.bat` → Update from ZIP**
and pick the release ZIP. The updater backs up the program files under
`_backup` and runs the new release's setup for your existing backend and
data. Use `UpdateEveJS.bat` directly if your installation has the updater
but no setup wizard. The standalone `EvEJS-Updater.zip` serves older installs.

**LU worlds: never copy the save or settings by hand; use `move-world`. In the new folder, set up but never started, run `node tools/lu-update.js move-world --from "<old folder>" --dry-run` to look, then the same line without `--dry-run`. The "by hand" path below is not for LU worlds.**

**By hand** still works and is the documented fallback: unpack the new version
into a new folder and bring your data across. It is what to use for a non-Windows
Docker host, or when you want the old installation left exactly as it is.

Both paths, the full manual steps for native and Docker, and the one-time
migrations for older installations are in
**[Updating EvEJS](UPDATING.md)**.

### Moving a server to another PC

**Docker.** Stop the server with `docker compose down`, then pack the world and
diagnostic volumes into files:

```
docker run --rm -v evejs-data:/data -v "${PWD}:/backup" alpine tar czf /backup/evejs-data.tar.gz -C /data .
docker run --rm -v evejs-logs:/logs -v "${PWD}:/backup" alpine tar czf /backup/evejs-logs.tar.gz -C /logs .
```

Copy both archives, `config/`, and any customized `.env` to the new PC,
install the same EVE.js version there, and unpack the volumes before the first start:

```
docker run --rm -v evejs-data:/data -v "${PWD}:/backup" alpine sh -c "cd /data && tar xzf /backup/evejs-data.tar.gz && chown -R 1000:1000 /data"
docker run --rm -v evejs-logs:/logs -v "${PWD}:/backup" alpine sh -c "cd /logs && tar xzf /backup/evejs-logs.tar.gz && chown -R 1000:1000 /logs"
```

The same two commands make a complete backup and restore on one PC.

**Native Windows.** Copy the whole install folder to the new PC. Open
`SetupEveJSGui.bat`, select **Native Windows → Play on this PC**, and browse
to the copied client on that PC to set up local certificate trust.

## Troubleshooting

- `docker compose ps` — check container and health status.
- `docker compose logs --tail 200 init market server` — inspect recent startup failures.
- `docker compose cp server:/var/lib/evejs/logs ./evejs-server-logs` — copy the persistent application logs and Node reports into a normal host folder for incident review.
- `curl.exe http://127.0.0.1:26002/health` — check the Node HTTP side.
- `curl.exe http://127.0.0.1:40110/health` — check the Rust market.
- If Docker cannot publish port `443`, stop the other local program using it before starting EVE.js.
- If the market database is missing, run `docker compose run --rm --no-deps market-tools status`, then choose an explicit v1, v2, v3 or v4 rebuild command above.
- If a v3 rebuild stops on its money-pump audit, the live market database was not replaced; read the reported loops before changing any pricing and rebuilding.
- If a rebuild says the market is in use, run `docker compose stop server market` and retry it.
- If the client rejects local TLS, rerun the wizard with **Docker → Play on
  this PC** so it can install trust for the persisted Docker CA.

## Related documentation

- [Launcher guide](LAUNCHERS.md)
- [Installing and removing content packs](CONTENT_PACKS.md)
- [Market setup](MARKET_SETUP.md)
- [Market seeder guide](MARKET_SEEDER.md)
- [Jita index seeder, v3](../tools/market-seederv3/README.md)
- [Iron Man NPC-only seeder, v4](../tools/market-seederv4/README.md)
- [Troubleshooting](TROUBLESHOOTING.md)
- [Tools and admin basics](TOOLS.md)
