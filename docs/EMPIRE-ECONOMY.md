# Empire supplies and outpost logistics

The five specialist employers share ownership of their empire's resources. Every
available item is held at a specific station. Ore dropped at a mining outpost stays
there until a hauler delivers it to industry. Manufacturing consumes local inputs
and leaves its output at the factory. Patrol, escort and defence bases must receive
their ships and fittings before pilots can draw them. An empty local shelf grounds
a replacement even when another base has the complete fit.

This applies to the registered specialist employers and the audited outposts from
[Empire territory](EMPIRE-TERRITORY.md). It does not increase the ship-pilot budget.
New industrial workforces use the authorized industry bases; already saved workers,
jobs and real inventory retain their identities pending the preservation migration.

## Ownership and custody

All nine factions use [mineral reserve and sale policy](MINERAL-RESERVES.md).
Strategic floors are shared across authorized bases and overlap their three online
days of working supply plus recovery fits. They block selling; factories may spend
them freely. Delivered advanced and moon ore is refined too.

The shared ledger distinguishes available items from reserved fits, issued equipment,
consumed production inputs and physical transfers. Reserving removes items from
availability immediately. Issuing does not debit them again. A return credits once;
a loss records custody as lost and cannot subsequently become a return. A production
job's input debits and its output credit have separate durable identities.

Each outpost has its own faction/station/item balance. Reservations validate every item
before committing any change. Balance rows and custody rows commit together in the
world-owned SQLite table. A failed durability fence cannot be treated as a successful
retry. The source job or deposit is checkpointed before its stock mutation, so a
restart retains the identity needed to replay the handoff.

Access requires an authorized highsec base in the employer's faction. A mining outpost serves
mining, an industrial outpost serves industry, and combat outposts serve their own specialties.
Headquarters serve every specialist corporation in that faction. Hosting permission must name the
current station owner, which must also belong to the faction. Foreign factions cannot use the base.
Transport can visit another specialty's authorized base in the same faction;
permission to haul does not grant permission to consume production inputs or issue
a fit there. Production, shortage audits and procurement planning count each local
balance once and exclude other factions' stock. Industry bases
use the existing small-hub production profile without becoming public market seed
locations. Fresh industrial workers are created at those production bases.

## What gets hauled first

An authorized factory can build any registered item in its faction's own pilots'
selected complete fits, including foreign designs at the native production factor.
The rest of the factory table stays in place. This derived usage permission is
reconstructed on restart and follows fit/population changes; it supplies neither
inputs nor workers. See [faction production](FACTION-ADVANCED-PRODUCTION.md#build-what-the-factions-own-pilots-fly).

Industry bases target working inputs using measured use, recovery fits and small
startup minima. Real bills and working buffers are supplied before optional
strategic stockpile placement. Ordinary lending and resupply protect source working
needs; real factory mineral bills may draw below those buffers while source job
inputs and spare fits stay protected. The faction-wide strategic goal still guides
mining and mineral sales.
See [mineral reserves](MINERAL-RESERVES.md). Fleet bases target spare complete
fits per assigned pilot (the reserve-depth setting, default two; fixed two before 1.0.2); a grounded pilot also needs a complete issue. Pending
replacement requirements remain visible alongside those targets. These targets
use the pilots' validated loadouts, including fittings outside the small public
market catalogue. Freight uses each item's packaged volume and the hauler's fitted
hold capacity. A catalogued hull is read at its packaged size (a Merlin is 2,500 m3,
not its assembled 16,500 m3), resolved from reference data on first use.

For each faction freight task, the crew loads the largest whole quantity that
fits 90% of each legal bay on its lead carrier's current fitted ship, the remaining destination
need, the source's legally lendable stock and the existing class cargo-value cap.
The old per-good batch and shipment multiplier no longer cap faction loads.
Any positive final parcel remains worth a trip; no new minimum is imposed.
The existing exception for one explicitly needed hull above the value cap remains.
Special holds fill first, then the fleet hangar, then ordinary cargo. Capacity
counts only bays that accept that item under native inventory rules; each bay
floors whole units separately. Other wing members add no faction-task capacity.
An unresolved real carrier receives no load.

A task is one existing faction/station/item offer. Its destination need retains
the existing net target, which can include overlapping reserve and factory needs
for that same item. The planner chooses one offer; it never joins different goods,
destinations or offers to use leftover space. This also sizes empty-pickup forecasts,
factory inputs, reserve and headquarters refills, packaged hulls, raw-ore drop-off
collections and planetary freight. A local timed planet pickup uses the same
single-hull limits. The raw-ore collection task remains relocation of the finite
holding to a factory with a qualifying mineral request; it does not turn that
request into a new raw-ore target. Source bills, earmarks, reserves, spare fits,
route permissions and shipment escort rules keep their existing protections.
Fewer, fuller trips can expose more cargo to a single loss. Saved cargo keeps its
original quantity and receipt; there is no migration, reseed or retroactive resize.
Public-market and manufacturer research collection retain their separate rules.

Incoming shipments reduce the amount still requested. They never count as usable
inventory. A source keeps its own target stock and offers the surplus. Destinations
rank by missing fraction multiplied by one plus their recent ship losses per hour;
station ID and then item ID break a tie. Losses use 24 hourly buckets at the base
that issued the ship and expire automatically. Cargo losses do not count as combat
ship losses at the receiving base.

A factory source also keeps the full input bill of its next selected batches,
including materials already present and fully supplied jobs. Each existing bounded
product proposal protects one batch: the input planner's best products by scheduler
score (normally two per worker station), rather than a future production queue.
Missing-input requests still ask only for missing materials; a request already
protecting the same product's bill is counted once. Industry-started batches drop
out before freight planning as their materials are consumed; a refused or partial
input reservation still protects its unconsumed bill under that same job identity.
Stock above these bills stays lendable. Salvage has no blanket protection.

Each faction-freight round keeps its existing maximum of 24 new trips and the
shared active-job ceiling. Dispatch importance applies across every faction:
grounded pilots needing a complete ship/fit, then factory materials, then equipment
resupply (including spare fits and headquarters shelves), working mineral buffers,
and finally stockpile/reserve top-ups. Every faction's usable higher-class work is
considered before any lower-class trip. Within a class, the existing crew ID order,
candidate scores, source ties and loaded-before-empty choice remain. Refused or
unusable work leaves slots for the next class. A busy round can therefore give
every slot to replacements or materials.

Both loaded trips and empty pickups follow this order. A factory's combined
station/item target still permits a full legal single-task load, including its
buffer remainder. Once the real bill is covered by loading or pickup forecasts,
that remainder competes as equipment, working supply or reserves as appropriate.
Raw-ore collections and planetary pickups retain their request's purpose:
real factory bills enter the material class, working requests enter the working
class, and stockpile requests or planetary hub refills enter the reserve class.
An ore's actual refining outputs decide which requests it can supply. Local timed
planet trips retain their earlier place within their class and cannot bypass
higher-class work in another faction.

The existing half-share mechanism and `FACTORY_INPUT_CREW_SHARE = 0.5` in
`_secondary/factoryInputFreightShare.js` remain. Strict material-first dispatch now
supplies more than that minimum whenever usable bills remain, so the half-share
does not change this coordinator's choices. It cannot authorize resupply while a
usable material trip waits. Free crews still exclude retirement, freight jobs,
escort returns and existing empty pickups. Shares, forecasts and factory bills
are derived planning data; saved worlds rebuild them without migration,
reseeding, stock grants or changes to existing cargo receipts.

Existing hauler fleets perform collection and delivery on their normal journeys.
They reposition empty when needed. A faction sends one crew for each remaining
load at the pickup station, sized by that crew's normal trip, hold and cargo-value
limits. Idle crews already there and crews on their way count first. The forecast
shares one offer index and freight roster across the round's importance classes;
lower classes cannot claim goods ahead of higher ones. It reserves no stock, and arrival releases a
crew even if the goods have since gone. Every hauler band can serve real gate-connected
station pairs at any jump distance, including empty travel to a pickup, planetary
goods and hull or spare-fit deliveries outside its faction's home territory.
Station stock authorization, protected source bills, holds, value caps and dispatch
importance still apply. A trip leaving home on any leg requires one same-faction
escort before departure, through pickup and delivery, and back to its original
home dock (or operational base when it started away). If pickup revalidation finds
no matching load, the empty crew returns with its escort. Saved jobs and flights
use these rules without a migration or a stock grant.

Home uses the existing boundary: an empire's highsec route authority, or a pirate's
saved `pirateTerritory.claimedSystemIDs`. Both endpoints and every transit hop must
be at home for an unescorted home trip. Hunting grounds and base operating areas
do not enlarge that boundary. Existing reported-threat and optional valuable-cargo
protection at home stays unchanged. Work filling the same station/item need prefers
home routes, then nearer sources; the existing bounded candidate lists and route
caches keep planning finite. Public-market freight uses the same travel permission. Arrived planetary pickup
crews revalidate their hinted holding before the rotating new-work window, sharing
one holdings/job view and cached routes. Each pass keeps the ordinary two new
planet offers and at most 24 continuations inside the existing active-pickup cap.
Legacy empty markers need no ownership migration: actual pickup work resolves
which planner loads them.
See [escorted freight](FACTION-ADVANCED-PRODUCTION.md#escorted-freight).

For each destination item, the planner offers at most four lendable sources that
an existing faction hauler crew may legally serve. It chooses the fewest gate jumps
first, then the larger lendable quantity, then the lower station ID. A refused
source takes no place in those four; a transfer within one system counts as zero
jumps. Busy crews establish travel permission without promising an immediate trip.
The ordinary opportunity lane remains capped at 256 and the factory-stock lane at
32. Each lane first guarantees an equal part to every faction with a legal offer:
floor(lane size / offering factions), filled in normal order within that faction.
Unfilled parts and rounding leftovers go to the next offers in global order;
no places are withheld when a faction has too few offers. Factions with only
unreachable or unavailable stock receive no part.

The ordinary list admits grounded pilots first (grounded haulers retain their
extra urgency), then factory needs, ordinary spare-fit/equipment resupply, working
mineral refills and reserve top-ups. Headquarters shelves count as equipment;
their urgency remains ahead of ordinary equipment resupply.
Within a class, the existing fractional-shortage/loss score still applies; raw
unit counts give minerals no tie advantage over small equipment parcels.
The independent stock lane stays after the ordinary lane. Its guaranteed factory
rows participate in the global material dispatch class described above. These are list
shares, not reserved crews, stock or departures; a full part can still omit lower
classes when higher needs fill it. The planner buffers one next offer per faction
and sorts only its selected offers, retaining the existing destination sort and
four-source bound. These queues are rebuilt per pass and add no saved state.

Faction freight shares the active-job ceiling with ordinary freight
and runs first. Each loaded cargo receives a durable custody token. Its job is
checkpointed before pickup and before destination credit. Loss consumes the cargo;
arrival credits only its destination; a retry cannot credit it again. A reservation
that never took stock can be cancelled without losing stock.

Source selection shares successful and refused station-pair routes across goods
within one synchronous planning pass. Haulers with the same corporation, base and
authored travel policy share one reach check. These derived answers expire before
the planner yields; assignment rechecks current permissions after each yield.
Only four candidates per destination item are retained. Station and route caches
are bounded by the stations and ordered station pairs visited in that pass.

New specialist mining deposits credit raw ore. A saved refinery deposit that had
already credited part of its output finishes under its existing receipt identities.

### Logistics trace

At info log level, `[LogisticsTrace] pickup` and `[LogisticsTrace] factory` summarize
each active faction every ten online minutes, followed by at most three pickup
examples. `EVEJS_LOGISTICS_TRACE=0` disables all trace lines;
`EVEJS_LOGISTICS_TRACE_INTERVAL_MS` changes the interval in milliseconds at startup.
The default is `600000`. The runtime's monotonic clock excludes stopped-server time.
Restart starts fresh windows; there is no migration or saved diagnostic history.

Pickup totals count successful loaded assignments and empty pickup departures in
the window. Distances show median/largest gate jumps, separately for crew to source
and source to destination. A crew already at the source contributes zero. A pickup
departure counts its forecast load, which can change before loading. It is counted
again as a loaded assignment in a later round; these are assignments, not distinct
completed deliveries.

`farther than nearest holder=N of M` compares each kept pickup with every station of
its faction that held enough lendable stock for that load when the round began
(factory stock rules for factory inputs), plus the alternatives the planner checked.
Distance is shortest gate jumps to the destination, searched only while a summary is
written: one breadth-first map per destination system, at most 32 per summary, and
at most 256 kept pickups per faction window. Pickups beyond either bound are listed
as `unmeasured`. The planner's own route can be longer than the gate path; a sample
then adds `(gates Nj)`. Tied distances are equally near. A nearer holder the planner
never offered says `not checked`: it may lack permission or a legal route, or lie
beyond the four nearest offered sources. An alternative with stock claimed by a
waiting crew says `already claimed`; observed refusals say `no reachable crew` or
`value/hold cap`. `other` means the existing pass did not establish a more specific
cause. Samples list the four nearest alternatives, then fully factory-protected
stations with their gate distance, marked `protected`; protected stock never counts
as a nearer holder. Mining drop-off clearing trips compare only checked alternatives.

Factory counts describe the **last round**, rather than adding the same held goods
or idle crews every pulse. Protected factories are distinct stations with captured
bills; held units are the available inputs covered by those bills, listed for the
three largest item totals. Offers count source/destination/item choices. `half`
is the share budget actually initialized by dispatch; `offered first` counts
distinct crews offered factory input choices while that budget remained. Higher
factory priority can send more than half the free crews. `took inputs` counts
successful assignments, including empty pickups; unmet requests count distinct
factory destination/items with no assigned crew, not the remaining units after a
partial load. `window input crews` adds successful assignments over the window.

`[LogisticsTrace] hull` names a pilot, larger issued hull and station.
`[LogisticsTrace] capsule` reports a fetch starting and ending at home, by cancellation
or capsule loss. The existing `[ShipFetch]` warning still identifies unreachable
stock. These lines observe existing actions and change no supply or travel rule.
Counters use pass-local bills, balances, offers and selector results; planning adds
no world scan, route search, tick loop, timer or persistence write. Gate distances
are read only when a summary is written, and are not kept after it.

## Hauler crews and holds

Fresh faction populations give their former shuttle and courier places to haulers.
At 5,000 pilots this changes 191 shuttles, nine couriers and 769 haulers into 969
haulers; the nine market operators retain their roles and fits. PI's eligible
former travel places keep one-pilot hauler packs and their operator keys; the
other places join ordinary hauler packs. Every pack counts in the size mix below.
Pilots keep the normal skill-tier
distribution, derived fit requirements and finite-stock issue rules; the existing
hauler fits declare no minimum skill tier. No additional tier-to-size ladder is
introduced. A fresh-world marker preserves this allocation through reload and
growth. Saved populations without that marker keep their original quotas, roles,
ships and work, including their shuttles. There is no migration or reseed.

New faction hauler packs use the existing hauler family's five bands separately
within each faction: 55% small, 27% medium, 12% bulk, 5% secure and 1% freighter.
The midpoint percentile of each pack selects its band, so small factions may
have no freighter. A pack has up to three pilots; each one-pilot tail pack counts
as its own crew. Medium and bulk use different fits of the same hull line.
Caldari use Badger/Tayra/Tayra/Bustard/Charon; Minmatar use
Wreathe/Mammoth/Mammoth/Prowler/Fenrir; Amarr use
Sigil/Bestower/Bestower/Impel/Providence; Gallente use
Nereus/Iteron Mark V/Iteron Mark V/Occator/Obelisk. Pirates use their existing
civilian procurement lines: Guristas Caldari, Angels Minmatar, Blood Raiders
and Sansha Amarr, Serpentis Gallente. No pirate-only hauler is invented.
A missing catalogue size falls to the next smaller band.

The starter entitlement remains one small fit and two small spares per new
pilot, using that faction's civilian hull. A desired larger fit must be reserved
and issued from ordinary finite station stock; missing stock falls to the small
fit. It gets no extra grant. The existing primary/fallback supply and production
mechanism retains the desired larger fit. Freight targets one complete larger fit
per waiting pilot at that pilot's home, after replacements, factory materials,
equipment, working refills and reserve top-ups. Local stock and incoming loads
cover that target; swapping or retirement removes the move-up request. At any
station with a complete larger fit waiting, the pilot exchanges its undamaged
small ship after docking with an empty hold or delivering its cargo. A ship
previously seen near a player can exchange too. The small hull and only its
surviving equipment, remaining ammunition and drones return to that station's
stock; spent or missing items are never replenished by the exchange.
Pilots carry the derived requirements of both fits. Only new packs carry this
selection; saved Badger crews retain their fits and get no automatic upgrade.
There is no migration, reseed, new population quota or free larger hull.
The fresh-world blueprint library follows the selected hauler fits and their
inputs. Existing library receipts replay their original designs and research;
they gain no originals and lose none when the new list changes.

Outside the existing domestic exception, feeder serves up to two highsec jumps,
regional up to six, bulk and trunk the existing longer highsec routes, and secure
the existing frontier routes. Every class may travel any distance inside its
own empire highsec or saved pirate claim. This does not open empire lowsec to
small, regional, bulk or freighter crews. The current carrier's doctrine owns
the route class and cargo-value cap even when it flies a fallback; a small
hauler retains its 25 million ISK cap.

Freight's packaged ships can use ordinary cargo and fleet hangars. Ship
maintenance bays require assembled singleton ships under native rules, so
they add no capacity to packaged faction stock. Mining, mineral, ammunition,
gas and other special holds accept only the native inventory registry's goods.
Fuel bays managed by a separate subsystem remain unavailable to freight.
Each new job freezes its actual bay flags and whole quantities; custody, native
materialization, loss and restart retain that split. The Monitor lists those
loads in their named holds. Existing saved cargo keeps its quantity and receipt.

## Public markets and funding

Public stock and player orders remain physical station inventory. The server never
copies the complete faction balance onto every market. New free public-seed intake
is disabled. Already recorded withdrawals retain both legs of their durable replay
identity and can finish without repeating a credit. Player-owned sell orders are
outside that historical transfer; new procurement uses funded orders.

Procurement cash and escrow belong to the faction, while each market order keeps its
issuing corporation ID. New orders for the same faction and material are coordinated
across outposts. Cash moves into escrow before an asynchronous order request, so two
issuers cannot commit the same cash. Fills, cancellations and repricing settle against
the funding account of the original issuer.

Funding is finite apart from **recorded sources**. A fresh procurement economy
receives one opening allocation per faction, and every faction treasury receives a
one-time 10 billion ISK opening grant (#255; existing worlds at their next start).
The replacement shortfall subsidy is off: war orders spend existing cash only, and
amounts paid before stay recorded. An economy with existing corporation accounts
receives no new opening allocation merely because employer IDs changed. The account
retains totals, its latest 100 funding events and a non-lossy ledger of every money
source, fee, tax, proceed and payment
([NPC-STATION-TRADING.md](NPC-STATION-TRADING.md#money-and-opening-stock)).

The initial pilot grant is separate from that funding policy. Each newly added
pilot receives one issued complete fit and two local spare complete fits through
one durable pilot identity. Retiring and replacing a pilot does not repeat the
grant: an intact returned fit enters the local faction pool and the replacement
draws from that pool. Existing worlds retain their balances at their recorded
stations; migration does not infer an unused grant from the present balance.
When local stock is short, the pilot waits for a complete fit. Stock at another
station requires the pilot to travel there or an actual hauler delivery.

### One-time starting ammunition

At the first stock initialization under this policy, each faction gets about
1,000,000 available units of every weapon charge its current pilots use, including
laser crystals. Mining crystals, scripts, probes and support charges are excluded.
The two spare fits' weapon ammo is inside this allowance. Existing available ammo
reduces the new credit; it is never discarded or moved to another station.

Credits go only to the pilots' current home bases that use that charge. Local spare
fit deficits are covered first, then the remainder is split by the pilots' validated
per-module ammo requirements, with stable station-ID rounding. If two spare fits
alone exceed a million units, their requirement is the minimum target.
The manifest freezes the charge list, bases, weights, existing quantities and new
credits. Manifest and receipts commit together. Restart, growth, retirement
replacement, respawn, fit changes and base changes never repeat this allowance.
The ordinary grant for a genuinely new pilot and the separately reviewed once-per-slot
fit correction retain their complete-fit contract; neither recomputes this allowance.
Later ammunition and relocation require normal supply and real freight.

### One-time Manufacturer salvage

The owner's 8 October 2026 decision permits salvage alone as starting manufacturing
stock. Each of the nine factions receives 5,000 of each published member of
**Salvaged Materials** (41 types) and **Ancient Salvage** (19 types). Reference data
resolves the group names and must retain those counts. Each of the faction's two
Manufacturer workplaces receives 2,500 per type in its station-local faction pool,
through authority `faction-manufacturer-salvage`; nothing goes on the market.

Creation and the first upgrade of an older world use the same permanent faction
receipt, so a world granted at creation receives no upgrade allowance. The complete
type/name/quantity/workplace bill and both workplace credits commit together.
Consumption, a restart, a moved workplace or population growth never renew it.
Provisional for a changed roster: one workplace receives all 5,000; additional
workplaces share equally, with an indivisible remainder at the lowest station IDs.
Provisional retention follows ordinary faction stock: existing freight reserve
targets can offer some salvage to other stations even without a factory request.
This allowance adds no freight protection; keeping every unit at its original
Manufacturer workplace needs a separate owner decision about freight.

Small Cargohold Optimization I uses six Fried Interface Circuits, four Alloyed
Tritanium Bars and three Tripped Power Circuits per published one-rig bill. The
allowance supports 833 such bills if the faction can combine the remainders, or
416 at each workplace (832 total) without moving salvage. Batch material efficiency
and other rig builds change how quickly the finite allowance runs out.

No other opening manufacturing materials or recurring salvage refill are enabled.
The retired opening-salvage and passive planetary lanes stay disabled. Historical
grant markers, PI clocks and receipts remain readable. Mining, refining, physical
salvage flights, production, funded purchases and freight retain their existing rules.

New pirate purchases no longer credit stock from the old unlimited supplier, and
new faction market intake no longer withdraws public NPC seed into private
custody for free. Already recorded paid purchases and pending withdrawals may
finish under their original replay identities. Manufacturing debits real local
inputs before an output receipt credits the finished goods. A station purchase
uses an actual order, a funded wallet and a collection receipt; remote goods
only become local after freight arrives. Missing items without a modeled good,
recipe, offer or route remain a visible supply blocker, not an automatic refill.

## Blueprints and native industry

Specialist industry employers can use their faction's existing blueprint custodians.
The eight empire custodian libraries and the five pirate corporation libraries are
real originals at world creation. An older world receives the missing pirate originals
at its next start; later starts replay the corporation receipts. Pirate originals
use the listed corporation's owned headquarters, falling back provisionally to its
lowest-ID existing owned station. If none exists, genesis logs
`PIRATE_OWNED_STATION_MISSING`, issues nothing there and retries at the next start.
An adopted original retains its real item ID, owner, location, research and global
installation lock. The shared economy does not grant an original at every outpost.
Copies carry faction ownership and can serve a sister industrial base. Claimed
originals that are absent are refused rather than invented.

Native industry still works with real corporation hangars, offices, pilots and job
permissions. Where an authorized industrial base has a native manufacturing context,
locally available materials can be issued into that hangar once, through an idempotent inventory
grant. They cease to be available stock. Adopted native output returns to stock at its
production station through its existing output receipt. This does not teleport real blueprints,
transfer offices or bypass native ownership checks. The autonomous native T2
orchestrator is now [shelved](T2-INVENTION-AUTONOMY.md); these shared-supply helpers
do not by themselves run T2 production or migrate its old jobs and holdings.

Population work reporting uses the same receipts. A Manufacturer is capable from
skills and slots, usable only at an authorized production station, and active only
when a manufacturing job names that identity, station, corporation, inputs and
output. A usable queue without a job stays blocked rather than borrowing the
pilot's ambient route as proof of work. Permission revocation takes effect in the
next census operation; authorization is not cached across reads.

## Storage and running cost

The implementation uses the existing `livingCorporationStock` table with separate
rows for each faction/station/item balance, faction/item total, custody token,
corporation/hull counter, base loss history and pending market intake. Totals are for
reporting and faction-wide planning; consumption always checks the station row.
Recent activity is a 1,000-entry ring per faction. Durable
custody identities remain for replay protection; routine mutations do not serialize
that history or one enormous faction object.

The write-footprint test preloads 10,000 custody records and 1,000 receipts. A one-item
reservation writes five records, flushes once and serializes less than 2 KB of
record keys and values. This is a record-size check, not a measurement of SQLite WAL
bytes or live tick time. Economy handoffs also checkpoint their source records and
control metadata. Full startup and steady-state qualification belongs to phase 5;
no live performance improvement is claimed here.

The storage layout and older measurements are in
[Living economy persistence](LIVING-ECONOMY-PERSISTENCE.md).

## Existing worlds and acceptance

Existing deployment rows already owned by the twenty specialist employers are imported
once: their available balances retain their station addresses, while reservations, issues,
losses and replay identities retain their state. The old row is marked as imported
and its available balances are cleared in the same transaction. Existing specialist
procurement accounts are combined once, including escrow, without an extra grant.

Older shared faction balances have no physical address. At stock initialization,
they are located once at the lowest-ID authorized headquarters serving industry in
that faction. The aggregate quantity does not increase. Each migrated total records
the chosen station and migration time; subsequent starts do not repeat the move.
Initialization refuses if no headquarters exists or a conflicting local balance
already occupies the migration destination. Existing issued fits and transit tokens
retain their custody. Back up before upgrading a played world; reverting the code
alone does not undo this storage change.

### Receipt-reviewed free material cleanup

Cleanup is an explicit operator action, default **off**; startup never runs it.
First copy a consistent stopped-world backup to scratch and run this read-only audit:

```bash
node tools/faction-starting-stock.js --game-store scratch/gamestore.sqlite --market scratch/market.sqlite --output scratch/free-materials.json
```

The JSON manifest and adjacent `.json.tsv` list faction, station, item, availability,
source receipts, lower/upper provenance bounds, proposed debit and exclusions.
Only a wholly free available balance with reconciled custody and faction totals is
proposed. Seeded Amarr minerals also require matching public-seed and withdrawal
receipts. Transfers inherit their source provenance. Mixed or missing history is
refused, including PI whose detailed generation receipts have expired. Issued fits,
reserved inputs, cargo in transit, mined/refined stock and player orders are excluded.

After the owner reviews the manifest, stop the world writer and keep a rollback
backup of its database and WAL together. Apply to that unchanged reviewed world:

```bash
node tools/faction-starting-stock.js --game-store scratch/gamestore.sqlite --market scratch/market.sqlite --apply-reviewed scratch/free-materials.json --enable-free-material-cleanup --output scratch/free-materials-applied.json
```

Use absolute paths when outside the repository root. The world-owner lease refuses
a concurrent writer; the market is always read-only. Changed evidence or a changed
review is refused. All proposed available-stock debits, custody receipts and the
completed review share one SQLite flush. Retrying the same review after restart
acknowledges its receipt without debiting again. Restore the stopped-world backup
to undo an applied cleanup; reverting code cannot restore removed goods. A snapshot
review is evidence for the owner, not authorization to apply it to a changed live world.

This is not the preservation migration for a world still using the old mixed NPC
corporations. Its available reserves, active workers, blueprints, transport and native
wallets remain under their existing identities. Do not reset or rebuild a played
population to enable sharing. Phase 5 must reconcile those holdings on disposable
copies and provide the backup and rollback procedure.

Focused coverage includes real ore refinement and manufacturing with transfers
between legal bases, a real population's hauler collection and arrival contract,
same-system routes, shortage and loss priority, competing reservations, faction-separated planning, faction procurement
accounts, existing blueprint locks, lost replies at both market and native-inventory
handoffs, source-checkpoint refusal, and a SQLite process restart. Run the fast and
world lanes from [Running](RUNNING.md#unit-tests-the-fast-lane); run the filtered
isolated economy verifiers at feature checkpoints. Full isolated verification and
in-game acceptance remain prerequisites of the later complete rollout.

The 12 September 2026 checks passed the fast lane (2,681 passes; 194 world-gated
skips) and the full world lane (one raw-SDE-discovery skip). The isolated economy
checkpoint passed all 18 selected scripts; 41 other scripts were unexecuted, so
that result is partial coverage, not a green full-isolated run. The subsequent
opening-account ordering correction passed the fast lane, including its regression
case. No monitor code changed, and neither the monitor suite nor in-game acceptance
was run for this phase.

Retiring ambient flights keep deployment custody until the whole flight has
finished its current work and reached the issued base. A return credits the
captured survivors, not the original issue manifest: spent ammunition and
destroyed drones or modules do not reappear. The receipt carries the retirement
operation, allocation revision, flight, actor, returned items, and missing
items, so a restart can acknowledge the same handoff without crediting it twice.

Replacement activation is downstream of that durable receipt. Retirement
replacements are not new genesis beneficiaries; they draw returned inventory or
inventory later supplied through replacement demand. That policy is owned by
#242 (reviewed interface `d050814b`); this retirement path supplies
`retirementReplacementOperationID` and never creates a reserve entitlement.
Replacement actors also carry `stockGrantEligible: false`, the beneficiary
contract consumed by #242.
