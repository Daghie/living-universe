# Exotic materials, invention and finite copies

Exotic materials are the only materials that genuinely spawn in the living
economy (owner decisions of 2 October 2026, issues #261 and #262). Everything
else a faction builds with is mined, refined, salvaged, bought or hauled.

## What spawns, where, and how fast

| Lane | Items | Rate per online day, reference faction | Who |
| --- | --- | --- | --- |
| Datacores | the 17 ordinary invention fields | 24 | all nine factions |
| Decryptors | the eight generic decryptors | 1 per 6 days | all nine factions |
| Own ingredient | the faction's own NET Resonator | 24 | the five pirate factions |
| Relic loot | Tangled Power Conduit, Defective Current Pump | 16 | all nine factions |

A reference faction has 1,000 assigned pilots. A faction's rate scales by
`clamp(sqrt(pilots / 1000), 0.25, 2)` and is zero with no roster. Other lanes accrue
only while the faction's own pilots fly something that consumes them: a T2 or
pirate product whose invention needs those datacores, one of its own pirate
hulls, or a rig built from the two salvage types. Unused non-datacore lanes stay empty.
Datacore supply banks when no bill can use it yet: see
[which datacores a faction receives](#which-datacores-a-faction-receives).

Each lane is capped at 28 online days of its rate or one indivisible lot
(160 NET for a battleship), whichever is larger. A full lane discards its
potential output beyond that cap. Only online time counts: the clock is the
faction usage clock, which adds at most a minute per pulse and nothing across a
restart. One review earns at most an hour's new supply; previously banked
datacore supply can be assigned to usable bills at that review too.

The owner tripled the datacore lane on 6 October 2026 to verify invention
(roughly 6 to 18 daily at the saved world's faction sizes), and on 8 November 2026
(#253) set it to 6x (about 38 a day for a faction of ~600 pilots) so datacores also
reach players through faction surplus selling. The live value is the config key
`livingEconomyDatacoreSupplyMultiplier` (default 10 since 6 December 2026, was 6; 1 to 10; a value outside that
falls back to 10; 6 Dec 2026: default raised from 6 to 10); `DATACORE_VERIFICATION_MULTIPLIER` in `exoticPolicy.js` is the default
and fallback. The datacores left for players are weighted Quantum Physics 3,
Hydromagnetic Physics 3, every other datacore 1 (`saleWeights`). Datacore asks price
from `datacoreReferencePrices.js` (the phantom bid universe's own base), not the old
flat 10,000. Phantom bids for datacores (range 333) are clamped to 0.75 x that base, below the
0.8 x anchor ask floor, so buying from a faction and selling to a phantom bid never profits.
**Sale pile (b22 C3 3b, owner 9 Nov 2026).** Each review of the datacore lane serves, in order: the grounded
(priority) bills, the ordinary bills, then the SALE PILE, and banks the rest as untyped progress. The pile is at most
`ceil(livingEconomyDatacoreSalePileDays x daily rate)` units per faction (default 7 days, valid 0-28, 0 = none, an
invalid value = 7) and counts inside the 28-day lane cap, so it creates no extra headroom. Types follow
`saleWeights` (Quantum 3, Hydromagnetic 3, others 1; deterministic, each type within one unit of N x w/21). The pile is
`saleHeld[typeID]` in the datacore source row (after a base move the old station's pile stays there in `saleHeldOld`);
its units are ordinary custody stock at that station. Bill planning, hauler trips and invention count stock minus the
unlisted pile (`datacoreSalePile.billAvailable`), so they never touch it. `reviewSale` lists only the pile. A fill (a player
buying an ask, or the faction selling into a player's bid) lowers it once per fill key (bounded `saleFillKeys` in the row);
cancel or expiry returns the goods and leaves it; it is clamped each review to stock at the station plus units in open
asks, and it survives a restart with the row. Without the ordinary supply view (unit setups) there is no pile.
Its 28-day cap grows with the rate; decryptors, own ingredients and relic loot
retain their separate rates and caps. Existing lots and fractional progress stay.

On 11 October the owner gave waiting pilots first use of that same daily core
supply. Pending replacement items receive the missing fields of one complete
invention attempt, oldest request first, before the remaining cores follow the
ordinary usable-bill order below. The review counts unspent cores at the source, the
faction's workplaces and real collection cargo. A covered bill, an outstanding
attempt or a usable output copy returns its share to the ordinary mix. A failed
attempt can receive its next bill. At the ordinary aggregate cap, only missing
priority fields can still accrue, within the same online rate; ordinary fields
retain the existing cap. Provisionally there is no new daily percentage ceiling:
priority may use the day's supply while bills remain uncovered. A ceiling and
alternative request orders need the owner's decision.

A miner whose legal ore, ice or gas refit lacks modules records its intended fit.
The economy reviews those pilots once a minute and adds their actual absent
module quantities to the existing replacement queue at normal replacement
priority. Modules already counted towards those pilots' fits are excluded from
their missing-only requests' staging allowance; new deliveries can fill the
missing quantities without repeatedly consuming the same partial local stock.
The bill is marked as already reduced by usable stock. Industry and input
coverage must not subtract those same balances again; real running build output
still covers the bill. Ordinary full-package replacements retain their stock
netting and priority rules.
Before a bill changes or closes, the review also recovers any current staging
receipt whose stock debit committed before its request checkpoint. Retirement
or a changed fit therefore returns real staged modules instead of stranding
them. These are direct receipt lookups for open module lines, not history scans.
Finite local stock, real inbound cargo and reachable surplus are shared
between waiting pilots before a request is made. Remote stock protected for that
base's pilots or other open requests is unavailable to them; transferable stock
waiting for a hauler remains Logistics' work. One open request follows each
pilot's issued ship and intended fit across retries and restarts. Arrival, a fit
change or retirement updates or closes it; already staged goods return through
the existing receipted replacement custody path. These requests grant no hull,
module, material, blueprint run, copying fee or time.

Items are credited as receipted lots at one authorized base per faction, its
headquarters first. The base is chosen once and kept. Other factories receive
research materials through the Manufacturer collection flights below. A refused credit (for
example a base that lost authorization) discards that potential rather than
paying it later.

The catalog is authored by item name in
`server/src/_secondary/exoticMaterials/exoticCatalog.js` and resolved once
against the installed reference data. Unresolved names keep their lane idle;
`getCatalog().problems` lists every unresolved or mismatched row.

### Which datacores a faction receives

Owner, 18 October 2026 (#275): every invention input a faction's BPC-producing
jobs need must be generated, and a faction never receives a datacore it cannot use.
The lane therefore supplies only the bills its research factories may start, in this
order: a waiting pilot's replacement (above), then ordinary bills, one at a time.
An ordinary bill is a T2 or pirate item the faction's pilots use, at a workplace
with a researcher, that passes the same gates as a Manufacturer collection flight:
the workplace can make it, fewer than three usable copies exist, and its invention
recipe is all datacores. Owner, 23 October 2026: full finished stock and premium
spares do not block invention; factions prepare copies ahead of replenishment.
The lane alone also skips an
item whose attempt is already running and an item with neither an idle T1 copy nor
the right to copy its T1 original. A faction whose researchers staff the source
(Guristas, Blood Raiders and Serpentis in the saved world) counts only the bills of
that source workplace.

Each review fills the bill closest to complete at the source, ties in catalog order,
so the bill in progress finishes before another starts. A bill is covered once its
whole set sits at the source, at one of its workplaces or in collection cargo
travelling there; partial workplace stock does not count, because a trip loads only
a complete source bill. Covered cores are used up in that order, so two bills that
share a field never count the same core twice. Every item without a copy gets one
attempt before any item gets a second; nothing is supplied past three copies.
Decryptors keep their own lane and stay optional: an attempt uses one only when it
raises the expected runs. The own NET Resonator is a pirate hull's manufacturing
input, never an invention input.

Rate and cap do not change. Owner, 23 October 2026: when no bill can use more cores,
online supply banks toward the existing cap. This uses the saved lane's progress,
untyped until a usable bill needs particular fields; held cores plus banked supply
cannot exceed the cap. Excess is discarded. When a copy is consumed or research
becomes possible, the bank supplies usable bills at the next due review. No offline
supply is earned. Other exotic lanes keep their existing no-consumer rule.
The gates are evaluated once per lane
review (every five online minutes), sharing one review across the nine factions;
`server/src/_secondary/exoticMaterials/researchBills.js` owns them, and the
collection planner reads the same definition. Existing worlds keep every core
already banked: fields that serve a usable bill are used first, including premium
hull invention ahead of need; other fields stay in stock until a usable bill needs
them. No migration or new saved field is required.

## Manufacturer collection flights

The owner changed the destination of invention on 6 October 2026 (#275): a
Manufacturer collects research materials from their existing source station and
brings them to **that Manufacturer's own workplace**. Running and queued factory
jobs continue, and new jobs can use the travelling worker's ordinary slots.
Production, invention and copying retain their existing order and separate slots.

A flight becomes eligible when the source holds a complete datacore bill for one
advanced item the faction's pilots use, with a qualified researcher at the receiving
workplace. That factory must be able to make the item and the faction must hold
fewer than three usable copies; full shelves and premium spare hulls still allow
collection for invention ahead. Pending replacements retain priority. A source copy need not be
finished before collection; the existing
copying planner prepares it independently. The ship carries the wanted attempt's
datacores first, then the remaining datacores, decryptors and other research
materials that fit. Actual item volumes, surviving fitted cargo capacity and cargo
already aboard determine the limit. Loading happens at the source station, and
stock becomes available at the workplace only after the return flight arrives.

| Factions | Ship | Expanded Cargohold I | Small Cargohold Optimization I | Fitted hold (m³) |
| --- | --- | --- | --- | --- |
| Caldari, Guristas | Heron | 2 | 3 | 839.903219 |
| Minmatar, Angel Cartel | Probe | 3 | 3 | 986.886282 |
| Gallente, Serpentis | Imicus | 3 | 3 | 986.886282 |
| Amarr, Blood Raiders, Sansha | Magnate | 4 | 3 | 1159.591381 |

These are name-authored doctrines validated against the static data; holds above
come from the game's fitting calculation. New Manufacturers use these ships.
Provisionally, existing Manufacturers exchange their held Badger for one fitted
frigate at their actual berth, returning the surviving old ship and fit to faction
stock. A durable receipt prevents another exchange after a restart or loss. A
destroyed old ship receives no free replacement. Every faction also records its
permanent T1 production authority for its frigate, the cargo module and the rig;
this grants no materials or money. Each rig requires six Fried Interface Circuits,
four Alloyed Tritanium Bars and three Tripped Power Circuits from salvage.

Provisional dispatch choices, pending the owner's review: one flight per faction,
four worldwide; choose the ready worker least recently served, then actor ID.
The worker must be docked at their own workplace with a usable issued frigate.
Guristas, Blood Raiders and Serpentis already staff the source, so no trip moves
their cores to the second workplace. Ordinary factory eligibility during ship
replacement stays unchanged. A destroyed carrier follows normal wreck survival:
the faction's carried stock is recorded lost, with no remote refund. A restart or
noncombat projection removal keeps the same trip, hull condition and cargo receipt;
it cannot credit research cargo at clone home or reproduce a completed delivery.

The collection, exchange and route policy lives in
`server/src/_secondary/manufacturerTransport/`. Existing owned mission journeys
fly and materialize the single traveller; other wing members stay at the workplace.
The planner runs at most once a minute, building one worker, blueprint, active-job
and pending-replacement view with cached faction demand baskets. Only four active
flights need per-tick advancement;
gate searches are cached by the static workplace/source pair. This adds no market
polling, stock-history walk or changes to freight targets.

## Invention and finite copies

### Waiting factory orders

Factory input reservations retain the existing order: hulls first, then the
oldest request, with product type breaking ties. A waiting order claims nothing
while its blueprint cannot be used or any ingredient in its complete recipe has
zero unclaimed stock at that factory (including stock already held for that
product). Partial positive stock still belongs to the first eligible order,
even when it is too little to finish a large bill. Released stock is available
to the next eligible order in the same pass. The request keeps its original age
and competes in the same place again when the missing ingredient or copy arrives.
Cached input owners are checked even after finished output covers their order.

These are derived scalar reservations, rebuilt from saved requests and current
stock/blueprints after load; they do not move inventory or introduce pools.
Each reservation pass indexes stations and blueprint copies once, reads each
distinct station/material balance once and checks each distinct output recipe.
For S stations, R requirement rows, B blueprint rows and M recipe input lines,
added work is O(S + B + R log R + M), with O(S + B + R + M) temporary storage. This replaces no worker,
production, freight or mining rule and makes no guarantee against starvation
when a large eligible order retains scarce positive inputs.

T2 and pirate advanced products (every `advanced` faction recipe) no longer have
permanent manufacturing access. Pirate hulls are not `advanced`: they are permanent `materials` recipes (see FACTION-ADVANCED-PRODUCTION.md) and need no copy. A factory builds them only from a finite
blueprint copy the faction holds, whether invented or earned under an earlier
chain. A line plans no more runs than its copy has, and spends the runs once
when its inputs are reserved.

A line with no copy installs an invention attempt instead. It may do so ahead
of its other materials (owner decision of 4 October 2026): a line short of its
materials still invents where the attempt's own datacores are in stock, and
the stock-input planner keeps asking for the materials. Owner, 23 October 2026:
each item gets its first ready copy before seconds and thirds, up to three usable
T2 or pirate copies per item, also when finished stock is full. Unused copies
occupy those places; invention resumes when a copy is exhausted. This counts copies with runs left,
including busy copies, rather than adding their runs; exhausted and foreign copies do not count.
One pending invention attempt or its T1
copying step stops another factory preparing an extra copy ahead for the
same faction product. A factory that has the materials is
still preferred as a replacement's producer over one that can only invent. The
attempt consumes the recipe's datacores at that factory, plus one decryptor
when one in local stock raises the expected runs. A T2 attempt also spends one
run of a T1 blueprint copy of the blueprint it invents from (owner decision of
4 October 2026). Any idle T1 copy the faction holds at any of its bases serves,
fewest runs left first, and the copy is locked until the attempt completes.
Without one, the factory prepares a copying job even before datacores or assembly
materials arrive (owner, 6 October 2026). An unused qualifying source copy anywhere
in the faction stops another copy. Within each pulse, ready production receives
the available starts and running-job places first, then invention, then copying.
Refused starts, including missing datacores and unpaid copying, spend no start
budget. Existing payment holds retain their reserved original and worker.
The factory copies the
faction's T1 original into a 10-run copy (or the blueprint's run limit if
lower), taking the published per-run copying time multiplied by the copy's runs,
with no material input bill. It pays the game's native copying installation cost from the
faction wallet at that station (owner, 4 October evening). The price uses the native blueprint
estimated value × 2% × licensed runs, multiplied by the station copying cost modifier (which
includes the configured system cost index), plus native station tax and the SCC surcharge.
The existing game uses a configured cluster-wide cost index, not live EVE market telemetry.
Faction factories retain their existing copying permission at stations without native player
laboratories, including pirate headquarters. Their price uses the native copying system index
and NPC station tax/SCC rates without a laboratory discount; quoting grants no player service.
The frozen quote, faction cash debit and treasury tax sink have one durable job receipt.
Copying uses only the treasury's spendable cash, keeping its separate 5% emergency budget.
Insufficient spendable money holds the job with its required ISK, wallet, spendable cash and
emergency amount visible; checkpoint failure holds it too. Copying starts only after payment
is fenced, and restart/replay
never charges that job twice. Already-running copying jobs from before this update keep their
old terms. The faction's T1 original is a real
corporation original where it holds one; otherwise the economy's own original,
which a faction may have for a registered T1 design it builds with permanent access.
The owner's one-time recorded grant also gives permanent T1 source access for the advanced
products each faction already may build at its factories. It freezes the existing production
permissions, includes its pilots' permitted off-race items, and does not widen T2 manufacturing
rights or create T2 originals. Startup durably records `industryT1AccessGrants` before
publishing pilots, even without a production pulse. Its before/after original-wait counts
include originals in real corporation libraries, including those not yet adopted by the
economy. Later calls check the nine faction receipts without rescanning factories or recipes.
Other designs still need an original or an explicit grant.
Pirate hull research spends no T1 copy. At completion an attempt succeeds or
fails with the chance frozen on the job:

- chance = base × (1 + science levels/30 + encryption levels/40) × decryptor
- a success yields one copy with the base runs plus the decryptor's runs, ME 2
  and TE 4 moved by the decryptor; a failure yields nothing and the inputs stay
  spent.

The roll is a function of the job ID, so a replayed completion cannot change
the outcome. T2 recipes read the published invention activity of the T1
blueprint. Pirate hulls have no native invention; they use a "faction
research" bill, which the owner kept as built on 4 October 2026: the
faction's two empire starship engineering
datacores, 2/3/4/8 per field for frigate/cruiser/battlecruiser/battleship,
with a 30/26/26/22% chance. Pirate hulls also consume their own NET Resonator
at 20/60/100/160 per hull.

### Deep-core strip miner (b30.4)

The Modulated Deep Core Strip Miner II (type 24305) is an ordinary `advanced` product, so it follows
the rules above and has no shortcut: a faction builds it only from a finite T2 blueprint copy that it
invents from the Strip Miner I blueprint (one run of a T1 copy per attempt) and the two datacores the
recipe names (Mechanical Engineering and Laser Physics). Each faction gets one starting module at
first boot so its miners are not blocked until the first invented copy delivers; later modules come
only from invention. The build bill is the same funded minerals as the Modulated Strip Miner II.

## Premium hulls

### Daily faction ship copies

The owner's 14 October 2026 rule adds a deterministic copy allowance for faction
ships their own pilots actually use, where that faction has no listed or adopted
original and the existing factory recipe requires a finite copy. An unused
doctrine earns nothing, and the allowance neither grants nor edits originals.

The owner chose originals instead for the six pirate hulls the per-faction tier
roster now flies (23 October 2026, #308). Angel Khizriel (78369) and Machariel
(17738), Guristas Worm (17930), Blood Raider Cruor (17926), Sansha Succubus
(17924) and Serpentis Vindicator (17740) are in the regenerated original lists,
so the allowance skips them, and no doctrine-supported pirate hull currently
qualifies. The mod's explicit pirate originals still exclude the other eleven
pirate hulls, including Alligator, Ashimmu and Bhaalgorn.

The four empire navy heavy-response templates are Raven Navy Issue (17636),
Tempest Fleet Issue (17732), Apocalypse Navy Issue (17726) and Megathron Navy Issue
(17728). They have no current factory-catalog entry and appeared in neither the
audited stopped roster nor a fresh 1,000-pilot plan. Copies alone cannot add a
recipe or a production permission. They remain outside issuance until those
existing requirements are met; this change does not introduce new navy production.

Provisional defaults are **two copies per faction and eligible hull per 24 online
hours**, each with **one run**, using the normal new-copy efficiencies **ME 0 / TE 0**.
Clocks start empty on first use; a started world waits its first 24 online hours
without losing or resetting any stock, jobs or population. The existing online
usage clock excludes downtime and adds at most one minute per pulse. Unused
copies of that hull throughout the faction, from any source, count towards a cap
of two. With one waiting copy, only one is added; with two, that day's allowance
is discarded. No backlog is banked. Busy and exhausted copies do not count as
unused. Existing faction research and its running jobs retain their own rules;
it can still produce additional copies independently of this issuer.

Delivery chooses the oldest waiting order's recorded permitted, staffed producer
when available, otherwise the lowest-ID permitted staffed factory. It grants no
worker, material, ISK, production permission or science job. Manufacturing still
needs its actual local bill and slots. Existing copy selection serves the whole
faction, so the copy's recorded factory need not be the factory that spends it.
Runs are spent once when manufacturing inputs commit, and the exhausted asset
is removed when the job releases it.

All tuning lives in `_secondary/factionShipBlueprintCopies.js`'s `POLICY`.
Changing `issueScope` from `"hull"` to `"faction"` shares two copies daily across
that faction's eligible hulls: the oldest waiting hull is filled first, then
other hulls with room, ties by type ID. Without orders, type ID breaks the tie.
A scope change preserves copies and serials and starts a fresh 24-hour interval.
The allowance and assets checkpoint together, with pending copies held unavailable
until a refused save can be retried. [Storage and replay](LIVING-ECONOMY-PERSISTENCE.md#faction-ship-copy-allowance).

At most 10% of a faction's pilots may fly T2 or pirate hulls, plus one full
fitted spare ship per faction (owner decisions of 4 October 2026). Pilots keep
their current fits: replacing a hull an assigned pilot already flies is always
allowed, even for a faction above the cap. The cap stops only extra stock.

A speculative premium hull line (stock without a pilot waiting for it) starts
only when all of these hold:

- the faction holds no premium hull in stock at any of its stations and has no
  spare line running;
- the faction is not above its cap (the spare sits on top of the 10%);
- the hull is the premium hull most of the faction's pilots fly;
- that hull's validated intended fit, as those pilots fly it, is known.

The premium cap and spare rule gate building hulls only. Up to three invented
copies of each used premium hull may wait ahead of need, even with a spare or
assignments above the cap. When building is allowed and the spare is gone, a ready
copy supplies the next build without a new invention wait; other build inputs and
worker availability still apply.

No hull line waits for its fit stock, including ordinary ships and pirate premium spares.
Only the hull's own recipe materials and blueprint runs are reserved. Modules and drones
are built/supplied separately, and boarding/refitting still needs a complete finite fit.
Pirates may build the same one spare when at or under the cap; nullsec/own-faction shipyard
permissions, the most-flown hull choice and the faction-wide spare count remain in force.

On a new world only (a fresh install: no saved population and no stock
ledger history), some elite pilots start in premium hulls, up to each
faction's 10% cap after the skill-tier ladder has placed everyone. Elites are
pilots of the top skill tier, `specialist`, taken in a stable order derived
from the world seed. A starter flies an existing authored package doctrine for
its own role and heritage whose hull is premium, at a tier it has earned; only
the tier-ladder roles (police and highsec pirates) have such packages. A pilot
with no premium doctrine to fly keeps its hull. Saved and rebuilt worlds are
never changed.

## Wreck salvage

Defective Current Pump and Tangled Power Conduit drop from Amarr, Blood Raider, Sansha and drone wrecks, by
EveJS's own salvage tables, for players and for NPC salvage fleets. Guristas and Serpentis wrecks no longer give them.

## Monitor and storage

LU Monitor's Industry foot shows invention wins, losses and waits, the number
of accrual lanes, units accrued, and any quarantined lane. Invention jobs and
invented copies appear in the Jobs and Blueprints lists. Each lane is one row in
`livingCorporationStock` under `factionExoticSourcesByID`, written in the same
transaction as its lot. A lot token reused with different contents stops that
lane (`QUARANTINED`) instead of re-rolling under a new ID.

Existing worlds keep their stock, cargo and jobs; installed jobs keep their
recorded inputs. New lane clocks start empty when the world first runs this
code.
