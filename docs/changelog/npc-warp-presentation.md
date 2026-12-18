# NPC warp presentation

NPC arrivals and departures now use the native warp trajectory for their full
journey. A reproduced two-AU ingress previously finished in 2.5 seconds while
the trajectory advertised to the client lasted about 34.5 seconds. The default
sessionless ingress now uses that native profile. An explicit
`useNativeWarpProfile: false` retains the old timed ingress for callers that
require it. Traffic waits for landing, then its arrival dwell, before leaving again.

Pursuit, retreat and return-to-anchor orders now request ordinary alignment
through the managed NPC command. Off-grid spawn arrivals can still force their
start. An arriving native NPC can be acquired while it is in warp, which matters
because build 3396210's ship model starts `effects.WarpIn` when it loads in
`DSTBALL_WARP`. Waiting until STOP gives the observer a ship that simply appears.
The stock client was read without modifying its cache.

An observer keeps a departing NPC through the same 50-million-metre transient
envelope used for player warp presentation. This avoids removing the ball at
the ordinary grid edge during acceleration. Roaming camp deadlines also wait
for observed hulls to finish aligning and warping before virtual travel can
remove them. Combat holds and loss accounting retain their existing checks.
Full warps take longer than the old timed ingress and briefly keep more NPC
balls in observer visibility sets. No additional background task runs.

The changes are in
[warpCommands.js](../../server/src/space/destiny/commands/warpCommands.js),
[npcRuntime.js](../../server/src/space/npc/npcRuntime.js),
[npcBehaviorLoop.js](../../server/src/space/npc/npcBehaviorLoop.js),
[runtime.js](../../server/src/space/runtime.js), and the traffic arrival and
roaming guards under ambientTraffic.

The regression cases are in
[npcWarpPresentation.test.js](../../server/tests/npcWarpPresentation.test.js),
[livingHunterPursuit.test.js](../../server/tests/livingHunterPursuit.test.js) and
[livingRoamingCombatPin.test.js](../../server/tests/livingRoamingCombatPin.test.js).
They exercise the real warp commands and movement solver, observer eligibility,
the pursuit caller and roaming cleanup. Full warp cases run in the world lane.

These checks establish server movement and visibility behavior. In-client visual
validation is still required. This change does not add stargate jump effects or
replace direct population materialization with an off-grid warp arrival.
## Arrival packet follow-up

The first playtest confirmed the departure improvement but still saw incoming
ships appear abruptly. The earlier arrival regression only checked visibility
eligibility with a forced shared grid. It did not inspect what the client received.

Fresh native NPC arrivals now use the same AddBalls-only handoff as incoming
player ships. Previously they also received agility, mass, maximum-speed and
EntityWarpIn commands after the native WARP record. The record already contains
the trajectory, and build 3396210's ship model starts WarpIn when loaded in WARP.
The extra setup is omitted only for fresh native arrivals, preserving the existing
alignment, departure and legacy ingress paths. This adds no background work.

The regression follows both LU ingress and ordinary NPC warp to a real destination
grid, checks the full visibility delta before landing, and inspects the arrival
packet for a WARP record without subsequent setters. A mixed batch also checks
that other newly visible ships retain their setup. The old packet fails this
check. The rendered arrival still needs an in-client playtest; packet correctness
alone does not establish the visual result.

## Departure cutoff

This supersedes the 50-million-metre departure envelope above. The owner's rule
(27 Oct 2026, issue #336): five seconds after a ship actually enters warp it is
gone from the overview. A slow hull is still accelerating on the observer's grid
at that point (a 1 AU/s hull covers about 150 m in five seconds), so grid exit
alone left it on the overview for about 17 seconds.

A sessionless NPC whose warp ends off the observer's public grid stops being
eligible five seconds after `warpState.startTimeMs`. The observer then gets the
normal RemoveBalls through the delivery transaction, and the same check keeps the
rest of the trajectory from re-acquiring it. Warps that end on the observer's grid,
arrivals and short hops, keep ordinary visibility. Player departures are unchanged.

Fleeing NPCs warped to a point 3,000 km away, inside the attacker's own public grid
(7,864 km box plus a 12,500 km nearby allowance), so a hauler that "warped off"
landed and stayed on the overview. Flee warps now go 10 million km out.

Regressions are in
[npcWarpPresentation.test.js](../../server/tests/npcWarpPresentation.test.js): removal
by five seconds without re-add through landing, an on-grid hop that stays visible, a
mid-warp dematerialise without a broadcast that still reaches the observer, and the
flee distance. The rendered WarpOut still needs an in-client check.
