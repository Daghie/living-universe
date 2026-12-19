# LU Corp - agent guide

Status: written 18 Dec 2026, checked against LU 261219.1. Audience: coding agents and developers who change LU Corp
(Living Universe player-run corporations with NPC members). Read this before touching any file listed in section 1. Player text lives elsewhere (section 11).

Tags: **V** = read in code at LU 261219.1, cited as `file:line`; **I** = inferred (reason given). Line numbers drift:
search by function name first, use the number only as a hint. Short names:
`PC/` = `server/src/_secondary/playerCorporations/`, `LC/` = `server/src/_secondary/luCommand/`,
`UI2/` = `server/src/_secondary/luCorpUi/`, `XEVE` = `server/src/config/schema/xeve.js`.

## 0. Rules before you edit

1. Persistence goes through `PC/adapters/tableRepo.js` only. A new repo method that is not passed through there works in unit
   tests that inject a repo and silently does nothing on a real server. Add a test that drives the real `createTableRepo`. (V tableRepo.js, 97 lines; I for the failure mode: it happened before.)
2. A new row group must be listed in `server/src/gameStore/sqliteStore.js` ROW_GROUPS (`playerCorpMembers` :169, `playerCorpHangarDrops` :171, `playerCorpPlanning` :174) or it is stored as one flat root row (V lines; I for the size/perf cost).
3. Every ISK move carries a stable key (command ID or wallet key) and the step is saved BEFORE the side effect. Keep both. Never add a wallet call without a key (V examples section 5; I as a rule for new code).
4. Member wallets are virtual rows in `playerCorpMembers /wallets/<characterID>`, not stock character wallets (V `PC/playerCorpWallet.js` header :9-58).
5. The corp runtime has no `stop()`. Timers are armed with `setInterval(...).unref()` and never cleared (V `PC/wiring.js` :2319, :3844, :3932, :5956 and `startSupplySweep` :682). Do not call `start()` twice in one process.
6. Settings are frozen at start (`settingsFromConfig`, `PC/config.js:48-72`); a Monitor change needs a restart. Exceptions: `luCorpOpsEnabled` is re-read on each call (V `PC/wiring.js:5249`), and the money-flow override row (section 6).
7. The ops service (`PC/playerCorpOps.js`, 7351 lines) is the only writer of op status changes; nothing runs per tick, everything is a deadline queue (V :3858 `processDue`, :3920 `advanceOp`).
8. Engine-side removal of an op hull (site despawn -> native entity cascade) deletes its hold rows. A later write-off path exists (`pruneMiningFleet` -> `writeOffLostFleetHolds`) but did not fire in a live case. Anything that can remove a corp hull must write custody off FIRST, like `destroyManagedMiningFleetsByOwner` does (flaw F1, section 10).
9. Python client files are delivered at login; a client change needs a re-login, never an EVE client restart by an agent (V: login module `LC/server.js:125-131`; the Corp page code is a separate chunk, `:152-186`, fetched on the first Corp open after login).
10. Check every flaw in section 10 that touches your area before you change it, and add a test that FAILS on the old code.

## 1. Module map (V file sizes by `wc -l` at LU 261219.1)

### 1.1 Start and composition
| File | Lines | Job |
|---|---|---|
| `PC/server.js` | 74 | `exec()` returns at once ("starting"); `wiring.start()` resolves later. |
| `PC/config.js` | 78 | `settingsFromConfig` :48-72: frozen settings from xeve config. |
| `PC/wiring.js` | 6342 | Composition root. `start()` :2971 -> `buildRuntime()` :3096. Builds planning (`buildPlanning` :1114), corp work (`buildCorpWork` :2094), purchases :3610, simulation :4048 (`simulation.start()` :5498), ops deps (`opsEnabled` :5249). `claimedItemIDsOf` :1942 = union of every module's item claims (Stack All must never merge them). |
| `PC/pace.js` | 88 | Shared cooperative yield (50 ms slice budget) for long loops. |
| `PC/runtimeAccess.js`, `PC/coreBridge.js` | | Engine module table for `probe()`; LU-native identity/core bridge (I: headers only). |

### 1.2 Members, money, simulation
| File | Lines | Job |
|---|---|---|
| `PC/playerCorpMemberStore.js` | 461 | ONLY writer of table `playerCorpMembers`; actor numbers never reused. |
| `PC/playerCorpMemberService.js` | 1224 | Roster: `addMember`, `removeMember` (marks `departed`, never deletes), `recordLoss`, `relocateCorp`. |
| `PC/playerCorpSimulation.js` | 3030 | Member work windows on a deadline queue: `kick` :993, `runPass` :1021, `settleDue` :1125, `settleBuyback` :2506, `postTax` :2611. |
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
| `PC/playerCorpOps.js` | 7351 | THE op service. `createOps` :210, `create` :1635, `callNow` :2506, `siteExpired` :3252, `recall` :3302, `startReturn` :3384, `closeOp` :3515, `processDue` :3858, `advanceOp` :3920, `advanceOpStep` :3941, `planProfitPayment` :5539, `settlePayment` :5713, `runPayment` :5792, `finishOp` :5920, `presenceOf` :6357, `creditLiveOre` :6811, `creditMiningDelivery` :6903, `releaseStuckOps` :7070. |
| `PC/playerCorpOpSquads.js` | 1134 | Mining op hulls on grid (only while somebody watches); in-memory maps. |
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
| `LC/luCommandService.js` | 2126 | RPC handlers (`Handle_*`). Command-only handlers :149 are refused when LU Command is off. Order token bucket `ORDER_BURST 8`, refill 4/s (:92-93). |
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
| PI flights / salvage folders / loot receipts / member watch | `PC/wiring.js` :2319 / :3844 / :3932 / :5956 | - / 60 s / 5 min / 60 s |
| Recruitment pulse | `PC/playerCorpRecruitment.js` | hourly (I from study A) |

Simulation window stages, each saved before its side effect: planned -> mined -> priced -> stocked -> paid -> taxed (V `PC/playerCorpSimulation.js:71`).

## 4. Main flows: op lifecycle (V `PC/playerCorpOps.js`)

Statuses :51 `draft, scheduled, rallying, running, returning, closed, cancelled`; open :52; called = `rallying|running|returning` :53.
`closed`/`cancelled` are labels only: a finished op is a DELETED row plus a saved report.

| Step | From -> to | Trigger |
|---|---|---|
| T1 | none -> draft | CEO `create` :1635 (`requireCEO` :1122). Refused when ops are off, more than `MAX_OPEN_OPS = 5` (:113), no site, bad rules. |
| T2 | draft <-> scheduled | CEO schedule (future time; null = back to draft). |
| T3 | scheduled -> rallying | deadline queue -> `processDue` :3858 -> `advanceOp` :3920 -> `callNow` :2506. Ops off / no share / nobody eligible -> back to draft. |
| T4 | draft/scheduled -> rallying | CEO Call -> `callNow`. Members are claimed before the row is saved (unclaimed on failure). |
| T5 | rallying -> running | `advanceOpStep` :3941 when nobody is travelling/docked. |
| T6 | running -> returning | `recall` :3302, `closeOp` :3515 on a called op, time limit, site gone (`siteExpired` :3252), losses, out of ammo; all via `startReturn` :3384. `startReturn` may defer (live fight, laser cycle, recovery) and keep status `running`, retried every 60 s. |
| T7 | pilots returning -> home | `advanceOpStep`: flight docked, or timed fallbacks (I from study B: 30 x 60 s waits, 60 min stuck return). |
| T8 | returning -> row deleted | `finishOp` :5920: emergency end -> career release -> (combat: pay first) -> foreign cans -> ORE DEPOSIT -> (mining v2: pay) -> report -> delete row -> receipts -> mail -> drop holds. |
| T9 | draft/scheduled -> deleted | `closeOp` (label `cancelled`). |
| T10 | returning + Close | `closeOp` does nothing (flaw F2). |
| T11 | one-time | `releaseStuckOps` :7070 for the two allow-listed ops (:127, :130). |

Where op state lives (keep them consistent): op row attendee; corp flight mover claim on the member sim row; member ledger hold
`op:<opID>:<char>`; simulation hold (`beginOp/endOp`); in-memory squad maps (lost on restart). (I from study B + design v3.1.)

## 5. Money and item moves (all corp-side moves go through the stock corp wallet with a `commandID`)

| Move | From -> to | Where | Key |
|---|---|---|---|
| Ore buyback | corp division -> member wallet | `payBuyback` `PC/playerCorpPrograms.js:351`; sim stage `stocked` | `<window>:buyback`, `<window>:net` |
| Buyback refund | -> corp | `refundBuyback` :366 | `<window>:buyback-refund` |
| Corp tax | member income -> corp `taxIncome` division | `postTax` `PC/playerCorpSimulation.js:2611` | `<window>:tax` |
| Kits/supplies + debt | member wallet -> corp division 1000 | `collectOnce` `PC/playerCorpPurchases.js:444` | pinned batch key |
| Join bonus / campaigns | corp -> applicant / sink | `PC/playerCorpRecruitment.js` | `<key>:bonus` |
| SRP | corp -> member | `payClaim` `PC/playerCorpPrograms.js:718` | claim key |
| Wage | corp `wages` division -> member | `pay` `PC/jobs/wages.js:412` | `job:<jobID>:wage` |
| Op payout | corp -> attendees | `planProfitPayment` :5539, `settlePayment` :5713, `runPayment` :5792 (`PC/playerCorpOps.js`) | `pco:<opID>:...` |
| Combat gross | -> master wallet | `settleGrossCredit` :5595 | `pco:<opID>:gross` |
| Blueprint fund | master -> fund division | `tick` `PC/jobs/blueprintFund.js:330` (<= once/hour) | fund keys |
| Reprocess tax | corp -> member, reverse back | `fund` :56 / `reverse` :115 `PC/jobs/reprocessTax.js` | `<key>:fund` |
| Sale runs / trader | market -> master wallet | `PC/market/saleRuns.js`, `PC/market/trader.js` | run keys |
| PI fees | pilot's own wallet | `PC/pi/piEveJs.js` | `pi-setup:` / `pi-change:` |
| Dev fund | creates ISK | `/corpmember fund`, refused unless dev commands are on | - |

Wallet cap gate: payments ask `payGate.check` first; it HOLDS only on `cap`/`left` and PAYS on `nocap`/`unread` (fail-open by design) (V `PC/playerCorpWalletCap.js:300`; flaw section 10).

## 6. Switches (V XEVE line = key line; V `PC/config.js:48-72`)

| Key | XEVE | Default | Code reads | Note |
|---|---|---|---|---|
| `luCommandWindowEnabled` | :789 | false | `LC/server.js:119` `!== false` | Public build hides LU Command; LU Corp unaffected. |
| `luCorpOpsEnabled` | :803 | false | `LC/server.js:122`, `PC/wiring.js:5249` `!== false` | Off: no new ops/orders; running ops still settle. |
| `luCorpUiMode` | :815 | tokeiito | `UI2/mode.js` | Parked (`V2_PARKED`). |
| `playerCorpMoneyFlowEnabled` | :4074 | true | config.js `!== false` | Persisted override row `/simulationSettings` wins. |
| `playerCorpDevCommandsEnabled` | :4090 | false | `=== true` | `/corpcreate`, `/corpmember fund` (test worlds). |
| `pilotBrainEnabled` | :4117 | true | `!== false` | |
| `playerCorpIdle/Combat/HaulOnGridEnabled` | :4131/:4145/:4159 | true | `!== false` | On-grid pictures of idle work. |
| `playerCorpFlightsEnabled` | :4173 | true | `=== true` (!) | Siblings use `!== false`. No live effect: see note below. |
| `playerCorpFlightPassBudgetMs` | :4187 | 40 | `Math.max(0, ...)` | |
| `playerCorpOpHullEscapeEnabled` | :4206 | true | `!== false` | |
| `playerCorpCombatMissionsEnabled` | :4219 | true | `!== false` | |
| `playerCorpPlanningRefreshSeconds` | :4233 | 60 | `Math.max(10, ...)` | 0 cannot arrive, so the planner cannot be turned off (flaw). |
| `playerCorpMemberSchedulesEnabled` | :4245 | true | `!== false` | |
| `playerCorpScheduleMix*`, `playerCorpScheduleSpread` | :4259-:4296 | 20/65/15, clusters | `number()` | No sum check. |
| `playerCorpHoldLimitMinutes` | :4309 | 60 | `number()` | Range only checked by the schema. |

How settings arrive (V `server/src/config/index.js:7-10`, `server/src/config/manager.js:885`): the config object is the config
manager, which starts from ALL schema defaults, so at runtime every key is present. `!== false` vs `=== true` therefore only matters
for tests or callers that pass a bare object to `settingsFromConfig` (pinned by `server/tests/playerCorpFlightsDefaultOn.test.js`).
On an existing install the manager writes missing keys with their schema default on first start (I: boot-fill, manager.js:1047ff),
so a world that should keep Operations ON must have `luCorpOpsEnabled: true` written BEFORE that first start (I from the install tooling).

Not settings (constants): wallet cap factor 2, buyback 90 % default, `MAX_OPEN_OPS` 5, `ORE_HANGAR_DIVISION = 1` (`PC/playerCorpOps.js:158`), `CORP_WALLET_KEY = 1000`.

## 7. Invariants the code relies on (break one = bug)

1. One writer per table path: `playerCorpMemberStore` for `playerCorpMembers`; the ops service for `/ops/<corp>` (I from structure).
2. Every ISK move: key first, step saved before the side effect; retries reuse the key. Member wallet journal remembers keys only for the last 500 entries (V `PC/playerCorpWallet.js:9-11, :60`).
3. A member is on at most one op/claim at a time (ledger hold + `attending` index; rebuilt at `prepare()`) (I from study B).
4. Custody of an issued hull == its retained hold rows (+ at most one proven extraction) whenever recovery runs. Nothing upstream enforces it (flaw F1).
5. Single process: many in-memory guards (`busy`, `running`, `paying` sets, reservations cache) assume one server process (I from study A).
6. Ops off gates only entry points on the server (V `PC/playerCorpOps.js:219-222` comment); orders, Recall and Close stay allowed. BUT the client hides the whole Operations tab, the only place with Recall/Cancel buttons (flaw B2-N1).

## 8. How to test

- Unit/fast lane: from `server/`, `npm test` (`tools/fast-lane.js`, env `tests/quiet.env`); world lane `npm run test:world` (needs reference data). Single file: `node --env-file=tests/quiet.env --test tests/<file>.test.js` (I: same env file the fast lane uses, `tools/fast-lane.js:49`).
- 331 test files match `playerCorp*|luCommand*|corp*|luCorpUi*` in `server/tests` (V `ls | grep -ci`). Largest groups: `playerCorpOp*` (26), `playerCorpMember*` (13), `playerCorpRally*` (12), `playerCorpPi*` (10), `playerCorpCombat*` (9), `corpFlights*` (7).
- Hide switches: `luHideCommandOps.test.js`; release of stuck ops: `playerCorpOpsRelease.test.js`; window bridge: `playerCorpLuCommandBridge.test.js`; LU Command service: `luCommandService.test.js`.
- Python window harnesses: `server/tests/helpers/playerCorp/` (`corp_window_preview.py`, `corp_window_render.py`, `corp_window_press.py`, `corp_hide_probe.py`, `corp_op_form_probe.py`, ...) render/press the window without the game client (I: names; see their headers).
- Rule: a test that injects a fake repo does not prove persistence (rule 0.1); prove a fix with a test that fails on the old code.

## 9. Seams

With stock EveJS:
- Corp wallet: every corp-side ISK move goes through `corpWalletState.adjustCorporationWalletDivisionBalanceAsync` with a command ID (I from study A, `PC/wiring.js` ~:3597).
- Station hangars and items: kit taking / sale runs use invbroker calls under a stand-in session (`PC/standin/`); `Stack All` can merge item rows, hence `claimedItemIDsOf` (V `PC/wiring.js:1942`).
- Industry: installs via the stock industry service; refusals of player installs are not logged by stock code (I from project notes).
- Mining engine and native NPC store: op hulls, hold rows, custody (section 4, flaw F1).
- Login module delivery and Python client (section 1.5).
With the rest of LU: pilot directory/identity (members are LU pilots), corp work flights on the ambient-traffic engine, LU market (real-market buyback values, sale runs), economy (idle manufacturing buys from LU market stock), LU Monitor (settings rows).

## 10. Known flaws and workarounds (verified by reading code at LU 261219.1; none reproduced by a test yet)

Ids match the verification report kept with the LU team. Severity: M money/data, S stuck, W display, P perf, X maintenance.
Before fixing one: write a test that FAILS on today's code, then fix.

### Money / data
| Id | Sev | Flaw (V file:line) | Workaround |
|---|---|---|---|
| F1 | M | Ore-site despawn removes corp op hulls: hulls inherit the site tag (`buildChildEntityScopeMetadata`, `server/src/services/mining/miningNpcOperations.js:8129`), `removeSceneSiteContent` (`server/src/services/dungeon/dungeonUniverseSiteService.js:12213`) removes them and the cascade deletes their hold rows (`server/src/space/npc/nativeNpcStore.js:1016-1027`). The respawned fleet reuses the issued hull ids, custody no longer matches, the op freezes (`CORP_MINING_HOLD_MISMATCH`). Fix direction: skip corp op hulls in the site-content filter. | None in code; one-off repair only. |
| F5 | M | Op close with a refused (non-ambiguous) ore deposit, e.g. no corp office: op closes, ore lost, mining pilots paid 0 (`PC/playerCorpOps.js:6005-6008`, `:5522-5526`). | Keep a corp office at home while ops return. |
| A1.3 | M | Member mining window whose buyback cannot be paid (empty division) or has no office: ore already taken from the belt (`PC/playerCorpSimulation.js:2221`, `:2429`), window paid 0 (`oreLeftBehind` :2576). Comments still say "sold to the market". | Keep the buyback division funded. |
| A1.1 | M | Dismissed members are only marked `departed` (`PC/playerCorpMemberService.js:1019`); `store.removeMember` has no caller. Their virtual wallet balance is stranded; treasury/stats entries grow. | None. |
| A1-N1 | M | Dismissal ignores a pending simulation window; `settleDue` drops departed members first (`PC/playerCorpSimulation.js:1127`), so a paid-not-stocked buyback is neither stocked nor refunded. | Avoid dismissing members mid-window. |
| A2-N1 | M | A wage refused for a definite reason (corp wallet empty) is dropped, not owed (`PC/jobs/wages.js:357`); the job settles anyway. | Keep the wages division funded. |
| A3.10 / A3.11 / A3-N1 | M/S | Kit taker: refused hand-back only warned (`PC/ships/kitTaker.js:1190-1194`); hull from a failed take not on the member row, so not returned on dismissal (:1288); `returnShip` retry re-snapshots `before` (:1168) and strands stripped modules. | None. |
| A3.1 / A3.3 / A3-N2 | M | Sale runs: refused corp debit retried forever (`PC/market/saleRuns.js:998-1001`); restart mid-sale counts unrelated wallet gain up to the ceiling (:811-819); permanent refusal retries under new keys each pass (:1025-1042), pushing old keys out of the 500-entry member journal. | None. |
| A3.5 / A3-N3 | M | PI: pilot charged, owning corp's customs credit lost when a trip aborts (`PC/pi/piPickups.js:695`, `:710-731`). | Rare. |
| A1.5 | M | If building purchases throws, kits and supplies are free for the whole run, one WARN (`PC/wiring.js:3610-3626`). | Check start log. |
| F6 / F8 | M/S | Receipt-less live-ore channel with an in-memory buffer (`PC/playerCorpOpSquads.js:597-612`, drop :912); settlement holds an op in `returning` (held payout, money flow off) and the wallet-cap check fails open (`PC/playerCorpOps.js:5694-5712`). | Money flow on; wait. |

### Stuck
| Id | Flaw | Workaround |
|---|---|---|
| A2.1 | FIXED at LU 261219.1 for the cap: dead-lettered wages stay on file but no longer count toward the 200 owed-wage cap (`PC/jobs/wages.js:451-452`, `backlogged` :544 counts live ones only, :539); test `server/tests/playerCorpWages.test.js` "A2.1". Left: dead records are never deleted (file growth only). | None needed. |
| F2 | A `returning` op has no lever: Close does nothing (`PC/playerCorpOps.js:3516-3518`), Recall only for rallying/running. | Wait / restart. |
| F3 | A paid laser slot from a previous boot blocks a returning op; the general closer is only called by the one-time release (`PC/playerCorpOps.js:7028`). | None general. |
| F7 | 2048 delivery receipts per op is a hard refusal (`PC/playerCorpOps.js:6935`); custody recovery then fails every 60 s. | Keep mining ops short. |
| B2-N1 | `luCorpOpsEnabled=false` hides the Operations tab (`LC/client/corpWindow.py:65-69`), the only place with Recall/Cancel (:4062, :4065); mining ops never end by themselves. | `/corpmember op recall <op>`. |
| A3.15 | Structure fuel need counts only online modules (`PC/wiring.js:600`): an out-of-fuel structure gets no refuel target. | Refuel by hand. |
| A2.3 / A2-N3 / A2.17 | Courier stuck on a move refusal; haul in `unloading` with a lost destination cannot be cancelled; jobs of departed members never delivered. | - |
| A1.8 / A1.15 / A1.16 | Sim row create failure skips the member until restart; clock step back idles members; runtime has no `stop()`. | Restart. |

### Display, perf, maintenance (short)
- No role check on read calls: any corp member can read member wallets and the job board (`PC/luCommandBridge.js:346-405`).
- Local shows travelling/returning op pilots at home (`PC/playerCorpOps.js:6357-6369`).
- Whole-table member reads on hot paths and a synchronous boot loop (`PC/wiring.js:1193`, `PC/playerCorpSimulation.js:2827-2851`); every op save rewrites the corp's whole ops row; PI charges flush the whole members table synchronously.
- Planner "off" (`planningRefreshSeconds === 0`) branches are dead code (config clamps to >= 10).
- One-time release code for two specific ops lives in production (`PC/playerCorpOps.js:127`, `:130`, `PC/playerCorpOpsRelease.js`).
- `luCommandWindowEnabled` sits in schema section `industrialHirelings` (`server/src/config/schema/xeve.js:789-792`), not next to `luCorpOpsEnabled`.
- `/corpmember tax` is documented dev-only but is not in the dev gate.

Checked and NOT flaws (do not "fix"): missing playerCorp tables do not log DB warnings (they are SQLite tables); duplicate wallet keys answer
success (`server/src/services/account/walletState.js:629-650`); a missing named office falls back to the closest/HQ office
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
