# The doctrine package import

A campaign page. Three changes landed together on branch `doctrine-import` on 2026-08-29: the 416
imported fits, a baseline that proves a refactor moved no ship, and two paragraphs about the pair of
error codes that made 259 of those 416 look broken when none of them were.

How to author, adopt, validate and re-bless a doctrine is
[SHIP-DOCTRINES.md](../SHIP-DOCTRINES.md), which owns the subject. This page is what changed and
why, and does not repeat it.

## 416 doctrine packages, read from their own file

**What did not exist.** The tree had 240 fits across four catalogs, all authored here. Dhaginator's
C3 candidate carried 416 more — every one with resolved skill prerequisites, provenance, a heritage,
a purpose and a per-record digest — and no way in. The handoff priced the job as "mechanical
typeID→name conversion, then the real bill: reviewing 416 fits for intent".

**The first half of that price turned out not to exist**, measured on 2026-08-29 before any code was
written. All 301 distinct item references and all 186 distinct skills resolve by name through our
own `doctrineAuthoring.itemTypeIDByName` to the exact type ID his file already carries beside them:
301/301 and 186/186, no ambiguity, no misses, no disagreements. His data was already spelled the way
this tree spells fits.

**What it does now.** `server/src/space/npc/governance/packageDoctrineCatalog.js` holds no fits. It
reads `authority/current-doctrine-authority-v2.json`, resolves every hull, module, charge, drone and
skill by name, asserts his type ID agrees with ours, and hands each record to `finalizeDoctrine` —
the same funnel the other four catalogs use. The file stays the source of truth, which is what makes
his next candidate a file swap and a sweep re-run rather than a merge against four hundred
transcribed fits.

Five decisions inside that, none of them his data:

- **Roles.** Six of his nine mapped onto ours. `Courier`, `Market Operator` and `Manufacturer` had
  no home and are declared in `roleTaxonomy.js` now. `Courier` was the near miss — our `shuttle`
  role already carries a `courier` *capability* — and got its own role because his courier ladder is
  shuttle, Condor, Crow, Buzzard, and calling a Buzzard pilot a shuttle pilot is wrong.
- **`Pirate` and `Pirate Fallback` share a role** and are told apart by `packageUseRule`, the
  sentence that says a fallback is never a second genesis grant. Without it his 80 fallback records
  read as duplicates of his 80 primaries. Three of his four rules are keyed on a role and the
  fourth on a role and subprofile together, so the lookup tries the specific key first — a role-only
  lookup drops `Police Heavy Response` without saying so, and the test asserts all four land.
- **Tier is not band.** His `tier` lands on `skillTier`, the second axis declared for exactly this
  the same day. Validating these 416 at each of our five equipment bands collapses three of his four
  tiers into `elite`; the two are different questions and one field cannot carry both.
- **The band is a uniform `elite`**, and it is a ceiling rather than a claim — a budget for what the
  hull may carry. All 416 fit inside it and none carries a special-grade module. Tightening it per
  package means deriving a band from a fit, which is deferred to the tracker.
- **Pilot skills are his, not ours.** The usual competence floor raises every derived skill to 4,
  which would flatten his four tiers into one — the average level climbs 1.77 to 3.43 across them,
  and that gradient is the ladder the packages exist to express. So the floor comes off, the
  automatic support skills come off, and his `assignedSkills` come across as overrides carrying
  their own `sources`: `role:courier`, `prerequisite:3452`, `exact-fit-minimum`.

**The drone bill was priced at 216 packages, then at 21, and was neither.** 216 carry drones with no
defence flight authored, which strict validation refuses; those collapse to 21 distinct loadouts.
But his rows already say what each drone is *for* and whether it is flown, so the flight derives from
the bay by the rule every other catalog uses — no loadout was authored by hand. Two things that rule
could not know: a mining drone is in the bay and never launched at anything, and these pilots are
trained to the level his package assigns rather than to Drones V, so an entry-tier Gallente ratter
carries three Hobgoblins and puts two in space.

**Nothing spawns one yet, on purpose.** The catalog registers as a doctrine source and not as an NPC
row source, so the sweep validates all 416 and no ship in the world flies one. Which regions, which
population and at what density are decisions of their own, and making them a side effect of an
import would put 416 new hulls in space without anybody choosing to.

**Covered by** `server/tests/packageDoctrineCatalog.test.js` — the schema, record count and client
build pinned so a later candidate fails with the numbers side by side; all 416 through
`validateDoctrine`; every name re-resolved against his type ID; the taxonomy; the four tier counts;
and the three things worth having. The legality sweep in `npcDoctrineFitIntegrity.test.js` covers
them for free, because registering a catalog is what covers it.

**Cost, and it lands somewhere different from where it was projected.** Building the 416 takes
1.5 s, against the ~1.9 s the work item estimated — but **the running server does not pay it**.
`npcData` reaches the registry only through `collectNpcRows`, and this catalog contributes no rows,
so the only callers of `listAllDoctrines()` in the tree are the two test suites and the fit baseline
tool. The 1.5 s is a test-lane cost today and becomes a server cost the day something spawns one.
The architecture review's "+7 s" was projected before the catalogs went lazy.

## A baseline that proves a refactor changed no ship

**What was wrong.** `npcDoctrineFitIntegrity.test.js` proves every doctrine is a **legal** fit, and
that is not the guarantee a refactor needs — a fit can change completely and stay legal. The by-name
conversion on 2026-08-28 needed the other question answered and there was no tool for it, so one was
written as throwaway scripts in a gitignored directory, where the next clean would have deleted it.

**What it does now.** `server/tests/fixtures/doctrineFits.json` is a committed baseline: one entry
per doctrine holding the hull, modules and their slots, ammo and which modules it loads into,
drones, defence flights and the pilot's derived skills. `doctrineFitSnapshot.test.js` fails when one
moves. A metadata field appearing or disappearing is reported and does not fail.

**The re-bless path is the design, not the plumbing.** Too easy and the baseline gets updated unread,
which is worse than not having one — a green test nobody believes has stopped working while still
passing. Too hard and the next refactor deletes it. Three things keep it honest and none of them is
a prompt: `--reason` is required and lands in the file, the diff is printed in fit terms before it
is written, and the baseline is itself the review artifact, so a blessing that does not match its
stated reason is visible to somebody who never runs the tool.

**It earned itself immediately.** The baseline was taken at 240 before the import, and re-run after:
416 added, **0 changed, 0 removed**. The import touched no fit already in the tree, and that is now
a recorded fact rather than a claim about how careful the import was.

`tools/doctrine-fit/`, excluded from the shipped overlay like the other development guardrails.

## Two error codes that named the wrong cause

**What was wrong.** Two facts about `validateDoctrine` were load-bearing, undocumented, and produced
failures that pointed somewhere else. Between them they rejected 259 of the 416 packages during the
measurement, and every one of those fits was fine.

`NPC_DOCTRINE_CPU_EXCEEDED` reads "this fit is too heavy" and means "this pilot cannot fly it yet":
CPU and powergrid *capacity* are sized off the doctrine's own pilot skills, so a legal fit validated
with none supplied fails on electrics. A Buzzard wanting 18.75 GJ of a 15 GJ hull is a Power Grid
Management V pilot, not an overfitted ship. 107 of 416.

`NPC_DOCTRINE_MULTIPLE_CHARGES_PER_MODULE` reads "you loaded two charges into one launcher" and
means "you forgot the selector": a charge names its modules with `moduleFlagIDs`, not the `flagIDs`
that is the module spec's own key, and a row with no selector binds to every compatible module on
the hull. 152 of 416.

**Where it went.** Two paragraphs in [SHIP-DOCTRINES.md](../SHIP-DOCTRINES.md), each naming the
error code it produces, so a search for the code lands on the explanation rather than on a session
narrative.

## All 416 read for intent

**The half the import deliberately did not do.** `validateDoctrine` proves a fit is legal and has
never been able to say it is the fit somebody meant; this tree has shipped a cruiser carrying
frigate guns twice, legal both times. So all nine role batches were read on 2026-08-29 against each
package's own one-line `purpose` and its `gameplayNotes`, and the verdict per batch is recorded on
the tracker.

**416 fits are too many to read cold**, so `tools/doctrine-fit/reviewPackageFits.js` does the
mechanical half first and the reading was aimed at what it flagged. Eight checks: weapon size
against hull class, empty hardpoints, racks holding more than the hull has slots, a mixed tank, the
drone bay against bandwidth, ammo that contradicts a stated range, a purpose the fit does not
deliver, and a note claiming an empire's weapon family the fit does not mount. **It reports and
never fails** — every one of those has a legitimate exception, and a check that goes red on a
judgement call gets muted.

**Two real defects in 416 fits.** Ten of the sixteen `anti_pirate_response` packages carry the note
"the disruptor and web keep the target from escaping" and fit only the disruptor; the other six do
carry the web, which is what makes it a gap rather than a reading of the role. And
`police-caldari-anti-pirate-response-entry` is a Merlin with railguns and Antimatter under a note
claiming the Caldari missile family, when every other Caldari police hull in the batch launches
missiles. Both are a data edit, and both are corrected below -- the Merlin not in the way it
looked.

**Three things about the catalog as a whole, which no single fit says.** Every one of the 416 is a
brawler — no artillery, no beam laser, the only railguns are those five fits, and no `purpose`
anywhere states a fighting range, so a catalog whose role is read off its guns produces no back line
at all. 416 packages are 275 distinct fits. And the tier axis changes nothing for Generalist,
Courier, Manufacturer or Market Operator: those pilots fly the identical ship at all four tiers, and
the three office roles are the same sixteen fits three times over.

**What came back clean, measured rather than assumed.** No fit anywhere mounts the wrong weapon size
for its hull. None dual-tanks — 267 shield, 132 armour, 17 with no tank and every one of those a
shuttle, freighter or hauler. No rack is over-filled and no drone bay is over capacity.

## Spawnable, and spawned by nothing

**The rows exist now.** `getPackageGeneratedRows` at the foot of `packageDoctrineCatalog.js` turns
all 416 doctrines into `npcProfiles` and `npcLoadouts` rows, and the catalog is registered last in
`NPC_ROW_SOURCES` — which matters more here than anywhere else on that list, because 416 rows is
more than every other source combined and the first row with an ID wins the index. Registered last,
a package profile can never shadow an existing one.

**Nothing spawns one.** No spawn group, spawn pool, spawn site or startup rule names a package
profile, and a test walks all four tables and fails if one appears. That test is the point: rows are
cheap to add and a spawn group naming one is a one-line edit, so it is what notices if 416 hulls
acquire a home before the ownership and population decisions are made.

Each profile is unowned — corporation, alliance, faction and bounty all zero — and carries **no
aliases**, so 416 rows add nothing to the fuzzy spawn-name namespace a human types in chat. Exact
`profileID` is how spawning code addresses them. His own axes ride along on the row (`packageID`,
`packageRole`, `heritage`, `skillTier`) so a spawner can select on them without going back to the
doctrine. Behaviour is `npc_brawler` for the fighting roles, `npc_concord_police` for Police,
`npc_auto_aggro_guard` for the logistics escorts and `npc_passive_idle` for everything civilian —
and the brawler default is the review's finding rather than a guess.

**The build cost moved to where the import session said it would.** `npcData` reaches the catalog
through `collectNpcRows` now, so the running server pays the 1.5 s doctrine build the first time it
reads either table, rather than never.

## The two defects are corrected, in a layer a file swap cannot revert (2026-08-29)

The 2026-08-29 read found exactly two things wrong in 416 fits. Fixing them asked a question the
data edits did not: **where does a correction live** when the authority file is his and the next
candidate of it is a file swap? A fix typed into `current-doctrine-authority-v2.json`, or into
`packageDoctrineCatalog.js`, is a fix his next revision deletes with nothing going red.

So corrections live in `packageDoctrineOverrides.js` and are applied to his records on the way in.
Every one declares a **precondition**: what the upstream record must currently look like for the
correction to still make sense. A swap that fixes the defect upstream, or changes the record in some
way nobody anticipated, fails the precondition and the correction is **skipped** rather than applied
blindly. Skipped, not thrown, because an authority swap should not stop the world booting --
`packageDoctrineOverrides.test.js` asserts every declared correction applied, so the skip is red in
the fast lane with a message naming the record and the reason.

An obsolete correction is meant to be deleted. This page and the tracker are where the history goes.

### Ten fits promised a web; seven now carry one

Measured by splicing a `Fleeting Compact Stasis Webifier` -- the same module the six correctly
authored siblings already carry -- into each and running the strict validator over all 416. Seven
pass. **Three cannot, and all three are entry-tier frigates:** the Rifter fills three of three mids,
the Punisher two of two, and the Incursus clears a mid but lands 8 CPU over with the cheapest web in
the game.

Those three keep the fit they were authored with and lose the promise instead. An entry frigate
carrying a prop mod, a tank and a point has nothing left, which is a fact about frigates rather than
a defect, and degrading one to satisfy a sentence buys a worse ship with a text string.

### The Merlin was not carrying the wrong gun; it was the wrong hull

The finding read "the note claims Caldari fly missiles and the fit mounts hybrids". The Merlin has
**zero launcher hardpoints** in client build 3396210 -- it cannot launch anything, so the railguns
were never the mistake. The identical railgun fit also exists as
`generalist-caldari-entry-combat-episode` and is unflagged, because that record's note makes no
weapon-family claim.

`police-caldari-anti-pirate-response-entry` is a **Kestrel** now: four launchers, four mids, and the
hull the Caldari ratter ladder already uses at that tier. It is the tackle version of that ratter
fit -- its launchers, its ammo, its damage control, its rigs, with this record's own tackle mids in
place of the ratter's shield hardener.

**One thing the ratter fit has and this one cannot afford.** A point and a web cost 52 CPU where the
ratter's hardener costs 27, and the Ballistic Control System filling the ratter's second low costs 35
more than a Kestrel has -- 217.8 against an output of 207. So the damage mod goes and an Overdrive
Injector System I takes the low: free on CPU and grid, and the module that actually serves "catch and
stop". A tackle frigate trades its damage mod for its tackle.

Its pilot's turret training goes with the turrets. The three missile skills it gains are labelled
`override:` in the provenance rather than borrowing one of his three source kinds, which is a fourth
kind and is ours.

### How it is verified

`node tools/doctrine-fit/reviewPackageFits.js --check unkept-purpose` reported ten and reports none.
`--check weapon-family` reported two and reports one -- `police-minmatar-ratter-security-patrol-specialist`,
left deliberately, because the Typhoon is a genuine Minmatar missile battleship and it is the note
that over-claims.

The fit baseline is re-blessed: seven doctrines changed, none added, none removed, and the diff is
exactly six webs plus the re-hulled Kestrel.

## Open

- **Nothing flies these 416 fits.** They are spawnable by name and no population draws from them;
  the decisions in front of that are about ownership, density and tier distribution rather than
  plumbing.
- **All 416 are brawlers and none declares a fighting range**, so the population they eventually
  join has no back line unless that is chosen.
- **The tier axis moves no ship for four of the nine roles**, which is worth knowing before the tier
  distribution weights are tuned.
- **Every imported package is banded `elite`**, which is a ceiling rather than a measurement.
