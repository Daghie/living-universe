# Fitting

What AI pilots carry, how the ship and fit get chosen, and what happens when equipment runs out.

For files and code, see the [technical page](../technical/24-fitting-and-skills.md).

## How it plays

**A ship comes with a job.** In a fresh LU world, a pilot's faction, job and experience pick a hull and a complete fit, with guns, tank, propulsion, ammo and drones. Existing worlds can keep older fleet arrangements, so an update does not change every ship already flying.

**Experience changes the hull.** Pilots have one of four grades: entry, competent, experienced or specialist. The combat line looks like this:

| Faction | Entry | Competent | Experienced | Specialist | Typical equipment |
| --- | --- | --- | --- | --- | --- |
| Amarr | Coercer | Omen | Harbinger | Harbinger Navy Issue | Pulse lasers, armor repair, heat sinks |
| Caldari | Corax | Caracal | Drake | Drake Navy Issue | Missiles, shield tank, ballistic controls |
| Gallente | Catalyst | Thorax | Brutix | Brutix Navy Issue | Blasters, armor repair, tackle |
| Minmatar | Thrasher | Rupture | Hurricane | Hurricane Fleet Issue | Projectile weapons, chosen per hull |

**Different jobs carry different tools.** These are examples. Not every ship of a class is identical.

| Job | What it carries |
| --- | --- |
| Close tackle frigate | Afterburner, warp scrambler, tank, usually a web |
| Line cruiser or battlecruiser | Hull-sized weapons, damage modules, propulsion and tank |
| Heavy security ship | Battleship weapons and tank, such as an Apocalypse with large pulse lasers and drones |
| Logistics ship | Remote repairers and capacitor support |
| Ore miner | Venture lasers, Retriever strip miners, Covetor and Hulk modulated strip miners with crystals. Barges can carry mining and defense drones. |
| Mining support | Command bursts, tank, support gear |
| Hauler | Cargo and tank equipment |
| Salvager | Salvagers, tractor beams, propulsion, cargo room |
| Capital line ship | Capital weapons and tank |
| Replacement pilot's capsule | Nothing |
| Imperial procession | Tank only, with no weapons |

**Ammo matches the weapon.** Missiles, hybrid charges and laser crystals are chosen for the fitted gun, and the loaded rounds come out of stock. A miner picks a crystal of its existing grade that suits the ore. If none fits, it mines with no crystal at the normal yield.

**Drones.** Some fits carry combat drones alongside guns. Others carry mining drones plus a defense flight. A defense flight has at most 5 drones, and is limited by what is in the bay, the ship's bandwidth and the pilot's skill. Small drones go after frigates and destroyers, medium drones after cruisers and battlecruisers, heavy drones after battleships and capitals. A hired crew's defence drones also match the pirate's damage type (EM, thermal, kinetic or explosive). By default a crew can have at most 20 defence drones out at once.

**When equipment runs out.** The employer must issue the hull, modules and loaded ammo. If something required is missing:
- The pilot stays docked, or
- An approved cheaper fit is issued, or
- A pilot drops to the next lower ship without losing their grade.

After an update, a pilot who lost their fit to an LU rebuild error, not a real loss, gets a one-time fit correction, once per pilot slot. Pilots with a recorded real loss use the normal replacement rules. Drones are the exception, since a ship can leave with fewer drones or none. Empty shelves do not refill themselves.

**Waiting.** A flight waiting for equipment checks again every 5 minutes. A surviving ship may wait for ammo. A home repair adds a 5-minute wait when damage needs fixing.

**Refits happen at home.** Mining wings change gear at their home station, docked with empty holds. The new kit must be in stock, and old gear goes back as new gear comes out. Hulls stay the same, and a Venture has no ice version. A wing tackler whose faction has no warp scrambler in stock does not wait. It flies its rung's ordinary disruptor fit, and is offered the scrambler fit again the next time the ladder may move it. So in a new world with empty scrambler shelves you will see disruptor tackle, and it can correct itself once scramblers arrive. Older wings can gain a tackle refit at startup or on their first return home. If stock is short then, they keep the current fit until the next server start, even if stock arrives later.

**Your own fitting window.** Open the Fitting window, then Hulls & Fits, then Community Fittings. This read-only list of up to 411 shipped player fits is separate from what AI pilots fly. Your personal, corporation and alliance saved fits work as normal. Saving a fit does not prove you can use it. Skills, slots, CPU and power are still checked.

## Compared with real EVE

**Same**
- High, mid and low slots, rigs, CPU and power all limit fits, and guns need matching ammo.
- Ships have distinct roles in fighting, tackle, logistics, mining and transport.
- Drones have bay, bandwidth and skill limits.

**Different**
- AI ship choice follows fixed tables of faction, job and grade.
- A corporation or faction issues AI equipment, instead of pilots buying it.
- AI ships may leave without drones, but never without required hulls, modules and ammo.
- The Imperial procession carries tank-only fits as a showpiece.

**Missing or not proven**
- A fit that saves correctly is not proven to behave exactly as on the live game.

## Numbers

| What | Value |
| --- | --- |
| Drones in a normal defense flight | 5 at most |
| Hired-crew defence drones out at once | 20 by default |
| Retry for a flight waiting on stock | 5 minutes |
| Home repair wait | 5 minutes |
| Spare sets the stock planner aims for | 2 |
| Basic-grade fits | no Tech 2 modules |
| Veteran fits | Tech 2 modules: small hull 1, medium 2, large 3, other 1 |
| Elite and named fits | no practical Tech 2 limit |
| Your saved fits | 500 personal, 600 corporation, 600 alliance |
| Fit name and description | 50 and 500 characters |

## Known gaps

- **Stuck on the ordinary fit:** an older wing whose tackle refit found no stock keeps its ordinary fit until the next server start.

## Not confirmed

**Unverified:** the settings in any installed world and what a running client shows. This page comes from reading the code only, and no tests were run for it.

## See also

- [Skills and training](25-skills-and-training.md)
- [Mining](21-mining.md)
- [Industry](20-industry.md)
- [Real EVE primer](00-EVE-Online-primer.md)
