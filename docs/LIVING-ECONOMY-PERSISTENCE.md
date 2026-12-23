# How the living economy is stored

The living economy used to keep everything it knows — every freight job, mining deposit, industry
job, blueprint, procurement order, counter and telemetry snapshot — in **one JSON blob in one SQLite
row**, at `npcRuntimeState./livingEconomy`.

On the played world that row is **14 MB**. Every discrete economy event rewrote all of it. Twenty
call sites did that, so a server with nobody connected still pushed megabytes a second through the
WAL, because the NPC economy runs whether or not anyone is online.

It is now **one row per entity**, the same way the NPC population already was. This page is what an
operator or a future port needs to know about that.

## What lives where

### Slow storage and owner recovery

World, wallet and scheduler persistence owners default to a 120-second lease,
renewed every 40 seconds. The former 30-second lease was shorter than the
31–45-second COMMIT stalls observed during SATA recovery. Two minutes leaves
80 seconds after a scheduled renewal for a 50-second stall and its retry. An
unexpectedly dead owner can therefore take up to two minutes to replace. The
scheduler's dispatched-job lease also defaults to two minutes. Explicit lease
overrides and the isolated-test standalone lease retain their existing rules.

Clock expiry alone does not prove a takeover. A lapsed production owner first
extends only the still-active database row matching its role, epoch and instance,
inside an immediate transaction. A changed epoch or instance, or a released row,
still fences the old process. If SQLite cannot answer, the operation is refused
for retry, while dirty state and journaled writes remain pending; the authority
does not shut down for that uncertainty. No write may skip the database fence.

Worker shutdown cancels renewal through shared state before draining or closing,
and waits for an already active lease call to leave SQLite before teardown. A
cancelled renewal cannot start a follow-up reclaim. The wallet supervisor now
restarts unexpected exits using its existing stable owner instance and committed
command receipts, as the scheduler already does; ordered shutdown cancels restart.
LU pilot-recovery save failures remain transition fences, are logged, and retry
through the existing bounded deadline queue. Pending initial recovery saves block
departure without publishing unsaved stock, work or pilot changes. Saved records
and custody rules are unchanged. Fresh and existing worlds use the same paths.

| Row key | Holds | Written when |
| --- | --- | --- |
| `livingEconomyStorageV2` | Manifest: schema version, generation, snapshot timestamp, counts | Every write |
| `livingEconomyMetaHotV1` | Since b29: the clock (`updatedAtMs`, `lastPulseAtMs`), all `next*Number` ID counters, `stockInputCursor`, `reprocessingFactionCursor` (~340 B) | Most saves |
| `livingEconomyMetricsV1` | Since b29: `metrics` (~4.3 KB at 5k pilots) | Metrics move (about half the saves) |
| `livingEconomyIndustryHistoryV1` | Since b29: `industryHistory` (~5.9 KB at 5k pilots) | Industry history moves |
| `livingEconomyFactionMarketsV1` | Since b29: `factionMarkets` (~29.6 KB at 5k pilots) | Rarely (55 of 1,521 saves measured at 5k pilots) |
| `livingEconomyStationTradingV1` | Since b29: the five `stationTrading*` maps and cursors (~8 KB at 5k pilots) | Rarely |
| `livingEconomyMetaV2` | Everything else; carries `metaHotLayout: 1` since b29 | Rarely |
| `livingEconomyCareerCoverageV2`, `livingEconomyProcurementV2`, `livingEconomyStockInputWatchV2` | Career coverage; the procurement review (corporations, budgets) without its orders; the stock-input watch | That row changes |
| `livingEconomyReprocessingRunsV2␟<runID>`, `...MiningDemandsV2␟<demandID>`, `...T1AccessGrantsV2␟<factionID>`, `...RefineEarmarksV2␟<key>`, `...MiningDemandWatchV2␟<key>` | One entry of each map that used to sit inside the meta row (551 KB on the played world, rewritten by every save) | That entry changes; every write compares them with the stored rows, so the call sites mark nothing |
| `livingEconomyEventsV2` | Since schema 5: the event ring's header (event count, chunk count, newest event ID, ~120 bytes). Before: the whole ring | A save that adds an event |
| `livingEconomyEventChunkV1:<chunk>` | 16 consecutive events of the ring (chunk = (event number − 1) / 16) | The chunk an event lands in; a chunk whose events have all left the ring is removed |
| `livingEconomyTelemetryV2` | Telemetry snapshots (666 KB on the played world) | Telemetry capture only |
| `livingEconomyClocksV2` | Production clocks, faction shipyard counters | Production only |
| `livingEconomyJobsV2␟<jobID>` | One freight job | That job changes |
| `livingEconomyDepositsV2␟<depositID>` | One mining deposit | That deposit changes |
| `livingEconomyIndustryJobsV2␟<jobID>` | One industry job | That job changes |
| `livingEconomyIndustryDailyV1:<totalID>` | One faction/item/activity/online-day total | A job finishes or that day expires |
| `livingEconomyIndustryPilotsV2␟<pilotID>` | One industry pilot | That pilot changes |
| `livingEconomyIndustryBlueprintsV2␟<assetID>` | One blueprint | That blueprint changes |
| `livingEconomyReplacementDemandsV2␟<demandID>` | One replacement demand | That demand changes |
| `livingEconomyCampaignDemandsV2␟<demandID>` | One campaign demand | That demand changes |
| `livingEconomySalvageSitesV2␟<siteID>` | One salvage site | That site changes |
| `livingEconomySalvageJobsV2␟<jobID>` | One salvage job | That job changes |
| `livingEconomyProcurementOrdersV2␟<orderID>` | One procurement order | That order changes |
| `livingEconomy` | **The old blob.** Read, never rewritten | Never again |

`␟` is ``, the row-key separator the store uses to put a collection's entities in their own
rows. The split collections are registered in `ROW_GROUPS` in
[server/src/gameStore/sqliteStore.js](../server/src/gameStore/sqliteStore.js) — that is the only
stock EveJS file this touches, ten lines added to a data literal, so it is about the cheapest
possible thing to carry to the next upstream release.

Telemetry and the production clocks are broken out for one reason: they are large and they change
rarely, so a counter bump should not drag them along.

## What it costs now

Gas uses the existing mining-deposit rows. A saved raw-gas settlement plan names the
original authorized corporation, actual arrival station, items and
`gas-deposit:<depositID>` faction credit token. The faction receipt owns station
stock exactly once; after-image replay never refines gas, invents a buyer or books
ISK. Source custody is separate: the dungeon's pending extraction is fenced through
the pilot's saved hold/cursor/receipt before source debit. Confirmed wreck custody
cannot become a station delivery. See [gas source and delivery ownership](GAS-SITES.md#discovery-and-harvesting).

The faction restructure adds separate balance and custody row groups to the existing
`livingCorporationStock` table. Available stock has one faction/station/item row and
a faction/item total. PI operator planet lanes are one row each in
`factionPlanetaryLanesByID`, with a 256-entry receipt ring per faction in
`factionPlanetaryReceiptsByID`. Each lane's outstanding cargo count and each pickup's
per-lane settled quantities commit with the custody transaction. Product changes
and retirement keep the lane row until that cargo is delivered, lost or unloaded
as faction stock at the pickup station; replay cannot settle the same debit twice.
An ordinary freight collection from that berth saves `planetaryCollection.planetID`
in both its job and custody receipt. The new debit checks the faction's current
recorded pickup berth and admits processed planetary products only; replay of the
same committed token cannot withdraw again after its lane retires.
A timed hub-system planet trip (`planet_trip` job) holds no custody until the
hauler returns.
Base losses use 24 hourly buckets in `factionBaseLossesByID`;
custody and pending market intake are separate records, with a bounded activity ring. Source jobs are durably
checkpointed before resource handoffs. The layout, replay rules and measured record-size
check are described in [Shared empire resources](EMPIRE-ECONOMY.md#storage-and-running-cost).
The older live measurements below are not a benchmark of that change.

Measured, one changed freight job, on a copy of the played world:

|  | Before | After |
| --- | --- | --- |
| Bytes written | ~14,000,000 | ~6,300 |
| Rows written | 1 | 3 |
| Time | — | 0.4 ms |

The per-event durability window is gone with it. Because a write is now small, every call site
writes through immediately; there is no batching interval and no window in which a kill loses
economy bookkeeping. The money and escrow paths (procurement settlement, estate reservations) keep
their explicit `durable: true` flush on top of that, exactly as before.

## What a damaged row does now

The strict journal validator is still there and still runs —
`readState({ strict: true })` checks event ordering, duplicate IDs, canonical ID format, the
required fields on each event, and the source epoch. A journal with a duplicate event ID still
refuses to load, loudly.

**One check changed shape with the split.** A malformed `events` *container* — the row holding
something that is not an array — is coerced to an empty ring during snapshot assembly, so it comes
back as an economy with no event history rather than throwing. Before the split the same damage in
the single blob threw `LIVING_ECONOMY_SOURCE_JOURNAL_INVALID` at `/events`.

This was a deliberate call rather than an oversight found late: an empty ring is not a corrupt one,
the collections that hold the actual economy are validated per row and per ID, and nothing else in
the split reads the ring to decide what the world contains. It is written down because it is a
behaviour change and not an obvious one.

**The content checks do not get a turn on this damage.** Measured against a temp store: a snapshot
carrying 250 events, its `livingEconomyEventsV2` row then overwritten on disk with 4,096 malformed
entries that all share one `eventID`. A strict read returns an empty ring without throwing. The
duplicate-ID check never fires, because container shape is decided first and coercing the container
to `[]` removes the duplicates along with everything else. **The content checks guard a well-formed
container, not a damaged one.**

**The repair is now reported.** It used to be silent — `getPersistenceStatus()` answered
`source: "v2", lastError: null`, the same words a healthy world gives, so nothing could tell a world
that had lost its whole event history from one that never had events. The behaviour is unchanged and
still does not throw; what is new is a `lastCoercion` key on the persistence status and one `warn`
line per damaged read naming the row and how many stored rows did not survive:

```
[LivingEconomyStorage] The V2 snapshot was repaired on read: events (row held array of 4096,
not a record). 4096 stored row(s) did not survive.
```

`lastCoercion` is `null` on a clean read, so it reads as a plain "did anything get repaired", and a
later clean read clears it. Two sources feed it: a flat row that is present but is not a record
(which `readComponents` used to null silently, while the collection rows beside it had recorded the
same fault since day one), and any top-level key that arrived with contents and left assembly as an
empty container. `server/tests/livingEconomyDamagedSnapshot.test.js` is the reproduction above, kept
as a test, because it is the only thing that can tell the two states apart.

`verifyXEveCore.js` asserts the validator's contract by calling
`livingEconomyState._testing.validateSourceJournal` directly. It cannot assert it through storage
any more: `writeState` normalises on the way in and assembly rebuilds the ring on the way out, so a
mangled state never reaches the validator from either direction.

## A lagging counter is repaired, not rejected

`/meta.nextEventNumber` must exceed every event ID in `/eventsByID`. When it did not, the read paths
used to reject the whole journal, preserve it under `_local/gameStore/diagnostics/` and reseed from
the running state. On 2026-09-08 that cost 5,884 reconciled events: meta said 3650 while the table
held `LEE-00000001`..`LEE-00005884`.

**The read paths now hoist the counter to `max(eventID) + 1` and keep every row**, warning once per
boot. This is the *only* journal defect that is repaired. Every other check — a non-canonical ID, a
duplicate, an ID out of order, a missing kind, an epoch of zero under a non-empty journal —
describes a row that cannot be trusted, still throws, and still reseeds. A lagging counter says
nothing about the rows: they are canonical, unique and ordered, and moving the counter past the
highest of them loses no event. `reconcileSourceJournal` already computed the same `max + 1` twenty
lines below the throw.

`readSourceJournal` reports the hoist as `repaired: true` so `reconcileSourceJournal` writes it
back. Without that, the merge lands on the same number the read already hoisted to, neither of its
rewrite conditions fires, and the store keeps the counter that was behind — repaired in memory on
every boot, for the life of the store.

**The write paths stay strict, and `appendSourceEvent` now also refuses a counter that would move
backwards inside one source epoch.** That refusal is what closes the hole the 2026-09-08 store came
through. `appendSourceEvent` validates a snapshot of the *one* event it is staging, so "greater than
every retained event" meant greater than that single event and never greater than what `/meta`
already held. A caller whose in-memory counter had regressed therefore wrote the lower number
straight over the higher one — and did it while re-minting an ID the table already had, because the
`/eventsByID/<id>` write overwrites rather than appends. The caller's prune
(`eventNumber > X_EVE_MAX_EVENT_ROWS`) does not fire on a low counter either, which is why nothing
was pruned and the 1,788 rows above the counter survived as orphans.

The counter can still regress *in memory* — from a stale state document, a restored snapshot, a test
harness installing a hand-built state. The journal cannot prevent that. It can refuse to make it
durable, and `appendSourceEvent` is the only place that sees both numbers. A regression fails the
append with `LIVING_ECONOMY_SOURCE_COUNTER_REGRESSION`, which the caller already treats as a
durability fault: X-Eve production pauses and reports rather than corrupting quietly. A source epoch
moving backwards fails the same way with `LIVING_ECONOMY_SOURCE_EPOCH_REGRESSION`. A *fresh* epoch
legitimately restarts at 1, so the guard is scoped to an unchanged epoch.

An over-cap table repairs itself once the read stops rejecting it: `reconcileSourceJournal` slices
the merge to `X_EVE_MAX_EVENT_ROWS` and its `storedIDs !== mergedIDs` condition rewrites
`/eventsByID` wholesale, which marks the table `fullDirty` and lets the full diff delete the stale
rows. The runtime prune removes one row per append and so can never claw back a table that is
already over the cap; boot is what re-establishes it.

## Pirate reserves and factory ore

**Superseded targets, 3 October 2026:** [Mineral reserves](MINERAL-RESERVES.md)
replace the raw grade shelves and invented raw-ore sales described in the
historical implementation below. New deposits retain all ore for refining.
Strategic floors protect refined minerals. Frozen legacy identities remain intact.
Usage buckets and the online clock live in the stock table; the policy capture
lives in economy metadata.

A pirate mining deposit freezes its sale/retention split in `pirateOreSettlement`
before crediting faction custody. The shared catalog and `keepTarget` reserve
apply without an open job; actual same-faction factory inputs are added on top.
Each authorized pirate industry base uses the same reserve targets as empires:
the station demand target with each good's base catalog quantity as the floor.
This includes raw ore and ice, with open factory input requests on top, and
replaces the recipe-sized pirate buffer. Rare ores have individual grade targets
derived from their refining yields and the existing rare-mineral floors, at the
dock's normal base efficiency and configured multiplier. Empire targets exclude
Arkonor, Bistot and Crokite; the existing six basic ore shelves stay unchanged.
[Formula and every grade's default target](../packaging/docs/PIRATE-MINING.md#stock-targets).
Sizing nets finite local and lendable minerals, inbound freight, refining earmarks
and pending runs, existing raw ore above its own target, and frozen deposits.
Only excess is sold; coproducts cover their own mineral needs once.

Mercoxit and its two spawned grades use native 100-unit portions yielding
140, 147 or 154 Morphite before station efficiency. Morphite has a modest
200-unit base floor; each Mercoxit grade's raw shelf is 300 units at 50% yield.
Sub-portion parcels remain raw ore. The ordinary reserve, factory request and
mining permission rules still apply, including the empire deep-ore exclusion.
These catalog entries are additive within revision 9: startup reads them from
the catalog without rebuilding the economy, granting stock or revisiting old
delivered receipts. Existing raw ore and unsplit pending deliveries keep their
identities and use the same settlement and refining paths.

An uncatalogued base delivery stays pending with
`UNCATALOGUED_MINING_DELIVERY:<typeID>`, retaining every ore line in deposit
custody while independent deposits continue. Freight metadata for an unknown
item has no sale anchor. A frozen pending split above the current catalog
anchor reports `PIRATE_ORE_SALE_PRICE_UNSAFE:<typeID>` instead of paying the
old native-price fallback; its custody receipt and split remain intact for
reconciliation. Completed sales are never resold, refunded or duplicated.

After load, the first settlement rebuilds the derived factory input plan before
deciding that split. A settled pirate mining manifest is released before claiming
the next journey; a failed claim restores the old history without changing cargo.

The retained raw ore uses a deposit-ID custody receipt at the actual landing
station. It earns no ISK. Sale proceeds and the delivered deposit receipt share
one durable economy checkpoint. A failed final checkpoint restores the in-memory
cash and pending deposit, and a retry reuses the frozen split and custody receipt.
No money is granted again after the delivered receipt survives a restart.

Refining visits authorized pirate ore docks as well as HQ factories. Actual
factory shortfalls are served before proactive reserve top-ups across all factions.
Reserve conversion protects the raw ore target and uses the existing run cap.
Pirate ore, including advanced ore, may supply either need; empire assembly
feedstock exclusions remain unchanged.
Remote refined minerals use the existing factory earmark and real-hauler freight
path, with its existing travel permissions. A missing legal route leaves stock
at the dock. Derived reserve rows expose the existing freight target once; their
earmarks may move below the dock's reserve, but cannot borrow its quarter floor.
No ore or mineral is credited directly to a remote factory.

Supply has no per-dispatch, per-faction or worldwide trip-count ceiling (owner
decision, 14 October 2026). Its 60-second planning interval remains. Factory shortages take priority.
Each pass examines at most 16 rotating origins and 16 rotating reserve docks;
each origin offers at most eight targets. Home ores remain domestic; minerals
missing there use an escorted trip to this faction's already admitted lowsec
corridor. Transit uses the existing low/null moon-convoy commute, with the same
exclusions and staging jump limit. Journeys, finite belts, claims, cargo, deposits
and return receipts are unchanged. Targets are derived for fresh and upgrading
worlds; no stock grant or population rebuild is needed for a supported population.

Pirate mining records the physical arrival berth, never the system's public
market hub. Old pending route-station deposits may repair that address only when
the recorded arrival is in the same system and no stock has already been credited.
A conflicting or ambiguous receipt leaves the deposit pending for reconciliation.

A verified physical non-base arrival keeps all its ore in mining drop-off custody,
without sale income. That custody is separate from ordinary available stock: it
cannot supply production, pilot fits or trading at that berth. Only a real freight
job may draw it, and delivery still requires an authorized base of the same faction.
The existing refinery and factory request machinery then consumes the delivered
ore. No station rights, teleport, or new nearest/safest destination policy is added.
Existing frozen splits and committed receipts retain their original identity.

### Refinery identities and recovery

Catalog and schema rebuilds retain refinery runs, their frozen outputs and their
allocation counter. Economy load raises that counter above retained runs,
the faction ledger's custody and recent receipt tokens, and the run floor kept
when old refinery custody is folded (`factionCustodyRollupMeta`). This scans
already loaded rows once at startup, without cloning the ledger or adding a
per-pulse history scan. A refused durable counter repair prevents startup.

Settlement still consumes ore before crediting its frozen co-products at the
run's original dock. Matching old receipts replay without another stock change.
When a different older faction credit owns a reused token, a correction requires
the exact consumed ore receipt at this dock, dated no earlier than this run.
An older matching debit alone cannot authorize new minerals. Each conflicting
output gets a deterministic correction token bound to that consumed receipt and
its frozen quantity. The existing faction source checkpoint saves these tokens
before any credit; stock and its receipt commit together. Restart between ore
consumption, co-product credits or the final run checkpoint replays those same
identities. No reset, reseed, stock grant or operator migration is required.

A set-aside faction run is looked at once per server start. When the consumed ore
receipt is proven and a mineral of the run was never credited, the run goes back
to pending and settlement pays it (at most 5 runs per pulse; at most 20 log lines per start).
Before every credit, settlement reads the run's custody rows: a mineral that is
already credited is not paid again, and one that cannot be proven owed is not
submitted. A crash alone does not set a run aside.

An unmatched debit or a conflicting correction remains as an explicit
`adjustment_conflict` run for reconciliation, with its frozen debt retained.
Neither path salts another faction credit or deletes the consumed run. The
older public-market collision policy remains unchanged.

`/economy status` and LU Monitor count set-aside runs, pending runs whose ore was
taken over 1 h ago with minerals still outstanding, and set-aside factory jobs;
nothing is shown at zero. At each start with set-aside runs, the server log has one
line naming up to 20 of them, with station, ore, reason and the minerals not marked
delivered. That line is written before the look described above, so a faction run
it names may still be paid; what cannot be proven owed stays set aside. Factory
jobs that are set aside are only shown.

### Mining source handoffs

One wing reserves each ordinary belt or separate finite resource site through
its saved trip. Native moon ore shares the ordinary belt; a whole gas site owns
one claim across its clouds. The pass-local index derives these claims from saved
ordinary manifests and ore/ice/gas expeditions, including outbound destinations.

When a partial wing clears its requested ore, its manifest retains the same
cycle identity and cumulative holds and saves only its new `currentSite`,
`beltID`, `siteSequence` and `siteTravelPending`. A `miningSiteTransition` records
the old/new destinations and pending travel before a durable split-store
checkpoint. Expedition site/claim generations and the escort destination change
in the same boundary. No travel occurs until the checkpoint succeeds; failure
backs off for 15 seconds. Reload reconstructs the new site's claim and resumes
that intent. Arrival restarts the work clock, so transit earns no yield.

The existing per-resource quantity and cargo receipts own exact depletion;
handoff never debits a resource or credits a station. The trip still settles once
through its existing deposit owner. These fields keep one current destination,
not an ever-growing itinerary. Missing free sources preserve partial-load return
or the already authorized ice/gas delivery. Search checks the current system
first, then walks reciprocal gates in order of distance within the trip's
existing territory, security, source-kind and reach permissions. Its disposable
cursor advances at most 16 route/site steps per wing and 64 per shared pass;
the wing waits at its depleted anchor between slices and keeps its trip deadline.

Cross-system travel saves `miningSiteRoutes` on the existing expedition (and its
escort), or on an ordinary wing's `miningSiteJourney`. It retains the current
outward/home and previous home legs, plus the original escort rendezvous or
ice/gas delivery leg, rather than all visited sites. The ordinary owner borrows
the existing mission journey
engine with its saved mining cycle and held cargo. That specific continuation
is the only new exception to the journey's unreserved-flight check; competing
missions, freight, relocation, retirement and resource trips remain reserved.
Claims derive from the new saved site throughout gate travel and reload. Search
cursors restart after reload, but selected destinations, claims, cargo, trip
identity and the native gate journey retain their durable owners.

### Moon belt custody and working reserves

[Moon belt deposits](MOON-ORE-BELTS.md) use generation-specific finite asteroid
rows and the existing virtual allocation/custody receipts. A durable ready slot
is required before consumption. Ordinary resets retain these rows; whole-deposit
renewal creates fresh identities 24 real hours after depletion (time the server was off counts).

All 60 raw grades enter the existing refine-all path with their complete native
co-products. Working moon material targets use committed factory consumption and
actual recovery fits. Grades pool by family and yield; the legacy 500-unit raw
moon shelves are retired. Exact pending assembly inputs and frozen refinery
runs remain protected. This supersedes the historical raw-moon policy above;
moon material prices remain #255 work.

## Legacy freight without a hauler

On load, intact non-hauler crews assigned pre-carrier-rule faction freight are
cancelled with reason `legacy-freight-assignment-without-hauler`. Cancellation
matches the original custody receipt's complete manifest and both endpoints,
returns goods only to that source, and persists a cancellation receipt in the
same transaction. Non-base ore returns to its separate drop-off holding.
Repeating recovery after a stock commit but before the job checkpoint reuses
the receipt and adds no stock. Issued fits, delivered or lost custody, missing
or incomplete crews, any crew containing a hauler and modern carrier-marked jobs
never authorize this refund.
Catalogue and schema migrations preserve active faction freight rows before this
recovery runs, so rebuilding the economy cannot orphan their external custody.

Economy errors are contained per stage and per deposit, job, refinery run, demand,
trade or other work item. Independent items and stages continue; consumers of a
failed stage's missing pass value defer with an explicit blocker. A failed item
keeps its receipt and pending/error state for retry. Stock and cash effects retain
their existing transaction and durable-intent fences. STALLED warnings identify
the stage and item, with at most one warning per stage per minute. Economy status
and Monitor retain at most 64 stage records, with saturated failure counters and
one bounded last failure per stage, across restart. These describe individual
failures; they never suspend the universe's economy.

The retention index belongs to one deposit-settlement batch and is built lazily
once, then discarded. It scans requests and pending work once per batch; each
deposit reads only its own ore and the indexed faction needs. Manufacturing
requests also raise mining demand under their employer faction, with pending
refinery promises counted within that faction.

## Who owns the ships

The economy's stock ledger above is *market* stock. `livingCorporationStock` owns the hulls and
fittings issued to NPC pilots. Its local inventory and settlement identities share one SQLite row
per corporation, with quantities at named bases and issued, lost and returned hull counts.
The older aggregate rows remain as migration history.

It is written by two subsystems and that is the loop worth knowing: a loss records the issued
fit as lost in `livingUniverseRuntime`. A fulfilled replacement demand first debits the actual
local faction stock, then credits the same equipment to deployment custody in
`livingEconomyRuntime`. That paired transfer is not new production. The custody row records the
demand's settlement identity before the demand receives `stockCreditedAtMs`, so a crash between
those writes can replay safely. Manufacturing output and funded market collection have their own
separate source receipts.

Genesis freezes a pilot's grant identity before applying it. Each new pilot receives three
complete fits, one for issue and two local spares. Population growth can add newly identified
pilots; retirement replacement and repeated reshaping cannot re-grant an old capacity slot.
An existing world keeps its local balances, without inferring a historical unused grant or
refilling an empty reserve. The behavior, costs and recovery rules are in
[Corporation ship stock](changelog/corporation-ship-stock.md#finite-deployments).

The one-time weapon-ammo allowance adds `factionStartingAmmoByID` to that same
table: one frozen plan per faction, credited with permanent custody tokens in the
same flush. The spare fits' available weapon ammo counts inside the roughly
million-unit allowance. The plan is independent of population epochs and capacity
slots; growth, retirement, respawn or a new home cannot mint another allowance.
Opening salvage and passive PI no longer write stock or advance their historical
markers/clocks. Blueprint libraries and real material supply are unchanged.

`factionMaterialCleanupByID` stores the completed operator-reviewed cleanup manifest.
It commits atomically with every available-stock debit and permanent consumed
custody token. This is not a startup migration: the CLI's explicit enable switch
defaults off. An exact evidence digest must match the dry run, and a replay of the
same completed review acknowledges it without another debit. Mixed, unreconciled
or expired receipt history is refused; the detailed activity ring alone is not
proof of a free leftover. The mutation API rebuilds that proof from its own
balances, custody and receipts inside the ledger transaction, including staged
changes when nested. It reads market receipts through a construction dependency;
without that reader, seeded minerals lack proof. Caller-supplied current manifests
cannot authorize a debit, even after free stock was replaced by equal genuine stock.
See the
[audit, approval and rollback procedure](EMPIRE-ECONOMY.md#receipt-reviewed-free-material-cleanup).

Ammo grants and reviewed cleanup have an exactly-once recovery contract. The
stock flush first commits its exact batch to the durable persistence outbox.
If the owner dies during the later stock transaction, raw stock rows roll back
and the next owner completes that recorded batch, including every receipt, once.
If the journal transaction never committed, neither stock nor receipts change.
A further restart or retry preserves the completed balances and receipts.

### Empire mining request meetings

Empire request pairing lives in each existing `livingUniverseFlightsV2` row's `lowsecExpedition`:
owner, miner/escort IDs, `empireRequest`, status, common meeting point, trip path and original home
station. The escort also saves `rendezvousSystemIDs`; its existing `missionJourney` carries the
meeting travel cursor, crossing deadline, hull custody and original home. The waiting miner has
no journey, stays docked and remains reserved by its saved operation. Form-up assigns its journey
only after the escort enters its system; handoff preserves both original homes.

Reload needs no migration or new table. The ordinary population write/flush and journey recovery
retain the pairing; nearest-search trees are derived, bounded runtime data and are rebuilt.
Before departure, a lost escort gets a nearest legal supplied replacement. Loss during form-up
saves `meetingReturn` while the miner redocks before another handoff. No replacement, withdrawal
or the existing operation timeout releases the miner with a reason. An incomplete
pair without an escort journey also releases the miner and rebuilds only the surviving escort's
recorded return, or cancels that failed assignment. After departure, escort loss keeps the
existing miner-return and crew-recovery rules. During combat fallback the escort saves
`followingRecovery` and follows the miner's existing saved journey destination, including a
resumed trip or cancelled return. The flag survives reload without changing the crew-recovery
record or deadline. `empireMiningRendezvous.test.js` reads both saved flight rows in a
separate read-only process; its world counterpart exercises native gate travel and loaded-state
recovery. A completed remote escort remains in native `security_standby` at the miner's home,
available for another request. Its original journey home, issued hulls and `escortHomeSystemIDs`
survive reload; a later handoff retains them. A cancelled meeting uses only its two recorded
paths to return to that original berth. Standby permits its stationary location without keeping
the completed trip's routing authority. If a checkpoint interrupts capture during a new standby
handoff, its saved previous owner permits only that matching pairing to resume the transfer;
a failed transfer restores the free standby and releases the miner. These checks do not claim
a full all-owner server restart.

### Population retirement is durable custody

Allocation or employer-plan changes grandfather existing pilots and flights with
their saved employers, roles and workplaces. Newly authorized capacity hires
alongside them. Since b29 a smaller configured target applies at the next server
start: the surplus flights are picked per faction and role block, and each gets
a `kind: "shrink"` retirement record with no replacement. Idle flights docked at
the station that issued their fits hand ship and fit back to corporation stock
during that start; a busy flight finishes its job first and leaves at a later
start. The population store has a fourth entity
collection, `livingUniverseRetirementsV2`, keyed by an operation ID that binds
the allocation revision, outgoing flight and actors, issued packages, return or
loss receipts, supply demands, and replacement identities.

Already-committed retirement operations continue through the same custody fences.
Their outgoing rows remain authoritative while work, encounter, journey, cargo,
research, or materialized custody is active. Once that work finishes, runtime
progression proves the actual route berth, routes the whole flight back to the
issued base when necessary, and returns only the surviving hull, modules,
charges, and drones. Each ledger transition is replay-safe. The retirement
completion row is flushed separately before reconciliation may remove the
outgoing identities, and the replacement identity is flushed before stock may
be reserved or issued.

A failed return remains pending even when the base has unrelated spare stock.
There is no stalled-journey or elapsed-time loss rule. Destruction observed by
the runtime, or an operator result carrying an explicit reason and evidence ID,
records a loss receipt and the exact complete-fit demand instead.

## Migrating, and downgrading

Faction treasuries migrate saved regional claims to version 2 before the first
pulse, even with station trading off. The migration removes the regional
allocations, weights and central reserve, preserves the emergency balance and
its realized-profit watermark, and leaves cash, escrow, money-source/sink totals,
opening receipts and pending trade identities untouched. The obsolete factory-use
allocation cache is removed. A refused durable checkpoint prevents startup and
retries from the saved image; a completed migration repeats no money movement.
Pending legacy regional debit receipts remain recoverable, but refunds only
acknowledge them: the exchange owns the cash refund and no shares are recreated.

**There is no schema migration to run.** The table is `(key TEXT, json TEXT)`; new keys simply
appear. No `ALTER`, no version gate, nothing for an operator to do.

The first server boot after the upgrade restates every row — `initialize()` asks for a full rewrite
— which writes the split snapshot from the old blob and stamps the manifest. On an already-split
world that same pass costs a comparison and almost no writes, because unchanged rows are skipped.

**The old blob is kept and never rewritten.** That is the downgrade escape hatch, and it is worth
being precise about what it buys:

- **Upgrading is safe.** The blob is the migration source; nothing is lost.
- **Downgrading rewinds, it does not wipe.** An older build reads `livingEconomy` and finds the
  economy as it stood *at migration time*. Everything the economy did after that is not in the blob.
  Jobs and deposits regenerate; this is not player assets or wallets.
- **Downgrading then upgrading again is handled.** If an older build writes the blob with a newer
  `updatedAtMs` than the manifest's snapshot stamp, the split snapshot is treated as stale and the
  next write re-migrates from the blob. That check is why the write path reads
  `/livingEconomy/updatedAtMs` — the timestamp alone, never the whole 14 MB row.

To reclaim the blob's disk space on a world that is definitely not going back, delete the
`livingEconomy` row. Nothing reads it once the manifest is complete and its timestamp is older.

## Row layout 2 (storage schema 3)

The meta rows of the economy, the population and the roaming plan used to carry everything that was
not a per-entity collection (551 KB, 1.1 MB and 446 KB on a played world) and were rewritten whole by
every save that moved a counter. Layout 2 stores each big, separately changing part as its own row, or
one row per entry; a counter-only save writes about 10 KB (economy), 2 KB (population) and 2 KB
(roaming).

- The manifest is at `storageSchemaVersion` 5 with `rowSplitRevision` 2 (layout 2 was introduced at schema 3; 2, 3 and 4 load and convert on the first save); the meta row carries the
  same revision. A save at schema 2 (the layout before) loads, and the first save after loading is a
  full rewrite that converts it. The server logs one `Row split` line per row group, once.
- Maps nobody names the changes of (`autoDiff` collections) are compared with the stored rows on every
  write; only entries that differ are written.
- The conversion is one journal batch: the manifest, the meta row and every new row are in one `npcRuntimeState`
  flush, which is one outbox row applied in one SQLite transaction, so a restart sees the whole old save or
  the whole new one (tested: `livingRowSplit*.test.js`, "ONE journal batch").
- If a save is ever found half-converted anyway: a new manifest over the older meta row boots from the older
  rows (one WARN) and converts again; a **new-layout meta row, row or short collection beside an older
  manifest fails closed**: one ERROR names the backup restore, the economy and the population do not start
  (`LIVING_*_ROW_SPLIT_TORN`), and every write to the table's split rows is refused, so nothing is loaded from
  defaults or the legacy copy and nothing is saved over the real rows.
- An older build knows schema 2 only and refuses a schema 3 save, then falls back to the legacy copy or
  defaults: **to go back to an older version, restore the backup taken before the first start.**


## Event ring chunks (storage schema 5)

The event ring (512 events with X-Eve, 250 without) was one row of ~88 KB at 5,000 pilots, rewritten
whole by every save that carried an event (~160 MB of writes an hour). Since schema 5
([livingEconomyEventChunks.js](../server/src/space/npc/ambientTraffic/livingEconomyEventChunks.js)):

- Each run of 16 event numbers is one plain row, `livingEconomyEventChunkV1:<chunk>` (not a `ROW_GROUPS`
  group, the same way the industry daily totals are stored), and `livingEconomyEventsV2` is a small header.
  A save that adds one event writes that event's chunk and the header.
- Trimming the ring's oldest event does not rewrite the oldest chunk: the stored chunk keeps the events
  that left the ring, and the load takes the header's count from the end of the chunks.
- A header beside chunk rows that do not add up to it (row count, event count, newest ID) fails closed like
  a torn row split (`LIVING_ECONOMY_ROW_SPLIT_TORN`); it is never loaded as a shorter ring.
- A save at schema 4 (or older) loads with its flat ring, and its first save is a full rewrite into
  chunks. A build that knows schema 4 only refuses a schema 5 save and falls back to the legacy copy or
  defaults, and its next save overwrites the b29 economy: **to go back to b28 or older, restore the backup taken before the first b29 start.**

## Meta split (b29)

The meta row was rewritten whole on almost every save, because some key in it
moved each time: about 24 KB per write on average at 5,000 pilots (about 52 KB by the end of a 20-minute
run), 35.2 MB in 20 minutes (measured). Since b29
([livingEconomySplitStorage.js](../server/src/space/npc/ambientTraffic/livingEconomySplitStorage.js)):

- The keys that move most live in five flat rows beside meta: `livingEconomyMetaHotV1`,
  `livingEconomyMetricsV1`, `livingEconomyIndustryHistoryV1`, `livingEconomyFactionMarketsV1` and
  `livingEconomyStationTradingV1` (see the table above). Every write compares each of them with the
  stored row and writes only the ones that changed. Meta keeps the rest. Expected: about 9 MB per
  20 minutes at 5,000 pilots instead of 35.2 MB.
- The meta row carries `metaHotLayout: 1`. It means the split rows must exist. A save with the marker
  and a missing split row is a torn save and is refused (`LIVING_ECONOMY_ROW_SPLIT_TORN`), so the
  counters never read as defaults and event IDs never restart. The marker is not part of the state.
- An older save without the marker loads those keys from meta. Its next save moves them into the new
  rows.
- The storage schema stays 5 (the same as the event ring chunks).
- The LU Monitor offline industry view reads `metrics` and `industryHistory` from the new rows, with
  meta as fallback.

## The safety net, and what is still on the old path

A write says which entities changed. If something marks the economy dirty **without** naming an
entity, `buildEconomyPersistenceBatch` asks for a full rewrite instead. So a mutation path nobody
converted is slow, never wrong — that is the property to preserve when adding call sites.

Three paths take that full-rewrite branch on purpose, all periodic rather than per-event:

- `runPulse`'s `statePersist` stage
- `reconcileAssignments`
- the pulse-failure path

The pulse's stages mutate broadly enough that classifying them was not worth doing in the same pass
as the storage change. Each pulse therefore does one comparison over the economy and writes only
what actually differs. **Converting those stages individually is the obvious follow-up** and would
remove the last whole-economy comparison.

That follow-up got cheaper: the stages are now one file each in
`server/src/space/npc/ambientTraffic/livingEconomyPulseStages/`, so classifying one is an edit to one
small file rather than to a 187-line function. Its README describes the shape.

## Finished records are compacted

The split fixed write *cost*. It did nothing about *size*, and the played world was mostly
finished history — 8.4 MB of the 12 MB, none of which anything simulates against:

| Collection | Records | Finished |
| --- | --- | --- |
| Freight jobs | 2,443 | 2,291 delivered (94%) |
| Mining deposits | 2,943 | 2,942 delivered (99.9%) |
| Industry jobs | 960 | 640 completed (67%) |
| Salvage jobs, replacement demands | 92 | 48 |

A finished record is now stripped of the scaffolding the simulation needed while it was live: the
route spec, the flight assignment, the progress fingerprint, the priority-demand weighting, the
recovery signatures, the write-once accounting latches. Identity, money and timestamps stay. A
delivered freight job goes from **2,132 bytes to 648**.

Measured, on a copy of the played world:

| | Before | After |
| --- | --- | --- |
| Freight jobs | 5.24 MB | 1.84 MB |
| Mining deposits | 3.03 MB | 1.51 MB |
| Industry jobs | 0.79 MB | 0.55 MB |
| **Whole economy** | **12.0 MB** | **6.8 MB** |

Freight retention is unchanged — records still live their full window, seven days for freight, they just
stop carrying dead weight through it. So the growth projection above holds in shape but not in
size: 14,000 jobs at steady state is roughly 9 MB of freight rather than 30 MB, and the ~40 MB
economy becomes ~15 MB.

Industry now has the separate rule below. The older industry compaction measurements
describe the previous rule; newly finished industry records keep their complete detail.

### What makes it safe

The drop lists are in
[livingEconomyArchive.js](../server/src/space/npc/ambientTraffic/livingEconomyArchive.js), applied
by the pulse's retention stage just before pruning.

They are **drop-lists, not keep-lists**, for the same reason `buildMeta` is built by deletion: a
keep-list silently discards any field added to a record later by someone who never read that file.
A forgotten field costs bytes; a silently dropped one costs data.

The load-bearing guarantee is about telemetry, and it is worth being precise, because the obvious
version of the claim is wrong. Some dropped fields **are** read off finished records — industry
`inputs` feed `inputUnitsConsumed`, deposit `outputValuations` feed the mineral breakdown, salvage
`outputs` feed the material tally. What saves them is *when*: every period builder in
`livingEconomyTelemetry.js` spans `(telemetry.lastSnapshotAtMs, nowMs]`, and archiving is gated on
that same watermark. A record is only compacted once a snapshot has already reported it, so it can
never fall inside a period telemetry will build again. Telemetry then carries the history forward
as 24 rolled-up snapshots — four hours at the default ten-minute interval (it was 1,008 / seven
days, a ~33 MB row rewritten whole every interval; the default is 24 now, and
`livingEconomyTelemetryRetentionSnapshots` still raises it up to 10,080).

That gate is what makes this a fact about what has been reported rather than a bet on how fast a
pulse runs. A world that has never captured telemetry archives nothing.
`livingEconomyArchiveDelaySeconds` adds a plain margin on top; left at `0` it derives two telemetry
intervals from `livingEconomyTelemetryIntervalSeconds`, floored at fifteen minutes.

Two exemptions: anything still in flight, and an estate delivery whose receipt reconciliation has
not closed — `reconcileEstateDeliveryReceipts` still mutates those every pulse.

### Finished faction custody is folded

Faction custody (`livingCorporationStock`, `factionCustodyByID`) keeps one row per operation
token, and that row is the token's only replay guard. Nothing deleted them: a world two days old
held 77k rows and 46 MB, growing about 30k rows a day, mostly refinery runs, industry jobs and
mining deposits.

Once an hour the retention stage folds a row into per faction/station/type totals
(`factionCustodyRollupByID`) when all of these hold
([factionCustodyRollup.js](../server/src/_secondary/factionCustodyRollup.js)):

- its token names a refinery run, industry job or mining deposit, and that record is gone from
  economy state, so nothing can present the token again;
- it is `credited` or `consumed` and carries no freight portions, drop-off, planetary, safe-return,
  return, loss or fit-recovery proof;
- it is at least a day old, far past any source's own retention, so a crash cannot restore a
  source whose custody was folded;
- legacy usage import (`factionUsageBootstrap` revision 2) has finished.

One-time grants (genesis, mining kits and barges, fit recovery) are never folded: their custody
row is the permanent proof they were granted. Freight (`LEF-…`) is not folded yet, because a
pending capsuleer safe return reads the original freight row and its retention is untraced.

Folding moves no stock. The material cleanup reads the totals as the rows they replaced, so its
balance closure and verdicts are unchanged; its evidence digest includes the totals only once any
exist. The refinery run floor is kept in `factionCustodyRollupMeta`.

### Still open

- `routeSpec` interning was the plan here and is **not worth doing**. Measured rather than
  estimated, it was 313 bytes of a 2,132-byte delivered job — 14%, not "most of it" — and only 346
  distinct routes back 2,443 jobs. Compaction drops it from finished jobs anyway, which leaves
  about 48 KB spread across the live job set. That does not pay for indirection at a dozen read
  sites plus a route-row lifetime problem.
- `industryBlueprints` and `industryPilots` are 1.3 MB between them and are **live** entities, not
  history, so none of this touches them.
- Converting the pulse's own stages to named mutations is still the outstanding follow-up (above).

## Industry history

The owner chose complete recent detail plus daily totals on 12 October 2026 (#302).
Every completed factory job keeps all its fields for the rolling **24 wall-clock hours**
the Industry view already uses, including the exact 24-hour boundary. There is no job-count
cutoff. The existing ten-minute pruning gate drops expired detail; its queues do not
scan or sort the retained history. Industry records are exempt from the general archive
walk, so inputs, worker names, invention outcomes and copy runs survive this whole window.
General economy cleanup uses the same expiry queues in place of its old seven-day
industry sweep, including when production is disabled.
Terminal setup failures keep the same recent detail and expire without counting an
output. Unresolved adjustment-conflict records remain with their existing owner.

Manufacturing, invention and copying also contribute one daily total per faction,
product type and activity. `units` counts manufactured items, `jobs` counts completed
attempts, `successes`/`failures` distinguish invention outcomes, and `copies`/`copyRuns`
describe copying and successful invention. Research jobs keep recent detail but do not
enter these three activity totals. These records use the existing persisted faction
usage **online clock**, not wall dates. It adds at most one minute per pulse and adds
no offline time on restart. Online day 1 is `[0, 86400000)`; the current online day and
29 preceding days are retained. Day 1 expires when day 31 begins. This is daily bucket
retention, rather than an exact rolling age for individual events inside a day.

`_secondary/industryHistory.js` owns the totals and two disposable deadline queues.
It indexes the loaded jobs and totals once per economy/collection identity; subsequent
completion updates touch one bucket and expiry visits only due records. Existing
telemetry captures, Industry projection builds, worker/planning reads and full economy
checkpoint comparisons retain their existing costs; the new counter/expiry owner adds
no history scan to a pulse. The structural regression uses 5,000 unrelated retained
jobs and totals and refuses any warm-path enumeration.

The 12 October rate fixture repeats the two archived eight-day traces across 30
online days; it does not simulate another 30 days of the economy. The older world's
1,132 observed completions produce at most 768 retained details and 1,514 daily
buckets; fresh startup's 587 produce at most 566 details and 911 buckets. A
conservative sum of each maximum count times its largest serialized record, row
keys and metadata for 1,000 unfinished receipts is 1,683,329 / 1,112,148 bytes.
Allowing another 500 inherited details at those maximum record sizes raises the
upgrade bounds to 2,478,329 / 1,842,648 bytes. These are serialized history bytes,
not SQLite page/index overhead or process memory. Higher completion rates grow the
24-hour detail in proportion; daily buckets and pending receipts remain bounded
by retained days and unfinished jobs, respectively.

Counting once survives detail and total expiry. Small `industryHistory` metadata keeps
the highest allocated industry serial and only the IDs still awaiting completion.
Installation adds its ID, completion removes it, and terminal setup failure or an
existing adjustment-conflict quarantine releases it.
This is bounded by unfinished jobs, rather than every job ever completed. A lower
unfinished serial can finish after a higher one; an already finished serial cannot
count again after pruning or restart. This receipt also supplies the job-number floor
after the corresponding detail has gone. Recent job fields `completedOnlineMs` and
`industryHistoryRecorded` describe the recorded completion.

The job, changed total and receipt metadata are named in the **same economy checkpoint**,
including a stock-source checkpoint within a pulse. The split writer stages a building
manifest for each save. `_secondary/industryHistoryCheckpoint.js` suspends that table's
flush if any staging write fails; retry restates the complete intended snapshot before
resuming. A crash before handoff leaves the previous durable image. After handoff, the
existing outbox and SQLite transaction recover the complete batch. A lost acknowledgement
or a replay uses the existing completion receipt rather than incrementing the total again.
This adds one small manifest write to a normal delta, not another flush per completion.

An existing world keeps its currently retained job records as found, including fields
an older build already compacted. No online completion dates exist for those old jobs,
so daily totals start at upgrade; `startedAtMs` and `startedOnlineMs` make that coverage
explicit. Already discarded jobs and dropped fields cannot be reconstructed. Existing
running jobs count when they finish. New worlds start empty. No operator migration or
played-world conversion is needed.
Until the first full 24 hours after upgrade have passed, earlier discarded jobs can
still make the rolling count incomplete.

The live `/industry` projection exposes `industryHistory` with both clock meanings,
coverage start, retention periods and `dailyTotals`, filtered to the selected faction.
These faction totals remain faction totals when a corporation filter is selected.
The ordinary recent-job display limits do not limit the rolling count. The split writer's
virtual `industryDailyTotals` collection uses independent flat documents inside the same
NPC transaction, through `_secondary/industryHistoryRows.js`. Its derived prefix index
is rebuilt on load or whole-table replacement; owned row writes/removals maintain it.
It adds no group to the separate Monitor's mirrored NPC group registry. A reader that
loads history metadata without the new documents reports unavailable totals instead
of a fabricated zero. The separate Monitor's offline loader must read this document prefix
and preserve the `industryHistory` metadata,
and its Economy view can display the totals later; neither is changed here.

`industryHistory.test.js` checks counts, clocks, expiry, replay, bounds and work counts.
`livingIndustryHistoryPersistence.test.js` exercises native completions, refused writes,
named-row checkpoints, expiry and reconstruction/replay in separate read-only processes.
`livingIndustryHistoryProjection.test.js` checks both the cached bridge path and direct
projection, including more than 500 recent completions.

## Verifying it

### Faction ship copy allowance

`livingEconomyMetaV2.factionShipCopies` stores revision, allowance scope, one lane
per eligible faction/hull (or per faction in shared mode), and at most one pending
issue. A lane retains its online cursor, partial interval, monotonic serial,
issued-copy count and last issue time. The named hull catalog and nine factions
bound the lane set; no per-day receipt history accumulates. Inactive lanes keep
their identity and partial active time but earn no intervening time. The ordinary
world checkpoint saves clock progress; clock updates add no synchronous flush.
The existing faction usage clock excludes downtime, and a delayed review pays at
most one day's allowance instead of a catch-up backlog.

Each pulse shares one blueprint, request and staffed-station index for issuance.
Its worker helper makes two linear passes over pilots and retained industry jobs;
original entitlements and the 21 name-authored hulls resolve once per process.
Added work is O(P + J + B + R + S), plus factory-choice sorting for each actually
used eligible hull (at most nine factions times 21 named hulls). It retains only
operation-local indexes and the bounded saved lane set. The ordinary economy's
full-checkpoint comparisons keep their existing cost; no tick-time speedup is claimed.

Copies use the existing `livingEconomyIndustryBlueprintsV2` entity rows and
`LEB` allocation counter. `factionShipCopyIssueID` binds each new copy to its
lane and serial. An actual issue names those changed rows and metadata in the
same existing durable faction-source economy checkpoint. The split writer's
staging quarantine, durable outbox and SQLite transaction retain both or neither.
A refused fence retains one pending after-image and locks only its new copies
with that issue ID; normal industry cannot spend them. A later ordinary save may
retain that locked intent. Retry or cold load publishes the same asset IDs and
receipt, never another allocation. A lost successful reply can replay that same
image; a cold reader sees the already completed receipt. Serial receipts outlive
exhausted and deleted copies. No new SQLite table or Monitor row family is added.

The schema/catalog revisions are unchanged: an existing world simply starts its
new active clocks, preserving stock, jobs, requests and population. The first
allowance arrives after 24 online hours. Policy scope retuning retains assets and
serials, clears partial intervals and earns the new shared/per-hull budget from
cutover. [Gameplay defaults and eligible hulls](EXOTIC-MATERIALS.md#daily-faction-ship-copies).

`factionShipBlueprintCopies.test.js` exercises the native usage clock, issue cap,
faction/type separation, original exclusions, native hull manufacturing, cold
readers, refused fences, lost replies, scope retuning and one indexed blueprint
walk with 5,000 unrelated assets. Registry tests verify the stage runs after the
online clock and replacement audit and before industry. These checks do not
claim a complete all-owner server restart or live acceptance.

### Other runtime stores use the shared writer

Industry jobs, blueprint state, industry monitors, structures, planetary industry and sovereignty
now use `createSplitStorage` through the root-table adapter. Their existing table keys stay in
place, so maintenance readers and the industry migration's durable read-back still work. Ambient
traffic uses its own split declaration, with one row per route and its original blob retained.

Structures convert their `structures` array to an object keyed by structure ID on the first save.
The runtime still returns arrays to callers. Duplicate IDs abort the conversion before any write,
because choosing one would discard an asset. Back up before upgrading. An older build expects an
array, so restore the backup when downgrading; the root-table conversion has no retained legacy
image. The other root collections keep their existing shapes.

Each root save compares the supplied snapshot with the stored state and gives the shared writer
the changed and removed IDs. The SQLite flush then serializes only those rows and the small save
marker. A root write already compared serialized rows before sending changes to SQLite for most
of these tables. This change removes that full-table serialization; it does not claim those tables
previously wrote every unchanged row to disk. Structures previously stored the entire array in
one row and do gain smaller disk writes after conversion.

Snapshot reads still make detached copies, and writes still compare all records. Callers do not
yet supply dirty IDs, so CPU work remains proportional to the supplied snapshot. The adapter does
not promise constant-time saves.

**"Incremental persistence" names two different bargains here, and they are not interchangeable.**
Both write few rows, so from outside `writeState` they look alike:

| Mode | Who finds the delta | CPU | Disk | Where |
| --- | --- | --- | --- | --- |
| `caller-marked` | the caller names the entity it touched | O(changed) | O(changed) | the economy, via `markEconomyDirty` |
| `diff-on-write` | the store compares the supplied snapshot against the stored root | O(snapshot) | O(changed) | the root tables, via `createRootSplitStorage` |

A store says which it is on its `deltaMode` field, so a reader of a call site does not have to
infer it from an identical-looking interface. Converting a root table to `caller-marked` means
changing its callers to name IDs, not changing the store. Large sovereignty resources remain metadata and are written only
when changed. Planet customs receipts now have their own grouped rows.

The root adapter stages a building manifest on every save. A failed row write quarantines the
table's automatic flush, preserving its last durable image. Retrying the complete intended state
revalidates every collection and resumes persistence only after success. A reader refuses an
incomplete manifest instead of quietly accepting half a save. Existing explicit flush boundaries,
including planetary industry's synchronous flush, remain in place.

Sovereignty's two caches now use the game store's mutation revision. This detects maintenance
writes and two updates in the same millisecond without cloning the table to probe a timestamp.

The shared writer's older population and economy options remain unchanged. The new root adapter
uses `deltaFastPath` and `stageManifestOnEveryWrite` together, requires collection objects, and
uses forced row writes. Its metadata retains the table's existing top-level fields rather than
requiring an `updatedAtMs` field, so timestamp validation stays off. Collections with no redundant
ID field explicitly declare `keyOnly`; they still require safe keys and object records. Ambient
traffic uses the same flags but retains the shared writer's legacy-blob fallback behavior.

`runtimeStorePersistence.test.js` tests each declaration with an injected store, including
migration, every collection's one-row update, deletion, failed writes, retry and invalid IDs.
`runtimeStoreSqlite.test.js` checks partial flushes for all six root tables, reads the saved rows
from another process, and proves that a failure after an earlier row changed preserves the last
durable snapshot. Both run in the fast lane without static game data.

### Economy integration proof

`server/scripts/verifyLivingEconomyIncrementalPersistence.js` builds a 12 MB fixture shaped like the
real world and pins: the migration off the blob, that the blob survives byte for byte, that one
changed job writes one row, that a procurement settlement writes only its own order, that a pruned
job removes its row, that a record filed under the wrong ID is refused, and that the whole thing
survives a restart in a child process. It also guards the shape of the meta row, because anything
large leaking back into it silently reintroduces the original problem. For compaction it pins that
an archived job writes one smaller row and keeps its ID guard, that an in-flight job is never
archived, and that a job the last telemetry snapshot predates is left alone.

`npm --prefix server test` covers the drop lists themselves in the fast lane — that every field
read without a time window survives, that the retention timestamp survives, and that an unreported
or in-flight record is exempt.

**Neither of those runs in the suite yet.** `verifyLivingEconomyIncrementalPersistence.js` is not in
`packaging/patches/modules.json`, because that manifest is generated from `main` and none of this
has been merged there. It passes standalone; it starts running in the suite once the overlay is
regenerated after the merge.

The `livingEconomy` verify module is **17/17** with a generated world and the market daemon up. Both
are required — on a bare worktree 12 of the 17 fail for want of static tables, and that says nothing
about this change. Take the paired before/after reading described in
[docs/RUNNING.md](RUNNING.md#the-verify-suite) rather than trusting a raw count.

## Capsuleer recovery records

Ship fetching keeps its original reservation and trip on the pilot's existing actor row.
`awaitingStockSinceMs` owns the continuous missing-fit clock; `fetchFreightLostAtMs` records
a confirmed carrying-load loss for that same wait. A freight job freezes `fetchWaitingPilots`
from its target's existing pilot pass. Its original carrier-custody loss timestamp, pilot
generation, home and wait must match before the population fence releases the wait early.
`fetchLossNotifiedAtMs` acknowledges that fence; its pilot list is then discarded, as it is
on delivery or cancellation. Ordinary assignment reconciliation retries a pending signal
in its existing job walk. There is no extra population or freight scan for a loss.

New trips mark `fetch.nativeTravel`; an older saved virtual trip keeps its original
deadlines and reservation until completion. No trip is restarted merely by loading it.
The actor's `fetch.mover` saves the existing mission journey and its capsule or issued-hull
snapshots. A departure fence follows the source reservation; later movement fences the
same intent. Native outbound and return journeys use the fetch's approved path and its
reverse, validated against the original wing's travel authority; they cannot substitute a
global shortest path through unauthorized pirate space. The capsule carries a distinct life token under the existing native outcomes
owner. Confirmed capsule destruction cancels only the remote reservation, resets the wait
at home and checkpoints the actor before completing native intake. Retry after a refused
population fence re-fences that cleared actor even when its in-memory trip is already gone.
The cancelled fit's next generation is fixed with that new wait, before freight captures
it; a later refused home draw cannot advance the token underneath a current loss notice.
Completed capsule outcomes compact after their wreck lifetime without waiting for the
original ship's still-unfinished recovery; repeated capsule losses retain no permanent payload history.
The latest `fetchedShip` receipt lets ordinary clone recovery adopt the remote issue after
the fetched pilot returns home, without another home-stock draw. These add no row group,
schema revision, migration or stock grant. A deadline queue retains active movers only;
the existing fetch wave rebuilds it after load.

The existing `npcRuntimeState` table registers five row groups: `capsuleerPilotsV1`,
`capsuleerHoldsV1`, `capsuleerGroupsV1`, `capsuleerOutcomesV1` and `capsuleerSafeReturnsV1`. Records include the world epoch,
stable pilot identity, original issue token and
generation, frozen clone home, continuation and next deadline. Startup loads these records once;
ordinary ticks drain bounded deadline queues. Migration adopts existing grounded and recovering
pilots without recording another death or granting stock. Unresolved station homes or custody
leave an explicit blocker.

Recovery keys carry an owner namespace (`LU`), world epoch and actor ID. Private
character identities are durably prepared before adoption. A legacy recovery
key containing the presentation character ID is forwarded with a durable rekey
fence, preserving its original loss, hold, home, continuation and custody receipts.
Native prepared/confirmed outcomes also have a pilot-life index: pending destruction blocks
historical-fit return and boarding for exactly the original owner, epoch, pilot, token and generation.
Shuttle/courier/trader exchanges persist their intent on the existing flight row and rebuild the
berth/deadline indexes once at startup.

A loss checkpoints intent before settling the original finite fit. Task holds checkpoint the
release intent, apply it through the task owner, then record the one-hour deadline. Native outcome
confirmation requires original hull removal and persisted wreck cargo. Native
destruction retries resume the prepared intent before allocating a wreck or
rolling drops, including after a preparation rollback. They use the canonical
wreck and frozen inventory; completed replays preserve later looting and expiry.

Completed native outcomes retain their full payload until both clone recovery
and wreck lifetime finish. Their indexed deadline then replaces the entity,
inventory and continuation payload with a once-only tombstone. Cold startup
iterates saved rows once without cloning the whole history and indexes only
active or not-yet-compacted outcomes. Ordinary pulses visit bounded due rows;
they do not sweep the world. `capsuleerOutcomeRetention.test.js` measures 1,024
losses and compaction across separate cold standalone processes, using real
durability fences without the test-only whole-table fingerprint overhead.

Noncombat returns freeze native condition, fit and cargo under an epoch/pilot/generation/entity
and projection UUID key before any deletion. Each return has permanent credit proof keyed by
its operation and fingerprint inside the original issued-fit custody row, committed atomically
with home stock in both faction and legacy ledgers. Later display receipts cannot replace that
proof. Freight returns settle the original carrier's debit portion directly at home without a hold.
The pending intent fences its pilot and issue against reattachment, departure, boarding and every
materialization path. The old hull stays paused, with its controller and module cycles quiescent.
Frozen equipment and cleared cargo checkpoint while the original projection remains owned;
scene, controller and backing inventory removal then flush before docked population and completion.
A failed final fence still blocks departure even when the old hull is already gone. Ordinary owner
work retries at most 16 due returns within its time budget; pilot/issue indexes and the due queue
are rebuilt once on load, with no history sweep per tick. A complete read builds a replacement
index before publishing its loaded epoch; a refused or partial read remains an error and the
next ordinary query retries it. Replays match the original projection
UUID and never change a newer live hull or its pilot/cargo snapshot. Completed returns
retain a small tombstone without inventory payloads. Pending returns exclude combat destruction,
including an active frozen intent whose first durable write was refused. Combat lookup and
departure use that same active ownership. Preparing it again reuses the frozen intent rather
than capturing changed cargo. Pending combat excludes safe return. Startup iterates return records once, including their
entity ownership when a legacy native row lacks tags. `livingSafeReturnPersistence.test.js` uses
25 cold SQLite processes to interrupt after stock credit, finish population/native removal,
replay reused IDs, and recover overlapping prepared/completed returns in both stock backends
without another item, hull, loss or hold or a change to a newer projection. The existing mining custody table settles
tracked ore as delivered under the same return ID and a synchronous fence, without calling its
ordinary stock-credit callback. Its restore and pruning paths therefore cannot write off the
returned holding. Other live LU holdings remain with their native owner during mining restore.

A return from an older build can overlap a confirmed combat loss. An uncredited intent completes
as `combat-loss` only when the exact owner/epoch/pilot/token/generation/entity outcome confirms
native removal and the original fit identity matches. If stock already records a loss, its settlement
must name that outcome. A refused fit-loss write does not retain the obsolete return hold: the
ordinary recovery owner still settles the original fit before boarding. The return cannot credit the
frozen wreck cargo, restore equipment or change the recovered pilot. If its permanent credit
proof already matches, both stock backends acknowledge that replay even after the fit is lost
or otherwise settled; actor, hull and fingerprint checks still apply, and any new credit requires
an issued fit. Confirmed-loss acknowledgment skips projection even while stock settlement retries;
a stale population checkpoint naming an already lost fit cannot restore it. Missing hulls,
elapsed time and a newer generation alone never authorize a loss.
Confirmed removal also permits reconciliation during startup, before outcome intake resumes;
an unconfirmed destruction still blocks return. `livingSafeReturnLossSettlement.test.js` proves
startup resume, delayed settlement and stale lost-fit population in both stock backends.
`livingSafeReturnRecoveryWorld.test.js` refuses the first write, credit, population fence, native
removal and complete/partial index reads, then clears each fault and drives ordinary owner and
departure work until the same pilot flies with conserved cargo and fit custody. Its combat case
retains wreck inventory, the recorded loss and the new finite replacement through the existing
one-hour task/group hold. Separate cold cases cover credited and uncredited losses in both ledgers.

Native removal fences keep SQLite's localized dirty-row diff even when transient rows exist.
`gameStore/transientRows.js` indexes only exclusions inside a stored row; whole-row and ancestor
markers use the existing marker set. A touched row is filtered without cloning unrelated native
tables. Marker replacement, prefix deletion, root reset and durable-to-transient changes update
the derived index and dirty keys together. Root/group writes keep the full diff, and the original
transaction, outbox and synchronous fence still own durability. The permanent production-path
probe (`nativeSafeReturnRemovalCost.test.js`, with only the test mutation detector disabled)
measured 128/512 unrelated ships: 512/2,048 unrelated rows serialized before, zero after;
four full table diffs before, four partial diffs after. Same-host fence times were 2.95/6.81 ms
before and 2.02/2.35 ms after; the structural counts, rather than a timing threshold, guard cost.

Freight jobs freeze cargo per original carrier. Faction transfer portions record loss, delivery
or return inside the original source debit, with receipt and stock mutations in the same
transaction. At origin, returned goods are held custody for one hour before a receipt releases
them into available stock. Ordinary market freight uses its existing stock-adjustment receipt
with a distinct origin-return operation ID. Saved survivor hull cargo is stripped only after the
return receipt; goods for other shipments and fitted ammunition are retained. One return pulse
visits at most 64 indexed ordinary jobs, with a rotating cursor even if every job is pending.

Tests inject interrupted source writes, transaction boundaries, lost market replies and final
completion writes. The ice destruction persistence test also reconstructs in separate processes.
The wider capsuleer and freight tests reconstruct factories and durable rows in one process;
those are not evidence of a full all-owner server restart.

### Multi-role mining equipment and refits

`miningKitMigration` freezes the first upgrade's eligible pilot cohort in the universe metadata
before stock initialization. Later eligible growth uses the existing genesis entitlement; a
retirement replacement receives no new allowance. Mining-kit credit receipts carry authority
`living-universe-mining-kits` and a permanent actor/family token. They remain after equipment is
used or destroyed, so rebuilding a ledger or restarting cannot grant another set.

Actors save `miningFits` pointers and `miningFitRole`. A whole-wing or boarding-pilot refit saves
`miningRefitIntent` before touching stock. Its old and new issue tokens identify every package.
Returning old packages and reserving/issuing new ones share the faction transaction. Actor and
wing projections are saved with the intent still present, then its removal is checkpointed.
Startup replays pending intents before orphan-issue reconciliation. Failure at any boundary
keeps departure held. Refits grant no hulls and do not reset S1, ammunition or material receipts.

The one-time free barge for an existing above-entry miner in the wrong tier hull is a single credit of
its tier's complete ore fit, written with permanent token `pilot-mining-barge:v1:<actorID>` and
authority `living-universe-mining-barges` in the same ledger write, so the credit and its receipt
are durable together: a crash leaves both or neither, and the next boot either repeats the grant once
or sees the receipt. An unresolved fit or home writes nothing and is retried. The receipt outlives
the barge, so use, loss, restart or a world-epoch change never refills it.
Specialists receive a Mackinaw, including those still in Skiffs. Existing Hulks are excluded and
keep their old profiles until loss; loss recovery and factory demand then use the Mackinaw fit.
The ordinary atomic refit returns the old hull to home stock as a spare.

Faction invention source copying freezes a native station installation quote on the job.
Its `installationReceipt`, faction-wallet debit and treasury tax sink checkpoint together before
the copying deadline is activated. A refused checkpoint retains the in-memory paid after-image
and holds the job; a cold restart sees either the intent before payment or the complete debit
and receipt, so re-fencing never charges twice. Insufficient cash keeps the original and worker
reserved and reports the required cost in `lastError`. Existing running jobs are grandfathered.
Recorded `industryT1AccessGrants` freeze each faction's existing advanced-product factory
permissions once, granting design access without stock or ISK. Catalog upgrades retain these
receipts and unfinished paid copying jobs, their locked originals and assigned workers.
The grant is a startup fence before pilot publication; a refused durable save holds startup
at that fence and does not replay completed stock preparation. Receipt reads replace later
factory/catalog scans. Before-grant counts include unadopted real faction library originals.

### One-time Manufacturer salvage and pirate originals

The owner's 8 October 2026 salvage allowance uses the starting-stock pass for both
new and existing worlds. `factionStartingSalvageByID/<factionID>` freezes all 60
published types, names, quantities and Manufacturer workplace addresses. Both
station credits, faction balances, custody and this permanent receipt share the
faction resource transaction and synchronous SQLite fence. The receipt survives
activity-receipt pruning; depleted stock, changed workplaces and restarts cannot
reopen it. The bill's `creditCorporationID` names the faction's registered custody
owner, which books the permanent `credited` operations; workplace employers still
name their destinations. Ordinary conservation readers count each faction balance
once and the participating corporations' source and consumption operations once.
Creation and upgrade use the same identity. The cold-process tests kill
the writer inside the outbox and stock transactions, recover pending intents and
simulate a lost successful flush reply without duplicate or half grants.

Pirate BPO genesis reuses the corporation receipt family without changing the
empire revision. Its first manifest excludes real originals already held by that
pirate corporation. Receipt metadata freezes the missing-only bill and actual
owned station. Inventory and receipt commit together; retry replays that bill to
finish any missing native blueprint states. It does not derive a shorter manifest
from inventory that committed before those states. A repaired grant invalidates
the holdings cache even when the item grant itself was already receipted.

## Manufacturer idle evidence

Each `industryPilots` row stores `idleReason` and `idleSinceMs`, also exposed on
`/industry`'s `detail.manufacturers` rows. The factory scheduler records workplace
refusals during its existing candidate passes and associates active jobs with their
actual Manufacturer. Research collection departure/return receipts supply travel.
The read model only copies evidence. Scheduling and gameplay gates are unchanged.

The codes mean:

- `WORKING`: this Manufacturer has a running manufacturing, copying, research or invention job.
- `NO_INPUTS_AT_WORKPLACE`: a wanted line lacks its inputs at this workplace.
- `NO_FREE_SLOT`: a required worker, product-line, faction copying or global job limit is occupied.
- `AWAITING_DATACORES`: the scheduler's invention attempt lacks local datacores.
- `NOTHING_TO_BUILD`: the evaluated workplace has no remaining eligible work.
- `TRAVELLING`: this Manufacturer is on an owned research collection trip, even if an installed job continues.
- `AWAITING_SCHEDULER`: no decision yet, a production cooldown, or work left behind the pulse start budget.
- `AWAITING_BLUEPRINT`: a required copy/original or supported invention chain is unavailable or already being prepared.
- `JOB_PENDING`: an installed job awaits reservation/payment confirmation or output settlement.
- `NOT_SCHEDULABLE`: an existing identity, employer, workplace or research reservation rule excludes the worker.

A worker's own running or pending job takes precedence over workplace refusals;
travel takes precedence over remote work. For an idle worker, the scheduler's
highest-scored remaining line explains the workplace. Unvisited regions retain the
last recorded refusal; finished work is cleared to `AWAITING_SCHEDULER` until reviewed.
`idleSinceMs` is a Unix timestamp in milliseconds and changes only on a state change.
It stays `0` when the entry time is unknown, including old saves' first observation;
actual job/trip start times may supply a known entry. `idleReasonObserved` is the
internal receipt distinguishing an observed state from old-save defaults.

No schema bump or world migration is needed. Old rows default to
`AWAITING_SCHEDULER`/`0`; existing fields remain. The old #244 blocker is replaced
by the recorded code (or `null` for `WORKING`), without changing eligibility flags.
