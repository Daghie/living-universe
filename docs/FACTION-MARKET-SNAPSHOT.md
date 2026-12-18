# Market inspection data

`server/src/_secondary/factionMarkets/snapshot.js` exports
`buildMarketSnapshot(input, options)`. It reads only the objects supplied by its
caller and returns plain JSON with `schemaVersion: 3` (3 adds `phantomBids`, the phantom
NPC buy order service's own block from `input.phantomBids`, else `null`; see
[Phantom bids](PHANTOM-BIDS.md)). It performs no market
request, store read, startup or pulse, and keeps no cache. Prices and stocks do
not change. The full field contract and bounds are documented at the top of the
module.

## Wiring for LU Monitor 2

Add an explicit bridge read route and an Economy sub-tab when that area is ready.
Do not attach this projection to the general status response or a pulse. Call it
only for a market inspection request, with one synchronous generation of:

```js
buildMarketSnapshot({
  catalog, // STATIONS, TRADE_GOODS, getTargetQuantity(station, good)
  stockMap: lastStockSnapshot, // existing pilot stock cache, no daemon refresh
  factionBalances: factionStock.balances, // station-local available ledger rows
  stationTrades: runtimeState.stationTrades,
  procurementOrders: runtimeState.procurement.orders,
  factionAccounts: runtimeState.procurement.factions,
  employerOf: factionProductionOwners.getEmployer,
  nowMs,
}, {
  topItems: 50,
  maxRowsPerStation: 50,
  maxTotalRows: 5_000,
});
```

The runtime's current ledger `getIndustrySnapshot()` also materializes custody,
receipts and deployments. This change therefore exports the pure function and
does not install a runtime accessor that would silently read that wider store.
LU Monitor 2 should pass an already available station-balance generation, or add
a narrowly scoped balance accessor with its own cost review. Do not reconstruct
balances from the whole world. Pass the catalog/target view appropriate to that
same generation. Missing inputs mean no supplied rows, not a verified empty world;
the bridge must show unavailable sources rather than label them empty. If the
bridge retains a response, bound its size and lifetime (3 minutes for the world build since b28
#578, which carries its age; 60 seconds before).

Display `summary.rowsTruncated`, `summary.stationsTruncated` and each station's
`rowsTruncated`. Summary counts, item price statistics and concentration cover
all supplied catalog stations, including detail rows omitted by the limits.
The default station detail limit is 2,000; the hard limit is 5,000.

`quantity` includes public stock, available faction custody and open sell escrow.
Show `publicQuantity` and `factionQuantity` separately: custody is not a public
listing. Open asks carry their separate volume in `asks.volumeLeft`. An unstocked
public row's stale price is not a listing; unlisted custody has no listed price.
Item medians weight stations equally. `priceVsAnchor` and `spreadRatio` are ratios:
1.2 means 20% above the reference or cheapest listing, respectively.

Concentration measures gross faction-side fills before fees at the market
station, including paid remote purchases before collection. A transaction with
two recorded faction sides counts on each side. It does not measure unique market
volume or include player-only/seed-only trades. The busiest and top-three shares
are observations; the owner's later 35%/70% targets are not enforced here.

Wired (LU Monitor 2, 24 Oct 2026): `livingEconomyRuntime.getMarketSnapshot({ nowMs, stationID, limits })`
builds it on request from `lastStockSnapshot` (passed only once the stock cache is ready),
`factionResources.listBalances()` (station-local rows only), `stationTrades` and procurement.
The bridge route `GET /market` keeps the world build (no item rows) 3 minutes (`MARKET_CACHE_MS`
180,000 ms since b28 #578; was 60 s) and slices it per faction; `stationID` asks for one station's rows from a one-station build.

The order-level view (each faction order and phantom bid, not the per-station summary) is the
Monitor's Market workspace: `factionMarkets/orderBook.js`, see
[LU Monitor § The Market workspace](LU-MONITOR.md#the-market-workspace-reads-the-order-book).

## History limits

`concentration.coverage.complete` is false because the current economy retains
bounded history rather than a complete 30-day journal. Station buys have
`settledAtMs`; sell fills have timestamps in each account's contribution rows.
Those contribution rows are the sale source, so the undated sale receipts are
not counted again. Procurement receipts have no individual timestamp on this
head. They count only when the original order's whole lifetime falls within the
window; older undated receipts are excluded and counted in coverage. A change to
an order's update time cannot make its old fills look recent. Legacy procurement
settlements without receipts and already pruned trades cannot be reconstructed.
The window includes its start and end timestamps and excludes future fills.

Show the coverage reason beside concentration, including when its reason is
`no trades`. That means no eligible recorded fills, not proof that nothing traded.
Complete-fit depth is explicitly unavailable: this input set has no complete
station fit requirements and the projection does not scan pilots/doctrines to
invent them. Use the existing `status.factionMarkets` / `summarizeFactionMarkets`
projection for cash flow; it is referenced, not duplicated.

## Catalog baseline

`node tools/faction-markets/baseline.js --json <file> --markdown <file>` creates a
deterministic opening-stock report from the catalog and its current price rule.
It reads static reference JSON only and starts no runtime. Importing its pure
`buildBaseline(catalog)` function does not load the real catalog. JSON includes
every catalog station's demand/production multipliers and the authored routes;
the table shows the top 30 items by starting anchor value, then target value.
Imported Tranquility seed orders and faction genesis stock are outside this
catalog-only report. No listing or spread is reported for goods with no seed.
