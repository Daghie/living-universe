# Faction mineral reserves

Issues #254 and #264 implement the owner's 3 October 2026 decisions for all four
empires and five pirate factions. Targets never grant items. Existing balances,
installed jobs, custody and frozen pending receipts retain their identities.
Fresh worlds receive no strategic materials.

| Mineral | Strategic floor per faction |
| --- | ---: |
| Tritanium | 500,000,000 |
| Pyerite | 500,000,000 |
| Mexallon | 200,000,000 |
| Isogen | 50,000,000 |
| Nocxium | 12,000,000 |
| Zydrine | 5,000,000 |
| Megacyte | 5,000,000 |
| Morphite | 500,000 |

These are one faction total across authorized bases. Only ready refined minerals
count. Factory consumption weights placement; working requirements provide the
bootstrap weights. Placement is a long-term goal for mining, refining and optional
hauling; it does not protect stock from lending. Revoked bases cannot authorize sales.

Each production base targets three online days of its own committed factory
input use, plus a recovery burst. The burst costs current validated hulls,
modules, loaded charges and drones for about 24 assigned pilots. It includes
the faction's largest actual mining wing and at least two existing escort pilots,
then samples the other current roles. Missing fits or recipes are explicit
blockers; an unavailable fit cannot interrupt the other factions' capture. Only
bases with assigned Manufacturers receive a manufacturing burst. Other
headquarters and reserve docks retain bootstrap shelves. Catalog minima
provide a bootstrap when shortages suppress use. Moon materials have working
targets derived from the same use and fit costs.

The owner's 14 October decision puts working supply first. Ordinary lending,
resupply and stockpile top-ups retain a station's working buffer plus real waiting
input bills. Factory mineral requests retain the 3 October exception: they may
draw below strategic and working buffers. Logistics also protects its two
best selected planned batches: a request for the same product and material counts
that bill once, rather than adding a second copy. Installed jobs protect only
their unconsumed inputs. Everything above this working need is lendable, including
strategic stock. Factory bills and their refinery earmarks retain source job
inputs and spare fits; ordinary freight and reserve earmarks also retain the
source's working buffer. Other catalog inputs keep their existing factory share.

Working deliveries target those buffers and bills. Optional top-ups toward the
larger placement goal wait until working needs at every authorized base of that
faction are covered, across all inputs, including the selected bills. Ready stock
and incoming cargo cover each destination once; incoming cargo remains unusable
until delivered. A shortage in one faction does not suspend another faction's
top-ups. The existing delivery-list bounds, faction shares, load sizing and
half-share mechanism remain in force. Dispatch now considers replacements and
factory materials across all factions before equipment, working refills and
stockpile top-ups; this strict order exceeds the half-share minimum whenever
usable factory work remains. Equipment also enters each faction's list before
working refills. See [freight order](EMPIRE-ECONOMY.md#what-gets-hauled-first).
A source never guards its strategic placement share against hauling.

[Finite moon belt deposits](MOON-ORE-BELTS.md) supply all 60 raw grades under
the approved security bands. Their grades pool by family and complete refining
vector. The legacy 500-unit raw moon shelves are retired; exact old job inputs
remain protected, and no target grants stock.

The owner's 4 October release criterion is a 200,000-unit Tritanium shelf at
every pirate headquarters and steady positive net Tritanium for every pirate
faction. Real freight may draw strategic stock above the source's working need
to fill a missing shelf,
while retaining other HQ shelves and protecting the source's open factory
requests and spare fits. Inbound cargo covers the shelf once. The true-cost
working bursts and 500-million strategic floor remain unchanged; they may take
weeks to fill and remain visible in Monitor. Acceptance reports those goals
without requiring them, and measures positive online-window net refinery income
minus actual consumption at three consecutive hourly captures. Deliveries are
batch arrivals, so the sustained rate includes hours with no refinery arrival.

The owner's 21 October extension gives the selected pirate reserve-only docks
the same 200,000 Tritanium freight allowance. Factory-kind selections keep their
existing rule. A reserve dock lending stock protects its shelf just as an HQ
does. The owner's 22 October decision lets a missing selected reserve-dock shelf
borrow below a source's working buffer, capped at its unfilled 200,000 Tritanium
after ready stock and inbound cargo. Sources still keep their own HQ/reserve
shelves, spare fits, real requests and selected or unconsumed installed bills.
Legal routes, cargo custody and factory-first dispatch remain required. HQs,
empire stations, factory-kind selections and other goods keep their existing
working-buffer rules; the allowance creates no minerals.

The faction sale floor for each mineral is **max(strategic, summed working)**.
Working and strategic supply overlap. One mineral's excess can sell while another
is short. Factories may spend strategic minerals freely, including stock borrowed
from another base. Source factory requests and finished spare fits stay protected.
Procurement and station buyers use working targets, never strategic placement
shares or reserve placement requests. Pirate market imports remain deferred to
#255; real mineral surplus sell orders are permitted. New offers retain the existing 5/3
reserve band locally and across the faction, so small consumption or a haul does
not immediately cancel and relist an offer. Existing offers are cancelled when
available minerals fall below their base or faction floor. The hard no-sale floor remains.

Refined ice products follow the same sale bands in Phase 1. Each of the seven
products has a separate working target: three online days of committed use plus
the existing recovery bill, with its catalog bootstrap minimum. Its faction
floor is the sum of its base working targets, with no invented mineral strategic
quota. Ready stock, custody and incoming goods stay distinct; missing policy
or revoked base access cannot authorize a sale. A shortage of another product
does not block a surplus. Raw ice is not sold by this rule.

## Refining, mining and sales

Refine all delivered ore, including advanced and moon ore. Native yield vectors
and each dock's efficiency pool grades toward mineral gaps. Exact type IDs stay
on cargo and receipts. Sub-portions remain real ore until enough arrives. Existing
pending jobs keep their exact raw inputs; pending runs keep frozen yields. New
empire advanced recipes convert their former default ore-volume bill into refined
outputs at normal 50% yield. Pirate funded recipes retain their mineral bills.

Refining rotates factions under the existing run cap, with actual factory gaps,
then working buffer gaps, before strategic stockpile gaps and the remaining ore.
Working gaps use the existing factory pass; strategic work uses the existing
reserve pass, so there is no extra ore scan. Pending refining, raw stock, inbound
minerals, deposits and
open mining requests cover gaps once. Common-ore and pirate reserve requests use
up to 6,000 m3, rounded to whole portions. Empire rare-ore orders use two measured
days of factory consumption, capped at three full upper-tier wing loads; a new
or stalled factory uses its actual gap within that cap. They belong to registered mining flights' corporations;
Serpentis Corporation therefore requests Inquest miners. Missing miners are
explicit blockers.

Empire Mining Companies may claim and deposit deliveries at their faction's
authorized hosted mining bases. The existing faction base authority decides
access; a faction flag alone grants no berth. This applies to ore, ice, gas,
minerals and other materials. Physical station ownership remains unchanged,
and pirate deliveries retain their owned-station rule.

Mercoxit's three spawned grades yield 140/147/154 Morphite per 100 ore before
efficiency. Mercoxit now enriches admitted lowsec corridor belts and is permitted
for empire mining there. Highsec, ordinary lowsec and other deep-ore exclusions
retain their boundaries. Travel, escorts, finite rocks, cargo, loss holds and
mission permissions still control execution.

Positive and empty-source surveys are shared within one synchronous pirate
dispatch and discarded before the next pass. The pirate planner reads every
current want in its existing order. It qualifies ore against active sites and
the native belt survey, including unseeded deterministic identities; saved
depletion remains authoritative. Ordinary home and escorted lowsec sources
exclude backup home deposits across the current faction origins. Existing
need rotation and distance/volume/item ordering remain within each class.

Each pass returns at most 16 origin lists in the existing rotating order and
reserves representation for each current pirate faction. It visits every want
at those initial origins. If a faction has only backup offers or no offer,
the shared inventory first proves whether any other physical source could
help; only then are its remaining current origins checked for a legal route.
A later real source replaces an early empty list, and a later main source
excludes all earlier backups of its faction. If every allowed inventory is
empty, no additional path trees are built. The number of current eligible
origins, finite ore catalog and legal advertised geography bound this work.
Each queried system's inventory and each system/ore answer are shared once.
Each origin builds at most eight ordinary and eight backup choices, then offers
at most eight from the permitted class, with at most 128 offers returned.
The owner's 14 October 2026 decision removes supply trip-count caps per dispatch,
per faction and worldwide. These planner search bounds, source ordering, finite
site claims, escort requirements and stock targets remain unchanged. Existing
crews can make more supply trips; escort waits and a different mineral mix are
accepted, including slower Guristas Morphite supply and fewer Angel wings at home.
Eight nearer real choices stop further
source queries for that ore; a full ordinary list still visits later wants but
needs no further world surveys. Path ranking is shared per origin and ore.
The exact native pool rejects anomaly-only types without generating unrelated
belts, while positive saved belt rows remain eligible outside today's pool.
The native belt selector still owns compatibility and chosen-belt seeding.
`livingUniverseRuntime` supplies that pool as an explicit dependency alongside
the existing pass survey. All new maps belong to the synchronous dispatch; no
new cache lifetime is added. A current positive source overrules a stale miss.

Asteroid baseline coverage checks the generated
rock IDs against current saved rows before copying a system ledger. Covered
belts take no copy or write; any missing row takes the original seeding path.
Exhausted rows remain authoritative. Neither check retains quantities or grants
new stock. `asteroidBaselineCoverage.js` owns the coverage check, with a small
hook in `miningRuntimeState.ensurePersistedAsteroidBaselines` to keep that work
out of repeated empty-source searches.

Seeding writes each new rock at its own path, `/systems/<id>/entities/<rockID>`
(asteroid belts and generated ice/gas sites alike), and reads the saved ledger
without copying it. A write of the whole `entities` map marked every 32-rock
row of the system dirty, so the next save re-serialised the whole system on the
game thread (about 2 MB and 250 ms at 5,700 rocks). Now one seeded rock
re-serialises only its own row. Only the admin/downtime reset
(`resetSceneMiningState`) still writes a whole system.

New pirate deposits retain all ore and earn no invented buyer payment. Real
station sell orders reserve faction custody and earn income only on a real fill.
Offers recheck current authorized ready minerals against the faction sale floor;
recovery cancels unsold offers when factory use takes ready stock below the floor.
Ore offers are forbidden. The station-trading enable flag remains; issue #255
owns broader listing location and pricing. Pending legacy raw cash-out splits retain
their original kept-ore receipt and move the mined surplus into a separate custody
receipt, without payment. Already delivered cash receipts are never revisited.

## Mining orders and ice supply

The owner's 17 October decisions let an empire order book an experienced or
specialist home-belt wing for its next stop. Its current trip keeps its original
ore, cargo and delivery owner. After unloading and stock credit it stays docked
until the order takes it. Cancellation and a closed mission release the booking;
the saved flight and mission retain the pairing across restart. An ice order
with no permitted source releases its booking and keeps the refusal; temporary
discovery backlog retains its booking. A factory-blocked
mineral may have two ore orders open. Factory needs precede common-ore filling,
and row rotation no longer restarts the block's ten-minute clock. Unassigned ore
orders expire after two hours of planning, allowing a fresh request after the
existing failure backoff. Refusals retain the actual claim, route, cargo or crew
reason in Monitor's Economy Requests view.

Pirate mining offers share their eight places between wants (b23). Each want,
in the usual order (behind use, then factory, rotating each minute), first
takes at most two of its nearest sources; the remaining places then go to each
want's next sources in the same order, so an origin with one reachable want
still gets eight offers. Two wants mined from the same ore share one offer per
system. A Tritanium want with eight home belts therefore leaves room for a rare
mineral's single corridor source. Home-deposit backups are unchanged.

A reserve mining order for a short mineral uses the cheapest legal ore whose
order for the faction's miner corporation is not in failure backoff (b23). When
every legal ore is cooling down, the mineral waits for that capture instead of
reporting `NO_LEGAL_MINERAL_ORE`. Empire Zydrine, Megacyte and Morphite still
come only from corridor Spodumain and Mercoxit. A switch,
`livingEconomyEmpireDeepOresEnabled` (on by default since b35), lets the four
empires use Arkonor and Bistot as well (Crokite stays barred), and adds those two families
to corridor belts so they can be found there
([lowsec resource policy](LOWSEC-RESOURCE-POLICY.md#empire-deep-ores)). The
planner then picks Arkonor for Megacyte when it is the cheapest per unit.

Home duty counts remaining room with the native cycle's whole-unit rule. A
fractional remainder cannot keep a full wing retrying forever instead of
returning and unloading. A booking with no cargo or journey progress is released
ten minutes after its expected next transition; moving a retry wake time alone
does not extend it. The order can book another wing while the former wing keeps
its original trip and cargo. A healthy long dwell keeps its full expected time,
and the saved progress deadline survives restart.

The owner's 21 October docking rule applies before every Living Universe mining
unload. Ordinary empire and pirate duty reaches its existing delivery dock before
creating the receipt. Ore expedition returns already use that dock; ice and gas
delivery journeys now dock at their actual destination station while retaining
their journey and cargo owner. Observation and restart keep them docked through
stock credit. Their next journey leg undocks from that station. The economy
refuses a new mining arrival from a ship still in space.

Ice discovery saves its chosen field and wing before dispatch. The next planning
turn uses that saved booking instead of repeating the bounded world search.
The native claim still checks the current crew, route, destination, field generation
and remaining supply; a changed selection releases the booking and replans.

An ice order keeps its departed wing through outbound travel, mining, return
and cargo handover, even when a phase lasts more than 30 minutes. The native
trip reports that ownership through its existing flight report; delivery credits
the original order once, and another trip requests only the remaining units.
An order already back in planning closes when recovered delivery receipts fill
its demand, before discovery or the planning deadline can reject zero units.
A wing still waiting for its first departure, or missing its journey, retains
the existing 90-minute arrival guard. Native trip failures and confirmed losses
still replan; a lost wing retains its one-hour hold. The ice service's own
pre-deposit trip limit is unchanged. Cargo handover has no time limit. A pending
release warns once per wing and reason, with its diagnostic reset on release
completion or service restart. Waiting ice orders report only their own faction's
wings; a foreign wing's dock refusal cannot imply that their destination is denied.

Ordinary ore orders and escorted empire ore expeditions use the same native-trip
protection after departure. Travel, site continuation, mining and return keep
their original order through delivery credit, including a docked intermediate
travel stop or a returned cargo waiting for its deposit. A wing still waiting
at its first berth, a missing journey, a confirmed loss or native trip failure
retains the existing arrival, replan and recovery guards. Ownership is derived
in the existing flight report; it adds no poll, retained cache or world scan.

Dedicated pirate wings take pirate trips. They cannot acquire ordinary ore
claims or duty relocations. Old docked generic claims are released without
erasing holds, manifests or stock receipts; active travel/cargo owners finish
first. Pirate ice uses the existing native ice expedition as its exclusive
pirate owner, without an ordinary mission claim. A nearly full home miner can
select a smaller compatible ore unit when the first ore in its usual order no
longer fits, so it finishes and unloads rather than repeating an impossible cycle.

When a pirate ice order is waiting, a qualified wing docking at its home base
gets its ice planning turn before pirate ore or moon dispatch. Availability
backoff can be retried when that crew is actually ready. Two bounded planning
passes can save and dispatch the field; an unfinished search holds its eligible
home wings until the next pass. A source, route or fit refusal lets them take
ore work. Existing trips finish first. Other wings continue supplying ore, and
completed ice trips release their wings for the existing finite ore refit.
Ice priority can delay an ice-capable wing's next ore or moon load while the
faction fills its real ice need; it grants neither cargo nor replacement fits.

`livingEconomyIceProductMinimum` defaults to **100 units of each product per
faction**, shared across its authorized docks: Heavy Water, Liquid Ozone,
Strontium Clathrates and Helium, Hydrogen, Nitrogen and Oxygen Isotopes. All nine
factions mine toward it. Pirate recipe-derived demand remains additive to the
minimum; existing products, raw blocks and pending conversions cover needs once.
No stock is granted. The minimum is configurable from 1 through 1,000,000.
Native full-hold trips can deliver more than a small request. At 50% refining,
the basic isotope ices need about 200 blocks to supply 100 Strontium; their
co-products and whole-portion rounding determine the precise request. Richer
admitted ice can require fewer blocks. Venture wings retain their lack of an ice
fit; qualified wings use their finite home ice kits and existing atomic refit.

Empires now refine delivered ice at their authorized docks, through the same
frozen run and custody receipts as pirates. Required-ice orders may cross faction
borders: empires can mine any audited empire highsec ice field and their existing
lowsec corridor targets; pirates can mine any permitted lowsec or nullsec ice
field, including other pirates' territory. Pirate ice journeys stay in lowsec
and nullsec for both mining and gate transit; they never enter empire highsec.
Travel retains the reciprocal gate graph and excluded-space checks. Ordinary
ore, gas and recipe-only ice permissions stay unchanged. Required-ice supply
prefers advertised ice inside that permission; other supply prefers ice inside
the existing upper-tier wings' operating areas. Native discovery still checks
the actual route, berth, fit and remaining field.
A required isotope with no permitted source stays refused with its real reason;
it is not granted or substituted. The separate refinery run-number repair is
not part of these changes.

### Cost of order planning

Next-stop search visits at most 64 existing miner summaries per turn and keeps
its rotating cursor. A synchronous mission planning pass shares one summary
listing; live claim checks still decide ownership. Working input clocks retain
only currently evaluated candidates. Wing capacities and ice-source hints are
captured in the existing policy flight walk, with fit and base results shared
only inside that capture. The static ice authority index has one entry per
authored ice system and no quantities. No new world scan is added to a tick or
Monitor read.
Trip protection adds constant work to that existing report. Pending-release
diagnostics retain only one reason per unsettled wing and are pruned against the
authority's existing work list, without reading flight history or polling again.
Required-ice routes share at most 64 derived gate-search trees per world, each
bounded by the reciprocal graph's system count. Required-source hints inspect
the advertised ice systems once per faction per policy capture. Live quantities
and route-owner decisions are never cached in those trees.

## Persistence, cost and Monitor

Factory consumption and refinery credits write hourly usage buckets inside
their custody transaction. Replaying receipts adds no usage. Retain 168 online
hours per station/type; offline wall time is excluded and a delayed pulse adds
at most one minute. A one-time legacy bootstrap yields every 128 custody rows
and keeps legacy totals separate because their online window is unknown. Later
captures never scan custody.

The working-needs check indexes cached policy addresses and this pass's requests
and selected bills. Availability reads use individual faction/station/item
addresses, not a whole stock listing. The input plan shares its existing inbound
job index with reserve planning; the freight check reuses its existing target
inbound quantities and batch-protection index. The rotating 16-base emission cap
is unchanged. These derived checks add no population or world-stock scan, retained
cache, schema or migration. A started world recomputes without changing stock,
cargo, receipts or the saved strategic goal.

`livingCorporationStock./factionUsageByID` stores buckets; `/factionUsageClock`
and `/factionUsageBootstrap` store the clock and bootstrap receipt. The policy has
its own `livingEconomyMineralPolicyV2` flat row, written only on capture after a
one-time layout migration. The usage upgrade discards v1's reservation-based use
rates, preserves refining rates and rebuilds actual old consumption as labelled
legacy totals. Cancelled and still-reserved inputs never enter measured use.
Captures occur at most once per minute;
ticks and Monitor selections reuse them. `mineralReserveConfig.js` centralizes
`livingEconomyStrategic<mineral>`, `livingEconomyWorkingSupplyDays` (3),
`livingEconomyReserveBurstShips` (24), and `livingEconomyReservePolicySeconds` (60),
with matching schema bounds and module clamps.

Monitor Stock shows strategic, working and in-use bars, ready minerals, base
shares, ore grades/yields, planned mining delivery, inbound quantities and online
income/use rates. Capture age and bootstrap status are explicit. Unknown rates
stay unknown; zero or negative net income displays "No positive growth", without
a finite ETA. Offline snapshots read the same persisted policy.

The server's material projection now uses working buffers for `target` and exposes
`workingShortage` separately from `stockpileTarget` and `stockpileGap` at policy
addresses. The gap fields sum station deficits, so the stockpile gap describes
placement rather than the faction-wide sale-floor deficit. Actual waiting bills
remain in Requests, and `mineralReserves` retains the faction strategic total and
ready stock. Monitor presentation is owned separately; this change edits no
Monitor files.
