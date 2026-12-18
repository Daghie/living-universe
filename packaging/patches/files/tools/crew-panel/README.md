# Crew and local-space panel

Two tabs.

**Crews** is a window onto your hired industrial crews — who is on contract, where they
are, what is in their holds, how long they have left — and six buttons that hire the next
one. Tier 0 plus the hiring half of tier 1 of
[docs/CREW-PANEL.md](../../../../docs/CREW-PANEL.md).

**Local space** answers a different question: who else is in this solar system, and what
is each of them doing? Every Living Universe pilot in the system, by name, in a named
hull, with the belt they are mining or the gate they are camping, and a flag for the one
thing the EVE client cannot tell you — whether they are a real ship or bookkeeping. Tiers
0 and 1 of [docs/BOT-PANEL.md](../../../../docs/BOT-PANEL.md).

**Reading never writes.** The game store is opened `mode=ro`, so you can leave the
panel open while you play, and the server does not need to be stopped or even running.

**Hiring goes through the server, not the database.** A crew's home station is
wherever you are docked, so `hire()` needs a live session and an external process does
not have one. The buttons post to a small service inside the server instead, which
resolves your character to its session and runs the same code `/hireling` runs. No
server, no hire buttons; everything else still works.

## Run it

```
CrewPanel.bat
```

or the same thing by hand:

```
python panel.py --open
```

**It reads the tree it lives in.** The default game store is resolved from where `panel.py`
sits — `<tree>/tools/crew-panel/panel.py`, so `<tree>/_local/gameStore/gamestore.sqlite` —
which means a copy of this tree anywhere reads its own world, and no file here names a
particular tree. The startup banner prints the path it settled on.

To watch a different tree, pass one. `CrewPanel.bat` forwards every argument:

```
CrewPanel.bat --db "..\..\..\<other-tree>\_local\gameStore\gamestore.sqlite"
```

Then open <http://127.0.0.1:26050/>.

Port 26050 is clear of everything in `docs/RUNNING.md` (26000-26003, 40110/40111, 5222),
and it binds to loopback like the rest of the stack.

## The hire buttons

Six cards, one per crew tier, each with the composition, the quoted price and a **Hire**
button. A button is greyed out with the reason on it rather than failing when you press
it — *Dock to hire*, *At the 2 contract limit*, *Not permitted in highsec* — and those
reasons are recomputed every poll, so undocking greys them within five seconds. Below
them sit the legacy single miner and hauler hires, which disappear when the server has
`industrialMiningCrewsLegacyHiringEnabled` off.

A hire prints the server's own reply, verbatim, along with the slash command it was
equivalent to. **Refusals are the game's wording, not this tool's** — the button calls
`executeIndustrialHirelingCommand()`, the same function `chatCommands.js` calls, so a
button and a slash command cannot drift apart. The panel duplicates none of the rules.

Pick which character you are hiring as from the header when more than one is logged in.

## Local space

Point it at a system and it lists every ambient flight in there as a card: the corporation
and faction, what the flight is doing, the pilots aboard with their hulls and their career
records, and where it calls home.

It follows your pilot by default, so opening the tab shows you the system your character is
sitting in and follows you when you jump. That part needs the server, because only a live
session knows where you are. When the server is down, or when you want to look somewhere
else, the **Find a system** box searches all 8,490 systems by name out of the local cache —
so the tab keeps working with nothing running at all.

**The activity words are the server's, not this tool's.** `Mining`, `Camping a gate`,
`Hunting roamers`, `Fighting` and the rest are `resolveFlightAssignment`'s own eleven
answers, reimplemented in `bots.py` with the branch order kept intact — an encounter
outranks a camp, a camp outranks the family's usual job. `test_bots.py` pins that order,
because it is the thing that would silently drift and put a believable but wrong word on
a card.

Four things worth knowing about what you are looking at:

- **Almost nothing is a real ship.** Living Universe materializes a flight only when a
  player is on grid with it, capped at 180 hulls across the whole cluster against a
  population of 5,000. On the played world I measured 6 materialized flights out of 2,789.
  Cards for real ships get an accent stripe and an **on grid** badge; everything else says
  **virtual**. Nothing in the EVE client draws that distinction, which is the single most
  useful thing on the tab.
- **Docked pilots are the ones Local hides.** `resolveActorPresence` sets
  `localVisible: !docked`, so a docked flight is a real crew at a real station that the
  game deliberately keeps out of your Local. They are folded away at the bottom of the
  page, counted but out of the way.
- **These pilots have histories.** Trips completed and hulls lost are on the actor record,
  so a Badger on the Jita undock can tell you it has run 29 trips and been killed twice.
- **Fights show both sides.** An active encounter gets a red banner with the attacker and
  defender counts, and both flights' cards carry the same `LUC-` reference, so you can see
  who is shooting whom.

### It is a snapshot, and it says how old it is

**This is the one thing to understand about the tab.** Living Universe holds the population
in memory and writes it on an interval that scales with size — 5 s per thousand actors, so
**25 s at the shipped population of 5,000**, capped at 30 s
(`getPersistenceIntervalMs`). The tab reads what was written, not what the server is
thinking.

So the system bar always states the snapshot's age and generation, and turns amber past a
minute, which is what a stopped or restarting server looks like from here.

And **nothing on this tab counts down.** A stale row's `nextTransitionAtMs` has usually
already fired in memory, so a ticking countdown would go negative and read as a bug rather
than as old data. The cards print `next step 4m ago` from a static read and leave it at
that. If you want live, that needs a bridge route — tier 2 in
[docs/BOT-PANEL.md](../../../../docs/BOT-PANEL.md).

### What it costs to read

A poll is one filtered scan of the flight rows plus an exact-key fetch of just the pilots in
that system. Measured against the played world's 196 MB store, 2,789 flights and 5,000
pilots:

| | Time |
| --- | ---: |
| A system read (Jita, 110 flights, 138 pilots) | 60 ms |
| The busiest-systems tally, whole population | 45 ms |

Pushing the system filter into SQLite with `json_extract` is what buys that; decoding all
2,789 flight rows in Python instead measured 140 ms. All of it lands in this process, not on
the server's 100 ms tick.

The guard on that filter matters more than it looks. `json_extract` **raises** on a
malformed row rather than returning null, and the exception takes down the whole query — so
one corrupt record used to read as an empty system. It is now wrapped in
`NOT json_valid(json) OR json_extract(...)`, an `OR` rather than an `AND` so the bad row
still comes back and gets reported instead of vanishing. `test_bots.py` has the test that
caught it.

### Where the buttons come from

The server side is `server/src/_secondary/crewPanel/server.js` — auto-discovered by
`secondaryServiceLoader.js`, **zero core file edits**. It binds `127.0.0.1:26051` and
serves three routes:

| Route | Does |
| --- | --- |
| `GET /health` | liveness, no auth |
| `GET /context` | the crew catalog, the feature switches, and who is logged in |
| `POST /hire` | `{characterID, crewTypeID}` or `{characterID, role}` |

On start it writes `_local/crewPanel/bridge.json` with its host, port and a fresh
random token, and deletes it on shutdown. That one file is both how the panel finds the
bridge and how it authenticates, and its absence is what "server not running" looks
like. `bridge.py` re-reads it on every call, so restarting the server does not mean
restarting the panel.

Set `EVEJS_CREW_PANEL_BRIDGE=0` to turn hiring off and leave the rest of the panel
alone. `EVEJS_CREW_PANEL_BRIDGE_PORT` moves the port.

**The bridge is found next to the game store, not next to the panel.**
`default_handshake_path` walks up from whatever `--db` resolved to, so the handshake it
looks for is always the one belonging to the tree being read. Watch another tree and the
hire buttons need *that* tree's server to have this service in it — until this branch
merges, that means hiring works against the tree this panel lives in and is dark against
the play tree.

### Three states, not two

A stopped server and a running server whose handshake has gone missing both leave the file
absent and both turn the hire buttons off, but they want opposite advice. So when the file
is absent the panel probes `/health` on port 26051, which needs no token precisely so it
can answer this:

| What it finds | What it says |
| --- | --- |
| handshake present | ready, and the port it will use |
| absent, nothing listening | the server is not running, or the bridge is switched off |
| absent, bridge answering | **restart the server** — the token was only ever written once |

That last case has no other cure. `writeHandshake` runs at listen and nowhere else, so a
bridge that is up without its file cannot be talked to again until it restarts. The startup
banner and the page both say so.

## First run: build the name cache

Without it, everything shows as raw IDs. It takes about two seconds and only needs
redoing when the client build changes:

```
node build_names.js names.json
```

That writes 3.2 MB: 8,490 systems, 5,210 stations, 40,928 asteroid belts, 13,978
stargates and 693 hulls. `CrewPanel.bat` builds it for you, and rebuilds it if it finds a
cache from before belts, gates and hulls existed.

All of it comes out of `server/src/space/worldData.js`, which has already composed the real
station names and already holds a movement-attribute table with a `typeName` on every
entry. Doing the places from raw SDE instead would mean parsing `mapMoons.jsonl` (213 MB)
and `mapPlanets.jsonl` (49 MB) on every start. Region names are the one exception, read
from `mapRegions.jsonl`, because `worldData` only carries `regionName` on station records
and that would leave all of wormhole space blank.

Belts and gates are in there for local space, which reads a miner's
`miningManifest.beltID` and a camp's `roamingGateID`. Hulls are there because Living
Universe never resolves one itself: `getActorShipDisplayName` builds "Amarr Constructions
Mining Vessel" for the client overview, and the actor record carries only a `shipTypeID`.

## How fresh is it

**Crews are near-live. Local space is a snapshot up to 30 s old.** They are different
because the two halves of the game persist on different schedules, and the difference is
worth knowing before you trust a number.

`gameStore` flushes on a 2 second debounce and the hireling scheduler ticks every
`industrialHirelingsSchedulerIntervalMs` (5 s by default), so the crews tab is at worst a
couple of seconds behind state that only moves every five. It polls on that same 5 s beat
and ticks the countdowns locally in between.

The ambient population is written every 25 s at the shipped size of 5,000 actors, so local
space says its own age in the system bar instead of pretending. Details in
[It is a snapshot](#it-is-a-snapshot-and-it-says-how-old-it-is) above.

If a poll fails the last good data stays on screen and the header marks it stale, rather
than blanking mid-restart. Only the visible tab polls.

## The money is quoted, not charged

**Nothing in this panel costs you ISK, because nothing in Living Universe 0.3.0 charges
for a crew.** Pressing Hire on the Rorqual Industrial Division debits nothing; the
9.7 B on the card is a price list, not a bill.

`mobilizationFeeISK`, `refundableLossEscrowISK`, `activePayrollISKPerHour` and
`contractBalanceISK` are copied from `industrialMiningCrewCatalog.js` onto the contract
at hire and are then read by nothing — there is no wallet call anywhere in
`server/src/services/industrialHirelings/`.

So the panel shows the **quoted** rate, and a **notional spend** figure that is this
tool's own arithmetic (rate x time elapsed). Neither is a debt the game is tracking.
If payroll is ever implemented, this is the panel that will show it.

## Two other things the data will tell you

- **"unmaterialized" crew is normal.** `industrialHirelingSceneLifecycle.js` only turns
  crews into real ships while you are on grid; away from you they are virtual.
- **Hull losses and lost crew are different numbers.** `recordHullLoss()` increments the
  contract's `statistics.hullLosses` and does not touch `members[]`; a member's
  `state: "lost"` is set by the runtime. The panel shows both.

## Development

```
python fixture.py                                      # build a throwaway game store
python -m unittest test_reader test_bridge test_bots   # 74 tests against it
node test_bridge_service.js                            # 22 against the in-server half
```

**An old fixture is no longer a failing fixture.** Both halves bake absolute timestamps —
one contract is deliberately minutes from expiry, and the population records a snapshot
age — so a wall-clock read used to fail on the file's age and the only cure was
remembering to rebuild. Each suite now reads the moment the fixture was written
(`__fixtureBuiltAt` for contracts, the manifest's `snapshotUpdatedAtMs` for the
population) and passes it in as `now_ms`, so every age and every "due in" figure is the
same however stale the file is.

**Running `node test_bridge_service.js` used to break a live server's hire buttons.**
`exec()` clears a stale handshake on its way out, and with the path hardcoded that meant
unlinking the running server's real `bridge.json` — whose token is the only copy, so
hiring stayed dark until the next restart. Two fixes: the path now honours
`EVEJS_CREW_PANEL_BRIDGE_HANDSHAKE`, which the test points at a temp file, and the
cleanup skips any handshake naming a live process that is not this one. Four checks cover
it, including one asserting the tree's real handshake is untouched either way.

`test_bridge_service.js` runs `_secondary/crewPanel/server.js` against stub seams — no
database, no Living Universe module, no native build, just `node`. It proves the part
that is ours: that a button becomes the right `/hireling` argument text, that an offline
character is refused before the game sees it, and that the context tells the panel
enough to grey out the impossible. Hiring itself is the mod's, and its verify scripts
cover it.

`fixture_contracts.js` drives Living Universe's own contract service — `hire()`,
`issueOrder()`, `pause()`, `recordHaulDelivery()`, `recordHullLoss()` — against an
in-memory repo, so the fixture holds genuine records rather than hand-written JSON. It
covers both `schemaVersion: 2` crew contracts and the legacy `schemaVersion: 1` single
pilot shape, which has no `members[]`, no `cargoState` and no payroll fields.

It opens no database and loads no native module, so it runs wherever `node` does.

**The population half of the fixture is hand-written, and that is a real weakness.**
`fixture_population.py` cannot do what `fixture_contracts.js` does: asking
`livingUniverseRuntime.js` for a population means loading `gameStore`, which means
`better-sqlite3`, which is the native dependency this tool exists without. So the rows are
pinned a different way — every field name and value was read out of the played world
(generation 469, 5,000 actors in 2,789 flights), and the IDs are real, so belt 40140121
really does resolve to "Sukirah IX - Asteroid Belt 2". If Living Universe changes the record
shape those rows go stale silently. `verifyLivingUniverse*.js` in the server is what
actually guards the writer.

What the fixture does do is be awkward on purpose: every branch of `flight_activity`
including the precedence between them, all three presence states, a flight whose actor rows
are missing, an encounter in another system, an encounter already resolved, and a system
that has to stay out of the results.

`python fixture.py --no-node` builds the population half alone, which is the only part that
needs no Node at all.

The panel itself is Python because `sqlite3` is stdlib: the tool has no install step, no
`node_modules`, and never cares whether a given tree's native modules are built for the
Node you happen to have. `better-sqlite3` would have to be rebuilt every time the host
Node's ABI changes; this does not.

(Both server trees' `better-sqlite3` loads fine under Node 24.19.0 / ABI 137 as of
2026-08-21 — verified by opening each tree's real game store. If you ever do hit a
`NODE_MODULE_VERSION` mismatch after a Node upgrade, the fix is
`npm --prefix server rebuild better-sqlite3` in that tree.)

### Files

| File | Purpose |
| --- | --- |
| `panel.py` | HTTP server on loopback. Serves the page and six `/api` routes. |
| `panel.html` | The whole UI: markup, style, both tabs and the polling. Edit and refresh. |
| `store.py` | `mode=ro` connections and table probes. Shared by both readers. |
| `reader.py` | Game store to normalized contracts. Pure, no HTTP. |
| `bots.py` | Game store to one system's ambient population. Pure, no HTTP. |
| `bridge.py` | Client for the in-server bridge. The only write path in this tool. |
| `gamestore_rows.py` | The `(key, json)` row encoding, mirroring `sqliteStore.js`. |
| `names.py` | ID to name lookups, degrading to raw IDs when the cache is absent. |
| `build_names.js` | Builds `names.json` from `worldData` plus `mapRegions.jsonl`. |
| `fixture_contracts.js` | Generates real contract records via the LU service. |
| `fixture_population.py` | The hand-built ambient population for the fixture. |
| `fixture.py` | Writes both into a scratch game store. |
| `test_reader.py` | Tests the contract reader against the fixture. |
| `test_bots.py` | Tests the population reader, and pins the reimplemented rules. |
| `test_bridge.py` | Tests bridge discovery, the hire routes, and the offline paths. |
| `test_bridge_service.js` | Tests `_secondary/crewPanel/server.js` against stub seams. |

Routes, all on loopback:

| Route | Serves | Needs the server? |
| --- | --- | --- |
| `GET /api/contracts` | your crews | no |
| `GET /api/bots?system=<id>` | one system's population | no |
| `GET /api/traffic` | the busiest systems | no |
| `GET /api/systems?q=<text>` | system name search | no |
| `GET /api/hiring` | catalog, switches, who is logged in and where | yes |
| `POST /api/hire` | hires a crew | yes |

The one file outside this directory is
`server/src/_secondary/crewPanel/server.js` — the bridge itself, which has to live where
the sessions are. **Local space needs none of it.**

`names.json`, `fixture-gamestore.sqlite` and `*.log` are generated. They are gitignored
and safe to delete.

### Reading the real thing

Two tables, both using the grouped-row layout declared in `ROW_GROUPS` in
`sqliteStore.js` — one row per entity, keyed `<group><U+001F><entityID>`. If that grouping
ever changes upstream, `gamestore_rows.py` is the only file to update.

| Table | Rows | On the played world |
| --- | --- | ---: |
| `industrialHirelingContracts` | `contracts`, `archive` | one per contract |
| `npcRuntimeState` | `livingUniverseActorsV2` | 5,000 pilots |
| | `livingUniverseFlightsV2` | 2,789 flights |
| | `livingUniverseEncountersV2` | 47 fights |

`npcRuntimeState` also holds three whole-row documents. `livingUniverseStorageV2` is the
manifest, and it is the useful one: written last and only marked `complete` once every
collection row is in place, so it is what tells the panel whether the snapshot can be
trusted and how old it is.

## Next

**Local space** is read-only by design and the next two steps both need the bridge.
Tier 2 in `docs/BOT-PANEL.md` is a live pilot list: `listPilotsForSystem` is already
exported from `livingUniversePilotDirectory.js` and returns presence straight out of memory,
sub-second fresh, with **no Living Universe file edited** — it just carries no flight detail,
so it complements the snapshot rather than replacing it. Tier 4 is the physical NPC view via
`npcRegistry.listControllersBySystem`, which is what would show belt rats and mission rats
rather than only ambient traffic.

**Crews:** hiring is done, **commanding is not.** The rest of tier 1 in `docs/CREW-PANEL.md` is
issuing the existing orders — mine, haul, standby, home, withdraw, destination, dismiss —
as buttons on each contract card. The hard part is already built: the bridge resolves a
character to a session and `executeIndustrialHirelingCommand` takes any subcommand, so
an order button is a fourth route and a row of buttons on `renderCard`.

Two things that make orders less trivial than hires. They are per-contract rather than
per-character, so the panel has to pass a contract selector the server can resolve;
and `mine` and `haul` bind to the ship you are flying *right now*
(`assignedSystemID` / `assignedTargetID` come off the session), so an order issued from
a browser tab acts on wherever the character happens to be at that instant — which is
worth saying on the button.
