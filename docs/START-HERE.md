# Start here (for coding agents and the people who run them)

This page tells you what to read first, by area. Read only the area you are changing.
Rules for every area: change the code and its docs together, add a test that fails on the old
behaviour, and say in your pull request what you ran and what you did not run.

## Reading order

**Updating or installing a Living Universe world**
1. [LU-UPDATE-HOWTO.md](LU-UPDATE-HOWTO.md): one command path, backups, rollback, times.
2. [LU-UPDATE-UPDATE.md](LU-UPDATE-UPDATE.md): dry run and plan hash, fast and full updates, first start, the settings that ship off in 1.0.
3. [LU-UPDATE-TOOL.md](LU-UPDATE-TOOL.md): first-time install and the safety checks.
4. [LU-UPDATE-BACKUPS.md](LU-UPDATE-BACKUPS.md) and [LU-WORLD-MIGRATIONS.md](LU-WORLD-MIGRATIONS.md) if a backup or a saved-world step is involved.
5. [Install guide for players](living-universe/guide/71-install-and-updates.md).
6. [LU-UPDATE-AGENT-GUIDE.md](LU-UPDATE-AGENT-GUIDE.md): read this first if you change the update tool itself: rules before you edit, module map, known flaws.

**Corporations (LU Corp, corporation operations, wages, jobs)**
1. [LU-CORP-AGENT-GUIDE.md](LU-CORP-AGENT-GUIDE.md): rules before you edit, module map, known flaws; its last section lists the other docs for this area.
2. [LU-DEVELOPMENT.md](LU-DEVELOPMENT.md) for how work is built and checked.

**AI pilots and their flights (population, pilot brain, travel, flee and shelter)**
1. [LU-PILOTS-AGENT-GUIDE.md](LU-PILOTS-AGENT-GUIDE.md): rules before you edit, module map, known flaws; its last section lists the other docs for this area.

**Markets and the living economy (Standard Market, market daemon, economy pulse)**
1. [LU-MARKET-AGENT-GUIDE.md](LU-MARKET-AGENT-GUIDE.md): rules before you edit, module map, known flaws; its last section lists the other docs for this area.

**Mining (ore sites, belts, ore custody, pirate mining)**
1. [LU-MINING-AGENT-GUIDE.md](LU-MINING-AGENT-GUIDE.md): rules before you edit, module map, known flaws; its last section lists the other docs for this area.

**Combat, police and losses (protection, CONCORD, killmails, capsuleer recovery)**
1. [LU-COMBAT-AGENT-GUIDE.md](LU-COMBAT-AGENT-GUIDE.md): rules before you edit, module map, known flaws; its last section lists the other docs for this area.

**Missions (mission builder, pay, loot, delivery to the client)**
1. [LU-MISSIONS-AGENT-GUIDE.md](LU-MISSIONS-AGENT-GUIDE.md): rules before you edit, module map, known flaws; its last section lists the other docs for this area.

**LU Monitor (web panel, its routes and settings)**
1. [LU-MONITOR-AGENT-GUIDE.md](LU-MONITOR-AGENT-GUIDE.md): rules before you edit, module map, known flaws; its last section lists the other docs for this area.

**LU Command (in-game command window; hidden in public 1.0)**
1. [LU-COMMAND-AGENT-GUIDE.md](LU-COMMAND-AGENT-GUIDE.md): rules before you edit, module map, known flaws; its last section lists the other docs for this area.

**Industry (NPC manufacturing, reprocessing, blueprints, replacement ships)**
1. [LU-INDUSTRY-AGENT-GUIDE.md](LU-INDUSTRY-AGENT-GUIDE.md): rules before you edit, module map, known flaws; its last section lists the other docs for this area.

**Freight and hired crews (haulers, freight custody, routes, industrial hirelings; hired crews: being removed after 1.0)**
1. [LU-FREIGHT-AGENT-GUIDE.md](LU-FREIGHT-AGENT-GUIDE.md): rules before you edit, module map, known flaws; its last section lists the other docs for this area.

**Factions (placement, coverage, territories, doctrines, skill tiers)**
1. [LU-FACTIONS-AGENT-GUIDE.md](LU-FACTIONS-AGENT-GUIDE.md): rules before you edit, module map, known flaws; its last section lists the other docs for this area.

**World events and alliances (deadline queue, wormholes, abyssal, alliance war, imperial procession)**
1. [LU-EVENTS-AGENT-GUIDE.md](LU-EVENTS-AGENT-GUIDE.md): rules before you edit, module map, known flaws; its last section lists the other docs for this area.

**Saves, performance and settings (save model, tick budgets, xEve ledger, settings schema and gates)**
1. [LU-PERF-AGENT-GUIDE.md](LU-PERF-AGENT-GUIDE.md): rules before you edit, module map, known flaws; its last section lists the other docs for this area.

**Engine hooks, NPC behaviour and the mod's modules**
1. [LIVING-UNIVERSE.md](LIVING-UNIVERSE.md): what the mod is, modules, config layering.
2. [MOD-API.md](MOD-API.md): the calls and events the mod uses.
3. [NPC-ENGINE.md](NPC-ENGINE.md): why an NPC's module does nothing.
4. [LU-DEVELOPMENT.md](LU-DEVELOPMENT.md).

**Contributing**
1. [CONTRIBUTING.md](../CONTRIBUTING.md): setup, branches, tests, the changelog.
2. [PORTING.md](PORTING.md) and [PACKAGING.md](PACKAGING.md) only if you carry the mod to a new EVE.js release or ship an overlay.

**What is known to be wrong or unfinished**
1. The "Known issues" list under "Unreleased" in [CHANGELOG.md](../CHANGELOG.md).
2. [Encyclopedia](living-universe/README.md): what Living Universe does, written for players and for researchers.

## How to send a pull request

1. Open it against `main`, the only branch of this repository.
2. The maintainers review it and comment on the pull request.
3. Fixes go back to you as review comments. Only the repository owner merges.
4. An accepted change ships in the next release; docs and CHANGELOG lines ship with the change that needs them.

## How we work

We keep changes small and prove each one before moving on. A review is done by someone other than the author, and a check only counts if it fails when the behaviour breaks. Claims in docs carry where they come from (file and line, or a log line), and anything not checked is labelled as inferred. Saved worlds are never rewritten without a backup and a way back.
