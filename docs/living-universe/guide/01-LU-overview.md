# What Living Universe adds

Living Universe (LU) is a mod for EveJS, a private EVE Online server. It fills the galaxy with AI pilots who live there: they mine, haul, build, patrol, hunt and die, and their economy runs on real stock instead of free spawns.

New to EVE? Read the [primer](00-EVE-Online-primer.md) first.

## The big idea

- **Pilots are persistent.** Each has an identity, an employer, a job and skills. The shipped settings ask for 5,000 of them.
- **Stock is real.** Ships, fits and ammo are built from mined materials and hauled to where they are needed. If a shelf is empty, pilots wait. Nothing appears from nowhere.
- **Ships exist near you.** Near players, AI pilots are real ships. Elsewhere their journeys carry on as saved progress.
- **Losses matter.** A destroyed ship loses its cargo and fit, creates demand for a replacement, and its pilot comes back to work once a new fit is ready.

## What you will see

| Area | In one line | Page |
| --- | --- | --- |
| Factions | Four empires and five pirate factions, each with bases and borders | [10](10-factions-and-territory.md) |
| AI pilots | Travellers, haulers, manufacturers, miners and fighters, plus NPC members you can recruit | [11](11-ai-pilots-and-corporations.md) |
| Industry | Factions build their own ships and gear from real materials | [20](20-industry.md) |
| Mining | Wings mine finite rocks, ice, moon ore and gas | [21](21-mining.md) |
| Hauling | Real haulers move faction stock, with escorts outside home | [22](22-hauling-and-logistics.md) |
| Market | Normal market, one-time starter shops, faction buy orders | [23](23-market.md) |
| Fitting | Pilots fly fits chosen by faction, job and grade | [24](24-fitting.md) |
| Skills | Normal training, with a server speed control | [25](25-skills-and-training.md) |
| Combat | Real ships fight when watched, calculated results otherwise | [30](30-combat.md) |
| Police and help | Help calls bring existing nearby wings, CONCORD in high-sec | [31](31-combat-pilots-protection-and-police.md) |
| Pirates | Roaming gangs, gate and belt camps, scouts and hunts | [32](32-pirates.md) |
| Losses | Wrecks, killmails, replacements, pilots return | [33](33-capsules-and-losses.md) |
| Travel | How ships warp, jump, appear and run away | [40](40-flight-warp-and-travel.md) |
| Hired crews | Crews you can hire, off by default | [41](41-hired-crews.md) |
| Panels | LU Monitor in your browser, LU Command and LU Corp in game | [50](50-lu-monitor.md) |
| Performance | How one server keeps up | [60](60-performance-and-scheduling.md) |
| Saves and reset | What is saved, and the NPC reset | [61](61-saves-and-world-reset.md) |
| Install | Installing and updating | [71](71-install-and-updates.md) |
| Missions | Faction stations ask for goods they are short of, and couriers run along LU freight routes (both on). LU station courier, mining and combat missions are off by default | [80](80-other-features.md#supply-missions-on-by-default) |
| Other features | Live events, the Amarr parade and more | [80](80-other-features.md) |

## On or off in the shipped settings

| Feature | Shipped |
| --- | --- |
| Population, economy, conflict, roaming, hunts | **On** |
| Live events, xEve scheduler | **On** |
| NPC members in player corporations | **On** |
| Hired crews | **Off** |
| Automatic faction shopping (station trading) | **On** (since bundle 26) |
| NPC buy orders for your loot (phantom buy orders) | **On** (since bundle 26) |
| Short stations import by hauler; factions pay their haulers | **On** (since bundle 27) |
| LU traffic avoids Incursion systems | **On** |
| Help-call wings fly at real speed | **On** |
| NPCs need at least 2.5 seconds to lock you; sentry guns and towers lock by your ship's size | **On** (since bundle 29) |
| Sample Caldari Navy mission agents | **On** |
| Supply missions | **On** (since bundle 26) |
| LU station courier, mining and combat missions | **On** (since bundle 30) |
| Faction surplus sales (datacores, minerals, ice, moon materials, finished goods) | **On** (since bundle 30) |
| Pirates buy from players at their own stations | **On** (since bundle 30) |
| Mining missions for faction ore and ice requests | **On** (since bundle 30) |
| LU Monitor price history | **On** (since bundle 30) |
| Courier missions along LU freight routes | **On** (since bundle 28) |
| Escorted low-sec market pick-ups | **On** (since bundle 30) |
| Trade wars between empire factions (needs faction surplus sales) | **On** (since bundle 33) |
| Pirate market pick-ups, build to order, trade between empires | **Off** |
| NPC shop restock | **Off** |
| Alliance war demo | **Off** |
| Probe ganks by AI combat wings | **Off** |
| Empires mining Arkonor and Bistot (empire deep ores) | **Off** on a fresh install; **On** in worlds the LU update tool updated on the owner's server (`livingEconomyEmpireDeepOresEnabled`) |
| Automatic time dilation | **Off** |

Your own installed settings can differ, because a local settings file overrides these. This guide does not read any installed world.

## Five things that surprise people

1. **Unwatched fights are not simulated.** The result is calculated. Real ships fight only near players.
2. **AI pilots never shoot pods**, except in the probe gank (off by default): in null sec a gank wing can kill your capsule 5 seconds after your ship dies. A dead AI pilot starts recovery at home with no visible pod.
3. **Help may not come.** Only existing wings nearby can answer, and if none is free, nobody comes.
4. **No AI conquers space.** Territory comes from the authored map. No AI founds corporations or expands borders.
5. **Starter shops do not refill in the shipped settings.** Once a pile at Jita or New Caldari is gone, it is gone, unless the server owner turns on NPC restock.

## How much to trust this guide

These pages come from specialists reading the code, with spot-checks by the documentation lead. Almost nothing here was tested in a running game for this guide, and anything not confirmed is marked **unverified**. If the game disagrees with a page, the game is right. Please tell the team.

Pages were first written at the b20.1 build and are kept up to date with each bundle; settings defaults were re-checked against bundle 29 on 21 Nov 2026. See the [changelog](../CHANGELOG.md) for what has changed.

## Where next

- [Glossary](95-glossary.md)
- [Technical reference](../technical/90-file-index.md), for agents and developers
