# Mining

How AI miners find ore, ice, moon ore and gas, and what happens when a site runs out.

For files and code, see the [technical page](../technical/21-mining.md).

## How it plays

**Waiting to go.** A mining wing stays docked until it has ships, equipment, a destination and work. If another wing is already on the belt, it can stay docked. If an order is booked for its next return, it finishes and unloads its current trip first.

**What they mine.** Ordinary miners work belts in their home area. With no order for a specific ore, they pick the most valuable ore per unit of hold space. A specific order takes priority.

| Space | Ore on offer |
| --- | --- |
| High-sec | Basic ores |
| Low-sec | Basic plus mid-level ores |
| LU's enriched low-sec corridors | The first 4 systems of each of 19 regions (at most 76) also get advanced ores and Mercoxit in their belts, with the setting off or on. With `livingEconomyEmpireDeepOresEnabled`, also Arkonor and Bistot in those belts, and the empires may mine them. The setting is on by default, so low-sec corridor belts generated after it is on carry Arkonor and Bistot; belts generated earlier keep their ore. Arkonor and Bistot anomalies exist only in null-sec |

**Ships and gear.** Barges, exhumers and support ships use their fitted equipment and pilot skills. Hold size and the rock's remaining ore limit each cycle. Crystal miners load a crystal matching the ore, or run without one if none fits. Changing to a different kind of work means the whole wing refits at home from available equipment. Ventures can mine ore and gas, but not ice.

**Mercoxit needs deep-core gear.** With `livingEconomyDeepCoreMercoxitEnabled` (on by default), an LU faction miner mines Mercoxit only with a deep-core module, as in the game.
- Entry pilots (Venture, two Miner I) cannot mine Mercoxit.
- Competent pilots (Retriever, Procurer) fly one Modulated Deep Core Strip Miner II and one Strip Miner I. On Mercoxit only the deep-core strip miner runs; on other ore both do.
- Experienced and specialist pilots (Covetor, Hulk, Skiff, Mackinaw) fly one Modulated Deep Core Strip Miner II and one Modulated Strip Miner II. The deep-core module mines a third less ordinary ore per cycle than a Modulated Strip Miner II.
- A wing with no deep-core module is not given a Mercoxit order; another wing is asked. Mining drones never mine Mercoxit.
- Factions build the module themselves: they copy their Strip Miner I blueprint and invent the Modulated Deep Core Strip Miner II from the copy with datacores and a chance of success.
- No ready-made Modulated Deep Core Strip Miner II blueprint is handed out; the factions build it the normal way (copy, invention, build). More datacores now arrive (the supply multiplier default is 10, was 6), pilots waiting for this module are fed first, and freight may lend a station's spare units to a pilot who waits for one (freight lends spare stock like this for any replacement, not only this module). Each faction is credited 5 Deep Core Strip Miners at its lowest-numbered miner base and one Strip Miner I blueprint (type 12109) at its industry station, once; on a new world the 12109 blueprint comes with each corporation's starting library instead.
- **Far ore anomalies (batch 3).** A faction miner can fly to an ore anomaly up to 15 jumps away in its own faction's high-sec space. It goes only when the ore is short at its factories, the trip pays better per hour than its home belt (travel included), the anomaly still holds enough ore, and every system on the route is safe. At most 8 such trips per faction run at once. Before it leaves it checks the site again; if the site is gone, empty or taken, it mines at home instead.
- Player corporation miners need the skill and module to mine Mercoxit, load the right crystal for Bistot and Arkonor, and remember belts that were mined out.
- The rule follows the game's own data: any ore that needs the Deep Core Mining skill is gated, not only Mercoxit (Zuthrine is one). No LU doctrine, belt plan or ore target lists Zuthrine today.
- Players, hired crews and player-corporation pilots are not affected. With the setting off, any LU miner mines Mercoxit, as before.
- A miner already holding a ship when this arrives is not grounded: its ship, issued with the old mining modules, may still depart and work (in space it flies the current fit, as for any doctrine change). The stock record changes to the new fit when it is next re-issued a ship, and a re-issue waits on supply until the module is in stock. To start that stock, every LU faction is given five Modulated Deep Core Strip Miner IIs once (a saved marker keeps it from repeating on restart), placed at that faction's lowest-numbered miner base; other bases wait for freight or invention, which builds more. The module's bill equals the Modulated Strip Miner II's. Moving competent miners from the civilian to the veteran equipment band changes only which fit the validator admits, not who is assigned or how many there are (those follow skill tier).

**Out of sight.** Miners keep working when nobody is watching.
- When watched, they are real ships with real targeting, lasers, drones and cargo.
- When unwatched, the same cycle math and the same finite rocks apply.

Mining waste leaves the rock but does not reach the hold. A full miner may wait while the others fill up.

**When a site runs out.**
1. The wing looks for another free, suitable site in the same system.
2. It then searches permitted nearby systems, keeping its cargo and trip.
3. If nothing works, it goes home with a partial load.

Moving to a new site does not reset the trip's deadline.

**Delivering.** Ore only counts once it reaches the agreed station. By default a small order does not cut a trip short, so a wing can fill its holds and deliver more than was asked. With `miningMissionsStopAtOrderedAmount` on, an empire order wing heads home once it holds the ordered amount. A finished order stays on LU Monitor's Requests list for 24 hours with the units it delivered. If a requested rich ore cannot be found, the order can switch once to the plain grade, and mineral orders adjust the amount to keep the refined yield the same.

**What creates work.** Factory shortages and reserve shortages. A factory problem normally has to last 10 minutes before it raises mining demand, and failed demand waits before trying again. A corporation raises at most 4 new mining demands per economy pulse, one ore each, so many shortages are served one by one. Changing a reserve target creates work, but adds no minerals.

**Empire expeditions.** Empires can send supplied wings with escorts into permitted low-sec corridors. Moon-ore trips can also use permitted null-sec.
- Ordinary low-sec trips have a 3-hour limit.
- When requests have been quiet for a while, an empire can run up to 8 idle expeditions at once, each up to 5 jumps away (`livingEconomyLowsecIdleExpeditions`, 1 to 8, default 8; it was 1). Together with the 4 request trips that makes up to 12 low-sec trips. An idle trip goes only where a station shelf is missing ore, or to the deep-ore lane; the setting never moves a high-sec duty flight. Only the four empire factions do this. It is checked once a minute, and only after 5 minutes without ore requests. After a server start it waits the same 5 minutes.
- Miners prefer safer systems. A system stays "dangerous" for 30 minutes after an attack. If every option stays dangerous for 2 hours, the one attacked longest ago becomes usable.
- Fleeing, hiding and flying back to the site earn nothing.

**Pirate miners.** Pirates mine too. They check their faction's shortages first, and may mine ordinary home sources without an escort. Corridor supply trips normally need an escort, and moon trips always do. Losing a required escort ends the trip. Their ore goes to real stations and is really refined. Since b21 pirates get no ISK straight from mined ore; it only becomes money through a real market sale.

**Ice.** An ice order picks a field with enough uncommitted ice, a capable supplied wing, and a permitted route home. Required ice trips may cross empire borders, but pirates stay in low-sec and null-sec. Trips have a 6-hour limit. A completed field is replaced after 6 hours.

**Moon ore in belts.** LU places sparse moon rocks in ordinary belts. About 3 belts in 10 have any. An occupied belt has two rocks, and each holds half the belt's limit (4,000 m³ in high-sec and null-sec, 2,000 m³ in low-sec), at 10 m³ per unit. Both must be emptied before a 24-hour renewal starts, and partly mined rocks do not start it. Server downtime counts toward those hours. Player moon-mining at refineries is separate and still works its own way.

**Curse ore sites.** Angel home systems in Curse have public, finite ore anomalies, 3 to 12 per system. The first mining of a site starts a 24-hour replacement clock. An untouched site never expires under this rule. This clock uses real time, so time the server was off counts. After a long stop, the sites that came due are replaced one every 5 seconds (about 3 minutes for 40 sites, about 31 minutes if all 375 are due); a site whose replacement fails is retried later without holding up the others. Until its turn, a partly mined site stays open with its remaining ore (no gap, never a second site), and a mined-out site stays empty. Each home system's pool is about 65.3 million m³, and 5% of it is Veldspar.

**Ore anomalies (on by default, 50 %).** A server setting, `livingUniverseOreAnomalyMiningPercent` (0 to 100, default 50 since b35), sends that share of ordinary LU ore trips to a free ore anomaly in the system instead of a belt. Only anomalies everyone sees without probes are used, and never one whose guards are still alive. A player who warps in finds LU miners there and smaller rocks. The LU Monitor shows "(Anomaly)" next to the mining job. A hired mining crew sent to an ore anomaly counts as that anomaly's one wing: NPC wings keep off it (NPC solo miners may still join), and a crew is refused an anomaly a wing already holds, one with guards still alive, or a pirate home-backup deposit.

**Rare ore.** Pirate mining wings no longer spend every trip on the ores for Tritanium, Pyerite and Mexallon: each shortage first gets its two nearest sources, so a rare mineral's single far source still gets a wing. A faction whose cheapest ore for a mineral keeps failing tries the next legal ore.

**Gas.** EveJS puts gas sites of its own (scanner signatures, probes needed, no guards in known space) in 1 of 4 systems, known space and wormholes each with its own setting; an emptied one comes back in its own system. Living Universe's known-space gas sites stay beside them: public anomalies with finite clouds that rotate between groups of four systems, where a finished site's slot waits a day before moving on. Wormhole gas in known space comes only from LU's sites. LU gas wings launch only for a real recipe shortage, and they refuse sites with defenders. None of the faction recipes in LU's goods catalog uses gas, which agrees with the project's gas guide and would keep these wings idle. **Unverified:** ordinary blueprint recipes from reference data were not checked.

**Mining mission hand-in.** Docked at the agent's station, a mining mission counts the ore, ice or gas in the ship's mining, ice or gas hold together with the cargo hold, and takes exactly the amount asked for (ore split between holds counts as one amount). The station item hangar still counts as before. Courier and other missions count only the cargo hold.

**Asteroid Belt Remnants have rocks again** (since bundle 27, #542). The site used to show only a station and its rats, because its rocks sat behind a gate EveJS does not have. It now has 36 rocks of the rarest ores at the warp-in (Mercoxit, Arkonor, Bistot and moon ores, about 4,000 m3 each), the site is about a tenth as common as before, and the station objects and the two Minmatar banners are gone (banners since bundle 28). A site that was already open before the update may keep its old layout until it is replaced (not verified).

**Belts start quiet.** A belt, ore anomaly or nullsec skyhook that nobody has visited stays free of rats for 15 to 20 minutes after the first pilot arrives. The guards of public ore and gas sites appear on the same delay instead of firing on warp-in. LU ships start a belt's wait only while a player is in the system. After a belt is cleared, the next group waits 20 minutes.

**Solo pilots (off by default).** A server setting can make up to half of each faction's haulers and miners fly alone in a new world: miners mostly in Ventures, haulers mostly in T1 haulers, with the odd Retriever, Hulk, transport or freighter. A saved world keeps its wings, unless a second switch (off by default until it is proven) lets it follow the share too: a few idle wings at their home station split into solo pilots every 30 seconds, or solos join back into wings when the share is lowered. A pilot already on a job is never moved. Two more switches, both off by default: Venture miners keep mining through a lock or a hostile in Local and leave only after taking damage; a lone hauler lands 10 km off a gate or station (T1 haulers 75% of the time, transports and freighters 5%) and burns in before it jumps.

**Belt reset.** Ordinary belts refill when the server starts. Moon, ice and anomaly rocks are left as they are. A belt keeps the ore types and layout it was first generated with: a refill brings the same rocks back full, and a change to the ore mix (such as the empire deep-ores setting) reaches only belts generated for the first time after it. The first start on b30.3 drew every belt once more (with the settings of that start), then kept them. The ore-distribution update drew every saved belt once more (the same one-time marker, now version 2): about 1 in 4 ordinary low-sec belts now carries Bistot, Arkonor or Mercoxit, moon ore turns up in belts three times as often, and Asteroid Belt Remnants are about a tenth as common and hold the rarest ores. Belts keep the new draw from then on.

**Since 1.0.2.** The server no longer freezes for a second or more when pirate home ore sites first appear, and pirate miners do not take moon, gas or ice trips into high-sec. Work by AI miners and your corporation's idle miners is now saved every few seconds instead of after every laser cycle, though many miners in your own operations or hired crews mining in step can still stall the server. After a server crash a little of that AI and idle ore can be counted twice, never ISK, wages or mission pay.

## Compared with real EVE

**Same**
- Ore, ice, moon ore and gas are separate resources needing different equipment.
- Barges and exhumers mine, and fit, skills, hold size and finite targets matter.
- Ore is refined into materials for manufacturing.
- Lost ships lose their cargo and equipment.

**Different**
- NPC corporations mine because of saved requests and reserve targets, and mining continues as a calculation when unwatched.
- LU adds its own enriched low-sec corridors, Curse anomalies and moon rocks in belts.
- Equipment for refits is finite and comes from stock at home.
- Gas admission refuses defended sites instead of fighting the defenders.

**Missing**
- Shattered wormholes have no ice.
- No human login pattern was found. Trip timers are not an evening schedule.

## Numbers

| What | Value |
| --- | --- |
| Shortage length before mining starts | 10 minutes |
| Mining demand lifetime | 2 hours |
| Failed demand wait | 15 to 90 minutes |
| Low-sec trip limit | 3 hours |
| Ice and gas trip limit | 6 hours |
| Empire expeditions per faction | 6, plus up to 1 of those idle |
| Danger after an attack | 30 minutes |
| Ice field replacement | 6 hours |
| Moon rocks | 2 per occupied belt, 24-hour renewal |
| Moon ore per belt | 8,000 m³ in high-sec and null-sec, 4,000 m³ in low-sec |
| Moon grades | 80% base, 15% enhanced, 5% richest |
| Curse sites | 3 to 12 per system, 64 rocks each, 24-hour replacement |
| Gas route | at most 32 jumps per leg |
| Gas launches | at most 2 per minute |
| Refined stock sell floor per faction (the faction will not sell below it) | Tritanium and Pyerite 500 million; Mexallon 200 million; Isogen 50 million; Nocxium 12 million; Zydrine and Megacyte 5 million; Morphite 500,000 |
| Working supply target at each base | 3 measured online days of factory input use, plus fits for 24 lost ships (a reserve target, not stock the faction must keep) |
| Required refined ice per faction | 100 of each product (mining and refining must supply it; nothing is granted) |

The refined mineral numbers are faction-wide floors. The faction will not sell below them. They are not stock the faction holds or keeps: factories and freight can spend that stock freely. No minerals are granted to reach a floor, and reaching one takes real mining and refining. The same is true of the working supply and ice numbers.

## Known gaps

- **After a crash:** the last unsaved cycle on a moon rock can be mined again. This trade-off is intended.
- **Restart while hiding:** the "fled and hiding" pause is not saved. What happens after a restart is **unverified**.
- **Crystals:** the crystal loaded on a ship can differ from the one in its stored fit. Whether a ship scan shows this wrongly is **unverified**.
- **Ice and gas delivery:** the credit step does not itself check who owns the delivery. Whether this can ever go wrong is **unverified**, and nothing has shown it happening.

## Not confirmed

**Unverified:** visual behaviour in a running game, performance under load, and the settings or trips in any installed world. Earlier field reports were not re-tested, including wings seeming stuck, ghost wings and empty trips. This page comes from reading the code only.

## See also

- [Industry](20-industry.md)
- [Factions and territory](10-factions-and-territory.md)
- [Real EVE primer](00-EVE-Online-primer.md)
