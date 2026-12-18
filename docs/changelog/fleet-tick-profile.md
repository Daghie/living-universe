# The fleet-fight tick, 2026-08-24 to 2026-08-27

Eleven fixes taken off one profile. A live 65v65 spent **112 ms in a 100 ms tick**; it spends
**51 ms** now. Nothing in here changes what the server does — every entry is work the tick was
doing for nobody.

[FLEET-SCALE.md](../FLEET-SCALE.md) is the profile itself: what the tick costs, where it goes, and
what the ceiling is. This page is the record of what was removed from it, and the numbers each
removal was worth. Both are needed, because a measurement without the fix beside it reads as a
property of the engine rather than a thing somebody deleted.

Every number below is one capture unless it says otherwise. **Run-to-run variance at this grid is
about 20%** — two behaviourally identical trees measured 112.1 ms and 91.4 ms twenty-five minutes
apart — so a 10% claim here is not settled by one run of each. The large steps are corroborated by a
drop in the exact function the fix targets, which is why they stand.

## Before you read a measurement of your own

**`config/server.json` shipped with `logLevel: 2`, and that alone cost about 40% of the tick.** It
is 1 now. Almost none of that was writing logs — `logNpcCombatDebug` and `logMovementDebug` together
were 0.8% of the capture. It was diagnostics being *built* for channels that discard them, which is
the shape of half this page. The movement fix below does nothing at all while it is 2. Check it
before any measurement run.

## Movement: hulls were flown twice a tick to fill a log nobody reads

`applyCarbonAcceleration` commits translation through Carbon's analytic integrator, and then ran a
**second complete integration** of the same hull through `applyDesiredVelocity` on a throwaway
`Object.create(entity)` — a prototype-chained object V8 treats as slow-mode — purely to produce
`lastTurnMetrics`, `lastMotionDebug` and `lastCarbonMotion`. The only reader of the first two is
`logMovementDebug`, which writes nothing unless verbose debug is on. Nothing anywhere reads the
third. Its return value was spread into the caller's result and the one field it carried, `changed`,
was overwritten on the next line.

On a live 65v65 this was **the single largest leaf in the whole CPU profile**: 45.3 s inclusive,
30.4 s of it self. It is gated on the channel now.

- Headless, 165 hulls under continuous thrust: **3.96 → 0.96 ms/tick**
  (`_local/probe-movement-diagnostics.js`).
- Live, with `logLevel` at 1 so the gate fires: `applyCarbonAcceleration` **45.3 s → 1.16 s**,
  `applyDesiredVelocity` to **zero**. The real physics inside it, `integrateCarbonMotion`, was
  0.58 s in the same capture — so nearly everything that function cost was the diagnostics.
- `mv.prologue.subwarpPlan` ~20 → **7.7 ms/tick**, and because the same function is reached from the
  movement prologue, the entity loop and the lock sweep alike, `mv.entityLoop` halved (21.0 → 10.0)
  and `mv.targetLocks` went 4.5 → 1.4.

**This one fix is most of the 112 ms → 51 ms.** Turning the channel on mid-fight costs one tick per
hull where the log prints a null turn/motion block, because the fields have not been written since
it was last on. `server/tests/movementDiagnosticsGate.test.js` pins that every hull ends a ten-tick
run on the bit-exact same position, velocity and heading with the channel on and off.

The same tick-start snapshot also built a **projection seed for every ball on grid**, a whole extra
entity clone each, when the only consumer — `recomputeRawProjectedEndpoints` — drops every native
one on its first line. In a fleet fight nearly every ball is native. Seeds are built for the raw
lane only now, the same narrowing `a6fd300` applied to the plan-currency check.
`destiny/simulation/movement.js`, `destiny/simulation/nativeSubwarp.js`.

## Movement: the native subwarp plan was re-validated once per entity (`a6fd300`)

Stock movement code re-validated its native-subwarp plan once per entity, and each validation
re-scanned every entity on grid — N² seed comparisons a tick, the entire 100 ms budget gone by 200
hulls with nobody connected. Only the raw-movement lane (missiles, warping hulls) ever reads the
reprojected state that validation protects, so the check runs immediately before a raw consumer
instead of before every ship; the native lane replays its already-authored behaviour frames exactly
as before. The per-comparison field list is a module constant instead of ~160,000 fresh arrays a
tick at 400 hulls.

**400 hulls in mutual combat: 353 → 74 ms of tick work.** `server/src/space/runtime.js`,
`destiny/simulation/nativeSubwarp.js`; `server/tests/nativeSubwarpPlanCurrency.test.js` pins ship
and missile endpoints bit-exact across the rework.

This is the fix that retired FLEET-SCALE.md's "measure NPC think cost first" premise — NPC think
measured out at 0.6% of the tick.

## Visibility: every object on grid re-derived whether it was inside a dungeon

`canSessionSeeDungeonScopedEntity` cost **10% of the entire server** with one player session on the
grid, and every static entity a session can see runs it once per tick. Underneath it,
`resolveEntityInteractionScope` asked fifteen separate questions about one entity — is it in a
dungeon, an abyssal room, an AIR tutorial, does it carry any of twelve content markers — and
**rebuilt the entity's container list for every one of them**, allocating an array and a closure per
question. Nearly every ball in a fleet fight is in none of those places.

The container list is built once and threaded through, and an entity carrying no scope field at all
answers from a single pass: **1.47 → 0.62 µs per call** over a 565-entity grid
(`_local/probe-interaction-scope.js`), and **40.9 s → 7.3 s** of the live fight profile.

The fast path is deliberately one-sided. A field that is present but empty, or reached through a
prototype, falls through to the full resolution and costs what it always did, because being wrong
the other way would hide an entity from a pilot who should see it. Its field list is derived from
the same constants the resolver reads, so a new scope field cannot be added without the guard
learning about it. `server/tests/interactionScopeFastPath.test.js` compares that list against a
hand-written one, plants a scope field on each container in turn, and pins the case that would
otherwise fail silently: the two invalidation flags are read straight off the entity rather than off
a scope container, so a guard that only asked "are any scope fields set" would hand back
`valid: true` for an entity the rest of the server has marked broken.
`destiny/identity/interactionScope.js`.

## Combat: the lock sweep re-simulated the whole grid, once per held lock

In a 65v65 the lock sweep was the most expensive row in the tick, 40 ms of 149, and **96 of the
profile's 130 seconds were one line**. Every held lock ran its range check through the command-time
projection — lag compensation that clones and advances every ship on grid to answer "will these two
still be in range when the command lands". For a lock already held and merely being re-checked where
it sits, no command is landing. Worse, each call re-read a wallclock-drifted sim time rather than the
sweep's own `now`, so no two range checks in one sweep projected to the same instant, and a slower
tick made every projection longer, which made the tick slower still.

The maintenance sweep measures live geometry now. Acquisition — a player clicking, an Auto Targeting
System, an NPC's first lock — keeps the projection, which is where it was earning its cost.

**The one behaviour change on this page:** a lock at the exact edge of range now drops up to one tick
later than before. That is 200 m for a ship doing 1 km/s, against lock ranges that start at 15 km.
Nothing else about when a lock drops changes — cloak, warp, tether, jam, target death and the target
cap all still tear locks down on the tick they always did. `runtime.js`
(`isTargetLockRangeValid`, `validateTargetLockRequest`, `validateEntityTargetLocks`);
`server/tests/targetLockSweepRange.test.js` pins all eight drop reasons plus which paths may run the
projection, on a path that had no coverage at all.

## Combat: firing a gun read every NPC's ammo to find its own

Every shot calls `listNativeCargoForEntity` to locate the one charge it is spending, and that read
deep-cloned the entire `npcCargo` table and filtered the copy. At fleet scale the table carries
~1,264 rows and a ship wants the 8 that are its own, so 99.4% of the work was thrown away —
1.88 ms per shot, and `readCollection` measured 6.3% of the whole tick profile, 35.4 s of it under
turret fire alone.

The per-entity readers for cargo and modules scan the store's collection and clone only the rows
they return: **1.88 → 0.20 ms** (`_local/probe-cargo-store.js`).

The saving comes with a hazard worth naming: the scan sees the live object the store is holding, so
the clone-on-return is now the only thing between a caller and the persisted table.
`nativeNpcStore.js`; `server/tests/nativeNpcStoreOwnerRows.test.js` pins that contract, nested
objects included, on a reader that had no coverage. Three of its eight cases were confirmed to fail
when the clone is removed.

## Combat: a ship blowing up spell-checked its own wreck

Making a wreck asks the item registry for a type by name, trying up to a dozen candidates —
`Serpentis Large Wreck`, `Caldari Battleship Wreck`, `Frigate Wreck`, down to a bare `Wreck`. Each
candidate goes through `resolveItemByName`, which is the **chat** resolver: when a name does not
match it scans every type in the registry for a substring and then runs a Levenshtein edit-distance
pass over the whole registry, purely to build a "did you mean" string this caller throws away.

That ran on every death. In a fleet fight it measured **18.7 s, 4.1% of the entire tick profile**.

The answer is a pure function of the ship type, the NPC's faction context and the static item
registry, none of which change while the server runs, so it is resolved once per distinct
ship-and-faction combination and remembered. Repeat deaths cost **0.0002 ms**.

A hull whose wreck cannot be named from an early candidate still costs 0.5–1.3 s to resolve once —
Rokh 578 ms, Venture 1,108 ms, Retriever 1,308 ms — so that first resolve happens **when a ship
spawns rather than when it dies**. Spawning happens off the 100 ms space tick (FC duel commands, the
alliance brain pulse, `ensureScene`); dying happens on it. Spawning a fleet of a new hull mix costs
a second or two more than it did, once, and the fight itself never pays.

**This was the cause of the worst-tick outliers.** Share of 100-tick windows containing a tick over
one second: 69% before any fix on this page, 66% after the lock-sweep and ammo fixes (which moved it
not at all), **6%** with wreck resolution warmed. Median per-window worst tick went
1,391 → 1,373 → **247 ms** across the same three runs. `wreckUtils.js`,
`nativeNpcWreckService.js`, `nativeNpcService.js`, probe in `_local/probe-wreck-resolve.js`;
`server/tests/wreckTypeResolution.test.js` pins the answers, the cache key (two adjacent name fields
cannot collide into one entry) and that the spawn-time warm lands on the same key the death path
reads — the one failure that would otherwise be silent.

## NPC AI: the tank was switched on and straight back off, every think

In a 65v65 the NPC think cost 101 ms on its own, nineteen times its whole budget, because each think
undid itself. `syncNpcSelfModules` switched a ship's hardeners on, and twelve lines later the
no-lock branch called `deactivateNpcWeapons`, whose sweep set included the self modules and switched
them straight back off. Next think, again. Every cycle paid a full ship dogma recompute to activate
and a full teardown to deactivate — **69% of all NPC think time on a live grid** — and it meant NPC
hardeners and repairers were never actually running.

That sweep is for leaving a fight, not for being refused a shot inside one, so the in-combat call
passes `deactivateSelf: false`; combat exit through `clearNpcCombatState` still switches everything
off. `npcBehaviorLoop.js`; `server/tests/npcDefensiveModules.test.js` gains two cases that drive the
pair rather than each half alone, which is why the original three passed while the tank blinked.

## Fitting: the hull's own answer was recomputed once per module pair

`buildEffectiveFittedModuleAttributeMap` prices every module against every other fitted item, and
each of those pricings called `collectShipLocationModifierSourceAttributes`, which reads only the
hull and the pilot's skills and never the module being priced — so an N-module ship rebuilt one
identical attribute map O(N²) times per refresh.

It is memoized per refresh, keyed on the caller's own skill map object, which `buildShipResourceState`
builds once and threads down and which `getCachedCharacterSkillMap` replaces rather than mutates when
skills change, so an entry cannot outlive the skills it came from. Worth 4% of a fitting refresh at
four modules and 11% at sixteen, on a trained pilot. `services/fitting/liveFittingState.js`.

## Fitting: clicking a gun priced the entire hull to find out which ammo it takes

`scene.activateGenericModule` measured **13–49 ms for a single call**, and it is the call a player
makes when they click a gun, not an NPC path. About 39% of it was dogma attribute work, and the cause
underneath all of it is one fact: **attribute maps are plain objects keyed by numeric attribute ID,
which V8 stores as dictionary-mode elements, so copying one costs ~15 µs however it is written.** A
`Map` holding the same data copies in 2.8 µs.

Three callers were paying that for nothing:

- `getModuleChargeGroupIDs` built a module's whole effective attribute map to read five numbers off
  it — 7.8 s of the profile, 60% of every `buildEffectiveItemAttributeMap` call in the tick. It reads
  the five directly now: **7.66 → 0.09 µs, 85×**, same answers.
- `collectShipLocationModifierSourceAttributes`, memoized earlier the same day, copied the memo on
  every hit — 6 s of self time entirely in the spread, because the O(N²) module pricing asks for it
  once per module pair. Only one caller layers its own modifiers on; that caller copies for itself
  now and everything else reads the shared map.
- two sites in `weaponDogma.js` cloned a map `buildEffectiveItemAttributeMap` had just built and
  handed them outright.

`cloneAttributeMap` itself dropped the three intermediate arrays and the per-attribute closure that
`Object.fromEntries(Object.entries(...).map(...))` builds, for 23.3 → 14.5 µs, and
`getPassiveModifierEffectRecords` memoizes a filter over static dogma it used to rebuild on every
pricing.

**One thing measured worse and was reverted:** memoizing `getAttributeIDByNames` on its joined
argument list took it from 0.045 to 0.079 µs, because the first name hits on nearly every call and
the join costs more than the trim it replaced.

`liveFittingState.js`, `weaponDogma.js`, probe in `_local/probe-fitting-dogma.js`;
`server/tests/fittingAttributeReads.test.js` checks every shortcut against the full computation it
replaces rather than against a number written down once.

**The leaves are fixed and the caller barely moved** — see the open item on splitting it, below.

## Instrumentation: the profile hid a third of the tick, and now reports cost per call

Sections nest — `npc.think.combat.modules.weapons` is inside `npc.think.combat.modules` is inside
`npc.behavior` is inside `npc` — and each recorded the same milliseconds again, so summing every row
exceeded the tick it came from and drove the `other(movement/destiny)` bucket to a flat `0.000`
behind a `Math.max` floor. Measured by hand, the honest remainder in a 108 ms fleet tick was **32 ms
with no name on it**: the second-largest thing in the tick, invisible.

Rows are marked nested when another *recorded* label is a strict prefix at a dot boundary, and only
unnested rows count toward the total; the bucket is renamed `other(uninstrumented)` and is allowed to
go negative rather than lie. Only recorded ancestors count, which is load-bearing — inferring them
from the dots alone would demote every `mv.*` row and take the whole movement lane out of the sum.
Nested rows print with a `↳`, and every row carries **ms/call** beside ms/tick, which is the number
these decisions actually turn on.

The largest unmeasured span was worth naming: `mv.prologue` runs the tick's start to its first
measured section and costs **17–24 ms**, of which `mv.prologue.subwarpPlan` —
`prepareActiveNativeSubwarpPlan`, one detached snapshot of the whole scene, built unconditionally
every tick — is 97–98%. `mv.planRefresh` after the subsystems is a further 3–6 ms and is only the
currency check; it re-enters the same function and hits its tick-sequence memo rather than building a
second snapshot. With those three rows in, `other(uninstrumented)` sits at −1 to −2.4 ms, so the tick
is fully accounted for and the small negative is the runtime-level sections counted against a
scene-only total. `tickProfiler.js`, `runtime.js`;
`server/tests/tickProfilerNesting.test.js` pins the rule, including that `mv.*` stays top-level and
that `npc` never adopts `npcSomething.child`.

## Instrumentation: the NPC module sync named its expensive pass

`npc.think.combat.modules` was ~96% of a combat think and no row said which of its six passes owned
it. Each has one now, and the answer is decisive: **`syncNpcWeapons` costs 18–36 ms per sync against
1.2 ms for `deactivate`, `hostile`, `assistance`, `self` and `capital` combined** — a 20:1 margin.
`getNpcWeaponModules` is exonerated at 0.38 ms, ~1.5% of its parent, so the cost is in the body rather
than in enumerating the guns. Weapon maintenance runs on only ~45% of thinks and still dominates, so
this is the sync body and not the cadence.

One level deeper settles it over ten blocks: **`scene.activateGenericModule` is 13–49 ms for a single
call**, 88–97% of the sync, against 1.09 ms for `estimateNpcWeaponEffectiveRange` and 0.35 ms for the
enumeration. Its call count equals the sync count in 9 blocks of 10 — weapon banks collapse a hull's
turrets to one master module — so that is one module activation costing 13–49 ms, the most expensive
single operation found anywhere in this tick, **and it is the same call a player makes when they click
a gun**. The range estimate was the standing suspect and it was wrong: it does build a full uncached
dogma weapon snapshot to read two numbers off it, and it costs a millisecond.

**Every timer sits inside its gate rather than around it**, so the call count is syncs actually
performed and per-call cost is honest. Rows are off unless `EVEJS_TICK_PROFILE=1`.
`npcBehaviorLoop.js`.

## The headless harness: it was measuring a sleeping scene and reporting zeros

A scene with nobody in it sleeps between deadlines — stock behaviour, shipped in 0.12.6 — and a
headless scene never has anybody in it. Asking `profileFleetTick.js` for 200 ticks on a 20-hull duel
got **0 of them into the scene**: every per-tick cost printed `0.000`, and the 0.08 ms wall it did
print was the runtime's prologue deciding not to tick.

Two fixes, because it is two problems. The harness sets
`EVEJS_DISABLE_NPC_COLD_SCENE_SLEEP=1`, which is what production looks like — a live fight always has
a session on grid, so a live scene always ticks. And the profiler prints
`scene ticks taken N of M requested` and divides every per-tick cost by N rather than M, so a
sleeping scene can never again read as a cheap one. The same duel reports 200 of 200 ticks and
0.78 ms of scene work. **Nothing got slower.** Re-taken headless numbers are in
[FLEET-SCALE.md](../FLEET-SCALE.md#re-taken-2026-08-27-scene-awake-every-tick-counted); the
live-fight numbers there are unaffected, because a scene with a player in it never slept.

Spawning a fleet, priming a fight, ticking the real engine and measuring where the hulls ended up all
lived inside `profileFleetTick.js`, so the only way to ask "where did this fleet go" was to run a
script and read seven numbers off a console. That work is `server/scripts/flightHarness.js` behind
`flyScenario(spec, ticks)`; the profiler is the adapter that prints the report and
`server/tests/fleetTrajectory.test.js` is the one that asserts it. Same scenarios, same flags, one
addition: `--sim-step MS` advances a fixed amount of simulated time per tick instead of however far
the wall clock got, so 600 ticks is a minute of flight on any machine. Off by default, because the
numbers in FLEET-SCALE.md were taken without it.

## What is still open

**`activateGenericModule` is the largest named cost in the tick, at 13% of non-idle time, and it
barely moved.** Live, `getModuleChargeGroupIDs` went 7.8 s → 0.20 s, the ship-location memo copy
6.0 s → 0.20 s and `cloneAttributeMap` 16.5 s → 7.2 s, all confirmed. But
`npc.think.combat.modules.weapons.activate` went only **28.2 → 24.9 ms per call, against a 19–30 ms
block-to-block spread**. The dogma work was 39% of the call and most of the avoidable part is gone;
the other 61% of a ~2,380-line function has never been split and is what holds the number up.
**Split it before doing any more work on the fitting layer** — the same mistake is otherwise
available twice.

**Attribute maps being numeric-keyed plain objects is the root cost under the fitting layer.** Any
copy is ~15 µs where a `Map` is 2.8 µs. The fixes above removed the copies that were avoidable; the
ones that remain are structural and need the dogma layer moved to `Map`, across `liveFittingState.js`,
`weaponDogma.js` and `runtime.js`.

**The interaction-scope guard is now the largest leaf under visibility, at 11.4 s.** It replaced
roughly 30 s of fifteen-pass work and halved `resolveEntityInteractionScope` (40.9 → 21.4 s), but
probing 34 field names across two containers per entity per session per tick is itself the cost now.
A cheaper presence test, or a per-entity memo with a real invalidation story, is the obvious
follow-up.

**The deep-clone-on-read tail is untouched: ~12.5 s of the profile.** `cloneValue` is
`JSON.parse(JSON.stringify(...))` in three places that call it on a read path —
`dungeonRuntimeState.js:122` (5.1 s, mostly `getInstanceSnapshot` cloning a whole dungeon instance
record per visibility check), `livingUniversePilotDirectory.js:69` (4.3 s, `listPilots` cloning every
pilot per call) and `npcDefaultConcordRules.js:22` (3.1 s, re-cloning every generated CONCORD rule in
the universe on a cache *hit*). Identical in shape to the `npcCargo` fix that already worked. Each
needs its callers audited for mutation before the clone can be narrowed, which is why none were done.

**`listCollectionRowsByOwner` still scans**, 3.4 s under `activateGenericModule`. The owner index its
own comment predicted would be "the next step if it ever matters again" is that step, and it needs
every mutation path into the store mapped first.

**Naming a wreck still costs 0.5–1.3 s per distinct hull; it has been moved off the tick, not
removed.** `resolveItemByName` (`itemTypeRegistry.js:313`) is the chat resolver and a miss scans the
whole item registry twice, once for a substring and once for Levenshtein. An exact-match lookup for
the wreck path would delete the cost rather than relocate it; the resolver is shared with chat, so it
needs care. A residual outlier remains — 6% of 100-tick windows still spike, worst seen 1,118 ms —
and it has no explanation yet.

**The module teardown sweep runs on every think of every hull that is in a fight but not cleared to
shoot**, with no maintenance cadence, measured at 0.63 ms per call
(`2026-08-27-teardown-sweep-cadence`).
