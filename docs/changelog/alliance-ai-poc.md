# The two-alliance war, 2026-08-23

A proof of concept for the layer [AGENT-LAYER.md](../AGENT-LAYER.md) measured and found missing —
"what is missing is not machinery, it is an agent that decides to use the machinery". The Otosela
Compact and the Uemon Directorate are real registry alliances, each with a corporation, an online
Fortizar in its home lowsec system one jump from the other, three mining wings, a raid fleet and a
defence fleet. They ignore capsuleers entirely.

**It is off by default** — `xeve.allianceWarEnabled`, or `EVEJS_ALLIANCE_AI=1` for one run. It shipped
on, on the argument that a proof of concept nobody switches on proves nothing, and that argument lost
to what it switches on: a permanent war on every install, with the gaps under *What is still open*
below in plain view of anyone who walks into Otosela. See
[the staged fights](#the-staged-fights-no-longer-need-a-war) for why nothing was lost by turning it off.

It runs on the secondary-service seam, which was the architectural claim AGENT-LAYER.md made and this
tested. **That claim no longer holds in full** — the mining-dormancy fix below is one entry in one set
in a core file, inert while the AI is off. `server/scripts/verifyAllianceAi.js` and
`server/tests/allianceAiBrain.test.js` cover the brain.

Everything the FC fleet built on top of this — battle lines, roles, the staged duels — is
[how an NPC fleet fights](alliance-fleet-doctrine.md). The engine seams both use are
[the NPC command surface](npc-command-surface.md).

## What the war does

Home defence now uses persistent corporation flights. The fixed ten-ship defensive wing and virtual
battle results described in the original demonstration below are historical.

### Persistent defensive operations

A home attack or an incoming raid asks the brain for a response. It can borrow at most two armed
Living Universe flights from explicitly configured NPC corporations. Each flight must have issued
ships and equipment, no replacement hold, no competing assignment, and a route to the defended
system within its operational base's territory. An empty stock ledger cannot produce a free fleet.
The pilots keep their corporation identity and existing loadouts.

Membership starts empty, including on older saves. To authorize corporations, set
`EVEJS_ALLIANCE_DEFENCE_MEMBERSHIPS` to a JSON object before starting the server. Its keys are
`kaalakiota_compact` and `uemon_directorate`; each value is an array of existing NPC corporation IDs.
Choose corporations whose territorial patrols can reach Otosela or Uemon respectively. IDs and bases
come from the Living Universe population, not the two proof-of-concept shell corporations. An empty
array revokes that alliance's command authority. The server rejects unknown corporations and a
corporation assigned to both alliances. Successful settings persist, so the environment variable
can be removed on subsequent starts. Invalid settings report an error in the server log.

This mapping grants strategic command authority. It does not rewrite the core corporation or
alliance registries, transfer stock, or replace the corporation identity shown for a pilot. The
server's alliance summary includes the saved membership and each operation's contributing flights.
Removing a member sends its current operation home without releasing its reservations early.
Remove a corporation from its previous alliance before assigning it to the other one.

Operations and their flight journeys checkpoint together in `npcRuntimeState`. A restart restores
the same operation owner and journey cursor. Travel visits each gate system on the persisted clock;
observation uses the existing physical ship budget and preserves damage, ammunition and surviving
pilots. A full budget holds the journey at that system. On arrival, the operation issues attack
orders through the NPC engine. Repeated ticks retain an existing order, and only the normal combat
and loss owners can destroy a hull or create replacement demand.

There is no virtual raid-versus-defence battle calculation. Unobserved defenders travel and hold;
they do not invent casualties. After the contact expires, survivors travel back to their original
duty location before releasing custody. Total losses use the existing replacement flow. One recent
operation receipt per alliance prevents a repeated request from duplicating dispatch. Membership
changes and missing flights never mint replacement pilots.

Older saves retain their population and stock unchanged. Anonymous defensive ships from the old
demonstration are transient and are not converted into issued hulls. Mining and raid wings still
use the demonstration's original lifecycle. The alliance war remains off by default; staged fleet
duels still work independently of it.
If the war is disabled on restart, the service waits for the saved flights to load and issues return
orders. Turning the war off does not abandon their reservations in space.

The focused operation tests cover restart, stock refusal, intermediate observation, physical budget
refusal, combat orders, total loss and survivor return. The world-backed case checks real issued
ships, pilot identity, saved damage and a single replacement demand after loss. The isolated
`verifyAllianceDefence` check requires those tests to pass without skips.

### Original demonstration

The raid's target is the one thing an alliance cannot move: its structure. A wing crosses the jump,
anchors 24 km off the enemy Fortizar, and the alliance that owns it raises its defence wing to meet it
— triggered off the enemy's own fleet records rather than off an NPC controller's last-aggressor field,
so it fires in an empty world exactly as it does on a watched grid. The raid does **not** shoot the
Fortizar itself; it fights whatever comes out to it.

**Ten hulls a side**, both battleships: Otosela raids in **Rokhs** against Uemon **Hyperions**, defended
by the **Ravens** and **Megathrons** that were already there. Declared strength is 9.5M of defence
against 7.1M of raid, so the defenders win the average fight at their own structure and pay for it,
instead of the 4.7-to-1 rout equal numbers of the old battlecruiser raid hulls would have been. Ten
simulated minutes: 4 raids, 4 defences and 4 fleets lost a side, with mining wings at full strength.

Mining wings hold their belts and do not run when attacked, which is what lets a raid actually catch
one; ore becomes alliance property only when a wing reaches its own Fortizar. **Mining wings are out of
the war entirely now** — it is fought over structures, and the ore ledger is the economy behind it. A
raid used to pick whichever enemy mining wing was on a belt and go and shoot it, which meant the fight
happened wherever the ore was, the defence fleet only ever launched if a hull happened to be shot while
somebody was watching, and the engagement was ten armed ships against three unarmed Retrievers.

Fixed on the way: a raid coming home arrived in `engaging`, because both legs of the trip named one
arrival state, so a wing that had already fought stood on its own Fortizar "raiding" for a full
four-minute window before it went back to standing by.

## Every hull it flew was a Serpentis rat

The two alliances were real on their Fortizars and nowhere else. Every hull belonged to whichever pirate
corporation its NPC profile named: `parity_serpentis_rear_admiral` is corporationID 1000135 (Serpentis
Corporation), allianceID 0, factionID 500020, with a 950,000 ISK bounty on it — so the Uemon
Directorate's defence fleet showed up as a Serpentis gang worth shooting for money. The hulls were chosen
for their stats and their balance, and their identity came along for the ride.

`spawnNpcBatchInSystem` already takes `corporationIDOverride`, `allianceIDOverride`,
`warFactionIDOverride` and `slimNameOverride`, so ownership moved to the alliance's own corporation and
the pirate faction was dropped.

**Ownership is overridable and a hull's type is not**, which is the deeper half. A raid fleet was four
Serpentis Captains wearing an alliance name: the catalog pointed its combat roles at `parity_*` profiles
whose `shipTypeID` is a pirate NPC entity type. Their loadout was
`retail_empty_npc_entity_loadout`, so they also had no guns — four battlecruisers sat on a belt beside
three unarmed Retrievers for three minutes without a shot.
`governance/allianceWarDoctrineCatalog.js` gives each side real hulls with validated fits and generates
them into `npcProfiles`/`npcLoadouts` the way the mining wings the same alliances fly are already
generated, so there is no database rebuild: 13 to 17 fitted modules each, faction zero. Fits are authored
by item name and validated as the catalog loads — lazily, because `npcData` requires it unconditionally
and the fast test lane runs with no item registry at all. The bounty numbers the pirate profiles happened
to carry are kept as declared strength figures, so the defence-beats-raid balance `verifyAllianceAi`
asserts survived the change of hull.

**A governed fit no longer has to claim a pirate faction to be legal.** Every family in
`npcHardwareCatalog` is a list of NPC *entity* weapon type IDs, so a real player hull with real player
modules matches none of them and spawning it fails `NPC_NATIVE_HARDWARE_FAMILY_UNSUPPORTED`. The only way
through was to declare a faction that happens to bypass the policy — which is why the industrial crew
escorts fly a Caracal full of Heavy Missile Launcher IIs by claiming factionID 500014 and reading as ORE
ships. Hulls can declare `hardwareFamily: "governedDoctrine"` instead, which says the fit was guaranteed
by doctrine validation rather than by a faction allow-list. Alliance war hulls need this because carrying
a pirate faction is exactly what made two alliances at war look like Serpentis and Guristas.

## Ninety battleships around a Fortizar

Watched on a real grid for the first time, the POC put around ninety Serpentis Rear Admirals around the
Uemon Fortizar and made mining wings blink in and out once a tick.

One cause, spelled two ways: both spawn results were read with field names that do not exist.
`spawnNpcBatchInSystem` answers one entry per hull shaped `{ entity, controller, entityRecord }`, not a
bare `itemID`, and `spawnManagedMiningFleet` answers `{ fleetRecord, entityIDs }`, not
`{ fleetID, minerEntityIDs, haulerEntityIDs }`. **Reading either wrongly is silent** — an empty hull list
is indistinguishable from a refused spawn — so the fleet never counted as materialized, the presence pass
spawned it again five seconds later, and the despawn path, which opens `if (!materialized) return`, never
cleaned up the batch before it.

Fixed at the read, and then fixed structurally so the next version of the mistake cannot compound: a
spawn that comes back untrackable is rolled back rather than abandoned on grid, and every failed
materialization backs its fleet off 15 seconds further, capped at five minutes. Nine regression tests pin
both payload shapes and the backoff.

A second read of the same shape: `extractSpawnedEntityIDs` fell back to `entityRecord.itemID`, a key
nothing answers — the real one is `entityID` — so a spawn with `materializeRuntime: false` produced the
same silent empty list that caused the original runaway. It reads the batch spawn's own
`spawnedEntityIDs` array first now.

## A raid that could not see, then shot its own wing

**It could not see.** NPC-versus-NPC fire is a mutual handshake: `isFriendlyCombatTarget` only allows it
when both controllers set `allowFriendlyNpcTargets` **and** carry the same non-empty `operatorKind`.
Combat fleets spawned with no operator kind at all and the miners never set the flag, so every engagement
decision in a four-minute watch came back `gate=friendly` — 126 of 128. Combat fleets spawn under the same
`allianceAi` operator the mining wings already had, and a materialized wing gets the flag merged onto its
existing passive orders rather than overwritten, so it stays on its rock while becoming a legal target.
Measured on both live home scenes: `friendly` disappears from every gate string and the engine starts
returning combat decisions.

**Then it shot its wingman.** Making the two alliances able to fight made every alliance hull able to fight
every other one: both alliances are one operator, and a raider with `autoAggro` and
`targetPreference: "nearestNpc"` picks whatever is closest between two brain ticks — which is the ship
beside it. Four minutes on the live home scenes produced exactly one loss and it was own-fleet fire.
`isFriendlyCombatTarget` reads an opt-in `combatTeamID` off the controller now (the engine half is in
[the NPC command surface](npc-command-surface.md)), and the alliance AI tags every hull it spawns with its
alliance key and re-tags on every engagement pass, so a controller rebuilt underneath it cannot quietly
rejoin the free-for-all. Covered on a real scene in `server/tests/allianceAiMaterialization.test.js`.

**A raid that arrived before its prey now still fights.** Combat hulls were only configured when
`engageFleet` ran, and that needs *both* sides materialized — so a raid that landed first, or whose target
wing failed to spawn, sat on the belt with the spawn's own defaults: 90 km aggression range and no
permission to shoot another NPC. The engagement log read `decision=idle reason=no_candidate gate=friendly`,
which is four battlecruisers parked next to the wing they crossed a system to kill. Overrides are applied
the moment the hulls exist; `engageFleet` only narrows the target.

## Mining wings were being written off as kills

Watched on grid, a wing appeared, its three miners vanished within about three seconds, and the alliance
ledger recorded them as combat losses — nine hulls a side, every spawn, forever. Nothing shot them.

The NPC engine's anchor-relevance sweep dematerializes any dormant combat controller whose anchor is not on
the observer's grid cluster, so a wing that lands on a belt the player is not standing at is virtualized on
the next tick. The alliance AI reads a missing controller as a dead hull, so each wing settled at one tracked
ship — the hauler, which has no anchor cluster and survives — parked 3 AU off-grid while the fleet record
still claimed to be mining a belt. The raid fleets were never swept, because they carry no operator kind at
all, which is why rats stayed on the grid while the miners kept disappearing.

`npcCombatDormancy.js` already had the exemption this needs, added for industrial hirelings against the
identical failure; the alliance AI uses it. Measured before and after against both live home scenes: nine
hulls lost a side in fifteen seconds becomes zero, and every wing holds four hulls with its miners 8–31 km
off the belt it reports. **This is the core file edit** that costs the POC its "no core file edits" claim.

Related: `isManagedIndustrialMiningFleet` is now `hasManagedOperator`. The name said "player-hired
industrial crews"; the body tests only for `operatorKind` and `operatorID`, so it is true of every
externally managed fleet — including anything `spawnManagedMiningFleet` produces, which is what made the
threat scanner and its retreat apply to alliance wings that had read as out of scope. Ten call sites, all
file-local, and the predicate is exported so a caller can ask the question directly.

## Tested with hulls that exist

Every verification path built for the POC ran unobserved, where nothing materializes —
`verifySimulation` passes after ten simulated minutes without a single ship — so three defects reached a
player who flew out to look: a respawn loop that put roughly ninety battleships around a Fortizar, raid
fleets idling on default aggression settings, and hulls owned by pirate corporations.

`server/tests/allianceAiMaterialization.test.js` builds a real Otosela scene, injects a session so the
system reads as observed, and materializes a combat fleet and a mining wing for real: hull count, owning
corporation and alliance, bracket name, unpiloted-by-construction, the behaviour overrides on every
controller, the managed fleet ID, and that a second presence pass does not spawn the fleet again.
Reintroducing the original field-read bug fails four of them. Two seconds, in the fast lane.

## The Alliances tab

Two cards side by side, one per alliance, so the two sides can be compared at a glance: home system and
Fortizar, fleet counts against their caps, the ore ledger, and a table of every fleet with what it is doing
in words — *mining a belt*, *hauling ore home*, *in transit, 32s out*, *raiding uemon_directorate-0002*.
Fighting fleets read red, moving ones amber, dead ones struck through. Ore still in holds is shown beside
ore delivered, because the gap between them is exactly what a raid is trying to destroy.

This is the one panel view that cannot fall back to the database: the alliance AI holds its state in
memory, so it comes over the bridge on `GET /alliance`, and a stopped server means the tab says so rather
than showing an empty war. A tree without the alliance AI loses the tab and nothing else.

A fleet with no hulls used to read as *virtual* whether that was deliberate — nobody in the system, so
nothing is rendered — or a spawn that failed. Flying to a belt the panel says holds a mining wing and
finding nothing there is the panel lying to you. Failed fleets read **spawn failed, retry 32s** in amber,
with the hull count in red.

## The staged fights no longer need a war

Turning the war off was one line. What made it safe to turn off was the other half: two of the crew
panel's three fleet buttons used to read their two sides out of the running war's alliance records, so
stopping the war took the skirmish and the FC duel with it — and those are exactly the buttons the open
fleet-AI work is flown from.

A duel needs four things off an alliance: its key, its definition, and the two registry IDs its hulls are
owned by. Only the registry IDs ever came from the war; the definitions, the doctrines, the fits and the
tickers are all authored in `allianceCatalog.js` and were never war state at all. So
`allianceState.listStagingSides` hands over the live records when there is a war and catalog stand-ins
with zero IDs when there is not, and both spawn paths take it without caring which they got. With the war
off the hulls are unowned, which is what the mixed duel's two sides have always been, and nothing else
about the fight changes — same doctrine, same combat-team tags, same three configuring calls.

The two "the alliance AI is not running" refusals are gone with it. What is still refused is a
*half-bootstrapped* war, because that is the one case where the registry records are mid-flight and a
hull would carry half of them.

## A new secondary service can no longer ship itself to every install

`server/src/_secondary/` was a trailing catch-all in `classify.go`, so the six files of this POC classified
silently as always-installed platform — bound for installs that never asked for two NPC alliances. The same
catch-all this repository closed for `server/src/space/npc/` on the same date. The seven existing services
are listed individually now and `allianceAi/` is deliberately absent, so promoting it fails the overlay
build until someone answers whether it is platform or gated. Existing manifest paths classify unchanged;
`TestGenerateRejectsNewSecondaryService` covers both halves.

## What is still open

**The alliance AI has no module gate, so it cannot be packaged at all.** The silent half is closed — the
overlay build now *fails* on those files instead of quietly calling them platform. What is left is the
question that catch-all was hiding: the alliance AI is neither platform nor a gated module, so there is no
answer for `classify.go` to record. Closing this means giving it its own gate in
`evejs.config.x-eve.json` and a `packaging/patches/modules.json` key, or declaring it platform on purpose.
It is on `dev` as of the 2026-08-27 `fleet-movement` merge; `prod` still carries the old blanket rule and
the overlay generates from `prod`, so the loud failure only starts applying once `dev` reaches it.

**Alliance fleets have no pilots.** Ownership reads as the alliance, but the hulls are empty:
`nativeNpcService` sets `pilotCharacterID = 0` on every natively spawned NPC, so there is no character, no
name, no portrait and no Local presence. Confirmed on a live scene 2026-08-23: every alliance hull reads
`charID=0`, mining wings included. Living Universe's own bots get all four from
`livingUniversePilotDirectory` (`PILOT_CHARACTER_ID_BASE`, `buildPilotRecord`, `syncActors`), which is
driven by its actor model rather than by arbitrary spawns — there is no public "give me a bot with this
hull in this corp" call to reach for. Closing this means either minting pilot records alongside each
spawned hull, or moving alliance fleets onto Living Universe's flight model and giving up the per-hull
profile choice the defence-beats-raid balance rests on.

**The Local half is larger than the pilot half.** Local channel membership is derived from sessions only
(`chatHub.js:110`, key `solarsystemid2:<id>`), and **no NPC in this server appears in Local**, Living
Universe's own bots included. A pilot record alone will not put an alliance ship in the member list.

**An observed mining wing delivers no ore.** The ledger only moves while nobody is watching.
`accrueVirtualOre` returns early for a materialized fleet, and the real path, `collectMiningCargo`, goes
through `settleManagedMiningFleetCargo`, which returns zero the moment `fleetRecord.onGridSupport !== true`
— and the alliance AI never sets it, because that flag means "an employer is on this grid". Measured: three
minutes with a wing holding four hulls at its belt, `cargoVolumeM3` never left zero, against tens of
thousands of units a cycle unobserved.

**The first mining wing of each alliance never leaves its origin anchor.** Watched on both live home scenes,
wings two and three warp in and mine 8–31 km off their belt while wing one sits with all four hulls at the
off-grid anchor, 2–3 AU out, for the whole run. Reproducible in both alliances and not traced to a cause.

**A raid fleet that arrives may still not go home.** One cause was found and fixed — a homebound raid
arrived in `engaging` and sat on its own Fortizar for a full raid window — but the original observation was
of a raid that had not yet reached `RAID_DURATION_MS`, so it was never a proven fault to begin with and it
has not been re-watched on grid since. The path a raid takes now (enemy structure, fight, home, stage, go
again) is covered end to end against stubs; what is unwatched is the same thing on real hulls.

**The POC is barely watched on grid.** Someone has stood on one — that run is what found
[the invisible turrets](npc-module-fx-graphicinfo.md#the-same-defect-in-combat), and it confirmed hulls
really do lock, activate real guns and kill each other. What it did not answer is either tuning question:
whether the anti-retreat supervisor in `allianceFleets.holdMiningGround` actually pins a mining wing that
is being shot, and whether ten battleships against ten at the Fortizar is a fight or a rout now that the
fight is visible. Both need another sitting, and the crew panel's **Stage an alliance fight on my grid**
button is the cheap way to take one. Twenty battleships on one grid is also the heaviest thing this POC
asks of the 100 ms tick, and nothing has measured it — the button stages five a side for that reason.
