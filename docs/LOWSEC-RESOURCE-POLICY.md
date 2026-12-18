# Lowsec corridors and the resource policy

Phases 1 to 5 and automated phase 6 checks of [the lowsec warzone plan](archive/LOWSEC-WARZONE-PLAN.md), implemented 2026-09-12/13 for
[issue #185](https://github.com/Clogs/living-universe-dac/issues/185). Phases 3 and 4 branch from
`consolidation/lane-perf-and-tests` on `feat/lowsec-expeditions`.
Ordinary highsec ore remains limited to the four basic families. Omber, Kernite,
Jaspet, Hemorphite and Hedbergite live in lowsec; advanced ordinary families
concentrate in enriched corridors. [Finite moon deposits](MOON-ORE-BELTS.md) now
join ordinary belts independently: R4/R8 in highsec, R64 in lowsec, R16/R32 in
nullsec. NPC mission planning reads this policy and surveys current finite rocks.

Supplied empire miners can now borrow escorts for lowsec expeditions. Newly planned pirate
populations deploy to the same corridors; saved assignments can migrate at their existing supply berth.

## Phase 1: the corridor authority

[The authored policy](../server/src/space/npc/ambientTraffic/lowsecCorridorPolicy.json) names,
for each pirate faction, its nullsec home regions, the lowsec regions where its activity should
concentrate, the empires whose highsec counts as an expedition entry, and jump budgets.
[The authority](../server/src/space/npc/ambientTraffic/livingLowsecCorridors.js) derives the rest
from reciprocal stargates, once per world, then caches it. Nothing here runs on the 100 ms tick.

A lowsec system is admitted when all of these hold:

- Its raw security is above 0 and below 0.45, it is in one of the corridor's lowsec regions, and it
  is not wormhole, Pochven, Zarzakh, developer or Triglavian space.
- A pirate home system (nullsec in a home region) reaches it within the corridor's travel budget,
  where a nullsec or lowsec jump costs one and a highsec jump costs `highsecJumpCost`, three by
  default. The cheapest route therefore stays below highsec wherever one exists inside the budget,
  and crosses empire space only where that is the way through.
- One of the corridor's empires reaches it from its own audited highsec through lowsec only,
  within the corridor's lowsec budget. Foreign highsec, including Ammatar and Khanid space, is
  never an entry.
- It survives its region's quota. Each of the corridor's lowsec regions admits at most
  `maxSystemsPerRegion` systems — eight — taken cheapest first, and once a system is taken
  everything within `minimumSystemSpacing` jumps of it stands aside while any unspaced candidate
  remains. A region too small to honour the spacing still fills its quota rather than going unworked.

The quota is what makes the spread even. Without it a faction fills its whole work area out of
whichever region its home borders, because those systems are always the cheapest to reach, and
the other three regions never see a gang.

**Where a pirate works and where the rich ore is are two different questions.** They used to have
one answer — the advanced families and the moon fields followed the hunting ground exactly — and
that was survivable while the hunting ground was 53 systems. The first `enrichedSystemsPerRegion`
of each region's picks carry the band, four of the eight; the rest are ordinary lowsec that
pirates still roam. Ask `enriches()` for the ore and `admits()` for the hunting ground. Keeping
them the same question would have tripled lowsec's advanced-ore and moon-ore supply as a side
effect of moving the pirates, which nobody would have decided to do.

Every admitted system records its deployment path from a home system, its nearest empire entry per
faction, its gate count, its budget cost and how many of its hops were highsec. Every system in the
named regions that is not admitted records why, `region-quota` included. Camp locations are emitted
per gate on the lowsec side only, tagged with what lies beyond the gate: highsec, nullsec,
unadmitted lowsec, or another admitted system. Camps and work systems are always lowsec; the
pricing applies to the road, not the destination.

Staging stations are the pirate faction's owned stations in the home regions (or explicitly hosted
ones), ranked by travel cost to the nearest admitted system, with a travel budget. The stronghold a
corporation picks out of them is chosen for **how many of the corridor's regions it can post a gang
to**, before how near it is. Nearest-first put every Sansha corporation on the same two systems
beside Tash-Murkon, and the other half of the theatre had no berth that could reach it.

One security rule serves every consumer, and it lives in `server/src/space/securityBands.js`: at
or above 0.45 is highsec, above 0 is lowsec, at or below 0 is nullsec, and an unresolvable system
is `null` rather than nullsec. The 13 systems with raw security between 0 and 0.05 count as lowsec
here. The living economy's industrial workforce, the conflict casualty tables and the protection
withdrawal rule used to classify at 0.5 instead, which made the 119 systems between 0.45 and 0.49
highsec to the corridor map and lowsec to the casualty odds; they route through the shared module
now.

### The audit on the build 3396210 map

```sh
node tools/lowsec-corridor-audit.js            # one line per corridor
node tools/lowsec-corridor-audit.js --systems  # every admitted system and staging station
node tools/lowsec-corridor-audit.js --json out.json
```

The tool reads the JSON tables under `_local/gameStore/data` only. With policy revision 2 each
pirate works a theatre of regions, eight systems in each:

| Corridor | Regions worked | Worked | Rich | Across highsec | Staging |
| --- | --- | --- | --- | --- | --- |
| `guristas-caldari` | Black Rise, Lonetrek, The Citadel, The Forge | 32 | 16 | 9 | 9 stations, H-PA29 nearest |
| `angels-minmatar` | Derelik, Molden Heath, Heimatar, Metropolis | 32 | 16 | 10 | 56 stations, Doril nearest |
| `blood-khanid` | Khanid, Kor-Azor, Aridia | 24 | 12 | 6 | 13 stations, A-ELE2 nearest |
| `sanshas-amarr` | Devoid, The Bleak Lands, Domain, Tash-Murkon | 32 | 16 | 18 | 70 stations, DSS-EZ chosen |
| `serpentis-gallente` | Solitude, Placid, Genesis, Verge Vendor | 32 | 16 | 6 | 4 stations, Serpentis Prime |

152 worked systems in all against 53 under revision 1 — and where revision 1 put all 53 in five
regions around the pirate homes, these cover nineteen, including Tama, Amamake, Huola, Kourmonen,
Rafeme, Sendaya, Vlillirier and Hevrice. 76 carry the advanced ordinary families,
so that enriched footprint grows from 53 to 76 rather than to 152. Moon belt
geology is independent of this footprint. Derelik's admitted systems
reach Amarr highsec in up to nine lowsec jumps because Ammatar highsec is not empire territory.
Only 49 of the 152 need a highsec crossing at all; the Sansha theatre needs the most, because
Stain has no low or null road into the Bleak Lands. These are candidate placements; no station has
been checked for supplies or docking permission.

Derivation cost, measured in the world lane: 1.09 s for the whole map against 1.06 s for
revision 1 — the wider search and the spacing passes are inside the noise. It is paid the first
time anything asks and never again for that world object.

## Phase 2: one resource policy for belts, anomalies and missions

[The policy module](../server/src/services/mining/lowsecResourcePolicy.js) is pure data plus
arithmetic. It owns the ore family table (base, II, III and IV-Grade type IDs, verified against
the local item types; the old belt table mapped Dark Ochre to Bistot's ID and gave Bistot nothing),
the band rules, the anomaly catalogs and the moon field templates.

| Band | Belt families kept | Enrichment adds | Ordinary anomalies |
| --- | --- | --- | --- |
| Highsec (0.45 and above) | Veldspar, Scordite, Pyroxeres, Plagioclase | basic only, when the pool is thin | four Veldspar deposits and the Asteroid Belt Remnants |
| Lowsec, not enriched | basic plus Omber, Kernite, Jaspet, Hemorphite, Hedbergite | Omber and Kernite, when thin | eight Omber, Kernite and Jaspet deposits and the Asteroid Belt Remnants |
| Lowsec corridor, enriched | the above plus Gneiss, Dark Ochre, Spodumain, Crokite | always: the progression and advanced families | 17 Gneiss, Dark Ochre, Crokite, Hedbergite, Hemorphite and Jaspet deposits and the Asteroid Belt Remnants |
| Nullsec | unchanged | unchanged | the same seven Arkonor and Bistot deposits |

Systems above 0.9 security still host no ore anomalies, as before.

### Ore distribution numbers (28 Nov 2026)

Owner numbers, measured with a scene-less generator probe (every 3rd system by ID; see
`tests/oreDistribution.test.js` for the pinned counts):

- **Deep ores in ordinary lowsec belts.** About 1 belt in 4 (496 of 2,106 sampled) carries one of
  Bistot, Arkonor or Mercoxit (before: none; corridor belts stay richest at 37%). One deterministic
  roll per belt ID (`lowsecDeepFamilyForBelt`), no random draw, so belt geometry and the other ore are
  unchanged. It follows `livingEconomyEmpireDeepOresEnabled`; off = the old belts.
- **Moon ore in belts x3.** `moonBeltPolicy.PRESENCE` 0.1 -> 0.3. Same roll per belt: a belt that had
  moon ore keeps it.
- **Asteroid Belt Remnants a tenth as often** in highsec (pick weight 0.08 against four weight-1
  deposits: 18.75% -> 1.9% of slot picks). Low-sec and corridor systems did not have them in their catalogs; they now offer them at about the
  same rate (pick weight 0.155 against 8 weight-1 deposits, 0.33 against 17: roughly 1.5-1.9% of slot
  picks; coord decision 28 Nov, owner may veto).
  The site now holds 36 rocks of the rarest ores (Mercoxit, Arkonor, Bistot, R32 and R64 moon ores).
- **Remnants are spawns, not Veldspar sources, in every band (W52/R39).** Every Remnant entry keeps its
  site, weight and content but adds nothing to the effective resource index (`describeSystemResources`):
  the site MIX holds no Veldspar in any tier, so advertising the Veldspar family made anomaly 5641 a false
  ordinary-ore source in every band; in low-sec and corridor a Veldspar order could be planned as an
  expedition that its booked duty wing could not claim. Highsec keeps advertising Veldspar through its own
  Veldspar deposits and belts, not through the Remnant. Discovery reads the site's patched
  `resourceComposition`.
- **One-time redraw.** Belts keep their ore once generated (#608), so the install that ships this
  drops all saved belt generations once (the b30.3 marker row `/beltGenerationsKept` goes to
  version 2 = redrawn; no new key, so a converted store needs no new schema root) and keeps them from the next boot on. Back up the world first.

### Empire deep ores

`livingEconomyEmpireDeepOresEnabled` is on by default (since b35). On, corridor
belts may also hold Arkonor and Bistot (base, II and III-Grade), beside the Mercoxit corridor belts hold either way: they join the corridor
row's belt families and its always-on enrichment, and the four empires may mine them
(Crokite stays barred for empires). Off, every band answers exactly as the table above.
Highsec, nullsec and the anomaly tables are unchanged either way (ordinary lowsec gets the 1-in-4 deep roll above, on the same switch; Remnants changed too).

What players notice with it on: Arkonor and Bistot rocks in corridor lowsec belts that have
not been generated yet. **An existing world picks it up only where a belt has no saved
generation**: a belt keeps the rocks it was first generated with, so corridor belts already
visited keep their old ore, while belts generated after the restart (and in a fresh world, all
corridor belts) draw from the larger pool, which also reshuffles their other ore. NPC
planning follows the same rule: the belt survey, the ore-presence check and the system ore
list (`_secondary/asteroidYieldSurvey.js`, used by expeditions and mission intelligence) read
a belt's saved generation when it has one and replay the pool only for belts that have none,
so they never expect Arkonor at a visited belt whose rocks never had it. That also holds for
any later policy change. The switch reaches only belts generated after it is turned on; the
first start on b30.3 is the exception (every belt is generated again once, see below), so an
existing world gets deep ores everywhere only if the switch is on before that first start.

**Saved belts survive the startup refill (#608, 22 Nov 2026).** `asteroidBeltStartupReset` (on in LU,
owner decision D2) refills every ordinary belt at boot by clearing its rock depletion rows. Until
then it also removed the saved generations (`/systems/<id>/belts` in the mining runtime table), so
every boot drew every belt again from the current catalog, and turning this switch on changed the
ore in belts already seen. It now keeps them (`miningRuntimeState.resetPersistedBeltAsteroidState`).
The first boot on this build drops every saved generation one last time and saves a marker
(`/beltGenerationsKept` in the mining runtime table), so in an upgraded world every belt is first
generated under that boot's catalog and settings; from the next boot on generations are kept. The
`[BeltReset]` boot line says how many were kept (and, once, how many were dropped). A saved
generation this build rejects (bad shape, an ore type that no longer exists) is dropped with a
`[AsteroidService] saved belt generation ... rejected` warning and the belt is generated again,
instead of failing the belt's load. A generation that a crash loses before its save completes is
generated again under the next boot's settings. Generations accumulate, at most one per belt a
live scene has loaded, kept in its system's row: about 2.2 KB per belt, 28-55 KB for a fully
generated corridor system of 13-25 belts (world lane `beltResetSurveyWorld`, 22 Nov); a belt load
reads its row once, as before. There is no command to re-roll a belt.

**Belts.** `asteroidService` filters the static ore assignment through the band before the
existing enrichment step, and enrichment draws only from the band's list. Players see it in the
belt; NPC off-grid baselines are built by the same function, so they cannot diverge. If the policy
cannot classify a system, the legacy security-class enrichment applies and a warning is logged
once.

**Ordinary anomalies.** The strict security ore authority gained a `lowsec_corridor` tier, chosen
when the corridor authority *enriches* the system, and its catalogs now come from the policy. A
persisted Omber deposit in a highsec system is replaced with a basic deposit on the next plan,
under the existing `replaced_wrong_security_template` reason; nothing is deleted on restart.

**Moon deposits and retired fields.** [Moon ore belts](MOON-ORE-BELTS.md) owns
sparse finite deposits, all 60 raw grades, tier odds, combined volume caps and
24-real-hour renewal after whole-deposit depletion. These are belt asteroids,
shared by observed and virtual mining, rather than new anomaly beacons.

[The legacy content pack](../content-packs/living-universe-lowsec-moon-ore-1.0.0.json)
retains five loadable templates for active instances, with its spawn profile
disabled. The universe compiler also refuses new `moon_ore` plans from older
enabled packs. Current fields drain or expire normally; startup reconciliation
preserves their active slots. Native refinery extractions remain independent.
Regenerate the legacy pack with `node tools/build-lowsec-moon-ore-pack.js`.

The design follows Delta0070's moon-ore anomaly patch as repackaged in MoonOreAnomalies
v0.12.8-v1, credited in the pack manifest. No code was copied from either supplied mod, and
neither archive carries a license, so nothing from them ships. The templates are Living
Universe identities; the retired client dungeons 5524 to 5529 the mod reused are left alone.

**Missions.** `miningResourceIntelligence` keeps its static index and count checks unchanged and
adds an effective view: per system, the belt families after filtering and enrichment, the ore
the band's ordinary anomalies carry, and possible moon grades in systems with
occupied belt slots, with the belt source and security band of each.
`effectiveSystemsForAsteroidType` and `candidateLocations` answer from it, and the mining mission
service now plans against that view. Before this the service handed the authority a module
object with no lookup method, so every mission failed with `RESOURCE_INTELLIGENCE_UNAVAILABLE`.

## Phases 3 and 4: expeditions and pirate deployments

**Demand.** The economy recognizes 123 supported raw ore types and every native refining output,
including moon materials. An unregistered output stops refining with an error instead of vanishing.
The checked-in catalog is generated from the target data by `node tools/build-lowsec-mining-goods.js`.
Moon material anchors come from the pinned reference described in
[station trading](NPC-STATION-TRADING.md#surplus-sales). The twenty moon ore
anchors are the value of all their native refined outputs at 50% yield,
including mineral coproducts. Idle rock ordering reads those values per cubic
metre for moon rocks already admitted by the mining route. Named mining requests
still take priority.
Mercoxit now supplies Morphite to all nine factions from admitted corridor belts
and their enrichment pools (owner decision 10, 3 October 2026). Empire material
selection still excludes Arkonor, Bistot and Crokite; the switch
`livingEconomyEmpireDeepOresEnabled` (on by default since b35) admits Arkonor and Bistot, eligibility only
([mineral reserves](MINERAL-RESERVES.md)).
Who can mine that Mercoxit: with `livingEconomyDeepCoreMercoxitEnabled` (on by default) only LU
faction hulls carrying a deep-core module, which every barge and exhumer ore fit has and the Venture
lacks ([mining](living-universe/guide/21-mining.md#how-it-plays)). Eligibility and belt contents are
unchanged by it.

The following raw-shelf policy is historical: [mineral reserves](MINERAL-RESERVES.md)
now target refined outputs and pool grades by yield. Requests belong to
corporations with registered mining flights; all deliveries are refined.
Previously each empire mining employer filled the yield-derived rare ore reserves described in
[the economy target policy](LIVING-ECONOMY-PERSISTENCE.md). The demand covers the eighteen
spawnable grades of Jaspet, Hemorphite, Hedbergite, Gneiss, Dark Ochre and Spodumain, plus the
existing 500-unit reserve for each of twenty moon ores. It reads the shared faction pool at
authorized mining bases, plus cargo already returned but awaiting credit. Bounded equipment
requirements add to these reserves; their shortfalls take priority over shelf filling. These ores
are excluded from public procurement and genesis stock, so market abundance cannot erase this
mining share. The usual sustained-shortage delay applies. Basic ore targets are unchanged.
Reserve and equipment shortages raise the same expedition requests, and a pulse raises at most
four, equipment first.

Idle expeditions also select missing legal rare ore reserves before ordinary ore, after
demand-led work has had its five-minute quiet period. They share one stock view per dispatch,
refresh it on the next dispatch, and stop selecting a rare grade once its reserve is filled.
The bounds remain: one idle expedition per empire faction, six total expeditions per
faction, one idle evaluation per minute, five jumps, eight origin systems and six candidate sites.
Moon material targets use measured input use plus the actual fleet recovery bill,
with grades pooled by their complete refining vectors. No independent 500-unit
moon-grade shelves remain. All moon ore is refined; a T2 reaction chain remains
separate work.

An empty docked miner can hand off its settled ordinary mining manifest to an idle
expedition. Pending receipts, cargo still aboard and other reservations prevent this
handoff. Empire arrivals use the same configured faction authority as the receiving
economy's stock ledger; an unrelated ledger cannot grant or refuse that berth.

**Travel and custody.** With `miningMissionsEnabled` enabled, a mission borrows a supplied,
empty, docked miner belonging to its employer and the nearest available supplied escort of the
same faction by legal gate distance. The escort's meeting journey has no jump limit. Tier-3 and
tier-4 mining wings may take requests; idle trips retain tier 3 and their local escort selection.
At most six expeditions can run per empire faction, including its one idle trip. Pirate supply
has no trip-count caps (owner decision, 14 October 2026). There are no new pilots or free fits.
The operation reserves a real belt or active moon field and saves its reciprocal-gate path through
own-faction highsec and lowsec, and into nullsec for moon ore, capped at 32 jumps.
Ordinary deep ore retains its corridor restrictions; ordinary industry retains
its highsec rules. Actual stored crystal compatibility gates moon departure.
An unavailable escort or fit delays departure.

The assigned miner stays docked and reserved while its escort travels to its system. On arrival
the miner undocks; both wings meet at the outgoing gate towards the work site, or at the miner's
station for a same-system trip. Only their arrival at that common point starts the trip. Wings
already docked at the same station depart together through the existing path. Losing the escort
on its meeting journey calls the nearest available replacement while the miner stays docked.
If the escort is lost during form-up, the miner redocks through its existing journey while a
replacement is called; no work starts before a new common-point handoff.
If no legal supplied replacement exists, the miner is released and the request can try again.
Withdrawal, disabled missions and the existing three-hour operation timeout also release it.

Nearest-escort routing shares 512 node/edge visits per dispatch timestamp across claims and
replacement searches. Unfinished searches defer the claim without reserving a miner. Derived
breadth-first trees retain at most 64 faction/origin/ore-mode entries per runtime and reset with
the world graph; only the selected escort's path is copied. Flight/stock availability is indexed
once per claim, or once per replacement ore type in a tick, and rechecked on the next dispatch.
There is no route search per escort or permanent cache of availability.

Both flights use the existing mission journey machinery. They cross gates, preserve hull damage,
ammunition and ore when observation changes, and wait at the site for the escort. Mining consumes
the same saved rock quantities as player mining. Moon records are not replenished by reseeding or
ordinary belt reset; expired moon instances cannot be selected again. Empty returns trigger
replanning. Losing the escort after departure, cancellation or the three-hour operation limit requests a recorded
return; combat pins and a crossing already underway retain their existing travel semantics.
Disabling new mining missions also returns active operations through that machinery.
If the existing crew-recovery rules send surviving miners to a fallback station, their assigned
escort follows that saved destination, waits with them and follows their resumed trip or return.
The existing crew requirements and one-hour reinforcement deadline are unchanged. A casualty
on the escort's meeting journey calls a replacement instead of starting the docked miner's
combat fallback.

The miner returns to its own supply berth before handing cargo to the economy. A refused deposit
keeps the hold and retries. Stable deposit receipts prevent duplicate credits after restart, and
mission receipts accumulate partial deliveries across trips. A remote escort covers the return to
the miner's berth and becomes available there through native standby as soon as that trip is
complete. Its issued ships, damage, ammunition and original home are retained for the next
escort handoff. Cancelling a later meeting still returns it to its recorded original berth;
only the selected wing joins its new meeting path with its saved home path for that return.
Pairing, the meeting point, both home berths and the escort journey are saved on the existing
flight rows; a reload preserves the waiting miner and an available escort's standby. An interrupted pairing without an escort
journey releases the miner with a reason and reconciles the surviving escort's return.
Losses leave the existing replacement-supply ledger responsible for replacement hulls and fits.

**Pirates.** Fresh population plans carry `lowsecDeploymentRevision: 1`. The planner retains
owned/explicitly hosted stations and freight support requirements, then ranks usable nullsec
bases by gate distance to the admitted lowsec. Offensive routes run out and back from the real
berth. Nullsec is departure, transit, return and self-defence; camps and offensive intersections
are restricted to the faction's lowsec catchment. Both local pursuit and coordinated hunts apply
that restriction to reported targets, including when prey crosses out of the work area.
Hunts still require witnessed evidence, existing supplied ships and bounded returns.
The legacy random-encounter lane takes its attackers from these raiders only, and only for a
target inside their own catchment within ten jumps; explicit roaming contacts retain their
admission path. [The lane's rules](LU-MONITOR-FEEDBACK-SPEC.md#1-fights-that-can-happen).

A camp may sit at the lowsec gate facing highsec without adding highsec to the travel route.
Roaming metrics record `lowsecWorkMs`, `lowsecTransitMs` and `nullsecTransitMs` separately.
Long commutes consume time and keep ships unavailable; they do not count as lowsec work. The
existing global camp and population caps remain in force. No new stations are created.

**Limits.** Existing populations need an NPC reset to receive the new pirate assignments.
Mission selection uses actual belts and active moon fields; this does not add NPC expeditions to
ordinary advanced-ore anomaly grids. Site availability is checked on mission planning, outside the
100 ms space tick. The live cost and economic balance of sustained expeditions are unmeasured.

## What a running world sees

Changing the policy alone does not remove rocks already persisted. Highsec
belts retain saved Omber and Kernite until the configured belt reset. Ordinary ore anomaly slots
use their existing security-template reconciliation and lifecycle replacement.

### Reset existing NPCs

Use the existing [NPC-world reset workflow](NPC-WORLD-RESET.md) to replace the local development
population. No deployed LU populations need an in-place migration. New populations receive the
lowsec assignments directly. This session did not reset the world.

The independent `asteroidBeltStartupReset` option applies the new ore policy to ordinary belts
on startup. After that reset, disable it when testing that ordinary belt depletion survives restart.

Legacy moon anomaly depletion records the owning dungeon instance. Belt deposit
renewal instead records a finite generation and whole-deposit real-time deadline
under [the moon belt protocol](MOON-ORE-BELTS.md#depletion-and-renewal). Restarting or reseeding that instance
preserves mined quantities. A new lifecycle instance in the same slot gets new deposits rather than
inheriting the previous field's depleted rocks or ore type. Legacy rows without an instance marker
are adopted conservatively with their remaining quantities intact. Inactive slot records remain as
tombstones; they do not advertise an active site and are replaced when a new instance owns the slot.

### Integrated qualification and client checks

`node tools/xeve-port/verify-isolated.js --working-tree --filter verifyLowsecWarzone` runs the new
scenario and saved-state checks against freshly generated reference data and disposable stores.
The scenario raises a real reserve shortfall, issues finite fits, crosses reciprocal gates into the
Sansha corridor, mines finite Gneiss, materializes a pirate and the escorted miners on the same belt,
and verifies that witnessed aggression gives the existing escort a native combat attack order.
A booked miner loss consumes its issued fit. Restart restores the surviving cargo, which produces
one durable delivery and one stock adjustment, with replay unable to credit it twice.

The fixture explicitly dispatches the pirate to the shared belt and triggers aggression and a
casualty. Stock-adjustment submission is acknowledged by a test adapter. It proves these connections,
not naturally occurring encounter frequency, missile damage balance or a live market transaction.
Separate hunting tests cover discovery, tackle, support and physical weapon cycles. Qualification
also found and fixed a belt-selection array/set mismatch and selection stopping at the first belt.
Expedition escorts now use the same witnessed-aggression response as ordinary protected traffic.
Hunts resolve active moon anomaly anchors instead of falling back to a static gate.

The remaining acceptance run is in the build 3396210 client on a disposable server:

1. Start with a fresh or reset NPC population and enable mining missions. After applying the ore
   policy through a belt reset, disable the ordinary startup belt reset for depletion checks.
   Confirm supplied miners and escorts depart from an authorized highsec base.
2. Fly to Saminer, Sagain or Modun. Find a live moon anomaly in the scanner, warp to it, check
   its beacon and asteroid rendering, then mine a rock. Record the instance and remaining amount.
3. Observe a convoy and pirate contact in the same corridor. Check escort acquisition, tackle,
   weapon damage, escape and hull loss. Record elapsed times and the replacement stock consumed.
4. Let survivors return. Check that cargo reaches the home reserve only then. Restart and verify
   the delivery does not repeat and the same moon instance remains depleted. Observe an actual
   later site replacement separately from a restart.
5. Record startup duration, tick stalls, lowsec work versus nullsec commute time and reserve
   turnover over sustained operation before widening coverage or tuning quotas.

These client and sustained-operation checks have not run. The full isolated suite remains reserved
for immediately before an explicitly authorized PR.

The corridor authority builds when first asked, which in a live server is the first belt
population or the first universe site plan after start. Expect one pause of about 1.5 s then.

## Revision 2: the theatres, 2026-09-19

Revision 1 gave each pirate one lowsec region beside its home, and the result was 53 systems in
five pockets with every gang and scout of a faction inside one of them. Revision 2 names the
regions each faction is associated with, prices the road instead of forbidding highsec, gives
every region the same quota, and separates the ore band from the hunting ground.

Three rules had to change together, and each of them was load-bearing:

- **The route.** A jump-count search that refused highsec cannot reach the Bleak Lands from Stain,
  The Citadel from Venal or Genesis from Fountain, because no route below highsec exists inside
  any sane budget. A cost search where a highsec jump is worth three reaches all of them and still
  prefers the low road wherever there is one: only 49 of 152 systems need a crossing at all.
- **The quota.** Cheapest-first admission fills a faction's whole work area out of the region its
  home borders. The quota is what makes four regions four regions rather than one plus a rounding
  error, and the spacing is what stops the eight inside one region being eight neighbours.
- **The stronghold.** Nearest-first station selection put every Sansha corporation beside
  Tash-Murkon, and Devoid and the Bleak Lands then had no berth that could post a gang to them.
  Region coverage now outranks staging distance for a pirate headquarters.

Selection spreads the same way at every layer below: the population balances postings per pirate
faction rather than per corporation, so four Angel corporations do not each pick Derelik, and the
scout kernel counts occupancy per region before per system, so scouts do not converge on the
nearest corner of a 32-system work area.

Measured on the build 3396210 map: all five factions post flights into every region their corridor
names at a population of 1,000, and the corridor derivation costs 1.09 s against 1.06 s for
revision 1.

## Checks run

- `npm --prefix server test`: fast lane green with the new corridor, policy, authority and
  effective-index cases.
- `npm --prefix server run test:world`: the corridor and resource policy world cases pass against
  the build 3396210 tables, including belts for Jita (basic only), Saminer (advanced present,
  Bistot and Arkonor absent) and a Venal home system (every static assignment kept).
- `node tools/lowsec-corridor-audit.js` and the moon pack validation through the content pack
  manager.

Phase 3/4 validation on 2026-09-13:

- Fast lane: 2,742 passed, 210 world cases skipped.
- World lane: 2,951 passed across its two runs, one SDE-root discovery case skipped because this
  worktree has no local SDE directory. All new lowsec world cases ran using the linked game tables.
- Focused isolated verification: `--filter verifyLivingRoaming` passed both selected scripts;
  57 other scripts were unexecuted. This is partial coverage, not a full-suite green result.
  The integration fixture initially failed because staging an opponent on the whole nullsec commute
  no longer guarantees a permitted contact. It now stages a meeting on a real lowsec work edge;
  a focused world test checks that edge through both the kernel and encounter admission.
- Expedition tests cover finite-supply refusal, exclusive claims, each gate, restart, an empty-site
  return followed by replanning, escort loss, cancellation, disabled missions and retrying deposits.
  Return-loss accounting uses surviving holds rather than the earlier site manifest.
  The resource tests check all supported refining outputs and idempotent moon-rock depletion.

Phase 5/6 validation on 2026-09-13, before removing migration:

- Fast lane: 2,751 passed, 213 world cases skipped, no failures.
- World lane: 2,963 passed across its two runs, one optional SDE-root discovery case skipped,
  no failures. All new lowsec cases ran against linked target-build data.
- The integrated convoy crossed three gates from Shesha to Sagain. Its finite deposit lost
  483 units and mining produced 495 units including critical yield bonuses. The surviving
  miner returned 252 units after restart; the lost miner's cargo earned no credit.
- Resource checks retain depleted rocks on restart and distinguish a replacement moon instance.
- Focused isolated verification: `--filter verifyLowsecWarzone` passed the selected verifier
  in a fresh install (`run-h9HqVi`); 59 other verifiers were unexecuted. Exit 2 records partial
  coverage, not a full-suite green result.

After removing migration, the fast lane passed 2,742 cases with 211 world skips. The world lane
passed 2,952 cases across both runs with the same one optional SDE-root discovery skip.
The reduced lowsec verifier also passed locally against disposable state. The earlier fresh-install
result above predates the removal; a fresh installation was not rebuilt for this deletion.

The full isolated suite and in-client flights were not run. The integrated qualification added
after phases 3/4 is described above, including its controlled attack/loss and stock adapter.
Moon rocks still need to be warped to and mined in the target client.
