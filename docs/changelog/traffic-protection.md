# Protection follows work and losses

Corporate guards protect their employer and explicitly allied corporations. Sharing
a faction does not make two corporations allies. Navy and public patrol employers
have a separate duty: they answer credible distress from friendly or neutral ORE
traffic within their faction's jurisdiction. They also need a supported local base
whose operating area contains the destination and every gate on the trip.

The previous nearest-police selection and fixed roaming deployments are gone.
Unused police wings travel to their actual corporate bases and remain available
there. Dispatch uses the existing mission journeys, so the ships can be intercepted
and cannot serve two calls at once. A returning wing remains reserved until it
finishes returning. Stock highsec law enforcement is unchanged.

## What an attack changes

A recorded hauler or miner loss warns the owner's other flights about that route
and system, including newly assigned freight routes through it. A loss alone does
not reveal the attacker's strength or location. Those departures wait for the
unknown threat report to expire. A witnessed encounter distress call supplies a
force estimate; losing its hauler retains that estimate for later departures.

Known threats receive priority over preventive miner cover. The allocator combines
up to four available wings when one is too small. Flights wait at departure and
at each gate until all their assigned guards have arrived at the next protective
anchor. Guards travel through the mission system and follow the operation's gate
progress. Their arrival estimate does not release the convoy. Miners can receive
preventive cover at their mining anchor even without a loss report.

At least one available wing must remain in the home system before another is sent
away. This check repeats as an escort follows its convoy. If the home reserve,
escort strength, supply or jurisdiction no longer supports the order, the guards
return and the vulnerable flight waits. Physical combat and tackle still prevent
ships from vanishing during withdrawal. Crossing from lowsec into highsec ends
the old assignment; guards never follow an attacker across that boundary.

## Limits and running cost

Reports halve in weight every ten minutes and expire after thirty minutes. Each
flight retains at most sixteen reports. Unknown strength remains unknown until
expiry. Reports and assignment ownership persist on the existing flight rows;
there is no extra database, timer or migration.

The planner runs every ten seconds and attempts at most sixteen new protective
assignments per pass. It reads reports through a corporation index. Journeys use
the existing flight scheduler and physical ship budgets. Parking reserves at bases
and concentrating escorts reduces roaming coverage and can delay industry.

Strength is a planning estimate from combat hull mass and remaining armor/hull
condition, with a 25 percent margin over the reported threat. It is not a prediction
of the combat engine's result. Ships still require finite complete issued fits.
Unknown or overwhelming forces cause a delay; this change does not invent a safe
detour. Automatic encounter reinforcement currently selects one sufficiently strong
wing, while operation escorts can combine up to four.

The initial public patrol employers are Caldari Navy, Spacelane Patrol, Republic
Fleet, Republic Justice Department, Republic Security Services, Imperial Navy and
Federation Navy. Other police flights are corporate guards. Explicit corporate
allies default to none. Unrelated empire factions are refused conservatively;
this change adds no diplomacy or universal emergency-response authority.

## Pirate police patrol

Pirate police wings used to park in `security_standby` at their base from world
creation. The guard rule only accepted a client of the identical corporation, and
pirate miners and haulers belong to the sister Production corporation, so no call
ever reached them and a killed wing was rebuilt and parked again.

Now `park()` leaves a pirate police wing (`specialties.pirateGuard`: police family,
no empire employer, a pirate row in `factionProductionOwners`) on the route it was
issued, normally a `lowsec_patrol_<station>_<system>` route, so the ordinary
scheduler flies it and off-grid travel stays virtual. A wing parked by the old rule
is returned to its route a few at a time (`maxCallsPerTick`); a rebuilt wing joins
the patrol the same way. A short or damaged wing still takes the existing
`security_rearm` trip and then goes back to patrol instead of standby.

A pirate guard accepts a call from any corporation of its own pirate faction
(`pirateFactionID`, from the same table: police, Production and sister corporations,
the client's pilots included) and only when the client has a real report of an
attack. Cover, a mining wing at work and cargo value alone never move it. Reach is the
existing rule: the base's operating area and a path inside it. A patrolling wing is
not a home guard, so `leavesHomeCovered` is true for it. A call ends when the reports
expire, the client docks, the client is lost, or `maxAssignmentMs` passes, and the
wing returns through the journey's own home to its patrol point. Empire police,
employers and pirate escort wings keep their rules. A hauler on a mandatory shipment
is covered by the shipment-escort rule; a live distress call still reaches it.

Tests: [the unit file](../../server/tests/livingPirateGuardPatrol.test.js), [the fresh-world file](../../server/tests/livingPirateGuardPatrolWorld.test.js)
and [the empire record](../../server/tests/livingProtectionEmpireUnchanged.test.js).

### Fighting the attacker (owner rules, 27 Oct 2026)

Applies to pirate and empire guards alike. A wing answering a report that names
the observed attackers fights them; it does not escort the victim. The aggression
producer files that report for any LU worker corporation's miner or hauler
(`protectedFactionID`: pirate and empire rows of `factionProductionOwners`).
The order (`securityAssignment.engage`) keeps the attack spot: the report's
system and the anchor the victim was flying to at the first hit. Neither the
victim's later route nor its jump, dock, death or ended trip moves or ends the
call, and the victim is never held waiting for these guards. On grid (250 km)
the wing focuses the first attacker present; elsewhere in the system it follows
one with a warp range, so it warps after him. A drone counts as its owning ship.
There is no time limit: the call ends only when no observed attacker is in space
in that system (left, docked or dead). No wing is sent for an attacker already
gone. Reports without attacker IDs keep the cover call above. A mandatory
shipment keeps its escort with the cargo. Allocation, reach, busy wings and
quotas are unchanged.

Each attacker who disappears from the fight is marked (`securityMarks` on the
row that held the fight) for `markedAttackerMs` (15 min); a later escape
replaces the mark, so the window restarts. While any mark is live, each tick
checks the free, materialized police patrols of the marked faction (pirate
patrols, empire defence/patrol employers, faction patrols) for a marked ship on
their grid; at most `maxCallsPerTick` start a fight per tick, holding position
(`holdPosition`) under the same rules. With no marks the check does no work.
A dead attacker's mark is harmless: that ship never appears again.

Tests: [engage](../../server/tests/livingPirateGuardEngage.test.js),
[world](../../server/tests/livingPirateAggressionProtectionWorld.test.js).

### Haulers and miners under fire (owner rules, 28 Oct 2026)

A shot hauler or miner (`livingFlightEscape`, in front of the combat pin in
`tickNativePhysical`) takes the first that applies: at its gate it jumps
through on its route; at a station it docks; otherwise it warps to a station it
may dock at (owner answer: its own route or berth station, then its own
faction's, then any other NPC station, nearest first; never a station of an LU
conflict opponent, i.e. across the pirate/empire line or a faction it is
explicitly in conflict with; `dockRank` in `livingUniverseRuntime`) and docks; otherwise to a random
planet, moon or belt it has not used in the last 10 minutes. It never warps to
empty space. A warp scrambler or disruptor stops the warp, never the jump or
the dock; scrambled away from its gate or station it stays, and the combat pin
holds it on the grid as before, until the scram drops. Promoted haulers and
miners run with their guns off; a hull that did fire waits out a 60 s weapons
timer before jumping or docking. Docked in refuge or hiding at a celestial, it
resumes its trip or shift once every attacker has left the system (shot again
while hiding, it moves on). An unshot hauler of the same corporation standing
at its gate in the attacked system jumps out; elsewhere it waits where it is
(protection hold) while the report is live.

A loss without an encounter keeps the strength the same flight, or a sister
flight in that system, measured for the attack, so it no longer blocks help
calls; a loss nobody measured stays unknown, as before. Help calls against
classed attackers are sized by ship class (`livingHullClass`: frigate,
destroyer, cruiser, battlecruiser, battleship, capital; T2 or faction one step
up): a wing fighting at the attacker's effective class goes first when free and
in reach, else one of at least the attacker's class; with none, the strongest
wings go anyway. The 1.25x power rule and the 4-wing limit still apply.

Tests: [escape](../../server/tests/livingFlightEscape.test.js),
[ship level](../../server/tests/livingFleeShipLevel.test.js),
[sizing and loss](../../server/tests/livingProtectionFleeSizing.test.js),
[world](../../server/tests/livingFleeGateWorld.test.js).

## Code and verification

Ordinary player or other-faction aggression against a live pirate miner or hauler
now files a witnessed report through `modApi`, including Production ships without
an employer. The report records the actual attackers and measures their hulls
using the existing mass estimate. Repeated hits keep one report per flight and
system; new attackers enrich it (at most 64) without extending its 15-minute
expiry. Docking, response limits, strength checks, operating-area reach and busy
wing reservations still govern the call. Scripted LU encounters keep their
existing distress reports; empire reporting is unchanged.

[The allocator](../../server/src/space/npc/ambientTraffic/livingProtection.js) owns
evidence expiry, eligibility, force allocation and escort orders.
[Its adapter](../../server/src/space/npc/ambientTraffic/livingProtectionRuntime.js)
connects real routes, ship condition and recorded losses.
[The descriptor](../../server/src/space/npc/ambientTraffic/livingModules/livingProtection.js)
runs it alongside the existing conflict and population passes.

[Policy tests](../../server/tests/livingProtection.test.js) cover unknown losses,
decay, miner cover, competing calls, home cover, withdrawal and faction refusal.
[The world test](../../server/tests/livingProtectionWorld.test.js) books a hauler
loss, issues finite guard fits, holds the next real departure, advances the guard
journeys to the gate and checks the saved reports and reservations after reload.
[Journey tests](../../server/tests/livingMissionJourney.test.js) check exclusive
handoff from standby; the existing native-hull world tests retain damage and ammo
through intercepted travel and restart.

No in-client playtest was performed for this change.
