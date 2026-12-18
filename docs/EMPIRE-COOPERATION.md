# Empire cooperation, phase 4

Patrol Corps flights continue their ordinary routes. Defence Navy flights wait at their assigned
bases and answer measured, witnessed threats in their permitted operating area. Escort Corps
flights protect mining duty and freight carrying a live cargo job. Each flight keeps its own
corporation, pilots and issued equipment while working for another specialist in the same empire.

These permissions apply only to the twenty registered specialist employers. Sharing a faction name
does not authorize another corporation, create an alliance or transfer ownership. Older populations
retain their existing protection rules. Preserving and converting older worlds remains phase 5.

## Dispatch and return

The existing protection scheduler runs every ten seconds. It considers at most sixteen requests
per sweep and four flights per request. Existing encounter responses retain their one-flight limit.
It ranks capable flights by legal travel distance and estimated surviving strength. This estimate
helps choose a response; combat still uses the existing NPC target, weapon and damage rules.

Specialist patrols never enter the escort or defence reserve pool. A patrol that witnesses a recent
local aggressor can request defence while continuing its patrol. Dispatch requires enough measured
strength and a permitted route from a staffed base. A base with a single reserve may dispatch it;
the monitor reports the remaining coverage instead of promising a second reserve that does not exist.

Every dispatched flight holds an exclusive journey reservation through departure, travel, fighting
and return. The protected operation waits at its existing travel gates until the escort arrives.
Escorts follow the operation's destination, including legal gate travel. Their combat orders target
only a recent aggressor still visible on the protected flight's grid. They do not chase a departed
attacker or receive hidden player positions.

Docking miners and completed freight release their escorts. Lost or undersupplied guards withdraw,
and assignments rotate home for supplies after fifteen minutes. Direct witnessed contacts expire
after sixty seconds without renewed evidence. Existing encounter distress reports keep their own
expiry and combat lifecycle. An unknown attacker strength still prevents a promised response.

Cancellation requests a real return journey. A failed return route leaves the assignment recorded
for retry. Returning flights cannot take another order. Restart preserves the same custody; an
orphaned protection journey requests a return instead of remaining assigned forever. No return
teleports surviving ships across a border. Invalid territory still requires an operator-approved
correction or migration.

At home, specialist flights use the existing finite-stock recovery and repair gates before taking
another assignment. A paid recovery replaces the spent travel snapshot. A failed recovery keeps the
condition snapshot and reports a supply or repair hold. This phase adds no resource grant.

## Physical trade and pooled supplies

Shared faction replacement requirements no longer request station-to-station restocking freight.
Their supplies already belong to the faction pool. Public-market trade, existing non-empire freight
and cargo already in transit retain physical custody. An empty industrial shuttle or stale freight
job ID creates no escort demand. Existing empire populations already exclude mixed-employer convoy
flights; pirate convoys retain their prior behavior.

## Monitor

LU Monitor draws each empire as a faction page in its inspector (`faction:<factionID>`): the
counters below on Overview, the specialty corporations, and the unserved systems and unstaffed bases
as links. It is opened from a faction name on a corporation's Territory tab, a system's claims or
the Atlas's scope picker. The `factions` block of `/api/territory` that it reads reports all four empires
and their five employers, including absent employers, with staffing, available flights, commitments
and grounded flights at each base. Faction totals distinguish active patrols, responses, escorts
and returning flights.
Hull-shortage counts mean pilots currently waiting for a hull. Grounded counts also include recorded
specialist supply or repair holds and territory refusals. These counts are not copies of the shared
inventory and cannot multiply its balance by the number of bases.

Unserved systems describe planned coverage, not observed visits or guaranteed protection. Industry
workers are listed under Population → Workforce and in Economy, outside the ship-pilot totals.
The `protection` reports in `/api/territory` distinguish an assignment in transit from guards on
station. Its live positions include guard and response journeys as operator diagnostics.

## Verification

Focused tests exercise cross-employer dispatch, patrol separation, witnessed defence requests,
physical cargo completion, legal path search, loss and shortage withdrawal, failed returns,
assignment conflicts, restart recovery, paid resupply and owned combat-order cleanup. A disposable
world test uses the actual population planner, faction stock issuance, protection runtime and
journey persistence. Panel tests open a faction page from a corporation and check its counters,
shortage label and links.

In-game movement, corporation presentation and combat acceptance have not been performed. This
phase does not migrate or reset a played world. Full isolated verification remains a separate step
immediately before an explicitly requested PR.

Checks on 2026-09-12, based on consolidation commit `c68f19d`:

- Fast lane: 2,704 passed, no failures, 204 world-lane skips.
- World lane: 2,907 passed across both steps, no failures, one raw-SDE lookup skip.
  Generated reference tables were available, including for the supplied-flight dispatch test.
- Monitor suite with its generated fixture and names cache: 553 passed, no failures or skips.
- Isolated population checkpoint: the selected population verifier passed against freshly
  generated build 3396210 data. The other 58 scripts were unselected, so the runner returned its
  partial-coverage exit code 2. Final combat-range and orphan-order cleanup changes passed their
  focused tests after that source snapshot; the checkpoint does not claim to test those changes.
- All changed files passed line-ending checks. No live tick-cost comparison is claimed.
