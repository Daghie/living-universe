# How an NPC fleet fights, 2026-08-24 to 2026-08-27

The FC fleet went from six hulls orbiting one ship to eight fleets a side, each with its own
commander, its own battle line, its own range and its own roles. Every stage of it was found by
staging a duel on a grid and watching it, and most of the entries below are corrections to what the
last watch showed.

- The fleet movement spec is the design authority for battle lines, brawler wings and the
  constants they use; the role AI spec is the design for leadership, logi and tackle. Both live
  with the roadmap, outside the repository.
- [LU-MONITOR.md](../LU-MONITOR.md#stage-a-fleet-battle-on-your-grid) is the button and the behaviour
  contract.
- [SHIP-DOCTRINES.md](../SHIP-DOCTRINES.md) is how a fit is authored and what `fleetRole`,
  `engagementRange` and `fc` do.

The engine seams every stage of this stands on — goto orders, movement anchors, assist targets, orbit
planes, the named order table — are in
[the NPC command surface](npc-command-surface.md). Nothing here is engine code.

## 2026-08-24: a fleet that could not shoot, keep up, or hold a formation

The first FC fleet was one **fleet commander** — the same hull its line flies, refitted to nothing but
tank, no guns, no prop mod — and five identical line ships. The line anchored on its commander at
100 m, the whole fleet orbited **one called enemy ship** at an authored engagement range and switched
together when it died, and the enemy's commander was never called while its line stood. One duel at a
time, no fleet records, no effect on the war, cleared a minute after the last kill.

Flying it found four defects at once.

**One side could not fire.** Void L on a Neutron Blaster Cannon II reaches 10.4 km all in — 5.4 km of
optimal, 5 km of falloff — and the Caldari fleet was told to hold 12 km, so the Gallente battleships
spent the fight locked on, loaded, and a few hundred metres outside their own maximum range. The
engagement range was a hand-written table per alliance per hull class that nothing ever checked
against the fits, and the same gap sat in every class below dreadnought, because a rail line's
declared standoff was always longer than a blaster line's entire reach. The table is gone. The range
is read off a live line hull's own guns — **80% of the shortest fitted weapon's optimal**, with the
loaded charge and the pilot's skills applied — so it cannot disagree with the fit again.

**Battleships could not form up.** Every FC-fleet hull flies a microwarpdrive instead of an
afterburner, at every class the panel can stage: +510% against +135%, so a Rokh forms up at 540 m/s
rather than 210. Six of the ten line fits had to pay for it — a damage mod on the Moa, Thorax and
Ferox, a compact drive instead of the tech two on the Thorax and Ferox — and the Brutix took it free.
Raid and defence wings keep their afterburners: they fight at their own fortizar, and their declared
strength is what the war brain's paper fights are balanced on. Dreadnoughts keep no prop mod.

**The fleet flew as ten ships all pointing the same way.** Every hull, commander included, had its own
orbit on the enemy. Only the commander manoeuvres now: it takes the orbit, and every other hull keeps
at range 500 m on the commander and fires past it at the called target. A ball of hulls that moves as
the FC moves, which is what a fleet looks like.

**A surviving enemy commander sat unshot for minutes.** Killing the last line ship put its killers past
the 45 km regroup range, so they broke off, stopped shooting, and handed the one ship still standing
the whole 90-second forming timeout. A fleet down to the enemy commander alone finishes it rather than
dressing its line.

The 24 alliance war fits also joined the strict fit-validation sweep in
`npcDoctrineFitIntegrity.test.js`, which is the test that would have caught the range gap.

### Then it jousted

Two fleets staged 30 km apart lit their microwarpdrives, flew through each other at full speed, turned
around and did it again, with the line dragged along behind — and at blaster optimals the pass went
through zero, so battleships met nose to nose at point blank instead of merely overshooting.

**The prop mod was still lit on arrival.** The drive came on at orbit range + 10 km and cut at orbit
range + 2.5 km, a 7.5 km band that two microwarpdriving fleets crossed in about two seconds while
their commanders were thinking once a second. Each arrived boosted, at a speed whose turning circle was
several times the orbit it had been told to fly, so it could only go straight through. The drive is for
getting into position and nothing else now: on at orbit range + 20 km, out at orbit range + 8 km *or*
six seconds of the hull's own boosted pace, whichever is further, so a Rokh on a 500MN cuts kilometres
earlier than a Merlin on a 5MN and every hull coasts the last leg and settles at hull speed. The number
is recomputed as the commander's real boosted speed becomes known rather than fixed when the orders are
first posted.

**The commander was chasing a moving edge.** It took its orbit on the called target, and by the
target-calling rule that is always a hull of the enemy *line* — a ship anchored 500 m off a formation
that is itself under way, as often on the far side of the enemy ball as the near side. So each
commander flew at the other's edge while the other flew at its edge: two balls on reciprocal courses, a
geometry that has no orbit in it. The commander manoeuvres against the enemy *commander* now, the still
centre of the enemy formation, and holds a range against it. Nothing moves for the guns.

### And the line shouldered itself off one shell

The line was given one identical keep-at-range on its commander, which put every hull on the same
shell: they converged on it together and then spent the fight shouldering each other off it. The first
hull of the line holds 500 m and every hull after it holds 20 m further out, fixed at spawn so losing
one does not re-shuffle the survivors.

Also this day: **five hull classes** on the panel — frigates, cruisers, battlecruisers, battleships,
dreadnoughts — backed by sixteen new authored fits, a line hull and a tank-only commander per class per
alliance, Merlin/Incursus up through Phoenix/Moros. The war brain never flies them; they exist for the
staged fights. **The ships-per-side ceiling is gone** — all four clamps, panel and server. And the two
staging buttons became one control with a ships-per-side box, a doctrine toggle, a **Ship spacing** box
(0–5000 m) and a **Sides apart** box (0.5–200 km), both clamped server-side as well as in the panel,
with each side spawning as one cluster within a kilometre of its wingmen instead of the engine's default
20 km scatter.

`_secondary/allianceAi/allianceFcFleet.js`, `governance/allianceWarDoctrineCatalog.js`,
`server/src/_secondary/luMonitor/server.js`, `tools/lu-monitor/`;
`server/tests/allianceFcFleet.test.js`.

## 2026-08-25: roles from the fit, and a drive-by across the whole field

**Fleet NPCs know their job from their fit** (`e1267a2` and successors on `fleet-movement`). A mod-side
module derives a geometric role — brawler, sniper or logi — from a hull's actual fitted weapons and
remote reps, with an authored `fleetRole` override for intent the fit cannot express, and hands each
hull a deterministic per-hull movement plan: an orbit radius seeded inside its role band, and a
well-separated orbit plane seeded by spawn batch index with itemID fallback. Each fleet elects its
back-line anchor autonomously — doctrine-designated where authored, else the toughest back-line hull,
never a dead or warping one — deterministically, so every member agrees without coordination and
re-election is just asking again. Every band, like every station, is seeded at spawn, so a death never
re-deals a survivor's orbit.

The harness gained the four spacing metrics per stage — nearest-neighbour distances, shell occupancy,
band adherence, lateral spread — plus `--scenario fleetVsFleet` (two sides 60 km apart, every hull on
one called target), because nearest-neighbour duels never produce the one-shell clump the metrics exist
to catch. `--doctrine` issues per-hull doctrine orders instead of bare controller pokes, bloodless,
so baseline and after-numbers come from one build differing only by the orders.

**The first captured baseline measured the approach, not the station.** Harness sim time advanced by
wall-clock delta, so 2,000 tight ticks are ~10 simulated seconds and nothing crosses 60 km in them —
band adherence read zero on both sides of every run, doctrine or not. `--separation` sets how far apart
the sides start; on-station numbers should be captured at ~12 km, near band range.

### The fleets crossed the field and missed each other

First live 65v65 of the arrival fan showed a drive-by: both fleets aimed their fans a fighting-range
short of where the *other side stood at the start*, then both sides left, so each fleet crossed the
whole field at full burn to a spot the enemy had vacated, passed the other fleet in midfield, turned
around, and met as one mixed ball.

Each fan stages off the **midpoint** between the two fleets now — symmetric, so both supervisors pick
the same line with no coordination — with every hull on its own side of it at its own doctrine orbit
radius back, floored at the fleet's fighting range: snipers form a deep back line, brawlers the front,
and nobody is ever sent into the enemy's half. Arrival hands over to combat movement for a short
closing leg instead of a 90 km one. The regression is pinned directly: no advancing hull's point,
commander included, may cross the midline.

Two more from the same run. **Arrival demanded every hull within 5 km of its point**, so at 65 hulls the
whole fight waited on the worst straggler until the 240 s timeout — the "everyone does nothing" phase;
a **90% quorum** hands the fleet to combat now, with the timeout still the backstop and small lines
still waiting for their whole formation. And **staging depth was the hull's own orbit radius unbounded**,
so a 60 km rail band on a 50 km half-field sent the back line to points behind its own starting
position — burning away from the fight, straggling, then filing onto the commander as a single-file
congo line; a hull never stages deeper than where it already stands.

The advancing posture itself: a formed fleet whose enemy is further out than its fighting range plus
30 km takes an *advancing* posture between forming and engaged, each hull ordered to its own seeded
standoff point across a front facing the target, guns already on the call while it flies. Close duels
are untouched — inside the margin the fleet engages exactly as before.

Engaged brawlers' attack orders (and their lapsed-order re-posts) now carry the doctrine's
`orbitPlaneNormal`/`orbitDirection`; the back line keeps at range on the anchor, where a plane means
nothing.

## 2026-08-26: each role owns its own geometry, against a fixed address

The first movement doctrine gave every hull a station measured against where an enemy hull was *this
second*, while the enemy ran the same sum against us — so the two fleets chased each other, and the
arrival fan, the midline staging and the prop-mod coast were all corrections to that loop rather than
removals of it. Watching it, you got two balls swapping ends of the field.

- **Snipers** compute the midpoint between the two fleets once, when they land, and take a slot in a
  line half the fighting range back from it — which puts the two lines exactly the *shorter* fleet's own
  range apart, so both sides can shoot. Both lines then sail parallel along a shared heading rather
  than closing.
- **Brawlers** ignore the FC completely, fight in wings of five, and each wing picks the enemy brawler
  nearest it and stays on it until it dies.
- **The FC** calls targets — a call only the line reads — and flies a flagship slot behind its own line
  instead of being the thing everyone else is positioned against.

Also fixed on the way past: the engagement-range cap was 30 km, which is the same number that *makes* a
hull a sniper, so every sniper fleet in the tree was pinned at it and a 90 km rail fleet fought at
30 km. Cap is 150 km. New `fleetBattleLine.js` and `fleetBrawlerWings.js` hold the geometry;
`allianceFcFleet.js` lost its advancing phase and its anchor election.

### The van, and then no van

Flying the new doctrine, the Apocalypse line was exactly right and everything else was not. Eight
Abaddons told to orbit one Raven flew down a single wire nose to tail, arrived facing it and ground to a
halt there — because outside the orbit band the engine does not orbit at all, it flies a straight line
to one keep-at-range point and stops, and a battleship has neither the agility to enter an orbit nor
the speed to leave one. So a brawler on a battleship or bigger hull was given the **van**: a second
battle line at the brawlers' own knife-fight range.

**That was the wrong conclusion from a real symptom, and the van is gone.** Two separable defects caused
it, and both are fixed where they belong: the engine's straight-line close, which the fanned per-hull
approach already handled, and **a battleship arriving still boosted**. The prop-mod cut was a flat 8 km
over the orbit radius, and a battleship on a 500MN drive coasts most of 12 km, so it arrived at several
times orbital speed with a turning circle far wider than the orbit it had been told to fly and sailed
straight through. The cut scales with the hull's own agility now (`mass × inertia / 1e6`, which is
exactly its coasting time), so a Rokh cuts its drive twice as far out as a frigate and settles into its
orbit instead of ploughing through it.

**A second bug fell out of the same work:** every hull's prop-mod thresholds were computed once, on the
pass that first ordered it — before anything had lit a drive — and never rewritten, so every fleet in
the tree had been coasting on its *unboosted* speed. Both the commanders and the line re-post now when
their own cut genuinely moves.

Two more things the same fight showed. The two lines were sailing on **different periods**, because
each fleet fed the cruise its own slowest hull (141 m/s of Apocalypse against 111 m/s of Rokh), so
"parallel" lasted one leg — both sides compute it off the slowest hull on the grid now. And the line
**lurched instead of gliding**, because a hull flew its slot, stopped dead, and stood still for the
eight seconds it took the sailing slot to earn a fresh order; that deadband is 50 m rather than 500.

### The target call

**The call is measured from the brawler pack, not the commander.** The FC parks with the back line, so
"call the nearest enemy" named enemy snipers 60 km behind the melee — brawlers waded through the enemy
pack ignoring everything in torpedo reach to chase a kiter they could never catch. The call is the enemy
hull nearest the live brawlers' centroid; a fleet with no brawlers left calls from its commander as
before.

**The ladder is snipers first, then brawlers, enemy FC last.** It used to put the enemy's brawlers at
the top, which was written for the van — a short-range formation that met them near the midpoint and had
them in reach anyway. With the van gone the ladder belongs to the sniper line alone, and for a back
line the enemy's back line is the right call twice over: they are the hulls that can hurt yours from
where they stand, and the ones your own brawlers are least likely to be on already. Brawlers first meant
both halves of a fleet piling onto the same tier while the enemy's snipers fired unmolested. Brawler
wings still ignore the call entirely and fight what is nearest them.

**Commanders paint the target they call.** The FC flew the duel with an empty weapons rack and nothing to
do to the enemy at all — its whole contribution was being the ship everyone formed on and the last one
to die. Every commander in the catalog carries a **Target Painter II** and lights it on the primary its
own supervisor called, so the line's damage lands on a signature 30% bigger than the hull really has,
and it re-paints when the call moves. Six of the twelve FC hulls had a spare mid and the painter was
free; the other six paid one **Multispectrum Shield Hardener II** for it, or on the Incursus one shield
extender — so the frigate and cruiser commanders are a little easier to kill than they were. Painter
reach is 36 km optimal with 90 km of falloff, past the flagship slot's distance from the called target at
every hull size in the catalog, dreadnoughts included.

### Every ship class fights as its own fleet

A mixed-duel side used to be one commander over a line that mixed every class and role you asked for,
and that fleet had no honest answer to any question the supervisor asks it: a battleship rail line wants
to fight at 76 km and a cruiser blaster pack at 10 km, one battle line cannot stand at both, one cruise
speed drags the cruisers down to battleship pace, and one called target is out of reach of half the
fleet.

**Each class-and-role batch is its own fleet.** Ask for battleship snipers, battleship brawlers, cruiser
snipers and cruiser brawlers and you get four fleets a side with four commanders, eight fleets on grid.
Each lays its own line at its own range, sails at its own pace, forms up in its own lane, and **calls
the enemy fleet of its own class** — battleship snipers shoot battleship snipers, and when their
opposite number is dead they turn on the enemy's battleship *brawlers* before they chase cruisers. A
side is beaten only when every fleet on it is gone. The single-class FC duel is unchanged: its line was
already one class and one role.

### You build both fleets yourself

The spawner asked for a ships-per-side count, a hull class and one of four doctrines, so every fight it
staged was symmetric and single-class. It is a grid of eight boxes — snipers and brawlers, of
battleships and of cruisers, for each side — plus how far apart they land. **Amarr is always the left
side and Caldari always the right.** The two orders of battle are independent, so five sniper
battleships, five sniper cruisers and ten brawler battleships against five sniper battleships and
fifteen brawler cruisers is one press. Each side still gets a max-tank commander on top of its line,
flying the heaviest class that side brought, and snipers still spawn before brawlers so the line's
engagement range is read off the back line's guns.

Gone with it: **the classic skirmish wings**, the one non-FC doctrine, and **the ship-spacing box** — the
20 m station step is the server's default and `stationStepMeters` still reaches it from a direct call.
`/mixedduel` takes a `sides` array and clamps each side to 1–120 hulls itself, since it is reachable
without the panel; sent without `sides` it still does the old symmetric half-and-half split, so anything
scripted against it keeps working. A refused order of battle clears nothing, so a typo cannot cost you
the fight already on grid.

The mixed doctrines themselves — Amarr beam Apocalypses and pulse Abaddons against Caldari rail Rokhs
and torpedo Ravens at battleship size, beam/pulse Omens against rail Moas and assault-missile Caracals
at cruiser size — are ten authored and validated fits in `allianceWarDoctrineCatalog.js`. The two sides
are unowned: a demonstration, not the war, which is Caldari against Gallente.

### Three places where an edit could land and do nothing

Behaviour-preserving. The station, brawler and flagship order posters each carried their own copy of the
same early-return ladder, differing just enough that fixing one was not fixing the others — which is how
the prop-mod resync was added in the wrong place twice. They call one `resolveOrderRefresh`. The
brawler's orbit hand-over distance was a retyped copy of a literal in stock EveJS; it imports the
engine's own `resolveOrbitBandThresholds`. And which alliance-war fits are commanders is declared in a
`FLEET_INTENT` table that refuses to load out of step with the profiles, instead of being guessed from
constant names — a filter that returned fourteen where twelve were meant.

### The doctrine's reach is a report and a guard

`node server/scripts/reportDoctrineReach.js` spawns one of every alliance-war doctrine into a real scene
and prints what the fleet movement doctrine will decide about it: role, median reach, the first weapon's
optimal, how far the fit sits from the 30 km sniper threshold, and the orbit band that follows. Until
now the only way to answer "is this Rokh a brawler or a sniper" was to write a throwaway probe and
delete it, which two sessions in a row did. The same numbers are a guard: the doctrine sweep fails if a
charge change flips a declared role, or leaves one inside 5 km of the line — in the world lane, since it
needs the same real scene the script does. `_secondary/allianceAi/fleetReachReport.js`,
`server/scripts/reportDoctrineReach.js`; recipe in
[SHIP-DOCTRINES.md](../SHIP-DOCTRINES.md#what-does-this-fit-actually-reach).

**The Caldari sniper's ammo comment said the opposite of what the ammo does.** The Rokh mixed-doctrine
sniper is charged with Antimatter L, and the comment beside it called that long-range rail ammo. It is
the *shortest* of the standard large rail charges — multiplier 0.5 — and the fit reads as a sniper on
falloff rather than on optimal: 28.5 km of optimal, 21.6 km of falloff, 50.1 km of reach against a
30 km threshold. That one charge is what pins the mixed battleship duel at roughly 23 km, because line
separation is the `min` of the two fleets' derived ranges and the Amarr side reaches 95 km on optimal
alone. The comment states the measured trade now and names Spike L as the long-range alternative, and a
test pins it. This is a doctrine balance call, named in the spec's out-of-scope list rather than changed.

### Eight fleets, eight commanders, flown rather than asserted about

The supervisor's 56 unit tests all run against hand-built entities with no fits, no dogma and no real
movement, so "the mixed duel actually stages, pairs off by class and role, and posts orders" was true
only in the transcript of whoever last watched it. `server/tests/allianceFcFleetOnGrid.test.js` stages
the duel into a real scene out of the generated world and drives the supervisor by hand: eight fleets
form, every fleet pairs against its own class and role, each derives its own engagement range off its
own fits, orders reach the hulls, and clearing takes every hull off the grid. About eleven seconds, so
it lives in the **world lane** and the fast lane skips it with a line naming that command.

## 2026-08-27: leadership, logi, tackle, and a flight the suite can hold you to

Four changes to what an NPC fleet does, resolving the role AI roster question on the roadmap.

**Leadership is elected and re-elected.** A commander used to be designated at spawn, and its death
degraded the fleet to individual brains permanently — no called target, no formation, for the rest of the
fight. A fleet with no live commander promotes one: a hull whose doctrine declares `fc: true` if it has
one, else the toughest hull holding the back line. The sitting leader keeps the job while it lives, so
nobody is re-elected for taking a volley.

**Logi read the enemy's call.** A player fleet's logi rep whoever is being primaried, because that pilot
broadcasts for reps; there is no broadcast channel here, and the enemy's own primary is the same
information from the other side of the fight. So logi hold their reps on the friendly the enemy called,
and fall back to the worst-off hull on their own side when there is nothing to read — an enemy commander
that is dead, or a rat with no call to make. Their old behaviour was a grid-wide same-faction sweep that
found ambient traffic.

**Tackle is a fourth role.** A frigate-sized hull carrying a point, a scram or a web leaves the formation
and pins one enemy at its own point's range. Every tackler computes the same assignment from what all of
them can see — hostiles by entity ID, the fleet's primary dealt first — so no messages pass and the
spread survives the commander dying. The enemy commander is excluded until it is the last hull of its
fleet, the same protection the target call already follows.

**The mixed duel can field both.** Four new doctrines (Executioner and Merlin tackle, Augoror and Osprey
logi) plus an Amarr frigate commander, and the panel can order frigate, logi and tackle fleets alongside
the snipers and brawlers. `node server/scripts/verifyAllianceRoleAi.js` spawns each new fit on a real
grid and checks it still carries what makes it that role.

`_secondary/allianceAi/fleetLeadership.js`, `fleetTackleClaims.js`, `fleetLogiTargeting.js`,
`fleetMovementDoctrine.js`, `allianceFcFleet.js`,
`space/npc/governance/allianceWarDoctrineCatalog.js`, `_secondary/luMonitor/server.js`,
`server/scripts/verifyAllianceRoleAi.js`.

### One derivation of who is what

"Which of these hulls is a sniper" was answered twice — `ensureRoster` in `allianceFcFleet.js` for the
fleet on the grid, `rosterFor` in `fleetDoctrineOrders.js` for the same fight staged in
`profileFleetTick.js`. The second exists to *measure* the first, so the two agreed by inspection only: a
role they classified differently would have been reported under the wrong heading in the spacing report
with every test in both suites green.

Both read one derivation now (`fleetRoster.js`), which stores each hull's role instead of re-deriving it
from slot-map membership, and buckets off the doctrine's own `FLEET_ROLES` so the tackle role got a
bucket without an edit. One behaviour change, in a case that needs a hull to die mid-pass: it is left out
of the roster rather than defaulted into the melee, so it cannot hold a line slot the survivors are
unable to close. `_secondary/allianceAi/fleetRoster.js`, `server/tests/fleetRoster.test.js`.

### The duel is flown by a test now, not just staged by one

Everything automated about the alliance fleet stopped at the order stream: 56 fast tests check what the
supervisor posted, the on-grid test stages eight real fitted fleets and drives the supervisor but never
ticks the engine, and the only thing that measured where hulls ended up printed to a console for a human
to read. Two sessions in a row changed supervisor behaviour, ran the suite green and handed back "I have
not flown this".

`server/tests/fleetTrajectory.test.js` flies it: the mixed duel staged off authored fits, 90 seconds of
simulated time through the real runtime, the supervisor driven on its own cadence, and then eight fleets'
worth of arrangement checked against a recording. World lane, about 13 seconds. The scenario is
`--scenario fcDuel` in `profileFleetTick.js` if you want to watch it rather than assert it.

**What it can and cannot hold you to.** How each fleet is arranged — how many of its hulls sit at the
range their fits want, how many are one group, who is left standing — repeats flight to flight, so those
are asserted within a hull. Distances *inside* a fleet do not: the NPC behaviour loop is budgeted in real
milliseconds, so a busy machine gives each hull fewer chances to think and the same fight lands up to six
times further apart. Those are recorded and printed, and asserted only as a corridor. Re-record with
`PRINT_GOLDENS=1`. `server/tests/fleetTrajectory.goldens.json`, `server/scripts/flightHarness.js`.

### The log could not say who won, and the panel could not ask for a fleet that tests the roles

Clogs flew a 65 v 65 on 2026-08-27, the first live look at any of this. Reading the log back turned up
two things that made the fight worth much less than it should have been, and both of them made the
signoff both fleet specs are gated on impossible to actually give.

**Nothing that died said so.** Ship-like entities on the grid fell from 163 to 77 across eight minutes
— 86 hulls gone — and `server/logs/server.log` cannot name one of them. A native NPC killed in combat
travels `applyWeaponDamageToTarget` → `destroyCombatEntity` → `destroyShipEntityWithWreck`, and at
`shipDestruction.js:516` that last one branches straight out to `destroyNativeNpcEntityWithWreck` for
anything carrying `nativeNpc === true`. That function is 290 lines long and contains no log call at any
level, so the `[ShipDestruction] Destroyed ship=` line below the branch is unreachable for every NPC in
the game. There was no log level to raise.

**Worse, the twenty destruction lines that were in the file all said `reason=combat` and none of them
was a kill.** They were two alliance-POC background fleets being despawned — one of them 41 seconds
*before* the duel spawned at all — and they read as combat because
`logNpcObjectiveNotificationDiagnostic` printed `context.destructionReason || "combat"`. "combat" was
the fallback for a caller that named no reason, and `despawnFleet` names none. So the record actively
argued for a conclusion it had no evidence for.

`server/src/space/combat/fightLossRecord.js` is the answer, at info: one `[FightLoss] kill` line per
hull naming victim, killer and the side each was on, and one `[FightLoss] fight` line per grid once
nothing has died on it for thirty seconds, tallying who lost how many and to whom. It hangs off
`applyWeaponDamageToTarget`, which every weapon reaches destruction through — turrets, missiles and
area effects alike — so it fires once per loss and covers players as well as NPCs. A side is the
controller's `combatTeamID`, the same discriminator the engine's own friend/foe test reads, falling
back to the behaviour profile for a hull no team claimed. The ledger itself is pure and is handed
already-resolved combatants, so the fast lane drives it without building a world. Every reasonless
despawn caller in the alliance AI now names one, so a despawn no longer wears a kill's label.

**And the fight had no logi and no tackle in it, because the panel could not ask for either.** The
spawner was fine — `MIXED_SIDES` authors logi cruisers and tackle frigates for both factions, and the
server route accepts all four roles. Two layers in front of it were not:
`tools/lu-monitor/bridge.js` filtered every side through
`MIXED_DUEL_ROLES = ["sniper", "brawler"]` and `MIXED_DUEL_CLASSES = ["battleship", "cruiser"]`, and
that filter is silent, so a logi count typed into the panel was deleted on the way out with nothing
said. The panel's own grid offered no box to type it into anyway. Effort 2's whole role AI shipped and
had never been on a grid: nothing reps without a repping hull, and no claim spreads without a tackler.

Both lists carry all four roles and all three classes now, the grid has a box per class-and-role pair
that has an authored fit and an empty cell where none exists, and the default a first press sends is
3 sniper + 2 brawler battleships, 2 logi cruisers and 2 tackle frigates a side. A test pins that
default to raising all four fleet roles on both sides, so it cannot drift back to a fight that looks
like it tests the role AI and does not.

`tools/lu-monitor/test_bridge_service.js` had been failing since effort 2 landed, on this exact
subject, and nobody knew: it was not a `*.test.js` file, so `npm --prefix server run test:all` did not
run it and only `node test_bridge_service.js` by hand did. That is closed — the file is
`bridge_service.test.js` and its 69 checks are node:test cases inside the panel suite, which reports
178 rather than 109.

### The first fight with all four roles in it: three ways a role spends itself on nothing

Clogs pressed the button and watched the duel the panel could finally stage — logi and tackle on both
sides, the first time effort 2's role AI has been on a grid. Three things read wrong, and they are one
thing: a role that has nothing to compare hulls by spends itself on whatever geometry puts in front of
it.

**The tacklers held each other down.** Two frigate fleets, one a side, and the opponent rule that
finds "the enemy fleet most like itself" paired them off — same class, same role, first preference on
the list. So the whole claim spread was dealt out of a pool containing nothing but enemy tacklers, and
four frigates spent the fight pinning four frigates. Neither side's line noticed.

**The reps went to those frigates.** The logi ladder was right about *who is being shot* and had
nothing to say about what a hull is worth, so it repped the highest need ratio in the called set — and
the hull furthest down in a mixed fleet is almost always the cheapest one on the field, a tackle
frigate out on its claim collecting the overspill of everything it flew past. The battleship line
burned while the rep wing nursed a frigate.

**And the rep wings stood off against each other in front of both battle lines.** This one is a
consequence of effort 1's one-fleet-per-class-and-role split that neither spec foresaw. A logi fleet
has no snipers in it, so `layBattleLine` did what it does for any fleet: took the midpoint between its
own centroid and its opposite number's — the enemy's logi fleet, by the same same-class-same-role rule
— and stood half the separation back from it. The separation is the shorter fleet's own fighting range,
which for two rep wings is rep range. Both sets of logi therefore sailed out to meet each other in the
middle of the fight, with the battle lines they exist to hold up behind them.

`_secondary/allianceAi/fleetTargetValue.js` is the shared answer to the first two: one ordering of what
a hull is worth, by fleet role — commander, logi, sniper, brawler, tackle — and a 0-to-1 multiplier
derived from the same table, so a role cannot rank one way for points and the other way for reps. Role
is enough on its own, because in every composition the spawner can stage the role *is* the hull weight,
and a per-hull class lookup would cost a dogma read per candidate per pass to say the same thing.

Tackle claims are dealt by value now, with the enemy's own tacklers dropped from the deal entirely
rather than dealt last — the deal wraps, so "last" is reachable. Two layers above it changed with it,
because a claim spread can only ever deal from the fleet it was paired against: a tackle fleet takes
the *most valuable* enemy fleet as its opposite number rather than the one most like itself, which
sends it at the enemy's logi, and no fleet on either side takes an enemy tackle fleet as its opposite
number while anything else of theirs is standing. Shooting tackle is a role of its own and is still
out of scope; an enemy tackle fleet is fought once it is the last thing left, which is what keeps a
side finishable.

Logi rank on `need × value` within the same ladder — the enemy's call first, the side-scoped need
sweep second. A multiplier rather than a tier, deliberately: a tier would have a logi watch a frigate
three seconds from death while a battleship took its first scratch. At these weights a frigate has to
be five times as badly hurt as a commander to out-rank one, and an undamaged hull scores zero whatever
it is worth. The commander tier is new here and only the friendly side ever asks for it: a hull outside
the asking fleet's own roster had no role at all before, which is why the side-wide sweep needed a
lookup rather than a roster.

And a fleet with logi and no line of its own no longer lays one. It adopts the address of the first
sniper fleet still alive on its own side — the duel's fleet order is heaviest class first, so cruiser
logi fall in behind the battleship line — and stations its rep rank, and its own commander behind that,
off the anchor's plan through `fleetBattleLine.planTrailingFormation`. Borrowing the plan rather than
recomputing one is the point: the cruise offset comes off a speed derived from a fleet's own opposite
number, and two formations that derive it separately slide out of phase within a leg, which is the
same defect that made the two battle lines look unparallel on 2026-08-26. Anchored fleets are steered
after their anchors within a pass, so the plan a rep wing reads is this pass's and not one from a pass
and a half ago.

Five test files carry it: the value ordering and its weights, the claim deal against enemy tackle, the
rep ranking against need alone, the trailing formation's geometry and phase, and four supervisor cases
driving the whole thing around a fake grid — including that a rep hull's station is behind the sniper
line's, measured along the bearing. `verifyAllianceRoleAi.js` still passes against a generated world.

### Reading the second duel: the record worked, and could not name a loser

The role fixes above were flown the same afternoon, on a much bigger grid than anything before it —
130 hulls, five fleets a side, 20 battleship snipers and 10 cruiser logi and 5 battleship brawlers and
20 cruiser brawlers and 10 frigate tackle each, 100 km apart. It ran nearly eight minutes and killed
77 hulls. Three things from the reading of that run belong on this page.

**The fight-loss record works on real kills, and named the wrong half of every one.** 77
`[FightLoss] kill` lines and a summary reading `ran=7m44s losses=69` — the first proof the wiring
survives a real destruction. But every line read `side=unknown killerSide=mixed_amarr`, so the summary
came out as `unknown lost 69 (to mixed_amarr 37, mixed_caldari 25, kaalakiota_compact 7)`. It could say
who killed and not who lost, which is the question a loss record exists to answer.

The cause was ordering, not attribution. `applyWeaponDamageToTarget` called `destroyCombatEntity`
first — which removes the NPC controller, and `combatTeamID` is the only thing that names a side —
and built the record afterwards, so `describeFightCombatant` fell past its `profile:` fallback all the
way to `unknown` for every hull the alliance AI had ever fielded. The killer was still alive, which is
why its side resolved fine and the bug looked like half a feature rather than a mistake. The victim's
descriptor is snapshotted before the destroy now, and the third duel below confirms it.

**The counter everyone was watching for logi was the wrong counter.** `remoteRepair` in the tick
profile is `RemoteRepShow/remoteRepairShowRuntime.js`, wired at `runtime.js:48484` — the remote-rep
*show*, not the NPC assistance lane. It sat at 0.002 ms/tick again, and it will sit there whatever the
logi do. NPC reps are `npc.think.combat.modules.assistance`, and that ran at 0.9 to 3.3 ms/tick all
fight. So the lane is doing real work where the previous run's reading suggested nothing repaired
anything; whether a rep *landed* still has no evidence, because the assistance runtime logs nothing.

**No frigate died in eight minutes.** The victims were 20 Caracal, 19 Apocalypse, 10 Osprey, 7
Megathron, 6 Rokh, 6 Omen, 5 Raven, 2 Moa, 2 Abaddon — every cruiser and battleship class on the field
and nothing smaller, with 20 tackle frigates flying free the whole time. That is the deliberate trade
below, measured rather than predicted. The same numbers hint at a second thing: 10 Caldari logi died
and no Amarr logi did, so the sides may not be as symmetric as the composition says.

Tick cost peaked at 176.1 ms/tick with `mv.entityLoop` 73.7% of it, and settled to about 30 ms/tick by
the end of the fight — the same shape as the 249.3 ms run, at 130 hulls instead of 80.

### Reading the third duel: both sides named

The same 130-hull composition, flown again at 14:59 to settle whether the ordering fix worked. It
did. 56 `[FightLoss] kill` lines over seven and a quarter minutes and **not one victim reading
`side=unknown`** — 25 Amarr hulls and 24 Caldari hulls named as losses, against 24 kills credited to
each side. The record answers both halves of the question it exists for now.

Three things the run showed that the fix did not cover.

**A fight still being fought when the server stops used to leave no summary at all.** This run was
stopped twelve seconds after its last kill, so the fight never went the thirty quiet seconds that
close a record, and the run that finally proved the record works produced 56 kill lines and no
`[FightLoss] fight` line to read them off. The ledger now closes every open fight on the way out,
with `closedBy=shutdown` on the line so a reader knows the tally is what had happened rather than
a finished battle. Every summary carries `closedBy=` now: `quiet` for the normal case, `shutdown`
for this one, `open` for a peek at a fight still running.

**One kill had no killer.** `killer=none killerSide=unknown`, counted in `unattributed=1` rather
than dropped, which is what that counter is for — a hull dying to something the damage path could
not attribute. One in 56 is not a pattern yet.

**Seven of the 56 kills were not the duel.** `uemon_directorate` Megathrons dying to
`kaalakiota_compact` Rokhs — hulls belonging to neither side Clogs pressed the button for. The
alliance AI was launching its own defence fleets into the system throughout the fight, and the same
run also carries a respawn (two duel announcements six seconds apart, and 140 destructions reading
`reason=duel-cleared` against 23 reading `fleet-despawn`); which of the two put those hulls on the
grid is not settled by this log. Either way the breakdown separates the sides correctly and `losses=`
and `ran=` do not, so the headline number is not the duel's. The summary counts its engagements now
— see below — though the grouping itself is unchanged. **The "background war carrying on around the
duel" reading in this paragraph is doubtful**: that war has never killed anything outside this one
system, which is the subject of
`2026-08-27-background-war-only-dies-on-the-duel-grid`.

**No frigate died** again, in seven minutes with 20 tackle frigates a side on the grid — expected,
and the same deliberate trade as below: nothing shoots enemy tackle yet.

**No logi died at all this time** — no Osprey, no Augoror — where the previous run lost ten Ospreys
and no Augorors. That one has no explanation. The fleet telemetry below is what should explain it:
the next run's `[FleetState]` lines say which hull each rep wing was holding and how much landed.

### The destruction log stopped stating the normal case at length

Clearing that duel printed 525 `[NpcDestruction]` lines for 175 hulls: one saying the hull was about
to be destroyed, one reporting Abyssal objective tracking, one saying it had been. Not one of the 175
was in an Abyssal run, so the middle line said
`authority=ABYSSAL_AUTHORITY_MISSING objectiveTracked=false result=metadata-missing` 175 times.

It is one info line per hull now. The objective line stays at info only when the hull is genuinely
claimed by an Abyssal run or the notification failed in a way somebody has to see, and drops to
debug otherwise; the opening `state=destroying` line drops to debug, because it and `state=destroyed`
are the two ends of one synchronous stretch of `destroyNativeNpcController` and nothing between them
can fail in a way that leaves the opener as the only record. The surviving line carries what the
other two were worth reading for: `sceneKey`, `suppressWreck` and `reason`.

### The fleet says what it decided

Three duels were read end to end and none of them could say what a fleet was doing. The log had four
hull-level tags — `[FightLoss]`, `[NpcEngage]`, `[NpcController]`, `[NpcDestruction]` — and at fleet
level, fifteen `[AllianceAI]` lines in eight minutes, every one about a fleet launching. So "did the
logi rep the ship the enemy called" was a question you answered by reading source and concluding it
was unanswerable.

There is one line per fleet every five seconds now, at the same info level `[FightLoss] fight` uses:

```
[FleetState] scene=solar-system:30000197 fleet=AMRR-cruiser-logi side=0 class=cruiser role=logi
  phase=engaged fc=9200004 fcAlive=yes alive=10 call=9200211 logi=10 rep=9200211
  repApplied=4821 repCycles=37 repHulls=8
```

Each field is there because a question needed it:

- **`fc=`** is the commander's entity ID. Whether the FC was the last hull standing on the losing
  side was derivable from `[FightLoss]` the whole time *except* that nothing said which entity ID
  was the commander. This is that something.
- **`call=`** is the fleet's primary. Whether logi repped the ship the enemy FC called is one
  side's `rep=` read against the other side's `call=`.
- **`repApplied=`** is the number the whole thing turned on. `assistanceModuleRuntime` has always
  computed the applied repair amount and handed it back as `data.appliedAmount`, and nothing has ever
  read it — so a logi wing sweeping candidates and finding none looked exactly like a logi wing
  holding the battle line up. It is tallied in a new `space/combat/repairLedger.js` off the two sites
  in `space/runtime.js` where an assistance cycle lands, and drained once per fleet per line, so the
  amount is what landed *since the last line* rather than a running total that climbs whatever the
  logi are doing now.
- **`claims=`** is the count of live tackle claims, which moves when the deal does.

Tallied rather than logged, deliberately: a line per repair cycle would be hundreds a minute in a
fleet fight for a question that only ever wanted a number. Ten fleets at this interval is twelve
lines a minute, against the fifteen in eight minutes the log carried before.

Note the trap this replaces. The `remoteRepair` section of the tick profile is
`RemoteRepShow/remoteRepairShowRuntime.js` — the remote-rep *show* subsystem, not NPC logi — and it
reads near zero whatever the rep wing does. NPC reps are the assistance lane,
`npc.think.combat.modules.assistance`, which ran at 0.9–3.3 ms/tick all through the second duel. That
proved the lane was busy and never that anything healed. `repApplied=` is the number that does.

### One grid, two wars, one loss total

`[FightLoss]` keys a fight by scene, so everything dying in `solar-system:30000197` is one fight with
one duration and one `losses=`. Two runs in a row showed why that reads wrong: seven of the 15:00
run's 56 kills were `uemon_directorate` Megathrons dying to `kaalakiota_compact` Rokhs, on neither
side of the duel anybody staged.

Re-keying the ledger by who is shooting whom would fix it at the root and cost the flat map — groups
would have to merge the first time a hull from one shot a hull from the other. This is the cheaper
half, and it needs no new state at all: who shot whom is already recorded, once per victim, in every
side's `lostTo`. Read those as edges, take the connected components, and the summary can count the
engagements it can see:

```
losses=56 unattributed=0 engagements=2 closedBy=quiet
  (49 lost) mixed_amarr lost 25 (to mixed_caldari 24, unknown 1) | mixed_caldari lost 24 (to mixed_amarr 24)
  || (7 lost) uemon_directorate lost 7 (to kaalakiota_compact 7)
```

Biggest engagement first, `||` between engagements where `|` separates sides inside one. A fight with
one engagement in it — the ordinary case — reads exactly as it always did, because a per-engagement
total there would only repeat `losses=`.

Two rules earn their keep. `unknown` is never an edge: a side that lost hulls to nobody identifiable
has no evidence tying it to anything, and letting it bridge would merge every separate war on the
grid through the one kill that lost its killer. And a side that killed without losing anything is
still a node even though it never appears in the breakdown — two fleets both shooting a third that
has lost nothing yet are one engagement, and dropping the pure killer would split them into two.

The grouping itself is untouched, so this does not answer "which fight was the duel" — it answers
"is the number at the top of this summary one battle or several", which is what a reader assumes it
already knew.

**Read `engagements=2` as an alarm, not a fact about a busy system.** Clogs, who presses the button:
there is never any other ship dying that is not part of the battle. Checked against the logs, and he
is right in a way the earlier entries here got wrong. Every `[FightLoss]` record ever written — 262
of them, across every log on disk — is in `solar-system:30000197`, the duel's system. The alliance
AI launches paired defence fleets roughly every two and a half minutes for hours, and **none of them
has ever killed anything anywhere else.** The seven off-side hulls are real (their entity IDs sit in
a contiguous block allocated after the duel's, so they are not duel hulls wearing the wrong faction)
— but they only ever die on the grid the duel is on, and only while it is running. Whether the
background war never fights, or fights and cannot be seen by a record wired to one damage path, is
`2026-08-27-background-war-only-dies-on-the-duel-grid`.

## What is still open

**Every sniper fleet in the duel ends the flight with band adherence at zero.** Not one sniper hull is
sitting at the range its fit wants, on either side, in any recorded flight. The brawlers mostly do.
Nothing is fixed for it; the number is written down and will fail if it moves.

**The FC duel's manoeuvring has been watched once and re-tuned; the rest has not.** The prop-mod band and
what the commander flies against are pinned by `server/tests/allianceFcFleet.test.js`, but against a fake
grid and reasoning — whether two fleets now hold a stable orbit is the next thing to stand on a grid and
watch. The remaining tuning numbers (tow 18 km, regroup 45 km, the 80% optimal fraction, the 6-second
coast) are still authored guesses, and there is no `verifyFcFleet.js` in the verify suite.

**The role work has been flown three times and reads much better, and its fleet-level behaviour is
still unverified.** The third flight is above: 130 hulls, seven minutes, the record now naming both
sides of every kill. What no reading of it can confirm is the part the roles were built
for — whether the reps went to the called primary, whether the rep wing actually held station behind
its own sniper line, whether the claims reshuffled when a primary died. That needs either telemetry or
an eyeball on grid, and the eyeball is judged together with the movement doctrine's.

**Nothing shoots the enemy's tackle until it is the last thing on its side.** A deliberate trade taken
with the targeting fixes — "shooting tackle will be a job for a later new role" — and the one knob to
turn if free-flying enemy frigates read wrong on grid. **b28 (#9):** that knob is now turned the narrow way: each live enemy tackle fleet is hunted by exactly one friendly line fleet (the lightest, never the logi's anchor, never a side's only line), and the rest keep today's rule.
