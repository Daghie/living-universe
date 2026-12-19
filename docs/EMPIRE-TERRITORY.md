# Empire territory and outposts, phase 2

New NPC populations keep the four empires' flights inside their audited highsec space. Mining bases need local
resources, industrial bases need usable freight routes, defence bases need reachable borders,
escort bases need mining or freight work, and patrol bases need gate destinations. Defence and
escort pilots now dispatch through [phase 4 cooperation](EMPIRE-COOPERATION.md).

Each employer can operate several station bases. Every base has a connected operating cluster,
normally four jumps across from the base. Separate clusters need no path to headquarters and no
physical supply route between them. The administrative office remains separate from these bases.
Stock stations keep their original owners. Explicit hosting permission names the employer, station
and current station owner. Both the station owner and the system must belong to the employer's
faction. Foreign corporations cannot host empire bases, even in the right empire's space.
Outposts serve their corporation's specialty; headquarters provide every function to sister
corporations in the same faction. Resource access checks these rules on each transaction.

The default ceiling is 12 bases per employer. Set `livingUniverseEmpireBaseBudget` (or env `EVEJS_LIVING_UNIVERSE_EMPIRE_BASE_BUDGET`) to an
integer from 1 through 64 before creating a new population. The territory planning API also accepts
`empireBaseBudget` and `radius` in its saved policy. Invalid values refuse planning. Saved plans
retain their own budget; changing the environment does not move existing pilots or their property.

## Who gets which system

A system holds at most two empire bases, counted across every employer rather than per employer.
Employers are planned in a fixed specialty order — **defence, mining, escort, industry** — and the
order is the specialty's, not the corporation ID's. Whoever plans first takes the system it would
have taken with the map to itself; when a later employer's ideal system is already full, it is
placed in a system one gate from that ideal before anywhere else on its list, so a displaced
employer keeps the ground its routes were scored on. Only if no neighbour is open does it fall back
to its next-best system anywhere.

Defence leads because its work is fixed to the ground: a border is where it is. Industry is last
because it is the specialty that can be moved without losing anything, and it is also the only one
with a preference of its own — it sorts systems at least two jumps behind the nearest border ahead
of frontline systems, before it considers coverage at all. Depth beyond two jumps is not worth more
than coverage, so the preference is a threshold rather than a race for the deepest pocket.

The cap applies to hand-authored bases too. A drawn row for a system already holding two is refused
by name, with the system and the cap in the reason, rather than raising the cap.

## Which systems belong to an empire

The authority is derived from CCP's build 3396210 JSONL export. A system's explicit faction wins;
otherwise its constellation's faction wins, then its region's faction. Station affiliation never
participates. The checked-in map records the inheritance level for every admitted system and SHA-256
hashes of the input files. Runtime planning matches system ID and region against this audited map.
An unknown system is outside empire territory until its data is reviewed.

The ownership map contains Caldari 415, Minmatar 278, Amarr 699 and Gallente 383, totaling 1,775.
Operating permission additionally requires security of at least 0.45, the target client's highsec
boundary. Lowsec, nullsec and unknown security are refused for bases and every route hop. Pirate
factions retain their separate lowsec and nullsec rules.
Syndicate's 106 Caldari systems are intentional in this target build: its raw region and
constellations name Caldari, and nine system rows do too. This is not inferred from Caldari stations
or from a present-day region-name list. Explicit non-empire system assignments still override the
containing empire region, including the target build's assignment of Jita to CONCORD.

The audit excludes 31 otherwise empire-tagged systems: 28 in Exordium and three in wormhole space.
Special regions at or above 10001000 and the developer/Jovian regions are excluded. Space classes
other than ordinary high, low and null space are also excluded. The SDE's `wormholeClassID` field
uses 7, 8 and 9 for those ordinary classes; simply excluding every populated field would wrongly
remove most empire systems. Pochven's class 25 is outside this authority.

Regenerate the derived map without touching a game database:

```sh
node tools/build-empire-territory.js <build-3396210-jsonl-directory>
```

[The generator](../tools/build-empire-territory.js) rejects another build. Its output lives with
[the path authority](../server/src/space/npc/ambientTraffic/livingEmpireTerritory.js), so servers
and clones do not need raw SDE files to decide territorial permission.

### The hand-authored overlay

A person can also draw ownership by hand, in lu-monitor's Atlas Author mode. That drawing is a **separate
revisioned document** beside the generated file — never an edit inside it, which regenerating would
overwrite — and it is merged in `owner()`, the one chokepoint every consumer already goes through.
See [MAP-AUTHORING-PLAN.md](MAP-AUTHORING-PLAN.md).

Two rules keep it from turning the audit into an opinion:

- **A claim covers highsec or it covers nothing.** Operating permission is `highsec(system) &&
  owner(system) === factionID`, so a lowsec claim would be accepted and then move not one route —
  a hand-drawn table that reads as working. The band is checked in `owner()` itself instead, and
  the refusal is reported.
- **The recorded region must be the system's**, exactly as it must for a generated row. A claim
  that drops the pairing is inert and looks authored, which is the nastier of the two failures.

`authoredAudit(world)` lists every claim with its outcome: **added** where the audit named no
owner, **confirmed** where it already agreed, **reassigned** where the claim takes a system off
the faction the reviewed derivation gave it to, and `not-highsec`, `region-mismatch` or
`unknown-system` for each refusal. The territory plan carries that audit as `authoredTerritory`.

**The generated table's revision does not move when somebody draws.** `empireTerritoryRevision` is
what saved policies are pinned to, and bumping it because a drawing was saved would invalidate
every plan on disk to say something the audit beside it already says. The overlay carries its own
revision. Authored geography reaches a world through `ResetNPCWorld`, never a running one.

Base placement can be hand-authored the same way. A drawn base skips the scoring competition and
skips no check — hosting, faction ownership, the band, the station's own faction, and whether
there is work of its specialty within reach — and a placement that fails one is refused by station
and by reason in `authoredBases` rather than replaced by a scored base somewhere else. Authored
placements count against `empireBaseBudget` rather than adding to it.

## Travel and deposits

Every traversed system must be highsec and belong to the employer's faction. Hauler-led freight
crews may serve the whole faction's route authority, including empty pickups of any distance;
other ordinary flights remain inside their home base's operating cluster.
Pirate haulers also serve their whole saved home claim; their existing operating
areas and limits still govern trips that leave that claim.
Every hop needs reciprocal stargates. Mission planning searches inside the permitted area, allowing an
internal alternative when an unrestricted shortest route would cross foreign space. New freight,
mining dispatch, mission redirects and mission returns use the same boundary checks. A foreign
station endpoint cannot hide behind a legal system list. Typed wormhole shortcuts are refused.
When public hub routes provide no legal local freight route, industrial placement builds bounded
transport routes between same-faction highsec stations inside the base's cluster. These use actual
reciprocal gates and persist with the flight so they remain available after restart.

Manufacturer research and datacore travel also require an assigned industrial base and a legal
route before issuing a hull or staging cargo. A workplace outside the selected industrial bases
reports `RESEARCH_TERRITORY_BASE_OR_ROUTE_UNAVAILABLE`; an unsupported collection leg reports
`COLLECTION_TERRITORY_BASE_OR_ROUTE_UNAVAILABLE`. Industry workers remain separate from the ship
budget. This phase does not relocate their workplaces to force coverage or alter existing jobs.

Scheduled flights validate their saved route, current location and any active mission before
movement resumes. An invalid route waits with `EMPIRE_TERRITORY_ROUTE_REFUSED` and the reason
`territory-hold-needs-legal-route`. Its cargo, hull reservations and journey record remain intact.
Correcting the route or an authorized migration is required; the guard does not teleport it home.

Mining pilots normally return to their assigned station. A delivery can also use an authorized
mining outpost or headquarters of the same faction in the pilot's current system. Other outpost
functions and foreign factions cannot receive it. A hosted station outside the public economy hub can receive ore without
being added to market seeding or industry job generation. The existing cycle receipt, refinement
receipt and retry rules credit that station once, including after restart.

[Phase 3 shared resources](EMPIRE-ECONOMY.md) now credits specialist mining deposits to the faction
pool and supplies deployments from any authorized base. Public market stock and cargo in transit
retain physical custody. Older populations await the preservation migration.

## Coverage, persistence and rollout

The existing corporate territory inspection reports each employer's claimed systems, planned
operating systems, systems assigned to pilots, unserved systems and unstaffed bases. Assigned
systems describe planned work, not observed visits or guaranteed availability of equipment.
Docked defence and escort reserves count only at home. Placement rejections state the missing
resource, freight, gate, border or hosting condition.

The highsec disposable fixture at 1,000 ship pilots planned 240 empire bases and left 124 unstaffed.
Unstaffed sites are legal planned locations, not additional fleets. The fixed pilot budget is unchanged.

Saved policies without the employer-registry receipt, or off the selected employers, are re-planned at start by the employer roster migration (`livingEmployerRosterMigration`); see EMPIRE-EMPLOYERS.md, Existing worlds. No played-world
reset, population revision bump, station ownership change or NPC resource transfer is part of this
phase. Use a disposable installation to preview new populations.

Tightened highsec and station-owner checks also apply when existing specialist flights resume.
Saved bases are not silently moved or deleted. Old routes or bases that no longer qualify hold
their flights and retain cargo and custody until an operator migrates or rebuilds the population.

## Verification and cost

The focused checks cover special-space exclusions, foreign intermediate hops, broken gates,
station-owner changes, invalid resumed journeys, internal alternative paths, disconnected clusters,
base budgets and placement diagnostics. A disposable world checks all twenty employers, every base
and route, gameStore persistence, assigned-base delivery and replayed deposits. Refining uses a
fixed yield fixture because the linked test tables omit reprocessing authority; existing refinery
tests own the yield calculation.

Three isolated 1,000-pilot planning calls were measured in each process against consolidation
commit `09b7735`, using the same linked static data. Baseline times were 3.690, 1.033 and 0.998 seconds;
phase 2 times were 3.617, 0.969 and 0.952 seconds. The first call includes lazy catalog and doctrine
work. This small sample establishes comparable planning cost, not a speedup or a steady-tick claim.
Geography is indexed once; scheduled permission checks examine a flight's route and indexed hosting,
with no whole-map search on the 100 ms tick.

In-game border travel and visual acceptance have not been performed. Full migration remains phase 5.
Faction sharing and active cooperation are described in their phase 3 and phase 4 documents.

Checks for the highsec and outpost-function changes on 2026-09-12:

- `npm --prefix server test`: 2,708 passed, zero failed, 203 world-lane skips.
- `npm --prefix server run test:all`: 2,911 server cases and 558 panel cases passed, zero failed or skipped.
- The focused territory, journey and research-mobility checks passed, including rejection before
  hull issuance and persistence of a research flight's assigned base.
- `node tools/xeve-port/verify-isolated.js --working-tree --filter verifyLivingUniversePopulation.js`:
  the selected verifier passed against freshly generated build 3396210 game and market databases.
  Setup and teardown reported no failures. The other 58 verifiers were deliberately unselected,
  so the runner returns partial-coverage exit code 2; this is a feature checkpoint, not a full-suite pass.
- Regenerating the territory authority from the raw target SDE matched the checked-in map exactly.
  All 22 changed files passed their line-ending checks, and the changelog sweep passed.

No monitor implementation changed, so its separate suite was not run. Full isolated verification
remains required immediately before an explicitly requested PR.
