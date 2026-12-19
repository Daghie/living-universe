# A local-space panel: which bots are in my system, and what are they doing

**Tiers 0 and 1 are built.** `dev/tools/lu-monitor/` — built as a tab beside the crew cards, now
a system's **Traffic** tab in the inspector. See [What got built](#what-got-built). The tool has
since been ported from Python to Node (`3bdbb22`): map any `.py` name below to its `.js` sibling,
and take run instructions from that directory's `README.md`, not from here.

**There is now a cluster-wide view too**, which this document did not predict and which is not one
of the tiers below:
[The Server workspace](#the-server-workspace-the-same-population-all-of-it-at-once).

**Verified 2026-08-21 against the running play tree**, not just read out of the source. Every number
below came from querying `main/_local/gameStore/gamestore.sqlite` read-only while the
server was up, the same way `tools/lu-monitor` already reads it. Companions:
[LU-MONITOR.md](LU-MONITOR.md) for the crews that work for you, [AGENT-LAYER.md](AGENT-LAYER.md) for
what the ambient population is and is not.

## Pilot counts and cargo filtering

The pilot list and filtered map use the same complete selection. Cargo eligibility
is checked before paging, so a loaded pilot beyond the first 1,000 rows still
appears. Map totals and home-system totals cover every match. Presence that cannot
be resolved contributes to the total without being guessed as docked or in space.

The inspector owns these rules and receives cargo and presence readers from the
panel. Dropdown facets still come from the searched population before filters.
Sorting remains materialized, virtual in space, then docked, with actor IDs
breaking ties. List pages remain bounded. Full map aggregation reads every match
on demand; this change makes no speed claim.

Older runtimes retain their row-based fallback and may still cap the population
they expose. They need the matching inspector update for complete map totals.
Integration coverage connects the real inspector to both panel collectors with
1,001 pilots, cargo beyond the cap, later pages and matching totals.

## The verdict

Yes, and it is cheaper than LU-Monitor was. Living Universe already writes every flight, every
gate camp and every fight to SQLite with a `currentSystemID` on it (since b29 a pilot row carries it
only when it differs from its flight's; otherwise it holds the marker `currentSystemFromFlight` and
the flight row says where it is). A per-system bot
readout is a **read-only tab on the existing panel with no server change at all** — no bridge route,
no new secondary service, no Living Universe file touched. Tier 0 of LU-Monitor needed exactly
this and nothing more.

That prediction held. The tab shipped without touching the server or the mod.

The catch is freshness, and it is the only real design decision here. See
[The 25-second problem](#the-25-second-problem).

## What is actually in the database right now

Three grouped row sets under table `npcRuntimeState`, declared at `gameStore/sqliteStore.js:73`,
one row per entity keyed `<group><U+001F><id>`. Live counts from the played world:

| Rows | Count | What one row is |
| --- | --- | --- |
| `livingUniverseActorsV2` | **5,000** | one pilot: name, corp, faction, hull, doctrine, portrait (skills and fits in the cold row since b29) |
| `livingUniverseFlightsV2` | **2,789** | one flight: where it is, what phase, what job, when it moves next |
| `livingUniverseActorsColdV1`, `livingUniverseFlightsColdV1` | one per pilot / flight (since b29) | the big, stable fields of that pilot or flight (skills, fits, route spec) |
| `livingUniverseEncountersV2` | **47** | one fight: attackers, defenders, victims, system, phase |
| `livingUniverseRoamingV2` | 1 row, **96 groups** | roaming and camping pirate/police groups with their gate and route |

Since b29 the big, stable fields of a pilot or flight (for example `pilotSkills`) live in the cold row, so a direct read of the main rows does not see them.

Flights broke down as 1,550 haulers, 402 shuttles, 300 miner wings, 250 police patrols, 237 pirate
gangs and 50 freight convoys. That matches [AGENT-LAYER.md](AGENT-LAYER.md#21-population-model)'s
predicted table exactly, which is the first time that formula has been confirmed against a real
world rather than re-run in `node`.

**492 solar systems had at least one flight in them.** Jita held 145 on the first read and 90 a few
seconds later, which tells you two things: a busy hub is a busy page, and the world moves while you
look at it.

### A flight row tells you what the pilot is doing

Every field the panel needs is already on the record. From a live miner wing in Sukirah:

```
phase            "duty"                    one of 20 states, from "docked" to "warping_to_gate"
family           "miner"
currentSystemID  30002200
materialized     false                     is this a real ship or bookkeeping?
nextTransitionAtMs                         when it moves next
miningManifest   { beltID: 40140121, cycleNumber: 16, resourceFamily: "ore" }
homeStationName  "Sukirah VII - Moon 9 - Imperial Shipment Storage"
homeCorporationName "Amarr Constructions"
riskBand         "highsec"
```

Haulers carry `freightJobID` (220 had one, e.g. `LEF-003713-8f917550`). Roaming groups carry
`roamingGroupID`, `roamingPhase` and `roamingGateID` (96 flights). Four flights carried an
`encounterID`, meaning they were in a fight. 42 were on one of the three scripted campaigns.

Phases seen in one snapshot: `docked` 1802, `virtual_crossing` 306, `duty` 213, `virtual_transit`
184, `virtual_departure` 156, `virtual_station_approach` 51, `virtual_duty_departure` 45,
`virtual_duty_return` 26, and 6 flights spread across `station_departure`, `gate_arrival`,
`warping_to_gate`, `warping_to_station`.

You do not have to invent labels for those 20 phases. `resolveFlightAssignment`
(`livingUniverseRuntime.js:2235`) already collapses them into eleven words the game itself uses:
`combat`, `gate_camp`, `counter_roam`, `roaming`, `freight`, `mining`, `patrol`, `escort`,
`raiding`, `courier`, `idle`. Reimplementing that function in the panel is 15 lines and keeps the
wording identical to what the server thinks.

### An actor row gives you a person

```
pilot.characterID     2120002853
pilot.characterName   "Raute Avabab"
pilot.title           "Independent Mining Pilot"
portraitSourceCharacterID 3011299        real portrait, already in the image store
shipTypeID            32880
role                  "miner"
corporationName       "Amarr Constructions"
factionName           "Amarr Empire"
tripsCompleted        15
losses                0
```

`tripsCompleted` and `losses` are the sleeper here. These pilots have histories. A panel can show
you that the Badger parked on the Jita undock has run 47 trips and been killed twice, which is a
thing no EVE client has ever been able to tell anyone.

## The one thing missing from names.json

`tools/lu-monitor/names.json` (generated by `build_names.js`, built by the launcher on first run) carries 8,490 solar systems and 5,210 stations. It has no
type names, and actor rows only give `shipTypeID`. 63 distinct hulls are in use.

The fix is about ten lines in `build_names.js`, following the pattern it already uses for region
names: read `_local/sde/eve-online-static-data-3396210-jsonl/types.jsonl`, keep `_key` and
`name.en`. Confirmed working — 32880 is Venture, 648 is Badger, 17715 is Gila.

Note that Living Universe never names hulls itself. `getActorShipDisplayName`
(`livingUniverseRuntime.js:4401`) builds labels like "Amarr Constructions Mining Vessel" for the
client overview. If you want "Venture" on the card, the panel has to resolve it.

## The 25-second problem

The flight rows are a snapshot, not a live feed. `getPersistenceIntervalMs`
(`livingUniverseRuntime.js:553`) scales the write interval with population: at 5,000 actors it is
**25 seconds**. The snapshot I read was 11.7 seconds old, generation 446.

That showed up immediately in a test render. Countdowns to `nextTransitionAtMs` came out **negative**
on almost every row, because those transitions had already fired in memory. A stale snapshot cannot
carry a live ETA.

Three ways out, and I would take the first.

**1. Say "due" instead of counting down.** Show the phase, the job, the belt, the corp and the
history, and treat timing as approximate. Stamp the page with the snapshot age so nobody is misled.
For "what is going on around me" this is honestly enough, and it costs nothing: still zero server
changes, still pure SQLite.

**2. Add one bridge route for the live view.** `listPilotsForSystem(systemID)` is already exported
from `livingUniversePilotDirectory.js:530` and returns full pilot records with `currentAssignment`,
`presenceState`, corp, faction and portrait, straight out of memory. Presence sync runs 128 actors
per tick with materialized flights jumped to the front (`getPilotSyncBatchSize:623`,
`takeDirtyPilotActorIDs:2314`), so anything a player can see is sub-second fresh. **No Living
Universe file gets edited** — the function is already public. What it does not give you is
flight-level detail: no phase, no belt, no freight job, no ETA. Best combination is probably both,
with the live list deciding who is in the room and the snapshot filling in what they are working on.

**3. Export a per-system flight query from `livingUniverseRuntime.js`.** Live and complete, but it
puts a hook in a 7,250-line mod file and buys a hand-merge at the next EveJS release. Not worth it
for a readout. Read [PORTING.md](PORTING.md#editing-stock-evejs) before considering
it.

**Do not poll `getStatus()`.** It is exported and tempting, but it walks all 5,000 actors and all
2,789 flights, then calls into economy status, conflict status and replacement coverage. It is
global-aggregate only, so it cannot answer "my system" anyway, and it runs on the same single thread
as the 100 ms tick.

### Query cost, measured

All three timings are for a full poll against the live 196 MB database, in the panel's own Python
process. The server's event loop is not involved.

| Strategy | Time |
| --- | --- |
| Parse every flight and actor row | 139-178 ms |
| Parse every flight, then fetch only the actors in this system | 53-297 ms |
| **Push the filter into SQLite with `json_extract`, then fetch those actors** | **23-32 ms** |

The winning query is:

```sql
SELECT json FROM "npcRuntimeState"
 WHERE key LIKE 'livingUniverseFlightsV2' || char(31) || '%'
   AND json_extract(json, '$.currentSystemID') = ?
```

then one `key IN (...)` batch for the actor rows those flights name. (Since b29 those main rows do not hold the cold fields, such as skills; they are in `livingUniverseActorsColdV1` / `livingUniverseFlightsColdV1`.) 30 ms on a two-second poll is
nothing, and every millisecond of it lands on the panel rather than the server.

## What this adds over just looking out the window

Worth being honest about, because Living Universe already puts these pilots in Local with real
names, portraits and corp tickers.

What the client cannot tell you:

- **Whether the ship is real.** Only 6 of 2,789 flights were materialized when I looked, against a
  global cap of 180. Everyone else in your Local is a virtual pilot doing real work you cannot
  shoot. A panel that marks `PHYSICAL` versus `virtual` answers "is there anything here to
  interact with" in one glance, and nothing in the game answers it at all.
- **What they are doing and where.** `mining` at belt 40140121 on cycle 16. `freight` on job
  LEF-003713. `gate_camp` at gate 50014001. Local shows a name.
- **Career history.** Trips completed, losses, replacements.
- **Danger.** 96 roaming groups with their hostility lists, 47 encounters, and `riskBand` per
  flight. A "there is a Guristas camp two jumps out" readout is derivable from data already on disk.

The only readout that exists today is `/population status`, which prints one global aggregate to
chat (`chatCommands.js:542`). There is no system-scoped view anywhere in the stack.

## Bolting it onto LU-Monitor

It fits the existing shape well, which is the main argument for doing it there rather than
standalone.

- **The panel already knows what system you are in.** `collectPilots` in
  `_secondary/luMonitor/server.js:137` puts `systemID`, `systemName` and `security` on every
  logged-in character, and `/context` already serves it. The bots tab needs no new server data to
  default to the right system.
- **`reader.py` stays read-only, which was the design rule that made tier 0 safe.** Reads go to
  SQLite, writes go to the bridge, and they fail independently. A bots tab is all read, so a
  stopped server costs you the system default and nothing else.
- **The grouped-row pattern is already written.** `load_contract_rows` (`reader.py:80`) does prefix
  matching on `contracts<U+001F>` with the same key layout. A `load_flight_rows` is that function
  with a different prefix and a `json_extract` filter.

Rough size, judging by what tier 0 actually cost: a reader function around 80 lines, ten lines in
`build_names.js`, and a tab in `panel.html`. The HTML is the bulk of it, as it was last time.

## Bots the SQLite route cannot see

"All the bots in my system" is four different populations, and only one of them is on disk.

| Population | Where it lives | Reachable from SQLite? |
| --- | --- | --- |
| Living Universe ambient traffic | `npcRuntimeState` | **Yes** |
| Your own hireling crews | `industrialHirelingContracts` | **Yes**, the panel already reads it |
| Belt rats, mission and anomaly NPCs | `npcRegistry.js`, memory only | No |
| Materialized LU ships as physical entities | `npcRegistry.js`, memory only | No |

For the last two, `listControllersBySystem` is exported from `npcRegistry.js` and gives you every
physical NPC controller in a system with its target, behaviour profile and lifecycle state. That is
a live combat picture, and it needs a bridge route. Worth its own tier rather than mixing it into
the first pass, because the controller record shape is caller-defined (`nativeNpcService.js:1587`
spreads whatever it was handed) and would need pinning down before a UI could rely on it.

## Suggested tiers

| Tier | Scope | Size | Notes |
| --- | --- | --- | --- |
| **0** | System bot list from SQLite: pilot, hull, corp, activity, physical-or-virtual, history | Small | **Built.** No server change. Snapshot age on the page instead of live ETAs. |
| **1** | Hull names in `names.json` | Trivial | **Built**, plus belts and gates. |
| **2** | Live pilot list via one bridge route calling `listPilotsForSystem` | Small | Zero Living Universe edits. Fixes freshness for presence, not for flight detail. |
| **3** | Danger view: roaming camps, encounters, hostility, risk band, nearby systems | Medium | Partly built — camps, encounters and risk band are on a system's Traffic tab. "Nearby systems" is what is left, and it needs a jump graph the panel does not have. |
| **4** | Physical NPC view via `npcRegistry.listControllersBySystem` | Medium | Needs a bridge route and a settled controller shape. This is the one that shows you what is shooting. |

Tier 2 is the one to add next, because "is that pilot actually here" is the question a player asks
second.

## What got built

Tiers 0 and 1, in `dev/tools/lu-monitor/` on branch `feature/crew-panel`, as a second
tab on the panel that was already there. **No server file and no Living Universe file was touched.**
The tool's own `README.md` is the operational reference; what follows is what the estimates above got
right and wrong.

Four new files and six edited ones. `bots.py` is the reader, `store.py` holds the `mode=ro`
connection both readers now share, `fixture_population.py` builds a test population and
`test_bots.py` has 39 tests. The suite is 70 Python tests and 18 Node checks, all passing.

**The cost estimate was close.** Predicted "a reader function around 80 lines, ten lines in
`build_names.js`, and a tab in `panel.html`". The reader came in at about three times that, almost
all of it the labels, the job-detail shapes and the degraded paths. `build_names.js` was about
twenty-five lines rather than ten, because belts and gates turned out to be worth having.

**The name cache grew from 1 MB to 3.2 MB** — 8,490 systems, 5,210 stations, 40,928 asteroid belts,
13,978 stargates, 693 hulls. Belts and gates are what turn "belt 40140121" into "Sukirah IX -
Asteroid Belt 2" and "camping 50014001" into "camping Stargate (Tama)", and that is most of the
readout's value. `worldData` already had all of it, including a `typeName` on every entry of its
movement-attribute table, so no SDE parsing was needed after all — `types.jsonl` went unused.

**Three things the investigation got wrong or missed.**

- **`json_extract` raises on a malformed row.** It does not return null. The exception takes the
  whole query with it, so one corrupt flight row read as an empty system. The fix is
  `NOT json_valid(json) OR json_extract(...)`, an `OR` so the bad row still comes back and gets
  reported rather than vanishing; SQLite short-circuits `OR`, so `json_extract` is never reached for
  a row that failed validation. Doing it as a second `json_valid` sweep instead cost a whole extra
  scan — 30 ms a poll for a condition that should never happen.
- **A hauler between freight jobs has no activity label.** `resolveFlightAssignment`'s last line
  returns the family name, and `hauler` is the one family with no mapping above it, so the card
  printed the raw key. There is now a test that every one of the six families
  `buildPopulationPlan` builds resolves to something labelled.
- **The system filter is not the whole cost.** The raw query measured 23-32 ms; a full read is 60 ms
  once the pilot fetch, the encounter scan and normalization are in. Still comfortably inside a
  two-second poll, and all of it in the panel's process.

**The freshness call was right, and worth restating.** Nothing on the tab counts down. Cards print
`next step 4m ago` from a static read, and the system bar states the snapshot's age and generation
and turns amber past a minute. During this build the play server restarted, the snapshot went 15
minutes stale, and the tab said so instead of showing plausible nonsense — which is the whole
argument for the design.

**One thing that came out better than expected.** The panel already knew what system the player was
in, from the hire bridge's `/context`. So the tab follows your pilot for free and follows you when
you jump. The fallback for a stopped server is a name search over the 8,490 systems in the local
cache, which is a `/api/systems` route and 15 lines in `names.py` — and it means the whole tab works
with nothing running.

## The Server workspace: the same population, all of it at once

**A third tab, cluster-wide rather than per-system, and now the Server workspace.** A system's
Traffic tab answers "who is in my system".
This answers "what is the world doing" — how many pilots exist, how many of them are real ships,
what they are all busy with, whether the economy and the conflict layer are running, and what the
server process is costing in memory. Three settings on it change the running world.

(History: the outside package named below is not in the repository.)

It is a port of dhaginator's sidecar monitor, which is a single-file HTTP dashboard at
`sidecar/monitor/server.js` in his C3 Final-RC1 package — 30 KB of dense JavaScript serving one
self-contained page on `127.0.0.1:40214`. **The questions are his and the numbers are ours.** His
page is built around Law-33 gate ratification: C1 identity/genesis READY, C2 ship physics READY,
C3 mining stress campaigns, and four cards reading *HELD FOR C.4*, *HELD FOR C.5*, *Public Market:
OFF* and *Physical AI: OFF*. None of that vocabulary exists in this tree — `grep -rn "law33\|
stressCampaign\|executionBoundary" server/src` finds only four comments naming his authority files
as the source a governance catalog was ported from. So the gate cards are gone, and the four HELD
ones are counts, because this tree shipped all four of those subsystems.

### Two sources, and the page says which

| | Live, from the bridge | Snapshot, from the game store |
| --- | --- | --- |
| Pilots, flights, presence split | yes | yes, up to 25 s old |
| What each flight is *doing* | **no** | yes |
| Economy, conflict layer, module host | yes | no |
| Server memory and uptime | yes | no |
| Works with the server stopped | no | yes |

The activity breakdown comes off disk **even when everything above it is live**, and the page says
so. `getStatus()` reports roles and phases; what a flight is doing is `resolveFlightAssignment`'s
answer and only exists on the stored row. A live page with no activity chips would be a worse page
than one whose chips are half a minute old and labelled.

`mergeUniverse` in `tools/lu-monitor/universe.js` decides which source wins and marks the result.
Everything memory-only reports its absence rather than a zero when the bridge is unreachable: a
zero on the economy card reads as "the economy is idle" when it means "nobody asked it".

### Do not poll getStatus, so the bridge does not

[The 25-second problem](#the-25-second-problem) above says plainly not to poll `getStatus()` — it
walks all 5,000 actors and all 2,789 flights, then calls into economy, conflict and replacement
status, on the thread that owns the 100 ms tick. `GET /universe` calls it anyway, because a live
count is the whole reason the route exists, and then **caches the walk for 30 seconds** (since
b22 / issue #393; `xeve.luMonitorUniverseCacheSeconds`, clamped 30-60, was 5 s) and tells
the panel how old the copy it got is (`statusAgeMs`; the panel prints "data N s old"). The panel's
five-second poll therefore costs one walk per ~31.5 s window (30 s plus 1.5 s poll slack), not one every ~10 s. A miss no longer walks every pilot (b22 A1b): the census keeps each pilot's work result and re-asks only the pilots whose
record or flight changed since the last read (the same hooks that mark rows dirty for saving), re-checks the rest in
small slices when the economy evidence is refreshed (`xeve.luMonitorEvidenceSeconds`, default 120, clamped 30-600; the tick builds the index in slices of at most 5 ms while the Monitor
has read in the last 10 minutes, and a read only ever serves the index it has, with its age in `statusTiming.evidenceAgeMs`), keeps replacement coverage as running
totals (an actor is re-audited only when `markActorDirty` touched it, under a 3 ms budget per tick; the old per-read hash of all actors and the
~1.6 s audit every 60 s are gone), shares the
population-allocation table between reads and sends a retirement *summary* (the 20 oldest stuck retirements plus
`retirementCount`) instead of every record. On the 5,000-actor test fixture a warm census is about 10 ms; the live figure is
not measured yet. The remaining per-read cost is plain integer counting over the cached results, not re-judging pilots. Each status carries its own phase split
(`statusTiming`: inputs, census, total, last coverage slice, last evidence refresh).
A page refreshing every two seconds cannot become a status walk every two seconds. `bridge_service.test.js` pins it: three collections, one walk.

### Three settings with real teeth

Dhaginator's page writes population target, autonomous fleet cap and hostile gatecamp policy
through a `settingsAuthority` with an incrementing revision. His own UI text calls two of the three
"stored future policy only". All three of ours land somewhere:

| Setting | Where it lands | Takes effect |
| --- | --- | --- |
| Ambient population | `resizePopulation()`, the entry point behind `/population load` | Raising: at once, and expensively — the population is re-planned at the new size, busy and materialized flights are kept and new pilots are added. Lowering is refused live: a lower count applies at the next server start |
| Real ships at once | `livingUniverseMaxMaterializedGlobal` in `config/xeve.json` | At once; the runtime re-reads the key per call |
| Hostile gate camps | `livingConflictRoamingEnabled` in `config/xeve.json` | At once, same reason |

Population is deliberately **not** a config write. `livingUniversePopulationSize` is read when the
server starts (a start at a different count grows or shrinks the saved world), so writing it here
would change nothing until the next restart while looking like it had worked. The player Sandbox's
pilot count card is the place that writes it, and it says the choice applies at the next server start.

Two things worth knowing before turning this loose:

- **A save rewrites `config/xeve.json`, which is a tracked file.** Two of the three settings are
  config keys, and `saveConfig` rewrites the whole domain file from the current resolved values.
  Pressing Apply is a working-tree change.
- **`EVEJS_*` env vars and the x-eve profiles beat anything `saveConfig` writes.** A key
  sourced from either would be written to the file and then ignored by the running server.
  (Since b29 the config manager's `saveLocalProfile` also writes `evejs.config.x-eve.local.json`,
  which only `EVEJS_*` beats; the LU Monitor's pilot count card uses it.) The
  panel reads `getConfigStateSnapshot().sources` and marks such a control *shadowed*, with the
  winning source named on it, rather than letting you discover it by pressing twice.

The revision guard is a **hash of the three current values**, not a counter. A counter in the
bridge process would reset on restart and would not notice `/population load` changing the world
under an open page; hashing catches both, and needs nothing kept between calls. A stale revision is
refused with 409 and the current state attached, so the page redraws instead of asking again with
the same stale number.

### What it cost

Two new files and five edited ones, no core edits and no Living Universe file touched — the same
seam the per-system readout was built on, one level up.

- `server/src/_secondary/luMonitor/server.js` — three routes (`GET /universe`,
  `GET /universe/settings`, `POST /universe/settings`) and the collectors behind them. Three new
  lazily-required seams, all already in `space/runtime`'s require graph.
- `tools/lu-monitor/universe.js` — the game store half and the merge. One scan of the flight rows
  with the field selection pushed into SQLite, the same `json_extract` trick `bots.js` measured at
  140 ms against 30 ms, plus `json_array_length` for the pilot count so `actorIDs` is never
  materialized.
- `tools/lu-monitor/panel.html` — the tab. The bulk of it, as it was last time.
- `universe.test.js` (16 cases) and 18 more in `bridge_service.test.js`. The reader is checked
  against an independent row-by-row tally of the same fixture, which is what catches a hand-written
  SQL projection drifting from what the rows say.

**One bug the tests caught before the page ever ran.** `applyUniverseSettings` built its reply as
`{ ok: refused.length === 0, ...readUniverseSettings(seams) }`, and the spread put that function's
own `ok: true` back over the top — so every refused write reported success. Two cases failed on it
immediately. It is the ordinary shape of the mistake: the two `ok`s answer different questions.

### Still open

- **Never run against a live server.** Every number above is from the fixture and from stubs. The
  same gap [follow-my-pilot](#caveats) has, and for the same reason.
- **No per-system drill-down from a card.** Clicking "Systems busy" ought to open a system's
  Traffic tab; it does not. **The Atlas does** — clicking a star opens the system in the
  inspector — and so does each row of the road network card's busiest systems, so the hand-off
  exists and it is the tiles on this workspace that still lack it.
- **The settings write has no audit trail.** Dhaginator's has `/api/settings/audit`. Ours logs
  nothing beyond the config file's own mtime, so who moved the population is not recorded.

## The Map tab: the same cluster, as a picture

The Server workspace is 5,485 systems as a column of numbers. This is 5,485 systems as 5,485 dots,
with the 6,989 gates between them and this snapshot's pilots on top — the only form in which *the
hostiles are all in one corner of Molden Heath* is one glance rather than a search. Drag to pan,
scroll to zoom, hover to name, click to open in the inspector. It is the Atlas workspace now, where
the claim layers draw on the same stage. What it does and which controls it has:
[tools/lu-monitor/README.md § Atlas](../tools/lu-monitor/README.md#atlas).

**It cost less than any other tab here, and the reason is one SDE field.**

### The layout was already done, by CCP

`mapSolarSystems.jsonl` carries a **`position2D`** beside the real 3D `position`. It is the
schematic layout the client's own 2D star map uses: already flattened, already spread so stars do
not sit on top of each other. That is the whole hard part of a star map, and it is a field read.

Everything the community's own maps do instead is now unnecessary, and it is worth writing down
which, because all of it was scoped as work before the field was found:

| What third-party maps do | Why not here |
| --- | --- |
| Drop the Y axis of the 3D position and plot X against Z — [fuzzysteve/eve-custom-starmap](https://github.com/fuzzysteve/eve-custom-starmap) | `position2D` is that projection *after* CCP untangled it. Ours is the same six lines of bounding-box arithmetic, applied to the better input |
| Relax a force-directed graph — [paralin/EVEXMap](https://github.com/paralin/EVEXMap) | Solves an overlap problem `position2D` does not have |
| Nudge coordinates by hand to overlap less — [Risingson/eveeyeevemaps](https://github.com/Risingson/eveeyeevemaps) | Same |
| Ship a pre-baked JSON graph — [alecbz/eve-map-data](https://github.com/alecbz/eve-map-data) | We have the SDE locally and it is fresher than any published dump |
| Hand-tune a layout per region — [DOTLAN](https://evemaps.dotlan.net/) | Not ours to take. The idea worth taking from it is region-at-a-time drawing, which is a rendering choice the Atlas can still make |

Measured on SDE 3396210, `position2D` puts all 5,485 gated systems on **distinct pixels at a grid
as coarse as 1000 × 1158**, and their nearest neighbours sit a near-uniform **56 grid units** apart
— 1st percentile 52, median 56, 90th percentile 60. That uniformity is what lets the renderer's
zoom and label thresholds be constants instead of guesses.

### Three shapes in the cache, and why

`build_map.js` writes 337 KB (79 KB gzipped) from two SDE files totalling 8 MB.

- **Screen convention, not SDE convention.** X right, Y *down*, so the file can be drawn without a
  transform. The flip lives in the builder because this file exists only to be drawn, and the
  failure it prevents is silent: a map with Y the wrong way up is a mirrored New Eden that raises
  nothing, empties nothing, and is only wrong in that Jita is in the wrong place. `map.test.js`
  asserts the flip directly off a fixture where north and south are unambiguous.
- **Edges index into the systems array, not systemIDs.** Two small integers per jump instead of two
  nine-digit ones. That is most of why the file is 337 KB and not a megabyte.
- **No names.** `panel.js` owns the one name cache and `/api/map` attaches names as it serves, so
  "Jita" is spelled in exactly one place in the tool. Region names come back through the same
  cache from the other end — `names.json` has no region IDs, so a region is named from the first
  member system that resolved one, which is the value `build_names.js` wrote out of
  `mapRegions.jsonl` in the first place.

**3,005 of the SDE's 8,490 systems are not on it**, and the payload carries that count rather than
dropping them quietly. Wormhole and abyssal space have no `position2D` and no stargates: they are
genuinely off the gate network, and a map claiming 8,490 stars would be lying about a third of them.
A gate naming a system with no position is counted too (`danglingJumps`, zero on this build), so a
future SDE that introduces one says so instead of silently losing a connection.

### The overlay is the snapshot, and it is deliberately not the bridge

Per-system pilot counts come off the game store, not off `getStatus()`. `getStatus()` does not
report a per-system histogram, and adding one would mean **editing a Living Universe file to serve
a picture** — where the snapshot already carries `currentSystemID` on every flight row and costs one
indexed scan of the same shape [the Server workspace's tally](#two-sources-and-the-page-says-which) uses.
So the whole tab is panel-side: no core edits, no mod edits.

The price is the [25-second problem](#the-25-second-problem), and the bar pays it out loud — a
nine-hour-old crowd drawn as if it were this second's is the one way this map could actively
mislead. The topology has the opposite property and gets the opposite treatment: it has no age, no
live half and no server dependency, so it is the only thing on this panel that never has to say
where it came from, and it draws in full with the server stopped.

The **crew list under a pinned card** is the tab's one live read, and it is an addition rather than
an exception: `/api/pilots` is the only source that has the hull each pilot is sitting in, which no
offline read carries. The counts above it still come off the snapshot, so a stopped server keeps the
crowd and loses the names — and the card says which of the two happened rather than drawing an empty
system.

### What it cost

Four new files and four edited ones. No core edits, no Living Universe file touched, and nothing
new inside the game server at all — this is the first tab whose whole implementation is in
`tools/`.

- `tools/lu-monitor/build_map.js` — the cache, from the SDE.
- `tools/lu-monitor/sde.js` — which SDE the two build scripts read, answered once. A map built from
  one build and names built from another would label the wrong stars, which is worse than no map.
- `tools/lu-monitor/map.js` — the reader: the cache plus names to a drawable topology, and the game
  store to per-system counts.
- `tools/lu-monitor/map.test.js` — 32 cases. The build's arithmetic against a hand-written SDE in a
  temp directory rather than the real 8.5 MB one, which is not in git; the reader's four
  degradations; and both routes, including the 503 that names the build command.
- `panel.js` (two routes, one startup warning), `panel.html` (the tab), `LUMonitor.bat` (builds the
  cache on first run), and this document.

**The canvas is the one genuinely new thing in the page.** Every other tab is `innerHTML` from a
render function; 5,485 stars and 6,989 jumps as SVG is 12,500 nodes, which a browser will assemble
once and then refuse to drag at 60 Hz. So the stars are pixels and everything around them — bar,
tooltip, key, pinned card — stays ordinary DOM positioned over the canvas. Three things make the
frame cheap: the jumps go into **one path and take one stroke**, the dots are **batched by colour**
so six `fillStyle` changes cover all of them, and everything outside the visible grid rectangle is
rejected before it costs a draw. A dot under 2 px is a `fillRect` rather than an `arc`, because at
that size the shapes are indistinguishable and the rect is markedly cheaper — which is exactly the
zoom where all 5,485 are on screen at once.

### Still open

- **Never run against a live server**, like everything else here: verified against the fixture, the
  real game store's snapshot, and headless Chrome. The traffic overlay has no live path by design,
  so "live" for this map means only that the snapshot is being written.
- **Region outlines.** Region labels are the centroid of their member systems, which is right for a
  label and not enough for a boundary. Drawing the regions as shapes is a convex-hull job, and
  `mapRegions.jsonl` cannot help: it carries a 3D `position` and no `position2D`, so a region's own
  coordinates are in a different space from the stars'.
- **A whole-cluster view has long lines across it.** Some gates connect systems that the schematic
  layout puts a third of the map apart, and at low zoom they read as lines to nowhere. The Gates
  checkbox turns them off; drawing per-region with out-of-region legs as labelled stubs, which is
  what DOTLAN does, would fix it properly.

## Caveats

- **The world moves between reads.** Jita went from 145 flights to 90 in the seconds between two
  queries. Any two numbers on the page can disagree unless the panel reads once per poll and
  renders from that single snapshot.
- **Read against the play tree while it was running.** Line numbers cited are from
  `dev/server/src`, which is where the work would happen. They will drift; re-grep before
  relying on one.
- **The 5,000-actor population is what this tree runs** (the shipped profile; the setting allows
  up to 20,000). A smaller `livingUniversePopulationSize`
  shortens the persistence interval and the query time proportionally.
- **The fixture population is hand-written**, unlike LU-Monitor's contracts, which come from
  Living Universe's own service. Asking the runtime for a population means loading `gameStore` and
  its native module, which is the dependency the panel exists without. So the rows are pinned to
  values read out of the played world instead, and they will go stale silently if Living Universe
  changes the record shape. `verifyLivingUniverse*.js` guards the writer; nothing here does.
- **The panel reads the tree it lives in.** `panel.py` resolves its default game store from its own
  location, so a copy of a tree anywhere reads its own world and no file in the tool names a
  particular tree. `LUMonitor.bat` passes no path at all now; forward `--db` through it to watch a
  different tree. Verified by running it against both trees and confirming they disagree — the dev
  tree read generation 136 with Kusomonmon busiest, the play tree generation 469 with Jita.
- **"Follow my pilot" is still unexercised against a live bridge.** It needs the server to have
  `_secondary/luMonitor/server.js` loaded, and no running server has picked that file up yet, so the
  handshake file is absent and the tab falls back to the search box. That fallback is tested; the
  follow path is not.
- **Snapshot freshness was seen both ways.** Against the dev tree's live server the snapshot read 8 s
  old and the "next step" figures pointed forwards. Against the play tree, whose server had stopped,
  it read 15 to 23 minutes old and every figure was overdue. The tab labelled both correctly.

## Reproducing the measurements

Read-only against the play tree, safe while the server is up.

Point `LU_STORE` at the play tree's database — `<play tree>/_local/gameStore/gamestore.sqlite`.

Since b29 the cold fields of a flight or pilot (such as routes and skills) are in the `...ColdV1` rows, not in the main rows read below.

```bash
python - <<'PY'
import json, os, sqlite3, collections
c = sqlite3.connect("file:%s?mode=ro" % os.environ["LU_STORE"], uri=True, timeout=10)
US = "\u001f"
fl = [json.loads(r[0]) for r in c.execute(
    'SELECT json FROM "npcRuntimeState" WHERE key LIKE ?',
    ("livingUniverseFlightsV2" + US + "%",))]
print("flights:", len(fl))
print("families:", collections.Counter(f["family"] for f in fl).most_common())
print("phases:", collections.Counter(f["phase"] for f in fl).most_common())
print("systems with traffic:", len({f["currentSystemID"] for f in fl}))
print("materialized:", sum(1 for f in fl if f.get("materialized")))
print("snapshot age s:", (__import__("time").time() * 1000 - json.loads(
    c.execute('SELECT json FROM "npcRuntimeState" WHERE key=?',
              ("livingUniverseStorageV2",)).fetchone()[0]
)["snapshotUpdatedAtMs"]) / 1000)
PY
```

```bash
cd server/src

# the grouped-row layout that makes per-entity reads cheap
grep -n -A6 "npcRuntimeState: \[" gameStore/sqliteStore.js

# the activity labels, and the three presence states
grep -n -A16 "function resolveFlightAssignment" space/npc/ambientTraffic/livingUniverseRuntime.js
grep -n -A36 "function resolveActorPresence" space/npc/ambientTraffic/livingUniverseRuntime.js

# how stale the snapshot can get
grep -n -A9 "function getPersistenceIntervalMs" space/npc/ambientTraffic/livingUniverseRuntime.js

# the live seam that needs no mod edits
grep -n -A3 "function listPilotsForSystem" space/npc/ambientTraffic/livingUniversePilotDirectory.js

# the physical NPC seam, for tier 4
sed -n '/^module.exports/,$p' space/npc/npcRegistry.js

# confirm there is no system-scoped readout today
grep -n "population \[status" services/chat/chatCommands.js
```

### `GET /universe?verify=1` (drift check)

Reads the status three ways and reports three separate numbers (b22 A1b reopen): the status as the panel is served (`pending` = pilots with no answer yet, `stale` = answers older than the current evidence epoch; both are reported, neither is a failure), the same status after the memo is brought current under the evidence index it already has (a drain of at most 2 s; `drain.ms`, `drain.pendingAfter`; `complete` is true when nothing is left), and a full walk with every reuse rule bypassed on that same index. `drift` is the count of census and replacement-coverage figures that differ between the drained memo and the full walk, i.e. only answers that are current in this epoch and still wrong. It is a game-thread walk, so it is limited to once per 10 minutes and logged (`[LivingUniverse] status verify: drift N, pending P, stale S`); inside that window the last result comes back with `rateLimited: true`. The panel shows "checked against a full walk N ago" once one has run. `drift` above 0 means a change reached the world without telling the status memo: a missing `markActorDirty` / `markFlightDirty`, not a display problem. (Before this change drift also counted every still-unknown or stale pilot; the 1-hour world of the b22 bundle-end run reported 1111 with 4,947 of 5,715 pilots never evaluated.)

**Convergence (b22 A1b reopen):** reads alone could not keep up (a full refresh of ~5,700 pilots is ~370 ms, a read spends ~5 ms). The tick now runs a warm slice while the Monitor has read in the last 10 minutes: never-evaluated pilots first, then the ones made stale by a new evidence epoch, then pilots touched since. At most 1 ms per tick and 3 ms per second, skipped when the tick has already used 50 ms, and it does nothing at all once every pilot is current (`luMonitor.statusSlice:work` in the main-thread ledger). The evidence epoch grows with the world: `max(luMonitorEvidenceSeconds, pilots x 0.065 ms / 3 ms/s)` (about 124 s at 5,700 pilots, 434 s at 20,000). A read reserves half of its budget for never-evaluated pilots, so refreshing stale ones cannot starve them.

### Answer-shape changes in `GET /universe` (b22 A1b)

Everything the panel reads is unchanged. What differs from the old full walk:

- `populationAllocation.retirements` and `populationCensus.migration.retirements` hold the 20 oldest stuck retirements, not every record; the true size is `retirementCount` (and `retirementsTruncated`). The full list is `GET /universe/retirements` (bridge token, on demand).
- `replacementCoverage` gains `pendingActors` (actors queued for re-audit; 0 once caught up) and its `capturedAtMs` / `ageMs` / `auditDurationMs` now describe the last tick slice.
- `populationCensus.work.statusMemo` reports how many pilots were reused, re-asked, stale or still pending on that read.
- A pilot never evaluated yet reads as `unknown` until a read has reached it (at most 1,000 per read after a restart; stale pilots are re-asked at most 100 per read, 5 ms; the other half is reserved for pilots never evaluated).
- The status object carries a non-enumerable `statusTiming` (inputs, census, total, last coverage slice, last evidence refresh, evidence age).

**What an owner sees after a restart:** the first Monitor reads show some pilots as `unknown` work status (up to 1,000 are filled per read, so a 5,000-pilot world is complete in about five reads, roughly two to three minutes at the 30 s cache). It is not a fault: the panel labels it "work status: evaluating N of M pilots" (the `workEvaluation` field, present only while some pilots are still unknown), so unknown never reads as idle. `populationCensus.work.statusMemo.pending` is the same count.
