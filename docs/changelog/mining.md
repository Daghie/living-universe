# NPC mining

Everything the NPC mining chain does, from a laser cycle to ore landing as spendable
stock on a corporation dock. Four pages, joined because each one re-explained the same
chain to say which part of it it was about.

## Belt rocks kept across a restart, 2026-11-29

The start-up belt reset (`asteroidBeltStartupReset`) drops every saved belt rock, and the Living Universe
start-up then writes the same rocks back: a slow first save and about a minute of extra writes.
`asteroidBeltBootKeep` (env `EVEJS_ASTEROID_BELT_BOOT_KEEP`) lets the reset keep a saved rock when it equals a
freshly generated one on every field except `updatedAtMs` (ore, size, full amount), for belts with a kept
version-2 generation. Mined, half-mined, other-generation and generator-changed rocks are dropped and refilled
as before. `off` is the stock drop, byte for byte (the rollback). `duty` keeps only the rocks of the Living Universe
duty belts. `all` keeps every qualifying rock; belts visited before a restart then show full rocks to NPC
mining missions and wings right away. The default is `all` (owner decision, 29 Nov: visited belts stay visible);
the installer step `tools/lu-update/set-belt-keep-all.py` sets it in existing worlds. Each boot logs `[BeltKeep] mode=.. kept N, dropped M in Xms`. Test: `portBeltBootKeep.test.js`.

## Ore anomalies for ordinary wings, 2026-11-14

`livingUniverseOreAnomalyMiningPercent` (0-100, env
`EVEJS_LIVING_UNIVERSE_ORE_ANOMALY_MINING_PERCENT`) is the share of ordinary NPC ore trips
that go to an ore anomaly instead of an asteroid belt. The schema default and the checked-in
`config/xeve.json` are both 0, so the feature is off until an operator turns it on. At 0 the
saved anomaly records are never read, and belts, ice, gas and full holds behave as before.

With the setting above 0:

- **The roll.** One roll per trip, from the flight ID and trip number, so it is stable across
  restarts. A trip that rolls an anomaly but finds none it can use goes to its belt.
- **Which sites.** Only cosmic anomalies every pilot sees without probes. Signatures, pirate
  home-backup deposits and the old artificial moon fields are never chosen. An anomaly whose
  authored defenders are still alive is skipped, and a reservation for one is dropped at
  departure. An anomaly with no authored defenders has only the system's ordinary rats, which
  miners treat as they do in a belt.
- **Sharing.** An anomaly trip saves its site with an `oreAnomaly` mark. A marked site holds one
  wing and up to five solo pilots, counted separately. Every other site keeps one owner: belts,
  ice, gas, expedition and pirate sites are unchanged.
- **Mining orders.** A wing filling an ore order may take an anomaly, but only one that holds
  the ordered ore.
- **On grid.** On an anomaly each miner takes a free rock before sharing one, because the rocks
  sit tens of km apart, and a wing with a full hold stops and faces home until it warps off.
  Both apply only to anomaly trips.
- **Unwatched systems.** The choice reads saved site records and the ore comes out of saved
  quantities, so a player who warps in later finds the reduced rocks. The site list is read
  once per system per scheduler pass.
- **LU Monitor.** A wing working an anomaly shows "(Anomaly)" beside its mining status.

Known limits:

- An anomaly mined empty in a system nobody is in stays listed until a player loads the system,
  so its replacement does not rotate in meanwhile.
- A trip chooses and seeds its belt before the anomaly roll, and an anomaly is only considered
  when a belt is free. A wing waits when every belt is taken, even if an anomaly is free.
- A wing reduced to one ship counts as a solo pilot for the sharing rule.

## Finished order credit and the fill-or-stop switch, 2026-11-10

An empire ore order (#330) is credited when its miner docks and settles: the mission adds
the units of the ordered ore, closes, and closes the economy demand, which left the open
request list. The miner's trip record is then released, so the Monitor only had the
escort's copy, which always read 0 delivered. Now the escort's copy gets the same
delivered units when the miner settles (only while it still belongs to that order), the
closing demand keeps the mission's delivered units (`deliveredUnits`), and the Requests
block carries a separate `finished` list: completed mining orders closed in the last
24 hours, newest first, up to the per-kind limit, with requested and delivered units.
Delivered is not capped at the order, so a full hold shows as, say, 884 of 100. These
rows are in no open, unassigned or blocked count. A completed demand is kept in the
economy table for those 24 hours (`COMPLETE_DEMAND_KEEP_MS`); failed, lost and expired
ones are still pruned after 2 hours. A finished row lasts for its whole 24-hour window,
also when a new order for the same corporation and ore opens (each finished order has its
own ID, #436); the new open row still shows the last delivery in its "last delivered" line (#297).

`miningMissionsStopAtOrderedAmount` (`config/xeve.json`, `miningMissions`) is the parked
owner choice. `false` (default) keeps the decision below: the wing fills its hold.
`true` times the wing's belt work for the units the order still lacks (the same sizing
pirate supply trips use) and ends the work, without hopping to another belt, once the
wing holds the ordered units of the ordered ore. Short of the order it still hops for
the rest. Idle and pirate trips always fill their holds.

## Request credit after a belt hop, 2026-10-24

A wing keeps mining until its hold is full (owner decision: it does not stop at the
requested amount) and hops to another belt, even in another system, when the first is
spent. A wing that met its escort at a rendezvous now follows its saved belt legs for
that hop (miner and escort), instead of the meeting road, which forgot the new belt and
left the pair parked outbound until the three hour limit. A wing recalled while it is
still travelling to the next belt closes the cargo record of the belt it finished, so
the order is credited with that ore and home duty does not mine into it. Ore beyond an
order already counts toward the faction's shortage (home stock, unrefined deposits and
open orders), so no new order is raised for it. When no belt carries a requested grade
(II/III-Grade ore, enhanced or richest moon grade), the order takes the plain grade of
the same ore, if the faction may mine it. Its quantity rises by the native yield
difference for the shortage mineral, rounded up to whole refining portions. Prior
deliveries keep their credit; unrefinable rare remnants do not cover the mineral
gap. The mission and request rows retain the original grade name, type and units
in `gradeFallback` alongside the plain grade and adjusted units for the Monitor.
An order saved before this update recovers its shortage mineral from its open
economy demand when it falls back; no world migration or new polling is needed.

From the second hop on, the new saved legs no longer include the road the wing is
parked on, so the territory check held miner and escort in that system every minute
and they never took the road to the next belt, nor home at the three hour limit. A
parked wing now takes its next road when that road is legal for its trip. Wings
already stuck this way in a saved world leave on the next check, or go home at
their three hour limit.

At the three hour limit a wing whose off-grid ore could not be settled yet (its
save still queued) used to ask again every tick and never left its belt, while its
escort went home alone. The wing now leaves with its escort at the limit and settles
that frozen ore at its home dock before the order is credited, even if the belt's anomaly
has expired meanwhile; an escort never
leaves while its miner's return has not started. Wings stuck this way in a saved
world leave at the next check.

After a restart the mining orders started before the world had loaded its ships,
read every miner as lost and went back to planning still holding it, so the ore that
miner later brought home never counted on the order. Orders now wait for the world to
load. An order still holding a miner follows it again while its trip is under way, or
counts its finished delivery once and lets it go; a miner that no longer exists is let go.

## Empire request execution, 2026-10-20

Basic-ore requests book an ordinary home miner whose return berth is the requested
hosted base, retaining the ordinary claim path's existing entry-tier eligibility.
Rare-ore and ice bookings retain their experienced/specialist selection. The
ordinary claim uses the booked wing's permitted routes and selects the surveyed
belt even inside the same system. An earlier duty receipt or empty-belt result
cannot finish the new order. Once its new native mining cycle starts, the order
waits for that cycle and its real cargo handover instead of cancelling a slower
wing after 30 minutes. A wing waiting for departure keeps the existing timeout;
source refusals and confirmed losses still replan.

An escort entering the miner's system retains its meeting road while finishing
its last gate transit and forming at the common point. Both wings must arrive
before the mining-road handoff. Finished expedition rows remain history for their
receipt collector and cannot control ordinary ore, site continuation, geography
or the former escort. This prevents a completed trip reopening as a seventh
request beside six real trips. A legacy escort row superseded by a later journey
is cancelled without changing the current journey or its ships.

Regression cases cover the incoming gate transit, booked-base route selection,
stale receipts, long home trips, six active trips beside ordinary continuation,
and a later traffic escort. Accelerated world cases use native finite mining,
hosted-base stock receipts and the scheduled territory gate. Played-world
acceptance remains with the owner; these changes are not installed by the worker.

## Pirate supply without trip caps, 2026-10-14

The owner chose to remove the two-start dispatch cap, four/six-wing faction cap
and twenty-wing worldwide cap. Existing ore crews can take all eligible supply
trips, subject to supplied escorts, free finite sites, legal routes, gear and
current shortages. This adds no escorts, miners or pilots.

Planning still runs once a minute, returns at most sixteen origin lists and eight
offers per origin, and dispatch tries eight supply choices before eight domestic
fallbacks per wing. Source ordering and one wing per belt or separate site remain.
Saved trips and pending deliveries retain their owners and receipts.

The owner accepted the measured escort waits and mineral mix on 14 October:
more ore and Tritanium and earlier headquarters supply, with slower Guristas
Morphite supply and fewer Angel wings at home. Monitor shows active counts and
no trip cap; old capped captures keep their age and are identified as older.

## Mining returns, 2026-10-14

When a mining trip finishes, its lasers, strip miners, ice/gas harvesters,
command bursts and survey scanner stop. Mining drones use the same recall as
hold-full and defense cleanup. Asteroid, cloud and friendly locks, including
pending locks, are dropped before home travel. Hostile locks, weapons and tank
effects stay with the combat owner: an actual fight still holds the ships.

Ore, ice, gas, pirate supply and cross-system site journeys share this departure
cleanup. Their home travel, including a mining escort's return or diversion to
the miner's berth, uses the existing combat hold and its ten-minute release for
a pin with no live combat. The original pin start survives population saves and
reload. Ordinary local duty also finishes work before checking the return pin.
Cleanup visits only the departing wing, its active effects and locks; it adds no
new per-ship scan to the one-second journey tick.

An unfinished noncombat cargo/fit handoff retains its durable custody fence.
The existing bounded recovery queue retries it before population travel. A
persistently refused stock or storage write still needs recovery; elapsed time
does not authorize deleting the ship or crediting its cargo again. The owner
chose to keep this protection: the cargo hand-over wait has no time limit.

## Curse ore anomalies, 2026-10-11

Curse has no asteroid belts, so Angel Cartel had nowhere to mine ore at home. Every Curse system
now holds between 3 and 12 ordinary ore anomalies (375 across the 50 systems: five systems of each
count, drawn once from a saved seed and never redrawn). They replace Curse's three natural ore
slots; every other region keeps its natural rule, and the five Litom backup deposits are unchanged.

- **Quantity.** A system's sites share 65,334,961 m3 (the pooled average of a pirate home system),
  3.27 billion m3 across Curse: 21.8 million m3 per site in a 3-site system down to 5.4 million in a
  12-site system. Each site has 64 rocks.
- **Mix.** The shares other pirate regions have (Pyroxeres 26.4, Kernite 5.5, Gneiss 13.8, Dark Ochre
  13.8, Crokite 15.6, Bistot 16.4, Arkonor 4.2, Mercoxit 4.3 percent of volume, base/II/III grades
  weighted 1.35/1/0.7), scaled to 95%, plus 5% base Veldspar so Angel has local Tritanium.
- **Behaviour.** Real anomalies on the scanner, warpable, minable by players; AI miners read the same
  finite rocks. No safe-from-NPC exemption. They exist without any player visiting the system.
- **Renewal.** Every site that has been mined is replaced by a fresh full site at a new position 24 REAL hours
  (wall clock; time the server was off counts) after it was FIRST mined. A site mined out earlier leaves its slot
  empty until that moment; a site that still has ore is closed and replaced straight away. The first-mined time is
  stamped once and later mining never moves it; an untouched site never expires. A wing on a site that closes is
  treated as for a mined-out site (it moves to the nearest free suitable site, or goes home with its ore); a player
  on the grid keeps the old rocks until leaving. After a long server stop many slots may be due: they are replaced
  16 per pass. A ledger from the earlier online-clock code loads: empty slots refill at once, partly mined ones are
  stamped at the first look. The clock is one function, `clockOf` in `_secondary/curseMiningSites.js`.

## One mining wing per asteroid belt, 2026-10-07

Ordinary empire mining and pirate ore trips can work several asteroid belts in
the same system. A belt belongs to one wing across all factions: an outbound or
meeting trip reserves its destination before leaving home, and a returning wing
keeps that reservation while still at the site. Ordinary in-system returns retain
the belt until docking; a return across systems releases it after leaving the
destination system or reaching the home berth.

An ordinary wing keeps its deterministic flight-ID/cycle-number belt preference
when free. Otherwise it chooses the lowest-ID free belt in that system with
positive remaining ore compatible with its actual fitted mining channels and
the trip's requested ore. Pirate home and supply trips keep their first eligible
belt preference, with the same lowest-ID fallback. Ordinary choices are reserved
on the saved wing, then consumed when the native duty first needs its mining
manifest (on arrival for unobserved wings); pirate choices live in the saved
expedition site. Restart reuses those choices. Selecting a belt does not start a
manifest clock. No ore, ship, fit or delivery is granted.

Existing generic pirate trips whose old journey anchor differs from their mining
manifest keep working their actual saved belt. That belt counts as occupied;
indexing does not move the wing or its cargo.

The existing wait strings remain `waiting-for-ore-system` and `SITE_OCCUPIED`.
An exhausted or incompatible belt receives no new wing. Separate ore anomalies,
pirate home deposits, older saved moon anomalies, ice fields and whole gas sites
each reserve one wing. Clouds within one gas site share that claim. Native moon
ore shares its ordinary asteroid belt's claim with ordinary ore. These claims
do not exclude a different site or belt in the same system. Existing site access,
ore permissions, skills, fits and escorts still apply. The owner's 14 October 2026
decision removes pirate supply trip caps; the planner search bounds remain.

A wing mines its requested ore until none it can harvest remains there or its
holds are full. Any positive amount of the requested ore merits the trip. When
that source runs out, the wing chooses the nearest free suitable belt or site
within its current system, then in neighbouring systems, then farther away in
order of legal gate distance. It transfers its claim before travelling and
continues with the same cargo.
The holds are full when no further whole unit of an allowed material fits. A
wing with less room than one requested ore unit returns; it does not spend its
remaining trip time looking for somewhere to put that same oversized unit.
Ordinary empire ore duty still searches only ordinary belts; expedition and
ice/gas wings retain their existing source kinds. If no suitable free site exists,
the existing partial-load return or authorized ice/gas delivery proceeds. The
existing trip timeout safeguards remain.

Search keeps each trip's existing permissions. Ordinary ore duty stays in its
recorded operating area and own empire highsec; a legacy duty without that area
gains no additional systems. Escorted empire ore requests keep their recorded
reach, at most 32 jumps from home (five for idle requests); moon ore retains its
existing nullsec permission. Pirate home ore stays in its home destinations and
home/admitted transit area. Pirate supply and moon trips retain low/null transit
inside their faction's staging radius: supply mines home destinations or, with
its existing escort, admitted destinations; moon trips mine admitted destinations.
Ice/gas trips retain their existing base restrictions or known-space permissions
and their existing source kinds. Gas keeps its 32-jump departure and delivery
limits; the search also checks the saved delivery destination's reach. An
escorted handoff directs both saved flights
to the same destination and preserves their own return berths.

`_secondary/miningSiteSearch.js` walks reciprocal gates breadth first. A shared
pass examines at most 64 search steps and each wing at most 16: a step checks one
vertex, directed gate edge (including a refusal), or candidate site. The existing
system surveys and fit snapshots are reused inside that pass. Search cursors and
route IDs live only for this search; they keep no ore, fits or candidate catalogs
between passes. While a slice is pending, the wing and escort stay at the cleared
anchor with their cargo and retry after one second. They earn no extra ore there.
Exhaustion or the existing three-hour ore/six-hour ice/gas deadline requests the
existing partial return or agreed delivery; waiting does not extend the deadline.
The fullness check shares the decision's fitted remaining-capacity snapshot.
Untyped ore trips check the fixed spawnable ore catalog against their actual
crystals; that catalog grants no extra source or travel permission.

`_secondary/miningSiteContinuation.js` and `miningSiteRuntime.js` own this source
handoff through explicit dependencies. The saved manifest carries just its current
site and cumulative cargo, not a growing visited-site history. Saved handoff
routes retain just the new outward/home legs and previous home leg, with an
original escort rendezvous or agreed ice/gas delivery leg where needed. Ordinary
cross-system handoffs use the
existing mission journey engine under `miningSiteJourney` with the same saved
mining cycle as owner; that narrow cargo handoff cannot borrow another assignment.
Before travel,
the split store checkpoints the selected site, cargo and pending travel intent;
a failed checkpoint retries after 15 seconds and permits no travel. The existing
finite quantity ledger still debits each completed cycle exactly once. Travel
time contributes no mining cycles. Departure stops mining effects, bursts and
locks on the old rocks; combat and the existing player-presence owner remain.

`_secondary/miningBeltDispatch.js` owns one lazy occupancy index per synchronous
flight-dispatch pass and one index per pirate-dispatch pass. Each visits the
population once, surveys each queried ore system once, groups its surviving rocks
by belt and builds each queried wing's fitted mining channels once. Newly assigned
trips update the index immediately. All derived maps expire at the end of the
pass; no world or resource index is rebuilt for each wing/belt question. A system
with every belt taken skips the ore survey and fitted-channel work. The
ordinary scheduler retains its existing due-flight and time budgets; pirate
dispatch retains eight supply plus eight domestic destination attempts per wing.
Within those bounds, selection visits the queried system's belts and rocks for
each wing, rather than the whole population. Continuation runs only for the wing
at its existing mining completion boundary, never by polling every wing for
depletion. It invalidates only the worked system's compact survey, sorts that
system's free permitted sites once by distance, and seeds only its chosen source.
Each miner's fitted remaining hold room is resolved once for that wing's decision,
then discarded; candidate rocks reuse that result, and later decisions read the
current fit and holds again. Physical expedition completion consumes the native
fleet's existing full/depleted signal rather than surveying wings for empty sites.

`_secondary/asteroidYieldSurvey.js` follows the native ore and offset random
sequence using explicit dependencies exposed by the asteroid service. It skips
visual shell resolution and scene-object construction. Saved rows, including
zero remainders, override prospective identities; the existing moon owner still
reconciles generations and readiness. An unvisited ordinary identity only proves
positive ore for selection. Only the chosen belt reaches the native seeder, which
owns its actual quantities. The survey retains no cache between passes.
The belt's ore weights are normalized once for that synchronous survey. Offset
discovery consumes the native builder's eleven RNG draws without allocating
geometry; native identity and RNG-state comparisons guard that draw contract.
These prepared rows are bounded by that belt's ore subset and discarded when
its survey ends. The small asteroid-service export supplies native inputs to
the secondary survey.
Identical native fit inputs share their channel calculation within the same
pass, keyed by hull, modules, charges, drones, family and skills; changed inputs
produce a different answer immediately. That map is bounded by actors visited
in the pass and discarded with the other pass maps, including after an error.
The existing scheduler stops between wings when its default 8 ms budget or
64-flight limit is spent; remaining due wings keep their queue entries for later
passes. One native seed or fit build remains synchronous, so this is a soft time
budget, not a preemptive deadline.

`miningBeltDispatch.test.js` covers shared claims, departure/return boundaries,
finite compatible ore, separate-site claims, native moon/belt sharing, all pirate supply caps and
one population scan/ore survey for 32 wings beside 5,000 unrelated flights.
`miningBeltOccupancyWorld.test.js` drives the native departure and fitted mining
cycles, exact depletion and unloading, nearest free-site travel, and the real
split-store save/reload between belts. `miningSiteContinuation.test.js` covers
ice/gas field handoffs, generation checks, checkpoint backoff and old-rock cleanup;
`miningSiteGasWorld.test.js` checks real gas depletion and one station credit even
when the request was smaller than the available source. Live evening behavior remains
unverified; this change is prepared for review, not installed by the worker.
`miningBeltSurvey.test.js` checks selected-belt seeding and live mutation reads;
`miningBeltSurveyWorld.test.js` compares native identities in all three security
bands and dispatches 146 of 147 fresh-world wings over budgeted passes without
building unchosen fields. Controlled-clock cases in both world files retain
distinct belts while proving that leftover due wings leave on later passes.

## Known-space ice requests and temporary journeys, 2026-09-27

An ice request can now retain its faction, station corporation, exact raw type and remaining
quantity while a same-faction mining specialist supplies it. Discovery uses the exact generated
dungeon composition for each configured field; the older ice authority composition remains
planning metadata and its Glare Crust, Dark Glitter and Gelidus omissions are reported rather
than copied into live-field discovery. Azure Ice and Crystalline Icicle remain mission content,
not known-space field types. Wormhole fields remain outside this feature.

Discovery ranks available, genuinely ice-capable fleets from their current systems through the
territory-aware gate path. Jump count wins first, estimated travel to the live field breaks that
tie, and system, site, field generation and flight IDs make equal costs deterministic. The chosen
field must be active, carry the requested type and hold enough uncommitted units for the remaining
request. Nearby wrong, depleted, insufficient, reserved or forbidden fields lose to a farther
usable one. Only systems reached by the bounded ranking pass are materialized; definitions never
stand in for physical supply.

The resulting route is a persisted mission journey: supplier base to generated field, field to
the exact authorized destination, then home. No permanent duty route is authored for the field.
Claims name the field instance and rotation, so depletion, disappearance or respawn releases the
old generation instead of attaching its reservation to the replacement. Partial holds create
separate durable deposit receipts and leave the request open. Station credit is idempotent and is
owned by the destination corporation; the specialist corporation remains recorded as supplier.
The live field generation also owns the persisted rock balance: revisiting or restarting the same
generation preserves depletion, while a replacement instance is the respawn boundary. Off-grid
handover records depletion, transferred ice, mining waste and critical yield separately, including
when several miners compete for the final units, so no field debit disappears between the belt and
station custody.

The shipped `config/xeve.json` turns `miningMissionsEnabled` on, so these requests and journeys run
on a stock install. The schema default is off, so a config that omits the key leaves the feature
disabled until an operator sets it.

## Escort defense and belt arrivals

Mission journeys now land inside asteroid fields instead of outside the belt marker's radius.
Lowsec mining expeditions and their escorts select a compatible rock for arrival, using the same
selection as ordinary mining duty. Pirate journeys to a belt approach the marker at close range.
The reproduction previously landed pirates 76 km from the marker and expedition ships 56 km
from the selected rock. It now lands them about 2 km from their respective targets.

Escorts follow the protected ships while idle, with separate following distances. They intercept
visible NPC pirates and belt rats within 100 km before damage is dealt. Recent attackers take
priority, using the victim scene's simulation clock so time dilation does not hide fresh aggression.
Defense orders explicitly enable weapons even when the escort's travel profile has them disabled.
Cloaked ships, warping ships, other grids and neutral players do not trigger interception.
When a target leaves, escorts return to formation rather than pursuing it across the system.

Expedition escorts wait to start their own return until surviving miners nearby enter active warp
or leave their grid. A pending alignment is not departure. Their defense continues while miners
are held at the site; normal warp restrictions still apply to both wings.

Tests reproduce the clock mismatch, distant arrivals, disabled weapons and premature escort return.
A real-scene case checks an initially peaceful escort acquiring a lock and cycling its fitted guns.
A deterministic lookup test runs 100 passes with 10,000 unrelated ships and verifies one local
bubble query per pass, without inspecting those unrelated ships. No live-client playtest was run.

Validation on this branch passed 51 focused cases and 36 world cases covering escort fire,
mining, mission travel, pirate hunts and fleet movement, with no skips in either group.
The full world run had 48 failures from the pre-existing missing `flightFamilies.flightRung`
export, reproduced using unmodified HEAD source. A fleet trajectory assertion also failed once,
then passed on both baseline and changed-source reruns. One world case skipped for missing local
SDE files. Isolated physical verification stopped during fixture generation at the same missing
export, before any verifier ran. These failures prevent a claim that the full branch is verified.

## Lowsec expedition eligibility and limits

Empire request expeditions accept tier 3 and tier 4 mining wings and call the nearest supplied,
unassigned escort of the same faction by legal gate distance, without a meeting-distance limit.
The miner waits docked until the escort enters its system, then both form at a common outgoing
gate before starting their trip. A lost escort on the meeting journey is replaced; if no legal
replacement exists, the miner is released. Once the trip has begun, losing the escort retains
the existing rule: the surviving miner returns home without a replacement. Older saves with
the named `experienced` or `specialist` tier remain eligible. Idle trips still select tier 3
and a local escort.

The previous four-expedition limit covered the entire universe, including fleets on the way
home. Four trips from one faction could therefore prevent every other faction from launching.
The limit is now six per empire faction. This raises the maximum for four active empire factions to
twenty-four expeditions while retaining finite ship supplies, escort availability, route permissions
and one expedition per mining site. It does not guarantee that all those slots will be filled.
Demand still depends on resource shortages. Pirate supply retains its separate four-wing limit,
or six while measured supply is behind use, and its existing meeting step.
These are code and fixture findings, not a census of the played world's current shortages.

Assignment selection builds flight and corporation indexes once per claim and discards them
afterward. A deterministic fixture with 201 miners and 1,500 unrelated flights reduced flight
table enumerations from 205 to one. The next claim sees changed assignments and newly available
escorts. No whole-world index is rebuilt per miner candidate.
An occupied destination is prepared once per claim, rather than once per eligible miner.
Nearest-escort searches share 512 node/edge visits per dispatch timestamp and retain at most 64
origin trees; an unfinished search waits for a later pass. Saved flight rows retain the pair,
meeting point, waiting miner and travelling escort across restart. Escorts cover the miner's
return and become available at its home through native standby, retaining their original berth
and issued ships for another handoff or a cancelled meeting's return.
Existing combat fallback also keeps the assigned escort with the miner through refuge,
reinforcement and resumed travel, or the existing one-hour cancellation and return.

## Stationary mining, drones and cycle accounting

Living Universe miners approach to 5 km from the asteroid surface, point toward their return
anchor and stop. A roaming pirate on grid triggers retreat to that anchor, including while the
fleet is fighting belt rats. Stopping does not grant an instant warp: normal warp restrictions
still apply. Belt rats can select miners; miners recall their mining drones, lock the rats and
launch their carried combat drones.

Ore doctrines now carry mining drones alongside combat drones within their hull limits. Ventures
carry one of each; barges and exhumers carry separate flights. Ice miners retain combat drones.
Native mining drones deposit into the same ore custody as lasers. Orca wings use their fitted
command bursts on grid; the off-grid foreman multiplier shortens laser cycles, not drone cycles.

Virtual mining settles complete fitted cycles when a fleet becomes visible or departs, using
the actual module durations rather than a fixed 30-second assumption. Each pilot's hold and the
belt's depletion are updated together through the existing durable mining transaction. A retry
keeps the original allocation, and materialized ships receive the earned cargo. Fractional virtual
cycles survive repeated handoffs; time spent mining physically is excluded from virtual accrual.
The departure estimate uses remaining hold capacity and fitted yield. Physical miners return when
their holds are full; depleted belts and the existing safety deadline also end the trip.

Unobserved fleets do no cycle simulation or fit reconstruction between deadlines. A focused test
visits 500 virtual fleets for 100 ticks and verifies zero mining/fitting calls. This measures idle
dispatch work, not the cost of hundreds of simultaneous settlements or a played server.

Focused tests cover stationary orders, pirate retreat, belt-rat admission, drone ore delivery,
Orca cycle reduction, incremental settlement/retries and cargo on arrival. No live-client playtest
has been performed. Full-world validation on the requested base is blocked by its missing
`flightFamilies.flightRung` export; the mining-focused world tests run independently of that planner.

## Mining arrivals and ore fleet spacing

Investigation of the Alikara Venture and Retriever report, 2026-09-16, based on
`consolidation/lane-perf-and-tests` at an earlier commit.

### Reproduced problems

- Duty warp destinations added the belt marker's radius and another 26 km.
  The reproduction landed a miner 76 km from the rock. Materialization used
  the same geometry with another 8 km. Both now choose a remaining compatible
  rock in the assigned belt and arrive 2 km outside that rock.
- A fleet becoming visible inherited the virtual trip's deadline. It could
  spend the remaining time approaching, then leave empty. Materialization now
  gives it the configured physical mining window, normally five minutes.
- Population placement balanced mining load but allowed multiple ore fleets
  per system. The live monitor listed four ore fleets assigned to Alikara.
  Placement now caps ore operations at one per eligible system. Ice and gas
  are counted separately. Unplaceable ore fleets are not created.
- Existing duplicate fleets wait at station while another ore fleet operates
  in the system. This takes effect between trips; it does not remove ships
  already in space or automatically move existing fleets to new homes.
- Virtual capacity included ordinary cargo as well as the mining hold.
  Virtual miners now use the mining hold when the hull has one, matching the
  physical capacity policy.

### The seconds-fast fill remains unconfirmed

The live monitor reported a 5,000 m3 Venture mining hold and a 33,000 m3
Retriever mining hold, separately from 50 m3 and 450 m3 cargo holds.
The named doctrines in the local reference data produced the following
deterministic laser-only results, with critical bonuses disabled in the test:

- Venture: 1,200 m3 after five minutes, with 15-second module cycles.
- Retriever: 3,516 m3 after five minutes, with 45-second module cycles.
- Neither produced ore in the first ten seconds or filled its hold in five minutes.

These are doctrine calculations, not a recording of the reported play session.
Virtual ore is credited as a batch at duty completion, so a monitor update can
show several minutes of work arriving at once. That is a possible explanation,
not proof of the reported symptom. No mining-rate multiplier was changed.
The older mining notes' conclusion that the report was explained by belt
crowding was stronger than its arithmetic tests justified.

### Verification

The arrival reproduction failed with `miner lands 76000 m from the rock` before
the change. The population reproduction failed with four fleets assigned to
three eligible ore systems. Both pass after the change.

The new tests also cover materializing one millisecond before the old deadline,
choosing a usable rock instead of a depleted or wrong-family one, waiting at
station in an existing world, and keeping ice/gas independent.

Run from `server/`:

```sh
node --env-file=tests/world.env --test tests/miningDuty*.test.js tests/livingUniverseMinerHold.test.js tests/livingUniverseMinerBeltSpread.test.js tests/miningOffGridAgreement.test.js tests/miningNpcHoldCeiling.test.js tests/miningHullCapacityAudit.test.js
```

The changes have not been deployed to the played checkout or verified in the EVE
client. The active server was only queried through the monitor's read endpoints.

The focused world run passed all 48 cases with none skipped. The final fast lane
passed 2,735 cases and skipped 229 world-gated cases. The full world lane did not
complete: its fleet-trajectory child remained alive after printing five passing
cases, and this session's runner was stopped after more than five minutes. This
is incomplete full-suite verification, not a pass.

## NPC mining hulls wear their employer's paint, 2026-09-16

Every ship slim item has carried a `skinMaterialSetID` since SKINs went in, and the ship entity
factory has always read one off its spawn spec. Nothing on the NPC side ever set it, so every hull
in the game flew in stock colours no matter whose Venture it was.

The SDE publishes one industrial livery per empire and per major pirate faction — Amarr, Caldari,
Gallente, Minmatar, Angel, Blood Raider, Guristas, Sansha — and each one covers the same thirteen
ORE hulls, Venture through Rorqual. `npcShipLivery.js` builds that pairing out of the skin catalog
by material *name*, so a catalog rebuild that renumbers the material sets stays correct, and looks
the answer up from the corporation a hull spawns under rather than its profile. That matters
because the four `ore_mining_*` profiles are all ORE on paper; the corporation is stamped on at
spawn time by the identity overrides, and it is what the overview shows. An Amarr Mining Company
crew therefore reads Amarr and paints Amarr.

ORE and Serpentis have no industrial livery, so hulls flying for them keep stock paint, as do the
crews' Bestower and Badger haulers — no livery covers an empire industrial.

Two places carry the value, because a native NPC is built twice: `buildNativeRuntimeShipSpec` for
the initial publication, and `applyNativeRuntimeNpcPresentation` for the re-stamp when a stored
entity re-materializes after a restart. Nothing is persisted; the livery is re-derived from the
hull type and corporation both times.

**Verified server-side only.** A world-lane case spawns an Amarr-crewed mining Venture and reads
the livery back off the entity, but whether the client renders a material set on a hull the player
does not own has not been confirmed in-game. Gates and player ships both do, and the diamond NPC
mining types share their real hull's `graphicID`, so the pairing the client resolves is the same
one — but that is an argument, not an observation.

## A mining fleet you could not go and watch, 2026-09-15

Three things between "the Territory map shows sixty mining wings" and "you can stand on a grid and
watch one mine". They were reported as two complaints — the teleport does nothing, and the miners
are too fast — and only the first of those turned out to be true.

### The teleport was correct about the system and silent about everything else

`territoryMap.js` sent `flight.currentSystemID`, which is live and right: the runtime advances it on
every route step. The bridge passed it to `/solar`, and `/solar` built its spawn state from
`buildSolarSystemSpawnState(systemID)`, which returns `stargates[0]` — **the same gate, every time,
for a given system**. From that gate a belt is routinely hundreds of thousands of kilometres away,
so "teleport me to this fleet" and "teleport me to a fixed starting point" produced the same view
out of the window.

The seam for the fix was already there and unused: `jumpSessionToSolarSystem` has taken
`options.spawnStateOverride` since it was written, and nothing passed one.
`buildSolarSystemAnchorSpawnState` is the override — any static scene entity in the system, offset
by the same 5 km clearance the station spawn uses, so arriving cannot put a hull inside a rock. It
is not belt-specific, because a duty anchor is a belt today and the generated ice and moon sites are
celestials.

`/solar <system> [anchor=<itemID>]` carries it. The tag form rather than a trailing bare number,
because a system name can legitimately end in a digit and guessing wrong would quietly drop somebody
at the default gate instead of refusing. **An anchor that is not in the destination system falls
back to the system spawn rather than refusing the jump** — a mining wing moving on is the normal
case, not an error, and costing the trip over it would be worse than landing at the gate.

### The belt was never on the wire

`currentSystemID` is true and not sufficient, and the runtime says so itself: a duty route is
station, belt, station *within one system*, so a wing changes belts with no change to its system at
all. The belt lives on `flight.miningManifest.beltID` and the `/fleets` payload emitted
`flightID, phase, activity, homeSystemID, currentSystemID, nextSystemID, routeSystemIDs, routeIndex,
destinationSystemID, materialized, members, ore, roaming…` and no position of any kind.

`duty` is that field, named for the trip rather than the route because the route is the round trip
and the belt is *this* one. Null for anything not mining, so the button falls back to its old
system-level wording rather than inventing a belt.

Being in the fleet's system no longer blocks the button, either. It used to, correctly, because the
system was all it could aim at; with a belt there is most of a light-minute still to go.

### An unobserved wing is not a wing you can watch

Arriving in a mining wing's system is already what stands it up as hulls — `materializeDuty` needs
`getSceneWithPlayers` — but "already" means on some later tick, and materialization is rationed two
a tick across the whole cluster. A wing in a busy system can lose that race for long enough that
somebody who teleported to its belt concludes there is nothing there and leaves.

The panel's teleport pins the flight it sent you to, and a pinned flight is exempt from the **batch**
limit for two minutes. It is exempt from nothing else: the physical budget and the per-system cap
bound what the 100 ms tick is asked to carry, and a panel button is not a reason to spend somebody
else's frame time, so a pinned wing in a full system still waits exactly as it did. The pin lapses
on its own and is swept on read; it is not a lease anything has to return.

### The miners were not mining too fast

Worth recording because it was measured rather than assumed. The per-cycle arithmetic is shared by
all three paths through `computeMiningCycleOutcome`, and the off-grid runner takes cycles from
elapsed time with a `floor()`. An elite Hulk wing gets `floor(300s ÷ 180s)` = one cycle per strip
miner per duty, about 700 m³/min against a live Hulk's 1,300–1,700 — it is running *under* rate, and
throws away the 120-second remainder every trip.
`livingUniverseOffGridActivityTimeMultiplier` is the lever that would change this and is 1 in both
config files.

What produced the impression was the belt, not the rate. **A duty route named one belt for the life
of the world**, authored or `belts[(systemID + belts.length) % belts.length]` for a regional route,
so every wing a system could hold queued on the same rocks — on belts that do not regenerate until
the next restart, the only replenishment being `asteroidBeltStartupReset` at boot.

`chooseDutyBeltID` picks the belt when the manifest is minted, and re-picks on the next manifest, so
a wing that empties a belt moves off it by itself rather than returning to mine nothing. The spread
is a hash of flight ID and cycle number: two wings in one system land differently because their IDs
differ, and one wing moves between trips because its cycle number does. That is deliberately not a
claim registry — at this population, bookkeeping shared between sixty wings would cost more than the
spread buys.

**Four routes are left exactly where they were**, because their anchor was chosen by something that
knew more than this does: a `generatedResourceSite` is one seeded anomaly rather than a field of
belts, `entityIDs` is a mission pinned to named rocks, `yieldTypeIDs` wants an ore another belt may
not carry, and `seedBaselines: false` means the rocks already exist and an unseeded belt will not
fill on demand. The last two are how a lowsec ore expedition reaches its anomaly, and spreading one
off it is `NO_PERSISTED_BELT_RESOURCES` — which is how the guard was found, in the world lane.

The manifest's belt is also what the *physical* spawn uses now. `getDutySceneAnchor` took the route
and therefore the route's belt, so a materialized wing would have orbited one belt while the off-grid
cycle depleted another.

### What this does not do

- **Nothing regenerates a belt mid-run.** The reset is still at boot only, and the spread makes a
  worked-out system take longer to notice rather than making it not happen.
- **Not watched on a played world.** The lanes are green and the arithmetic is the same arithmetic;
  how a real world's wings distribute across a real system's belts over an evening is unmeasured.
- **The pin is two minutes and a guess.** It is sized to outlast a teleport and a look around, not
  read off how long materialization actually takes in a busy system.

Covered by `server/tests/livingUniverseMinerBeltSpread.test.js` (9 cases) and
`server/tests/solarTeleportAnchor.test.js` (6 cases), both world-lane, plus three panel cases
pinning the request that leaves. Fast lane 2963 green, world lane 3185 green with none skipped,
panel lane 678 green.

## Valuable ore moves to the lowsec corridors, 2026-09-12

Phases 1 and 2 of [the lowsec warzone plan](../archive/LOWSEC-WARZONE-PLAN.md). The full account, the
band table and the corridor audit are in [the policy page](../LOWSEC-RESOURCE-POLICY.md); this
entry records what a player meets and why the shape is what it is.

Highsec was the place to mine everything: its static belt assignments included Omber and Kernite,
and the strict ore authority's highsec tier was six Omber and Kernite deposits. There was no reason
to undock into lowsec for ore, and nothing for a pirate to camp. Now a highsec belt is the four
basic families, a lowsec belt adds the mid families, and 53 lowsec systems chosen by gate distance
from a pirate home and from an empire's own highsec always carry the advanced families, the
advanced anomalies, and the only moon ore fields in the cluster. Nullsec is untouched: the plan
asked for concentration, not removal, and removal is a separate migration decision.

The systems are derived, not listed. A region name would have enriched Tash-Murkon's 90 highsec
systems along with its three lowsec ones, so the corridor authority admits individual systems by
raw security and reciprocal-gate reachability, and rejects the rest with a reason the audit tool
prints. Camps are emitted on the lowsec side of each gate only, because a gate shared by a highsec
and a lowsec system is one edge but two very different places to sit.

Moon ore arrives as warpable anomalies rather than moon structures, following Delta0070's design
as repackaged in the MoonOreAnomalies mod. The templates are Living Universe's own: the mod reused
five retired client dungeon identities, and the plan ruled that out. Rarity is a deterministic
weighted pick per system, 16:8:4:2:1 from R4 to R64, so a given system's field is stable across
restarts and R64 is rare everywhere.

Rocks already persisted do not vanish. A highsec belt keeps its old Omber until the belt
repopulates, and an ore anomaly slot holding a now-wrong template is replaced when it next rolls
over. That is the deliberate cost of not touching a played world from a config change.

The old belt table mapped Dark Ochre to Bistot's type ID and gave Bistot no IDs at all, so nullsec
enrichment had never spawned either. The shared family table fixes both. Separately, the mining
mission service handed its authority a module object with no lookup method; every mission had been
failing at planning. It now plans against the effective resource view.

## The mining spine: rows, off-grid cycles and a mission layer, 2026-08-29

`ed85dc3`.

Three tracked items, landed together because none of them stands up without the other two. Read in
order; each one is what made the next honest.

The starting point was a comparison that measured
our mining chain against Dhaginator's C3 and found the yield maths already identical — he pins our
`miningMath.js` by hash and requires it. What he had and we did not was the layer on either side of
the cycle: a reason to mine a particular ore, and a place for the ore to land. The ore-landing half
shipped the day before (the ore custody ledger, below); this is the other half.

### The survey moved item one before a line was written

The item said a Living Universe miner **is** its entity, and for `miningNpcOperations.js` that is
true: `miningFleetStateByID` is a process-memory `Map` of fleet records holding `minerEntityIDs`,
and no entity means no miner.

It is not the only miner in the tree. `livingUniverseRuntime.js` already runs miner **flights**, and
a flight is exactly what the item asked to be built: a persisted row with `PHYSICAL_PHASES`,
`canMaterialize`, `materializeDuty`, `fallbackToVirtual`, per-system and global physical caps, and a
hold that is pushed into spawned ships on materialise and read back off them on dematerialise. The
spine existed. Two things about it did not.

### The hold was the fleet's, not the ship's

`buildMiningCargoOverrides` split the flight's manifest evenly across its miners on the way out, and
`capturePhysicalMiningCargo` re-merged whatever came back. Three miners carrying 900, 100 and 0
units came back carrying 334, 333 and 333. The totals matched, which is why nothing ever noticed.

The hold is per ship now, stored on the actor row and persisted with it. A flight persisted before
this keeps its ore: the holds are seeded once from the manifest by the same even split the old code
would have spawned with, odd unit included, and seeding never runs twice over a hold that has since
diverged. The deposit empties the holds it took, so a delivery cannot be credited again on the next
arrival, and ore captured off a support hauler stays on the support hauler.

`server/tests/livingUniverseMinerHold.test.js` is the acceptance test the item asked for: materialise
then dematerialise, and assert the row is what it was.

### An unobserved miner was mining by estimate

Off-grid mining already worked in the sense that mattered least. `completeVirtualMiningDuty`
depletes real persisted roids through `virtualMiningTransactions.js`, which is idempotent, refuses
to run against a loaded scene, and writes per-roid remaining quantity keyed by system with no scene
anywhere in it.

What it mined was not a cycle. `estimateNpcMiningVolume` built the Dogma snapshot correctly — a
pseudo-fit reconstructed from the stored loadout, which is the same trick Dhaginator's
`profileLoadout` uses — and then computed `cycles × miningAmountM3`. No waste roll, no critical
roll, no clamp against the roid, no clamp against the hold. An observed miner and an unobserved one
with the same fit on the same roid returned different numbers, and nothing said so.

**One function owns the cycle now.** `services/mining/miningCycleArithmetic.js` holds the clamp, the
waste roll and the critical cap, and three callers reach it: the ship-side laser in
`miningRuntime.executeMiningCycle`, the drone lane in `droneRuntime.js`, and the new off-grid runner
in `services/mining/miningOffGridCycle.js`. The rule the item set was "both paths call
`computeMiningResult` and neither reimplements it"; this is stronger, because there is nothing left
to reimplement.

`server/tests/miningOffGridAgreement.test.js` is the agreement test, and it was written before the
off-grid runner was wired to anything. Same fit, same roid, same seeded RNG, and transferred,
wasted, critical and remaining must be identical.

Two things the runner does that the estimate could not:

- **Cycles come from elapsed time, and are capped.** An unobserved miner is not on the 100 ms tick.
  A miner dematerialised for an hour catches up to the cap rather than mining an hour of cycles in
  one frame; the cap is 240 cycles, which is hours of a strip miner's cycle time.
- **The hold is a ceiling.** Capacity is resolved from the miner's own fitted profile, including its
  ore hold, and a hull whose capacity resolves to nothing at all is left uncapped rather than
  clamped to zero — the same judgement the observed path makes, for the same reason.

Several miners on one belt are chained through the same roid state, so two ships cannot mine the
same units and then both be credited for them. The transaction remains the authority on what
actually left each roid: if it accepts less than was asked for, every miner's share is scaled by the
same ratio rather than credited in full.

`estimateFlightMiningVolume` and `buildVirtualMiningAllocations` are gone. Dead code that computes a
second answer is the exact thing this work exists to stop.

### Nothing decided which ore, by whom, or where

A fleet was spawned into a scene and mined what was in front of it. `chooseMineableTargetForMiner`
is good within a grid — distance scored with a claim penalty, so miners spread across roids — and
blind beyond it.

`server/src/_secondary/miningMissions/` is the missing layer, on the secondary-service seam so it
needs no core file edits and every part of it is a factory taking explicit dependencies. A demand
names an ore type and one of three reasons. The layer picks a system that carries that ore
(`miningResourceIntelligence.systemsForAsteroidType`, over the 3,974-system static table), checks
that the belt has a roid of it *right now* rather than on paper, claims the emptiest free miner in
that system, watches the trip, and replans onto the next candidate when a belt turns out empty.
Systems already tried are struck off and never offered to that mission again.

Phase, the system being worked, the tried list and the phase clock are all on disk in one gameStore
table, `miningMissionState`, and a restart resumes every open mission — including the serial, so a
resumed process cannot mint an ID that collides with a mission still in flight.

Two of Dhaginator's rules are deliberately not ours:

- **No single-mission lock.** His authority throws if a second mission is requested, because his 607
  proven missions ran strictly one after another. That is a research harness. Every write here is
  keyed per mission, and missions run many at a time.
- **Our physics, not his timers.** Where he schedules a timer for a warp leg, we have a warp. The
  mission layer claims a miner and waits; the flight machine owns departure, travel,
  materialisation, the cycle and the deposit. A mission that moved a ship itself would be a second
  opinion about where that ship is, and a miner in two places is the failure the seam exists to
  prevent. `miningMissionFleetAdapter.js` is the only thing that touches a ship, and all it does is
  claim, read and release.

**Off by default (on by default since bundle 30).** `xeve.miningMissions.miningMissionsEnabled`, or `EVEJS_MINING_MISSIONS=1` for
one run. It commands real miners.

### What this does not do, and why it is filed rather than half-built

**All three of these closed later the same day.**
[Somebody wanting ore, and a miner able to go and get it](#somebody-wanting-ore-and-a-miner-able-to-go-and-get-it-2026-08-29) is what
closed them; the reasoning below is why they were not attempted here.

The mission layer picks among the duty routes that already exist — one per station system with
belts, so thousands of them across the map. What it cannot do is **relocate an idle miner to a
system that has no miner flight on it**. A duty route is single-system by construction: station,
belt, station. Redirecting a miner across systems needs cross-system duty travel the flight machine
does not have, and building half of it is precisely how a miner ends up in two places or arrives
twice — the seam the item itself flagged as most likely to be got wrong.

Filed on the tracker.

**Drones do not mine off-grid.** An unobserved miner's mining drones contribute nothing, because
ours fly for real and the observed drone lane delivers into a different hold by a different path.
The three call sites share the cycle arithmetic now, which is what makes closing this cheap, but it
is not closed. Filed on the tracker.

**Nothing raises a demand yet.** `requestMission` is the entry point and only an operator or a test
calls it; `livingEconomyProcurement` still decides what it needs without ever asking a miner to go
and get it. That is the other direction of the loop the custody work left open, and it is on the
tracker.

### What was run

Fast lane 852 green, world lane 852 green with none skipped. The full verify suite 54/57 against a
freshly generated database, **no PORT failures** — all three stragglers classified ENV, being the
portrait store and the market daemon, neither of which this work touches.
`go test ./internal/modules/` green, with
`server/src/_secondary/miningMissions/` classified `livingEconomy` and the two new files under
`server/src/services/mining/` covered by the prefix rule that was already there.

**Not measured against a live tick.** No profile of a running server was taken. The off-grid runner
does the same arithmetic the observed path already did, at the same rate, so it should cost what
mining costs — but that is reasoning, not a measurement.

## The ore custody ledger, 2026-08-28

`2e480f8`, `d501bda`, `0d6a806`. Three changes on one day that turned "an NPC fleet mined some ore"
from a volume being returned into a ledger that balances. Read in that order; each one is what made
the next possible.

### Nothing recorded what a delivery contained

A delivery used to be a hold being emptied and a volume being returned. Nothing recorded *what* was
delivered, *where*, or whether the same load had been delivered already.

Ore now carries a manifest from the mining cycle to the drop-off. The server keeps a running total
of units mined against units delivered, by ore type, and a repeated delivery is recognised instead
of counted twice.

No change to how fleets fly or how much they mine.

### A delivery happened whether or not a hauler did

Both NPC delivery paths ran off a stopwatch. A hauler killed in warp still emptied every miner's
hold into the station, and the on-grid support hauler was credited whether or not it reached the
drop-off.

A delivery now needs a ship that is present, out of warp and in reach. A fleet whose hauler died
keeps its ore and asks for another haul later; a support hauler that never arrives flies home still
loaded.

### Ore destroyed with a ship stayed on the books

The custody ledger's **outstanding** total was meant to mean "in a hold, in a can, on a hauler". A
destroyed miner and a shot-up jetcan both took their ore out of the world without saying so, so the
number drifted upward with every combat loss — until a genuine accounting leak and an ordinary kill
looked identical.

Both losses are written off by ore type now, and named in the log. No change to how fleets fly or
how much they mine.

---

## The custody chain, 2026-08-29

Three more, on branch `mining-custody`. The 2026-08-28 comparison against Dhaginator's C3 chain
found that our belt simulation is the harder half and works, and that what he had and we did not is
the layer on either side of the cycle: a reason to mine a particular ore, and somewhere for the ore
to go. These are that second half.

### The ore reached a counter, and the economy bought the same ore off the market

`recordDelivery` credited a running total and wrote a `destinationID` into the delivery record that
nothing read. `miningOreCustody` was referenced by exactly two files — itself and
`miningNpcOperations` — while the living economy, 23,000 lines away, sourced its materials by
placing buy orders on the market. Our miners mined; the economy that needed ore ignored them.

A delivery now hands its manifest to the living economy from inside the same settlement that moves
the ledger, and the ore lands as **stock at the station the fleet hauled to**, as ore rather than
refined into minerals. Veldspar, Scordite, Pyroxeres, Plagioclase, Omber and Kernite are all
procurement input goods, so ore on the dock is exactly what the procurement review is out there
bidding for. Refining it would have credited minerals nobody asked for while the corporation kept
buying the ore its own crews had just brought home.

The credit reuses the deposit path the living-universe miner flights already settle through, so it
inherits that path's durability: an idempotent adjustment token per receipt, a retry every pulse
until it lands, and a quarantine if it can never land. And the procurement review now counts ore
already delivered but not yet credited before it sizes any shortage — the window between the two
used to be a window in which a corporation bid against itself.

What it cannot do: land ore at a station the economy does not model. That is refused and written on
the delivery record rather than rehomed, because crediting it elsewhere would put stock where no
miner ever went. `stockCredit` on the delivery says `credited`, `refused` or `failed`, so "delivered
but never became stock" is a query rather than a silence.

### An NPC miner mined past its own cargo capacity

`availableVolume` started at `Number.POSITIVE_INFINITY` and was replaced only for players. So the
maximum transferable quantity was infinite for an NPC, the normal-yield clamp was skipped, and the
critical-hit bonus was uncapped. The haul trigger did eventually fire — it is a fill *ratio*,
computed from the same overfilled volume, so it fired on a hold reporting more than 100% full.

The arithmetic that answers this correctly had been in the tree the whole time. `getFullState`
computes free volume with a smallest-unit test, so a hold that cannot take another unit counts as
full. It was consulted at five places and every one of them was on the jetcan or on-grid-support
path; the plain ambient mining loop never asked. It asks now, and the two clamps that were already
written engage.

A hull whose capacity resolves to nothing at all — no dogma, no registry entry — is left uncapped
rather than clamped to zero, because a genuine unknown should not stop a miner dead.

### Nothing survived a restart

Fleet records, holds, jetcan records and the whole ore ledger were process-memory `Map`s. Stop the
server mid-haul and the ore, the manifest and the fleet were gone with no write-off: custody had a
careful path for a lost *ship* and none for a lost *process*, and the ledger came back up believing
nothing had ever been mined.

The ledger, the per-ship holdings and the delivery receipts persist to one gameStore table now
(`miningCustodyState`, owned by `service:mining`). On the first mining tick of a process, whatever
the last one was holding is read back and **written off** — an NPC entity does not survive the
restart either, so ore that was aboard one is a loss and the ledger says so instead of forgetting
it. A delivery made before the restart is still recognised after it, so a replay is not credited
twice.

Beside it is one durable row per mining cycle, keyed `entity:module:sequence`, carrying requested,
actual, `sourceBefore` and `sourceAfter`. This is Dhaginator's `law33_c3_mining_transactions` with
every IPC column removed. It asserts the two things ours applied and never checked: the belt lost
exactly what the cycle took plus what it wasted, and what entered the hold was the normal yield plus
the critical bonus and nothing else. His commit *throws* on a mismatch; ours records it and logs it,
because his is a research harness running one mission at a time and ours is inside the 100 ms tick,
where an accounting discrepancy has to become a query rather than an outage. The journal is a ring —
20,000 rows by default — so a long-running fleet cannot grow it without bound.

Three settings gate all of this: `miningNpcEconomyDeliveryEnabled`,
`miningNpcCustodyPersistenceEnabled` and `miningNpcCycleJournalEnabled`. Each off is the old
behaviour, exactly.

### Nothing knew which systems carry which ore

`tools/DatabaseCreator/staticTables/asteroidTypesBySolarSystemID/data.json` maps every solar system
to the asteroid types it carries: 3,974 systems, 36 ore types, 24,071 assignments. It has been in
the tree since the game database was first generated, and one thing read it — `miningVisuals`, in
one direction, system to ore types, to paint belts — with a silent `{}` fallback when it was absent.
So an install with no generated data painted no belts and never said why, and "send a miner where
this ore is" had no answer at all.

`miningResourceIntelligence` indexes it both ways at first read and answers three questions: every
system carrying an ore, every ore a system carries, and the full authorised set. `miningVisuals`
reads through it now, so there is one loader, one cache, and one place that reports the file absent
or wrong.

The load-time count assertions are Dhaginator's and worth keeping — they catch a truncated or
wrong-build file immediately. Two changes in translating them. His third check compares those counts
against counts the file declares in its own header, which is a substitute for the version control he
does not have; we have git, so it is dropped. And his throw at load is a log line here, loud and
once, because a server whose database has not been generated yet should still boot and say what is
missing. `assertLoaded()` is the hard form for a verify script that wants a failure.

**It locates candidates; it never decides what is there.** The static table says a system carries
Veldspar — a property of the system, not of any particular roid. Whether a roid of it exists right
now is answered by the persisted runtime state and the generated site layout. Keeping that
distinction is what stops a miner warping fourteen jumps to an empty belt and reporting success.

## The ledger's two loose ends, 2026-08-29

### A hull with no resolvable capacity was a silent overfill

`resolveNpcAvailableVolumeM3` caps a cycle at the hull's real hold. One case was left
deliberately uncapped: a hull whose capacity resolves to zero — no `generalMiningHoldCapacity`, no
`cargoCapacity`, no fleet hangar, no registry `capacity` — falls back to an infinite hold and mines
the way every NPC did before the ceiling landed.

That is still what it does, and on purpose. Clamping an unknown to zero stops the miner dead, which
is worse than the old behaviour, and the alternative was a number somebody typed. **What changed is
that the gap is no longer silent.**

`miningHullCapacityAudit.js` sweeps every mining-capable doctrine in the registry — 55 of the 656,
found by declared role, by mining profile, and by asking the dogma layer whether a fitted module
publishes a mining amount — and resolves each hull's capacity through the exact chain the cycle
uses, `getNpcCargoCapacityM3ForTypeID` with a zero fallback. `miningHullCapacityAudit.test.js` fails
when the list is not empty, so a hull that cannot answer becomes an authoring error at the moment
somebody writes the doctrine rather than an overfill in flight. All 55 resolve today.

For anything that reaches a belt without going through the registry, `resolveNpcAvailableVolumeM3`
now names the hull type in the log — once per type per process, because an unresolvable hull cycles
every few minutes and there may be dozens of them.

### The journal's write rate is a number now

`recordCycle` writes one gameStore row per mining cycle per module, and the item that asked for it
said the write rate wanted checking against the fast lane before it landed. It was reasoned about
and never measured.

`tools/mining/measureCycleJournalRate.js` measures it against a real gameStore at the shipped
20,000-row ring, through the sanctioned scratch store:

| | Cost | Rate |
| --- | --- | --- |
| While the ring is filling | 0.0046 ms/write | 218,000 writes/s |
| **Steady state (write + evict)** | **0.055 ms/write** | **18,300 writes/s** |
| `listCycles(100)` over a full ring | 7.0 ms | once, on demand |
| `listFailedAssertions(100)` over a full ring | 4.4 ms | once, on demand |

Steady state is the number worth quoting, because the server spends its life there: once the ring is
full every write also evicts the oldest row, which costs twelve times what the write alone does.

Against that, ten fleets of five miners with two modules each on a three-minute strip miner cycle is
0.56 writes a second — **0.03 ms of journal per second of wall clock, 0.003% of one 100 ms tick.** A
hundred fleets on a one-minute cycle is 16.7 writes a second and 0.09% of a tick. The estimate was
right, and the flag to switch it off stays where it is.

**What this does not answer** is a live tick. No fleet was flown; this bounds the per-write cost so
that the remaining question is about scheduling — whether a real fleet's cycles land in bursts
alongside something else expensive — rather than about the write.
`docs/FLEET-SCALE.md` is right that a headless harness cannot stand in for a live fight, and the
same caution applies here.

`miningCustodyStore.test.js` pins the shape rather than the timing: a steady-state write is exactly
one store write and one store remove, whether the ring holds a hundred rows or ten thousand.

### What is still open

**An observed alliance mining wing delivers no ore** — the ledger only moves while nobody is
watching. [Detail](alliance-ai-poc.md#what-is-still-open).

**The economy consumes the ore only through procurement's shortage arithmetic.** Landing it as
station stock means a buy order is not placed; nothing yet reaches for the ore *because* a
manufacturing line wants it. That is the mission layer's half
(`2026-08-28-mining-has-no-mission-layer`).

## Somebody wanting ore, and a miner able to go and get it, 2026-08-29

Four items from the `mining-mission-and-yield` group, closed together. They are the four things
between "the mission layer works" and "the mission layer is part of the economy":

- Corporations whose ore shelves stay thin now ask their own miners, not only the market.
- A mission can send a miner to a belt in a system it is not standing in.
- An unobserved miner mines with its own skills.
- An unobserved miner's mining drones mine.

[The mining spine](#the-mining-spine-rows-off-grid-cycles-and-a-mission-layer-2026-08-29) built the machinery; [closing the economy
loop](living-economy.md#closing-the-economy-loop-2026-08-29) built the blocked-line demand. This is the rest.

### An unobserved miner was mining at level zero

**What was wrong.** `buildOffGridModuleSnapshots` accepts a `skillMap` and
`completeVirtualMiningDuty` never passed one, so it fell back to an empty map and every skill bonus
evaluated at level 0. The observed NPC path reads `entity.skillMap`, built from the doctrine's
derived pilot. The same pilot, on the same fit, on the same roid, yielded less the moment nobody was
watching — and more the moment a player warped in. That is the two-paths-must-agree drift making
miners rows was supposed to avoid.

**Why nothing caught it.** `miningOffGridAgreement.test.js` proved the two paths agree, and passed
no skill map on either side. It compared two untrained miners and was blind to the axis.

**What it does now.** `fittedShipProfile` owns the derivation:
`resolveActorPilotSkills` reads the actor's own list or the loadout's governed closure, and
`resolveActorSkillMap` hands it back as a Dogma map. `resolveActorFittedProfile` was refactored onto
the same function, so there is one place that decides what a pilot knows rather than two.

**What it changes about the world.** Off-grid yield goes **up**, everywhere. Measured on a Retriever
with two Strip Miner I and the industrial-crew doctrine's own level-5 closure:

| | Per cycle |
| --- | --- |
| Untrained (what off-grid was doing) | 169.95 m³ |
| Trained (what observed was already doing) | 296.48 m³ |

A 74 % rise in ore arriving at corporation docks per off-grid trip. This is a world-lane change, and
it has not been watched on a played server — see Open.

**One thing found on the way.** `buildOffGridLoadout` was not putting `groupID` or `categoryID` on
its pseudo-modules, so a `LocationGroupModifier` — a mining upgrade bonusing the Strip Miner group —
matched nothing off-grid. Fixed in the same pass; the trained agreement case is what proves it.

### An unobserved miner's drones mined nothing

**Why it was left.** Our drones fly for real: `droneRuntime` resolves a destination hold, grants ore
to a character location, and runs its own approach and flight. Dhaginator models mining drones as
extra yield channels with an approach delay and no flight. Adding a third yield model would have put
a third answer in a session whose whole point was reducing them to one.

**What it does now.** `droneDogma.buildOffGridDroneMiningSnapshots` mirrors the observed
`resolveDroneMiningSnapshot` without an entity: the same `buildLocationModifiedAttributeMap` call,
the same `ownedEntityTarget` domain rule that stops ship-module skills leaking onto a drone, and the
same two attributes read off the result. The bay is limited the way the launch path limits it —
`maxActiveDrones` defaulting to five, and a hard `droneBandwidth` ceiling.

They are **cycle snapshots, not a separate model**. A drone snapshot carries the same four zeroes
the observed drone lane passes into `computeMiningCycleOutcome` — no waste roll, no critical roll —
and joins the module snapshots in one schedule, so a drone shares the roid and the hold with the
lasers rather than mining beside them.

**Nothing in the world flies mining drones yet.** Every industrial-crew mining doctrine carries
Hornet II and Warrior II, which are there to shoot. The lane is correct and currently unexercised by
the population, which is why this is a correctness fix rather than a yield change.

### A mission can now send a miner somewhere

**Why it was hard.** A duty route is single-system by construction — station, belt, station — and
`flight.routeID` names it. Handing a docked miner a duty route in another system does not move the
ship; it makes the duty machine warp to a belt that is not there.

**What it does now.** The move is two legs and only the first is new. The miner is put on an
ordinary dynamic **network** route from its own station to the destination station, which is the
machinery the freight lane has always used to cross systems, and the duty route is swapped in at the
far end. Nothing new flies anything.

**Arriving once is the whole contract.** `flight.dutyRelocation` records that a swap is owed. It is
written to the flight row, so a restart mid-crossing resumes the crossing rather than the mining,
and it is cleared in the same call that performs the swap — inside `settleAtStation`, the one place
a network flight arrives anywhere. A materialise/dematerialise in the middle of the trip never
reaches that function, so it cannot arrive a second time. The test asserts a second arrival changes
nothing.

**What is refused, and why:**

| Refusal | Because |
| --- | --- |
| `MINER_NOT_BETWEEN_TRIPS` | Mid-cycle, mid-warp, or with a live hull in space — something else is already flying it. |
| `MINER_HOLD_NOT_EMPTY` | Ore aboard belongs to the dock that ordered it, not to the far side of the map. |
| `MINER_CLAIMED_ELSEWHERE` | Another mission has it. |
| `NO_ROUTE_TO_DUTY_SYSTEM` | No gate path between the two stations. |

**The claim is taken before the journey starts** and held for its whole length, and a miner already
crossing for somebody else is not offered again. A claim that bought no journey is released, so a
mission that could not move a miner does not leave it locked.

**The mission layer waits for it.** A relocating miner reports `relocating: true`, and the authority
neither strikes the belt off for a phase timeout nor reads an empty-belt report about a belt the
miner has not reached. The crossing gets three times the ordinary phase timeout — a bound, because a
claim held forever is a miner no other mission can have — and running it out is `MINER_NEVER_ARRIVED`
and a replan, not a belt struck off.

### Something in the world raises a demand

**What existed.** [The blocked-line half](living-economy.md#a-blocked-line-asks-for-the-ore):
a production line short of Tritanium traces it back to Veldspar and files a demand. That is the
sharp, rare case.

**What was missing.** The ordinary one — a corporation whose ore shelves have been thin for a while,
which the market was supposed to refill and did not. `livingEconomyProcurement` computed exactly
that shortage every pulse and answered it only by bidding on the market.

**What it does now.** A `miningStockDemand` stage runs after procurement and calls
`procurement.listOreShortages`, which is the **same** `buildCandidates` computation the review
makes — so `listUncreditedCustodyStock()` is already subtracted and a corporation cannot ask its
miners for ore its miners have already landed on the dock.

**Why it waits, and how it knows to.** Same policy as the blocked-line half, same setting
(`livingEconomyMiningDemandBlockedMinutes`, default 10): a standing shortage is worth a miner, an
instantaneous one is worth a buy order. A blocked requirement already carried an age;
a procurement shortage did not, so `miningDemandWatch` is a clock keyed corporation:ore. It rides
in the meta storage row and survives a restart — without that, every restart resets every
shortage's age and no stock demand is ever raised at all. A shortage that clears is forgotten, so a
shelf that dips for one pulse a week cannot accumulate history until it looks standing.

**It never takes the key a blocked line needs.** Both halves share one row space keyed
corporation:ore, and a corporation is permanently a little short of Veldspar — so a stock demand
holding that key would lock the blocked line out of it for good. It runs after the blocked half in
the same pulse, and an open demand for that key stops it dead.

The reason string is `corporation-stock-for-future-resale`, which the mission authority already
accepts, so an operator reading a demand row can tell "this line is blocked" from "these shelves are
thin" without diffing the quantities.

### Files, and what covers them

| Carries it | |
| --- | --- |
| `governance/fittedShipProfile.js` | `resolveActorPilotSkills` / `resolveActorSkillMap`, and the fitted profile refactored onto them. |
| `services/drone/droneDogma.js` | `buildOffGridDroneMiningSnapshots` — the observed drone snapshot without an entity, bandwidth- and cap-limited. |
| `services/mining/miningOffGridCycle.js` | `buildOffGridDroneSnapshots`, `buildOffGridYieldSnapshots`, and the group/category fix on the pseudo-fit. |
| `livingUniverseRuntime.js` | `relocateMinerFlightToDutyRoute`, `completeDutyRelocation`, the skill map into `completeVirtualMiningDuty`, the new stock-demand pulse stage. |
| `_secondary/miningMissions/miningMissionFleetAdapter.js` | Claim in-system first, otherwise claim and send. |
| `_secondary/miningMissions/miningMissionAuthority.js` | Waits out a crossing instead of blaming the belt. |
| `livingEconomyProcurement.js` | `listOreShortages` — the ore half of the review's own shortage. |
| `livingEconomyMiningDemand.js` | `raiseStockDemands` and the standing-shortage clock. |
| `livingEconomyState.js` | `miningDemandWatch`, `miningStockDemandsRaised`. |

Covered by `miningOffGridAgreement.test.js` (17 cases, 8 new), `livingEconomyMiningDemand.test.js`
(15 cases, 5 new), `miningMissionAuthority.test.js` (24 cases, 7 new) and the new
`livingUniverseMinerRelocation.test.js` (8 cases, 3 world-lane). Fast lane 962 green, world lane
962 green with none skipped. `livingUniverse` 10/11 and `livingEconomy` 16/17, both stragglers the
documented ENV ones.

### Open

- **The 74 % off-grid yield rise has not been watched on a played world.** It is a measurement of the
  arithmetic, not of the economy's reaction. More ore per trip lands at corporation docks, and what
  that does to reprocessing throughput and to the market's own ore prices is unmeasured.
- **Mining drones were added later**; see [stationary mining](#stationary-mining-drones-and-cycle-accounting)
  for the current doctrine and coverage limits.
- **The stock-demand stage has not run on a live world either.** Whether a real world's ore shelves
  spend most of their time inside the 15 % shortage ratio that makes a procurement candidate — and
  therefore how many demands a pulse actually raises — is unknown.
- **A relocation is bounded at ninety minutes and nothing measures how long one really takes.** The
  multiplier is a guess sized to be generous rather than a figure read off a crossing.

## The mining-support verification was measuring the wrong hold, 2026-08-26

`verifyLivingUniversePhysicalBehavior.js` was the verify suite's only PORT failure — the one
classification [docs/RUNNING.md](../RUNNING.md#the-verify-suite) tells you to act on. `jetcansCreated`
sat at 0 where it expected 1, and it was listed as untraced since the NPC module FX fix.

**Nothing was wrong with the mod.** The script was wrong, twice.

### Two hold sizes that used to be the same number

The script filled the miner to **27,500 m³** — `getNpcCargoCapacityM3ForTypeID` with no skill map,
which by its own contract returns the literal SDE base. The jettison gate measures the *entity*, whose
17 authored skills lift its ore hold to **33,000 m³**. So the hold read 5,500 m³ short of full, no
miner ever jettisoned, and no can was ever created.

Filling the hold the gate actually measures produces **two** cans, not one, because
`DEFAULT_MINING_JETCAN_CAPACITY_M3` is 27,500 — exactly this hull's *unskilled* hold. The two numbers
coincided when the assertion was written, and authored mining skills pulled them apart. **A full hold
no longer fits in a single jettison**, in the harness or in play. The script asserts both cans out and
both collected.

### A lock the harness could never see expire

The script clears the hauler's tractor reactivation lock between cycles. That lock is stamped against
the scene's sim clock, and a harness that kills the tick and advances only its own `now` never sees it
expire — which presents as the hauler collecting one can and abandoning the second, and is only ever a
fake-clock artefact.

### Result

Suite at **51/54**, the three remaining all ENV or TEARDOWN.
