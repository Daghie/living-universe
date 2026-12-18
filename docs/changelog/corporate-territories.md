# Corporate territories

New NPC populations choose stable operational headquarters and up to two outposts
per employer. Corporations deploy only from stations they own or stations covered
by an explicit hosting agreement. Shared faction membership alone grants no access.
Corporations can remain undeployed, and a corporation need not fly every role.

Older NPC populations reset automatically at startup. Revision 18 uses the existing
durable population-and-economy reset, replacing NPC actors, flights, encounters and
the simulated economy state. It does not reset player characters or the market
daemon's database. A failed durable reset raises an error and can be retried.

## Placement rules

The planner considers stations reached by validated economic routes or legal pirate patrols. It rejects
station/system mismatches and routes without reciprocal stargates. Pirate bases and
their operating areas exclude high security, using the server's 0.45 security cutoff.
Empire bases must match their faction unless an authored exception permits otherwise.

An operating area reaches four jumps from its base. Stations score 40 points for
resource access, ten per hauling route up to four routes, and five for ownership.
Station ID breaks ties. Authored HQ preferences take priority among legal candidates.
The same geographic inputs and policy select the same homes, regardless of population
size, clock time, or input ordering.

An outpost must lie within six jumps of HQ and have a real freight route connecting
the two stations. Its record names that route, the supporting station, operating
area and assigned flights. `supplyStatus: planned-connection` means there is a usable
connection, not that cargo has arrived. Base-local stock and supply consumption remain
separate work; this change makes no claim that an outpost has delivered reserves.

Mining and transport assignments use suitable local routes and retain their existing
fit/governance restrictions. Guards are assigned where their corporation already has
miners or transports. Pirate roaming groups deploy independently; no matching police
flight is required. Roaming capacity is shared across corporations rather than letting
the first corporation consume it. Later freight jobs and miner relocations must stay
inside the assigned base's operating area.

The configured pilot total remains fixed. Roles without legal assignments leave room
for transport pilots at legal bases. This changes role proportions and concentrates
traffic instead of filling every corporation-and-role combination.

## Pirate combat coverage

Pirates can patrol from an owned or explicitly hosted low-security station even when the freight
catalog has no route serving its berth. Each patrol takes a shortest reciprocal-gate path to a
system within the base's operating radius, then returns to the same berth. The turning system
does not need a station. High-security systems remain excluded, and outposts still require an
actual freight connection to headquarters.

The planner reserves one four-pilot combat flight per eligible pirate faction before allocating
economic roles. Further combat flights go to the faction and base with the fewest assignments.
Within a base, routes reaching uncovered systems come first, followed by less-used routes.
Ties favor paths through more of the catalog's economic routes. This is planned traffic access,
not a measurement of live ship traffic. The total pilot budget stays fixed. Spreading those pilots
reduces the force concentrated at any one base.

Patrol paths persist with their flights and rejoin roaming after reload. Assignment does not issue
a ship or grant supplies. A grounded patrol waits until its base can provide the required fit.
This correction does not change population revision 18 or automatically rebuild an existing
revision-18 world. Applying it to that population requires a separately authorized NPC rebuild;
restarting alone keeps the saved assignments.

The isolated 4,000-pilot audit on 2026-09-08 assigned 36 or 37 combat flights to each of the five
pirate factions. Blood Raiders received 34 distinct patrol routes covering 27 systems, compared
with the reported saved world's 228 flights on one two-system corridor. These are assignment
counts, not simultaneously visible or supplied hulls. Reproduce the new-plan measurement with
`node tools/living-universe/auditTerritories.js 4000 _local/territories.json`.

Each pirate corporation's `combatDeployment` reports its one-flight minimum, assigned flights,
eligible, selected and unassigned patrol routes, and covered systems. A missing deployment names
the legal-route or pilot-budget constraint. Rejected station candidates retain their reasons.
The audit command exits unsuccessfully for an invalid origin or a missing pirate combat minimum.
The library reports `complete` for origin validity and `combatComplete` separately.

## Audit and operator view

Run `node tools/living-universe/auditTerritories.js 1000 _local/territories.json`.
It plans in a throwaway store, reports every selected base, its permission and reason,
rejected candidate stations and routes, support connections, operating systems and
deployment IDs. It also checks every flight's home against its corporation's bases.
It does not change a running world.

The Industry view distinguishes registered HQ from operational HQ and lists selected
bases and operating-area sizes. An unknown registered HQ remains unknown. The planner
reads the corporation record without creating one merely to answer the audit.

Policy defaults live in `livingCorporateTerritories.js`. A hosting record names
`corporationID`, `stationID`, `ownerCorporationID` and a nonempty `reason`. An exception
names `corporationID`, `stationID` and `reason`, with optional `operationalHQ: true`.
Exceptions do not waive station ownership or hosting permission, real travel, or the
pirate high-security boundary. Planner callers may pass these as `territoryPolicy`;
the resulting policy is saved with the population and retained on resize.

## Validation

Tests cover deterministic selection, hosting permission, rejected origins, bounded
travel, unpaired pirate deployment, save/load, resizing and automatic old-population
reset. The world-backed examples use the generated static universe in isolated stores.
These are simulation checks, not an in-client hunting play test.
