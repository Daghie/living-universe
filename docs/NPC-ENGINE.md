# The NPC think, and the parts of it that read backwards

`server/src/space/npc/npcBehaviorLoop.js` is about 6,200 lines and decides, per hull per think, where it
goes and which of its modules come on. Most of it does what its names say. This document is the
handful of places where the name is misleading enough to cost a session — every entry here was
learned by reading three separate regions of that file, and re-learned by the next session.

Two of its neighbours carry the combat half: `npcCombatExecution.js` coordinates a think's lanes,
and `npcModuleLanes.js` holds the four module lanes themselves. Neither needs a world to test.

For fits and ammo, read [SHIP-DOCTRINES.md](SHIP-DOCTRINES.md). For where the tick time goes, read
[FLEET-SCALE.md](FLEET-SCALE.md). This is what the loop *does*, not what it costs.

## Testing NPC commands without starting the world

NPC commands enter the scene through `npcScenePort.js`. Callers pass the acting
entity; the adapter builds the session required by the runtime. The adapter also
owns active-effect lookup, weapon-bank lookup and the movement fields used by
dormancy. Player validation, damage, destruction and presentation remain in the
runtime. No runtime code moves and no new events are emitted.

The adapter preserves the existing session formats for ordinary combat, capitals,
mining, test NPCs, repair shows and superweapons. These formats differ in pilot
identity and scene scope. Keep that compatibility until a separate behavior change
has tests for the affected callers. Existing session-builder exports remain for
callers outside the think loop and for scope tests.

`server/tests/helpers/npcGrid.js` is a fake **scene**, not a fake port. Production
resolves its own adapter over whatever scene it is handed, so a case driving the
grid drives the real `createNpcScenePort` — session translation included — rather
than a hand-written stand-in that could drift from it. Commands therefore arrive
session-first exactly as the runtime's do, and the fixture resolves them back to
the hull through `_space.shipID`. It holds entities, pending locks, completed
locks, active effects and recorded commands. Its explicit clock completes locks;
an activation callback can reject a module attempt. The combat coordinator,
module-lane and defensive-module suites share this fixture. Real equipment
classification and NPC decisions run against it, including weapon retargeting and
propulsion hysteresis.

There is no production branch admitting the fixture. `getNpcCombatPort(scene)`
has one resolution path — build the adapter, cache it per scene and profile — and
a scene field that only tests ever wrote is not one of its inputs.

The fixture does not calculate dogma, damage or destruction. A successful fake
activation proves that the NPC requested the right action, not that the real
runtime applied its damage. Run the world lane for that distinction, including
the pirate-hunt scenarios. `npcScenePort.test.js` checks production command
forwarding, session compatibility and the effect queries shared by both adapters.
## Target admission and its clocks

[npcCombatTargetAdmission.js](../server/src/space/npc/npcCombatTargetAdmission.js)
owns combat target admission. The behavior loop and hunter sensors use its rules;
flight promotion uses its faction admission helper. Visibility, warp, cloak,
invulnerability, capsule ownership and drone size restrictions still apply after
a target earns admission through hostility or an order.

Hull self-defence uses the source scene's simulation time, matching the timestamp
written when it was attacked. Future aggression timestamps do not grant admission.
Aggression uses one inclusive 60-second window per attacker, `npcThreatMemory.MEMORY_MS`, for
pirate retaliation, living self-defence, alliance defence and escort response alike. Self-defence
admission used to run on the faction hostility window instead, which ended on a different
millisecond from the retaliation it was supposed to authorise. A controller restored from the
store carries only the older single-attacker fields; the threat memory adopts them on first read,
so there is no second store and no branch choosing between the two.
Faction-wide aggression
timers deliberately use wall time, matching their writer and the configured
wall-clock duration. Time dilation therefore extends hull memory in real time,
but does not extend faction-wide hostility. Pirate hunt coordination and flight
reports use LU simulation time. Hull sensor reports, visibility, protection and
cancellation use the hull's scene time. Reports cross that boundary as copies
with rebased timestamps. LU writes native orders on scene time, converting their
deadline, precise fix and tackle rendezvous before the native store receives them.
Report age and lifetime survive either direction, even
when an accelerated or restored test world has different LU and scene clocks.
Retaliation keeps using the hull's scene clock after its hunt order expires.

Designated pirate scouts keep their predator posture and existing movement modes.
They admit unprovoked targets only when their effective hunt order is committed
to that target, including the existing tackle and response-release checks.
Threat-memory retaliation still permits return fire. Ordinary raiders keep
engaging on sight in staging, returning and regrouping modes.

NPC owners can declare symmetric group relations through
`engine.npcCombatRelations.set(leftGroup, rightGroup, relation)`. Relations are
`hostile`, `friendly` or `neutral`; `null` removes a declaration. Assign the
namespaced group key to `controller.combatGroupID`. Same-group hulls are friendly,
declared enemies need no shared operator, and neutral groups hold fire. Declarations
live only in memory, so their owner must rebuild them on startup. Alliance AI
redeclares its two sides when tagging hulls. Existing ungrouped encounters retain
the mutual `allowFriendlyNpcTargets` handshake and `combatTeamID` protection.
Explicit relations take precedence over hunter affiliations and manual orders.
Ungrouped manual attack orders retain their existing override of NPC friendliness.

## Who shoots first is a posture, and the posture is stamped at spawn

`server/src/space/npc/npcEngagementPolicy.js` holds three doctrines and nothing else. Every living
hull carries exactly one as `entity.npcEngagementPosture`, written once in
`livingUniverseRuntime.adoptSpawnedFlight` from the flight family and the actor's role.

| Posture | Who | Opens on a player when |
| --- | --- | --- |
| `predator` | any `aggressiveSpawn` family — pirate gangs, including their own escorts | **on sight**, in lowsec, nullsec and wormhole space. In highsec, on the old timer-or-standing test |
| `responder` | `escort` and `police`, the two `armedResponder` roles | the player's **aggression timer** against its faction is running. Never on standing. One exception (b22 #392): a **pirate faction's police wing in its own home** also starts on a non-friendly player (standing <= 0, not pod, not its corp/alliance) when the would-win start check allows it, and reports him; it is woken only while such a player is on its grid, and never stamped `predator` |
| `bystander` | everything else — haulers, miners, couriers, shuttles | same as responder, and it runs while it does it |

Three things about that table are easy to get wrong.

**The family beats the role.** A pirate gang's escort wing is a predator. Asking the role first would
give a Guristas Caracal the police doctrine.

**A reputation is not a crime.** `responder` and `bystander` read
`factionHostilityRuntime.isAggressionHostile` — the timer half alone — where everything else reads
`isHostile`, which is the union of the timer and the shoot-on-sight standing floor. A patrol that
opens on standing opens on a player who has done nothing in front of it, and that is not what a
patrol is. **This is the only difference between the two functions, and picking the wrong one is
invisible until a player with bad standings flies past a police wing.**

**"The player shot one of mine" needs no separate machinery.** `noteNpcIncomingAggression` marks the
victim's *faction* hostile to the shooter and promotes the victim's whole *flight*, so an escort
answers for the hauler it was hired to guard and a patrol answers for a wingman, through the one
timer. There is no witness radius. Each hull's threat list records damage to that hull;
promoting its wingmates grants them aggression knowledge without copying the damage.

## Retaliation remembers damage from multiple attackers

NPCs remember up to 64 attackers on their live controller. The existing killmail
damage hook supplies actual applied damage, while offensive activations and pack
alerts supply aggression with zero damage. Killmail totals and wreck ownership
keep their existing accounting. No world migration or new configuration is needed.

Ordinary retaliation picks the eligible attacker with the most accumulated damage.
A challenger must exceed a remembered current target's damage by 20 percent to
replace it. Equal damage keeps the current target, or picks the lower ship ID if
there is no current target. Existing profile switch timers, disabled switching,
and switch chances still apply. Manual orders keep their own target. Drifters and
capitals use the threat winner for their aggression and preferred-target bonuses;
their switch timers, entosis, pod and other specialist priorities remain in charge.

An attacker's damage accumulates while it stays active. Sixty simulation seconds
without aggression expires that attacker's entry, independently of other attackers.
Returning after expiry starts a new total. This is encounter contribution, not a
rolling damage-per-second measure. Damage from drones and fighters joins the
launching hull's contribution when the source ship ID is available. A remembered
pilot can be answered on a replacement hull, but corporation membership alone does
not identify a pilot. Non-damaging EWAR establishes aggression without an invented
damage weight, so it cannot displace a ship that has dealt damage by itself.

All remembered attackers remain eligible for self-defence, subject to normal
friendliness, visibility, warp, cloak, invulnerability, drone and pod restrictions.
Ordinary retaliation can reach outside acquisition range up to the leash. If the
strongest attacker is unavailable, selection considers the others. Expiry does
not revive the old last-hit slot; ordinary unprovoked acquisition may still find
the same ship if the profile permits it.

The list lives in a WeakMap keyed by controller, so replacing a controller starts
with no memory. On overflow, the weakest
contributor is dropped, oldest first on equal damage. Selection checks at most 64
entries and scans the scene at most once when pilot fallback is needed.

**It is the only store.** `lastAggressorID` / `lastAggressorOwnerID` / `lastAggressedAtMs` are a
projection of it, not a parallel memory: `npcThreatMemory.noteAggression` is their one writer, and
a controller carrying them without a list — one restored from the store, or one a test or a verify
script stamped by hand — has them folded in on first read. Saving a world still serializes the
three fields, which is what survives a restart. Alliance defence (`allianceDefenceRuntime.contact`,
`allianceFleets.detectAggression`) and escort response (`livingProtectionCombat.contacts`) read
`threats()`, so they answer the hull doing the damage rather than the last one to land a shot.
Readers never prune, because alliance defence reads on wall time while the combat loop writes on
scene time and a pruning reader would drop live entries out from under the other clock.

The regression cases cover token hits, repeated activations, switching margins,
independent expiry, invalid targets, drone contributions, memory limits and target
admission. The behavior-loop cases also exercise ordinary, passive, capital and
Drifter selection through the production damage-recording hook.

### A hunt order is about hunting, and `staging` is most pirates most of the time

`allowsHuntOrder` in `npcCombatTargetAdmission.js` is the single gate on whether a living pirate may
hold a target at all, and `isValidCombatTarget` consults it before anything else. Two modes still
refuse: `stalking`, because a scout's whole job is not being seen, and `committed`, which names one
hull. **Everything else — `staging`, `returning`, `regrouping` — engages what is in front of it.**

That distinction is load-bearing and was missing. `pirateHuntOrders.get` answers `{mode: "staging"}`
for *every* living pirate whose flight has no hunt on, which is most of them most of the time, and
refusing the target there took four things at once: the target, the weapons and EWAR lanes,
the orbit band, and the drone wing — `syncFlightDroneEngagement` asks this same question. A gang
stood on a grid being shot and did nothing until someone landed a hit on it, then stopped again
sixty seconds later when `npcThreatMemory` expired. That sixty-second cycle is what a player saw as
drones going out and coming straight back in.

Three call sites read the same rule and all three have to agree:

| Caller | Asks | Was |
| --- | --- | --- |
| `isValidCombatTarget` | may this hull hold this target | refused every staging pirate |
| `handlePirateHuntOrder` | stand down and flee-warp, or fight | stood down with a hostile on grid |
| `syncFlightDroneEngagement` | launch or recall the wing | asked **without the controller**, so threat-memory retaliation never counted |

**A hull that is not hunting is still allowed to be in a fight.** `handlePirateHuntOrder` takes the
resolved target and returns false — falls through to the ordinary think — whenever one is on the
grid and the mode is not `stalking`. Target resolution moved above that gate to make this possible;
it is the same work in the same think that every non-pirate already did.

`pirateHuntMovement.committed` honours the same rule for its two warps: a tackle run does not start,
and a response hull does not warp back to its rendezvous, while a hostile that is not the hunt's own
mark is on the grid. The tackle guard sits **before** the run is stamped, because stamping is what
spends the hunt's one outbound leg — deferring it after the stamp reads as "you have already been".

**A hull with no posture reads as `null` and gets the legacy behaviour.** Belt rats, dungeon rats,
Drifters, alliance war fleets and hired escorts are all deliberately outside this: they are spawned
into a fight that already has rules.

### The security band, and what an unknown system means

`getSecurityBand(systemID)` is highsec at `>= 0.45`, nullsec at `<= 0`, lowsec between, and wormhole
by system-ID range (31,000,000–31,999,999). It caches per system forever, because system security is
a static SDE fact and the admission check runs per candidate target per think.

It lives in **`server/src/space/securityBands.js`**, a leaf whose only dependency is world data, and
it is the one derivation in the tree: the engagement policy, the lowsec corridor authority, the
empire and corporate territory maps, the ore and ice authorities, the conflict casualty tables, the
economy route planner and the protection withdrawal rule all route through it. A second cohort used
to split highsec at 0.5, which made the 119 systems between 0.45 and 0.49 highsec to the corridor
map and lowsec to the casualty odds; there is one threshold now. Adding a second one back is the
defect, not the fix — `lowsecCorridorPolicy.json` is refused outright if it restates them.

**An unresolvable system returns `null`, and `null` is not nullsec.** `isHuntingGround` reads false
for it. A lookup miss must never hand a pirate a licence.

### Waking is a separate gate from shooting

A living flight spawns `nativeAmbient`, and **every behavior tick path skips a `nativeAmbient`
controller before `nextThinkAtMs` is even consulted**. So whatever the admission check would permit,
a hull that never thinks never does it. `livingUniverseRuntime.syncHostilityPostures` is the gate in
front of all three doctrines, and it asks a different question per posture: a predator outside empire
law wakes for a player being in the room at all, and everything else wakes for aggression.

If pirates are not engaging, check that gate before checking the admission check.

### Lifecycle ownership survives combat promotion

Generic combat dormancy and anchor relevance exclude `livingUniverse`,
`industrial_hireling` and `allianceAi`, including their startup rules. LU's
promotion changes `runtimeKind` to `nativeCombat` but keeps `operatorKind`.
Removing these ships through generic dormancy would leave their owner's live
IDs behind and turn virtualization into a false hull and equipment loss.

LU mission journeys handle unobserved travel and holding through
`cleanupPhysicalFlight`. Promotion alone does not pin a flight: active effects,
locks, tackle and the existing recent-aggression grace do. Once quiet, LU
captures condition, modules and cargo before clearing its physical identities.
The hostility sweep also releases a quiet promotion back to `nativeAmbient`.

As a defensive check, the loss ledger ignores a missing hull when its native
entity and controller rows still exist, match its system and identify LU as the
owner. Native destruction cascades both rows; dematerialization retains them.
`getStoredNativeHull` reads only that pair after the store's existing root
validation, so repeated checks do not clone the whole native collection. LU
captures a stored survivor's condition and fit before its own cleanup too.
This is surviving-hull evidence, not a destruction-receipt redesign: absence
without those rows still follows the existing loss accounting. Successful
native dematerialization logs `[NpcDematerialization]` with entity, operator and
reason; missing-hull casualty booking logs `[LivingFlightLoss]` once per hull.

## Fleeing is a movement mode, and hunting is a warp

Both are in `npcBehaviorLoop.js`, and both are the same shape as the Drifter pursuit that predates
them.

**`movementMode: "flee"`** is the whole of the bystander doctrine. `syncNpcMovement` reads it and
issues `gotoPoint` at a point 1,000 km directly away from the target — it is the only mode that flies
*away* from its subject, which is why it computes a point instead of naming an entity. The point is
re-issued only once the geometry has moved 50 km, because a goto re-issued every think is a hull that
turns on the spot instead of accelerating.

The guns and the EWAR stay live. "Defend yourself while trying to leave" is one behaviour, not two.

**`movementMode: "alignout"`** (#85) is `flee` with a destination. The order carries a `gotoPoint`; the hull
flies at that point instead of away from the threat, counts as fleeing everywhere `flee` does (the flee
propulsion lane, the align-then-warp, guns and EWAR left live), and `tryNpcFleeWarp` warps it to that
point rather than 10,000,000 km away. A hull held by a warp scrambler cannot take the warp, so it stays
pointed at its exit and keeps fighting until the tackle breaks. With no usable point it flies as a plain
`flee`. The mining layer is the one caller: `engageTackledFleetHulls` gives each held hull an attack order
with this mode and the fleet's origin anchor, which is where the rest of its wing warped to.

Two things ride with the mode:

- **`syncNpcFleePropulsion` replaces the chase lane**, which would read "target is close, cut the
  drive" and put the afterburner out on exactly the hull that needs it. Real fitted modules only —
  the chase lane's synthetic fallback exists to give rats a plausible chase speed, and handing the
  same free boost to every fleeing freighter makes them uncatchable.
- **`tryNpcFleeWarp` leaves after an 8-second align**, measured from the first think in which the
  hull was both fleeing and had something to flee from. `beginNpcWarpToPoint` refuses while warp
  scrambled, so tackle is honoured without this code knowing what tackle is.

**Hunting is two halves in two files, and the split is by distance.** In-system,
`publishNpcPursuitSighting` stamps the mark's position and character onto every controller in the
predator's flight while it can still be seen, and `tryNpcPredatorPursuit` warps after it from the
branch where nothing was acquired — before the teardown that would otherwise send the gang home. It
gives up at 30 seconds, and at 150 km, and immediately if the gang is standing in lawful space.

Across a gate, `livingUniverseRuntime.tryFlightHuntPursuit` runs in `tickPhysical` ahead of the
empty-scene fallback, because the mark leaving is what empties the scene. It holds the gang in the
mark's system, or follows them into the next one — **but only onto the next system of the flight's
own route**, forward or backward, reversing direction if it has to. A flight's `currentNodeIndex` is
load-bearing in six other places and the gang does not get a route it was not given. Highsec ends the
hunt outright and the mark is forgotten rather than waited for.

## An order has a name, and the name is a row

`server/src/space/npc/npcOrders.js` holds the whole order vocabulary as a table, one row per kind.
Before it existed an order was whatever object someone handed `issueManualOrder` — the normalizer
spread it through untouched — and five separate regions of the behaviour loop each re-read the raw
order and decided independently what it meant. Adding a kind meant finding all five.

The nine kinds: `attack`, `orbit`, `follow`, `goto`, `holdFire`, `stop`, `returnHome`, `repair`,
`tackle`. Anything else is refused, not stored; `issueManualOrder` answers `NPC_ORDER_KIND_UNKNOWN`.

A row declares four things, and nothing outside that file gets to answer them differently:

| Column | What it decides |
| --- | --- |
| `target` | `combat` (a hull to shoot), `movement` (a thing to fly against), `assist` (a friendly to help), `none` |
| `onMissing` | the named target is gone: drop the order back to the profile, or hold it and acquire nothing |
| `movementMode` | the mode this kind implies, under the order's own `movementMode` and over the profile's |
| `lanes` | `weapons` / `hostiles` / `assist` / `lock`. `null` means "not this kind's call" |

`tickController` resolves an intent once per think and reads it. Two more row flags matter when a
hull acquires nothing: `standaloneMovement` (this kind flies with no combat target — `goto` and
`repair`) and `holdsPosition` (stay where the order put you rather than going home).

**Adding a kind is a row here.** If you find yourself adding a `type ===` comparison inside
`npcBehaviorLoop.js`, the thing you wanted was a column.

### `repair` and `tackle`

Both name something the engine could already do and had no way to be told to do.

- **`repair`** takes an `assistTargetID`. The assistance lane has always picked the nearest friendly
  in need on its own; the order names one and the lane prefers it while it is still reachable and
  still hurt. A named patient outranks a cycle already running on someone else. Patient dead, order
  still standing: the hull goes back to picking its own.
- **`tackle`** takes a `targetID` like an attack order but resolves `lanes.weapons` false and
  `lanes.hostiles` true. The teardown sweep leaves the EWAR alone while it is in force
  (`deactivateNpcWeapons({ deactivateHostile: false })`).

## The seven module lanes, and what gates each

A hull's modules are not one pass. They are seven, gated differently, and a module in the wrong
mental bucket is a module that silently never fires. **This table is the list.**
Five of the seven are dispatched by `npcCombatExecution.js`: capital, assistance,
self, weapons and hostile modules. Four of those five **live** in
`npcModuleLanes.js` beside it, and the coordinator reaches them through one
injected `lanes` object whose permitted members are the `LANE_INTERFACE` list in
`npcCombatExecution.js`. Only capital is still a separate callback, because it
lives under `capitals/`. The behavior loop resolves the target, order intent,
capital policy and Drifter state, then calls this owner to coordinate locks,
effective permissions, maintenance clocks and selective cleanup. Propulsion and
the Drifter superweapon remain in the behavior loop.

`npcModuleLanes.js` is deliberately **not** required by `npcCombatExecution.js`:
the lanes pull the whole fitting and dogma graph in through `npcEquipment`, and
the coordinator's single require of `npcScenePort` is what keeps it in the fast
lane. The behavior loop builds both and hands one to the other.

Target changes reset the combat clocks before movement can return early. Repair
orders and targetless support also enter through the execution owner, preserving
their immediate assistance attempt without requiring an enemy lock. Combat exit
keeps the existing order of Drifter reset, module cleanup, propulsion shutdown,
lock cleanup and movement shutdown.

| Lane | Function | Gate | Switched off by |
| --- | --- | --- | --- |
| **Weapons** — turrets, launchers | `lanes.weapons` (`npcModuleLanes.js`) | `maintainCombatLock && allowCombatWeapons && hasDesiredLock` | `deactivateNpcWeapons` |
| **Hostile** — EWAR: painters, webs, scrams, damps, jams | `lanes.hostiles` (`npcModuleLanes.js`) | the weapons gate with `allowCombatHostiles` in place of weapons, **plus** the target is a ship | the same sweep, unless the caller passes `deactivateHostile: false` |
| **Assistance** — remote reps, remote cap | `lanes.assist` (`npcModuleLanes.js`) | `allowCombatAssist` alone. No lock, because it locks the friendly it chose, and **not** `autoActivateWeapons` | the same sweep, unless the caller passes `deactivateAssistance: false` |
| **Self** — tank, hardeners, boosters | `lanes.self` (`npcModuleLanes.js`) | **outside** the weapons gate: it runs on being in a fight at all | the same sweep, unless the caller passes `deactivateSelf: false` |
| **Propulsion** — afterburners, microwarpdrives | `syncNpcPropulsion` | `useChasePropulsion === true`, then distance to the target, [which is not the destination](#chase-propulsion-measures-the-target-never-the-destination) | its own `deactivateNpcPropulsion`, never the shared sweep |
| **Superweapon** — the Drifter doomsday | `syncDrifterCombatSystems` | drifter combat state: cycle ready, turbo shield rearmed, target locked | **nothing.** The state machine that lit it is the only thing that puts it out |
| **Capital** — capital fighter and siege systems | `syncCapitalNpcSystems` | `maintainCombatLock && hasDesiredLock` | nothing, and it has no maintenance cadence either |

The three lanes with no shared teardown are the ones to be careful around: a propulsion module
survives `deactivateNpcWeapons` by design, and a doomsday or a siege cycle survives everything.

**Drones are not a lane and `npcBehaviorLoop` never touches them.** They are spawned entities, not
module cycles, and three separate sweeps own them: `configureConflictCombat` for encounter sides,
`miningNpcOperations.syncEscortDroneEngagement` for hired escorts, and
`livingUniverseRuntime.syncFlightDroneEngagement` for ordinary traffic. All three go through
`launchActorDroneWing` / `recallActorDroneWing`. Looking for drones in the lane table above is the
first wrong turn; the second is expecting the weapons lane's permissions to reach them, which they
do not.

**A lock-range miss never ends an item 14 stay (b22 #399).** `npcCombatExecution.cancelOpening` (weapons/lock
teardown when the escort has no lockable target) resets only the opening; while the stay's attacker is still local
(same scene, <= 250 km, not warping, not destroyed) and the hull is not escaping or warping, it calls
`engagementTiming.cancel(controller, undefined, true)` and the stay stays at stage 1. END remains with
`readDefenseStay` / `finishDefenseStay` (END 1-4).

The traffic sweep books its wing against the same per-system and global caps that count hulls, and
that reservation is the thing to be careful with: `npcPhysicalBudget` reads **any** change of
`shipCount` on a live reservation ID as `RESERVATION_ID_CONFLICT`, refuses, and does *not* release.
Since the booking is sized from the drone bay and the bay shrinks as drones die, the first casualty
used to wedge the sweep permanently — the wing could never relaunch and the original larger booking
held budget until the flight was torn down. `reserveActorDroneWing` releases and re-asks on that one
reason. A genuine capacity refusal still fails the second ask.

### What guards this table

The execution owner is tested directly in `server/tests/npcCombatExecution.test.js`.
The cases cover independent lane permissions, logistics with guns disabled,
cold-gun tackle, pending locks, retargeting, maintenance cadence, capital fire
clearance, Drifter suppression and selective cleanup. These tests use recording
dependencies and need no generated world.

The seam between the two halves is guarded from both sides in
`server/tests/npcModuleLanes.test.js`: the coordinator is driven across every lane
permission through a recording proxy and must touch nothing outside
`LANE_INTERFACE`, and `createNpcModuleLanes` must supply every name in it. That
pair replaced a regular expression that counted `npcCombatExecution.execute(` in
the behavior loop's source text, which only ever proved the extraction had not
been textually undone.

`server/tests/npcModuleLanes.test.js` checks the caller wiring and runs real repair,
tackle and tank modules together using the item registry. It also tests each
cleanup option in both directions: the requested lane survives and the other
lanes still shut down. It no longer parses indentation to infer permission gates.

The refactor preserves clock timing, including two less obvious rules: a target
change bypasses clock reads, so the next think can maintain modules again; and
assistance checks its cadence even when permission is disabled. Weapon and hostile
clocks are only read inside their permission gates. The blocked-weapon cleanup
still runs every think. Changing these rules is separate work.

`allowCombatWeapons` is the order's resolved `lanes.weapons` with drifter suppression applied, and
it resolves in this order:

1. The order's own `allowWeapons` wins outright when it is not null.
2. The order kind's row in `npcOrders.js` answers, when the row has an opinion — `holdFire`,
   `orbit`, `follow`, `goto`, `repair` and `tackle` all say false.
3. Otherwise: `behaviorProfile.autoActivateWeapons !== false`.

`allowCombatHostiles` resolves the same way against `lanes.hostiles`, and **every row except
`tackle` leaves it following whatever `weapons` resolved to.** Splitting them is what a tackle order
is: lock the hull, run the points and webs, keep the guns cold.

`allowCombatAssist` is the odd one out and deliberately so. It reads `lanes.assist`, no row sets it,
and no profile flag reaches it, so it resolves true unless an order says `allowAssist: false`. A
remote shield booster is not a weapon and never was.

### `autoActivateWeapons` does not mean weapons

**It gates every offensive lane, EWAR included.** A behaviour profile carrying
`autoActivateWeapons: false` because "this hull has no guns" also switches off its painter, its web
and its scram — the module is fitted, the fit validates, the hull flies the fight, and the module
never cycles. Nothing logs it as a refusal; the lane simply never runs.

This is exactly how the alliance FC commanders sat inert after being given target painters. The fit
was right, the supervisor's clearance was right, and the profile flag two files away made both
pointless. Both halves have to say yes: the profile flag *and* the manual order's `allowWeapons`.

**Reps used to be caught by it too, and are not any more.** The assistance lane was gated on
`allowCombatWeapons` until 2026-08-27, so a support hull whose profile said "no guns" also refused to
run its remote booster while it had a target. Fleet logi never hit it because the supervisor issues
`allowWeapons: true`, which is the only reason this was found by reading rather than by watching a
fleetmate burn. The lane now has its own permission, above.

Self modules are the exception worth knowing: `syncNpcSelfModules` takes `combatEnabled` and
`weaponsEnabled` separately, and inside it a `defensive: true` family gates on `combatEnabled`
alone. A hull that is in a fight but not cleared to shoot still runs its tank.

## Chase propulsion measures the target, never the destination

The propulsion lane's row in the table above, expanded, because the way it reads its distance is the
part that costs a session.

`syncNpcPropulsion(scene, entity, target, behaviorProfile)` decides whether the microwarpdrive is
lit by comparing `chasePropulsionActivateDistanceMeters` / `...DeactivateDistanceMeters` against the
distance to **`target`**. Its caller passes `movementSubject`, which is
`movementAnchorEntity || desiredTarget` — an entity, always.

**A hull flying a `gotoPoint` still has its drive gated on how far away its *target* is.** So a
battleship told to fly to a station 40 km away, while its called target sits 5 km off its nose,
reads as "already there" and never lights the drive. There is no path by which the goto point
reaches the propulsion decision. If a hull needs its drive to reach a point, the thresholds have to
be rewritten in terms of that geometry — which is what `allianceFcFleet.repositionPropRanges` does.

The whole lane is off unless `behaviorProfile.useChasePropulsion === true`.

## `agilitySeconds` is a time constant, so `speed × tau` is a distance

`runtime.deriveOfficialTauSeconds(mass, inertia)` is `mass × inertia / 1,000,000`, and the result
rides on the entity as **`agilitySeconds`**. It is the hull's velocity time constant, not an
align time and not a modifier: after the drive cuts, the hull covers roughly `speed × tau` more
metres before it has bled its boost.

Two consequences that are easy to get wrong:

- **`inertiaModifier` is the SDE attribute name and `agilitySeconds` is the runtime field.** Grepping
  the tree for the former finds nothing in the engine.
- The number is per hull and it is large for battleships. Two microwarpdriving fleets closing on
  each other eat a 7.5 km band in about two seconds, which is why a prop-mod cut computed from range
  alone puts hulls straight through their own orbit.

## The orbit distance comes off the fit, not off the profile

`server/src/space/npc/npcEngagementRange.js` answers "how far from the thing it is shooting should
this hull sit", and `tickController` applies it to the movement directive for every combat NPC that
is not a capital.

It used to be authored, in three places that did not know about each other:
`npcBehaviorProfiles/data.json` (`npc_brawler` 1,750 m, `npc_orbit_kiter` 9,000 m), the living
spawn overrides in `adoptSpawnedFlight` (pirates 4,000 m) and `configureConflictCombat` (attackers
7,500 m). None of them had ever seen the guns. A Rokh with 50 km of rail reach flew the same
4,000 m as the Daredevil beside it, and **1,056 of the 1,406 spawnable traffic profiles were
holding the wrong distance.**

**The number is a minimum across the arsenal, not an average.** Every fitted weapon contributes
`optimal + falloff/2`; every hostile module contributes its effective range; the band is
`0.75 ×` the smallest of them. So a hull holds where *everything it carries* reaches at once, which
is the point — pick the median and the short half of the fit never fires, pick the longest and the
scrambler two slots down does nothing all fight. A battleship with 90 km guns and a 6 km neut comes
in to use the neut, deliberately.

Three things about the measure are easy to get wrong:

- **Neither optimal nor `estimateNpcWeaponEffectiveRange` is the right input.** That estimator
  returns optimal + *full* falloff, which is the furthest a shot still lands at all — at the falloff
  edge a turret hits for about a sixth of its damage. Optimal alone fails the other way and it fails
  for exactly the hulls that matter: a short autocannon is a falloff weapon, `angel_raider` reads
  600 m of optimal, and banding off that parks a frigate inside its own hull radius. The first
  version of this did that and the probe caught it.
- **A living pirate's hull-attribute scram does not count.** `npcModuleLanes` refuses to activate a
  point that is not a real fitted online module for `livingUniversePirate` hulls, so one must not
  pull the orbit in either. `pirateHuntEquipment.fittedPoint` is the same test in both places.
- **It is a default, not an override.** A manual order naming `orbitDistanceMeters`, a movement
  anchor, and the capital doctrine's own weapon-derived range all win. Alliance fleets are therefore
  untouched: `allianceFcFleet` issues its `fleetMovementDoctrine` band as an explicit order.

The measurement walks the full dogma graph per weapon, so it is cached on the entity under the
weapon-bank cache's own signature — module IDs, types, slots, online state and loaded charges. A
reload or a swapped gun invalidates it and nothing else has to remember to.
`npcEngagementRange.test.js` holds the count to one measurement per fit across 25 thinks.

## Orbit orders stop being orbits at a named distance

`resolveOrbitBandThresholds(orbitDistanceMeters)` returns `{ reacquireMeters, settleMeters }`, and it
is exported from `npcBehaviorLoop.js` for the reason it exists: handed an orbit order for a target
further out than `reacquireMeters`, `syncNpcMovement` does not fly an orbit at all. It issues
`followBall` — a straight line to a keep-at-range point and a full stop on arrival.

Five hulls of a wing on one target therefore fly down a single wire nose to tail, arrive nose-on, and
sit facing the thing they are shooting. That is the engine doing what it was asked. Mod code that
wants an orbit flown as an orbit has to hand movement back inside the band, and it should import the
helper rather than restate `radius + Math.max(1_000, radius * 0.2)` — that literal lived in two files
for a while, one of them stock EveJS that gets hand-merged at every upstream release.

## Automated fight scenarios

The chat commands and world tests share fight staging through `npcFightScenarios.js`.
`npcTestService.js` validates the player's session and supplies the real runtime dependencies.
The factory itself imports no world, so another scene adapter can reuse the staging without
booting the server. It does not provide an in-memory combat implementation.

`stageNpcFight(scene, anchor, options)` returns the usual spawn result. On success,
`data.scenario` provides `step(ticks, stepMs)`, `observe()` and `dispose()`. Observations contain
each staged ship's target, pending and completed locks, active module IDs, condition, and
whether it remains on grid. `losses` lists staged ships no longer on grid. The driver advances
the supplied scene's clock and gives each staged controller a turn after the scene tick, so
the production scheduler's wall-time budget cannot starve a test opponent. It still runs real
combat, including hit randomness, so checks use bounded outcomes rather than exact damage totals.

The chat defaults remain random opponents, replacement of the previous test group, and immediate
lock priming for free-for-all fights. Automated cases pass fixed catalog entries,
`clearExisting: false`, and `prime: false` to exercise natural lock acquisition. Disposal removes
only that scenario's ships. A test that produces kills must also drain and shut down the killmail
worker pool before its scratch database is removed.

The world cases cover duels, a gang targeting the player, and the chat adapter's immediate duel
priming. Hunt and camp cases use `tests/helpers/npcHuntScenarios.js` to replay the real coordinator
and journey code to a named checkpoint. Each case starts afresh and closes its scenario in test
cleanup, so a targeting assertion does not prevent the cancellation checks from running.

From `server/`, run these cases with:

```bash
node --env-file=tests/world.env --test tests/npcFightScenariosWorld.test.js tests/pirateHuntWorld.test.js tests/virtualPirateHuntWorld.test.js
```

They require generated world data. The fast lane skips them explicitly; its separate
`npcFightScenarios.test.js` checks import isolation, placement, partial-spawn cleanup, clock
validation and detached observations without loading a world.

## Where to look when a module does nothing

In order, because this is the order that finds it fastest:

1. Is the fit right? `node server/scripts/reportDoctrineReach.js`, and the doctrine sweep.
2. Which lane is the module in?
   [The lane table](#the-seven-module-lanes-and-what-gates-each). A painter is **hostile**, not a
   weapon; a remote booster is **assistance** and answers to neither the profile flag nor a lock.
3. Is `autoActivateWeapons` false on the behaviour profile? This one only reaches weapons and EWAR.
4. Does the manual order set `allowWeapons: false`, or is it an `orbit` / `follow` / `holdFire`?
5. Is there a lock? Weapons and hostile both need `hasDesiredLock`.
6. Is it a prop mod? `useChasePropulsion` has to be `true` on the profile or the lane never runs at
   all, and the distance it measures is to the **target**, not to where the hull was told to fly.
7. `EVEJS_LOG_LEVEL=1` and look for `npc.tick.weapons-blocked`, which prints all four flags.

## Living Universe capsuleer recovery

A confirmed Living Universe hull loss keeps the same pilot identity. The pilot clones at the
station home frozen when the original hull died. Home changes apply to the next loss. Boarding
requires a complete issued fit from finite stock, supplied at home or fetched under the rule
below. Disabled stock leaves the pilot docked. Recovery does not run genesis grants or the historical S1 correction.
Pilots keep their employer and role. If a pilot's corporation record changed while it was dead,
the lost fit still settles with its original issuer and the replacement comes from the pilot's
employer's finite stock at the frozen home.

### Haulers before fetching a replacement

A grounded pilot's hull, modules, ammunition and drones remain stock gaps at home for the
ordinary hauler and factory planners. There is one continuous **45-minute** clock while a
complete fit is missing there. Assignment of a hauler, factory work and partial deliveries
do not restart it. A complete fit at home resets it and takes the normal local boarding path.
If supply is still incomplete at the deadline, the pilot reserves its exact role fit at a
legally reachable station of its own faction, including that station's spare stock, and
undocks in a Capsule to collect it. No complete fit anywhere means continued waiting.

Confirmed destruction of a carrying supply load lets the pilots whose existing home/item
gap contributed to that job fetch earlier. The job freezes those pilot identities,
generations and waits; later losses do not release a different pilot's wait. Cancellation,
delay, a missing flight and loss of a crew member without cargo do not prove destruction of
that supply. A load assigned or delivered after the pilot leaves may become spare stock.

The capsule travels through normal gates and warp, materializes when observed and remains
subject to tackle and player attacks. NPC pilots never target capsules, including an old
pod-kill setting or manual NPC attack order. The one exception is the probe gank (off by default,
`livingUniverseGankEnabled`): in null sec its wing may lock the capsule 5 s after the ship dies. Enemies in
Abyssal sites and Drifters are not NPC pilots of LU: they may target a capsule where stock
EveJS lets them (`mayTargetCapsule`, `npcCombatTargetAdmission.js`). A destroyed fetching Capsule releases the fit
still reserved at its source and restarts the pilot's stock check and wait at home. The
source fit never enters that capsule's wreck. Boarding at the source spends the same
reservation once; the pilot then flies the issued ship home. A wing takes no new work until
every pilot is at home with a ship. Existing task and casualty recovery retain their owners.

Unreachable complete stock leaves the pilot waiting and writes one server warning on a
changed blocker, naming the pilot, exact ship, pilot station/system, stock station/system
and route refusal. It grants no travel exception. Existing saved trips load without a
migration, population reseed or stock grant.

### Return trips and custody

Individual return trips use the shared mission journey: gate travel off-grid and physical hulls
when observed. The one-second population module spends the existing flight budget, with deadline
queues and bounded pilot, observed-system and group indexes. A vanished projection alone is not
a death. Native removal first records the exact pilot, issue token, generation and wreck custody;
only a confirmed original-hull removal can consume that loss. Cleanup does not book casualties.
A returning pilot whose group moved on while it waited to rejoin goes back to travelling and
follows the group to its new system.

Noncombat removal safely docks the original pilot at home with its same issued ship, fit,
damage and remaining fitted ammunition or drones. Its actual cargo returns to home stock once;
the mining hold and saved journey cargo are cleared after that stock receipt. This creates no
replacement, casualty, clone recovery or claim hold. Generic NPC clears and mining lifetime,
departure, response and managed-fleet cleanup skip active LU ships. Direct controller, store
and scene removal use the durable safe-return boundary. A stale topology purge also preserves
LU hulls. Observer dematerialization and empty
scene disposal also defer to the active LU operator. Ordinary captured flight docking,
gate crossing and dematerialization remain representation handoffs. Combat requires its
canonical destruction intent and cannot fall back to safe return.

Each adopted LU hull also persists a projection identity: native IDs can repeat
after restart while the same pilot keeps its original issued fit. Safe-return
receipts include this identity so a later sortie returns its own cargo once.
Saved legacy employers retain their existing corporation ledger and issued fit.

A surviving wing continues its work without the docked pilot. When the entire sortie has
returned safely, its flight docks at home as well. A pilot rejoins only at its actual home berth;
a flight with no available pilots cannot perform virtual work or depart. Startup finishes pending
returns before reconciling native leftovers and preserves each docked pilot's home location.

Miners, ice and pirate-supply miners, salvagers, shuttles, couriers and market operators release
the old task and start a durable one-hour claim hold. Haulers return to base for the next job.
Manufacturers retain their workplace: installed jobs keep running, while new work requires the
pilot physically present again. A returned Manufacturer rejoins its flight when that flight is
docked at its workplace. The separate Manufacturer workplace change supplies the reviewed
workplace declaration and inheritance policy.

Multi-role miners and their support pilots killed while fitted for ice or gas follow the
owner's #252 exception: board a finite ore spare at their frozen home, then refit and rejoin
if that same task remains active. If the wing is returning, they wait at home for its next
departure. They do not impose the ordinary miner's one-hour task hold. See
[multi-role fits and custody](SHIP-DOCTRINES.md#multi-role-miners).

A surviving group keeps working only with its required crew and cover. Otherwise it seeks a
station within five jumps that it can reach on a legal path and that its faction may dock at,
preferring the employer's own nearest base, travels there and waits for reinforcements. When
reinforcements arrive the task's original owner gets its journey back. After an hour at
that station it cancels the task: escorts release their assignment, miners return to base, and
haulers carry surviving goods back to origin. Returned goods remain unavailable for another hour.
Destroyed cargo stays destroyed; surviving quantities are never redistributed onto a replacement.

Coverage follows the owner's 3 October 2026 scope: all Living Universe empire and pirate pilots.
The alliance war (Otosela Compact and Uemon Directorate) is an off-by-default proof of concept,
not part of Living Universe, and keeps its own fleet loss and respawn rules; the LU Monitor's
skirmish and FC demonstrations stay one-off spawns (owner decision, 3 October 2026). Belt rats,
mission/site/dungeon NPCs and ambient mining groups are not capsuleers and keep their existing
respawns. Triglavians, Drifters and the imperial procession are excluded. Player-hired crews are
deferred and keep their current contract and replacement behavior. `capsuleerRecovery/scope.js`
enforces this boundary when a native hull registers its loss owner.

A retiring casualty keeps its identity and recovery until its replacement reaches settlement;
retirement cannot delete an active clone. A historical off-home issued fit returns to its original
issuer through the existing custody receipt, checkpoints that return, then waits for a finite
home fit. Replay never credits the return twice or grants stock at home. A pending native
destruction of that exact pilot life blocks adoption and boarding until its outcome settles.
The historical S1 correction and the two-spare entitlement rules remain unchanged.

See [assignment custody](FLIGHT-ASSIGNMENTS.md#capsuleer-casualties-and-task-holds) and
[durable recovery records](LIVING-ECONOMY-PERSISTENCE.md#capsuleer-recovery-records).

## Pirate raids on tracked trips, and late attackers

Source: `livingConflictRuntime.js`, `livingFlightAssignments.js`, `livingMissionJourney.js`, `livingUniverseRuntime.js`.
Tests: `livingB22LateAttackers`, `livingB22ArrivalWindow`, `livingB22PirateTargets`, `livingB22PoliceMeetRaid`
(fast lane) and `livingB22EncounterHoldWorld`, `livingB22TripHoldWorld` (single world files).

**Who can be attacked (#285).** `encounterReady` admits a hauler or miner whose mission journey is a work trip (kinds
`freight`, `freight_job`, `outpost_freight`, `station_collection`, `collection`, `mining_expedition`, `known_space_ice`,
`known_space_gas`; the set is `TRIP_KINDS` in `livingFlightAssignments.js`). Still refused: encounter-owned journeys,
escorts and shipment escorts, `security_standby`, capsuleer recovery journeys, retiring flights and trips already
returning. Attackers stay pirate-faction raiders, targets stay inside the raider's hunting corridor (lowsec/null, never
highsec) and opposed factions only. The caps (`maxActiveEncounters`, the legacy cadence, the jump cap) are unchanged,
and so is the police response (`protection.response`): a capable police wing in reach is sent; none -> the raid goes on.

**The encounter hold.** While `flight.encounterID` is set and the journey is a work trip that the encounter does not
own, `missionJourney.tickJourney` holds it: no next leg, no warp, no dock, no escape out of the system, and the time
does not count toward the warp bound. The hold is derived from `encounterID` (already saved), so there is no new
journey status and no new saved flag. A restart keeps it; an `encounterID` whose encounter is gone is cleared by the
next conflict tick, which releases the trip. At the end of the fight (or a call-off) the flight is let go and the SAME
journey record continues from its cursor (`releaseTrip`; no return-home). Hull losses are booked on the journey as for
any journey, and the journey closes `lost` only when the whole flight is gone. Cargo is therefore lost only through the
existing hull-loss path. A defender without a journey keeps its own work (mining, the spawn) while threatened, but its
route does not advance (`holdsThreatenedDefender`), so it cannot leave the system.

**Late attackers (#269).**
- *One tick.* Encounter-owned journeys of a staging encounter that are overdue run FIRST in the due-flight pass, ahead
  of a standing backlog. Only those flights are reordered; every other flight keeps the queue order.
- *Real window.* At staging the engine asks the journey mover for its own timing (`journeys.timing`: remaining jumps x
  transit + (jumps + 1) x leg, step = transit + leg). `arrivalDeadlineMs = startsAt + max(today's window, 1.5 x ETA +
  120 s)`. At the deadline, if every attacker's journey cursor advanced within the last 2 steps, the deadline moves out
  by one step, never past `arrivalDeadlineCapMs` = scheduling time + 2 x the initial window. After the cap, or with no
  progress, the fight is called off `attacker-late`. Encounters scheduled without the timing adapter keep today's fixed
  window.

**Where an encounter's sides spawn (#356).** The anchor is a gate, a station, a belt or a mining site; belts reach 165 km and
stations 100 km, and the old placement gave each side its own random bearing around the anchor (separation up to 2R + 36 km).
`materializeConflictEncounter` now spawns the defender as before (anchor radius + 8 km), then moves each NEW attacker wing i
beside its defender lead (`defenderFlights[i % n]`): the lead's current position + a random bearing x (28 + 4i) km, in the
hemisphere facing away from the anchor centre (`npcAnchors.buildSpawnStatesBesideTarget`; per-hull spread <= 1.9 km; earlier
wings >= 6 km away, bounded redraw). A NEW response wing uses 34 km from `defenderFlights[0]`. The move runs after the spawn and
before `broadcastAddBalls` and `configureConflictCombat` (position, targetPoint, velocity 0, `scene.reboxBall`, controller
`homePosition`), so journey hulls (`missionHulls.spawn`) and ordinary hulls take one path. Flights already on the grid are never
moved; a defender lead without a live position keeps the anchor placement (logged once per encounter). The encounter leash,
orbit and aggression are unchanged.

### Shared-sighting capped hunts (b22, item 4)

Hunts against **players** go through one memory-only budget (`_secondary/livingCombatPilots/sharedHuntBudget.js`, one instance per
living runtime, reset with it). Never a saved field, timer or world read.

- **One live hunt per player** (character id), own or shared, SMALL or BIG, across ships, factions and reporting gangs. The lease is
  claimed by the coordinator (`pirateHuntCoordinator.start`) only after the first real assignment claim succeeds, so a failed claim
  consumes nothing (no lease, cooldown or rate-guard record).
- **Mode.** A start from the faction-shared index (`hunterReportRelay.readFactionReports`, same faction, read once per faction per
  2 s hunts pass) is always SMALL. An own sighting draws once from `sha1(version, player, sighting report)`: the same sighting always
  draws the same mode, odds `livingUniverseHuntSmallPercent` (80). BIG also needs the gates (low/null; report ship class >=
  `livingUniverseHuntBigMinClassRank` or a fleet of >= `livingUniverseHuntBigMinGangPlayers`; no BIG END within
  `livingUniverseHuntBigCooldownMinutes`), else SMALL. Only SMALL ids carry the suffix `:small:`
  (`pirate-hunt:<flight>:<ms>:small:`, `protection:call:<epoch>:<id>:small:`); every ownerID reader is a prefix test or an
  index-1 split, checked in `tests/sharedHuntOwnerReaders.test.js`.
- **SMALL ceiling.** <= 2 combat gangs + 1 scout gang including every same-faction help call against that player while the lease is
  live (waves, preWing, leaver rejoin, a worker-hit join). A slot is `(flightID, role, claim)`; the claim is `{actorID: stockGeneration}` of the gang's live hulls at
  claim time (an existing runtime value, raised only by a replacement/new issue; memory only). A slot is SPENT only when a live hull's
  `(actorID, stockGeneration)` is not in its claim (a replacement hull or a new pilot) or when its journey ends (return, destruction,
  withdrawal); a hull that merely dies or leaves keeps the gang in. A spent slot is never refilled, so there are no replacements. Calls opened before the lease adopt their live
  wings into the slots the first time the cap is consulted. BIG, another faction's calls and calls against other players keep the
  native limits.
- **END.** The coordinator has ended the hunt AND no live same-faction call against the player remains (checked on `endCall` for
  that player, and in the 2 s pass for live leases only). Then the lease is released and the deadlines are set on the same record:
  SMALL shared-origin cooldown `livingUniverseHuntSmallCooldownMinutes` (30), BIG `livingUniverseHuntBigCooldownMinutes` (60). An own
  sighting is not held back by the SMALL cooldown. Deadlines are compared, never recomputed, so a clock rollback never shortens one.
- **Extra targets.** A SMALL hunt takes no extra scout gang. A BIG hunt's extra scout targets each take a secondary lease on their player
  (no cooldown at END) and skip any player who already has a live lease.
- **Discovery.** One rotating population of every pirate flight (scouts and ordinary gangs), a persistent cursor, <= 32 visits per pass in
  total; a shared sighting can start a SMALL hunt from any visited flight. The shared list is filtered once per faction per pass (players
  already hunted or on cooldown are dropped), at most 4 shared start attempts per pass.
- **Bounds.** 4096 keys (a full map refuses a new key and the hunt start fails safe); <= 32 retirement visits per pass on a
  persistent cursor; one `Map.get` per admission (a miss for every unrelated call); nothing per tick for calls without a lease.
- **New living state.** When the living state object is replaced (a reload, or a live population change that reconciles to a new state) the
  runtime's leases and cooldowns are cleared, saved SMALL hunts are retired, and BIG leases and cooldowns are rebuilt from the saved
  hunts (see Restart); same-faction calls still live against a retired hunt's player then run on the native limits for the rest of
  their life. Bounded and rare.
- **Restart.** The budget is not saved. A saved hunt whose id ends in `:small:` is retired home once at load (hunts startup visit); a
  group-recovery journey with a `:small:` saved owner is retired home on resume (`livingCapsuleerGroups.resume`). Untagged (BIG/native)
  journeys resume as before. The budget is then rebuilt from the saved hunts: a BIG hunt still out gets its lease (and its extra
  targets' leases) back, and a finished or retired hunt leaves the rest of its cooldown, counted from the time it turned home (never
  later than the load). A leader saves only its newest finished hunt, so an older one's cooldown is lost at a restart.
- **Disclosed limits.** A genuinely new sighting report draws again (bounded by the BIG cooldown); replaced pilots sit out the rest of a
  SMALL hunt; a restart retires live SMALL hunts.
- **Settings** (`xeve.json`): `livingUniverseHuntSmallPercent` 80, `livingUniverseHuntSmallCooldownMinutes` 30,
  `livingUniverseHuntBigCooldownMinutes` 60, `livingUniverseHuntBigMinGangPlayers` 2, `livingUniverseHuntBigMinClassRank` 2
  (0 frigate .. 5 capital). Invalid values fall back to these defaults.

## Map statistics from Living Universe traffic

The in-game Map Statistics modes read three things, all fed from `server/src/services/map/livingMapActivity.js` (memory only, no table):

- **Pilots in space / docked** (`machoNet.GetClusterGameStatisticsForClient`): `sol` = every Local-visible LU pilot plus every live
  player session in the system, `sta` = the docked ones only, key = `solarSystemID - 30000000`, divisor 1. The client computes
  in space as `sol - sta`. Verified in the client's `mapSvc.GetInfoOnPilotsBySolarSystemIDs`. Memoised 60 s; an empty universe
  still answers `({}, {}, 1)`.
  Known space only (system ids under 31,000,000: wormhole space is left off, as in stock and retail); a character with two
  sessions counts once; a pilot docked in a player structure counts as docked (#504).
- **Jumps** (`map.GetHistory`, stat 1): `advanceNetwork` adds one per hull at the arrival system. The persisted
  `recordSolarSystemJump` is never used for LU flights (it writes a table per jump and its 10,000-event cap would push out player jumps).
- **Kills** (`map.GetHistory`, stat 3): `recordShipLossTelemetry` adds one ship kill for `source === "conflict"` losses (off-grid, no killmail).
  Physical losses already have a killmail and are not counted twice.

Jumps and kills sit in a ring of 24 hourly slots (wall clock, not the LU sim clock): a bump is one Map increment, a new hour replaces
the slot from 24 h earlier. Worst-case memory is 24 slots x one entry per system with traffic. `GetHistory` reads are memoised 60 s.

The ring survives a restart: `livingMapActivity.startPersistence()` (called at boot from `network/tcp/index.js`, before the first tick)
reloads the slots still inside 24 h from `mapTelemetry` `/livingActivity/<slot>`. A bump only marks its slot dirty; a 5 minute timer and
the `map-living-activity` shutdown hook write the dirty slots, so a crash loses at most 5 minutes.

### The cleanup stale-object guard (b22, #365)

`cleanupPhysicalFlight` (livingUniverseRuntime.js) refuses a flight object that is not the one in `runtimeState.flights` for its
`flightID`: a late old object cannot destroy the balls of its replacement (reused entity IDs, Lifetime N5). Objects whose id is not
in the state (retired flights, pseudo chasers) are not refused and clean up as before.

- **Why it stays a full refusal.** A stale object only exists after `runtimeState` is replaced: `reset`, `resizePopulation`
  (`reconcilePopulationPlan` spread-copies retained flights) and startup. The module has no timer, promise or `await`, so no callback
  can hold an old object across a tick; the state replacers are reached only from the chat command and the Monitor setting, never from
  a tick. `reset` cleans up the previous state's own flights before it swaps the state, so those are current at that moment. A copy
  shares its `entityIDs` array with the original, so the current flight can always clean what the copy would.
- **Cross-tick stores of flight OBJECTS (CPL point 1).** None reaches cleanup after a state swap:
  | Store | Holds | On state replacement | Reaches cleanup? |
  |---|---|---|---|
  | `pirateHuntOrders` `orders` Map `{flight, order}` | LU flight | cleared by `reset(next)` when the state differs | no, read-only |
  | `manufacturerTransport/collection.js` `active` Map | LU flight | rebuilt (`active = new Map()`) when the source state changes | no |
  | `livingPopulationCensus` `flightsByID` | LU flight | per call (built in `buildOperationIndex`) | no |
  | LUR `huntReportDirtyAt` (WeakMap), `miningSiteSearch` `searches` (WeakMap), `livingCapsuleerGroups` `refusals` (WeakMap), `livingPilotLog` `flights` (bounded), `answers`/`supply`/`crews` memos | LU flight as key | weak or per call/pass; hold data only | no |
  | `engagementTiming` `flights`, `droneRuntime` `managedNpcDroneFlightsByFlightID` | their own records (not LU flight objects) | not applicable | no |
  | luMonitor help-call `flights` | per call (function-local) | n/a | no |
  Everything else is a function-local array/loop variable. Re-run this table if C1 (livingCleanupGuard.test.js) fails.
- **Not silent.** If a stale object that still lists hulls is refused, once per stale object (a WeakSet, memory only), `[LivingUniverse] cleanup refused: stale flight object
  flight=<id> hulls=<ids>` is logged (rare by the above; expect none). A line means a path the proof missed.
- Row file: `server/tests/livingCleanupGuard.test.js` (G1 refusal logged and the hull survives; G2-G4 controls). The N5 world
  rows (`livingEngagementTimingLifetimeWorld`) still prove stale cleanup leaves the replacement alive.
