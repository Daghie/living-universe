# LU Corp - agent guide

Status: written 18 Dec 2026, checked against an earlier dev build (1.0.1). Audience: coding agents and developers who change LU Corp
(Living Universe player-run corporations with NPC members). Read this before touching any file listed in section 1. Player text lives elsewhere (section 11).

Tags: **V** = read in code at an earlier commit, cited as `file:line`; **I** = inferred (reason given). Line numbers drift:
search by function name first, use the number only as a hint. Sections changed for 1.0.2 cite a 1.0.2 build. Short names:
`PC/` = `server/src/_secondary/playerCorporations/`, `LC/` = `server/src/_secondary/luCommand/`,
`UI2/` = `server/src/_secondary/luCorpUi/`, `XEVE` = `server/src/config/schema/xeve.js`.

## 0. Rules before you edit

1. Persistence goes through `PC/adapters/tableRepo.js` only. A new repo method that is not passed through there works in unit
   tests that inject a repo and silently does nothing on a real server. Add a test that drives the real `createTableRepo`. (V tableRepo.js, 97 lines; I for the failure mode: it happened before.)
2. A new row group must be listed in `server/src/gameStore/sqliteStore.js` ROW_GROUPS (`playerCorpMembers` :169, `playerCorpHangarDrops` :171, `playerCorpPlanning` :174) or it is stored as one flat root row (V lines; I for the size/perf cost).
3. Every ISK move carries a stable key (command ID or wallet key) and the step is saved BEFORE the side effect. Keep both. Never add a wallet call without a key (V examples section 5; I as a rule for new code). The key names what is paid for, not the attempt's carrier: PI tax keys belong to the colony's pickup (epoch, kind, amount), not to the trip, so a retry trip never charges twice (V `PC/pi/piPickups.js:737` `taxKeyOf`).
4. Member wallets are virtual rows in `playerCorpMembers /wallets/<characterID>`, not stock character wallets (V `PC/playerCorpWallet.js` header :9-58).
5. The corp runtime has no `stop()`. Timers are armed with `setInterval(...).unref()` and never cleared (V `PC/wiring.js` :2319, :3845, :3933, :5957 and `startSupplySweep` :682). Do not call `start()` twice in one process.
6. Settings are frozen at start (`settingsFromConfig`, `PC/config.js:61-86`); a Monitor change needs a restart. Exceptions: `luCorpOpsEnabled` is re-read on each call (V `PC/wiring.js:5250`), `playerCorpRecruitmentRate` is read live (V `PC/wiring.js:3665`), and the money-flow override row (section 6).
7. The ops service (`PC/playerCorpOps.js`, 7443 lines) is the only writer of op status changes; nothing runs per tick, everything is a deadline queue (V :3880 `processDue`, :3944 `advanceOp`).
8. Engine-side removal of an op hull (native entity cascade) deletes its hold rows. Site cleanup skips corp op hulls (V `server/src/_secondary/dungeonSiteSeams.js:15` `isCorpOpHull`, used at `server/src/services/dungeon/dungeonUniverseSiteService.js:12411`), and any other removal writes the issued-hull custody off in the same step (V `server/src/space/npc/nativeNpcStore.js:987` `settleRemovedCorpHold`). A new removal path must go through that cascade or write custody off FIRST.
9. Python client files are delivered at login; a client change needs a re-login, never an EVE client restart by an agent (V: login module `LC/server.js:125-131`; the Corp page code is a separate chunk, `:152-186`, fetched on the first Corp open after login).
10. Check every flaw in section 10 that touches your area before you change it, and add a test that FAILS on the old code.

## 1. Module map (V file sizes by `wc -l` at an earlier commit)

### 1.1 Start and composition
| File | Lines | Job |
|---|---|---|
| `PC/server.js` | 74 | `exec()` returns at once ("starting"); `wiring.start()` resolves later. |
| `PC/config.js` | 92 | `settingsFromConfig` :61-86: frozen settings from xeve config. |
| `PC/wiring.js` | 6343 | Composition root. `start()` :2971 -> `buildRuntime()` :3096. Builds planning (`buildPlanning` :1114), corp work (`buildCorpWork` :2094), purchases :3610, simulation :4049 (`simulation.start()` :5499), ops deps (`opsEnabled` :5250). `claimedItemIDsOf` :1942 = union of every module's item claims (Stack All must never merge them). |
| `PC/pace.js` | 88 | Shared cooperative yield (50 ms slice budget) for long loops. |
| `PC/runtimeAccess.js`, `PC/coreBridge.js` | | Engine module table for `probe()`; LU-native identity/core bridge (I: headers only). |

### 1.2 Members, money, simulation
| File | Lines | Job |
|---|---|---|
| `PC/playerCorpMemberStore.js` | 461 | ONLY writer of table `playerCorpMembers`; actor numbers never reused. |
| `PC/playerCorpMemberService.js` | 1224 | Roster: `addMember`, `removeMember` (marks `departed`, never deletes), `recordLoss`, `relocateCorp`. |
| `PC/playerCorpSimulation.js` | 3095 | Member work windows on a deadline queue: `kick` :1038, `runPass` :1066, `settleDue` :1170, `settleBuyback` :2566, `postTax` :2671. |
| `PC/playerCorpWallet.js` | 477 | Virtual member wallet: balance, journal (last 500, :60), debt; `pending` cap 500 (:66). |
| `PC/playerCorpWalletCap.js` | 364 | Pay gate: cap = 2 x dearest flyable ship+fit (`CAP_FACTOR` :64); `check` :300. |
| `PC/playerCorpPurchases.js` | 643 | Members buy kits/supplies at cost; `collectOnce` :444 moves owed ISK member -> corp (`CORP_WALLET_KEY = 1000` :81). |
| `PC/playerCorpPrograms.js` | 1040 | Ore buyback (always on, `ALWAYS_BUYBACK` :79) + SRP (`payBuyback` :351, `refundBuyback` :366, `payClaim` :718). |
| `PC/playerCorpRecruitment.js`, `PC/playerCorpTreasury.js`, `PC/playerCorpTraining.js`, `PC/playerCorpReputation.js`, `PC/playerCorpHome.js` | | Applications/campaigns/join bonus; tax record; skill training; HQ office and keyed hangar drops. |
| `PC/members/*`, `PC/stats/*`, `PC/standin/*`, `PC/careers/*` | | Ledger (one claim per member), schedules (UTC hash, no storage), presence, member stats (table `playerCorpMemberStats`), stand-in sessions so members can call stock services, career ladders. |

### 1.3 Corp work (jobs, planner, centers, PI, market)
| File | Job |
|---|---|
| `PC/jobs/workQueue.js` | ONE work queue per corp: producers publish orders, consumers fit members, dispatcher assigns by score. |
| `PC/jobs/industryWorker.js` | The corp pass (planner producer + build/science/sale/deliver/reprocess consumers + timer). |
| `PC/jobs/reservations.js`, `wages.js` (`pay` :412, `MAX_WAGE` :35), `surplusSales.js`, `centerHauls.js`, `couriers.js`, `plannerDeliveries.js`, `blueprintFund.js` (`tick` :330), `reprocessTax.js` (`fund` :56, `reverse` :115), `walletLayout.js`, `divisions.js` | Claims, wages, surplus sales, office-to-office hauls, couriers, blueprint fund, reprocess tax, which wallet division pays what. |
| `PC/planner/*` (`planningRuntime.js`) | Per-corp plans and the job board. |
| `PC/centers/*` | CEO-set stations (centers), pilot placement, proposals. |
| `PC/pi/*` | Planetary industry colonies and pickups (pilot pays). |
| `PC/market/*` | Regional sale runs, corp trader, price board, market pressure. |
| `PC/ships/*`, `PC/structures/*`, `PC/salvage/*`, `PC/bookmarks/*` | Kit taking (hull + fit from corp office), structure fuel, salvage, shared bookmark folders. |

### 1.4 Operations, fleets, flights
| File | Lines | Job |
|---|---|---|
| `PC/playerCorpOps.js` | 7443 | THE op service. `createOps` :214, `create` :1639, `callNow` :2510, `siteExpired` :3258, `recall` :3308, `startReturn` :3390, `closeOp` :3521, `processDue` :3880, `advanceOp` :3944, `advanceOpStep` :3987, `planProfitPayment` :5617, `settlePayment` :5791, `runPayment` :5870, `finishOp` :5998, `presenceOf` :6448, `creditLiveOre` :6902, `creditMiningDelivery` :6994, `releaseStuckOps` :7162. |
| `PC/playerCorpOpSquads.js` | 1153 | Mining op hulls on grid (only while somebody watches); in-memory maps. |
| `PC/playerCorpCombat*.js`, `PC/playerCorpVirtualCombat.js` | | Combat op hulls, per-hull player orders (memory only), rules of engagement, seeded virtual fights. |
| `PC/playerCorpOpsCommand.js`, `PC/playerCorpOpsRelease.js`, `PC/playerCorpOpEmergency.js`, `PC/playerCorpOpCargo*.js`, `PC/ops/*`, `PC/mining/*` | | Slash surface, one-time release of two stuck ops, emergency draft, cargo park, presence/escape/mail, ore sites. |
| `PC/playerCorpMemberShips.js`, `PC/playerCorpFlightHulls.js`, `PC/playerCorpLossRelease.js` | | Issued hulls, kits, restage, loss. |
| `PC/playerCorpFlights*.js`, `PC/playerCorpDutyFlights.js`, `PC/playerCorpFlight*.js`, `PC/playerCorpRoleFlights.js`, `PC/playerCorpWings.js`, `PC/playerCorpDanger.js`, `PC/playerCorpIdle*.js`, `PC/playerCorpHaul*.js` | | Corp work flights (one mover per member), wings, danger/flee, "picture in space" for idle work. |
| Engine side: `server/src/space/npc/ambientTraffic/corp/` (`corpFlights.js`, `corpHulls.js`), `server/src/services/mining/miningNpcOperations.js`, `miningOreCustody.js`, `miningCargoCommits.js`, `server/src/space/npc/nativeNpcStore.js` | | Corp movers and hulls, managed mining crews, ore custody, paid laser slots, native cargo rows. |

### 1.5 Windows
| File | Lines | Job |
|---|---|---|
| `PC/luCommandBridge.js` | 647 | `buildCorpDependencies()` :217 = the one door both windows read the corp backend through (also wires `SetAutomaticSpendingReserve` :242). |
| `LC/server.js` | | Login module delivery. Always loads (LU Corp rides inside it); sends `LU_COMMAND_ENABLED` / `LU_CORP_OPS_ENABLED` constants :159-162; `COMMAND_OFF_EDITS` :138. |
| `LC/luCommandService.js` | 2142 | RPC handlers (`Handle_*`). Command-only handlers :149 are refused when LU Command is off. Order token bucket `ORDER_BURST 8`, refill 4/s (:92-93). |
| `LC/client/corpWindow.py` | 6344 | The in-game LU Corp window (base window + LU pages). `CORP_NAV` :45, `corp_ops_enabled()` :54, `start_calls` :6299. |
| `LC/client/window.py`, `zoomView.py` | | LU Command window and zoom map. |
| `UI2/` (`adapter.js`, `service.js`, `server.js`, `mode.js`, `client/`) | | Corp UI v2: PARKED. `mode.js:17` `V2_PARKED = true` forces the base window; modes are only `tokeiito`/`ours` (:10). |

## 2. Data model (V `server/src/gameStore/index.js:434-440`, `sqliteStore.js:169-174`)

| Table | Row groups | Paths |
|---|---|---|
| `playerCorpMembers` | members, wallets, recruitment, simulation, treasury, programs, ops | `/members/<char>`, `/wallets/<char>`, `/recruitment/<corp>`, `/simulation/<char>`, `/treasury/<corp>`, `/programs/<corp>`, `/ops/<corp>` (ONE row per corp holding all its ops + last 20 reports). Flat: `/meta`, `/simulationSettings`. |
| `playerCorpPlanning` | 55+ groups | `/<group>/<corp>/...`: work queue, reservations, wages, sales, deliveries, couriers, centers, placements, PI, sale runs, blueprint fund, wallet layout, cost ledger ... |
| `playerCorpMemberStats` | (flat) | `/<corp>/<char>`: 90 day buckets + 200 events. |
| `playerCorpHangarDrops` | hangarDrops | Keyed hangar drop records. |
| `playerCorpCareers` | (flat) | Legacy ladders. |
| `miningCustodyState` (mining service) | | Ore custody holdings keyed by ISSUED hull ID, deliveries, manifests. |

Member character IDs are `2,120,000,000 + actorNumber` (actor numbers 9,000,001-9,999,999, never reused) (I from study A; cite `PC/playerCorpMemberStore.js` header).

## 3. What runs when (no per-tick loop)

| Work | Driver | Interval |
|---|---|---|
| Member windows | `simulation.kick` -> `runPass` (<= 20 settlements per pass, `MAX_SETTLEMENTS_PER_PASS` :62) | deadline queue; window 15-30 min (`WINDOW_MIN_MS` :59); retry 60 s (:64); park 5 min when money flow is off (:65); offline catch-up cut at 4 h (:61) |
| Corp work pass | `industryWorker` timer, one corp after another | `playerCorpPlanningRefreshSeconds` (default 60, min 10) |
| Ops | `processDue` -> `advanceOp` | deadline queue, retries 60 s; mining virtual chunks 10 min |
| Op squads | `PC/playerCorpOpSquads.js` poll | 5 s, only for watched systems (I from study B) |
| Supply sweep | `startSupplySweep` `PC/wiring.js:682` | 30 min |
| PI flights / salvage folders / loot receipts / member watch | `PC/wiring.js` :2319 / :3845 / :3933 / :5957 | - / 60 s / 5 min / 60 s |
| Recruitment pulse | `PC/playerCorpRecruitment.js` | hourly (I from study A) |
| PI rate warm-up (1.0.2) | corp work pass -> `pi.planning.warm` (V `PC/wiring.js:1444`) | a corp with colonies works out its PI rates one at a time before the plan, giving the thread back between them |
| Explorers and saves (1.0.2) | `PC/explore/exploreWork.js` | no site is started while the save queue is over 8 MB or its oldest batch is over 1.5 s old (V :32-33, :312); the note reads "waiting for saves". A first-visit save that only timed out counts as pending and is tried again later |

Simulation window stages, each saved before its side effect: planned -> mined -> priced -> stocked -> paid -> taxed (V `PC/playerCorpSimulation.js:71`).

## 4. Main flows: op lifecycle (V `PC/playerCorpOps.js`)

Statuses :51 `draft, scheduled, rallying, running, returning, closed, cancelled`; open :52; called = `rallying|running|returning` :53.
`closed`/`cancelled` are labels only: a finished op is a DELETED row plus a saved report.

| Step | From -> to | Trigger |
|---|---|---|
| T1 | none -> draft | CEO `create` :1639 (`requireCEO` :1126). Refused when ops are off, more than `MAX_OPEN_OPS = 5` (:113), no site, bad rules. |
| T2 | draft <-> scheduled | CEO schedule (future time; null = back to draft). |
| T3 | scheduled -> rallying | deadline queue -> `processDue` :3880 -> `advanceOp` :3944 -> `callNow` :2510. Ops off / no share / nobody eligible -> back to draft. |
| T4 | draft/scheduled -> rallying | CEO Call -> `callNow`. Members are claimed before the row is saved (unclaimed on failure). |
| T5 | rallying -> running | `advanceOpStep` :3987 when nobody is travelling/docked. |
| T6 | running -> returning | `recall` :3308, `closeOp` :3521 on a called op, time limit, site gone (`siteExpired` :3258), losses, out of ammo; all via `startReturn` :3390. `startReturn` may defer (live fight, laser cycle, recovery) and keep status `running`, retried every 60 s. |
| T7 | pilots returning -> home | `advanceOpStep`: flight docked, or timed fallbacks (I from study B: 30 x 60 s waits, 60 min stuck return). |
| T8 | returning -> row deleted | `finishOp` :5998: emergency end -> career release -> (combat: pay first) -> foreign cans -> ORE DEPOSIT -> (mining v2: pay) -> report -> delete row -> receipts -> mail -> drop holds. A refused ore deposit keeps the op `returning` and retries at the corp's current office (:6092). |
| T9 | draft/scheduled -> deleted | `closeOp` (label `cancelled`). |
| T10 | returning + Close | `closeOp` does nothing (flaw F2). |
| T11 | one-time | `releaseStuckOps` :7162 for the two allow-listed ops (:129, :132). |

A running mining op within a few receipts of the 2,048 cap starts its return (`PC/playerCorpOps.js:4147-4151`). A returning mining op closes paid laser slots left from an earlier boot itself (`closeReturningPaidSlots` :3968), and an op whose saved row is unchanged for 2 hours logs a watchdog WARN (`watchOpIdle` :3867).

Where op state lives (keep them consistent): op row attendee; corp flight mover claim on the member sim row; member ledger hold
`op:<opID>:<char>`; simulation hold (`beginOp/endOp`); in-memory squad maps (lost on restart). (I from study B + design v3.1.)

## 5. Money and item moves (all corp-side moves go through the stock corp wallet with a `commandID`)

| Move | From -> to | Where | Key |
|---|---|---|---|
| Ore buyback | corp division -> member wallet | `payBuyback` `PC/playerCorpPrograms.js:351`; sim stage `stocked` | `<window>:buyback`, `<window>:net` |
| Buyback refund | -> corp | `refundBuyback` :366 | `<window>:buyback-refund` |
| Corp tax | member income -> corp `taxIncome` division | `postTax` `PC/playerCorpSimulation.js:2671` | `<window>:tax` |
| Corp LP tax | combat mission LP -> corp LP wallet (agent corp as issuer) by the corp's `loyaltyPointTaxRate` (stock `computeCorporationTax`; 0 = nothing) | priced in the sim's `mined` stage (`pending.lp` = member net, `lpShare`, `lpTaxRate`, `lpCorporationID`), `stocked` stage waits until the journal holds the batch with this split (not for a clean members table: `captureCareerPersistence` mark, `queueCareerRows`; normally one 60 s retry; after a restart the split is written again under a new mark), then corp first, then the member's durable credit (it flushes the one LP table). A member key answering `IDEMPOTENCY_KEY_REUSED` = paid under an earlier pricing: logged, not paid again | `<window>:lp:corp`, `<window>:lp` |
| Kits/supplies + debt | member wallet -> corp division 1000 | `collectOnce` `PC/playerCorpPurchases.js:444` | pinned batch key |
| Join bonus / campaigns | corp -> applicant / sink | `PC/playerCorpRecruitment.js` | `<key>:bonus` |
| SRP | corp -> member | `payClaim` `PC/playerCorpPrograms.js:718` | claim key |
| Wage | corp `wages` division -> member | `pay` `PC/jobs/wages.js:412` | `job:<jobID>:wage` |
| Op payout | corp -> attendees | `planProfitPayment` :5617, `settlePayment` :5791, `runPayment` :5870 (`PC/playerCorpOps.js`) | `pco:<opID>:...` |
| Combat gross | -> master wallet | `settleGrossCredit` :5673 | `pco:<opID>:gross` |
| Blueprint fund | master -> fund division | `tick` `PC/jobs/blueprintFund.js:330` (<= once/hour) | fund keys |
| Reprocess tax | corp -> member, reverse back | `fund` :56 / `reverse` :115 `PC/jobs/reprocessTax.js` | `<key>:fund` |
| Sale runs / trader | market -> master wallet | `PC/market/saleRuns.js`, `PC/market/trader.js` | run keys |
| PI fees | pilot's own wallet | `PC/pi/piEveJs.js` | `pi-setup:` / `pi-change:` |
| Dev fund | creates ISK | `/corpmember fund`, refused unless dev commands are on | - |

Refusals and leftovers (1.0.1):
- A sale run GIVES UP a payment after the member's wallet refused it 10 passes in a row, or the corp refused it 5 attempts: the run closes unpaid, the ISK stays with the member and Surplus sales shows the note (V `PC/market/saleRuns.js:133-134`, `endPayment` :1082, note :1102).
- A dismissed member with a paid, not yet stocked buyback: the simulation still tries to stock the ore first. A landed stock closes the window with no refund; an unclear answer retries; only a definite refusal refunds the corp; with money flow off it waits (V `PC/playerCorpSimulation.js:757` `owedBuybackOf`, :767 `refundDepartedBuyback`, `settleBuyback` :2566-2607).
- A hold that has ended with no window left to settle it is released by the simulation; a hold without `endedAtMs` still belongs to its owner (op, trip, kit trip) and is never released there (V `PC/playerCorpSimulation.js:652` `endedAndIdle`, :658).
- Kit taker: goods the office refuses stay held in memory (`stuck`), never count as the member's own, and go back with the next hand-back (V `PC/ships/kitTaker.js:207-222`). `returnShip` fails `PLAYER_CORP_SHIP_NOT_RETURNED` on a refusal (:1238); a failed take returns the hull the corp gave (:944-947).
- The fully-trained check includes rigging skills (V `PC/careers/fittingSkills.js:34-39`).
- PI factory trips claim inputs in the recipe's ratio (V `PC/pi/piPickups.js:433-446`).

Wallet cap gate: payments ask `payGate.check` first; it HOLDS only on `cap`/`left` and PAYS on `nocap`/`unread` (fail-open by design) (V `PC/playerCorpWalletCap.js:300`; flaw section 10).

Mission LP in the Corp window (Finance page): `/treasury/<corp>.lp = { sinceMs, corp, byMember }` (its own field, so an older build keeps it). Counts from the first mission window recorded by a build with it; earlier windows are not counted. A downgrade with a split window still pending pays the member its net and does not credit that window's corp share.
Since 1.0.2 an LP credit, balance read or receipt lookup works on its own rows only, and a refused or throwing LP write takes
its receipt back, so the retry can pay. If the take-back is refused too, the receipt stays, the log says "kept without its
change" and the retry does not pay (V `server/src/services/corporation/lpWalletState.js:580-586` at an earlier commit).

## 6. Switches (V XEVE line = key line; V `PC/config.js:61-86`)

| Key | XEVE | Default | Code reads | Note |
|---|---|---|---|---|
| `luCommandWindowEnabled` | :731 | false | `LC/server.js:119` `!== false` | Public build hides LU Command; LU Corp unaffected. |
| `luCorpOpsEnabled` | :745 | false | `LC/server.js:122`, `PC/wiring.js:5250` `!== false` | Off: no new ops/orders; running ops still settle. |
| `luCorpUiMode` | :757 | tokeiito | `UI2/mode.js` | Parked (`V2_PARKED`). |
| `playerCorpMoneyFlowEnabled` | :4005 | true | config.js `!== false` | Persisted override row `/simulationSettings` wins. |
| `playerCorpDevCommandsEnabled` | :4021 | false | `=== true` | `/corpcreate`, `/corpmember fund` (test worlds). |
| `pilotBrainEnabled` | :4048 | true | `!== false` | |
| `playerCorpIdle/Combat/HaulOnGridEnabled` | :4079/:4093/:4107 | true | `!== false` | On-grid pictures of idle work. |
| `playerCorpFlightsEnabled` | :4121 | true | `=== true` (!) | Siblings use `!== false`. No live effect: see note below. |
| `playerCorpFlightPassBudgetMs` | :4135 | 40 | `Math.max(0, ...)` | |
| `playerCorpOpHullEscapeEnabled` | :4154 | true | `!== false` | |
| `playerCorpCombatMissionsEnabled` | :4167 | true | `!== false` | |
| `playerCorpRecruitmentRate` | :4062 | 1 | `recruitmentRateOf` `PC/config.js` | Applications per day, clamped 0.5-10; read live; daily caps unchanged. Since 1.0.2 also a slider in the Monitor's Sandbox options. |
| `playerCorpPlanningRefreshSeconds` | :4181 | 60 | `Math.max(10, ...)` | 0 cannot arrive, so the planner cannot be turned off (flaw). |
| `playerCorpMemberSchedulesEnabled` | :4193 | true | `!== false` | |
| `playerCorpScheduleMix*`, `playerCorpScheduleSpread` | :4207-:4244 | 20/65/15, clusters | `number()` | No sum check. |
| `playerCorpHoldLimitMinutes` | :4257 | 60 | `number()` | Range only checked by the schema. |

How settings arrive (V `server/src/config/index.js:7-10`, `server/src/config/manager.js:896`): the config object is the config
manager, which starts from ALL schema defaults, so at runtime every key is present. `!== false` vs `=== true` therefore only matters
for tests or callers that pass a bare object to `settingsFromConfig` (pinned by `server/tests/playerCorpFlightsDefaultOn.test.js`).
On an existing install the manager writes missing keys with their schema default on first start (I: boot-fill, manager.js:1058ff),
so a world that should keep Operations ON must have `luCorpOpsEnabled: true` written BEFORE that first start (I from the install tooling).

Skill plans (personal and corp) hold `skillPlanMaxEntries` entries (XEVE :4634, default 1000, 150-5000, read live in `server/src/services/skills/plans/skillPlanState.js:110`).

Not settings (constants): wallet cap factor 2, buyback 90 % default, `MAX_OPEN_OPS` 5, `ORE_HANGAR_DIVISION = 1` (`PC/playerCorpOps.js:162`), `CORP_WALLET_KEY = 1000`.

## 7. Invariants the code relies on (break one = bug)

1. One writer per table path: `playerCorpMemberStore` for `playerCorpMembers`; the ops service for `/ops/<corp>` (I from structure).
2. Every ISK move: key first, step saved before the side effect; retries reuse the key. Member wallet journal remembers keys only for the last 500 entries (V `PC/playerCorpWallet.js:9-11, :60`). PI tax keys are per colony pickup, kind and amount, not per trip; only trips saved without a pickup epoch keep trip keys (V `PC/pi/piPickups.js:736-738`).
3. A member is on at most one op/claim at a time (ledger hold + `attending` index; rebuilt at `prepare()`) (I from study B).
4. Custody of an issued hull == its retained hold rows (+ at most one proven extraction) whenever recovery runs. Site cleanup and the removal cascade keep it (rule 0.8).
5. Single process: many in-memory guards (`busy`, `running`, `paying` sets, reservations cache) assume one server process (I from study A).
6. Ops off gates only entry points on the server (V `PC/playerCorpOps.js:223-226` comment); orders, Recall and Close stay allowed. BUT the client hides the whole Operations tab, the only place with Recall/Cancel buttons (flaw B2-N1).

## 8. How to test

- Unit/fast lane: from `server/`, `npm test` (`tools/fast-lane.js`, env `tests/quiet.env`); world lane `npm run test:world` (needs reference data). Single file: `node --env-file=tests/quiet.env --test tests/<file>.test.js` (I: same env file the fast lane uses, `tools/fast-lane.js:49`).
- 335 test files match `playerCorp*|luCommand*|corp*|luCorpUi*` in `server/tests` (V `ls | grep -ci`). Largest groups: `playerCorpOp*` (34), `playerCorpMember*` (15), `playerCorpRally*` (12), `playerCorpPi*` (11), `playerCorpCombat*` (9), `corpFlights*` (7).
- Hide switches: `luHideCommandOps.test.js`; release of stuck ops: `playerCorpOpsRelease.test.js`; window bridge: `playerCorpLuCommandBridge.test.js`; LU Command service: `luCommandService.test.js`.
- Python window harnesses: `server/tests/helpers/playerCorp/` (`corp_window_preview.py`, `corp_window_render.py`, `corp_window_press.py`, `corp_hide_probe.py`, `corp_op_form_probe.py`, ...) render/press the window without the game client (I: names; see their headers).
- Rule: a test that injects a fake repo does not prove persistence (rule 0.1); prove a fix with a test that fails on the old code.

## 9. Seams

With stock EveJS:
- Corp wallet: every corp-side ISK move goes through `corpWalletState.adjustCorporationWalletDivisionBalanceAsync` with a command ID (I from study A, `PC/wiring.js` ~:3597).
- Station hangars and items: kit taking / sale runs use invbroker calls under a stand-in session (`PC/standin/`); `Stack All` can merge item rows, hence `claimedItemIDsOf` (V `PC/wiring.js:1942`).
- Industry: installs via the stock industry service; refusals of player installs are not logged by stock code (I from project notes).
- Mining engine and native NPC store: op hulls, hold rows, custody (section 4, rule 0.8).
- Login module delivery and Python client (section 1.5).
- `modApi.corporationTax` (1.0.2) exposes the stock tax function used for the corp LP share.
With the rest of LU: pilot directory/identity (members are LU pilots), corp work flights on the ambient-traffic engine, LU market (real-market buyback values, sale runs), economy (idle manufacturing buys from LU market stock), LU Monitor (settings rows).

## 10. Known flaws and workarounds (verified by reading code at an earlier commit; none reproduced by a test yet)

Ids match the verification report kept with the LU team. Severity: M money/data, S stuck, W display, P perf, X maintenance.
Before fixing one: write a test that FAILS on today's code, then fix.

### Money / data
| Id | Sev | Flaw (V file:line) | Workaround |
|---|---|---|---|
| A1.3 | M | Member mining window whose buyback cannot be paid (empty division) or has no office: ore already taken from the belt (`PC/playerCorpSimulation.js:2281`, `:2489`), window paid 0 (`oreLeftBehind` :2636). Comments still say "sold to the market". | Keep the buyback division funded. |
| A1.1 | M | Dismissed members are only marked `departed` (`PC/playerCorpMemberService.js:1019`); `store.removeMember` has no caller. Their virtual wallet balance is stranded; treasury/stats entries grow. | None. |
| A2-N1 | M | A wage refused for a definite reason (corp wallet empty) is dropped, not owed (`PC/jobs/wages.js:357`); the job settles anyway. | Keep the wages division funded. |
| A1.5 | M | If building purchases throws, kits and supplies are free for the whole run, one WARN (`PC/wiring.js:3610-3626`). | Check start log. |
| F6 / F8 | M/S | Receipt-less live-ore channel with an in-memory buffer (`PC/playerCorpOpSquads.js:607-622`, drop :931); settlement holds an op in `returning` (held payout, money flow off) and the wallet-cap check fails open (`PC/playerCorpOps.js:5772-5790`). | Money flow on; wait. |
| LP-1 (1.0.2) | M | LP receipts are never pruned (measured about 0.7 MB a day for 20 pilots): start time and memory grow over months. | - |
| LP-2 (1.0.2) | M | A window retried after a stop between the two LP credits can roll a lost ship: the member's LP is dropped while the corp keeps its share. Rare. | - |

### Stuck
| Id | Flaw | Workaround |
|---|---|---|
| A2.1 | FIXED at LU 261219.1 for the cap: dead-lettered wages stay on file but no longer count toward the 200 owed-wage cap (`PC/jobs/wages.js:451-452`, `backlogged` :544 counts live ones only, :539); test `server/tests/playerCorpWages.test.js` "A2.1". Left: dead records are never deleted (file growth only). | None needed. |
| F2 | A `returning` op has no lever: Close does nothing (`PC/playerCorpOps.js:3522-3524`), Recall only for rallying/running. A stuck one is named by the 2 h watchdog. | Wait / restart. |
| B2-N1 | `luCorpOpsEnabled=false` hides the Operations tab (`LC/client/corpWindow.py:65-69`), the only place with Recall/Cancel (:4062, :4065); mining ops never end by themselves. | `/corpmember op recall <op>`. |
| A3.15 | Structure fuel need counts only online modules (`PC/wiring.js:600`): an out-of-fuel structure gets no refuel target. | Refuel by hand. |
| A2.3 / A2-N3 / A2.17 | Courier stuck on a move refusal; haul in `unloading` with a lost destination cannot be cancelled; jobs of departed members never delivered. | - |
| A1.8 / A1.15 / A1.16 | Sim row create failure skips the member until restart; clock step back idles members; runtime has no `stop()`. | Restart. |

### Display, perf, maintenance (short)
- PI rates (1.0.2 limit): only colony rates are warmed. A new corp or free planet slots still work them out in one plan
  step (measured 0.3-3 s, once), which a player may feel as a short hitch. A Corp window opened before the warm-up ends
  can still block once (about 1.6 s). A failed warm-up logs `rates not warmed corp=`.
- No role check on read calls: any corp member can read member wallets and the job board (`PC/luCommandBridge.js:346-405`).
- Local shows travelling/returning op pilots at home (`PC/playerCorpOps.js:6448-6460`).
- Whole-table member reads on hot paths and a synchronous boot loop (`PC/wiring.js:1193`, `PC/playerCorpSimulation.js:2887-2916`); every op save rewrites the corp's whole ops row; PI charges flush the whole members table synchronously.
- Planner "off" (`planningRefreshSeconds === 0`) branches are dead code (config clamps to >= 10).
- One-time release code for two specific ops lives in production (`PC/playerCorpOps.js:129`, `:132`, `PC/playerCorpOpsRelease.js`).
- `luCommandWindowEnabled` sits in schema section `industrialHirelings` (`server/src/config/schema/xeve.js:731-734`), not next to `luCorpOpsEnabled`.
- `/corpmember tax` is documented dev-only but is not in the dev gate.

Checked and NOT flaws (do not "fix"): missing playerCorp tables do not log DB warnings (they are SQLite tables); duplicate wallet keys answer
success (`server/src/services/account/walletState.js:625-646`); a missing named office falls back to the closest/HQ office
(`PC/playerCorpHome.js:100-121`); market daemon calls time out; the Corp window disables CEO buttons while busy (`LC/client/corpWindow.py:2969`).

## 11. Other docs for this area (link, do not repeat)

- Player text: [guide/11 AI pilots and corporations](living-universe/guide/11-ai-pilots-and-corporations.md) (corp members part) and
  [guide/50 LU Monitor](living-universe/guide/50-lu-monitor.md) (LU Corp window in the game). State not re-checked in this pass.
- [CORPORATION-STARTER-EXAMPLES.md](CORPORATION-STARTER-EXAMPLES.md): example corp set-ups. Not re-checked.
- [CLIENT-UI-DELIVERY.md](CLIENT-UI-DELIVERY.md) and [LU-UI-MODDING.md](LU-UI-MODDING.md): how the Corp window reaches the client; layouts and theme.
- [LU-UPDATE-UPDATE.md](LU-UPDATE-UPDATE.md) "Settings that ship off in the 1.0 public build": the Operations flip on existing installs.
- History: `docs/changelog/lu-corp-*.md` (one write-up per change).
- Neighbours: [LU Command](LU-COMMAND-AGENT-GUIDE.md) (window delivery, RPC handlers), [LU Mining](LU-MINING-AGENT-GUIDE.md) (ore custody,
  managed fleets), [LU Missions](LU-MISSIONS-AGENT-GUIDE.md) (combat pay table reused by corp missions), [LU Pilots](LU-PILOTS-AGENT-GUIDE.md)
  (flights; pilot brain), [LU Industry](LU-INDUSTRY-AGENT-GUIDE.md) (NPC industry), [LU Market](LU-MARKET-AGENT-GUIDE.md) (market the sale runs use).
