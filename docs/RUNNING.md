# Running the server

Covers any checkout. No world is played: each tree's world is test data, and `dev` is the usual
test world. Only one tree can run at a time, because they contend for the same ports and the same
market build stamp. Everything binds to loopback.

**The `.bat` entry points are Windows-only** — they drive the EVE client and have no POSIX
equivalent. On Linux the server runs through the Linux setup and launcher
([Daghie/evejs-linux-setup](https://github.com/Daghie/evejs-linux-setup)). The tests, the verify suite and the tooling below run anywhere Node 26 does.

## Launch

**Run `StartServer.bat` alone**, and choose *Server + Play*. `Play.bat` is client-only, for when
the backend is already up.

**Do not pre-run `StartMarketServer.bat`.** Stock EveJS wants the market started first; Living
Universe replaces that. The mod's `StartServer.bat` calls `tools/ServerStack/EnsureMarketServer.ps1`,
which owns the whole market lifecycle — seed if missing, sync the Living Economy station topology,
build, stamp, start.

Starting the market yourself leaves it running without a build stamp, and the next launch throws:

```
The running market service is older than the installed sources.
Stop EveJS, then start it again with the regular Play.bat.
    At tools\ServerStack\EnsureMarketServer.ps1:173
```

It is not a version check. `Get-MarketSourceDigest` SHA-256s every `.rs` / `Cargo.toml` / `build.rs`
under `src` and `crates` and compares it to `target/release/market-server.sources.sha256`. That
stamp is written in one place only — `Write-MarketBuildStamp`, on the branch that runs when the
market is **not** already up. A missing stamp makes `Test-MarketBuildRequired` true
unconditionally, and *running market + build required* is the throw. Building with plain `cargo`
never writes one either, which is why Rust work reproduces this every time.

**Recovery: stop the market, run `StartServer.bat`.** The error text points at `Play.bat`, which is
misleading — `Play.bat` only checks readiness (`TestLivingUniverseReady.ps1`).

**After a crash the server waits up to about two minutes before it starts. That is normal.** A
server that was killed (power cut, `kill -9`, a closed console) still holds the world's write lease,
so the next start waits for it to run out (80-120 s with the default 120 s lease) and logs
`[DATABASE] waiting up to N s for the previous persistence lease (world, pid X) to expire; normal
after a crash` every 10 s meanwhile. A clean stop releases the lease and the next start does not
wait. The lease is what keeps a second server from writing the world while a hung first one could
still save. [Details](living-universe/technical/60-performance-and-saves.md).

### One window, one tab per process

The server, the market daemon and the monitor used to open a console each, and two of the three
came up with a title nobody chose — `cmd.exe` for one, the full path to `market-server.exe` for the
other. Where **Windows Terminal** is installed they now share one window called `LU-Dev`, one named
tab apiece: **LU Server**, **LU Market**, **LU Monitor**, **LU Play**. A tab holds itself open when
its process exits non-zero, so a crash stays readable instead of closing with the reason in it.

Each tab also carries a colour, which travels on the command line and needs nothing installed:
`LU Server` blue, `LU Market` amber, `LU Monitor` purple, `LU Play` green.

**`Play.bat` opens LU Monitor too**, once the server behind it is known to be up — the panel reads
this tree's game store and its hire buttons need a running server. It is skipped when something is
already listening on 26050, because `panel.js --open` opens a browser and a second `Play.bat` run
should not open a second one. Set `EVEJS_SKIP_MONITOR` to leave it closed, or `EVEJS_MONITOR_PORT`
if you run the panel somewhere other than its default port.

Where Windows Terminal is not installed nothing changes except the titles — each process opens the
separate console it always did, named. Install it with
`winget install --id Microsoft.WindowsTerminal -e` if you want the tabs.

### Tab icons

**An icon can only come from a profile.** `new-tab` has no `--icon`; pass it one and Windows
Terminal opens its help dialog and runs nothing at all. So the icons mean writing four profiles
into Windows Terminal's own settings, which is a deliberate command rather than something a
launcher does quietly:

```
node tools/dev-terminal.js install-profiles
```

It backs the settings file up beside itself first, merges rather than replaces — anything you had
set on a profile of the same name survives — and is safe to re-run, which is how you pick up a
changed icon. The rewrite does drop any comments in the file; that is what the backup is for.

Until you run it the tabs are named and coloured but wear the default profile's icon. The
launchers pass `-p "LU Server"` either way: naming a profile that is not installed is safe, and
Windows Terminal falls back to the default one and still runs the command.

`tools/dev-terminal.js` is the whole mechanism; each launcher asks it whether a tabbed window is
available and re-hosts itself in one if so. Two environment variables steer it:

| Variable | Effect |
| --- | --- |
| `LU_DEV_TERMINAL` | Path to `wt.exe`, or `off` to force the separate windows back. |
| `LU_DEV_WINDOW` | Name of the shared window. Default `LU-Dev`; set it per worktree to keep two trees' stacks apart. |
| `LU_DEV_TERMINAL_LOG` | Where launches are recorded. Defaults to `server/logs/dev-terminal.log`. |

Every launch is logged to **`server/logs/dev-terminal.log`** without being asked — the probe result,
then the mode, the tab title and the exact command line. Windows Terminal answers a command line it
cannot parse by opening its own help dialog and running nothing, naming neither the launcher that
asked nor what it asked for, and most of these calls happen inside a tab that is gone by the time
anyone looks. If a tab fails to open, read the last entry.

Starting a launcher from inside a terminal that is already open leaves it there rather than moving
it — `WT_SESSION` in the environment is the signal — so running `StartServer.bat` in a tab you
opened yourself behaves as you would expect.

**A tab inherits the terminal's environment, not the environment of whatever asked for the tab.**
Windows Terminal's own `--inheritEnvironment` help says so, and it is sharper than it looks: a
launcher cannot hand anything to its tab by exporting a variable first, because when Windows
Terminal was already running the tab gets *that* process's environment instead. This is why
`dev-terminal.js` writes `set LU_DEV_TAB=1&` into the command line it builds rather than exporting
it. That flag is how each launcher knows it is already in a tab; had it gone missing, the copy in
the tab would have asked for a tab of its own, and so on without end.

## Ports

26000 game · 26001 image · 26002 microservices · 26003 CDN · 40110/40111 market · 5222 XMPP.
All `127.0.0.1`. Keep it that way.

`EVEJS_XMPP_SERVER_PORT` moves the chat (XMPP) listener off 5222, for a second tree on the same machine;
unset keeps 5222, and a value that is not a port number is ignored.

## Setup and maintenance

```
SetupEveJS.bat -Mode native -Status    # report setup state without changing anything
SetupEveJS.bat                         # idempotent: npm, certs, database, market, client wizard
npm ci --no-audit --no-fund                     # root, 6 packages
npm --prefix server ci --no-audit --no-fund     # server, 119 packages
npm --prefix server start                       # the server process itself
npm --prefix server run players:export          # also: players:import, db:migrate, images:migrate
tools/DatabaseCreator/CreateDatabase.bat /force # rebuild the game database only
tools/InstallRustForMarket.bat                  # MSVC Rust + VS C++ Build Tools
```

The two `.bat` entries are Windows-only; off Windows, rebuild the database with the `node` command
below and install Rust however your platform does.

The standard Compose layout includes a [LU data-maintenance profile](LU-DOCKER-MAINTENANCE.md)
for preserving migrations, backup and interrupted-operation recovery. Packaging/layout tests
cover it; an actual image build and live container upgrade/gameplay acceptance are still required.
Upstream's older stock instructions remain at [upstream/EVEJS-README.md](upstream/EVEJS-README.md).

### Rebuilding the game database by hand

`CreateDatabase.bat` downloads a 511 MB static-data archive. Both it and the command below write
through links: check `_local/sde` and `_local/gameStore/data` with
`Get-Item <path> | Select-Object LinkType, Target` first, and remove a link with `cmd /c rmdir`
unless writing into its target is what you want. `dev`'s `_local/sde` is a junction into
`main/_local/sde`. Given an existing SDE:

```bash
node --max-old-space-size=8192 tools/DatabaseCreator/database-creator.js \
  --sde-dir "_local/sde/eve-online-static-data-3396210-jsonl" \
  --out "_local/gameStore/data" --build 3396210 --force
```

That writes 40 generated + 29 static tables and **72 placeholders**. Placeholders have no
`data.json`, and `migrateJsonToSqlite.js` rejects a missing file rather than assuming empty. 34
tables need an explicit `{}` first:

```bash
node -e "for (const t of process.argv.slice(1)) { require('fs').mkdirSync('_local/gameStore/data/'+t,{recursive:true}); require('fs').writeFileSync('_local/gameStore/data/'+t+'/data.json','{}'); }" $(node src/gameStore/migrateJsonToSqlite.js 2>&1 | sed -n 's/^  x \([A-Za-z0-9_]*\):.*/\1/p')
npm --prefix server run db:migrate
```

Four of those 34 are Living Universe's own — `industrialHirelingContracts`, `liveEventRuntime`,
`livingEconomyEventJournal`, `xEveRuntime`.

### The market

The market is a separate Rust daemon. Seeding it *is* seeding the NPC economy — Living Universe's
stock ledger is the daemon's seed stock.

```bash
cd tools/market-seed && cargo run --release -- build --preset jita_only
cd externalservices/market-server && cargo run --release -- serve   # leave running
cargo run -- doctor      # report the manifest without starting a listener
```

`jita_only` builds in about two seconds (18 stations, 348,336 seed rows, 133 MB) and is what the
verify suite needs. The mod's own first launch seeds `jita_new_caldari`, and
`EnsureMarketServer.ps1` only seeds when the database is **missing** — it will not upgrade an
existing one for you.

The standalone seeder writes to a new path only. To build a second seed, set
`[output] database_path` in the seeder config to a fresh path. See the [market
seeder guide](../tools/market-seed/README.md).

`server/scripts/bootstrapLivingEconomyMarket.js` is the narrower tool: it re-seeds only the Living
Economy stations, keeps player orders and price history unless you pass `--total-reset`, backs up to
`_local/living-economy-backups` unless you pass `--skip-backup`, and is a dry run until `--apply`.
It also deletes those stations' `seed_stock_adjustments` rows, which is the **only** supported way to
clear a stuck idempotency token — that ledger is in the market database, so a game database rebuild
does not touch it
([one case](changelog/living-economy.md#clearing-it-on-032-without-the-fix)).

## Backups

Git covers the code. It does not cover the world — characters, corporations, market, portraits and
TLS certs are all generated state that `.gitignore` deliberately excludes. Nothing else protects
them.

Take one before reseeding the market, before merging work into the play tree, and before any
database migration. With the server and market **stopped**, from `server/`:

```bash
node -e "const D=require('better-sqlite3'); const d=new D('../_local/gameStore/gamestore.sqlite',{readonly:true}); d.exec(\"VACUUM INTO '<backups>/<date>/gamestore.sqlite'\");"
```

`<backups>` is a directory of your own outside the tree — forward slashes, and it must already
exist; `VACUUM INTO` will not create it, and it refuses to overwrite an existing file.

`VACUUM INTO` writes a single consistent file with no `-wal` / `-shm` sibling to keep track of.
Give each dated folder its own `RESTORE.md` saying what else was copied and how to put it back:
`config/`, `_local/certs/` (or `server/certs/` on a tree that has not started on 0.12.9 yet), and
the market database under
`externalservices/market-server/data/generated/` are the rest of the world, and none of them are in
git either.

### Moving the world to another drive

The server opens `<store root>/gamestore.sqlite` and writes its WAL beside it, so the root decides
which drive takes the write load. A DRAM-less SATA SSD that is nearly full can stall an fsync for
seconds under the server's own bursts. On 2026-10-20 one such drive measured an fsync p99 of 950 ms
against 5 ms on NVMe.

To move one tree's world, stop its server and build a root on the faster drive: `gamestore.sqlite`
(a `VACUUM INTO` or `node:sqlite` backup), copies of `manifest.json`, and junctions named `data`,
`images`, `content-packs` and `diagnostics` back to the originals under `_local/gameStore`. Never
move `_local/gameStore/data` itself, because other trees link to it. Then write the root's path as the only
line of `_local/gameStore.root`. `StartServer.bat` reads that file for this tree only, and refuses
a root with no `gamestore.sqlite` rather than seeding a new world there. Delete the file to go back.
Tools that read the world offline still read `_local/gameStore`. `lu-update.js` (`migrate`,
`update`, `backup`, `restore`, `undo-update`) refuses while the world is elsewhere: move it back first, as their text says, and out again after the first good start.

## Logs

`_local/logs/server.log` rotates hourly — since 0.12.9 the server logs under the data root
(`server/src/config/dataRoot.js`); `server/logs/server.log` is a pre-0.12.9 leftover, though the
launcher's `dev-terminal.log` still lands in `server/logs/`. It is **shared by every process that
boots this tree** —
the play server, each of the 54 verify scripts, and any scratch script you write. They interleave,
and a test process's lines look like ordinary application lines. Two ways to tell them apart:

- **The pid**, on every line: `[2026-08-23T18:26:45.005Z] [pid 21804] [WRN] [AllianceAI] ...`.
  Timestamps cannot do this — eight separate verify processes retrying the same thing land inside
  the same millisecond and read as one fleet failing eight times in a single tick.
- **`SpaceWorld Loaded 0 systems, 0 stations`** is the tell for a test or scratch process. The play
  server loads the real universe; a process pointed at an empty or scratch data directory does not.

`tools/ErrorReport/collect-error-report.js` packages the recent logs, node fatal-error reports and
config into a zip when you want to hand the whole picture to someone.

For database locks or persistence lease loss, also keep the `.diagnostics`
directory beside the active SQLite database. It records slow writes and blocked
renewals, including evidence captured while a process is stuck. See
[SQLite write diagnostics](SQLITE-WRITE-DIAGNOSTICS.md) for capture settings,
timings and limits. The error-report collector does not include these files yet.

## Unit tests: the fast lane

`server/tests/*.test.js` are real isolated unit tests — `node:test`, explicit in-memory
dependencies, no database, no server.

```bash
npm --prefix server test            # fast lane: world cases skip
npm --prefix server run test:world  # world-gated and restart files
npm --prefix server run test:slow   # the heaviest world files
npm --prefix server run test:panel  # tools/lu-monitor/
npm --prefix server run lint:no-undef  # ESLint no-undef over server/src (~25 s); the fast lane runs it too, and FAILS if eslint is not installed (npm ci in the repo root)
npm --prefix server run test:all    # all four, in that order: before a PR

node tools/fast-lane-profile.js --top 20 --split   # where the fast lane's seconds go
node tools/fast-lane.js --list                     # the order it starts them in
node tools/world-lane.js --list                    # what the world lane and slow tier run
node tools/fast-lane-profile.js --json tools/fast-lane-order.json   # refresh the committed baseline

EVEJS_GAMESTORE_MUTATION_DETECTOR=0 npm --prefix server test   # disable for a comparison run
TEST_LANE_RETRY=0 npm --prefix server test                     # fail on the first red result
EVEJS_TEST_DOCTRINE_CACHE=0 npm --prefix server test           # build the doctrine catalog per file
```

### Three lanes, one set of files

[tools/test-lanes.js](../tools/test-lanes.js) decides which files each lane runs, and
`server/tests/testLanes.test.js` proves that the three together run every file.

- **Fast** runs every file except `RESTART`: files that restart a real store across Node
  processes or wait out real leases. They were its slowest files and the source of its flakes.
- **World** runs the files that call `linkWorldData()` or read `EVEJS_TEST_WORLD`, directly or
  through a test helper, plus `RESTART`, minus `SLOW`. Until 2026-10-24 it also re-ran every
  file the fast lane had already passed.
- **Slow** runs `SLOW`: world files that took 30 s or more in the world lane, 58% of its work.

The fast lane names any file whose skipped cases mention the world lane but that the world
lane does not run. Those cases would otherwise run nowhere.

Every run records each file's wall time in `_local/test-lanes/<lane>.json`, and the next run
starts the slowest first. A failed file runs once more on its own. If it passes, the lane says
`FLAKY`, logs it to `_local/test-lanes/flaky.jsonl` and passes. More than five failed files
are not retried. The lanes also build the package doctrine catalog once, before the run, for
the files that need it; [helpers/doctrineCatalogCache.js](../server/tests/helpers/doctrineCatalogCache.js)
explains how a read stays current.

### The lane starts its slowest files first

`npm --prefix server test` is `node ../tools/fast-lane.js`, not a bare `node --test tests/*.test.js`.
The command you type has not changed and every file still runs exactly once.

`node --test` runs one process per file, as many at once as there are CPUs, and dispatches them **in
the order it is handed them** — which was the glob's, alphabetical, and so arbitrary with respect to
cost. Measured 2026-09-07 on a 20-thread box: 168 files, 107 s of sequential work, the twenty
slowest being 54% of it. The lane took 19.9 s; the gap was a tail, a three-second file picked up at
second seventeen while nineteen workers wait for it.

Longest-first ordering closed about three seconds of that. The order comes from the times the
tree's last run recorded in `_local/test-lanes/fast.json`, over `tools/fast-lane-order.json`, the
profiler's committed `--json` output, for a tree that has not run the lane yet. By 2026-10-24 that
committed file had never measured 384 of 637 files, which is why every run now records its own.
**Stale timings cost ordering, never correctness** — a file nothing has measured runs first, on
the grounds that an unmeasured file might be a slow one. `server/tests/fastLane.test.js` proves
the ordering is a permutation of the lane, so a file cannot drop out of it or run twice, and fails
if the order file names a test that has been renamed away.

**Concurrency is already at its best value; do not pin one.** Measured across 10 / 14 / 20 / 28
workers: 18.2 s, 17.1 s, 16.2 s, 16.0 s. It is flat past the CPU count, so the remaining tail is
what twenty Node processes do to a box's memory bandwidth rather than an idle worker slot.

### The lane is throughput-bound, so only less work makes it faster

Worth knowing before optimising it again, because two of the obvious moves do nothing.

**Twenty copies of one 5.3 s test file take 25.3 s, not 5.3 s.** Measured 2026-09-07 on an
i7-12700KF — 12 cores, 20 threads, 8 of the cores performance and 4 efficiency. That is 4.2x for
twenty processes, and it is what the flat concurrency sweep above is made of: twenty Node heaps
normalising dogma tables saturate memory bandwidth long before they run out of cores. The lane as a
whole runs at about 5x, which is why it is roughly `sequential total / 5`.

So **wall clock follows the sequential total and nothing else**. Two measurements of the exchange
rate, taken by removing known work and re-timing: the mutation detector's 5.1 s is worth 0.7 s of
lane, and the flush-timer fix below took 17 s out and gave back about 1 s. Call it **6 s of
sequential work per 1 s of lane**.

Two things that sound like they should help and do not:

- **`NODE_COMPILE_CACHE` is a wash.** Module compilation is 5.4 s of the lane's CPU across 168
  processes compiling the same graph, so caching it looks free. Interleaved A/B, three rounds:
  15.9 / 16.8 / 15.8 s without, 15.9 / 16.3 / 16.0 s with. It trades compile time for reading a
  7.5 MB cache, and the lane is not short of compile time.
- **Removing idle does not help either, though it is worth doing for other reasons.** Fifteen files
  sat idle exactly 2.00 s each waiting on `gameStore`'s flush debounce, 30 s of the sequential
  total. `scheduleFlush` now `unref()`s that timer — a debounce is not a reason to keep a process
  alive, and the `exit` handler's `flushAllSync()` writes what it would have. **Each of those files
  runs in 0.21 s instead of 2.17 s**, which is the whole point when you are running one of them in
  an edit loop; the lane itself barely moved, because idle costs no CPU.

The one that did work: **memoizing the skill half of a module's location modifiers**
(`liveFittingState.js`, `collectModuleSkillLocationModifierEntriesShared`). Pricing a module walked
every skill the pilot has, and a doctrine sweep prices the same eight guns on the same hull with the
same skills over and over — `appendLocationModifierEntries` was 614 ms of the 5.2 s
`npcDoctrineFitIntegrity` file and 151 ms after. Sequential total 89.7 s → 71.6 s, lane 16.2 s →
14.2 s, floor 5.24 s → 4.30 s. `tests/fittingAttributeReads.test.js` holds it to answering what the
uncached walk answers.

Where the remaining seconds are, from `--cpu-prof` over all 168 files (68 s of CPU, excluding
idle): `liveFittingState.js` 19.4 s before the memo, module compile 6.5 s, static table read and
parse 6.4 s, garbage collection 5.5 s, `normalizeTypeDogmaRecord` 2.8 s, the mutation detector
2.5 s, `itemTypeRegistry`'s levenshtein 1.8 s. The floor — `node --test` cannot finish before its
slowest file — is 4.3 s, and 3 s of that is still the fitting engine.

**The fast and world lanes arm the lost-write detector by default.** `gameStore.read` hands back the live
cache object, so an owner module's normal shape is "read, mutate in place, write it back" — and
if the write is forgotten, nothing complains: the process keeps the new value, the disk keeps the
old one, and the change is simply absent after a restart. Armed, the store fingerprints a table
when it is read and re-checks on the next read or flush; a table that changed while its mutation
revision did not throws a `LostWriteError` naming the table and path. It refuses to arm outside a
`node:test` process, so running the server costs nothing extra. The two test env files set
`EVEJS_GAMESTORE_MUTATION_DETECTOR=1`; an explicit environment value of `0` overrides them.
Bare `node --test` commands without either env file still need the flag to arm it.

The 2026-09-07 decision for #50 enables both lanes so world-backed cases also catch forgotten
writes. A paired `node tools/fast-lane-profile.js --top 20 --split` run at an earlier commit, before
removing the retired tracker tests, passed all 158 files with the detector off and on. Summed
test-file time rose from 105.88 s to 110.95 s, about 4.8%; these sequential totals are not the
parallel suite's wall time, and one pair is an estimate. The detector serialises cached values
on reads, so the overhead depends on what each test reads.

The counts move whenever anyone adds a case, so treat them as an order of magnitude and re-measure
before quoting them. `fast-lane-profile.js` is what re-measures: one process per file, slowest
first, and `--split` separates a file's require cost from its case time. It exists because the fast
lane went from 4 s to 18 s with nothing reporting it.

**One file is `cd server && node --env-file=tests/quiet.env --test tests/<name>.test.js`**, or
`--env-file=tests/world.env` when the case you want is a world-backed one. There is no npm script
for a single file, and the obvious guess fails silently: `npx --prefix server …` exits 0 and
prints nothing at all, because `--prefix` is an npm flag `npx` ignores and the relative path then
resolves from the wrong root. The runner's summary lines are prefixed `ℹ`, not `#`, so grepping
for `^# (pass|fail)` also finds nothing.

### Two lanes, because a real scene costs seconds

Seventeen of these files link the static universe and boot `space/runtime.js` to put an actual hull
on an actual grid. That is the only way to test spawning, derived fits, hull classes or fleet
movement honestly — and between them they took the suite from about **four seconds to twenty**,
three quarters of the wall clock for a tenth of the cases. An edit loop that costs twenty seconds
stops being an edit loop.

**The split still pays and the numbers have moved.** Re-measured 2026-09-14: fast lane ~17 s for
2,969 cases across 277 files, against ~79 s for the world lane, so it remains the difference
between an edit loop and a coffee. Sequentially those same files cost 140 s, and the slowest ten
are 30% of it — `fleetSpacingMetrics.test.js` alone is 9.8 s, which is the lane's floor, because
`node --test` cannot finish before its slowest file. Refresh the ordering whenever a batch of
files lands: `node tools/fast-lane-profile.js --json tools/fast-lane-order.json`. It buys little
on any one day — the win is that the slowest-first scheduler keeps guessing correctly instead of
starting a 9-second file last. The fast lane's own floor keeps growing for reasons that have
nothing to do with this lane — it went 4 s → 15 s → 20 s, and the second climb was two things
named in #133:

- **One case was a third of the lane.** `coreServiceLoaderTree.test.js` loads all ~205 service
  entry files in one process and took 6.7 s, and `node --test` cannot finish sooner than its
  slowest file — so that one case *was* the floor while the other 167 files finished behind it. It
  reads no world; it is gated on `EVEJS_TEST_WORLD` anyway, because a check that only changes when
  somebody edits `src/services/` is soon enough caught before a merge. **The cost of that: a
  service that stops registering is caught by `test:world`, not on the next save.**
- **Fifty constants were reading the whole dogma table.** `liveFittingState.js` resolves about
  fifty attribute IDs by name at module scope, which needs the dogma *dictionaries* and nothing
  else — but `readStaticTable(TABLE.TYPE_DOGMA)` normalised every one of tens of thousands of type
  records first, ~230 ms of a ~350 ms require, garbage collection included. That module is on the
  require path of about twenty test files, of the doctrine catalogs and of the server's own boot,
  and every one of them paid it to read a name index. `typesByTypeID` and `counts` are now built on
  first read, so a caller that never looks up a type's dogma does not pay for it.

Together those took the sequential total from 119 s to 107 s and the lane from 19.9 s to 16.6 s.
The flush-timer and passive-modifier fixes above then took it to 71.6 s and 14.2 s, and the section
before this one says why the third climb will not be fixed by scheduling either.
`server/tests/world.env` records what the remaining seconds are made of — one 416-package doctrine
catalog build, paid separately by every test file that touches the corpus.

So `linkWorldData()` is **off unless `EVEJS_TEST_WORLD=1`**, which `tests/world.env` sets and
`test:world` loads. In the fast lane those cases skip and say why:

```
﹣ a combat fleet materializes into real hulls owned by its alliance
      # world lane off -- `npm --prefix server run test:world`, or EVEJS_TEST_WORLD=1
```

Both lanes discover the same cases, so the count never moves between lanes and a skip is always
visible. It is a switch rather than a `tests/world/` directory because two of them —
`allianceAiMaterialization.test.js` and `npcDoctrineFitIntegrity.test.js` — are half pure and half
world-backed, and moving either wholesale would have taken real fast-lane coverage with it.

**Run the world lane before a merge, and whenever you have touched spawning, movement, fits or the
NPC engine.** A green fast lane on that kind of change is a green run of the half that could not
have caught you out.

### The world lane runs one file alone first

`test:world` is `node ../tools/world-lane.js`, not a single `node --test` over the glob, and it
runs in two steps: the files named in that tool's `SOLO` list one at a time, then everything else
in parallel exactly as before. The command you type has not changed.

Today the list is two files.

`coreServiceLoaderTree.test.js` is the second, added 2026-09-07 when #133 moved it off the fast lane
(above). It requires and builds all ~205 service entry files in one process: **about 3 s alone and
about 32 s against nineteen siblings**, which was a third of this lane's parallel step. Serialising
it took the world lane from 79.6 s to 65.0 s — note that the parallel step itself barely moved
(41.7 s to 40.3 s), so the file was never the step's critical path. What it was doing was taking
thirty seconds of CPU away from nineteen other processes that needed it.

`fleetTrajectory.test.js` is the first. It stages eight fleets off authored fits and
ticks the real runtime through ninety simulated seconds of flight — alone
(`node tools/world-lane.js --solo`) it takes about **27 s**. From 0.12.9 until 2026-10-24 it
**failed about one run in three** ([port notes](changelog/evejs-0.12.9.md#verification-1)),
because the harness still read real time in two places. With those closed, 44 flights, 32 of them
run sixteen at a time, all passed, so a red result is worth reading as a regression. Inside the parallel glob on a 20-CPU box it took **32 minutes and failed**, with
the bare file-level `'test failed'` a subtest hitting `--test-timeout` produces and no assertion
named. Nothing about the fleet was wrong; it was competing with nineteen sibling processes for the
CPU it needs to simulate. Isolating it costs half a minute of wall clock and removes a
half-hour tail.

A file earns a place on that list by needing real CPU for a real duration, not by being slow —
slow is what the parallel step is for. `server/tests/worldLane.test.js` holds the list to files
that exist and proves the two steps cover the glob exactly once, so an entry cannot rot into a
silent no-op when a test is renamed. `node tools/world-lane.js --list` says what is in each step;
`--solo` and `--parallel` run one step on its own.

**A worktree made with plain `git worktree add` cannot run it, so it is no use as a control.** The
world lane reads the generated game database, and that is per-worktree and not in git — a checkout
made with `git worktree add --detach <path> HEAD` has none, so it fails about 53 cases for that
reason alone and every one of them looks like a broken `HEAD`. Comparing a red run against such a
tree costs a worktree add, a ten-minute run and a removal and can never be valid.

**`node tools/worktree.js add` is the fix, not a rebuild.** It links the new tree's
`_local/gameStore/data` at a tree that already has the tables, and both lanes then run whole in a
240 MB checkout — the tables are DatabaseCreator output nothing writes at runtime, and the linkers
junction them read-only into each test's scratch store anyway
([docs/WORKTREES.md](WORKTREES.md#share-the-static-data-or-a-green-fast-lane-is-missing-a-sixth-of-itself)).
Otherwise rebuild the database in the new tree
([Rebuilding the game database by hand](#rebuilding-the-game-database-by-hand)), or get the control
by stashing your change in the tree you are already in.

**`PERSISTENCE_OWNER_STALE` is the harness, not your change.** A test process holds the store's
owner lease for 30 seconds and renews it on a timer; a world-lane file that runs 30–40 seconds of
largely synchronous cases never lets that timer fire, so the lease lapsed and the *next* test to
touch the store was fenced. The error therefore named a test that was fine rather than the long one
that overran it, and on identical code the lane failed 2, then 7, then 20+, then 0 cases. Since
2026-09-01 a throwaway store's lease is ten minutes rather than thirty seconds, and a standalone
owner renews from the work rather than from a timer — `STANDALONE_LEASE_MS` and
`keepStandaloneLeaseAlive` in `gameStore/index.js`, the latter on the health check every store
operation already makes. Both are scoped to the standalone role, whose store no second process can
reach, so the lease was never fencing anything. A `PERSISTENCE_OWNER_STALE` that comes back is a
regression in that, and still not a verdict on the code under test.

**`npm --prefix server test` covers `server/` only.** `tools/lu-monitor/` carries its own 178 tests
and lives outside the `server/` prefix, so nothing in the server suite touches
`tools/lu-monitor/panel.js`, `bridge.js` or the page's modules under `app/`. Use `test:all` after
editing the panel;
`npm --prefix server run test:panel` runs that half alone. **A panel test file has to be named
`*.test.js`** — `test:panel` is a glob and nothing else warns you. `test_bridge_service.js` sat
outside it, ran only by hand, and was red for a day before anyone typed the command; it is
`bridge_service.test.js` now and its 69 checks are inside the 178.

**Run these on every edit loop.** Save a `--module` verify run for feature checkpoints and the
full suite for pre-merge — that ordering is what keeps an agent loop minutes shorter per
iteration. The tests exist because `services/industrialHirelings/` was built as factory functions
taking explicit dependencies instead of requiring the process-wide singletons; **build new modules
that way and put a `.test.js` beside these.** Four facts you will hit when you do:

- `gameStore/index.js` refuses to load inside a `node:test` process unless attested.
  `tests/helpers/isolatedGameStore.js` is the only sanctioned author of that attestation and hands
  the test a scratch store.
- **That scratch store is an empty directory, so the fast lane has no world in it.** Item types,
  dogma attributes, skills, NPC profiles and solar systems all read as empty, and the only sign is
  an INFO line — `Static table itemTypes not available; using empty fallback` — several screens
  above the failure. Anything that validates a ship fit therefore fails on every hull with
  `NPC_DOCTRINE_SHIP_TYPE_NOT_FOUND`, which is the actual reason fit validation only ever lived in
  the verify suite. To get the real data, `tests/helpers/referenceData.js` junctions the read-only
  static tables into the scratch store: `linkReferenceData()` for item types, dogma, skills and NPC
  authoring (enough to validate a fit or resolve a spawn plan), `linkWorldData()` for those plus the
  static universe, so `space/runtime.js` can bootstrap a real scene — about two seconds, and **only
  in the world lane** (above). Both return `{available, reason}`; skip the test rather than fail it,
  and print `reason` as the whole skip message rather than wrapping it — it already says whether the
  cause is a bare checkout or a lane that is switched off. Require `isolatedGameStore` first, and
  see `server/tests/npcDoctrineFitIntegrity.test.js` for the shape: its top half is fast-lane
  legality checks and its bottom half is world-backed derivation, in one file.
- **`available` means "there is data", not "there is the data your case needs".** It is decided by
  `itemTypes` alone, so a data directory generated before a table existed still reports available —
  and on 2026-09-08 that ran eight manufacturer R&D cases against a missing `researchFieldAuthority`
  and failed them on `0 !== 30`, on a tree whose branch had touched nothing in that area. A case
  needing more than the item registry names what it needs:
  `const skip = referenceData.requireTables(["industryBlueprints", "researchFieldAuthority"]);`
  That returns `false` when every named table is there and a reason naming the absent ones when it
  is not, so it drops straight into `{ skip }`. It is deliberately per file rather than a stricter
  `available`: one missing table must not disable the other thirteen tables' worth of coverage.
- Requiring `space/runtime.js` allocates nothing and starts no tick. Three steps bring the world
  up, in this order: the require, then `initializeRuntime()`, then `startTicking()` — and a script
  that starts a tick owes it a `stopTicking()` before it closes the store. `EVEJS_SPACE_RUNTIME_AUTOSTART`
  no longer reaches the engine; the test preamble still accepts it, so the 20-odd scripts that set
  it are harmless rather than load-bearing. The full account is
  [docs/SPACE-RUNTIME-STARTUP.md](SPACE-RUNTIME-STARTUP.md). Keep new modules out of the runtime's
  require graph anyway (140 of the 206 registry services are already in it, by a static require
  walk), and set `EVEJS_SKIP_NPC_STARTUP=1` in any script that drives it — 17 of the verify
  scripts do.
- **A test or script that reaches NPC code must pull the stack up in boot order first**, before any
  module that consumes it: `space/runtime`, then `space/npc/npcService`, then
  `space/npc/npcRuntime`. Require a consumer first — `services/mining/miningNpcOperations`, say — and the require cycle
  hands it a half-built module, so `spawnManagedMiningFleet` dies inside `warpBatchToPoints` on
  `TypeError: npcService.getControllerByEntityID is not a function`. It reads like a missing method
  on a service you can see exporting it. The mechanism is `space/npc/index.js`, which is
  `{...npcService, runtime: npcRuntime}` — a spread, evaluated once, so a barrel loaded mid-cycle
  copies whatever `npcService.exports` held at that instant and keeps it. See [runtime startup](SPACE-RUNTIME-STARTUP.md) for initialization and ticking.

## The verify suite

Living Universe brings the integration tests in `server/scripts/verify*.js`. The runner discovers
them from the revision under test. Stock EveJS ships none, so nothing here covers stock behaviour.

```bash
node tools/xeve-port/verify-isolated.js --working-tree
node tools/xeve-port/verify-isolated.js --working-tree --module livingConflict
node tools/xeve-port/verify-isolated.js --revision dev --filter verifyLivingEconomy.js
```

Run the full PORT suite only immediately before opening a PR. During development, use `--module` or
`--filter` for a smaller checkpoint.

**The two selectors match different things, and neither falls back to the other.** `--module` takes
a module key from `packaging/patches/modules.json` — `livingConflict`, `industrialHirelings`,
`xEve`. `--filter` is a plain substring of the **script filename**, so `--filter industrialHireling`
selects nothing at all: the scripts are named `verifyIndustrialHirelingContracts.js` and the match
is case-sensitive. Selecting nothing prints `no scripts selected` and exits 2, so a script name you
half-remembered fails loudly rather than reporting a clean run of zero scripts. `--help` lists both.

The command creates a separate installation with fresh game and market databases, fixture portraits
and separate loopback market ports. It retains results and failed worlds. Never regenerate or swap
the world you play for verification. [Prerequisites, isolation, exit codes and recovery](ISOLATED-VERIFICATION.md).
Green now requires every discovered script to pass; ENV, TEARDOWN and unexecuted checks remain
incomplete coverage. The following measurements describe the older manually provisioned lane.

**Historically, green meant no PORT failures, not a count** — the count moved with what happened to be
running on your box, and the runner classifies every red for you. Measured 2026-08-26 with the
market daemon up and the game server stopped: **51 of 54, no PORT failures**, the three being
a portrait verifier since removed (ENV — it needed the portrait image store that only exists after a
server launch) plus `verifyFamilyEstateLogistics` and `verifyXEveCore` (TEARDOWN — both verified
clean and lied about it in the exit code). With the daemon down instead, `verifyLivingEconomy` joins
them as a fourth, also ENV.

**`verifyFamilyEstateLogistics` was fixed on 2026-09-02 and now passes in about four seconds**, so
that count is two-of-54 rather than three. It had been red for weeks under three different
explanations — TEARDOWN, then ENV blamed on the market daemon, then "it loses its own lease" — and
none of them was the mechanism. The script requires `livingUniverseRuntime`, which pulls in
`space/runtime.js` — which, **under the import-time startup model this tree has since replaced**,
started its 100 ms tick on the require; the script set neither
`EVEJS_SPACE_RUNTIME_AUTOSTART=0` nor `EVEJS_SKIP_NPC_STARTUP=1`, which 26 of its siblings do. Its
teardown then released the world owner and closed SQLite underneath a still-armed tick, every tick
after that failed `PERSISTENCE_OWNER_STALE` naming the epoch the script had acquired itself, and
`failPersistenceOwner` set a non-zero exit code on a script that had already printed a clean pass.
It now calls `spaceRuntime.stopTicking()` — new, the counterpart `startTicking` never had — and
`database.shutdown()` rather than the two private test hooks. **The lesson generalises: a script
that drives a runtime must stop the world before closing the store the world writes to.**

The September 2026 verifier repairs keep the assertions that protect real behavior:

- `verifyXEveCore` awaits `database.shutdown()` before closing SQLite and deleting its temporary
  store. It reports success only after shutdown succeeds, including after its deliberate failed
  source-checkpoint test has recovered.
- The replacement scheduler check advances the monotonic clock inside the due loop, whose budget
  starts there. Passing an old pass-start timestamp no longer simulates an exhausted budget.
- The population check supplies the scene's system ID and checks that docked flights sleep until
  their deadline, then wake through the observed lane without a second tick from the due lane.
- Trip estimates include the same seeded post-jump pause as actual virtual travel.
- Alliance initialization saves a missing or invalid ID counter before marking initialization
  complete. The bootstrap verifier checks real registry records and adoption on a second run.

Replacement hull coverage remains absolute. Alligator and Khizriel now use their owning faction's
shipyards, with mineral assembly when faction shipyards are disabled. Cerberus, Vagabond, Deimos
and Zealot use the existing foundation mineral-value recipes, as the advanced mining hulls already
do. This does not add invention or advanced-component production. The faction battlecruisers use
an authored 450 million ISK anchor between the existing faction cruiser and battleship anchors;
the four assault cruisers use SDE base values. Each added good has a base stock target of two hulls;
existing station multipliers still apply.
The module-gap ceiling stays at 227. No population revision changes or played-world resets are
part of these repairs.

**The old shared-world invocation required the game server stopped.** A live server holds the world owner lease, and the lease
is durable enough to outlive a connection — early scripts then fail with `persistence owner world
is active in another instance`. The runner classifies that ENV, because it names another live
process and so can never be a disagreement with the merged code; it read as PORT until
2026-08-23, which pointed straight at whatever you had just changed. A script
that dies that way can also leave partially written synthetic living-economy state that fails
*later* scripts with journal validation errors, so one live server can cascade into a dozen red
scripts. The isolated command avoids this shared lease and supplies its own market daemon.

**Two ownership messages mean opposite things, and the runner now tells them apart.** `persistence
owner world is active in another instance` is genuine contention — stop the server. But a
`PERSISTENCE_OWNER_STALE` naming an epoch that the *same log* records this run acquiring is the
process fencing itself, and stopping the game server cannot help. Until 2026-09-02 the classifier
reported the second as "another process holds the gameStore lease (stop the game server, wait a
minute)", and two sessions acted on that with nothing else running. It is TEARDOWN now, and names
the epoch. In the same pass, the daemon rule stopped matching
`[MarketDaemonClient] Connected to market daemon RPC` — a **success** line, which had been turning
any later failure in a daemon-connected script into "needs a running service".

**One existing verifier:** use the isolated command with a filename filter. It provisions the same
fresh prerequisites and service guards as the full run, while recording the unselected scripts
as incomplete coverage:

```bash
node tools/xeve-port/verify-isolated.js --working-tree --filter verifyLivingUniversePhysicalBehavior.js
```

For experiments you write yourself, the scratch-store wrapper below is cheaper. It isolates
gameStore, but does not provide the full installation and service isolation of the PORT command.

### Writing a one-off script: `tools/with-scratch-store.js`

A script you are *writing*, such as a smoke test or a probe, can use an empty scratch store
instead of provisioning a complete installation.

```bash
node tools/with-scratch-store.js scratch/probe.js              # empty store
node tools/with-scratch-store.js --reference scratch/probe.js  # + item types, dogma, skills
node tools/with-scratch-store.js --world --keep scratch/probe.js
```

**Do not hand-roll this.** The two store variables look like they are enough and they are not:
`gameStore` only enforces isolation inside a `node:test` process, so a plain `node script.js` is
never checked at all, and setting `EVEJS_GAMESTORE_DATA_DIR` by hand without the attestation file
gets you an unguarded process that happens to point somewhere else — until the first line that
resolves a path differently. On 2026-08-28 a smoke script that declared
`EVEJS_GAMESTORE_OWNER_ROLE=world` as the block above recommends wrote `dev`'s real store through a
full-rewrite path, and the ledger correctly removed 5,000 actors and 2,790 flights. Nothing in its
output was distinguishable from the same run against a copy.

The wrapper writes the attestation through `server/tests/helpers/isolatedGameStore.js` — the same
helper every test uses, not a second implementation — and links reference data through the same
`referenceData.js` the fast lane does. `--reference` is nearly always what you want: **a bare
scratch store is empty, which is not a clean world but no world at all**, so every type lookup fails
and every fit is illegal.

**Whichever way you run it, the store says which one it opened.** `gameStore` now logs one line the
first time it opens anything, naming the directory and whether it is the played world; opening the
real store writable logs it as a warning naming this wrapper, unless the process set
`EVEJS_GAMESTORE_REAL_WORLD_ACK=1` to say it meant it (`server/index.js` and `run-verify.js` do).
That line is also the fastest answer to "why did it load 0 systems" — a store root pointed one level
wrong reads as an empty world rather than an error.

### The suite needs a freshly generated database, not a played one

**Point it at a world that has actually been played and you lose three scripts** —
`verifyLivingEconomyAdjustmentReplay`, `verifyLivingEconomyCampaignAdjustmentReplay` and
`verifyLivingEconomyStaleFreightInvalidation` — all with `Error: gameStore shutdown is in
progress`, all classified PORT, which makes it look like the merge broke something.

It has not. Each of the three prints `"success": true` with every assertion satisfied, and *then*
dies. A played world carries real structures and 5,000 recovered actors, so the runtime keeps
ticking after the script finishes; `beforeExit` starts the shutdown, the still-live tick reaches
`tickStructures` → `ensureTable`, and that throws. The verification passed and the exit code lied
about it — the same family as the Windows teardown race, with a different trigger.

The isolated command generates its own database. Do not regenerate, copy or swap the played
database for verification. Existing teardown defects stay visible in its classified results.

`run-verify.js` runs one process per script (they set conflicting env gates at load), sequentially
(they contend on the gameStore lease), and splits failures into **ENV** (prerequisite missing) and
**PORT** (the suite disagrees with the code). It supplies four things the scripts do not do
themselves — worth knowing if you ever run one by hand, or through
`xeve-patch verify --tests`, which supplies none of them:

- **`EVEJS_GAMESTORE_OWNER_ROLE=world`.** `gameStore/persistenceRoles.js` is new in 0.12.6 and
  refuses a write from a process whose role does not own the table. The suite predates it, so every
  script driving a runtime subsystem dies as `reader`.
- **`EVEJS_PERSISTENCE_WORKER=0`.** The flag is default-off in 0.12.3.1 and default-on in 0.12.6.
  With the worker on, a flush leaves an unacknowledged in-flight operation and the next is
  single-flighted; these scripts drive persistence synchronously on a fake clock, so the stall
  detector fires spuriously. **The suite therefore never exercises the worker handoff path.**
- **`win-temp-cleanup-shim.js`**, a `--require` preload. Several scripts `fs.rmSync` a temp dir in a
  `finally` and hit Windows `EPERM` because a handle on the SQLite file outlives the close. A throw
  from `finally` **replaces the exception from `try`**, so that EPERM silently overwrites the
  script's real result — a genuine assertion failure and a clean pass become indistinguishable. The
  shim makes only that `rmSync` tolerant of only `EPERM`, on win32 only.
- **A database.** See above.

The teardown race is intermittent, not fixed, so re-run a single script before believing a TEARDOWN
failure. `verifyFamilyEstateLogistics.js` used to be the example here and no longer is: what looked
like the intermittent race in that one script was its own teardown closing the store under a live
tick, every run, and it is fixed (above).

### Before and after a change under `ambientTraffic/`: the world dump

```bash
node tools/xeve-port/dump-living-world.js            # identical to the baseline, or what drifted
node tools/xeve-port/dump-living-world.js --write    # only when the rebuild is the point
```

Population plans, spawn-group bands, route pools, roaming sides, role capabilities and 125
affiliation rows, serialised and diffed against `tools/xeve-port/living-world.baseline.json`. It
needs no database, no world and no stopped server, so it runs in a second at any time.

This exists because `POPULATION_REVISION` turns drift in
`server/src/space/npc/ambientTraffic/` into a **rebuild of every persisted world**, not a bug
report — and until now the proof that a refactor there changed nothing was a temp-directory dump
that went away with the session. A clean run is that proof, made mechanically. A drifted one names
the rows: if the change was deliberate, `--write` the baseline and bump `POPULATION_REVISION` in
the same commit.

### The market daemon may stay up

It could not, until this was fixed on 2026-08-21. Before that, a daemon took `livingEconomy` to
17/17 and cost **six** other scripts in `livingConflict` and `livingUniverse`:

```
Error: Living Economy source journal is invalid at /createdAtMs:
       a non-empty journal requires a positive source epoch
```

That was a real Living Universe defect, not a port one, and the fix is one hunk in
`livingEconomyRuntime.js`. `setRuntimeStateForTest` installed a state and set `initialized = true`
without stamping the source epoch, so `initialize()` early-returned from then on and its
`if (!runtimeState.createdAtMs)` stamp never ran again. A state from `buildDefaultState()` carries
`createdAtMs: 0`; `addEvent()` pushes into `runtimeState.events` **before** anything validates, and
`persistState()` writes with `borrowReference` and `trustedNormalizedState`, so it neither
normalizes nor validates. The pair `validateSourceJournal` rejects went straight to disk.

Three things made it expensive to diagnose, and they are worth remembering because the shapes
recur:

- **`verifyDestructionReplacementTelemetry.js` did it, and passed.** It installs a default state,
  then the 100 ms space-runtime tick that merely *requiring* the module starts runs a pulse that
  places a real procurement order. That lands after the script has printed `"success": true` and
  exited 0. Nothing in the suite output pointed at it.
- **It persisted.** Stopping the daemon did not help; every later
  `livingEconomyRuntime.initialize()` threw. So the six failures showed up on the *next* run, with
  no daemon in sight, looking exactly like a port regression.
- **The silent variant is worse.** Before 1.0.2, with the xEve switch off, `addEvent()` never reached the
  validator at all, so the bad document was written with no error raised. `verifyFamilyEstateLogistics.js`
  does this twice; it escapes notice only because it redirects `EVEJS_GAMESTORE_DATA_DIR` to a temp
  directory.

Verified after the fix: the whole suite with a daemon up, 51/53, `livingEconomy` 17/17, all six
recovered, and the persisted document still valid at the end of all 53 scripts.

A store poisoned before the fix stays poisoned. Repair it once:

```bash
node tools/xeve-port/reset-living-economy-journal.js --check   # report
node tools/xeve-port/reset-living-economy-journal.js           # repair
```

The scripts still write synthetic living-economy state over the real
`npcRuntimeState./livingEconomy` document, which is why the suite wants a generated database rather
than the world you play.

## What is in this world

- **What the NPC population is made of**: `node tools/living-universe/censusPopulation.js 400` —
  the tier spread per role, the hulls flown at each tier, how many pilots carry a fallback fit, and
  how much of the world flies an imported package doctrine. It plans a population in a throwaway
  store and spawns nothing, so it is safe with the server up. How that population is assembled:
  [LIVING-UNIVERSE.md § How a pilot is assembled](LIVING-UNIVERSE.md#how-a-pilot-is-assembled).
- **The market is `jita_only`** unless you reseed it — 18 stations, not the full universe.
- **Characters are mostly verify-suite residue.** `players:export` from an old tree and
  `players:import` here to bring real ones in.
- `xeve-patch status` reports *"Installed: no / baseline state: modified or not from the supported
  archive"* against this tree. That is correct: the manifest records 0.12.3.1 hashes and this is a
  hand-merged 0.12.6. **Never run `install` or `repair` here** — `install` hard-fails
  `VerifyBaselineState` anyway.

## Performance envelope

100 ms tick is normal, 120 ms p95 is a warning, 130 ms p95 is the load-test ceiling. 180 concurrent
materialized ships globally, 64 per system. The 10x off-grid travel multiplier is a testing knob,
not a gameplay setting.
