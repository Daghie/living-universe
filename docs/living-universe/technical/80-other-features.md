# Other features: technical reference

Plain-words page: [other features](../guide/80-other-features.md). Full file list: [file index](90-file-index.md).

- **Baseline:** b4252629, the installed b20.1. Settings defaults and the b26-b31 numbers on this page were re-checked against the docs-full-audit head (261123.5 line, `76cdad1b3`) on 23 Nov 2026 (VERIFIED against schema, config and code). Config line numbers drift; newer cites name the key instead.
- **Source:** report by LU Other Docs (9fe35829), 6 Nov 2026. Reviewed by the Documentation Orchestrator, who sampled 9 claims against the code; all were correct.
- **Faction Warfare** is a separate project. Its two files are listed by purpose only.

## Second-pass test evidence

See test results (kept with the team notes), run on 6 Nov 2026 on a build that contains the installed code. They are docs evidence only. A probe confirmed the mining event has no aftermath or cooldown.

## Second-pass corrections and additions

From the second-pass audits (`reports/second-pass/gap-a.md`, `gap-b.md`, `gap-c.md`), re-checked against the code at b4252629. The first-pass report below is unchanged; where this section disagrees with it, this section wins. Fold-in table: `reports/second-pass/fold-in.md`.

| Topic | Addition or correction | file:line |
| --- | --- | --- |
| Parade standoff | `STATION_STANDOFF_METERS` 90,000: the formation sits 90 km off the station it visits. Empty-system grace 60 s. | `server/src/_secondary/imperialProcession.js` |
| Mining event empty checks | `emptyCheckLimit` 3 in the definition; the handler ends the event after that many empty checks (`NO_ELIGIBLE_RESOURCES`), resetting the counter to 0 when re-armed (lines 231 and 608). | `server/src/gameStore/data/liveEventDefinitions/data.json`; `server/src/space/liveEvents/industrialMiningEventHandler.js` |

## Bundle 21 additions and corrections (installed 7 Nov 2026)

Code `e28b3cb4` (bundle 21 stack), installed by the LU Installer on 7 Nov 2026. Source: `reports/second-pass/bundle-21-report.md` (LU Docs bundle 21 Specialist, read from git objects), 12 claims re-checked by the Docs Orchestrator, all correct. Where this section disagrees with older text on this page, this section wins. Repo defaults at bundle 21: `livingEconomyStationTradingEnabled` false, `livingEconomyFactionSurplusSalesEnabled` false, `phantomBidsEnabled` false; the play profile set none of them. Since bundle 26 station trading and phantom buy orders ship `true` (`config/xeve.json`, `server/src/config/schema/xeve.js`); faction surplus sales ship `true` since b30 (`livingEconomyFactionSurplusSalesEnabled`; `livingEconomyFactionSurplusCategories` lists all five kinds by default).

| Topic | Fact | file:line |
| --- | --- | --- |
| Player-report fixes (report #14) | Access-group changes persist; Stack All in jetcans/containers; Abyssal relog from character select; Abyssal timer after relog. Internal: wreck radius cache, telemetry baseline. | `accessGroupStore.js`; `invBrokerService.js`; `abyssalSessionAudit.js`; `abyssalSessionDisconnect.js` |

## Bundle 22 additions and corrections (installed 9 Nov 2026)

Code `6a309ae6` (bundle 22 stack), installed on a fresh owner world on 9 Nov 2026 with LU Standard Market v1 and NPC restock on. Sources: `reports/second-pass/bundle-22-report-A.md` and `-B.md` (LU Docs bundle 22 Specialists, read from git objects); 14 numbers re-checked by the Docs Orchestrator, all correct. Where this section disagrees with older text on this page, it wins.

| Topic | Fact | file:line |
| --- | --- | --- |
| Map statistics (#391) | Map Statistics include LU pilots in space/docked, LU gate jumps and off-grid LU losses; 24 hourly slots, each saved as its own row to `mapTelemetry` `/livingActivity/<slot>` every 5 minutes and at shutdown and reloaded at boot (#447); pilot counts cached 60 s; known space only, one count per character, structure = docked (#504). | `server/src/services/map/livingMapActivity.js`; `mapService.js` |
| Recruitment (#369, #368, #386, #387) | Bonus is a ceiling (pay what was asked, weight 1 + 4 × coverage, `BONUS_WEIGHT_MAX` 5); hourly settle 1 min after the hour with CEO mail; uncertain payments retried. | `server/src/_secondary/playerCorporations/playerCorpRecruitment.js` |

## Bundle 23 additions: sandbox settings

| Setting | Default and range | Where | file |
| --- | --- | --- | --- |
| `newCharacterStartingIsk` | 2,000,000; 0 to 1e12; env `EVEJS_NEW_CHARACTER_STARTING_ISK` | `config/gameplay.json` `characters` | `server/src/config/schema/gameplay.js`; `server/src/services/character/charService.js` |
| `sandboxRatLootChanceMultiplier` | 1; 0.5 to 5; env `EVEJS_SANDBOX_RAT_LOOT_CHANCE_MULTIPLIER`. Scales the loot-table drop chance, the fitted-module drop chance and NPC blueprint drop chances of rat wrecks, capped at 100%; required drops stay certain; player, AI-pilot and other NPC wrecks are excluded. | `config/gameplay.json` `sandbox` | `server/src/space/npc/ratLootChance.js`; `npcLoot.js`; `nativeNpcWreckService.js` |
| `industryJobSpeedMultiplier` | 1; above 0; env `EVEJS_INDUSTRY_JOB_SPEED_MULTIPLIER`. Player manufacturing, research, copying, invention and reactions; LU faction factories use `livingEconomyIndustryTimeScale` and are unaffected. | `config/mining.json` `industry` | `docs/SANDBOX-SETTINGS.md` |
| `skillTrainingSpeed` | 1; above 0; env `EVEJS_SKILL_TRAINING_SPEED` | `config/gameplay.json` `skills` | `docs/SANDBOX-SETTINGS.md` |

## EveJS 261115.2 base (port, 16 Nov 2026)

Stock changes a player or operator sees; LU keeps them. The port record is `docs/changelog/evejs-261115.2.md`.

| Topic | Fact | file |
| --- | --- | --- |
| Server Health window | `serverHealthWindowEnabled`, default true, kept by LU (port decision D4): a staff account gets the GM Server Health window's code at login (module `evejs_server_health`, opened by the `OnEvejsServerHealthOpen` notification), a player account never does; `/health` chat command. Stock gives the window no Neocom button: LU Command's client adds a fixed `EvejsServerHealth` button when that module is loaded (`server_health_module`, `install_health_button` in `luCommand/client/window.py`), so it needs LU Command on. Treated as a development setting. The one new stock setting (186 stock keys). | `config/server.json`; `server/src/config/schema/server.js`; `server/src/network/tcp/handshake.js`; `server/src/services/chat/commands/serverHealth.js`; `server/src/_secondary/luCommand/client/window.py` |
| Warp capacitor | A warp order of a ship with a player session is charged once when applied: warp capacitor need (attribute 153, after skills, rigs, implants and hull bonuses) x mass (kg) x distance (AU) to the WarpTo point. Short on charge: a partial warp along the same line, stop distance kept, charge ends at 0, `WarpingWithAvailablePower` message; a charge below the minimum warp distance refuses the warp. Ships without a session (LU AI pilots, NPCs), native gotos and dungeon gate transits are not charged. Jump drive: need = attribute 898 x capacitor capacity; less charge = `JumpNotEnoughCap`, otherwise spent on leaving. | `server/src/space/runtime/driveCapacitor.js`; `server/src/space/destiny/commands/warpCommands.js` (`resolveWarpCapacitorPlan`) |
| Running weapon helpers | Client-facing weapon reads use the live active-module contexts, so a running Tracking Computer, Bastion or Missile Guidance Computer shows in a turret's range, falloff, tracking and speed. NPC damage parity against the pre-port build: 1,218 of 1,246 shots identical, 28 within about 1e-6. | `server/src/services/dogma/dogmaService.js` |
| Security status from bounties | Stock plans the security status gain at the kill and applies it when the bounty bucket pays out; the amount is unchanged. LU keeps its cheap status read and write. | `server/src/services/bounty/bountyRuntime.js` |
| Fighters | Stock removed the carrier control range (about 60 km in 261108.1; `resolveFighterControlRangeMeters` is gone). LU's approach order, warp chase and fire gate are unchanged. | `server/src/services/fighter/fighterRuntime.js` |
| `/help` | A player sees only player commands; a staff command typed by a player is refused with a pointer to `/help`. LU keeps #403's chunked delivery. | `server/src/services/chat/chatCommands.js` |
| `Play.bat` | Passes `/dx11` or `/dx12` through to the client, also across LU's terminal-tab relaunch. | `Play.bat` |
| NPC station filter diagnostic (#528) | `industryDiagnosticOmitNpcStationFilters`, default false, env `EVEJS_INDUSTRY_DIAGNOSTIC_OMIT_NPC_STATION_FILTERS`, `config/xeve.json` `xEve`. Test and diagnosis only. On: facilityManager GetFacilities sends every NPC station activity with empty category and group lists (entries 3 and 4); time, material and cost modifiers are unchanged. Off: the stock 261115.2 filters (16 manufacturing categories, 36 ship groups plus 6 capital groups below 0.45 security, 7 invention categories). The install check still applies the filter either way. Purpose: an A/B login on the owner's first-open client freeze, where the server answers every Industry call in under 20 ms; restart the client after changing it. | `server/src/_secondary/industryFacilityFilterDiagnostic.js`; `server/src/services/industry/industryStaticData.js` (`buildNpcFacilityActivitiesPayload`); `server/src/services/industry/industryRestrictions.js`; `server/tests/industryNpcStationFilterDiagnostic.test.js` |
| Chat port (b28, #515) | Env `EVEJS_XMPP_SERVER_PORT` moves the chat listener again (stock default 5222; stock 261115.2 dropped the `xmppServerPort` key); an explicit `port` option wins. | `server/src/edge/chat/chatEdgeRuntime.js` |
| Login delivery after login (b28) | `INLINE_SOURCE_LIMIT_BYTES` 64 KiB: a client module whose encoded source is larger is fetched just after login for every account, not only staff (player login about 228 KB -> about 11 KB). | `server/src/_secondary/clientDelivery/clientLoginDelivery.js`; `docs/CLIENT-UI-DELIVERY.md` |
| Orphaned site purge names (b28, #520) | At start-up one `[Startup] Orphaned universe site purged: template= system= family= reason= instance=` line per purged site, at most 25, then a remainder line. | `server/src/services/dungeon/dungeonUniverseRuntime.js` |
| Mining hand-over delay (b28) | One `[MiningHandover] N duty completion(s) in the last M min: delay p50/p95/max; waiting= oldest=` line (plus `expired=N` when duties that waited 2 hours or more were dropped) at most every 5 minutes, only when there is something to report; counters only (at most 4,096 waiting duties tracked). Since b29 (#571) a hand-over whose save is still queued looks again every tick (one journal-epoch compare) instead of every 15 s; other retries keep 15 s (`livingUniverseRuntime.js` `miningTransactionRetryMs`). | `server/src/space/npc/ambientTraffic/livingMiningHandoverDelay.js` |

## Evidence for the guide page

Source anchors for the gameplay descriptions above:

- **L1:** `evejs.config.x-eve.json`; `config/xeve.json` (`liveEvents*` block); `server/src/gameStore/data/liveEventDefinitions/data.json`; `server/src/space/liveEvents/liveEventRuntime.js`.
- **L2:** `server/src/gameStore/data/liveEventDefinitions/data.json`; `server/src/space/liveEvents/industrialMiningEventHandler.js`.
- **L3:** `server/src/space/liveEvents/industrialMiningEventHandler.js`; `server/src/gameStore/data/liveEventDefinitions/data.json`.
- **L4:** `server/src/space/liveEvents/industrialMiningEventHandler.js`; `server/src/gameStore/data/liveEventDefinitions/data.json`.
- **L5:** `server/src/space/liveEvents/liveEventRuntime.js`; `server/src/services/chat/commands/livingUniverse.js`; `server/src/gameStore/data/liveEventDefinitions/data.json` (battlefield `enabled: false`, line 71); `server/src/space/liveEvents/liveEventCatalog.js`.
- **O1:** `server/src/_secondary/chat/chatRuntime.js`; `server/src/services/_other/searchService.js`; `server/src/services/character/charMgrService.js`; `server/src/_secondary/image/imageRequestResolver.js`.
- **O2:** `server/src/services/character/charMgrService.js`.
- **O3:** `server/src/services/chat/commands/livingUniverse.js`; `server/src/services/chat/wormhole/wormholeCommandHandlers.js`; descriptive command headers at `server/src/services/chat/commands/itemSeeding.js`, `fittingPresets.js`, `skills.js`, `transport.js`, `shipHealth.js`, `signatures.js`, `specialEffects.js`, `spaceObjects.js` (the latter names share that directory).
- **O4:** `config/gameplay.json` (`factionStandingLossOnKillEnabled`); `config/xeve.json` (`factionStandingGain*`); `server/src/services/character/factionKillStandingRuntime.js`; `server/src/space/combat/killmailTracker.js`.
- **O5:** `server/src/services/chat/commands/standings.js`.
- **O6:** `server/src/space/npc/nativeNpcWreckService.js`; `server/src/space/wreckUtils.js`.
- **O7:** `server/src/contentPacks/contentPackManager.js`; `server/src/services/dungeon/dungeonSiteSpawnPolicy.js`; `server/src/services/dungeon/dungeonRuntime.js`; `server/src/services/dungeon/dungeonRuntimeState.js`; `server/src/services/dungeon/dungeonUniverseRuntime.js`.
- **O8:** `server/src/services/dungeon/dungeonSiteSpawnPolicy.js`; `config/xeve.json` (`allianceWarEnabled`); `server/src/_secondary/allianceAi/server.js`. The conquest-campaign statement is a scope limit: these read hooks and this disabled prototype are not evidence of such a campaign.
- **O9:** `config/xeve.json` (`imperialProcession*`); `server/src/space/npc/governance/imperialProcessionDoctrineCatalog.js`; `server/src/_secondary/imperialProcession.js`; `server/tests/imperialProcession.test.js` describes the no-lock expectation. No test was run.
- **O10:** `server/src/_secondary/imperialProcession.js`; `server/src/space/npc/governance/imperialProcessionDoctrineCatalog.js`.

## Settings and limits.

Values below are the **effective shipped baseline**, after applying the play profile. `server/src/config/manager.js` applies the base profile, then the optional local profile, below environment overrides. The baseline worktree has no `evejs.config.x-eve.local.json`; this helper's matching environment overrides were empty. The installed server's environment and saved world were not inspected, so live deployment values remain **unverified**.

| Plain meaning | Setting key or constant | Effective baseline value and unit | Source |
| --- | --- | --- | --- |
| Event scheduler is on | `liveEventsEnabled` | `true` in play profile; domain default is `false` | `evejs.config.x-eve.json`; `config/xeve.json` (`liveEventsEnabled`) |
| Event scheduling work | `liveEventsSchedulerIntervalMs`, `liveEventsSchedulerBudgetMs`, `liveEventsMaxJobsPerPass` | 5,000 ms interval; 2 ms work budget; at most 8 jobs per pass | `config/xeve.json` (`liveEventsScheduler*`, `liveEventsMaxJobsPerPass`); `server/src/space/liveEvents/liveEventRuntime.js` |
| Unfinished event caps | `liveEventsMaxActiveGlobal`, `liveEventsMaxActivePerSystem` | 2 globally; 1 per system | `config/xeve.json` (`liveEventsMaxActive*`); `server/src/space/liveEvents/liveEventRuntime.js` |
| Automatic mining-event target | `producer.targetActiveCount`, `checkIntervalSeconds` | 1 operation across target systems; 60 seconds between target checks | `server/src/gameStore/data/liveEventDefinitions/data.json`; `server/src/space/liveEvents/liveEventRuntime.js` |
| Mining-event placement list | `producer.targetSystemIDs` | system IDs `30000140`, `30000144`, `30000145`, `30001363`, `30002780`, `30000143`, `30000138` | `server/src/gameStore/data/liveEventDefinitions/data.json` |
| Mining-event life | `lifecycle.engagementSeconds` | 1,800 seconds from event initialization | `server/src/gameStore/data/liveEventDefinitions/data.json`; `server/src/space/liveEvents/industrialMiningEventHandler.js` |
| Visible mining group request | `minerCount`, `haulerCount`, `limits.physicalShips` | 4 miners + 1 hauler requested; 15-ship reservation/acceptance limit | `server/src/gameStore/data/liveEventDefinitions/data.json`; `server/src/space/liveEvents/industrialMiningEventHandler.js` |
| Unobserved resource use | `virtualCycleSeconds`, `virtualQuantityPerCycle`, `virtualTargetsPerCycle`, `emptyCheckLimit` | 60 seconds; up to 500 units total; at most 4 records; 3 empty allocation checks | `server/src/gameStore/data/liveEventDefinitions/data.json`; `server/src/space/liveEvents/industrialMiningEventHandler.js` |
| Observation checks and departure grace | `DEFAULT_OBSERVATION_POLL_MS`, `lastObserverGraceSeconds` | 15,000 ms poll; 60 seconds grace | `server/src/space/liveEvents/industrialMiningEventHandler.js`; `server/src/gameStore/data/liveEventDefinitions/data.json` |
| Authored fields not consumed as mining timers | `aftermathSeconds`, `cooldownSeconds`, `limits.dynamicObjects` | Catalog says 900 seconds, 3,600 seconds and 30 objects. Mining handler does not implement these as an aftermath, cooldown or object budget | `server/src/gameStore/data/liveEventDefinitions/data.json`; `server/src/space/liveEvents/industrialMiningEventHandler.js`; `server/src/space/liveEvents/liveEventRuntime.js` |
| Error retries and completed retention | runtime option fallbacks | 5,000–300,000 ms exponential retry; 100 completed records kept in the live collection; older records moved into a saved archive, 4 per maintenance pass | `server/src/space/liveEvents/liveEventRuntime.js` |
| Faction losses and combat gains | `factionStandingLossOnKillEnabled`, `factionStandingGainOnKillEnabled`, `factionStandingGainPerKillRaw` | Both enabled; gain raw change `0.00003` | `config/gameplay.json` (`factionStandingLossOnKillEnabled`); `config/xeve.json` (`factionStandingGain*`) |
| Faction kill adjustment limits | `FACTION_STANDING_LOSS_PER_KILL_RAW`, `DEBOUNCE_WINDOW_MS`, `ENEMY_FACTION_GAIN_LIMIT` | loss raw change `-0.00006875`; 600,000 ms per affected faction/system window; at most 2 enemy-faction gains | `server/src/services/character/factionKillStandingRuntime.js` (`DEBOUNCE_WINDOW_MS`, `FACTION_STANDING_LOSS_PER_KILL_RAW`) |
| Manual standings range | command validation; agent-owner entries | −10 to +10 standing points; maximum-agent command writes +10 | `server/src/services/chat/commands/standings.js` |
| Amarr parade enabled | `imperialProcessionEnabled` | `true` | `config/xeve.json` (`imperialProcession*`); `server/src/_secondary/imperialProcession.js` |
| Parade population | `PROCESSION_ROSTER` | 1 Avatar, 2 Aeons, 4 Revelation Navy Issues | `server/src/space/npc/governance/imperialProcessionDoctrineCatalog.js` |
| Parade location and timing | `STATION_STANDOFF_METERS`, `DWELL_MS`, `EMPTY_SYSTEM_GRACE_MS`, `RESPAWN_DELAY_MS` | 90,000 m station standoff; 420,000 ms dwell after arrival; 60,000 ms empty grace; 600,000 ms replacement delay after full loss | `server/src/_secondary/imperialProcession.js` |
| Parade retaliation | `DOOMSDAY_WINDUP_MS`, `DOOMSDAY_DAMAGE`, `DOOMSDAY_COOLDOWN_MS` | 6,000 ms windup; 2,000,000 EM damage; 60,000 ms cooldown | `server/src/_secondary/imperialProcession.js` |
| Parade rewards | authored bounty and recoverability fields | 0 ISK bounty; 0 module and cargo survival probabilities | `server/src/space/npc/governance/imperialProcessionDoctrineCatalog.js` |
| Experimental alliance war | `allianceWarEnabled` | `false` | `config/xeve.json` (`allianceWarEnabled`); `server/src/_secondary/allianceAi/server.js` |

## Files.

`other-purposes.json` supplies the individual purpose and key data for every assigned non-test file, plus the two requested test corrections. The groups below explain how those small hooks fit together. They do not mean LU invented all of the stock systems named here.

| Job | Files or family | Purpose and data |
| --- | --- | --- |
| Live-event definitions and catalog | `server/src/gameStore/data/liveEventDefinitions/data.json`; `server/src/space/liveEvents/liveEventCatalog.js` | Reads and validates authored IDs, revisions, names, lifecycle fields, producers and content limits. These files were missing from this assignment's lists. |
| Live-event scheduling and state | `deadlineQueue.js`, `liveEventRuntime.js`, `liveEventState.js` in the liveEvents directory | Deadline queue and bounded handler dispatch. Persists event IDs, revisions, phases, archives, transaction receipts and metadata in `liveEventRuntime`; queue and producer cursors are in memory. |
| Live-event content and commands | `industrialMiningEventHandler.js`, `liveEventOperator.js` | Converts finite virtual mining into a managed visible fleet; asks mining state and physical-budget owners to make changes. Operator adapter formats status and forwards commands. |
| Local chat and presence | `server/src/_secondary/chat/chatRuntime.js`, `chatStore.js`; chat `sessionRegistry.js`, `xmppStubServer.js` | Joins the retail chat transports to source-owned synthetic presence. Durable chat tables are `chatState`, `chatStaticContracts`, `chatBacklog`; connected sessions and LU presence indexes are memory-only. |
| Mission rat loot and objective drops | `server/src/space/npc/missionLootFallback.js`; `server/src/_secondary/missionLoot/` (`index.js`, `server.js`, `generated.json`); `tools/lu-mission-loot/` (`rules.js`, `build.js`, `buildSpawns.js`); `npcLoot.js:rollNpcLootEntries`; `agentMissionRuntime.js:placeMissionObjectiveItemInWreck`, `reconcileMissionObjectiveWreckItem`, `noteMissionObjectiveLootedFromWreck`; `nativeNpcWreckService.js:addNativeWreckItem` | Loot: profiles `parity_mission_*` / `parity_storyline_mission_*` on one of six placeholder tables roll `loot_belt_normal_small/medium/large` by hull group; the 110 `parity_mission_special_entities_*` profiles (and 28 paper prices in `paperPrices`) (table `parity_mission_special_entities_pending_loot`) map by profile ID (`generated.json`, built from `rules.js` by group x hull size; `build.js` resolves item names against the static data and fails on a miss) to 11 `loot_lu_mission_*` tables registered as a runtime NPC row source (`server.js`, or on first roll): Mordu small/medium/large (T1/meta), Khanid small/medium/large and Thukker small/medium (T1/meta plus rare Khanid Navy / Thukker items), `hauler_cargo`, `freighter_cargo`, `drone_salvage`. 67 profiles are mapped (the Construction Freight and Ore Supply Freight hulls in the drone group get hauler cargo); 43 stay empty by owner decision (CONCORD/DED 19 including the CONCORD Surveillance Drone, empire navy 22 including the four empire fighters, the Gallente Federation Civilians and the capsule 2; per-hull overrides in `rules.js`). The rat loot chance setting still scales the empty chance. Cost: one map lookup per kill. Value check (`server/tests/missionSpecialLootValue.test.js`, `tools/lu-mission-loot/generated/spawns.json`): measured at static item prices, where a belt-large wreck is ~1.24M (about 155k at market scale, static / 8); every special table is at most 1.6x that per wreck (static ISK per wreck, ratio to belt-large: Mordu small 6k 0.01, medium 98k 0.08, large 1.71M 1.38; Khanid small 68k 0.05, medium 366k 0.29, large 1.90M 1.53; Thukker small 56k 0.05, medium 332k 0.27; hauler cargo 330k 0.27, freighter cargo 1.16M 0.93, drone salvage ~0); per-level mean value added per stock security mission, static (market scale): L1 337k (42k), L2 604k (76k), L3 2.16M (269k), L4 14.5M (1.8M), L5 85.8M (10.7M), each held within +10% of the table fixed at the 18 Nov ruling. Rare Khanid Navy / Thukker items use generous paper prices (1.5M small, 5M medium, 15M large), because the static data prices them at 0. Objective: the item row is tagged `missionObjective` in the newest owned wreck of the mission's dungeon instance; mission `cargo` keeps `placedInWreckID`, `placedWreckItemID`, `lootedAtMs`, `regrantedAtMs`. No owned wreck: stock cargo grant. One re-grant to cargo when the wreck is gone unlooted. |
| Search, information and images | `server/src/services/_other/searchService.js`; character `charMgrService.js`, `characterState.js`; image `imageRequestResolver.js` | Makes synthetic pilot IDs usable through familiar client views. Reads the synthetic authority/name index and projected portrait source. Logo projection maps corporation IDs to factions. |
| LU slash commands | chat `commands/livingUniverse.js`; `chatCommands.js`; wormhole command adapters | Routes traffic, population, economy and event inspection/staging. Ordinary command routing also connects stock sovereignty commands. Results use the shared feedback helper. |
| Stock slash command groups | All assigned files under `server/src/services/chat/commands/` | Purpose lines are individual in the JSON: Abyssal tools; chat colors; crimewatch; death tools; fittings; seeding; missions; NPCs; overlay; health; logos; SKINs; signatures; skills; space objects; effects; standings; time dilation; transport. Their state remains with the relevant owner, rather than in a new universal command table. |
| Standing and wreck integration | Assigned standings command and inventory type resolver; additional faction-kill, killmail, native wreck and wreck-type files | Standing changes go through character standing APIs. Native saved tables are `npcEntities`, `npcModules`, `npcCargo`, `npcRuntimeControllers`, `npcWrecks`, `npcWreckItems`. Wrecks preserve the kill's scope and rights. |
| Dungeon and sovereignty hooks | Assigned `services/dungeon/` files; `contentPackManager.js`; `nodeGraphAuthority.js`; structure state | Reads dungeon reference JSON, compatible content packs, faction/security/WH policy and live sovereignty inputs. Saves instances in `dungeonRuntimeState`. Generated mining state is changed through the mining owner's API. Node graphs retain only the required reference subsection. Structure mirrors stay owned by structure services. |
| Working-pilot support | Assigned danger map, worker warnings, departures, pilot log, group profiles, idle state, priority-input eligibility, resource atlas, security recovery | Small adapters for behaviors documented on combat, mining, industry and travel pages. They hold bounded transient observations or read-only/generated targets. The JSON gives each file its own purpose. |
| Fleet equipment floors | `loreFleetStockTargets.js`, `.json`; `tools/build-lore-fleet-stock-targets.js` | Generated item/type stock-demand floors and their lookup. The generator plans demand; it does not grant goods. |
| Browser and monitor edges | Assigned Express gateway/runtime/policy/authorization files, bridge contract, gateway/Redshift workers and Redshift router/service | Authenticated transport, selected-character and bound-handle dispatch, HTTP/WebSocket updates and owner RPC. Reads policy declarations and the mirrored JSON bridge contract. Uses runtime-owned sessions rather than minting separate world owners. |
| Core and secondary service wiring | `server/bootstrap.js`, `index.js`; core/secondary loaders, extension host/index/points, `modApi.js`, `runtimeContext.js`, TCP lifecycle/index/handshake | Starts the owners and optional features. Extensions declare observation, destruction, detach and tick points. Named engine domains load lazily. These are startup/integration seams. |
| Bookmarks, contacts and character state | Assigned bookmark, access-group, character energy/note/settings/deletion files | Uses owned repositories. Tables include `characters`, `accessGroups`, `characterEnergyState`, `characterNotes`, `bookmarkRuntimeState`, `bookmarks`, `bookmarkFolders`, `bookmarkSubfolders`, `bookmarkKnownFolders`, `bookmarkGroups`. Deletion asks each domain to purge its rows. |
| Bills, bounties and purchases | Assigned account, bounty, mission settlement, contract, EverMark/LP and store settlement files | Owned durable settlement records and replay. Tables include `corporationBills`, `walletAuthorityState`, `pendingNpcBounties`, `missionRewardSettlements`, `contractSettlements`, `evermarkPurchases`, `lpStorePurchases`, `newEdenStorePurchaseSettlements`, `newEdenStore`, `newEdenStoreRuntime`, `accounts`. |
| Other saved client features | Calendar, daily goals, homefront, mail, notifications and seasons files | Ownership/persistence hooks for existing features. Tables include `calendarEvents`, `calendarResponses`, `dailyGoals`, `homefrontReplay`, `mail`, `notifications`, `campaignTrailProgress`, `eventLifecycle`. Seasonal campaign services are distinct from the LU live-event catalog. |
| Inventory, ships and structures | Assigned item store/type registry, ship preset/cosmetic files, jump clones and structure services | Preserves stock owner APIs. Tables include `items`, `shipCosmeticsCatalog`, `shipCosmetics`, `shipDirt`, `shipKillCounters`, `shipLogoFittings`, clone settlement tables, `moonExtractions`, `structures`, `structureTypes`, `structureAssetSafety`, `jumpBridgeSettlements`, `structurePaintwork`, `structureProfiles`, `structureTetherRestrictions`. Since #576 a synthetic pilot (an LU Corp member, a crew pilot; `syntheticPilotAuthority.isSyntheticPilot`) counts as a character owner for asset safety: its items in a destroyed structure go into a personal wrap (before, they took the corporation path and failed `CORPORATION_SAFETY_DIVISION_UNKNOWN`, so the structure was not destroyed), and it is never a notification recipient, in its own wrap or a corporation's (`structureAssetSafetyState.js`). |
| Scheduler, transport and performance support | Durable scheduler worker; marshal pool/worker; CPU/profile writers, block ledger, pause profiler, memory probe, logger, SDE directory and TiDi autoscaler | Owns `scheduledJobs`, moves eligible serialization off the main isolate, locates static data and collects bounded diagnostics. Full behavior belongs to performance/saves pages. |
| Other stock adapters | Assigned Abyssal runtime group, repair-show runtime and large-JSON reader | Connects the current stock operation groups, staged repairs and selected static-table reads to shared ownership/runtime patterns. |
| Developer and launch files | Assigned hooks, ignore/attribute files, package manifests/lock, container entrypoint, Windows launchers, route-geometry tsconfig | Build/setup, byte-preserving edits, startup and test-lane declarations. These are support files, not extra in-game activities. |
| Offline tools | Assigned community-fit tools, corridor audit, map spread builder, receipt pruner, readiness/launcher verifiers, changelog sweep and test-lane tools | Generate data or inspect implementation/operator state. Receipt pruning is an offline mutation tool; it was not executed. Community-fit tools build the player's fitting catalog, documented on the fitting page. |

Faction Warfare is a separate project. Only the required purpose lines are supplied here; no FW behavior, gate or acceptance analysis was performed.

| Out-of-scope file | Purpose only |
| --- | --- |
| `server/src/services/faction/factionWarfareAuthority.js` | Stores authored Faction Warfare occupation and replay state. |
| `server/src/services/faction/fwOpenRewards.js` | Records Faction Warfare completion rewards and reconciles pending payouts. |

The two corrected tests-other entries:

- `server/tests/fleetTrajectory.goldens.json`: reference formation metrics from a recorded scenario; it is data, not a test runner. Its fields include group hull counts, neighbor distances, band adherence and containment.
- `server/tests/verifyClassifier.test.js`: a two-line shim loading `tools/xeve-port/classify-verify.test`. It contains no independent classification implementation.

## LU missions: framework and supply missions (b26).

On by default since 17 Nov 2026 (owner: passed features ship on); needs the living economy. Design and review: `internal-docs/reviewers/missions/DESIGN-b26-missions-P2-P3-20261117.md` (section 9 wins).

| Plain meaning | Setting key or constant | Default | Source |
| --- | --- | --- | --- |
| LU missions framework | `luMissionsFrameworkEnabled` | `true` | `server/src/_secondary/luMissions/server.js` |
| Supply (shortage-delivery) missions; also need `livingEconomyEnabled` | `luMissionsShortageDeliveryEnabled` | `true` | same |
| Reward over the reference price / time bonus | `luMissionsShortageRewardPremiumPercent` / `luMissionsShortageBonusPercent` | 15 / 10 percent | `shortageDelivery.js` |
| Unaccepted offer kept | `luMissionsShortageOfferHoldMinutes` | 120 minutes | same |
| Open supply missions per faction / per pilot | `luMissionsShortageMaxOpenPerFaction` / `luMissionsShortageMaxOpenPerCharacter` | 20 / 2 | same |
| Reserved share of a faction's spendable cash | `RESERVED_SHARE_OF_CASH` | 10% | same |
| Level caps (volume, value) | `LEVEL_CAPS` | L1 500 m3 / 1 M ISK ... L5 30,000 m3 / 60 M ISK | same |
| Board: short sweeps before a key is offered; rows | `BOARD_STREAK`, `MAX_ROWS` | 3 sweeps (5 min each); 256 rows | `shortageDelivery.js`, `shortageBoard.js` |

- **Stock seams** (each commented "LU missions seam"): `agentMissionRuntime.setExternalMissionHooks` (an offer
  provider asked in `offerMission` before the stock pick, and a listener called from `notifyMissionChange`
  for every mission change, online or not); `missionAuthority.registerExternalMissions` (LU range
  910,000,000-910,999,999, one list per source). Off, both hooks are null.
- **Missions** are stock fetch missions (`missionKind: "trade"`) cloned from the content shell 910100001 with
  the item, quantity and ISK reward filled in per offer. The stock runtime does offer, accept, hand-in,
  reward saga, LP and standing.
- **Money** (`economyPort.js`, rows on the faction account): on the stock `offered` event the record's exact
  ISK reward plus bonus moves from cash to escrow (no money: the offer is withdrawn). On `completed` the faction
  records a treasury payment equal to what the pilot was paid (bonus only if completed inside the bonus time),
  escrow drops, an unearned bonus returns to cash, and the delivered goods are credited to the faction's station
  stock (token `lu-mission:<key>`). The stock credit goes through an employer of the row's faction: the row's own
  corporation when it is an employer (every board offer), else the first non-pirate employer of that faction allowed to
  hold stock at the station (b28, #566: rows naming an ordinary NPC agent corporation used to log
  `delivery stock credit failed ... FACTION_IDENTITY_REQUIRED`; `_secondary/luMissions/stockCredit.js`). Decline, quit,
  expiry and withdrawal return the escrow. Net ISK: zero.
- **Shortage source:** `livingEconomyRuntime.getLuMissionEconomy().listShortages()`: pending replacement-demand
  requirements per faction, station and type, minus stock there (not again for mining-refit rows that are
  already net of stock, `stockAlreadyNetted`) and active inbound freight (one pass over the jobs per sweep);
  empire employers and goods with a catalog price only. The same demand still feeds the industry planner and
  freight, so a player delivery and a faction build can both cover it; the extra becomes stock (no hold-back
  in b26, review must-fix 4 (b)).
- **Sweep** every 5 minutes, own rows only: refreshes the board, withdraws stale offers, and reconciles rows whose
  stock record is gone from the pilot's mission history (completed settles, quit/expired releases, anything it
  cannot prove is held and counted as `unresolved`). Log tag `[LuMissions]`.
- **Freight couriers (b27 P4, `luMissionsFreightCourierEnabled`, default `true` from b28, `freightCourier.js`):** the sweep
  rebuilds a route board (at most 256 source stations x 8 routes) from `economyPort.listFreightRoutes()`, one pass
  over the active faction freight jobs (source -> destination, good; empire employers, priced goods). A real
  Distribution agent at a source station offers the courier shell 910100002 with that good and
  `luCourierDropoffStationID` = the destination; the stock seam in `buildMissionRecord` uses it as the drop-off
  instead of the jump-band pick. Caps per level (`LEVEL_CAPS`): 450 m3 and high-sec destinations at L1-L2; cargo
  value 50,000 / 150,000 / 500,000 / 1.5 M / 3 M ISK, so accept-sell-quit never pays more than the run. Stock
  courier reward (minted, as every stock courier); no faction stock moves (cosmetic tier).
- **Mission builder v1, builder B** (`server/src/_secondary/luMissions/`; design `internal-docs/reviewers/missions/DESIGN-mission-builder-v1-20261118.md`):
  - **Mining** (`luMissionsMiningEnabled`, default `true` since b30; `miningCatalog.js`, `miningMissions.js`): 74 missions =
    the 40 stock pockets of `content-packs/evejs-mining-missions-1.0.0.json` at their own level plus one shifted placement of
    every ore pocket (L1-L3 up one level, L4 down to L3; ice and gas own level only). `tools/lu-mission-builder/buildMining.js`
    writes `generated/mining.json` (rows, loaded at boot) and `generated/mining-sites.json` (the 40 pocket templates,
    read at the first site build); never hand-edit them. Content IDs 910300000 + template index x 10 + level; the
    index of a pocket is pinned in the committed catalog, and the tool refuses to change a content ID's ore, amount or
    pocket without `--accept-changes`. Rocks add up to the objective on every row (shifted rows rescale them,
    largest remainder, never below 1). Shifted amount = pocket m3 x median stock ore m3 of the target level over the source
    level, clamped to the stock range of the target level. A mission is a stock mining kill-mission record
    (`killMission.dungeonID` = the real client dungeon, `missionTemplateID` = `lu-missions:gen:mining:<index>:<level>`);
    the site template is built per call from the pocket (`siteFamily: "mission"`) through `templateRegistry`.
    Offer: one Map lookup, a daily menu of 3 by rendezvous hash, one shell copy; pay is the stock table (authored
    only when `luMissionsMiningRewardPercent` is not 100: ISK and bonus from `buildMissionRewards`, min 1).
    Share of a Mining agent's offers that are LU: `luMissionsMiningSharePercent`, default 100 (0-100; `luMissionsMiningRewardPercent` takes 50-200); the rest are
    the stock missions.
  - **Station courier** (`luMissionsStationCourierEnabled`, default `true` since b30; `stationCourier.js`): ten theme shells
    (910120001-910120010), stock courier shape, cargo capped by its own `LEVEL_CAPS` (volume as `freightCourier.LEVEL_CAPS`; value no higher than the stock courier pay of the level, 13,800 / 30,000 / 65,500 / 143,000 / 312,000 ISK, at a deliberately high reference price that the test requires to be >= 2 x the item's static base price; the offer values a unit at `max(refPriceISK, the living-economy catalog's priceAnchor)`, and no theme is a living-economy catalog good, so the free cargo can never be sold above the cap, 01f8ff2a4), no
    `luCourierDropoffStationID`, so `resolveDropoffStation` picks the destination (same faction, stock jump band).
    Share of a Distribution agent's offers that are LU station couriers: `luMissionsCourierSharePercent`, default 100
    (0-100); supply missions always come first.
  - **Supply categories** (`supplyCategories.js`): ten shells 910110001-910110010 by the good's group/category
    (minerals, ice products, moon goods, fuel, ammunition, modules, hulls, salvage, datacores, planetary goods); other goods keep 910100001.
    `shortageDelivery` takes any of the eleven as a supply record (`isSupplyContentID`); money rules are unchanged.
  - **Authored bonus** (`shells.authoredBonus`): every supply offer authors a bonus of at least 1 ISK, because a 0 or
    missing authored bonus makes the stock path pay the table bonus (`luMissionsShortageBonusPercent = 0` used to pay it in full).
  - **Registration** is always on (`luMissionsContent` service, `content.js`): shells and the `gen:` template sources
    are registered at boot whatever the switches say, so a held mission survives a switch-off and the stock startup reconcile.
- **Client** (b27, `server/src/_secondary/luMissionsClient/`): the client has no static data for LU content IDs and
  raised on them in Opportunities and the mission tracker. A login-delivered client module (sent while
  `luMissionsFrameworkEnabled` or `luMissionSampleEnabled` is on; no setting of its own) answers those IDs with a
  stand-in row and shows the journal title and the agent's briefing. Adds about 6 KB to the login payload.
  [CLIENT-UI-DELIVERY.md](../../CLIENT-UI-DELIVERY.md#lu-missions-client).
- **Known limits:** the bonus is judged from the history close time against accept time + bonus interval; at the
  deadline this can differ from stock's own check by about a second (the faction then pays or keeps one bonus).
  An LU offer whose reservation was lost is reserved late when it is accepted; if the faction cannot pay then,
  the mission is counted as `unbacked` and stock pays it alone.

## LU combat missions (mission builder v1, #565).

On by default since b30 (`luMissionsCombatEnabled`). Design and as-built record: `internal-docs/reviewers/missions/DESIGN-mission-builder-v1-20261118.md` (sections 12-13 win).

| Plain meaning | Setting key or constant | Default | Source |
| --- | --- | --- | --- |
| LU combat missions | `luMissionsCombatEnabled` | `true` (since b30) | `server/src/_secondary/luMissions/combatMissions.js` |
| Share of a claimed Security agent's offers that are LU | `luMissionsCombatSharePercent` | 100 (0-100) | same |
| Global combat missions (+810, 13 enemy groups) | `luMissionsCombatGlobalEnabled` | `true` (since 5 Dec 2026) | `server/src/_secondary/luMissions/combatGlobalMissions.js` |
| Share of those offers that are global | `luMissionsCombatGlobalSharePercent` | 25 (0-100; 0 = off) | same |
| Global daily menu per agent (chain heads by hash(agent, day)) | `MIN_GLOBAL_MENU_SIZE` x the share | 3 floor; 4 at the defaults | same |
| ISK, bonus and LP against the level table | `luMissionsCombatRewardPercent` | 100 (50-200) | same |
| Highest high-sec level / lowest low-sec level | `luMissionsCombatHighSecMaxLevel` / `luMissionsCombatLowSecMinLevel` | 4 / 1 (each 1-5) | same |
| LU mission sample agents (three agents in Sobaseki X, station 60003925; content IDs 910000001-910000003) | `luMissionSampleEnabled` | `true` | `server/src/config/schema/xeve.js` (`luMissionSampleEnabled`, env `EVEJS_LU_MISSION_SAMPLE`); `server/src/_secondary/luMissionSample/`. The client module is sent when `luMissionsFrameworkEnabled` or `luMissionSampleEnabled` is on |
| Daily menu per agent (top N of the agent's level:faction bucket by hash(agent, UTC day)) | `luMissionsCombatMenuSize` | 16 (3-39, capped at the bucket of 39) | same |
| No repeat: the pilot's last offers at one agent and the site layouts (base) of the last 4 are skipped while the menu has others (`picker.pickFromMenuAvoiding` tiers; one in-memory map with the offer count, 10,000 pilot:agent pairs, oldest dropped, restart forgets; Monitor `recentKeep`/`recentBases`). Site variety first: when the two rules collide (a menu of 8 to 16 missions with at most 4 site layouts, whose unseen missions are all on the layouts of the last 4 offers), another site wins and the oldest of the last 8 is offered again | `RECENT_KEEP` / `RECENT_BASES` | 8 / 4 | same, `picker.js` |
| Site band (hit points vs stock median of the level) | `BAND` | 70-130 % | `tools/lu-mission-builder/envelope.js` |

- **Content:** `server/src/_secondary/luMissions/generated/combat.json`, built by `tools/lu-mission-builder/buildCombat.js`
  (`--check` = stale check; generated, never hand-edited) from reference data only: 13 designs x 3 jobs x 5 pirate factions
  x levels 1-5 = 975 content IDs (+195 with Rogue Drones, faction index 5 = 500025, appended b31 step 5: 1,170; see below) (designs 0-17 since v1, 18-38 since combat mix B2, 22 Nov 2026; appended, so no
  earlier ID moved) `910200000 + design*100 + faction*10 + level`, templates
  `lu-missions:gen:combat:<design>:<faction>:<level>` (1:1). Ships are the faction's stock mission rats chosen by hull
  class from the type's group, filled until the site's summed EHP reaches the median of the level's single-pirate stock
  missions; decor is the exact props of a stock room of the same faction, picked by the room's own keywords (most
  matching props); a room's fallback words (Debris, Cloud, Walkway) count only when no unused room of the faction matches
  its own words, and designs 18-38 skip a room whose props repeat scenery the faction already shows while another matches.
  Destroy targets are group 319 structures with at most 3,500 hit points (shield + armour + hull) below L3 and 25,000
  from L3 (the build fails otherwise; fast row in `luMissionsCombat.test.js`). Known limit: Sansha has 33 stock rooms,
  so four Sansha rooms (Holding Pens, both Fuel Depot rooms, the Hideout Docks) show fallback scenery (debris, clouds),
  some Sansha rooms carry only 4-7 props, and the Sansha Gate Camp's 4 props stand about 48 km from the warp-in.
  Hull classes per level (b31, `ROLE_HULL` in `tools/lu-mission-builder/combatDesigns.js`): L2 heavy = cruiser, L4
  screens alternate frigate/cruiser; L1 brawl sites get a destroyer boss from the faction's own L1 roster (up to 80 % of
  the site's hit points; Sansha has none, frigate boss). Fast row T15 in `luMissionBuilderRosters.test.js`.
  Variety V1 (b31): one site per base, faction, level AND job (`site` = `base:faction:level:job`, 975 sites, same rooms
  Rogue Drones (b31 step 5, owner order 44): `rogue_drones` = faction index 5 (`PIRATE_FACTION_KEYS`/`PIRATE_FACTION_IDS` 500025), IDs
  910200051..910203855 (inside the client stand-in range 910000000-910999999, no client change). Roster = plain mission drones only: profile
  factionID 500025, name ends Alvi/Alvum/Alvior/Alvatis/Alvus (or starts "Alvus "), label not belt "Mining Drone"/CONCORD/hauler, no
  Domination/Dread/Supreme/Elite (`rosters.js`); loot = the profile's `loot_rogue_drone_deadspace`; destroy targets = "Drone Lookout/Battery/
  Barricade/Bunker" structures; the level EHP envelope stays pirate-only (pirate sites byte-identical, pinned by hash in
  luMissionsDrones.test.js). agentIndex keeps the agent's pirate in `pirateKey` plus `droneShare` (percent of its OFFERS, coord Q-D1): 60 in a drone system
  (pirateKeyOf rogue_drones, formerly no offers; 100 when the employer has no pirate), 33 at a mining corporation (1000006/7, 1000055, 1000098,
  1000129), 17 (~1/6) elsewhere, 0 with no pirate; `combatMissions.offer()` rolls `hash32("drone", character, agent, day, n)` per offer and
  picks from the drone or the pirate daily menu (pirate picks untouched). Text dedupe: constant lines in `catalog.textCommon`, briefing =
  offer line with `<br><br>` -> space (combatCatalog.textOf); combat.json 6.2 MB (5.94 MiB), pinned at 6 MiB in `server/tests/luMissionsCombat.test.js`.
  and decor per base so the picker's layout rule is unchanged). Flavour per job (`FLAVOURS`, `flavourOf`, the 3 jobs of a
  base always differ): mixed (roles as written, 4 most used ships), swarm (line -> screen, 6 most used smallest first),
  brawl (line -> heavy, biggest first, L1 destroyer boss); the ship rotation starts at job + base. The commander is the
  strongest ship of its class in the whole roster within 30 % of the site; an empty wave with no fitting ship of its class
  takes the biggest fitting ship of a lighter role. Layouts per level (b31, owner order 52/63, `LEVEL_LAYOUT` +
  `levelLayout` in `combatDesigns.js`): rooms L1 1, L2 1-2, L3 2-3, L4/L5 3 (classic) or 4 (reinforce/trickle; coord Q-C4 = A); waves incl. the commander L1 2, L2 3, L3 3-4, L4 4-5, L5 5. A design with more rooms keeps its last ones;
  one with fewer gets `OUTER_ROOMS` (Approach, Outer Picket, Forward Post) in front, dressed with unused stock scenery of the faction
  (picked after every design room, so design picks do not move; else the design's first room's scenery). Waves of a room
  merge (lightest pair) or split (heaviest) to the count. Patterns (`PATTERNS`, `patternOf`; site field `pattern`; the 3
  jobs of a base always differ; count-preserving): classic (the lower wave count, every later wave on wave_cleared),
  reinforce (the last room's second wave or the commander on a 30 s timer), trickle (every later wave of the last room on
  timers 25 s apart). Only on_load/on_room_active/wave_cleared/timer; timers only in the last room (no onward gate; R17 C2).
  Row T16. A shortfall carries to the next wave and `balanceSite` trims or repeats ships to within
  +/-15 % of the target (sites 85-115 %). Rows T3, T4 (39 distinct fights per faction x level), T6 in
  `luMissionsCombat.test.js`. Briefing bands (b31, `BANDS`/`FACTION_LINES`/`bandOf` in `combatText.js`): local L1-2,
  organised L3, major L4-5, 2 variants (L1/L3/L4 = 0, L2/L5 = 1) adding an opening, a faction line, a stakes line and a
  completion line; `textKey` = `design:job:faction:target-or-item:band:variant` (no runtime change: rows carry the key).
  Titles of bases 0-5 (the 450 v1 IDs) are frozen; bases 6-12 add ": Escalation" (L3) / ": Major Threat" (L4-5). Row T17.
  Placement and wake (followup3, LU 261204.1; `combatCatalog.js`, `luMissions/passiveWake.js`). Each wave's ships stand in 1-3 groups (`WAVE_SPLIT_AT` 8, `WAVE_SPLIT_DEEP_AT` 16) whose centres lie on one ray from the room's warp-in, its heading seeded by the site key (same site, same layout every boot). The opener group is 44-46 km out (`OPENER_MIN_M` 44,000 + `OPENER_SPREAD_M` 2,000); each later group is 10.1-11.8 km past the one before (`GROUP_SPACING_MIN_M` 10,100 + `GROUP_SPACING_SPREAD_M` 1,700) and its ring clears the stock 50 km acquisition floor (`ACQUISITION_FLOOR_M`), so only the opener group is inside it at warp-in. A group's ring is 4 km + 0.6 km x sqrt(ships in that group). A destroy job's `lu-target` stands at the centre of its wave's first group; that ring is at least the structure's static type radius + 3 km (`STRUCTURE_GUARD_CLEARANCE_M`; 10 km radius when the type record has none). Every LU combat NPC spawns with `luPassive` (read like the stock `passive` by `dungeonUniverseSiteService`, but never by `careerLessonRuntime.isPassiveSiteNpc`, so the bounty stays) and its `groupIndex`. A 1 s site pass wakes the group whose ship a player ship is within `WAKE_RANGE_M` (20 km) of; a hit on a group's ship or on the structure it guards wakes that group (called from `npcService` before the passive early return). An NPC with no recorded group is never woken. The engine modules are reached through the named mod API (`modApi.test.js`), not engine paths.
  In-progress missions (b31, R17 C1): a new LU combat mission site keeps its own copy of its waves
  (`spawnState.populationHints`, written in `dungeonRuntime.createInstance`), so later catalog changes never reshape a live
  site. At boot `combatReseed.js` purges every active pre-b31 LU combat mission site without that copy whose objective
  is not done and rebuilds it at once through `agentMissionRuntime.rebuildAcceptedMissionSite` (the accept-time site
  creation; the new instance ID is saved on the record), from wave 1 on the current catalog; the mission record (stored
  pay, cargo, target) stays; wrecks and cans of the old site are lost. INFO line `[LuMissions] combat re-seed (b31): N ... reset
  to wave 1, M kept`. Idempotent. Runs from `bootstrap.js` right after `startTCPServer` (the site runtime sync's
  instance-removed listener must exist to despawn stored NPCs/wrecks), before any session can log in, and whether or not
  LU combat missions are switched on. The copy (built by `buildMissionPopulationHintsSnapshot`, the template path's full
  hints) freezes waves, props, completion and the fetch objective, NOT rooms and gates (those still come from the live
  template): a later bundle that changes a site's ROOMS needs a re-seed again. Size: the copy is ~38 KB per site on
  average, 97 KB at most (L4/L5 swarm), stored on the instance row and rewritten with each wave-state change, only while
  the mission's site is live.
  Combat pay is minted by the stock reward path, not escrowed from faction cash (no refusal fallback).
  `combatCatalog.js` expands rows into shells and templates per call (deterministic).

Rogue Drones offer share (`droneShare`, `agentIndex.js`; mining corporations = `MINING_CORPORATION_IDS`):

| Agent's employer / system | Share of offers that are drone missions |
| --- | --- |
| Drone system (`pirateKeyOf` = rogue_drones) | 60 % |
| Mining corporation (1000006, 1000007, 1000055, 1000098, 1000129), outside drone systems | 33 % |
| Drone system whose employer faction has no mapped pirate | 100 % (formerly no offers) |
| Anywhere else with a pirate | 17 % (about 1 in 6) |
| No pirate (outside drone systems) | 0 % |

- **Registration:** always, whatever the switches (`_secondary/luMissionsContent`, content kind `combat`); templates are
  answered through the sample registry's `gen:` delegation (no stock edit).
- **Jobs:** clear = default completion; destroy = `killableStructure` `lu-target` + `objective_target_destroyed`;
  recover = stock `container_on_trigger_kill` on the commander + `killMission.objectiveTypeID`.
- **Pay:** `LU_LEVEL_PAY` in `tools/lu-mission-builder/pay.js` (b31, owner order 54): L1 = the median of the stock
  security missions (pack binding rewards + stock `selectFallbacks`), L2-L5 = 130k/120k/200 LP, 380k/350k/550,
  1.0M/0.9M/1,500, 2.6M/2.4M/4,000 (ISK/bonus/base LP; window 120 min at L2, 360 above). The stock median of every
  level stays in the catalog as `pay[level].stock` (build report shows both). Each offer authors ISK and bonus (>= 1 ISK) and `bonusTimeInterval`, and fixed
  LP = round(base LP x max(0.1, 1.6288 - security) x Division Connections x percent), one rounding after the percent (modApi `standingRuntime`).
- **Global mission pay (+810, go1q 67d, 6 Dec 2026):** the global catalog authors the ISK legs only (level pay x the site
  difficulty ratio). LP is neither a shell field nor a generator output: the stock runtime pays
  `catalog.pay[level].baseLP` x max(0.1, 1.6288 - displayed system security) x Division Connections for every chain
  part, offer or continuation, through `agentMissionRuntime.buildMissionRewards` ->
  `_secondary/luMissions/globalMissionPay.js` (`baseLoyaltyPointsFor(contentID)`, the same parsed catalog). The offered
  record stores that LP and the settlement pays the stored record, so parts 1-3 follow the same rule; a missing/broken
  catalog answers 0 and the stock pay path stays. Pinned by `luMissionsCombatGlobalOffers.test.js` R4/R10 (1.0 and 0.1
  security agents, parts 1 and 2).
- **Stock line:** `missionAuthority.isRetiredOrdinaryEncounterMissionForAgent` returns false for the LU range
  (otherwise stock drops an LU encounter at an ordinary Security agent as retired). [PORTING.md](../../PORTING.md#lu-hunks-in-stock-mission-code-check-at-every-port).
- **Second stock hunk (#572):** `agentMissionRuntime.buildAcceptedConversation` (one import + three lines): right after Accept an LU
  mission answers with its own accepted line; a stock mission keeps stock order (control test in `luMissionsCombatFlow.test.js`).
- **Third stock hunk (go1q 67d):** `agentMissionRuntime.buildMissionRewards` (one helper + one LP branch + two guards): a
  global LU mission (content ID in the block-2/3 ranges, no fixed LP) is paid its catalog base LP with the stock
  security/Connections multipliers. Guarded by `isLuExternalMissionID` and a try/catch; every other mission keeps stock
  pay. Re-check at every port.
- **Pinned IDs:** `tools/lu-mission-builder/buildCombat.js` refuses a rebuild that changes or drops a committed content ID (design position,
  job, faction, level, target, item) unless `--accept-changes`, like `buildMining.js`; unit test `pinned IDs` in `luMissionsCombat.test.js`.
  `--accept-changes` is for retiring or adding, never for re-mapping: a content ID keeps its meaning for ever (a held mission or its recover job would turn into another mission), so a changed design takes a NEW ID and the old ID is retired, not reused. The same rule holds for mining.
  There is no separate retired list: IDs are never removed while the guard holds, and a kind that cannot load keeps placeholder shells.
- **World clock and faults (all generated kinds):** combat, mining and station-courier menus change with the world day
  (`livingSimClock.simNow()`), not the wall clock. A kind whose catalog is missing or faults at boot registers placeholder
  shells for its whole fixed ID plan (`fallbackShells`: combat 1,170 (39 designs x 6 pirate factions x 5 levels, `combatCatalog.js` `placeholderShells`), mining 160) so accepted missions survive the stock
  reconcile; ERROR log and `PLACEHOLDERS=` on the `[LuMissions] content registered` line; no offers or sites until fixed.
- **Monitor:** `luMissions.generators.combat` and `luMissions.generators.combatGlobal` {registered, offerable, offers, sharePercent, offerFaults, unavailable, enabled, setting, accepted, quits, completed} and
  `luMissions.boot`. The `accepted`/`quits`/`completed` counters of combat, mining and the station courier are a lower bound: per process, capped at
  10,000 entries, reset at every restart. **Staff lever (test worlds):** `/lumission clear <agentID>` (same lever gate as the b26 kit).
- **Tests:** `luMissionsCombat.test.js` (catalog, templates, generator, pay, freshness), `luMissionsCombatStock.test.js`
  (template routing, retired guard, pay vs real stock in the world lane), `luMissionsCombatWorld.test.js` (world lane).

## Known gaps and bugs.

| Gap or issue | Evidence | Can a player notice? |
| --- | --- | --- |
| Fresh Battlefield and simulated battles are not shipped enabled content | `server/src/gameStore/data/liveEventDefinitions/data.json` (battlefield definition, `enabled: false` at line 71) disables the battlefield definition; `server/src/space/liveEvents/liveEventRuntime.js` registers only noop and industrial mining handlers. Accepted type names are in `liveEventCatalog.js`. | Yes. A type name or disabled definition does not produce an encounter. |
| Mining-event aftermath/cooldown metadata does not create the advertised waiting phases | `server/src/gameStore/data/liveEventDefinitions/data.json` authors the fields. `server/src/space/liveEvents/industrialMiningEventHandler.js` moves resolving/aftermath directly to cleanup; one later path can finish immediately (line cite removed). `liveEventRuntime.js` fills a producer deficit without a cooldown check. | Potentially. Source inference: a replacement can be scheduled on the next producer check; do not promise an hour between operations. No runtime reproduction was attempted. |
| Mining-event dynamic-object limit is metadata, while ship limit is enforced | Definition at `server/src/gameStore/data/liveEventDefinitions/data.json`; handler reads/enforces physical ships at `industrialMiningEventHandler.js`. | No direct failure demonstrated. Documentation must not present the authored object number as a proven runtime object budget. |
| Drone recall and post-warp drone checks remain known baseline reds | [#349](https://github.com/Clogs/living-universe-dac/issues/349), [#350](https://github.com/Clogs/living-universe-dac/issues/350) record failures on the pinned dev and this baseline. | Player impact is unclassified in the issues. These are existing reports, not tests run by this helper. |
| Additional world tests have matching failures on pinned dev and baseline | [#351](https://github.com/Clogs/living-universe-dac/issues/351) lists watched home duty, travel, flight, escort, crystal mining and pirate scenarios. | Some scenarios concern visible behavior, but the issue does not establish a product cause for every failure. Do not convert matching baseline failures into a claim of a fixed feature. |

## For agents.

| Entry point | Connections and boundaries |
| --- | --- |
| `server/bootstrap.js` live-event startup; `space/liveEvents/liveEventRuntime.js:getDefaultRuntime`, `start`, `scheduleEvent`, `LiveEventRuntime.runDueWork` | Catalog → durable state → keyed deadlines → registered handler. Bootstrap passes the space runtime only when the feature is enabled. |
| `space/liveEvents/industrialMiningEventHandler.js:createIndustrialMiningEventHandler` | Finite persisted mining, scene observation, managed mining fleet and shared physical reservation. It owns event progression, not a second mining simulation. |
| `services/chat/commands/livingUniverse.js:handleLiveEventCommand`; `space/liveEvents/liveEventOperator.js:executeOperatorCommand` | Role guard before operator dispatch. Other LU command handlers route to their existing area owners. |
| `_secondary/chat/chatRuntime.js:upsertSyntheticLocalMembers`, `syncSyntheticLocalMembers`, `broadcastSyntheticLocalMessage` | Source-owned synthetic presence and normal channel/backlog events. Delayed Local is filtered in the chat owner. |
| `services/character/charMgrService.js:resolvePublicCharacterRecord`, `mergeOwnedIndustrialCrewContacts`; `_other/searchService.js:searchSyntheticPilots` | Uses registration seams for synthetic identity. Avoid importing a full LU runtime from ordinary character queries. |
| `space/combat/killmailTracker.js` faction-standing hook; `services/character/factionKillStandingRuntime.js:recordNpcFactionStandingLoss`, `recordNpcFactionStandingGains` | Resolves an actual player before writes; uses the standing owner and authored enemy relations. |
| `space/npc/nativeNpcWreckService.js` native destruction; `space/wreckUtils.js:resolveEntityWreckType` | Drops and cargo, encounter scope, durable mining transfer and LU capsuleer outcome intake. The loss/capsule page owns the full destruction story. |
| `services/dungeon/dungeonSiteSpawnPolicy.js:buildRuntimeSystemPolicyContext`, `evaluateSiteSpawnPolicy`; `dungeonUniverseRuntime.js` desired-site readers | Security, local faction, wormhole authority, sovereignty owners and mining owner APIs. No world/database inspection is necessary to read these contracts. |
| `_secondary/imperialProcession.js:createImperialProcession` → `tickScene` | Explicit injected dependencies; only Amarr; generated doctrine roster and ordinary damage application for retaliation. |
| `modApi.js`; `extensions/points.js`; `secondaryServiceLoader.js:loadSecondaryServices` | Named domains and declared synchronous owner events; bounded callbacks and cleanup on failed initialization. |
| `_secondary/express/webCallAuthorization.js:authorizeWebCall` | Declarative service/method policies, authenticated account, selected character, current fleet/handle ownership and explicit confirmation where declared. |

Guarding sources, read but **not run**:

- `server/tests/liveEventCatalog.test.js`, `liveEventRuntime.test.js`, `liveEventState.test.js`: validation, caps, deadlines, illegal transitions, missing handlers, retries, producer scheduling, retention and copied state.
- `server/tests/imperialProcession.test.js`: audience lifecycle, timing, retaliation, formation, no-lock expectation and authored roster. Some cases have world/data gates.
- `server/tests/dungeonAuthorityCacheOwnership.test.js`, `dungeonDestroyLookupCost.test.js`: copied/immutable authority records, indexed encounter membership and destroy-hook lookup work.
- Assigned test tools declare lane membership and results; they were source-read, not invoked. The verify-classifier shim and trajectory fixture were resolved to concrete purposes.

Binding/reference documents:

- Root `AGENTS.md`, `CONTRIBUTING.md`, `CONTEXT.md`, `docs/README.md` and `docs/WORK-TRACKING.md` govern repository work and evidence claims.
- `docs/MOD-API.md`, `docs/WEB-CALL-POLICY.md`, the bridge contract JSON and the executable policies describe integration ownership.
- `docs/changelog/evejs-261115.2.md` describes the port onto the current stock base; `docs/changelog/evejs-261108.1.md` the one before. Older release deep dives and archived plans are historical context.

## Docs that disagree with code.

| Document and claim | What the baseline does | Source |
| --- | --- | --- |
| Source documentation in `_secondary/imperialProcession.js` (still present 23 Nov 2026: "every player sharing the grid is locked by every hull") and the doctrine profile description: the parade locks nearby players and “never fires”. The comments are the wrong part; the guide page follows the tick code | Current tick code has no lock sweep. The existing test expects no locks. Fresh aggression can trigger the separate scripted retaliation effect and damage. Fits remain unarmed. | `server/src/_secondary/imperialProcession.js`; `server/tests/imperialProcession.test.js`; `server/src/space/npc/governance/imperialProcessionDoctrineCatalog.js` |

The live-event catalog's unused aftermath/cooldown/object-limit fields are also easy to mistake for implemented behavior. They are data-to-runtime mismatches, described under Known gaps and bugs, rather than confirmed promises in a guide.

