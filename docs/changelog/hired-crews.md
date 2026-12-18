# Player-hired crews

The crews a player hires: escort wings, mining tiers, and the two guards that decide
whether a hired hull is allowed to shoot or to exist at all.

## Combat escort crews

Four commits, 2026-08-22 and 2026-08-23: `86a504e`, `a832303`, `74700c8`, `27a7d96`.
Module: `industrialHirelings`.

You can hire a wing of combat hulls that follows your ship, crosses gates behind you, and shoots
what is shooting at you. Before this the hireling catalog offered mining and hauling crews only.

### The packages

Two, both riding the existing catalog, hire path, contract machinery and crew panel:

- 3 Merlins
- 2 Caracals and 1 Moa

`contractKind` is `combat_crew`, which routes to a contract role accepting
`standby`, `follow_owner`, `return_home` and `emergency_withdraw`. The hulls fit the convoy-escort
doctrines already in `industrialCrewDoctrineCatalog.js` and think on the response-fleet behavior
profile. Runtime bindings gained a `combatEntityIDs` bucket.

### follow_owner

`applyOrder` routes an active `follow_owner` contract through the shared crew materialization path
(roster, identity, budget, binding) into an "escort" fleet kind. Its tick keeps every combat hull
on a follow order glued to the owner's ship.

Follow orders carry `allowWeapons: false` deliberately. A manual follow order targets the followed
ship, and the one ship an escort must never shoot is its employer.

Cross-system: the hireling scheduler has a follow reconciler that re-aims the assignment and plans
a stargate route whenever the owner's session reads a different system. The wing despawns, travels
virtually, and rematerializes on the owner's grid through the scene lifecycle, which now recognises
follow contracts alongside persistent-site mining contracts.

### Engagement

The escort fleet tick selects one engagement per think, in priority order:

1. Whoever is attacking the employer.
2. Whoever the employer is attacking — their guns, or the drones flying for their ship.
3. Whoever recently shot a wing member. This is the same controller signal mining defense reads.
4. Any rat on the grid, nearest to the employer first.

The first two read guns, not locks: an active offensive module effect aimed at the entity, or a
drone carrying a combat task against it. Locks were the original signal and were wrong — a player
locks things they have no intention of shooting, and the wing opened fire on all of them.

Nothing further than 100 km from the employer is a candidate. An engaged hull holds a 6.5 km orbit
on its target, so that range is also how far the wing can end up from the ship it is paid to guard.
Rule 4 skips hulls belonging to a hired crew: a hireling carries a bounty like a rat does, and the
employer's own miners are usually the nearest bounties on the belt.

The owner's own ship, their drones and the wing itself are never candidates. An engaged escort
orbits at 6.5 km with weapons live. With nothing hostile it falls back to weapons-cold follow.

### The Moa's drones

A hull's guns are the behavior loop's business. Drones are not: the escort tick bypasses the mining
state machine that launches a crew's bay, and that machine would refuse anyway — a crew asks whether
a fight is survivable and cheap, and an escort has already been told to have it.

The escort Moa needs them. Its five 200mm Railgun II hit a 35 m signature 0.3% of the time at a
6.5 km orbit, measured against the game's own turret formula: optimal 9.7 km after antimatter's
×0.5, tracking 7.2, and an angular velocity a medium turret cannot follow. Widening the orbit does
not help — 18 km is 1.9% — because the problem is angular velocity, not range. Against a battleship
the same guns are 80% and hit hard, so the guns stay and three Hornet II cover what they cannot
track. The police and pirate Moas in `trafficDoctrineCatalog.js` already fly a light flight for the
same reason. 15 m³ of bay and 15 Mbit of bandwidth is exactly three lights.

Per think, per hull: whichever authored flight matches the target's size class goes out, and hulls
with no bay or no flight for that size simply shoot. Drones already in space are left alone, a dead
drone is not replaced mid-fight, and the flight comes in when the fight ends, when the wing switches
target (transient NPC flights cannot be retargeted in place, and a re-launch is free because the bay
is authored), when the employer leaves the grid, and when the wing is torn down.

It launches through `droneRuntime.spawnTransientNpcDroneWing`, which is what the living-conflict
encounters use. The `*ManagedTransientNpcDroneFlight` API that mining defense calls does not exist
in `droneRuntime` and never has, so `beginManagedFleetDroneDefense` has always returned
`MANAGED_DRONE_API_UNAVAILABLE`: **a mining crew's drone defense has never put a drone in space.**
That is recorded in the Open section of the Living Universe changelog, not fixed here.

One stock behaviour had to give. The behavior loop's friendly-fire gate blocked all NPC-vs-NPC
combat, so a hired escort could never shoot a rat. An explicit manual attack order, issued only by
server-side operators and never by autonomous aggro, opens that gate for exactly the ordered target
and nothing else.

### Following through gates

`27a7d96`. Before it, a wing on `follow_owner` went virtual at the employer's first jump and stayed
that way until they typed a `/hireling` command.

- Follow routes get their own leg time: `industrialHirelingsFollowNavigationLegSeconds`, default 5
  seconds, against the crew default of 30. The wing arrives seconds behind its employer rather than
  a route behind.
- `reconcileFollowPresence` stands up an arrival the scene-observed hook cannot see, because the
  employer never left the system that hook fires on. It waits for an undocked owner on the assigned
  grid, and refuses to rebuild a wing that lost hulls. The roster is authored from the catalog, so
  a timer would hand back every hull the wing just lost.
- `npcBehaviorLoop` gained the one order that lets an NPC warp after a player, with a deterministic
  per-hull offset so the wing lands in loose formation. Aligning is not leaving: the destination is
  only read from a committed warp — pending, preparing or in flight — because `targetPoint` is set
  by every subwarp command too, and aligning to a celestial sets it to that celestial. Sublight the
  wing follows where the employer actually is, so a hull that missed a warp warps to catch up.
- Pilot identities cover both crew kinds now, not only mining crews.

That commit also fixed a mine order that dropped the ordering system when remote sites were on: a
fresh crew with no stored site took the preserve-the-assignment branch and preserved nothing,
persisting `assignedSystemID` 0, so the scene reconcile pass never saw the crew.

### Files and coverage

`server/src/services/industrialHirelings/` (`industrialHirelingRuntime.js`,
`industrialHirelingContracts.js`, `industrialHirelingCommand.js`, `industrialHirelingScheduler.js`,
`industrialHirelingIdentity.js`, `industrialMiningCrewCatalog.js`),
`server/src/space/npc/governance/industrialCrewDoctrineCatalog.js`,
`server/src/space/npc/npcBehaviorLoop.js`, `server/src/services/mining/miningNpcOperations.js`.

Unit tests: `server/tests/industrialCombatCrews.test.js`,
`server/tests/industrialEscortEngagement.test.js`,
`server/tests/industrialHirelingNavigation.test.js`.
Verify: `verifyIndustrialHirelingContracts.js`.

Commanding them from the panel is [LU-MONITOR.md](../LU-MONITOR.md).

## A guarded mining crew holds its site

`bf0f020`, 2026-08-23. `server/src/services/mining/miningNpcOperations.js`,
`server/src/space/npc/governance/industrialCrewDoctrineCatalog.js`. Module: `industrialHirelings`.

### What was wrong: the site guard

The mine order was useless in any belt that has rats in it. A crew fled the moment a bounty entered
scan range, which is most belts, so the crew arrived, panicked, and hid. Nothing had been shot at.

### What it does now: the site guard

Being shot is still a retreat. Being looked at is not.

With the employer on the grid, or an escort wing they hired sitting with the crew, a hostile in
scan range is somebody else's problem and the crew keeps mining.
`miningNpcManagedDefenseOwnerGuardEnabled` governs this and defaults on.

Four details that took the work:

- The threat scan and the guard check read one neighborhood, so they cannot disagree about what
  "here" means. Two separate reads produced a crew that fled from a threat its own guard check
  could not see.
- An escort wing carries its own pilots' `ownerID`s, so guards are found by fleet. A wing of all
  combat hulls is not required to carry a miner to count as a guard.
- An employer entering warp ends the engagement. Otherwise the wing finishes a fight a system
  behind its contract.
- A crew that only saw a hostile, and was never shot, stops hiding once its employer is back.

### Coverage

`server/scripts/verifyManagedIndustrialCrewDefense.js` (341 lines added),
`server/tests/industrialEscortEngagement.test.js`.

## A governed crew hull is not a rat

`e771671`, 2026-08-21. `server/src/space/npc/npcPresentation.js`. Module: `industrialHirelings`.

### What was wrong: the zero bounty

Industrial mining crews could never deploy. The spawn validator refused every hull with
`MANAGED_INDUSTRIAL_CREW_ZERO_BOUNTY_REQUIRED`.

`resolveNpcEntityBounty` falls back to a hull-size price when a profile authors no bounty, which
prices a crew Venture at 12,500 ISK. Living Universe's crew profiles author `bounty: 0` on purpose,
and its validator rejects any crew hull that does not carry it. The fallback overwrote the authored
zero, so the validator saw a bounty and refused the spawn. A hired crew that a player can shoot for
12,500 ISK is also not the intent.

### What it does now: the zero bounty

An authored zero on a crew profile is honoured, the way CONCORD is already handled.

The doctrine catalog is a mod addition, so `npcPresentation.js` resolves it lazily and tolerates
its absence. On a stock tree with no Living Universe installed, the file behaves as stock.

### Provenance

Made on the play tree and left uncommitted there. Carried over when the trees became worktrees of
one repository, which is the kind of loss that layout was meant to stop.

