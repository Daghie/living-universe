# LU Corp regional sales: seen regions, scouts and sale runs

How an LU Corp decides what to build for sale and where to sell its surplus, now that it can
sell in other regions. The code is under `server/src/_secondary/playerCorporations/market/`, with
the surplus outbox in `jobs/surplusSales.js`. Ported from the Dynamic Corp mod (its regional sales
steps S-1 to S-7). [Corp selling v2](lu-corp-selling-v2.md) changed parts of it since: sale jobs follow
demand on a price-pressure curve, moon materials sell like ore, and what sends a scout.

## What was wrong

- Sale jobs valued a product at the last bid the trader saw, else the catalog price, so the corp
  built goods no region on the server buys (hybrid charges, R.A.M. and R.Db parts), and a 1-unit bid
  could justify a ten-run batch.
- The corp sold only where it had an office: its HQ or its trade hubs. A line with no buyer there
  said "No buyer" and waited, even when another region paid more.
- Moon ore nobody buys sat in the hangar for ever.

## What it does now

- **Sale jobs need a seen bid.** A product is built for sale only as far as the bids seen in the
  last 24 hours where the corp sells (its trade hubs, else the HQ) would buy it: best bid first, net
  of the corp trader's sales tax, none under the 30-day hold line. The batch is cut to the runs those
  bids take. No trader, no seen bid or an unknown hold line means no sale job. The worker reads the
  candidate products' bids before it publishes work, at most 20 market calls a pass, and stops at
  the first call the daemon does not answer. Those reads are kept a day at most, 10,000 at most.
- **Seen regions.** A corp may read a region's buy orders for 24 hours after one of its members was
  there: every 10 minutes the region of each active member's station and base is marked, and a work
  trip marks the region of its stop on landing. Saved at `/marketSight/<corpID>` in
  `playerCorpPlanning`, rewritten every 10 minutes while seen.
- **The price board** reads the best region-range bid of a type in each seen region (at most 100
  market calls a refresh, never an unseen region) and keeps each read for a day. A station, system
  or jump range bid does not count: a sale run sells at the region's closest station, which such a
  bid may not reach. A surplus line with no buyer names the region that pays ("No buyer for X in
  The Forge; Domain pays 1,234 ISK"). A type no seen region buys is not quoted again until a new
  region is seen, or for a day.
- **Scouts.** When unsold surplus is worth at least 20 M ISK (at the best bid seen, else the 30-day
  average, never the catalog price), one member flies to the closest station of the nearest region
  the corp does not see, at most 20 jumps from the HQ, security ignored. Explorers go first. A
  region whose bids reaching the unsold types' prices would not take enough of them, net of tax and
  the haul there and back, for one sale run (5 M ISK) is not scouted again for 7 days
  (`/scoutCooldown/<corpID>`).
- **Sale runs.** A surplus line another seen region buys better, after the pilot's tax and a haul
  cost of 2 x jumps x 50,000 ISK x unit volume / cargo, and by at least 5 M ISK a run, goes on a
  sale run instead of the hub's trade order. An industrialist (the Trader first, then a Hauler) takes
  the stacks into its own hangar, flies to the region's closest station, sells them as the pilot,
  and moves exactly what the sale brought into its wallet to the corp's master wallet. A run carries
  no more than the region's best bid takes. What did not sell goes back into the division it came
  from. Every step is saved first at `/saleRuns/<corpID>/<runID>`, so a restart neither takes nor
  pays twice; goods lost on the way are logged once. A sale whose call fails after the fill is paid
  for what the stack's drop shows sold, never more than the bid pays after tax.
- **Moon ore.** Surplus moon ore with no buyer in any seen region, whose minerals a seen region buys,
  is reprocessed at the refining hub, the corp paying the tax, and its minerals sell as any surplus.
  Moon ore whose minerals do not sell is kept and says so; moon materials are never sold.

Each corp sees, reads, scouts and sells for itself: one corp's members never make a region seen
for another corp, and a run's ISK goes to the corp whose goods it carried.

## How LU runs it

- Market reads go through the market daemon (`marketDaemonClient`), sales tax through
  `marketRules`, and ore yields through `reprocessingStaticData`. No new `modApi` domain.
- The pilot's sale is a stand-in session for the member (`PlaceMultiSellOrder`, `useCorp` false).
  The market credits the member's LU Corp wallet under its own keys, as for any synthetic pilot.
- The corp credit is `corpWallet.adjust` under the run's own command ID,
  `playerCorp:salerun:<corpID>:<runID>:to-corp`. A credit the corp refused is tried again under the
  next ID (`attemptCommandID`, `...:to-corp:1` and on), never the refused one. The member's debit is
  undone in between, and the next ID is used only once that undo has landed; until then each pass
  repeats the same keys.
- The office stacks a run names (planned, being taken, being handed back) are in the corp's
  claimed stacks, read strictly, so a member drop's Stack All leaves them be and stacks nothing when
  the runs cannot be read.
- A trader that left the corp (kicked or gone) has no stand-in session. Its run's unsold goods go
  back keyed into the office division without one (`playerCorpHome.dropToHangar`).

## Files and tests

`market/realMarket.js` (`bidValue`, `bidBook`, `learnBids`, `regionBids`, `averageSeen`),
`market/marketSight.js`, `market/priceBoard.js`, `market/scoutWork.js`, `market/saleRoute.js`,
`market/saleRuns.js`, `jobs/surplusSales.js` (no-buyer marks, `unsoldLines`, run tags, moon ore),
`jobs/industryWorker.js` (`saleFor`, `learnSaleBids`), `jobs/reprocessForJobs.js` and
`jobs/plannerDeliveries.js` (moon ore for sale), `members/workTrips.js` (`onArrive`),
`planner/staticDataAdapter.js` (`isMoonOre`, `isMoonMaterial`), `ships/kitTaker.js` and `wiring.js`.

Tests: `server/tests/playerCorpMarketSight`, `PriceBoard`, `ScoutWork`, `SaleRoute`, `SaleRuns`,
`SaleRunGoods`, `RegionNameByID`, and the regional sales blocks in `playerCorpRealMarket`,
`playerCorpIndustryWorker`, `playerCorpSurplusSales`, `playerCorpReprocessTrips`,
`playerCorpRefiningTrade`, `playerCorpDropToHangar` and `playerCorpMultiPlayerCorp` (two corps, a
member moving corp, two real players in one corp, a kicked trader beside another corp's run).

## Still open

- Not live checked in LU. On a test world, prices differ little between regions, so a live check
  must place its own bids.
