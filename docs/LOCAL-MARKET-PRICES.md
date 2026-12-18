# Local market prices and start stock

New worlds price each station's goods from where they come from, and open with a small mineral
stock at the stations that use it. One switch controls both: `livingEconomyLocalPricing`
(`EVEJS_LIVING_ECONOMY_LOCAL_PRICING`), `auto` by default, or `on` / `off`.

## Which worlds use it

- `auto` follows a policy recorded once in the economy state, like `stationTradingPolicy`.
  A world whose economy state is created now records **on**. A world that already has a saved
  state records **off** the first time it boots on this version and stays off; an upgrade never
  flips a world.
- "New" means the state read at boot has no `createdAtMs`. Every saved state has one.
- `on` or `off` overrides the record for any world. Turning it on for an existing world changes
  prices as rows are repriced and adds start stock only for rows that do not exist yet.
- Off is byte-for-byte the earlier behavior: reference x stock factor, minerals at the 37 hubs.

## The price

`price = reference x (1 + freight + risk) x scarcity`, kept within 0.8x-2.0x of the reference.

| Part | Rule |
| --- | --- |
| reference | the good's catalog `priceAnchor` (see below) |
| freight | 1.5% per gate jump from the nearest station that can supply that kind of good, capped at 12% |
| risk | high-sec 0, low-sec +5%, null-sec +10% |
| scarcity | the earlier stock-versus-target factor, 0.8 to 1.6 (unchanged) |

A supplier is a station with production for the good's category; for minerals also a mineral
reserve. With none reachable the station's regional hub is used, then no freight.
The 5%-per-review step limit belongs to station-trading valuations (off) and is unchanged.
Code: `server/src/_secondary/factionMarkets/localPricing.js`. The runtime's `computePrice` and
`server/scripts/bootstrapLivingEconomyMarket.js` (`--local-pricing on|off|auto`) call the same code.
Distances come from one breadth-first pass per kind of good over the gate map
(`marketTopology.getNeighborSystemIDs`), kept while the catalog's station list is the same object.

**Faction bid floor (b24).** Every economy seed-stock write (deliveries, outputs, the batch writer,
shipyard supply, start stock) prices the line at least 2% above the highest open faction buy order
(empire or pirate procurement) for that item in the same region, rounded up to a cent, so a player
cannot buy the seed line and sell it straight into a faction bid. The bids come from an in-memory
index of the faction's own procurement records (`factionMarkets/factionBidIndex.js`): no market
read, one map lookup per write; the procurement journal adds each bid it saves, a filled or cancelled
bid stops counting at once, and the index is rebuilt after a restart and every 10 minutes. **Player
buy orders are not considered here** (this path never reads the order book; player-to-player trade
is left to players), and phantom bids are never in the index. Fixed starter-shop prices are untouched.

## Where catalog anchors come from

The generated faction goods in `server/src/space/npc/ambientTraffic/factionProductionGoods.json`
use the starter shop's shared build-cost function in `tools/market-build-cost.js`:
V1 manifest price first; otherwise manufacturing blueprint materials (reaction formula if there
is no manufacturing recipe) at V1 prices, divided by output quantity. A material without V1
gets one further recipe level. The last fallback is static basePrice divided by portionSize.
A missing cost leaves the old anchor in place and appears in the generator report.

Catalog anchors have no shop markup: the shop alone adds 25%, while local pricing adds its own
freight, risk and scarcity. T2 ammunition is per round or crystal, never per blueprint batch.
Generated replacements round to whole ISK, retaining the catalog's rounding convention.

The correction is selective: a flat 250,000 anchor, T2 ammo expressed per batch, or an anchor
more than three times above/below build cost is replaced. If this leaves a catalog T1/T2 pair
with T1 at least as expensive as T2, both rows use build cost, including within-3x rows. A pair
whose build costs still break T1 < T2 is reported for review; no premium is invented. All other
anchors stay as reviewed.
Three named per-round build-cost ordering exceptions are retained: Antimatter
Charge / Void S at 18 / 10 ISK, M at 100 / 48 and L at 194 / 120. All six equal
rounded shared cost. No extra premium is invented to force T1 below T2; every
other catalog pair follows the strict ordering rule.
Minerals, ore, raw ice, ice products and moon materials keep their existing anchors.
Existing recipes, target quantities, shipment quantities, production batches and row order
are preserved by the generator; changing a reference price cannot rewrite a faction factory bill.

Regenerate offline with `STARTER_VENDOR_SDE_ROOT` pointing to the parent of
`eve-online-static-data-3396210-jsonl`, then run `node tools/build-faction-production-goods.js`.
`--check` compares without writing; `--out <file>` captures output elsewhere and
`--report <file>` lists changed rows, their price sources and rows without a build cost.
Only static JSON/JSONL inputs are used. No market or world database is needed.

On upgrade, ordinary public GOODS rows move as the existing re-pricer reaches them: at most
8 rows per 15-second pulse by default, within the current planning shard, with a 3% minimum gap.
A selected row moves directly to the computed price. Shop price locks still apply; the shop list
and its price revision are unchanged. PI/salvage outside GOODS do not enter that sweep.
For the 23 salvage goods with legacy procurement definitions, the legacy procurement price still
takes precedence over the generated anchor.
There is no migration, treasury adjustment or stock grant. Trading and other policy switches
retain their existing settings.

## Start stock

Minerals only, once, never refilled (rows stay in the market table when sold out, and the
start-up routine only creates missing rows). Share of the station's catalog target:

| Station | Share |
| --- | --- |
| producer of that mineral (mineral-reserve and boundary producers) | 80% (today's rule) |
| other mineral reserve | 20% |
| border / boundary base | 25% |
| regional hub (new worlds: each [seed station](#seed-stations-b23-o1)) | 5% |
| factory | 1% |

No station opens with more than 35% of an item's start stock. The catalog stores stocking targets,
not daily use, so "about three days" is not measurable there: the shares are tuning constants in
`localStartStock.js`, chosen so the total stays under today's 490.6M ISK of anchor value.
`node tools/faction-markets/localBaseline.js` prints the result and the tuning table.

### Seed stations (b23 O1)

A world created from this version on opens with the hub share (5%) at up to five seed stations
in every region, not at its one regional hub. Null-sec keeps its old opening stock: its regional
hubs, mineral reserves and factory stations open exactly as before; only the new seed stations skip it.

| Rule | Detail |
| --- | --- |
| How many | Five per region, each in a different solar system. A region with fewer eligible systems gets what exists. |
| Security | High-sec first. Low-sec only fills the places high-sec leaves empty; a low-sec-only region gets up to five low-sec stations. |
| Null-sec | Never a seed station (a null-sec-only region gets none; wormhole space is treated the same). Null-sec hubs, reserves and factories keep the opening stock they had before this rule. |
| Candidates | The catalog's economy stations, one per solar system, outside the three excluded regions. |
| Other roles | A seed station that is also a producer, mineral reserve or border base keeps that larger share. A regional hub the plan leaves out (a low-sec hub in a region with five high-sec systems) keeps only its other role. |

"Busiest" comes from static reference data only, so every fresh world picks the same stations.
Inside one security band the order is: the region's catalog hub; more NPC stations in the solar
system; the station's kind from its name (factory or assembly, then warehouse or trading, then
navy); more stargates in the system; higher security; lower station ID. The per-operation list of
station services is not used: it comes from an optional SDE file some installs lack, and the
picks must not differ between installs.

Which worlds: the rule is recorded once in the local-pricing policy (`seedStationsRevision`) when
a world's economy state is created with local pricing on. A world made earlier is never marked,
whatever the switch says, and keeps the start stock rule above with one hub per region. There is
no setting and no migration. Only the opening stock moves: the catalog's regional hub, factory
routes, hauler jobs, faction orders, phantom bids and the starter shop are the same in every world.

Cost: one plan built once per process with the cached start-stock list, never per pulse. At most
five stations times eight minerals per region get a hub-share row, created once at world creation
through the existing chunked `AdjustSeedStocks` path. The 35% station-share cap still applies.
`node tools/faction-markets/localBaseline.js --seed-stations` prints the picks per region and the
resulting start value, which must stay under today's 490.6M ISK; `server/tests/seedStations.test.js`
checks that on a tree with reference data. `server/scripts/bootstrapLivingEconomyMarket.js` has no
world state to read and keeps the one-hub rule.
Code: `server/src/_secondary/factionMarkets/seedStations.js`.

## The starter shop

Removed 17 Dec 2026 (owner decision): LU no longer removes or edits any market seed. Any market
seed is left as installed. The daemon has no `RemoveStarterSeed` RPC, the server makes no cleanup
call, and the launcher no longer runs `removeStarterMarketCopy.js`. A new world is recorded `seedLeftAsInstalled` and, at its first start, asks the daemon once who the
seed is (`seedIdentity.js`; `ConsolidateStations` with no moves and `dry_run`, which writes nothing).
Only an explicit "not foreign" answer (LU's own Standard Market, positively identified by its manifest
marker) gives the world the shop price lock, start stock and seed stations as before. A foreign seed, an
unknown answer or an old daemon gets no LU start stock, no starter shop and no price correction, in every
pricing mode; a transient daemon error is asked again at the next start. Normal living-economy trading is
the only thing that touches such a seed's rows.

With no market file the Windows launcher (`tools/ServerStack/EnsureMarketServer.ps1`) installs the sealed LU Standard Market from
`<market root>/standard-market/market.sqlite` only if its `SHA256SUMS` line matches; otherwise it stops with a message. It never builds a
seed and never replaces an existing market file. The folder is one variable at the top of the script (`$script:StandardMarketFolder`).

The old rules below apply only to worlds made before that date. Their receipts and marks are read, never
written, so those worlds boot unchanged.

## Starter vendor

A world made before 17 Dec 2026 with local pricing on gets one fixed shop at Jita IV-4 (60003760) and New Caldari IV-1,
Poksu (60000682), the two stations that held the old copy. Both stations are identical.

- **List (v3, revision 2, price revision 2):** `server/src/_secondary/factionMarkets/starterVendorList.json`, 2,445
  item types per station, written by `tools/market-starter-vendor/buildStarterVendorList.js` from
  CCP static data build 3396210 and the world's item types (do not edit the JSON by hand; re-run the
  generator, `--check` compares). Owner rules of 27 Oct 2026, on top of every v2 row (v2:
  `tools/market-starter-vendor/v2Base.json`, 1,057 types):
  - **Blueprints:** the full TQ NPC-seeded set: every published blueprint or reaction formula with a
    market group whose product is published Tech I, no meta group, or Structure Tech I. 1,775 per
    station: 1,281 station-buildable, 109 capital (capital ships, freighters, Rorqual, capital
    components, fighters), 385 structures (Upwell, POS, sovereignty, Standup, reaction formulas).
    No T2, faction, storyline or officer originals.
  - **Frigates:** the 24 standard empire T1 frigates and the Venture, 2 hulls each.
  - **Weapons:** base T1 small and medium turrets and launchers, 24 each; every base T2 small and
    medium turret and launcher, 12 each (no Polarized, no large).
  - **Ammo, once:** T1 small rounds, rockets and light missiles 100,000 per type; medium rounds,
    heavy and heavy assault missiles 50,000; T2 small 20,000 / medium 10,000; T2 crystals 2,000;
    T1 crystals 200; defender missiles 10,000; cap booster charges 10,000; nanite paste 5,000.
  - **Invention, once (owner, 28 Oct 2026):** all 23 datacores, 5,000 each, and the 8 generic
    decryptors (Accelerant, Attainment, Augmentation, Parity, Process, Symmetry, Optimized
    Attainment, Optimized Augmentation), 200 each. No T2 originals are sold; T2 comes from invention.
- **Price rule (owner, 28 Oct 2026, price revision 2):** one rule for every row that is not a
  blueprint. Build cost = the V1 price in the committed manifest
  (`tools/market-seederv3/data/price-manifest.json`); else the item's blueprint materials at V1
  prices divided by the number made (a material without a V1 price is costed once more the same
  way; reaction formulas alike); else CCP static basePrice / portionSize, so ammo is always priced
  per round. Shop price = 1.25 x build cost, to the ISK cent, at least 0.01 ISK. Each row records
  `buildCostISK` and `priceSource` (`V1`, `BP-materials`, `S1-item`); a type with no build
  cost is left out and listed by the generator. LU catalog anchors are never used. Examples: Rifter
  574,843.75; Gatling Pulse Laser I 6,305.48 and II 642,629.33; Lead Charge M 38.21; Void S 12.72;
  Datacore - Mechanical Engineering 39,129.84; Parity Decryptor 1,141,812.50. Every T1 on the
  shelf is cheaper than its T2 (tested).
- **Blueprints:** 20 originals of each per station (ME 0 / TE 0, unlimited runs). Price = 10 x the
  shop price of the product it makes (not the SDE blueprint price), each rounded to ISK cents,
  minimum 1,000 ISK. When the product is not on the shelf (capitals, structures, formulas) the row
  carries the product's shop price by the same rule (`productReferencePriceISK`,
  `productBuildCostISK`). Examples: Rifter 574,843.75 -> 5,748,437.50; Retriever 51,646,545 ->
  516,465,450. A fresh character's 100,000 ISK buys 224 of the 1,775 originals.
- **Prices stay as listed:** the vendor does not call the Phase 1 pricer, and its items are not
  added to NPC production or `GOODS`. In a world that has the shop, LU never changes the price of
  a shop type at the two shop stations: the economy's re-pricer skips them, and deliveries,
  faction deposits, procurement and shipyard supply there move only the quantity (the row keeps
  its price). Other stations, other types and worlds without the shop are priced as before.
- **One-time price correction:** a shop made before price revision 2 (policy
  `starterVendorRevision` 2 without `starterVendorPriceRevision` 2) is corrected once at the next
  boot, before stock creation: every shop row at the two stations whose price differs is re-priced
  (quantity change 0), and the shop types it lacks (the datacores and decryptors) are created at the
  list quantity and price. Quantities and items already bought are never touched. Calls go in
  chunks of 256 with stable adjustment IDs; the receipt (`starterVendorPriceCorrection`: repriced,
  created, unchanged) is saved on the policy and one INFO line is logged. A daemon error logs a
  WARN, saves no receipt and is retried at the next boot. A world made now records price revision
  2 at creation and is never corrected; an unmarked world or a revision-1 world gets nothing.
- **When:** created once while the economy is first built, only if the world's policy record says
  it was new at that moment (`starterVendorRevision` at least the list's revision, now 2). An
  existing world, a Phase 1 world made before the vendor existed, and the `off` switch get nothing.
  A world made with the v2 shop (revision 1) keeps it as it is: nothing new is added and nothing is
  removed. Rows are never refilled; a sold-out row stays.
- **Mineral cap:** the 35% station-share cap stays mineral-only; the vendor adds no minerals and is
  exempt.
