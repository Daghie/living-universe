# Phantom NPC buy orders

System-funded standing bids at a random, changing set of NPC stations, so a player can sell rat
loot, ore, minerals, gas, ice and salvage for ISK anywhere. The ISK is created when a player sells
into a bid and the item is destroyed; nothing is paid by an LU pilot or faction. **On by default since bundle 26.**
Plan: `internal-docs/PLAN-phantom-buy-orders-20261107.md` (section 0). Daemon RPCs:
`internal-docs/SPEC-phantom-rpc-interface-20261107.md`.

## What a player sees

- Before b22: about 1,300 stations in about 600 systems carried bids at any moment; each station re-rolls every
  24-48 hours, so the set and the prices change and no two stations offer the same range at the
  same price level. A station may have none.
- Bids use the normal sell-to-buy-order window. Prices are far below normal player prices (30-55 %
  of build cost or mineral value, less in low and null security), so player-to-player trade stays better.
- A bid's price falls as its row sells out (down to half). When a station's budget for the cycle is
  spent its bids disappear until the next roll.
- A character can earn only so much from phantom bids per UTC day; above it that character sees
  no phantom buyers until midnight. Player-placed buy orders are unaffected.

## Fixed market set (b22)

With `phantomBidsConcentrated` true (the default) the bids sit at a FIXED set of stations, computed once at service start
from static data (`marketSet.js`, the same set every boot):

- Per region: all stations if it has fewer than 10 (the owner floor); otherwise `ceil(8%)` of them, kept between 10 and 30.
  About 515 stations world-wide. A region with more regional hubs than that keeps all its hubs.
- Ranking inside a region: regional hub, then the system with the most NPC stations, then higher security, then the lower station ID.
- Set stations are always active; all others never are. Each carries 24-40 ranges (at most 200 rows per roll, about 87,000 rows
  world-wide), and station budgets are 2.5 times the old ones (hub 100 M, high-sec 20 M, low-sec 30 M, null 50 M a day). World and
  player caps are unchanged.
- Rare loot: every hub and the top 2 set stations of each region buy it every cycle (caps unchanged).
- Prices and goods still re-roll every 24-48 hours. A station record carries a mode tag; when the mode or the set changes at start,
  only the changed stations are re-rolled, through the normal bounded path (at most `phantomBidsMaxRollsPerTick` per tick,
  set stations first, then the clears of old bids).
- Keys: `phantomBidsConcentrated`, `phantomBidsStationsPerRegionMin` (10, lower is raised to 10 with one warning),
  `phantomBidsStationsPerRegionShare` (0.08), `phantomBidsStationsPerRegionMax` (30; below the minimum it becomes the minimum),
  `phantomBidsRareStationsPerRegion` (2). The Monitor's phantom block lists the set size per region.
- `phantomBidsConcentrated` false = the old random mode (12-20 ranges, the old budgets, random 10% rare stations), unchanged.

## How it works

| Piece | File |
| --- | --- |
| Seeded RNG (`hash(salt, station, cycle)`), so a cycle is rebuilt exactly | `rng.js` |
| All tunables and their safe defaults | `policy.js` (config keys `phantomBids*` in `config/schema/xeve.js`) |
| Bid universe read from P2's generated file | `universe.js`, `phantomBidUniverse.json` |
| One station's cycle: active roll, 12-20 ranges by default (half local, half uniform; about 84 rows per station), prices, quantities, fingerprint | `generator.js` |
| Ledger: per-player, per-station, world ISK caps; reserve, settle, release | `budgets.js` |
| Cycle records, counters, salt (table `phantomBidState`) | `state.js` |
| Scheduler: due index, bounded batches, reconcile, kill switch, world hold | `scheduler.js` |
| Price-follow rule, config and event queue (b23) | `follow.js` (used by `scheduler.js`) |
| Seam into the sale loop of `marketProxyService.js` | `saleHook.js` |
| Monitor block (Economy -> Market) | `snapshot.js`, market snapshot schema 3 |
| Service entry (own timer, 5 s) | `server.js` |

The market rows live in the market daemon (`seed_buy_orders`, `source = phantom`). Only small cycle
and counter records are kept in the game store; the daemon owns quantities and prices.

## Price follow (b23)

With `phantomBidsPriceFollowEnabled` on (on by default since bundle 26), a phantom bid always pays less than the best
player or faction offer for the same item in its region, whatever the item: loot, ore and moon ore,
minerals, ice and ice products, gas and moon materials alike (there is no kind filter).

- **Rule.** cap = the lower of the best player/faction buy and the best player/faction sell, minus
  `phantomBidsFollowMarginPercent` (5), rounded down to cents. The bid pays min(its own rolled or
  decayed price, cap). Region-wide, whatever the order's range. Seed and phantom rows never count.
  The sell side stops buying from a player or faction and reselling to a phantom bid at a profit.
- **Tiny orders do not count.** An order moves phantom prices only when quantity x price is at least
  `phantomBidsFollowMinDepthIsk` (1,000,000 ISK), so a one-unit order cannot drag a whole region down.
- **Withdraw instead of collapse.** When the cap is under `phantomBidsFollowWithdrawShare` (0.5) of the
  bid's rolled price, or under 0.01 ISK, the bid goes to quantity 0 until its station rolls again; the
  player or faction order is then the only buyer. 0 = always follow down (still withdrawn under 0.01).
- **When.** At roll time (one `GetBestMarketOrders` read per roll; the caps are stored in the station
  record before the `ReplaceSeedBuyOrders`, so a retry or a start-up reapply sends the same rows and
  never meets `cycle_id_conflict`). Between rolls, every committed player or faction `PlaceOrder` /
  `ModifyOrder` (one observer in `marketDaemonClient.js`) queues its (region, item) when a phantom bid
  lists it; each 5-second phantom tick reads at most two regions (at most
  `phantomBidsFollowTypesPerTick`, 256, items) and moves the bids with price-only Adjusts. An order
  that leaves the book queues the same read (b26): the market's expired and cancelled order events
  (`GetOrderEvents`, the same observer) re-check the item at the next tick, so a bid rises again when
  the order that capped it expires, and drops under the next-best bid when the best one expires. A read
  already in flight is repeated. Seed and phantom rows queue nothing; the minimum depth does not apply
  to an order leaving the book (its leftover volume says nothing about the cap it set). Old events
  replayed after a market reset or a daemon outage only queue deduplicated reads. Fills have no event: a bid held down by a cap is also re-read after
  `phantomBidsFollowRecheckHours` (6). Decay never lifts a bid above its cap.
- **At the sale.** While an order for the item is queued and not applied yet, a phantom bid above its cap
  refuses the sale: "This buyer is updating its price. Try again in a few seconds." Memory only; no
  daemon call on the sale path.
- **Restart.** The caps are kept in the station records (`rollCap`, `liveCap`); the memory index is
  rebuilt from the deterministic cycles at start (about 65 ms for 515 stations), and every live-capped
  item is read again once.
- **Fail closed.** A failed read changes no price and keeps the item queued; a failed read at roll time
  postpones that roll. An older daemon without the RPC switches only the follow off (`daemon_too_old`).
- **Cost.** No per-tick scan: an order event is one Map lookup; a tick with nothing queued and no item
  due for its re-check makes no call. About 14 roll reads an hour at the fixed set, plus a few reads a
  minute at most for order events. The memory index holds every live bid row (about 85,000 at the fixed
  set, a few MB).
- **No loop.** Faction procurement already ignores phantom bids when it prices, so a faction bid never
  reacts to a phantom bid that followed it.

## Caps

| Layer | Default | Key |
| --- | --- | --- |
| World | 10,000,000,000 ISK per UTC day. Reached: every phantom bid is held until UTC midnight, then released | `phantomBidsWorldDailyCapIsk` |
| Rare loot, world | 2,000,000,000 ISK per UTC day, inside the world ceiling | `phantomBidsRareDailyCapIsk` |
| Player | 400,000,000 ISK per character per UTC day for normal rows; rare loot does not count against it: one rare sale per character per UTC day, up to 1,000,000,000 | `phantomBidsPlayerDailyCapIsk`, `phantomBidsPlayerRareDailyCapIsk`, `phantomBidsRareSalesPerPlayerDay` |
| Station | budget per day by class: hub 40 M, high-sec 8 M, low-sec 12 M, null 20 M, times the days in the 24-48 h cycle, drawn within 25 % at roll time; spent -> that station's normal bids go to quantity 0 until the next roll | `phantomBidsStationBudget*Isk` |
| Station, rare | rare rows (special grade, at most 2 units, at most 1 B) bypass the station budget; a station makes one rare sale per cycle (its rare rows then go to quantity 0); only ~10 % of active stations buy rare loot | `phantomBidsRareSalesPerStationCycle`, `phantomBidsRareStationShare` |
| Row | quantity = value cap / bid (bulk 6 M, common 2 M, mid 20 M, rare 1 B with at most 2 units) and at most 60,000 m3; raw ice blocks since go1q 74: 600,000 m3 and 72 M ISK (600 blocks) | `phantomBidsValueCap*Isk`, `phantomBidsSpecialMaxQuantity`, `phantomBidsRowVolumeCapM3`; `phantomBids/policy.js` `rowVolumeCapM3ByKind`, `valueCapIskByKind` |

Numbers are P2's research (`internal-docs/RESEARCH-phantom-prices-loot-20261107.md` section 5.2). A bid's price falls
as its row sells out, down to 60 % of the rolled price.

A sale reserves its ISK against all three counters before any item moves, settles once with what
actually sold, and is released if the sale never started. A sale interrupted inside the journaled
fill saga stays counted, because recovery may still pay it.

## Safety

- **Kill switch:** set `phantomBidsEnabled` false. While rows exist the service holds every phantom
  row with one `HoldSeedBuyOrders` call; switching back on releases them and re-rolls what expired.
- **Old daemon:** an unsupported-RPC answer switches the service off once, with the reason in the
  Monitor block (`daemon_too_old`).
- **Restart / outage:** start-up reads the daemon's phantom rows once, re-applies missing books,
  clears stray rows, and holds stations whose cycle ended during the outage at once; they re-roll in
  bounded batches (`phantomBidsMaxRollsPerTick`).
- **World behind the market (#488):** always restore (or reset) the world and the market together.
  A fresh or restored world on a kept market reuses cycle ids (`station:cycle.rev`) the market
  already holds with other rows, and the market answers `seed_buy:cycle_id_conflict`. The station
  then sends the same rows under a fresh random revision (a multiple of 1,000, which an earlier
  world's own `.0`/`+1` revisions never reach) and keeps that revision for its later rolls. The
  revision is saved before it is sent, so a lost answer or a restart replays the same id (the
  market's receipt makes that a no-op) and a cycle is never applied or paid twice. At most
  3 tries per roll, then the usual 1-6 h postponement. One log line per station:
  `[PhantomBids] station N: cycle id conflict ... moving to revision R`.
- **Procurement:** faction buy orders ignore phantom bids when they price against the best other
  bid (`livingEconomyProcurement.js`); otherwise a 55 % bid would drag every faction bid down.
- **Start gate:** the service waits until the economy state is loaded
  (`livingEconomyRuntime.isStarterSeedCleanupSettled()`). The starter seed cleanup it used to wait for
  was removed on 17 Dec 2026.
- **Fails closed:** a phantom bid with no running service refuses every sale.

## Monitor

Economy -> Market shows: stations and systems with bids now, rows on sale, ISK paid today against
the world ceiling, top player share, next 10 re-rolls, budget use per station class, top stations
and items, refusals, items left out for lack of a price, kill-switch and hold state, and (b23, with the
follow on) one price-follow line: bids held under a player or faction price, bids withdrawn, items
waiting for a check, sales refused while a price moved, book reads today and read errors
(`phantomBids.follow` in `GET /market`). It turns red at
80 % of the ceiling, when one player earned over 20 % of the day, or when the service is stopped
while bids are still on sale.
