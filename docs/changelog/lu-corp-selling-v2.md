# LU Corp selling v2: price pressure, a trade division and the Market page

How an LU Corp decides how much to sell, where, and what to build for sale, now that it counts
what its own sales do to a bid. The code is under `server/src/_secondary/playerCorporations/market/`,
with the outbox in `jobs/surplusSales.js` and sale builds in `jobs/industryWorker.js`. Ported from
the Dynamic Corp mod (its corp selling v2 steps V-1 to V-11, the hold-line fix after them and the
[stuck goods fix](#goods-built-for-sale-no-longer-get-stuck)). It
builds on [regional sales](lu-corp-regional-sales.md) and changes parts of it, named below.

## What was wrong

- The trader sold a whole stack into the best bids in one pass, and the floor sale took any bid,
  so a corp below its wallet floor sold far under the market and pushed its own bids down.
- A sale job counted a seen bid as if the corp's own units would not move it, and built the run
  count with the best margin, not what each extra run earns.
- Sale goods sat in Industry, Assets or Consumables beside the plans' stock: the planner, kits and
  Corporation Projects could take them, and consolidation hauled them home.
- Moon materials were never sold, and ore was always sold as ore.
- Nothing recorded what the corp spends, so nothing could say whether selling pays its way.

## What it does now

- **A trade goods division.** A fifth hangar division role, Trade goods (Settings > Divisions),
  division 5 for a new corp, which the CEO may move or turn off. It is sale-only: planner stock, kits (LU's kit taker already reads only Assets and Consumables),
  Corporation Projects and consolidation hauls leave it out, and its goods move only for sale or out
  of a decommissioned office, landing in the trade division at the other end. A loose blueprint
  there still counts. Sale jobs deliver into it, and its goods are offered for sale every pass.
- **Price pressure.** `market/pressureModel.js` models a bid as anchor x (0.5 + 0.5 e^-pressure); a
  sale of X ISK adds X / 1 B ISK of pressure, 30% on the station and 70% on its region, halving every
  12 hours. `market/pressureBook.js` records every unit the trader or a sale run sells, at
  `/marketPressure` (one row for every corp: they sell into one market), and turns each bid read
  into an anchor. LU's market runs no such simulation (a phantom bid falls by its own rule), so this
  is the corp's estimate of its own effect, re-anchored on every bid it reads.
- **Stops.** The trader sells a type at a station each pass only down to where the modelled next
  unit reaches its stop: a sale good's unit cost (`/saleCost/<corpID>`) times the stance's margin,
  the 30-day hold line for one of unknown cost; the floor sale's hold line. The floor sale no longer takes any bid, and goes
  cheapest damage first. The hold line is compared with the gross bid, the unit cost and haul net.
- **Sale runs and regions.** A run weighs each seen region by its curve after the haul, carries
  only what sells above the stop, and records what it sold as pressure.
- **Ore or refined.** Below the floor an ore or ice stack is priced as ore and as its minerals (moon
  ore: and moon materials), each on its curve after tax; the refined route must win by more than 5%,
  whole stacks only. Moon materials are now general stock above the kept-back share, like ore.
- **Sale jobs follow demand.** Each unit goes to the station or seen region that nets most for it
  now, on the curve; runs are added while the next run's units beat its inputs and install fee, and
  the job must pay the member's wage. Units on hand, under way or claimed sell first. Corp BPCs are
  candidates up to their runs left. The best profit per build hour wins.
- **Cost ledger and sale goals.** `/costLedger/<corpID>` records wages, install fees, the funded
  reprocessing tax and lost corp-provided hulls (at catalog price), 7 days, each key once. When a
  product still pays and free stock is short, its inputs become a planner goal with source sale
  (`/saleGoals/<corpID>`, at most 5), planned last, held from other batches and the floor sale. Goals
  are raised only while the sale pipeline's expected profit is under the corp's other 7-day costs
  times the stance's ambition.
- **Market stance.** Settings > Tax & wallet (`SetMarketStance`, `/marketStance/<corpID>`):

  | Stance | Ambition | Stop margin | Sale runs fly at most |
  | --- | --- | --- | --- |
  | Cautious | 75% | 5% over the stop | 5 jumps |
  | Steady (default) | 100% | the stop | 10 jumps |
  | Aggressive | 150% | the stop; below the floor, goods of unknown cost under the hold line too | 15 jumps |

- **Scouts.** A scout goes for trade division goods no seen region buys at a profit, goods the
  corp's own selling pressed out, and products a sale build found squeezed, when their next batch
  sold into a fresh curve, less tax, the haul and the unit cost, is worth 20 M ISK. A scouted region
  is judged by what a run would net there less the goods' unit cost.
- **The Money > Market page.** Five figures and five cards (selling now, building for buy orders
  with the skipped candidates, price pressure, trade goods with no buyer, recent sales), computed on
  the server (`GetMarketPage`). The sales log keeps 30 sales; the Production page shows 5.

Each corp sees only its own: the stance, costs, goals, unit costs and the trade division are per
corp, the CEO's alone to set, and the Market page's pressure card shows that corp's own share of
the pressure (its regions and its stations), though the book they press is shared.

## Goods built for sale no longer get stuck

Four defects kept goods in the trade division:

- The hold line is the corp's own sales (the price history holds only real ones), so the corp's best
  sale became a minimum the next bid missed. The planner built to one rule and the trader sold to a
  stricter one. Now one stop (`market/stance.js`) serves the trader, sale runs, planner and scouts.
- Every trade visit paused every line it could not sell for 30 minutes, again and again, so lines were
  not weighed for a run and lost their run tag. Now only a failed sale pauses a line (or one the
  window's trader could sell and the chosen one cannot).
- A run was planned at one pilot's sales tax and priced at another's, above the bid, so it brought the
  goods back. Now a pilot's own tax and hold decide before it leaves, and before a line is tagged; loads
  fill by gain per m3, and among equals the pilot with more Accounting goes. A load must gain 5 M ISK.
- Types no seen region bids for stayed in the outbox. Now the trade division's leave it, are listed
  once as having no buyer and come back when the mark lapses (a day) or a bid shows. Nothing moves.

With them:

- A tag withholds a line from the home trader for 2 hours (a floor sale's 30 minutes), kept per type and
  hub at `/saleRunWait/<corpID>`; then the trader may sell what a home bid takes while a run still may
  take the rest. A type tagged again is left to a run for 5 minutes first.
- What a run sells or loses comes off `/saleCost` once, and stock the corp no longer holds weighs on no
  new batch. With the trade division off (an older corp) the average is taken as it stands.
- A good of known cost sells no further in a pass than 90% of the anchor; the rest waits for the bid to
  recover ("waits for the bid to recover" on the Market page).
- Sale batches may be smaller: every unit must clear its stop. Steady sells sale goods down to break-even
  after tax, Cautious keeps 5%. A trade order ages from the last visit, so a run can go before it.
- Runs and tags saved before this still work; a cost average already skewed corrects as batches arrive.

## Existing worlds

- A corp that was there before has no trade division until its CEO picks one. A layout saved
  before the role reads as trade off. The first start writes `/divisionsTradeSince` once; a corp
  with no saved layout gets division 5 only when its own record says it was created at or after
  that mark (`createdAt`, a FILETIME), whoever its members are. A corp created before the mark,
  with no creation time, or with one later than now (a skewed clock, a copied world) is judged off
  and saved with trade 0, so its division never switches on by itself later; it is saved only
  where the store answered that no row is there (never over a row that is there, valid or not, or
  a table it could not open), and a save the store refuses leaves it off and judged again. A mark or layout that cannot be read is trade off. Until the CEO picks one, nothing in any
  hangar division is offered for sale or stops counting as stock, sale jobs deliver where they did
  before (Industry, Assets or Consumables, by product), held products and sale lines are read from
  those divisions, and the stand-in's hangar roles carry no trade flag. The CEO can turn the
  division off again; a delivery still bound for it then lands as any goods.
- The floor sale stops at the 30-day hold line, so a corp below its floor may sell less than before.
- Below the floor, moon materials above the kept-back share (the stock reserve's percent, as for
  ore) are sold as general stock; before, they were always kept. They still sell only into a bid.
- Below the floor, any ore or ice stack (not only moon ore) whose minerals, on their curve after
  tax, pay more than 5% over the ore itself is reprocessed at the refining hub, the corp paying the
  tax, instead of sold as ore. Whole stacks only; a mineral the plans are short of still keeps ore.
- Sale runs fly at most 10 jumps (Steady) until the CEO picks another stance; before, up to 30.
- With a trade division, sale lines waiting for stacks outside Industry and the trade division are
  dropped once, with a no-buyer mark; sale jobs already running deliver where they were installed.

## How LU runs it

- Market reads go through the existing `marketDaemonClient`, `marketRules` and
  `reprocessingStaticData` domains; the refining yield through the existing reprocessing ones. No new
  `modApi` domain.
- New rows are in `playerCorpPlanning`, which the corp already owns: `/marketPressure`,
  `/saleCost`, `/marketStance`, `/costLedger`, `/saleGoals`. No new table.
- The reprocessing tax keeps its per-attempt command IDs (`attemptCommandID`); its cost is recorded
  once under the tax's own key, whatever attempt paid it. No new debit or credit is added.
- Whole-world cost: the pressure row stores observed anchors only where the corp has pressure (the
  rest anchor at the bid itself), so it grows with sales, not with every bid read, and it is written
  once for the sales of a pass (2 s), not once per sold line. Sale goals are rewritten only when a
  goal's ID, runs or items change or the row is 10 minutes old; with none the row is removed.
- A sale's pressure is recorded once, after the save that settles it. Each corp keeps its own share
  of each region's and station's pressure (`ownLedger`), so another corp's sales never show on that
  corp's page. A write that keeps failing is retried twice as late each time, up to 60 s, and
  warned once. Member stats and the book copy what they read and write fresh copies, so the
  store's cached row never changes without a write that is flushed.
- The scout cooldown is LU's: a scouted region is judged by what a sale run would net there
  (`saleRoute.unitNet`). Bid reads keep LU's bounds and stop at the first unanswered read. A sale
  that threw after the fill counts what the drop shows sold, and that is recorded as pressure.

## Files and tests

`market/pressureModel.js`, `pressureBook.js`, `stance.js`, `saleDemand.js`, `costLedger.js`,
`saleGoals.js`, `marketPage.js`; changed `jobs/divisions.js`, `surplusSales.js`, `industryWorker.js`,
`plannerDeliveries.js`, `centerHauls.js`, `projectProgress.js`, `reprocessTax.js`,
`reprocessForJobs.js`, `wages.js`, `planner/corpStock.js`, `planningRuntime.js`,
`staticDataAdapter.js`, `market/realMarket.js`, `priceBoard.js`, `saleRoute.js`, `saleRuns.js`,
`scoutWork.js`, `trader.js`, `config.js`, `luCommandBridge.js`, `wiring.js` and
`luCommand/client/corpWindow.py`.

Tests: `server/tests/playerCorpPressureModel`, `PressureSelling`, `TradeDivision`, `SaleDemand`,
`CostLedger`, `MarketPage`, `RefineWiring`, `SellingWiring`, and the corp selling blocks in `IndustryWorker`,
`SurplusSales`, `SaleRoute`, `SaleRuns`, `ScoutWork`, `RealMarket`, `PriceBoard`, `Trader`, `Jobs`,
`KitOfficeCounts`, `PlanningRuntime`, `LuCommandBridge`, the window helpers and
`MultiPlayerCorp` (two corps' trade divisions and stances, a member and another corp's CEO refused,
a player who moves corp, costs and goals per corp).

## Still open

- Not live checked in LU. A check must put stock in the trade division and a pressure row in place,
  then run a pass; the Market page needs a real client.
- The pressure numbers are the mod's, not measured against LU's phantom or faction bids.
- The mod's later rule that a sale build of a type built from copies uses a copy (copying the
  original first) came with its industry blueprints change and is not in LU yet: a BPO of such a
  type still builds for sale from the original.
