# Every ship, fit and dropped item written by name, 2026-08-28

`bf48d1f`, `8a19cbf`, `6d5134f`. A one-day campaign to get hand-typed type IDs out of the
governance directory before the doctrine-package import lands 416 more fits.

[SHIP-DOCTRINES.md](../SHIP-DOCTRINES.md) is authoritative for **how to author a doctrine** and is
the document to read before writing one. This page is only what was wrong beforehand and what was
checked on the way through.

## 201 of 240 fits were bare type IDs

A wrong number was caught only if it made the fit *illegal* — and a cruiser carrying frigate guns is
legal. All four catalogs author by item name now, resolved against the registry as they load.

Three numbers turned out to be read under a name they did not have. Forty hand-typed pilot skill IDs
went too; nothing had read them since the skill closure became derived.

**No ship in space changed.** Every one of the 240 fits was checked to fit the same hull with the
same modules, ammo, drones and pilot skills as before.

## Loot tables and cargo profiles were the last holdouts

The traffic catalog's three loot tables and six cargo profiles still named nine items as bare
numbers. Both resolve through the registry at first read now, and a name that does not exist stops
the load with the name in the message.

Unlike a fit, **no validator has an opinion about a loot type ID** — a wrong one just puts the wrong
item in a wreck — which is why the conversion mattered more here than the count suggests. All
eighteen entries were compared against the numbers they replaced and they match. 2 new tests.

## A role was three tables in two files

The one holding titles was missing `mining_support`, so every mining support pilot in the world was
an "Independent Capsuleer".

Roles are declared once now — title, capabilities, ship name suffix, whether it shoots back, its
tier and its subprofile — and a doctrine whose role or subprofile is not in that declaration refuses
to load. Pilots already in a world keep the title they were given; new ones get the right one.

## Fits were validated only when a test remembered to look

189 of 240 doctrines went through an authoring path that never called the fit validator, and the
sweep that did check them held its own hardcoded list of four catalogs.

Both authoring paths validate at load now, catalogs are registered in one place that the sweep
iterates, and **a catalog file nobody registered fails a test**. A misspelled field on a doctrine is
a load-time error rather than a stray key nothing reads.

## Two costs the conversion paid off on the way

**Requiring the NPC tables no longer builds four hundred fits first.** The traffic, regional and
industrial catalogs resolved every item name and validated every fit at import — about 640 ms
charged to anything that merely touched NPC data. They build on first read now, the way the alliance
war catalog already did. Nothing changes for a running server, which reads them immediately either
way.

**Reading a catalog without generated static data no longer throws.** `defineDoctrine` resolved its
hull name whether or not there was a registry to resolve it against, so any process without
generated tables died on the first hull. In the verify suite's database-less runs that was `no
published item named "Rokh"` twenty times in two seconds — once per abyssal maintenance tick, each
one a tick that did no work. Without a registry the doctrine now comes back **inert**: hull name
kept, nothing claimed to have resolved, which is the contract `derivePilotSkills` and
`finalizeDoctrine` already kept. Fleet metadata is still checked.

## The two ambient convoy hulls stay numbers, and a test says why

The last two hand-typed type IDs below `npc/` are in `ambientTrafficNpcCatalog.js`, and converting
them turned out to be the wrong answer. 10826 is "Hauler" and 10999 is "Convoy Escort": CCP's own
convoy entities, category 11, groups Convoy and Convoy Drone, and **both `published: false`**.

`itemTypeIDByName` refuses an unpublished row with "not something to fly". That rule is the reason
the tree carries no `♦ Caracal` placeholder in a real fit, and it is exactly right for a doctrine.
It is exactly wrong for an ambient prop with no fitting on it — the two profiles have declared
`hardwareFamily: "sdeEntityNpc"` since they were written, which is the same statement made a
different way. Authoring these by name would have meant weakening the rule that protects the other
650 fits in order to spell two props.

So the guarantee comes from the other direction. `AMBIENT_TRAFFIC_TYPE_NAMES` pins each constant to
the item its number must resolve to, and `ambientTrafficTypes.test.js` runs the same
`checkTypeConstantNames` the industrial crew `TYPE` table uses. Both constants are named for the
convoy role rather than for the hull, so both need a pinned name; the pin still asserts the exact
item, so it says "this constant is that item" rather than "stop checking this one". A second case
asserts the pin map and the constant table name the same set, because a pin nothing points at is a
pin that has quietly stopped checking anything.

## What is still open

**Nothing tells a doctrine author that a fit is validated against its pilot's skills**, so a legal
fit reads as too heavy (`2026-08-29-nothing-says-a-doctrine-is-validated-against-its-pilot`).

**All 416 of Dhaginator's doctrine packages are named in our registry and legal in our validator,
and none of them are imported** (`2026-08-29-import-the-416-doctrine-packages`).
