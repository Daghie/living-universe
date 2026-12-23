# Player-owned crews, and a GUI panel for them

**Read this before scoping "hire bots that mine for me" as new work — most of it already ships and
is finished.** The three gaps this document originally named are closed; the work is merged:
the external panel is built (tiers 0 and 1, hiring *and* ordering), *follow me* landed as
`follow_owner` escort fleets (`a832303`), and *fight for me* landed as combat escort wings
(`74700c8`). The tier tables and cost estimates below are the scoping that predicted that work —
still right about what exists, superseded where they call something unbuilt.

Measured statically against `packaging/patches/files/` on 2026-08-21. Nothing here
was verified at runtime; `server/scripts/verify*.js` is the oracle. Companion:
[AGENT-LAYER.md](AGENT-LAYER.md), which covers the *autonomous* NPC side and carries the shared
caveats.

## Haul delivery recovery

The Territory tab once had a Factions view for the four empire populations; each empire is now a
[faction page](EMPIRE-COOPERATION.md#monitor) in the inspector. It separates patrols, defence
responses and escorts, with specialty and base staffing, supply holds and uncovered areas. Industry
workers remain separate from ship pilots.

Cargo custody owns the manifest and its cargo-specific contract updates. A
delivery reports completion only after the goods arrive, the contract records
the trip and releases the crew, and the manifest is archived. Hiring, wages and
ordinary orders remain in the contract service.

The writes are separate. A version 2 manifest records delivery before accounting.
Accounting writes `lastSettledHaulManifestID` with the trip totals and cleared
runtime bindings in one contract row. The manifest then records
`settlementVersion: 1`. A retry checks those receipts before changing totals and
retries an unfinished archive. Cancellation has its own contract receipt.
Pending terminal manifests remain in the scheduler's queue until archival
succeeds. A failed write is reported as a failure, including its manifest ID in
the scheduler's cargo result.

The scheduler also finds old archived deliveries still referenced by a contract.
It restores a pending manifest before settling them. An old delivered manifest
whose timestamp and destination exactly match the contract's last delivery gains
a completion marker without another trip. When neither that evidence nor an
active reference exists, recovery returns
`INDUSTRIAL_HIRELING_LEGACY_SETTLEMENT_AMBIGUOUS`. An operator must reconcile that
record against the delivery history; the code does not guess at totals.

Before the delivered manifest is saved, recovery locates each stack in escrow or
at the destination. Goods already at the destination are not moved again. If a
stack is missing or has moved elsewhere in that interval, recovery reports the
item or location error. After the delivered manifest is saved, settlement needs
no further inventory reads, so consuming delivered goods cannot repeat a trip.

Factory tests interrupt inventory, manifest, contract and archive writes before
and after they take effect, then recreate the services over the same stored rows.
They also cover legacy recovery, cancellation and a contract archived between
accounting and completion. These simulate adapter failures and process stops;
they do not simulate a physical disk failure.

## What exists today

Module `industrialHirelings`, gate `industrialHirelingsEnabled` (**off** in the shipped settings; turning it on needs a restart).
18 files in the module manifest; the 13 under `services/industrialHirelings/` total **8,724 lines**.
It also pulls in `services/drone/droneRuntime.js` + `droneDogma.js` (pooled drones),
`services/corporation/corpReadOnlyEmployeeProjection.js` (crews visible in the corp UI),
`space/npc/governance/industrialCrewDoctrineCatalog.js`, and a real unit test at
`server/tests/industrialHirelingNavigation.test.js`. Verify coverage:
`verifyIndustrialHirelingContracts.js`, `verifyIndustrialHirelingBookmarks.js`, plus a migration
script `migrateIndustrialHirelingsToCrews.js`.

**Six hireable crew packages**, real hulls and a fully quoted price list
(`industrialMiningCrewCatalog.js`). **The prices are quoted but never charged** — see
[The economy is not wired up](#the-economy-is-not-wired-up) below:

| Tier | `crewTypeID` | Composition | Mobilization | Loss escrow | Payroll/hr | Overmatch |
| ---: | --- | --- | ---: | ---: | ---: | ---: |
| 1 | `venture_crew` | 3 Ventures, 1 Miasmos | 5 M | 2.5 M | 250 K | 3.0 |
| 2 | `barge_crew` | 3 Retrievers, 1 Porpoise, 1 Miasmos | 55 M | 155 M | 1.5 M | 2.75 |
| 3 | `exhumer_security_crew` | 3 Skiffs, 1 Porpoise, 1 Bustard | 285 M | 810 M | 8 M | 2.25 |
| 4 | `exhumer_yield_crew` | 4 Hulks, 1 Porpoise, 1 Bustard | 350 M | 1.0 B | 10 M | 3.0 |
| 5 | `orca_extraction_company` | 4 Hulks, 2 Skiffs, 1 Orca, 1 Bustard | 800 M | 2.3 B | 23 M | 2.0 |
| 6 | `rorqual_industrial_division` | 6 Hulks, 2 Skiffs, 1 Rorqual, 1 Orca, 2 Bustards | 2.5 B | 7.2 B | 72 M | 1.75 |

Crews carry `maximumThreatBountyISK` and `allowedSecurityClasses` — tier 6 is lowsec/nullsec only.
The system already reasons about whether a crew can survive where it is sent.

**Live command surface** (`industrialHirelingCommand.js` → `buildHelpText`):

```
/hireling status
/hireling hire crew <venture_crew|barge_crew|…|rorqual_industrial_division>   (while docked)
/hireling hire <miner|hauler>          (legacy individual contract; while docked)
/hireling order <contract> <mine|haul|standby|home|withdraw>
/hireling destination <contract> <home|current|stationID>
/hireling pause | resume | dismiss <contract>
```

`ORDER` is `standby | support_mining | haul_operation | return_home | emergency_withdraw`.
`/hireling order <n> mine` already passes `assignedSystemID: resolveSessionSystemID(session)` and
`assignedTargetID: resolveSessionShipID(session)` — **the crew already knows which system you are
in and which ship you are flying.**

## Crews travel to their orders

A crew used to appear beside you the instant you gave the order, from anywhere in the cluster:
`issueOrder` stamped the ordering system onto the contract as a fact, and the hulls spawned at an
off-grid warp origin and warped in. Both halves of that are now real.

**A work order given from another system is a route.** The contract plans it through stargates,
the crew stays virtual while it flies, and `reconcileArrivedCrewPresence` in the scheduler stands
it up on arrival — the scene-observed hook cannot, because the employer never left the system it
fires on. `/hireling status` reports `traveling=3j/90s` while it runs, and the order reply says how
far out the crew is. Mining crews and escort wings both do this; a wing's legs are shorter
(`industrialHirelingsFollowNavigationLegSeconds`, 5s against the crew's 30s).

**A crew that is docked in the system it deploys into undocks from its station.** Hulls appear at
the station's undock point in loose formation, fly clear under power for
`industrialHirelingsDepartureClearanceSeconds`, then warp to the job. The fleet tick owns the
second half through `fleetRecord.pendingDeparture`, so nothing else can grab the hulls mid-launch.
The station is the one holding the contract, or the delivery destination; a crew with neither in
this system still warps in from off-grid, which is the old path and the fallback for every failure
here.

| Setting | Default | What it does |
| --- | --- | --- |
| `industrialHirelingsTravelToOrderEnabled` | `true` | Off restores the stamp: a crew is wherever it was ordered to be. |
| `industrialHirelingsStationDepartureEnabled` | `true` | Off restores the off-grid warp-in for every deployment. |
| `industrialHirelingsDepartureClearanceSeconds` | `8` | How long the crew flies clear before warping. |

Two consequences worth knowing before you turn this on for players. Ordering a crew across the
cluster now costs 30 seconds a jump, so hiring in Jita to mine at home means waiting out the route
the first time. And a crew stays recorded in the system where it last stood down, which is where
its work was, not its home station — so a crew you took somewhere else has no dock in that system
and warps in from off-grid on the next order, until you send it home. The undock is what you see in
the system the contract was signed in, which is the usual case.

Supporting behaviour: time-limited contracts with `paidThroughAtMs` and refundable loss escrow,
cargo custody, ore bookmarks with lifecycle cleanup, a scheduler, and observed/unobserved scene
handling (`industrialHirelingSceneLifecycle.js` — real ships when you are present, virtual when you
leave, the same discipline as the ambient population).

## What *follow me* actually does

`/hireling order <n> follow` (aliases `escort`, `guard`) is a combat wing's only work order, and it
holds the wing to you across all three scales:

- **On grid**, `tickEscortFleet` keeps every hull in a 2.5 km follow band, or orbiting whatever you
  are shooting at 6.5 km.
- **When you warp**, the follow order carries `warpFollowRangeMeters` (150 km). Past that gap the
  hull warps instead of burning, aimed at *your* warp destination rather than the hole you left, so
  the wing leaves with you and lands a few seconds behind. It also breaks off an engagement the
  moment you enter warp — an escort that stays to finish your fight is an escort a system behind
  its contract. Warp scrambles still hold it, and each hull takes a deterministic few-km offset so
  a wing lands as a formation rather than a stack.
- **Between systems**, `reconcileFollowAssignments` re-aims the assignment at your new system and
  routes the wing over real stargates, then `reconcileFollowPresence` turns the arrival back into
  hulls. Both run in the five-second hireling scheduler pass. That second one exists because
  arrival is not an event anything else listens for: the scene-observed hook fires when a system
  gains its *first* observer, and you have been standing in that system since before the wing left
  the last one. Follow routes use `industrialHirelingsFollowNavigationLegSeconds` (5s per jump)
  rather than the 30s crews spend on a delivery run — every leg the wing is in transit is a leg you
  fly alone. **A wing that lost hulls is not rebuilt by that pass.** The roster is authored from the
  catalog, so a timer that redeployed a wiped wing would hand back every hull for free — the loss
  escrow being [quoted and never charged](#the-economy-is-not-wired-up). Members keep
  `state: "lost"` through the binding clear, and the pass skips them; replacing losses stays an
  explicit order. (`/hireling order <n> follow` still redeploys at full strength — that is the
  pre-existing crew behaviour, and it is where the escrow will have to bite once it is wired up.)

Warp-follow is the only thing in the game that lets an NPC warp after a player; it is gated on the
manual order carrying the field, so nothing else in the NPC population changes behaviour.
`server/tests/industrialEscortEngagement.test.js` covers the decision, not the warp itself, which
needs the live scene registry.

## The economy is not wired up

**Hiring a crew costs nothing.** Verified 2026-08-21 against `dev` by grepping the whole
of `server/src` and `server/scripts`:

```bash
grep -rn "activePayrollISKPerHour\|contractBalanceISK\|paidThroughAtMs\|mobilizationFeeISK\|refundableLossEscrowISK" server/src/ server/scripts/
```

Outside `industrialMiningCrewCatalog.js`, which merely *defines* the numbers, every hit is on the
five lines of `industrialHirelingContracts.js` that copy them onto the record at hire
(`:297-301`). Nothing reads them afterwards. There is no wallet call anywhere in the module's
8,724 lines — no debit at hire, no hourly payroll deduction, no escrow hold, no refund on loss.
`contractBalanceISK` is written as `0` and stays `0`; `paidThroughAtMs` is set equal to
`expiresAtMs` and never advances.

So the pricing table above is a **quote**, not a cost. This does not affect anything the crews
*do* — the hulls, doctrines, cargo custody and scene handling are all real. It means the balancing
lever the tier list implies does not exist yet, and a "payroll burn" readout can only ever be
rate x elapsed time computed by the reader, not a figure the server is tracking. Wiring it up
belongs with tier 1 or later, and would need a wallet seam the module currently has no reference to.

## Tier 0 is built, and so is hiring

`dev/tools/lu-monitor/`. Node (ported from the original Python in `3bdbb22` — map any `.py`
name below to its `.js` sibling), opens the game store with `mode=ro` and serves a self-refreshing
page on `127.0.0.1:26050`. Run it with `LUMonitor.bat`, or `node panel.js --open`; that
directory's `README.md` is authoritative for running it. It reads the play tree while
the server is running; the server neither blocks it nor needs stopping.

**The six crew tiers are hire buttons on that page**, plus the two legacy individual hires. Each
row carries the composition and the quoted price, and greys out with the reason in place of the
price — *Dock to hire*, *At the 2 contract limit*, *Not permitted in highsec* — recomputed every
poll. A hire prints the server's own reply verbatim next to the slash command it was equivalent to.

**Hiring is a drawer, and it sits under the crews rather than above them.** Collapsed it carries
the two things you would have opened it to learn — contract slots used, and how many tiers this
security band will sign — so the tab opens on the crews you have rather than on two screens of
tools. The pilot it acts as is the **context bar** under the tabs, which is on every tab and is
the panel's single answer to "who am I acting as".

That is the first half of tier 1, and it proved the seam the rest of the tiers were scoped
against. What it took:

- **`server/src/_secondary/luMonitor/server.js`**, ~460 lines, auto-discovered, **zero core file
  edits** — exactly the shape sketched below. HTTP on `127.0.0.1:26051`.
- **Every hire is `executeIndustrialHirelingCommand(session, "hire crew <id>")`.** The panel
  reimplements no rule: the docked check, the security bands, the contract cap, the runtime
  presence reconcile and the error wording all stay in the mod, so a button and a slash command
  cannot drift.
- **Discovery and auth are one file.** The bridge writes host, port and a random token to
  `_local/luMonitor/bridge.json` at startup and deletes it on shutdown; its absence is what
  "server not running" looks like to the panel. `EVEJS_LU_MONITOR_BRIDGE=0` turns it off.
  **That file is a single point of failure, and it bit once.** The token exists nowhere else
  and `writeHandshake` runs only at listen, so anything that deletes the file locks the
  panel out until the server restarts — and running the bridge-service tests in the
  tree did exactly that, because `exec()` clears a stale handshake and the path was
  hardcoded. Fixed twice over: the path honours
  `EVEJS_LU_MONITOR_BRIDGE_HANDSHAKE` so the test can be redirected, and the cleanup now
  skips a handshake naming a live process. The panel also tells the two cases apart by
  probing `/health`, so "server down" and "server up, token gone, restart it" no longer
  read the same.
- **The reader stayed read-only.** Reads go to SQLite, writes go to the server, and they fail
  independently — a stopped server costs you the buttons, not the page.
- Tests live beside the code (`bots.test.js`, `bridge.test.js`, `reader.test.js`,
  `bridge_service.test.js`), all against stub seams — no database, no LU module, no native build.
  All four are `*.test.js` so `npm --prefix server run test:panel` runs every one of them; the
  in-server half was named outside that glob until `2026-08-27` and ran only by hand. The page
  itself is testable since it was split into ES modules under `tools/lu-monitor/app/`, and **every
  workspace and old tab has its own file**: `panelCrews` (My crews), `panelPopulation`,
  `panelAtlas`, `panelServer`, `panelEconomy`, `panelConflict`, `panelBattles`
  and `panelSandbox`, each mounting the real module graph against the fake DOM in
  `panelDom.js` and a synthetic payload. `panelShell` covers the switch between them. `appModules.test.js` fails on any module using a name it never imported.

  **Three tabs draw on a canvas, and the ordinary cases stop at the markup around the stage.** The
  stub answers `null` from `getContext`, deliberately: a test against a faked 2D context would be
  asserting about the fake. Map, Fitting and Territory are covered from the colour key, the pinned
  card and the ring outward.

  **The painter is covered separately, and only where a fake cannot answer for it.**
  `panelTerritoryMapPaint.test.js` gives the stage a size and the canvas a context that records
  what was called on it, because the alternative was no cover at all for half a view — and a
  painter that throws does so inside a `requestAnimationFrame` callback, where nothing on the page
  is watching and the only symptom is a stage that quietly stopped updating. The assertions are
  about the *shape of the work*: the frame clears before it draws, the claim layer stops being
  drawn when the fill is not the territory fill, a star outside the claim is dimmed rather than
  skipped, and the pips are the difference between two frames of the same map. Nothing asserts a
  coordinate, because a coordinate is a fact about the tuning rather than about the code.
  `panelBlob.test.js` covers the contour itself, which is neither DOM nor canvas.

  **The two views that send get the most of it.** My crews posts orders and dismissals, Sandbox spawns
  hostiles and stages fleet battles, and both assemble what they post out of module state a dozen
  other clicks mutate — so those cases assert the request that leaves rather than the markup that
  led to it.

Commanding an existing crew — the order / destination / dismiss half of tier 1 — is built too:
`/order` and `/dismiss` bridge routes, and order buttons on every active contract card
(`f67f56d`). The wrinkle stands: `mine` and `haul` bind to the ship the character is flying at the
instant the button is pressed, which the UI has to say out loud.

### The panel spawns rats too

**Spawn rats on my grid** is the first pane of the **Sandbox**, and it is what tells you
whether a combat wing you just hired is worth its escrow. Seven faction rows — the five pirate
blocs, rogue drones, a mixed pool — times three grades (belt, deadspace, officer), times three
arrivals: `/npc` puts them ~20 km off, `/npcw` warps them in, `/wnpc` warps them in with a chase
override. 1 to 50 hulls a press, 25 for the warp arrivals. Two `/npcclear` rows take them away
again.

**The Sandbox is a slide-over, kept apart from the views that only read.** It holds the four
tools that used to share one section on the old Crews tab — the spawner, the two rat clears, the
two wreck clears and the fleet-battle order of battle — and pressing anything in it changes the
running world, which is why it is edged in the warning colour and opens over whatever workspace is
showing rather than being one. It opens from the header, from a system's *Spawn rats here* and from
the alliance war's *Stage a battle*, and it names its target — the acting character's grid — before
anything can be pressed. Only its **Skill training** card writes to disk: the speed is saved to
`config/gameplay.json` ([Skill training speed](#skill-training-speed)).

It cost two routes on the same bridge (`POST /rats`, `POST /ratclear`) and no core edits, and it
generalizes the seam this document has been describing: **`executeChatCommand` works as a control
surface for any of the 309 slash commands, not just `/hireling`.** Three things it taught that the
hireling routes did not:

- **`executeChatCommand` returns `{handled, message}` and no success flag.** Every handler in
  `chatCommands.js` funnels through `handledResult`, which carries the wording and nothing else, so
  a caller outside chat has only the text to go on. The panel prints it verbatim and reads
  success off the opening verb (`Spawned`/`Cleared`) purely to pick a colour. Anything that needs a
  real boolean has to call the service under the command, and reimplement its error wording.
- **`emitChatFeedback` is null-hub safe**, so a bridge can pass `chatHub: null` and keep the answer
  in the panel that asked instead of echoing it into the player's chat window.
- **`/npcclear` clears every NPC controller in scope, not the command-spawned ones.**
  `clearNpcControllersInSystem` filters on entity type and never looks at origin, so belt rats,
  ambient Living Universe hostiles and any dungeon spawn in range go with them.
  `doc/CommandGuide.txt` says "command-spawned"; it is wrong. Related: `/npcw` and `/wnpc` check the
  amount against `MAX_NPC_COMMAND_SPAWN_COUNT` (50) and then quote
  `MAX_NPC_WARP_COMMAND_SPAWN_COUNT` (25) in the refusal, so 26-50 warp-ins are accepted by a
  command that says they are not.

Details, including how the fixture is generated from Living
Universe's own contract service, are in that directory's `README.md`. Two findings from building it
that are worth carrying forward:

- **The contracts table is one row per contract**, keyed `contracts<U+001F><contractID>` — the
  grouped-row layout declared at `sqliteStore.js:78`. No blob scanning needed.
- **`recordHullLoss()` does not mark a crew member.** It increments the contract's
  `statistics.hullLosses` and clears runtime fields; the `slotID` argument is ignored. A member's
  `state: "lost"` is set by the runtime instead, so the two counters move independently.

### Stage a fleet battle on your grid

**You build both fleets yourself.** The Sandbox's second column is a grid of boxes — one per
class and role that has an authored fit, for each side — a **Sides apart** box in kilometres
(0.5–200, default 10), and one stage button. **Left is always Amarr, right is always Caldari.** The
two sides are independent, so five sniper battleships, five sniper cruisers and ten brawler
battleships against five sniper battleships and fifteen brawler cruisers is one press.

Each side also gets a fleet commander on top of whatever you asked for: the tank-only hull, flying
the heaviest class that side brought. The line spawns on a ring around it, every hull within a
kilometre of its wingmen instead of the engine's default 20 km scatter, and the two sides land that
far apart either side of wherever your ship is. A side needs at least one hull in it, and is capped
at 120; both ends are enforced in `allianceFcFleet.js` as well as in the panel, because
`/mixedduel` is reachable without the panel in front of it.

There used to be preset fleets here — a ships-per-side box, a hull-class dropdown and a doctrine
toggle offering FC fleets, classic skirmish wings, or half-and-half mixed battleships or cruisers.
The presets are gone. Every fleet they could stage is a set of counts in the grid, except the
classic skirmish wings, which were the one non-FC doctrine and are no longer offered. `/fcduel` and
`/allianceskirmish` still answer on the bridge for anything driving it directly.

Cruisers and battleships are the only classes on offer because they are the only ones with separate
sniper and brawler fits authored — `allianceWarDoctrineCatalog.js` holds a single line fit per class
for the rest. Every hull below capital size flies a microwarpdrive rather than an afterburner —
+510% instead of +135%, which is the difference between a battleship that can form up on a moving
commander and one that cannot.

It exists because the alliance AI stages its own fights on its own schedule in Otosela and Uemon,
and watching one meant flying there and waiting. Every visual defect the POC has produced —
[turrets that never drew](changelog/npc-module-fx-graphicinfo.md#the-same-defect-in-combat), hulls
shooting their own wingmen — was found by standing on the grid, so getting onto a grid with a fight
on it is worth one button.

What it deliberately does not do is touch the war. These hulls are not fleet records, so no cap,
cooldown, replenishment or ore ledger moves because of them, and the alliances go on raiding each
other in the background while you watch. The two sides are unowned and carry no registry standing —
they are two distinct combat teams with readable tickers. Pressing it again clears the last pair
first, because the alternative is finding out what forty battleships do to the 100 ms tick. A
refused order of battle clears nothing, so a typo cannot cost you the fight already on grid.

Unlike every other button on this tab it is not a slash command: there is no `/alliance` command,
and the POC keeps its whole state in memory, so `POST /mixedduel` calls
`allianceAi.spawnMixedDuel()` inside the process that holds it. The character has to be undocked —
"on grid with me" is a position.

#### What the fleets then do

Each side fights as an **FC fleet**: one commander — the tank-only hull, no guns — plus the line,
spawned on a ring around it. The form-up is a shuffle into anchor range rather than a 20 km burn.

Snipers spawn before brawlers, and that ordering is load-bearing: the engagement range the
supervisor holds is measured off the first line hull it can read, and the point of a mixed fleet is
snipers holding range while brawlers close. A brawler measured first drags the back line in with it.

The line's stations off the commander are stepped 20 m apart by default — the first hull keeps at
range 500, the second 520, the third 540. One identical keep-at-range for the whole line put every
hull on the same shell around the commander, where they arrived together and then spent the fight
shouldering each other off it. The panel no longer exposes the step; `/mixedduel` and `/fcduel`
still take `stationStepMeters`, and zero puts the whole line back on one station. A hull's station is
fixed when it spawns, so losing one does not move anybody else.

Once a fleet is in tow it engages. The FC takes the orbit at the fleet's engagement range;
**a sniper keeps at range on the FC** — 500 m for the first of them, stepped out from there — and
fires past it at whatever the supervisor called, which is what makes the back line read as a ball of
hulls moving with its commander rather than ships strung around one orbit all pointing the same way.
**A brawler flies the called target itself**, on its own banded orbit at its own short range, which
is the only hull class that manoeuvres independently. When the called target dies the whole fleet
switches together, snipers and brawlers alike. The enemy's commander is never
called while its line stands; it is always the last ship on the field — and once it *is* the last
ship, the fleet stops caring about its formation and finishes it, rather than breaking off to dress
its line while one ship sits unshot.

The engagement range is not authored. It is read off a live line hull's own fitted guns — 80% of the
shortest weapon's optimal, with the loaded charge and the pilot's skills applied — because the
version that *was* authored disagreed with the fits and cost one side a whole fight: Void L on a
Neutron Blaster Cannon II reaches 10.4 km all in, and the table told the Caldari fleet to hold 12.

The FC's speed is still held to its slowest member and still crawls whenever a straggler falls out
of tow, so the fleet moves as one thing; the clamp scales the commander's boosted speed rather than
overwriting it, or lighting the microwarpdrive would achieve nothing. A fleet scattered past 45 km
breaks off and re-forms on its commander before re-engaging — which station-keeping makes close to
unreachable, and which a mop-up disables outright.

`POST /mixedduel` carries `sides` — two objects of
`{ battleship: { sniper, brawler }, cruiser: { sniper, brawler } }`, Amarr first — and
`separationMeters`. Send it without `sides` and the older `hullsPerSide` / `shipClass` form still
gets the symmetric half-snipers-half-brawlers split, so anything scripted against the route before
the grid existed keeps working. `/fcduel` is unchanged: one class, one role, the POC's own two
alliances rather than Amarr and Caldari. Both share one staged-fight slot and the same rules —
undocked character, one duel at a time, no fleet records and no effect on the war. A decided duel
leaves the survivors anchored on their commander for a minute, then clears itself.
`allianceFcFleet.js` is the doctrine and the supervisor.

### The panel says whether the support hull is boosting

Every crew from tier 2 up carries a Porpoise, an Orca or a Rorqual whose whole job is the mining
foreman burst. Whether it is actually running was invisible until now, in both directions: the
mining tick recorded the answer on the runtime fleet record, which the panel cannot reach, and
nothing else read it. A burst that was refused at activation looked exactly like one that was
working, and [it was refused every time](../CHANGELOG.md#fixes).

Each crew card now carries a **boosting** or **no boost** badge, the crew section spells out the
count and the reason, and the totals strip counts crews that fit a burst and are not running it.
Four states, deliberately distinct, because they call for different things from you:

| Panel says | Means |
| --- | --- |
| *Boost state unknown* | The crew has not been on grid since it was hired. Not a fault. |
| *No mining foreman burst fitted* | A tier 1 Venture crew. Correct for that tier. |
| *Boosting (1/1)* | Working. |
| *Not boosting (0/1)* | Fitted, refused, and the reason is printed beside it. |

The plumbing is one field. `industrialHirelingRuntime.reconcileMiningSupportState` runs in the
5 s scheduler pass, reads `commandBurstConfiguredCount` / `commandBurstActiveCount` off the live
fleet record, and writes `contract.miningSupport` — but only when a number moved, since a boosting
crew is the steady state and an unconditional write would bump `revision` every five seconds
forever. `maintainMiningSupportBursts` also `log.warn`s each distinct failure once, so the reason
reaches the console even with the panel closed.

### The panel shows what the ship you have locked is fitted with

**There is no slash command that prints a fitting**, and there never was — `/typeinfo` and
`/iteminfo` are type lookups. The in-game answer is a **Ship Scanner I/II**, which is fully
implemented: `space/modules/scannerModuleRuntime.js` covers effect 46 `shipScan` end to end,
reads optimal and falloff off attributes 125/510, applies `shipScanResistance` (511) to decide
how much of the fit comes back, and fires the client's own
`OnShipScanCompleted(shipID, capacitorCharge, capacitorCapacity, hardwareList)`, so the stock
scan window draws it. It works on players and rats alike —
`listScannableEntityInventoryItems` special-cases native NPCs, which have no inventory rows.

`GET /fit?characterID=` on the bridge is the operator's version of the same question, and it
is deliberately *not* the mechanic: the whole fit, no scan, no resistance roll. It lists your
ship and every ship you have locked, by slot family, with charges, online state and a
surface-to-surface distance. It cost one route and no core edits, and it rests on four things
that were already exported:

| Needed | Comes from |
| --- | --- |
| What you have locked, in lock order | `spaceRuntime.getTargets(session)` → `getTargetsForEntity` |
| A player-backed ship's modules and charges | `liveFittingState.listFittedItemsForLocation(shipID)`, `isFittedModuleItem` / `isFittedChargeItem`, `getShipSlotCounts` |
| A native NPC's modules | `npcEquipment.getNpcFittedModuleItems` / `getNpcLoadedChargeForModule` |
| Module names | `inventory/itemTypeRegistry.resolveItemByTypeID` |

Three things worth knowing before extending it:

- **Locked is the only selection the server has a word for.** There is no server-side notion
  of a "selected" ship, and the panel's read-only SQLite half cannot supply one either. Lock
  order is what the client's target bar draws from, so the two agree by construction.
- **This is the first thing on the panel that has no offline fallback.** A fit exists on a
  live entity in a scene, not in the game store, so a stopped server costs the card and a
  docked pilot has none. **A virtual crew has a doctrine, not modules** — the hulls it would
  fly do not exist until it is materialized.
- **`getShipEntityForSession` is on the scene, not on the runtime singleton.** `SpaceRuntime`
  re-exports only the scene methods it explicitly delegates; `getTargets` and
  `getSceneForSession` are there, that one is not.

If the panel is ever handed to players, this route is the thing to gate — the scanner is what
to point them at instead.

### The fitting view draws it, and reaches pilots that are not ships

The pilot inspector's **Fit** tab (the Fitting tab, until the workspaces) is the same question
asked with a picture, plus two things the text card cannot do: it reads **any of the ~5,000
ambient pilots**, and it reads **cargo**. Locked targets are the system inspector's **Grid** tab,
the narrower half of the same question.

`GET /fitdetail` is separate from `GET /fit` on purpose. `/fit` answers "what am I looking
at", is polled on a timer, and stays cheap by reading only what is already on the entity.
`/fitdetail` answers "show me that one" — exactly one ship — and is allowed to build a dogma
resource state, which is what gets the hold capacities right. It is still repolled; what the
split avoids is paying for one per locked target on a poll that only wanted a name. One route
doing both would mean either a slow poll or a wrong number on every hauler in the cluster.

**Most of the cluster is not a ship, and it still has a fit.** Against a materialization cap
of a couple of hundred, a pilot you see in Local is usually a row. It still resolves:
`profileID` names an NPC profile, the profile names a loadout, and the loadout carries the
modules — the chain `fittedShipProfile` already walks to know how fast a pilot aligns. Three
consequences, all published on the card rather than smoothed over:

- **The fit is per-doctrine, not per-pilot.** Every pilot on one loadout shows an identical
  one, because that *is* what would materialise. No module damage, no online state, no
  half-burnt ammo — those exist only once an actor is materialized, and a materialized actor
  goes down the live path and gets the true fit for free.
- **A doctrine's charges are matched to modules here, not read off a slot.** A loadout lists
  its ammo flat — "one of these per module" — because that is all the spawner needs. Which
  gun each belongs in goes through `isChargeCompatibleWithModule`, the same check a player's
  drag would. A charge that fits nothing is dropped rather than guessed at.
- **Cargo only exists for a pilot with a job.** `livingEconomy.getActorCargo` for a hauler
  mid-run, the actor's own mining hold for a miner. A roaming combat pilot has no cargo
  ledger, and the honest readout for that is *no manifest* — an empty hold would claim we had
  looked inside a ship that does not exist.
- **And it is the pilot's, not the flight's.** A freight job belongs to a flight; the crates
  are in one ship on it. Asked as `getFlightCargo` this drew a convoy's manifest into each of
  its escorts too — a packaged cruiser inside a Caracal, four hundred times over that hull's
  hold, and the same freight counted three times by the cargo filter and the map.
  `getActorCargo` is the flight's ledger asked *through* the pilot, and it is the same rule
  the spawner loads `cargoOverrides` by, so the panel and the world cannot disagree.

What that needed, beyond the four exports above:

| Needed | Comes from |
| --- | --- |
| Who is out there, and one pilot by id | `livingUniverseRuntime.inspect` — `getActorByID`, `getFlightForActor`, `listPilots`. **The one thing added to a Living Universe file**, and it is read-only: the population is in memory, and the game store's copy carries `profileID` but not the fit it names |
| A virtual pilot's modules, in slots | `fittedShipProfile.buildFittedItems` + `liveFittingState.selectAutoFitFlagForType` |
| Its hold sizes | `fittedShipProfile.resolveActorFittedProfile` → `holdCapacities`, `cargoCapacityM3` |
| A live ship's holds and contents | `itemStore.listContainerItems`, `specialShipHoldRegistry.SPECIAL_SHIP_HOLD_DEFINITIONS`, and `liveFittingState.buildShipResourceState` for the **fitted** capacity |
| The art | the EVE client's own shared cache, resolved through the SDE and `tq/resfileindex.txt` — [tools/lu-monitor/README.md § A pilot's Fit, Cargo and Pilot tabs](../tools/lu-monitor/README.md#a-pilots-fit-cargo-and-pilot-tabs-was-fitting) |

**A capacity read off the hull instead of the fit is the mistake to avoid**, and the card
says which it used. Cargo expanders and rigs are worth more than the base number on every
hauler in the game; a native NPC has no inventory to build a fitted state from, so it falls
back to the catalogue figure and labels it.

`GET /pilots` is the list behind it — Population's Pilots view now, the Fitting tab's picker once: one pass over the population, capped, and sorted
materialized-first — the pilots a player could actually be looking at above the ones that are
only bookkeeping. It reports `matched` as well as what it returned, so a capped search says
*showing 80 of 812* rather than implying it found eighty.

**The filters are the server's, and that is the point.** `q` matches on name, hull,
corporation and faction; `presence`, `role`, `hull` and `corp` narrow it further, and `system`
pins it to one system. All of them run in `listPilots` *before* the cap, because a page
filtering the eighty rows it was handed would report "no miners in the cluster" on any search
whose first eighty pilots happened to be haulers — a wrong answer rather than a narrow one.
Grouping is the opposite: it only rearranges rows already on screen, so it stays on the page
and costs no round trip.

The hull's group — "Cruiser", "Battleship" — is the one filter the runtime cannot resolve
alone. An actor carries a `shipTypeID` and the group behind it lives in the SDE, which is the
LU-Monitor's dependency and not Living Universe's, so the panel passes `describeHullGroup` in
and `listPilots` memoizes it per type. Without a resolver the hull filter and its dropdown are
simply absent rather than wrong.

The dropdowns' own options come back as `facets`, computed off the set `q` and `system`
matched and *before* the four filters. Computing them after would leave a chosen corporation
as the only one on offer, with no way back to another without clearing the search.

The **Pilot** tab reads the pilot rather than the hull: the job
(`resolveActorPresence().assignment`), the destination
(`inspect.resolveFlightDestination` — the end of the route `direction` currently points at,
which flips at the turn instead of going stale), the corporation, the phase, and whether any
of it is a real hull yet. A flight with no route has *no* destination rather than the system
it is sitting in, and a flight parked on its own endpoint says *arrived* rather than claiming
to be on its way to where it already is.

Both routes are as gateable as `/fit`, and for a stronger reason: this one lets you inspect a
ship you have never seen, from anywhere.

#### And a button to go and stand there

Reading a doctrine's fit off a pilot four regions away usually ends in wanting to look at the
hull, which meant leaving the panel and typing `/solar`. **The pilot's action bar in the inspector
carries the page's one teleport** — drawn in the warning colour, and greyed with its reason where it
cannot act: nobody logged in, no system on the row, or the character already standing in it.

**It moves the character the context bar names, not the pilot on the card**, which is a sentence
the button itself has to say: the tab is about somebody else's ship, and a page full of other
people's pilots is the worst possible place to be vague about whose ship moves. The answer is
cleared when a different entity opens.

`POST /teleport { characterID, systemID, anchorID, flightID }` runs `/solar <systemID>` and owns
nothing else. The system crosses as an ID because `resolveSolarSystemByName` takes either and a
name does not: `Oto` is one partial match away from `AMBIGUOUS_SOLAR_SYSTEM_NAME`, and every
system the panel could name here came off a route that already answered in IDs. What the command
keeps is the Abyssal-run abort, the docked case, the anchor it lands you beside, the Local-channel
flush and `countsTowardJumpGoal: false` — a panel jump is not a jump the pilot made.

It also needed the bridge's second success predicate, because
`executeChatCommand` still returns `{handled, message}` and no flag: `/solar` opens its one
success line with `Teleported to`, where the rat routes read `Spawned`/`Cleared`. Reusing the
rat one would have drawn every refused jump green.

### The same list, paged, is Population's Pilots view

`/pilots` fed two views with opposite shapes. The Fitting tab's picker capped at eighty rows
and existed to find *one* pilot; Population's Pilots view is the population as a table to read
down, so it pages. The picker is gone and the Pilots view is the one list. Each row names the flight its pilot flies in (`flightID`), so the table's job
cell opens that fleet.

**Paging belongs to `listPilots`, not to the caller.** It holds the sorted match set —
materialized first, then in space, then docked — so an `offset` applied there continues the
previous page, where slicing what the cap returned would page through the first hundred for
ever. The answer carries the offset it actually served, so a runtime too old to page reports
page one rather than claiming to be on page four while showing page one. `pages` comes off
`matched`, which is what lets Next stop at the end instead of walking into an empty table.

Each row also carries what its ship can do, from `fittedShipProfile.resolveActorFittedProfile`
— the same authority the flight is flown by. This is worth stating because the alternative is
right there and wrong: `worldData.getMovementAttributesForType` is the catalogue hull, and
every doctrine in the registry differs from it by more than 5% on align time, the median by
48%, because the pilot's skills are on the fit. A profile that fell back to the hull is
labelled `source: "hull"` and drawn in amber rather than passed off as the fit, and a fit that
cannot be built at all leaves the row's physics `null` — unknown, where zero would read as a
ship that carries nothing. The profile cache is per distinct fit, so a hundred rows cost a
handful of builds.

#### What each pilot is doing, and what an active hauler is hauling

The **Doing** column used to print the presence projection's `assignment`, which says
"available" for every docked flight -- so a hauler holding reserved cargo at its source dock read
the same as an idle one, and no order could put the working ones together. The **Activity** column
replaces it on Population's Pilots view, and it is sortable and filterable because it is a ranked word
(`livingPilotActivity.ACTIVITY`): hauling, delivering, travelling to pickup, loading, on duty,
ready, blocked, docked-no-job, unknown.

**Ready for work** (`idle_ready`) is the census and Pilots-view word for legally
based transport with an issued hull, no assigned job and no cargo manifest.
It has no blocker or freight card. **Docked, no job** (`idle`) is a flight-phase
read, such as a docked miner whose resource evidence this view does not fetch;
it does not prove that the pilot is ready. A missing assigned job, stranded cargo,
missing hull or illegal base remains **Blocked**, with the work contract's reason.

**The word comes from the records that hold the work, not from a route name.** A freight pilot is
classified from its flight's freight job (`livingEconomyRuntime` jobs), the station trade behind a
market collection, or the flight's repositioning marker, with the #244 work contract
(`livingRoleWorkContracts.evaluateActor`) over them: a job the contract rejects is *blocked*, with
the contract's own reason (`AWAITING_CORPORATION_HULL_STOCK`, `NO_LEGAL_OPERATING_BASE`), and the
staging blockers (`FREIGHT_SOURCE_CUSTODY_PENDING`, `COLLECTION_*_PENDING`) are left to the job's
status so a hauler that has just been given work is *loading* and not blocked. A job belongs to
its **flight**, and the card labels its complete cargo **Flight assignment** separately from
**This pilot's hold**, which comes from that actor's actual cargo custody. Escorts and other
crew members can show the same assignment with zero held units; the assignment total must
never be added once per pilot. Missing custody reads say unavailable. New freight requires
a hauler-led crew; old non-hauler assignments are cancelled on load with their reserved goods
returned once to the recorded source. Miners have no work evidence without a per-system world read, so their word comes from the
flight alone and their row says `source: "flight"`.

**Sort and filter are the runtime's, and run before the page is cut.** `listPilots` takes
`activityOf`, `activity`, `sort: "activity"` and `sortDir`; equal activities keep the default order
(real ships, in space, docked, actor id) because the sort is stable, so the same request always
returns the same rows and page two continues page one. `activityView.applied` says what the runtime
actually did -- a runtime too old to sort reports `null` and the header draws no arrow.

**The index is one pass per status window.** `inspect.getRoleWorkEvidence` builds the #244 evidence
index (one walk over the economy's jobs, trades, salvage and deposits); the Monitor caches it with a
per-pilot memo for `UNIVERSE_CACHE_MS`, per seam set, and `invalidateUniverseCache` clears it with
the status and routes caches. Owner: `luMonitor/server.js`. Retained: the evidence index plus at
most one small record per pilot. The legal-operating-base audit -- the one expensive step, a
route-permission walk -- runs once per flight and only for the freight roles; every other row says
`legalBaseAudited: false`, and the Server workspace's census still reports the audit for them.

**The freight card is the job's own fields, named for the page only.** Cargo (type and quantity),
pickup station, *final* destination station, the leg (jump *k* of *N* and the next system), job id,
request id (procurement order, estate project or trade), what the job is for (production input,
replacement stock, campaign or outpost supply, market collection) and the planner's arrival
estimate. A market collection re-points its job at each leg, so its pickup and final stop come from
the trade, not from the leg's `source`/`destination`. What a record does not carry is listed under
**Not recorded** and never filled in: a job with no destination shows none, and a repositioning
flight shows its planner's *hint* labelled as one, with no quantity because that is only decided at
the pickup dock.

Population's **Workforce** view (`/pilots?role=Manufacturer`) is the Living Economy's separate
industrial workforce; these workers are not ambient flight actors. Their rows show the persisted skill tier, factory and
science-job limits, R&D-project limit, specialisation scope and invention-skill level. The Industry
tab's first line is the whole-workforce check: it reports the active Manufacturer policy revision,
profiled/total count, and Entry/Competent/Experienced/Specialist counts. An incomplete policy is a
warning, not a silently healthy zero. These skill profiles remain, but the autonomous
invention chain and its progress telemetry are [shelved](T2-INVENTION-AUTONOMY.md).

### Every name opens one inspector

The system inspector's **Gas sites** tab reads existing finite deposits through the authenticated
bridge. It shows cloud amounts, remaining volume, defender risk and legacy status, plus the saved
replacement deadline for a depleted site. An unavailable bridge is shown as unavailable. This read
does not create sites or reserve gas. [Gas site rules](../packaging/docs/GAS-SITES.md).

A Population row no longer jumps to the Fitting tab, as the old Pilots tab's did. It opens the
pilot in a column on the right that every view shares, and so does every system, fleet, corporation, base, hunt,
crew and faction a tab names. The column is client-side only: it reads routes the tabs already read, one
per poll, and the bridge gained nothing for it. Two gaps in the routes decided its shape.
`/pilots` has no actor filter, so the pilot's Fit, Cargo and Pilot tabs all read `/fitdetail`,
whose `common` block already carries the corporation, job, fleet and route. And there is no
one-fleet route, so a fleet reads `/fleets?all=1`, the population walk the bridge already
caches for five seconds.

Everything is keyed by server ID. A base has no ID on the wire, since the runtime's own
`corporationID:stationID` key is never sent, so the panel names one `<stationID>-<corporationID>`
from the territory row it sits under. [tools/lu-monitor/README.md § The inspector](../tools/lu-monitor/README.md#the-inspector).

### Six workspaces, one inspector and a slide-over

The eleven tabs are six workspaces (seven since b23 added **Market**): **Atlas**, **Population**, **Economy**, **Conflict**, **My
crews** and **Server**. The inspector opens any entity over any of them, and the Sandbox slides over
whichever is open. Only the open workspace polls, as the tabs always did, and each says on a source
line which half answered and how old it is. An old tab's name in a link lands where its content
went; a name that is nothing opens the Atlas and says so.
[tools/lu-monitor/README.md § Workspaces](../tools/lu-monitor/README.md#workspaces).

Population took the Pilots tab and added Fleets (`/fleets`), Corporations (the `/industry`
summary) and Workforce (the Manufacturer rows) beside it. Its region histogram reads
`/pilots/systems` when its filters change rather than every poll, because that route walks the
whole matched set. My crews is the Crews tab with a source line (contracts are the game store's,
orders the bridge's), an **On Atlas** action and order-binding lines that name the owner and
their system.

**Two tabs became inspector tabs rather than workspaces.** Local space was always one system, which
is what an entity is, so it is the system's **Traffic** tab (the snapshot's flights, fights and
counts) and **Grid** tab (`/fit` for the acting character); the context bar's system link replaces
its "follow my pilot". Fitting was always one pilot, so it is the pilot's **Fit**, **Cargo** and
**Pilot** tabs, and its picker is Population's Pilots view. Neither added a route.

**Economy is Industry less its Losses view**, with deliveries, fleets and corporations as links and
a source pill that says *snapshot* when the game store answered, where the Industry tab's said
*live* whatever had.

**Conflict** puts four reads side by side: `/conflicts` for the engagements, `/territory` for the
hunts and the hottest systems, `/alliance` for the war, and a loss list. Two design points:

- **An engagement's sides come off the fleets, not the encounter.** `listConflicts` reports where
  a fight is and how many ships are in it, but not whose; every `/fleets` row carries its
  `encounterID`. So the card pairs them by encounter and splits sides by faction, and it walks
  `/fleets?all=1` only while there is a fight, so a quiet cluster costs it one small read.
- **The loss list is a route over a read the bridge already made.** `collectIndustry` read the
  whole loss ring (`listShipLosses({ limit: 500 })`) every five-second window to count each
  corporation's badge. `/losses` lists that same read: both routes share one cached copy
  (`cachedLossLog`, owned by the bridge process, at most 500 rows, replaced whole after
  `INDUSTRY_CACHE_MS`, dropped by `invalidateIndustryCache`), so together they cost what
  `/industry` cost alone, and a regression test counts the unfiltered reads. Each row names the
  pilot's flight by a targeted `getActorByID` while the actor survives. Each row also carries the
  replacement demand it raised, from one pass over every corporation's demands (see
  [the four runtime reads](#four-runtime-reads-and-a-faction-page) below); narrowing to one
  corporation reads that corporation's `/industry` detail instead. Economy's Shortfalls links there.

**Server is Universe**, with population tiles that draw the trend this page has watched (a ring of
the last 120 `/universe` reads, kept client-side only while Server is open, since the server keeps
no history of its counts), and a road network card cut to counts and the few routes and systems
worth opening. Route rows gained `fromSystemID` and `toSystemID` for that, off the read they were
already named from.

### Every map is one Atlas

The Map tab, the Territory tab's map view, the map beside the Fitting ring and the Author tab were
four `createMapView` stages over one cluster, each with its own bar, key, pinned card and, on three
of them, a teleport. They are one stage now, the **Atlas**, and what each was for is a layer in its
panel: the fills and tiers the Map tab drew, the claims, hunting grounds, bases, fleets, flow, ore
and pips the Territory map drew, activity heat, and your own pilot and crews. What each looked like
is a read-only preset — *Overview* is the Map tab, *Territory* is the Territory map — and an operator
can save more in `localStorage`. Author is a mode of the same stage rather than a tab.

**A layer is a request, so a layer that is off costs nothing.** The base stage is `/api/map` and the
art once per page, and `/api/territory` and `/api/map/traffic` every poll; the one territory read
feeds both the claim layers and the cluster tier's tile wash, where the Map tab and the Territory
map used to read it separately. Everything else is asked for only while the layer that draws it is
on: the fleets' `/api/fleets`, the pips' and the ship fill's `/api/pilots/systems`, a role fill's
`/api/pilots/systems?role=`, the fights fill's `/api/conflicts`, the ore bands' one static read,
and the crews' `/api/contracts`. Author mode stops all of the claim layers' reads while it is on.

**The inspector is the card.** A star, a fleet badge or a base opens there, keyed by server ID — a
base badge carries `<stationID>-<corporationID>` — and whatever the inspector has open is ringed on
the stage, with a fleet's or a pilot's route drawn and its destination and home ringed as the
Fitting map used to. *Show on Atlas*, *Follow on Atlas* and *Paint on Atlas* go the other way;
following re-centres after each of the inspector's own fleet reads and adds no request. The claim
card that sat beside the Territory map is the corporation's Territory tab in the inspector, and the
pinned-fleet card's teleport is the inspector's one teleport.
[tools/lu-monitor/README.md § Atlas](../tools/lu-monitor/README.md#atlas).
The agreed follow-up to the rework's play-test is in
[LU-MONITOR-FEEDBACK-SPEC.md](LU-MONITOR-FEEDBACK-SPEC.md).

### A feed, a watchlist and Find, off records the runtime already keeps

The last layer of the rework adds what was new rather than moved: an activity feed along the bottom
of every workspace, a time bar and replay under the Atlas, a Doctrines view in Population, a
watchlist of up to twelve pinned entities, and a Ctrl K palette. Two bridge routes feed them, and
both are reads.

**`/events` is a merge at read time, not a log.** It walks five records that already carry a time:
the loss ring, each hunt's ledger (`trace`), the engagements under way, crew contract times
(`createdAtMs`, `lastDeliveryAtMs`, `updatedAtMs`) and the alliance AI's defence operations. The
bridge records nothing, adds no tick work and no hook, and a test deep-compares what it read before
and after. Its cost is the lookup checklist's questions answered once: every source is read at most
once per `INDUSTRY_CACHE_MS` window however many pages poll (the owner is the bridge process, the
bound is one copy per source, it is replaced whole when the window lapses); the loss ring is the
copy `/industry` and `/losses` already share, and the engagements come off the universe status
`/universe` already caches. The one read of its own is `listTerritorialActivity` for the hunt
ledgers, the flight walk `/territory` makes. Names are joined only onto the events a request
returns, once per window each, so a feed asking "anything since my cursor?" and hearing "no" names
nothing. Two gaps are the runtime's, and the answer states them: a contract keeps one "last
changed" time rather than one per order, and the alliance AI keeps no event list, only the latest
defence operation per alliance. (Ended engagements were a third until the conflict runtime exposed
its resolved records; they now arrive as their own rows.)

**`/doctrines` walks the six catalogs once per run.** It reaches them through one new `modApi`
domain, `npcCatalogRegistry`. For each doctrine it resolves the hull's group and each weapon's
`chargeSize` from reference data and flags a size that is not the hull's (the table
`tools/doctrine-fit/reviewPackageFits.js` uses), and it builds the fit through
`fittedShipProfile.resolveFittedProfile`, the cache the runtime already fills, flagging one that
comes back as hull numbers. The walk yields every 10 doctrines, about 12 ms of dogma work on a warm
engine, so a first request cannot stall a tick; over the tree's 675 doctrines it takes about two
seconds and then answers from memory until restart. It flags none of them today: the sweep that
fixed the frigate guns left every fit clean, and the rule is there so the next one is caught.
**Pilot counts** are a separate tally with a shorter life (below). The rows open a pilot flying the
fit by asking `/pilots` for that hull and matching `doctrineID` on the click.

**The watchlist costs no route the page is already reading.** A chip's state is `/conflicts` for a
system, `/fleets?all=1` for a fleet and `/contracts` for a crew; the page keeps the last good answer
per URL, and the watchlist, reading after the open workspace's poll, reuses one that landed this
poll. So it adds at most one request per route per poll, and none for a route no watched entity
needs. A loss naming a watched entity in the last fifteen minutes turns its chip red off the feed.

**The replay is the server's arithmetic on the page's records.** It decays each feed event with the
`eventWeights` and `halfLifeMs` `/territory` publishes, over its `windowMs`, and draws the result as
the heat layer. Positions are not recorded, and sightings and threat reports are not in the feed, so
it replays losses and hunts and says it does. The scrubber is the same arithmetic at any moment of
the window, so dragging it costs no request; a tick opens the event's subject off the feed's own
refs.
[tools/lu-monitor/README.md § The live layer](../tools/lu-monitor/README.md#the-live-layer).

### Four runtime reads and a faction page

The rework's follow-ups. Four needed Living Universe runtime code, the first the monitor has asked
for; each is an additive read that writes nothing, runs only when a route asks, and shares a window
the bridge already had. `server/tests/luMonitorRuntimeReads.test.js` deep-compares the state
before and after each.

| Read | Where | Cost |
| --- | --- | --- |
| `regionID` on `inspect.listPilots` | `livingUniverseInspector.js`, resolved by `worldData.getSolarSystemByID` in the runtime's wrapper | inside the walk `/pilots` already makes, one SDE lookup per system rather than per pilot |
| `uncovered` on `inspect.listPilots` | the same, through `isUncoveredFlight`: the protection layer tracks the flight (`securityAssignment`, `securityStatus` or a threat report) and no escort is on station | inside the same walk |
| `inspect.listResolvedEncounters({ since, limit })` | `livingConflictRuntime.js`, wrapped in `livingUniverseRuntime.js` | a pass over at most 250 retained encounters, inside the `/events` window; it skips `ensureState`, so it stamps nothing |
| `listReplacementCostsByLoss()` | `livingEconomyInspector.js`, wrapped in `livingEconomyRuntime.js` and named in its `DELEGATED` list (without which the module export cannot see it) | one pass over `replacementDemands` for every corporation, on the `/losses` window, cached beside the loss ring and dropped with it |

**Uncovered is not "not covered".** Most flights never ask for cover, and counting them would make
nearly every pilot match. The filter uses the territory read's own two tests, so it agrees with the
protection list's uncovered rows, and a test holds the two together.

**The loss list's cost no longer needs narrowing.** The per-corporation detail caps its demands at
50 (`buildLogLimit`), so an older loss there could show no cost; the one-pass read is uncapped.
Keyed `<encounterID>:<actorID>`, with `<encounterID>:` for a demand recorded without an actor, the
same fallback the panel's join always used.

Four more needed only the bridge and the panel:

- **A faction page**, an eighth ref type (`faction:<factionID>`). It reads the `factions` block
  `/territory` already carries (`livingFactionCooperationView.summarize`), so it adds no route.
- **The Atlas opens first.** The header's pulse takes its time from every workspace's `markGood`, so
  it never depended on My crews; the boot still reads `/contracts` once for My crews' numbers.
- **A convoy value filter** on Population → Fleets, over the `cargoValueISK` every fleet row already
  had, kept in `localStorage`, with a *Convoys over 1 B* built-in.
- **Doctrine pilot counts.** The bridge walks `inspect.listFlights()` and `getActorByID` per member
  and tallies `doctrineID`, cached for `INDUSTRY_CACHE_MS` apart from the doctrine list (which is
  kept until restart), and only while something asks for `/doctrines`; the page asks at most every
  30 s. Owner: the bridge process; retained: one count per doctrine (~700). It is a whole-population
  pass, so a regression test counts one keyed lookup per member at the shipped size (6,160 stub
  pilots, about 0.4 ms including the lint pass on a four-doctrine catalog); it has not been
  measured on a live world. The count is null, not zero, when the population is not loaded. The
  cheaper alternative — counting inside the status census the runtime already caches — was not
  needed at that cost.

### The Market workspace reads the order book

b23 C1 + C3 added a seventh workspace, **Market**, between Economy and Conflict: faction orders and
phantom bids, filtered and paged, a faction order-ID range and a one-shop stock spot check. It
writes nothing and adds no daemon RPC. Two bridge routes, `/market/orders` and
`/market/stock-check` (`server/src/_secondary/luMonitor/marketOrders.js`), over three economy
reads (`listFactionMarketOrders`, `listPhantomMarketOrders`, `spotCheckShopStock`, named in the
runtime's `DELEGATED` list) and one pure projection, `factionMarkets/orderBook.js`.
[tools/lu-monitor/README.md § Market](../tools/lu-monitor/README.md#market).

The cost, by the lookup checklist (an earlier five-second Monitor read cost 1-2.5 s freezes, so no
poll may walk the market on the game thread):

- **Faction orders** are one pass over `stationTrades` and `procurement.orders`, in memory, asked
  only by `/market/orders`. The owner is the bridge process; it retains one array of open orders
  (capped at 20,000, with a `truncated` flag) for 60 s, replaced whole; polls that arrive during a
  build share it. The pass yields every 2,000 rows (`SLICE_ROWS`), because one 22,000-row build
  measured 7-15 ms with GC spikes to about 40 ms. Each poll then filters and pages that array and
  names only the rows it returns. Station to system and region is one `worldData` lookup per
  station with an open order, per build. A regression test counts the rows visited and the lookups.
- **Phantom bids** are the existing read-only `ListSeedBuyOrders` for ONE region or station, one
  keyset page of 100 rows, run by the daemon off its event loop; nothing is asked until a region or
  station is chosen. Each page is kept 60 s in a ring of 16.
- **The spot check** reads up to 25 goods of one station from the stock cache by key and asks
  `GetSeedStocks` for the same keys; the answer is compared, never written back. Only on request,
  kept 60 s per station (ring of 8).
- The page reads at most every 15 s while Market is open.

**Who posted an order is debug data** (Market reviewer ruling, 14 Nov): owner kind, faction, order
and trade IDs, phantom cycle and the order-ID range travel in each row's `debug` part and the owner
filters work only with debug. The bridge decides whether debug may be sent
(`EVEJS_LU_MONITOR_MARKET_DEBUG`, default on for this operator Monitor); without it the answer is
one neutral `orders` list whose notes do not name an owner kind, so a player Monitor (O6) can
mount the same reader with debug off. Faction seed stock is not an order and is not listed.

### One station's market (b26 L5)

**Load a station** lists every open row one station holds: NPC shop stock, player and faction
sell and buy orders and system-funded bids, as the game's market window lists them there. The
market daemon had no read for that (`GetStationAsks` sums a station per type, `GetOrders` reads one
type per region), so b26 adds one read-only RPC, `ListStationOrders`
(`externalservices/market-server/src/state/station_orders.rs`): four index range scans on the read
pool, at most 2,000 rows a side, whole types kept. Its test proves a station's rows of a type are
exactly that type's `GetOrders` book filtered to the station. A market program built before b26
does not know the method, and the view says to rebuild the market rather than showing nothing.

Cost: the Monitor reader (`luMonitor/marketBrowser.js`) makes one daemon call per station per
minute, only when Load is pressed; a second Load during the read joins it, and eight stations are
kept. Nothing polls. The player route (`/player/market/station`) is built from a field list with no
owner, source, order ID or issue time; the operator route adds them only when the bridge allows
debug (`EVEJS_LU_MONITOR_MARKET_DEBUG`). The reader is the one #531's per-item reads will extend.

### The item browser (#531)

The Market tab browses like the game's market window: the market-group tree (`marketTree.json`,
built from the SDE by `build_market_tree.js`), a name search, and one item's sellers and buyers
in a region (`GetOrders`, the client's own read). **All regions** is one call per item, not one
per region: the read-only daemon RPC `GetTypeRegionSummaries` (`state/type_regions.rs`) picks the
item's row out of each region's cached summary, the same rows `GetRegionBest` serves, so the cost
is a scan of cached rows per region, or one summary query for a region not cached yet. Price
history is behind `luMonitorMarketHistoryEnabled` (on by default since b30): the market keeps one daily history for
all regions together, so the chart says so.

### LU feature settings (b26 #530)

The outside PRs added config keys the Monitor never showed. `luMonitor/featureSettings.js` is a
whitelist of nineteen of them. Nine are changed in the player Sandbox and the operator Sandbox's
"LU features" drawer; LU Corp's ten are shown read-only in the drawer, since that feature is
Tokeiito's and V0nCleef's. Each entry says when a change takes effect, checked against the
code that reads it: the LU pilot and mining keys are read each time, LU Corp copies its settings
when its server starts, and the solo-pilot share is read when a world is created. The test names
each reading line and fails when it moves. Writes take the four Sandbox options' path: a revision
check, refusal outside the range, one `saveConfig` into `config/xeve.json`. The Monitor changes no
feature code, except the three hired-crew switches added on 17 Nov (#483 ore anomalies, #486 booster
parking, #489 ore compression): one gate line each in `industrialHirelingSites.js` and
`industrialHirelingRuntime.js`, on by default, and, by the owner's exception, LU Corp fleet ops' foe
tags (#482, `fleetOpFoeTagsEnabled`: two gate lines in `playerCorpCombatSquads.js`). LU Corp's other
settings stay read-only.

### The player Monitor (O6)

b23 owner item 6: the Monitor opens as a **player view** showing only the market, killmails,
the star map without resources, and the Sandbox options (four game options, the LU features and,
since b29, the AI pilot count for the next start). Today's full Monitor is **Debug**,
behind a labelled **Debug mode** button in the header that asks first, with no password.
[tools/lu-monitor/README.md § The player Monitor](../tools/lu-monitor/README.md#the-player-monitor).

**It is a view, not a security boundary.** By owner decision there is no password: anyone at the
PC can press the **Debug mode** button. What the design guarantees is that the player view cannot show
debug data by accident or by an edited URL. Two server-side layers do that:

- **The panel process** (`panel.js`) holds the mode, `player` on every start (`--debug` starts
  in debug). In player mode it answers only the player page, `/api/mode`, the static `/api/map`
  and `/api/systems`, `/api/player/*`, `/api/stations`, `/api/art`, and the client-art images
  with the modules that draw them (`PLAYER_GET_ROUTES`); everything else, `/api/map/traffic` included, is 403
  `PLAYER_MODE`. The mode switch and the settings write need same-origin and a JSON body. A
  restart returns to player mode.
- **The bridge's `/player/*` routes** never send debug data, whatever the query or mount: the
  market reader is narrowed per call (`orders(query, { allowDebug: false })`), and every player
  answer is built from an explicit field list (`PLAYER_TYPE_ROW_FIELDS`, `PLAYER_ITEMS_FIELDS`, the pulse
  fields, `PLAYER_KILL_ROW_FIELDS`, `PLAYER_SETTINGS`), so a field added to an operator row later cannot reach it.

It is a separate page (`player.html`, `app/player.js`), not the operator page with parts hidden:
the operator modules (inspector, feed, watchlist, context bar) all read faction data.

The cost, by the lookup checklist: since bundle 29 the market reads one region summary per region a
minute (4 regions kept; the panel keeps it up to 30 s) and one item book per item a minute; killmails reuse the battle reports' digest map and scan (at most once per 5 s, only
when asked, re-sorted only when a scan added or pruned a kill; work-count test); the options are
config reads, with no population walk; the star map is one read per page load. Nothing runs on a
tick. The page polls only the open view: market data at most once a minute (the server keeps it
that long), killmails 30 s.

The two #476 review follow-ups landed here: a market row without debug carries no age (phantom bids
have none, so age would name them) and ignores an age sort; the stock spot check answers only
when debug is allowed.

#### The player Monitor's look (#558, #561)

The owner picked from mock-ups (18 Nov): **top tabs** like Debug, **Market option A** (the traded
items in the game's market-group tree on the left, the book on the right), dark only, Atlas
unchanged, and off-grid battles in Killmails shown like any killmail. One style sheet,
`app/playerTheme.css`, holds the palette and the building blocks (header, status line, panels,
tables, chips, badges, the security mark); `player.css` holds only view rules on its tokens. Every
text colour is at least 4.5 : 1 on its panel (the old page's links were the browser's blue, 1.9 : 1).
Sell is sky blue `#56b4e9` and buy orange `#f2a900`, an Okabe-Ito pair that stays apart for red-,
green- and blue-blind eyes; colour never carries meaning alone, so sell and buy are written, their
marks differ (circle, diamond) and security shows H, L or N.

The Market is `app/playerMarket.js`, player page only; the operator page keeps its item browser
(`playerMarketBrowser.js`), whose sort, depth and jumps helpers the new one reuses. Its data comes
from the server routes in the Monitor UI contract (`/api/player/market/tree?full=1` and
`/api/player/market/items`): the tree is built and pruned on the server, so the page reads one
tree per region and one block of up to 200 items per opened leaf group or search, never the
whole item list. The order counts per item are not in that contract (they would need a market
program change), so the list shows units for sale and wanted instead. The raw "Order list" with its
Station ID and type ID boxes is gone; a station's market opens from a station name in a book.

### Killmails between players and LU pilots (b26 #532)

The player Monitor's Killmails tab lists only kills where a player or an LU pilot died and another
player or LU pilot was among the attackers (owner, 16 Nov). A victim was always readable: a living
pilot's loss carries its pilot as `victimCharacterID`, and rats, crews and structures carry none.
An attacker was not: `resolveAttackerIdentity` reads `pilotCharacterID`, which a living hull leaves
at zero, so an LU attacker looked like a rat. b26 adds one server-only field, `livingPilotCharacterID`,
per attacker row (and `finalLivingPilotCharacterID`), set by the victim's own rule. It is not in the
client's killmail or `killBlob`, and `characterID` stays empty, so bounties, kill rights and
standings are untouched. The attacker ledger key is unchanged on purpose (no wreck-ownership
change), so two LU pilots in the same corporation, hull and weapon still share one row. Kills
recorded before b26 know an LU attacker only by its hull.

Names: an offline player is read from the character table through the new read-only `modApi`
domain `characterState`; the battle reports' name cache no longer remembers a failed lookup.
One killmail (`/killmail?id=`, `/player/killmail?id=`, `luMonitor/killmailView.js`) is one record
read per request: items grouped by flag into slots and holds with dropped and destroyed values at
base price (they add up to the record's `iskLost`), and attackers by damage. The player page draws
it with the operator inspector's fitting ring, so player mode now serves `fitting.js`, `core.js`,
`art.js` and the client-art images too; none of them reads game data.

Off-grid battles join the tab in Monitor UI v1 (b29). `/player/killmails?kind=all|grid|offgrid` merges
the grid digests with the b28 recorder's rows (`luMonitor/offgridKillView.js`, read by reference
through `inspect.listOffgridKills`, at most every 15 s and only when a page asks) newest first, with
`counts` for the filter; an off-grid row lists only when its victim and at least one attacker are
pilots. `/player/killmail?ref=` lays one out through the same `killmailView.fromRecord`, so one page
draws both: the whole fit destroyed at base price (`values.estimate`), no drops, no damage
(`noDamageRecord`), at most 16 attackers with the true count. Routes, fields and limits:
[technical/50 § Bundle 29 additions](living-universe/technical/50-lu-monitor.md#bundle-29-additions-monitor-ui-v1).

### Battle reports read the killmails the server already keeps

Conflict lists every battle with what each side lost, and a battle opens in the inspector as a
two-column report (`battle:<id>`, the ninth ref type). Nothing new is persisted. A battle on grid is
a run of killmails in one system with no gap over ten minutes; the stock killmail table is never
pruned and records NPC victims, value and per-attacker damage. A battle off grid is one resolved
encounter's `conflict` rows in the loss ring, valued at hull base price, with no damage.
[tools/lu-monitor/README.md § Battles](../tools/lu-monitor/README.md#battles).

It cost one stock insertion and two `modApi` domains. `killmailState.listKillmailsSince` walks
`recordsDesc` from the newest record to a time bound and clones only what it returns, because
`getAllKillmailRecords` deep-clones the whole table on every call and the table is unbounded.
`killmailState` and `livingUniversePilotDirectory` join the API, the second because a Living
Universe pilot's name exists nowhere else. `corporationState.getOwnerLookupRecord` names
corporations, alliances and factions.

The cost, by the lookup checklist: the owner is the bridge process; it retains one digest per
killmail read (at most 20,000, for 30 days, pruned on each scan); a scan runs only when `/battles`
or `/battle` is asked, at most once per `INDUSTRY_CACHE_MS`, and starts two minutes behind the
newest kill already read, so late commits are still found. The off-grid half reuses
`cachedLossLog`. A regression test counts the records a later scan walks against a 3,000-kill
fixture. Measured live on this tree's world: about a second for the first request after a start,
most of it lazy loads (the killmail index and name tables), then 3–30 ms.

Sides are inferred, because neither record keeps them: the bridge two-colours the "who shot whom"
graph between owners, and the page lets an operator move a group without a request. Sandbox duel
hulls carry a combat team but no owner, so their killmails cannot be split; recording the team on
the killmail would be a stock change in `killmailTracker`.

### Where the cluster is going

`inspect.summarizeRoutes` is the route half of the same idea: `getStatus` counts pilots by
role and phase, and the route a flight is flying lives on the flight. One pass over the
flights and one over the route definitions — under a millisecond at the shipped 2,789 — but
tick work all the same, so the panel caches it on the same five-second window as the status
walk and clears both together, because a population resize rebuilds every flight and the
traffic on them with it.

Three answers, kept apart because they decay differently. The **topology** is what the world
was built with and does not move; it survives an empty population, and reporting zero routes
for an unspawned world would read as a broken network. A two-way gate leg is keyed on the
pair rather than the direction, or every trunk route counts twice. **Traffic** is per route,
this second. **Destinations** is where flights are heading rather than where they are, which
is the number a player asks for, with arrivals counted separately so a hub does not read as
permanently inbound. A flight with no route is counted off the network rather than folded
into one it is not on.

Systems and stations come back as IDs. Naming them is an SDE read, which the runtime has no
dependency on and the bridge does — the same division `listPilots` draws for hull groups.

### The status walk is a read now, not a runtime method

`getStatus` used to open the state store as a side effect of being called, so nothing about the
universe tab's payload could be checked without a database. It is now
`livingUniverseInspector.getUniverseStatus(deps, nowMs)`, and `livingUniverseRuntime.getStatus`
is the wrapper that holds the two things a read cannot: the lazy store-open for a runtime nobody
has initialized, and the 60-second replacement-coverage cache.

The split is the same one the Industry tab got. **Reads over the population** happen in the
inspector — the role, faction, corporation, home-station, system and presence histograms, the
flight phases and campaign tallies, materialized hulls per system, and the roaming block.
**Figures that describe the runtime rather than the world** are computed by the wrapper and
passed in: the scheduler queues, the shared physical budget, the persistence counters, the
economy's own status, and every config-derived number. A reader with no scheduler to describe
passes what it has, exactly as `stockCacheStatus` works on the economy side.

The offline Universe census counts actual people from actor records. A flight's
reference to a missing actor cannot add a person or a presence count, and a
person without a flight is unassigned. `flightPilots` and the activity, family
and phase breakdowns retain flight membership references, including missing
actors. `flightSystemsWithTraffic` retains all flight systems; the census's
`systemsWithTraffic` counts only systems with actual people in space.

Two consequences worth knowing. `state: null` is now a legitimate input and reports a stopped
world — zeros and an empty `metrics` bag — rather than reaching for disk. And the two lines
`/population status` and `/population conflicts` print are `inspector.formatUniverseStatus` and
`inspector.formatConflictStatus`, pure over the payload plus an injected `describeSolarSystem`;
a system the world does not know prints as its ID, the same contract `describeHullGroup` has.

`getStatus` is still not callable in the five-second lane, and not for any reason left in the
status walk: the wrapper asks the economy runtime for its status and for a replacement-coverage
audit, and both resolve doctrine item names out of the SDE. The arithmetic is fast-lane tested
from state literals in `server/tests/livingUniverseInspector.test.js`; the wrapper's binding is
world-lane, in `livingUniverseInspect.test.js`.

The advice in [BOT-PANEL.md](BOT-PANEL.md#do-not-poll-getstatus-so-the-bridge-does-not) still
stands unchanged — the walk is cheaper to *test* now, not cheaper to run. It still visits every
actor and every flight, and the panel still caches it on a five-second window.

### The gather-to-build chain is the Economy workspace

Pirate Facilities lists the existing HQs and the owner-selected extra factories
and reserve docks from `pirateIndustryStations.json`. Each selected station states
its eligibility reason; other owned stations remain inspectable as not selected.
The Manufacturer count is grouped by saved workplace, with workers waiting for
an old job or reservation to finish shown at the old workplace. Pilots reads that
same authoritative workplace. Factory/reserve selection grants no stock or pilots.

The Server workspace's health band carries every economy stage's failed attempts (lifetime), failures
since the current server boot, and the last failure's UTC time, age, item and error. A last failure
at least fifteen minutes old with zero failures this boot is muted and labelled historical;
recent failures or any failure this boot remain red. Missing time or boot diagnostics remain red
with an explicit unknown label. Lifetime history is never reset. The bounded stage records are
projected for status reads without scanning jobs or deposits. A failed item stays pending or errored
while other work continues, and warnings are limited to once per stage per minute. The census
labels legally based transport pilots with issued hulls and no assignment or cargo as ready;
dangling assignments and missing custody for an assigned job still show their blockers.
Industry's `stalledJobs` includes active jobs past their completion time even without an error.

The question the other views cannot answer: **ore goes in somewhere and hulls come out somewhere,
and until now nothing showed the line between them.** Economy (the Industry tab, until the
workspaces) draws it corporation by corporation, because a corporation is the unit that owns the
station, installs the job and issues the replacement hull — the chain has exactly one owner at every
step and it is the same one.

**The shape is a rail and one view, not a column.** Across the top is the chain as a strip — ore in,
refined, held, on the line, built, pilots uncovered, in that order with the joints drawn, because the
number to the right of one is downstream of the number to its left. Down the left is every
corporation, searchable and sortable, **and it is the navigation**. The rest is one of six views at a
time. It pins the viewport like the Atlas: the rail scrolls and the view scrolls, and the page does
not.

That is a correction rather than a preference. The first version stacked six bands, which put four of
the five tables below the fold and the row you clicked above it — so the choice and the answer were
never on screen together, which was the whole argument for a selected row over a dropdown.

| View | What it answers | Where it comes from |
| --- | --- | --- |
| **The chain strip** | Cluster totals, in the chain's own order. Its footnote line carries the workforce, the blueprint ledger, and how old each of the three cached figures is. | `livingEconomyIndustry.getStatus`, the economy's metrics, and the summary rows added up. |
| **The rail** | One row per corporation: stations, how well supplied, jobs building, pilots it cannot re-ship. Filter by name or system, sort by any of six. | The projection's grouping. Filtering and sorting are client-side — they rearrange what is on screen and cost no request. |
| **Overview** | The corporation in six numbers, its deepest stock, and its gaps. Each panel is titled after the view it leads to. | The summary row plus the detail already in hand. |
| **Requests** | Every open request the faction's economy has raised, and who is carrying it. See [Requests](#requests-what-is-wanted-and-who-has-been-sent). | The projection's request index, joined to the mission store and the living universe's crews. |
| **Gather** | Ore by type, and the recent deliveries with the pilots who flew each one. | `miningDeposits`, joined to `inspect.getFlightByID` → `getActorByID`. |
| **Stock** | Materials it can spend beside products it has finished, each against its target. | The regional stock snapshot, per owned station. |
| **Factory** | The client's industry window: **Blueprints** (the owner's ledger — ME/TE as progress to the research target, runs left, the activity tiles, invented originals dimmed as "assumed"), **Facilities** (the jobs grouped by station, with security), **Jobs** (the client's countdown-over-bar status cell, then the build log). One filter strip, and every filter is a repaint. | `industryBlueprints` projected per owner; `industryJobs`, active and completed; `describeSystem` for the security. |
| **Shortfalls** | Pilots actually waiting for complete replacements after destruction, with their missing items and production/delivery blockers. Survivor rearm, first issues and inactive demand history have separate lists. | `replacementNeedsProjection`, joining one capture of actors, issued custody, local balances and all demands before applying list limits, attributed to the pilot's employer. Catalogue recognition remains a separate diagnostic. |



The Losses view that sat beside these is Conflict's loss list now: what died, whose it was, where,
to what, and — narrowed to one corporation — what replacing it costs, joined to the demand it raised
on `encounterID` + `actorID`. It still reads `livingUniverseRuntime.inspect.listShipLosses`, the
500-entry ring the runtime writes at the two places a hull dies.
| **Compare** | The ten-column table across every corporation. Kept as the comparison, opened on demand; clicking a row picks it, exactly as the rail does. | The same summary rows. |

**Every row that names an item draws the item.** `GET /icon/<typeID>` already served the client's own
64 px art to the fitting ring, and every row on this tab already carried a type ID, so the icons cost
one call to the existing `thumb()` helper. The same fallback applies: with no client shared cache the
span is not emitted at all, so the tables are the list of names they were before there was any art —
no empty squares, and no column that shifts a number. Mineral, ore, ice, hull, module, charge and
drone are seven silhouettes you sort by eye; the exact category column is still there beside them.

**Switching view costs nothing.** `/industry?corporationID=<id>` returns the detail the views draw in
one answer (since b29 without the per-station rows and without the `custody`, `receipts` and
`stockBalances` sections, which come one page at a time with `&detail=`), so the views are ways of
drawing data already in hand. Only picking a corporation
fetches.

Paid T1 source-copy jobs show their frozen station installation quote and the amount paid
under the blueprint name in Factory -> Jobs, including completed history. An unpaid copy
shows its quote and money or checkpoint wait, with no countdown until payment is fenced.
Money waits state total wallet cash, spendable cash and the protected emergency amount.
Older jobs without a saved quote or payment receipt show no invented fee.

**Ore is attributed by the station it landed at**, because that is the only corporation link a
deposit carries. Who mined it is a *flight*, and a flight is one to a dozen hulls, so the crew is
joined on from the living universe and reported as a crew rather than as a pilot. A flight the
population has already reconciled away reads as "flight is gone" — normal after a resize, and
better than printing an ID.

**Two halves, like the Server workspace, and the same projection behind both.**
`/api/industry` asks the bridge first; when the server is not answering,
`tools/lu-monitor/industryOffline.js` reads the `livingEconomy*V2` row groups out of the game store
and fills the arguments of the *same* function the live server runs —
`livingEconomyInspector.getIndustryProjection`. There is no offline projection to drift from the
live one; there is one projection and two ways of filling it. So a stopped server ages the workspace
rather than costing it, and `source` on the payload says which half answered — on its source line
and on the head's pill.

Current pilot replacement needs require the live actor/custody join. An offline
snapshot exposes `sources.replacementNeeds.state: "unavailable"` and null current
counts, while retaining demand history. A fulfilled package is staged; a stock
credit makes it ready for issue. Neither proves that a pilot has boarded.
Current need totals include every matching pilot before the display cap, and the
oldest active pilots appear first. Ammunition quantities stay item quantities.
New demands freeze their kind, hull, employer and lost issue generation; legacy
`rearm:` records retain that classification without rewriting saved history.

**Local stock is shared out oldest demand first** when the projection works out what each waiting
pilot is missing at its station: the oldest replacement demand takes the shelf first, ties go by
pilot ID, and pilots with no demand yet come last. The live issuer has no such priority. A grounded
pilot retries its draw when its flight's hold is checked, so whichever flight is checked first
takes the stock. Per-pilot "missing locally" figures can therefore name a different pilot than the
one who boards next. Station totals, and the count of pilots still short, are unaffected.
**"Pilots short … N a hull"** counts only lost-ship pilots whose hull is missing at that station.
A pilot whose hull is on the shelf but who is short a module or ammunition is short, but not short
a hull.

**Public market stock cannot be answered by a snapshot, and it is stated rather than drawn as a
zero.** That ledger belongs to the Rust market daemon and reaches the runtime over RPC into an
in-memory `Map`; nothing writes it to the game store. On a snapshot read every held, value and fill
figure is an em-dash and the bar says so — a zero an operator cannot tell from a real empty
warehouse is the failure this whole seam exists to stop. The *target* is still shown, because that
comes from the economy catalog rather than from the ledger. Everything else survives the trip
through the rows: who is building what, what is overdue, what ore landed where, what the
replacement pipeline still owes, and the workforce and blueprint rollups.

Mining drop-off rows (`factionMiningDropoffsByID`) are captured separately from
spendable balances; `capture.factionStockMiningDropoffRows` counts them. Ore held
at a non-base berth stays out of Stock. Gather retains the deposit's physical
berth and custody mode, and Requests lists the real freight job carrying ore to
its factory. A corrupt drop-off row marks the faction-stock source partial and
is reported under `unreadableRows.factionStock`.
The Stock view also shows [mineral reserves](MINERAL-RESERVES.md): per-faction
strategic, working and in-use bars, with base placement, planned deliveries,
ore grade yields and online income/use rates. Capture age and bootstrap confidence
are explicit; missing rates and non-positive growth have no fabricated ETA.
Offline snapshots use the persisted capture.

Stock targets use the authorized industry planning profiles, including empire
overlays and pirate headquarters. Materials and ore use the full shared reserve
target; finished products use ordinary demand. A targeted but unheld type remains
visible with zero held units and its station targets, so an empty reserve reports
zero coverage. A visiting worker or a balance at another berth adds no reserve.
For a delivered `pirate-ore-held-for-haul` deposit, Gather uses the frozen
settlement's custodian for attribution, including at a foreign or uncatalogued
berth. That reporting link grants no stock or operating rights at the berth.

Live and offline pirate permission rows describe the same rules: retain ore needed by
factories at authorized bases, hold and haul ore landed at a non-base berth using real
carriers, and sell the remainder after retention. The permission projection does not
promise that every missing mineral has an available source.

The offline half needs the converted static game data on disk, because grouping by corporation
means walking every station in the world. Without it the reader says so rather than reporting a
cluster with no corporations in it.

Two things it still has to admit on the page: a **warming stock cache** reports zero for stock
it has not read yet, and the **replacement audit** is a minute old at worst. Both are on the strip's
footnote line, along with the age of the read itself.

**Two guards, for the same reason the Server workspace has one.** Measured on a generated world — 1,684
stations across 168 corporations — the summary projection is about 44 ms, on the thread that owns
the 100 ms tick. So `getReplacementCoverageByCorporation` caches its audit for a minute and
invalidates on a population change, and the bridge caches the projection on the same five-second
window as the status walk, **keyed by the corporation asked for**: switching corporations must not
hand back the previous one's tables under the newly highlighted row. The window is five seconds
plus 1.5 s of slack, because a browser polling every five seconds lands just after a window of
exactly five and would otherwise rebuild on every poll. Before it reuses an entry the bridge reads
the economy's revision counters on every request, and the three universe revisions (replacement
coverage, losses, territory) at most once a second: each hashes every actor or flight, and their
inputs are written in place at too many sites to hang a counter on.

**The detail is a second request, not part of the poll.** `/industry` alone is the summary rows;
`/industry?corporationID=<id>` adds that one corporation's stock, jobs and deposits. Every station's
stock for every owner is thousands of rows, and this polls every five seconds. The workspace lands on
the first summary row — which the server sorts by product value, so it is the cluster's biggest producer
— rather than on an empty detail column; after that the selection only moves when you move it.

### Requests: what is wanted, and who has been sent

The chain strip says what a faction holds and builds. **Requests says what it is still waiting for,
and who is carrying each item.** One row per open request, six kinds, listed in this order:

| Kind | What it is | Where the row comes from | What carries it |
| --- | --- | --- | --- |
| **Replacement** | A hull or fitting a lost pilot needs. | Pending `replacementDemands`, one row per unfilled line, with the audit's `supplyStatus` and blocker. | An active build of that product in the faction (its Manufacturer is named), or a freight job to that station with that item. |
| **Station inputs** | A material a Manufacturer station is short of. | The `inputRequirements` of those demands and of campaign demands, plus ordinary stock production's own rows (`livingStockProductionInputs`). Only lines with something missing are open. | Freight jobs heading to that station with that item; for a blocked mineral, the mining demand raised for it. |
| **Campaign supply** | Supply a campaign asked for. | Pending `campaignDemands`, attributed by the station owner. | As for replacement. |
| **Mining** | Ore, ice or moon material somebody was asked to mine. | Open `miningDemands`, joined to the mission that claimed each one. | The mission's flight and its pilots. |
| **Freight** | A haul in the air. | Active `jobs` (reserving, in transit, delivery pending). | The job's flight and its pilots. |
| **Buy orders** | A standing market buy order. | Open `procurement.orders`. | **Nothing, by design**: any seller fills it. The row says so and shows how much has been filled. |

A row shows the kind, item, quantity (**requested, delivered, remaining**), the source and destination
station and system, the requesting corporation, the status or blocker in words, the age, and the
assignment. An assignment is always a record that exists -- a job ID, a mission ID, a Manufacturer's
name -- never an inference. A row with no carrier says **unassigned** and the reason the data gives
(`PRODUCTION_INPUT_STOCK_EXHAUSTED`, `AWAITING_MISSION_CLAIM`, a mission that
holds a demand but has no miner on it, and so on). A mission with no flight on it is listed but does not
count as carrying the request.

**Assignments are joined by index, once.** The projection builds three maps when it builds its index --
active freight by destination station and item, running builds by faction and product, open mining
demands by station and mineral -- and every row is answered with map reads. Selecting a faction reads only
that faction's rows and does no source work. Only the two joins the economy has no business reaching happen
afterwards, over the rows that were kept: the mission store's record for each claimed mining demand is read
by ID when the index is built, and the living universe's crew for each named flight is read after the
selection (a hundred and fifty distinct flights at most, and the row says when the limit was hit).
`work.counts.request*` on the payload are the deterministic counts the tests pin.

**The list is capped per kind, and says so.** Each kind returns at most 50 rows (`requestLimit`, never above
200), blocked and unassigned rows first and then oldest first. The tile for a kind reads "N more not
listed" for whatever the cap cut, and the block's `kinds[kind]` counts (`total`, `unassigned`, `blocked`)
are of the whole faction, not of the page. The faction summary rows carry `requests.{open, unassigned,
blocked}` from the same index.

**Offline it says what it cannot know.** The stopped-server read gets replacement, campaign, mining
(from the meta row), freight and buy-order requests from the persisted rows, and the mission and crew for
each by primary key. Ordinary stock production's input rows are recomputed in memory every pulse and never
written, so that half is reported as unavailable, not as none. Corporations outside the nine factions
(an NPC corporation that raises market buy orders, say) belong to no faction tab; the block counts them.

Requests also shows autonomous pirate factory-supply and proactive reserve trips,
with their fleets, ore, destination site and current phase. These trips have no
generic mining-demand ID and do not increase open-request counts. The latest
attempt batch for each purpose lists missing crew or escort, no admitted site,
no legal path and occupied sites. Old saved cap refusals are labelled as older
captures. A successful domestic fallback does
not erase a supply blocker.

The existing fifteen-second pirate dispatch builds this diagnostic capture while
it visits flights and tests candidates. It retains two attempt batches and at
most 50 active trips per pirate faction, with the full count and capture time.
Monitor reads only this bounded capture; it neither reruns a planner nor walks the
population. Supply selection retains its minute cadence and 16-origin budget.
The capture is persisted in the Universe meta row, so a stopped-server read can
show its age. An older snapshot says the capture is unavailable. Crew/name joins
share the existing bounded request joins. The same capture shows each faction's
active trip counts without a trip cap, convoy gate count, planned mining time and meeting berth.
Its backup-deposit table lists finite remaining m3 and the time to renewal;
time the server was off counts. Reading the capture performs no site survey
or mining-state lookup.

### Help calls in Conflict

**Conflict → Help calls** lists calls against player characters. **All calls**
also includes NPC attackers for testing. One call covers the attackers of one
area, so it can name several. Each call names its first caller, the attackers,
faction and the first attacker's attack system, followed by its answering wings: current
system, destination, jumps left, rough ETA and recorded state. Ended calls keep
their reason, and failed wings remain visible with why they failed. A flight
that can no longer be read shows **unknown**.

The panel uses `/api/calls`, backed by read-only `GET /calls[?all=1]` on the
in-game bridge. It reads on opening and manual refresh, then no faster than
every ten seconds while this view is open, using the workspace's existing poll.
An older bridge without this route says **not available in this build**.

`livingUniverseInspector.listHelpCalls` copies the manager's bounded calls and
wing records; the runtime only wires that getter to its manager. The bridge
looks up the referenced flights once per request. Jumps come from the stored
journey and current system, and ETA prefers the call wing's `etaAtMs`, falling
back to the journey's `dueAtMs`. It plans no route and adds no tick work.

The manager's shallow retained-call list is enumerated once; only 24 matching
calls are copied and joined, live calls first, with omitted calls counted. A
call may carry 12 current wings plus 12 failed-history wings: at most 576 wing
rows across the selected calls, plus caller and NPC-attacker references. Flight
lookups are shared within the request. The enumeration of retained calls itself
remains proportional to that list; the cap bounds detailed work and output.

The bridge uses the existing named `modApi.livingUniverseInspector` read seam
for faction metadata and the combined sighting snapshot. Its default ETA clock
comes from the owning call getter's `serverTime`; importing the public bridge
loads no engine module and starts no work.

**Sighted** lists the faction radio's recent player sightings. **Hunts after
sightings** shows actual current, non-returning pirate hunts, even after an
older sighting expires. Each member keeps its own target; an extra scout may
chase a different player from the leader and combat wings. A sighting without
a hunt produces no responding wing.

The sighting's response label also checks the actual bounded member targets,
matching faction, player and system, so a secondary scout's target is shown as
being hunted even when the older primary-only `huntStarted` field is false.
That compatibility field stays unchanged; the bridge adds `responseActive` for
the display. An unmatched row says **no hunt in this read**, alongside any
omission counts.

The additive `hunterReportRelay.readFactionHelpActivity` combines both reads in
the provider's existing single GET-time population pass. Its older six-field
`readFactionSightings` API keeps its meaning. The combined output is capped at
32 hunts with 11 unique members each (leader first, then recorded support order),
with counts of omitted hunts or members shown explicitly. The panel joins only
those returned IDs; it never asks Territory or lists all flights for this view.

### Where it has been worth going is Conflict's hunts and hottest systems

The question every other view of the population answers is *where is that ship now*, and that
answer is true for about five seconds. A pilot who reads it flies at a marker, arrives, and finds
an empty grid — the contact moved while the route was being flown, which is not a bug in anything
and is exactly what the whole hunting layer is designed to do. **Conflict's hunts and hottest
systems (the Territory tab, until the workspaces) answer a different question: where has it been
worth being.**

It is built from activity that is already written down and already timestamped — the loss log, the
sightings a hunter relayed onto its flight row, the threat reports a hauler is carrying — never
from where anything is standing. Each event ages on a **half-life of one hour** rather than falling
off a cutoff, because a cutoff makes a system that was dangerous 61 minutes ago indistinguishable
from one that has never seen a fight, and "which of these two is warmer" is the operator's actual
question. A kill counts for three, a sighting or a threat report for two, a declared hunt for one:
the outcome outweighs the observation, which outweighs somebody's intention. The weights and the
half-life are published on the payload, and the hottest-systems card prints them, so the page states
what its own ranking means instead of inventing a story for it.

**The exact positions still exist, on the fleet layer and the pips.** Both carry the caveat in the
Atlas's key: they are an operator diagnostic rather than intelligence, and a fleet drawn there has
usually left by the time you arrive. Keeping that apart from what these cards are for is a requirement
rather than a preference — see the rule below.

The hunts card is every hunt, live and finished: its state opens the coordinator's own note ledger
in the inspector, and the row folds its steps open in place. Each step is the runtime's word for what it did —
`outmatched-disengage`, `loss-budget-exhausted`, `support-declined-or-home-defense` — so an abandoned
hunt explains itself instead of simply stopping. A finished hunt keeps its trace at
`lastPirateHunt`, which is what makes it explicable after the fact. The map view the Territory tab
used to open on is the Atlas's claim layers, below.

Five table views used to sit beside these — *Hunting grounds*, *Protection*, *Factions*,
*Territories* and *Live positions* — and every one of them printed in numbers what the map draws in
place. They are gone, and what each was read for survives where the geography already is: the
activity weights and the recorded counts in the Atlas's hover and the inspector's system view, the
base placements and a disagreeing headquarters in the corporation's Territory tab in the inspector,
and the exact-positions caveat in the Atlas's key. The projections behind them are untouched, and
`/api/territory` still carries `areas`, `protection`, `factions`, `territories` and `diagnostics`
for anything else reading it.

#### The claim layers draw the shape a table can only count

A territories table prints `operatingSystemIDs` as its `.length`, because a list of ninety
system IDs is not a table cell. The number says a corporation may work ninety systems. It cannot say
that five of them are on the far side of a low-security pipe in another region — and that is the
fact a fleet commander opened the tab for. **The map is the first reader of the list itself.**

They are hooks on the Atlas's one `createMapView` — a palette, two paint passes, a tooltip body, a
cluster-tier pass and a line to add to a region tile's tooltip, plus an overlay hit test, so a fleet
or base badge takes a click before the star it is drawn beside. Each pass is its own layer:
**Territory claims**, **Pirate hunting grounds** and **Bases & HQs** are switches, where the claim
used to be drawn only under the territory fill. Nine rules hold it honest:

- **The stage takes the window.** No totals row sits above it: every figure the old one carried is
  on the stage, in the key or in the bar's status line, which keeps the fleet count that nothing
  else printed.
- **A faction is drawn in its own colour, not in the next hue off a ramp.** `FACTION_COLOURS` keys
  the nine the game itself dresses: Caldari blue, Minmatar brown, Amarr gold, Gallente dark green,
  Guristas orange, Angel grey, Blood Raider red, Sansha green-tinted grey, Serpentis dark gold. A
  corporation is its faction's colour stepped by its position in that faction — the first member
  gets it untouched, so a single-corporation selection still reads as that empire — and a faction
  the table has never heard of falls back to the old eight-hue ramp. Both golds are pulled well off
  `--accent`, because amber is "your pilot" on this canvas.
- **Corporation selections show their bases' operating areas.** A faction selection instead
  shows one combined boundary from its claimed systems, with no corporation outlines.
  **All factions** draws every empire at once, one boundary each in the faction's own colour, with
  the key naming the colours — the colours are the only thing telling the borders apart there. The
  fleet overlay is drawn on it, every empire's at once and each badge in its faction's colour rather
  than its corporation's shade, off a single `api/fleets?all=1` walk. The undocked-ship pips are
  not: they cost one walk of the population per corporation, and this selection is every placed
  corporation in the world.
- **System names are a three-way choice, not a toggle.** *Bases only* is the default and names
  every base at every zoom, because a headquarters you have to zoom in to find is one the map failed
  to show you. *Every system* adds the rest. *None* turns off the base names too, for reading the
  shape of a border with nothing written over it.
- **The outline is a rendering of a set of systems, not a border.** Stars inside stay at full
  brightness so the set stays countable; stars outside dim rather than disappear, because a claim
  only has a shape against them. There is no polygon anywhere in the runtime, so `app/blob.js`
  makes one: a scalar field of Gaussian kernels over the members, cut at a level, walked out by
  marching squares. Adjacent members merge into one region and a member on its own stays a bubble,
  which is the tuning — and it is a statement about this SDE, whose stars sit about 56 grid units
  apart. Computed once per selection in grid coordinates, so pan and zoom are free.
- **A faction's territory is one country, and the ground it does not claim is shaded lighter.**
  A claim drawn at the claim's own kernel comes out an ant nest: worms one star wide, a fjord
  wherever the border runs between two arms of stars, a speckle hole wherever three stars fail to
  close a triangle, and a bubble wherever the empire reaches through a pipe. Four things fix it, and
  none of them adds a system to the claim. **The border is drawn with a much wider kernel** —
  `TERRITORY_SIGMA`, three and a half times `BLOB_SIGMA` — which closes gaps of several jumps and
  stands the edge a couple of jumps off the outermost star: a coastline rather than a tide line.
  Half again was the first attempt and it still drew corridors one constellation wide.
  **A hole left inside the border is filled** (`fillHoles`), because ground an empire surrounds is
  ground it is on. **And where two empires would both reach the same ground it goes to whichever
  field is stronger there** (`blobPartition`), so no country is drawn over another and a shared edge
  is one line rather than two crossing ones — each empire is contoured on
  `min(mine, mine - strongest rival + level)` over a lattice all of them share, sampled at
  `TERRITORY_CELL` because a kernel this wide does not need a fine step. An empire the partition
  leaves with nothing — a two-star pirate corridor inside an empire's operating area, where both
  claim the same star — is drawn unpartitioned instead rather than dropped off a view that has just
  said it draws nine borders.
  **And the gate routes between parts that do not touch** are added to the field — Prim's algorithm
  over the lobes with the gate graph as the metric (`mapGatePath` in `app/map.js`), grouped by the
  distance the *border* merges at so no corridor is drawn where the wider kernel had already joined
  the pair, and sampled along its length because two systems one gate apart can be a long way apart
  on this schematic layout. Honesty is colour rather than omission: the territory is filled at a low
  alpha and the claimed half filled again on top at the claim's own kernel, so claimed ground is
  visibly darker, the stars in between stay at outside-the-claim brightness, and the key says what the
  lighter shade means. **The claim keeps every hole the border loses**, which is what
  makes a pocket an empire surrounds but does not hold come out in the lighter shade rather than
  black or held. The claim is not widened either, and that was tried: even at half again, four
  claimed neighbours a gate away clear the cut over an unclaimed star between them, and two detached
  pieces of an empire merge — both paint ground nobody claims in the colour that means claimed. The
  country look is the border's job; the claim's is to stay true. Most of it is low-security space, which is exactly what an
  empire's claim leaves out. A pair of lobes with no gate route at all is the one case joined by a
  narrow `BLOB_LINK_SIGMA` neck: there are no systems under it to name, and a full-width band across
  space the topology never offered would be the lie the shading cannot fix. **None of this is a
  corridor**, which in this server is the runtime's own thing: `lowsecCorridorPolicy.json`
  membership, read by `oreAnomalySecurityAuthority.js` as `SECURITY_TIER.LOWSEC_CORRIDOR`. The two
  used to share a name, and the panel draws them on separate layers: a claim is the neck-joined
  country above, and a corridor is the **Ore &amp; moon goo** overlay below.
- **A pirate holds its nullsec home; the lowsec it flies is a hunting ground.** Every other
  corporation in the audit works the space it holds, so a base's operating area is its claim. A
  pirate's is not: it holds a pocket of nullsec and deploys into somebody else's lowsec, up to the
  staging budget away. Read as a claim, that made the pirate factions the largest territorial powers
  in the cluster out of ground they only pass through. `livingCorporateTerritories` now reports the
  two apart on `pirateTerritory` — `claimedSystemIDs` is the corridor's own nullsec home region and
  `huntingSystemIDs` is everything its bases may fly that the claim does not cover — and the map
  draws the first as territory and the second as a dashed contour in `TERR_HUNT`, a colour no faction
  owns. Hunting grounds are drawn only while that faction or one of its corporations is selected:
  on the all-factions view a second shape per pirate over nine borders is the clutter that view
  exists to avoid. A server too old to send `pirateTerritory` is drawn the way it always was.
- **Ore &amp; moon goo shows eligible belt geology across known space.** Highsec
  carries R4/R8 potential moon deposits, both lowsec bands R64, and nullsec
  R16/R32. Green, grey and purple halos identify those bands; gold identifies
  enriched lowsec's advanced ordinary families. The tooltip gives the 30% belt
  chance, two-rock combined volume cap and 24 real hours after whole-deposit
  depletion. [Moon ore belts](MOON-ORE-BELTS.md) owns the complete policy.
  This is a band answer; current deposits, their depletion and faction deliveries
  require a real survey. The browser uses the shared server policy through
  `resourceContext.js`, without loading scenes or reading mining state. The
  `/api/territory/resources` response is static, independent of the live population
  poll, and fetched once per page. Excluded special systems receive no halo.
- **An outpost is an icon of its job, a headquarters is its faction's crest.** Each base is an
  octagonal badge edged in its type's colour carrying a picture of what it is for: ORE's rounded
  plate-and-core for mining, a gear for industry, a shield for defence, a double chevron for escort,
  an open eye for patrol, a dot for anything else. A headquarters gets a filled badge in a ring
  carrying its **faction's own crest** — the Amarr crown, the Caldari ring, the Gallente crested
  shield, the Minmatar broken ring, and the five pirate marks — because on this stage you always
  know whose seat it is, and the crest says whose and where at once. They are schematic rather than
  traced: four primitives in a 16 px box cannot carry CCP's artwork, and a faithful outline at that
  size fills in. The flag stays as the fallback for a faction the table has not heard of. Colour
  alone put the
  whole vocabulary on hue, which dies over a security ramp and dies outright for a colourblind
  operator. The legend and the inspector's base rows replay the **same instruction table** the canvas traces, as
  inline SVG, so an icon in the key cannot drift from the icon on the map — the table lives in
  `GLYPH_ICONS` and has four primitives, because each one has to exist twice. Click a type in the
  legend to hide or show its markers and base labels. Headquarters provide all functions to their
  faction's members. Toggles survive polling and selection changes for the current page session.
  **The key folds.** It is pinned inside the stage and it grows with what is being shown — bases,
  factions, claim, pips, six fleet jobs and their motion — until it is covering the corner of the
  cluster it is explaining. A vocabulary is read once and then in the way, so its title bar is a
  handle: click *Key* to fold it to that one line and again to bring it back. It opens unfolded on
  first run, because a vocabulary nobody knows is there is a vocabulary nobody reads, and after
  that it opens the way it was left. The fleet vocabulary is not in it: the fleet-type switches
  under the Fleets layer wear each kind's glyph, so the filter is the fleet key.
- **Three marker styles, and the drawn one is the default.** The glyphs above are drawn on purpose
  and they stay the default: on a stage of a thousand markers, legible beats recognisable. But the
  client's own art is already on this machine for the fitting ring, and a player who has flown a
  Retriever knows the Retriever's icon faster than they learn that a rounded plate with a core in it
  means mining. So the layer panel carries a **Marker** picker with three settings. *Drawn glyphs* is the
  vocabulary above. *Ship art* gives every fleet the 64 px icon of its **own lead hull** — the first
  entry out of `hullGroups`, which is catalogue order, so the Orca a mining division is built around
  wins over the exhumers it is boosting. *EVE UI icons* gives fleets and outposts the client's own
  window icons instead: the mining ledger for a mining outpost, the ore hold for the wing it sent,
  CONCORD for a defence response, the criminal flag for a pirate deployment. The picker is only
  offered when there is client art to switch to, because a control whose every choice draws the same
  glyphs is a control that lies about what it does.
  **A ship icon is not an icon.** It is a 64 px render on its own opaque square, so inset in a badge
  the way a glyph is inset it draws a visible box inside the marker. Filled to the rim and clipped to
  the disc instead, the render's background *is* the badge and the marker reads as a porthole onto
  the hull — which is why ship art also draws a noticeably larger badge, and why everything else on
  the marker (the state rings, the heading arrow, the count in the corner, the hit target) is
  expressed off that radius rather than pinned, so the whole thing grows together. Window icons are
  line art on transparency and take the inset the glyphs take.
  **The art is asked for and may not arrive.** A 2D context needs a decoded bitmap and a frame paint
  is synchronous, so `artBitmap` answers with the bitmap or with null, the painter draws its glyph
  fallback on null, and each decode schedules the frame that draws itself. A miss is cached exactly
  as hard as a hit — a type with no icon is a 404, and one retried per marker per repaint would be a
  request storm. An `icons.json` built before the map asked for window icons simply draws glyphs,
  which is the same answer a panel with no client cache at all gets.
- **Hovering a star names what is in it.** The bases standing there and whose they are, the fleets
  in it behind the badge the canvas drew each as, the recorded activity, and how many hulls are out
  of a station. It used to open with how many corporations may work the system, which is the
  operating-area footprint read back as a number — and the footprint is already the shape under the
  pointer, drawn and tinted by depth. Either list runs to four rows and then says how many more
  there are, because a tooltip is read in the second the pointer rests.
- **Dashed means outside the empire, not merely outside the corporation.** Inside an empire most
  stations belong to a sister NPC corporation, so a marker that dashed every base standing in
  somebody else's station dashed nearly every base on the stage — and marked nothing. The bridge
  resolves the host corporation's own faction and sends `hostedOutsideFaction`; only that is dashed,
  only that is warned about on the corporation's base rows in the inspector, which read *owned*, *faction station* or
  *hosted* accordingly, naming the host either way. A host whose faction cannot be read counts as
  outside, which is the cautious way round.
- **Nothing disappears at a zoom boundary; it only gets coarser.** The stage carries the Atlas's
  three tiers, and the marks on it step down with them rather than staying 21 px wide over a jump
  that has shrunk to twenty. A base is an octagon with an icon at system level, a **dot** in the same
  colour the badge was edged in at region level, and a **crest on the region's tile** at cluster
  level, with the count on the tile's tooltip. A fleet is a badge with a hull count, then a **chevron** pointed the
  way it is flying, then a **count on the tile** it is standing in. Its route is the real gate path,
  then the same path faintly, then an **arrow between two tiles weighted by how many fleets cross
  that boundary** — so a war starting looks like the arrows thickening on one side of the map. Each
  handover is the same cross-fade the tiles and the stars use, on the shared `MAP_BANDS.marks` band
  rather than a threshold of this tab's own: an overlay fading on a curve of its own detaches from
  the stars it is pinned to halfway through a zoom. What it deliberately does not do is average
  fleets into a heat field. Three hundred chevrons over five thousand stars is readable, and the one
  thing an operator is chasing is *that* fleet — the one about to arrive somewhere it should not.
- **Every marker a star wears stands on one shared ring.** An outpost takes a slot exactly as a
  fleet does, which is the only arrangement in which the two cannot be drawn over each other, and
  the ring never closes over the star itself. Its radius grows with the number of slots, so the
  markers on it never touch however many a system holds. Zoomed in, every marker has a slot of its
  own; zoomed out, the slots are one per **kind** — one per outpost type, one for the mining fleets,
  one for the patrols — and the fleets within a kind stack, each offset by a sliver so the badge
  under keeps the corner its ship count is in. It steps between the two rings on the jump in front
  of it: a ring wide enough to give eight fleets a slot each is wider than the 56-grid-unit jump the
  star is standing on at anything below the system tier, and a claim drawn that way reads as one
  smear of discs rather than as markers on stars. Stacking *everything* into one pile was worse than
  the fan it replaced — eight badges in a line say nothing about what is in them, where three stacks
  of two or three still say mining, freight, escort at a glance. At the top of the zoom, where a
  dozen stars have the whole stage to themselves, every marker is drawn 40% larger: one multiplier on
  the two radii, so the state rings, the heading arrow and the hit target grow with the badge.

- **Supply routes are drawn as real gate paths.** `position2D` is schematic: two stars that look
  adjacent can be four jumps apart through a third region, and a straight line would claim a freight
  connection that does not exist.
- **The population is drawn as fleets, not as hulls.** Since freight, mining, patrols and pirate
  deployments all move in flights, the default overlay is one round badge per flight — round where a
  base is an octagon, so a fleet parked at home does not read as a second base. The job is the icon
  (the ORE mark, crate, eye, chevrons, shield, crossed blades, tent — one table, so a mining fleet and
  a mining outpost cannot drift apart), the owner is the colour, and motion is an
  arrow on the rim pointing at the **next system on the gate route**, never at the destination,
  because the layout can put the destination across a jump that does not exist. A dashed ring is at
  work or camped, an amber dashed ring is *threatened* — a fight is scheduled against it, its
  attackers are flying in on the route drawn for them, and the tooltip counts down to their
  estimated arrival — and a red ring is
  engaged, a fight under way; the rim itself is solid whether the hulls are on a grid
  or not, because most of the population is virtual most of the time and a distinction drawn on
  nearly every badge is not one — the inspector and the tooltip still print it in a word. One
  number sits in the corner: how many ships are in the fleet, or, with the badges' **Corner** set to *Tier*,
  which of four rungs the fleet flies on, `I` to `IV`. The rung is the fleet's own band as the
  runtime dealt it — for a mining wing, Ventures, barges, exhumers, exhumers under an Orca; for
  freight, Badgers through to a Charon trunk wing — and it is deliberately *not* read off the crew.
  The badge used to show the best pilot aboard, which drew a Venture wing carrying one veteran as a
  top-rung fleet. Each family declares the rung of every band it flies in its own descriptor under
  `flightFamilies/families/`, and the runtime writes the answer onto the flight as `rung` when it
  mints it; a fleet minted before that field existed draws no mark rather than a wrong one. It is
  a relabelling of markers already on the stage and costs no request. **Routes**
  draws the remaining gate path dashed with a ring on the destination, and **Flow** swaps the
  individual routes for one thin line per gate, wider with volume, with one arrow for the way most
  fleets went and the count on its hover. The part already flown is drawn only for the hovered
  fleet and the fleet open in the inspector, at every zoom.
  **Hovering a badge lights that one fleet's gate path**, whether or not Routes is on. Routes off
  and Flow on are both deliberate reductions — of clutter, and of individual paths into one weight
  per gate — and a hover is neither: it is a question about one fleet, asked and withdrawn in the
  time the pointer rests, so it costs one line that leaves when the pointer does. The hit test and
  the repaint it schedules were already there for the tooltip, so the emphasis is the pinned
  fleet's, off a pointer movement rather than a click and a click back.
  Clicking a badge opens the fleet in the inspector: its members, its route jump by jump, and the
  fleets it is escorting, escorted by or in contact with.

  **The hover answers the four questions the pinned card was being opened for.** It carries the
  same **state badge** the inspector prints — *at work*, *returning*, *engaged* — because the
  sentence under the name says the same thing at length, and a sentence is read where a badge is
  seen. It carries **what is in the hold**, as the hull chips' own icon-count-name chips: a mining
  wing's ore and a convoy's freight manifest, and nothing at all for the fleets that carry nothing,
  since *loaded* is not cargo. **A wing at work has no hold yet, and the line says so rather than
  reading as empty.** Ore does not accumulate as you watch it: the runtime resolves a whole duty as
  one transaction when the dwell expires, credits the hold in a single step and turns the wing for
  home — so *at work* is precisely the phase with nothing in the ledger to draw, and it is also the
  phase you are most likely watching. The chips are replaced there by the duty that will become
  them: the ore it is cutting **by name and icon**, the belt it is cutting at, and **when the hold
  lands**, off the duty's own transition time. A running total would have to be invented, because
  there is none to read.

  The ore names come from the belt, not the hold — `listFlightDutyOre` on the runtime's `machines`
  reads what is left in the rocks of the belt *this trip* chose, which is the same set
  `completeVirtualMiningDuty` will draw the yield from. Two things about it are load-bearing. It
  passes `seedBaselines: false`, because **an observer must never be the thing that seeds a
  system's asteroids** — a belt nobody has visited answers empty here and the hover falls back to
  the resource family, rather than the panel quietly creating world state by being looked at. And
  the quantities are deliberately *not* printed: what a belt has left is not what a wing holds, and
  a number beside the name in a row that otherwise reads as a manifest would say it was aboard.
  `/fleets` reads each belt **once per pass**, not once per wing, since a corporation's wings
  cluster onto a handful of belts and every read goes to the game store.
  For a convoy it carries **what the shipment is worth** — the freight
  job's own estimate, the number the runtime already sizes the escort from, rather than a price the
  panel would have to invent from the goods catalogue; a mining wing gets no such line, because ore
  in a hold has not been priced by anybody yet. And it carries the **route strip**, one cell per
  jump in that system's security colour, filled behind the fleet and outlined under it. The strip
  rather than the inspector's named jump list: a hover has to be a fixed height whatever the
  route's length, and a thirty-jump convoy would otherwise cover the stage it is describing.
  The manifest is the one new thing on the wire. `/fleets` shipped a `carryingCargo` boolean and
  nothing else, so `cargo: { items, valueISK }` now comes off `getFlightCargo` and
  `getFlightFreightRisk` — asked **of the flight**, not of each hull, because `getActorCargo`
  splits one manifest across the freighters holding it and summing that back up per flight would
  report a three-freighter convoy as carrying three times its job. A tree with the living economy
  off answers with an empty manifest, which costs the cargo line and not the fleet.

  **A fleet names its hulls in pictures, in all three places it names them at all.** Every other
  list on this panel that names a ship draws the client's own art beside it, and the fleet cards
  were a column of words — `/fleets` resolved each actor's `shipTypeID` to get the hull's name and
  then discarded the ID, so the one field the icon needed was thrown away one line before it was
  wanted. Sending it is the whole server change. The hover folds the roster to **one chip per hull
  type** — icon, count, name — because a fleet comes off one catalogue entry, so four of a hull is
  the normal case and *Venture, Venture, Venture, Venture* was what a tooltip had to print to say
  so; the order is the catalogue's, so the support hull a mining company is built around stays at
  the head of its own list rather than sorted in under the barges it is boosting, and past four
  types the rest are counted. The inspector's member list stays **one row per hull** with the icon
  beside the name: two Retrievers in one crew can be flying different jobs, and a count would
  hide which. Both go through
  `thumb()` and the existing `/icon/<typeID>` route, so with no client shared cache built the art is
  simply not emitted and every card is the list of names it was — no empty squares, and nothing
  shifts. The fleet's teleport is the inspector's one teleport, with the system the fleet is
  **in**, never the one it is heading for. Those are different places, and the action bar says so:
  a fleet under way is usually a jump further on by the time you arrive, and a fleet whose hulls are
  still virtual is on no grid until arriving makes the server render it. The per-hull pips are off by default and, when on, draw
  only the hulls that are in no fleet, so a four-ship convoy is one badge and not one badge and four
  dots.

The Atlas's **Live population** fills show pilots, haulers, miners, shuttles, security pilots or
mining support in space. Counts cover the whole cluster and
include materialized and virtual pilots, excluding docked pilots. Security pilots include patrol,
defence and escort pilots whose hull role is police. A role fill costs one additional full population
aggregation per refresh while it is the fill, independent of the selected faction's ship pips.
The stage's key shows count bands and reports an unavailable read instead of claiming a measured zero.

#### The fleet teleport lands you at the belt, not at the gate

The fleet teleport — the Territory map's pinned-fleet card then, the inspector's action bar now —
until 2026-09-15 put you at the same stargate
every time. The system it sent was always live and always right; `/solar` then discarded everything
but the system and built its spawn from `stargates[0]`, which for a mining wing at a belt is most of
a light-minute from anywhere worth standing. It read exactly like a button that did not work.

Two fields fix it and both are new on `/api/fleets`. `duty` names the belt a wing is *working* —
`miningManifest.beltID`, which is the trip's belt rather than the route's, because a duty route is
station-belt-station inside one system and a wing changes belts without its system changing at all.
`flightID` goes with the jump so the server can pin that flight for materialization: arriving is
what makes a virtual wing into hulls, but on whichever tick it wins the two-a-tick batch, and an
empty belt is indistinguishable from a wrong one. The pin exempts it from that batch limit for two
minutes and from nothing else — never the physical budget, never the per-system cap, because a panel
button is not a reason to spend the tick's own budget.

The button says which it is doing: *Teleport me to its belt* with an anchor, *Teleport me to this
fleet* without one, and the note under it names the belt rather than the system. Being in the
fleet's system stops blocking the jump once there is a belt to aim at — it blocked correctly when
the system was all the button could mean. A belt the wing has since left costs the landing spot and
not the jump: `/solar` falls back to the system spawn for an anchor that is not there.

The command half is `/solar <system> [anchor=<itemID>]`, which takes any static scene entity, and
`buildSolarSystemAnchorSpawnState` in `space/transitions.js`. The reasoning, the four route kinds
that are deliberately never spread across belts, and the measurement showing the miners were never
mining too fast: [the mining changelog](changelog/mining.md#a-mining-fleet-you-could-not-go-and-watch-2026-09-15).

**The ship overlay is exact positions, and it says so in the key.**
That is not politeness. This tab's whole argument is that exact positions are an operator diagnostic
rather than intelligence, and an overlay of exact positions that dropped the caveat would quietly
reverse the thesis of the page it is drawn on. A **filled pip is a materialized hull and a hollow
one is a virtual position** — only the filled one is on a grid, and only the filled one can be found
or shot.

That split is the one server change the view needed. `reducePilotSelection` collapsed presence to a
`docked` boolean, so `inSpace` could not tell `in_space_materialized` from `in_space_virtual`; it
now counts them apart and `/api/pilots/systems` carries `materialized` per system and
`matchedMaterialized` over the whole set. A caller that wants the coarse answer adds the two
together — a caller that starts from the coarse answer can never get the fine one back.

The overlay reads `/api/pilots/systems`, never `/api/pilots`. That route is capped at a screenful,
and a map painted from a capped list lights up eighty of a corporation's four hundred ships and
looks complete doing it. `/api/pilots/systems` walks the whole matched set on the server and brings
back the systems — **one walk of the population per selected corporation**, which is why the picker
prints how many corporations a faction has, and why the overlay is only asked for while the view is
showing and the pips are on. Turning them off says the count is gone, in the bar and the key,
rather than leaving a stale number up.

**Routes are drawn per fleet, from the fleet walk, and never from the pilot list.** The first cut
of this view drew no destination lines at all, because the only route that carried destinations was
the capped `/api/pilots` page and a line for a fifth of the fleet would have been the exact trap the
rest of the view avoids. `/api/fleets` removes the cap rather than the lines: it is the same
population walk as `/api/pilots/systems`, grouped by `flightID` instead of by system, one row per
flight of the selected corporation with `routeSystemIDs` in travel order, `routeIndex` for where the
flight is on it, the `virtualTravel` leg it is crossing, its members by hull, and the flights it is
escorting, escorted by or fighting. Docked flights with no mission are berths, not fleets, and are
left out; a docked flight *with* a mission is *forming* and kept, because a mission that never leaves
is only visible as one if it is drawn. The rows carry the runtime's own `family`, `phase` and
activity word, and `app/territoryMap.js` owns the two small tables that turn those into a badge and a
state word — so a phase the panel has never heard of draws as a plain fleet under way rather than as
nothing. The runtime's word is *flight* and the tab's is *fleet*; `fleetSystem()` in that file
already meant per-hull counts, so the flight layer does not borrow the name.

**A sighting that has expired is shown and labelled, not dropped.** Reports live 60 seconds, so
after a restart every persisted one is expired by construction — and dropping them would empty this
list on precisely the read that most wants it. The row carries `observedAtMs` and says *expired*,
because the last place something was seen is still the best answer an operator has.

**The rule the read runs under, and it is the reason for the shape.** `listTerritorialActivity` in
`livingUniverseInspector.js` writes nothing — not a field, not a cache, not a prune of an expired
report — and hands out copies of every row. Every NPC decision in the hunt and protection layers
runs off evidence those layers gathered for themselves, and a panel read that mutated any of it
would be feeding the operator's omniscience back into NPC sensing through the side door.
`server/tests/livingTerritorialActivity.test.js` deep-compares the whole state before and after a
call, and separately proves that editing a returned row does not edit a live flight.

Three joins the runtime deliberately does not do, following the same division `listPilots` draws
for hull groups — the projection has no SDE dependency and the bridge does: system IDs become names
and security bands, corporation IDs become names, and a guard's own `missionJourney.dueAtMs` is
joined onto the operation it is covering, which needs a second flight lookup per escort. A guard
whose flight row has gone drops out of the list rather than being reported as an escort that will
never arrive — a population resize is not a refusal.

Live-only, and worth stating because most of what it reports *is* persisted. What the panel's own
SQLite reader cannot do is walk five thousand flight rows and age every event on them inside a
five-second poll, and a second implementation of the ageing would be the third copy of a read model
this tool has already been burned by twice. One projection, asked of the process holding the
population; a stopped server keeps the last report on screen rather than blanking it, which matters
more here than on any other tab because everything on this page is already historical.

## The seam it was built on

The design sketch that used to close this document became `server/src/_secondary/luMonitor/server.js`
— read the real file instead. The three facts it rests on still hold and generalize to any
external control surface:

1. **`executeChatCommand(session, rawMessage, chatHub, options)`** — one exported entry point for
   every slash command (`services/chat/chatCommands.js`). `AVAILABLE_SLASH_COMMANDS` holds 309
   entries including aliases.
2. **`findSessionByCharacterID`** is exported from `services/chat/sessionRegistry.js`. That turns
   a character into a live session to act as.
3. **Contracts live in SQLite table `industrialHirelingContracts`**, with `ownerCharacterID` on
   every record and owner-filtered list functions already written
   (`industrialHirelingState.js:169-262`).

One trap survives: `_secondary/express/gatewayServices/` is a **protobuf BFF for the EVE client
itself**, authenticated inside the client's own envelope — build external panels on a bridge
service, never on it. (The *web gateway* in that same directory is a different thing and does take
external HTTP — see [EXTERNAL-CONTROL.md](EXTERNAL-CONTROL.md) for when to use which.)

## Effort tiers

| Tier | Scope | Size | Reasoning |
| --- | --- | --- | --- |
| **0** | Read-only panel: crew status, contract timers, cargo, payroll burn | Small | **Built** — `dev/tools/lu-monitor/`, branch `feature/crew-panel`. Pure SQLite read, no server change. |
| **1a** | Panel **hires** crews | Small | **Built** — `_secondary/luMonitor/server.js`, ~460 lines, zero core edits. Came in at roughly twice the sketch, all of it auth, discovery and the greyed-out reasons. |
| **1b** | Panel issues the **existing** orders | Small | **Built** — `POST /order` on the bridge, order buttons per role on each card. The verb whitelist mirrors `ORDER_ALIASES`; every refusal is `/hireling`'s own wording, verbatim. |
| **2** | **Follow me** | Medium | Needs `ORDER.FOLLOW_OWNER` + owner-position tracking. `industrialHirelingNavigation.js` is only 423 lines, `isNavigationAtAssignedSystem` exists, and `SUPPORT_MINING` already binds to your system + ship ID — cross-system following is close. Tight on-grid formation is the hard part, and lands in `space/destiny/`. |
| **3** | **Combat crews / response fleet** | Large | `CREW_MEMBER_ROLE` is only `miner` / `mining_support` / `hauler`. Needs a combat role, combat doctrines, target selection, and combat-loss escrow rules. |

**Tier 3 is smaller than it reads**, because the combat AI already exists and runs:
`npcBehaviorLoop.js` (4,744 lines), `weaponDogma.js`, `npcEquipment.js`, and the mod's 9 pirate + 6
police fitting doctrines. The work is pointing existing NPC combat at a player-owned crew, not
writing combat. `threatDoctrine` already flows through `industrialHirelingRuntime.js:1304`.

**The secondary-service seam is validated.** That was the point of doing 0 and 1a first, and it
held: a write path into live sessions cost one new file and no core edits. 1b is built, and
*follow* landed on `feature/combat-crews` along with combat crews themselves — the tier 2 and 3
rows above describe the estimates, not the outcome.

## Reproducing the measurements

```bash
cd packaging/patches/files

wc -l server/src/services/industrialHirelings/*.js
sed -n '/function buildHelpText/,/^}/p' \
  server/src/services/industrialHirelings/industrialHirelingCommand.js
grep -n "mobilizationFeeISK\|refundableLossEscrowISK\|activePayrollISKPerHour" \
  server/src/services/industrialHirelings/industrialMiningCrewCatalog.js
grep -n "^const ORDER = " -A8 server/src/services/industrialHirelings/industrialHirelingContracts.js

# the three seams an external control panel needs
grep -n "^function executeChatCommand" server/src/services/chat/chatCommands.js
sed -n '/^module.exports/,$p' server/src/services/chat/sessionRegistry.js
grep -n "TABLE_NAME\|ownerCharacterID" server/src/services/industrialHirelings/industrialHirelingState.js
```

Line numbers cited above come from `patches/files/` (0.12.3.1 target bytes) and drift against the
ported tree. Constructs and defaults survive; re-grep before relying on a specific line.

## Multi-role mining wings

A temporary ice or gas expedition is the work contract for both the miners and their support pilot;
their permanent ore route does not turn that active task into a missing ore assignment. The
selected fit is still the actor's real issued doctrine. Supply audits distinguish complete ore
spares from `ice-kit`, `gas-kit`, `ore-kit` and a finite `tier-upgrade` package. No kit adds a hull.

Ice discovery reports `ICE_KIT_NOT_IN_STOCK` when a qualified hull lacks equipment and
`MINING_TIER_HULL_NOT_SUPPLIED` when an older hull has not yet received its barge upgrade.
An interrupted exchange keeps `MINING_REFIT_PENDING` visible; an ore departure also keeps its
specific saved refit blocker. Gas admission reports `GAS_KIT_NOT_IN_STOCK` for missing equipment.
Fleet cards show saved gas phase, site, requested/carried/delivered units, wreck losses,
delivery station and any task hold or blocker. Gas at work accumulates after actual cycles;
travel, saved task holds and crew recovery have their own states and hide the old
cloud's work anchor. Its card does not use the ordinary ore duty's one-step hold countdown. Fleet reads never
discover or debit sites. Current recipes have no gas input, so automatic gas mining is idle.
See [the fit and custody rules](SHIP-DOCTRINES.md#multi-role-miners).

## Skill training speed

The Sandbox's **Skill training** card shows the active global skill-training multiplier. Choose 1x, 2x,
5x, 10x, 25x, 50x or 100x, or enter a positive decimal custom value, then Apply.
Custom values clamp to 0.01–1000x. The response confirms the active value.

Recruited corporation members also keep their earned training when the speed changes,
including members whose roster has not been opened. Their training is saved through
the change before the new speed is published.

The server settles all active player queues, including offline characters, at
the old rate before saving the new multiplier. It keeps earned whole SP and carries
fractional credit in the new time anchor at FILETIME resolution, including across
booster expiry. At extreme custom rates, time-anchor rounding can discard less
than one SP per change; it never adds SP, and cumulative loss is bounded by the
number of changes. Normal preset sequences preserve whole SP; deadlines have a
one-second display tolerance. It recomputes skill/queue deadlines and replaces
completion jobs.
Paused queues stay paused. Online characters receive the existing queue and
scaled learning-attribute notifications, including characters without an active
queue. If the client display remains stale, **relog to refresh display**. A running
retail client has not been verified for this control.

The normal config manager saves the value to `config/gameplay.json`; UPDATE
installs keep that file. `EVEJS_SKILL_TRAINING_SPEED` takes precedence over the
saved value, which takes precedence over the schema default of 1x. While an
environment/profile override owns the value, the control is disabled and writes
are refused explicitly. Remove that override and restart before changing it in
the panel. Existing environment/config values outside the panel range are shown
as they are. The settings POST retains its revision, bearer-token and same-origin
protections; no additional polling or queue work runs on a read. Required owner
write or completion-job repair failures are reported as errors. Optional client
delivery failures return the active value with a display-refresh warning.
