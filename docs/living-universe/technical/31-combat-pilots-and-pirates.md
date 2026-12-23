# Combat pilots, protection, police and pirates: technical reference

Plain-words pages: [combat pilots, protection and police](../guide/31-combat-pilots-protection-and-police.md), [pirates](../guide/32-pirates.md). Full file list: [file index](90-file-index.md).

- **Baseline:** prose sections were written at an earlier commit (the b20.1 install), with b21 to b29 sections added later. Settings defaults on this page were re-checked against 261123.5 (`db086ca02`) on 23 Nov 2026 (docs full audit: 41 keys, no mismatch).
- **Source:** report by LU Combat Pilot Logic Docs (b963ee6d), a read-only copy working from LU Combat Pilot Logic's handoff and reviews, 6 Nov 2026. The 6 Nov review of that report is history, not a statement about the current code.
- **Labels:** **A** means combat pilots, protection and police; **B** means pirates.

## Off-grid raid response (#285)

`livingConflictRuntime.tick` requests one response for an active, unmaterialised
encounter. `livingProtection.response(..., { virtual: true })` files
`distress-virtual` evidence and sums each distinct attacker flight's `threatPower()`.
That estimate counts non-worker fighting roles, including the real raider role
`highsec_pirate`, on witnessed and virtual paths. Guard `power()` and selection
keep their existing role filter.
The existing reservation needs 1.25 times that strength, at most one wing, and
keeps the existing faction, jurisdiction and route checks. A pass attempts at
most eight new virtual responses and checks a 5 ms dispatch budget between
attempts; at least one attempt runs, so a single call can exceed the budget.
Deferred encounters remain eligible next pass, oldest scheduled first.

Empire police may answer an active encounter on their own faction’s tracked
hauler/miner trip through own highsec and up to 5 lowsec systems on their
faction’s corridors. `livingConflictEmpireLowsecResponseMaxJumps` (schema default 5,
range 0-5, env `EVEJS_LIVING_CONFLICT_EMPIRE_LOWSEC_RESPONSE_MAX_JUMPS`); 0 disables new
lowsec responses. Other journeys retain existing jurisdiction.
The cached expedition road is built with a 32-total-jump ceiling, then checked
for corridor membership and the lowsec cap. A rejected road is not replaced by
an alternate route.

Lowsec candidate checks use the already-validated cached road; the selected
wing's real journey assignment still validates its gates. Mandate, faction,
readiness, route and home coverage run before expensive ETA admission. At most
ten candidates receive exact ETA work, shortest permitted road first with the
existing reserve order for ties. Existing hull-class matching against the attacker
still takes priority within that window: a farther suitable wing can precede a
nearer unsuitable one. If none is in time, a farther wing is not tried.
Readiness is asked in that order and stops after 16 wings that are not ready
(for example held for stock): the call then fails with reason
`no-ready-wing-near`, counted in the conflict metric `responsesNoReadyWingNear`.
Wings already found ready before that point can still be chosen.

Lowsec admission and `arrivesAtMs` use the mover’s real per-anchor leg estimates
and transit clock, with no help-call speed multiplier. The highsec response
estimate is unchanged. Responses still subject to the home-coverage check give
up when not arrived by the encounter’s end plus 300000 ms, or when the encounter
ends. Their saved journey road permits only travel toward home after resolution;
permission needs no new saved field. Restarted outbound permission requires a
live encounter and qualifying traffic; an orphan is recalled before territory
validation. Metrics: `responsesEmpireLowsec.dispatched`, `.arrived`, `.gaveUp`.
Each response decision writes one server log line, `[LivingConflict] response decision encounter= virtual= result= reason= detail= lowsec= candidates= inTime= late=`. The fields after `reason` (b25, `_secondary/conflictResponseDecision.js`) come from counters inside the one response search: `candidates` = wings that passed the mandate (faction, evidence, area), `inTime`/`late` = wings at the lowsec arrival check; `detail` is `dispatched`, `readiness-capped`, `no-permitted-wing`, `no-legal-road-or-not-ready` (lowsec target: no wing with a legal road reached the arrival check), `none-in-time` or `capability` (a wing was available but the pick fell short, e.g. under 1.25 × the raid's power). A `no-permitted-wing` line (b28) also ends `refused=<rule:count,...> wings=<n>`: each security wing counted under the first rule that refused it — `faction` (not on the victim's side), `evidence`, `area` (raid outside its patrol or operating area), `range` (an empire wing with no road inside the 5-lowsec-jump limit), `route`, `hostility`, `busy`. One roster pass, written only on such a miss. Two more lines follow a raid (b25): `[LivingConflict] response arrived encounter= flight= system= lowsec= materialized=` when the response wing gets there (again after a reload or when the fight materializes), and `[LivingConflict] encounter resolved encounter= kind= system= response=<status|none> responseFlight= lostAttackers= lostResponse= lostDefenders=` once per resolved raid. Each ship an off-grid fight destroys is also kept as one row of the `offgridKills` collection (b28, `_secondary/offgridKills.js`, `livingUniverseOffgridKillsV2`): victim, slot-level fit (modules by slot, charges, drone bay) and the other side (up to 16 pilots with hull, `attackerCount` = the true number, final blow = the most valuable hull), written once when the fight resolves, kept 30 days / 5,000 rows, at most 6 KB of JSON a row (a full fit with 16 attackers is about 4.2 KB; `trimmed: true` when attackers or fit entries had to be dropped; worst case about 30 MB of rows). A fight a player watched (`encounter.materialized`) is not recorded: its losses have real killmails. The player Monitor lists them beside the grid kills (Killmails tab, `kind=offgrid`; `luMonitor/offgridKillView.js`, only fights between pilots, rows read at most every 15 s) and opens one with its whole fit as destroyed and the true attacker count; see [the Monitor page](50-lu-monitor.md).

Test-only raid lever (b25, `_secondary/testRaidEmpireLowsec.js`): `EVEJS_LIVING_CONFLICT_TEST_RAID_EMPIRE_LOWSEC=1`, honoured only from a real source checkout (`_secondary/testOnlyEnv.js`, one WARN and no effect in an install), makes every legacy raid attempt take the civilian draw, accept only an empire (500001-500004) hauler or miner standing in a lowsec corridor system whose corridor entry for its own empire is 1 jump from that empire's highsec, and send the weakest raider in reach (lowest response power). No response rule changes; with no such victim the attempt makes no raid. Unset, the lane's choices are unchanged. The value `any` (for the b25 option B proof run) accepts such a hauler or miner in any lowsec system from which at most `livingConflictEmpireLowsecResponseMaxJumps` (5) lowsec systems, its own included, lead to its own empire's highsec: the reach of a response with `livingConflictEmpireLowsecResponseAnyLowsec` on (Hasama yes, Khabi no).

An ETA after `endsAtMs + 300000` is refused as `offgrid-too-far` before a claim
or journey is created, and selection can try another wing. ETA estimates share
one cache per synchronous pass, keyed by source and destination system. A
defensive check also recalls a late result returned by another adapter. A kept response extends the end to at least its ETA plus
120000 ms. At resolution, an arrived response whose arrival time has passed adds
its power to the defenders: attacker-loss chance is
`min(cap, 0.22 + 0.06 * (defenderPower + responsePower))`, where cap is 0.9 once an
arrived response adds its power and 0.75 otherwise; it is 1 for a police
defender. An en-route response leaves the previous casualty calculation (cap 0.75) intact.
Response hulls are excluded from virtual casualties and return home afterwards.
Local dispatch and arrival announcements require materialisation. An unavailable
virtual response permits one normal dispatch after materialisation; the saved
response's `virtual` marker distinguishes it from an already attempted beacon call.

Operator switch: `livingConflictOffGridResponseEnabled`, schema default true;
the key is not set in the shipped `config/xeve.json`. Set it under
`livingConflict` in that file, or use the environment override
`EVEJS_LIVING_CONFLICT_OFF_GRID_RESPONSE_ENABLED=false`. False restores the
previous off-grid behaviour. Monitor/Gridcheck can read the cumulative conflict
metric `responsesDispatchedOffGrid`; failed requests use `responsesUnavailable`,
and `responsesOffGridTooFar` counts requests with no timely candidate.
Implementation: `livingConflictRuntime.js`, `livingProtection.js`,
`livingUniverseRuntime.js`, and the Boolean in `config/schema/xeve.js`.
The attacker-strength adapter lives in `livingProtectionRuntime.js`.

## Raid mix and police reach settings (b25)

Owner ruling of 15 Nov 2026 (#285, #443): all three changes ship ON in b25. Each is a setting;
its old value is the way back. A key missing from a hand-built config (unit fixtures) keeps the
old value; every server config carries the shipped default. With the old values the raid draw is
exactly the pre-b25 one (`server/tests/livingConflictRaidMix.test.js` holds a seeded golden).

| Setting | Shipped default | Way back (pre-b25) | What it does |
| --- | --- | --- | --- |
| `livingConflictCivilianRaidShare` | 0.6 | 0.35 | Share of raid attempts that pick only haulers, convoys and miners while one is a legal target. The rest may pick any victim, where pirate police patrols win most draws. |
| `livingConflictPoliceRaidMaxActive` | 1 | 0 (no cap) | Most raids on police patrols (kind `police_interception`) running at once. While full, a new attempt picks civilians only; with none legal it makes no raid. |
| `livingConflictEmpireLowsecResponseAnyLowsec` | true | false (every lowsec hop on an own corridor) | An empire police response to its own faction's miner or hauler may travel through any lowsec system, the raid system included, still at most `livingConflictEmpireLowsecResponseMaxJumps` (5, unchanged) lowsec jumps. Own-traffic, readiness, strength and the response budget are unchanged. A saved road home is always checked with free lowsec hops (whatever the setting), so a wing sent under the setting can return after it is switched off; a road issued with the setting off is all-corridor and passes that check as before. |
| `livingConflictResponseMaxCandidates` | 3 | 1 (the first in-time wing only) | When the first police wing that passes every check (faction, area or road, readiness, home cover, arrival in time) is weaker than 1.25 times the raid, the next such wing is looked at, up to this many wings in total (1-4). Applies to empire and pirate police responses; a strong first wing is sent as before. |

In plain words: pirates raid miners and haulers more often and stop
piling onto the same rival police patrols. With the police road setting, empire police can reach
raids that before b25 no road led to. On the real map (`livingEmpireLowsecAnyRoadWorld.test.js`):
Hasama (Caldari, 2 lowsec jumps, one off the corridor) was refused before b25 and is reachable with the
setting; Liparer (Amarr, 1 jump) already had a road, so its refused raid was a strength
refusal, which the next-wing setting addresses; Khabi (Minmatar) is 7 lowsec jumps from the
nearest Minmatar highsec, over the 5-jump limit, and stays out of reach. With
the next-wing setting, a raid with a battleship no longer ends the search at a weaker nearby patrol.

## Help-call true speed setting (b26)

`livingHelpCallTrueSpeedEnabled` (`EVEJS_LIVING_HELP_CALL_TRUE_SPEED_ENABLED`), **on** by default (owner, 16 Nov;
schema default); a config without the key reads as off (the code tests `=== true`). Off is b25
exactly (`server/tests/livingHelpCallTrueSpeed.test.js`, `livingHelpCallTrueSpeedWorld.test.js` hold the controls).
With it on:

- A help-call wing (journey owner `protection:call:`) crossing a system with no player in it flies at the
  clock's real speed, not 3× (`livingMissionJourney.js` `callSpeed`). Seen systems and every other journey were
  already 1×. It never arrives earlier than its ships could fly.
- The help-call pick ETA (`callEngine.js` `arrivalAt`) is the start delay plus the runtime's real-clock estimate
  over the route the divert flies (slowest hull's align and warp per system, gate dwell, ingress, one transit per
  jump), instead of the flat `jumps × transit + (jumps + 1) × crossing`. The near bounds stay: 5 jumps, 15 minutes,
  10 minutes busy. A trip the runtime cannot price counts as far. The Monitor's call ETA and the 'overdue' line read it.
- A raid response off the lowsec road (`livingUniverseRuntime.js` `realConflictResponseTravel`) is priced by the
  same helper over the road its journey flies. That one ETA is the 'in time?' check (late after the raid's end + 5
  minutes), the Local 'Response ETA ~N s' and the raid's end (ETA + 2 minutes). Lowsec responses already used it (b24).
  Who may respond is unchanged; only a wing whose real ETA crosses the in-time limit is judged differently.

One helper (`estimateEmpireResponseTravel` → `livingLowsecResponsePermission.estimateTravelMs`) feeds the pick ETA
and the raid ETA, so the two cannot drift. Cost, nothing per tick: at most 16 path estimates per help-call wave (the
existing route-search bound, `callEngine.js` `NEAR.paths`). A raid response prices each wing at most once per decision
(the `estimates` memo in `decideConflictResponse`, `livingUniverseRuntime.js`). For an unseen raid that is every wing
that passes faction and area and reaches the 'in time?' check (`livingProtection.js` `candidates`, the
`acceptCandidate` filter): the same wings b25 priced on the nominal clock, and the same wings `eligibleRoute`
route-searches next, so the switch adds one road read and one leg estimate per system for each of them, not a new
set of wings. Unseen dispatches stay capped at 8 per conflict pass inside its 5 ms budget (`livingConflictRuntime.js`
`offGridDispatches`). For a seen raid only the chosen wing is priced. There is no fixed per-decision number; a cap
on priced wings would change which wing answers, so none is added. Expected effect: far wings land
later, more calls end before a far wing lands ('sent-home'), and a few far wings in large systems drop out of the
15-minute bound ('no-near-wing'). A wing that is badly late does not count as failed; the next wave still waits for it.

Cost of the raid mix: one config read per raid attempt (every 1200 s); with a cap set, one
filter over the active encounters (default 4, at most 10). No new world scan.
Cost of the police road: per response decision, never per tick. A raid outside the own corridor,
refused before b25 without a search, now builds the cached reach tree for that faction and home (one
search of at most 32 jumps, at most 64 trees kept, shared with lowsec expeditions); later decisions
reuse it. The setting also skips the corridor lookup for each lowsec hop.
Cost of the next wing (default 3): at most 2 more wings checked per response, inside the existing
10-wing travel-estimate cut and 16-refusal readiness cap, and only when the first passing wing is too
weak; a strong first wing costs exactly what it did. The off-grid dispatch budget of #285 (at most 8
responses per pass, 5 ms) is unchanged (`livingConflictOffGridResponse.test.js` P1b/P2b). 2 would
save at most one wing check per response; 3 is kept because the 16-refusal cap, not this setting,
bounds the worst case.

## Second-pass corrections and additions

From the second-pass audits (`reports/second-pass/gap-a.md`, `gap-b.md`, `gap-c.md`), re-checked against the code at an earlier commit. The first-pass report below is unchanged; where this section disagrees with it, this section wins. Fold-in table: `reports/second-pass/fold-in.md`.

| Topic | Addition or correction | file:line |
| --- | --- | --- |
| Later help-call waves | `LADDER` = frigate 0, cruiser 2, battlecruiser 3, battleship 4. Wave 0 keeps the "at least the attacker's class" rule; wave k is k steps up from the attacker's effective class, capped. Due: +2 min, then +5 min each. If no wing of the asked step is free, the heaviest free one is sent. Tests: `server/tests/livingCallWaves.test.js`. | `server/src/_secondary/livingCombatPilots/callPlan.js` |
| Home defence | `keepHome: true` is passed at `callEngine.js` and enforced by `keepsHome` at `livingProtection.js`. The audit's cite `callEngine.js` is only the comment. Test: `livingCallWaves.test.js`. | `callEngine.js`; `ambientTraffic/livingProtection.js` |
| Undock hold | `undockCampWings` 2. | `callPlan.js` |
| Escort radius | 250,000 m (also on the hauling page). | `ambientTraffic/livingProtectionCombat.js` |
| **Wrong in the first-pass guide:** long-range rule | `LONG_RANGE_METERS` 20,000 is compared with the fit's engagement distance, which is 0.75 x the shortest reach it will cycle (`rangePlan`, see the comment above it). So the rule trips at a weapon range of 20,000 / 0.75 = about 26,667 m, not 20 km. Heavy ships follow at up to 100 km. | `fightRoles.js` |
| Hunt reach | `maxHops` 6, stalk 10 s, cooldown 120 s, max support 3. `pathTo` returns a list of systems that includes the start, so `path.length <= maxHops + 1` is 6 jumps out and 6 back for ordinary hunts, and a scout's return `back.length <= 25` is up to 24 jumps (the audit said 25). Support: scouts ask when the target is visible, others after 10 s of stalking; retry every 15 s. | `ambientTraffic/pirateHuntCoordinator.js`; `livingMissionJourney.js` |
| Belt camps | `WORKED_WINDOW_MS` 30 min; `MAX_WORKED` 2,048 belts, never saved. | `server/src/_secondary/livingCombatPilots/pirateGangs.js` |

## Bundle 21 additions and corrections (installed 7 Nov 2026)

Code `e28b3cb4` (bundle 21 stack), installed by the LU Installer on 7 Nov 2026. Source: `reports/second-pass/bundle-21-report.md` (LU Docs bundle 21 Specialist, read from git objects), 12 claims re-checked by the Docs Orchestrator, all correct. Where this section disagrees with older text on this page, this section wins. Repo defaults at bundle 21: `livingEconomyStationTradingEnabled` false, `livingEconomyFactionSurplusSalesEnabled` false, `phantomBidsEnabled` false; the play profile set none of them. Since bundle 26 station trading and phantom buy orders ship `true` (`config/xeve.json`, `server/src/config/schema/xeve.js`); surplus sales still ship `false`.

| Topic | Fact | file:line |
| --- | --- | --- |
| Escort defence stay (report #15) | `DEFENSE_STAY_MS` 90 s against attackers of the employer, also while it warps off; replaces 'stop when the client leaves grid'. | `server/src/_secondary/livingCombatPilots/engagementTiming.js` |
| #354 released hulls (report #7) | Released combat pilots clear their own targets/locks so they can travel. | `livingCombatPilotsRuntime.js` |
| Pirate ore (report #10) | Pirates get no cash from ore; `pirateOreSale` remains only as a ledger source name. | `server/src/_secondary/pirateEconomy.js`; `factionMarkets/treasury.js` |
| #378 wing release after a kill (bundle 21.y) | `endCall(destroyed)` releases each call wing through the #354 `releaseCombat` path, so wings leave the pod within seconds instead of idling ~45 s on the 60 s aggression grace; kept: hulls still shot/locked by another pilot, in a C1 leave, under a manual order (defence stay), or whose attacker re-shipped on grid. | `server/src/_secondary/livingCombatPilots/callManager.js`, `callEngine.js`; commit `c16d6ad1` |
| #377 help-call loop (bundle 21.y) | One predicate `patrolClient = pirateClient && phase !== "docked"` gates the demand filter and `cover()`, so a docked idle pirate hauler is not called/withdrawn every sweep (owner log: 1,010 calls in an hour). | `livingProtection.js`, `livingProtectionRuntime.js`; commit `4edff1c2` |
| #375 wing logistics and leave centre (bundle 21.x) | An added wing logi in a coverage combat wing takes npcRole combat at materialise, so it flees with the wing; a C1 leave centre counts only on-grid, non-warping wing-mates. | `livingCombatPilotsRuntime.js`, `livingUniverseRuntime.js`; commits `229294b5`, `d71fc9f9` |

## Bundle 22 additions and corrections (installed 9 Nov 2026)

Code `6a309ae6` (bundle 22 stack), installed on a fresh owner world on 9 Nov 2026 with LU Standard Market v1 and NPC restock on. Sources: `reports/second-pass/bundle-22-report-A.md` and `-B.md` (LU Docs bundle 22 Specialists, read from git objects); 14 numbers re-checked by the Docs Orchestrator, all correct. Where this section disagrees with older text on this page, it wins.

| Topic | Fact | file:line |
| --- | --- | --- |
| Pirate home police (#392) | Wakes on a non-friendly player in its home (raw standing ≤ 0, not pods, not own corp/alliance), files sightings, fires only on the would-win start check; 60 s hold (`HOME_POLICE_HOLD_MS`). | `hunterReportRelay.js`; `livingUniverseRuntime.js`; `livingCombatPilotsRuntime.js` |
| Short-dock escort grace (#381, partial) | Soft release terms must hold for 5 min (`preventiveGraceMs`), also over a short dock (next move due within 5 min); hard terms end at once. | `livingProtection.js` |
| Home-guard route (#329, new/rebuilt worlds) | A pirate corp with no police route within 5 jumps (`HOME_GUARD_JUMPS`) of a sister corp's home gets one home-guard route flown by its first police gang; idle docked guards count as ready at once. Placed on the owner's fresh world. | `livingLowsecDeployments.js`; `livingTerritorialPopulation.js`; `callEngine.js` |
| Capped hunts | One live hunt per player; shared sightings → small; own sightings small 80 % (`livingUniverseHuntSmallPercent`), big only in low/null with class rank ≥ 2 (`...BigMinClassRank`) or ≥ 2 players (`...BigMinGangPlayers`) and no big hunt in 60 min (`...BigCooldownMinutes`); a shared-sighting small hunt waits 30 min after the last small hunt against that player ended (`livingUniverseHuntSmallCooldownMinutes`; own sightings exempt); small = 2 combat + 1 scout, no replacements; memory (4096 keys), rebuilt from saved flights after a restart since 1.0.2: a big hunt still out keeps its lease and ended hunts keep the rest of their cooldown; a leader saves only its newest finished hunt (`sharedHuntBudget.js` `restore`, `pirateHuntCoordinator.js` `restoreBudget`). | `server/src/config/schema/xeve.js`; `_secondary/livingCombatPilots/sharedHuntBudget.js`; `pirateHuntCoordinator.js` |
| Escort keeps a local attacker (#399) | A lock-range miss resets only the opening; while the stay's attacker is within 250 km, same bubble, not warping, the escort keeps it (90 s stay limit unchanged). | `engagementTiming.js`; `npcCombatExecution.js` |
| Logging (#364, #363, #398, #365) | `[LivingEscortStay]` order/branch/stay lines with end reasons; `[LivingPilot] engage->` at the real fight start; stale-cleanup WARN once. Operator only. | `livingEscortObserve.js`; `livingUniverseRuntime.js` |

## Escort shifts and pairing (#404, #381)

| Topic | Fact | file:line |
| --- | --- | --- |
| Weaker escort kept; pair cooldown | An accepted escort weaker than full cover is not withdrawn for that alone. After a hard-term withdrawal (not a recoverable term or a normal end) the same client and wing are not paired again for `pairCooldownMs` 10 minutes; other wings may answer. Memory only. | `server/src/space/npc/ambientTraffic/livingProtection.js` |
| Shift relief | Employer escorts and patrol-call guards (not shipment escorts, not while engaged) send a relief at their shift end: `maxAssignmentMs` 15 minutes plus a stable 0-`shiftStaggerMs` (5 minutes) offset from the order's owner ID. Relief sends are tried at most once per `retryMs` (15 s) per client and rank ahead of background calls. The old wing leaves only when every relief wing is on station; with no relief it stays until shift + 15 minutes, when a relief still on its way takes over as it is. A client that docked or stopped working is released at the shift end. Reliefs on the way are memory only: after a restart they go home and the next check sends a new one. Logs: `[LivingProtection] escort relief ...`, `supplies release without relief ... reliefAttempts=`. | `server/src/space/npc/ambientTraffic/livingProtection.js` |

## First-visit quiet window and LU pilots in Crimewatch (#448, #450)

| Topic | Fact | file:line |
| --- | --- | --- |
| First-visit quiet window (#448) | `asteroidBeltNpcRatFirstVisitDelayMinMs` 900,000 ms and `asteroidBeltNpcRatFirstVisitDelayMaxMs` 1,200,000 ms, never below 900,000 ms; replacement group `asteroidBeltNpcRatRespawnCooldownMs` 1,200,000 ms counted from the clear. | `server/src/config/schema/npc.js`; `server/src/space/npc/beltRatRuntime.js`; `dungeonUniverseSiteService.js` |
| LU pilots in Crimewatch (#450) | `crimewatchLivingPilotCriminalEnabled`, default `true` since 1.0 (an existing install's config/npc.json keeps its own value; needs the CONCORD response switch on); an LU hull that attacks an innocent player is criminal for `CRIMINAL_TIMER_MS` 15 minutes, and return fire on a hull that acted on the shooter is legal for `ENGAGEMENT_MS` 5 minutes; memory only, keyed by hull item ID. | `config/npc.json`; `server/src/space/liveEvents/livingCriminalTimer.js`; `server/src/services/security/crimewatchState.js` |

## Hostile-wing player hunt (#543, ON by default, no combat probes)

Owner decision 2 Dec 2026: the gank is ALWAYS ON (`livingUniverseGankEnabled` default `true`), the combat-probe scan and the probe fits are REMOVED, and a low-sec/null-sec combat wing searches for the player with the PREVIOUS hunt logic (hunterIntel sightings and scans, 604f0f43b 2026-09-07): a scan narrows the mark to public warp destinations — stations, gates, planets, moons, belts and active ANOMALIES — the wing visits them and looks with its own 250 km sensors, and commits only on a real sighting. The gank creates no probe launcher, Combat Scanner Probe, probe ball or synthetic probe of its own; hunterIntel's shared sighting/scan reports (also used for LU flight prey) are unchanged. Deep dive: [living-universe-gank.md](../../changelog/living-universe-gank.md).

Settings (`server/src/config/schema/xeve.js`; env `EVEJS_LIVING_UNIVERSE_GANK_<NAME>`, for example `EVEJS_LIVING_UNIVERSE_GANK_LOW_CHANCE_PERCENT`). The schema gives no `minValue`/`maxValue`, so an out-of-range value is clamped when read (`gankRules.js` `settingsFromConfig`), not refused at start-up.

| Setting | Default | Read as | Meaning |
| --- | --- | --- | --- |
| `livingUniverseGankEnabled` | `true` | boolean | Master switch (gate `livingUniverse.gank`, `GANK_DISABLED`). Off: no listeners, the tick returns at once; switching it off in play ends every hunt. |
| `livingUniverseGankLowChancePercent` | 20 | 0-100 | Roll chance in low sec. |
| `livingUniverseGankNullChancePercent` | 30 | 0-100 | Roll chance in null sec. |
| `livingUniverseGankHiddenMinutes` | 10 | 0-240 | Hidden timer before the search starts. |
| `livingUniverseGankSearchMinutes` | 10 | 1-60 | Search window: public destinations visited before the wing gives up. |
| `livingUniverseGankDwellSeconds` | 20 | 5-120 | Look-around time at each public destination. |
| `livingUniverseGankCooldownHours` | 2 | 0-168 | Same wing, same player, after any end. |
| `livingUniverseGankPodDelaySeconds` | 5 | 0-120 | Null sec: capsule lock allowed this long after the ship dies. |
| `livingUniverseGankRollDebounceMinutes` | 10 | 0-240, 0 = off | No new roll for a player rolled this recently. |
| `livingUniverseGankMaxLiveOps` | 4 | 1-64, floored | Live hunts in the world. |

| Topic | Fact | file:line |
| --- | --- | --- |
| Module and gate | `livingModules/gank.js`: id `gank`, gate key `livingUniverseGankEnabled`, order 47, `tickIntervalMs` 2000; the tick only advances live ops, `cleanupDisabled` ends them. Gate `livingUniverse.gank` (default true, `disabledCode` `GANK_DISABLED`). Built in `livingUniverseRuntime.js` (`createGank`). | `server/src/space/npc/ambientTraffic/livingModules/gank.js`; `server/src/config/subsystemGates.js`; `livingUniverseRuntime.js` |
| Events | Roll on player arrivals `playerLandedOnGrid`, `playerEnteredSystem`; give up on `playerLeftSystem`, `playerDocked`; on wing arrivals `livingFlightArrived`, `livingFlightMaterialized` one roll per player session in that system (at most 8), with only that wing as candidate. Attached on the first tick with the gate on. | `server/src/_secondary/livingGank/gankWiring.js` |
| Bands | `bandOf`: low = 0 < security < 0.45, null = security <= 0; high sec, wormholes (system ID >= 31,000,000) and unknown never roll. | `gankRules.js`; `gankWiring.js` |
| Who can hunt | Not limited to pirates. A flight in the player's system that is not police (`family` `police` never), is free or a patrol scout at its patrol point (`assignments.ready`), has no `gankOp`, is off cooldown for this player, and has an actor whose role is `combat` or `highsec_pirate`, or a pirate tackler (`loreFleetRole` `tackler` with a `pirateFactionKey`), whose doctrine carries a module matching `^Warp (Scrambler\|Disruptor)`. The point is the only capability needed: there is no probe kit and no hull-group split. Random among the qualifying wings. Nothing is fitted. | `wingCapability.js`; `gankEligibility.js`; `gankWiring.js` |
| Standing guard (#603) | A wing never hunts a player its faction likes: the player's RAW standing with the wing's faction (`getCharacterRawStanding`, skills not counted) or the faction's standing toward the player's corporation (NPC corporations answer 0) is above 0 (`standingSign.isPositiveStanding`, so 0.0 and float residue are not friendly). Wing faction = home faction, else faction, else first pilot's; 0 = no guard. A failed standings read refuses the wing too, under its own reason. Checked in `eligibleWings` at the roll (skip `gank no roll ... : positive standing (N wing(s) ...)` or `standing read failed`), at the search start and before the attack (op ends `aborted:positive_standing` or `aborted:standing_read_failed`). Counters `positiveStanding`, `standingReadFailed` in the gank stats. | `_secondary/livingGank/gankEligibility.js`, `gankRuntime.js`, `gankWiring.js`; `livingUniverseRuntime.js`; `server/tests/gankRuntime.test.js`, `gankWorld.test.js` |
| Roll | The player must be in space, not docked, cloaked or in a capsule. Skips are logged (low and null sec, player arrivals only): `gank no roll for character ... : busy` (live ops at `MaxLiveOps`, or one already on this player), `debounce`, `no wing` (with the count of point-carrying combat wings). Otherwise one roll decides for all candidate wings; a miss logs `gank roll failed for character ...`. A hit claims the picked wing at once: a free wing gets a `pirate_gank` hold journey to the static anchor nearest the player; a patrol scout's journey is handed over where it stands (`preserveHome`). | `gankRuntime.js`; `gankWiring.js` |
| Phases | `flight.gankOp`, saved with the flight: `hidden` -> `searching` -> `engaging`. At the search start the wing calls `playerSearch.candidatesFor` (hunterIntel's exported `scanCandidates`: public destinations within 14 AU of the wing and the mark's range/bearing sector, anomalies included, nearest to the wing first), is sent to the nearest with `journeys.redirect` and stood up with `materialize`, looks around (`DwellSeconds`, `wingAt` = a live hull within 50 km of the anchor, or an arrived holding journey), then moves to the next. `sighted` = a live hull within 250 km (hunterIntel's sight range; bubble checked) of the player; that commits the hunt with a `sighting`-source `committed` order (point first, guns once held; `pirateHuntMovement`'s tackler run), rebased to the scene clock. A scan with no public destination gives `lost:not_found` (a safe spot is never found). A player in an ore/gas anomaly is found through its anomaly beacon. | `gankRuntime.js`; `playerSearch.js`; `hunterIntel.js`; `gankWiring.js` |
| Ends | Target gone, jumped or logged out (`lost:left`), docked, cloaked, or warping during the fight (`lost:warp`); the search window closes or every public destination is visited without a sighting (`lost:not_found`); a wing on a grid 60 s without reaching the target (`lost:no-contact`), or off the target's grid 60 s after contact (`done`); 10 minutes engaging (`ENGAGE_LIMIT_MS`, `done`); target in a capsule in low sec (`killed`). Every end sets `gankBlockedUntil[characterID]` to now + cooldown, clears the hunt order and sends a held wing home; log `gank <op id> ended: <result>`. | `gankRuntime.js` |
| Pod | Null sec: when the target is in a capsule, `allowPod` stamps `gankPodUnlockSimMs` (scene clock + `PodDelaySeconds`) on the wing's live hulls; `npcCombatTargetAdmission.js` and `npcBehaviorLoop.js` refuse a capsule unless that time has passed. Cleared on disengage. | `gankRuntime.js`; `gankWiring.js`; `npcCombatTargetAdmission.js`; `npcBehaviorLoop.js` |
| Memory only | The roll debounce (`lastRoll`, up to 2,048 players), the live-op index (rebuilt from saved flights after a restart), the doctrine point cache. | `gankRuntime.js`; `wingCapability.js` |
| LU Monitor | Activity `ganking` (rank 54), stages `waiting` / `searching` / `engaging` and the search countdown; see [LU Monitor technical](50-lu-monitor.md). | `livingPilotActivity.js`; `tools/lu-monitor` |
| Open | A hunting wing still runs the engine's would-win start check like any roamer, so an outmatched wing can hold fire or leave. A wing already on the player's grid, such as a gate camp, can still win the roll and is held for the timer. A player at a private safe spot cannot be found by this search. | `docs/changelog/living-universe-gank.md` |

## 1.0.2 additions and corrections

Facts below cite a 1.0.2 build; the rest of the page keeps the versions it names.

| Topic | Fact | file:line |
| --- | --- | --- |
| Pirate roads (replaces older statements that pirate travel may cross empire high-sec) | Hunt, scout and pursuit candidates are judged on the legal low/null road, and journeys are planned on it. Patrol gangs on saved routes and journeys already under way at the update can still cross high-sec. A wing, lone pilot or ship fetch left with no legal road is moved by data, never while watched; pirate haulers off their own roads take the legal one. | `livingPirateHunts.js`, `livingHuntTravel.js`, `livingPirateSpace.js:30`, `livingMissionJourney.js:57-71`, :417-424 |
| Hunt budget after a restart | The first hunt pass gives a saved BIG hunt that is still out its lease back and gives ended hunts the rest of their cooldown; a saved SMALL hunt is retired with its cooldown. A leader saves only its newest finished hunt, so its older cooldown is lost. | `pirateHuntCoordinator.js:83`, `sharedHuntBudget.js:107`, `livingPirateHunts.js:528` |

## Evidence for the guide page

Evidence for section 1, by point (repository paths unless explicitly prefixed `internal-docs`):

- **A1:** `server/src/_secondary/livingCombatPilots/policeTour.js`; `server/src/space/npc/ambientTraffic/livingUniverseRuntime.js`.
- **A2:** `server/src/space/npc/ambientTraffic/livingProtection.js`; `server/src/space/npc/ambientTraffic/livingFlightAssignments.js`.
- **A3:** `server/src/_secondary/livingCombatPilots/calls.js`; `server/src/_secondary/livingCombatPilots/callManager.js`; `server/src/_secondary/livingCombatPilots/callPlan.js`; `server/src/space/npc/ambientTraffic/livingProtectionRuntime.js`.
- **A4:** `server/src/_secondary/livingCombatPilots/guardIndex.js`; `server/src/_secondary/livingCombatPilots/callEngine.js`; `server/src/space/npc/ambientTraffic/livingProtection.js`; `server/src/space/npc/ambientTraffic/livingSpecialtyProtection.js`.
- **A5:** `server/src/_secondary/livingCombatPilots/callEngine.js`; `server/src/_secondary/livingCombatPilots/callManager.js`; `server/src/space/npc/ambientTraffic/livingProtection.js`.
- **A6:** `server/src/_secondary/livingCombatPilots/callPlan.js`; `server/src/_secondary/livingCombatPilots/callManager.js`.
- **A7:** `server/src/_secondary/livingCombatPilots/callManager.js`; `server/src/_secondary/livingCombatPilots/callEngine.js`; `server/src/_secondary/livingCombatPilots/callPlan.js`.
- **A8:** `server/src/_secondary/livingCombatPilots/callManager.js`; `server/src/_secondary/livingCombatPilots/callPlan.js`.
- **A9:** `server/src/_secondary/livingCombatPilots/groupAssess.js`; `server/src/_secondary/livingCombatPilots/gridSnapshot.js`; `server/src/space/npc/ambientTraffic/livingCombatPilotsRuntime.js`.
- **A10:** `server/src/_secondary/livingCombatPilots/combatPilots.js`; `server/src/space/npc/ambientTraffic/livingCombatPilotsRuntime.js`.
- **A11:** `server/src/_secondary/livingCombatPilots/fightRoles.js`; `server/src/space/npc/ambientTraffic/livingWingTackler.js`.
- **A12:** `server/src/space/npc/ambientTraffic/livingCombatPilotsRuntime.js`; `server/src/space/npc/ambientTraffic/livingProtectionCombat.js`; `server/src/space/npc/ambientTraffic/livingProtection.js`.
- **A13:** `server/src/_secondary/livingCombatPilots/fighterEscape.js`; `server/src/space/npc/ambientTraffic/livingCombatPilotsRuntime.js`.
- **A14:** `server/src/_secondary/livingCombatPilots/fighterEscape.js`; `server/src/space/npc/ambientTraffic/livingDeploymentCondition.js`; `server/src/space/npc/ambientTraffic/livingDeploymentSupply.js`.
- **A15:** `server/src/services/security/crimewatchState.js`; `config/npc.json`.
- **B1:** `server/src/space/npc/ambientTraffic/livingLowsecDeployments.js`; `server/src/space/npc/ambientTraffic/pirateHuntCoordinator.js`.
- **B2:** `server/src/space/npc/npcBehaviorLoop.js`; `server/src/space/npc/ambientTraffic/hunterReportRelay.js`; `server/src/_secondary/livingCombatPilots/gridSnapshot.js`; `server/src/space/npc/ambientTraffic/livingCombatPilotsRuntime.js`.
- **B3:** `server/src/_secondary/pirateRoaming.js`; `server/src/space/npc/ambientTraffic/livingRoamingDeployment.js`; `server/src/space/npc/ambientTraffic/livingRoamingKernel.js`.
- **B4:** `server/src/space/npc/ambientTraffic/livingRoamingDeployment.js`; `server/src/_secondary/pirateRoaming.js`; `server/src/_secondary/livingCombatPilots/pirateGangs.js`; `server/src/space/npc/ambientTraffic/livingPirateGangsRuntime.js`; `server/src/space/npc/ambientTraffic/livingRoamingKernel.js`.
- **B5:** `server/src/_secondary/livingCombatPilots/pirateGangs.js`; `server/src/space/npc/ambientTraffic/livingPirateGangsRuntime.js`.
- **B6:** `server/src/space/npc/ambientTraffic/livingPirateGangsRuntime.js`; `server/src/_secondary/livingCombatPilots/pirateGangs.js`; `server/src/space/npc/ambientTraffic/livingHuntTravel.js`.
- **B7:** `server/src/_secondary/pirateScouts.js`; `server/src/space/npc/ambientTraffic/livingPirateHunts.js`; `server/src/space/npc/ambientTraffic/pirateHuntCoordinator.js`.
- **B8:** `server/src/space/npc/hunterIntel.js`; `server/src/space/npc/ambientTraffic/virtualHunterIntel.js`; `server/src/space/npc/ambientTraffic/virtualHuntLocation.js`.
- **B9:** `server/src/space/npc/ambientTraffic/pirateHuntCoordinator.js`; `server/src/space/npc/ambientTraffic/livingPirateHunts.js`; `server/src/space/npc/governance/factionFriendship.js`.
- **B10:** `server/src/space/npc/ambientTraffic/livingPirateHunts.js`; `server/src/space/npc/ambientTraffic/pirateHuntCoordinator.js`; `server/src/space/npc/pirateHuntEquipment.js`; `server/src/space/npc/pirateHuntMovement.js`.
- **B11:** `server/src/space/npc/ambientTraffic/pirateHuntCoordinator.js`; `server/src/space/npc/ambientTraffic/livingPirateHunts.js`; `server/src/space/npc/ambientTraffic/livingHuntTravel.js`.
- **B12:** `server/src/space/npc/ambientTraffic/pirateHuntRateGuard.js`; `server/src/space/npc/ambientTraffic/livingPirateHunts.js`; `server/src/space/npc/ambientTraffic/pirateHuntCoordinator.js`.
- **B13:** `server/src/space/npc/ambientTraffic/livingDeploymentSupply.js`; `server/src/space/npc/ambientTraffic/livingFactionDeployment.js`; `server/src/_secondary/pirateEconomy.js`; `server/src/_secondary/pirateFactoryMaterials.js`; `server/src/_secondary/pirateReserveInputs.js`; `server/src/space/npc/ambientTraffic/livingPirateIndustryStations.js`.

## 3. Settings and limits.

Values below resolve the shipped play profile over its tracked domain files. Installed/live overrides were not inspected (at the b20.1 write-up `evejs.config.x-eve.local.json` was absent and no relevant `EVEJS_LIVING_UNIVERSE*`, `EVEJS_LIVING_CONFLICT*` or `EVEJS_CRIMEWATCH_CONCORD*` variable was present). Precedence is environment, local profile, play profile, domain file, schema default (`server/src/config/manager.js`). No configuration module was executed in the b20.1 write-up; the 23 Nov 2026 re-check read the schema and profile files only.

| Plain meaning | Setting key or constant | Effective baseline value and unit | Evidence |
| --- | --- | --- | --- |
| Run LU | `livingUniverseEnabled` | `true`; play profile overrides domain `false` | `evejs.config.x-eve.json`; `config/xeve.json` |
| Conflict and roaming gates (protection is always on with conflict) | `livingConflictEnabled`, `livingConflictRoamingEnabled` | All `true` | `evejs.config.x-eve.json` |
| Raid cadence and cap | `livingConflictEncounterIntervalSeconds`, `livingConflictEncounterDurationSeconds`, `livingConflictInitialDelaySeconds`, `livingConflictMaxActiveEncounters` | 1200 s; 600 s; 90 s; 4 (clamp 1-10); see [combat and losses](30-combat-and-losses.md) | `server/src/config/schema/xeve.js` |
| Enable pirate hunts | `livingUniversePirateHuntsEnabled` | `true` | `config/xeve.json` |
| Hostile-wing hunt (on by default) | `livingUniverseGankEnabled` and nine `livingUniverseGank*` keys | `true` (schema default; not set in `config/xeve.json`); the rest at schema defaults, see the gank section above | `server/src/config/schema/xeve.js`; `server/src/config/subsystemGates.js` |
| Protection sweep interval | `tickIntervalMs` | 10 seconds | `server/src/space/npc/ambientTraffic/livingModules/livingProtection.js` |
| Hunt decision interval | `tickIntervalMs` | 2 seconds | `server/src/space/npc/ambientTraffic/livingModules/pirateHunts.js` |
| Nominal unseen travel and crossing clocks used for helper ETA (with `livingHelpCallTrueSpeedEnabled` off) | `livingUniverseVirtualTransitSeconds`, `livingUniverseVirtualSystemDwellSeconds` | 18 seconds; 25 seconds | `config/xeve.json`; `server/src/_secondary/livingCombatPilots/callEngine.js` |
| Unseen travel/activity time multiplier | `livingUniverseOffGridTravelTimeMultiplier`, `livingUniverseOffGridActivityTimeMultiplier` | Both 1× | `evejs.config.x-eve.json` |
| Finite deployment stock; missing-fit grounding | `livingUniverseCorporationStockEnabled` (missing-fit grounding follows it; the old `...GroundUnsuppliedPilots` key is retired) | `true` | `config/xeve.json` |
| Initial spare-fit grant | `livingUniverseCorporationStockReserveDepth` | 2 complete spare fits per relevant initial grant; not replenished merely by restart | `config/xeve.json`; `server/src/config/schema/xeve.js` |
| Roaming groups and simultaneous camps | `livingConflictRoamingGroupLimit`, `livingConflictGateCampLimit` | 96 groups; 6 camps | `config/xeve.json` |
| Roaming work limits | `livingConflictRoamingWorkBudgetMs`, `livingConflictRoamingMaxTransitionsPerTick`, `livingConflictRoamingMaxPresenceChecksPerTick` | 1.5 ms soft work budget; 16 transitions/pass; 192 presence checks/pass | `config/xeve.json` |
| Roam initial wait; pause; camp; operation cooldown | Deployment `timing` | 5–90 minutes; 1–5 minutes; 15–90 minutes; 15–60 minutes at shipped 1× activity speed | `server/src/space/npc/ambientTraffic/livingRoamingDeployment.js`; `evejs.config.x-eve.json` |
| Camp selection probability | `campPolicy.probability` | 0.32 for a pirate camp choice; not a per-tick spawn probability | `server/src/space/npc/ambientTraffic/livingRoamingDeployment.js` |
| Ordinary roaming occupancy target | Occupancy comparisons | 2 other groups, including incoming reservations; soft distribution target | `server/src/_secondary/pirateRoaming.js` |
| Belt intelligence and belt camps | `WORKED_WINDOW_MS`, `MAX_BELT_CAMPS` | 30 minutes of recent mining; at most 2 belt camps | `server/src/_secondary/livingCombatPilots/pirateGangs.js`; `server/src/space/npc/ambientTraffic/livingPirateGangsRuntime.js` |
| Police stop holds; busy gate test | `HOLD_MS`, `BUSY_HOLD_MS`, `BUSY_FLIGHTS`, `BUSY_WINDOW_MS`, `MAX_STOPS` | 30–60 seconds; 12–35 seconds (also with a player on grid, `PLAYER_HOLD_MS`); 3 arrivals/10 minutes or player nearby; 3 intermediate stops. A help call, journey, hunt or combat pin releases the hold and lifts a tour cloak (`release`); a tour-cloaked hull on a flight that is not holding uncloaks on its next flight tick | `server/src/_secondary/livingCombatPilots/policeTour.js` |
| Fight reset and combined reassessment | `QUIET_MS`, `COALESCE_MS` | 60 seconds without hits; 1 second coalescing | `server/src/_secondary/livingCombatPilots/combatPilots.js` |
| Damage reassessment | `REJUDGE_MS`, `WORN_SHARE` | Check no more often than 10 seconds; trigger at ≤75% of last-verdict own power | `server/src/_secondary/livingCombatPilots/combatPilots.js` |
| Group power | `basePower`, `hullPower`, `assess` | √(mass in kg / 1,000,000) × (1 − max(hull damage, armour damage)); fight at own ≥ hostile | `server/src/_secondary/livingCombatPilots/groupAssess.js` |
| Main fight spacing | `LONG_RANGE_METERS`, `HEAVY_MAX_RANGE_METERS`, `MIN_ORBIT_METERS`, `REP_RANGE_FRACTION` | Long-range threshold 20 km; heavy hold cap 100 km; minimum orbit 500 m; repair follow 70% of repair range | `server/src/_secondary/livingCombatPilots/fightRoles.js` |
| Guns waiting for tackle; propulsion toggle | `HOLD_RELEASE_MS`, `PROP_TOGGLE_MS` | 20 seconds; 10 seconds | `server/src/_secondary/livingCombatPilots/fightRoles.js` |
| Escort contact range | `ESCORT_RESPONSE_RADIUS_METERS`, `INTERCEPT_RADIUS_METERS` | 250 km for recorded attackers; 100 km for incidental pirate interception | `server/src/space/npc/ambientTraffic/livingProtectionCombat.js` |
| Protection evidence | `POLICY.reportLifetimeMs`, `halfLifeMs`, `maxReports`, `maxAssignmentMs`, `retryMs` | General report life 30 minutes; decay half-life 10 minutes; 16 reports/flight; assignment/attack-row window 15 minutes; hold retry 15 seconds | `server/src/space/npc/ambientTraffic/livingProtection.js`; `server/src/space/npc/ambientTraffic/livingProtectionRuntime.js` |
| Shipment escort size | `reserve` shipment override | 1 escort wing for a shipment call | `server/src/space/npc/ambientTraffic/livingProtection.js` |
| Optional high-sec cargo threshold | `escortValueFloorISK`, `escortValueCeilingISK` | 1 billion ISK floor; 20 billion ISK scaling ceiling | `server/src/space/npc/ambientTraffic/livingProtection.js` |
| Help-call wave size and concurrency | `PLAN.waveWings`, `maxWings`, `perFactionCalls`, `worldCalls`, `maxMembers`, `quietEndMs` | Up to 4 wings/wave; 12 live wings/call, shared by up to 16 attackers within `huntJumps` (5) of the call's opening system; a call with fewer than 4 free places takes no newcomer while a call slot is free (1.0.2). 5 live calls/faction; 24/world. A quiet attacker (15 min) is dropped only when a cap would refuse a newcomer. A player on a small shared-hunt budget keeps their own call | `server/src/_secondary/livingCombatPilots/callPlan.js`, `callManager.js` |
| Helper reach, arrival, busy delay and route-search bound | `PLAN.huntJumps`; `NEAR` | ≤5 route jumps; ETA ≤15 minutes; start delay ≤10 minutes; ≤16 route searches/wave | `server/src/_secondary/livingCombatPilots/callPlan.js`; `server/src/_secondary/livingCombatPilots/callEngine.js` |
| First-wave strength request | `sendWave.required` | max(1, 1.25 × recorded attacker strength); partial allocation permitted | `server/src/_secondary/livingCombatPilots/callManager.js`; `server/src/_secondary/livingCombatPilots/callEngine.js` |
| Earliest later waves | `wave1AfterMs`, `waveEveryMs`, `waveDueAt` | +2 minutes, then +5-minute steps from the opening schedule; all-failed condition also required | `server/src/_secondary/livingCombatPilots/callPlan.js`; `server/src/_secondary/livingCombatPilots/callManager.js` |
| A helper loses its attacker or becomes worn | `ESCAPED_MS`, `WORN_SHARE` | 2 minutes after attacker leaves its arrival system; ≤75% of own landing power | `server/src/_secondary/livingCombatPilots/callManager.js` |
| Dock/logout wait, mark, undock wait, undock campers | `PLAN.dockedEndMs`, `markMs`, `undockProtectionMs`, `undockCampWings` | 30 minutes; 15 minutes; 30 seconds; up to 2 wings | `server/src/_secondary/livingCombatPilots/callPlan.js`; `server/src/_secondary/livingCombatPilots/callManager.js` |
| Repeated attack event notification | `ATTACK_THROTTLE_MS` | 60 seconds per faction/attacker/system; initial event immediate | `server/src/_secondary/livingCombatPilots/calls.js` |
| Scram, escape landings and celestial reuse | `SCRAM_STATUS`, `STATION_LANDING_METERS`, `CELESTIAL_LANDING_METERS`, `CELESTIAL_REUSE_MS` | Scram threshold 2; station landing 2 km; celestial landing 30 km; avoid recently used celestial for 10 minutes | `server/src/_secondary/livingCombatPilots/fighterEscape.js` |
| Avoid the grid left behind | `LEFT_GRID_HOLD_MS`, `LEFT_GRID_CAP_MS`, `LEFT_GRID_METERS`, `SHELTER_RECHECK_MS` | 3-minute ordinary hold; 10-minute hard cap; attacker within 250 km; recheck about every 2 seconds | `server/src/_secondary/livingCombatPilots/fighterEscape.js` |
| Supported home repair | `recover` deadline | 300 seconds, with replenishment also required when stock was spent | `server/src/space/npc/ambientTraffic/livingDeploymentSupply.js` |
| Camp chase versus stalking pursuit | `CHASE_JUMP_LIMIT`, `HUNT_JUMP_LIMIT` | 3 jumps; 6 pursuit legs | `server/src/_secondary/livingCombatPilots/pirateGangs.js` (defines both constants); `server/src/space/npc/ambientTraffic/livingHuntTravel.js` applies the limit through `d.jumpLimit` (fallback 6) |
| Scout patrol scheduling and route length | `PATROL_REPLAN_MS`; patrol candidate filter | 60 seconds; at most 25 path nodes = 24 gates per proposed patrol leg | `server/src/_secondary/pirateScouts.js` |
| Sensor range and work | `SENSOR.sightRangeMeters`, `sightIntervalMs`, `scanRangeMeters`, `scanIntervalMs`, `probeDurationMs`, `probeMovementMeters` | 250 km/2 seconds for sight; 14 AU/10 seconds for scan; 30-second probe; abort after >10 km prey displacement | `server/src/space/npc/hunterIntel.js` |
| Sensor memory and sampling | `SENSOR.preciseLifetimeMs`, `reportLifetimeMs`, `maxReports`, `maxCandidates`, `maxSamplesPerTick` | 10-second precise fix; 60-second report; 32 reports/controller; 8 public destinations; 64 samples/scene tick | `server/src/space/npc/hunterIntel.js` |
| Virtual observation limits | Virtual `LIMITS` | Rotating batch 32 scouts, plus active hunters; 16 contacts/scout; 512 comparisons/pass; 60-second report | `server/src/space/npc/ambientTraffic/virtualHunterIntel.js` |
| Hunt search, cooldown and concurrent leaders | Coordinator `LIMITS`; `start` | 300-second search; 10-second ordinary stalk; 120-second member cooldown; at most 32 flights with hunt records | `server/src/space/npc/ambientTraffic/pirateHuntCoordinator.js` |
| Hunt support selection | `maxSupport`, `maxCandidates`, `requestSupport`, `requestScouts` | Ordinary leader: 3 support flights; dedicated scout: up to 6 combat supports towards 1.5× observed class strength; up to 4 extra scouts; 64 candidates/request; retry every 15 seconds | `server/src/space/npc/ambientTraffic/pirateHuntCoordinator.js` |
| Hunt outbound and homeward paths | `viable` | Outbound ≤6 gates; ordinary return ≤6 gates; dedicated scout return ≤24 gates; all hunt paths safe | `server/src/space/npc/ambientTraffic/pirateHuntCoordinator.js` |
| Natural hunt start rate | `HUNT_RATE` | 3 starts/faction/rolling 60 minutes; 30-minute system cooldown | `server/src/space/npc/ambientTraffic/pirateHuntRateGuard.js`; `server/src/space/npc/ambientTraffic/livingPirateHunts.js` |
| Faction player sighting index | `FACTION_LIMIT`, `FACTION_LIFE_MS`, `FACTION_DEDUPE_MS` | 32 slots/faction; report age ≤60 simulation seconds; standing/report leases 10 real seconds; full live leases deny the extra sensing decision | `server/src/space/npc/ambientTraffic/hunterReportRelay.js` |
| Corp/alliance radio relay | `nextAtMs`, rotating batch | 2-second cadence; up to 128 flights/pass | `server/src/space/npc/ambientTraffic/hunterReportRelay.js` |
| CONCORD switches | `crimewatchConcordResponseEnabled`, `crimewatchConcordPodKillEnabled` | `true`; `false` | `config/npc.json` |
| Crimewatch timers | Timer duration constants | Weapons 60 seconds; PvP/criminal 15 minutes; NPC/limited engagement 5 minutes | `server/src/services/security/crimewatchState.js` |
| CONCORD dispatch delay and ingress | `getConcordResponseDelayMsForSystem`; ingress constant | Rounded security ≥0.9: 6 seconds; 0.8: 7; 0.7: 10; 0.6: 14; 0.5: 19; ingress 2.5 seconds | `server/src/services/security/crimewatchState.js` |

## 4. Files.

Per-file purposes: `docs/LU-COMBAT-AGENT-GUIDE.md` section 1. The following groups serve both pages.

| Job | Files / group | Data and ownership |
| --- | --- | --- |
| Assess and fly fights | `_secondary/livingCombatPilots/{combatPilots,groupAssess,gridSnapshot,fightRoles,fighterEscape}.js`; `livingCombatPilotsRuntime.js`; `livingWingTackler.js`; `engagementTiming.js` (natural opening, 90 s defence stay) | Group verdicts, cached type power, flight escape plans, roles, primary targets and admission answers are process memory. Runtime entity flags guide native movement. Saved flight/actor snapshots remain with the population and deployment owners. |
| Call for help | `_secondary/livingCombatPilots/{calls,callPlan,callManager,callEngine,guardIndex,index}.js` | Calls, failed-wing status, event throttle, faction guard indexes and character marks are memory. Call manager uses simulation time. Response travel is the saved `missionJourney` on the existing flight. Epoch-qualified owner IDs distinguish old saved journeys from new in-memory calls. |
| Patrol and allocate protection | `policeTour.js`; `livingProtection{,Runtime,Combat}.js`; `livingSpecialtyProtection.js`; `livingFlightAssignments.js`; `livingModules/livingProtection.js` | Tours/arrival counts are memory. Flight fields include `securityReports`, `securityAssignment`, `securityMarks`, `securityStatus`, shipment/escort state and journey custody. Selection does not itself reserve a wing; claim rechecks current custody. |
| Issue and recover equipment | `deploymentDroneShortage.js`, `deploymentFitReadPass.js`; `livingDeployment{Condition,Settlement,Stock,Supply,SupplyAudit}.js`; `livingFactionDeployment.js` | Actor fields hold issued-fit tokens, remaining drones, hull condition and module/magazine snapshots. `livingCorporationStock` holds deployment operations, base balances, faction resources/custody and receipts. Fulfilled economy replacement demands credit this stock through replay-safe tokens. A shortage can permit fewer drones, but does not permit arbitrary missing non-drone fit items. |
| Legal security state | `services/security/{crimewatchState,crimewatchRuntimeState,contrabandPenaltyState,customsInspectionCaseStore}.js` | `crimewatchRuntime`: character timer rows, limited engagements and duel-achievement receipts. `contrabandPenalties`: durable confiscation/fine settlement intents, resumed by `contraband.penalty-settle`. `customsInspectionCases`: inspection cases and terminal results. These are existing engine security services, not LU guard-roster storage. |
| Roams and camps | `_secondary/pirateRoaming.js`; `livingRoaming{Kernel,Deployment}.js`; `livingModules/livingRoaming.js`; `flightFamilies/families/pirate.js`; `_secondary/livingCombatPilots/pirateGangs.js`; `livingPirateGangsRuntime.js`; `livingDetachedChasers.js` | Kernel groups, deadlines, operation/camp state and presence indexes are saved with LU roaming state. Camp roles, recent belt hints and detached chaser indexes are memory. Existing mining manifests supply recent belt evidence. Detached actors retain a link to the parent flight instead of being duplicated in its visible hull set. |
| Sense and relay reports | `npc/hunterIntel.js`; `livingHunterIntel.js`; `hunterReportRelay.js`; `virtualHunterIntel.js`; `virtualHuntLocation.js`; `livingHuntClock.js`; `_secondary/pirateScouts.js` | Physical reports live on controllers and copied flight `huntReport`/`receivedHuntReport` fields. Corporation/alliance radio and faction player sighting indexes are memory. Stable actor identity links pre-materialisation reports to current hull IDs. Clock adapters preserve report age between scene and LU clocks. |
| Pirates and high-sec (1.0.2) | Roads planned for pirate-faction pilots (journeys, hunts, supply runs) use only low and null systems, and encounters do not move them into high-sec. Patrol gangs on older saved routes, and journeys already under way at the update, can still cross (ship fetch legs not yet ordered do not). | `livingPirateSpace.js`, `livingLowsecCorridors.js` `piratePath`, `livingMissionJourney.js`, `livingConflictRuntime.js` |
| Run hunts and pursuit | `livingPirateHunts.js`; `pirateHunt{Coordinator,RateGuard,Target}.js`; `livingHuntTravel.js`; `sharedHuntBudget.js` (capped hunts, 4,096 keys); `livingModules/pirateHunts.js`; `npc/pirateHunt{Orders,Movement,Equipment}.js` | Flight `pirateHunt`, `lastPirateHunt`, `huntLeaderID`, `huntTravel`, cooldowns and support journeys are saved through the existing LU flight owner. Native order maps and start-rate windows are process memory. The default native order map is shared process-wide; factories can inject separate orders. |
| Raid response | `_secondary/conflictResponseDecision.js`, `_secondary/offgridKills.js`, `_secondary/luMonitor/offgridKillView.js`, `_secondary/testRaidEmpireLowsec.js`, `_secondary/testOnlyEnv.js`, `ambientTraffic/livingConflictRuntime.js`, `livingLowsecResponsePermission.js`, `livingLowsecExpeditionPermission.js` | Encounters and metrics are saved with the LU conflict state; `offgridKills` rows (30 days, 5,000 rows) are in `livingUniverseOffgridKillsV2`; the reach-tree cache (64, `MAX_CACHED_REACHES`) is memory only. |
| Witnessed evidence | `space/liveEvents/livingCriminalTimer.js`, `_secondary/pirateProtectionAggression.js` | Bounded witnessed attack evidence (`MAX_ATTACKERS` = 64) and the criminal timer. |
| Hostile-wing hunt | `_secondary/livingGank/{gankRules,gankEligibility,wingCapability,playerSearch,gankRuntime,gankWiring}.js`; `livingModules/gank.js`; hunks in `npcCombatTargetAdmission.js`, `npcBehaviorLoop.js`, `livingFlightAssignments.js`, `configService.js`, `livingUniverseRuntime.js` | The op is saved on the flight (`gankOp`, `gankBlockedUntil` cooldowns). The live-op index, roll debounce and doctrine point cache are memory. |
| Pirate industry links | `_secondary/pirate{Economy,FactoryMaterials,ReserveInputs,AdvancedBills,HeadquartersFreight}.js`; `pirateAdvancedBills.json`; `livingPirateIndustryStations.js`; `pirateIndustryStations.json`; `livingPirateManufacturerWorkplaces.js`; `livingEconomyPulseStages/13-piratePurchases.js` | Static JSON contains product recipe-value material bills and selected factory/reserve addresses. Economy state carries deposits, refining earmarks, freight/industry jobs, manufacturer workplace decisions and pending old purchase receipts. Material allocation uses finite station/faction holdings and inbound cargo. |
| Home deposits: link to Mining | `_secondary/pirateHomeDeposits.js`, `pirateHomeDepositRuntime.js` | Saved pirate-home generation/depletion intentions, native dungeon site instances and persisted mining entity remainder records. These files belong in the index here but gameplay detail stays on [Mining](../guide/21-mining.md). |
| Documentation and diagnostic tools | `docs/FLIGHT-ASSIGNMENTS.md`; `docs/changelog/{traffic-protection,pirate-hunts}.md`; `server/scripts/verifyLivingRoaming{Kernel,Integration}.js`; `tools/hunter-intel-profile.js` | Docs describe custody and historical verification. The two verifiers assert kernel/integration behaviour. The profiler measures synthetic sensor/radio cost; it is not a live-world performance measurement. None was executed. |

Storage references: `livingUniverseState.js` places actors, flights, roaming, roaming indexes, territories and pirate-home rows under `npcRuntimeState` (`/livingUniverse*V2` split paths). `livingEconomyState.js` owns economy state under `npcRuntimeState` and source journal `livingEconomyEventJournal`. `livingCorporationStock.js` owns stock and binds its faction/deployment adapters. Security tables are declared in `crimewatchRuntimeState.js`, `contrabandPenaltyState.js`, `customsInspectionCaseStore.js`. These statements come from source, not opening any saved database.

## 5. Known gaps and bugs.

| Gap / issue | Baseline evidence | Can a player notice? |
| --- | --- | --- |
| Native warp/recall assertions fail on both pinned new-dev and this baseline. | #349, including journey cancellation, NPC warp senders and regroup. Test fields may involve retired seams; root cause remains open. | Possible movement/recall impact, but the issue does not establish a player-visible product failure for every failed assertion. Do not promise these paths are proven. |
| Player warp-off drone release test fails on this baseline and pinned new-dev. | #350: `livingDronesVsPlayersWorld` W3 retains drone-target time after warp. | Potentially visible as retained drone targeting. Native cause and live player impact remain unclassified. |
| Additional baseline WORLD failures include home duty, armed-wing travel, fight range, newcomer verdicts, escort drones, gate travel and pirate gangs. | #351. Pirate gang cases include calls to retired `scene.selectBubbleForEntity`. | Potentially visible areas, but matching old/new failures do not prove which assertions represent game defects. This report gives intended source behaviour, not fresh runtime acceptance. |
| Freight restart coverage is unavailable because its fixed child heap exhausts memory before the cold phase. | #352. | No demonstrated gameplay defect from this observation alone. Restart correctness for those fixtures has no functional sample. Relevant to physical pirate supply links. |
| The home player's shared standing/report slots can be exhausted. | `server/src/space/npc/ambientTraffic/hunterReportRelay.js`: at 32 live leases there is no eviction of a live lease; the extra sensing decision is denied. | A crowded home can miss this special reporting opportunity. This is a fail-closed capacity limit, not evidence of a broken saved world. |
| Fight choice is a coarse estimate rather than a complete fitting comparison. | `server/src/_secondary/livingCombatPilots/groupAssess.js`: mass and maximum armour/hull damage only. | Yes. The chosen fight can look optimistic or timid compared with a human reading fits, shield tank and skills. This is the baseline rule. |
| Help-call and natural-start rate memory does not survive a process restart. | `server/src/_secondary/livingCombatPilots/callManager.js`; `server/src/space/npc/ambientTraffic/pirateHuntRateGuard.js`. Saved travel has a separate owner. | Calls/marks and rate windows can differ after restarting. Persistence of a journey is not persistence of its old live call. |

## 6. For agents.

| Entry points | Connection |
| --- | --- |
| `livingCombatPilotsRuntime.js:createCombatPilotsRuntime`, `onHit`, `startAllowed`, `fightHolds`, `releaseCombat`, `escapeChanged` | Native hit/arrival hooks, hostility/standing admission, fight-role events, flight scheduler and journey/escape ownership. |
| `_secondary/livingCombatPilots/combatPilots.js:createCombatPilots` | Pure event-driven verdict engine; consumes grid snapshots and applies decisions through the runtime adapter. Group storage keys are system/faction; snapshots are cut to an anchor's grid. |
| `_secondary/livingCombatPilots/calls.js:createCalls`, shared `calls` | Public `modApi.livingCombatPilots.calls` report/attack subscription seam. Worker escape and industry danger reporting use it. |
| `_secondary/livingCombatPilots/callEngine.js:createCallEngine`; `callManager.js:createCallManager` | Binds faction guard index, protection reserve, journey travel, scenes/sessions and player events. Controller leases and journey owner IDs must remain consistent. |
| `livingProtectionRuntime.js:createProtectionRuntime`; `livingProtection.js:createProtection`; `livingProtectionCombat.js:createProtectionCombat` | Reports/losses → demand → legal available wings → exclusive assignment → local attack/follow orders → return. Shipment escort custody and generic help calls share allocator pieces. |
| `livingFlightAssignments.js:createFlightAssignments` | Shared readiness/claim check. Never treat selection or a cached supply result as ownership. |
| `livingDeploymentSupply.js:createDeploymentSupply`; `livingDeploymentStock.js:createDeploymentStock`; `livingFactionDeployment.js:createFactionDeployment` | Finite stock, issued fits, casualty settlements, surviving condition, repair/rearm and replacement demand. |
| `_secondary/livingCombatPilots/policeTour.js:createPoliceTour` | Called at the physical gate-dwell boundary; no independent tour timer. Population runtime supplies stops, player presence and warp operations. |
| `livingRoamingKernel.js:upsertTaskGroup`, `tick`, `resumeCamp`; `livingRoamingDeployment.js:createRoamingDeployment` (exported factory) | Existing flights → durable task groups → timed presence/intersections → observed ships and conflict admission. Roaming produces a pass result consumed by conflict. |
| `livingPirateGangsRuntime.js:createPirateGangsRuntime`; `_secondary/livingCombatPilots/pirateGangs.js:createPirateGangs` | Landing events select camp roles; gate reports start bounded chase; reserve chasers use the population's detach/rejoin services. |
| `npc/hunterIntel.js:createHunterIntel`; `hunterReportRelay.js:createHunterReportRelay` | Scene sensors → dated reports → corporation/alliance delivery and separate faction sighting view. `livingHuntClock.js` converts scene/LU timestamps without making stale evidence fresh. |
| `livingPirateHunts.js:createPirateHunts`, `tick`, `requestEnd`; `pirateHuntCoordinator.js:createPirateHuntCoordinator` | Scout patrol, observation, rate check, start, support reservation, fitted-point commit, orders and return. Native adapters are `pirateHuntOrders`, `pirateHuntMovement`, `pirateHuntEquipment`; witnessed gate travel uses `livingHuntTravel:createHuntTravel`. |
| `_secondary/pirateEconomy.js:settleDeposit`, `purchase`; `pirateFactoryMaterials.js:createMaterialAllocator`; `livingPirateManufacturerWorkplaces.js:assignWorkplaces` | Mining custody and material needs connect to industry/freight. `purchase` is old-obligation settlement, not a replenishment faucet. |
| `services/security/crimewatchState.js:scheduleConcordResponse`; security state stores | Criminal response and persistent legal timers remain their engine services. LU faction aggression/admission and LU help calls are separate owners. |

Paths in the entry table are relative to `server/src/space/npc/ambientTraffic/` unless prefixed `_secondary/`, `npc/` or `services/`; those prefixes are relative to `server/src/`. The named exported `createRoamingDeployment` is the function expression in `livingRoamingDeployment.js`.

Existing tests to consult, **not run**:

- Brain/snapshot/runtime: `livingCombatPilots.test.js`, `livingCombatPilotsRuntime.test.js`, `livingCombatPilotsWorld.test.js`, `livingCombatStartRealAttackers.test.js`, `livingCombatStartRealAttackersWorld.test.js`, `livingRoamingNewcomerVerdictWorld.test.js`.
- Roles/tackle/escape/cohesion: `fightFlyingWorld.test.js`, `wingTackle.test.js`, `wingTacklerBehaviorWorld.test.js`, `wingTacklerFitsWorld.test.js`, `livingFightWingRangeWorld.test.js`, `livingWingCohesionWorld.test.js`, `livingRoamingLeaveEscapeWorld.test.js`.
- Response/custody: `livingProtection*.test.js`, `livingFlightAssignments.test.js`, `livingCallNearWings.test.js`, `livingCallWaves.test.js`, `livingCallWorld.test.js`, `livingCallLeaversWorld.test.js`, `livingCallHeavyWarpInWorld.test.js`, `livingArmedWingTravelWorld.test.js`.
- Stock/recovery: `deploymentFitReadPass.test.js`, `deploymentFitResolverMemo.test.js`, `livingDeployment{NamedFit,Persistence,Rearm,Stock}.test.js`.
- Pirates/intel: `pirateGangs*.test.js`, `pirateBeltCamps.test.js`, `pirateRoamingDistribution.test.js`, `hunterIntel.test.js`, `hunterReportRelay.test.js`, `virtualHunterIntel.test.js`, `livingPirateHunts.test.js`, `pirateHunt*.test.js`, `pirateScout*.test.js`, `virtualPirateHuntWorld.test.js`.
- Economy links: `pirateAdvancedBills.test.js`, `pirateFactoryMaterialsWorld.test.js`, `livingPirateFacilities.test.js`, `livingPirateIndustry{Stations,Freight}.test.js`, `livingPirateManufacturerWorkplaces.test.js`, `pirateReserveFreightWorld.test.js`, `pirateHomeDeposits.test.js`.
- Related boundary failures: #349–#352 above. Test existence and old review results are not a current green run.

## 8. Docs that disagree with code.

| Document / claim | Baseline code / correction | Evidence |
| --- | --- | --- |
| `docs/LIVING-UNIVERSE.md`, `packaging/docs/CONFIGURATION.md`, `packaging/docs/MODULES.md` describe freight with two escorts as part of ordinary composition. | Protection claims an existing escort wing for a qualifying shipment; the shipment branch forces one wing. A wing can contain several hulls. Do not turn the older sentence into two permanent escort hulls per hauler. | `server/src/space/npc/ambientTraffic/livingProtection.js`; `livingFlightAssignments.js`. |
| `docs/changelog/pirate-hunts.md`–19 says camps only use boundary gates and a route without one keeps roaming. | Later belt-camp behaviour also selects recently worked belts. With no boundary location it asks for a belt site; some operations select a belt even when a gate exists. | `server/src/space/npc/ambientTraffic/livingRoamingKernel.js`; `livingPirateGangsRuntime.js`; `_secondary/livingCombatPilots/pirateGangs.js`. |
| Comment at `livingPirateHunts.js` suggests per-faction/system rate caps merely “plug in” through an optional seam. | The production factory already creates and checks `createHuntRateGuard` and records successful natural starts. Do not describe the rate guard as absent. | `server/src/space/npc/ambientTraffic/livingPirateHunts.js`; `pirateHuntRateGuard.js`. |

