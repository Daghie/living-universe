# Pirate pursuit implementation

## Roam distribution and boundary camps

Ordinary pirate roams target at most two fleets per system. The presence index
tracks current systems and incoming transit reservations as fleets move.
Each decision reads at most two other pirates. New departures wait when both route ends are full.
A roaming fleet facing a crowded system turns toward the quieter adjacent route
leg when one exists. Unavoidable crowded junctions remain passable, but fleets
do not dwell or start camps there. This is a soft target, not a travel blockade.

Scout calls use separate mission journeys and can assemble more than two combat
fleets in the target system. Once those journeys return control to roaming, the
ordinary distribution rules apply again.

Pirate camps only use lowsec gates leading to highsec, including boundary gates
off the patrol's travel path. An occupied camp gate is unavailable to another
camp. Routes without a qualifying gate keep roaming instead of camping an
interior, nullsec or highsec-side gate.

Verification on 2026-09-18: the final fast lane passed 2,854 tests with 239 skips.
The world lane passed 3,091, failed the existing lowsec convoy case with
`NO_SUPPLIED_MINER_AND_ESCORT`, and skipped one SDE-path check. Loading the three
changed runtime modules from unchanged branch HEAD reproduced that convoy failure.
An earlier parallel fast run failed the SQLite checkpoint worker test; its
three-test file and the final fast lane passed on rerun.

The selected isolated `verifyLivingRoamingKernel.js` check passed; the other
60 verifiers were unexecuted. It caught an initial whole-group scan, replaced
with indexed occupancy reads and a deterministic 10,000-group regression.
Tests also cover distinct camp gates, absent boundary gates, incoming reservations,
three-fleet scout responses and all four available faction liveries in the real
catalog. No live-client appearance or encounter playtest was performed.

## Separate scout flights

Population planning now replaces alternate pirate gangs per corporation with
single Slasher scouts, rounding combat gangs up for odd counts. Scout fits stay
on their authored frigate instead of climbing the combat hull ladder. All hulls,
modules and ammunition still require the ordinary finite supply ledger.

Scouts own patrol journeys through their lowsec work area. A tick-local occupancy
index includes other scouts' reserved destinations. Patrols spread into empty
systems before revisiting occupied ones and do not enter the roaming camp or
scheduled conflict pools. Arrival permits a hunt to take journey custody while
preserving its original return point, casualties and hull condition, including
when the scout has left its original route. Disabling hunts sends patrols home.

Sightings call the nearest available combat gangs, sized from observed hull
classes. The first responder in-system releases the scout's tackle run. Extra
nearby scouts receive distinct observed targets. Paths, fitted-stock availability
and hull-strength lookups share caches for one synchronous module tick.

Tests cover population ratios, the fixed frigate fit, manufacturing supply,
dispersal, custody, threat-sized calls, early commitment, separate tackle targets
and a real Slasher activating its fitted disruptor. The patrol work-count test
includes 10,000 unrelated fleets. Client encounter feel still needs playtesting.

These changes do not reset saved populations. An existing world needs an
operator-authorized resize or rebuild to adopt the new fleet composition; back
up the world before either operation. Old gangs keep their existing hunt behavior.

### Verification on 2026-09-17

The full world lane passed 3,066 tests, failed two lowsec expedition tests and
skipped one SDE-location check. The expedition work-count failure also occurs on
base commit `b70d7a5`. The convoy test reaches the same
`NO_SUPPLIED_MINER_AND_ESCORT` failure on that base after bypassing its missing
`flightRung` export. This change supplies a compatibility fallback for that
population-startup error; it does not change expedition selection.

The final fast run passed 2,832 tests, with 235 skips and two failures. One was
the same expedition work-count assertion. The other was a Windows temporary-store
cleanup error in the SQLite checkpoint suite, which passed all three tests when
rerun alone. The final coordinator limit adjustment passed its 19 targeted tests.

Selected isolated verification generated fresh static data and ran
`verifyLowsecWarzone`: three checks passed and the same convoy check failed.
The untouched baseline isolated run stopped at fixture creation because of the
missing rung helper. Neither run was a full isolated suite. Local world tests
also lacked moon-mining-point tables, while the isolated generator created them.
No client session, played-world migration, PR or deployment was performed.

## Shared hunt machinery

Virtual gate and duty observations enter the same coordinator without physical ships or player
sessions. Their public-anchor evidence, expiry and bounded scan rules are documented in
[Hunting](../../packaging/docs/HUNTING.md#hunts-without-players-nearby). The disposable virtual hunt
test follows discovery, real support travel, commitment, retained home defense and materialization
of the same hunt. It also checks [separate gang arrivals](npc-arrival-spacing.md).

The native hunt test covers incoming player aggression before support arrives. Hunt staging no
longer clears that ship's combat state or refuses its recorded attacker. This uses the existing
retaliation window and does not authorize attacks on unrelated ships.

A witnessed gate exit can send a pirate flight outside its patrol corridor.
The flight reserves a mission journey, flies each gate crossing and searches
the reported exit system. The ordinary patrol cursor stays at its saved node.
Roaming gives up ownership until the survivors return along the gate graph.

The report must name a real adjacent gate and remain fresh. No player session,
hidden position or unwitnessed turn supplies a destination. An off-route trip
lasts at most five minutes and accepts at most six pursuit legs. Each destination
needs a return path of at most six gates entirely outside highsec. These are
simulation limits, not claims about EVE sensor or travel rules.

Expired contact, the expedition deadline or a reported highsec exit requests
return travel. Cancellation retains tackled hulls. The journey system preserves
surviving hull condition, ammunition and casualties. A return can take longer
than the expedition limit when combat prevents departure.

The pursuit checks run through the existing flight scheduler. Active pursuit
journeys request a check at least every two seconds when the scheduler can run;
they do not create timers or change population size.

Verification uses the pursuit tests with the production journey state machine,
the existing sensor/pursuit tests, and the full fast and world lanes. Automated
coverage does not establish how an encounter feels in the client.

The hunt coordinator is a Living Universe module descriptor. It owns decisions
through persisted flight records and reserves the same mission journey API as
security responses. No new persistence table or timer is required. Discovery
rotates through 32 pirate flights per two-second pass. Active hunts run before
new discovery; support requests examine up to 64 eligible candidates and retry
no more often than every fifteen seconds. Home-defense counts are built once
per request, and stock availability is cached for the pass.

Physical orders hold unassigned pirates until the coordinator designates at most
two scouts. They search public landmarks at 100 km and remain at range once they
see prey. A local holding reservation avoids warping an existing scout back to a
staging landmark. Reinforcements stage off the reported grid and wait for tackle.

Commitment ignores estimated odds and losses. A tackle run warps out once and back
to a copied sighting; an active point releases the response fleet to the tackler's
reported position. Hunt orders wake native controllers, including backup never
shot by the player. Committed combat continues beyond the scouting deadline while
prey remains visible. Fitted tackle determines
the approach range. A sensor callback cancels allied hunt orders on a witnessed
highsec exit without waiting for the next module pass.

The native world test issues complete fits from a finite ledger, materializes
Kestrels, observes NPC prey, reserves support through the real journey API,
activates an actual fitted scrambler, dispatches an off-route journey and
cancels on a highsec report. It also confirms that tackle releases staged backup,
whose real behavior tick locks and fires weapons. Separate tests cover scout limits,
the two warp legs, home defense, commitment against stronger prey, casualties and
expired searches. The merged
journey tests retain their own stock-disabled fixtures; the hunt test verifies
that a missing casualty allocation cannot ground a funded survivor.
