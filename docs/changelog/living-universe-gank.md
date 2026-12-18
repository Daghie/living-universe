# Hostile wings hunt the player, 2026-12-02 (replaces the 2026-11-17 combat-probe gank)

## What changed

The 2026-11-17 gank found a player by simulating combat probes: a hidden timer, then a one-minute
probe scan, then a warp onto the player's exact position. Owner decision 2 Dec 2026 removes that
whole layer — no probe launchers, no Combat Scanner Probes, no synthetic probe balls, no probe fits
on doctrines. A hostile wing now searches with the **previous hunt logic**, the one hunters have
used since 604f0f43b (2026-09-07, "make hunters locate prey through sightings and scans"), and
commits only when one of its own hulls really sees the player. That shared hunt intel (sightings and
scan reports, also used for LU flight prey) is kept as it was; only the gank's own probe layer is
gone. The hunt itself is ON by default (`livingUniverseGankEnabled`, schema default true; pinned off
only in the test lanes).

## What it does now

Low and null sec only. Nothing is fitted or granted; no probe object is ever created.

- **Roll.** One roll per player arrival (`playerLandedOnGrid`, `playerEnteredSystem`) or per wing
  arrival (`livingFlightArrived` / `livingFlightMaterialized`), for every eligible wing in the system
  together; only the wing the roll picks can hunt. 20% low sec, 30% null sec. A player already rolled
  for is not rolled again for `livingUniverseGankRollDebounceMinutes` (10; 0 turns the guard off).
  Skipped rolls are logged with the reason (`gank no roll for character ...: no wing / debounce / busy`).
- **Who.** A combat, high-sec-pirate or pirate-tackler wing in the same system, with a ship whose
  doctrine carries a Warp Scrambler or Disruptor. Police, miners and haulers never hunt. Standing
  guard (b29 #603): a wing never hunts a player whose raw standing with the wing's faction (as the
  Standings window shows it, skills not counted), or whose player corporation's, is above 0; checked
  at the roll, at the search start and before the attack. Roaming and camping wings are in the pool,
  and so are pirate scouts standing at their patrol point (their patrol journey is handed to the
  hunt and they return home after).
- **Hold and hidden timer.** The wing is claimed the moment the roll wins: a free wing is parked on
  a hold in the target's system so the roaming kernel cannot fly it off or turn it virtual. It waits
  `livingUniverseGankHiddenMinutes` (10) before the search starts. A warp during the hidden timer
  only delays the search until the player lands.
- **Search (the previous logic).** At zero the wing scans: hunterIntel's own rule narrows the mark to
  PUBLIC warp destinations the wing can reach — stations, stargates, planets, moons, asteroid belts,
  and active anomalies (every pilot can see and warp to those without a probe). The wing is sent to
  them nearest-first and looks around each for `livingUniverseGankDwellSeconds` (20). Its own 250 km
  sensors (and the rest of the scene's NPC combat logic) do the seeing. A mark at a private safe spot
  has no public destination and is never found: no probe is simulated and no private position is
  exposed. The search stops after `livingUniverseGankSearchMinutes` (10) or when every destination
  has been visited.
- **Commit.** When a hull of the wing is within 250 km of the player (bubble included),
  the hunt writes its normal `committed` order: point first, guns once held, the tackler's own warp
  run closing in (`pirateHuntMovement`). There is no warp onto the mark and no probe fix. The order is
  rebased onto the scene clock the way the hunt coordinator does it, otherwise its deadline reads as
  expired and the wing retreats at once.
- **Pod.** Low sec never kills the capsule. Null sec locks it `livingUniverseGankPodDelaySeconds` (5)
  after the ship dies.
- **Ending.** Cloak, dock, gate jump, leaving or logging out ends the hunt with no retry; a warp
  during the fight also ends it. Fail-over: a wing that stands on a grid (not in warp) for a minute
  without reaching the target, or that reached the target and has been off its grid for a minute,
  ends the op. Every end blocks the same wing from the same player for `livingUniverseGankCooldownHours`
  (2); at most `livingUniverseGankMaxLiveOps` (4) run at once.
- **LU Monitor.** A hunting wing shows its target and the time left until the search window closes
  (`<name> · search in M:SS`); the system card lists Target, Stage and Search in.

## Files and tests

`server/src/_secondary/livingGank/` (`gankRules`, `gankEligibility`, `wingCapability`, `playerSearch`,
`gankRuntime`, `gankWiring`), `livingModules/gank.js`. The search reuses `hunterIntel.js`'s exported
`scanCandidates` (the same range/bearing rule a hunter's scan uses); anomalies were added to that
rule's public kinds. Stock-code hunks, each commented where it sits: `npcCombatTargetAdmission.js`
and `npcBehaviorLoop.js` (a hull may take a capsule once `entity.gankPodUnlockSimMs` has passed),
`livingFlightAssignments.js` `unreserved` (refuses a wing with a `gankOp`), `livingUniverseRuntime.js`
(builds the module, labels the assignment "ganking", passes the clock and controller ports). Tests:
`gankRuntime`, `gankPlayerSearch`, `gankWorld`, plus the b33 shipped-default rows.

## What is still open

- A hunting wing goes through the engine's would-win start check like any roamer (it is exempt only
  for a wing on a real hunt, which keys on `flight.pirateHunt`), so an outmatched wing can hold fire
  or leave.
- A wing already on the player's grid, such as a gate camp, can still win the roll and be pulled to
  its hold.
- A player at a safe spot is deliberately invisible to this search; only the old probe gank could
  find one, and the owner removed it.
- Nothing here has been checked in a running client beyond the tester's own runs.
