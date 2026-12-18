# NPC station trading

NPC factions can buy shortages, offer protected surplus and collect remote market
purchases with existing haulers. The feature is implemented behind
`livingEconomyStationTradingEnabled`, which defaults to true since bundle 26 (seen
working in the bundle 26 world run). It acts only while the living economy runs.

## Money and opening stock

Each of the nine factions has one treasury shared by its employers. Every
treasury receives one opening grant of 10 billion ISK
(`livingEconomyFactionOpeningGrantISK`), whatever the trading flags say: an
existing world pays it at the next start, before any pulse can spend it, and a
new world pays it when each treasury opens. A receipt on the account stops a
second grant; changing the setting later grants nothing more. The grant is for
testing until faction markets are validated.
Catalog upgrades preserve treasury balances, opening receipts, market escrow and
saved trades; they do not create a new world's funding entitlement.

New faction treasuries receive only the opening grant while its amount is positive.
If it is zero, the previous opening-capital rule applies, including
`livingEconomyStationTradingStartingCapitalISK` (50 million ISK) with trading on.
Existing money is never removed. Factions receive at most one
`livingEconomyStationTradingDailyAllowanceISK` (5 million ISK) per UTC
day while station trading is on. Zero daily allowance makes buying depend on
existing money and sales. Downtime does not accumulate missed payments; moving
the clock backwards does not grant another payment. The war subsidy that topped
up wartime buy orders is off in every mode: war orders spend existing cash only.
Legacy non-faction issuers receive no new funding.

Every treasury keeps a ledger from the first time it is touched. It records,
in whole cents, each money source (opening grant, allowance, starting capital,
the old war subsidy and old pirate ore cash-outs), each fee and tax, real buyers'
payments and payments to sellers, so cash plus escrow always equals the
balance it opened with plus sources, less sinks, plus proceeds, less payments.
Balances from before the ledger are kept and shown; the LU Monitor's subsystem
band has a tile per treasury and flags one above a billion ISK.

### One faction wallet

`livingEconomyFactionTreasuryEnabled` (off by default, needs station trading)
holds a separate 5% emergency budget that grows back only from realized profit.
All other cash is available in every region, including regions without factories.
There are no regional shares, regional minimum or central reserve. Saved allocations
migrate at boot without changing cash, escrow, ledger totals or pending purchases;
an old purchase refund cannot recreate a regional share. A depleted emergency
budget stays depleted. New procurement buy orders, like copying, escrow only cash
above the emergency budget; orders already placed keep their escrow. Emergency
spending remains Phase 2 work. With the treasury on, start-up creates no new
seed stock and the legacy seed-to-faction intake takes no new work; saved intake
still completes.

Existing balances, escrow and goods are preserved. The recorded opening policy is
`preserve-existing-no-grants`: enabling the mode grants no stock, imports no
Tranquility orders and does not reseed the market. Existing public seed stock is
finite and costs money to buy. An exhausted treasury can leave factories short.

## Orders, settlement and recovery

The regional review buys shortages and offers raw-material or finished-product
surplus, retaining at least five thirds of the station target. Fitting and
replacement requirements contribute to that target.

### Surplus sales

`livingEconomyFactionSurplusSalesEnabled` (on by default since b30, needs station trading)
replaces that offer rule with one rule for all nine factions, pirates included,
at their authorized factory stations:

- Minerals keep the #254/#264 reserve floors and five-thirds band.
- Refined ice products (heavy water, liquid ozone, strontium and all four
  isotopes) each keep their own three online days of factory use plus recovery
  needs, or their catalog bootstrap shelf if larger. They use the same local
  and faction-wide five-thirds sale band. One product's shortage does not block
  another's excess; raw ice stays excluded. The three newly catalogued isotopes
  use pinned Jita 4-4 midpoint quotes from the same 3 October snapshot and the
  existing 160,000-unit isotope bootstrap shelf; the four old anchors are retained.
- Finished goods (ships, modules, ammunition, drones) keep twice their spare-fit
  target, and never less than five thirds of the station target.
- Moon materials keep a faction-wide stockpile per material: 10,000 units of
  each R4, 5,000 of each R8 and R16, 3,000 of each R32 and 1,000 of each R64.
  They are listed only once a reviewed snapshot price exists in
  `server/src/_secondary/factionMarkets/moonMaterialPrices.json`; until then the
  blocker `MOON_PRICE_UNREVIEWED` shows. Fill it with
  `node tools/faction-markets/import-moon-prices.js <orders.csv> <source.json> --write`.
- Ore, raw ice, salvage, scrap and structure parts are not offered.

The committed moon prices use the [3 October 2026, 00:15:06 UTC EVE Ref
snapshot](https://data.everef.net/market-orders/history/2026/2026-10-03/market-orders-2026-10-03_00-15-06.v3.csv.bz2),
with both sides quoted for all twenty materials at Jita 4-4. The table records
the archive's SHA-256 and the midpoint of each best bid and ask. It is a fixed
reference, not a background feed. Raw moon ore shadow values include all native
refining outputs at 50% yield; regenerate them after importing a new reference
with `node tools/with-scratch-store.js --world tools/build-lowsec-mining-goods.js`.
An unpriced output stops regeneration rather than assigning a guessed value.

A listing starts from the faction's trade valuation (or the reviewed moon
price) and never goes below the local buy-back price after fees: the cheapest
other seller's ask at the station, else in the region, else that reference.
Seed asks count. Factions pay a fully skilled trader's broker fee and sales tax.
An open offer is repriced at most once a day, and only when the after-fee gain
beats the new broker fee. A raised buy-back floor follows the same rule; a
price reduction does not count as a gain. The 100 ISK minimum broker fee is
included in both the buy-back floor and the relist test.
A listing or reprice also never goes below the best open non-phantom buy order
in the region (player, faction incl. war-premium bids, the faction's own) times 1.02, rounded
up to a cent (b24), so a player cannot buy the ask and sell it straight into a
standing bid. Phantom bids are left out (they sit far below on purpose). It
uses the region book the review already read. If that floor is
more than twice the reference, nothing is listed (blocker
`BID_FLOOR_ABOVE_BAND`). An open offer already under a standing bid is cancelled
in the next review without the daily wait (the relist fee still comes out of
the daily broker budget) and relisted above the floor; when the floor is above
twice the reference the offer is cancelled (free) and not relisted.
Only a deep bid counts: its remaining value (units x price) must be at least
1,000,000 ISK and at least 5% of the ask's value (`BID_FLOOR_MIN_DEPTH_ISK`,
`BID_FLOOR_MIN_DEPTH_SHARE` in `factionMarkets/pricing.js`), so one tiny bid
cannot push a region's asks to the band or force cancel-and-relist rounds that
spend the daily broker budget. Remaining exposure: a surplus ask can still sit
under a smaller bid, so a player can resell at most that bid's own value (under
1M ISK, or under 5% of the ask) into it.
Two guards keep a listing from paying a broker fee on an absurd price (#355).
If the price the buy-back rule forces is more than twice the reference, nothing
is listed and no fee is charged (blocker `PRICE_ABOVE_BAND`); an open offer is
left as it is in that case. A listing whose broker fee would be more than
`livingEconomyFactionSurplusBrokerFeeCapPercent` (default 1) percent of the
faction's spendable cash is made smaller until it fits, or not listed when even
the 100 ISK minimum fee is over the cap (blocker `BROKER_FEE_CAP`). The setting
accepts a number above 0 up to 100. b22 (#355): one daily broker budget per faction,
`livingEconomyFactionSellDailyBrokerBudgetPercent` (default 0.25 percent of spendable cash,
fixed at the faction's first listing of the UTC day), is shared by the surplus path and the old
sell branch; a listing is cut to what is left (blocker `BROKER_DAILY_BUDGET` under 100 ISK), a
reprice needs room for its relist fee or the open ask stays, 90-day relists pay from it, and a
fee debited before a failed placement is still counted. `livingEconomyFactionSurplusCategories`
(default all eight kinds: `["datacore", "mineral", "ice", "gas", "moon", "salvage", "planetary", "finished"]`, of which the last three list only while their own switches are on; an invalid value falls back to `["datacore"]`) lists which kinds may sell once the surplus switch is on; a datacore sells
from its sale pile only. A kind not listed gets no listing (blocker `CATEGORY_NOT_ENABLED`) and its open asks are cancelled (free) — #445: by a sweep at the start of every sale pass while the surplus switch is on (at most 32 cancels per pass over the rows the pass already indexed, no extra read, no fee, stateless so a restart resumes it), not only when the round-robin review next reaches the target; `[]` fails closed. #451: with station trading on and the surplus switch itself OFF, the same kind of sweep takes every open surplus ask off the market: at most 32 free cancels per pass, no relist, no broker fee (the fee paid at listing is not refunded), the unsold units go back to the faction's station stock once, and a datacore sale pile stays as it was. A surplus ask is a faction sell row with `durationDays` (set by the surplus review since #255 Phase 1) or `surplusAsk: true` (from b24); legacy-branch (#254) asks and player orders are never touched. The sweep reads only the pass's active trade rows; once a pass sees none left it stops looking until the process restarts or surplus selling is on again. The Monitor /market answer carries `brokerBudgets` (per faction: dayKey, budgetISK, spentISK). LU Monitor's Market answer shows the
resolved trading switches, the buying guards, a count of station trades by kind,
status and reason, and each faction's five largest open asks by broker fee.
**Test-only datacore speed-up.** `EVEJS_LIVING_ECONOMY_DATACORE_ACCRUAL_TEST_MULTIPLIER=N` (1-1000)
makes the datacore lane accrue N times faster through the same review, bills-first order and lot
credits, so a few-hour proof run sees a sale pile and a faction datacore ask (at the shipped
rate a faction gets about ten datacores in four hours and its bills take them all). Caps, the
sale pile cap and the reported rate stay real. It is honoured only from a source checkout (a
`.git` at the repository root) and refused with one WARN in an install; unset, nothing changes.
Each faction may hold 128 open sell orders. An offer that expired unsold is
relisted on 90-day orders. Each fill and listing fee writes a contribution
row with the purchase cost basis, which is zero for mined and produced goods. Purchases reserve cash;
sell orders exclusively reserve actual faction goods before placement. Brokerage
and sales tax use the market's normal calculations. Same-faction purchases are
refused. Funded procurement bids remain available when suitable asks are absent;
existing bids and purchases count against demand.

**Test-only surplus buyer (b29 #593).** `EVEJS_TEST_SURPLUS_BUY=<characterID>[:<quantity>]`
(`_secondary/factionMarkets/surplusBuyProof.js`, stage `21-surplusBuyProofHook`, source checkout only, never a
config key) plays a player shopper: while surplus sales are on, once per server process and at most 8 times per
world, that character buys `quantity` (default 5) units of one open faction surplus ask through the stock player
buy path, so the sale settles on the selling faction exactly as a player's would. Asks of a station and type not
bought before go first, then the lowest trade ID. Proof: `[SurplusBuyProof] TEST ONLY: bought ... seller_filled=`
(0 = a cheaper ask filled it).

Player sellers use real inventory escrow, wallet credits, tax and transaction
history. Player buyers pay normally, receive real hangar items and see the selling
NPC corporation as their counterparty. NPC buyers receive paid goods
in faction custody. Seller order notifications use the existing proxy path;
notification delivery and market display have not been observed in a live client.

Valuation needs at least five recent completed non-seed purchases and meaningful
volume. It uses a quantity-weighted median, changes at most 5% per review and
stays between one half and twice the captured reference. Small extreme fills do
not move the median; this is not a claim of manipulation-proof pricing.

Trade intents and market sagas live in the existing world-owned economy store.
Goods stay in `livingCorporationStock`. Production never imports the experiment's
private databases. Durable identities protect placement, payments, receipts and
returns across retries. A lost reply retains the commitment. Cancellation or
expiry releases unsold goods only when the daemon's terminal remaining quantity
agrees with locally settled fills. An unexplained difference holds custody.

Losing station access cancels an open surplus order. Its confirmed unsold goods
are recorded lost if the original station is no longer authorized; they cannot
appear at another station. Terminal trade records are pruned after a week (31
days for purchases, which feed valuation); held and uncollected trades stay.

Faction purchases commit only at the quoted price. The market refuses a fill
against an order that closed or changed price after the quote, and the faction's
cash returns; a fill whose committed numbers differ from the quote is held for
reconciliation, never settled at the requested numbers.

### Buying safeguards and Market counters

A faction's offer limit is the smaller of 1.5 times its trade valuation and the
runtime's local quote at the destination station, using that station's cached public
stock and physical catalog profile. It uses the normal pricer before shop price locks. With local
pricing off, the existing reference-times-stock path applies: a 100 ISK reference
quotes 135 ISK at zero stock, 100 at its target and 80 when heavily overstocked.
No pricing switch or trading default changes.

Every seed sell offer keeps ceil(initial quantity / 4) for players (b23 C2, owner
choice A). A starter-shop type at either shop station uses its list quantity, as before:
piles of 24, 2 and 1 keep 6, 1 and 1. Any other seed offer (skillbooks, fixed NPC lines,
the seeded market) uses its initial quantity, which the daemon reports as vol_entered:
a line that started at 1 is never bought by a faction, one of 8 sells at most 6. If players
have already reduced a pile to its reserve, factions skip it (counted as shopReserve for
shop keys, seedReserve for the rest, once per pile per review; since b28 the whole book
is checked, so one review can count far more than 8). Such a pile is dropped before the
8 cheapest offers are tried (b28), so floor piles cannot hide a dearer offer that still has
stock. Player and faction orders have no reserve.

Immediately before a new purchase saga, the funded exchange re-reads a shop-key
or seed order (the purchase carries seedOffer) and checks its current source. A seed quote needs a valid whole remaining
quantity at least equal to the funded purchase plus the player reserve; otherwise
the entire purchase is refused as TRADING_QUOTE_CHANGED and all escrow returns.
The funded quantity is never resized. A collection waits until arrival to check;
an existing ambiguous or completed saga resumes without rejecting its earlier
fill because of later stock. A lookup outage holds escrow for native recovery.

A remote collection is reserved only on routes its hauler may actually fly: every system on
the outbound and the return route must pass the same faction-territory check the flight scheduler
applies (`collectionRouteFlyable`, shared with `runFlight`). Otherwise no job and no escrow are created,
the offer is skipped and counted in `stationTradingBuyingSkips[faction].routeUnavailable`
(blocker `TRADING_ROUTE_UNAVAILABLE`). A collection whose journey does not change for 30 minutes of
world time (`COLLECTION_STALL_MS`) is cancelled as `COLLECTION_STALLED` through the ordinary loss paths:
an unbought purchase returns its escrow, a bought one is recorded lost, once.
Since b29 a pick-up hauler that the territory check sends home (#390) frees its job at once instead of at that
deadline: `COLLECTION_SENT_HOME`, the same refund or loss path, one `[StationCollection] sent-home job= faction=
flight= trade=` line. A cargo hauler on its own planned freight route may also cross another empire's space when its
home high-sec does not connect the two stations.
A collection last seen more than 5 minutes earlier (server stopped, clock jumped) starts its 30 minutes again, so a restart never cancels healthy trips. The clock also waits from the hauler's arrival at the market until the purchase has landed (a live market saga, or arrived and not yet recorded), because the exchange owns the trade then and cannot be cancelled safely. A purchase that never started at the market (hauler arrived, no saga recorded) is refunded once after 2 hours of watched time (`COLLECTION_PURCHASE_WAIT_MS`; server downtime does not count; a saga appearing starts the count over). A hauler caught in the air keeps the cancelled job (so its collection route stays legal) until it docks, for at most one more deadline, then returns to normal duty.

**No silent refusal (b29 #594).** Every buy the review gives up on is counted in
`stationTradingBuyingSkips[faction]`: `needCoveredByBid` (an open buy order already covers the shortfall),
`noBudget` (no cash), `offerBudget` (the cash left buys not one unit of the offer), and the collection refusals
that were silent before: `collectionNotAuthorized`, `collectionCap` (8 open), `noDockedHauler` (no free docked
cargo hauler of the faction at the destination), `haulerCargo` (its hold or cargo value takes not one unit),
`routeProfile` (no route, or the hauler's profile may not fly it) and `routeNotPublic` (not all high-sec and no
escorted route applies). Counters only, also while the market switches are off; no log lines.

The market program holds the same floor itself (b24, plan C). A faction purchase of a seed
row sends `keep_remaining` (the reserve above) with its FillOrder; the daemon checks it inside
the fill's write transaction and refuses with `order <id> reserve floor: ...` before any
quantity moves. So a player who buys between the re-check and the fill makes the faction's
purchase fail, never the player's: the purchase is refused as TRADING_QUOTE_CHANGED, its
escrow returns once, the skip counts as shopReserve or seedReserve, and the server logs
`Seed reserve floor refused faction purchase`. Player fills send no floor and are never limited;
a floor on a player order or a seed buy row is refused as a caller error. The JavaScript re-check
stays: it saves a daemon call. The floor is persisted with the purchase saga, so a retried fill
asks for the same number, and a retry of a committed fill replays its receipt even if the pile
has since fallen below the floor.

Compatibility: the daemon advertises `seed-reserve-floor-v1` in Health. An older market program
ignores `keep_remaining`, so only the re-check guards (the pre-b24 gap: a racing player fill can
leave less than the reserve); the server logs once that the market program lacks the capability.
The update tool sees the changed market sources and requires the rebuild. No database change.

From the fourth kept purchase commitment, the value bought from the proposed
source station must remain at most one third of that faction's kept purchase
value after the buy. Quantities are cut to the largest whole number that fits,
otherwise the offer is skipped. Values use integer ISK cents. The existing
exchange retention owns the history: terminal purchases stay 31 days; held and
uncollected records stay. Pending escrow occupies admission share so remote
collections cannot reuse warm-up. Rejected purchases and other factions do not
count. A prior warm-up or retention imbalance can leave an old source above one
third; that source receives no further buy until the proposed result fits.

Market snapshot schema 2 adds buyingGuards.factions: purchases {count,valueISK},
busiestSourceStation, busiestSourceShare and skipped {shopReserve,seedReserve,buyLimit,
busyStationCap}. Purchase totals cover the kept paid records, including collected
purchases later lost; pending escrow is excluded from these paid totals. Skip
counts accumulate in runtime state per faction and count the first applicable
reason at the review: price, then shop reserve, then source share. A later fresh
seed-reserve refusal counts as shopReserve or seedReserve; lookup outages do not. Source shares
are independent of the snapshot's turnover window and detail limits. These
read-only fields are returned only by getMarketSnapshot, never getStatus or a
pulse result. The Monitor interface is unchanged.

### Pirate buy orders

`livingEconomyPirateProcurementEnabled` (on by default since b30, needs station trading;
env `EVEJS_LIVING_ECONOMY_PIRATE_PROCUREMENT_ENABLED`) lets pirate factions post
funded buy orders at their own stations (their factory and reserve docks in the
regional review). Players fill them by hand; there are no pirate haulers or NPC
fills in this step.

- Same rules as empire bids: 15% shortage, at most 20% of spendable cash per
  bid, the order value ceiling, and the shared 240-order / 40-change caps of
  each review (pirates and empires share them).
- Pirates get at most a quarter of those caps: open pirate bids stop at 25%
  of `livingEconomyMaxProcurementOrders` (60 of 240), and a review places at
  most 25% of `livingEconomyMaxProcurementChangesPerReview` as new or repriced
  pirate bids together (10 of 40). Empire candidates with priority (war) demand are placed before
  any pirate bid in the same review.
- Price: the empire bid price plus
  `livingEconomyPirateProcurementPremiumPercent` (default 10, 0-50). At each
  review the bid is capped below 98% of the lowest ask in the region book at
  that moment: player asks, faction surplus asks and NPC seed lines all count
  (the market's region book lists seed stock as sell rows). With no ask in the
  region the bid is the empire price plus the premium (with an empty book,
  1.1 x the reference price).
  - An ask that appears later (a player ask, or an NPC seed line the economy
    writes at its local price, which does not look at buy orders) is caught at
    that region's next review: an existing pirate bid more than 2.5% above the
    capped price is cancelled (escrow back) and placed again lower on a later
    review. Such a downward change is never held back by the pirate share or
    the 40-change budget and does not count against either (at most one per
    open pirate bid, so at most 60 extra per review; counter
    `procurementPirateSafetyReprices`). Until then a player
    could buy from that ask and sell into the pirate bid. The most this can
    move from a pirate wallet is the bid's escrow (at most 20% of spendable
    cash when placed, and at most 25 million ISK, 100 million at a regional
    hub). Empire bids have the same window today (an empty-book empire bid is
    1.0 x the reference price; economy seed lines can be written down to 0.8 x).
  - Faction surplus asks never list below the region's best buy order x1.02
    (the surplus-side guard, any bid source, pirate bids included). Only that
    guard closes this window for surplus asks.
  - NPC restock never prices a seed line under a faction bid: it lists at
    least the restock markup (`livingEconomyNpcRestockMarkupPercent`, default 5%)
    above the region's best player or faction buy order, pirate bids included.
- Money: escrow comes from the pirate faction wallet. Pirates get no daily
  allowance, so their cash only falls by buying; a pirate with no spendable
  cash posts nothing. A fill credits the goods once to the pirate faction's
  stock at that station and spends the escrow once, through the same fill
  receipts as empire bids. No ISK is created.
- Priority (war) demand is ignored for pirates: no war premium and no
  full-cash war bid. Ore shortages at pirate stations do not send miners from
  this path.
- Turning the switch off: the next reviews cancel open pirate bids (within the
  40 changes per review) and return each escrow once.
- Evidence: `[Procurement] pirate bid placed` log line per new bid,
  `procurementPirateOrdersPlaced` metric, `pirateOpenOrders` in the
  procurement status.

### Imports and dead-stock markdown

b25 L1 (market later phase A). Two switches: imports on by default from b27, markdown off; with both off nothing
here runs, reads or writes. Design: owner decisions D09, D13, D15, D18 of #255.

**Imports** (`livingEconomyMarketImportsEnabled`, needs station trading; env
`EVEJS_LIVING_ECONOMY_MARKET_IMPORTS_ENABLED`), default **on** from b27 (seen working in the b27 run). Today's review already buys sell orders at
other stations and carries them home with an idle faction hauler (the collection saga
below). With imports on, buying in another region follows these rules instead of the
old "home plus the first two other-faction base regions":

- The home region is always read and its offers always go first.
- Another region is read only once the faction:station:type shortage has lasted 24 hours
  of world online time (`/factionUsageClock`; server-off time and pulse gaps over a
  minute do not count). The clock starts when the review first sees the target short
  (needed after open bids), is deleted when it sees it covered, and lives in
  `factionMarkets.importShortages` (at most 768 entries, shared fairly between regions since
  b29 #536: each planning region may hold 768 / regions rows, at least 4 and at most 64; when its
  rows are used up, a new shortage takes over that region's oldest row that is at least 48 online
  hours old without an import (lasting at 24 h, then a further 24 h); entries unseen for 72 online hours are pruned, 32 per
  pass). Since b29 the clocks go only to shortages an import can serve: a station whose own-territory import area
  (12 jumps; with escorted routes on, low-sec too) touches no other region gets no clock (skip counter
  `importNoReach`); a lasting shortage whose import area offered nothing usable (route, price, eligibility) on 3
  visits hands its clock to a new shortage of its region at once (a visit that could not read every import region,
  16-book cap, counts nothing); a world saved by b28 has its old clocks checked 64 per pass and the unreachable ones
  dropped (b28 kept its first 512 for good, so no import ever started). The first imports come about 24 online hours
  after a servable shortage starts. Turning the switch off (or station trading off)
  deletes every clock, so switching on again starts from zero.
- Candidate offers are those in the faction's own high-sec territory within 12 jumps
  of the short station (`livingEmpireTerritory` reach, the same rule the collection
  route check applies), in the nearest two other regions (cached per faction and
  system). The delivered price, ask x (1 + 1% per jump), must fit the usual buy limit;
  cheapest delivered first. The usual seed reserve, busy-station cap, route check and
  16-books-per-review cap still apply.
- At most 20% of a faction's cargo haulers (rounded down) carry open imports, and at
  most 4 imports are open across the world (half of the 8 collection slots). Only idle
  docked haulers at the short station are used, so committed freight is untouched.
- Pirates do not import. One purchase per faction:station:type is open at a time.
- Money and goods: the same saga as every collection. Escrow at the buy, the seller paid
  at the real price when the hauler is at the market, stock credited once on arrival;
  a hauler lost before the purchase refunds the escrow once, one lost after it is a
  recorded loss (D18). The trade row carries `marketImport { fromRegionID, jumps,
  shortageOnlineMs }`.
- Evidence: `[MarketImports] import ...` log line per started import (ending `job=<collection
  job> trade=<trade row>`), one `[MarketImports] arrived faction= station= type= quantity=
  trade=` line when that hauler delivers and the stock is credited at home (same trade id),
  metric `marketImportsStarted`, skip counters `importShortageYoung`, `importHaulerShare` and
  `importRoute` beside the buying skips.

**Dead-stock markdown** (`livingEconomyDeadStockMarkdownEnabled`, needs surplus sales;
env `EVEJS_LIVING_ECONOMY_DEAD_STOCK_MARKDOWN_ENABLED`). An open surplus ask whose
remaining quantity has not dropped for 7 days of world time steps its reference about
10% down: the ask is cancelled (free, unsold units return once) and the next review
lists again through the normal pricing on that reference, paying the relist fee from
the daily broker budget (no room: it waits). At most 5 steps per ask chain.

- The level is a reference, not a price: the buy-back test, the deep-bid floor x 1.02,
  the under-bid replace and the 2x band (measured on the normal reference) still run
  at every listing and reprice, and the daily upward reprice cannot climb above it.
- While the switch is on, every listing and reprice keeps the reference at or above
  half the catalog anchor, the phantom floor (0.8 x anchor while phantom bids are on)
  and the faction's cost basis / (1 - broker - tax), so bought (imported) units never
  sell at a loss.
- A fill restarts the 7 days; a relist starts its own. When nothing is listed and
  nothing is left to list, the level is dropped. State: `factionMarkets.markdowns`
  (at most 512, unseen entries pruned after 30 days, 32 per pass), deleted when the
  switch is off. Evidence: `[FactionMarkets] markdown ...` log line,
  `factionMarkets.markdownSteps`.
- NPC seed lines are not marked down here (local pricing already lowers an overstocked
  line, to 0.8 x anchor at least); goods are never moved to another station (D18).

**Review priority** (b27, after the b26 4 h run): with imports on, each station-trading pass
puts up to 4 targets whose shortage is already lasting at the front of its 16-target window
(their own rotating cursor, `runtimeState.stationTradingImportCursors`), then the normal
round-robin window, and keeps 2 of the pass's 16 market books for remote import regions (home
reads stop at 14). Without this a lasting shortage in a busy region came up only every
ceil(targets/16) visits, and its remote book was often over the pass budget. Imports off: the
old window, cursor and 16-book limit. `imports.reviewWindow`, `imports.lasting`.

**Test-only speed-ups** for a staged world run, honoured only from a source checkout
(the shared test-only gate) and never config keys:
`EVEJS_LIVING_ECONOMY_IMPORT_SHORTAGE_TEST_MINUTES=N` replaces the 24 online hours and
`EVEJS_LIVING_ECONOMY_MARKDOWN_IDLE_TEST_MINUTES=N` the 7 idle days (N 1-1440).
`EVEJS_TEST_PHASE_A_IMPORT=<factionID>:<stationID>:<typeID>[:<quantity>[:<price>]]` or
`=auto[:<factionID or 0>[:<quantity>[:<price>]]]` (b26 proof hook, stage `21-phaseAProofHook`,
`_secondary/factionMarkets/phaseAProof.js`): `auto` picks the first shortage key station trading
has noted this run (by key) whose home station has a docked cargo hauler of that faction and an
in-reach seller (only that faction's keys with `auto:<factionID>`), logs up to 5 `candidate` keys
and `auto-picked key=F:S:T`, and keeps it. Proof end: `step=arrived-stock-credited`. While imports are
on, it keeps that shortage clock lasting until an import of the key starts, seeds ONE remote sell
order once per world (daemon `AdjustSeedStock`, default 400 units at half the catalog anchor) at
the nearest NPC station of the nearest remote region in the faction's own high-sec reach (12
jumps), and logs `[PhaseAProof]` lines for each step it sees: lasting, seeded, import bought,
arrived, and any faction sell listing of the key at home afterwards. The key must still be a
real short target with a docked faction hauler at home and no local seller under the buy limit.

### Cross-faction surplus trade (b29 #593-B)

Switch `livingEconomyCrossFactionTradeEnabled` (env `EVEJS_LIVING_ECONOMY_CROSS_FACTION_TRADE_ENABLED`), default
**off**; needs market imports (gate `livingEconomy.crossFactionTrade` requires `livingEconomy.marketImports`). The
partner's asks are faction surplus asks, so nothing is offered unless surplus sales are on too. Pirate factions
never trade here. File `server/src/_secondary/factionMarkets/crossFactionTrade.js`.

- **When:** an empire station whose import shortage clock has run the same 24 online hours (see imports above) may
  also read the nearest 2 bases of other empires ("hubs") within 12 jumps over its own and the seller's high-sec;
  their regions join the review's read inside the same 16-book budget. A partner empire's own surplus ask there is a
  cross-faction offer, priced like an import (ask x (1 + 1% per jump) within the buy limit).
- **Route:** 1-13 systems, each the buyer's or the named seller's own high-sec; never a third empire, low-sec,
  null-sec or wormhole space (a danger detour must keep that rule). The job ID carries the mark
  `station-collection:trade:<sellerFactionID>:`. No escort.
- **Limits per buying faction:** at most 2 open cross-faction pick-ups; at most half of one ask and 10% of its
  spendable cash (fixed at its first trade of the world day) per world day; never a type the buyer itself lists for
  sale; the pick-ups share the imports' hauler limit. A type bought this way at a station is not listed as surplus
  there for 7 world days (blocker `CROSS_FACTION_BOUGHT`, at most 256 guard rows), so goods do not ping-pong.
- **Friendly empire pairs only:** Amarr with Caldari, Gallente with Minmatar (`factionFriendship.areFriendly`).
  Pirates may attack a trade hauler, and nobody answers a trade hauler attacked abroad (no log line).
- **Off:** no new pick-ups and nothing read; open pick-ups finish under their mark; the day rows are dropped and
  the guard rows age out.
- **Evidence:** `[MarketTrade] cross-faction pickup buyer= seller= hub_station= target_station= type= quantity=
  price= jumps= job=` and `[MarketTrade] cross-faction delivered buyer= seller= station= type= quantity= trade= job=`;
  skip counters `crossFactionNoHub`, `crossFactionOwnSurplus`, `crossFactionCap`, `crossFactionDayCap`,
  `crossFactionRoute`; Monitor market flag `crossFactionTrade` and, while it is on,
  `marketL1.crossFactionTradesStarted`. State `factionMarkets.crossFactionTrade` (`days`, `bought`).

### Escorted low-sec pick-ups

b26 Card 1 (coordinator ruling RULING-market-routes-20261116). Switch
`livingEconomyMarketEscortedRoutesEnabled` (needs station trading; env
`EVEJS_LIVING_ECONOMY_MARKET_ESCORTED_ROUTES_ENABLED`), default **on** since b30. Off: nothing here
runs, reads or writes, and station trading buys as before.

With it on, a collection whose route the ordinary high-sec rule refuses may be reserved
under the escorted rule instead. Empire factions here; pirates see [Pirate pick-ups](#pirate-pick-ups).

- **Route:** every system is the faction's own high-sec or low-sec; never null-sec, a
  wormhole or another empire's high-sec; at most 12 jumps; both ends NPC stations; no
  party at war. The mark is the job ID prefix `station-collection:escorted:`, so it rides
  on every route spec and danger detour and survives a restart. Every later check
  (`publicRouteAllowed`, `collectionRouteFlyable`, runFlight, the danger detour, the
  escort start, the give-up) reads that mark, never the switch: switching off stops new
  pick-ups and open ones finish.
- **Before the buy (nothing in escrow otherwise):** the seller's system is not red on the
  faction's danger map; no hauler of the faction was lost at that seller station in the
  last `livingEconomyMarketLowsecLossCooloffHours` (default 24, 0-168, 0 = none); fewer than
  `livingEconomyMarketLowsecPickupsPerFaction` (default 2, 1-8) escorted pick-ups are open;
  the faction has more free Escort Corps wings (docked, idle) than pick-ups waiting at home;
  and ask x (1 + 1% per jump) is at most min(the normal buy limit, valuation x
  `livingEconomyMarketLowsecPickupPriceLimit`) (default 1.1, 1-1.5). Wing and pick-up
  counts are taken once per pulse for all factions.
- **Escort:** the hauler waits docked at home until a wing of its own faction's freight
  escort is on station (the existing mandatory shipment escort, now also for the empty
  outbound leg), then flies out and back with it. Haulers detour around red systems by
  the same escorted rule.
- **Give-up:** watched waiting time at home (downtime not counted) reaching
  `livingEconomyMarketEscortGiveUpMinutes` (default 30, 0-1440; 0 = wait for ever, which can
  hold that faction's money and a pick-up slot while no wing comes) cancels the pick-up and
  refunds once; the 30-minute stall clock is paused while it waits. The limit is saved on
  the job at reserve.
- **Money and goods:** the existing collection saga: escrow at the buy, seller paid when the
  hauler is at the market, stock credited once at home. A hauler lost before the purchase
  refunds once; after it, the loss is recorded once with no refund. A pick-up cancelled
  while docked at the low-sec station is sent home on its saved return route and keeps its
  job until home (at most one more stall period).
- **Loot:** a killed pick-up hauler drops its cargo like every LU hauler: a materialized
  hull's whole cargo goes into its wreck (`nativeNpcWreckService.js`
  `populateNativeCargoDrops`). The price band, the cool-off, the cap and the escort bound
  a sell-then-kill loop; the cargo value per hauler is capped by its logistics profile
  (25 million ISK by default).
- **Evidence:** logs `[MarketEscort] pickup|departed|give-up|hauler-lost`; metric
  `marketEscortedPickupsStarted`; skip counters `escortRoute`, `escortCap`, `escortNoWing`,
  `escortPrice`, `escortDanger`, `escortCooloff`; state `factionMarkets.escortLosses` (at
  most 256 rows). With imports on, the import area widens to own high-sec plus low-sec and
  escorted imports count in the import hauler share. b28: a skipped escorted try also logs
  `[MarketEscort] skip faction= station= type= reason= source_station= ask=` plus what
  decided it (`delivered= limit= jumps=` for price, `jumps=` for route, `free= waiting=` for
  wings), at most once per faction, type and reason per sim hour (process memory only, 512 keys:
  a full table forgets keys past their hour, then the oldest, never the others' limits).
- **Own high-sec only (b29 #594):** the high-sec part of an empire's escorted route must be its own. A route
  through another empire's high-sec is refused at the escort route test (`escortRoute`, with a
  `[MarketEscort] skip ... reason=` line) instead of failing later, after every escort check, as a bare
  `TRADING_ROUTE_UNAVAILABLE`.
- **Arrival and delivery lines (b29):** an escorted or pirate pick-up logs `[MarketEscort] arrived job= faction=
  kind= pirate= flight= seller_station=` once at the seller and `[MarketEscort] delivered ... home_station=
  seller_station= type= quantity= goods=yes|no trip_min=` once at the end (`goods=no` = an empty return: the
  purchase was refused at the seller). Before, a run saw only `pickup`, `departed`, `give-up` and `hauler-lost`.
  Since b30 a `goods=no` line ends `reason=<code>`: the seller's refusal from the trade row (spaces written as `_`).
- **Refused trades and ended pick-ups (b30, log only):** a refused station trade logs `[StationExchange] rejected
  trade= kind= faction= station= type= quantity= reason=`; a pick-up ended by the collection watch logs
  `[StationCollection] stalled|cancelled job= faction= trade= kind=import|escorted|consign|plain flight= phase=
  system= error=` plus `no_progress_min= homeward=y|n` (stalled), `purchase_wait_min=` (purchase timeout) or
  `cause=trade-missing`. Each kind is capped at 20 lines a minute; the rest are counted in one
  `[StationExchange] rejected-suppressed count=N window_s=60` or `[StationCollection] ended-suppressed count=N
  window_s=60` line when the next minute starts. The lines never change a trade or a job.
- **Test only (b28 proof hook):** `EVEJS_TEST_ESCORTED_PICKUP=auto[:<quantity>]`
  (`_secondary/factionMarkets/pickupProof.js`, stage `21-pickupProofHook`, source checkout only,
  never a config key). With escorted routes on, station trading notes up to 32 targets it really
  tries to buy for; the hook then seeds ONE sell order per kind (default 400 units at half the
  catalog anchor, daemon `AdjustSeedStock`): empire at the nearest LOW-SEC NPC station in the
  target's region within 12 jumps over own high-sec + low-sec, pirate at the nearest station of
  the hauler corporation's home claim (home route, no wing), each only for a target with a
  docked cargo hauler of that faction. At most 5 attempts per kind per world. Logs
  `[PickupProof] TEST ONLY: seeded kind=`; proof = `[MarketEscort] pickup ... kind=lowsec` and
  `kind=home pirate=1`.
  b29 #594: a seeded target that starts no pick-up within 30 world minutes is re-armed
  (`[PickupProof] TEST ONLY: re-arm kind= ... attempt=n/5`) and another target is tried, still at most 5 attempts
  per kind; a target an open buy order already covers is not chosen; each reason a seeded target is not bought
  logs once (`[PickupProof] TEST ONLY: seeded kind= not bought: reason=`).

### Build to order (b26 L6a)

D16 ("production for customers ... own-faction replacements always come first"), REPLAN L6a.
Switch `livingEconomyBuildToOrderEnabled` (needs station trading; env
`EVEJS_LIVING_ECONOMY_BUILD_TO_ORDER_ENABLED`), default **off**. Off: one flag read per pulse,
no escrow read, no extra planning, and the `factionMarkets.buildToOrder` state is dropped once.
Jobs already running finish into faction stock as ordinary stock.

With it on, a player buy order may become a faction build job:

- **Where the bids come from:** the server's own buy escrow records (`marketEscrow`, one list
  per 10 sim minutes, only while some faction is under its daily limit and the industry
  scheduler has a free slot). No market book is read. The daemon fill inside `sellToBid`
  stays the authority on price and volume.
- **Which bids:** at a modeled faction station (the factory itself; no hauling), placed by a
  player (not a faction corporation), for a T1 item with a permanent recipe that corporation
  may build there (not T2/pirate/finite, advanced, premium, mineral, ore, ice, moon or
  exotic). These static filters run before the 8 best-paying bids per scan are taken. At most
  `livingEconomyBuildToOrderDailyLimit` (default 3, 0-20) bids per faction per sim day, and
  never more open than that.
- **The job:** one manufacturing line at the bid's station, from a blueprint the faction
  already has and from inputs already there (inputs held for replacements and campaigns are
  out of reach; no input request is raised). It is planned after every own line, so it gets
  only the slots and starts left over, never a copy, research or invention job, and it runs
  on peacetime pacing. Runs are sized to the bid (one hull per line), capped like any batch;
  the order records `min(job output, bid units)` and extra output is ordinary stock. The
  bid's price must be at least the input value per unit x (1 +
  `livingEconomyBuildToOrderMarginPercent`/100) (default 15%). A bid that does not qualify
  waits 1 sim hour before it is looked at again. The install sets the production clock, so
  the shelf line for that item waits one install interval.
- **The fill:** when the job is done, the built units are sold into the bid through the
  station exchange's `sellToBid` at the bid's CURRENT price (checked again against cost x
  margin), at most 4 fills per pulse. The faction is paid once, net of sales tax. A bid that
  is gone, too cheap, or whose `min_volume` is larger than the built units is not filled; the
  units stay as faction stock. The surplus review may fill the same bid from shelf stock
  first, in which case the order fills partly or lapses.
- **Every order ends:** `filled`, or `lapsed` with a reason (`BID_GONE`, `BELOW_COST`,
  `JOB_FAILED`, `JOB_MISSING`, `JOB_OVERDUE` 6 h after its end time, `AGE_LIMIT` after 2 sim
  days, `TRADE_ROW_MISSING`, or the exchange's refusal code). Closed orders stay listed a day.
  Known label gap: a fill still pending in the exchange when the order reaches `AGE_LIMIT`, or a
  filled trade row pruned before the next pass, is listed `lapsed` although the sale happened;
  the money and stock are right (the exchange settles the row once), only the label is wrong.
- **Restart safety:** the trade row carries `buildOrderID` and is checkpointed by the
  exchange before the daemon call. A record that lost its trade ID (meta not saved) adopts
  that row instead of selling again; a row in `reserving`/`placing` is left to `recover()`.
  A job whose order record was lost finishes into ordinary stock.
- **Monitor:** Industry > Requests lists them as "Built to order" (`customer` rows): status
  `customer_building|filling|filled|lapsed`, the reason, the bid price and the industry job.
- **Test only (L6-1):** `EVEJS_TEST_BUILD_TO_ORDER_BID=<characterID>:<stationID>:<typeID>:<quantity>:<price>`
  places one real player buy order through the stock buy path, once per world, on the first
  industry pulse with the switch on. Honoured only in a source checkout (`testOnlyEnv`). Its
  `placed` line ends `bought= remaining= standing_order=` (a bid that filled at once leaves no
  order to build for). The bid must pay the factory's input value x margin at REAL stock prices
  (an Arbalest Cruise Launcher I needs about 75,600 ISK at catalog anchors, not the unit test's
  20,000).
- **Refusals (b28):** a bid the planner refuses logs one `[BuildToOrder] refused order= faction=
  station= type= reason= price=` line (`unit_cost= margin=` when a job was costed), at most once
  per bid per hour (the backoff). Reasons: `NO_STATION_OR_GOOD`, `NO_WORKER`, `NOT_ELIGIBLE`,
  `NO_CANDIDATE`, `INVENT_AHEAD`, `SHELF_SATISFIED`, `BELOW_COST`, `NOT_STARTED_THIS_PULSE` (no job started for it this pulse: no slot left, a missing input or a failed install).
- **Last free slot (b29 #595, owner decision):** while a customer line waits, the last free factory job slot is
  kept for it, so the faction's own lines stop one slot short. A busy world sits at the job cap (about 320 slots)
  and the customer line, scored last, never got one. At most one slot can stay idle in a pulse.
- **Ignored bids (b29 #595):** a player buy order the scan skips for a fixed reason logs once per bid
  `[BuildToOrder] ignored bid= station= type= reason=` (`station is not a faction factory base` or
  `type is not built at this base`), at most 64 such lines per server process, then one `more than 64 bids
  skipped` line. Ordinary buy orders at trade hubs are skipped on every scan, so these lines are normal.
- **Test bid station `auto` (b29):** the test bid's `<stationID>` may be `auto`: the hook picks the lowest-ID
  Caldari factory base with a worker that builds the type, waiting up to 30 pulses for one
  (`[BuildToOrder] TEST ONLY: station=auto -> <stationID>`, or a `found no such base` line and no bid).

Files: `server/src/_secondary/factionMarkets/buildToOrder.js`; `livingEconomyIndustry.js`
(`isCustomerEligible`, `buildCustomerCandidates`, the customer install block);
`livingEconomyRuntime.js` (`runProduction`, `settleBuildOrders`); stage `21-industry.js`;
`livingFactionIndustryRequests.js`; `server/tests/buildToOrderL6a.test.js`.
### Pirate pick-ups

b27 Card 2 (RULING-market-routes-20261116; design DESIGN-b27-pirate-haulers-20261116).
Switch `livingEconomyMarketPirateHaulersEnabled` (needs escorted low-sec pick-ups above; env
`EVEJS_LIVING_ECONOMY_MARKET_PIRATE_HAULERS_ENABLED`), default **off**. Off: pirates skip
buying from sell orders exactly as before and keep only their buy orders.

With it on, a pirate faction short of a good at one of its stations may buy from a sell
order (player, NPC seed, another faction) and fetch it with one of its own idle haulers:

- **Home claim, no escort:** every system of the route lies in the hauler corporation's own
  null-sec home claim (`pirateTerritory.claimedSystemIDs`, the same test as pirate home
  freight, `shipmentEscort.pirateHomeTrip`), at most 12 jumps. Job ID
  `station-collection:escorted:home:<uuid>`; no escort is called, so the 30-minute stall
  clock runs as for any collection.
- **Low-sec, with escort:** every system is in the claim or low-sec (never another null-sec
  system or any high-sec), at most 12 jumps, NPC stations, and only with a free
  same-faction pirate escort wing (the wings the shipment escort call accepts: all-escort
  pirate wings; pirate police never count). Job ID `station-collection:escorted:<uuid>`,
  Card 1's waiting, give-up and refund.
- **One shared mark:** both kinds use Card 1's prefix and `job.marketEscort` (`kind`
  `home|lowsec`, `pirate: true`), so the open pick-up cap (home and low-sec together), the
  loss cool-off, the red-system skip, the price band (ask x (1 + 1% per jump) <= min(buy
  limit, valuation x 1.1)) and the `[MarketEscort]` lines apply to both. The route kind
  rides on the job ID, so every route check, the danger detour and a restart keep it.
- **Base:** the hauler's base station must be owned or hosted by its corporation (the
  collection branch of `allowsRoute`), else nothing is reserved (`routeUnavailable`).
- **Daily cash cap:** `livingEconomyMarketPiratePickupDailyCashPercent` (default 1, 0-5,
  outside -> 1; 0 = no pirate pick-ups at all). At the faction's first pick-up attempt of
  a world day its budget is fixed at that percent of its spendable cash
  (`factionMarkets.piratePickupBudgets[factionID] = { day, budgetISK, spentISK }`); each
  pick-up adds price x quantity in the same step and checkpoint as its job (quantity cut
  to what is left, else `pickupDailyCap`). Refunds do not give budget back. Pirate wallets
  are never refilled, so a faction whose every pick-up is lost keeps at least 0.99^30 =
  74% of its cash after 30 days.
- **Not bought:** an offer at the pirate's own target station (no hauler trip;
  `pirateSameStation`), and a key with an open pirate buy order covering the shortfall.
  A pirate never reads import regions: its books are its home region plus the first two
  low-sec regions of its corridor (`lowsecCorridorPolicy.json`), inside the 16-book cap.
- **Rule change (coordinator, 16 Nov):** with this switch on and faction surplus sales off,
  a pirate may buy a non-mineral target for its own needs through the pick-up job above.
  On that path (the older sell branch, surplus sales off) it still never lists a
  non-mineral for sale, as in b24. With surplus sales on, pirates list surplus through the
  normal surplus rule (D20), unchanged.
- **Daily budget and a failed buy:** the budget is spent when the pick-up is reserved, just
  before the buy; if the buy then fails it stays spent (conservative: at most one pick-up's
  value per failure; the job and escrow follow the existing collection clean-up).
- **Worst case:** per hauler at most 25 million ISK of cargo (whole cargo drops in the
  wreck); per pirate faction at most the daily cash cap.
- **Evidence:** `[MarketEscort] pickup ... kind=home|lowsec pirate=1`; skip counters
  `pirateSameStation`, `pickupDailyCap`, `pirateHomeOffers` (sell rows found in the home
  region; 0 means the home half has nothing to buy).

### Trade wars (b27 L7)

D21, REPLAN L7 + "(2) L7 budget on the faction pool". Switch `livingEconomyTradeWarsEnabled`
(needs faction surplus sales and station trading; env `EVEJS_LIVING_ECONOMY_TRADE_WARS_ENABLED`),
default **off**. Off: one flag read per pulse, the `factionMarkets.tradeWars` state is dropped
once, the price hooks see no campaign and a premium bid left over is cancelled by the
procurement review.

- **At war** (coordinator ruling 17 Nov, owner FYI): two EMPIRE factions are at war in a region
  when at least 2 conflict engagements (`regional_campaign_engagement`) had one faction's flights
  on one side and the other's on the other side, with the target system in that region, in the
  last 24 sim hours; a side with flights of more than one faction is skipped, friends are never
  at war, pirates never run campaigns in b27. A war ends after 48 sim hours with no engagement.
  All numbers are the `TRADE_WAR` constants in `_secondary/factionMarkets/campaigns.js`.
- **Border tension (b29 #580):** `livingEconomyTradeWarBorderTensionEnabled` (default `true`, env
  `EVEJS_LIVING_ECONOMY_TRADE_WAR_BORDER_TENSION_ENABLED`) acts only while trade wars themselves are on
  (`livingEconomyTradeWarsEnabled`, default **off**), so on a default install nothing changes. The engagements
  above never had two empire sides in a real world (none in 27 logs), so no war ever opened. Now, at the hourly
  check, a LOW-SEC border gate between two empires that are not friends is in tension when both have an armed
  flight (police, escort or combat) in either of its two end systems. Only gates whose two ends are low-sec and
  owned by the two empires count (territory table); a pair with no such gate counts its mixed gates on the low-sec
  end only. High-sec gates never count (owner rule); the diag only counts them (`skippedHighsec`). The same pair
  and gate in tension at two checks within 24 hours books two engagements for the war detection only (never
  written to the conflict or economy state; no fighting is created), so the rules above open the war. After a
  pair's campaign closes, that pair books nothing for 3 days, so steady presence gives a war about every 10 days.
  State: `tension` in the trade-war state (at most 64 entries, dropped after 24 h). The hourly `[TradeWars] diag`
  line adds `borderTension= presence= contested=<a>/<b>=n;... skippedHighsec=`. Test only:
  `EVEJS_TEST_TRADE_WAR_COOLDOWN_HOURS=1-72` shortens the 3-day rest. Off: only real conflict engagements start a war.
- **Opening** (stage `21-marketCampaigns`, globally once per sim hour - one stamp shared by every
  shard): each faction at war may open ONE campaign in its most-fought region, never a mirror
  of an open one, never at or below its emergency budget. Budget = 2% of spendable cash, fixed
  at opening; length 7 sim days. Basket, no market read: up to 3 `undercut` types (the enemy has
  open faction sell orders for them in that region and the faction holds stock there) and up
  to 2 `premium` types (the enemy has open procurement bids for them there).
- **Undercut** (`factionMarkets/index.js` reviewSale): for a basket type in the campaign's region
  the ask is 3% under the enemy's lowest faction ask in the book, never below 50% of the
  un-marked-down reference and never below the deep-bid floor x 1.02; the buy-back floor is
  waived only here. Markdown does not apply to that listing (exactly one of the two). The
  listing is sized so its given-up value (reference - price per unit) fits the budget left, and
  that value is counted once when the exchange creates the row (key: its tradeID).
- **Premium** (`livingEconomyProcurement.js`, the one named hook next to the war premium): a
  basket bid pays +15%, capped under the best ask x 0.98; the order keeps
  `tradeWar { campaignID, basePrice }` and a fill counts (paid - basePrice) x quantity once by its
  receipt id (`livingProcurementSettlement` `afterSettle`, also on a replay).
- **Closing:** when the spend reaches the budget, after 7 days, after 48 h without fighting, or
  when spendable cash is at the emergency budget. Its own asks are cancelled for free (at most 8
  per run, rows tagged `tradeWarCampaignID`); its premium bids are cancelled by the procurement
  review (a tagged bid whose campaign is not open). Closed campaigns stay listed 7 days.
- **Restart:** spend is counted once per id; ids missing from the meta row (it lagged) are
  adopted from the durable rows (tagged sell rows, tagged orders' settled receipts) at the next
  hourly check. At most 512 counted ids per campaign; past that it takes no new spend.
- **Monitor:** `factionMarkets.tradeWars` in the economy status (projection): faction, enemy,
  region, basket, budget, spent, ends, status and close reason. Logs `[TradeWars] opened|closed`.
- **Test only (b28 proof hook):** `EVEJS_TEST_TRADE_WAR=auto` or
  `=<factionID>:<enemyFactionID>:<regionID>` (`_secondary/factionMarkets/tradeWarProof.js`, source
  checkout only, never a config key). With trade wars on, each hourly check feeds 2 synthetic
  engagements for that pair, in a system of the region where the faction owns a station, to the
  war detection only (never to the conflict state), so the normal opening rules run. `auto` picks
  the first empire pair (not friends) and region whose basket is not empty, logs up to 5
  `[TradeWarProof] candidate` lines and `booking 2 engagements`, and keeps the choice in the
  trade-war state (switch off drops it). Proof: `[TradeWars] opened campaign=`.

Files: `server/src/_secondary/factionMarkets/campaigns.js`; stage `21-marketCampaigns.js`;
`factionMarkets/index.js`; `livingEconomyProcurement.js`; `livingProcurementSettlement.js`;
`livingEconomyRuntime.js`; `projection.js`; `server/tests/tradeWarsL7.test.js`; test hook
`factionMarkets/tradeWarProof.js` + `server/tests/tradeWarProof.test.js`; b29 #580
`factionMarkets/borderTension.js` + `server/tests/tradeWarBorderTension.test.js`, `tradeWarBorderTensionWorld.test.js`.

### Order expiry

`livingEconomyFactionOrderExpiryEnabled` is independent of station trading and
defaults **on** since go1q 74 (6 Dec 2026). Switch it off in `config/xeve.json`
under `livingEconomy` by setting `livingEconomyFactionOrderExpiryEnabled` to `false`, or launch with
`EVEJS_LIVING_ECONOMY_FACTION_ORDER_EXPIRY_ENABLED=0`. Set
`livingEconomyStationTradingEnabled=false` for the first install if wanted: expiry recovery
still runs, without creating station trades. It makes faction orders expire like
players'. New buy orders last 30 days; sell
orders already did. The market sweeps due faction orders with player orders, and
the review returns unsold goods or unspent escrow once. A fill racing the expiry
holds until it settles. Buy orders placed before the switch (ten-year orders)
get 30 days from the first pulse with it on plus a spread of 0-7 days fixed by
the order ID (b24), so they run out over a week (days 30-37), at most 8 per
recovery pass, never all in one pulse; a restart keeps each order's day. With a
market server too old to sweep faction orders, the economy cancels a due order
six hours after its expiry instead; such an ask counts as expired unsold, so its
relist is a 90-day order.

Surplus asks are placed at the market server for 30 days (90 for a relist), and
its expiry sweep, which player-market activity also triggers, ends them on that
clock even while this switch is off. The exchange's recovery then returns the
unsold units to faction stock once. Only faction buy orders wait for the switch.

**Test-only short durations.** `EVEJS_LIVING_ECONOMY_ORDER_DURATION_TEST_MINUTES=N`
(1-1440) makes a 30-day faction order last N minutes on the economy's clock (a
90-day relist 3N, the old-bid spread 7/30 of N), so a proof run sees expiries
and relists within hours. The market-server order keeps its real day count, so
the economy cancels a due test order itself, with no six-hour wait. It is
honoured only when the server runs from a source checkout (a `.git` at the
repository root); an install refuses it with one WARN and keeps the real
durations. It is an environment variable only, never a config key.

### Paid haulers (b27 L6b)

REPLAN L6b "(1) paid haulers without region shares"; owner 16 Nov 14:27: the fee is an ISK SINK
(removed from the game, nobody receives it), capped at 0.25% of cash per day. Switch
`livingEconomyMarketFreightFeesEnabled` (needs station trading; env
`EVEJS_LIVING_ECONOMY_MARKET_FREIGHT_FEES_ENABLED`), default **on** from b27. Off: the exchange gets no
fee hook and a delivered trip settles exactly as before.

- **When:** in `livingStationExchange.collect(tradeID, delivered=true)`, the arrival of a
  market pick-up or import (any station-exchange `buy` row with a collection), in the same
  synchronous block and save as the arrival custody credit. A row already `settled` returns
  before it, and the row keeps `freightFeeCents`, so a trip pays once, also across a restart.
  A purchase refunded before the market fill (`cancelCollectionPurchase`), a rejected
  (empty) return and a lost hauler (`collect(..., false)`) never reach it: no fee.
- **How much:** `fee = livingEconomyMarketFreightFeeBaseIsk` (50,000) `+ jumps x m3 x
  livingEconomyMarketFreightFeeRatePerM3Jump` (5), with `jumps` the loaded trip home
  (`returnRouteSpec`) and `m3` the delivered cargo. Charged = min(fee, 5% of the delivered
  value, the day's cap left, spendable cash now): never below zero cash and never into the
  emergency budget.
- **Daily cap:** 0.25% of the faction's spendable cash at its first fee of the sim day
  (`account.freightDay`). Over it, trips still run and pay 0; the row keeps the computed fee
  (`freightFeeFullCents`) so the waived amount stays visible.
- **Ledger:** a new sink `freight` next to `broker`, `tax` and `loss`, noted before cash falls by
  the same cents, so `cash + escrow = baseline + sources - sinks + proceeds - payments` holds.
  Ledgers opened before b27 start the key at 0.
- **Pirates pay no fee** (coordinator ruling 17 Nov): pirate wallets are never refilled and
  their pick-ups have their own daily cash cap, so a pirate employer's trip settles exactly as
  with the switch off.
- **Buy decision:** unchanged. Imports already price distance (ask x (1 + 1% per jump)); the
  fee is not part of the pick-up price check.
- **Monitor:** the faction cash block shows the `freight` sink; the market snapshot lists per
  faction `freight` (trips, fee and waived totals, today's cap use, the latest 5 trips with
  jumps, m3 and fee).

Files: `server/src/_secondary/factionMarkets/freight.js`; `treasury.js`; `livingStationExchange.js`
(`collect`, the `freightFee` option); `livingEconomyRuntime.js` (`getStationExchange`);
`snapshot.js`; `server/tests/freightFeesL6b.test.js`.

## Collection and legacy freight

Remote shopping reserves an idle existing hauler or convoy at the home warehouse.
Both directions must satisfy that ship's cargo-volume, cargo-value and route
limits. The initial policy permits public NPC stations on high-security routes
of at most twelve jumps, outside declared wars. Public travel permission does
not authorize consuming another faction's warehouse.

Cash is reserved before departure, the purchase happens at the seller's station,
and home stock is credited only after the return arrival. A rejected quote sends
the hauler home empty. Loss before an unattempted purchase refunds escrow; loss
after payment destroys the cargo. Ambiguous settlement remains held for recovery.
A lagging world checkpoint restores the saved route with progress preserved, or
holds the job when restoration is unsafe.

New unpaid public-stock withdrawals and legacy public freight jobs stop while
this mode is enabled. Previously saved work still reconciles. Legacy deliveries
cannot also fill a procurement bid while crediting the same public stock.
Collection jobs bypass those legacy handlers. Disabling the flag stops new
trading decisions while existing order and collection recovery continues.

Legacy freight is also the only dispatcher of new family-estate deliveries, so
with trading on no new estate delivery starts. Saved estate deliveries still
reconcile. The economy records `estateDispatchBlocker` with the number of waiting
estate materials instead of dropping them silently.

## Work limits and evidence

A regional review inspects at most sixteen targets, reads at most sixteen books
and makes at most four order or purchase changes. Recovery rotates through at
most eight commitments. Limits are sixty-four active station trades and eight
collection jobs. Reviews use the economy work budget and batch read-only metadata
into one checkpoint per review; money and goods still have durability fences.
Freshness adds at most one logical GetOrder call per new shop-key or seed attempt:
128 attempts plus eight eligible recoveries, at most 136 additional calls per
stage invocation. Existing adapter and saga RPCs are separate from this bound.
Player and faction offers, existing sagas and not-ready collections add no freshness reads.
A player order at a shop key can use one read to classify its source. There is no
new book read, retry loop or cache; native RPC deadlines and recovery still apply.

The extended [experiment](NPC-STATION-TRADING-PROOF.md) passes 22 real-daemon
settlement cases, 18 daemon restarts and 16 simulated 180-day scenarios. It now
includes funded waiting bids and the production history valuation calculation.
Consumption-sized stocks turn over and expose shortages. The Tranquility `/10`
seed still hides most disruptions behind its opening reserves.

Production acceptance uses the actual proxy, faction stock, economy store, player
wallet and inventory against a disposable daemon. It covers seed-to-NPC,
player-to-NPC, NPC-to-NPC and NPC-to-player trades. Separate process-exit tests
cover stock credit before final accounting. Focused tests cover partial fills,
lost replies, cancellation, access loss, insufficient funds, collection loss and
route recovery.

The world fixture requests 400 pilots and generated 384 actors in the final
branch check (388 in the earlier frozen baseline). Collection uses
native route assignment and arrival authority, with fixture advancement to arrival
rather than a live flight. A second case proves paid finite inputs support a real
manufacturing job, consume a one-run blueprint and leave no unused inputs.
Five empty-book reviews in that final check measured about 1,283 ms wall and
1,188 ms CPU, with 80 book reads and five metadata checkpoints. The earlier run
measured 523 ms wall and 531 ms CPU; these are samples, not stable latency bounds.
The final four-counterparty disposable run measured about 220 ms wall and 173 ms
CPU. Its 35 full-state test checkpoints serialized 341,328 bytes. Production writes individual records: this is not production disk
traffic, disk throughput or a live-tick latency guarantee.

```text
node tools/npc-station-trading/prove.js
node tools/npc-station-trading/qualify-production.js
npm --prefix server test
npm --prefix server run test:world
node tools/xeve-port/verify-isolated.js --working-tree --filter verifyNpcStationTrading.js --session "NPC station trading completion"
```

The production qualifier creates its own temporary market and attested game store.
The isolated verifier creates fresh data too; a filtered run deliberately leaves
other scripts unexecuted.

The filtered isolated run `run-32252749-cdf1-4fcd-b300-8b8c3127bbee` passed
`verifyNpcStationTrading.js` with all four counterparties, real player transaction
history and fresh generated databases. Its other sixty scripts were unexecuted.
It used a frozen source copy based on `680337c`, preserving this session’s trading
changes while unrelated mining work merged into the requested branch. Its cold
four-trade fixture measured about 4,089 ms wall and 4,156 ms CPU, including loading
static world data; 35 full-state test checkpoints serialized 341,478 bytes.
This is selected isolated acceptance, not a complete isolated suite or live play.

On 16 September 2026 the final fast lane passed 2,796 cases with 231 world-gated
skips. Both focused native-world cases passed again after the concurrent mining
merge. The earlier full world run passed 3,019 cases with no skips and failed two
checks; it preceded that merge. The
fleet flight passed its five assertions but did not exit; its owned process was
stopped after more than six minutes, leaving a teardown failure. The existing
[fleet lane issue #126](https://github.com/Clogs/living-universe-dac/issues/126)
tracks that test, though this run did not establish the cause.

Raw-SDE coverage reproduces the separately tracked
[population identity failure #226](https://github.com/Clogs/living-universe-dac/issues/226),
previously reproduced with the earlier committed economy code. The world lane is
not green. A run without raw SDE passed 3,004 cases but skipped that coverage;
it does not substitute for the complete lane.

## Played-world rollout and rollback

No played-world data has been migrated or reseeded by this work.

1. Stop normally and take the documented [world backup](RUNNING.md#backups),
   including game and market databases and configuration as one dated restore set
   outside the checkout.
2. Preserve existing orders and goods. Do not reset population, regenerate the
   played game store or reseed as part of enabling this mode.
3. In the local X-Eve JSON override, set `livingEconomyStationTradingEnabled` to
   `true` and choose the capital and allowance. Start with `StartServer.bat`;
   the launcher owns the market lifecycle.
4. Check a local paid trade, a completed collection, player balances and hangar
   items, then recovery after a clean restart. Watch shortages, available cash,
   committed escrow and held trades before broader play.
5. Disable the flag to stop new trading and let existing commitments recover.
   To undo the experiment, stop and restore the paired game, market and config
   backup together. Restoring only one database can duplicate or strand trades.

Live-client acceptance and sustained production-load qualification remain rollout
steps. Neither this document nor the test tools enable the feature.

## Surplus gas, salvage and planetary goods (7 Dec 2026)

Three more kinds sell through the same surplus review, each behind its own switch (all off until a proof
run turns them on):

- **Gas** (`livingEconomyMarketGasSurplusEnabled`): raw gas the faction harvested is listed above twice its
  own need at that base - the factory-input plans and usage/burst reserves `gasHarvestingDemand` already
  reports. The keep does not disappear when a base is stocked.
- **Salvage and planetary goods** (`livingEconomyMarketPiSalvageSurplusEnabled`): salvage from settled wrecks
  and PI goods from the faction's planetary operators are listed above the faction's own factory-input
  need at that station. Both have real stock sources; nothing is created for sale.

The kinds also need their names in `livingEconomyFactionSurplusCategories` (the shipped list carries all
eight). Side-station stock of these kinds is not hauled to a main station - the B2 hauler keeps factory
inputs where they are - so the main station's stock is what sells.

## The market line (7 Dec 2026)

`livingEconomyMarketProductionEnabled` (off until proven) lets a faction build T1 ammo, modules and drones
it does not need itself, to stock markets and feed trade wars (owner order 7 Dec, item 2). It reuses the
build-to-order customer lane:

- Leftover factory slots only: every own-need and player build-to-order line goes first, the lane may hold
  at most a quarter of the faction's build slots (the #273 copy-quarter shape), and it never takes the last
  free job slot (#595 keeps that for a customer line).
- Materials already at the factory only: the line never asks for inputs and cannot starve an own line.
- Goods rank by an open trade-war undercut basket first, then the region's category demand.
- Output lands in faction stock and sells through the ordinary finished-surplus rule.
- Where a good is sold is lane D's seam `server/src/_secondary/factionMarkets/sellPoints.js`
  (`sellStationFor(factionID, good, { state, config, stationID, regionID })`); off - the shipped default -
  and for every empire it answers the caller's station, so the line builds at the main station it always did.
