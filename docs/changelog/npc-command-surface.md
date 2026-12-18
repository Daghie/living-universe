# The NPC command surface, 2026-08-23 to 2026-08-27

Everything mod code uses to tell the engine what an NPC should do: the order vocabulary, the lane
permissions, the movement seams, and the two spawn calls. Five days of work, driven by one need —
the alliance FC fleet wanted roles the engine had no way to express.

[NPC-ENGINE.md](../NPC-ENGINE.md) is the reference: the order table, the seven module lanes and what
gates each, chase propulsion, the orbit hand-over band. This page is what changed and why, and is
the only record of the reasoning.

## An order was whatever object the caller passed

The normalizer spread it through untouched and five separate regions of the 5,600-line behaviour loop
each re-read the raw order and decided for themselves what it meant. Adding a kind meant finding all
five and agreeing with yourself in each — which is why a logistics hull could not be told who to
repair and a tackler could not be told to point without shooting.

The vocabulary is one table now, `server/src/space/npc/npcOrders.js`: **nine named kinds**, a row per
kind declaring its target rule, its movement rule and its lane gates. The loop resolves one intent
per think and reads it.

Two kinds were not possible before:

- **`repair`** names a friendly, and the assistance lane prefers it over its own nearest-in-need pick.
- **`tackle`** locks a hull, runs its points and webs, and keeps its guns cold. Guns and EWAR were a
  single permission until now.

`goto` also became a real order rather than a movement mode that only worked bolted to an attack. An
order naming a kind the engine has no row for is refused (`NPC_ORDER_KIND_UNKNOWN`) instead of
sitting on the controller matching nothing. Behaviour for every existing order is unchanged.
`npcOrders.js`, `npcBehaviorLoop.js`, `npcService.js`, `server/tests/npcOrders.test.js`.

## A support hull with no guns now runs its remote reps

`autoActivateWeapons: false` is how a behaviour profile says "this hull has no guns", and it switched
off the hull's remote shield booster too: the assistance lane was gated on the weapons permission, so
a repping hull with a target sat and watched a fleetmate burn.

The lane has its own permission now (`lanes.assist`), which no profile flag and no order kind can
reach — only an order explicitly saying `allowAssist: false`, and nothing in the tree says it. The
lock half of the old gate went too, because the lane locks the friendly it chose rather than the
hull's target and never needed one.

**Alliance fleet logi was never affected** — the supervisor issues `allowWeapons: true`, which is why
this was found by reading the gate rather than by watching a fight. The hulls that change behaviour
are the civilian and mining profiles that turn the flag off, if any of them ever carries a rep. This
is the same trap the flag already sets for target painters, one lane over.
`npcOrders.js`, `npcBehaviorLoop.js`, `server/tests/npcOrders.test.js`.

Covered by three cases in `npcOrders.test.js`, one of which asserts across every kind in
`ORDER_KIND_LIST` so a kind added later cannot quietly switch reps off again. Fast lane 455 green
with 41 skipped, world lane 496 green with none skipped.

**Not flown.** The 2026-08-27 duel carried no logistics hull on either side and `remoteRepair` sat at
0.003 ms/tick throughout, so nothing has yet repped under the new gate on a live grid
(`2026-08-27-role-ai-never-flown`).

## The EWAR lane is called from one place, and there are seven lanes not four

No behaviour change; both halves are things the next person to add a module lane would have paid for.

`syncNpcHostileModules` had grown a second call site when the tackle order needed EWAR to run with
the guns cold, each site carrying its own copy of the same maintenance-cadence check against one
shared timestamp field. One call site now, after the branch, and the cadence is read only when the
lane is actually cleared — `isNpcMaintenanceDue` stamps the controller as it answers, so asking on a
think that cannot fire spent the window on nothing.

Separately, NPC-ENGINE.md and CLAUDE.md both said a hull's modules run in **four** gated lanes. They
run in **seven**: propulsion, the Drifter superweapon and the capital systems are lanes by every test
that matters, and the last two have no teardown path at all — the state machine that lit a doomsday
is the only thing that puts it out. The lane table gained a column for what switches each lane off,
which is where those two became visible.
`npcBehaviorLoop.js`, `docs/NPC-ENGINE.md`, `CLAUDE.md`.

No new tests, because there is no new behaviour to assert: the existing tackle-row cases in
`npcOrders.test.js` cover the permission split the second call site was serving. Both lanes green as
above. The one measurable difference is that the EWAR cadence is no longer spent on thinks that
cannot fire, which the profile is too coarse to show.

The lanes are still stated in seven places rather than declared once, deferred because a boost lane
needs charge and reload handling that decides the table's shape
(`2026-08-27-module-lane-table-timing`).

## Movement seams: point, anchor, plane, band

Four additions, each one a thing a fleet doctrine needed and could not say.

**A point in space.** Orders could name a ship to orbit or follow but never a place to be, so any
group under orders converged on the same entity along the same line. An order takes
`movementMode: "goto"` with a `gotoPoint`, and the behaviour loop flies the hull at that point through
the existing gotoPoint command — targeting, locking and weapons stay on the order's own target, the
command is issued once rather than re-sent every think, and an order without a point behaves exactly
as before. GOTO is a standard client-visible Destiny mode, so nothing new is asked of the stock
client. `server/tests/npcMovementGoto.test.js`.

**An anchor to fly formation on.** The behaviour loop resolved exactly one target per think and handed
it to movement, propulsion and weapons alike, so an NPC could hold station on a friend — with no
target and no guns — or be thrown at an enemy, and never both. Any fleet under orders therefore flew
as individuals who happened to share a target. An order takes `movementAnchorID` and
`movementAnchorRangeMeters`: movement and the prop mod answer to the anchor at keep-at-range, while
targeting, locking and weapons stay on the order's own target. An anchor that is dead, a wreck, or the
hull itself is ignored rather than obeyed, so a formation collapses back to closing on the target when
its commander dies. `server/tests/npcMovementAnchor.test.js`.

The idle-anchor orbit can also run chase propulsion against its **anchor**, so an anchored ship burns
a real fitted afterburner to catch its commander instead of only ever burning toward a combat target.

**A friendly to rep while shooting something else.** The `repair` order could name a friendly, but only
as an order of its own — a hull holding a station with its guns on the fleet's call had no way to say
where its reps went, so the assistance lane fell back to its own grid-wide nearest-in-need sweep and
logi repped whatever ambient hull was scratched. An attack order carries `assistTargetID` alongside
`targetID`. It stays a *preference*: a named friendly that has died, healed or drifted out of rep
range hands the lane straight back to the sweep.

**An orbit plane.** The Carbon orbit path picks every hull's orbit plane from the low bits of its
itemID, which leaves most of a batch circling in near-shared planes — one mechanical half of the
fleet-fight clump. An order takes `orbitPlaneNormal` and `orbitDirection`, the behaviour loop hands
them to `scene.orbit` as options, the command stores the plane on the entity (unit length, direction
folded into the sign), and the Carbon planner flies the assigned plane instead of its pick — without
precession, since a stable well-separated plane per hull is the point. A command that names no plane
clears a stale one and behaves exactly as stock, and the native plan cache treats the plane as a
planning seed so a changed plane invalidates a cached plan. `npcBehaviorLoop.js`,
`destiny/commands/subwarpCommands.js`, `destiny/simulation/movement.js`,
`destiny/simulation/nativeSubwarp.js`; `server/tests/npcOrbitPlane.test.js` and
`carbonOrbitPlane.test.js` cover both seams.

**Where an orbit stops being an orbit.** `syncNpcMovement` silently turns an orbit order into a
straight-line `followBall` when the target is further out than `radius + max(5 km, 50%)`, and settles
back inside `radius + max(1 km, 20%)`. Both were unnamed inline expressions, so mod code that has to
hand movement back at exactly those distances — or the engine and the caller fight each other and the
hull churns modes — had no way to learn them except by reading the loop body and retyping the numbers.
`resolveOrbitBandThresholds(orbitDistanceMeters)` is exported from `npcBehaviorLoop.js` and is the
only copy.

### The assigned orbit plane is unverified against the stock client

The server flies it (`carbonOrbitPlane.test.js`), but the client may simulate NPC orbits locally from
the same itemID-derived plane the server no longer uses, which would read as rubber-banding on every
orbiting hull. Before building on it: stand on grid with the stock client and watch one fleet orbit
under doctrine planes. Smooth — close this. Snapping — revert the consumer
(`getCarbonDefaultOrbitNormal`'s assigned-plane branch) and compose planes out of re-issued goto/orbit
commands per think instead, as the fleet-movement spec anticipated. Take a live tick profile after
this piece specifically; it is the one most likely to add per-think cost.

## Two NPCs on one side of a fight

NPC-versus-NPC fire is a mutual handshake in `isFriendlyCombatTarget`: two NPC hulls are shootable
only when both controllers set `allowFriendlyNpcTargets` and carry the same non-empty `operatorKind`.
That keys the whole question on *who runs the hull*, so an operator with two warring fleets makes
every one of its hulls a legal target for every other, its own wingmen included.

The check reads an optional `combatTeamID` off the controller first: two hulls carrying the same team
are never targets, two carrying different teams fall through to the handshake unchanged, and a hull
with no team behaves exactly as it did before — so npcTest's free-for-all mode and every existing
spawn path are untouched. Four lines, one function.

## An NPC can fire a command burst

None ever had. Activating any command burst preflights a crimewatch weapon timer, and crimewatch keys
its state on player characters only — `recordWeaponTimer` answers `CHARACTER_NOT_FOUND` for an NPC
hull, so `activateGenericModule` refused the module before its first cycle. That was not a rule being
enforced; there was no answer an NPC could have given that let the burst through.

The exemption in `space/runtime.js` covers `npc` and `concord` actors as well as the `/rr` show fleet,
which keeps its own clause. It is an allow-list, not "anything that is not a player": an entity
crimewatch cannot classify keeps its old behaviour, and a player still serves their timer. The NPC
half of the classification moved to `space/entityConstants.js` as `resolveNpcActorKind`, which is
pure, so the fast lane can cover it without the gameStore.

## The two spawn calls say what they return

Both answered undocumented shapes, and the only way to read one correctly was to read its
implementation: the batch spawn buries the hull ID at `spawned[i].entity.itemID`, and reading anything
else yields an empty array rather than an error — indistinguishable from a refused spawn.

`spawnNpcBatchInSystem` carries a JSDoc block naming every option that reaches the spawn, including
the identity overrides that decide whether a hull belongs to an alliance or to a pirate corporation
with a bounty on it, and its payload carries `spawnedEntityIDs` so no caller destructures nested
records for the one thing it always wants. `server/tests/npcSpawnReturnShape.test.js` pins both
payloads where they are produced, so renaming a key fails in the module that owns it.

**`profileID` is the exact entry point.** `spawnNpcBatchInSystem` took only `profileQuery`, which is
built for a player typing `/spawn guristas`: it falls back to substring matching across 5,589 profiles
and returns the row if exactly one happens to contain the string, then falls back again to a default
pool or a hardcoded profile. Fed an authored constant, a renamed or mistyped ID silently became a
different hull — or resolved through `fallbackProfileID` to something unrelated and spawned that.
`profileID` resolves or it errors with `PROFILE_ID_NOT_FOUND` and the near misses ranked by shared
prefix. The fuzzy path is unchanged for the chat commands that want it.

**A natively spawned NPC can never be a piloted bot.** Every `pilotCharacterID` assignment in
`nativeNpcService` is an unconditional zero, so nothing reached through `spawnNpcBatchInSystem` has a
character, a portrait or a Local presence — pilots come from Living Universe's flight model.
`docs/AGENT-LAYER.md` listed bots with persistent identity as done, which is true of that flight model
and false of the spawn path any new caller reaches for; both the code and the scorecard state it now.
`pilotCharacterID` is also distinguished from `npcPilotCharacterID`, the attribution field mod layers
stamp on afterwards.
