# NPC station trading

Research date: 15 September 2026. Proposal, not implemented or simulation-tested.

## Recommendation

Use TQ to establish starting prices and trading geography. Size finite stock for
our population's consumption. Factions protect local reserves, sell surplus through
funded public orders, and buy missing supplies at the lowest feasible delivered cost.
Purchases from other factions are ordinary trades. Ownership changes at the market
station; goods become usable at home only after delivery.

There is no stock divisor or pricing formula that guarantees a stable economy.
The reliable part comes from conserving goods and money, limiting commitments,
and testing recovery from shortages before applying the model to a played world.

## What the current tree already has

The source inspection used the active development checkout at commit
`5a160ced9cc018cd7d38d1e043b4ba450263370d`, including its uncommitted changes.
This research branch starts from the named `dev` branch, which was older at
`9f0aea3a7cf82676ffd3113eea02a91e6553d973`. Links below point to the inspected
checkout deliberately. These observations are not a claim that every feature is
merged into `dev` or enabled in the played world.

- Factions already hold station-local inventory, reserve fits, record losses,
  and move supplies with haulers. Bases protect targets and offer surplus.
  Foreign factions cannot use those internal bases. Public trade access must be
  separate from permission to consume another faction's warehouse.
  [Empire economy](../EMPIRE-ECONOMY.md).
- Procurement posts corporation-owned orders tagged `living_economy`, with
  faction cash and escrow. Replacement shortages can receive unlimited funding.
  Its competitive pricing normally stays below existing asks, so posting demand
  does not itself implement active shopping against existing sell orders.
  [Procurement](../../server/src/space/npc/ambientTraffic/livingEconomyProcurement.js).
- Public seed intake withdraws seed stock and credits faction custody at the same
  station. It does not pay a seller. This must become either a recorded one-time
  opening allocation or a paid transaction under the proposed economy.
  [Market intake](../../server/src/space/npc/ambientTraffic/livingFactionMarketIntake.js).
- Seed repricing already responds to stock against a catalogue target. The
  multiplier is `clamp(1 + 0.35 * (1 - stock/target), 0.8, 1.6)`; with nonnegative
  stock its effective maximum is 1.35. This is a bounded inventory rule, not an
  estimate of market-wide supply and demand. Legacy freight also adjusts public
  seed rows and has procurement-fill handling; it needs an ownership audit before
  adding another trader that can touch the same stock.
  [Economy runtime](../../server/src/space/npc/ambientTraffic/livingEconomyRuntime.js).
- A concrete integration concern emerged. Procurement supplies the source tag
  `living_economy`, and daemon insertion preserves it. The regional public buy-book
  query includes only `source = 'player'` rows from `market_orders`; several summary
  queries have that filter too. Sell-book queries have different filtering.
  Verify visibility and matching for each source end to end. This is a source-level
  finding, not a reproduced live-client bug.
  [Market daemon](../../externalservices/market-server/src/state.rs).
- The market proxy already has durable multi-step settlement and retry identities
  for player fills. Reuse the settlement contracts, with explicit faction ownership
  and account adapters. A successful daemon quantity update alone does not prove
  that payment, custody, and delivery all happened.
  [Market proxy](../../server/src/services/market/marketProxyService.js).

## TQ baseline and finite seeding

The v2 importer already reads a public TQ snapshot and filters to supported station
markets. It drops player structures. Its compatibility tables retain one price per
station/item/side: the best price and quantity at exactly that price. They do not
preserve full depth. There is no documented global quantity divisor in its current
configuration. Extending this importer is the shortest route to a TQ-derived seed.
[V2 seeder](../../tools/market-seederv2/README.md),
[implementation](../../tools/market-seederv2/src/main.rs).

V3 is a different economic model. It prices a Jita index from manufacturing cost,
adds an NPC catalogue overlay, and defaults to 2,147,483,647 units per index row.
It also writes synthetic history. Reducing those rows by ten still leaves about
215 million units per item. Preserve its provenance and arbitrage-audit ideas,
but its stock model does not fit scarcity-driven faction trade.
[V3 seeder](../../tools/market-seederv3/README.md).

CCP's regional order API supplies location, price, remaining quantity, side, range
and minimum volume. Regional history supplies daily prices and traded volume.
The global prices endpoint supplies average and adjusted prices, without stock or
station information. Do not treat adjusted price as an executable market quote.
[CCP OpenAPI specification](https://esi.evetech.net/meta/openapi.json).

Define full TQ here as available public station-market coverage across selected
regions. Public data does not promise every private structure's book. The official
structure guide describes authenticated access and docking rights for individual
structure markets; that guide is archived, while the live specification remains
the endpoint authority.
[CCP structure markets](https://docs.esi.evetech.net/docs/scenarios/structure_markets.html).

As checked on the research date, regional orders use pages and `X-Pages`, a
300-second cache, and a 12,000-token/15-minute rate bucket. Honor cache headers,
conditional requests and backoff. A multi-page crawl can mix cached generations;
record page coverage and time ranges, deduplicate IDs, and reject known incomplete
imports. Even complete page retrieval does not make a crawl atomic.
[CCP rate rollout](https://developers.eveonline.com/blog/market-orders-rate-limit-rolls-out-on-february-24-2026),
[rate limits](https://developers.eveonline.com/docs/services/esi/rate-limiting/),
[pagination caveat](https://developers.eveonline.com/blog/changing-pagination-turning-a-new-page).

Proposed seed process:

1. Pin the snapshot, capture date, content hash, region coverage and local static-data
   build. Exclude unknown types and stations. Separate true NPC catalogue goods
   from player-produced goods, using the importer's duration heuristic as a
   classification hint with explicit overrides.
2. Derive reference prices from several days of regional history and meaningful
   order depth. A cheapest one-unit listing should not price the entire economy.
   Preserve separate bid and ask estimates and mark thin or missing markets.
3. Set a total stock budget per item for the active economy before distributing
   it across stations. Start from expected daily consumption times a configurable
   coverage period. Include replacement fits, industry recipes, ammo and drones.
   At startup use plans and pilot counts; later measure actual consumption.
4. Distribute those totals using TQ station shares, restricted to useful local
   hubs. Apply an explicit aggregate allowance for remote player exploration.
   Do not give every station its own full coverage allowance.
5. Keep a `/10` snapshot preset as a comparison. Scale aggregate quantities before
   rounding; do not round every tiny TQ order up to one. Rare goods need per-type
   caps and a small number of chosen destinations.
6. Give seed sell inventory an explicit owner. Import buy demand only when a buyer
   has a budget and a need. A TQ buy order is somebody else's purchasing intention,
   not proof that our world should mint ISK to honor it.
7. Keep skillbooks, BPOs and other unproducible necessities under a separate,
   declared NPC supply policy. Scarce player-produced goods should not silently
   refill under that policy.
8. Freeze the baseline during play. Subsequent goods come from production or
   declared imports. Repeated TQ stock refreshes would erase local scarcity.

## Reserves, sales and purchases

Maintain a local minimum, a desired reserve, and a higher sale threshold for each
required item. These are measured in quantities derived from demand and delivery
lead time, not one universal number of days for all items.

Illustrative calibration only: an ammo user consumes 100 units per day, wants
700 units, and starts selling above 1,000. If it has 1,400 uncommitted units,
it may list 400. Inputs already reserved for jobs and equipment already issued
are outside that uncommitted balance. A small price change cannot make it buy
back the surplus it just listed because buying and selling have separate thresholds.

For purchase planning, count dependable inbound shipments against the request,
but never as usable on-hand stock. Distinguish unfilled market orders from
confirmed shipments. Cancel redundant orders when a shipment or local production
satisfies the need. Reserve a transport slot and purchasing budget before shopping.

Allocate production between internal replacement requirements and export demand.
Sell stock above the protected reserve and commit a bounded share of genuinely
spare production capacity to exports. Do not force a percentage of every output
onto the market during a critical shortage. If every faction consumes everything
it makes, trading rules alone cannot create a sustainable export economy.

Use three purchasing actions, selected by urgency and delivered cost:

- Reallocate own surplus when it can arrive in time.
- Buy an existing accessible sell order for urgent demand.
- Post a funded buy order at a receiving hub when waiting is acceptable.

Evaluate making the item as another supply option. Avoid circular plans where
every factory waits for another faction to produce the same missing input.

## Prices that respond without spiralling

Keep the captured TQ reference as the initial valuation and fallback. Each faction
sets its own bid ceiling and ask from local reserve pressure, production cost,
recent genuine trades and urgency. Actual matched orders determine trade prices.

For a first rollout, keep NPC valuations within configurable bounds around the
reference, update them gradually, and require a meaningful change before replacing
an order. Price bounds constrain NPC decisions, not player listings. TQ prices
should not override actual local trades forever; reliable local history can slowly
take more weight while sparse markets retain the fallback.

Reject self-trading and do not let one tiny player sale or a faction's own quotes
move the reference. Limit exposure per item and faction. Never buy merely because
another buy order raised its bid. A purchase still needs a shortage or an explicit,
bounded trading allocation.

If no acceptable quote exists, record an unmet need. Increasing the price cannot
make an unavailable blueprint, mineral source or legal route exist. Diagnose those
as supply-chain constraints. Early tests must audit mining, recipes, recycling,
unproducible inputs, ISK sources and sinks together.

The user selected sales revenue plus a capped, recorded faction income for the first
rollout. A strictly closed treasury is a later option once recovery is demonstrated.
Unlimited replacement subsidies should be an explicit easy-mode setting, since
they defeat a meaningful wartime purchasing budget. The selected policy is a design
decision for this proposal; the current funding implementation has not changed.

## Where trading happens

Start with one designated public hub per participating faction, preferably an
accessible station near its industry and internal hauling routes. Retain TQ hub
importance as a preference rather than putting everything in Jita. Add border or
regional hubs only when sustained volume justifies another transport commitment.
Do not list the same warehouse stock at several stations.

Evaluate nearby markets first, then a bounded set of reachable foreign hubs.
Compare total batch cost: purchase price, fees, hauling cost, expected cargo loss,
and the cost of waiting. Convert to unit cost only after batch size and haul
capacity are known. Reserve cheap quantities so parallel planners cannot all count
the same offer. Revalidate price and availability when executing.

Foreign purchase grants ownership at the selling station, not access to the
seller's private warehouse. The buyer collects its purchased cargo there and hauls
it home. Foreign trade needs a route policy beyond today's internal own-faction
highsec supply routes. Reject unreachable deals and use a nearer hub or intermediary
where appropriate. Never solve a blocked route by teleporting the goods.

The user selected trade with any accessible public market, while travel, docking and
war policy determine which markets a faction will visit. An enemy-sale embargo is
a separate feature: it needs seller eligibility in matching and cannot be achieved
solely by hiding orders from one buyer. Player resale also prevents a simple
embargo from guaranteeing the enemy never receives the goods.

## Settlement and running cost

Every sell order must hold exclusive custody of its remaining goods. Every buy
order must hold its remaining cash. Match settlement transfers both once, records
the purchase station, and emits durable receipts for collection. Cancellation,
expiry, partial fills, lost replies and restarts must reconcile those same identities.
Two SQLite databases do not share a transaction; use a persisted sequence of steps
that can resume safely, not an assumption of cross-process atomicity.

Use scheduled bounded economy work, outside the 100 ms space tick. Cache books by
region and item; fetch candidate markets once per review, not per pilot. Reconsider
affected items after fills, losses and production, plus a staggered periodic review.
Bound hubs, candidates, open orders and changes per pulse. No measured runtime cost
is claimed until a representative simulation and live qualification have run.

## Smallest useful proof

1. Prove NPC order visibility and all player/NPC buyer-seller combinations on a
   disposable market. Include a restart during placement and each settlement leg.
2. Seed two factions and their hubs from a pinned TQ snapshot. Cover a small complete
   production chain with real doctrine inputs. Compare `/10` against consumption-sized
   stock using exactly the same demand, production and loss schedule.
3. Add funded surplus sales, immediate purchases, internal reserves and foreign
   collection. Keep the existing economy from also consuming those same seed rows.
4. Simulate ordinary trade, a war-loss surge, a lost convoy, a blocked route, an
   input monopoly, price manipulation and a faction running out of cash. Run beyond
   initial seed exhaustion. Include downtime and catch-up behavior.
5. Require conservation of items and ISK except declared sources/sinks, no negative
   stock or double commitments, stable retry behavior, and explainable shortages.
   Measure days of supply, grounded pilots, delivery delays, spreads, trade volume,
   faction cash, subsidies and CPU/I/O cost. Tune quantities from these results.

This session inspected code and official documentation. It did not build a seed,
run the server, change market databases, or prove economic stability. The next
deliverable should be this small simulation and settlement proof, before a full
universe rollout or a permanent choice of stock factor.
