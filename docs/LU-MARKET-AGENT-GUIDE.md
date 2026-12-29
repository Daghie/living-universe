# LU Market and Economy - agent guide

Status: written 19 Dec 2026, checked against an earlier dev build (1.0.1). Sections changed for 1.0.2 say so and cite a 1.0.2 build. Audience: coding agents and developers who change the LU
market (Standard Market seed, market daemon, NPC restock, phantom bids, faction market trading, imports, escorted pick-ups,
build to order, trade wars) or the living economy runtime (pulse stages, economy state, source journal). Read this before
touching any file in section 1. Corp market runs (corp members buying and selling) are in `docs/LU-CORP-AGENT-GUIDE.md`; NPC manufacturing and reprocessing in `docs/LU-INDUSTRY-AGENT-GUIDE.md`; faction hauler jobs in `docs/LU-FREIGHT-AGENT-GUIDE.md`; faction accounts and the treasury ledger in `docs/LU-FACTIONS-AGENT-GUIDE.md`.

Tags: **V** = read in code at an earlier commit, cited as `file:line`; **I** = inferred (reason given). Line numbers drift:
search by function or constant name first, use the number as a hint. Short names:
`AT/` = `server/src/space/npc/ambientTraffic/`, `ST/` = `AT/livingEconomyPulseStages/`, `R` = `AT/livingEconomyRuntime.js`,
`FM/` = `server/src/_secondary/factionMarkets/`, `PB/` = `server/src/_secondary/phantomBids/`,
`MS/` = `server/src/services/market/`, `DM/` = `externalservices/market-server/`,
`XEVE` = `server/src/config/schema/xeve.js`, `GATES` = `server/src/config/subsystemGates.js`.

## 0. Rules before you edit

1. The Node server never opens the market database. Every order, seed line and phantom bid lives in the daemon's
   `market.sqlite` and is reached by RPC (`DM/src/rpc.rs` `dispatch_request`) or by the HTTP routes in `DM/src/main.rs`.
   Tools work the same way: the Standard Market tool changes seed lines through `GetSeedStocks`/`AdjustSeedStocks` only
   (V `tools/standard-market/README.md`; I that no JS module opens the file: no sqlite open on the market path was found).
2. Only one daemon may write a market file: it takes a writer lease before any schema work (V `DM/src/state.rs:276`,
   `DM/crates/market-common/src/store_fence.rs:268` `acquire_writer`, `LEASE_MS` 600000 at :13). A second daemon on the
   same file is refused (`serve` counts down and retries, and gives up if the lease is being renewed; it never takes a
   lease over; `shutdown.rs` `when_free`. A locked file is tried again the same way. Promised for the normal
   Windows start and Docker (an own launcher with a shorter limit may give up first:
   if it has stopped waiting, start again after the minutes the message gives); a clean stop is promised for
   window close and Ctrl+Break, not for sign-out or shutdown); a lost lease makes the fence check fail with "stop and restart after maintenance" (V :132; I that the
   daemon then exits).
3. Every money or stock move needs a stable idempotency key, saved before the side effect. Examples: phantom sale caps are
   counted and saved before the item moves (V `PB/budgets.js:100-111`), NPC restock writes carry
   `npc-restock:<station>:<type>:<window>` (V `ST/25-npcRestock.js:150-157`), daemon fills need capability
   `idempotent-fill-v1` (V `MS/marketDaemonClient.js:11`). Keep both rules in new code.
4. A new economy pulse stage is a file in `ST/` with `{id, order, requires, consumes, produces, run}`. Orders must be
   unique; a consumer needs an earlier producer; reading or writing an undeclared pass key throws
   (V `AT/livingEconomyPulseRegistry.js:76-168`). File prefix is NOT the order (section 3).
5. `26-statePersist` must stay the last stage (order 260); it saves the pulse (V `ST/26-statePersist.js:16-27`).
6. A new economy state collection needs a row group in `AT/livingEconomySplitStorage.js` or it lands in the meta row,
   which is built by deletion (everything not excluded) and rewritten more often (V `livingEconomySplitStorage.js:375-398`).
   A new gameStore table/row group also needs `server/src/gameStore/sqliteStore.js` ROW_GROUPS (V `phantomBidState` :250,
   `livingEconomyNpcRestockLinesV1` :159).
7. A switch default lives in TWO places that must agree: `XEVE` (the schema default) and `GATES` (`defaultValue`, "THE DEFAULT
   IS THE SCHEMA'S", V `GATES:52`, :112). The shipped `config/xeve.json` lists most section-6 keys with the same values; the 12 it omits
   (sell points, the 8 trade-war lane switches, trade-war notices, combat sample, `phantomBidsConcentrated`) take the schema
   default (V `git grep` in `config/`; defaults built from every schema `defaultValue` in `server/src/config/manager.js:799`;
   I that the merged config is what the pulse port reads). Many file-header comments still say "default off" for switches that ship ON: trust `XEVE`, not comments.
8. Trade-war campaigns store their modes at open, so flipping a lane switch changes only new campaigns
   (V `ST/21-marketCampaigns.js` mode build; I from the comment "rules stay stable for its life").
9. Low-sec common markets are NOT in this tree: no key, no module (V `git grep -i commonMarket` = 0 hits). Do not document
   or test them as shipped.
10. Before changing an area, read its flaws in section 10 and add a test that FAILS on the old code.

## 1. Module map (V file sizes by `wc -l` at an earlier commit)

### 1.1 Market daemon (Rust, `DM/`)
| File | Lines | Job |
|---|---|---|
| `DM/src/main.rs` | 849 | CLI (serve/doctor/bench) and HTTP router. |
| `DM/src/rpc.rs` | 453 | Newline-JSON RPC server; method table in `dispatch_request`. |
| `DM/src/state.rs` | 5193 | `MarketRuntime`: start (no db = "Run the market seeder first", :269-274), lease :276, orders, seed stock, expiry sweep, caches; tests inline near the end. |
| `DM/src/state/phantom_buy.rs` | 1477 | Phantom seed-buy RPCs (Replace/Adjust/Hold/Get/List). Caps :63-70 (replace 1000 rows, adjust 512, hold 2000 stations, get 10000 keys, quantity 1e9, price 1e12); rare rows > 25,000,000 ISK hold at most 2 units (:31-32). |
| `DM/src/state/station_orders.rs` | 276 | `ListStationOrders`, default 2000 rows per side (:15). |
| `DM/src/state/consolidate.rs` | 357 | `ConsolidateStations`: one write transaction, merges seed lines into the system main station, never writes `market_orders` (header :5-12). |
| `DM/src/config.rs` | 274 | Ports: HTTP `DEFAULT_MARKET_SERVER_PORT` 40110 (`market-common/src/lib.rs:36`), RPC 40111 (:191). |
| `DM/crates/market-common/src/lib.rs` | 1019 | Shared types and `SCHEMA_SQL`. |
| `DM/crates/market-common/src/store_fence.rs` | 670 | Single-writer lease. |
| `DM/src/state/*_tests.rs` | | Rust unit tests (phantom_buy, station_orders, consolidate, region_pulse, type_regions, order_book, transaction). |

### 1.2 Server market service and Standard Market
| File | Lines | Job |
|---|---|---|
| `MS/marketProxyService.js` | 9096 | Stock market service plus LU sagas; phantom sale hook in the seed-buy fill loop (around :6640-6672). |
| `MS/marketDaemonClient.js` | 524 | RPC client; order-write observer for `PlaceOrder`/`PlaceBuyOrder`/`PlaceSellOrder`/`ModifyOrder`/`GetOrderEvents` (:40). |
| `MS/marketTopology.js` | 401 | Jump and range caches. |
| `tools/lu-update/standardMarket.js` | 177 | `verify` / `install` of the sealed Standard Market carry-along file (copy only when SHA matches, never replaces; header :1-17). |
| `tools/lu-update/make-package.js` | | Puts the sealed file + `SHA256SUMS` into a release package; wrong or missing SHA = nothing built (header :7-14). Since 1.0.1 also writes the per-file list `lu-<release>-files.sha256`. |
| `tools/standard-market/add-seed-lines.js` | | Adds reviewed seed lines (v2 citadel cores, v3 PI command centers) through the daemon RPC. |

### 1.3 Faction markets, phantom bids, routes
| File | Lines | Job |
|---|---|---|
| `FM/` (all `.js`) | ~7.4k | Faction market rules. Key files: `index.js` 544 (treasury, surplus sells), `npcRestock.js` 262 (pure restock rules), `imports.js` 338, `buildToOrder.js` 352, `crossFactionTrade.js` 195, `campaigns.js` 862 (trade-war engine), `treasury.js` 167, `brokerBudget.js` 59, `mainStationMove.js` 87. |
| `AT/livingStationCollection.js` | 544 | Faction pick-up reservations: `reserve` :175, route check `publicRouteAllowed` :15 (takes an `ownHighsec` seam for tests). |
| `AT/livingStationTradingFunding.js` | 38 | Daily trading allowance, once per day (`fundTradingAccount` :7-14). |
| `server/src/_secondary/marketEscortedRoutes.js` | 239 | Escorted low-sec pick-up rules and limits (:19-39). |
| `PB/` (12 `.js` files) | 2712 | Phantom bids: `server.js` (service, timer :245), `scheduler.js` (rolls, holds, follow), `budgets.js` (caps ledger), `saleHook.js` (sale gate), `follow.js` (price follow), `generator.js`, `policy.js`, `marketSet.js`. |
| `server/src/_secondary/luMonitor/marketBrowser.js`, `marketBrowserRoutes.js`, `marketOrders.js` | 676 / 187 / 196 | Monitor `/market` reads (section 4.6). |

### 1.4 Living economy runtime
| File | Lines | Job |
|---|---|---|
| `R` | 11489 | The whole runtime as one factory closure: `tick` :9662, `runPulse` :9558, `buildPulsePort` :9289, `persistState` :1689, `addEvent` :2131, `shutdown` :9741, `forcePulse` :9778, `initialize` :1118. |
| `AT/livingEconomyPulseRegistry.js` | 265 | Stage registry, validation and the resumable run loop (:183-214). |
| `ST/*.js` | 43 files | One file per stage (section 3). `ST/README.md` documents the contract (partly stale, section 11). |
| `AT/livingEconomyState.js` | 1020 | State shape, `normalizeState`, read/write, source journal table. |
| `AT/livingEconomySplitStorage.js` | 513 | Row split declaration on top of `server/src/gameStore/splitStorage.js`. |
| `AT/livingEconomyEventChunks.js` | 198 | Event ring stored as chunk rows. |
| `AT/livingEconomyWorkBudget.js` | 178 | Per-stage time slices and yields. |
| `AT/livingEconomySalvage.js` / `AT/livingSalvageFleet.js` | 501 / 212 | Legacy salvage timer / fleet salvage (production path, section 4.8). |
| `AT/livingFactionAccounts.js` | 64 | Faction ISK account creation and opening grant. |
| `server/src/_secondary/pirateEconomy.js` | 191 | Pirate ore settlement (no ISK) and legacy pirate purchase delivery. |
| `server/src/_secondary/economyFailureIsolation.js` | 153 | `failItem`, `settleBatch`: per-item failure isolation. |

## 2. Data model and persistence

- **Market daemon file** (`market.sqlite`): `seed_stock` (NPC sell lines) and `seed_buy_orders` (NPC and phantom bids), keyed by
  station and type; player and faction orders in `market_orders` with `source` player / living_station / living_economy
  (V `DM/crates/market-common/src/lib.rs` `SCHEMA_SQL`). Fills are made idempotent by `market_fill_receipts`, created at start
  by `ensure_runtime_schema` (V `state.rs`; I for the exact line range, reader note).
- **Standard Market**: a sealed `market.sqlite` (about 122 MB, not in git) rides in release packages at
  `externalservices/market-server/standard-market/` with `SHA256SUMS`. A start with no market file copies it in only when the
  SHA matches; an existing market file is never replaced (V `tools/lu-update/standardMarket.js:1-17`,
  `tools/standard-market/README.md` section "Shipping the sealed Standard Market"). The current seal is v4-fresh (17 Dec 2026),
  built from scratch with the v2 and v3 line files; it has no starter-shop rows (V same README, "v4-fresh").
- **Economy state**: table `npcRuntimeState`, root `/livingEconomy` (V `AT/livingEconomyState.js:26-28`), split into rows:
  `STORAGE_SCHEMA_VERSION = 5` (V `livingEconomySplitStorage.js:43`), `ROW_SPLIT_REVISION = 2` (:52), manifest extras
  `mineralPolicyRowRevision`, `tradeWarRowsRevision` (:447). Per-entity collections (trades, jobs, `npcRestockLines`, industry,
  salvage, procurement orders, trade-war campaigns) are one row each; everything else goes to the meta row, which is built by
  deletion (V :375-398). Torn split = `LIVING_ECONOMY_ROW_SPLIT_TORN`, and the economy does not start
  (V `livingEconomyState.js:637-638`).
- **Event ring**: 512 events in state with xEve on, 250 without (V `livingEconomyState.js:30-32`, :437-438).
- **Source journal** (xEve on): separate table `livingEconomyEventJournal` (V `livingEconomyState.js:27`), rows `/meta` and
  `/eventsByID/LEE-nnnnnnnn`, keeps 4096 events (`X_EVE_MAX_EVENT_ROWS` :31). Append order: event row first, meta counter last;
  an older epoch or a lower counter in the same epoch is refused (`LIVING_ECONOMY_SOURCE_EPOCH_REGRESSION` :835,
  `..._COUNTER_REGRESSION` :848).
- **Phantom bids**: gameStore table `phantomBidState`, row groups `meta` / `stations` / `daily` (V `sqliteStore.js:250`). Cycles
  are rebuilt from salt + station + cycle number (I: `PB/state.js` header, reader note). Open sale holds are in memory only, but the
  caps counters are saved at reserve time, so a crash over-counts and never under-counts (V `PB/budgets.js:100-111`).
- **NPC restock**: flat `npcRestock` row plus collection `npcRestockLines` (`{lineKey, atMs}`) in the economy state (V
  `sqliteStore.js:159`; I for the field list, reader note).
- **Trade wars**: `runtimeState.factionMarkets.tradeWars`; campaigns one row each, the rest in a trade-war meta row
  (V `livingEconomySplitStorage.js:128-137`, :304-330).
- **Build to order, imports, broker budget**: inside economy meta state (I: reader note on `FM/buildToOrder.js:15-19`,
  `FM/imports.js:37-40`; constants V: `MAX_SHORTAGES` 768 :37, forget after 72 online hours :40).

## 3. What runs when

- **Economy pulse**: `tick` returns at once while gate `livingEconomy` is off; otherwise a pulse starts when none is running and
  `pulseSeconds` passed since the last (V `R:9662`, interval `getPulseIntervalMs` :838, default 15 s, min 5, `XEVE:1975`).
  Work budget 4 ms per slice (`XEVE:1987`, `getWorkBudgetMs` `R:912`).
- **Stage order** (V `order:` in each `ST/` file; 43 stages): 10 assignmentReconcile, 15 factionFreightRecovery,
  16 stationCollection, 18 mainStationMove, 20 stockRefresh (produces `stockMap`), 30 freightRouteRecovery,
  40 estateReceiptReconcile, 50 planningShard, 60 retention, 70 telemetryCapture, 75 factionPassiveSupply, 80 mobilization,
  82 planetaryOperators, 85 mineralReserves, 90 miningSettlement, 95 exoticAccrual, 100 salvageRecovery,
  110 freightSettlement, 120 factionShipyard, 130 factionMarketIntake, 135 piratePurchases, 140 replacementDemand,
  150 campaignDemand, 170 demandCoverage, 180 oreReprocessing, 190 miningDemand, 200 reservationRecovery,
  205 factionShipCopies, 210 industry, 211 marketCampaigns, 212-213 test proof hooks, 215 stationTrading,
  216 test proof hook, 217 tradeWarNotices, 220 procurement, 225 tradeWarCombatSample, 230 miningStockDemand,
  235 factionFreightPlanning, 240 freightPlanning, 250 marketReprice, 255 npcRestock, 260 statePersist.
- **Stage failure**: a missing required input throws `STAGE_INPUT_UNAVAILABLE` (V registry :197); any stage error discards that
  stage's outputs and goes to `failItem`, except `xEveProductionPaused`, which ends the pulse (V :205-207). A persistence-pending
  error saves `waitingRun` and the next pulse resumes at the same stage (V :183-212). One exception: when `stockRefresh` throws after the stock cache was built, the pulse carries on with the last good stock and records the failure, which shows as a Monitor warning (V `ST/02-stockRefresh.js:19-34`). Four failed pulses in a row log ERROR
  "the living economy is STALLED" (V `R:9651-9657`).
- **Delta saves**: delta pulse ON by default (`XEVE:1813`), full restate every 10 pulses (`XEVE:1826`) and at shutdown.
  Both are read once at runtime build (`const pulseBlanketMark` `R:1382`, `const fullRestateEveryPulses` :1386): restart needed.
- **Phantom bids**: own timer, `phantomBidsTickMs` 5000 (V `XEVE:3501`, `PB/server.js:245`), bounded rolls per tick; a world
  ceiling hit sets `pendingWorldHold` and holds all rows until the next UTC day (V `PB/scheduler.js:931-942`, :990 at an earlier commit). After a restart the
  spent lanes and the world ceiling are re-derived from the saved counters, so wanted bids show what can still be bought (fixed in
  1.0.2; V :728-742, :754-763 at an earlier commit). With the feature off
  one start check holds existing rows (V `startOffCheck` `PB/server.js:252`).
- **Market daemon**: no timers of its own. Expired orders are swept only when a caller sends `SweepExpiredOrders`
  (I: callers named by the reader in `marketProxyService.js`, `livingProcurementJournal.js`, `livingStationExchange.js`; not re-read).
- **NPC restock**: stage 255 each pulse; per line every 48 h (`XEVE:2754`).
- **Build to order**: bid scan every 10 sim minutes (V `FM/buildToOrder.js:28`).
- **Trade wars**: open/close check once per sim hour (`CHECK_MS`, V `FM/campaigns.js:56`).

## 4. Main flows

### 4.1 Standard Market at install and first start
Package build verifies the sealed file and its SHA (V `make-package.js` header). A start with no market file copies it in when the
SHA matches (`EnsureMarketServer.ps1` on Windows, `standardMarket.js install` on Linux; V README). New seed lines are added by
`add-seed-lines.js` through the daemon (missing line created with `create_only`, existing line never changed, fixed adjustment id)
(V `tools/standard-market/README.md`). Since 1.0.2 a new world's regional opening stock retries 8 times when another writer holds
the market database (V `AT/livingEconomyRuntime.js:5546-5550` at an earlier commit). A market program (Rust) change makes the update FULL unless the package carries a
matching prebuilt binary (V `tools/lu-update/fastUpdate.js:245-250`).

### 4.2 One station per system
`FM/mainStationMove.js` (stage 18) sends `ConsolidateStations` moves; the daemon merges seed lines into the main station in one
transaction (lower ask wins), deletes phantom rows at the old station and never writes `market_orders`
(V `consolidate.rs:5-12`).

### 4.3 Phantom bids (system-funded NPC buy orders)
1. A station's cycle is rolled by a seeded generator and written with `ReplaceSeedBuyOrders` (atomic per station; same cycle id
   with different rows = `seed_buy:cycle_id_conflict`; real seed rows are skipped) (I: reader read `phantom_buy.rs:436-475`).
2. A player sells into a phantom bid: `saleHook.beginSale` refuses with `service_off` when the service is down and
   `PHANTOM_PRICE_UPDATING` while a follow update is pending (V `PB/saleHook.js:41`, :47); else `budgets.reserve` limits the
   quantity by world, station and player caps and SAVES the counters (V `budgets.js:100-111`), then the fill saga pays the
   seller. Throw = `phantomSale.failed`, success = `finish` (V `marketProxyService.js:6339-6355`).
3. Price follow keeps a phantom bid near the best real bid/ask (V `phantomBidsPriceFollowEnabled` true, `XEVE:3628`).
4. Caps: world 1e10/day, player 4e8/day (I: reader list of `XEVE:3455-3764`, not re-read one by one); daemon row value cap
   1.5e9 ISK (V `state.rs:314` `set_max_row_value`).

### 4.4 NPC restock
Stage 255 reads one `ListSeedStocks` page, picks sold-down NPC lines at main stations, prices them above the best player/faction
ask and bid and above the phantom ceiling, and writes one `AdjustSeedStocks` batch with `new_quantity = initial_quantity`,
`allow_create: false` (V `ST/25-npcRestock.js:148-157`). It creates goods from nothing, no ISK (V header :5-7). It then stamps
every line of the batch as restocked (V :170-173).

### 4.5 Faction station trading, imports, escorted pick-ups, build to order
- Station trading (stage 215) reviews faction buy shortages and surplus sells; daily allowance 5,000,000 ISK
  (`XEVE:2525`), credited at most once per day (V `livingStationTradingFunding.js:13`).
- Imports: a shortage that lasts 24 h of online time may buy a real sell order up to 12 jumps away in 2 remote regions, hauler
  share 20 %, at most 4 import jobs world-wide (V `FM/imports.js:20-28`). Imports move no money themselves (V header).
- Escorted low-sec pick-ups: at most 13 systems, give-up 30 min (max 1440), 2 pick-ups per faction (max 8), price limit 1.1 x
  valuation (1-1.5), loss cool-off 24 h (max 168), job id prefix `station-collection:escorted:` (V
  `marketEscortedRoutes.js:19-39`).
- Build to order (OFF): a player buy order for a T1 item at a faction factory station may get a build job; units sell into that
  bid through `sellToBid` (V `FM/buildToOrder.js` header :6-10); job given up 6 h after its end (:32).

### 4.6 Monitor `/market`
Routes `/market`, `/market/orders`, `/market/station`, `/market/type`, `/market/type/regions`, `/market/history`,
`/market/pulse`, `/market/stock-check` and `/player/market/*` twins (V `luMonitor/server.js:8951-8956`). Station reads use
`ListStationOrders` with 2000 rows per side (V `marketBrowser.js:42`). The `/market/orders` filter is `ownerKind`
(faction | phantom) and works only in debug mode (V `marketOrders.js:95`).

### 4.7 Trade wars
Two empire factions at war in a region (>= 2 engagements in 24 h) may open a 7-day campaign: undercut the enemy's asks by 3 %
(floor 50 %), bid 15 % above on premium goods, budget 2 % of spendable cash, 2 campaigns per faction, basket 20 growing +20 per
war day to 120, war asks >= 1.02 x best regional bid; quiet 48 h ends it; chest released 48 h after the last close
(V `FM/campaigns.js:50-89`). Gate off PARKS the wars: campaigns, chests and spend stay saved, hooks and Monitor show nothing, and
gate on resumes them (fixed in 1.0.2; V `pause`/`resume` `FM/campaigns.js:111-126`, `ST/21-marketCampaigns.js:38-42` at an earlier commit).
Notices go to Local through a faction speaker pilot (V `ST/21-tradeWarNotices.js:80-90`); with no pilot to speak it, the notice is logged once and sent when one exists (V :115-127).

### 4.8 Salvage and pirate ore (economy side)
- `livingEconomySalvage.process` hands off to the fleet path when `adapters.fleets` is set (V `livingEconomySalvage.js:258`); the
  Living Universe runtime always sets it (V `AT/livingUniverseRuntime.js:18183`), so the legacy timer runs only with the null
  world port of tests and tools (V `R:412`).
- Pirate ore never becomes ISK in this module (V comment `pirateEconomy.js:145-147`). A new arrival keeps ALL ore (V :82) and
  credits it as faction stock, or holds it at the berth for a hauler when the station may not retain it (V :119-123).

## 5. Money and item moves

| Move | Key / guard | Source |
|---|---|---|
| Faction opening grant, treasury ledger | owned by `docs/LU-FACTIONS-AGENT-GUIDE.md` section 5 (keys, order, ledger identity) | - |
| Daily trading allowance | `lastTradingAllowanceDay` | V `livingStationTradingFunding.js:13` |
| Broker budget per faction per day | spendable x percent / 100 (0.25 means 0.25 %) | V `FM/brokerBudget.js:25` |
| Phantom sale | caps saved before the saga; system pays the seller, item destroyed | V `budgets.js:100-111`; I for "item destroyed" (reader) |
| NPC restock | goods from nothing, adjustment id per 48 h window | V `25-npcRestock.js:150-157` |
| Trade-war chest | 2 % of spendable, reserved not debited; premium bids pay through procurement orders | V `campaigns.js:51`; I for the payment path |
| Pirate ore / salvage | stock credit or berth hold only, no ISK | V `pirateEconomy.js:82`, :119-123, :145-147; I salvage (reader) |

Phantom bids and NPC restock are deliberate faucets (ISK and goods from nothing), bounded by the caps above.

## 6. Switches (key, default at an earlier commit in `XEVE` = `GATES`; shipped `config/xeve.json` agrees where it lists the key)

Live or restart: gate checks run per call through `gates.isEnabled(..., config)` in the pulse port (V `R:9396-9433`); whether a
Monitor change reaches `config` without a restart was not traced (I). Delta pulse and full restate need a restart (section 3).

| Key | Default | Requires | Schema line |
|---|---|---|---|
| `livingEconomyEnabled` | true | - | 1962 |
| `livingEconomyStationTradingEnabled` | true | - (no `requires`; chains follow `requires` only, V `GATES:540-548`) | 2514 |
| `livingEconomyFactionOrderExpiryEnabled` | true | - | 2586 |
| `livingEconomyMarketSideSurplusHaulEnabled` | true | stationTrading | 2597 |
| `livingEconomyMarketSellPointsEnabled` | false | stationTrading | 2609 |
| `livingEconomyPirateProcurementEnabled` | true | stationTrading | 2633 |
| `livingEconomyFactionTreasuryEnabled` | false | stationTrading | 2657 |
| `livingEconomyFactionSurplusSalesEnabled` | true | stationTrading | 2668 |
| `livingEconomyMarketFreightFeesEnabled` | true | stationTrading | 2706 |
| `livingEconomyNpcRestockEnabled` | true | livingEconomy | 2743 |
| `livingEconomyFactionLegacySurplusSalesEnabled` | false | stationTrading | 2832 |
| `livingEconomyTradeWarsEnabled` | true | factionSurplusSales | 2845 |
| `livingEconomyTradeWar{BorderTension,EconomicTrigger,ColdStart,BasketGrowth,TwoCampaigns,OrderLanes,Ships,PhantomBidFloor}Enabled` | true (all 8) | tradeWars | 2856-2935 |
| `livingEconomyTradeWarNoticesEnabled` | true | tradeWars | 2949 |
| `livingEconomyTradeWarCombatSampleEnabled` | false | tradeWars | 2960 |
| `livingEconomyMarketImportsEnabled` | true | stationTrading | 2971 |
| `livingEconomyCrossFactionTradeEnabled` | false | marketImports | 2983 |
| `livingEconomyDeadStockMarkdownEnabled` | false | factionSurplusSales | 2994 |
| `livingEconomyMarketEscortedRoutesEnabled` | true | stationTrading | 3006 |
| `livingEconomyMarketPirateHaulersEnabled` | false | marketEscortedRoutes | 3070 |
| `livingEconomyBuildToOrderEnabled` | false | stationTrading | 3095 |
| `livingEconomyMarketGasSurplusEnabled`, `...PiSalvageSurplusEnabled` | true | factionSurplusSales | 3121, 3132 |
| `livingEconomyMarketProductionEnabled` | false | factionSurplusSales | 3143 |
| `livingEconomyProcurementEnabled` | true | - | 3260 |
| `livingEconomyLocalPricing` | "auto" | - | 3232 |
| `phantomBidsEnabled` / `phantomBidsPriceFollowEnabled` / `phantomBidsConcentrated` | true / true / true | - | 3455 / 3628 / 3764 |

V: `XEVE` key lines above; `GATES:169-330` for defaults and requires (stale "off by default" comments sit beside them in `R:9401-9412`); the trade-war lane switches need gate `tradeWars` AND
`config.<key> === true`, border tension uses `!== false` (V `R:9413-9433`). Env: `EVEJS_PHANTOM_BIDS=0` turns phantom bids off for
a run (I: reader note `XEVE:3457`). The delta keys have two env names each: since 1.0.2 the schema name
(`EVEJS_LIVING_ECONOMY_DELTA_PULSE_ENABLED`, `..._FULL_RESTATE_EVERY_PULSES`) wins over the short one
(`EVEJS_ECONOMY_DELTA_PULSE`, `EVEJS_ECONOMY_FULL_RESTATE_EVERY`), with one warning when both are set and differ
(V `AT/livingEconomyRuntime.js:1374-1414` at an earlier commit).

## 7. Invariants (break one = bug)

1. One writer per market file (rule 2).
2. A phantom sale never under-counts the caps: counters saved before the saga, refunded only by release/settle (V `budgets.js`).
3. Seed consolidation never touches `market_orders` (V `consolidate.rs:12`).
4. NPC restock lines are priced above every player/faction offer, so restock is never an arbitrage source (V header
   `ST/25-npcRestock.js:5-7`; I that every pricing path keeps it, reader read `FM/npcRestock.js`).
5. Escorted pick-ups never enter null-sec or another empire's high-sec (I: reader read `marketEscortedRoutes.js` route checks).
6. Pulse stage order is data (rule 4); `statePersist` last (rule 5).
7. Source event ids `LEE-` + 8 digits, strictly rising; the counter never moves back in an epoch (V `livingEconomyState.js:835`, :848).
8. Torn economy split = economy does not start and writes nothing (V `livingEconomyState.js:637`).
9. Pirate raw ore never converts to ISK in the settlement module (V comment `pirateEconomy.js:145-147`; new arrivals keep all ore, :82).

## 8. How to test

- Node tests in `server/tests/`: phantom (`phantomBids*.test.js`), restock (`npcRestock{Rules,Stage,Wiring,PersistRows,SqliteRestart}`),
  imports/BTO/escorts (`marketImports`, `buildToOrder*`, `marketEscortedRoutes`, `escortedOwnHighsec594`, `crossFactionTrade*`),
  station trading (`livingStationTrading*`, `marketOneStation*`), defaults (`b33MarketSwitchesOn.test.js`), pulse
  (`livingEconomyPulseStages`, `livingEconomyPulseFailure`, `livingEconomyDelta*`), storage (`livingRowSplitEconomy`,
  `livingEconomyMetaHot`, `livingEconomySourceJournal`), trade wars (`tradeWar*`), packaging (`luStandardMarketPackaging`).
  (I: names from the readers' file lists; run the files you touch.)
- Rust: `cargo test` in `externalservices/market-server` (I).
- Seed tool: `tools/standard-market/add-seed-lines.test.js`.
- Never test against a played market file; use fixtures (the packaging test makes its own file, V README).

## 9. Seams (stock files LU changed; V a diff of stock EveJS 261130.2, the newest stock merged, against LU 1.0.1 when this list was checked)

Since the port this tree is on `stock-261223.2`; the list below was last checked against 261130.2.

- Server: `MS/marketProxyService.js` (+1207 / -94 lines vs stock), `marketDaemonClient.js`, `marketService.js`, `marketState.js`,
  `marketTopology.js`, `marketRules.js`; `server/src/gameStore/sqliteStore.js`.
- Daemon: `DM/src/state.rs`, `rpc.rs`, `main.rs`, `config.rs`, `market-common/src/lib.rs`. New LU files: `phantom_buy.rs`,
  `consolidate.rs`, `station_orders.rs`, `region_pulse.rs`, `type_regions.rs`, `store_fence.rs`, `shutdown.rs`.
- `XEVE` and `GATES` are LU-only files (not in stock).
- `packaging/patches/` is generated from the tree and lags it (V repo `AGENTS.md` "packaging/patches/ is generated"): edit the sources.
- Merge risk is highest in `marketProxyService.js`, `state.rs`, `lib.rs` (I: size of the LU diff).

## 10. Known flaws (ids from the area flaw list; read by code, none reproduced by a test)

- MK-3 (fixed in 1.0.2) switching trade wars off now parks them; switching on resumes.
- MK-5 Source journal prune removes one id per new event (`LEE-(n-4096)`); a skipped number leaves an old row behind (V
  `R:2186-2189`; I for growth).
- MK-7 (mostly fixed in 1.0.2) code comments that said "default off" for shipped-ON switches are corrected; some docs still do
  (section 11).

## 11. Other docs for this area (link, do not repeat)

| Doc | Use | State |
|---|---|---|
| `docs/living-universe/guide/23-market.md` | Player text: market, phantom bids, pricing | Current (player text) |
| `docs/living-universe/technical/23-market.md` | Long technical reference, history per bundle | Mostly current; one stale restock default; carries old bundle sections |
| `docs/NPC-STATION-TRADING.md` | Faction station trading in depth | Current |
| `docs/PHANTOM-BIDS.md` | Phantom bids design and safety | Current |
| `docs/PHANTOM-SEED-BUY-RPC.md` | Phantom RPC interface | Historical header; RPC list still useful |
| `docs/LOCAL-MARKET-PRICES.md` | `livingEconomyLocalPricing` and opening mineral stock | Current |
| `docs/FACTION-MARKET-SNAPSHOT.md` | Snapshot schema for operator tools | Current |
| `docs/LIVING-ECONOMY-PERSISTENCE.md` | Economy row split history and migration | Schema version line stale (says 3, code 5) |
| `docs/EMPIRE-ECONOMY.md` | Shared empire supplies and deliveries | Not re-checked |
| `externalservices/market-server/README.md` | Upstream daemon user path | Seed-builder path is upstream; LU installs use the sealed file |
| `tools/standard-market/README.md` | Seed tool and sealed-file shipping | Current |
| `ST/README.md` | Stage contract | Stale: "multiples of ten", names a missing `16-manufacturerT2.js` |
| `doc/MARKET_SETUP.md`, `doc/MARKET_SEEDER.md` | Upstream EVE.js seeder path | Ignore for LU installs (sealed file) |
| `docs/LU-PERF-AGENT-GUIDE.md` | xEve load governor, durability breaker, failure isolation the pulse relies on | Current (19 Dec) |
| `docs/LU-INDUSTRY-AGENT-GUIDE.md`, `docs/LU-FACTIONS-AGENT-GUIDE.md`, `docs/LU-FREIGHT-AGENT-GUIDE.md` | Neighbour areas (see header) | Current (19 Dec) |
