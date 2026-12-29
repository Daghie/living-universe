# LU Combat - agent guide

Status: written 19 Dec 2026, first checked against LU 261219.1, updated against the shipped LU 1.0.1 code: claims in files changed since were re-read,
unchanged files keep their lines, moved lines were re-mapped from the diff. Sections changed for 1.0.2 cite a 1.0.2 build. Audience: coding agents and developers who change LU combat,
police and losses (Living Universe AI pilots fighting, calling for help, hunting players, dying and coming back).
Read this before touching any file listed in section 1. Player text lives elsewhere (section 11).

Tags: **V** = read in code at an earlier commit, cited as `file:line`; **I** = inferred (reason given). Line numbers drift:
search by function name first, use the number only as a hint. Short names:
`CP/` = `server/src/_secondary/livingCombatPilots/`, `GK/` = `server/src/_secondary/livingGank/`,
`CR/` = `server/src/_secondary/capsuleerRecovery/`, `SEC/` = `server/src/_secondary/`,
`AT/` = `server/src/space/npc/ambientTraffic/`, `NPC/` = `server/src/space/npc/`, `KM/` = `server/src/services/killmail/`,
`LUR` = `AT/livingUniverseRuntime.js` (20,336 lines), `XEVE` = `server/src/config/schema/xeve.js`.
Boundary: alliance war (`SEC/allianceAi/`, [LU Events](LU-EVENTS-AGENT-GUIDE.md)) and corp combat ops (`SEC/playerCorporations/playerCorpCombat*`,
[LU Corp](LU-CORP-AGENT-GUIDE.md)) have their own guides; flights, flee and shelter: [LU Pilots](LU-PILOTS-AGENT-GUIDE.md). This guide names those seams only.

## 0. Rules before you edit

1. Nothing may remove an LU hull silently. `CR/nativeOwners.js` `beforeRemove` refuses removal of a covered LU hull unless it
   is a `handoff`, a `combat` removal with a matching prepared/confirmed/complete outcome (`CAPSULEER_COMBAT_OUTCOME_REQUIRED`),
   or a safe return its owner accepts (`CAPSULEER_SAFE_RETURN_OWNER_REQUIRED`) (V `CR/nativeOwners.js:24-36`). Hulls whose owner
   kind is out of scope pass. A new despawn path must write an outcome or a safe-return row first, or it is refused.
2. A loss counts once. `lose()` needs `context.confirmed === true` and a `lossID` (V `CR/index.js:329`); a replay with the
   same `lossID`, an older generation or the same issue token is refused or replayed, never booked twice (V `CR/index.js:337-356`).
   Any new loss source must build a stable `lossID` (shapes in section 5).
3. Save before side effect. `lose()` writes the `settling` row (V `CR/index.js:358-370`); the code comment says each row is
   fenced in `settling` first and replay is idempotent (stock settles by lossID, counters by `capsuleerLastLossID`)
   (V comment `CR/index.js:531-534`; I for the debit-after-save order, which rests on that comment); off-grid loss intents are saved durably before a conflict books
   (V `LUR:8246-8248`). Keep that order in any new step.
4. Help calls, C1 fight groups, fight roles, escape plans, police tours, camps and the shared hunt budget are memory only by
   design (V comments `CP/callManager.js:31` (at an earlier commit), `CP/combatPilots.js:22`, `CP/sharedHuntBudget.js:3`). Never write them on a saved
   flight or actor. A restart clears them (known gap, section 10). Since 1.0.2 the hunt budget's BIG leases and cooldowns are
   rebuilt from the saved hunt rows (section 2), and the gate a fleeing pilot avoids is saved on the flight (`fleeAvoid`,
   V `AT/livingWorkerEscape.js:66-73` at an earlier commit).
5. Saved combat state lives on the flight row: `securityReports`, `gankOp`, `gankBlockedUntil`, `pirateHunt` and hunt fields
   (V section 2). A new field there needs `markFlightDirty`/`mark(flight)` or it is lost.
6. LU hulls are never combat-dormant. `NPC/npcCombatDormancy.js` exempts operator kinds `industrial_hireling`, `allianceAi`,
   `livingUniverse`, `player_corp_op` (V `:26-31`). Do not shorten that list.
7. The fast weapon lane stays dogma-free: `npcModuleLanes` is the module side, `npcCombatExecution` the coordinator with an
   explicit `LANE_INTERFACE` (V `NPC/npcCombatExecution.js:64`; I for "dogma-free", from the skill note).
8. Every new combat decision needs a log line a world test can read; existing ones: `[LivingConflict] response decision ...`
   (V `SEC/conflictResponseDecision.js:49-58`), off-grid kill `recordedLine` (V `LUR:8189-8191`).
9. Settings are read from the config object at use time (V `GK/gankWiring.js:38-40`, `SEC/npcLockBalance.js:27-29`);
   how a changed `config/xeve.json` reaches a running process was not traced (I: treat as restart).
10. Check section 10 for your file before you change it, and add a test that FAILS on the old code.

## 1. Module map (V file sizes by `wc -l` at an earlier commit)

### 1.1 Fight brain and help calls (memory only)
| File | Lines | Job |
|---|---|---|
| `CP/combatPilots.js` | 250 | C1 brain: one record per (system, faction) group, verdict `fight` / `leave`; start check for pirates. |
| `CP/groupAssess.js` | 67 | Power = sum of `sqrt(mass/1e6) x (1 - max(damage, armorDamage))`; fight when own >= hostile (V `:46-61`). |
| `CP/gridSnapshot.js` | 40 | Own vs hostile hulls on one grid (providers injected). |
| `CP/fightRoles.js` | 331 | Tackler / logistics / heavy / damage, one primary per group, hold fire up to 20 s on an unpointed target. |
| `CP/fighterEscape.js` | 278 | A leaving group: scram = stay, point = burn, else dock or warp to a celestial; 3 min shelter, 10 min cap. |
| `CP/calls.js` | 132 | The calls seam (`modApi.livingCombatPilots.calls`): `report`, `emitAttack`, `onAttack` (throttle 60 s). |
| `CP/callPlan.js` | 82 | `PLAN` numbers of a help call (V `:9-29`), wave ladder `LADDER=[0,2,3,4]` (V `:33`). |
| `CP/callManager.js` | 737 | Help-call state machine: open, join, waves, camp, marks, end. |
| `CP/callEngine.js` | 256 | Engine side of calls: picks wings, redirects, engages. |
| `CP/engagementTiming.js` | 453 | Human-like opening delays (lock, hostile, weapon, drone) for LU hulls; follow-defense windows. |
| `CP/sharedHuntBudget.js` | 193 | One live hunt per player, SMALL/BIG lease (V defaults `:23`). |
| `CP/pirateGangs.js`, `CP/policeTour.js`, `CP/guardIndex.js` | 176 / 230 / 47 | Camp roles and chase limits; police gate tour; guard wings per faction. |

### 1.2 Engine side, protection, police, hunts
| File | Lines | Job |
|---|---|---|
| `AT/livingCombatPilotsRuntime.js` | 1146 | `onHit` (V `:654`), `apply` verdict (V `:573`), start check, release of call wings. |
| `AT/livingProtectionRuntime.js` | 282 | Builds protection + call engine; `reportHit`, `fighterCall`, `fightsAttacker` (V `:210-216`), `tickSlice`. |
| `AT/livingProtection.js` | 1379 | Escort/police/guard reserve and dispatch, evidence rows `report` (`:203`), `mandateRefusal` (`:313`), raid `response` (`:1297`), `stop` (`:1288`). |
| `AT/livingProtectionCombat.js` | 186 | Engage/clear ports (not read in detail). |
| `SEC/conflictResponseDecision.js` | 60 | The one decision log line of a raid response. |
| `SEC/pirateProtectionAggression.js` | 52 | Files the `aggression:` evidence row on a hit miner/hauler. |
| `AT/pirateHuntCoordinator.js`, `AT/livingPirateHunts.js` | 337 / 670 | Pirate hunt phases, limits, budget end/retire (V `livingPirateHunts.js:515-524`). |
| `SEC/pirateRoaming.js`, `SEC/pirateScouts.js` | 49 / 124 | Roaming occupancy (2 other groups per system), boundary camps; scout patrol planner. |
| `AT/livingPirateSpace.js` (1.0.2) | 61 | The one pirate-faction rule: no move into empire high-sec (paths and encounters); memory counters, one `[C32] refused ...` summary line a sim minute. |
| `GK/gankRules.js`, `gankEligibility.js`, `wingCapability.js`, `gankRuntime.js`, `gankWiring.js`, `playerSearch.js` | 66 / 85 / 47 / 348 / 362 / 35 | Hostile-wing hunt of a player in low/null: rules, eligibility, state machine, engine wiring, search candidates. |

### 1.3 Ship actions, locks, dormancy
| File | Lines | Job |
|---|---|---|
| `NPC/npcModuleLanes.js` | 1513 | Guns (`syncNpcWeapons`), hostile/EWAR (`syncNpcHostileModules`), assistance (`syncNpcAssistanceModules`), self (`syncNpcSelfModules`). |
| `NPC/npcEntityEwarCatalog.js` | 196 | Entity EWAR from the SDE `entity*Chance` attributes. |
| `SEC/npcLockBalance.js` | 50 | NPC lock floor 2.5 s; called from `server/src/space/runtime/targeting.js`. |
| `NPC/npcCombatDormancy.js` | 414 | Dematerialize idle stock NPCs and CONCORD in empty scenes. |
| `NPC/npcBehaviorLoop.js` | 6171 | Think loop (stock file, heavily changed; see `docs/NPC-ENGINE.md`). |
| `NPC/npcBehaviorScheduler.js` | 112 | Combat tick budget: LU default 8 ms, stock 20 ms, env `EVEJS_NPC_COMBAT_TICK_BUDGET_MS` 1..20 read once (V `:9-26`). |

### 1.4 Killmails, off-grid kills, losses, recovery
| File | Lines | Job |
|---|---|---|
| `server/src/space/combat/killmailTracker.js` | 1358 | Damage ledger, ISK lost, bounty, LU victim identity, builds and enqueues the killmail (V `:1069-1327`). |
| `KM/killmailState.js` | 1193 | Table `killmails` (`/_meta`, `/pending`, `/records`), id reservation, commit. |
| `KM/killmailPostCommitPipeline.js` | 338 | Reserve -> prepare -> commit -> fan-out -> finish pending; boot recovery of pending. A recovered pending row that still fails after 7 days is given up with one error line (V :25, :146-164). |
| `SEC/offgridKills.js` | 191 | Pure helpers for the off-grid kill row (build, add, prune); no I/O. |
| `SEC/killProfile.js` | 290 | Opt-in kill-cost profiler (diagnostics, not accounting); doc `docs/KILL-DIAGNOSTICS.md`. |
| `AT/livingKillCreditLedger.js` | 114 | Memory map actorID -> player killer, TTL 30 min (V `:17`). |
| `CR/index.js` | 756 | Per-pilot recovery state machine, holds, loss batch, fence. |
| `CR/state.js` | 141 | Storage: table `capsuleerRecoveryState`, 5 row groups, legacy copy from `npcRuntimeState` (V `:11-15`). |
| `CR/groups.js`, `CR/outcomes.js`, `CR/safeReturns.js`, `CR/identity.js`, `CR/scope.js` | 199 / 189 / 144 / 33 / 10 | Wing recovery; native-death outcomes; safe return (not a loss); rekey; owner scope. |
| `AT/livingCapsuleerRecovery.js` | 427 | Wires `CR/index.js` to LU (ports settleLoss, afterLoss, board, travel, rejoin). |

## 2. Data model and persistence

| What | Where | Writer / save path |
|---|---|---|
| Recovery rows | table `capsuleerRecoveryState`, groups `capsuleerPilotsV1`, `capsuleerHoldsV1`, `capsuleerGroupsV1`, `capsuleerOutcomesV1`, `capsuleerSafeReturnsV1` (V `CR/state.js:11-15`; `server/src/gameStore/sqliteStore.js:117`) | Only `CR/state.js` (V `server/src/gameStore/tableOwnership.js:156`). Write then fence (`handoffFence` / `handoffOrSync`); `EVEJS_LU_BOUNDED_CHECKPOINT=0` = unbounded sync wait (V `CR/state.js:23-26`). |
| Legacy recovery rows | `npcRuntimeState`, same group names | Copied once, read as fallback until the copy is durable (V `CR/state.js:6-10`). |
| Off-grid kills | LU state collection `/livingUniverseOffgridKillsV2`, one row per `killRef = <encounterID>:<actorID>` | `markOffgridKillDirty` after `addRow` (V `LUR:8189-8191`). Limits 30 days, 5,000 rows, 16 attackers, 6,144 B/row (V `SEC/offgridKills.js:25-29`). |
| Loss log | `runtimeState.shipLossLog` ring (500 rows, 30 days) | `recordShipLoss` in `AT/livingUniverseInspector.js` (I: reader cite `:746-804`, not re-read). |
| Killmails | table `killmails` | `KM/killmailState.js` only. |
| Kill credit | memory only | Lost at restart (V `AT/livingKillCreditLedger.js:17-21`). |
| Evidence rows | `flight.securityReports[]`, max 16, life 30 min (V `AT/livingProtection.js:21-23,203-230`) | Flight dirty mark. |
| Gank op | `flight.gankOp`, `flight.gankBlockedUntil[characterID]` (V `GK/gankRuntime.js:108-137`) | Saved with the flight; live-op index rebuilt from flights after restart (V `GK/gankRuntime.js:39-45`). |
| Pirate hunt | `flight.pirateHunt` (V `AT/pirateHuntCoordinator.js:29-36`), `huntCooldownUntilMs` (V `:90`), scout fields `scoutVisits`, `scoutPatrolAtMs` (V `SEC/pirateScouts.js:48,78`) | Flight dirty mark. A SMALL hunt with no lease after restart ends with `small-hunt-retired-on-restart` (V `AT/livingPirateHunts.js:515-524`). |

Retention (1.0.2, V `CR/retention.js:8`, `CR/index.js:287`, `CR/groups.js:153` at an earlier commit): completed hold and group rows older than 7 days
are deleted, at most 64 per table per hourly pass. Rows without `completedAtMs`, with a pending fence, or a hold still named by a
pilot that is not complete or rekeyed, stay. A replay guard that needs the row must keep it listed as live.

Hunt budget after a load (1.0.2, V `AT/pirateHuntCoordinator.js:83`, `CP/sharedHuntBudget.js:107` at an earlier commit): the first hunt pass gives a BIG
hunt that is still out its lease back and gives an ended hunt the rest of its cooldown, from the saved rows. A leader saves only its
newest finished hunt, so an older cooldown of the same leader is lost.

Recovery row key: `encodeURIComponent("LU:<world createdAtMs>:<actorID>")`, one row per pilot (V `AT/livingCapsuleerRecovery.js:155`);
hold key `LU:<createdAtMs>:<taskID>` (V `:154`).

## 3. What runs when

- Module host order (V `AT/livingModules/*.js`): `livingRoaming` 25, `livingConflict` 30, `livingProtection` 31 (every 10 s,
  staged `dispatch`), `pirateHunts` 45 (2 s), `gank` 47 (2 s). A gate turning off runs the module's `cleanupDisabled`.
- Hits are event driven: `onHit` wakes the flight and asks the C1 brain (V `AT/livingCombatPilotsRuntime.js:654,683`).
  C1 timings: coalesce 1 s, quiet 60 s = fight over, worn-down re-judge at 75 % power no more than every 10 s, fight -> leave only
  (V `CP/combatPilots.js:24-31,135-136`).
- Help-call clock: `callManager.tick()` runs once per protection slice start (V `AT/livingProtectionRuntime.js:231,249-254`),
  so call timers have 10 s resolution (I from the 10 s module interval).
- Gank rolls on `playerLandedOnGrid`, `playerEnteredSystem` and wing arrival; the 2 s tick only advances live ops
  (V `GK/gankWiring.js:335-341`, `GK/gankRuntime.js:320-331`).
- Recovery: `runCapsuleers` each LU pass runs `safeReturns.tick` (16 rows, budget/8), `capsuleerOutcomes.tick` (64, budget/8),
  `capsuleers.tick` (<=64, budget/4), `capsuleerGroups.tick` (<=32, budget/4), then route tasks (V `LUR:18216-18232`).
- Boot: off-grid backfill after actors are recovered (V `LUR:16105`); killmail pending recovery
  `setImmediate(recoverPendingKillmailWork)` (V `server/src/space/runtime.js:994`); grounded pilots adopted by `migrate`.
- Dormancy: on last-session detach, on each tick of a scene with 0 sessions, re-materialize on scene wake (I: reader cites
  `server/src/space/runtime/spaceRuntime/sessions.js:561,679`, `tick.js:156`; not re-read).

## 4. Main flows

### 4.1 Hit -> fight or leave
1. `onHit` needs an LU flight; fighters are roles police/escort/combat (V `AT/livingCombatPilotsRuntime.js:34,654`).
2. Brain compares own armed hulls on the grid with everything hostile (named aggressors, timer holders, their fleet, and in
   low/null every non-friendly player) and returns `fight` if own >= hostile (V `CP/groupAssess.js:58-62`).
3. `apply`: fight -> cancel escape; leave -> only hulls that may leave (not escorts, not scrammed pirates), escape order, then a
   help call and a `distress:<flight>:<system>` evidence row (V `AT/livingCombatPilotsRuntime.js:148,501,573`).
4. A protection wing only engages an attacker it can take: `power >= sqrt(attacker mass / 1e6)` (V `AT/livingProtectionRuntime.js:210-216`).

### 4.2 Help call (attack on an LU worker)
- Callable victim roles: hauler, shuttle, courier, miner, ice_miner, mining_support, salvager, manufacturer, researcher,
  market_operator (V `AT/livingProtectionRuntime.js:14-15`).
- One call covers an area (C24, `CP/callManager.js` `hostFor`/`merge`): a further attacker within 5 gates of the system a
  live call was opened in (same side of the highsec line, players with players) joins it and takes no new slot. Each attacker
  keeps their own position, camp, sightings and waves, and gets their own first wave; the 12 wings are shared. SMALL-lease
  players keep their own call.
- A call with fewer than 4 free places (no whole first wave) takes no newcomer while a slot is free: they get their own call
  (own 12 wings, own first wave). At a cap they join the nearest call of the area, else the quiet rule below makes room.
- An attacker who is done leaves the call and their wings turn to the others; the last one ends it. A wing that may not or
  cannot reach the next one (divert refused, more than 5 gates) is sent home at once and frees its place; a wing waiting for
  its weapons timer is judged when the timer ends.
- On a shared grid each wing goes at its own attacker first (`engageHere`); when that one dies, docks, jumps or leaves, the
  wing is ordered on another attacker there. A docked attacker's wings beside another attacker camp only after that one is
  gone. Each attacker's wings have their own order owner, so standing one group down leaves the others' orders. A wing whose
  attacker is seen jumping drops its fight and takes no new one there: it follows them when its weapons timer ends.
- A quiet attacker does not end by time alone. Only when a cap would refuse a newcomer, the call longest without contact ends
  (`no-contact`, marked 15 min), if every attacker in it has had no shot, sighting or near wing for 15 min and none of its wings
  is on its way or fighting; a full faction frees only its own calls. In a full 16-attacker call of the newcomer's area, the
  longest such quiet attacker leaves instead.
- Limits from `PLAN` (V `CP/callPlan.js:9-29`): 5 live calls per faction, 24 in the world; 4 wings per wave, 12 per call;
  waves at +2 min then every 5 min, only when every live wing failed (V `CP/callManager.js:943-949` at an earlier commit); hunt radius and
  "escaped" distance 5 jumps; docked 30 min ends the call; mark 15 min after an escape; 30 s undock wait, 2 undock campers.
- End reasons: `destroyed`, `escaped`, `docked-30min`, `logged-off`, `attacker-gone`, `no-contact` (V `CP/callManager.js:184,198,528,550,959-973` at an earlier commit).
- First wave asks power >= max(1, 1.25 x attacker strength) (V `CP/callManager.js:389` at an earlier commit).

### 4.3 Raid response (conflict encounters)
`dispatchConflictResponse` -> `protection.response` with `maxCandidates = config.livingConflictResponseMaxCandidates ?? 1`
(V `LUR:6195`; schema default 3, V `XEVE:1732`). Mandate rules (faction, evidence, area, lowsec permission) in `mandateRefusal`
(I: reader cite `AT/livingProtection.js:313-343`). One decision line per raid (rule 0.8).
Pirate space (1.0.2, V `AT/livingConflictRuntime.js:617`, `AT/livingPirateSpace.js:30` at an earlier commit): an encounter that would move a
pirate-faction flight into empire high-sec is refused. Pirate journeys, hunts and pursuits are planned on a low/null road only
(V `AT/livingMissionJourney.js:57-71`, `AT/livingLowsecCorridors.js` `piratePath`); no legal road home = a data move home, never a strand.
Not covered yet: patrol gangs on saved routes and trips already under way at the update still cross high-sec.

### 4.4 Hostile-wing hunt of a player ("gank")
- Bands: low = 0 < sec < 0.45, null = sec <= 0; high sec and wormholes never (V `GK/gankRules.js:50-58`).
- No combat probes since 2 Dec 2026: the wing searches public destinations with its own sensors (V `GK/gankRules.js:4`,
  `GK/gankRuntime.js:6`). Phases `hidden` -> `searching` -> `engaging`; the wing lands 10 km out (V `GK/gankWiring.js:23`).
- Who: non-police wing with a point-carrying combat actor, not blocked for this player, faction standing not positive
  (I: reader cites `GK/gankEligibility.js:13-60`, `GK/wingCapability.js`). Ends set a 2 h per-wing-per-player cooldown.
- Pod: never in low sec; null sec after `livingUniverseGankPodDelaySeconds` (I: reader cite `GK/gankRuntime.js:306-310`).

### 4.5 A pilot dies
- On a grid: `destroyNativeNpcEntityWithWreck` (V `NPC/nativeNpcWreckService.js:1096`) writes wreck rows, outcome `prepared`,
  removes the entity as `combat` with the outcome id (V `:1546,1585`), `confirm`s, cascades, spawns the wreck (I for the full
  order: reader cites `:1510-1588`). The outcome tick
  `consume`s the confirmed row -> `capsuleers.lose(actor, "physical", {lossID: row.id})` -> durable LU save -> row `complete`
  (I: reader cite `LUR:13385-13427`).
- Off grid: `finalizeConflictEncounter` refuses to book until the loss intents are durable, skips victims already booked
  (ice/gas settlement, mission journey, same lossID or issue token), consumes the kill credit, writes the off-grid row, then
  `recordShipDestruction(actor, "conflict", ...)` (V `LUR:8245-8342`). A watched (materialized) fight writes no off-grid row
  (V `LUR:8173`).
- Killmail: only for a hull on a grid; an LU victim gets a real `victimCharacterID` only with `livingUniverseFlightID`
  (V `server/src/_secondary/killmails/luKillmails.js:19-23`).

### 4.6 Capsuleer recovery
- Phases: `settling` -> `home` -> `boarding` -> `travelling` -> `rejoining` -> `complete`; `migrating` for adopted grounded
  pilots (I: reader cites `CR/index.js:434-528`).
- Continuation policy: `hold_task` for extraction or roles miner, mining_support, ice_miner, salvager, shuttle, courier,
  market_operator; `next_job` hauler; `workplace` manufacturer; else `rejoin` (V `CR/index.js:16-23`).
- Earliest boarding: `livingUniverseReplacementDelaySeconds` (V 300 in `config/xeve.json`), scaled by off-grid activity
  (I: reader cite `LUR:1740-1742`).
- Owner scope: only owner kind `livingUniverse` is covered; belt rats, missions, sites, dungeons, ambient mining, Triglavian,
  Drifter, imperial procession excluded; `industrialHirelings` deferred (V `CR/scope.js:5-9`).
- Boarding is the seam to finite stock: `board` -> `drawHullForActor`; refusal raises replacement demand ([LU Industry](LU-INDUSTRY-AGENT-GUIDE.md) section 4.5;
  I: reader cites `LUR:13141-13193`).

## 5. Money and item moves

- Killmail ISK: `iskLost = ship basePrice + sumItemLossValue(items)` (V `killmailTracker.js:1070-1074`). Bounty via
  `resolveBountyPayout` with payout id `kill:<ledgerKey>` (I: reader cite `:819-856,1126`).
- Stock debit of a lost fit: `deployments.lose` with `operationID = row.lossID`, debiting the ORIGINAL issuer
  (`lostCorporationID`) (V `AT/livingCapsuleerRecovery.js:179-196`); the replacement comes from the current employer
  (I: reader cite comment `:225-228`).
- Counters `pilot.losses`, `replacementCount` and loss telemetry move once per `lossID`, guarded by `capsuleerLastLossID`
  (V `AT/livingCapsuleerRecovery.js:200-207`).
- lossID shapes: `conflict:<worldCreatedAtMs>:<encounterID>:<actorID>` (V `LUR:8146`), the outcome row id for physical deaths,
  `migration:<id>:<gen>` for adopted grounded pilots (I: reader cite `CR/index.js:714`).
- The off-grid row carries no ISK; the Monitor prices the fit at base prices when shown (I: reader cite `SEC/luMonitor/offgridKillView.js:7-9`).
- Insurance and the industry handout are other areas.

Counters (1.0.2): conflict loss and player-credit counters rise once per booked loss; a pending save counts when it lands, a
refused one never (V `LUR`, `recordShipLossTelemetry`, at an earlier commit).

## 6. Switches (default at an earlier commit; schema V by line; `config/xeve.json` override named where set)

Live/restart: settings are read from the config object at use time (rule 0.9), but how an edited config file reaches a running
process was not traced, so every row below is **restart (I)** unless marked "read once" (restart, V). Gank, hunt and protection
keys are also listed in technical/31 (its gank section is correct; its settings row "Probe gank (off by default)" and technical/30
are stale, see section 11).

| Key | Default | Notes |
|---|---|---|
| `livingUniverseGankEnabled` | true (V `XEVE:3833`; not set in `config/xeve.json`) | Gate `livingUniverse.gank`. |
| `livingUniverseGankLowChancePercent` / `NullChancePercent` | 20 / 30 (V `XEVE:3843,3853`) | Per arrival roll. |
| `livingUniverseGankCooldownHours` / `MaxLiveOps` | 2 / 4 (V `XEVE:3893,3923`) | Clamped when read (I: reader cite `GK/gankRules.js`). |
| `livingUniversePirateHuntsEnabled` | true (V `XEVE:1220`; `config/xeve.json` true) | Gate `livingUniverse.pirateHunts`. |
| `livingUniverseHuntSmallPercent` | 80 (V `XEVE:1494`) | Share of SMALL hunts. |
| Traffic protection | always on since 1.0.2 (no switch; an old key is ignored) | Runs under `livingConflictEnabled`; the former gate `livingConflict.protection` is gone. |
| `livingConflictResponseMaxCandidates` | 3 (V `XEVE:1732`) | Runtime fallback `?? 1` (V `LUR:6195`). |
| `livingConflictPoliceRaidMaxActive` | 1 (V `XEVE:1767`) | 0 = no cap. |
| `livingHelpCallTrueSpeedEnabled` | true (V `XEVE:1756`) | Real-speed help-call ETA. |
| `livingNpcLockBalanceEnabled` | true (V `XEVE:491`; `config/xeve.json` true) | NPC lock floor 2.5 s. |
| `livingHostilityMinutes` / `livingHostilityStandingFloor` | 15 / -5 (V `XEVE:3361,3374`; same in `config/xeve.json`) | Faction hostility window. |
| env `EVEJS_NPC_COMBAT_TICK_BUDGET_MS` | 8 (V `NPC/npcBehaviorScheduler.js:18` constant, `:19` env name) | Read once at load (restart, V `:16`). |
| env `EVEJS_DISABLE_NPC_COMBAT_DORMANCY` | unset = dormancy on (V `NPC/npcCombatDormancy.js:68-70`) | Kill switch. |
| env `EVEJS_LU_BOUNDED_CHECKPOINT` | on; `0` = old unbounded wait (V `CR/state.js:23-26`) | Rollback switch. |
| env `EVEJS_KILL_PROFILE`, `EVEJS_STALL_CPU_PROFILE` | off (V `SEC/killProfile.js:12-13`) | See `docs/KILL-DIAGNOSTICS.md`. |

Constants, not settings: call plan, C1 timings, hunt limits, fight-role ranges, escape timings, off-grid row limits.

## 7. Invariants

- One recovery row per pilot; a row never moves to another life (stale generation or token refused, V `CR/index.js:346-352`).
- Native removal of an LU hull needs a matching outcome (rule 0.1).
- Off-grid row: one per victim per encounter, idempotent on `killRef` (V `SEC/offgridKills.js:150-153`); opponents are read
  before the first loss is booked (V `LUR:8297-8301`).
- Killmail commit is idempotent on `killID` (I: reader cite `KM/killmailState.js:644-646`).
- Hostile players are never "unknown": unknown mass counts as the typical hull of its class, or a frigate (V `CP/groupAssess.js`).
- A leaving group is never sent back to fight by the worn-down path (V `CP/combatPilots.js:135-136`).
- Wing claims in calls, hunts and ganks use mission-journey owner ids; `returnHome(flight, ownerID)` only touches that owner
  (I: reader cites `CP/callEngine.js:198`, `GK/gankWiring.js:205`).

## 8. How to test

- Fast lane: from `server/`, `npm test`; single file `node --env-file=tests/quiet.env --test tests/<file>.test.js`
  (I: same as the corp guide). World lane for `*World.test.js`.
- Core rows (V exist in `server/tests/`): `capsuleerRecovery.test.js`, `livingCapsuleerRecovery.test.js`,
  `capsuleerDestructionOutcomes.test.js`, `livingOffgridKills.test.js`, `livingOffgridBackfill797.test.js`,
  `killmailLivingUniverseVictim.test.js`, `livingCombatCallManager.test.js`, `livingCombatGroupAssess.test.js`,
  `sharedHuntBudget.test.js`, `gankRuntime.test.js`, `gankWorld.test.js`, `npcCombatDormancy.test.js`,
  `npcLockBalance585.test.js`, `killmailPendingGiveUp101.test.js`, `conflictResponseDecision.test.js`, `livingEngagementTiming.test.js`.
- No test found by name for `CR/groups.js`, `CR/safeReturns.js` rekey paths, `npcEntityEwarCatalog.js`
  (I: name search only; they may sit inside larger files).
- Never read world or market databases to check a fight; use logs and the lines in rule 0.8.

## 9. Seams

With stock EveJS (stock files touched; I: stock status of each not checked against the stock tree):
- `server/src/space/runtime/targeting.js` (NPC lock hook), `server/src/space/runtime/spaceRuntime/{sessions,tick,sceneRegistry}.js` (dormancy hooks),
  `NPC/npcBehaviorLoop.js`, `NPC/npcModuleLanes.js`, `killmailTracker.js`, `KM/killmailState.js`,
  `NPC/nativeNpcWreckService.js`, `server/src/services/drone/droneRuntime.js` (engagement timing on drones).
- CONCORD is stock Crimewatch: `crimewatchConcordResponseEnabled` true, `crimewatchConcordPodKillEnabled` false
  (V `config/npc.json`); LU "police" are LU flights of family `police`, not CONCORD.
With the rest of LU:
- Pilot area: flights, journeys, flee/shelter; other modules read `actor.capsuleerRecovery` to skip a recovering pilot.
- Industry/stock: replacement handout and demand (section 4.6).
- Mining and freight: custody on safe return and after a casualty (`CR/miningSafeReturns.js`, `CR/freightRecovery.js`).
- Danger map and corp wiring read `modApi.livingCombatPilots.calls.onAttack` (I: reader cites).
- Alliance war: own combat in `SEC/allianceAi/allianceCombat.js`; corp combat ops: see the corp guide.

## 10. Known flaws (short; full list with scenarios in the internal flaw file)

- C-W1 (W, unsure): off-grid backfill does not test `encounter.materialized`, while live recording does (V `LUR:8173` vs
  `:8211-8214`).
- C-S2 (S, cause confirmed): turning `livingConflictEnabled` off (the protection switch is gone since 1.0.2) runs `protection.stop`, which does not end help calls; only server
  stop calls `shutdownCalls` (V `AT/livingProtection.js:1288-1295`, `LUR:18070`).
- C-S3 (S, unsure): a player call has no maximum age; a player who stays put can hold a faction's call slots (V `CP/callManager.js:940-976` at an earlier commit).
- Known gap: help calls, marks and kill credit do not survive a restart (rule 0.4). Hunt cooldowns: fixed in 1.0.2, except the
  older cooldown of a leader that finished two hunts.

## 11. Other docs for this area (link; do not repeat)

- Player text: `docs/living-universe/guide/30-combat.md`, `31-combat-pilots-protection-and-police.md`, `32-pirates.md`,
  `33-capsules-and-losses.md`. Guides 30, 32 and 33 are stale on the gank (they still say "probe gank (off by default)";
  code: ON, no probes); guide 31 has no gank text.
- Technical reference: `docs/living-universe/technical/30-combat-and-losses.md` (older; stale gank and recovery-table lines),
  `31-combat-pilots-and-pirates.md` (help calls, police, hunts in depth; its gank section is correct, but the settings row
  "Probe gank (off by default)" in section 3 and the gank file list in section 4 are stale).
- `docs/NPC-ENGINE.md` (think-loop traps; its file size line is stale), `docs/KILL-DIAGNOSTICS.md` (profiler switches,
  current), `docs/SHIP-DOCTRINES.md` (authoring NPC doctrines; not re-checked here).
- Corp combat ops: `docs/LU-CORP-AGENT-GUIDE.md`. Pilot flights, flee, flight loss accounting: `docs/LU-PILOTS-AGENT-GUIDE.md`. Alliance war: `docs/LU-EVENTS-AGENT-GUIDE.md`.
