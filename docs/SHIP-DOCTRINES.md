# Picking a ship, a fit, and a pilot

A **doctrine** is one NPC hull with everything it needs to fly: the ship, the modules in its slots,
the ammo in those modules, the drones in its bay, and the pilot's skills. Adding a fleet, an escort
wing, a patrol or a raid means writing doctrines.

The thing that makes this harder than it looks: **`validateDoctrine` proves a fit is legal, never
that it is the fit you meant.** A cruiser carrying frigate guns fits, powers, and cycles perfectly.
It just does nothing. That has shipped from this tree twice — the escort wings flew light launchers
on cruiser hulls, and `397dd4d` fixed the same mistake in the cruiser traffic doctrines, where the
launcher, the ammo and the pilot's named skill were all the light variant.

So the rule the whole authoring surface is built around:

> **Never type a type ID, and never type a skill.** Name the item; derive the pilot.

## Writing a doctrine

`server/src/space/npc/governance/doctrineAuthoring.js` is the surface. Give it names:

```js
const { defineDoctrine } = require("./doctrineAuthoring");

module.exports = defineDoctrine({
  doctrineID: "jita_escort_elite_caracal_v1",
  role: "escort",
  equipmentBand: "elite",
  hull: "Caracal",
  modules: [
    "Heavy Missile Launcher II x5",
    "Medium Shield Extender II x2",
    "10MN Afterburner II",
    "Ballistic Control System II x2",
    "Damage Control II",
  ],
  charges: { "Heavy Missile Launcher II": "Scourge Heavy Missile x100" },
  drones: ["Hobgoblin II x2"],
});
```

That example is load-tested, and it took two corrections to get there — which is the point of the
tool rather than a caveat about it. Written as `veteran` it threw
`NPC_DOCTRINE_T2_LIMIT_EXCEEDED`, because a veteran medium hull may carry two Tech II modules and
this fit has eleven; the band is `elite`. Written with five Hobgoblins it threw
`NPC_DOCTRINE_DRONE_BAY_CAPACITY_EXCEEDED`, because the Caracal's bay is 10 m³ and a Hobgoblin II is
5 — so two, not five. Both arrived on `require`, in one second, naming the numbers.

Four things that follow from writing it this way, and are the reason to:

- **Names resolve while the file loads.** A misspelling, a name that matches several published items,
  a name that only an unpublished `♦` placeholder carries, or a bare number all throw on `require`,
  naming the doctrine and listing the near misses. There is no way to write a number that is not the
  item you called it. The resolver is **`doctrineAuthoring.itemTypeIDByName(name, context)`** —
  the one place a name becomes a number, so "unknown item" has one error message. It refuses an
  unpublished row outright (`ITEM_UNPUBLISHED`, "not something to fly"), an ambiguous one with every
  match listed, and a bare number with `TYPE_ID_NOT_A_NAME`. Call it directly to check that a hull
  or module is resolvable before editing a catalog; it is in `governance/doctrineAuthoring.js`, not
  in the fitting service.
- **The fit is validated on the spot**, under full strict options. A doctrine that would be refused
  at spawn refuses to load instead, where the stack says which file wrote it.
- **Charges name the module they load into**, so the selector strict validation wants is generated.
  `quantityPerModule` is per module: `x100` across five launchers is 500 rounds.
- **The pilot is derived.** You do not write skills. See below.

## Telling a fleet doctrine how it fights

Three optional fields say what a hull does once it is in a fleet. All three are typed and validated
on `require`, so a typo in one is a doctrine that refuses to load rather than a doctrine that loads
and behaves as though the field were absent.

```js
defineDoctrine({
  doctrineID: "alliance_war_mixed_caldari_fri_tackle_v1",
  role: "combat",              // the free-form descriptive role, unchanged
  fleetRole: "tackle",         // brawler | sniper | logi | tackle
  engagementRange: 42_000,     // metres the fleet holds, overriding its guns
  fc: true,                    // this fit is built to lead
  hull: "Merlin",
  // ...
});
```

- **`fleetRole`** overrides what the fit derives to. **Derivation is the default and usually the
  right answer** — remote reps make a logi, a point or a web on a frigate-sized hull makes a
  tackler, and median weapon reach against 30 km decides sniper against brawler. The override is
  for intent the fit cannot express: a bait hull, an ewar standoff, a brawler that happens to carry
  a scram. Anything outside the four names throws.

  Note the name. It is **not** `role` — `role` is already a free-form descriptive string on
  doctrines all over this tree ("escort", "miner", "police"), and typing it would refuse to load
  about forty fits that are entirely correct.

- **`engagementRange`** is the distance in metres the fleet's line holds, instead of the number
  measured off its live guns (`0.8 × median optimal`). A fleet whose doctrines authored different
  ranges takes the shortest of them, for the same reason two fleets take the shorter of their two:
  the number has to be one every hull in the formation can shoot at.

- **`fc`** marks a fit built to lead — tank, no guns, a target painter. The leader election prefers
  a live hull carrying it; failing that, the toughest hull holding the back line. Leadership is
  re-elected when the sitting leader dies, so a fleet keeps calling targets through it.

## The tier is who may fly it; the band is only a guardrail

**`skillTier` is the axis.** It says which hull a pilot has earned the right to fly: `entry`,
`competent`, `experienced`, `specialist`. A better pilot flies a **higher hull**, and the fit that
comes with that hull is whatever the hull's doctrine says. The fit does not get richer because the
pilot is better — that is the whole rule, settled 2026-09-01.

```js
defineDoctrine({
  doctrineID: "courier_caldari_specialist_v1",
  role: "shuttle",
  skillTier: "specialist",    // only a specialist may be issued this hull
  hull: "Buzzard",            // and the hull is what the tier bought
  equipmentBand: "elite",     // a ceiling on what the hull may legally carry
  // ...
});
```

`skillTier` is optional, and a doctrine that declares none may be flown by anyone — which is what
every doctrine authored before 2026-08-29 does. Writing a band where a tier goes throws
`NPC_DOCTRINE_SKILL_TIER_NOT_DECLARED` rather than validating quietly.

### What `equipmentBand` is now

**A fit-legality ceiling, and nothing else.** `civilian`, `standard`, `veteran`, `elite`, `named`,
enforced by `resolveBandPolicy` as a cap on Tech II module count, on rarity score, and on whether
officer-grade modules are allowed at all. It is the thing that refuses a shuttle carrying deadspace
hardware. It is *not* a statement about the pilot, and nothing derives it from the fit. It feeds no
loot table: `npcLoot.js` has no reference to it, or to a rarity score.

**Read an authored doctrine's band through `roleTaxonomy.resolveDoctrineEquipmentBand(doctrine)`.**
That is the accessor beside `resolveDoctrineSkillTier`, and it is where the imported authority's
second spelling of the field, `wealthBand`, is absorbed — a grep for `.equipmentBand` misses it, and
"what reads the band" is the question every change to the band starts with.

Do not reason about a doctrine's richness from its band. It was never checked in that direction —
the validator refuses a fit that exceeds its declared band and passes one far cheaper, so a band
is a ceiling a fit sits somewhere under. That is why 157 of the 240 authored doctrines declare
`elite`: it is the band that refuses least. Under the tier rule that is fine, because the question
the band answers is "is this fit legal on this hull", not "how good is this pilot".

The two were declared as one axis until they were measured against the 416 imported packages:
validating those at each of our five bands collapsed three of the four tiers into `elite`, and 27
*specialist* packages passed at `civilian`. A cheap fit on a big hull and a rich fit on a small one
are both ordinary, so one field could not carry both facts. The tier is the one that survived as a
design axis.

Skills are not a third axis. They are still derived from the hull and the fit, as below.

## Picking the hull

Spell the hull exactly as the registry spells it, then check three things the item name does not tell
you:

| Ask | Because |
| --- | --- |
| Is it the **class** you meant? | "Caracal" is a cruiser; a Caracal with light launchers is the bug above. Match the weapon size to the hull size. |
| Does it have the **hardpoints**? | Turrets and launchers are separate pools, and a hull with eight highs may mount five of one. Exceeding either is `NPC_DOCTRINE_TURRET_LIMIT_EXCEEDED` / `..._LAUNCHER_LIMIT_EXCEEDED`. |
| Does it have a **drone bay**? | Faction does not imply a bay. Serpentis is a Gallente-equipment faction flying the Daredevil, which has none — four doctrines gave it two Hobgoblins each and silently never spawned. |

You do not have to guess any of them. Write the fit, load it, and the error names which one you got
wrong.

## Where the names come from

Authoring by item name only works if you can find the name. There are two sources in the tree and
they answer different questions.

**`_local/sde/eve-online-static-data-3396210-jsonl/` — CCP's own static data, for browsing.** This
is where you go to ask "what target painters exist, and what does each one cost and reach". It is
generated by `tools/DatabaseCreator`, is not in git, and is undocumented anywhere else — a session
that does not know it exists greps the static tables for a name that is not in them and concludes
the item is unavailable.

Four files, always the same four:

| File | Key | What it answers |
| --- | --- | --- |
| `categories.jsonl` | `_key` = categoryID | The top division — 6 is Ship, 7 is Module, 8 is Charge |
| `groups.jsonl` | `_key` = groupID | "Target Painter" is group 379; "Battleship" is 27 |
| `types.jsonl` | `_key` = typeID | Every item, with `groupID`, `mass`, `radius`, `published` |
| `typeDogma.jsonl` | `_key` = typeID | `dogmaAttributes: [{ attributeID, value }]` |

Plus `dogmaAttributes.jsonl` (`_key` = attributeID, `name` = `cpu`, `maxRange`, `falloff`,
`agility`…) to turn an attribute number into something readable.

Two shapes cost a turn each if you guess: **`name` is a localised object**, so it is `type.name.en`
and never `type.name`, and **the ID is `_key`**, not `typeID` or `groupID`. Everything else follows
from those:

```bash
export SDE=_local/sde/eve-online-static-data-3396210-jsonl
node -e '
const fs = require("fs");
const rows = (f) => fs.readFileSync(`${process.env.SDE}/${f}`, "utf8")
  .split("\n").filter(Boolean).map(JSON.parse);

const groupID = rows("groups.jsonl").find((r) => r.name.en === "Target Painter")._key;
const attrID = new Map(rows("dogmaAttributes.jsonl").map((r) => [r.name, r._key]));
const dogma = new Map(rows("typeDogma.jsonl").map((r) => [
  r._key, new Map(r.dogmaAttributes.map((a) => [a.attributeID, a.value])),
]));

for (const type of rows("types.jsonl").filter((r) => r.groupID === groupID && r.published)) {
  const a = dogma.get(type._key) || new Map();
  const of = (name) => a.get(attrID.get(name)) ?? "-";
  console.log(type.name.en.padEnd(34), `cpu ${of("cpu")}`, `optimal ${of("maxRange")}`);
}
'
```

```
Target Painter I                   cpu 20 optimal 30000
Target Painter II                  cpu 24 optimal 36000
Republic Fleet Target Painter      cpu 20 optimal 36000
```

`types.jsonl` is 144 MB and `typeDogma.jsonl` 26 MB, so a whole-file read costs a second or two and
nothing more. Filter on `published` — the unpublished half is full of `♦` placeholders and dev
items that `defineDoctrine` will refuse by name anyway.

**`_local/gameStore/data/` — the generated tables the server actually reads.** Go here to check what
the *running server* believes, which is the same data reshaped by `tools/DatabaseCreator`. The
reshaping is where the guessing happens, so the three shapes are:

- `itemTypes/data.json` is `{ source, count, types: [...] }` — a top-level **object**, not an array.
  Each entry is flat, with `name` as a **plain string** and `groupName` already resolved.
- `typeDogma/data.json` is `{ source, attributeTypesByID, effectTypesByID, typesByTypeID }`.
- Inside `typesByTypeID[typeID]`, `attributes` is an **object map** of `attributeID → value` — not
  the array the SDE uses — and the readable name of an attribute is `attributeName`, not `name`.

```bash
node -e '
const types = require("./_local/gameStore/data/itemTypes/data.json");
const dogma = require("./_local/gameStore/data/typeDogma/data.json");
const rokh = types.types.find((t) => t.name === "Rokh");
const attrs = dogma.typesByTypeID[rokh.typeID].attributes;
const byName = (n) => Object.entries(dogma.attributeTypesByID)
  .find(([, a]) => a.attributeName === n)[0];
console.log(rokh.typeID, rokh.groupName, "agility", attrs[byName("agility")]);
'
```

In code, prefer `services/inventory/itemTypeRegistry` (`resolveItemByName`, `resolveItemByTypeID`)
over either — it is what `doctrineAuthoring.itemTypeIDByName` resolves through, so it agrees with
what spawn will do. Read the JSON directly when you are answering a question, not when you are
writing a module.

## Skills are derived, not chosen

The closure of everything the hull, modules, charges and drones require is computed from the fit,
raised to a competence floor, and joined with the support skills every fit needs and no module
declares as a requirement — CPU Management, Power Grid Management, Navigation and the rest. A drone
bay adds the drone skills, because launching five drones is a Drones V question that no drone
declares.

Two things you may still say, both by name:

```js
pilotSkills: {
  floor: 5,                              // this pilot is better than the default
  extra: { "Transport Ships": 5 },       // deliberate intent beyond the requirement
}
```

`extra` **raises**; it cannot lower what the fit demands. Reach for it when the doctrine means
something stronger than "qualified" — a secure frontier transport means Transport Ships V, not the
level the hull happens to require.

An older catalog that still carries a `pilotSkills: [{ typeID, level }]` array keeps the levels it
deliberately raised and loses the rest. An entry the closure does not already contain is dropped,
which is what stops a hand-written list reintroducing a skill the fit has no use for — the Cormorant
salvager listed type 33096 as "Caldari Destroyer", and 33096 is Caldari Battlecruiser.

### The fitting skills are part of the floor, and they have to be

Weapon Upgrades, Advanced Weapon Upgrades, Shield Upgrades and Energy Grid Upgrades sit in the
support list at V beside CPU Management and Power Grid Management. They earn their place there by
being the skills that cut a module's CPU or powergrid *draw* rather than adding a capability, so no
module lists them as a requirement and the derived closure never finds them on its own.

Leaving them out is what let the two validation paths disagree about the same fit. A doctrine could
author Advanced Weapon Upgrades V, `validateDoctrine` would size the hull against a pilot who had
it, and the spawn-time derivation in `validateGovernedNpcDefinition` would drop it as a skill the
closure does not contain — 657 of 665 governed pilots had none of it, and 600 had no Energy Grid
Upgrades. The gap is worth 10% of turret powergrid, which is more than enough: eleven imported real
fits validated at authoring time and were then refused at spawn on grid by between 1.7% and 5.4%,
which is the worst shape a fault can have here, because a hull that never materialises is invisible
until somebody notices the spawns are missing.

Because the support list is the same list both paths derive from, the two now agree by construction
rather than by anyone remembering to keep them level.

## Where the real fits come from

`authority/real-fit-library-v1.json` is **generated**, and the thing it is generated from is not in
this repository. Both halves of that matter, and neither was written down anywhere but the tool's own
header until now.

**The corpus.** FitALL's `library.json`: 5,353 fits across 412 hulls, harvested from zkillboard
killmails and ESI against SDE 3396210. Real ships real players undocked in, so every slot is filled
— which is the thing no fit this tree generates for itself has ever been — and `fitData` carries the
same slot flags our `flagIDs` format uses, so a module sits in the slot its original owner used.

**The artifact is the JSON, not the corpus, and it is tracked.** `real-fit-library-v1.json` is what
the server reads, and it is committed — 2.2 MB, in commit `1fa5806`, the same arrangement and the
same reason as the imported doctrine authority beside it in
`authority/current-doctrine-authority-v2.json`, which is larger at 3.5 MB. So a fresh checkout builds
and runs with real fits and never touches the corpus; regeneration is the only thing that needs it.

Worth knowing, because it cost one session a wrong measurement: **the file was committed on the
branch carrying the hull ladder and nowhere else for a while.** A `git ls-files` run from a branch
that predated `1fa5806` reported it untracked, which was true of that branch and not of the file, and
it was filed as a bug on that basis. Check which branch you are on before concluding it is missing.

Regenerating it churns only `generatedAt` when nothing real has changed — two runs over the same
corpus are byte-identical apart from that field — so a diff that touches records means something
actually moved.

`realFitLibrary.js` tolerates the file being absent entirely, in which case every doctrine keeps its
authored fit. That is a deliberate graceful degradation and it is what makes adopting real fits
reversible one doctrine at a time — but it is also why the file being missing produces no error, only
quietly authored fits, so its absence is worth checking rather than assuming.

**Regeneration only moves one field when nothing has changed.** Two runs over the same corpus differ
solely in `generatedAt`; every fit record is byte-stable. So a diff on this file that touches records
means something real moved, which is what makes it reviewable.

**To regenerate somewhere else**, point the tool at your own copy:

```
FITALL_LIBRARY=D:\somewhere\library.json \
  node tools/with-scratch-store.js --world tools/doctrine-fit/importRealFits.js
```

The default is one machine's absolute path (`G:\Eve-SP-Lab\vendor\Elysian-FitALL V3\...`) and the
tool exits 2 with the above when it is not there, so a second machine gets told what the file is
rather than just which path was missing.

**`--report` writes nothing.** Same run, same measurements — coverage per hull and band — and no
change to the committed file. Use it to see what a corpus would buy before blessing it:

```
node tools/with-scratch-store.js --world tools/doctrine-fit/importRealFits.js --report
```

One trap worth knowing before it bites: the importer reads the catalogs to learn which hulls and
bands to cover, and the catalogs read the library the importer writes. Regenerating over a bad
library would therefore fail inside the tool that exists to replace it, so the tool sets
`REAL_FIT_LIBRARY_DISABLED=1` before requiring any of them.

## Adopting a real fit, and what the ammo does about it

`realFitLibrary.js` hands a catalog the module list of a real player fit for a hull and band, off
the corpus in `authority/real-fit-library-v1.json`. A catalog that gets nothing keeps the fit it
authored, which is what makes adopting this reversible one doctrine at a time.

The one thing that does not survive the swap on its own is the ammunition. A charge is keyed by the
name of the module it loads into — that keying **is** the `moduleFlagIDs` selector strict validation
demands — so a fit adopted under an authored selector would leave the selector naming a module the
ship no longer carries. A Caracal off a killmail mounts Rapid Light Missile Launchers where a
catalog wrote Heavy Missile Launchers.

**So the holder is found, not assumed.** Both traffic catalogs ask which module in the adopted fit
the charge actually fits, using `isChargeCompatibleWithModule`, and key the charge to that one.
Two authored keys may land on the same holder — the veteran Merlin keys the same antimatter to a
Tech I and a Tech II railgun, and a real Merlin mounts one gun — and that merges. Two *different*
charges landing on one module does not, and there is no way to honour both.

**A fit that will not take the declared ammo is declined whole.** Not patched, and never adopted
with the ammo quietly dropped, which would be a gun with nothing in it. Guessing a substitute is
how a sniper doctrine becomes a brawler without anyone deciding it should. Nine of the traffic
catalog's twenty-two ammunition-carrying doctrines decline on exactly this — mostly Caracals, whose
real fits carry rapid lights against an authored heavy missile — and they keep their generated fit.

### A role may refuse a fit that cannot do its job

`REQUIRED_GROUP_SETS_BY_ROLE` in `realFitLibrary.js` is the list of SDE item groups a role cannot
work without. A candidate lacking them is passed over for the next, and a role with nothing in the
table accepts any working fit for its hull — which is the right default. A police Caracal has no
module it must carry; it just has to be a Caracal that flies.

**The shape is AND across the entries, OR inside one.** It was a flat list tested with `.some()`
until 2026-09-01, which could only express "one of these" — right for `miner`, where a mining laser,
a strip miner or an ice harvester all count, and unable to express a role with two independent needs.
Adding a second group to a flat list *widens* the check instead of tightening it.

`mining_support` is the role that forced the change, and it is the worked example of why this table
exists at all. An Orca is a fleet booster to one player and a freight hauler to the next, so the role
requires a mining foreman burst (group 1770). That guard worked. What it did not require was a
**tractor beam** (group 650), and the adopted fits for both support hulls had none — real boosters
often do not fit one. That is not cosmetic here: `miningNpcOperations.js` resolves the module by its
SDE effect name `tractorBeamCan` and returns early when the hauler has none, so a mining wing threw
jetcans that nothing ever collected, and nothing reported it.

Of 6 `orca|elite` candidates 5 carry a burst and none a tractor beam; the same for 6 of 6
`porpoise|veteran`. So both doctrines keep their authored fits today, which carry both — and that is
the designed outcome rather than a workaround. A real booster fit that also tractors gets adopted the
moment the corpus offers one.

**If you add a requirement, expect the doctrine fit baseline to move**, and re-bless it with the
reason: `node tools/doctrine-fit/snapshotDoctrineFits.js --bless --reason "..."`.

## Adopting a catalog that already exists

**All four catalogs in the tree author by name now**, so there is no worked example of the other
thing left to copy. If you are bringing in a catalog from outside — an import, a branch written
before this — there are two ways in, and which one you want depends on whether the fits are written
out or generated.

**Fits written out, one entry each.** Convert them to `defineDoctrine`. Do not retype four hundred
names: resolve each existing number to its registry name, assert the name resolves back to the same
number, and rewrite the source from that. `itemNameByTypeID` and `itemTypeIDByName` are the pair.
`trafficDoctrineCatalog.js`'s thirty-seven fits were converted exactly this way, and the round trip
is what makes it safe to do in bulk — a name that does not come back to the number it came from is
the only thing that can go wrong, and it is checked rather than reviewed.

**Fits generated from tables**, the way `regionalTrafficDoctrineCatalog.js` builds a hundred and
fifty-two out of four empire definitions: put the names in the tables and let the generator carry
strings through. Everything downstream reads better for it — a hardpoint exception keyed on
`"Cyclone"` needs no comment saying which hull 16231 is.

**A `TYPE = { NAME: 1234 }` table** becomes `defineLazyTypes({ NAME: "Item Name" })`, which resolves
the whole table on the first constant read and reports every unresolved name together. Lazy rather
than eager for two reasons: a catalog declares its table at module scope, and resolving a hundred
names at require time is the import cost these catalogs were made lazy to avoid — and a process with
no generated static data still has to be able to load the file at all. Without a registry every
constant reads `0`, which matches the inert doctrine `defineDoctrine` returns in the same situation.

`checkTypeConstantNames(TYPE, shorthand)` still earns its place beside a name-authored table, but it
is now checking something different: that each constant's *identifier* still describes the item, so
`MINER_II` cannot quietly be paired with `"Hobgoblin II"`. A constant that is deliberate shorthand
goes in the second argument, which still pins the exact name — it says "this identifier is short for
that item", not "stop checking this one". `server/tests/doctrineAuthoring.test.js` holds the three
the industrial crew table needs.

**A catalog that arrives as a data file stays one.** `packageDoctrineCatalog.js` holds no fits at
all: it reads 416 of them out of `authority/current-doctrine-authority-v2.json` and hands each to
`finalizeDoctrine`. Prefer this to transcribing when the file is somebody else's and they are still
working on it — a later revision is then a file swap and a re-run of the sweep rather than a merge
against four hundred hand-copied fits. Three things make it safe:

- **Resolve the name, then assert their type ID matches it.** Their file carries both. Resolving
  ours and refusing a disagreement turns a rename or a renumber upstream into a load-time error
  naming both numbers, instead of a fit that quietly carries a plausible wrong item.
- **Map their vocabulary explicitly**, in a table, rather than slugging it by rule. A value the
  table has never seen should stop the load; a rule invents a subprofile the taxonomy does not
  declare and the failure surfaces much later as a package match that finds nothing.
- **Pin what you imported in a test.** The schema name, the record count and the client build, so
  swapping in a later candidate fails with the numbers side by side.
  `server/tests/packageDoctrineCatalog.test.js`.

`finalizeDoctrine(doctrine, options)` remains the entry point for a doctrine assembled as an object
rather than authored as a spec — `industrialCrewDoctrineCatalog.js` uses it, because its fits carry
a drone bay per damage profile that it builds before handing the result over. It validates and
derives exactly as `defineDoctrine` does. It is not the type-ID path any more; there is no type-ID
path.

## Spawning the thing you named

`spawnNpcBatchInSystem` takes two different resolvers, and the choice matters:

- **`profileID`** — exact. Use this whenever the caller is code holding an authored constant. A
  missing ID is `PROFILE_ID_NOT_FOUND` with the near misses ranked by shared prefix.
- **`profileQuery`** — fuzzy, for a human typing into chat. It falls back to substring matching
  across every profile in the tree — the static table alone is 5,589 rows — and returns the row if
  exactly one happens to contain the string, then falls back again to a default pool or
  `fallbackProfileID`. Given a renamed constant it spawns something else and says nothing.

Reaching for `profileQuery` from code is how the wrong ships appear on grid.

## Knowing you got it right

```bash
npm --prefix server test            # the legality sweep, about two seconds
npm --prefix server run test:world  # plus what each fit derives to, on a real scene
```

`server/tests/npcDoctrineFitIntegrity.test.js` runs every authored doctrine in the tree under strict
validation, then every governed NPC through the exact call `nativeNpcService` makes at spawn. A
doctrine you add is covered the moment its catalog is exported — you do not write a test per fit.

The sweep needs the static reference tables, which are generated and not in git; on a machine with no
generated world it says so and skips rather than passing vacuously. Generating one is
[RUNNING.md](RUNNING.md).

### A mining hull has to be able to say how big its hold is

`server/tests/miningHullCapacityAudit.test.js` is a second sweep, and it only looks at hulls that
mine — 55 of the 656, found by declared role, by mining profile, and by asking the dogma layer
whether a fitted module publishes a mining amount. It resolves each hull's cargo capacity through
the exact chain a mining cycle uses and fails on any that resolves to nothing.

That matters because an NPC miner whose hull cannot answer **mines without a hold ceiling**. Nothing
clamps it, on purpose: clamping an unknown to zero stops the miner dead, which is worse. So the hole
is closed here instead, at the point the doctrine is authored, and the runtime names the hull type
in the log once per process if one ever reaches a belt some other way.

If you add a mining doctrine and this fails, the hull publishes no `generalMiningHoldCapacity`, no
`cargoCapacity`, no fleet hangar and no registry `capacity`. That is a data problem in the hull, not
in the fit. `getNpcCargoCapacityM3ForTypeID` (`miningNpcOperations.js`) is the resolution chain.

### Proving a refactor changed no ship

Legality is not the guarantee a refactor needs. A fit can change completely and stay legal, so
"every one of the 656 doctrines still flies what it flew" is a separate question with its own
baseline: `server/tests/fixtures/doctrineFits.json`, one entry per doctrine, holding the hull,
modules and their slots, ammo and which modules it loads into, drones, defence flights and the
pilot's derived skills. `server/tests/doctrineFitSnapshot.test.js` fails when one moves.

```bash
node tools/doctrine-fit/snapshotDoctrineFits.js                        # what changed, in fit terms
node tools/doctrine-fit/snapshotDoctrineFits.js --bless --reason "…"   # accept it
```

A metadata field appearing or disappearing is reported and does not fail — a doctrine gaining a
`heritage` key is not a doctrine flying a different ship.

`--reason` is required, and it is the point rather than a formality: the sentence lands in the
baseline file, so `git log -p` shows the ships that moved beside the reason given for moving them.
Take the baseline **before** the refactor, not after.

## What does this fit actually reach

Legal is not the same as intended, and for a hull in a fleet the gap has a specific shape: the
fleet movement doctrine reads a hull's **role off its fitted guns**, so the charge you picked
decides whether the ship holds a back line or closes to orbit. Nothing about that decision is
written on the doctrine, and a charge swap can re-role a whole fleet with every test still green.

```bash
node server/scripts/reportDoctrineReach.js
node server/scripts/reportDoctrineReach.js --profile alliance_war_mixed_caldari_bs_sniper
```

```
alliance_war_mixed_amarr_bs_sniper    Apocalypse  sniper   reach  111.0 km  optimal  95.0 km  margin  +81.0 km  band 94.4 km-111.0 km
alliance_war_mixed_caldari_bs_sniper  Rokh        sniper   reach   50.1 km  optimal  28.5 km  margin  +20.1 km  band 42.6 km-50.1 km
alliance_war_line_phoenix             Phoenix     brawler  reach   26.1 km  optimal   0.0 km  margin   -3.9 km  band 11.7 km-24.8 km
```

Read it as four questions:

- **`reach`** is what the doctrine classifies on — `optimal + falloff` for a turret, approximate
  range for a missile — median across the hull's weapons.
- **`optimal`** is the first weapon's optimal alone, and it is there because the two numbers can
  disagree badly. The Rokh above is a sniper on 50 km of reach while its guns are only accurate to
  28.5 km, because Antimatter L is the *shortest*-ranged large rail charge and halves a 51.8 km
  base optimal. It clears the 30 km sniper threshold on falloff.
- **`margin`** is signed distance from `SNIPER_RANGE_THRESHOLD_METERS` (30 km). The Phoenix at
  −3.9 km is one ammo change from flying a battle line instead of a melee.
- **`band`** is the orbit band the role then hands the hull.

`--catalog package` walks the 416 imported doctrine packages instead, and `--catalog all` walks
both. With 416 profiles the per-line output is not the answer, so `--summary` prints the role
histogram:

```bash
node server/scripts/reportDoctrineReach.js --catalog package --summary
```

```
profiles measured: 416
  brawler              323
  tackle               56
  sniper               21
  logi                 16
```

**That measurement corrects a reading of the same catalog made from module names alone.** No
imported fit mounts a long-range *turret* — no artillery, no beam laser, and the five railgun fits
all load Antimatter S — which is what "416 brawlers" was counted from. But 21 of them come out as
snipers anyway, all Caldari and Guristas missile boats reaching 30–72 km, because a missile's
approximate range is not its launcher's optimal. The imported population has a back line; it is
flown by missiles rather than by guns. Counting weapon names is not the same measurement as
spawning the hull, and only the second one decides what happens on grid.

It spawns one of each doctrine into a real scene, because reach only exists once the
hull does: it comes off the dogma of a fitted module with its charge in it, through the pilot's
derived skills and the hull's own bonuses. No client, no TCP, game server stopped, needs a
generated world.

`server/tests/npcDoctrineFitIntegrity.test.js` asserts the same numbers for every doctrine whose ID
declares a role, so a charge change that flips one fails in a test run rather than on grid — in the
**world lane**, since it needs the same real scene this script does:
`npm --prefix server run test:world`. The fast lane skips it and says so. The shared machinery is
`server/src/_secondary/allianceAi/fleetReachReport.js`.

**Logi and tackle have no margin, and the report says `n/a` rather than zero.** Neither is decided
by range: a logi is a logi because it carries a remote rep, a tackler because it carries a point on
a hull light enough to chase. What can silently break those two is the *module* leaving the fit — a
CPU squeeze that drops a scrambler leaves a wing that reads as brawlers and flies the melee. That is
what `node server/scripts/verifyAllianceRoleAi.js` checks, hull by hull, on a real grid.

## Strict validation, and opting out

Strict is the default. `strictFitValidation: false` on a doctrine's governance block turns off the
charge selector, defence flight, pilot skill and skill-name checks — it exists for a deliberate case
and has to be written down, because it used to be the other way round and exactly one catalog in the
tree had opted in.

The error codes are their own documentation: every refusal is `NPC_DOCTRINE_*` and carries the
doctrine ID plus the numbers that failed. `npcDoctrineGovernance.js` is where they are raised.

## Two refusals that mean something other than what they say

Both of these reject fits that are perfectly ordinary, and both name a cause that is not the real
one. Between them they rejected 259 of the 416 imported doctrine packages before either was
understood, and every one of those fits turned out to be fine.

**`NPC_DOCTRINE_CPU_EXCEEDED` and `NPC_DOCTRINE_POWER_EXCEEDED` — a fit is sized against its
pilot, not against its hull.** `validateDoctrine` builds a `pilotSkillMap` from the doctrine's own
`pilotSkills` and passes it to `buildShipResourceState`, so CPU and powergrid *capacity* moves with
the pilot's skills — the hull's printed number is what a pilot with nothing trained gets.
Validating a legal fit with no skills supplied therefore fails on electrics, and the message reads
"this fit is too heavy" when it means "this pilot cannot fly it yet". A Buzzard wanting 18.75 GJ of
a 15 GJ hull is not overfitted; it is a Power Grid Management V pilot. If you are validating a
doctrine by hand — a probe, a conversion script, an import — supply the skills, or you will
measure the wrong thing and believe it. The map is built at `npcDoctrineGovernance.js:970` and
handed to `buildShipResourceState` at `:979`. Supply them by calling `derivePilotSkills`, which is
the pilot the spawn check will build; composing a list of your own is how a probe comes to agree
with itself and disagree with the spawner.

**`NPC_DOCTRINE_MULTIPLE_CHARGES_PER_MODULE` — a charge selects its module on `moduleFlagIDs`, and
you probably wrote `flagIDs`.** `flagIDs` is the *module* spec's key for which slots it occupies;
a charge names the slots it loads into with `moduleFlagIDs`, or `moduleFlagID` when there is
exactly one, or `moduleTypeIDs` when the type is enough to be unambiguous. A charge row carrying
none of them is matched against **every** compatible module on the hull, so two ammunition rows on
a hull with two launcher groups each claim both groups and collide. The message reads "you loaded
two charges into one launcher" and means "you forgot the selector". The pairing is otherwise only
discoverable by reading the two `normalizePositiveIntSelector` calls at
`npcDoctrineGovernance.js:685-693` against the module reader at `:346-352`.

Authoring through `defineDoctrine` cannot hit the second one — `charges` is keyed by module name
there and the selector is generated from the fit. It is the object path, `finalizeDoctrine`, where
a hand-built charge row can arrive without one.

## Multi-role miners

Issue #252 follows the owner's ten decisions of 3 October 2026. Tier selects the primary hull
and equipment: entry uses Venture, competent Retriever, experienced Skiff, specialist Mackinaw
(owner, 5 October). Saved Hulks keep their v1 ore/ice/gas profiles until loss; replacements use
the Mackinaw v2 profiles. Every v2 variant is authored by item name and strictly validated.
The name-authored catalog is `server/src/space/npc/governance/multiRoleMiningDoctrineCatalog.js`.
Every miner trains the union of its ore, ice and gas requirements, including hull prerequisites.
Venture supports gas scoops but cannot use ice harvesters. Barges use gas harvesters. The local
doctrine fixture covers skills, slots, CPU and powergrid for every variant.

The pilot keeps one issued ship and two complete ore spares. An ice or gas set is only the
equipment missing from its ore fit; shared tanks, rigs and drones are reused. New eligible pilot
slots receive one of each usable set. Existing pilots receive the same equipment once through
permanent `pilot-mining-kit:v1:<actorID>:<family>` receipts. Losses, retirement, employer changes
and population resets do not refill those receipts. The ice and gas sets include no hulls, minerals or other materials. All nine factions have the named equipment recipes and dormant-fit production permissions.
In the combined #261/#262 build, T1 recipes keep permanent authority; T2 recipes require
finite invented copies under [the exotic production policy](EXOTIC-MATERIALS.md).

A whole wing, including its Porpoise or Orca, refits only at its actual home berth with empty
holds and no travelling or competing task. Missing equipment refuses the whole switch. The saved
refit intent returns each original issued package and issues its replacement atomically, then
checkpoints the new actors before clearing the intent. The same hull returns and is issued again;
a restart reuses the same tokens. Damage and spent equipment must be repaired/rearmed first.

Before an ore departure the wing returns to its ore fit at home. There is no switched-wing cap.
An existing above-entry miner flying a hull other than its tier ship is the one exception to the
no-hulls rule: the owner's 4 October decision gives it one free barge of its tier, fitted as its
normal ore fit, credited at its home station beside the ice and gas sets under the permanent receipt
`pilot-mining-barge:v1:<actorID>` (authority `living-universe-mining-barges`, `grantMiningBarges`
in `_secondary/multiRoleMiningBarges.js`). The same frozen cohort, retirement and replacement rules
apply: a retiring pilot waits, a retirement's replacement identity is never granted one, and pilots
already in their tier ship, retained Hulk pilots, entry-tier pilots and new worlds receive nothing.
The ordinary ore refit swaps the old hull for the tier ship at the next ore departure at home;
the returned Venture or older barge stays in home stock as a spare. The receipt is unchanged
for pilots granted a ship before this update. Later losses and any pilot without a receipt wait
for a factory-built barge. Freight and stock audits protect two ore
spares, inactive ice/gas sets and the ore equipment needed to switch back.

A miner or support pilot killed in an alternate fit clones at its frozen home and boards a
finite ore replacement. If the original task is still active it refits and travels to rejoin;
if the wing is returning, it waits at home and joins the next departure there. Ordinary ore
casualty rules remain unchanged. Gas trips use the same home fit/recovery owners and the
existing finite deposits. A gas pilot starts a fresh full cycle after rejoining;
required-crew fallback and its return journey produce no gas. Current production recipes need no gas, so automatic gas dispatch
stays idle. [Gas harvesting and custody](GAS-SITES.md#discovery-and-harvesting).
