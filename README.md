# Living Universe

A local EVE Online server that keeps running when nobody is watching it.

This is [EVE.js](#upstream) 261126.2 with the X-Eve Living Universe mod merged into it — one tree,
not a base plus a patch set. Stock EVE.js gives you a server the client can log into. Living
Universe fills it: five thousand persistent pilots who mine, haul, manufacture, trade and get shot
at whether or not you are in the system, and an economy where the ore one of them pulled out of a
belt is the mineral another one builds a ship from.

Targets **EVE client build 3724492**. Node 26 and a Rust market daemon. **Playing it needs
Windows** — the launchers drive the EVE client; working on it does not.

> **Localhost only.** Everything binds to `127.0.0.1` by design. This is not hardened for a LAN,
> the public Internet, port forwarding, shared hosting, or untrusted users — the default profile
> creates accounts on demand and skips password checks. Do not forward these ports.

## What the mod adds

- **Persistent pilots** with affiliations, roles, racial doctrines, real fits and portraits. Local
  chat shows the ones actually in your system; the ones in transit are correctly absent.
- **Virtual travel** across the whole universe on deadlines, with ships materialized only where a
  player can see them. That is what makes five thousand of them affordable.
- **A closed economy** — mining, freight, refining, manufacturing and market flows over conserved
  inputs and completed deliveries. Nothing is spawned into existence to make the numbers work.
- **Consequences.** Combat, pirate activity and security responses you can witness, losses that
  create replacement demand, war procurement players can fill, and a mobilization controller that
  scales industry when losses outpace recovery.
- **Industrial crews** you can hire and command once the server owner turns hiring on (off in the
  shipped settings), with their own chat presence, pooled defensive drones and durable navigation. `tools/lu-monitor/` is the interface.
- **Gates on all of it.** Estate, wormhole, live-event and X-Eve experimental systems each sit
  behind their own switch. A fitted module that never fires is usually a gate, not a bug —
  [docs/NPC-ENGINE.md](docs/NPC-ENGINE.md).

The reference tick is **100 ms**. Treat 120 ms p95 as a warning and 130 ms p95 as a load-test
ceiling, not a target you play at.

## What a clone does not give you

A clone will not run. Three things are missing and none of them can be in git:

| Missing | Where it comes from |
| --- | --- |
| The EVE client, shared cache build `3724492` | Your own copy. Copy it — do not patch the installation you play live on. |
| CCP's static data export | Downloaded during setup, about 511 MB. |
| A generated game database, certificates, world state | Built on first run. |

Setup handles the second and third. The first is yours to supply.

## Setup

```
SetupEveJS.bat
```

One launcher, run from the repository root. It installs the packages, generates the certificates,
builds the game database, offers the market build, and opens the client wizard — in that order,
because the order matters. Every step checks what is already done, so it is safe to re-run after an
interruption or after pulling.

```
SetupEveJS.bat -Status          # report where you are, change nothing
SetupEveJS.bat -Mode native     # take the native path rather than auto-detecting
```

You need Node.js 26.13.1, the copied client at build `3724492`, Internet access for npm and the static
data, and administrator permission for the certificate install. The optional market step may
install the MSVC Rust toolchain and the Visual Studio C++ build tools; that is
`tools\InstallRustForMarket.bat` and you can run it separately.

## Playing

```
StartServer.bat        # choose Server + Play
```

**Run `StartServer.bat` alone.** Stock EVE.js wants the market daemon started first; Living
Universe replaces that. `StartServer.bat` owns the whole market lifecycle — seed if missing, sync
the station topology, build, stamp, start — and starting the market yourself leaves it running
without a build stamp, which makes the next launch refuse with *"the running market service is
older than the installed sources"*. If you hit that: stop the market, run `StartServer.bat`.

`Play.bat` is client-only, for when the backend is already up. It waits for the universe, the
market stock cache and the proxy before launching the client. `PlayDebug.bat` does the same but
starts the client with its debug console, keeps its own window open, and writes a crash report
from the Windows event log if the client dies.

The first launch compiles the Rust market daemon and can take several minutes. Later launches
rebuild it only when its sources change.

### Ports

All on `127.0.0.1`:

| Port | |
| --- | --- |
| 26000 | game server (TCP) |
| 26001 | image server |
| 26002 | microservices and the web gateway |
| 26003 | CDN loopback (HTTPS) |
| 40110 / 40111 | market daemon — health, then RPC |
| 5222 | XMPP chat |

## Configuration

Settings live in `config/`, one JSON file per domain: `server`, `gameplay`, `world`, `mining`,
`npc`, `economy`, and `xeve` for everything Living Universe adds. 561 settings in total, 366 of
them the mod's own. `config/version.json` is metadata the server manages, not a setting.

Unknown keys, wrong types and out-of-range values stop startup naming the exact file and property
path, rather than being ignored. New settings introduced by a later version are added without
overwriting values you have saved.

```powershell
.\tools\ConfigEditor\OpenServerConfig.bat          # graphical, generated from the same schema
node .\tools\ConfigEditor\config-manager-cli.js export   # the non-graphical equivalent
```

Precedence, lowest first:

```
schema defaults
  → config/<domain>.json
    → evejs.config.x-eve.json          the mod's shipped play profile — verified, do not edit
      → evejs.config.x-eve.local.json  yours, never shipped
        → EVEJS_* environment variables
```

The two `evejs.config.x-eve*.json` layers are a compatibility shim from the port; no runtime code
reads them directly, and values set there apply to resolved config without ever being written back
into `config/*.json`. Put your own capacity and gate overrides in `config/xeve.json` or the
`.local` file — [docs/LIVING-UNIVERSE.md § Config layering](docs/LIVING-UNIVERSE.md#config-layering-in-the-ported-tree).

## Your world, and keeping it

Git covers the code and nothing else. Characters, corporations, wallets, the market, uploaded
portraits and the TLS certificates are all generated state that `.gitignore` excludes deliberately,
and nothing else protects them.

| In the install folder | What it holds |
| --- | --- |
| `_local/gameStore/` | the game database, characters, and uploaded portraits |
| `externalservices/market-server/data/generated/` | the market database |
| `config/` | your settings |

Upgrading is always the same idea: **replace the program files, keep the data.** To update, run
`node tools/lu-update.js update --install <your install>` from the new release (see the
[install guide](docs/living-universe/guide/71-install-and-updates.md)). It backs up and keeps your
world, market, settings and certificates. By hand, unpack the new version into a new folder, copy
those three across plus `_local/certs/` and `evejs.config.x-eve.local.json`, start it, and confirm
your characters are there before deleting the old folder. You never need to rebuild the game database to install a new
version.

Reseeding the market replaces the market database *including live player orders*. Take a backup
first — [docs/RUNNING.md § Backups](docs/RUNNING.md#backups) has the `VACUUM INTO` recipe and the
narrower reseed tool that keeps player orders.

## Working on it

Branches: `main` is playable and what a fresh clone lands on, `dev` is where work lands, `upstream`
carries pristine EVE.js releases so moving to a new one is a merge, and `upstream-legacy` holds the
0.12.3.1 → 0.12.4.1 lineage.

Read [CONTRIBUTING.md](CONTRIBUTING.md) before your first edit. One item there is not optional:
line endings in this tree are mixed CRLF and LF, sometimes within one file, and a flatten reads as
a whole-file diff rather than as an error. `npm install` installs the guard that prevents it.
Agents read [AGENTS.md](AGENTS.md).

| Doing this | Read |
| --- | --- |
| Starting, configuring, testing or troubleshooting the server | [docs/RUNNING.md](docs/RUNNING.md) |
| Anything touching Living Universe — modules, config, `xeve-patch` | [docs/LIVING-UNIVERSE.md](docs/LIVING-UNIVERSE.md) |
| Adding or changing an NPC ship, its fit, its ammo or its pilot | [docs/SHIP-DOCTRINES.md](docs/SHIP-DOCTRINES.md) |
| Why an NPC's module does nothing | [docs/NPC-ENGINE.md](docs/NPC-ENGINE.md) |
| Editing stock EVE.js, or carrying the mod to a new release | [docs/PORTING.md](docs/PORTING.md) |
| Shipping your work as an overlay other people can install | [docs/PACKAGING.md](docs/PACKAGING.md) |
| Everything else | [Documentation index](docs/README.md) |

Report bugs and unfinished work in repository issues or on the relevant pull request.

### Docker

`Dockerfile`, `compose.yaml` and `docker/` came through the merge and are still here, but **nobody
has run them against this tree**, so there are no instructions for that path above. Upstream's,
which describe a stock 0.12.8 server, are preserved verbatim at
[docs/upstream/EVEJS-README.md](docs/upstream/EVEJS-README.md). The native Windows path is the one
this project is developed and played on.

## Upstream

Living Universe is a fork of **EVE.js**, an EVE Online server emulator, and everything the client
actually talks to is upstream's work. The version this tree is built on is 261126.2; upstream's own
description of the project is kept at
[docs/upstream/EVEJS-README.md](docs/upstream/EVEJS-README.md), and their `doc/` directory is still
here as they wrote it.

The server is licensed **AGPL-3.0** ([LICENSE](LICENSE)), as upstream's is. The `packaging/`
installer's original contributions are MIT ([packaging/LICENSE](packaging/LICENSE)).

This project is independent, and is not affiliated with, endorsed by or sponsored by CCP Games or
any upstream project. EVE Online and all related names, logos, marks and assets belong to their
respective owners; EVE-related trademarks belong to CCP Games. No CCP client, assets or static data
are redistributed here.
