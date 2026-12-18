# Lowsec corridor geography

Research snapshot, 12 September 2026, on `consolidation/lane-perf-and-tests`.
This is a placement proposal, not implemented behaviour. Distances below come
from the local build 3396210 static systems and reciprocal stargates. No server
runtime was imported and no database was changed.

For the implemented rules and phase 3/4 limits, see [the corridor and resource policy](../LOWSEC-RESOURCE-POLICY.md).
This research snapshot remains the record of the placement trade-offs.

## Where to concentrate activity

Pirate homes do not all border the empire most associated with that pirate.
Keep home territory separate from the lowsec systems that receive combat and
resource activity. A region-wide resource switch would also affect highsec in
these mixed-security regions, so placement must filter individual systems.
The source records carry security per system, not per region.
[Sources: systems](../../_local/gameStore/data/solarSystems/data.json),
[gates](../../_local/gameStore/data/stargates/data.json).

The existing officer-home authority identifies Venal, Curse, Delve, Stain and
Fountain for the five pirates. These are a useful home-region baseline, but the
constant is an officer-spawn rule, not proof that a corporation owns every system
in that region. Current corporate placement separately requires an owned or
explicitly hosted station.
[Home regions](../../server/src/space/npc/beltRatRuntime.js),
[corporate placement](../../server/src/space/npc/ambientTraffic/livingCorporateTerritories.js).

| Pirate home | Closest lowsec from any nullsec system in its home region | Recommended concentration |
| --- | --- | --- |
| Guristas, Venal | 9 jumps to Taisy, Lonetrek, through Tribute | Northern Lonetrek first; The Forge is reachable at Obe in 11 jumps from the Venal edge |
| Angels, Curse | 1 jump, Doril to Sendaya, Derelik | Derelik is the short staging corridor; a separate, much longer corridor is needed for direct Minmatar-facing activity |
| Blood Raiders, Delve | 1 jump, 1-SMEB to Sakht, Aridia | Southern Aridia; nearby Khanid is reachable at Rafeme in 3 jumps |
| Sansha, Stain | 1 jump, F7-ICZ to Saminer, Tash-Murkon | Saminer and Sagain in Tash-Murkon |
| Serpentis, Fountain | 1 jump, D4KU-5 to Hophib, Aridia | Aridia for shortest deployment; Placid via Cloud Ring for a Gallente-facing corridor, 6 jumps to Alsavoinon |

All distances are computed from the static gate graph using the method below.
They are lower bounds from the best home-region edge, not travel times from
an existing corporate headquarters.
[Systems](../../_local/gameStore/data/solarSystems/data.json),
[gates](../../_local/gameStore/data/stargates/data.json).

## Concrete routes toward empire highsec

These routes use ordinary reciprocal gates and stop at the first highsec system.
Every earlier system is nullsec or lowsec. The final highsec destination is a
mining supply-side reference, not a proposed pirate destination. Lowsec means
raw security above zero and below 0.45, matching the current empire-territory
highsec threshold. Some other economy code still uses 0.5, so implementation
must reconcile that disagreement before seeding resources.
[Empire authority](../../server/src/space/npc/ambientTraffic/livingEmpireTerritory.js),
[workforce threshold](../../server/src/space/npc/ambientTraffic/livingEconomyIndustrialWorkforce.js).

The strict `security > 0` lowsec cutoff is a choice for this geography analysis.
The ore-anomaly classifier uses `security >= 0`. There are no exactly-zero
security values among the 8,490 inspected systems, so this distinction changes
none of the measured routes, but future data or synthetic systems need a shared
rule.
[Ore-anomaly classifier](../../server/src/services/mining/oreAnomalySecurityAuthority.js),
[systems](../../_local/gameStore/data/solarSystems/data.json).

- Caldari, 11 jumps from Venal: Y-W1Q3, UMI-KK, AW1-2I, F-RT6Q, N-FK87,
  PNDN-V, 15W-GC, E-OGL4, M-OEE8, Taisy, Otsasai, Oimmo.
  Taisy and Otsasai are the lowsec segment in Lonetrek.
- Amarr, 7 jumps from Delve: 1-SMEB, Sakht, Tisot, Efu, Defsunun, Shafrak,
  Nalnifan, Sazilid. The intervening systems are lowsec Aridia.
- Amarr, 3 jumps from Stain: F7-ICZ, Saminer, Sagain, Paye.
  Stain **does have a direct lowsec connection in this build**.
- Gallente, 10 jumps from Fountain: J5A-IX, B-DBYQ, DY-F70, FD53-H, O-ZXUV,
  F7C-H0, Alsavoinon, Vlillirier, Renarelle, Aubenall, Archavoinet.
  Cloud Ring supplies the nullsec transit; the lowsec segment is in Placid.
- Minmatar, one verified shortest 17-jump route from Curse: KLMT-W, UT-UZB,
  VXO-OM, AZF-GH, CRXA-Y, JPL-RA, NK-7XO, E02-IK, 8YC-AN, 7Q-8Z2,
  Khabi, Astabih, Kenobanala, Audesder, Aedald, Heild, Bosena, Teonusude.
  The nullsec transit is through Great Wildlands; the lowsec segment crosses
  Derelik and Molden Heath. Another 17-jump route reaches Hodrold through
  Konora in Metropolis.

These are calculated results from
[systems](../../_local/gameStore/data/solarSystems/data.json),
[gates](../../_local/gameStore/data/stargates/data.json), and the checked-in
[empire ownership map](../../server/src/space/npc/ambientTraffic/empireTerritoryAuthority.json).
They are not routes validated by running NPC flights.

The Angel trade-off matters. Sendaya is much closer than Molden Heath, but
Derelik is associated with Ammatar in the static faction records. The direct
Curse exit also reaches Amarr highsec at Mendori in 9 jumps, through Sendaya,
Onsooh, Asabona, Irshah, Gomati, Hasateem, Nakah and Rahadalon. Assigning every
pirate exclusively to its traditional empire opponent would sacrifice the
nearest corridor in this case. Serpentis has the same choice between nearby
Amarr-facing Aridia and farther Gallente-facing Placid.
[Systems](../../_local/gameStore/data/solarSystems/data.json),
[factions](../../_local/gameStore/data/factions/data.json),
[empire ownership](../../server/src/space/npc/ambientTraffic/empireTerritoryAuthority.json).

## Existing bases versus proposed edge outposts

Distances from existing pirate-owned stations in the corresponding home region
are less forgiving than distances from arbitrary edge systems.

| Corporation | Nearest owned station system to any lowsec | Jumps to first lowsec |
| --- | --- | --- |
| Guristas | H-PA29 | 13 to Taisy |
| Guristas Production | 6NJ8-V | 14 to Taisy |
| Archangels | Doril | 1 to Sendaya |
| Salvation Angels | Doril | 1 to Sendaya |
| Guardian Angels | Hemin | 3 to Sendaya |
| Dominations | Utopia | 2 to Sendaya |
| Blood Raiders | A-ELE2 | 3 to Sakht |
| True Creations | T-NNJZ | 2 to Saminer |
| True Power | NRT4-U | 2 to Saminer |
| Serpentis Corporation | WY-9LL | 18 to Hophib |
| Serpentis Inquest | Serpentis Prime | 19 to Hophib |

Computed from the local
[corporation snapshot](../../_local/gameStore/data/corporations/data.json),
[static stations](../../_local/gameStore/data/stations/data.json) and
[gates](../../_local/gameStore/data/stargates/data.json).
The corporation file is mutable local state, so these are the inspected NPC
records, not a guarantee about a different world's corporate setup.
Commando Guri and Malakim Zealots have no owned stations in their corresponding
home regions in this snapshot.

Doril already has Archangels and Salvation Angels stations. Y-W1Q3, 1-SMEB,
F7-ICZ, D4KU-5 and J5A-IX have no stations in the static station list.
Therefore most suggested edge outposts need a supported new spawn/supply anchor,
or a deliberately chosen existing station farther inside the territory.
They cannot be produced merely by preferring those systems in today's station
selector. Today's default pirate radius is four jumps, and outposts require
a freight connection from the headquarters. Venal and Fountain cannot reach
the proposed lowsec areas under those defaults.
[Station records](../../_local/gameStore/data/stations/data.json),
[placement and default radius](../../server/src/space/npc/ambientTraffic/livingCorporateTerritories.js).

## Drawing it by hand instead

The geography above is derived: a corridor names regions and jump limits, and the gate graph
picks the systems. It can also be **drawn**, in lu-monitor's Atlas Author mode, which writes
`server/src/space/npc/ambientTraffic/authored/startingMap.json` — reviewed as a diff and read at
the next world reset. [docs/MAP-AUTHORING-PLAN.md](../MAP-AUTHORING-PLAN.md).

Drawing does not bypass any of it. An authored system joins the corridor's *candidates*, walks
the same filters everything below describes, and is reported in the corridor audit with a reason
if it fails one — so a system painted into highsec is a refusal that names itself, not a camp in
highsec. An authored camp survives only on an admitted system and a real reciprocal gate. A tree
that has never been authored carries an empty document and the derivation is exactly what it was.

## Reproducing the geography

Run this JavaScript with Node from the repository root, for example by copying
it into a temporary script. It reads JSON only. It starts one multi-source BFS
per home region, walks reciprocal gates, permits nullsec transit and ends paths
at highsec. It prints the nearest lowsec in each region and a route to each
empire's highsec that includes lowsec. Results with equal distances can have
different equally short paths. No all-pairs search is needed.

```javascript
const fs = require("node:fs");
const read = name => JSON.parse(fs.readFileSync(
  `_local/gameStore/data/${name}/data.json`, "utf8"));
const systems = read("solarSystems").solarSystems;
const gates = read("stargates").stargates;
const byID = new Map(systems.map(s => [s.solarSystemID, s]));
const authority = JSON.parse(fs.readFileSync(
  "server/src/space/npc/ambientTraffic/empireTerritoryAuthority.json", "utf8"));
const owner = new Map(authority.systems.map(([id, faction]) => [id, faction]));
const raw = new Map(systems.map(s => [s.solarSystemID, new Set()]));
for (const gate of gates) raw.get(gate.solarSystemID)?.add(gate.destinationSolarSystemID);
const valid = s => s && s.solarSystemID < 31000000 && s.regionID < 10001000 &&
  ![10000004, 10000017, 10000019, 10000070].includes(s.regionID);
const low = s => s.security > 0 && s.security < 0.45;
const graph = new Map(systems.map(s => [s.solarSystemID,
  [...raw.get(s.solarSystemID)].filter(id => valid(s) && valid(byID.get(id)) &&
    raw.get(id)?.has(s.solarSystemID)).sort((a, b) => a - b)]));
for (const region of [10000015, 10000012, 10000060, 10000022, 10000058]) {
  const queue = systems.filter(s => s.regionID === region && s.security <= 0)
    .sort((a, b) => a.solarSystemID - b.solarSystemID)
    .map(s => ({ path: [s.solarSystemID], crossedLow: false }));
  const seen = new Set(queue.map(x => `${x.path[0]}:false`));
  const lowRegions = new Set(), empires = new Set();
  for (let i = 0; i < queue.length; i++) {
    const { path, crossedLow } = queue[i], id = path.at(-1), s = byID.get(id);
    const show = label => console.log(region, label, path.length - 1,
      path.map(id => byID.get(id).solarSystemName).join(" -> "));
    if (low(s) && !lowRegions.has(s.regionID)) {
      lowRegions.add(s.regionID); show(`lowsec region ${s.regionID}`);
    }
    if (s.security >= 0.45) {
      const faction = owner.get(id);
      if (crossedLow && [500001, 500002, 500003, 500004].includes(faction) &&
          !empires.has(faction)) { empires.add(faction); show(`empire ${faction}`); }
      continue;
    }
    for (const next of graph.get(id) || []) {
      const flag = crossedLow || low(byID.get(next)), key = `${next}:${flag}`;
      if (seen.has(key)) continue;
      seen.add(key); queue.push({ path: [...path, next], crossedLow: flag });
    }
  }
}
```

For corporate distances, replace the initial region-system list with the
distinct solar system IDs of that corporation's stations in its home region.
The original graph inspection read 8,490 systems and 13,978 gate records;
13,684 directed edges remained after reciprocal and special-space filtering.
The filter excludes Pochven, every region ID at or above 10001000, wormhole
systems, and the developer/Jovian regions UUA-F4, J7HZ-F and A821-A, following
the economy catalog's exclusions. Tightening this filter did not change the
reported corridor distances.
[Economy exclusions](../../server/src/space/npc/ambientTraffic/livingEconomyCatalog.js).
The analysis did not check
live gate closures, fleet travel budgets, docking permissions, mining-site
positions, resource yields, or whether a proposed new outpost can be supplied.
Those checks belong to implementation and in-world validation.
