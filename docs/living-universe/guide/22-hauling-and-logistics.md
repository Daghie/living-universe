# Hauling and logistics

How AI factions move goods between stations, who protects the haulers, and what happens when one is attacked.

For files and code, see the [technical page](../technical/22-hauling-and-logistics.md).

## How it plays

**Where work comes from.** A faction needs minerals and factory inputs in one place, or ships and equipment at its pilots' bases. Its haulers move stock the faction already owns. Normal supply aims for two spare complete fits per pilot at home. Goods on the way reduce what is requested, but cannot be used until delivered. Haulers with no work wait docked.

**The ships.** These are real ships with real fits. What flies depends on what is in stock.

| Faction | Hauler line |
| --- | --- |
| Caldari | Badger, Tayra, Bustard, Charon |
| Minmatar | Wreathe, Mammoth, Prowler, Fenrir |
| Amarr | Sigil, Bestower, Impel, Providence |
| Gallente | Nereus, Iteron Mark V, Occator, Obelisk |

New crews are mostly small and standard ships, with a few bulk, secure and freighter pilots, roughly 55%, 27%, 12%, 5% and 1%. A pilot chosen for a bigger ship can start in a small one. The swap happens at a station when a full larger fit is there, and the small ship must be undamaged and empty.

**What goes first.**
1. Grounded pilots, with grounded hauler pilots most urgent.
2. Factory bills, equipment resupply, working supplies.
3. Optional reserves and hauler upgrades.

Current factory bills and spare equipment are protected at the source. Salvage moves only when a factory asks for it.

**What a load looks like.** Each new shipment is one kind of item on one ship. It uses at most 90% of each suitable hold and stays under that ship's cargo value limit. An urgently needed ship or replacement item can exceed the value limit if it fits.

**Going to get goods.** A crew can fly empty to a pickup. Sources in home territory come first, then shorter routes. Empty travel does not reserve the goods, so the crew rechecks on arrival. An escorted crew that finds nothing left turns for home.

**Routes.** When a trip is timed and not watched, the planner counts a gate crossing as 18 seconds by default. If it does not know the ship's profile, it falls back to 18 seconds per gate plus 25 seconds crossing each system. Ships use real gates and stations. Hull size sets no limit on jumps or security, but the base and route must be permitted. Dangerous systems are avoided when a permitted detour exists. Without a detour, the crew may still use the normal route.

**Escorts.** This is the rule that most shapes hauling:
- Any trip leaving home territory needs escort cover for the **whole trip**: empty pickup, loaded delivery and empty return.
- One same-faction escort wing is enough, even a small one.
- The hauler waits until the wing has joined it. **There is no timeout**, so a hauler can wait indefinitely if no wing is free. An unstarted wait with no wing booked can give way to usable home work.
- Trips inside home territory need no required escort. Very valuable cargo (1 billion ISK or more) can still get cover.

**Under attack.** The crew calls for help and tries to escape by jumping a gate, docking or warping to a refuge. The order is: back through the gate it arrived by, jump on through the gate it was flying to, dock (within 10 km of a station), then warp to a refuge. A system it fled from is avoided for 10 minutes, and a hiding crew rechecks every 5 seconds. See the [flight page](40-flight-warp-and-travel.md). A warp scrambler stops the warp, but not a jump or a dock. Weapons timers can block jumps and docking. A sheltering crew waits while its attacker stays in the system. Haulers do not shoot back, and escorts and guards fight under their own orders. An escort answers only fights within 250 km of its shipment, so it ignores fights further away on the same grid.

**Lost cargo stays lost.** Each hull carries its own share. Losing one ship loses only that ship's share. If a crew turns back and returns goods to the origin, they stay locked for 1 hour. Nothing recreates a destroyed load.

**Grounded pilots can fetch a ship.** Haulers get 45 minutes to bring a full fit home, and proof that the load was lost can end this wait sooner. Then the pilot can reserve a complete fit at another reachable station, fly there in a capsule, board it and bring it home. All items must be together at one station. Up to 24 pilots leave every 30 seconds, oldest request first. Boarding the fetched ship takes 60 seconds. Fetching stays inside the pilot's normal area, even though freight can go further.

**Short trips.**
- A station-to-station move in one system really undocks, warps and docks when watched, and is timed when not.
- A planet pickup at the same station just holds a docked hauler for 6 minutes. Nothing is drawn in space.

**Manufacturers fetch their own research goods.** A workplace short of datacores sends its Manufacturer in a cargo-fitted Heron, Probe, Imicus or Magnate. There is at most one trip per faction and four worldwide. The hull follows the faction. Caldari and Guristas fly the Heron, Minmatar and Angel Cartel the Probe, Gallente and Serpentis the Imicus, and Amarr, Blood Raiders and Sansha's Nation the Magnate. Each is fitted with 2 to 4 Expanded Cargohold I (Heron 2, Probe 3, Imicus 3, Magnate 4) and 3 cargo rigs.

**Solo pilots (off by default).** A server setting can make up to half of each faction's haulers and miners fly alone in a new world: miners mostly in Ventures, haulers mostly in T1 haulers, with the odd Retriever, Hulk, transport or freighter. A saved world keeps its wings, unless a second switch (off by default until it is proven) lets it follow the share too: a few idle wings at their home station split into solo pilots every 30 seconds, or solos join back into wings when the share is lowered. A pilot already on a job is never moved. Two more switches, both off by default: Venture miners keep mining through a lock or a hostile in Local and leave only after taking damage; a lone hauler lands 10 km off a gate or station (T1 haulers 75% of the time, transports and freighters 5%) and burns in before it jumps.

**Market buying.** A faction can send a hauler to collect goods bought on the market, and credit them only when it gets home. Station trading is on in the shipped settings since bundle 26, but it only runs when the living economy (`livingEconomyEnabled`) is on, which the shipped play profile (`evejs.config.x-eve.json`) turns on; `config/xeve.json` alone leaves it off. If it is on, at most 8 collection jobs run worldwide. Since b21 a purchase is only made if the hauler may fly there and back through its faction's space, a pickup with no progress for 30 minutes is cancelled, and a purchase that never starts is refunded after 2 hours (server downtime does not count). See [market](23-market.md).

**Since 1.0.2.** How many spare ships haulers keep at faction bases follows the server's spare setting (normally 2). A hauler route through an active Incursion is refused, and research pickup trips that came back empty no longer get stuck.

## Compared with real EVE

**Same**
- Industrials, blockade runners and freighters carry vulnerable cargo between stations.
- Fits and skills affect capacity and travel.
- Escorts protect haulers, and haulers run and call for help.
- Tackle stops warping, and destroyed ships lose their cargo.
- Goods stay at their station until moved.

**Different**
- Faction stock is redistributed by automatic scheduling.
- Leaving home territory always requires an escort, including the empty way back.
- Grounded pilots follow a fixed wait, then fetch a ship.
- Planet pickups at the same station are a docked timer.

**Missing**
- Player courier contracts with collateral and rewards.
- A general scout-ahead habit on every trip.
- Jump freighters, cyno routes and carrier cargo service. **Unverified** beyond the hauling files.

## Numbers

| What | Value |
| --- | --- |
| Economy check | every 15 seconds |
| Public opportunity list rebuild | 5 minutes, down to 90 seconds under pressure |
| Freight jobs at once | 320, up to 640 under pressure |
| New jobs per check | 24, up to 64 under pressure |
| Pilots per hauling pack | 3 |
| Hold fill | 90% |
| Source choices per item | 4 |
| Crews reserved for factory inputs | up to 50% of free crews |
| Cargo value limit per hull | small 25 million, standard 100 million, bulk 250 million, secure 500 million, freighter 2.5 billion ISK |
| Escort check retry | every 15 seconds |
| Escort response radius | 250 km around the shipment |
| Gate crossing in a time estimate | 18 seconds by default |
| Fallback system crossing | 25 seconds by default, when the ship's profile is unknown |
| Remote buying jobs (if trading is on) | 8 worldwide |
| Hold on returned goods | 1 hour |
| Grounded pilot's wait for freight | 45 minutes |
| Docked turnaround | 3 minutes |
| Stalled route recovery | after at least 30 minutes with no progress |

## Known gaps

- **Long escort waits:** with no free wing, a hauler waits with no time limit. This is intended.
- **Fit scattered across stations:** a pilot stays grounded if the hull and modules are at different stations, until freight or factories bring them together.
- **After a partial loss:** a destination may keep counting the original full load as incoming until the job closes, which could delay resupply. A test probe on 6 Nov 2026 confirmed the count, though not the effect in play.
- **Route times are estimates:** the final approach to a station is not counted.

## Not confirmed

**Unverified:** exact cargo sizes, which hulls actually fly in a given world, how escort fights look in the client, and the settings in any installed world. This page comes from reading the code only.

## See also

- [Industry](20-industry.md)
- [Fitting](24-fitting.md)
- [Mining](21-mining.md)
- [Real EVE primer](00-EVE-Online-primer.md)
