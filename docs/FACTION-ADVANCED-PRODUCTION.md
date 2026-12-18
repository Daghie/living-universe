# Faction replacement production

Factions can manufacture every hull, module, rig, charge and drone used by the
current traffic doctrines. This includes T2 hulls already present in those fits.
The original 37 ordinary missing products and 18 salvage rigs are covered, along
with advanced and named fittings and products absent from the sampled population.

## Build what the faction's own pilots fly

Each of the nine factions' existing authorized factories can also manufacture the
foreign designs used by its own pilots, at the normal native production factor.
The exception covers the complete validated selected fit: hull, modules, rigs,
ammunition, charges and drones. During fallback it also covers the saved primary
fit the pilot needs to regain. An unselected fallback or a different faction's
pilots cannot extend the permission. Other products keep the existing factory table,
including the owning-faction and nullsec restrictions on pirate hulls.

This is a derived permission, not a new fit or an inventory grant. A bounded,
reference-counted usage index is rebuilt for a replacement population and updates
the affected actor when doctrine, loadout or employer changes. Production lookups
read the published faction/type set without scanning pilots each tick. Unused
manifests are discarded; restart reconstructs the index from saved actors.
Issued custody grants nothing: only the selected and primary fits count. The
set is republished only when a faction gains or loses a type, so losses,
re-draws and stock movements leave the economy's station view alone. A change
that arrives during an economy pulse takes effect after that pulse.

The same station view feeds production, shortage audits and stock-input planning.
Factories still need recipes, a local worker and delivered inputs, and finished
equipment still travels to the pilot's base before a complete fit can be issued.
Fresh and saved worlds adopt the permission without a reset, conversion or refill.

## New-world lore fleets

New lore worlds issue each pilot the validated matrix fit and leave two complete
spare fits at that pilot’s home station. The existing once-only pilot grant and
issue receipts own this entitlement; restarting does not grant another fit.
Mining alternate kits and the finite opening ammunition allowance keep their
existing receipts. Played worlds receive no lore-fleet update or new grant.

The blueprint list generator explicitly selects the lore population and includes
all reviewed cells, including cells with no initial pilot, plus mining alternates
and manufactured inputs. T1, navy/faction, pirate and ORE ships use originals;
T2 uses the original of its T1 invention source and keeps the existing invention
limits. Regenerate with `node tools/build-faction-blueprint-lists.js --write`.

`tools/build-lore-fleet-stock-targets.js --write` compiles item floors from the
real 5,000-pilot plan and reviewed empty cells. Hulls, modules and drones cover
two complete wing fits; charges cover two reloads of the wing’s actual loaded
rounds, counted per module. Tier-below fits and mining alternates are included.
Each item keeps the largest per-wing requirement, avoiding a full-faction target
at every station. Existing higher catalog targets stay in force. The factory
lookup reads a fixed item index only for goods used by the station’s faction.
These targets create demand; they never mint equipment or invention materials.

Combat gun and missile fits with drone bays carry their reviewed racial defence
flight. A shortage of drones permits a fit issue with the drones available;
missing hulls, modules or charges still refuse the issue. Custody and the launch
bay contain only issued drones. Freight continues to request the missing flight
and two complete spare flights at the pilot's home. A later draw requests the
full doctrine again.

On upgrade, saved empty-bay pilots on the reviewed doctrines receive the new
bay and widened skills, including their saved primary fit during fallback.
An already issued ship keeps its actual drone manifest until its next draw;
this boot step grants no stock. The one-time `bpo-delta:drones-20261103` receipt
adds missing drone originals at the corporation's genesis station. Fresh-world
pilot gear includes the drones and spares through ordinary genesis. Generate
missing racial goods with `node tools/build-faction-production-goods.js` to
review the plan, then `--write`; new prices use #338's shared build cost.

## How materials reach production

```mermaid
flowchart LR
  W[Wreck site] --> S[Salvage fleet travels and recovers]
  S --> R[Carrier returns to its base]
  R --> F[Shared faction stock]
  M[Mining deliveries and existing mineral supply] --> F
  B[Funded purchases and delivered freight] --> F
  F --> T[Ordinary minerals and salvage recipes]
  F --> A[Advanced manufacture]
  T --> O[Finished replacement equipment]
  A --> O
```

The four empire factions and five pirate factions have separate shared balances.
Empire access follows the existing headquarters, outpost and hosting rules. Pirates
can use only their own assigned stations. Extending the pool does not authorize
foreign factories. Existing pirate deployment stock and custody records migrate
into their faction pool once; migration does not refill balances.

## Escorted freight

A hauler whose work leaves its faction's home territory waits docked before the
first departure until one available escort wing of its own faction reaches its
system. This includes an empty trip to a pickup, the loaded delivery and the return;
a highsec foreign destination still needs an escort. Home is the existing empire
highsec authority or the pirate's saved claim below. There is no jump-distance cap
for any hauling band. There is no wait timeout. A crew still at home with no wing booked may give up
its unstarted trip for available home work; any reserved cargo returns once to its
pickup stock through the existing cancellation receipt. A crew already away keeps
its escort until the trip ends. Dispatch asks the nearest free wing
with a real gate route; a lost or unavailable wing is replaced by the next nearest.
Each trip calls exactly one escort wing, regardless of cargo value or combat power.
Loading at a remote pickup keeps that same wing. Protection follows the delivery
and empty return to the departure home dock, or the operational base if the crew
started outside home. A pickup with no remaining matching load returns empty.
Existing fallback/abort custody still chooses and reaches its safe dock.

Pirate haulers need no shipment escort when every route system is in their faction's
persisted `pirateTerritory.claimedSystemIDs`: the territory plan's own nullsec home
region. Hunting grounds and a base's wider operating area do not extend that claim.
Pirate all-escort convoy wings share the escort reserve contract and protect only
their own faction. Mining continues to use its existing expedition reservations.
An active mining trip or meeting cannot share its escort with a shipment. A completed
empire mining escort waiting at the miner's berth may take a shipment when still
supplied and free from combat; its saved hull and original home survive that handoff.

Shipment escort reserves may travel beyond their base's operating area with no
jump-distance cap, including foreign highsec, lowsec and nullsec through real gates.
Their original base must remain authorized; police and defence retain their own areas.
Only specialist escort reserves answer shipment calls: empire escort corporations'
wings and pirate escort wings of the hauler's own faction. Police, patrols and
corporate guards are never borrowed; without a free escort the exposed hauler waits.
High-security valuable cargo also asks for at most one escort reserve and can leave
without a wing. Reported-threat responses retain their existing guard pools,
strength requirements and area rules. A reported threat inside pirate home
territory still makes the hauler wait for that protection.

Monitor's existing fleet fields show `waiting-for-escort` in `lastTransitionReason`,
the escort in `guardFlightIDs`, and its client in `escortsFlightID`.
Free pirate wings show `escort-reserve-ready`. The persisted flight owns the escort
trip separately from cargo settlement; waiting and restart neither refund nor
duplicate the cargo. A returning hauler cannot take another job before this trip ends.

Guard candidates are classified once per kind in a synchronous protection sweep,
which dispatches at most 16 calls. Shipment calls claim one wing each; reported-threat
calls retain their existing limit of four. Readiness and reservations stay live on
each call; the roster, route and readiness memo are discarded after the sweep.

## Ordinary equipment, salvage and named fittings

Ordinary SDE recipes whose ingredients are minerals, salvage or planetary materials
consume those ingredients. T1 rigs therefore use their actual salvage recipes.
The registered product policy is authored by item name and compiled from the
installed target-build static data.

Named/meta fittings without a usable blueprint have explicit faction fabrication
recipes. Their mineral budget is 82% of the catalog price anchor, apportioned 60%
Tritanium, 25% Pyerite and 15% Mexallon by anchor value, with quantities rounded up.
This is a mineral cost, not a wallet withdrawal or a free stock grant. Factory time
is five minutes per fitting and thirty minutes per hull before existing production
modifiers. These are initial balance values, not measurements of sustained output.

## Advanced production

Ordinary registered products and pirate faction hulls have permanent manufacturing
access. The 17 pirate hulls use their own faction's physical NET Resonators plus
Tritanium, Pyerite and Mexallon, with the full remaining native ingredient value
split 60/25/15. Their reviewed bills are in `factionHullBills.json`; no datacores or
success roll are needed. Like other permanent products, they use the existing
direct manufacturing line without a finite blueprint asset.
Existing research copies remain held and unused; running research finishes normally,
without refunding spent datacores. This takes effect on boot without changing stock.

T2 products still build only from finite blueprint copies that factions invent from
accrued datacores and decryptors: see [Exotic materials](EXOTIC-MATERIALS.md). NPCs do not buy
datacores, train research-agent standings, or build the old advanced
component/reaction chain. Player industry services retain their normal rules.

New empire advanced recipes consume the **refined outputs** of these former
default ingredients at normal 50% yield (owner decision 9, 3 October 2026):

- An advanced ore from the existing lowsec resource families, including variants.
- A moon ore from the existing moon resource policy.

The default volume bill becomes exact refined-material quantities. Already
installed and pending jobs retain their recorded inputs. There is no moon-tier restriction.
A module or drone costs 120 m3 advanced ore plus 60 m3 moon ore. An ammunition run
produces 1,000 units for 400 m3 plus 200 m3. Hulls use one tenth of their static
volume, bounded to 1,000–30,000 m3 advanced ore, plus half that volume of moon ore.
Modules, drones and ammunition take five minutes per run; hulls take thirty.

Existing escorted lowsec expeditions supply empire ore. All advanced and moon ore
is refined, with working targets on outputs rather than raw grade shelves.
[Mineral reserves](MINERAL-RESERVES.md) supersede those former shelves.
An empire without delivered materials waits; access to a recipe does not grant
its ingredients. Existing public stock purchases can still supply finished goods.

Pirate bases cannot use the empire lowsec expedition permissions. Their advanced
products use EVE's native manufacturing ingredient value, scaled to the faction
recipe's output batch, **minus the saved value of any faction part charged
physically**, with a floor of zero (owner decisions, 12 October 2026, #305).
The mineral budget is the **lower** of that remainder and the old #223 budget:
catalog price anchor × faction output × 0.82. A cheaper recipe reduces the bill;
an expensive recipe keeps exactly the old bill. The chosen budget becomes 60%
Tritanium, 25% Pyerite and 15% Mexallon by value, rounding each mineral up once
per faction run. The physical faction NET part stays in exactly its previous
quantity. Empire advanced bills and ordinary fabrication bills are unchanged.
Build times, installation fees, finite copies and slots keep their existing rules.

The deterministic source is
[`pirateAdvancedBills.json`](../server/src/_secondary/pirateAdvancedBills.json),
compiled by `node tools/industry-probe/pirate-bills.js <CCP blueprints.jsonl>`.
It saves each native blueprint, output, ingredient quantity and valuation,
physical faction parts and their valuations, the old budget and mineral bill,
and which rule won. The original saved `fundedMaterials` path remains available
for capped items and fallbacks. The current reference is CCP JSONL build **3396210**, released
**16 June 2026**. Valuation uses a positive LU static catalog anchor first,
then the ingredient's SDE `basePrice`; an ingredient without either is valued
from apportioned manufacturing/reaction inputs. Unpriced leaves or cycles make
the value unusable. Native recipe valuation uses no market quote or output-item
price; the saved output-item anchor and 82% factor apply only to the old-bill cap.
The basket's saved unit prices are **4.25 / 21 / 76 ISK**. This is a static
balance rule, not a claim about current EVE market prices.

One Khizriel's full native value is **140,096,000 ISK**. Its 100 physical Angel
NET Resonators have saved value **50,000,000 ISK**, leaving **90,096,000 ISK**
for minerals. Its new bill is **12,719,436 Tritanium + 1,072,572 Pyerite +
177,822 Mexallon + 100 Angel NET Resonators**, replacing 52,094,118 / 4,392,858 /
728,290 plus the same NET.
One faction run of **1,000 Conflagration M** has native value **69,696,000 ISK**
(250 native four-crystal runs): **9,839,436 / 829,715 / 137,558** of the three
minerals, replacing 37,044,706 / 3,123,810 / 517,895. A Large Hyperspatial
Velocity Optimizer II keeps its old **28,942 Tritanium + 2,441 Pyerite + 405
Mexallon** bill because its native recipe is dearer. No pirate advanced bill
can exceed its old bill; the 95 products that rose under the full-value rule
keep their old bill.

The saved advanced table retains its reviewed native recipes and valuations,
including the 17 pirate hull entries now superseded by permanent hull bills.
An absent, unusable or output-mismatched saved entry keeps the old bill; it
does not grant free inputs or invent a price. The compiler reports such
exceptions for owner review. There is no world migration or stock refill.
On first load, open output requests keep their quantities and identities; their
next ordinary audit replans uninstalled inputs at the new bill. Already
reserving or running jobs keep their frozen input quantities, including any
committed partial debit, and finish through the existing once-only receipts.
They are neither repriced nor refunded. New jobs use the saved new bill.

Gas reactions, moon-goo reactions and advanced components are not dependencies
of these faction recipes; datacores and finite copies are, through invention. Ice mining
and existing ice-product supply remain separate from this advanced path.

## Production runs where a worker is stationed

A production line starts only at a station where an eligible Manufacturer is
stationed. Workers never install jobs at another station. The planner
therefore chooses producer stations from the stations that host a worker, not from
the stations that happen to hold stock, and asks the existing freight and refining
to bring the inputs there: a `production_input` demand is raised for the worker's
station, finite faction stock is hauled to it, and ore already on a dock is refined
where it sits and hauled on. Nothing is created or teleported; stock a station does
not have keeps the line waiting.

The scheduler builds one worker index per pulse from the same filters that
`choosePilot` applies (authoritative Manufacturer, eligible employer, no research
reservation, scheduler-eligible work availability, a free slot), so a planning
answer cannot disagree with what the scheduler will accept. A candidate at a
station without a worker or without a free slot is skipped before it uses one of the
pulse's start budget and is counted in `industryCandidatesSkippedNoWorker`
(stations left out of the scan: `industryStationsSkippedNoWorker`).
`industryInstallBudgetSaturatedPulses` means the cap was reached by jobs that
actually started, excluding refused starts and unpaid copying holds. Each pulse
visits its finite regional and priority candidate list at most three times:
production, invention, then blueprint preparation. It yields every 16 candidate
visits, including refusals, and rebuilds its blueprint lookup after a yield.

### Build slots, research slots and the copying share

A Manufacturer's skill tier sets two separate pools of the same size: build slots and
research slots, 2 / 7 / 9 / 10 for entry / competent / experienced / specialist. A
build job takes only a build slot and blueprint research, copying or invention only a
research slot, so neither waits behind the other. The one table is `TIER_POLICY` in
`manufacturerResearchSkillPolicy.js` (`manufacturingJobSlots` beside
`scienceJobSlots`). It grants Mass Production and Advanced Mass Production the way it
grants the laboratory skills, so the scheduler, the identity bridge, the coverage
audit and the projections all derive the same number from the skill map.

A new world deals tiers per faction: its ten Manufacturers are 2 entry, 4 competent,
3 experienced and 1 specialist at the default tier weights, 69 build and 69 research
slots. A saved world keeps the Manufacturers and tiers it has. Policy revision 3
gives them their tier's build slots once at the next start; the receipt in
`manufacturerResearchSkillPolicy` makes every later pulse a no-op, and an interrupted
upgrade repeats to the same result. Tiers, invention specialisations and every other
skill are left as saved.

A faction's running copy jobs may hold at most a quarter of its build-slot count
(rounded down, at least one; 17 of 69 in a new world), taken from its research slots.
It is a ceiling: nothing is reserved, invention may use every research slot copying
does not, and a copy already running is never stopped. Blueprint material and time
research are not copying and are not capped. `industryCopyStartsHeldByFactionCap`
counts copy starts the cap held back. The 320 running-job ceiling and the starts per
pulse are unchanged.

Manufacturer eligibility is stamped from one station view, the faction industry
planning view that production is scheduled against, by both the per-tick actor sync
and the production pulse. The raw catalog lists some empire stations without a
production profile; stamping from it in one place and from the planning view in the
other made eligibility flip between two answers.

## Pirate production facilities

A pirate corporation's own headquarters is a production facility for its faction.
The station must be an assigned headquarters base of that corporation and owned by
that same corporation, which is the test pirates already pass to hold faction stock
at a station. A headquarters the corporation does not own is refused, not shared,
and listed in `pirateFacilities().denied`. The facility gets the same planning
profile an empire industry base uses, so every pirate faction has a production queue
at the station where its Manufacturers live (Guristas 60012568, Angel 60013069,
Blood Raider 60014944, Sansha 60014326, Serpentis 60012859 in the shipped world).

A facility starts with no manufacturing inputs. Its supplies come from the pirate
faction's own mining, refining, recovered salvage, funded purchases and freight.
The owner's 8 October 2026 exception gives each faction one finite allowance of
all 60 published salvage types, split between its Manufacturer workplaces; see
[the salvage allowance](EMPIRE-ECONOMY.md#one-time-manufacturer-salvage). It grants
no minerals or other manufacturing inputs. No worker is created for a facility.

All nine factions also hold the originals listed in the blueprint authority.
Pirate libraries belong to their listed pirate corporations at existing owned
stations. Source copying can adopt those real originals; finite invented-copy
requirements, fabrication recipes and cross-corporation permissions are unchanged.

### Selected extra factories and reserve docks

Each pirate faction also has these explicitly selected, owned operating stations.
Headquarters retain their existing addresses and permissions. Ownership by a pirate
employer alone does not select any other station.

| Faction | Extra factory | Extra ore/refinery reserve dock |
| --- | --- | --- |
| Guristas | H-PA29 60012571, Guristas Assembly Plant | 6NJ8-V 60012556, Guristas Logistic Support |
| Angel Cartel | K-QWHE 60013060, Dominations Assembly Plant | Same station |
| Blood Raiders | Z3V-1W 60014941, Blood Raiders Assembly Plant | 1DH-SX 60014945, Blood Raiders Logistic Support |
| Sansha's Nation | LGK-VP 60014329, True Power Assembly Plant | Same station |
| Serpentis | A-1CON 60012862, Serpentis Corporation Chemical Storage | Same station |

`pirateIndustryStations.json` owns the selection. Load checks each named employer,
physical owner and converted station/system pair; a refused entry logs its faction,
station and reason. Fresh and upgraded worlds read the same list without rebuilding
their population or stock. Selected factories use the ordinary planning profile.
Reserve-only docks have input and ore shelves with the existing shared reserve
targets, no finished-product shelves or production queues. Their real refinery
yields set ore targets and output. Selection grants no minerals, equipment or
blueprints and adds no manufacturing material grant.

The initial authoritative Manufacturer roster splits equally between its HQ and
extra factory; an initially odd roster leaves one more worker at the HQ. A durable
identity assignment fixes each destination once. AI pilots are capsuleers: a
Manufacturer keeps the assignment after death, respawns at the home clone station
and returns to work. Death never rebalances the factories. When a Manufacturer
retires, the replacement identity inherits that worker's workplace; hires beyond
those replacements fill whichever factory is short. Restarts and roster order
cannot send surviving workers back and forth. A selected worker finishes any
current job or reservation at the old station before moving, and takes no new job
while waiting. The economy
saves the workplace before updating the actor's workplace and per-actor Manufacturer
work declaration. A flight can include workers at both factories; restart recovery
rebuilds those declarations from the durable workforce. Actor/flight homes and
issued fit receipts remain where their ships and spares are held. The workforce
index and scheduler use the saved workplace.

Existing faction haulers can pick up and deliver finite goods between the HQs and
these selected addresses through the existing legal route checks. Their home bases,
issued equipment and spare fits remain at their current addresses. Monitor's
Facilities view identifies factories, reserve bases and owned stations not selected
for industry, with the permission reason and Manufacturer counts. Pilots shows the
same workplace through its authoritative Manufacturer projection.

## Salvage fleets

A salvage fleet contains a Cormorant salvager and two Merlin escorts. It consumes
three places in the existing population budget, with a 4% planning share. Newly
planned fleets wait docked for work. They claim a known wreck site, use the normal
mission journey through space, recover salvage, and return to their departure base.
No available fleet or no known wreck location means no recovery.

Physical flight casualties now register salvage opportunities as settled encounters
already did. Wrecks claimed by players cannot also pay the NPC crew. The carrier
holds at most 225 m3 of recovered salvage; excess recovery does not become stock.
Salvage appears in its cargo and follows the existing journey cargo state. Losing
the carrier prevents delivery; an escort casualty alone does not discard its cargo.

The economy credits salvage only after the return and a successful durable job
checkpoint. Per-job/item receipts prevent repeated completion from duplicating
stock. Dispatch is bounded to six new jobs per pulse and 48 active jobs. Closed
records expire after seven days. Old timer-only jobs are retired on upgrade rather
than delivering cargo that no fleet carried; unclaimed sites can be dispatched again.

The owner's 8 October 2026 exception supplies the finite
[Manufacturer salvage allowance](EMPIRE-ECONOMY.md#one-time-manufacturer-salvage).
After it runs out, normal recovery and delivery must supply further material.
Retired opening-grant markers and receipts are kept; their proven available
leftovers may be removed only by the
[operator-reviewed cleanup](EMPIRE-ECONOMY.md#receipt-reviewed-free-material-cleanup).

## Automatic planetary output

Planetary materials remain registered recipe inputs, but passive generation is
disabled. The historical ten-units-per-minute clock, 5,000-unit cap, markers and
receipts are retained as evidence and never advanced by this policy.

## Planetary operators

Planetary goods now come from each faction's PI operators (#260). Two of the
faction's single-pilot courier (shuttle-pack) slots are designated operators; the
pilots keep their employer and role and keep flying their courier routes, and the
planet work runs in the background. The faction's network-wing shuttle is never
taken. Each operator works up to five planets in the faction's operating
territory, or up to two routable jumps outside it when the territory lacks a
planet type. Pirate operators also use planets along their lowsec corridors (the
lowsec systems their mining expeditions and convoys work), after their home and
base systems and before planets outside territory. A planet needs a station in its
own system, which is where its goods are collected.

Fresh worlds that convert shuttle places to haulers retain the eligible
single-pilot travel places as single-pilot hauler packs. Their existing operator
keys preserve the two-operator default and three-operator limit without taking
miners or ordinary freight wings. Planet work remains in the background with
the same staffing holds, rates and custody. Saved shuttle populations keep their
original operator places.

Each planet has two lanes. A lane makes one product directly (P1 to P4 are
abstracted at the planet) at 6,000 raw-material units an hour, so it makes 40 Water
or 2.5 Nanites an hour. Production stops at the lane's cap: the recipe need for the
product plus half again, never more than 1,000 m3. Time spent full is lost, not
banked. An operator that is retiring, on a one-hour task hold or respawning works
no lanes until it returns.

Goods stay on the planet as finite stock. Faction freight offers them to real
haulers docked at the planet's station: first to a factory that asked for them,
then to the faction hub up to its reserve (ten recipe runs plus half again), then
to the hub again up to a larger surplus cap of three times that reserve. Taking
the cargo removes it from the planet; only delivery credits the destination. A
lost hauler loses its cargo. Cargo a hauler could not deliver (a cancelled pickup,
or cargo brought back after an hour's hold) is unloaded as ordinary faction stock
at the pickup station; nothing goes back onto the planet. Offline time is credited
once on restart, within each lane's cap, with a receipt per lane.

Haulers may collect that unloaded stock from a station already recorded as this
faction's pickup berth for a planet. This permission covers processed planetary
goods only, including an old product after a lane changes product. It grants no
manufacturing, fitting or general warehouse access there. A new withdrawal checks
the current planet/berth record; a committed collection retains its custody receipt
through restart or lane retirement. The destination must remain an authorized
faction station and the normal finite cargo and route limits still apply.

When a planet's pickup station is itself the destination (a planet in the hub's
own system), a cargo hauler docked there still makes a short timed trip to the
planet and back: it is held for six minutes, then picks the goods up and unloads
them, both with receipts. Nothing is collected instantly, and the goods stay on
the planet until the hauler returns. The trip is timed, not flown in space.

Hub stock above the reserve is the seam for later market traders (#255):
`hubSurplus()` in `planetaryOperators/surplus.js` reports, per product, how much
the hub holds above its reserve, which a trader may move to a sale station
through ordinary faction freight. No trading exists yet.

| Setting (`planetaryOperators/config.js`) | Default | Decided by |
| --- | --- | --- |
| Operators per faction | 2 | owner |
| Planets per operator | 5 | owner |
| Burst buffer | +50 % | owner |
| Storage per lane | 1,000 m3 | owner |
| Reserve size | 10 recipe runs | owner |
| Lane cadence | 10 minutes | owner |
| New pickup offers per pass / open at most | 2 / 24 | owner |
| Nearby planets outside territory | up to 2 jumps | owner |
| Hub surplus cap (`hubSurplusCapFactor`) | 3 x the reserve | tunable |
| Hub-system planet trip (`hubPlanetTripMs`) | 6 minutes | tunable |
| Pirate corridor systems scanned (`maxCorridorSystems`) | 48, nearest the home first | tunable |

One economy pulse re-plans one faction and accrues at most sixteen lanes. The
Monitor's Requests view lists the faction's operators, planets and lane stock with
their blockers. Planetary goods already held in an upgraded world are kept. All 83
goods, 68 schematics and the twelve direct recipe inputs have been checked against
build 3396210 reference data (issue #260).

A lane keeps its product and custody record while its picked-up cargo is still out.
Delivery, loss or unloading at the pickup station closes that custody once per
original lane debit. A retired lane stays until both its stock and outstanding
cargo are settled. Repointing waits for that stock to drain and makes no more of
the old product in the meantime. Because undelivered cargo never returns to the
planet, a lane's stock never exceeds its cap.

## Existing worlds and validation

Recipes remain available on the next economy pulse. Existing
populations are preserved: a new fleet family does not silently replace active
pilots. Plan a new NPC population through the documented NPC reset workflow when
ready to deploy salvage fleets. The played world is not reset by this change.

The coverage guard requires zero missing replacement types. Tests cover every
current traffic doctrine, material consumption and output replay, zero new material
grants, historical marker preservation, pirate access, and salvage travel/cargo/delivery
boundaries. One-time weapon ammo and receipt-reviewed cleanup are described in
[Empire supplies](EMPIRE-ECONOMY.md#one-time-starting-ammunition). These checks do not
measure live salvage yield against sustained combat losses.
