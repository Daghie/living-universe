# Changelog deep dives

[CHANGELOG.md](../../CHANGELOG.md) says what a player got, in one line. This is where the
engineering behind a line goes, and it is the only place that overflow may land, because the
alternative an agent reaches for by default is a fourth, fifth and sixth line on the entry.

Most of what is here has no changelog line at all, and should not: refactors, test lanes and
tooling matter to whoever works on this tree next and to nobody playing on it. A page is the record
for that work.

A deep dive answers four questions and stops:

1. What was wrong, or what did not exist.
2. What the change does now.
3. Which files carry it, and which test or verify script covers it.
4. What is still open, if anything.

## The map

**NPC pilots and what they fly**

| Page | Subject |
| --- | --- |
| [population-step-and-role-coverage.md](population-step-and-role-coverage.md) | The population in steps of 1,000, and one flight of every role for every NPC corporation |
| [pilot-tiering-and-fallback-fits.md](pilot-tiering-and-fallback-fits.md) | Skill tiers across the population, and what a pilot flies after it loses a ship |
| [doctrine-package-import.md](doctrine-package-import.md) | The 416 imported fits: reading them from their own file, and the two that were wrong |
| [doctrine-authoring-by-name.md](doctrine-authoring-by-name.md) | Fits written by item name rather than by type ID |
| [corporation-ship-stock.md](corporation-ship-stock.md) | Corporations owning hulls, running out of them, and refusing a pilot |
| [fitted-travel.md](fitted-travel.md) | Align, warp and cargo off the fit rather than the hull, and what that moved |

**Combat and the NPC engine**

| Page | Subject |
| --- | --- |
| [alliance-fleet-doctrine.md](alliance-fleet-doctrine.md) | How an NPC fleet fights. The campaign page: roles, geometry, target calls, four days of flights |
| [alliance-ai-poc.md](alliance-ai-poc.md) | The two-alliance war over structures |
| [npc-command-surface.md](npc-command-surface.md) | The order vocabulary an external process can drive an NPC with |
| [npc-warp-presentation.md](npc-warp-presentation.md) | Native arrival timing, alignment and observer visibility through warp |
| [warp-landing-retry.md](warp-landing-retry.md) | Retrying an expired player warp arrival without disconnecting |
| [npc-module-fx-graphicinfo.md](npc-module-fx-graphicinfo.md) | Why no NPC turret or mining beam drew |
| [fleet-tick-profile.md](fleet-tick-profile.md) | Where the tick goes on a busy grid, measured. The campaign page |
| [living-universe-gank.md](living-universe-gank.md) | Hostile wings hunt the player in low/null sec with the previous hunt logic; no combat probes (2 Dec 2026) |
| [living-universe-flight-scheduler.md](living-universe-flight-scheduler.md) | Why ambient traffic ran four minutes behind the world it was driving |

**The economy**

| Page | Subject |
| --- | --- |
| [living-economy.md](living-economy.md) | How the economy is stored, what it costs, and the chain from ore to a finished hull |
| [mining.md](mining.md) | The whole mining chain: cycles, holds, the custody ledger, and who asks for ore |
| [blueprint-ownership.md](blueprint-ownership.md) | Corporations owning the designs they build from |
| [rust-market-daemon-port.md](rust-market-daemon-port.md) | The market daemon on EveJS 0.12.6 |
| [market-multi-sell-batch.md](market-multi-sell-batch.md) | Selling many items at once in one batch instead of one save per item |
| [lu-corp-industry-blueprints.md](lu-corp-industry-blueprints.md) | LU Corp builds from copies, caps research at 24 hours a level and restocks bulk items at half |
| [lu-corp-regional-sales.md](lu-corp-regional-sales.md) | LU Corp sees regions, scouts for buyers and carries surplus to the region whose bid pays most |
| [lu-corp-selling-v2.md](lu-corp-selling-v2.md) | LU Corp models its own price pressure, keeps a sale-only trade division and shows a Market page |
| [lu-corp-member-ships.md](lu-corp-member-ships.md) | LU Corp members buy their ship kits and supplies at cost, on a capped loan that every corp payment repays first, and keep a backup ship |
| [lu-corp-member-wallet-cap.md](lu-corp-member-wallet-cap.md) | LU Corp pays a member only while its wallet is under twice the price of the dearest ship it flies |
| [xeve-receipt-retention.md](xeve-receipt-retention.md) | Bounding the economy's event log, and keeping its totals exact while pruning it |

**Player-facing tools**

| Page | Subject |
| --- | --- |
| [fitall-community-fits.md](fitall-community-fits.md) | The read-only FitALL list behind the player's Community Fittings filter |
| [hired-crews.md](hired-crews.md) | Escort wings, mining tiers, and the two guards on a hired hull |
| [lu-monitor-panel.md](lu-monitor-panel.md) | Panel layout and rendering. What each tab shows is [LU-MONITOR.md](../LU-MONITOR.md) |
| [lu-monitor-killmail-values-and-dates.md](lu-monitor-killmail-values-and-dates.md) | Killmail values per unit, off-grid battles in real time, slot placement, the 33-row backfill |
| [industry-tab.md](industry-tab.md) | The gather-to-build chain per NPC corporation, and why it is live-only |
| [bounty-payload-shape.md](bounty-payload-shape.md) | The payload shape the 3396210 client will actually parse |
| [launcher-psmodulepath.md](launcher-psmodulepath.md) | Why a cmdlet vanished when a launcher started from PowerShell 7 |

**The tree itself**

| Page | Subject |
| --- | --- |
| [unit-test-lane.md](unit-test-lane.md) | How a test got a real world, and why there are two lanes |
| [living-module-host.md](living-module-host.md) | One module descriptor instead of six copied concerns |
| [npc-population-reconcile.md](npc-population-reconcile.md) | Why resizing the population used to replace every pilot |
| [durable-scheduler-retry.md](durable-scheduler-retry.md) | The scheduler helper retrying a failed save, and the server restarting it slowly instead of giving up |
| [ambiguous-wallet-answer.md](ambiguous-wallet-answer.md) | A wallet error that may still have committed: kept as pending and settled from the balance, never read as "not made" |
| [gamestore-ownership-guards.md](gamestore-ownership-guards.md) | Persistence guards that cited a test nobody had written |
| [verify-config-contract.md](verify-config-contract.md) | Why tuning a setting used to report itself as a broken port |
| [evejs-0.12.7.md](evejs-0.12.7.md) | Carrying the mod to 0.12.7 as a merge: eight conflicts, and what the EOL guard cannot do for one |
| [evejs-0.12.8.md](evejs-0.12.8.md) | Carrying the mod to 0.12.8: startup moved into `bootstrap.js`, the chat bridge the mod now owns, and `mayMutateTable` through a repository |
| [evejs-0.12.9.md](evejs-0.12.9.md) | Carrying the mod to 0.12.9, beta then final: three monoliths decomposed under LU's hooks, and a duplicate table classification no conflict marker showed |
| [evejs-261018.1.md](evejs-261018.1.md) | Carrying the mod to 261018.1, the first date-numbered release: content packs a one-shot iterator stopped loading, and a renamed cost helper whose failure was swallowed |
| [evejs-261028.1.md](evejs-261028.1.md) | Carrying the mod to 261028.1 and its retail Destiny tick: why a release zip and not `main`, 51 deleted Destiny modules under LU's hooks, and what LU's movement work lost |
| [evejs-261108.1.md](evejs-261108.1.md) | Carrying the mod to 261108.1 and its Incursions: two flush-hold designs combined, LU faction expiry batched beside upstream's, and the closed NPC order vocabulary that refused upstream's new orders |
| [evejs-261115.2.md](evejs-261115.2.md) | Carrying the mod to 261115.2 and its event-driven NPC thinks: upstream's flush retry routed through LU's flush gate, weapon maths on the Dogma graph, and two upstream features that saved synchronously on every scene tick |
| [evejs-261126.2.md](evejs-261126.2.md) | Carrying the mod to 261126.2 and its shared-schema v35 save: the one-time conversion, stock's typed-table view layer against LU's save fences, Node 26, and what the install left open. |
| [evejs-261130.2.md](evejs-261130.2.md) | Carrying the mod to 261130.2 and its schema 36 save: the one-time save rebuild, the retired career system, stock's wallet mirror against LU's save lane, the update tool's new target rule and what the install left open. |
| [evejs-261223.2.md](evejs-261223.2.md) | Carrying the mod to 261223.2 (LU 1.0.3): stock taken as it is in loot, sites, missions, wrecks and saving, LU as add-ons beside it, a rebuild of the game data and what is still open. |

## One change, or one campaign

Most pages are one change. A **campaign page** covers a run of related changes across several days,
or a whole subject over its history: the fleet-fight tick profile, the alliance fleet doctrine,
mining, the living economy. Splitting one of those per entry produces a dozen pages that each
re-explain the same fight, which is what the four mining pages and the four economy pages had
already become before they were joined.

A campaign page answers the four questions per change, under a heading a changelog line can anchor
to, and carries the open items belonging to its subject. That is what keeps the changelog's own
Known issues section to one sentence per item.

## Do not write one when a document already owns the subject

Link [PORT-NOTES.md](../../PORT-NOTES.md), [NPC-ENGINE.md](../NPC-ENGINE.md),
[FLEET-SCALE.md](../FLEET-SCALE.md), [SHIP-DOCTRINES.md](../SHIP-DOCTRINES.md),
[SEAM-PILOT.md](../SEAM-PILOT.md), [LU-MONITOR.md](../LU-MONITOR.md),
[PACKAGING.md](../PACKAGING.md) or whichever document owns it instead. Two documents describing one
change is how the overlay drifted from the tree for three weeks.
