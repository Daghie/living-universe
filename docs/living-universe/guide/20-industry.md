# Industry

How NPC factions make the ships, fittings, ammo and drones their pilots fly. Nothing appears from nowhere: goods come from materials, workers, and time.

For files and code, see the [technical page](../technical/20-industry.md).

## How it plays

**What gets built.** Each faction builds what its own pilots actually use, plus the parts those recipes need. A replacement order can ask for something extra. Routine building pauses once a shelf is about 70% full. Replacement orders can keep going past that. When build to order is on, a player buy order can also start a build, but only after the faction's own lines, and the last free job slot is kept for a waiting customer line.

**Where it happens.** A job needs an approved workplace, a Manufacturer worker and a free job slot. Materials must be at that factory. If the faction owns stock in another station, a hauler has to bring it first. Stock elsewhere does not count.

**Who builds what.**

| Faction | Examples of hulls it can supply |
| --- | --- |
| Amarr | Punisher and Amarr lines, Navy hulls when allowed |
| Caldari | Caracal and Caldari lines, Navy hulls when allowed |
| Gallente | Thorax and Gallente lines, Navy hulls when allowed |
| Minmatar | Rifter and Minmatar lines, Fleet hulls when allowed |
| Angel Cartel | Dramiel, Cynabal, Khizriel, Machariel |
| Blood Raiders | Cruor, Ashimmu, Bhaalgorn |
| Guristas | Worm, Gila, Alligator, Rattlesnake |
| Sansha's Nation | Succubus, Phantasm, Nightmare |
| Serpentis | Daredevil, Vigilant, Vindicator |

These are examples of what can be built, not a promise that each one is flying today. Factions normally build their own race's ships. A checked pilot fit can allow another race's ship. Pirate hulls stay with their own pirate faction in null-sec space.

**Refining.** Ore and moon ore are refined at the station where they are stored. Factory shortages go first, then other delivered ore. Minerals made for another factory can be held for it while a hauler comes.

**Materials.**
- Normal equipment uses its usual minerals, salvage or planet goods.
- Named fittings with no suitable blueprint use a special faction recipe.
- Advanced goods use simpler substitute recipes.
- A missing ingredient leaves the job waiting.

**Pirate hulls.** They use a permanent recipe of Tritanium, Pyerite, Mexallon and the faction's own NET Resonator. They need no invention and no original blueprint.

**Tech 2 goods.** These need limited research copies.
1. A researcher makes a basic copy if none is free, and the copying must be paid for first.
2. An invention attempt uses one run of that copy, datacores, and sometimes a decryptor.
3. Success gives an advanced copy. Failure loses the inputs. Restarting the server cannot change the result of an attempt.

Researchers can prepare copies before materials arrive. Ready building starts first, then invention, then copying.

**Premium ships.** Only about 10% of a faction's pilots are allowed premium hulls, plus one fitted spare. Pilots who already fly one still get replacements, even if the faction is over that limit.

**Planets.** Two or three "planetary operator" pilots per faction keep flying their normal routes while planet production runs in the background. Goods stay on the planet until a real hauler collects them. No colony is visible, and a pickup at the same station just holds a docked hauler for 6 minutes. Production stops when storage is full, so a long absence does not pile up unlimited goods. Each lane holds at most 1,000 m³ and produces every 10 minutes. At most 24 pickups are open at once, with 2 new pickup offers per pass. Operators can use planets up to 2 jumps outside their territory. Goods above the hub's target are also hauled to the hub, up to 3 times the target. Pirates use planets along their corridors, up to 48 systems per faction.

**Exotic supplies.** Datacores, decryptors, NET Resonators and relic salvage build up slowly at a faction's source base, and only while the server is online. They then have to be hauled to the place that uses them. Stock stops growing at 28 days of use. Datacores are made at 10 times the base rate (`livingEconomyDatacoreSupplyMultiplier`, default 10; 6 before 6 Dec 2026): 80 a day for a faction of 1,000 pilots. Supply is reviewed every 5 minutes, and one review pays at most 1 hour of online time, so a long stall is never paid out in one lump.

**Salvage.** Fights can leave wrecks. A salvage fleet flies a real journey, recovers what it can, and carries up to 225 m³ home. If the fleet dies on the way back, the salvage is lost. Each faction also gets one finite starting stock of salvage, which never refills.

**Why a factory seems idle.** Often it is just waiting, not broken:
- Materials or a hauler have not arrived.
- Copying is unpaid, or invention failed.
- All workers are busy.
- The shelf is already full enough.

## Since 1.0.2

- A faction factory no longer treats the spare ships of the pilots living at its station as its own shelf stock. It builds those spares up first and then keeps extra to send to other bases. This mainly helps pirate factions that had stopped building.
- A refinery run that was set aside after its ore was taken is checked at the next server start, and minerals that are clearly owed are paid. LU Monitor shows how many are set aside or overdue.
- Some of a factory's new spare modules can appear on the market instead of being hauled to another base.

## Build times

Base times for one run. Better skills, efficient blueprints, wartime demand and settings all change them. Skills alone can cut building time to 55% at best.

| Product | Main materials | Base time |
| --- | --- | --- |
| Punisher, Rifter | 32,000 Tritanium, 6,000 Pyerite, 2,500 Mexallon, 500 Isogen | 1 h 40 min |
| Caracal, Thorax | 540,000 Tritanium, 180,000 Pyerite, 36,000 Mexallon, plus smaller amounts of Isogen, Nocxium, Zydrine and Megacyte | 3 h 20 min |
| Dramiel | 143,594 Tritanium, 12,109 Pyerite, 2,008 Mexallon, 20 Angel NET Resonators | 30 min |
| Small Cargohold Optimization I (rig) | Salvage parts | 25 min |
| Nanite Repair Paste (10) | Planet goods | 5 min |
| Hornet II | Invented copy plus advanced materials | 5 min, after copying and invention |

## Compared with real EVE

**Same**
- Ore becomes minerals, and minerals become ships and equipment.
- Blueprint copies and invention lead to advanced goods.
- Hauling links separated supplies and factories.
- Lost ships leave salvage and create demand for replacements.

**Different**
- NPC factions run their own supply economy. In real EVE almost everything is player-made.
- Advanced goods use simplified recipes.
- Permanent pirate recipes need no blueprint.
- Exotic materials build up at faction bases.
- Planet production is a background calculation, separate from the player colony system.
- Refining uses station yield and two general skills, capped at 90%. Ore-specific skills do not apply.

**Missing**
- Not every EVE blueprint or product is covered.
- No full reaction and advanced-component chain for NPCs.

## Numbers

| What | Value |
| --- | --- |
| Economy check | every 15 seconds (planning, not build time) |
| Most industry jobs at once | 320 across the whole galaxy |
| New jobs per check | 24, up to 2.5× under wartime demand (100 at most) |
| Wait before restarting the same product at a station | 120 seconds, down to 30 under demand |
| Replacement hull lines per station and product | 3, up to 8 under demand |
| Wartime build speed | as little as 10% of normal time, for demand orders only |
| Worker job slots by skill level | entry 2, competent 7, experienced 9, specialist 10, in separate build and research pools |
| Refining | 8 conversions per check, 90% best yield |
| Planet operators | 2 per faction, 5 planets each, 2 production lanes per planet |
| Starting salvage | 60 types, 5,000 of each per faction, one time only |
| Salvage fleets | 6 new jobs per pass, 48 active, sites expire after 7 days |
| Pirate NET Resonators per hull | frigate 20, cruiser 60, battlecruiser 100, battleship 160 |
| Exotic supply cover | stops at 28 days of use |
| Datacore supply | 80 a day at 1,000 pilots (10 times the base rate, `livingEconomyDatacoreSupplyMultiplier`; was 6 times, 48 a day) |
| Planet lane storage | 1,000 m³ per lane, produced every 10 minutes |
| Planet pickups | 24 open, 2 new offers per pass |

## Known gaps

- Advanced goods cost less complexity than real EVE, because the full chain is not required.
- Five drones (Acolyte II, Hornet II, Infiltrator II, Valkyrie II, Vespa II) use a fallback material recipe. They are not free.
- A salvage fleet leaves behind anything beyond its 225 m³ and does not return for more.
- Full planet storage throws away further production.
- Detailed job history ages out after about 24 hours, though daily totals last longer.

## Not confirmed

**Unverified:** real production speed under real demand, how it looks in the client, and the settings or stock in any installed world. This page comes from reading the code only. Second-pass tests ran on 6 Nov 2026 on the code under test, as documentation evidence only. The invention tests passed, but only on the factions' invention path with fixture stock, so they do not show the numbers of a real world.

## See also

- [Factions and territory](10-factions-and-territory.md)
- [AI pilots and corporations](11-ai-pilots-and-corporations.md)
- [Real EVE primer](00-EVE-Online-primer.md)
