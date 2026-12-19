# LU Pilots - agent guide

Status: written 19 Dec 2026, checked against LU 261219.1. Audience: coding agents and developers who change the
Living Universe AI pilot population: the population runtime, pilot identity, flights and their phases, gate/warp travel,
worker flee/shelter, Incursion avoidance, the danger map, departures, solo pilots and the solo split. Read this before
touching any file in section 1.

Tags: **V** = read in code at LU 261219.1, cited as `file:line`; **I** = inferred (reason given). Line numbers drift:
search by function name first, use the number only as a hint. Short names:
`AT/` = `server/src/space/npc/ambientTraffic/`, `SEC/` = `server/src/_secondary/`, `GS/` = `server/src/gameStore/`,
`R` = `AT/livingUniverseRuntime.js`, `XEVE` = `server/src/config/schema/xeve.js`.

Not in this guide (other areas, link only): faction/corp allocation, territories and hull ladders ([LU Factions](LU-FACTIONS-AGENT-GUIDE.md));
what happens to a pilot after its hull dies ([LU Combat](LU-COMBAT-AGENT-GUIDE.md) section 4.6); combat, police and hunts (combat guide); saves and tick budgets ([LU Perf](LU-PERF-AGENT-GUIDE.md)); the corp
combat-op hulls (see the [LU Corp agent guide](LU-CORP-AGENT-GUIDE.md)).

## 0. Rules before you edit

1. **`pilotBrain` is not the brain of LU ambient pilots.** `SEC/pilotBrain/` runs modules and an escape warp only for
   corp combat-op hulls: `isPilotBrainHull` needs `nativeNpc`, `npcDoctrineID`, `pilotBrainHull === true` and an enabled
   operator kind (V `SEC/pilotBrain/pilotBrain.js:784-789`); the only setter of `pilotBrainHull` is
   `SEC/playerCorporations/playerCorpCombatSquads.js:452` (and :1513), the only `enable` call is
   `SEC/playerCorporations/coreBridge.js:41` (V). Ambient haulers and miners flee through `AT/livingFlightEscape.js`
   (section 4.4). No file under `AT/` requires pilotBrain (V `git grep -l pilotBrain -- AT/`: 0 files).
2. **`R` is one 20,297-line closure** (V `wc -l`). `createLivingUniverseRuntime` is one factory; every helper shares its
   state. Keep changes local, add a test that fails on the old code, and do not trust line numbers in old comments
   (V `AT/livingModules/livingUniverse.js:29` still says "8,000 lines"; `R:1419` says the population key has "minValue 1", the schema says 1000).
3. **Persistence goes through `markFlightDirty` / `markActorDirty` and `persistState`** (V `R:1054`, `R:1084`,
   `R:16149`). A field you add to a flight or actor is saved only if the row is marked dirty after the change. Saved data
   must be JSON-safe (I: rows are written as JSON documents by `GS/splitStorage.js`).
4. **A torn save must never become a default world.** `readState` throws `LIVING_UNIVERSE_ROW_SPLIT_TORN` and nothing is
   written (V `AT/livingUniverseState.js:46-53`, `GS/splitStorage.js:1485-1489`, fail-closed branch :1873-1896). Never add a
   fallback that loads defaults on a read error.
5. **Numbering is load-bearing.** Flight and actor ids come from counters in `mintPlannedFlight` (V `R:2295`); the
   pilot's characterID is `2,120,000,000 + actor number` (V `AT/livingUniversePilotDirectory.js:20`, `:96-99`). Do not
   renumber, reorder plan output, or reuse numbers: identities, Local and ledgers key on them.
6. **Loss booking runs before the combat pin, on purpose** (V `R:14261-14266`). A kill must never be deferred by a
   fight hold. Do not move `handleLoss` below `holdFlightForCombat`.
7. **A stored native hull row is never booked as a loss** from flight loss accounting: a missing scene entity whose
   store row still exists is a surviving projection (V `AT/livingFlightLossRecovery.js:10-17`, `:68-75`). Anything that
   removes a hull from a scene without cascading its rows breaks this assumption (flaw PL-01).
8. **Observed flights come first.** Flights in a system with a player run in their own lane before the due queue
   (V `R:17159` onward, section 3). A change that makes an observed tick expensive costs the player's frame time.
9. **Runtime-only maps must be forgotten when a flight retires.** `removeFlightFromSchedule` is the place
   (V `R:16334-16345`). The worker-escape and pilot-log forget hooks are not called there today (flaw PL-05).
10. Check section 10 for flaws in the code you touch, and add a test that FAILS on the old code before you fix one.

## 1. Module map (V `wc -l` at LU 261219.1)

### 1.1 Population runtime and start-up
| File | Lines | Job |
|---|---|---|
| `R` | 20297 | Factory `createLivingUniverseRuntime` (:252), singleton getter `getDefaultLivingUniverseRuntime` (:20201). State, schedule, flights, persistence batch, start-up, resize, reset. |
| `AT/livingModules/livingUniverse.js` | 180 | Host descriptor: gate `livingUniverseEnabled`, order 40, 1000 ms; stages capsuleers -> flights -> hostility -> droneEngagement -> pilotPresence -> expeditions -> hunterIntel (V :56-62, :108-144). |
| `AT/livingModuleHost.js`, `AT/livingModuleClamps.js` | 1238, 583 | Module host with error isolation; every clamp declaration in one file (V clamps header :1-28). |
| `AT/livingBootStart.js` | 216 | Builds the population before the listener opens (I: `beforeListen`, called from `server/src/network/tcp/index.js`; reader cite :653-654, not re-read). |
| `AT/livingSavedWorldGuard.js` | 68 | `assertWorldMayBeBuilt` :55-66: refuses a rebuild beside a ledger that went through genesis (V). |
| `AT/livingTerritorialPopulation.js` | 1464 | Startup population prep and the `runFlight` wrapper; faction seam (I: reader; faction area owns it). |
| `AT/livingSimClock.js`, `AT/livingSimWarp.js` | 250, 288 | World clock = wall time + offset; off-grid time warp for test worlds only (I: headers per reader). |
| `AT/livingPresence.js` | 240 | Who becomes a real ship near a player first; retry and hold timers; runtime memory only (V header :3-12; `SPAWN_BUDGET_MS` 8 :19, `HOLD_MAX_MS` 90 s :24). |

### 1.2 Identity
| File | Lines | Job |
|---|---|---|
| `AT/livingUniversePilotDirectory.js` | 684 | Stable pilot identity (name, gender, portrait, employer) and an in-memory directory of synthetic pilot records for Local and station guests (V constants :17-27, `getActorNumber` :96-99). |

### 1.3 Flights, travel and solo pilots
| File | Lines | Job |
|---|---|---|
| `SEC/livingGateTravel/index.js` | 177 | Jump-in placement, jump cloak, burn-to-gate (I: reader; :98-112 read). |
| `SEC/livingWarpLog.js` | 47 | One `[LivingWarp]` line per LU warp (I: reader). |
| `SEC/livingWorkerMovement/modeFlips.js` | 67 | `[LivingMinerFlip]` diagnostic (I: reader). |
| `SEC/routeGeometry/routeGeometry.js` | 138 | Gate-position cache and route leg distances (I: reader). |
| `SEC/soloPilots.js` | 114 | Pure solo helpers (`splitPacks`, hull odds) (I: reader). |
| `SEC/soloSplit/index.js`, `planner.js` | 555, 525 | Split docked wings into solos / merge solos back, saved worlds (V pause-on-failure :212-233). |
| `AT/livingModules/soloSplit.js` | 27 | Descriptor: gate `livingUniverseSoloSplitEnabled`, order 46, every 30 s (V :15-20). |

### 1.4 Danger, flee, departures, loss
| File | Lines | Job |
|---|---|---|
| `AT/livingFlightEscape.js` | 555 | Worker flee ladder for network/duty flights (V constants :32-53). |
| `AT/livingWorkerEscape.js` | 173 | Memory-only side maps for the ladder (requests, avoids, sheltered, help filed); `AVOID_GATE_MS` 10 min :14, `MAX_TRACKED` 4000 :16 (V). |
| `AT/livingMissionEscape.js` | 275 | Same ladder for mission-journey flights (I: header only). |
| `SEC/livingDangerMap/index.js`, `server.js` | 472, 21 | Per-faction red systems, blocked (Incursion) systems, `planRoute`, `pickMiningSystem` (V constants :20-29). |
| `SEC/livingIncursionAvoid/index.js`, `gateDecision.js`, `server.js` | 128, 43, 36 | Blocked-system set from live Incursions; gate decision go/back/dock/hold (V server.js :15-25). |
| `SEC/livingDepartures.js` | 100 | Keeps a leaving hull visible 3 s (gate) / 4 s (dock) (V :16-17, release :72-80). |
| `SEC/securityStandbyRecovery.js` | 77 | "security_rearm" journey: dock, rearm, clear journey hulls (I: reader). |
| `SEC/livingPilotLog/livingPilotLog.js` | 152 | `[LivingPilot]` lines with scope gate, dedupe, per-minute cap (V forget/flush :142-150). |
| `AT/livingFlightLossRecovery.js` | 199 | `handleLoss` :57: physical flight loss booking (V :57-172). |
| `SEC/pilotBrain/pilotBrain.js`, `engineBinding.js` | 1318, 104 | Corp combat-op hull modules + escape (rule 1). Corp-owned; documented here only to stop the mix-up. |

## 2. Data model and persistence

- **Table** `npcRuntimeState`; legacy single-blob path `/livingUniverse`; row-split manifest `/livingUniverseStorageV2` with
  rows `/livingUniverse<Name>V2` for meta, actors, flights, encounters, retirements, offgrid kills, roaming, territories,
  population, ship losses, curse sites, pirate supply/home; cold sibling rows `/livingUniverseActorsColdV1` and
  `/livingUniverseFlightsColdV1` for big actor/flight fields (V `AT/livingUniverseStorage.js:8-10`, :44-60, :85, :101;
  storage schema 6, legacy 2-5, V :23-24).
- **Versions** live in `AT/livingUniverseCompatibility.json` (`populationRevision` 21 is read at `R:322`, V). A non-empty save
  with another revision or territory version refuses to start (V `AT/livingTerritorialPopulation.js:1453-1457`).
- **Actor** = one pilot: `actorID` `living_actor_NNNN`, `pilot` identity object, `liveEntityID` (0 when virtual), loss
  counters `losses`, `replacementCount`, `lastRecordedLossEntityID` (V `AT/livingFlightLossRecovery.js:108-120`).
- **Flight** = one wing or solo: `flightID`, `phase`, `nextTransitionAtMs`, `materialized`, route cursor, `entityIDs`,
  `lastError`, `lastTransitionReason` (V `R:16979-16984`, `AT/livingFlightLossRecovery.js:163-170`). Flee fields `flee`,
  `fleeShelter`, `fleeCelestials` are saved on the flight (I: reader B, `livingFlightEscape.js:146`, :264-267, :347-349).
- **Memory only, rebuilt or lost at restart:** pilot directory, presence retry maps (V `livingPresence.js:10-12`),
  worker-escape maps (avoid-gate, sheltered, help filed), danger map reds, Incursion blocked set (rebuilt at boot,
  V `SEC/livingIncursionAvoid/server.js` service build), pilot-brain escape records, departure holds.

### 2.1 Save path (V `R:16149-16168`, `GS/splitStorage.js`)
1. `persistState(nowMs, force)` returns at once when nothing is dirty, or when the save interval or the retry gap after a
   failure has not passed (V `R:16152-16158`).
2. It builds a batch from the dirty sets (`buildPersistenceBatch` `R:1172`), forces the meta row, and calls
   `livingStateStore.writeState` (V `R:16162-16167`).
3. `splitStorage.writeState` refuses a torn snapshot (V :1485-1489). Write order (full rewrite vs delta), journal and on-disk commit order: [LU Perf](LU-PERF-AGENT-GUIDE.md) section 2.3.
4. Save interval: `min(30 s, max(5 s, ceil(actors/1000) x 5 s))` (V `getPersistenceIntervalMs` `R:1431-1439`, constants :367-368).
5. Failures: rows rolled back from the journal on an invalid snapshot; repeated failures log `HEALTH: LU is NOT SAVING`
   (I: reader A, `R:16254` onward, `recordPersistFailure`).

### 2.2 Read path
- Torn, newer-build and "manifest incomplete" handling: [LU Perf](LU-PERF-AGENT-GUIDE.md) section 2.4. Pilot-side consequence: only the saved-world guard stops a rebuild, and only when corporation stock is on and genesis is complete (V `R:15576-15586`, flaw PL-02).

## 3. What runs when

- **Module host, every 1000 ms**, order 40 (V `AT/livingModules/livingUniverse.js:57-62`). The flights stage is skipped
  when the economy reports event production paused, or when that key is not in the pass (V :75, :113).
- **Flights are on deadline queues**, not a per-ship tick: `flightDeadlineQueue` and `replacementFreightDeadlineQueue`
  (V `R:917-918`). A physical or materialized flight wakes at most 1 s later; a virtual one at its
  `nextTransitionAtMs` (V `getFlightWakeAtMs` `R:16410-16416`, `scheduleFlight` :16418-16431).
- **Per pass order** in `runMiningScheduledFlights` (`R:17159`): observed lane first (systems with players, own time
  budget `livingUniverseObservedFlightBudgetMs`, carry-over limit 4096 `R:954` V), overdue encounter journeys, then the due
  loop capped by `livingUniverseMaxDueFlightsPerTick` and a time budget (I: reader A, `R:17160-17262`).
- **Solo split**: every 30 s, order 46 (V `AT/livingModules/soloSplit.js:19-20`).
- **Danger map**: sweep at most every 60 s, at most 50 route searches per 1 s window (V `SEC/livingDangerMap/index.js:21-24`).
- **Incursion avoid**: rebuilt at boot and on each Incursion lifecycle change, never per tick (V `SEC/livingIncursionAvoid/server.js:29-32`;
  schema text "Takes effect at the next Incursion change or restart", V `XEVE:1665-1672`).
- **Departures**: unref'd `setTimeout` per held hull, 3 s / 4 s (V `SEC/livingDepartures.js:16-17`).
- **Save**: `persistState` at pass close (V `closePass` `R:18362`, call :18382).

## 4. Main flows

### 4.1 Start-up
`livingBootStart.beforeListen` slices `initialize` before the listener opens (I: reader). `prepareStartup` (V `R:15561`):
routes -> load (`readState`) -> saved-world guard (V :15576-15586) -> retirement history -> population build -> native
returns -> completion. The population build reuses the saved state when it matches the target exactly, re-plans when it is
reusable, else builds a new plan; only a `fresh-install` gets the genesis solo share (I: reader A, `R:15622-15700`).
Live resize refuses a lower count (applies at next start) and refuses while an economy pulse runs (I: reader A,
`R:19264-19274`; same text in technical reference 10).

### 4.2 Phases (V `R:428-462`)
Virtual: `docked`, `virtual_departure`, `virtual_transit`, `virtual_crossing`, `virtual_station_approach`,
`virtual_duty_departure`, `virtual_duty_return`, `duty`. Physical (`PHYSICAL_PHASES`): `station_departure`, `aligning`,
`gate_arrival`, `warping_to_gate`, `warping_across_system`, `warping_to_station`, `warping_to_duty`, `duty_live`,
`returning_to_station`, `gate_dwell`, `station_dwell`.

### 4.3 One flight tick (V `R:16901`, `R:16926`, :16976-17012)
`processScheduledFlight` -> `processTerritorialFlight`: mining/recovery/hunt/journey holds first, then route lookup
(`ROUTE_NOT_FOUND` -> retry in 10 s, V :16979-16984), threatened-defender hold, then `tickPhysical` when materialized or
in a physical phase, else `tickVirtual` (V :16992-17000). A throw sets `lastError`, retries in 10 s and logs a warning
(V :17001-17005). A change of the presence key marks the crew for directory sync (V :17006-17011); then `scheduleFlight`.

- **Virtual tick** (`tickNativeVirtual` `R:14499`): a docked flight passes departure holds (avoid-gate, Incursion, stock,
  danger, economy ...) then departs (physical when a player is in the system); `advanceNetwork` (`R:11137`) moves the
  route cursor, rolls a 5-10 s post-jump delay (V `R:389-390`) and enters `virtual_transit`; `settleAtStation`
  (`R:11184`) ends a trip (I: reader A for the hold order).
- **Physical tick** (`tickNativePhysical` `R:14248`): `handleLoss` first (V :14264), mining cargo capture at duty end,
  worker escape (`flightEscape.physical`, V :14280) and fighter escape, then combat pin, then phase moves: dwell at a gate
  or station 8 s (V `R:370-371`), a warp past 120 s is re-planned (V `WARP_TIMEOUT_MS` `R:391`).

### 4.4 Worker flee ladder (`AT/livingFlightEscape.js`)
- Families: hauler, miner, convoy, shuttle, courier, salvage, mining_support, salvager (V :32).
- Trigger: shot within 60 s (V `SHOT_GRACE_MS` :33), or an `escape()` request, or a high-sec lock within 30 km
  (V `PREPARE_RADIUS_METERS` :49). A hull that fired in the last 60 s may not jump or dock (V `WEAPONS_TIMER_MS` :34).
- Order (V header :6-15, ladder :413-466; matches player guide 40): jump back through a nearby arrival gate (15 km reach,
  V :51) -> jump through the exit gate (2.5 km reach, V :47) -> dock within 10 km (V :37) -> shelter docked -> disruptor:
  burn out / scram: stay -> warp to a station or a planet/moon/belt not used in the last 10 min (V :35-36).
- Shelter release: when the player leaves the system, or the attackers are gone, with a 60 s fallback wake
  (V `SHELTER_FALLBACK_MS` :43). After a gate escape the system is avoided 10 min unless homebound
  (V `AT/livingWorkerEscape.js:14`; home-wins check `avoidBlocks`, `AT/livingFlightEscape.js:153-154`).
- Mission journeys use the copy in `AT/livingMissionEscape.js` (flaw PL-12).

### 4.5 Danger map and Incursion avoid (`SEC/livingDangerMap/index.js`)
- An attack turns a system red for that faction for 30 min (V `RED_MS` :20). Incursion systems are blocked for everyone.
- `planRoute`: blocked destination -> wait docked, recheck every 5 min (V :29, :289); detour by bounded search when the
  route crosses red/blocked systems; over the search cap the normal route returns with `capped` (V comment :278-279).
  Help calls and police to a player are exempt from blocks (I: reader B; schema text V `XEVE:1670-1672`).
- Without a faction the interior check is skipped (V :299-300); callers with faction 0 must check blocks themselves.
- Miners: never pick a blocked system; if all are red for 2 h, mine the least recently attacked (V `ALL_RED_MINE_MS` :22).
- At a gate: `decideAtGate` returns go / back / dock / hold; direction is set, never toggled (I: reader B, gateDecision.js:21-35).

### 4.6 Departures (`SEC/livingDepartures.js`)
A gate jump keeps the old hull on grid 3 s with the jump effect, a dock 4 s (V :16-17). `release` removes the hull only if
it is still the same scene object and the NPC service already marked it destroyed (V :72-80).

### 4.7 Flight loss accounting (`AT/livingFlightLossRecovery.js:57-172`, V)
1. Hulls missing from the scene: with a stored hull row -> watched 10 min, logged once, never booked (V :17, :68-70);
   without -> loss candidates (V :71-81).
2. Evidence gate: every candidate needs a capsuleer destruction outcome (`confirmedLoss`, V `R:11485-11489`); else
   `lastError = "PHYSICAL_LOSS_EVIDENCE_PENDING"`, retry in 60 s (V :82-87).
3. Per actor: log `[LivingFlightLoss]`, `losses`/`replacementCount` +1 (not for group recovery), consume kill credit,
   `recordShipDestruction` (hand-off to capsuleer recovery, V `R:7991-7999`), then `lastRecordedLossEntityID`
   (V :105-120).
4. Group effects: hauler loss notifies the economy, mining manifest marked lost, salvage opportunity, replacement demand
   (V :97-104, :126-131).
5. Then: group recovery keeps survivors (V :134-145); a combat pin holds the flight (V :151-155); else the flight goes back
   to route start, `docked`, `nextTransitionAtMs = now + replacement delay`, `lastError = SHIP_LOSS:n` (V :157-172).

### 4.8 Solo pilots and solo split
New worlds are cut to `livingUniverseSoloPilotPercent` at creation (V key `XEVE:4015`, default 50, max 50). Saved worlds are
moved toward it by the solo split: idle docked hauler/miner wings split into one-ship flights or merge back, at most
`livingUniverseSoloSplitMaxPerPulse` changes per 30 s tick (V `XEVE:4028`, `:4039`). Changed rows carry `soloSplitHeld`
until their save is durable (I: reader A). Any apply error pauses the module until restart, by design (V
`SEC/soloSplit/index.js:212-216`).

## 5. Money and item moves

- None in flight travel, flee, danger map, Incursion avoid, departures, pilot log or solo split (V: no wallet or item calls
  found in the files of section 1.3/1.4; I for solo split beyond the read lines).
- Loss path only: `handleLoss` consumes kill credit, then books the loss through `recordShipDestruction`; the replacement
  hull/fit and any ISK effects belong to capsuleer recovery and the economy (V `AT/livingFlightLossRecovery.js:113-131`,
  `R:7991-8002`). Order: counters and kill credit happen **before** the booking; `lastRecordedLossEntityID` **after** it
  (V :109-120). See flaw PL-03.

## 6. Switches (default at LU 261219.1)

| Key | Default | Schema line | Live / restart |
|---|---|---|---|
| `livingUniverseEnabled` | true | `XEVE:465` | gate (I) |
| `livingUniversePopulationSize` | 10000 (1000-5000 step 1000, 10000, 15000, 20000) | `XEVE:1184-1197` | restart for the key (Monitor `applies: "restart"`, `SEC/luMonitor/featureSettings.js:46`); a live RAISE only via `/population load <n>` or the Monitor Server tab (V `server/src/services/chat/commands/livingUniverse.js:350`, `SEC/luMonitor/server.js:5219`); a lower count waits for the next start |
| `livingUniverseSoloPilotPercent` | 50 (0-50) | `XEVE:4015` | live: a new world is cut to it (V `R:15674-15676`), a saved world moves toward it through the solo split (section 4.8; Monitor `applies: "live"`, V `SEC/luMonitor/featureSettings.js:49-51`) |
| `livingUniverseSoloSplitEnabled` | true | `XEVE:4028` | module gate (I) |
| `livingUniverseSoloSplitMaxPerPulse` | 2 (1-10) | `XEVE:4039` | I |
| `livingUniverseNoobMinersEnabled` | true | `XEVE:4052` | I |
| `livingUniverseSoloHaulerLandingEnabled` | true | `XEVE:4063` | I |
| `livingUniverseIncursionAvoidEnabled` | true | `XEVE:1665` | next Incursion change or restart (V schema text) |
| `livingHelpCallTrueSpeedEnabled` | true | `XEVE:1825` | see combat docs |
| Scheduler clamps: `livingUniverseSchedulerBudgetMs` 8, `...ObservedFlightBudgetMs` 10, `...TickSliceMs` 10, `...GenesisSliceMs` 250, `...FlightBudgetPerThousandMs` 15, `...MaxDueFlightsPerTick` 64, `...PilotSyncBatchSize` 128, `...MaterializationsPerTick` 6 | as listed | `AT/livingModuleClamps.js:103-185` (V) | live (V; budgets, ranges and why: [LU Perf](LU-PERF-AGENT-GUIDE.md) section 6) |
| Travel clamps: `livingUniverseDockedDwellSeconds` 180, `...DutyDwellSeconds` 300, `...VirtualTransitSeconds` 18, `...VirtualSystemDwellSeconds` 25, `...ReplacementDelaySeconds` 300 | as listed | `AT/livingModuleClamps.js:221-249` (V) | as above |
| `pilotBrainEnabled`, `playerCorpOpHullEscapeEnabled` | true | `XEVE:4117`, `XEVE:4206` | corp hulls only; Monitor shows restart, read-only (V `SEC/luMonitor/featureSettings.js:102`, :118-119) |
| env `LU_PILOT_LOG_ALL=1` | off | - | logs every pilot line (I: reader B) |

There is no switch for the worker flee ladder, the danger map, departures or the pilot log (I: reader B key search;
consistent with the schema keys above). Fixed constants (code change only): red 30 min, all-red mining 2 h, blocked
recheck 5 min (V danger map :20-29); avoid-gate 10 min (V worker escape :14); shot grace and weapons timer 60 s (V flight
escape :33-34); stored-hull watch 10 min (V loss :17).

## 7. Invariants

1. A torn or newer-build save never yields a default world and is never written over (V section 2.2).
2. A stored native hull row is never booked as a loss (V `AT/livingFlightLossRecovery.js:10-17`).
3. Loss booking precedes the combat pin (V `R:14261-14266`).
4. Observed flights tick before the due queue (I: reader A; V carry limit `R:954`).
5. Pilot ids are base + actor number; numbers are never reused (V `livingUniversePilotDirectory.js:20`, :96-99).
6. Departures only remove a hull the NPC service has let go of (V `SEC/livingDepartures.js:76-78`).
7. A solo-split row is busy for economy/logistics until its save is durable (I: reader A, `soloSplitHeld`).
8. The danger map and Incursion avoid hold nothing that is saved (I: reader B; module headers).

## 8. How to test

Follow the test-lane rules of the repo `AGENTS.md` and `docs/RUNNING.md`. Fast-lane tests by name (I: names from
`git ls-files`, bodies not read): start/size `livingBootStart`, `livingSavedWorldGuard`, `populationSizeLadder`,
`livingResize*`; identity `livingUniversePilotDirectory`, `syntheticPilotAuthority`; flights
`livingUniverseFlightScheduler`, `livingUniverseObservedFlightBudget`, `livingUniverseCombatPin`; persistence
`livingRowSplitUniverse*`, `livingUniverseColdRows`, `livingUniversePersistFailure`, `livingUniverseSaveRollback`,
`splitStorage*`; travel/solo `livingGateTravel`, `livingWarpLog`, `livingSoloPilots`, `soloSplit*`; flee
`livingFlightEscape`, `livingWorkerEscape`, `livingMissionEscape*`; danger `livingDangerMap`, `livingIncursionAvoid*`;
loss `livingFlightLossRecovery`, `capsuleerDestructionOutcomes` (evidence-pending case); `livingDepartureFx`,
`securityStandbyRecovery`, `livingPilotLog`. World-lane names end in `World`. No test by name covers `modeFlips` or the
forget hooks of flaw PL-05.

## 9. Seams

- Stock files with LU hooks (I: reader cites, check with the stock-seams skill before editing):
  `server/src/network/tcp/index.js` (boot start), `server/src/space/runtime/scene/pilotCommands.js` (warp log),
  `server/src/space/npc/npcBehaviorLoop.js` and `npcModuleLanes.js` (pilot brain, corp side), destiny command files
  (mode flips).
- Capsuleer recovery: `recordShipDestruction` -> `livingCapsuleerRecovery.lose` -> `SEC/capsuleerRecovery/index.js`
  `lose` (V :327-329: requires a confirmed loss and a lossID, else throws).
- Factions: `livingTerritorialPopulation.js` (population plan, revision gate), coverage and allocation.
- Corp: pilotBrain + `SEC/playerCorporations/ops/hullEscape.js` (see the corp guide, section 6 for the two switches).
- Danger map readers outside this area: economy route planner, mission journeys, low-sec expeditions, pirate hunts, corp
  danger, Monitor (I: reader B grep list).

## 10. Known flaws (short; full list in the internal flaw file)

- **PL-01 (S)** A flight whose lost hull has no destruction outcome retries `PHYSICAL_LOSS_EVIDENCE_PENDING` every 60 s
  forever, with no log line and no timeout (V `AT/livingFlightLossRecovery.js:82-87`). Trigger not reproduced.
- **PL-02 (M)** An unfinished manifest reads as "incomplete", not torn, and loads the legacy blob or defaults; only the
  saved-world guard protects, and only with corporation stock on (V section 2.2). Whether a write can stop half way was
  not traced.
- **PL-03 (M)** Kill credit and counters are taken before a booking that can throw (V :109-120, capsuleer `lose` :329);
  a retry books with no killer and adds the counters again.
- **PL-04 (S)** `ROUTE_NOT_FOUND` and a throwing tick retry every 10 s forever; the first logs nothing (V `R:16979-16984`,
  :17001-17005).
- **PL-05 (P/X)** `livingPilotLog.forgetFlight`/`flushSuppressed` and the worker-escape `forget` have no caller
  (V git grep; `livingWorkerEscape.js:165`); maps live until their caps, and an evicted help record can file a second
  help call.
- **PL-12 (X)** Two escape ladders duplicate their constants (V `AT/livingMissionEscape.js:21-28` vs `AT/livingFlightEscape.js:37-51`).
- Others (display, maintainability, by-design pauses): internal flaw list.

## 11. Other docs for this area (link, do not repeat)

- Player text: [guide/40 Flight, warp and travel](living-universe/guide/40-flight-warp-and-travel.md) (trip, flee
  ladder, Incursion avoid; current except where the docs-fix list says otherwise) and
  [guide/11 AI pilots and corporations](living-universe/guide/11-ai-pilots-and-corporations.md) (population + corp members).
- Technical reference: [technical/40](living-universe/technical/40-flight-and-hired-crews.md) (flights, presence, hired
  crews (being removed after 1.0), Incursion avoid table, entry points) and [technical/10](living-universe/technical/10-factions-and-pilots.md)
  (factions, solo pilots, pilot count and resize). Both are long; this guide is the shorter code map.
- [LIVING-UNIVERSE.md](LIVING-UNIVERSE.md): module host and flight ownership ("Who owns a flight"); its population
  revision number is stale (docs-fix list).
- [FLIGHT-ASSIGNMENTS.md](FLIGHT-ASSIGNMENTS.md): claiming existing flights for protection and hunts.
- [LU Corp agent guide](LU-CORP-AGENT-GUIDE.md): corp combat-op hulls, pilot brain switches.
- Neighbours: [LU Factions](LU-FACTIONS-AGENT-GUIDE.md) (allocation, territories, tiers), [LU Perf](LU-PERF-AGENT-GUIDE.md) (save model, budgets), [LU Combat](LU-COMBAT-AGENT-GUIDE.md) (deaths, capsuleer recovery), [LU Freight](LU-FREIGHT-AGENT-GUIDE.md) (haulers, hired crews).
