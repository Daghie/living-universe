# LU Monitor rework feedback: specification

Status: agreed in a design review on 2026-09-26. All five phases are built.
The behaviour below is the user's decision unless it's marked *(implementation choice)*.

It comes from a play-test of the LU Monitor rework on `feat/lu-monitor-navigation-spine`.
All the work ships in **one PR on that branch**, so the rework merges with these fixes.

Line references are to commit `ee98736c`. The working tree also had uncommitted edits to
`livingUniverseRuntime.js` and several economy files, so re-find each symbol by name
before editing it.

## Phases

The work stays in one PR, built in five phases. Each phase leaves the tests passing and is
checked before the next one starts. Phases 4 and 5 touch only the monitor, so they can run
alongside phases 2 and 3.

| Phase | Scope | Depends on | Done when |
|---|---|---|---|
| 1. Fights you can find | §1 without travel, plus §2 | — | A watched fight either materialises with both sides or is called off within 30 s, and every fleet link resolves |
| 2. Empire gangs become police | §1b | 1 | On a fresh world no empire flight has family `pirate`, and the population checks pass |
| 3. Attackers fly to the fight | §1 travel and roam pause | 1 | Attacker wings are visible travelling on the Atlas and in space, and the fight starts on arrival |
| 4. A quieter Atlas | §3 | — | The painter and Atlas tests cover every removal and restyle |
| 5. Filters, memory, replay and the inspector | §4, §5 | 2, 4 | Settings survive a restart, replay scrubs, and the inspector shows icons |

**Phase 1: fights you can find.** This fixes the reported bug end to end.
- Simulation (§1):
  - attackers are pirate-faction raiders only
  - availability: idle, or roaming but not in contact
  - hulls issued
  - the 10-jump cap and the hunting ground
  - the defender pre-filter
  - the defender carries on working while threatened
  - the 30 s grace period and the call-off paths
- The attackers still appear at the target when the fight starts; phase 3 makes them fly
  there. A picked roaming raider's roam ends rather than pauses until phase 3.
- Monitor (§2):
  - the Threatened / Engaged / Called off states
  - lookup by flight ID
  - names in the event log
  - the "Expedition to …" label
- Tests:
  - eligibility
  - the reach-search work count
  - the call-off paths
  - the defender spawning while threatened
  - the link lookup

*As built:*
- **The pre-filter runs one search per hunting ground, not one in total.** A search from every
  raider together says how far the nearest raider is, not whether one allowed to hunt there is in
  reach. A ground is a pirate faction's corridor, so the searches number the pirate factions plus
  one for raiders on older assignments, which may hunt any unlawful space. The pre-filter narrows
  the primary defender only; a reinforcing wing just has to be within ten jumps of the target.
- **One-way gates:** none. All 13,978 stargates in the reference data pair up, so the reach graph
  and `marketTopology` agree today.
- **Availability** leaves out a raider on a mission journey, a hunt, an open expedition, a
  security assignment or a freight job, one in a contact waiting for admission, and one camping a
  gate. A camp is a posting, not a roam *(implementation choice)*.
- **A threatened defender** holds its encounter, so it takes no new job, but its flight tick,
  hostility and drone sweeps treat it as free until the fight begins. The runtime reports it as
  in combat only once the fight is live.
- **Called off** is a resolved encounter with `resolutionReason: "called-off"` and a
  `calledOffReason`: `defender-left`, `attacker-lost`, or `attacker-`, `defender-` or plain
  `spawn-failed`. The grace period restarts whenever the target system is unwatched.
- **The monitor** reads the fight's phase and side from the universe status it already caches.
  `/fleet?id=` answers `active`, `docked`, `lost` (from the loss log) or `gone`.

**Phase 2: empire gangs become police** (§1b). The population change and its test churn,
kept apart so it reviews on its own. It needs a fresh world. Phase 1 already stops these
gangs attacking; this phase stops them counting as pirates anywhere.

*As built:*
- **The fixed combat tables keep their numbers.** Their four columns are formations: escort,
  police, four-ship gang and combat. An empire flies the gang column as four-ship police, so its
  police quota is the two columns added together and its `highsec_pirate` quota is 0. Adding the
  columns in the table itself would lose the split: 127 police pilots at 5,000 are 25 three-ship
  and 13 four-ship patrols, and the count alone can't say which. Each faction's combat quota now
  carries that split as `formations`; the emitter, the flight validator and the census read it.
- **`factionFieldsRole`** says which roles a faction's kind fields. The population audit checks
  104 role cells instead of 108, and an empire patrol corps no longer has a `pirate` family.
  `rolePolicy` still answers for an empire's `highsec_pirate`, so an old world's pilots resolve.
- **Each formation size climbs its own tier ladder** *(implementation choice)*. Emitted after the
  three-ship patrols on one ladder, the four-ship patrols all took the top rungs.
- **An existing world reconciles on its next start.** The allocation revision is unchanged, but the
  world fails the coverage audit against the new quotas. On a 1,000-pilot world planned by the old
  code, the reconcile kept 334 flights, retired the 8 raider gangs and minted 8 four-ship police
  patrols with fresh pilots. A gang busy at the time goes through the reconcile's existing
  grandfathering, which wasn't tested for this change. No migration code was written.

**Phase 3: attackers fly to the fight.**
- Wings on both sides fly real routes during the scheduling stretch, using the existing
  mover for flights on a route.
- The fight starts on arrival.
- Called off if an attacker is lost or diverted on the way.
- A picked roaming raider's roam pauses, and resumes after the fight.
- Settle the open travel-mechanism question and the one-way-gate check first. If driving
  wings with the existing mover proves heavy, stop and report before writing a second one.

*As built:*
- **The mover is the mission journey** (`livingMissionJourney`), the one security responses,
  hunts and expeditions already fly. Each attacker wing, and each reinforcement outside the
  target system, is assigned a journey owned by the encounter ID, of kind `conflict_attack` or
  `conflict_reinforcement`. The journey flies gate by gate, spawns the wing in any observed
  system it passes, and books losses on the way. The Atlas already draws a journey's route, so
  the monitor needed no change. No second mover was written.
- **One-way gates:** still none (phase 1), and the journey refuses a path without a gate in each
  direction, so the reach cap and the route agree.
- **The fight has one anchor.** It's the threatened miner's belt, otherwise the anchor a
  security response would be sent to, and the encounter pins it as `targetAnchorID`. The wings fly
  there and the fight spawns there. A wing that flew in spawns from its journey's hull state.
- **The fight starts when every attacker journey has arrived**, not at `startsAtMs`, which stays
  the estimate the monitor counts down to. At that moment:
  - A reinforcement still on its way turns for home and leaves the fight.
  - A reinforcement that worked its way out of the target system is let go.
  - Hulls lost on the way leave the fight's actor lists, so an unwatched resolution can't pick
    them again.
- **Called off on the way:**
  - `attacker-lost`: the journey lost every hull.
  - `attacker-diverted`: the journey was taken, or turned for home.
  - `attacker-late`: the wings missed a deadline of the travel estimate again, and at least
    2 min, after `startsAtMs` *(implementation choice)*. Without it, a tackled wing would hold
    the fight open indefinitely.
  - A wing that loses only some hulls fights with the rest.
  - A wing the mover refuses at scheduling time (no route home, a reservation, a combat pin) is
    left out. A fight with no attacker the mover will take isn't scheduled and uses no encounter
    number.
- **The roam pauses on the journey.** Taking a journey parks the roam's task group on it. The
  journey home after the fight, or after a call-off, restores the roam where the raider was
  picked. A roam that no longer passes through that system is dropped, the raider stays there, and
  the next reconcile issues a new one. Phase 1's roam-ending hook is gone.
- **Cost:** per scheduled fight, one path per travelling wing (at most eight), the same
  `getShortestPath` pair the travel estimate already caches, plus one reverse path when a wing
  goes home. Staging adds a check of at most four attacker journeys per staging encounter per pass.

**Phase 4: a quieter Atlas** (§3).
- the restyled crossings and gate flow
- the removed buttons and constellation bubbles
- the merged key with its cuts
- the summary strip
- trails replaced by the focused fleet's flown route

*As built:*
- **Crossings and gate flow share one painter.** Width is `0.9 + 0.55·√n`, capped at 16 fleets, so
  the widest line is 3.1 px. The arrow sits at the line's middle and points the majority's way; a
  line whose two directions balance has none. The count, both ends and the split between the two
  directions are on the hover. On a gate line a star under the pointer wins over the line, so
  picking a star still works where lines run into it. Clicking a line does nothing.
- **The key is `#atlaskey`.** The stage's key rows and the claim layers' rows paint through a
  `keyMarkup` hook on the map view, under one fold. Author mode clears the hook, so its key is
  unchanged. It keeps the base-type switches, the HQ and supply-route rows, heat, the pip counts,
  ore, and the two read-failure warnings (star colours, fleets). The fold is still not persisted;
  that's phase 5.
- **"Systems occupied"** was on the strip twice. The renamed one is the traffic snapshot's count,
  which includes docked pilots. The pips' "N out of station · M systems occupied" counts systems
  with an undocked hull, so it keeps its name *(implementation choice)*.
- **The fleet strip** keeps its "engaged" count after the security bands.
- **The flown route** is drawn for the hovered fleet and the inspector's fleet whenever the fleets
  are read, even with the Fleets layer off, at full strength at every tier. The layer can be off
  while Flow keeps the fleets read.
- **Removed with their buttons:** the tier and fit handlers in `handleBarClick`, the detent styles,
  and the legend glyph styles only the cut rows used.

**Phase 5: filters, memory, replay and the inspector** (§4, §5).
- the fleet-type filter, which becomes the fleet key
- remembered badge, filter and key-fold settings
- the replay scrubber and clickable ticks
- the breadcrumb and header icons

It comes after phase 2, so the empire gangs are filed under patrol before the filter lists
kinds. It also comes after phase 4, which leaves the key the filter replaces.

*As built:*
- **The filter sits under the Fleets layer's Routes and Flow switches**, shown while either Fleets or
  Flow is on. Each row wears its kind's badge glyph under the current Marker, so it is the fleet key,
  and counts every fleet of that kind in the walk, shown or not. Salvage is family `salvage`, drawn as
  a horseshoe magnet; its EVE UI icon falls back to `other`, because no salvage window icon is in the
  pinned cache list *(implementation choice)*.
- **The filter works at `flightRows()`**, which every fleet-derived pass reads. The walk keeps every
  row, so a switch is a repaint, not a request. A lookup by flight ID still finds a hidden fleet, so
  the inspector's fleet keeps its flown route, and the pips still leave out a hidden fleet's hulls.
- **One `localStorage` key, `luMonitor.atlas.settings`**, holds the marker, the corner, the hidden
  kinds and the key's fold. `icons` and `tier` left the preset state, so a built-in, a saved view or
  an old saved view that still carries them can't change them. Changing one leaves the preset lit.
- **Replay** has play/pause, a **Live** button while replaying, and a scrubber. Pressing or dragging
  anywhere on the track seeks and pauses; the drag follows the pointer on the document, because each
  frame repaints the track. Play resumes from a paused head. A tick's subject is the first non-system
  ref, which is the feed line's `{0}`.
- **The crumbs** show up to the last ten entries. The fold is measured: `.ctrail`'s `scrollWidth`
  against its `clientWidth`, folding the oldest into a `<details>` menu until it fits. The result is
  kept while the trail and the width are unchanged, so a poll doesn't re-measure or close an open
  menu. The header icon and a fleet's crumb use the same icon, remembered from the fleet's last read.

## 1. Fights that can happen

### What went wrong in Faurent

The monitor showed a Gallente Mining Company miner (`living_flight_0883`) as engaged in
Faurent. The player warped there and found nothing. The world record for encounter
`LUC-00000001` explains why:

- The old scheduling path (`scheduleEncounter`, `livingConflictRuntime.js:257`) picks the
  defender first; its current system becomes the target. It then picks the attacker from
  every pirate flight, with no filter on location or hull stock.
- The attacker, `living_flight_1451`, was docked in Maturat, 13 jumps away, and none of its
  pilots had a hull issued.
- A player was present, so the fight tried to spawn:
  - `materializeConflictEncounter` (`livingUniverseRuntime.js:4102`) spawned the defenders,
    then failed on the attackers, because `deploymentSupply.canDepart` requires issued stock.
  - It then removed the defenders again.
  - It retried every tick for the 600 s window, then resolved with no losses.
- From the moment the fight was scheduled, `processTerritorialFlight` skipped the miner's
  normal belt spawn, because it holds an `encounterID` (`livingUniverseRuntime.js:8459`).
- The monitor showed the miner as "engaged" from scheduling onwards: `fleetStateOf` treats
  any `encounterID` as engaged (`territoryMap.js:1708`). That included the ~10 min
  scheduling stretch in which nothing can exist in space.

The same attacker is already scheduled into `LUC-00000003`, 25 jumps from its target.

The attacker was also the wrong kind of flight. It was one of the 52 empire "raider"
gangs (§1b). By the game's own rule (`isFactionAlignedRaider`,
`livingUniverseRuntime.js:1537-1545`), those gangs are not hostile.
- The old path picks attackers by `family === "pirate"` alone
  (`livingConflictRuntime.js:286`).
- It also excludes every lowsec-policy flight (`livingUniverseRuntime.js:5535`), and all
  real pirate-faction raiders are lowsec-policy flights.
- So its only possible attackers were empire Patrol Corps gangs.

All four recorded fights had one as attacker, and two of those attacked their own faction.

### Behaviour

**Who can fight.** The rule is for the old scheduling path only; operation-driven
roaming contacts are unchanged.

An attacker must be a **pirate-faction raider**, one that passes `isFactionAlignedRaider`.
Empire flights can never attack. Scouts stay excluded. Stop excluding lowsec-policy
flights from this path (`livingUniverseRuntime.js:5535`); the rules below replace that
exclusion.

A raider is **available** in either case:
- It's idle: no journey, hunt, expedition, escort job or encounter.
- It's roaming but not yet in contact.

A picked raider's roam **pauses**. After the fight it resumes if it still can; otherwise
the roam ends and the raider goes home.

Every wing on both sides must meet all of these:
- Its hulls are issued. Reuse the check that `isFlightAssignmentSupplied`
  (`livingUniverseRuntime.js:3439`) already makes through `deploymentSupply.canDepart`.
- It is within **10 gate jumps** of the target, counted from `currentSystemID`, whether it's
  docked or in space.

The target must lie inside the attacking raider's **permitted hunting ground** (its lowsec
corridor). That answers the reason the raiders were excluded in the first place: the old
path "could otherwise assign an attack outside their route"
(`docs/LOWSEC-RESOURCE-POLICY.md:192`).

**Choosing the pair.**
- A defender is eligible only if it is within 10 jumps of an available raider and inside
  that raider's hunting ground, so every attempt can produce a fight.
- Expect fights to cluster in lowsec near pirate bases. Highsec civilians are no longer
  interdicted by this path.
- Attempts run every 15–25 min, and a failed attempt waits a full interval. That's why the
  defender, not the attacker, is filtered.

**Travel.**
- Each wing flies to the target along a real gate route during the scheduling stretch.
- It moves like any other routed flight: it's on the Atlas with a route to the target, and
  it appears in space in any observed system it passes through.
- The stretch is already sized to the travel estimate. `scheduleEncounter` sets staging from
  `estimateConflictTravelMs` (`livingUniverseRuntime.js:3609`), which is 584 s for Faurent's
  13 jumps.
- The fight starts when the attackers arrive.
- Today `beginEncounter` (`livingConflictRuntime.js:526-537`) moves every wing into the target
  system instantly. Remove that move for wings that travel.

**The defender while threatened.**
- It keeps its normal work and spawns normally, so it's at its belt if you warp to it. The
  skip in `processTerritorialFlight` applies only once the fight is live.
- The fight happens only if the defender is still in the target system when the attackers
  arrive.

**Calling a fight off.** A fight is called off in these cases:
- A watched fight still can't spawn after a **30 s grace period**. This replaces the
  retry-for-the-whole-window behaviour at `livingConflictRuntime.js:795-799`.
- An attacker wing is lost or diverted on the way.
- The defender has left the target system.

A called-off fight releases every participant to its normal work and writes one line to the
event log, e.g. "Engagement called off in Faurent: attacker couldn't launch". There is no
lingering badge state.

### Implementation constraints

- **The distance search.** Use `territoryReach.reach` over
  `livingEmpireTerritory.forWorld(worldData).graph`, depth-limited to 10. Scope its results
  to one `scheduleEncounter` call.
  - Pre-filtering defenders means one multi-source search from the eligible pirates'
    systems.
  - The wing check for a chosen target means one search from that target.
  - Don't call `marketTopology.getJumpCount` for each candidate, and don't add entries to
    its `jumpCache`/`pathCache`. They have no bound, and a miss searches the whole graph.
  - The two graphs differ. The reach graph drops gates that exist in only one direction;
    `marketTopology`, which the travel estimate uses, adds the missing direction. Check
    whether any one-way gates exist. If they do, a wing inside the cap could have a travel
    estimate, or a real route, that the cap didn't account for.
- **Tests.**
  - Add a work-count regression at `scheduleEncounter` against a large unrelated fixture:
    count graph expansions, and assert that the chosen pair is unchanged.
  - Add tests for:
    - the eligibility rule: pirate faction only, idle or roaming, hunting ground, 10 jumps
    - a paused roam resuming, or ending, after the fight
    - the call-off paths
    - the defender spawning while threatened
- **Travel mechanism.** Reuse the existing routed-flight movement; don't write a second mover.
  Settled in phase 3: the mission journey (see *As built* under phase 3).
- Read [the development guidance](LU-DEVELOPMENT.md) and
  [the lookup review checklist](LU-DEVELOPMENT.md#repeated-lookups) before starting.
  This changes a per-pass scheduling loop.

## 1b. Empire raider gangs become police patrol gangs

Every empire faction fields a `highsec_pirate` quota of 4-ship gangs owned by its Patrol
Corps: 13 per empire, 52 in total at the 5,000 tier. This deliberately reverses the "empire
pilots using pirate movement" design of
[ISSUE-188-189](ISSUE-188-189-FACTION-POPULATION.md). That design says the family grants
no hostility, but the rest of the game doesn't hold to it. Today these gangs:
- count as pirates in space, because `isPirateNpc` goes by role, not faction
  (`npcHostilityClasses.js:58`). Miners treat them as belt rats, and target admission lets
  them take miners as prey.
- are the only attackers the old scheduling path can pick (§1).
- join pirate hunts (`livingPirateHunts.js:268`) and take up the two-pirates-per-system
  slots (`livingRoamingKernel.js:799-801`).
- fly a Guristas Kestrel (`jita_pirate_standard_kestrel_v4`) at security -2, titled
  "<Faction> Roaming Pilot". The hull ladder looks up `highsec_pirate` by pirate faction, so
  empire pilots never climb.

**Behaviour.**
- Empires stop emitting `highsec_pirate`. The same pilots are emitted under the **existing
  `police` role**, in a new **4-ship police formation**, on the `empire_patrol_*` routes they
  already fly. Their territory family (`police`) and employer specialty (`patrol`) already
  match.
- The police role brings police behaviour (responder posture, `npc_concord_police`),
  police titles, a normal security status and the race's hull ladder. The entry hulls
  are Kestrel, Rifter, Punisher and Incursus.
- Pirate factions keep `highsec_pirate` unchanged. The key is shared, so don't rename it.
- The monitor then shows these gangs as patrol with no special-casing.

**What changes with it.**
- **Population validation:** instead of every faction fielding every combat role
  (`livingFactionPlacementPolicy.js:586, 621-623`), each faction fields every role its kind
  fields. Empires field no `highsec_pirate`; pirate factions field it as today.
- **Fixed combat tables** (`livingFactionPlacementPolicy.js:148-174`): move the empire
  raider columns into police.
- **Formation sizes and role packs:**
  - police gets 4 as well as 3
  - add `rolePack_police_4`
  - `livingCombatFormations.test.js:68-73` currently asserts it doesn't exist
- **Census** (`livingPopulationCensus.js:21-35`).
- **Pinned tests and scripts:**
  - `livingCombatFormations.test.js`
  - `livingUniverseGenesis.test.js:273-318`: it requires empire pilots using pirate
    movement; rewrite it to assert the reverse
  - `livingUniverseCoverage.test.js`
  - `verifyLivingUniversePopulation.js:128-133`
  - `livingCorporateTerritoriesWorld.test.js:209-233`
- **Docs:** `ISSUE-188-189-FACTION-POPULATION.md:67-77` and
  `changelog/pilot-tiering-and-fallback-fits.md`.
- **Worlds:** no migration. Pilot titles and security status are kept once written, so the
  change needs a fresh world.

## 2. Monitor: fight states, fleet links and names

**Fleet states.**
- **Threatened:** scheduled, attackers on their way.
  - Amber dashed ring on the badge.
  - A countdown to their arrival in the tooltip and the inspector.
- **Engaged:** the fight is live. The red ring as today.
- **Called off:** the log line from §1 only.

Region tile badges turn red only for live fights. Update `fleetStateOf`
(`territoryMap.js:1708`) and the watchlist's copy of that rule (`watch.js:159`).

**Links to any fleet.**
- Today every event link and every "In contact with" link goes through `api/fleets?all=1`.
  `collectFleets` drops docked flights with no journey (`luMonitor/server.js:2718`), so a link
  to one can never resolve.
- Add a server lookup by flight ID that answers for any flight in any state. The inspector
  shows the fleet with its state instead of "No fleet … in the current read"
  (`inspector.js:268-270`):
  - Docked: "Docked in Maturat"
  - Lost: "Lost at …"
  - Unknown: "Gone"
- A docked fleet's "Show on Atlas" rings its system *(implementation choice)*.

**Names in the event log.**
- Today the server sends `name: null` for every fleet reference, in engagement, ended, loss
  and hunt events (`luMonitor/server.js:5454, 5488, 5523, 5563`).
- Name each one from its home corporation and fleet kind, e.g. "Gallente Mining Company
  miners" *(implementation choice)*. Keep the flight ID for the link.

**The "Expedition to …" label.** `fleetLabelOf` (`territoryMap.js:1742-1745`) calls any mining
fleet that isn't `working` an expedition, including an engaged miner in its home system.
Label a miner an expedition only when it has a real expedition.

## 3. Atlas: less on the map

**Movement lines.**
- The thick numbered edges at cluster zoom are region crossings (`paintCrossings`,
  `territoryMap.js:3192`). Restyle them:
  - Thin lines, width scaled by volume.
  - No numbers; the count appears on hover.
  - One arrow for the dominant direction.
- Give the zoomed-in gate flow (`paintFlow`, 2844) the same treatment.
- Zoomed-in routes stay as they are.

**Remove:**
- The Cluster, Region and System buttons, and "Whole cluster" (`atlas.js:602-606, 619`).
  - The mouse wheel is the only way back out, with its step unchanged. Nothing replaces
    the buttons.
- The constellation bubbles (`map.js:1286-1309`). Claim blobs and layer halos stay.
- The Trails toggle (`atlas.js:124`). Instead, always draw the flown part of the route for
  the hovered fleet and the fleet open in the inspector, at every zoom.

**One key.**
- Merge `#atlaslegend` (`renderTerritoryLegend`, `territoryMap.js:3617`) and `#atlaskey`
  (`map.js:1759`) into one panel.
- Cut these rows:
  - the factions list
  - the claim rows
  - the dashed rows (hunting ground; station outside this empire)
  - the fleet legend
  - the footer text ("These are exact current positions…", "Nothing here is visible to any
    NPC.")
- The fleet-type filter in §4 takes the fleet legend's place.
- The key is open on first run; whether it's folded is remembered across restarts.

**The summary strip.**
- Remove "N faction borders · M corporations" (`territoryMap.js:3723-3726`).
- Remove "5,485 systems · the whole cluster" (`atlas.js:318-320`).
- Rename "N systems occupied" to "N systems with pilots". The count doesn't change: systems
  with any NPC flight with pilots, docked included.
- Replace "N fleets under way · K in lowsec" (`flightTotals`, `territoryMap.js:1913`) with
  "N fleets · H high · L low · X null", banded by each fleet's current system security. Use
  the thresholds in `core.js:156-161`.

## 4. Atlas: filters, memory and replay

**Fleet-type layer.**
- Add glyph checkboxes under the Fleets layer, one per kind:
  - mining, freight, patrol, escort, defence, pirate raid, gate camp
  - **salvage** (new; today it falls into other)
  - other
- They filter everything fleet-derived on the Atlas: badges, routes, crossings, gate flow,
  region tile counts and tooltips, and the strip totals.
- The Activity feed stays unfiltered.

**Remembered across restarts.** These go in `localStorage`, next to the existing
`luMonitor.*` keys:
- the fleet badge Marker and Corner settings
- the fleet-type filter
- the key's fold state

Presets never touch them: remove `tier` from the built-in presets' `OFF` set
(`atlas.js:138-139`), and don't store these settings in saved presets.

**Replay** (`timebar.js`).
- Replace the Replay/Stop button with play/pause and a draggable scrubber over the activity
  window. Dragging pauses.
- Each event tick shows a hover card: kind, time, system and the named participants.
- Clicking a tick opens its subject in the inspector and flies the map there.
- Replay still animates only the heat layer. Fleet positions aren't recorded.

## 5. Inspector

**Breadcrumb** (`crumbsMarkup`, `inspector.js:893`).
- One row, 13px text (today 11.5px).
- An icon per entity type.
- Each crumb as wide as its name allows: drop the 110px cap at `panel.css:1940`.
- When the row overflows, older entries collapse into a "…" menu.

**Header glyph.** Today the circle beside the title (`panel.css:1945`, `inspector.js:935`)
holds the entity type's initial: S, F, P, C, B, H, W or E. Replace the letter with an icon:
- Fleets use the fleet-kind icon under the current Marker setting: drawn glyph, ship art or
  EVE UI icon.
- Systems, pilots, corporations, bases, hunts, crews and factions use a new drawn icon set.

The breadcrumb uses the same icons.

## Out of scope

- Recording fleet positions so replay can move fleets. That needs a whole-world cost review.

## Verification

- Panel tests: `npm --prefix server run test:panel`. Server suite: `npm --prefix server test`.
- Population: `node server/scripts/verifyLivingUniversePopulation.js` on a fresh world. Check
  that:
  - no empire flight has family `pirate`
  - each empire has 4-ship police gangs on `empire_patrol_*` routes
  - the pirate factions' raider counts are unchanged
- Add painter tests (`panelTerritoryMapPaint.test.js`):
  - the restyled crossings and flow draw no labels
  - the flown route draws for the hovered and open fleet
  - no constellation bubbles
- Add Atlas tests (`panelAtlas.test.js`):
  - the filter's effect on totals
  - persistence and preset independence
  - the removed controls
- In the client, schedule a fight near your pilot and check:
  - the defender stays visible while Threatened
  - the attacker is visible on its way
  - the fight materialises on arrival
  - a forced spawn failure is called off after 30 s
