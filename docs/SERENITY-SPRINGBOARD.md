# The Serenity springboard, and the dogma rule it needed

Serenity — the Chinese EVE cluster — mounts XL turrets on its Colossus hulls
through a dogma shape Tranquility never uses. Importing those hulls brings the
data across; making a turret actually fit needed one rule in this server. This
is what the rule is, why it is drawn where it is, and how to regenerate the test
fixture that holds it there.

## The mechanism

There is no Serenity flagship turret. All fifteen XL turrets involved already
exist on Tranquility at Serenity's own powergrid values — a Quad Mega Pulse Laser
II is type 37296 needing 137,500 MW on both. What Serenity adds is a two-stage
springboard:

| carrier | what it is |
| --- | --- |
| hull, attribute 5550 | `ColossusRoleBonus1Springboard` = **-99** |
| hull, effect 11932 / 12546 / 12154 | `LocationRequiredSkillModifier` at PreAssignment: copies the hull's 5550 onto attribute 5550 of every fitted item requiring a named skill |
| turret, effect 11933 | `ItemModifier` on `itemID` at PostPercent: scales the turret's own `power` by whatever 5550 now holds |

137,500 × 0.01 = **1,375**, against the Crescent's 14,755 MW. Each hull names a
different skill, so the discrimination is real: the Crescent's springboard reaches
Capital Energy Turrets, the Gabriel's reaches Capital Projectile Turrets, and a
laser on the Gabriel is as unfittable as it is on a Tranquility dreadnought.

Stage one has always worked here. The generic `modifierInfo` engine reads
Serenity's records, applies them in the right pass order, and discriminates by
skill with no code change at all.

## What stage two needed

`applySelfAdditiveModifiersFromLocationSources` in
`server/src/services/fitting/liveFittingState.js` re-runs a module's own `itemID`
`ItemModifier` rows, because a few of them read an attribute that a location pass
writes rather than one the SDE ships. It used to admit a row only at ModAdd,
which on Tranquility is exactly the set that matters — the three `*CPUAdd` fitting
gates. Serenity's stage two is the same shape at PostPercent, so it was filtered
out and the -99 sat on the turret with nothing reading it.

The gate is now the property the operation was standing in for: **the source
attribute no longer reads the value the module's own type declares**, so a pass
must have written it. Mutaplasmid rolls count as declared data, not as a pass.

Two things narrow it further, and both are load-bearing:

- **PostPercent only.** That is the operation the risk was measured on. Admitting
  every operation would newly fire effect 253's *other* row, which pre-assigns a
  turret's live `damageMultiplier` onto attribute 326 — and a hull that bonuses
  damage multiplier is precisely a location pass changing it. Nothing measures
  what depends on that row not running.
- **Not "the type does not declare the attribute".** Serenity's turrets declare
  5550 on their own type row, at 0. That earlier-sounding discriminator is wrong.

The four passive self-PostPercent effects on Tranquility — 253 and 254 (the
Barrage damage and falloff mutators, 170 projectile turrets each), 4984 and 5874 —
all stay skipped. Nothing in the SDE writes attributes 324 or 325 at all, so
neither ever holds a value to apply; 807 and 1821 are written only by
`ItemModifier` rows that land on a hull and a skill respectively, never fanning
out across a location onto a fitted module. `server/tests/serenityColossusSpringboard.test.js`
asserts that against the data rather than restating it, so a future SDE that
breaks the argument fails the lane.

## Regenerating the fixture

`server/tests/fixtures/serenityColossusSpringboard.json` carries the Crescent and
the Gabriel, the effect and attribute definitions they name, and the one effect
each of two turrets gains. It is generated, not authored. The chain, none of which
lives in this repo:

1. Export Serenity's FSD tables with the Serenity client's own generated loaders,
   which need a 64-bit Python 2.7 (`export_tables.py` in the spike directory).
2. Run the Serenity importer's plan build over the Serenity and Tranquility
   exports; its `_build_*` functions stage a patched copy of a gameStore data
   directory.
3. Cut that copy down to the rows the test touches (`make_fixture.js` in the same
   place), which is what lands here.

The test writes the fixture over a copy of the generated world's `typeDogma`,
`shipDogmaAttributes`, `itemTypes` and `shipTypes` in its own scratch store,
*before* `helpers/referenceData` junctions the played world's tables over the same
names. It never writes to a junction, and it skips entirely without a generated
world.

## What this does not do

The server rule and the import are two halves, and only one of them is a code
change:

- **Nothing changes for a server without a Serenity import.** On stock data no
  additional modifier row is admitted anywhere, which is what the third case in
  the test file is for.
- **The importer's end-to-end apply has never run with a dogma overlay in the
  bundle.** The plan build and both overlay paths were verified in isolation.
- **An existing import made before the importer grew its dogma overlay does not
  gain the turret effect**, and re-running the importer over it will not add one:
  the plan is seeded from ships the target lacks, and closure is followed only
  through attributes the target lacks, both of which a prior import satisfies.
  Rolling that import back and re-applying is the supported path.
- Serenity's `canFitShipGroup03`/`canFitShipType1` come across with the faithful
  turret records, which restricts those turrets to Colossus hulls where they fit
  Tranquility dreadnoughts today. That was a deliberate choice.
