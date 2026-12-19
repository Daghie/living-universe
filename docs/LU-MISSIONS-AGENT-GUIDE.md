# LU Missions - agent guide

Status: written 19 Dec 2026, checked against LU 261219.1. Audience: coding agents and developers who change LU missions
(agent missions that Living Universe generates: combat, global combat arcs, mining, supply, courier, the sample agents, mission
loot and the client add-on). Read this before touching any file listed in section 1.

Tags: **V** = read in code at LU 261219.1, cited as `file:line`; **I** = inferred (reason given). Line numbers drift:
search by function name first, use the number only as a hint. Short names:
`M/` = `server/src/_secondary/luMissions/`, `MC/` = `server/src/_secondary/luMissionsClient/`,
`AMR` = `server/src/services/agent/agentMissionRuntime.js` (stock), `MAU` = `server/src/services/agent/missionAuthority.js` (stock),
`XEVE` = `server/src/config/schema/xeve.js`, `LER` = `server/src/space/npc/ambientTraffic/livingEconomyRuntime.js`.

Name trap: `_secondary/miningMissions/` is the ECONOMY mining layer (factory ore demand -> NPC miner flight), not player missions.
It is documented in the mining guide (`docs/LU-MINING-AGENT-GUIDE.md`, section 4.4). `M/miningMissions.js` is the PLAYER mining
mission generator and belongs here.

## 0. Rules before you edit

1. The stock mission runtime does all the mission work (offer record, accept, objective, hand-in, reward saga, standings).
   LU only answers two hooks: an offer provider and an event listener (`AMR:7240` `setExternalMissionHooks`, V). Do not add
   LU state to the stock mission record; keep LU rows in LU modules (V `M/framework.js:5-15` header).
2. One content ID = one fixed mission for ever. A changed mission gets a NEW ID; never reuse or move an ID. The stock runtime
   saves only content ID + template ID on the pilot record and re-reads the registered shell by ID (V `M/contentIds.js:6-11`).
   The builders refuse a changed or vanished ID without `--accept-changes` (V `tools/lu-mission-builder/buildCombat.js:533-544`).
3. Content is registered at boot by the always-on `luMissionsContent` service, whatever the switches say. The stock startup
   reconcile purges a held mission whose content ID and template both fail to resolve (V `_secondary/luMissionsContent/server.js:3-10`,
   `enabled: true` :33). Never move registration behind a switch.
4. A kind that fails to build must register placeholder shells for its whole ID plan, so held missions survive
   (V `M/content.js:93-139`). Keep `fallbackShells` complete when you add IDs.
5. The LU ID range 910,000,000-910,999,999 is written in three places that must stay equal: `MAU:47-48`, `M/contentIds.js:18-19`,
   `MC/client/missions.py:16-17` (V). No test compares the three (V: negative `git grep` over `server/tests` on 19 Dec; the range tests check IDs against a literal range only).
6. The generated catalogs under `M/generated/` are build output (`tools/lu-mission-builder/build*.js`); never hand-edit them
   (V `M/combatCatalog.js:3-4`). Rebuild and run `--check` (section 8).
7. Supply missions move faction ISK. Every move goes through `M/economyPort.js`, keyed by `<characterID>:<agentID>:<missionSequence>`
   (V `M/shortageDelivery.js:54`) and replay-safe through a done map (V `M/economyPort.js:60-68,76`). Keep both.
8. A generator must never throw into stock: the framework catches per generator (V `M/framework.js:68-72,84-87`), and stock
   catches the provider and listener again (V `AMR:7247-7252,7262-7266`). Keep `claims()` cheap: it runs on every offer.
9. Corp combat missions import LU mission code: `sharedAgentIndex`, `content`, `combatCatalog` (V
   `_secondary/playerCorporations/wiring.js:154-156`) and `lpSecurityFactor` (V `playerCorporations/playerCorpSimulation.js:75`).
   A change to the combat pay table, the agent index or the LP rule also changes corp mission pay. Check the corp guide.
10. Check section 10 before you change an area, and add a test that FAILS on the old code.

## 1. Module map (V file sizes by `wc -l` at LU 261219.1)

### 1.1 Start, framework, content
| File | Lines | Job |
|---|---|---|
| `_secondary/luMissionsContent/server.js` | 36 | Always on. `exec()` -> `content.registerContent` once at boot (V :18-29). |
| `M/content.js` | 159 | Content kinds (V `kinds()` :35-45: core, supplyCategories, stationCourier, courierJob, mining, combat, combatGlobal); ONE `registerExternalMissions(shells, {}, "luMissions")` call (V :142); per-process catalog parse cache `catalogFor` (V :60-71). |
| `M/contentIds.js` | 247 | ID and template-ID plan (section 2.1). |
| `M/templateRegistry.js` | 95 | Answers `lu-missions:gen:` site templates; refuses a template whose id differs or whose `siteFamily` is not `"mission"` (V :67-72); builds a `structuredClone` per call (V :74). |
| `M/server.js` | 197 | Service `luMissions`. `exec()` returns null when `luMissionsFrameworkEnabled !== true` (V :33-35,137-140); builds generators (V :71-135), installs hooks (V :159), attaches courier encounters and objective notices (V :162-166), 5-min sweep timer, unref'd (V :28,167-170). `stop()` clears all (V :177-187). |
| `M/framework.js` | 139 | `offerProvider` (first claiming generator with an object wins; `"unavailable"` ends the search; V :52-75), `listener` (every event to every generator, V :77-89), `sweep` (V :91-102), `install/uninstall` (V :104-119). |
| `M/index.js`, `M/sharedIndex.js`, `M/agentIndex.js` | 17 / 28 / 100 | Shared framework holder; one Map of station agents built once and never rebuilt (V `agentIndex.js:4-6`). |
| `M/picker.js` | 141 | FNV-1a hash (V :18-26), daily menus, repeat-avoiding pick, share roll, in-memory offer memory (max 10,000 pairs, V :111). |
| `M/heldSet.js` | 22 | In-memory "pilot:agent" set for Monitor counters; restart forgets (V :3-6). |

### 1.2 Generators (in offer order, V `M/server.js:71-135`)
| File | Lines | Kind / who it claims |
|---|---|---|
| `M/shortageDelivery.js` (+ `shortageBoard.js` 112, `supplyCategories.js` 99) | 337 | Supply missions at Distribution agents; faction pays (section 5). Only if its switch AND the living economy gate are on at boot (V `M/server.js:73-92`). |
| `M/courierJobs.js` (+ `courierRoutes.js` 108, `courierEncounters.js` 362, `courierCamps.js` 50) | 313 | Hot Cargo, Rush Order, The Tail, Long Haul, Blockade Run (V header :1-14). Built when the share is > 0 at boot (V `M/server.js:95`). |
| `M/freightCourier.js` | 91 | Stock courier along a real LU freight route; no faction money (V header :1-5). Needs the living economy gate (V `M/server.js:108-124`). |
| `M/stationCourier.js` | 179 | Ten themed couriers, fallback for Distribution agents (V header :1-11). |
| `M/miningMissions.js` (+ `miningCatalog.js` 213, `miningRats.js` 98) | 114 | Mining agents L1-4, high/low-sec (mining guide 1.3 has the boundary). |
| `M/combatGlobalMissions.js` (+ `combatGlobalCatalog.js` 192, `combatGlobalPlan.js` 98, `chains.js` 210, `globalMissionPay.js` 48) | 250 | Global enemy groups (Mordu, mercs, deserters, EoM, clones, incursion, Trig, Sleepers, Drifters), chain heads only (V header :12-23). |
| `M/combatMissions.js` (+ `combatCatalog.js` 535) | 196 | Pirate and rogue drone combat at ordinary Security agents. |
| `M/chainProgress.js` | 88 | Never offers (`claims: () => false`, V :81); writes chain progress (section 2.3). |
| `M/generatorsB.js`, `M/generatorsCombat.js` | 86 / 87 | Settings mapping and construction for station courier + mining, and global + block-1 combat. |

### 1.3 Site behaviour, money, tools
| File | Lines | Job |
|---|---|---|
| `M/passiveWake.js` | 236 | LU combat NPCs spawn `luPassive`; a group wakes at range or when hit; bounties kept (V header :1-12). |
| `M/combatReseed.js` | 72 | One-time boot purge + rebuild of pre-snapshot LU combat sites (V header :1-9). |
| `M/combatObjectiveNotices.js` | 93 | On-screen objective line when a pilot lands within 300 km of an accepted mission site (V :15, :40, :88). |
| `M/economyPort.js` | 247 | Faction money for supply missions (built by `LER:6047-6068`). |
| `M/stockCredit.js` | 42 | Credits delivered goods to an employer corporation of the faction (V :14-39). |
| `M/testCommand.js`, `M/testLever.js` | 130 / 29 | `/lumission ...` staff command and the test shortage lever; refused in a player install (V `testCommand.js:3-14`). |
| `M/globalLoot.js` + `_secondary/luMissionsGlobalLoot/server.js` | 99 / 33 | Guaranteed loot, NPC profiles and safe behaviour copies for global missions; service `enabled: true` (V server.js :30). |
| `_secondary/missionLoot/` (`index.js` 56, `server.js` 18, `generated.json`) | | 110 special mission rat profiles -> LU loot tables (V `generated.json` `profiles` length 110). |
| `server/src/space/npc/missionLootFallback.js` | 71 | LU file in a stock folder: which mission rat rolls which table (section 4.6). |
| `MC/server.js`, `MC/service.js`, `MC/client/missions.py` | 36 / 85 / 305 | Login-delivered client add-on (section 4.5). |
| `_secondary/luMissionSample/` (`server.js` 63, `luMissionSampleRegistry.js` 115, `data.json`) | | Three L1 Caldari Navy agents 3990001-3990003 at station 60003925, missions 910000001-3, templates `lu-missions:sample-combat-1` / `sample-mining-1` (V `data.json`). |
| `tools/lu-mission-builder/` | 18 files | Builders: `buildCombat.js`, `buildCombatGlobal.js`, `buildCombatGlobalLoot.js`, `buildMining.js`, `pay.js`, rosters, text, envelope (V `git ls-files`). No README. |
| `tools/lu-mission-loot/` | 4 files | Builds `missionLoot/generated.json` (V `build.js:9-10`). |

## 2. Data model and persistence

### 2.1 ID plan (V `M/contentIds.js`)
| Block | IDs | Source |
|---|---|---|
| Sample | 910000001-910000003 | V :13 |
| Core shells (supply 910100001, freight courier 910100002) | | V `M/shells.js:10` |
| Supply categories / station courier / courier jobs | 910110000+1..99 / 910120000+1..99 / 910130000+1..999 | V :27-30 |
| Combat block 1 | 910200000 + design*100 + faction*10 + level; faction order guristas, angels, blood, sanshas, serpentis, rogue_drones (fixed) | V :22, :31-32 |
| Mining | 910300000 + template*10 + level | V :33 |
| Global block 2 / block 3 | 910400000 / 910500000 + design*100 + group*10 + level; group order fixed | V :41-52 |
Template IDs: `lu-missions:gen:combat:<design>:<faction>:<level>`, `...combatg:...`, `...mining:<template>:<level>` (V :56 prefix).
Stock routes every `lu-missions:` template to the sample registry, which hands `gen:` on to `M/templateRegistry.js`
(V `services/dungeon/dungeonAuthority.js:543-544`, `luMissionSample/luMissionSampleRegistry.js:92-93`).

### 2.2 Catalogs (V python read of `M/generated/*.json`)
| File | Content |
|---|---|
| `combat.json` | 1,650 missions = 22 site bases x 3 jobs (66 designs) x the factions each base runs for x levels 1-5; `pay` per level. |
| `combat-global.json` | 1,392 missions, 464 three-part chains, 21 bases, 13 groups; `reward.mode` `level-pay-times-difficulty`, band 0.7-1.3. |
| `mining.json` / `mining-sites.json` | 74 rows over 40 stock pockets / the pocket templates (read at the first site build, V `M/miningCatalog.js:3-4`). |
| `combat-global-loot.json` | Rows for `M/globalLoot.js` (V :20). |

### 2.3 What is saved, and where
| Data | Where | Notes |
|---|---|---|
| Offer and accepted records | Stock table `missionRuntimeState` | The LU offer is built by `buildMissionRecord(..., externalMission)` in the stock offer path (V `AMR:7474`). LU couriers carry `luCourierDropoffStationID` into the drop-off (V `AMR:6002-6008`). |
| Chain progress | Same table, root `luMissionChainProgressByAgentID` -> typed tables `mission_lu_chain_progress` + `mission_lu_chain_entries` | V `gameStore/shared-schema/missionRuntimeSchema.js:72-74,93,113`; migration `gameStore/shared-schema/upgrades.js:353`. Writer `M/chainProgress.js:48-72` then `flushTableSync("missionRuntimeState")`. Any extra key in a progress row aborts the typed save (V `M/chains.js:14`). Nothing reads it back (flaw MW-3). |
| Supply money rows | On the faction/corporation procurement account in living-economy state: `luMissions`, `luMissionsDone`, `luMissionStockOwed`, plus `cashISK`/`escrowISK` | V `M/economyPort.js:75-82,61,119`; saved through `commitFactionSource` (V `LER:6057-6059`). |
| In memory only | Offer memory, held sets, Monitor counters, shortage board and streaks, pending intents, global menu cache, objective-line cache | V `picker.js:111`, `heldSet.js:3-6`, `shortageBoard.js` header, `shortageDelivery.js:29,50`, `combatGlobalMissions.js:44`. A restart forgets them. |

## 3. What runs when (no per-tick loop)
| When | What | Source |
|---|---|---|
| Boot | `luMissionsContent` registers every shell and template source; then `luMissions` (if on) builds generators, warms the agent index, installs hooks. Loader order is not fixed; both read catalogs through `catalogFor` | V `content.js:60-71`, `M/server.js:137-174` |
| Boot | `luMissionsGlobalLoot` and `missionLoot` register NPC row sources | V `luMissionsGlobalLoot/server.js:15-26`, `missionLoot/server.js` |
| Each stock offer | Stock asks `resolveExternalOffer`; generators run `claims`/`offer`. No world scan | V `AMR:7245-7253,7474` |
| Each lifecycle event | `notifyMissionChange` calls the listener FIRST (online or not), then sends `OnAgentMissionChange` to the pilot's sessions | V `AMR:7255-7280` |
| Every 5 min | Framework sweep; only `shortageDelivery.sweep` does work (board, reconcile, hold-time withdraw, owed-stock retry, escrow check) | V `M/server.js:28,167`, `shortageDelivery.js:294-323` |
| Landing on grid | Objective notice (event `playerLandedOnGrid`) | V `combatObjectiveNotices.js:8,40` |
| In a site | Passive wake pass (1 s) | V `passiveWake.js:6` (header) |
Day for menus = `livingSimClock.simNow()` (V `generatorsCombat.js:56,77`); framework event time = `Date.now()` (V `framework.js:25,79`).

## 4. Main flows

### 4.1 Offer
1. Stock offer path calls the provider (V `AMR:7474`). `"unavailable"` -> no offer; an object -> stored as the offer; null or a
   throw -> stock picks its own mission (V `AMR:7247-7252`, `framework.js:52-75`).
2. Generator order: supply -> courier jobs -> freight courier -> station courier -> mining -> global combat -> combat -> chain
   recorder (V `M/server.js:71-135`, `generatorsB.js:34-74`, `generatorsCombat.js:44-84`).
3. Combat: share roll -> drone roll (`hash32("drone", ...) % 100 < droneShare`) -> daily menu of `menuSize` -> pick avoiding the
   last 8 missions and the last 4 site layouts -> clone shell -> author rewards (V `combatMissions.js:127-158`, :39-45).
   An agent whose menu is empty is not claimed, so stock offers (V header :22).
4. Global: only chain heads (part 1) are offered; parts 2-3 are offered by stock settlement from the registered shell through the
   continuation seam `MAU:951-962` -> `chains.continuationForMission` (V `M/chains.js:103-110`). So part 2-3 pay must be baked
   into the shell: the generator builds every shell with `shellWithRewards` (V `combatGlobalMissions.js:87-89`, header :20-23).

### 4.2 Events
- Event names (V `AMR:166-175`): accepted, completed (after the reward saga), declined, quit, offered, modified, `offer_declined`
  (sent by the storyline offer path, V `AMR:7314-7320`; supply missions release on it, V `M/shortageDelivery.js:31`),
  `offer_expired`, `offer_removed`, and `reset` (defined, never sent: V `git grep` finds only :174 and the export).
  There is no "failed" event for agent missions.
- An ACCEPTED mission that runs out of time is quit by the runtime and announced as `offer_expired`, not `quit`, unless a quit
  receipt already exists (V `AMR:5267-5277`).

### 4.3 Supply mission (money in section 5)
Board key must be short 3 sweeps in a row (V `shortageDelivery.js:28`, :280-282) -> offer with level caps and a 10 % cash share
limit (V :19-27) -> on `offered` the row is reserved from the stock record's real rewards (V :122-156) -> `accepted` stamps
`acceptedAtMs` (or reserves late if the row is missing, V :197-242) -> `completed` settles (V :205-208) -> decline/quit/expire/
remove releases (V :31, :210) -> the sweep reconciles rows whose record is gone (V :245-264).

### 4.4 Couriers
Station and freight couriers are stock courier missions (cargo created in the hangar at accept, stock pay); the freight courier
names the drop-off through `luCourierDropoffStationID` (V `freightCourier.js:1-8`, `AMR:6002-6008`). Courier jobs: Hot Cargo and
The Tail spawn escapable rats; the Blockade Run camp is meant to be dangerous; state in memory (V `courierEncounters.js:1-14`).

### 4.5 Client add-on
The client has no static rows for LU IDs. `MC/` sends `missions.py` at login while `luMissionsFrameworkEnabled` OR
`luMissionSampleEnabled` is on (V `MC/server.js:16-17`). The bootstrap calls `luMissionsClient.ClientReady` (request <= 1024
bytes, keys `token,version,stage`, V `MC/service.js:16-17,49`). Four independent patches (mission data stand-in, Mission
properties, job board title/description, active-mission tracker); a failing one prints `PATCH_FAILED` and the rest still apply;
`dispose()` restores everything (V `missions.py:151-157,161-282,291`). Title = journal row text, else the server briefing, else
"Living Universe mission" (V `missions.py:18,220-240`). Delivery mechanism: `docs/CLIENT-UI-DELIVERY.md`.

### 4.6 Loot
- Rule 1: stock mission rats whose table is one of six `*_pending_loot` placeholders roll the belt table by hull group
  (battleship = large, cruiser incl. battlecruiser = medium, destroyer/frigate = small) (V `missionLootFallback.js:16-37,54-65`).
- Rule 2: the 110 "special entity" profiles map to LU tables; profiles ruled empty (CONCORD/DED, navy hulls, capsule) keep the
  empty table (V :45-53). Hook: `space/npc/npcLoot.js:998-1001`.
- Global missions: guaranteed tables, mission-only profiles `lu_global_<group>_<stock>` (V `globalLoot.js:5-23`).

## 5. Money and item moves
| Mission | Who pays | Source |
|---|---|---|
| Combat block 1 | Stock reward saga mints the authored amounts: ISK/bonus = `catalog.pay[level]` x `luMissionsCombatRewardPercent`; fixed LP = base LP x `max(0.1, 1.6288 - security rounded to 0.1)` x Division Connections x percent | V `combatMissions.js:53-58,111-125` |
| Global combat | Stock mints ISK = level pay x the site's difficulty ratio (0.7-1.3); LP = catalog base LP through a stock hunk, same security/Connections rule | V `combatGlobalCatalog.js:175-189`, `AMR:997-1015,1415`, `globalMissionPay.js:42-46` |
| Mining, station/freight courier | Stock tables; mining authors only when its percent is not 100 (divides out the server multiplier first) | V `miningMissions.js:44-58`, `shells.js:56` courier shell `missionRewards: null` (V) |
| Courier jobs | Stock courier pay x job percent, or per jump (Long Haul 20k-200k, Blockade Run 67k/178k/444k at L3-5) | V `courierJobs.js:35-91,231-243` |
| Supply | Stock pays the pilot; the faction pays the same gross from escrow | V `economyPort.js:9-14` |
Pay table (V `combat.json` `pay`, `tools/lu-mission-builder/pay.js:26-32`): L1 46,000 ISK / bonus 43,750 / 71 base LP (stock median);
L2 130,000 / 120,000 / 200; L3 380,000 / 350,000 / 550; L4 1,000,000 / 900,000 / 1,500; L5 2,600,000 / 2,400,000 / 4,000.
L2-L5 are an approved LU table, not the stock median (the median is kept as `pay[level].stock`).

Supply money order (V `M/economyPort.js`):
- `reserve` :72-85: replay -> no-op; refuse when spendable cash < reward + bonus; cash -> escrow; row saved; `commit()`.
- `settle` :96-124: paid = min(reserved, paid by stock); `notePayment`; escrow -= reserved; unpaid bonus back to cash; row deleted;
  done mark; THEN credit goods to faction station stock with token `lu-mission:<key>`; a pending fence parks the credit in
  `luMissionStockOwed` (retried by the sweep, max 20 tries, :128-149); one `commit()` at the end.
- `release` :151-161: escrow back to cash, done mark, `commit()`.
- The stock credit replays as a no-op under the same token: the faction ledger keeps one operation per token and its fingerprint
  ignores the time (V `space/npc/ambientTraffic/livingFactionResources.js:235-239`, `_secondary/factionOperationFingerprint.js:5-9`).
- The faction's bonus decision is LU's own (accept time + bonus minutes vs the history close time, V `shortageDelivery.js:158-162`),
  not the stock saga's (flaw MW-6).

## 6. Switches (V `XEVE` line = key line; all section `luMissions` except where named)
Pattern: an `...Enabled` switch decides at BOOT whether the generator is built (turning it on later needs a restart); once built,
the generator also reads `enabled` per offer, so turning it off works at once (true today; the mining-missions and shortage-delivery switches will be removed after 1.0 and are always on) (V `M/server.js:73,95,108`, `generatorsB.js:37,50`,
`generatorsCombat.js:48,64`; `combatMissions.js:86`, `stationCourier.js:119`, `miningMissions.js:40`). Shares and percents are
read per call through `settings()`. A Monitor config save re-fills the shared config object in place (V `config/manager.js:1118-1121,1135-1138`).
| Key | XEVE | Default | Live / restart |
|---|---|---|---|
| `luMissionsFrameworkEnabled` (env `EVEJS_LU_MISSIONS`) | :4333 | true | restart (V `M/server.js:33-35`) |
| `luMissionsShortageDeliveryEnabled` | :4348 | true (after 1.0 always on; the switch will be removed) | today: boot builds; off is live, and also stops the sweep (flaw MW-2). Do not switch it off |
| `...ShortageRewardPremiumPercent` / `...ShortageBonusPercent` | :4363 / :4378 | 15 / 10 | live (V `M/server.js:60-69`) |
| `...ShortageOfferHoldMinutes` / `...MaxOpenPerFaction` / `...MaxOpenPerCharacter` | :4394 / :4410 / :4426 | 120 / 20 / 2 | live |
| `luMissionsCombatEnabled` / `luMissionsCombatSharePercent` | :4441 / :4458 | true / 100 | boot / live |
| `luMissionsCombatGlobalEnabled` / `...GlobalSharePercent` | :4474 / :4487 | true / 25 | boot / live |
| `luMissionsCombatMenuSize` | :4503 | 16 (3-39; invalid -> 16) | live (V `combatMissions.js:47-51`) |
| `luMissionsCombatRewardPercent` | :4521 | 100 | live; block-1 combat only (flaw MW-5) |
| `luMissionsCombatLowSecMinLevel` / `...HighSecMaxLevel` | :4538 / :4553 | 1 / 4 | live; shared by global |
| `luMissionsFreightCourierEnabled` | :4569 | true | boot (V `M/server.js:108`) |
| `luMissionsMiningEnabled` / `...SharePercent` / `...RewardPercent` | :4584 / :4599 / :4615 | true / 100 / 100 | ON: restart (V `M/generatorsB.js:50`), OFF: live (V `M/miningMissions.js:40`) / live / live |
| `luMissionsStationCourierEnabled` / `luMissionsCourierSharePercent` | :4631 / :4647 | true / 100 | boot / live |
| `luMissionsCourierJobsSharePercent` | :4664 | 50 | built if > 0 at boot, then live (V `M/server.js:95-99`) |
| `luMissionSampleEnabled` (section `luMissionSample`, env `EVEJS_LU_MISSION_SAMPLE`) | :4701 | true | restart (V `luMissionSample/server.js:18-19,33`) |
| env `EVEJS_LU_MISSION_CHAINS` (no schema) | | on; `0` = no continuation, recorder no-op | read per call (V `chains.js:24-36`) |
| env `EVEJS_TEST_LU_MISSION_SHORTAGE` (no schema) | | unset | test lever, source checkout only (V `M/server.js:37-58`) |
Gate: supply and freight also need `subsystemGates.isEnabled("livingEconomy")`, else one INFO line and no generator (V `M/server.js:75-78,109-112`).
Global loot, mission loot and content registration have no switch (V section 1.3).

## 7. Invariants the code relies on (break one = bug)
1. One content ID = one fixed mission; one template per ID (V `contentIds.js:6-11`).
2. Registration is switch-independent and covers held IDs even when a catalog is missing or broken (V `content.js:93-139`).
3. A generated template carries its own ID and `siteFamily "mission"` (V `templateRegistry.js:67`).
4. Authored bonus >= 1 ISK (V `shells.js:73-76` `authoredBonus`); a 0 or missing authored bonus makes stock pay its table bonus (I: stated in the technical reference, stock path not re-read).
5. Faction escrow >= the LU reservations on that account; checked each sweep, one WARN on mismatch (V `economyPort.js:223-233`, `shortageDelivery.js:316-320`).
6. Supply settle/release is replay-safe by key + a 24 h done map (max 200 per account) (V `economyPort.js:19-20,56-68`).
7. Global chain parts 2-3 come from the shell, never from a generator (V `combatGlobalMissions.js:12-23`, `MAU:951-962`).
8. The LU ID range constant is the same in server and client (rule 5).

## 8. How to test
- Fast lane: `cd server && npm test` (V `server/package.json:17`), or one file: `node --test tests/<file>`. 55 test files
  match `luMission*`, plus `b31LuMissionsStockPending` (V `git ls-files`, 19 Dec). Core: `luMissionsFramework`, `luMissionsContent`, `luMissionsShippedDefaults`,
  `luMissionsShortageDelivery`, `luMissionsStockCredit`, `b31LuMissionsStockPending`, `luMissionsChainProgressSave`,
  `luMissionsCombat*`, `luMissionsCombatGlobal*`, `luMissionsMining*`, `luMissionsCourierJobs*`, `luMissionsClient`
  (runs `missions.py` under Python 3 with fake client modules), `missionSpecialLoot*`. World-lane files are listed in `tools/test-lanes.js` (V `tools/world-lane.js:29-30`); most end in `World`.
- Catalog drift: `node tools/lu-mission-builder/buildCombat.js --check` (exit 1 if the committed file differs; V header :9).
  Loot: `node tools/with-scratch-store.js --reference tools/lu-mission-loot/build.js --check` (V `build.js:9-10`).
- Staff command on a test world only: `/lumission offer|accept|deliver|clear|complete|status <agentID>`, needs the test lever
  (V `testCommand.js:3-21`).
- No test covers the real EVE client display of the add-on (I: the client test uses fakes).

## 9. Seams (stock files with LU lines)
| Stock file | LU line | Source |
|---|---|---|
| `AMR` | `setExternalMissionHooks`, `resolveExternalOffer`, `notifyMissionChange` listener call | V :7240-7280 |
| `AMR` | offer branch | V :7474 |
| `AMR` | `luCourierDropoffStationID` drop-off | V :6002-6008 |
| `AMR` | global LP `resolveLuGlobalBaseLoyaltyPoints` | V :997-1015, :1415 |
| `MAU` | LU range, `registerExternalMissions`, retired-encounter guard, chain continuation | V :47-48, :585, :877, :951-962 |
| `services/dungeon/dungeonAuthority.js` | `lu-missions:` template routing | V :543-544, :568 |
| `space/npc/npcLoot.js` | mission loot fallback call | V :998-1001 |
| `gameStore/shared-schema/missionRuntimeSchema.js`, `gameStore/shared-schema/upgrades.js` | chain progress tables | V :72-74,113; :353 |
| `LER` | `getLuMissionEconomy` | V :6047-6068 |
Porting checklist: `docs/PORTING.md` (section on LU hunks in stock mission code).

## 10. Known flaws (code reading at LU 261219.1; none reproduced by a test yet)
- **MW-1 (money, CONFIRMED in code):** an ACCEPTED supply row whose stock record is gone and whose history entry has rolled off
  (history cap 128) never settles or releases; its escrow stays locked (`shortageDelivery.js:258-263`).
- **MW-2 (stuck, CONFIRMED; goes away when the switch is removed after 1.0):** while `luMissionsShortageDeliveryEnabled` is off at runtime the sweep returns at once: no reconcile,
  no hold-time withdraw, no owed-stock retry (`shortageDelivery.js:295-296`). Events still settle.
- **MW-3 (maintenance, CONFIRMED):** saved chain progress is write-only: `progressForAgent`, `firstUncompletedPart`,
  `reconcileProgress`, `isContinuationOnly` have no caller (`chains.js:117-190`), so "re-offer after quit" is not wired.
- **MW-4 (display, CONFIRMED, low):** an accepted chain part that expires sends `offer_expired`, which the chain recorder ignores
  (`chainProgress.js:17-21,32`); no gameplay effect today because of MW-3.
- **MW-5 (display, CONFIRMED):** global combat ignores `luMissionsCombatRewardPercent` (`generatorsCombat.js:34-41`).
- **MW-6 (money, UNSURE):** the faction books the bonus by its own time test; the stock saga decides the pilot's bonus. At the
  deadline the two can differ (`shortageDelivery.js:158-162`); the technical reference already names a ~1 s difference.
- **MW-7 (stuck, CONFIRMED, rare):** `globalLoot.load()` caches a failed read for the process life (`globalLoot.js:30-38`);
  `globalMissionPay` caches an empty index the same way (`globalMissionPay.js:21-38`).
- Smaller ones (stale comments, Monitor counters after restart, catalog memory) are in the flaw list.

## 11. Other docs for this area (link, do not repeat)
- Player text: `docs/living-universe/guide/80-other-features.md` (sections "LU mission sample agents" to "LU combat missions").
  Stale counts there (combat 1,170 / 13 site kinds, global 810): corrections are listed for the next doc pass.
- Technical reference: `docs/living-universe/technical/80-other-features.md` ("LU missions: framework and supply missions",
  "LU combat missions"): deeper builder detail (rosters, envelope, wave layouts). Same stale counts.
- Client delivery: `docs/CLIENT-UI-DELIVERY.md` (LU missions client section).
- Corp combat missions (they reuse LU mission code, rule 9): `docs/LU-CORP-AGENT-GUIDE.md`.
- Economy mining layer: `docs/LU-MINING-AGENT-GUIDE.md` section 4.4.
- Porting hunks: `docs/PORTING.md`. `docs/changelog/mission-journeys.md` is about police flight journeys, not agent missions.
