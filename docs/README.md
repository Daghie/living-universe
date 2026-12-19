# Documentation index

Load the guide for the task in hand; these are references, not a reading list. Working rules are
in [AGENTS.md](../AGENTS.md), terms in [CONTEXT.md](../CONTEXT.md).

| Task | Guide |
| --- | --- |
| Start, configure, recover or test a server | [Running](RUNNING.md) |
| Stamp an install's LU version or add a world migration step | [LU version stamp](LU-UPDATE-STAMP.md) |
| Create or remove a development worktree | [Worktrees](WORKTREES.md) |
| Check what an LU backup or update would take, and why it would refuse | [LU update tool](LU-UPDATE-TOOL.md) |
| Verify features with disposable databases | [Isolated verification](ISOLATED-VERIFICATION.md) |
| Report unfinished work | [Work tracking](WORK-TRACKING.md) |
| Trace client behaviour | [Client code](CLIENT-CODE.md) |
| Add or change windows, buttons or decorations in the EVE client itself (LU Command) | [Client UI delivery](CLIENT-UI-DELIVERY.md) |
| Add modules or change Living Universe settings | [Living Universe](LIVING-UNIVERSE.md) |
| Call engine operations or subscribe to events | [Mod API](MOD-API.md) |
| Change runtime initialization or startup scripts | [Runtime startup](SPACE-RUNTIME-STARTUP.md) |
| Design service boundaries | [Service contracts](SEAM-REFACTOR.md), [extension-host decision](SEAM-PILOT.md) |
| Author NPC hulls, fits, ammo, drones or skills | [Ship doctrines](SHIP-DOCTRINES.md) |
| Change the editable LU Corp starter fits and plans | [Corporation starter examples](CORPORATION-STARTER-EXAMPLES.md) |
| Diagnose NPC combat or inactive modules | [NPC engine](NPC-ENGINE.md) |
| Change Serenity's XL turrets or self-modifiers | [Serenity springboard](SERENITY-SPRINGBOARD.md) |
| Seed, reprice or edit the market | [Running § The market](RUNNING.md#the-market), upstream [market seeder](../doc/MARKET_SEEDER.md), [v3 seeder](../tools/market-seederv3/README.md). |
| Change economy persistence or migrate a world | [Economy persistence](LIVING-ECONOMY-PERSISTENCE.md) |
| Change gas site placement, finite clouds or replacement | [Gas sites](GAS-SITES.md) |
| Change faction mineral floors, working supply, refining or mining top-ups | [Mineral reserves](MINERAL-RESERVES.md) |
| Change finite moon deposits, renewal or moon mining expeditions | [Moon ore belts](MOON-ORE-BELTS.md), [lowsec resource policy](LOWSEC-RESOURCE-POLICY.md) |
| Change exotic-material accrual, faction invention, finite copies or the premium-hull cap | [Exotic materials](EXOTIC-MATERIALS.md) |
| Change faction manufacturing of hulls, fittings, charges or drones | [Faction production](FACTION-ADVANCED-PRODUCTION.md) |
| Change empire employers' station stock, outposts or deliveries | [Empire economy](EMPIRE-ECONOMY.md) |
| Change empire employer identities, population floor or pilot budget | [Empire employers](EMPIRE-EMPLOYERS.md) |
| Change empire base placement, hosting permission or the base budget | [Empire territory](EMPIRE-TERRITORY.md) |
| Change how defence reserves and escorts are dispatched and released | [Empire cooperation](EMPIRE-COOPERATION.md) |
| Change population targets, faction role mix or the role-work census | [Faction population policy](ISSUE-188-189-FACTION-POPULATION.md) |
| Change how protection or pirate hunts claim flights | [Flight assignments](FLIGHT-ASSIGNMENTS.md) |
| Change NPC market buying, surplus offers or order expiry | [NPC station trading](NPC-STATION-TRADING.md), [proof harness](NPC-STATION-TRADING-PROOF.md) |
| Change start ISK, rat loot chance, industry job speed or training speed | [Sandbox settings](SANDBOX-SETTINGS.md) |
| Change phantom (system-funded) NPC buy orders, their caps or kill switch | [Phantom bids](PHANTOM-BIDS.md) |
| Change station prices, opening mineral stock or the Jita starter shop | [Local market prices](LOCAL-MARKET-PRICES.md), [starter seed removal (removed)](STARTER-SEED-REMOVAL.md) |
| Read station stock, prices and price gaps for an operator integration | [Market inspection data](FACTION-MARKET-SNAPSHOT.md) |
| Change the LU market or the living economy runtime | [Market agent guide](LU-MARKET-AGENT-GUIDE.md) |
| Retire a played world's NPC population | [NPC world reset](NPC-WORLD-RESET.md) |
| Back up, list, verify or restore an install's data | [LU data backups](LU-UPDATE-BACKUPS.md) |
| Update a full LU install to a newer release, or undo an update | [LU update](LU-UPDATE-UPDATE.md) |
| Preserve a played universe across updates or author a supported save migration | [World migrations](LU-WORLD-MIGRATIONS.md) |
| Migrate or recover a world stored in Docker Compose volumes | [Docker data maintenance](LU-DOCKER-MAINTENANCE.md) |
| Change faction strategy, sovereignty or alliances | [Agent layer](AGENT-LAYER.md) |
| Author faction starting locations | [Map authoring](MAP-AUTHORING-PLAN.md) |
| Work on crews or the operator panel | [LU Monitor](LU-MONITOR.md) |
| Work on the in-client bot panel | [Bot panel](BOT-PANEL.md) |
| Drive the server from an external app | [External control](EXTERNAL-CONTROL.md), [browser call policy](WEB-CALL-POLICY.md) |
| Scope the single-player RTS idea | [RTS idea](RTS-IDEA.md) |
| Change NPC portraits | [Bot portraits](BOT-PORTRAITS.md) |
| Investigate fleet cost, ship caps or time dilation | [Fleet scale](FLEET-SCALE.md) |
| Record destruction timing and combat-stall CPU profiles | [Kill diagnostics](KILL-DIAGNOSTICS.md) |
| Change lookups, caches or dependencies, or chase memory growth | [LU development](LU-DEVELOPMENT.md), [memory run](MEMORY-RUN.md), [route-geometry pilot](LU-CACHE-PILOT.md) |
| Investigate a lease-loss crash, slow SQLite flush or WAL checkpoint | [SQLite write diagnostics](SQLITE-WRITE-DIAGNOSTICS.md) |
| Port an EveJS release, or plan a larger stock change | [Porting](PORTING.md) |
| Inspect or repair line endings, or change the guard | [Line endings](LINE-ENDINGS.md) |
| Package the installer or cut a release | [Packaging](PACKAGING.md), [releasing](RELEASING.md) |
| Record a player-visible change | [Changelog rules](../CONTRIBUTING.md#the-changelog), [deep dives](changelog/README.md) |
| Investigate the older upstream port | [Port notes](../PORT-NOTES.md) |
| Learn what LU does in play, or find what any LU file is for | [Living Universe encyclopedia](living-universe/README.md) |

The public mod documentation in `packaging/docs/` owns module behaviour. Upstream
documentation remains in `doc/`.
