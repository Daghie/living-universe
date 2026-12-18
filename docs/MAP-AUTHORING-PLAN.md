# Hand-authoring the starting map

Scoping started 2026-09-15, from `ca0e291` on `consolidation/lane-perf-and-tests`.

**Steps 1 to 5 are built** (`feat/map-authoring`): the document and its validator, the
write path, the Author tab, and all four consumers — hunting grounds, camp gates, the
territory overlay and hand-authored base placement. **Step 6, authoring the real map, is
not**, and is not an engineering step: it is a person deciding where the factions start.
The tree ships an empty document, so it behaves exactly as it did before anybody draws.

The rest of this document is the scoping as it was written, with a status section at the
end recording what landed, what the open decisions were settled as, and the one layer
that is deliberately not paintable.

No server was started and no world was reset, so the only claims below that have been
*run* are the ones the three test lanes make.

The goal is a once-off authoring pass: a person draws where the factions start —
their territory, their bases, the lowsec the pirates work, and the gates they camp —
and a fresh NPC world is built from that drawing instead of from a planner's scoring.

## Intended authoring experience

An **Author** tab in lu-monitor, beside the eight that read. Pick a layer, pick a
faction, paint systems on the cluster map that tab already draws. The document you
are painting is saved beside the code, reviewed as a diff, and consumed the next time
the NPC world is reset.

```mermaid
flowchart LR
  A[Author tab, lu-monitor] -->|writes| D[Authored map document]
  D -->|validated at load| P[Population build]
  P -->|persisted as corporateTerritories| W[Fresh NPC world]
  R[ResetNPCWorld] --> P
```

Four layers, in the order they get cheaper:

| Layer | What you draw |
| --- | --- |
| Faction territory | Which systems each empire holds |
| Bases | Which station is a headquarters, which is an outpost, and its specialty |
| Pirate hunting grounds | The lowsec systems each pirate corridor works |
| Gate camps | Candidate camp gates — a directed edge, not a star |

## What already exists, and what it costs

**The editor is the cheap half.** `createMapView` in
[app/map.js](../tools/lu-monitor/app/map.js) already gives the stage pan, zoom,
`hitTest`, `onPick`/`onPin`, `overlayAt` and the `paintUnder`/`paintOver` hooks; the
Territory view in [app/territoryMap.js](../tools/lu-monitor/app/territoryMap.js)
already paints faction claim contours, base glyphs and registered headquarters over
those stars. A brush that *writes* a system set instead of reading one is a layer on
machinery that exists. There is no build step — the panel serves ES modules off disk —
and [panelDom.js](../tools/lu-monitor/panelDom.js) is the harness the painter tests
already use.

Call the shared foundation **2–3 days**: layer model, brush, lasso, flood-fill along
gates, undo, per-layer legality warnings, the document format, and one write route.

**What costs is the consuming side**, and it differs per layer by a factor of three.

### 1. Pirate hunting grounds — 1–2 days

[lowsecCorridorPolicy.json](../server/src/space/npc/ambientTraffic/lowsecCorridorPolicy.json)
is already an authored, schema-versioned document with a real validator
(`validatePolicy` in
[livingLowsecCorridors.js](../server/src/space/npc/ambientTraffic/livingLowsecCorridors.js)).
Corridors currently name regions and jump limits and let the gate graph pick the
systems. Adding an explicit per-corridor system list is a schema bump plus a merge.

The validator's existing discipline has to hold: an authored system still passes the
security band and reachability filters rather than bypassing them, and a system the
filters reject is reported, not silently dropped. That rule is what stops the editor
becoming a way to paint a camp into highsec.

### 2. Gate camp candidates — 1–2 days

The pipe already runs end to end. `corridor.camps` becomes `route.campLocations` in
[livingLowsecDeployments.js](../server/src/space/npc/ambientTraffic/livingLowsecDeployments.js),
which becomes `campPolicy.locations` in
[livingRoamingDeployment.js](../server/src/space/npc/ambientTraffic/livingRoamingDeployment.js),
which the kernel reads when it starts a camp. Authored camps are another policy field
and another merge.

The editor work is the harder part, and it is the one interaction the map stage does
not have: a camp is a **directed gate**, not a system. The deployment resolves a
`gateID` from a `systemID` plus a `gateToSystemID`, and a border needs an explicit
location in each direction. So the Author tab needs edge picking and a direction
control, not just star painting.

### 3. Faction territory — 2–4 days

Mechanically this is the easiest of the four and politically the hardest.
`owner()` in
[livingEmpireTerritory.js](../server/src/space/npc/ambientTraffic/livingEmpireTerritory.js)
is a single chokepoint over one generated table, so an overlay merged there reaches
every consumer at once.

Three things make it more than that:

- **The table it overrides is an audit.** `empireTerritoryAuthority.json` is derived
  from CCP's build 3396210 export, carries a revision and SHA-256 hashes of its
  inputs, and its stated rule is that an unknown system is outside empire territory
  until its data is reviewed ([EMPIRE-TERRITORY.md](EMPIRE-TERRITORY.md)).
  Hand-authoring over it is what that module was built to prevent. The overlay must
  therefore be a separate, revisioned, reviewable document sitting *beside* the
  generated file — never edits inside it, which
  [tools/build-empire-territory.js](../tools/build-empire-territory.js) would
  overwrite on the next regeneration.
- **Ownership is not the only gate.** `permits()` is `highsec(system) && owner(system)
  === factionID`. Painting a faction onto a lowsec system changes nothing until the
  highsec check changes too — and that check is consulted by route planning, mission
  travel, freight and manufacturer research. Whether authored claims may cover lowsec
  is the single decision that moves this row from two days to four.
- **`owner()` also checks the region.** A row only counts when its recorded `regionID`
  matches the system's. The overlay has to carry the same pairing or it will be
  silently inert.

### 4. Outposts and headquarters — 3–5 days

The seams for *naming* a base exist: `policy.hosting` carries
`{corporationID, stationID, ownerCorporationID, reason}`, and `registeredHQ` is
already threaded from `livingAffiliations.getRegisteredHQStationID` down through
[livingTerritoryPlan.js](../server/src/space/npc/ambientTraffic/livingTerritoryPlan.js)
into both planners.

What does not exist is *placement by hand*. `createOutposts` in
[livingEmpireOutposts.js](../server/src/space/npc/ambientTraffic/livingEmpireOutposts.js)
scores candidate stations and picks them under `empireBaseBudget`. Honouring an
authored placement means a branch that takes the station as given while still running
every legality check — `stationPermitted`, faction ownership, route validity, cluster
reach — and reports a refusal per rejected placement rather than quietly falling back
to scoring. That is real surgery in a planner with substantial coverage, which is why
it is the most expensive layer despite being the simplest to draw.

## Implementation order and completion checks

1. **Settle the document and the write path.** One schema for all four layers, one
   validator, and a decision on how the file leaves the panel (below). Test the
   validator against a hand-written good document and a deliberately illegal one.

2. **Build the Author tab over the existing stage.** Painting, edge picking, undo,
   and the legality warnings drawn *while* painting rather than at save. Test through
   the recording-context harness the Territory painter already uses, and assert on
   the document the tab produces rather than on pixels.

3. **Land the two cheap consumers.** Authored hunting grounds and authored camp gates,
   both as additive policy fields with the existing filters still enforced. Reset a
   disposable world and confirm the pirates work the systems that were drawn and camp
   the gates that were drawn.

4. **Land the territory overlay.** Highsec-only first, revisioned, with an audit that
   lists every admitted and every rejected system and why. Run the fast lane on edits
   and the world lane for travel and placement.

5. **Land authored base placement.** Explicit placement with refusals reported, then
   verify against the existing corporate territory inspection that every authored base
   is staffed, reachable, and hosting-legal.

6. **Author the real starting map, once.** That is the deliverable; everything above
   is the tool for it.

## Operating cost and remaining decisions

**Nothing authored reaches a world that already exists.** The territory plan is
computed at population build and persisted as `corporateTerritories`, pinned to a
revision that `prepareStartupPopulation` checks on boot. Authored geography takes
effect through `ResetNPCWorld`, which suits a once-off seeding pass but makes the
edit-and-look loop a world reset rather than a refresh.

**The panel's contract is that reading never writes**, which is why it can be left
open during play and why it opens the game store `mode=ro`. Every write it performs
today goes out through the in-server bridge on a short POST allowlist, and it writes
no files at all. A tab that saves a document into the tree breaks that sentence. Two
honest resolutions: export the document and let the operator save it, or give
`panel.js` one write route confined to a single known directory and say so in the
README. Decide before building, not after.

**Still open.** Whether authored claims may cover lowsec. Whether an authored base may
sit on a station the audit would refuse, and if so under what recorded reason. Whether
the four layers share one document or one file per layer — a single file is one
review, four files are four independent validators and no cross-layer consistency
check. And whether the editor should refuse to draw an illegal thing, or draw it and
mark it, which decides how much of each validator has to be reimplemented in the
browser.

Total, all four layers with docs and all three test lanes: **roughly two to three
weeks**. The foundation plus the two cheap consumers — hand-authored pirate geography
actually running — is about a week of that.

## Status: steps 1 to 5, built

### The decisions, settled

| Question | Settled as | What it cost |
| --- | --- | --- |
| How the document leaves the panel | **One write route in `panel.js`**, confined to one constant path | The panel's "reading never writes" sentence now has a stated exception, written into `tools/lu-monitor/README.md`, the file header of `panel.js`, and a test that asserts the path is a constant and that a refused save changes nothing on disk |
| One document or one per layer | **One document**, `server/src/space/npc/ambientTraffic/authored/startingMap.json` | One validator, one review — and the three cross-layer checks it was chosen for: a camp outside its own corridor's authored grounds, a faction claim on a system drawn as a hunting ground, and a base standing in one. Four files could see none of them |
| Refuse an illegal pick, or draw it and mark it | **Refuse** | Would have meant reimplementing the security band, the exclusions and two breadth-first searches in the browser. It does not: `GET /api/authored/context` runs `livingLowsecCorridors.createAuthority` and `livingEmpireTerritory.highsec` over a world built from `map.json`, so the editor's legality *is* the server's derivation and the reasons it prints are that code's own strings |
| Whether authored claims may cover lowsec | **No — highsec only** | Nothing. `permits()` is `highsec && owner === faction`, so a lowsec claim would be accepted by `owner()` and then move not one route: a hand-drawn table that reads as working. The band is therefore checked inside `owner()` itself, where the overlay audit can report the refusal. Widening it later is a decision with route planning, mission travel, freight and manufacturer research standing behind it, and it is still open |
| Whether an authored base may sit on a station the audit would refuse | **No** | The document naming a corporation and a station *is* the hosting grant — that seam already existed as `policy.hosting` — and it is the only thing it grants. Faction ownership of the system, the highsec band, the station's own faction and whether there is any work of the base's specialty within reach are all still asked, and a placement that fails one is refused by station and by reason rather than replaced by a scored one |

### What landed

- **`authoredMap.js`** — the schema, the validator and the loader. Structural and
  internal consistency only; no world, no geography. Loaded lazily rather than at
  require, because the tab that fixes a broken document must not be taken down by it.
- **The merge, in `livingLowsecCorridors.js`.** An authored hunting-ground system is
  added to the corridor's *candidates*, never to its admissions, so it walks the same
  filters a region-derived one does; a system that fails is reported in `rejected` and in
  the audit carrying `authored: true` and its reason. An authored camp survives only on an
  admitted system and a real reciprocal gate, and is *marked* on the location the
  deployment already reads rather than pushed as a second copy of it.
- **The Author tab**, over the existing stage. Brush, freeform lasso, flood fill along
  gates, undo, and gate picking with a direction — the one interaction `createMapView` did
  not have, added as a `dragMode()`/`onLasso` pair and a `mapNeighbourIDs` export rather
  than as a second map.
- **`factionID` in `map.json`.** One of the four exclusion rules reads it and the cache
  did not carry it, so the editor would have offered systems the world build refuses. It
  is appended rather than inserted, and a cache built before it makes the tab say so.
- **The territory overlay, in `livingEmpireTerritory.owner()`.** One chokepoint over one
  generated table, so an overlay merged there reaches route planning, mission travel,
  freight, manufacturer research and base placement at once. A claim is admitted when its
  recorded region is the world's *and* the system is highsec, and every claim — admitted or
  refused — is listed with what it did: **added** a system the audit left ownerless,
  **confirmed** one it already agreed about, or **reassigned** one it gave to somebody else.
  The generated file is never edited and its revision never moves; the overlay carries its
  own beside it, so a saved drawing does not invalidate every plan on disk.
- **Hand-authored base placement, in `createOutposts`.** A drawn base skips the competition
  — the coverage sort, the score, the stop when nothing is left uncovered — and skips not
  one check. Budget is shared rather than extra: authored placements are taken first and
  count against `empireBaseBudget`, and a document drawing more than it allows has its tail
  refused with the budget named. An outpost may name its own specialty and is then judged on
  that work. Every refusal names the station and the reason, including the two a document
  gets by going stale: a station that has moved out of the system drawn beside it, and a
  base drawn for a corporation this planner never plans.
- **The territory layer in the Author tab.** Brush, lasso and fill, with the fill spreading
  through the empire's own contiguous highsec the same way it spreads along a corridor. The
  tooltip and the side panel separate a claim that *adds* from one that *takes*, because
  reassigning audited space is a different diff to sign.

### The one layer that is not paintable

**Bases are hand-written, not drawn**, and the reason is not effort. The check that decides
a base is `livingEmpireBasePolicy.stationPermitted`, and half of it is "which faction owns
this station" — answered by the affiliation registry out of the game database, which the
panel does not read and which nothing in `map.json` can stand in for. A bases brush here
could refuse nothing, and a layer that refuses nothing is exactly what the settled
"refuse an illegal pick" decision rules out.

So the layer is checked where its check lives. The corporate territory audit now carries
`authoredBases` — how many were drawn, how many stand, and every refusal with its station
and its reason — beside `authoredTerritory`. The context endpoint says all of this in the
payload and the tab prints it, so somebody looking for the brush is told where the answer
is rather than concluding the feature is broken.

Giving the panel a station catalogue is the way to change that, and it is a separate piece
of work: `map.json` would have to carry stations, and station ownership would have to come
from somewhere other than the SDE to be worth checking against.

### What is not proved

**No world was reset and no server was started.** Steps 3, 4 and 5 each have a completion
check that ends in a running world — the pirates working the systems that were drawn, the
travel and placement lanes over an authored overlay, the corporate territory inspection
confirming every authored base is staffed and reachable — and none of those has been run.

What *has* been run is the fast lane, the panel lane, the world lane, and cases that drive
each consumer against a synthetic world: `lowsecCorridorsAuthored.test.js` for the corridor
merge, `empireTerritoryAuthored.test.js` for the overlay and its audit,
`empireOutpostsAuthored.test.js` for placement and its refusals, and `panelAtlas.test.js`
for the Atlas's Author mode against the document it produces rather than against pixels.

The shipped document is empty, so a tree that has never been authored behaves exactly as it
did before — and each of those files opens with a case pinning that.

### What step 6 costs

Step 6 is not engineering. It is a person opening the Author tab and deciding where four
empires and five pirate corridors begin, then hand-writing the bases layer beside it and
reading the refusals out of a world build. The tool is finished; the drawing is not started.
