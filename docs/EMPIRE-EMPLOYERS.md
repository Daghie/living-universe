# Empire employers, phase 1

New NPC populations have five specialized corporations in each empire. Mining Company operates
miners. Industrial Company employs factory and research workers and operates freight and shuttles.
Defence Navy and Escort Corps hold docked reserve flights. Patrol Corps operates the existing
police patrols. Prefix each name with Amarr, Caldari, Gallente or Minmatar.

[Phase 4 cooperation](EMPIRE-COOPERATION.md) dispatches defence reserves to witnessed threats and
escorts to another specialist's mining or physical freight. Reserve pilots consume the configured
ship-pilot budget and receive the same finite equipment treatment as other pilots.

Pirate corporations keep their existing identities and permitted jobs, including their mixed
convoys. Stock NPC corporations remain available to stations, agents and other services. ORE and
other independent groups are not absorbed into an empire.

## Population and cost

The configured population remains the ship-pilot count. Legacy planner only (targets below 1,000 or saves without the faction allocation): the planner first attempts one eligible
flight per employer and permitted family, retaining the pirate combat minimum. The candidate
floor is 125 ship pilots. Suitability and the configured budget still gate actual placement. Current worlds use the faction allocation instead: 8 coverage packs per faction (26 ships each by pack size), then the recorded role-block tables; see ISSUE-188-189-FACTION-POPULATION.md.

Legacy planner only: the remaining population uses the existing family shares. Half of its security flights patrol,
one quarter wait in defence reserve and one quarter wait in escort reserve, rounded to whole
three-pilot flights. Extra security flights after rounding remain patrols. Ordinary family
allocation balances the number of flights between eligible factions before selecting a route.
This does not promise equal numbers of pilots when a faction lacks suitable bases or equipment.
Unspent capacity falls back to permitted shuttles. Current worlds: per-faction role rows from the recorded tables (ISSUE-188-189-FACTION-POPULATION.md). Empire shuttles and freight belong to industry;
empire mixed-employer convoys are not generated.

Under the faction allocation 90 Manufacturers (10 per faction) are part of the population; in the legacy planner industry workers remained outside the ship-pilot budget. The existing Industry status reports their
count separately. A fresh world using the local generated tables had 1,352 workers. A focused
1,000-ship-pilot plan included all twenty employers. Those are fixture observations, not coverage
or performance guarantees for another data set.

The territory audit includes an `empirePopulation` summary with ship pilots, reserve pilots,
flights per employer and reasons for missing employers. It explicitly excludes industry workers.
The monitor's faction and specialty views are described in [phase 4](EMPIRE-COOPERATION.md).

## Persistent identities and client presentation

[The registry](../server/src/services/corporation/empireEmployers.js) assigns immutable
faction/specialty keys and fixed IDs in the custom corporation range. Seeding preflights ID, name,
ticker and key collisions before changing any employer. A restart reuses the same records; a
display-name update does not create another corporation. The corporation table retains its
existing gameStore ownership and persistence rules.

All twenty records are NPC-controlled, have no player personnel manager and belong to no alliance.
Server corporation eligibility also recognizes their IDs as NPC employers, despite the numeric
range. They cannot be enlisted into a player alliance through the corporation API.

The unmodified build 3396210 client requires this range choice. Its
`corporationInfoWindow.get_corporation_headquarters` reads local static NPC data for IDs in the
stock NPC range and dereferences the result without checking for a missing record. Its description
and ticker paths also read that static data. Custom IDs use server corporation information instead.
This was checked by decompiling the installed client's `code.ccp` read-only. Nothing in the client
cache was modified.

The client therefore uses its custom-corporation information layout. Names, tickers, descriptions,
logo and registered office come from the server. Descriptions state the governing faction.
The standard static NPC faction badge is unavailable for these custom identities. They are not
enlisted in faction warfare to manufacture that badge. Public corporation information carries the
same faction ID as the actor and reports no militia enlistment.

Each empire's existing navy CEO chairs its five employers, and the navy's stock headquarters is
their administrative registered office. These references were read from the build 3396210
generated corporation records. The stock CEO and station records are unchanged. An administrative
office is not an operational base or ownership of the station.

## Hosting and economic boundaries

New plans now use [phase 2 territory and outposts](EMPIRE-TERRITORY.md), including audited system
ownership, special-space exclusions, specialty placement and hard-border routes. Saved phase 1
plans retain their provisional hosting and earlier base limits until an authorized migration.

New industrial workers use their faction's industry employer. [Phase 3 shared resources](EMPIRE-ECONOMY.md)
now pools specialist deployment and production supplies and procurement funding across legal bases.
Existing job, market and real inventory corporation IDs retain their custodian identities; the
preservation migration for older mixed-corporation worlds remains phase 5.

## Existing worlds

Existing industry workforces keep their employers and active-job references. This change causes no
NPC reset, resource transfer or additional grant.

A saved population with an obsolete population revision or no supported territory record
refuses startup instead of calling the reset operation. The error asks for an operator-authorized
migration or rebuild. Repeated attempts remain refusals and leave the saved population intact.

A save at the current population revision whose territory policy lacks the employer-registry
receipt, or whose roster is off the selected employers, is re-planned at startup by the employer
roster migration (`livingEmployerRosterMigration`). Flights that already fit the roster keep their
pilots; the rest retire through the custody-safe retirement path and are replaced.

Do not delete a played population to preview this phase; use a disposable world. The operator's
backup and reset procedures still apply to any explicitly approved rebuild.

## Verification

The dedicated unit and world tests cover registry collisions, repeat bootstrap, public owner and
corporation replies, permitted jobs, matching actor identities, reserve placement, fixed pilot
count, new workforce employers and legacy population resizing. World tests use disposable stores
with read-only static reference tables.

An in-game reconnect and corporation-window acceptance session has not been performed. Client
source inspection and server reply checks do not replace that final visual acceptance.

Checks on 2026-09-12, based on consolidation commit `a308070`:

- `npm --prefix server test`: 2,656 passed, zero failed, 190 world-lane skips.
- `npm --prefix server run test:world`: 2,845 passed across its two steps, zero failed, one
  raw-SDE lookup skip. Generated reference data was present.
- `node tools/xeve-port/verify-isolated.js --working-tree --filter verifyLivingUniversePopulation.js`:
  the selected population verifier passed against newly generated build 3396210 data, including
  actual corporation RPC replies, scheduling, 34 native profiles and cleanup. The other 58 scripts
  were deliberately unselected; this is a feature checkpoint, not full isolated-suite coverage.
- Line-ending checks and the changelog sweep passed. No monitor implementation changed, so its
  separate suite was not run. No startup or steady-tick performance comparison is claimed.
