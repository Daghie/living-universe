# Living Universe changelog

What changed for anyone playing on this server or running one. Released versions are in
[packaging/CHANGELOG.md](packaging/CHANGELOG.md); the engineering detail behind an entry is in
[docs/changelog/](docs/changelog/README.md).

**Unreleased is written against v0.3.2**, the last release, so every line below is something a
player still on v0.3.2 has not seen. That is the whole test for whether a line belongs here. Work
that only another developer would notice does not get one, and neither does a fix to something
broken and repaired inside this window. Record the state a player arrives at, once, under the
heading that fits it. `git log` holds the rest.

---

## 1.0.3 (261229.3)

Living Universe moves to EveJS 261223.2. **A world moves to a new folder, and its game data is built again with your EVE client**; the move command below has been tried on Linux in our own tests and on one Windows test PC; nobody has played the game on Windows yet. Move with a copy of your old folder. None of this section has been played much yet.

**Your world**

- **Your 1.0.2 folder stays as it is and is the way back.** What you play after the move is not in it. Never copy the new save or settings files back: 1.0.2 does not start with a setting it does not know.
- **LU needs a new world. A world already played in plain EveJS cannot be taken over yet; the server stops and leaves it unchanged. Planned for 1.0.4.1.** This is a known limit; a Living Universe 1.0.2 world is not affected.
- **Wormhole combat, relic and data sites that EveJS changed are replaced at the update.** Progress inside them is lost.
- **A 1.0.2 world is converted once before its first start, and the 1.0.2 server and updater refuse it afterwards.** The way back is your untouched 1.0.2 folder or the backup made before the conversion.
- **A new world takes longer on its first start.**
- **One command, `move-world`, brings your 1.0.2 world into the new folder and converts it.** The old folder is only read; if it was used after the copy (played, its server or market started, a backup made with the LU tool), running the command again is refused: set up another new, empty LU folder to bring that world over, and keep the first one, because the two cannot be joined.
- **A stop shortly after a start no longer logs a save error that was none.** The server now saves the economy's event journal before the ledger that refers to it. Nothing was lost before, but the update tool could take a good update back because of that one error line.

**Loot and salvage**

- **Loot from non-player ships now follows EveJS.** It fits the pirate and the hull: officers drop their own named modules, there are dog tags and insignia, and a wreck holds at most one ammo stack. Wrecks of other ships no longer hold their fitted modules, and their kill reports list no items. Living Universe pilots' wrecks still hold their cargo and about half of their fitted modules, as before.
- **What Living Universe added to the loot of EveJS's mission ships is replaced by EveJS's own loot.** Khanid and Thukker mission ships no longer drop their rare navy items, and EveJS's mission freighters carry far more minerals. Living Universe's own missions keep their loot.
- **Gate customs police drop loot again, as in EveJS.**
- **Parts for Tech II rigs come only from elite, officer and capital wrecks.**
- **Elite belt rats are rare, about 1 in 100.** Belt ratting pays less where elites were common; your corporations' off-grid ratting pays the same.
- **Guristas and Serpentis wrecks no longer give the two extra salvage parts Living Universe added.** Those parts still drop from other wrecks.

**Combat and drones**

- **Smartbombs, bombs and superweapon splash no longer destroy wrecks or containers.** Shooting one directly still does.
- **Enemies in Abyssal sites and Drifters can shoot your escape pod, as in EveJS.** Other AI ships behave as before.
- **Recalling mining drones with a full hold loses their ordinary ore.** Mission ore goes into a container instead. AI miners are not affected.
- **Fighters behave as in EveJS.** They no longer warp after a target or come back by themselves when it is gone.
- **Salvage drones pick only wrecks within drone control range, warp core stabilizers no longer switch on just by being online, and the combat log shows energy neutralizing and remote repair.**

**Sites and space**

- **EveJS's own gas sites stand in 1 of 4 systems, known space and wormholes each with its own setting.** Living Universe's known-space gas sites stay beside them, so there is about 2.3 times the gas of 1.0.2 in known space and twice as much in wormholes; EveJS's known-space sites need probes and have no guards, and selling is still limited by the daily caps.
- **Gas sites that were open in 1.0.2 stay after the move until they are empty or their time is up.** A load still open when a site ends can arrive up to 24 hours late.
- **Wormholes have more to fight and more to find.** In class 5 and 6 wormholes a capital ship on a site brings extra Sleepers; data and relic cans can hold Sleeper relics and subsystem datacores; Sleepers at gas and ore sites now come after 15 minutes instead of 15 to 20.
- **Mercenary Den operations can be flown on real sites, and clearing a Scout Outpost can give a follow-up site.** EveJS says the operation waves are not finished.

**Missions and corporations**

- **Courier agents offer missions that fit their level, and courier chains can continue.**
- **Agents now draw each new mission from EveJS's missions and Living Universe's together, about half each.** This is for the regular security, mining and distribution agents in high and low sec; quick repeats are avoided, also after a restart. Career, epic arc, storyline, COSMOS and research agents give only EveJS's own.
- **Missions of 18 EveJS epic arcs that cannot be finished are not offered.** The Blood-Stained Stars, Fractured Legacy and Visions of Greatness stay.
- **Known limit: eight EveJS security missions cannot be finished and are still offered; you can decline or quit the stuck part.** No open gate leads on in Portal To War part 2, In the Midst of Deadspace parts 3 and 5, Pot and Kettle part 5 "To Battle", both endings of Undue Attention part 3 and two level 1 versions of Unauthorized Military Presence (read from the game data, not flown). Tip: Interstellar Railroad part 3 does not hand out its 16 Slaver Hounds; buy them on the market.
- **Mission items can now be handed in from any hold of your ship, the mining hold included, for every kind of mission.**
- **You can read another player's mission in your fleet, and the star map shows where the other players of your corporation are in space** (not Living Universe's pilots).
- **Your Living Universe corporation's haulers now fly safe routes.** Deliveries and courier contracts stay in high-sec whenever such a way exists, even when it is longer, and go around systems where your corporation was attacked in the last 30 minutes. When there is no high-sec way, for example to or from low-sec, they leave out low-sec systems as long as that costs at most 10 extra jumps for each one, and enter null-sec only when there is no other way. In the Corp window, Settings, Ships & stock, the CEO can choose Shorter instead: the fewest jumps, as before. A courier contract that would be late on the safe way takes a shorter way, also through low-sec or null-sec, and trips already under way at the update keep their way.
- **Awarding a corporation medal now costs 5,000,000 ISK per person, and a contract holds at most 500 items, contents included.**

**Market**

- **A market deal or order ends exactly once.**
- **Living Universe corporations no longer sell into players' buy orders.**

**For the server owner**

- **New settings: how often elite belt rats appear and what they pay, and three Living Universe mission switches (hide broken EveJS missions, keep a mission item in the wreck, Living Universe's share of agent offers).** The wormhole Sleeper guard setting is gone; an old settings file that has it still starts.
- **Setup no longer needs C++ tools for the server packages.** On a Windows PC without Microsoft's C++ tools it stopped at "Server packages", although these packages come ready-built. The market still needs the C++ tools when it has to be built on your PC.
- **Windows: a market that does not start no longer blames missing Rust and C++ tools first, and its window shows no colour codes any more when Windows Terminal is not installed.**
- **Windows without Windows Terminal: Ctrl+C works in the windows Living Universe opens (the market, and the server when `Play.bat` or "Server + Play" starts it), and such a window stays open when its program fails.** Before, only the X closed them.
- **New staff command `/nuke`: it destroys every non-player ship on your grid, Living Universe's pilots included, and leaves wrecks.**
- **A good LU update is no longer undone because the saved world could not be read for a moment at the first start.** The server reads it again for up to a minute. Stopping the server meanwhile undoes nothing either; a damaged world still does.
- **A slow first start after an LU update no longer counts as a failed one: the update is checked once the AI pilots are up, the game can stand still while it is checked (about a minute on a normal PC, several minutes on a very slow one, and more than once), and stopping the server before that undoes nothing, except after a quick update that is still not checked after 15 minutes (or 3 times your last start): then it is undone and what you played is in the safety backup. On a very slow PC a save that hangs for over a minute counts as an error, and an error undoes a quick update that is not confirmed yet.**
- **On Windows, closing the market server's window or pressing Ctrl+Break now stops it cleanly, so the next start works at once.**
- **If the market server was stopped uncleanly (crash, killed), the next start no longer just refuses: it says how many minutes are left (at most 10), that nothing is lost, and counts down. With the normal Windows start and with Docker it then starts by itself; a launcher of your own with a shorter time limit may give up first: if it has stopped waiting, start again after that time. Ctrl+C or closing the window stops the wait.**
- **The Windows start window now says where to look when the market takes longer than about 15 seconds, and reports a market service that never started after about 30 seconds.**

## 1.0.2 (261223.1)

Fixes and small additions on top of 1.0.1. Settings and saves carry over; no world conversion.

- **A server crash shortly after a hauler had taken part of a miner's ore could leave a world that no longer started (hired crews and your corporation's operations); it starts now. A world already stuck this way is not repaired.**
- **AI miners, and your corporation's miners outside an operation you run, no longer make the server wait for a save after every laser cycle (after a server crash a little of their ore can be counted twice).**
- **Manufacturer research trips no longer get stuck after coming back empty.** A world with stuck flights recovers by itself after the update. Thanks to klimesrenz for the report and analysis (#6).
- **Switching trade wars off now pauses them instead of deleting them, and a restart no longer gives phantom bids their used-up allowance again.** Switched back on, a war carries on with what it had already spent.
- **Haulers on a capped route are no longer sent through an active Incursion, and an AI ship remembers after a restart which gate it was fleeing.** A haul with no safe route waits instead. Members of player corporations still forget the gate after a restart.
- **A visible AI ship on an ordinary flight that may not fly its route now warps to a station and docks instead of waiting until nobody is watching.** It docks at its base or the best allowed station in the system it is in; a ship on a journey (mission, ice trip, shipment escort and the like) still stands still as in 1.0.1; this is a known flaw.
- **Pirate pilots are no longer routed into empire high-sec on their trips, and pirates are no longer moved there to attack empire patrols.** Pirates, their shipment escorts included, also find a way round an Incursion that stays out of high-sec where one exists, and a pirate shipment escort takes the shortest road that avoids high-sec. This is the first part only: patrol gangs on saved routes can still cross high-sec, and a trip already under way at the update finishes its old route.
- **Pirates caught in high-sec or a dead-end pocket by the new rule at the update no longer stay stuck there.** A wing that lost its key ships and has no way home outside high-sec is put back at its base, and so is a single pilot who can no longer get home; a pilot fetching a new ship along a road through high-sec arrives without flying it. None of this happens while a player can see them, and a wing in a pocket may first wait up to an hour there for its pilots. Pirate haulers on a special trip take the way around high-sec where one exists; those on saved patrol routes can still cross it.
- **A restart no longer forgets which players are being hunted or were hunted recently.** A small hunt still under way at the restart ends, and its cooldown counts. A pirate leader remembers only its newest finished hunt.
- **Police and guards no longer keep leaving to re-arm over damage they cannot repair.** One that comes into view and leaves it again after each trip can still make a new trip each time. A ship that vanished without a trace is now named once in the log, and the Monitor's corporation inspector polls every 30 seconds.
- **A pirate mining fleet no longer loses the record of its load when planning its next trip fails.**
- **An agent no longer offers you the mission you just did, also after a server restart.** LU now reads your saved mission history to see what an agent offered you. LU mining and station courier agents draw from all their jobs instead of three a day, the LU courier jobs never give the same kind twice in a row, and a freight courier agent with several routes gives you another route when you ask again right after an offer (if you did other missions in between, a route can come back; with one route it is the same route). Combat agents still have 16 missions a day.
- **LU missions fix several small faults: an accepted chain part that runs out of time is recorded as quit, the faction pays a supply time bonus exactly when you got it, and the on-screen objective is for the site you landed at.** The Monitor also counts a mission quit after a restart, and supply offers and briefings recover better.
- **Mining missions, the X-Eve load watchdog and traffic protection are always on.** Their three on/off settings are gone; an old settings file that still has them starts normally and the value is ignored (a world that had X-Eve switched off no longer gets the old hourly family estate income).
- **Corporations now take their Corp LP tax from members' combat mission LP, and the Corp window shows the LP each member earned and the corporation's total.** With the tax rate at 0 nothing changes. The window's LP totals count only from the update on.
- **The Corp window's Centers tab shows saved minimums of 10 or more in full, and its longer labels no longer run under the number boxes.**
- **Paying out loyalty points no longer gets slower the longer your world has run.**
- **The freeze of 10 to 30 seconds a few minutes after start, on worlds with player corporations, is fixed.** Opening the Corp window right after start can still pause about 1.6 seconds once, and picking the first planet for a new corporation, or for a free planet slot, can pause up to 3 seconds once.
- **New Monitor slider for the corporation recruitment rate in the player view's Sandbox options.** It sets the same value as the operator setting (0.5x to 10x, default 1x).
- **Faction factories build for other bases again instead of counting resident pilots' spares as free stock.** Pirate factions gain most; expect them to use more minerals for a few days, and some hulls stay held back by the premium limit.
- **Faction spare ships and fittings are handled consistently: freight and refit checks follow the reserve-depth setting, and a fit recovery gives as many copies as the first issue.** A merged faction balance is no longer overwritten by starting capital, and a first or handed-back hull is no longer shown as replacing a destroyed one.
- **A faction refinery run that lost its minerals after its ore was taken is now paid what it is owed, by itself.** Each is checked once per server start (at most 5 released per economy pass), and what cannot be proven stays set aside.
- **The Monitor and `/economy status` now show refinery runs and factory jobs that are set aside or still waiting.**
- **Monitor settings tell the truth about saving: a features save answers for each file, and a failed re-time of industry jobs can be retried.** A server restart forgets that pending retry. Conflict loss and kill-credit counters count each loss once.
- **Apply in the Monitor works on the first click.** A dropdown closed with the keyboard no longer freezes its section.
- **Long-running worlds stay tidier: finished capsuleer recovery records are removed after 7 days, and a failing economy stage is logged even past the 64-stage limit.**
- **A new world's start waits out a busy market, corporation explorers start no site while saves are behind, and the log shows where X-Eve spends its start-up time.**
- **The freeze of a second or more when pirate home ore sites first appear is fixed:** the server no longer saves after creating each site. Renewals after a long stop still save once per ore slot.
- **An update dry run leaves the install folder untouched, checks free space before copying, and leaves no copy behind after Ctrl-C.** The settings carry also keeps retired settings in your file, and after Ctrl-C the tool may finish copying the current file before it exits.
- **LU no longer contains its portrait download scripts.** Use the install's own portrait tool or another downloader, as [docs/BOT-PORTRAITS.md](docs/BOT-PORTRAITS.md) describes.
- **On Linux the update can now bring a ready-built market program, for a folder whose own is missing or not verified.** It needs a 64-bit PC with glibc 2.34 or newer; if it cannot be used, the update still goes through and says how to build it, Windows players still build it themselves, and with the Linux launcher (`evejs-linux-launcher.sh`) a new, copied or moved folder still needs Prepare/Verify Runtime Compatibility as before (V0nCleef's launcher accepts the program at once).
- **One AI help call now covers the attackers of an area, and a faction can run five calls at once instead of three.** An attacker within 5 gates of where a call began, on the same side of the high-sec line, joins it and shares its 12 wings, or gets a call of their own when fewer than 4 places are free and a call is free; a quiet call is ended early only to make room for a new attacker, and calls are still forgotten at a restart.
- **Your corporation's miners now take rare ore in reach first: any moon ore, Mercoxit, Arkonor and Bistot.** Only when at least half of the normal mining time is left after the longer trip; mining operations keep their usual rock order, and in high-sec only when the rare ore is worth at least as much as the plain ore they would mine otherwise. A moon belt nobody has visited yet, or one that has just renewed, is usually taken only an hour or more after the first look.
- **Mining saves are much lighter.** When AI miners or players mine an asteroid in a loaded system, the server now usually saves only that asteroid instead of every asteroid in the system, so systems with many miners stall far less. Mining in systems that are not loaded is saved as before. Ore, mining cycles and orders are unchanged.

## 1.0.1 (261221.2)

Fixes and small additions on top of 1.0. Settings and saves carry over; no world conversion.

- **Skill plans (yours and your corporation's) hold up to 1000 skills instead of 150.** The limit is the new setting `skillPlanMaxEntries` (default 1000, from 150 to 5000). A plan you saved earlier always opens, even if the limit is lowered later; only saving a longer one is refused, and the server's refusal names the limit (the game window may still show its generic "Unable to save skill plan!"). Whether the game's own plan window accepts more than 150 entries is checked in game.
- **Corp ops keep their ships and ore when an ore field expires.** The op's ships on it are no longer removed and the ore in their holds is no longer deleted.
- **A returning mining op that got stuck now finishes.** Any op still stuck after 2 hours is named in the log.
- **A refused ore delivery keeps the ore waiting at the HQ office** instead of losing it, and the op's wait line says so.
- **A corp op heads home before the wallet receipt limit is reached,** so no receipt is dropped.
- **Corp sale runs and PI pay stop retrying a refused payment,** no longer count sales twice after a restart and no longer flood the journal. A run that cannot be paid closes with a visible note.
- **Taking a ship kit retries on a repackaged hull, and a failed take gives the corp hull back.**
- **A member who left gets the buyback money back once,** and only when the sale was really refused; the refund survives a restart.
- **New Monitor setting "Recruitment rate" (0.5x to 10x, default 1x)** for how many applications corporations get per day; the daily caps are unchanged.
- **A new world's first start no longer rolls back because of one bad pilot or station.**
- **A cut-off population save rolls back fully, and a half-written save stops the start** instead of loading a broken world.
- **The economy history save and a stuck factory job are fixed.** A factory job that hits a stock clash stops retrying and frees its slot; the clash itself is not removed.
- **A mining wing recalled or timed out between belts hands in its ore once.**
- **Pirate home deposits are no longer removed early.**
- **A new world skips a mining wing whose fit cannot be rebuilt** (one warning) instead of failing.
- **Supply missions are always on** (their switch is retired). An orphaned supply mission is released after 7 days and its ISK is kept.
- **Global mission rats fall back to stock NPC profiles** when an LU profile is missing (one warning).
- **If the market stock refresh stalls, the Monitor warns** and the market keeps the last good stock; no stock is made up.
- **A trade war with no faction pilot to announce it is logged once** and announced when one exists.
- **A recovered pending killmail is given up after 7 days,** and a flight that keeps failing retries slowly after 6 fast tries.
- **Oversized Monitor messages get a clear error, LU Command retries its login data and shows true `/lucommand` messages.**
- **The Monitor opens the market file per request,** so the launcher can update it while the Monitor runs.
- **Server load:** the load governor no longer stays "warming up" for ever; start-up cleanup runs after 15 minutes even while players fly; the Monitor names the one part that is not saving.
- **Update tool:** mistyped options are refused and `--help` never changes anything; it prints recommended setting changes; a start refused by the readiness check stops; releases ship a per-file checksum list (`lu-<release>-files.sha256`).
- **Six dead settings are removed** (four `industrialMiningCrews*`, `newCharacterStarterProgression`, GroundUnsupplied). Your settings file is carried over byte for byte by the update.
- **LU Monitor killmail and market pictures load again after a restart.** The start scripts build the market tree before the icon cache, and a Monitor started with an empty icon book reads `icons.json`. Thanks to AsyrDFC for the report and TNWanderer for the analysis and patch (#4).
- **Pilots show their own face.** Every pilot gets one face from the pool of CCP agents that have a real portrait, matched to its gender and race, the least worn face first, and keeps it for good (pilots from LU 1.0 get theirs once, on the first start after this release). The pictures are not shipped: start the server once, then
  download them as [docs/BOT-PORTRAITS.md](docs/BOT-PORTRAITS.md) describes.
  Before this every pilot showed the placeholder. Industrial hirelings and crew keep their face on their contract too. Thanks to TNWanderer for the report and patch (#5). [Details](docs/BOT-PORTRAITS.md).

## Unreleased

- **Any market seed is left as installed.** LU no longer clears or edits the market it starts on, and adds no starter shop or start stock to a market you bring. LU also no longer moves a market's orders onto each system's main station unless the market is LU's own Standard Market: a market you bring keeps its stations as installed. Worlds made before this keep their shop and stock as they were. (Before this, a seed that only covered Jita and New Caldari could be mistaken for the old starter market and emptied at first start.)

### New features

- **A fresh install starts with LU Command hidden and corporation Operations switched off; LU Corp works as before.** On a fresh install the LU Command Neocom button, its star-map keys and the "Open LU Command" button in LU Corp are gone, and `/lucommand` says it is turned off (`/lucommand corp` still opens LU Corp). In LU Corp the Operations tab is gone: the server refuses to create, schedule, call, reinforce, join or move an op with a plain message. An op that is already running still finishes, pays out and brings its members home, and a scheduled op that has not been called goes back to draft. Two settings control this, both off by default: `luCommandWindowEnabled` and the new `luCorpOpsEnabled`. **Existing worlds:** a world that already has `luCommandWindowEnabled` in its `config/xeve.json` keeps LU Command ON; Operations are OFF after the update until `luCorpOpsEnabled` is set to true. Run `tools/lu-update/set-corp-ops-on.py <install dir> --add-missing` BEFORE the first start with this build (so scheduled ops are not turned into drafts at that boot), or without `--add-missing` after the first start.
- **New worlds start from a clean, freshly built Standard Market.** The market file a new world begins with (skillbook shelves, Upwell cores and Planetary Interaction command centers at the regional hubs, minerals at 783 stations) is now built from scratch, with no history of any earlier game in it. The starter shops are still recorded when the world is first created.
- **The Monitor's Killmails page reads like a killboard.** The week's six most valuable kills, then every kill in a table you can sort, search and scroll. A kill's page shows one square for each slot the ship has with the module's icon in it, the victim and attackers with their portraits and logos, and what was destroyed or dropped. Your own losses to rats are listed too, marked NPC. So that pictures can load, the player view is now sent character, corporation and alliance IDs.
- **The Monitor's Station View opens where you are docked, and the Market tags only real NPC seed stock.** Station View fills in the station you are docked in, loads "Jita" as Jita IV - Moon 4 - Caldari Navy Assembly Plant, and needs only Enter. Its sell and buy lists scroll and filter on their own, and the whole station is read, not a page at a time. The Inventory Pricer's route opens in a pop-up. Only goods the Living Universe factions freighted in (freight-delivered stock) lose the NPC SEEDED tag; other Living Universe stock keeps the old label. The Atlas map zoom is now smoother. Restart the LU Monitor.
- **The Monitor's Market has My Orders, Fit Finder and Inventory Pricer.** Under More Services: your open sell and buy orders; where a pasted fit is cheapest to buy; and where what is in your cargo or hangar sells best, with a route.
- **The Monitor switches between logged-in characters, and the Inventory Pricer can limit buyers by security.** With several characters logged in, click the corner portrait to pick one; My Orders, the Pricer and the Station View follow. The Pricer has High-sec only and Exclude null-sec boxes.
- **`undo-update` is fast, exact about named backups, and restores the world as it was stopped.** The safety copy of everything you played since the update is now a plain byte snapshot when every store was closed cleanly (seconds on a large world instead of the minutes a full rewrite took), and it is checked before anything is put back: a damaged safety copy stops the undo with nothing changed. Restores put a stopped world's write-ahead file back with its main file and never leave a stale shared-memory or journal file beside them, so an undo after a crashed start returns the exact bytes the backup holds. `undo-update --backup <name>` is accepted only while that backup is still the newest rollback point: once a later update ran, it is refused (`UNDO_WINDOW_CLOSED`) and undoing the newest update is named instead.
- **Combat Logistics is now called Combat Supply Hauler.** The Combat career's second ship hauls supplies for the combat center; it is not a remote-repair role, and the LU Corp Ladders page now says so. Plans and fits you saved as `[Auto Corp] Combat Logistics <N>` keep working.
- **Fleet ops fill Tackle and Scout slots with trained pilots.** Tackle and Scout are now extra career tracks of Combat (`[Auto Corp] Tackle <N>` / `[Auto Corp] Scout <N>`): every Combat pilot trains them and the corporation builds a Rifter and a Merlin kit for each pilot (two spares per kit, like any second ship). A fleet op gives its open Tackle and Scout slots to pilots whose ship is ready and puts their own ship back afterwards; a named pilot without a ready ship is refused with the reason. Existing corporations get the Tackle and Scout example fits and plans once; nothing else they deleted comes back. [Details](docs/living-universe/guide/11-ai-pilots-and-corporations.md).
- **Factions sell spare gas, salvage and PI goods, and build for the market (off until enabled).** The switches
  `livingEconomyMarketGasSurplusEnabled` and `livingEconomyMarketPiSalvageSurplusEnabled` list what a faction
  harvested, salvaged or made above its own factory need; `livingEconomyMarketProductionEnabled` builds T1 ammo,
  modules and drones for sale on leftover factory slots (at most a quarter of them).
  [Details](docs/NPC-STATION-TRADING.md#surplus-gas-salvage-and-planetary-goods-7-dec-2026).
- **A tackled mining ship keeps fighting while pointed at its exit.** When a mining fleet is attacked and one hull cannot leave because a player holds it with a warp scrambler, that hull now turns toward the point its fleet warped to and fires from there, instead of circling its captor. If the tackle breaks it warps to that point.
- **Five new courier jobs, on by default.** Hot Cargo (two weak frigates wait at the destination), Rush Order (short bonus window), The Tail (a frigate shadows you), Long Haul (15-25 jumps, no null-sec, a load of at least 300 m3, paid by the jump) and Blockade Run (level 3 agents and up: into a null-sec NPC station hub, or from level 5 agents to a pirate headquarters; pays well above a Long Haul, from level 4 its cargo does not fit a shuttle, and three runs in four have a gate camp waiting at the far end). They make up half of a Distribution agent's courier offers; `luMissionsCourierJobsSharePercent` sets the share (default 50; 0 = off, 100 = only the new jobs).
- **Nine new kinds of LU combat mission**, and combat missions now draw enemies that fit the agent's faction.
- **LU mining missions have fair rats and a story each.** Guarded pockets no longer draw random commander ships, battleships included; each pocket has its own ordinary rats in a few waves, its own agent story and a line on screen when you land, and briefings warn when rats are cruisers.
- **Pilots take a moment to notice a decloaking ship.** After a gate jump cloak or cloaking device drops, Living Universe ships wait 1-2 s before targeting it, on top of their normal lock time.
- **LU Corp member ships show as corp mates.** Explorers, salvagers, PI ships, combat-op ships and on-grid haulers now belong to the member, not to an NPC corp, so corp mates see the corp-mate flag and the member's name and other players see an ordinary pilot, not an NPC. They carry no NPC bounty, haulers now carry their member and the corp's alliance, and a ship in space follows its corp when the alliance changes (checked once a minute).
- **Hostile wings hunt the player (ON by default; no combat probes).** `livingUniverseGankEnabled` now ships on (owner 2 Dec 2026). In low and null sec, when a player lands on a grid or enters a system (or a combat wing arrives where they already are), one roll (20% low, 30% null) may send one point-carrying combat wing after them. The wing searches with the previous hunt logic: its own scan narrows you to public warp destinations — stations, gates, planets, moons, belts and anomalies (so a player inside an ore anomaly can be found) — and it visits them nearest-first, looking with its own 250 km sensors; it commits only when it really sees you. There are no probe launchers, no Combat Scanner Probes and no simulated probes; a player at a private safe spot cannot be found. A wing never hunts you if your standing (or your corp's) with its faction is above 0. Cloaking, docking, jumping or logging out makes it give up; the same wing leaves you alone for two hours. [Details](docs/changelog/living-universe-gank.md).
- **Faction buy orders buy in bulk and clean up their leftovers.** NPC corporations now buy raw materials in lots (a full shipment, with a minimum per material class) instead of posting 1-60 unit bids, and each faction keeps one buy order per item at a system's main station. Old buy orders sitting at side stations, duplicate orders, and orphan orders the economy had lost track of at a main station are withdrawn and their escrow returns to the faction wallet; an orphan order left at a side station stays open with its escrow for now. Faction buy orders also expire after 30 days by default now (`livingEconomyFactionOrderExpiryEnabled`, on), with leftover long orders running out over a week.
- **Phantom ice bids buy 600 blocks.** A phantom bid for raw ice is 600 blocks instead of 60, so ice has a real buyer again; the station's daily budget still limits what it pays out.
- **LU owns preserving world upgrades.** The updater and new `lu-update.js migrate` command validate the actual saved contract, rehearse against a verified full backup, and protect player, NPC, corporation and market progress before committing. Unsupported prototype worlds refuse without a reset. Rollback stays pinned until the exact upgraded world completes LU startup and durable saves. [Supported paths and recovery](docs/LU-WORLD-MIGRATIONS.md).
- **Standalone Market seeders preserve existing databases.** Set a fresh output path to build a new seed while keeping the existing orders and history. [Seeding instructions](docs/RUNNING.md#the-market).
- **One market station per system.** Faction stock in a system now trades at that system's main station: old faction sell asks at the other stations are cancelled and their stock moves to the main station, and surplus stock left at side stations is carried there by real hauler jobs (minimum load 1,000,000 ISK, 8 such jobs at a time). Switch `livingEconomyMarketSideSurplusHaulEnabled` (on by default; it needs station trading and surplus selling). Log lines `[MarketOneStation] moved=N` and `[MarketSideSurplus]`.
- **A big multi-sell no longer freezes the market window for seconds.** Selling a long list of stacks in one go waited for the disk once per stack (one owner multi-sell of 42 stacks took 16 s). The order records of the whole list are now saved once, before the items move into escrow, so a list takes one wait instead of one per stack; nothing about prices, fees or the order of events changes. The log gets one line per multi-sell (`[MarketProxy] multi-sell timing`) with where the time went.
- **A system's expired sites no longer freeze the game for a second.** When many sites in one system ran out at the same moment, the server renewed all of them in one go (one owner log showed a 1.2 s stall). It now renews at most 4 per step and the next step follows at once, so every site is still renewed exactly once, just in small pieces. The log gets one line per step (`[GlobalSiteScheduler] lifecycle run`) with the counts and where the time went.
- **Pirates in LU combat missions arrive in groups and stay quiet until you come close.** A wave stands in one to three groups, the first 44-46 km from your arrival and each later group 10-12 km further out, and a group wakes only when you come within 20 km of it or hit it. The kill bounty is unchanged.
- **A Short spare-hull row in the LU Corp window says why.** Open it and it names what is short (the hull, or which modules, with the numbers) and which ship order, project or other fit took the stock first. Display only: the corporation plans in the same order as before.
- **Corporations cap blueprint copies at 10 per type per research center.** A new copy job makes only what fits under the cap, copies already made are kept, and one extra copy may still be made for a waiting batch that no copy there covers.
- **Corporation miners also work ore anomalies near home**, at the same share the faction miners use (`livingUniverseOreAnomalyMiningPercent`).
- **Corporation mining operations wait for your order.** A called operation rallies at its staging system and waits ("Waiting for your order", no time limit) until you send it to a belt from LU Command; it no longer starts mining by itself.
- **Corporation centers: choose how pilots are spread.** Each center has an auto or even switch and a minimum number of pilots per role (mining and combat place pilots now). An empty center a pilot could use shows a line on its card and the CEO gets one mail per empty spell.
- **Corporation centers and copy goals are easier to read.** A center's pilot-distribution boxes sit behind a `+ Distribution` line (closed until clicked) and refining is no longer among them (it has no pilots to distribute); a center below its minimum says why (`short 3: 2 hull too small for this sec, 1 out of range, 0 held/on op`); the sale count under a center always shows its number (`0 selling`). Work Queue > Copying draws each research center as a collapsible list, and every blueprint's goal shows its number (10 by default) and saves when changed. A goal is no longer capped at 10: the CEO can type any number up to 1000, and the corp then keeps that many copies of that blueprint (the limit of 10 per blueprint stays the default).
- **Faction miners travel for ore their factories lack, and more low-sec mining traffic.** A faction miner can fly to an ore anomaly up to 15 jumps away in its own high-sec space when ore is short and the trip pays better (8 such trips per faction at once). Each faction can run up to 8 idle low-sec mining expeditions (was 1; `livingEconomyLowsecIdleExpeditions`). The Modulated Deep Core Strip Miner II is built the normal way with more datacores (supply default 6 to 10).
- **Corporation members show in Local and the station guest list.** A member in space or docked is listed like a player, and appears as docked or undocked when it docks and undocks; its ship keeps the member's name and owner.
- **LU Corp starts with editable T1 examples.** New corporations receive one starter fitting per role,
  matching skill plans and a shared basic-skills plan. Change, add to or replace them in the normal corp windows.
  Existing setups are kept. [Details](docs/CORPORATION-STARTER-EXAMPLES.md).

- **Empire miners go for rare ore on purpose.** With empire deep ores on, an empire's idle mining wing now looks for Arkonor, Bistot and Mercoxit first on every check, and will travel up to eight jumps for them (other ores stay at five). Its own switch `livingEconomyEmpireDeepOreTripsEnabled` is on by default. The server log also gets one `[IdleExpedition]` line per faction every ten minutes saying why it did or did not go.

- **810 new global combat missions (on by default).** Security agents now also offer the thirteen global enemy groups of
  the 2 Dec 2026 plan: Mordu's Legion, mercenaries, the five empire navy-deserter groups, Equilibrium of Mankind, clone
  soldiers, Sansha incursions, Triglavians, Sleepers and Drifters, at mission levels 1-5 for most groups (clone soldiers
  1-3, Sansha incursions 2-5, Triglavians and Sleepers 3-5, Drifters level 5 only). A new switch
  `luMissionsCombatGlobalEnabled` (on) and a share `luMissionsCombatGlobalSharePercent` (default 25: about one offer in
  four, so the day's list mixes both families) control them; 0 or the switch off leaves the old offers untouched.
  These missions come in three-part arcs whose later parts are offered at the same agent after the previous one is
  finished, and their briefing text is generated per group and level band. Their ISK reward follows the mission level and
  its site's difficulty; their loyalty points scale with the agent's system security and your Connections skill, as for
  the game's own missions. [Details](docs/living-universe/guide/80-other-features.md).

- **Station-supply, courier and freight missions are named "Freelance job".** Agents already offer these deliveries to any pilot; the title now says "LU - Freelance job: ..." so they read as jobs. No rule changes; a mission accepted before the update keeps its old title.
- **LU Corp miners mine in view (on by default).** When you are in a system where a corporation member is doing its everyday ore mining, it appears at its belt in its own ship and fit and mines there. When nobody is in the system it mines virtually, as before. The ore it mines in view is paid to the corp like any other window, and the time it was seen counts once, so nothing is mined twice. If you are still in the system when its window closes, only the time it was seen mining is paid (a window is 15 to 30 minutes). `playerCorpIdleOnGridEnabled` (config/xeve.json, env `EVEJS_PLAYER_CORP_IDLE_ON_GRID_ENABLED`) turns it off. Hauling in view is not part of this.

- **LU Corp haulers fly in view (on by default).** When you are in a system a corporation courier or center haul is passing through, its hauler appears there in its own hull: it undocks, flies gate to gate and leaves, at the place its trip clock says it is. Cargo, pay and arrival stay the virtual result and nothing is saved, so a restart or leaving and coming back shows one hull and the trip is never counted twice. A hull shot down in view is not drawn again in that system and does not change the trip. Work trips and relocations are not shown yet. `playerCorpHaulOnGridEnabled` (config/xeve.json, env `EVEJS_PLAYER_CORP_HAUL_ON_GRID_ENABLED`) turns it off.

- **LU Corp ratters fly in view (on by default).** When you are in the system a corporation member's everyday ratting is in, its pilot appears at a combat site there in its own hull and leaves when you do. It is a picture of the window: bounty, loot, loss, ammo and tax stay the virtual window result, nothing is saved, and a hull shot down in view changes nothing and is not drawn again in that window. The system shown is the one of the member's last closed window (a window settles after it ran). `playerCorpCombatOnGridEnabled` (config/xeve.json, env `EVEJS_PLAYER_CORP_COMBAT_ON_GRID_ENABLED`) turns it off. A member is drawn by one view at a time (hauling, mining or ratting), and a combat mission window is not drawn (the pilot is at the agent's site). Real fights with the site's rats are not part of this.
- **Corp combat pilots run missions (on by default).** A combat pilot of a player corp now runs a virtual daily mission for a Security agent near its base instead of only ratting, and earns the LU combat mission reward in proportion to the time worked on top of its usual rat bounties and loot, plus loyalty points on its own LP wallet. The CEO sets the range in jumps and the top level (1 to 4) in the LU Corp window's Settings; the ship caps the level (frigate 1, destroyer 2, cruiser 3, battlecruiser 3, battleship 4, T2 one step up), and pilots earn higher levels by finished missions. No agent in range: they rat as before. Switch `playerCorpCombatMissionsEnabled`. [Details](docs/living-universe/guide/11-ai-pilots-and-corporations.md).

- **Install LU with the update tool.** Run `lu-update.js install` on an unpacked numbered release to
  create a separate copy for a fresh world. The tool records the version and the files it owns so
  later updates and backups can use the same install. Finish the normal runtime setup in that folder.

- **Pirate wings can scan a player down and gank them (off until enabled).** `livingUniverseGankEnabled` (config/xeve.json, env `EVEJS_LIVING_UNIVERSE_GANK_ENABLED`; nine more `livingUniverseGank*` settings tune it). In low and null sec, when a player lands on a grid or enters a system (or a pirate wing arrives where they already are), one roll (20% low, 30% null) may send one pirate wing with a warp scrambler or disruptor after them. [Details](docs/changelog/living-universe-gank.md).
  - The wing waits out a hidden timer, then runs a one-minute simulated probe scan that a D-scan can see (the probes carry the scanning pilot's name), and warps in 10 km from the player to tackle and kill. Cloaking, docking, jumping or logging out makes it give up, a warp cancels it once the scan has begun, and the same wing leaves that player alone for two hours.
  - Low sec never kills the capsule; null sec does, five seconds after the ship dies. Cruisers and larger find a player anywhere; frigates and destroyers only a player on an anomaly. No ship is fitted with probe launchers.
  - The LU Monitor shows "Ganking" with the target and the time left.
- **LU Corp v2: a corp window of our own (selectable; the default stays Tokeiito's window).** Overview with what blocks the corp, Members, Where (members
  by system, show on the star map, pick them and draft an op sized for them), and Operations that show who would answer
  a call and why the others cannot. The Sandbox switch "Corp window players get" picks
  LU Corp or LU Corp v2, for the next login; the same LU Corp Neocom button opens either. [Details](docs/living-universe/guide/50-lu-monitor.md#in-the-game-lu-corp-v2).
- **LU Corp v2: a corp window of our own (parked until after 1.0).** Built (Overview, Members, Where, Operations) but not offered:
  the Sandbox has no "Corp window players get" switch, a saved `luCorpUiMode` of `ours` is ignored, and every player gets LU Corp
  (Tokeiito's window). The code stays in the tree. [Details](docs/living-universe/guide/50-lu-monitor.md#in-the-game-lu-corp-v2).
- **LU Corp: any function on any hangar division, and any payment from any wallet.** The CEO can put Industry, Blueprints,
  Assets, Consumables and Trade goods on any of the seven divisions, even all on one; and choose which wallet pays job install
  fees, wages and the reprocessing tax, and which wallet takes the corp's share of op bounties and the corp tax (Master or a
  division, one wallet for all is allowed). A risky mix is never refused. Existing corps change nothing (hangar divisions as
  saved, every payment on the Master wallet). Hangar divisions are set in LU Corp's Settings: picking a division for one
  function leaves the others where they are, so any function can share any division, even all on one. The Settings page also
  has a wallet picker for each payment (job fees, wages, reprocessing tax, op payouts, corp tax in; default Master) and the
  blocked-job mail switch (default on); each setting has a short line under it saying what it does and its default. The risk
  warnings of LU Corp v2 are parked until after 1.0.
- **LU Corp: the Blueprint Fund can be the master wallet.** With the fund on division 1 (the Master wallet) nothing is set aside
  and nothing moves (the server logs one line about it); switching to it gives back what the fund had set aside. Fund divisions
  2-7 behave as before. LU Corp's Settings offers "Division 1 (master wallet)" for the fund.
- **LU Corp: the Trader can take goods from every corp hangar division when it sells.** Corp sales no longer fail for want of a
  take role; there is no stored assignment, so nothing needs fixing in existing corps.
- **LU Corp: mail when corp jobs are blocked (on by default).** The CEO gets an EVE mail "Corp jobs blocked" when jobs cannot be
  done because a wallet lacks ISK or a material is missing, once when the block first appears and one summary at login, never
  repeated while it lasts. Examples: "Master wallet has 64,210 ISK, Miner I needs 1,250,000 ISK." and "Pyerite missing:
  Miner I needs 4,810, 2,100 there." Switch it off in LU Corp v2 Settings (CEO only).
- **LU Monitor: a new look for the player view.** It opens on a landing page with a door each to the Market, Atlas and
  Killmails, and the LUmon menu at the top left (Atlas, Market, Killmails, a gear for Sandbox options) replaces the tab
  bar. The Atlas fills the window with a Statistics panel. The Market is rebuilt as the game's Regional Market window:
  Browse and Quickbar (star the items you want), Details and Groups, Sellers and Buyers with Jumps, ISK / jump, when each
  order expires and an NPC SEEDED tag, Price History (1M to MAX), an Origin System box, and a region menu with
  **New Eden (All Systems)**. The Market opens on the region your character is in; searching a system switches to New
  Eden; Station View, Inventory Pricer (work in progress) and Fit Finder (work in progress) open as windows of their own.
  Killmails and Sandbox options get the same look, and your character's name, wallet and portrait show in the corner
  (restart the server once for the expiry, NPC SEEDED, New Eden and character readings). Debug mode is on the landing
  page. [Details](docs/living-universe/guide/50-lu-monitor.md#player-view-and-debug).
- **LU Monitor: the Market works like the game's market window.** Pick a region for every item on sale or wanted there,
  in its market group, with units and the lowest sell; a station name opens that station's market. The old Order list
  is gone, and Debug is a labelled button. [Details](docs/living-universe/guide/50-lu-monitor.md#player-view-and-debug).
- **LU Monitor Killmails: LU pilots' off-grid battles.** Ships lost in fights between LU pilots away from any player
  are listed beside grid kills, with the whole fit at base prices (no damage or drops are simulated).
  [Details](docs/living-universe/guide/50-lu-monitor.md#off-grid-battles-in-killmails-since-bundle-29).
- **LU Monitor: browse the market like the game does.** A market-group tree and item search; pick an item and a
  region for its sellers and buyers, or all regions at once with the best price in the universe (the market program
  must be rebuilt for All regions).
- **LU Monitor: price history (on).** `luMonitorMarketHistoryEnabled` (on by default) adds an item's daily price and volume
  chart (all regions together) to the item browser.
- **LU miners need a deep-core strip miner for Mercoxit (on).** With `livingEconomyDeepCoreMercoxitEnabled` (on by
  default), LU faction miners mine Mercoxit only with a Modulated Deep Core Strip Miner II. Every barge and exhumer ore
  fit now carries one (Retriever/Procurer: beside one Strip Miner I; Covetor, Hulk, Skiff, Mackinaw: beside one
  Modulated Strip Miner II) and its pilots train Deep Core Mining; Venture pilots cannot mine Mercoxit. Factions
  invent the module from their Strip Miner I blueprints (datacores and a chance, as in the game). Players, hired crews
  and player-corporation pilots are not affected. The deep-core module mines less per cycle (80 m3 against 120), so a middle-tier barge mines about 23 % less ordinary ore (300 -> 230 m3 per cycle) and a top-tier hull about 17 % less (240 -> 200 m3), all the time, not only on Mercoxit. No crystal is built or consumed by this change (the loaded type is chosen). Existing worlds: a hull issued before this change may still depart with the mining modules it was issued with (its stock record moves to the new fit at the next re-issue), so no miner is grounded at the first start. Each LU faction also receives one Modulated Deep Core Strip Miner II once (saved marker, logged), so the first re-issue at that faction's main miner base (where the module is placed) is not blocked while invention catches up; other bases wait for freight or invention. The module's production bill equals the Modulated Strip Miner II's, so it is not a cheap upgrade. [Details](docs/living-universe/guide/21-mining.md#how-it-plays).
- **Empires can mine Arkonor and Bistot (on by default).** With `livingEconomyEmpireDeepOresEnabled`, low-sec corridor
  belts can also hold Arkonor and Bistot beside the Mercoxit they already had, and the four empires may mine them (never
  Crokite). Belts already generated keep their ore: the switch reaches only belts generated after it, and an
  existing world takes it on the first start on this version only if it is on before that start (#608). [Details](docs/LOWSEC-RESOURCE-POLICY.md#empire-deep-ores).
- **LU Monitor killmails open as a full killmail.** Click a victim for the ship's fitting, every item dropped or
  destroyed with its value, and every attacker by damage with ship, weapon, final blow and top damage.
- **LU Monitor: load one station's market.** Pick a station in the Market tab to see every sell and buy order there
  and the NPC shop's stock, as the game's market window shows them. Needs the market program rebuilt (new read).
- **LU combat missions (on).** With `luMissionsCombatEnabled` (on by default), Security agents (levels 1-4 in high-sec,
  1-5 in low-sec) offer 975 "LU - ..." combat missions against their system's local pirates: thirteen site designs with the
  game's own scenery, three jobs each (clear, destroy a target, recover an item), sized and paid like the game's own
  missions of that level. [LU combat missions](docs/living-universe/guide/80-other-features.md#lu-combat-missions-on-by-default).
- **LU mining missions (on).** With `luMissionsMiningEnabled` (on by default), Mining agents of level 1 to 4 in high-sec and
  low-sec offer 74 LU missions built from the game's mining pockets, titled "LU - ...", with exactly the ore asked in
  the rocks and stock pay; `luMissionsMiningSharePercent` (default 100) sets how many of those agents' offers are LU
  missions. [Mining missions](docs/living-universe/guide/80-other-features.md#lu-mining-missions-on-by-default).
- **Station couriers for high-sec and low-sec Distribution agents (on).** With `luMissionsStationCourierEnabled` (on by default), a Distribution
  agent with no supply or freight mission offers a themed courier ("LU - Courier: ...") to a station of its own faction;
  `luMissionsCourierSharePercent` (default 100) sets how many of those agents' offers are LU couriers.
  [Station couriers](docs/living-universe/guide/80-other-features.md#station-courier-missions-on-by-default).
- **Supply missions say what is short.** The title names the kind of good ("LU - Station Supply: Minerals"); a supply
  mission's time bonus can no longer fall back to the full table bonus when `luMissionsShortageBonusPercent` is 0.
- **Courier missions along real LU freight routes (on by default since bundle 28).** With `luMissionsFreightCourierEnabled`, a
  Distribution agent where LU faction freight starts sends you to that route's destination with the good its
  haulers carry, for the normal courier reward. [Freight couriers](docs/living-universe/guide/80-other-features.md#freight-courier-missions-on-by-default).
- **Faction stations post supply missions (on by default with the living economy).** With `luMissionsFrameworkEnabled` and
  `luMissionsShortageDeliveryEnabled`, a Distribution agent at a short empire station asks you to bring the good;
  the faction pays from its own treasury and the goods go into its stock. LU missions show under their own title,
  always starting "LU - ", and briefing in Opportunities and the mission tracker. [Supply missions](docs/living-universe/guide/80-other-features.md#supply-missions-on-by-default).
- **Three new Caldari Navy agents (on by default).** Sobaseki X - Moon 1 - Caldari Navy Assembly Plant has three
  level 1 agents (Security, Mining, Distribution), each offering one LU-written mission with stock rewards; set
  `luMissionSampleEnabled` to false to remove them. The Security agent's site has a Guristas bunker and wreckage to fly
  around, and the Mining agent's rock holds exactly the 5,000 Banidine it asks for.
- **LU Monitor Sandbox: LU features.** Solo haulers and miners, ore anomaly miners, mining orders that stop at the
  ordered amount and new switches (hired crews at ore anomalies, booster parking, ore compression, LU Corp foe tags;
  on by default) can be changed in the Sandbox; each says when the change applies.
- **AI combat wings can scan a player down and gank them (off until enabled).** `livingUniverseGankEnabled` (config/xeve.json, env `EVEJS_LIVING_UNIVERSE_GANK_ENABLED`; nine more `livingUniverseGank*` settings tune it). In low and null sec, when a player lands on a grid or enters a system (or such a wing arrives where they already are), one roll (20% low, 30% null) may send one AI combat wing with a warp scrambler or disruptor after them: pirates and any other non-police combat wing. A wing never ganks a player whose standing with the wing's
  faction, or whose player corporation's, is above 0. [Details](docs/changelog/living-universe-gank.md).
  - The wing waits out a hidden timer, then runs a one-minute simulated probe scan that a D-scan can see (the probes carry the scanning pilot's name), and warps in 10 km from the player to tackle and kill. Cloaking, docking, jumping or logging out makes it give up, a warp cancels it once the scan has begun, and the same wing leaves that player alone for two hours.
  - Low sec never kills the capsule; null sec does, five seconds after the ship dies. Cruisers and larger find a player anywhere; frigates and destroyers only a player on an anomaly. No ship is fitted with probe launchers.
  - The LU Monitor shows "Ganking" with the target and the time left.
- **Up to 20,000 AI pilots, chosen in the LU Monitor Sandbox for the next start.** `livingUniversePopulationSize` now
  takes 1000, 2000, 3000, 4000, 5000, 10000, 15000 or 20000; above 5,000 the server needs much more memory and a new
  world takes longer to start. The Sandbox card "AI pilots living in your world" saves 5,000, 10,000, 15,000 or
  20,000 to `evejs.config.x-eve.local.json` and shows each size's memory. At the next start a saved world grows or
  shrinks evenly across factions and roles: new pilots join with their stock, idle docked pilots leave and busy ones
  finish their job and leave at a later start (manufacturers, scouts and pilots in sight or in a fight stay).
  `/population load` and the Debug Server tab's Ambient population still raise the count live (try again if it says
  the economy is in the middle of a pulse) but refuse a lower one.
  [Details](docs/living-universe/guide/11-ai-pilots-and-corporations.md#the-galaxys-population).
- **LU traffic stays out of Incursion systems (on by default).** With `livingUniverseIncursionAvoidEnabled`,
  haulers, miners, patrols, escorts and pirates detour around a live Incursion or wait docked, and pilots based inside
  stay docked until it ends; help calls to a player still go. Miners, pirate miners and low-sec mining expeditions also
  skip a site whose road enters one when they pick it. LU Monitor shows systems avoided, reroutes and waits.
- **Your NPC corp runs its own industry, and members get their ships from it.** The corp plans goals,
  builds members' next hulls, ammo and stock, hauls, reprocesses, runs PI, sells surplus through its members, and sets
  aside 10% an hour of the Master Wallet above a reserve (the wallet floor, or 50 M ISK) for blueprints it misses, in a
  work queue you can watch in the LU Corp window. Members only work while online, on player-like schedules.
- **LU Corp members buy their ships and reloads from the corp.** A kit costs what the corp paid to build it; the
  member's wallet pays first (a PI pilot keeps its last week of PI costs) and the rest goes on a loan capped at 1 bil
  ISK. Every wage, op profit share, ore buyback and SRP payout repays the loan first. Reloads are charged for ratting
  only, not for fleet ops or a docked rearm. An upgrade keeps the old ship as a backup to fly after a loss. There is no
  switch: kits taken after this update are charged at once, while ships members already hold stay free and carry no
  debt. The LU Corp window shows each member's debt and purchases and the corp's total on the Finance page.
  [Details](docs/changelog/lu-corp-member-ships.md).
- **LU Corp stops paying members who have more ISK than they can spend.** At twice the price of the dearest ship and
  fit a member flies, its wages, ore buyback, SRP, reprocessing tax and op profit shares stay with the corp; the window
  shows the cap and who is at it. [Details](docs/changelog/lu-corp-member-wallet-cap.md).
- **LU Corp sells where the buyers are.** Members carry surplus to the seen region whose bids pay most and sell it
  there; scouts look at regions the corp has not seen, sale jobs build only what a seen bid buys, and unsold moon ore is
  reprocessed for its minerals. [Details](docs/changelog/lu-corp-regional-sales.md).
- **LU Corp sells without crashing its own prices.** It sells each pass only down to a stop (unit cost, or the 30-day
  low when that is unknown) as its own sales push a bid down, builds for sale by what the next unit nets, and keeps sale goods in a sale-only
  Trade goods division; a Market stance setting and a Market page. [Details](docs/changelog/lu-corp-selling-v2.md).
- **Each corp sets its own career ladders.** A step is the corp's `[Auto Corp] <Occupation> <N>` fitting and skill plan;
  members train its plans and fly its fits; plan edits ground no one. The ore buyback is always on, and haulers became
  industrialists with Hauler, Trader or Scientist work. Fleet ops end on a time limit and pick targets they can hit.
  If the pilots who can actually join are too weak for the selected site, the op stays a draft and their current work continues. Site kills are tracked separately from nearby pirate kills when a fleet switches off grid; saved progress without reliable attribution waits instead of granting more virtual kills. A kill awaiting the next poll is reported before the last observer's departure removes the live fleet. A watched fleet waits for the dungeon to finish its waves before returning or handing a site over to explorers. Its report also credits a confirmed sentry kill when the sentry leaves no wreck. Issued combat ships launch with their recorded condition. They carry battle damage through observer changes and recall, and a combat loss removes the issued ship that actually fought.
  A fleet that opens a fresh combat anomaly with fixed waves keeps the exact defeated enemies and surviving NPC damage across a server restart.
  A fleet at a previously opened combat anomaly with an existing fixed wave and no observer returns with a reason in its report. Any stock already requested settles once.
  Saved fleet reports record the type and quantity of ammo withdrawn from corp stock, with incomplete totals flagged for older operations.
  Issued combat ships retain loaded ammunition across observer changes and restart. Returning combat pilots wait for station repairs on their assigned ship before resuming their careers.
  A saved ammunition receipt can clear while the server finishes saving unrelated items.
  The CEO can set a Master Wallet reserve in LU Corp settings. Unpaid fleet repairs and pilot shares wait when they would spend through it.
  An accepted fleet kill keeps its wreck and bounty across restart, including when an anomaly wave reuses a rat's runtime ID.
  Issued fleet missiles resume from their last saved flight position after restart. Recall lets a paid missile finish, and a ship loss preserves missiles already in flight. A recovered shot can finish in an empty system or while a player returns. If saving the target's loss fails, the original missile waits and retries the save.
  Fleet Recall stays available during a home-system operation, and the RTS command cards use the client's supported label sizes.
  LU Command keeps the same selected fleet pilot when the map switches between a live hull and its off-grid marker.
  A fleet ship's hover card shows its own squad when viewed from another squad's tactical grid.
  A late confirmed kill from a nearby site pays its bounty once, preserves the assigned site's progress and counts toward the fleet's profit shares.
  A mining crew finishes its paid cycles when recalled or when the last player leaves the system. The crew keeps the issued fit, credits the ore once, and starts off-grid mining from the handoff time. Sealed deliveries can finish after a server restart.
  Paid mining resumes with the time and capacitor charge it had saved. Later cycles wait for the last extraction to be saved before spending capacitor again.
  Fleet combat reports show profit shares based on time under orders, confirmed repair costs, and the recorded valuation of rounds fired.
  CEOs choose the pilot profit share near the top of new mining and combat drafts, including 0%. The call and scheduling controls become available once a share is saved. Mining reports show ore values and price sources, including catalog fallback.
  Fleet calls wait for the pilots' career handoff to be confirmed. Returning pilots resume careers only after their saved return is acknowledged, including after restart; delayed saves leave the fleet pending without blocking stop or recall.
  The Operations window shows when a fleet is finishing its return or the operation is being finalized after the travel countdown ends.
  Fleet loss reports show no cash SRP owed for corp-supplied ships.
  Dismissing a Corp pilot keeps issued ships and fitted items tracked until their return is confirmed, including after a restart. Pilots still assigned to a fleet must be recalled before dismissal, and the Members window explains why.
  After delivery and repairs, the corp pays each pilot by time under orders. A share waiting for funds stays owed while pilots resume work.
- **A redesigned LU Corp window.** A grouped menu, Overview by area, Members, Ladders, Production with Blockers, Jobs
  and Work Queue, Finance, Market, Programs, Settings and member detail, in three window sizes.
- **Corp combat hulls warp out before they die.** A fleet op's hull running low on tank leaves the fight, recovers off
  grid, and comes back (or goes home), and repairers, hardeners and capacitor boosters on those hulls now run. Each op
  can switch it off; `pilotBrainEnabled` and `playerCorpOpHullEscapeEnabled` turn it off for all.
- **Hired mining crews can work an ore anomaly.** `/hireling order <crew> mine <siteID>` takes an ore anomaly's site
  ID as well as a belt's. The crew mines that anomaly and moves on to the next free ore anomaly in the system when it
  runs out, or to a free belt there. Its Industrial Operations bookmark points at the anomaly.
- **Which ore anomaly a hired crew takes, and how fast it moves on.** A crew moves on when its anomaly runs out or ends,
  within about 30 seconds and also with nobody in the system (with no free site it stands down and tries again later).
  It takes only an open ore anomaly with ore left and no rats still there, never a pirate home-backup deposit, and it
  counts as the anomaly's one mining wing: NPC wings and other hired crews keep off it (NPC solo miners may still join),
  and a crew is refused an anomaly a wing already holds. An order to an anomaly it may not take is refused with a
  message that says why (rats still there, no ore left, or another wing on it).
- **Hire gas crews (off by default).** With `industrialHirelingGasSitesEnabled` on, Gas Venture and Gas Barge Crews
  search for a free gas site out to 5 jumps from home, mine it and move on; `/hireling order <crew> mine` or LU
  Command's Mine starts the search. [Details](docs/living-universe/technical/40-flight-and-hired-crews.md#hired-gas-crews-pr-577).
- **A hired mining crew's Orca, Rorqual or Porpoise parks where its bursts reach the miners.** It no longer stays where it landed: it flies to the point covering the most ore left in burst reach, stays at least five minutes, and moves on once the ore in reach falls below a quarter of what was there when it arrived. A Rorqual crew's Orca covers the rocks the Rorqual does not. A miner working a rock outside every booster's reach is sent to one inside it, and gets its own choice back when there is none. Orders you give a hull in LU Command come first. It works only while you watch the crew's system, when its hulls are real; burst ranges are assumed per hull (15 km Porpoise, 28 km Orca and Rorqual), not read from the fit.
- **A hired mining crew compresses its ore at its Orca or Rorqual.** The crew Orca now fits a Large Asteroid Ore Compressor I and the Rorqual a Capital Asteroid Ore Compressor I. A miner with a full hold compresses it when the compressor is in range and jettisons the compressed ore, so the hauler collects compressed cans. A miner out of range stops mining and flies to the compressor first. Ore the compressor does not take (ice, gas) is jettisoned raw, and a Porpoise crew, with no free high slot, is unchanged. Haulers now also deliver after carrying ore for 30 minutes, since compressed cans fill a hold slowly, and a miner's hold counts as full when the next unit of its rock's ore no longer fits. Mined-ore totals keep the ore's own type. Only while the crew is on grid: a crew mining with nobody watching delivers raw ore.
- **Help-call wings can fly at real speed everywhere (on by default).** With `livingHelpCallTrueSpeedEnabled`,
  wings answering a help call no longer cross empty systems at 3× speed, so far wings arrive later; the ETA a wing is
  picked by and a police raid response's Local 'Response ETA' are its real travel time.
  [Details](docs/living-universe/technical/31-combat-pilots-and-pirates.md#help-call-true-speed-setting-b26).
- **Pirates raid miners and haulers more, and empire police answer more lowsec raids (b25).** 60% of raid attempts
  pick only miners and haulers (was 35%) and at most one raid on a police patrol runs at a time; empire police may cross
  any lowsec (still at most 5 lowsec jumps) to reach their own faction's ship; when the first patrol in time is too weak,
  up to 3 are asked. Way back: `livingConflictCivilianRaidShare` 0.35, `livingConflictPoliceRaidMaxActive` 0,
  `livingConflictEmpireLowsecResponseAnyLowsec` false, `livingConflictResponseMaxCandidates` 1.
  [Details](docs/living-universe/technical/31-combat-pilots-and-pirates.md#raid-mix-and-police-reach-settings-b25).
- **Short stations import by hauler (on); unsold faction goods get cheaper (off until enabled).** With
  `livingEconomyMarketImportsEnabled` (needs station trading), an empire station short of a good for 24 server hours
  buys it nearby in its own high-sec space and its hauler brings it home (only shortages an import can serve are
  counted, so the first imports come about 24 server hours after one starts); with `livingEconomyDeadStockMarkdownEnabled`
  (needs surplus sales), a faction surplus sell order unsold for 7 days is relisted about 10% cheaper.
  [Details](docs/NPC-STATION-TRADING.md#imports-and-dead-stock-markdown).
- **Friendly empires buy each other's surplus (off until enabled).** With `livingEconomyCrossFactionTradeEnabled` (needs market
  imports), an empire station short of a good for 24 server hours may buy a friendly empire's faction surplus (Amarr with
  Caldari, Gallente with Minmatar) at one of that empire's nearest bases and fetch it with its own hauler through the two empires' high-sec, without an escort.
  Pirates may still attack the hauler. [Details](docs/NPC-STATION-TRADING.md#cross-faction-surplus-trade-b29-593-b).
- **Trade wars (on by default).** With `livingEconomyTradeWarsEnabled` (on; it also needs surplus sales), when two empire factions keep armed patrols
  at the same low-sec border gate (never in high-sec) or keep fighting in a region, one of them may run a 7-day market campaign there: goods 3% under the enemy's faction offers and 15% more for goods the
  enemy is buying, on a budget of 2% of their cash. [Details](docs/NPC-STATION-TRADING.md#trade-wars-b27-l7).
- **Factions build to order for your buy orders (off until enabled).** With `livingEconomyBuildToOrderEnabled`, a
  buy order for a T1 item at a faction factory, at least 15% above its material value, may get a build job in a spare
  slot and the units are sold into it; while the order waits, one factory slot is kept free for it. [Details](docs/NPC-STATION-TRADING.md#build-to-order-b26-l6a).
- **Pirates buy from sell orders and fetch the goods with their own haulers (off until enabled).** With
  `livingEconomyMarketPirateHaulersEnabled` (needs escorted routes), a pirate faction buys in its own null-sec home region
  without an escort, or at a low-sec NPC station with one of its own escort wings, under the low-sec pick-up limits and at
  most 1% of its cash a day (`livingEconomyMarketPiratePickupDailyCashPercent`).
  [Details](docs/NPC-STATION-TRADING.md#pirate-pick-ups).

- **Factions fetch market goods from low-sec with an escort (on).** With
  `livingEconomyMarketEscortedRoutesEnabled` (on by default), an empire faction may buy from a sell order at an NPC station in low-sec
  (at most 12 jumps, never through null-sec); its hauler waits at home for a wing of its freight escort and flies out and
  back with it. At most 2 such pick-ups per faction, at most 1.1 times the faction's valuation, none at a station where a
  pick-up hauler was lost in the last 24 hours, and the money goes back once if no escort comes within 30 minutes.
  [Details](docs/NPC-STATION-TRADING.md#escorted-low-sec-pick-ups).

- **Factions pay their haulers (on).** With `livingEconomyMarketFreightFeesEnabled` (on by default), a market pick-up or
  import trip costs the faction a freight fee on arrival (50,000 ISK + 5 ISK per m3 per jump, at most 5% of the cargo
  value, at most 0.25% of its cash a day); the ISK leaves the game. [Details](docs/NPC-STATION-TRADING.md#paid-haulers-b27-l6b).

- **Pirates buy from players at their own stations (on).** With `livingEconomyPirateProcurementEnabled` (on by default;
  needs station trading), pirate factions post funded buy orders for minerals, ice products, ore, salvage and scrap at
  their own stations, paid from their own wallet, at a low-sec premium (`livingEconomyPirateProcurementPremiumPercent`,
  default 10%) over an empire bid. Each review keeps the bid below 98% of the region's lowest sell price at that moment.
  [Details](docs/NPC-STATION-TRADING.md#pirate-buy-orders).

- **A criminal pilot's capsule can warp, dock and jump gates (part of `crimewatchLivingPilotCriminalEnabled`, on by default; set it to false for the stock rule where the pod stays restricted).** The criminal timer's restrictions in high-sec apply to ships only: after CONCORD destroys the ship, the pod is free to leave (it stays a legal target until the timer ends, and a weapons timer still blocks docking and jumping).
- **CONCORD answers crimes against and by Living Universe pilots in high-sec (on by default).** Shooting a Living Universe ship in high-sec that is not a legal target now makes you criminal, as shooting a player would. `crimewatchLivingPilotCriminalEnabled` (config/npc.json, default true; an existing install keeps its own value until you change it; `EVEJS_CRIMEWATCH_LIVING_PILOT_CRIMINAL`): a player who activates an offensive module on an LU ship that is not a legal target becomes criminal, with the usual security-status hit and CONCORD response. An LU ship that does the same to an innocent player is a criminal for 15 minutes: any player may shoot it freely and CONCORD attacks it. Suspect or criminal players, war targets and your own corporation are legal. An LU ship is a legal target when it belongs to a pirate faction (miners and haulers included), or when it is an LU pirate, is aggressing anyone (an offensive module running, or a weapons timer from acting on a player), or acted on you in the last 5 minutes (return fire); an LU ship you attacked may shoot back at you for 5 minutes without becoming a criminal; a peaceful miner, hauler, police ship or idle escort is not. Belt rats and other NPCs never trigger it, and CONCORD still does not kill pods. An LU ship's criminal flag is kept in memory against that hull: it is lost when the hull leaves the grid or the server restarts, and CONCORD then stands down.
- **LU miners can work ore anomalies (on by default, 50 %).** `livingUniverseOreAnomalyMiningPercent` (0-100, default 50 since b35)
  sends that share of ordinary NPC ore trips to a free, rat-free ore anomaly visible without probes instead of a belt;
  the LU Monitor shows "(Anomaly)". [Why](docs/changelog/mining.md#ore-anomalies-for-ordinary-wings-2026-11-14).
- **Phantom bids re-follow the market when an order expires or is cancelled (with price-follow on).** Within seconds,
  not up to 6 hours later: a bid capped by that order rises again, and a bid above the next-best player or faction bid
  drops under it. [Details](docs/PHANTOM-BIDS.md#price-follow-b23).
- **Phantom buy orders always pay less than players and factions (on by default since b26).** With `phantomBidsPriceFollowEnabled`,
  a phantom bid stays 5% under the best player or faction buy and sell price for that item in its region (ore, minerals, ice,
  gas and moon materials too); far below its own price it is withdrawn until its re-roll. [Details](docs/PHANTOM-BIDS.md#price-follow-b23).
- **Factions leave a quarter of every NPC seed pile for players, even when a player buys at the same moment.** Every NPC
  seed sell line keeps its last quarter (a line that started with 1 unit is never bought by a faction); the market program
  holds the floor itself. [Details](docs/NPC-STATION-TRADING.md).
- **LU Monitor opens as a player view.** Four tabs: Market, Killmails, the star map (no resources) and Sandbox
  options (training, industry/science time, rat loot chance, starting ISK). The full Monitor is behind the **Debug mode**
  button in the header, with a confirmation. [Details](docs/LU-MONITOR.md#the-player-monitor-o6).
- **LU Monitor: a Market tab.** Browse faction orders and phantom buy orders by region, station, item and side,
  paged and read-only, with who posted each order in Debug, the faction order-ID range and a shop stock spot check.
  [Details](docs/LU-MONITOR.md#the-market-workspace-reads-the-order-book).
- **Update LU in place, and undo it (b23).** `node tools/lu-update.js update --install <install>`, run from the
  new release, backs everything up, swaps the program files and keeps your world, market and settings; a failure puts every
  file back, and `undo-update` goes back later. [Details](docs/LU-UPDATE-UPDATE.md).
- **Solo haulers and miners (off until enabled).** `livingUniverseSoloPilotPercent` (0-50) makes that share of each faction's
  hauler and miner pilots fly alone when a new world is created: miners are mostly Ventures, haulers mostly T1 haulers, with
  the odd Retriever, Hulk, transport or freighter. **Saved worlds follow it too (off by default until proven):** with
  `livingUniverseSoloSplitEnabled`, idle docked wings split into solos a few at a time, or merge back when the share is
  lowered; pilots already on a job are never moved. The Monitor shows the solo share now against the target.
- **Entry-level miners ignore danger until hurt; solo haulers land off the gate (both off until enabled).**
  `livingUniverseNoobMinersEnabled`: Venture-class miners keep mining through a lock, a landing or a hostile in Local and run only
  after taking damage. `livingUniverseSoloHaulerLandingEnabled`: a lone hauler lands 10 km off a gate or station (T1 75% of
  the time, transports and freighters 5%) and burns in before it jumps.
- **New worlds open with minerals at five stations per region (b23).** A newly created world puts its opening mineral stock
  at up to five busy stations in every region, each in a different system: high-sec first, low-sec to fill up, never a
  null-sec seed station. Null-sec keeps its old opening stock (hubs, reserves, factories). Existing worlds are not changed. [Details](docs/LOCAL-MARKET-PRICES.md#seed-stations-b23-o1).
- **Owner sandbox settings (b23).** New characters start with 2,000,000 ISK (was 100,000; existing characters are unchanged).
  A new rat loot chance setting (0.5 to 5, default 1 = unchanged) scales how often belt, site and mission rat wrecks drop loot,
  capped at 100%; player and AI-pilot wrecks are not affected. The existing industry job speed setting covers manufacturing
  and science jobs. [Details](docs/SANDBOX-SETTINGS.md).
- **Back up all your data with one command (b23).** `node tools/lu-update.js backup` copies world, characters, market,
  settings and certificates into `_backup/lu-data/` (optionally also to a second folder); `list` and `verify` check them.
  Stop the servers first. [Details](docs/LU-UPDATE-BACKUPS.md).
- **Put a backup back with one command (b23).** `node tools/lu-update.js restore <backup>` backs up the current data first,
  then swaps the backup in; any failure puts every file back. A cut-off restore keeps the server from starting until
  `recover` finishes it. [Details](docs/LU-UPDATE-BACKUPS.md#restore).
- **The Map's Statistics colours now show Living Universe traffic (b22, #391).** Pilots in space and docked count LU pilots
  and live players per system (known space only; a pilot counts once, and docked in a player structure counts as docked;
  they were always grey), jumps count LU gate jumps (one per hull, at the system it arrives in),
  and kills add the off-grid LU fight losses that have no killmail. The counts cover the last 24 hours and survive a server
  restart (saved every 5 minutes and at shutdown; a crash loses at most 5 minutes). [Details](docs/NPC-ENGINE.md#map-statistics-from-living-universe-traffic).
- **Phantom buy orders sit at fixed, learnable stations (b22).** Instead of a random, changing 15-30% of all stations, the
  system-funded buy orders now sit at a fixed set of about 515 NPC stations: the regional hubs first, then the stations in the
  busiest systems, and **at least 10 stations in every region** (all of them in a region that has fewer). Those stations always
  buy, with 24-40 kinds of goods each and 2.5 times the daily station budget; the top 2 stations of every region and every hub
  also buy rare loot every cycle. Prices and goods still change every 24-48 hours; only the places stay put. The world cap
  (10 billion ISK a day) and the player cap (400 million ISK a day) are unchanged. `phantomBidsConcentrated` false restores the
  old random mode. [Details](docs/PHANTOM-BIDS.md#fixed-market-set-b22).
- **NPC shops restock every 48 hours, never as the best deal (off until enabled).** With `livingEconomyNpcRestockEnabled` on, NPC seed lines that sold down (the two starter shops, skillbooks and the fixed NPC lines) are refilled to their starting quantity once every 48 hours of server time. The NPC price is always above the best player or faction sell order, above the best player or faction buy order and above the phantom bid ceiling, so player and faction orders stay the better deal and a shop item can never be bought and resold to a bid at a profit. With no orders to follow the price drifts up to 10% per restock within 0.8 to 1.25 times its normal price, and a restock whose price would be over twice normal is skipped. Starter-shop items keep their list price (and are only refilled while it is still above the rule). Faction stock, player and faction orders, phantom bids, escrow and wallets are never touched. Settings: `livingEconomyNpcRestock*` in `config/xeve.json`; the Monitor market view shows the flag and the restock counts.
- **Phantom NPC buy orders (on by default since b26).** Sell rat loot, ore, minerals, gas, ice and salvage to system-funded
  standing bids at a fixed set of NPC stations in each region (see the fixed-stations entry above). Prices are well below player prices, fall
  as a bid sells out, and are capped per bid, per station, per character per day and for the whole world (10 billion ISK a
  day). The Monitor's Economy -> Market view shows what is on offer and what has been paid out.
  [Details](docs/PHANTOM-BIDS.md).
- **Change skill training speed live in the Monitor's Sandbox.** Presets and a custom multiplier
  keep earned SP, update training deadlines and save across restarts and UPDATE installs.
  [Details](docs/LU-MONITOR.md#skill-training-speed).

- **Monitor shows help calls and pirate hunt responses against your characters.** Conflict → Help calls lists
  callers, answering wings, destinations, jumps, rough arrival times and status, with recent sightings alongside.
  [Details](docs/LU-MONITOR.md#help-calls-in-conflict).
- **Combat pilots use their drone bays.** Gun and missile fits carry racial combat drones;
  a drone shortage lets the pilot fly with those available and requests the rest for its next ship.
  Existing pilots gain the updated fit without receiving unissued drones.
- **Angel Cartel, Guristas and Serpentis are friends; Blood Raiders and Sansha fight everyone.** The three friendly
  factions' ships leave each other alone everywhere: on the grid, in planned attacks, in police responses and in scout
  hunts, and their miners launch no drones at each other. Blood Raiders and Sansha attack and hunt every other faction,
  pirates included, and each other, so pirate miners now take more losses to them.
- **Pirate scouts watch where the miners are, and hunts start from what they see.** A new world's pirate scouts park at the anchor in a
  low or null system where the most miners (any faction that is not its own or a friend's) are working: a
  mining site, else a gate. They are looked at again once a minute and rotate through the gates when no one is working. A
  scout that sights a miner at its anchor can start a pirate hunt. Natural hunt starts are capped, per pirate faction (3 an hour
  of server time) and per system (30 minutes after a start there), so empire mining is not hunted off the map; the three numbers
  are `HUNT_RATE` in `pirateHuntRateGuard.js`.
- **Police patrols tour their area, and dwell at each stop like a player.** A police wing in your system holds at the gate
  it lands at (12-35 seconds at a stop with a player on grid or three recent flights through it, about a minute otherwise),
  then warps on to a belt or another gate before it leaves. While it holds, a ship with a
  cloaking device cloaks 5-8 seconds after you arrive on the grid, stands still, and uncloaks when the hold ends. A ship
  without one orbits at a random 2.5-5 km, changing course on its own 20-45 second timer, and a ship sitting
  still when you land on the grid starts moving within three seconds, so you almost always arrive to ships under way. A
  stop the engine refuses as too close is skipped instead of leaving the wing stuck. A help call or a fight ends the hold, and
  any cloak with it, at once, so the wing can lock and fight. Each warp moves the wing's leash to
  where it lands, so a patrol that has crossed the system still fights a marked attacker.
- **Pirate gate and belt camps fight like a gang.** A camp's fastest-locking tackle ship points you first (the small ship on the gate), a second tackle ship holds back, and the rest open fire only once the point is on. Camps also form on lowsec/nullsec belts where miners are working, but a camp only starts a fight it can win. If you jump out, the camp follows once its weapons timers are over (at most 3 jumps, only through its own pirate area, never into highsec) and then goes back to camp for the rest of its time. A pirate hunter whose prey left the system no longer keeps real ships in the empty system: the chase goes on unseen and the gang turns up at the gate behind you. A hunt scout that gives up leaves the grid at once instead of sitting there.
- **Police, escorts and combat wings weigh a fight before they take it.** A wing that is shot adds up its own ships and
  every friendly wing on the grid against everything hostile there, and fights or leaves; it re-thinks when a stronger
  force (or a friendly wing) lands. A wing that leaves docks or warps off, and one you shot an hour ago wakes and fights
  again. Help-call wings always fight. Escorts hold off an employer’s attacker while the employer escapes, then regroup. A pirate gang under fire
  leaves when outmatched too, except a hunt's scout and support wings while their staged backup is still coming; with no
  backup coming the scout leaves like any gang.
- **Police, escort and pirate wings fly their fight like a gang.** The wing's tackler points or scrams you first (so
  you cannot align out), the other ships open fire only once that point is on, all of them shoot the same ship (whoever
  tackled or killed a friend first, otherwise the strongest), and every ship burns in with its afterburner or MWD and
  cuts the MWD inside its band. Long-range ships keep their distance, short-range ones close and orbit tight, battleship
  class holds range; a repair ship stays at range and repairs the friend that was shot.
- **One help call per attack, and the guards come for YOU.** Shoot a hauler, miner, shuttle or other worker of a faction and ONE
  response is sent at the first shot, however many ships you shoot or how many friends fly with you. The nearest guard wings
  go to you, not to the victim's station, and each one fights the moment it lands (a scrambler pins you so you cannot warp
  off). At 2 minutes a heavier wave follows, then one every 5 minutes, each a class step up, up to 12 wings; a faction runs
  at most 3 such calls (24 in the world) and every base keeps its last free wing at home. If you run, the wings follow you
  through gates (up to 5 jumps, using what any pilot of that faction sees); if you dock, some wait at the undock and the
  others at the gates. The call ends when you are 5+ jumps away and unseen, have stayed docked 30 minutes, or died (then the
  wings leave your pod alone and head home within seconds); for 15 minutes after an escape any patrol of that faction that meets you attacks again.
  Calls are not saved: after a server restart an open call is gone and its wings fly home.
- **Living Universe ships are where they really are when you arrive.** A ship that jumps into your system appears ~12 km off the gate under a short jump cloak and then aligns; one that was mid-warp when you entered is found mid-warp, not teleported to your gate; ships you are involved with are placed first in busy systems, and a ship that times out while you are watching stays in space instead of vanishing. [Details](docs/changelog/real-presence.md).
- **Shooting a Living Universe pilot gives you the 60-second weapons timer.** For 60 seconds after your last shot (or your drones' or fighters') you cannot jump a gate or dock, as when shooting a player. No criminal flag and no security change; belt rats and other NPCs are unchanged.
- **New worlds fly faction fleets.** Pilots use faction ships and fits for their work and training,
  with two complete spare fits at home, ore, ice and gas kits and smaller replacements from stock.
  Factories hold the required originals and target equipment and ammo reserves for complete wings.

- **Living Universe workers react to danger they see.** In low and null sec a hauler or miner leaves when you lock it, when a stranger lands on its grid, or when a known enemy of its faction is in Local; in high sec a lock only makes it stop and face its refuge until you come within 30 km, point or shoot it. Shuttles and couriers leave at once; an Orca or Porpoise takes its whole mining fleet with it; salvagers stay away from a site while a fight or an enemy is on it.
- **LU Command: command your corp's ops and crews from a zoom map over the star map, RTS style.** `/lucommand`,
  its Neocom button or V on the 3D star map opens it, zoomable from all of New Eden (every system,
  coloured in the regions where you and your crews are, with one line between neighbouring
  regions) down to a crew's grid:
  number keys select crews, right-click a system or belt to order one, G flies to what its pilots
  see. On a crew's grid, click or drag a box to select its ships and order them one by one: mine
  a rock, move, approach, orbit, stop, unload or resume. The stock star map is unchanged.
  [How it works](docs/CLIENT-UI-DELIVERY.md#lu-command), [ship orders](docs/CLIENT-UI-DELIVERY.md#ship-orders).
- **Run your NPC corp from the LU Corp window.** `/lucommand corp` opens a console for members, ops,
  recruits, buyback and SRP, and finance, with what needs the CEO first; members see it read-only.
  [Pages](docs/CLIENT-UI-DELIVERY.md#lu-corp).
- **A recruitment campaign mails the CEO about new applicants.** While one runs, applicants are drawn hourly and the
  CEO gets an EVE mail from the corp naming those not yet seen. Applicants who expire before anyone looks are counted
  in the Recruitment tab's history, with how many came from paid campaign hours.
- **A join bonus is the most your corp pays, not what every hire gets.** Each accepted pilot is paid what it asked, so
  rookies who ask nothing cost nothing. A higher bonus draws more of its career only while it covers more asks,
  veterans' included; past the top veteran ask it adds nothing.
- **Docked Living Universe pilots are station guests and stay in Local.** A pilot docked in a
  station appears in its guest list and is updated as it docks and undocks; it leaves Local only
  when it leaves the system.
- **Community Fittings now list the FitALL fits.** The Fitting window's Hulls & Fits > Community Fittings
  filter shows about one read-only fit per hull in every world; save a copy to change one. Player only.
  [Details](docs/changelog/fitall-community-fits.md).
- **Guard, escort and pirate wings send a tackler.** One small ship per wing burns in with its
  propulsion, orbits you at about 6-7 km, warp-disrupts or scrambles you first, then webs, then
  shoots; the rest of the wing fights at weapon range.
- **Existing worlds' wing tacklers get their scrambler.** At its base, a wing's tackler is refit from its
  faction's stock (Warp Scrambler I, plus the web its fit adds); without stock it keeps its fit. Factions
  get the Warp Scrambler I, Stasis Webifier I, 125mm Railgun I and 1MN Afterburner I originals once.
- **Combat diagnostics can record each ship loss.** Optional phase timings and short
  CPU captures after fight stalls help explain freezes; both default off.
  [Switches and output](docs/KILL-DIAGNOSTICS.md).
- **Server logs explain faction hauling.** Ten-minute summaries show pickup distances, stock
  protection, crew offers and rare hull or capsule events, comparing each pickup with every faction
  station that holds the load. [Log settings and coverage](docs/EMPIRE-ECONOMY.md#logistics-trace).
- **Hauler crews receive their larger ships.** Freight brings each waiting pilot one complete larger
  fit home after other supplies; an undamaged small ship is exchanged when docked empty.
  [Crews and holds](docs/EMPIRE-ECONOMY.md#hauler-crews-and-holds).
- **New worlds price goods by distance and danger.** Stations list minerals at the reference price plus freight,
  low-sec/null-sec risk and scarcity, start with a small stock where it is used, and no longer inherit the
  Jita starter shop. Existing worlds are unchanged. [Rules and switch](docs/LOCAL-MARKET-PRICES.md).
- **New worlds open with a starter shop at Jita IV-4 and New Caldari IV-1.** 2,445 types each: T1 frigates, T1/T2 small and
  medium weapons, ammo, datacores and decryptors at 1.25x build cost, and 20 originals of every NPC-sold blueprint at ten
  times their product. Never restocked or re-priced; earlier shop prices are corrected once. [Contents](docs/LOCAL-MARKET-PRICES.md#starter-vendor).
- **Market inspection can show local stock and price gaps.** Read-only data for operator
  integrations includes faction orders, empty shelves and recorded trade concentration.
  [Coverage and limits](docs/FACTION-MARKET-SNAPSHOT.md).
- **The server is EVE.js 261115.2 now.** Observatory Flashpoints and Blood Stained Stars 1.1.0 arrive. Security
  status earned from rat bounties now arrives with the bounty payout instead of at the kill (same amount). Fighters
  take any target in the system; the 60 km carrier limit is gone. NPCs react to what happens to them instead of
  thinking on a fixed turn, and a failed save retries by itself. Staff accounts get a Server Health window, opened with
  `/health` in chat or a Server Health Neocom button that LU Command adds (players never; `serverHealthWindowEnabled`
  turns it off). `Play.bat` accepts `/dx11` or `/dx12`.
  Lighter ticks in fights and fewer save stalls are expected, measured in the port run. Worlds and markets carry
  over as they are. [What the merge reconciled](docs/changelog/evejs-261115.2.md).
- **Before that, EVE.js 261108.1.** Incursions arrive and run in high-sec by default, beside LU's
  police and pirates. Security missions L1-L5, career agents, Fractured Legacy, Visions of Greatness,
  Void Replay and Project Discovery rewards arrive too. New characters start in the AIR tutorial again.
  Asteroid belts still reset at startup (LU keeps that on; stock now ships it off). The first start converts some saved data one way:
  back up the world before updating. [What the merge reconciled](docs/changelog/evejs-261108.1.md).
- **Before that, EVE.js 261028.1.** Homefront operations, the Gallente campaign, SKINR ship skins
  and design sharing, customs scans at gates, login campaigns, career agents, Project Discovery and the
  PLEX vault arrive. Space runs on Tranquility's Destiny tick: ships move, warp and appear on grid as
  the client expects, and lock range is measured where ships are now. New characters skip the AIR
  tutorial unless `newCharacterExperienceMode` is set to `tutorial`. Log archives older than 7 days
  are deleted. [What the merges reconciled](docs/changelog/evejs-261028.1.md),
  [and the one before](docs/changelog/evejs-261018.1.md).
- **Factories can send home-belt miners for missing supplies at their next stop.**
  Rare-ore orders follow factory use; all factions finish ice trips and count their deliveries.
  [Orders and ice supply](docs/MINERAL-RESERVES.md#mining-orders-and-ice-supply).
- **Curse has public ore anomalies.** Each Curse system holds 3 to 12 finite mixed-ore sites to
  scan and mine. A site is replaced by a fresh one 24 real hours after it was first mined.
  [Curse ore](docs/changelog/mining.md#curse-ore-anomalies-2026-10-11).
- **New worlds turn shuttle and courier places into working hauler crews.** The finite mix also
  preserves planetary operators; saved pilots keep their ships and roles.
  [Crews and fits](docs/EMPIRE-ECONOMY.md#hauler-crews-and-holds).
- **Haulers get the first chance to supply grounded pilots.** After 45 minutes without a complete
  fit at home, or loss of its supply load, a pilot fetches its exact fit in a Capsule and flies home.
  [Waiting, fetching and capsules](docs/NPC-ENGINE.md#haulers-before-fetching-a-replacement).
- **Factions receive limited copies for ships without originals.** Used faction hulls gain
  two one-run copies per 24 online hours, topping unused copies up to two.
  [Copies and factory rules](docs/EXOTIC-MATERIALS.md#daily-faction-ship-copies).
- **Factory history keeps a complete day of finished work.** Recent counts have no 500-job
  cutoff; 30 online days of faction, item and activity totals survive restarts.
  [History and clocks](docs/LIVING-ECONOMY-PERSISTENCE.md#industry-history).
- **Pirate factions hold their blueprint libraries.** Their own corporations receive the
  listed originals once at creation or the next upgrade, ready for source copying.
  [Blueprint custody](docs/EMPIRE-ECONOMY.md#blueprints-and-native-industry).
- **Mining wings refit for ice or gas at home.** Specialists use Mackinaws; wrong-tier miners
  get one free tier set and return old hulls as spares. Hulks stay until lost.
  [Fits and replacements](docs/SHIP-DOCTRINES.md#multi-role-miners).
- **Moon ore now appears in small, finite belt deposits.** Highsec carries R4/R8,
  lowsec R64 and nullsec R16/R32; all grades renew 24 real hours after being depleted.
  Existing escorted miners can bring it home. [Rules](docs/MOON-ORE-BELTS.md).
- **Gas sites are scarce anomalies visible without probes.** Finite deposits follow value by
  security band, keep defenders and move after at least 24 hours; Monitor shows clouds and trips,
  and its Atlas lists every ice and gas site. [Gas sites](packaging/docs/GAS-SITES.md).
- **LU Monitor keeps battle reports.** Conflict lists every fight with what each side lost, and a
  report shows both sides' pilots, ships, losses and damage, from the server's own killmails.
  [What a battle is](tools/lu-monitor/README.md#battles).
- **Living Universe casualties keep their pilot, clone and home station.** They clone at home and
  take finite replacement fits; unresumed work passes on or cancels after an hour. Cleanup docks the
  ship at home and returns its cargo; crews short of cover seek a station. [Recovery and custody](docs/NPC-ENGINE.md#living-universe-capsuleer-recovery).
- **Factions run their own planets.** Each faction's PI operators work nearby planets, and its
  haulers collect the finite goods for factories.
  [How it works](docs/FACTION-ADVANCED-PRODUCTION.md#planetary-operators).
- **Factions invent T2 and pirate equipment.** Cargo frigates bring research materials to their
  Manufacturers' workplaces while factories keep running. Finite copies, paid copying and premium
  limits apply to all nine factions. [Invention and collection](docs/EXOTIC-MATERIALS.md#manufacturer-collection-flights).
- **Factions keep up to three invented copies ready per item, even with full stock.** Premium
  spares still stop hull building; unused datacore supply banks to the existing cap for later.
  [Datacores and ready copies](docs/EXOTIC-MATERIALS.md#which-datacores-a-faction-receives).
- **Faction factories build the equipment their own pilots fly, including foreign designs.**
  Existing fits can receive complete replacements through real materials, workers and deliveries.
  [Production rules](docs/FACTION-ADVANCED-PRODUCTION.md#build-what-the-factions-own-pilots-fly).
- **Faction factories start without free materials.** Weapon ammo gets one finite
  allowance including spare-fit ammo. Reviewed cleanup preserves mixed stock and player orders.
  [Starting stock and cleanup](docs/EMPIRE-ECONOMY.md#one-time-starting-ammunition).
- **Pirate supply convoys meet escorts and leave without trip-count caps.** Existing crews
  follow legal routes and mine finite sites; escort waits and a different mineral mix can result.
  Monitor shows convoy work and deposit renewal. [Supply rules](packaging/docs/PIRATE-MINING.md).

- **Factions build shared mineral reserves before selling mined supply.** Factory bills can draw
  below working buffers; ordinary hauling protects them. Stockpile top-ups wait for working needs.
  Strategic goals remain. [Reserve and sale rules](docs/MINERAL-RESERVES.md).

- **Each pirate faction gains a selected factory and ore stockpile dock.** Existing
  haulers supply the new owned stations; reserve-only docks refine and hold inputs.
  [Stations and supply rules](docs/FACTION-ADVANCED-PRODUCTION.md#selected-extra-factories-and-reserve-docks).

- **The Industry tab lists every open faction request and who is carrying it.** Requests shows hulls,
  inputs, ore, ice, freight, buy orders and pirate supply trips, with the assigned pilots or blocker.
  [How it reads](docs/LU-MONITOR.md#requests-what-is-wanted-and-who-has-been-sent).

- **Known-space ice requests dispatch real specialist miners to finite fields.** Miners choose the
  nearest legal field containing the requested raw ice, keep cargo and losses across restarts, and
  deliver surviving ice to the exact requesting station. [Details](docs/changelog/mining.md#known-space-ice-requests-and-temporary-journeys-2026-09-27).

- **Pilots now count as operational only when their role has usable work.** LU Monitor separates
  allocated, legal, capable, usable, idle-ready and active pilots, and names missing cargo,
  facilities, wrecks, protection or encounters instead of treating a legal patrol as work.

- **The server is EVE.js 0.12.9 now.** Moon extractions arrive, missile-firing rats show as hostile,
  and drones no longer leave killmails. TLS certificates move to `_local/certs`, copied over on first
  start so the client keeps trusting the server. [What the merge reconciled](docs/changelog/evejs-0.12.9.md).
- **An Imperial parade circles Amarr.** An Avatar in Imperial Jubilee livery, two Aeons and four
  Revelation Navy Issues warp station to station in formation, locking what they pass without ever
  firing. They appear only while you are in the system, and pay no bounty.
- **Each pirate faction now works a theatre of regions rather than one lowsec pocket.** Guristas in
  Black Rise, Lonetrek, The Citadel and The Forge; the Cartel, Sansha, Blood Raiders and Serpentis
  likewise across their own. Eight spaced systems a region, crossing highsec where there is no low
  or null road; half of each region carries the advanced ore, and pirates roam the other half too.
  [Where each one works](docs/LOWSEC-RESOURCE-POLICY.md#phase-1-the-corridor-authority).

- **Pirates mine ahead for their factories and sell only surplus.** Empire and pirate bases keep
  yield-sized rare ore reserves alongside mineral, basic ore and ice shelves; pirate feeder haulers
  supply factories along existing authorized routes. [Supply rules](packaging/docs/PIRATE-MINING.md).

- **Pirates field fewer gangs and dedicated scouts.** Single tackle frigates spread through lowsec,
  stalk at 100 km and call nearby gangs sized to the observed threat. The first gang's arrival starts
  the tackle run. [Population adoption and hunting rules](packaging/docs/HUNTING.md#stalking-tackle-and-commitment).
- **The Territory map's all-factions view now draws the fleets too.** Every empire's wings at once,
  each badge in the colour of the border it is standing on, so you can watch the whole cluster move
  without picking one faction first. The per-hull pips stay off there, as before.
  [Why](docs/LU-MONITOR.md#the-claim-layers-draw-the-shape-a-table-can-only-count).

- **NPC mining ships fly in their employer's colours.** An Amarr Mining Company Venture wears the
  Amarr Industrial Livery, a Guristas crew wears theirs, and so on across all thirteen ORE hulls
  from Venture to Rorqual. Crews flying for ORE itself keep stock paint, because ORE has no livery.
  [Why](docs/changelog/mining.md#npc-mining-hulls-wear-their-employers-paint-2026-09-16).

- **"Teleport me to this fleet" now lands you at the belt the fleet is mining.** It used to put you
  at the same stargate every time, however current the fleet's system was, which from the gate was
  indistinguishable from not having moved. Going to look at a wing also brings its hulls out, so you
  arrive at ships rather than an empty belt.
  [Why](docs/changelog/mining.md#a-mining-fleet-you-could-not-go-and-watch-2026-09-15).

- **The Territory map shows ore and moon geology.** Halos distinguish highsec, lowsec,
  nullsec and advanced lowsec ore; tooltips show finite moon deposit and renewal rules.
  [Details](docs/LU-MONITOR.md#the-claim-layers-draw-the-shape-a-table-can-only-count).

- **The monitor's map zooms out past the stars, to regions and constellations.** Furthest out it is
  seventy region tiles showing who holds each one and how much of it is high, low and null; click one
  to fly into it. [What each tier draws](tools/lu-monitor/README.md#atlas).

- **The Territory map keeps its bases and fleets all the way out.** Nothing disappears as you zoom
  out, it only gets coarser: a base goes from badge to dot to a crest on its region's tile, a fleet
  from badge to chevron to a count, and a route to an arrow weighted by the fleets crossing that
  border. [Why](docs/LU-MONITOR.md#the-claim-layers-draw-the-shape-a-table-can-only-count).
- **Factions begin rig production with finite salvage.** Each gets 5,000 of all 60 salvage
  materials once, split between its Manufacturer workplaces; other inputs still require supply.
  [Production rules and existing-world setup](docs/EMPIRE-ECONOMY.md#one-time-manufacturer-salvage).

- **Freight wings wait for one escort reserve before exposed trips.** No police are borrowed; the
  escort stays through delivery and return. Pirate home hauls need none; filler shuttles stay gone.
  [Escort rules](docs/FACTION-ADVANCED-PRODUCTION.md#escorted-freight).

- **Miners and pirates converge on lowsec.** With mining missions enabled, supplied miners borrow escorts and bring valuable ore home before it becomes faction stock.
  Newly planned pirate populations hunt and camp those corridors from their nullsec bases; existing worlds need the operator's NPC reset.
  [Why](docs/LOWSEC-RESOURCE-POLICY.md#phases-3-and-4-expeditions-and-pirate-deployments).

- **Advanced ordinary ore concentrates in lowsec corridors.** Ordinary highsec ores
  stay basic; richer families sit between pirate space and empire highsec. Old rocks
  stay until their belt repopulates. [Rules](docs/LOWSEC-RESOURCE-POLICY.md).
- **LU Monitor has a Territory tab: where it has been worth going, not where a ship is now.**
  It opens on a map of the cluster — whose ground each system is, whose bases stand in it, and which
  fleets are flying where. Hover a star for what is in it; recent kills, sightings and threat
  reports age rather than vanish, so a report is still useful after the contact has moved on. The
  second view is the hunts, each saying why it committed or turned round.
  [What each view shows](docs/LU-MONITOR.md#where-it-has-been-worth-going-is-conflicts-hunts-and-hottest-systems).
- **You can retire the old NPC world and get the new one without losing anything of yours.** The
  reset refuses unless the server is stopped, the backup is fresh and actually restores, and every
  record it would touch is provably an NPC's; characters, wallets, market orders, industry and
  hangars are out of scope. Hired crews are paid off first — cargo, ships and owed ISK come back
  before the contract ends — and you rehire afterwards.
  [The runbook, and how to check the result in play](docs/NPC-WORLD-RESET.md).
- **Security reinforcements travel through each gate to a distress call.** You can spot and
  intercept them on the way. Surviving patrols also travel back when their response ends.
  [Why](docs/changelog/mission-journeys.md).
- **Pirate scouts stalk prey and call for finite backup.** Sightings and timed scans guide hunts,
  including NPC traffic observed at public anchors without a player nearby. Movement, cloaking,
  highsec and expedition limits let prey escape. [Why](packaging/docs/HUNTING.md).
- **NPC corporations now turn Tech II fitting shortfalls into invention plans and active R&D.** LU Monitor
  names the blueprints, materials, Manufacturers, agents and routes; pilots physically start each project and return to work.
  [How Phase 2 works](docs/T2-INVENTION-AUTONOMY.md).
- **NPC corporations prepare real invention inputs for Tech II fitting shortfalls.** Manufacturers copy eligible
  originals and collect datacores with corporation funds, hauling them to an invention office; invention itself awaits Phase 4.
  [How Phase 3 works](docs/T2-INVENTION-AUTONOMY.md).
- **Outposts need supply deliveries.** Haulers move ore to industry and finished ships and fittings to fleet bases.
  Bases with larger shortages and more recent ship losses get priority; cargo in transit cannot be used.
- **Empire specialists share supplies across their legal bases.** Mining can feed distant industry,
  and finished equipment supplies the faction's fleets without a restocking convoy. Older worlds await migration.
  [Why](docs/EMPIRE-ECONOMY.md).
- **Empire pilots work from highsec bases inside their faction's borders.** Outposts serve their
  specialty, headquarters serve all sister corporations, and foreign factions cannot host them. Existing worlds await migration.
  [Why](docs/EMPIRE-TERRITORY.md).
- **New NPC worlds give each empire five specialist employers.** Patrols keep their routes,
  defence responds to witnessed threats, and escorts protect mining and physical freight. The monitor shows their bases and shortages.
  [Why](docs/EMPIRE-COOPERATION.md).
- **The server is EVE.js 0.12.8 now.** Everything upstream added this release arrives with it:
  achievements, player-owned starbases with their GM commands, moon mining points, ship
  maintenance bays, destructible NPC sentries that drop their ammunition, and nine content packs
  that install themselves at start-up. Upstream's browser chat gateway is gone; hired crews still
  show in Local and Corp in the client.
  [What the merge had to reconcile](docs/changelog/evejs-0.12.8.md).
- **Hunters search for ships from sightings and timed scans.** Moving, cloaking and stale reports
  can break contact; private safe spots require a successful probe before interception.
  [Why](packaging/docs/HUNTING.md).
- **Corporations operate from stable headquarters and nearby outposts.** Legal bases and local
  work determine where pilots deploy. Older NPC populations await an operator migration or rebuild.
  [Why](docs/changelog/corporate-territories.md).
- **LU Monitor's Factory view reads like the client's own industry window, and losses have a page.**
  Blueprints, Facilities and Jobs behind one strip of filters, with ME and TE drawn as progress to
  the research target. Blueprints opens on every original the faction owns, worked or not, and says
  which ones its factories use; the factories' own originals and copies are one dropdown away. And a Losses view saying which hulls a corporation lost, where, to what, and
  what re-shipping them costs. [What changed and why](docs/changelog/industry-tab.md#the-factory-floor-reads-like-the-clients-industry-window).
- **The server is EVE.js 0.12.7 now, not 0.12.6.** Upstream's release comes with the Living
  Universe on top of it rather than beside it, so everything they fixed this release — warp,
  docking, reprocessing, the skill queue, repackaging — arrives with it.
  [What the merge had to reconcile](docs/changelog/evejs-0.12.7.md).
- **LU Monitor, a panel for watching the server in a browser.** Six tabs on
  `127.0.0.1:26050`, reading the live world: your hired crews, local space, every pilot in the
  cluster (sorted by what each is doing, with an active hauler's cargo and destination), one ship's
  fitting, the whole population, and a map. Freeze holds every tab still while you read it. The
  server neither blocks it nor needs stopping.
  [What each tab shows](tools/lu-monitor/README.md).
- **A fitting view that draws a ship the way the game draws it.** Hull render in the middle, slots
  in arcs around it, in the EVE client's own art. It works for anything you have locked and for any
  of the 5,000 ambient pilots, because a virtual pilot's fit is its doctrine's. Cargo is every hold
  with what is in it, sized from the fit rather than the hull, and one button flies you to the pilot
  whose ship you are reading. [How it draws](docs/LU-MONITOR.md).
- **An Industry tab that follows ore all the way to a finished hull, in the client's own item art.**
  Pick an NPC corporation off the rail and read one thing at a time: what its miners brought in and
  who flew it, what it holds against what it should, what its factories are building right now, and
  which hulls and rounds it cannot replace for its own pilots. A Requests view lists every open
  faction request and who is carrying it. [Why it is live-only](docs/changelog/industry-tab.md).
- **A map of New Eden with the population on it.** 5,485 stars, the 6,989 gates between them and
  this snapshot's pilots, on CCP's own schematic layout.
  [The map tab](docs/BOT-PANEL.md#the-map-tab-the-same-cluster-as-a-picture).
- **Hireable combat escort wings.** A wing shoots what its employer shoots and goes home when they
  do, riding the same catalog, hire path and contract machinery as the mining tiers.
  [Why the Moa carries drones](docs/changelog/hired-crews.md).
- **Orders and dismissal on every crew contract.** Mine, haul, follow, standby, home, withdraw and
  dismiss, with every refusal arriving in `/hireling`'s own wording. A dismissal that cannot stand
  down safely is refused rather than half applied.
- **Two NPC alliances fight a war over structures.** Raids fly to the enemy Fortizar; configured
  member corporations send available patrols to defend it. Off by default behind `xeve.allianceWarEnabled`.
  [What the war does](docs/changelog/alliance-ai-poc.md).
- **Fleet battles you stage on your own grid.** Eight hull classes a side, each class fighting as
  its own fleet under its own commander, with snipers holding a battle line, logi repping the ship
  being shot, tackle holding things down and one lighter line fleet hunting each enemy tackle fleet (#9). You build
  both orders of battle yourself and there is no ceiling on ships per side. [What a bigger grid costs](docs/FLEET-SCALE.md).
- **NPC losses exhaust real supplies at their bases.** Pilots need a stocked hull and complete
  fit, use a supplied fallback, or stay grounded. Survivors keep damage and spent ammunition
  until base recovery. [Why](docs/changelog/corporation-ship-stock.md#finite-deployments).
- **NPC corporations own the blueprints they build from.** 1,445 originals sit in their own
  headquarters and the client's own window shows them being researched and copied. A Caldari
  corporation can no longer build a Minmatar hull. Off by default.
  [Why](docs/changelog/blueprint-ownership.md).
- **The NPC economy mines what it is short of.** A corporation whose ore shelves stay thin sends its
  own miners rather than only placing buy orders, a production line blocked for want of minerals
  sends miners for the ore, and ore sitting on a dock becomes minerals when a line needs them.
  A corporation can also ask for a named ore and get a miner sent after it.
  [Why](docs/changelog/living-economy.md).
- **416 more NPC ship fits**, read straight out of the doctrine research they were written in.
  Nothing spawns one yet. [Why](docs/changelog/doctrine-package-import.md).
- **Factions sell surplus into your buy orders, and every faction trade is a real market order.** A faction fills a
  player's buy order at its station when it pays at least what the faction would ask, never below its own floor; you
  get the goods and the faction pays the sales tax. Pirate factions no longer turn mined ore into ISK without a market
  order: they keep it and sell on the market like everyone else.
- **LU Monitor's Atlas stops at its edges.** Zooming out stops once the whole cluster is in view, and panning
  can nudge the cluster slightly off screen but not further.

### Improvements

- **The Work Queue says why a pilot's own work waits.** Work meant for one named pilot now reads `its member is offline (back ~14:05)`, `undocked` or `held by <work>` instead of `busy`, and the page no longer promises that nothing ever waits: that work waits until its pilot is online, docked and free. The server log gets one summary line every ten minutes (open work by kind, the three most common reasons, the oldest wait).
- **LU combat missions are closer to live ones.** Waves are smaller and follow your kills, level 3-5 sites field far fewer frigates, "kill everything" missions lock each gate until the pocket is clear, and the text and an on-screen line say what has to die.

- **New corp operations start at a 0% pilot share and can be called at once.** The CEO no longer has to type a share first; older saved operations with no share set still wait for one.
- **Shorter save pauses when NPC pilots retire, recover or unload gas.** If the save worker is busy, these steps can pick up where they left off on a later tick. A replacement still waits for the pilot's equipment records to save.

- **Corp Haulers fly fuller loads for a short batch.** An urgent delivery for a waiting batch now also carries the sending office's spare of what the hub uses, up to one Hauler load, and a new shortfall joins the open delivery for that route instead of making another. Ore, minerals and items go only up to what the hub keeps.
- **Security agents show 16 different LU combat missions a day.** A Security agent's daily list of LU combat missions is now 16 missions instead of 8 (`luMissionsCombatMenuSize`, 3-39, at most the 39 the agent can offer), so a pilot meets the same mission less often. The no-repeat rule grew with it: while the list has others, an agent does not offer a pilot one of the last 8 missions it offered that pilot, nor a mission on the site layout of its last 4 offers (was 4 missions and 2 layouts). A server restart still forgets the recent list, so the first offer after a restart can repeat one.
- **Shorter pauses after a server start.** The first universe-site reconcile and the wormhole pump now run at boot+120 s instead of during the first minutes, so the post-boot save burst (dungeon and wormhole batches of 4-5 MB in the test run) no longer lands on top of the first gameplay. Sites regenerate on their own timeline, so only when the first pass runs changes.
- **Economy saves only what changed (on by default).** The living economy no longer re-checks every row after every pulse, so a big world has fewer save hitches (slowest economy save slice 499 -> 37 ms at 10,000 pilots in the test world). Switch: `livingEconomyDeltaPulseEnabled` (`false` = old behaviour).
- **The shipped defaults now match a played world.** Eight features that were off in the default settings are on: blueprint genesis, blueprint ownership and originals-in-use, empire deep ores (Arkonor and Bistot), NPC shop restock, the solo split, entry miners and solo hauler landing. Switch any one off in `config/xeve.json` or the Monitor Sandbox. The master switches (economy, universe, xEve, family estate, live events, mining crews) now default on in the code too, a fresh world holds 10,000 pilots, 50 % of the ore trips go to ore anomalies and 50 % of haulers and miners fly solo, and bounded stock custody defaults off (the rollback state). Gank stays off.
- **LU updates keep their rollback until Game is ready.** The updater checks the saved population before applying a release.
  After applying, start Game and run `lu-update.js confirm-update` once LU startup completes.
  The rollback stays pinned while startup is pending. [Update instructions](docs/LU-UPDATE-UPDATE.md#after-the-first-start)

- **Stock saves can queue instead of making the game wait (b31, on).** Two settings, both in `config/xeve.json`:
  `livingUniverseStockCustodyBounded` (default `false` since b35 (was `true`), env `EVEJS_STOCK_CUSTODY_BOUNDED`; `false` makes every stock
  change wait for its own save, exactly as before) and `livingUniverseStockOwedMaxMs` (default 15000, allowed 1000-600000,
  env `EVEJS_LIVING_UNIVERSE_STOCK_OWED_MAX_MS`). Today two things use it: salvage fleets crediting their returned cargo
  and planetary lane production. A queued save leaves one "owed" mark; other stock work that needs the saved state waits
  and retries on the next pass (nothing is lost or credited twice), a mark older than the limit goes back to waiting for
  the save, and shutdown pays it first. While it is in use the log carries one `[StockCustody] staged=... refused=...`
  line a minute. [Details](docs/living-universe/technical/60-performance-and-saves.md#bounded-stock-custody-b31).
- **A stuck mining settlement names itself in the log (b31).** One `[LivingEconomy] token collision deposit=...` line per
  deposit per server start, with the deposit's own fields and the first stack frames of the error, so the next start
  shows where the `FACTION_TOKEN_COLLISION` is thrown. Log only: nothing about the settlement changes.

- **LU Corp builds from blueprint copies, researches only under 24 hours a level, and restocks bulk items at half.** A
  copyable original is copied before it is researched; ammo, fuel blocks and spare charges are built once under half
  their target, then refilled to it. [Details](docs/changelog/lu-corp-industry-blueprints.md).
- **A large LU Corp no longer freezes the server for seconds.** Its start, member passes, planning, industry and explorers
  give the server back every 50 ms. An explorer stops a site when a player enters the system and finishes it later, and
  `/corpmember` says "starting" a little longer after boot.
- **Your corp hangar no longer fills with one row per member delivery.** After NPC members drop goods into a corp
  office division (mined ore, buyback, hauls, salvage, loot, PI goods), that division is stacked as Stack All does.
  Stacks open corp work still uses, and players' own items, are left as they are.
- **Higher-level LU combat missions pay and fight like it (on).** Level 2 used to pay hardly more than level 1. Base pay is now
  46,000 ISK / 71 LP at level 1 (unchanged), 130,000 / 200 at level 2, 380,000 / 550 at level 3, 1,000,000 / 1,500 at
  level 4 and 2,600,000 / 4,000 at level 5, with a time bonus of about the same ISK again; low-sec and skills still add
  on top, and `luMissionsCombatRewardPercent` (default 100) still scales it. On by default; missions already offered
  keep the pay they were offered with. Each level also meets its own ships: some level 1 fights have a destroyer boss,
  level 2 adds cruisers, and level 4 battleships bring frigate and cruiser tacklers. The three jobs of each site now
  have three different fights (mixed, swarm or brawl, with waves one after another, a timed reinforcement or a
  trickle), so an agent's 39 missions are 39 different fights instead of 13. Layouts grow with the level: level 1 is
  one pocket with two waves, level 2 one or two rooms and three waves, level 3 two or three rooms, levels 4 and 5 three or
  four rooms with four or five waves. Briefings now differ by level too (local trouble,
  an organised operation, a major threat), with a line about the faction you will face. A combat mission already
  started before the update restarts its fight from the first wave once (wrecks and cans left in it are lost); its pay,
  cargo and target stay.
  [LU combat missions](docs/living-universe/guide/80-other-features.md#lu-combat-missions-on-by-default).
- **Seven more kinds of LU combat site (975 missions).** Booster Lab, Gate Camp, Mining Colony Raid, Slaver Compound,
  Wreck Yard, Fuel Depot and Asteroid Hideout join the six earlier sites, each with the same three jobs, for every
  pirate faction and level: an agent now picks from 39 missions instead of 18. Missions you already hold are unchanged.
  [LU combat missions](docs/living-universe/guide/80-other-features.md#lu-combat-missions-on-by-default).
- **Rogue Drones join the LU combat missions (on).** Besides the five pirate factions, agents now offer 195 more "LU - ..."
  missions against rogue drones (Alvi, Alvum, Alvior, Alvatis and Alvus swarms, plain mission drones only), at every
  level and for every site design, with the game's drone loot (drone parts and salvage, little bounty). About one combat
  offer in six at any agent is a drone mission, one in three at mining corporations' agents, six in ten in drone space
  (agents there offered no LU combat missions before). Pirate missions are unchanged. No setting: part of `luMissionsCombatEnabled`.
  [LU combat missions](docs/living-universe/guide/80-other-features.md#lu-combat-missions-on-by-default).
- **A bigger mix of LU combat missions at each agent.** A Security agent used to have only three LU combat missions on
  offer each day, so pilots met the same ones again and again. It now has eight (`luMissionsCombatMenuSize`, 3-39), and
  while it has others it never offers you one of the last 4 missions it offered you, nor the same site twice running.
  [LU combat missions](docs/living-universe/guide/80-other-features.md#lu-combat-missions-on-by-default).
- **Planetary Interaction command centers on the market.** Every regional hub sells the 8 command centers (one per
  planet type), 10 each at 112,500 ISK, refilled by the NPC restock, so players can start PI. They are in LU Standard
  Market v3, which LU installs and market resets use from now on. A running world can add them once with
  `node tools/standard-market/add-seed-lines.js tools/standard-market/v3-pi-command-centers.json --port <market RPC port>`
  (a dry run; add `--write` to apply; market up, game server stopped; see [the tool](tools/standard-market/README.md)).
  [Details](docs/living-universe/technical/23-market.md#lu-standard-market-v3-sealed-22-nov-2026).
- **An open LU Monitor holds the game up less at 10,000 pilots.** The Economy tab's industry view, its coverage column,
  Territory, Pilots, Events, Market and the Server tab now build their answers in short pieces between game ticks instead
  of one long pause. What you see: the Economy tab may say the industry index is refreshing, with the age of what it
  shows (it is rebuilt at most every 2 minutes); the first open of an Economy page shows the saved snapshot for a few
  seconds while it is built; the Server tab's status can be one poll older. A piece that still holds the game over
  100 ms writes one `[LUMonitor] ...: one of N turns held the thread ...` warning a minute, naming where it was.
  [Details](docs/living-universe/guide/50-lu-monitor.md#panel-limits).
- **No tick freeze from Curse sites after a long stop.** Sites that came due while the server was off are replaced
  one every 5 seconds instead of sixteen at once (a 1.2 s tick at 10,000 pilots): 40 due sites take about 3 minutes,
  all 375 about 31. A partly mined site keeps its open site and ore until its turn, a mined-out one stays empty; the
  sites and ore end the same.
  [Details](docs/living-universe/guide/21-mining.md).
- **Faction surplus sales and mining missions are on.** `livingEconomyFactionSurplusSalesEnabled` and
  `miningMissionsEnabled` now ship on: factions list their surplus at their factory stations (datacores, minerals, ice
  products, moon materials and finished goods; `livingEconomyFactionSurplusCategories` narrows it), and the mining mission layer sends miners, including to ice
  fields, for faction requests. Turn either off in `config/xeve.json`. [Surplus sales](docs/NPC-STATION-TRADING.md).

- **Server start-up no longer freezes while it builds the AI pilots.** With `livingUniverseGenesisSliceMs` (250 ms,
  0-1000, env `EVEJS_LIVING_UNIVERSE_GENESIS_SLICE_MS`; 0 = all in one go, as before) the population is built or loaded
  in slices of that many milliseconds per second; the world built is the same, and memory peaks no higher than the
  one-go start-up. The server finishes this before it accepts logins: "EveJS Elysian is running!" now comes after the
  Living Universe start-up lines, logins open about 10-15 s later at 5,000-10,000 pilots (more on a new 15,000 or
  20,000 world), and the AI pilots are there from the first login with no start-up freeze in game. The log says
  "AI pilots started before logins opened: ...". `EVEJS_LIVING_UNIVERSE_BOOT_START=0` opens logins first, as before;
  then, until the AI pilots are ready, `/population status` says "starting up: pass k of about N". On a new world's first start the ship-stock
  step still runs in one piece, once (about 2-3 s at 5,000 pilots; an estimated 10 s at 20,000).
- **AI pilot saves write far less to disk.** Big, rarely-changing pilot and flight fields are saved in their own rows,
  and a pilot's system is taken from its flight instead of being rewritten on every jump: on an aged 5,000-pilot world
  the AI pilot saves fell from about 1,416 MB to about 445 MB an hour. The first start on bundle 29 converts the save once.
- **A server restarting after a crash says why it waits.** It waits up to about two minutes for the old server's
  write lease to run out, as before, and now logs "waiting up to N s for the previous persistence lease" every 10 s
  instead of sitting silent. [Details](docs/RUNNING.md#launch).
- **Factions trade at NPC stations by default (b26).** `livingEconomyStationTradingEnabled` is now on: factions pay for
  what their stations are short of from real sell orders and bring it home with their own haulers. It acts only while the
  living economy runs (`livingEconomyEnabled`). [Details](docs/NPC-STATION-TRADING.md).
- **Smoother server with many AI pilots.** The Living Universe's once-a-second work is spread over the ticks of that
  second (`livingUniverseTickSliceMs`, default 10 ms per 100 ms tick, 0-50; a pass running late gets up to 3 times that),
  and AI pilots whose next step is due get more work time as the world grows (`livingUniverseFlightBudgetPerThousandMs`,
  default 15 ms a second per 1,000 flights, 0-200), so pilots keep to their schedule in big worlds. Both at 0 = the old
  pass. [Details](docs/living-universe/technical/60-performance-and-saves.md).
- **No more 0.1 s hitch when factions re-plan their mineral reserves.** About once a minute the living economy re-plans
  each faction's mineral reserves; at 10,000 AI pilots that held the server for 105-117 ms in one go. It now works in
  4 ms slices between game ticks, and the new plan replaces the old one only once it is complete, so the plans are
  the same as before. Operators: the economy's status now counts, for every pulse, each pulse step's longest
  uninterrupted run (over 100 ms, over 250 ms, longest), plus the slowest economy save and what it wrote.
- **Fewer server hitches from the hired-crew check.** Every 5 seconds the server checks hired mining and hauling
  crews. Even with no crews hired, that check used to copy the record of every AI pilot and rebuild the Local and
  corporation chat member lists; at 10,000 AI pilots this showed as 0.3-0.6 s freezes, and up to 1.1 s on a new
  5,000-pilot world. It now finds its own crew pilots directly and leaves chat alone while there are none; crews still
  join and leave Local as before. Operators: the performance telemetry now counts every run of the server's repeating
  background jobs (runs, total, longest, runs over 100 ms), not only runs of 250 ms or more.
- **Fewer checks of low-sec mining wings with nothing to do.** At 10,000 AI pilots every working off-grid low-sec
  mining wing was checked on every pass (about 13,500 checks a minute) although nothing changes until its work is due.
  Those wings are now skipped until then; ore and return times are the same. Operators: a mine call of 100 ms or more
  logs `[LowsecMine] slow mine call ...` (at most one per 10 s); `EVEJS_LU_LOWSEC_MINE_GATE=0` restores the old
  checks (test and rollback only). [Details](docs/FLEET-SCALE.md).
- **NPCs need at least 2.5 seconds to lock you (on).** With `livingNpcLockBalanceEnabled` (on by default), every NPC
  (rats, sentry guns and towers, Living Universe pilots) takes at least 2.5 s to lock a target, and sentry guns and towers
  lock by your ship's size: about 4.4 s on a Rifter, 4.2 s on a Venture, 2.6 s on a cruiser, 2.5 s on anything bigger
  (they were a flat 2 s; frigate rats locked a Rifter in about 1.5 s). Your own lock times do not change. Works with or
  without the Living Universe; off = the stock EVE lock times. [Details](docs/living-universe/guide/30-combat.md).
- **Changing the industry and science job speed in the LU Monitor re-times jobs already running.** The time a
  running or paused job has left changes by the same factor (2x to 4x halves it). A change in the config file applies
  to jobs installed afterwards, as before. [Details](docs/SANDBOX-SETTINGS.md#industry-and-science-job-time).
- **LU Monitor: search the Pilots tab by fitted module.** A Module box beside Search ("warp scrambler" finds Warp Scrambler I and II; not case sensitive). It combines with every other filter and the region bars, and it is part of "Save these filters". A virtual pilot is matched on its doctrine's loadout; a ship in space also on what is actually fitted. The box is greyed on the workforce view, which has no ships.
- **LU Corp: a squad too weak for its site is not sent.** A fleet op whose squad is not stronger than 0.8 times
  the site's strongest wave is refused when called, or moved to a site the squad can take if the CEO did not
  name one; a squad that drops under that bar out of sight goes home with no losses.
- **`/corpmember add`, `pay`, `fund` and the other developer shortcuts are off unless `playerCorpDevCommandsEnabled`
  is on.** They create members, ISK or items out of nothing; any player could use them before.
- **A save could be counted as done one batch too early (fixed in b24).** A resumable save that had to wait behind
  an older save of the same table took that older save's confirmation as its own. A crash in the next
  two seconds could lose the rows, for example ore credited to a pilot while the asteroid kept it.
- **Mining saves started by asteroid-belt loads and moon belts use the small save steps too (b25).** A save-path
  change: they now use the same small steps as the timed mining save. No measured lag change yet (world run:
  `flushTable:miningRuntimeState` p95 317 ms, bundle 24 319 ms); follow-up in b26.
  [Details](docs/FLEET-SCALE.md#budgeted-mining-diff-b24).
- **The mining save after an off-grid mining trip is spread out too, and moon belt save waits log one line a minute
  (b26).** That save still ran in one go of about a quarter second; moon belts that wait for a mining save now write
  one summary line a minute instead of one line per belt. Since b28 a `[MiningHandover]` line, at most every 5 minutes,
  says how long off-grid mining trips waited for that save (typical, slow, worst). [Details](docs/FLEET-SCALE.md#budgeted-mining-diff-b24).
- **An economy save that waits on a slow disk freezes the game for at most 5 s per table, not up to 10 s.**
  One save wait used to stack two 5 s waits (the save already running, then its own). For the economy
  checkpoint `economy.checkpoint-438` (faction freight and the unlabelled economy checkpoints) they now
  share one 5 s limit; every other save, including all stock EveJS saves, keeps 5 s per wait. A save that
  runs out of time still lands with the next save. A faction freight job caught by such a wait now retries
  quietly instead of logging `STALLED`. On by default; rollback: `EVEJS_SYNC_FENCE_ONE_DEADLINE=0`.
- **Busy mining no longer freezes the server for a quarter second at each save (b24).** Mining saves are
  prepared in small slices between ticks and still written in one piece; set `EVEJS_BUDGETED_DIFF=0` to go back.
  [Details](docs/FLEET-SCALE.md#budgeted-mining-diff-b24).
- **Save-wait warnings say how long the save queue was (b24).** Each `sync fence` warning and 10 s performance
  snapshot shows the batches waiting for the save worker and the oldest one's age; the scheduler helper's waits no longer
  claim to block the game. [How to read it](docs/FLEET-SCALE.md#synchronous-save-fences).
- **Faction order expiry no longer ends every old faction buy order on the same day (still off by default).** When
  `livingEconomyFactionOrderExpiryEnabled` is switched on, buy orders placed before it get 30 days plus 0-7 days by
  order, so they run out over a week instead of in one wave; unspent escrow returns once. An ask that an older market
  server let run past its date now relists on a 90-day order like any other expired ask.
  [Details](docs/NPC-STATION-TRADING.md#order-expiry).
- **The raid response log line says why nobody came.** `[LivingConflict] response decision` now ends with `detail=`
  (for example `no-legal-road-or-not-ready`, `none-in-time`, `capability`) and counts of the police wings considered,
  in time and late; when no wing was allowed to answer, `refused=` counts the wings each rule turned away (wrong
  faction, outside its patrol area, too many low-sec jumps, busy, ...). [Details](docs/living-universe/technical/31-combat-pilots-and-pirates.md).
- **Lag lines can name the repeating job that caused them (b23).** A `[TickGap]` line that used to end "cause unknown"
  now names any wrapped timer that held the game for a quarter of a second or more.
  [How to read it](docs/FLEET-SCALE.md#naming-the-timer-behind-a-gap).
- **Shorter save freezes when miners open a new belt (b23).** Seeding a belt's rocks now saves only those rocks instead
  of the whole solar system's mining state, which held the game for about a quarter second in busy systems.
  [Details](docs/MINERAL-RESERVES.md).

- **Selling many items at once is faster (b23).** The multi-sell window saves the whole list once instead of once per
  item, so a sale of dozens of items no longer freezes the client for 4-10 seconds.
  [Why](docs/changelog/market-multi-sell-batch.md#what-was-wrong).
- **Update and backup safety check.** `node tools/lu-update/inventory.js` lists what an LU backup
  would take and refuses while a server, the market or a lease is active, or space is short.
  [How it decides](docs/LU-UPDATE-TOOL.md).
- **Numbered LU installers include a version stamp.** `config/lu-version.json` records the LU release, bundle, source
  commit, EveJS version and world-data level. The overlay installer verifies the file and removes it on uninstall. The
  same stamp ships with the full-tree release for the updater. An eligible older install gets a stamp on its next
  successful update from a stamped release. [Details](docs/LU-UPDATE-STAMP.md).
- **Worker movement diagnostics.** Rapid MODE changes by LU miners, haulers and salvagers now log
  recent command senders and flight context, at most once per hull per ten minutes.
  [Log reference](docs/LU-DEVELOPMENT.md#worker-mode-flip-lines-livingminerflip).

- **Finished empire ore orders show what they delivered (#330).** LU Monitor's Industry Requests view keeps a completed
  mining order listed for 24 hours under the open ones, with the units delivered, and the escort's trip shows them too.
  `miningMissionsStopAtOrderedAmount` (off) sends order wings home at the ordered amount instead of with a full hold.
  [Details](docs/changelog/mining.md#finished-order-credit-and-the-fill-or-stop-switch-2026-11-10).
- **Hideout, Lookout, Watch and Vigil complexes in high-sec, and Provisional Outposts, Outposts and Annexes in low-sec.**
  Two pockets and a gate, normal-loot pirates, and a faction commander or overseer that carries the faction loot. They
  spawn only in their own pirate faction's space (new `evejs.unrated-complexes` pack).
- **Every pilot has its own name.** The name list grew to 6,000, so pilots no longer get a number after
  their name, and existing pilots are renamed once on the first start after this update. A few names
  carry a meme number.
- **Pilots have names that read like real capsuleers.** Each pilot's name comes from a list of 5,000 names, drawn from
  the pilot's own race, instead of names pasted together from NPC agents. Pilots keep their names for good once they
  have one, and existing pilots are renamed once on the first start after this update.
- **Escort stays and fight roles are easier to read in the server log.** Each escort hull now logs, once per change, its native order,
  whether the wing attacked or followed, the start of its stay and why it ended (`[LivingEscortStay]`), and the `engage->` role lines
  appear when a wing's fight really starts instead of being used up just before it. A hull that flies a hunt order no longer joins a
  police/escort fight group through its mates. Logging only; fights are unchanged.
- **Pirate hunts against players are now mostly SMALL, and a sighting can start one from anywhere in the faction.** Each new hunt
  against a player is SMALL 80% of the time and may be BIG 20% of the time (BIG needs a cruiser-or-larger hull or a fleet of 2+
  players, in low or null, and no BIG hunt on that player in the last hour; otherwise it is SMALL). A SMALL hunt is at most 2
  combat gangs and 1 scout gang in total, every same-faction help call against that player included, with no replacement waves.
  A player has one hunt at a time, and 30 minutes after a SMALL hunt really ends another pirate's shared sighting cannot start
  a new SMALL one on him. The odds, cooldowns and BIG gates are the `livingUniverseHunt*` settings. Known limits: a brand-new
  sighting of the same player can draw the mode again (the 1-hour BIG cooldown bounds it); gangs lost or recalled during a SMALL hunt
  are not replaced; a server restart, or an owner population change that replaces the living state, ends live SMALL hunts (they fly home and are not resumed; calls already live against that player then keep the normal limits for the rest of their life). [Details](docs/NPC-ENGINE.md).
- **Pirate raiders can attack miners and haulers on their trips, and their attackers are no longer called off for being slow.**
  In low and null space a pirate raid may now hit an empire or civilian hauler or miner that is on a tracked trip (a
  freight run, a collection, a mining expedition). The trip is paused where the ship stands and carries on from the same
  point when the fight ends or is called off; cargo and ore are lost only if the ship is destroyed. Police still answer
  the distress call as before. A raid's attackers now get time to fly the real distance (about 1.5 times their journey
  plus two minutes, and more while they keep making progress, up to twice that), and the threatened ship waits for them
  instead of leaving. No highsec change. [Details](docs/NPC-ENGINE.md#pirate-raids-on-tracked-trips-and-late-attackers).
- **Datacores reach players, and faction selling has a daily fee budget.** Factions make 6x the datacores they did
  (`livingEconomyDatacoreSupplyMultiplier`, default 6, 1-10; about 38 a day for a faction of ~600 pilots), and once the
  owner switches faction surplus selling on, the datacores left after the factories' own needs are sold to players
  (mostly Quantum and Hydromagnetic Physics). Nothing sells yet: both sell switches stay off, and the first switch-on
  lists all five kinds (`livingEconomyFactionSurplusCategories`, default datacore, mineral, ice, moon and finished since b30; a kind switched off has its open asks cancelled free, up to 32 per sale pass, while surplus selling is on, #445; switching surplus selling off again takes the open surplus sell orders off the market, up to 32 per pass, free, unsold goods back in faction stock, the listing fee not refunded, #451). Each faction pays at most
  0.25% of its spendable cash a day in broker fees, shared by every kind of listing, repricing and 90-day relist
  (`livingEconomyFactionSellDailyBrokerBudgetPercent`), and a listing whose placement fails after the fee is taken
  still counts against it. Phantom buy orders for datacores are capped at 75% of the datacore's market price, so a core
  bought from a faction can never be sold to a phantom bid at a profit (phantom datacore bids pay less than before). The Monitor's Market view shows each faction's budget and spend.
- **A datacore sale pile per faction.** After a faction's factories have the datacores their invention needs, up to 7 days of its
  datacore supply (`livingEconomyDatacoreSalePileDays`, default 7, 0-28; 0 = no pile, an invalid value means 7) is set aside as
  a pile for players, mostly Quantum and Hydromagnetic Physics (3:3:1 against every other datacore). The pile sits inside the
  28-day stock cap, is never used by invention or fetched by haulers, and only it is ever listed when surplus selling is on
  (still off). A sale lowers the pile once; a cancelled or expired ask leaves it for sale. The Monitor's Market view shows each
  faction's pile (cap, held, by type).
- **Combat wings enter fights in a short sequence.** Pilots use real locks and stagger their weapons and drones.
  Escorts engage attackers threatening their employer for a bounded stay before regrouping, even when the employer warps away.
  Tackle delays regrouping without renewing that stay; already fighting drones keep their current target while the wing is held.
- **Pirate raiders watch their own nullsec homes.** In their homes and lowsec corridors,
  gangs report non-friendly players to faction intel and start fights only when their combat
  check allows it; outmatched gangs keep reporting while holding fire.
- **Pirate patrol wings now start fights they would win.** A pirate faction's police wings (for example a
  Guristas Patrol) in their own home space used to fire only after a player shot first. They now wake when a
  non-friendly player is on their grid, report him to faction intel, and open fire only when their combat check says
  they win; a weaker wing holds fire. Pods, friendly standings and their own corp or alliance are never attacked.
- **The server log says why an AI miner at a belt has no laser running.** A Living Universe miner that sits a
  minute at its belt without a laser writes one `[MiningLaser]` line naming the reason (hold full, no rock, still flying in,
  lock pending, the activation refused and why, or the wing's state), at most once per hull every ten minutes.
- Faction haulers carry salvage only when a factory needs it, instead of spreading it to every base.
- **The server writes far less to disk.** The economy and population records that used to be rewritten
  whole by every save are stored in small pieces, so a save that changes a counter writes kilobytes
  instead of 0.5-1.3 MB per record. Nothing in play changes; saves and server pauses get shorter.
- **The server holds about 440 MB less memory for its static data and loads it faster.** Map and
  reference tables are kept once instead of twice, and the dungeon data is no longer parsed three
  times, so the static-data load takes about a third less time at start-up. Nothing in play changes.
- **The server holds about 110 MB less memory for its saved world.** It no longer keeps a second copy of
  every saved record just to tell whether the record changed since the last save. Nothing in play changes, and
  what is written to the save file is the same.
- **Mining saves are small, and no longer freeze the game.** A solar system's asteroids and off-grid mining
  receipts used to be one record of up to 2.3 MB that every mined-down rock rewrote; they are now stored 32 rocks (about
  12 KB) or one receipt at a time. The save that starts a belt's ore no longer waits on the database when another
  save is running, and a moon belt that is waiting for a save logs one line per belt every five minutes (with the number
  of repeats) instead of hundreds an hour. Ore, depletion and moon timings are unchanged.
- **NPCs that warp away leave your overview five seconds later.** Their warp-out still plays;
  a ship warping to a spot on your own grid stays visible until it lands there.
  [Why](docs/changelog/npc-warp-presentation.md#departure-cutoff).
- **Pirate police wings patrol their faction's space and help attacked miners and haulers.**
  They no longer wait at their base. A same-faction miner or hauler under attack, Production
  corporation included, draws the nearest patrolling wings to the attack spot to fight the attacker, even after
  the victim escapes, until the attacker leaves the system, docks or dies; then they return to patrol.
- **Guards fight whoever attacks their faction's miners and haulers, empire and pirate alike.** Any
  patrolling wing, empire Patrol Corps included, answers from anywhere in its patrol area, nearest first. They
  chase the attacker inside the system and stop only when he leaves, docks or dies. For 15 minutes
  after each escape, any patrol of that faction that meets him attacks him again. A called wing now fights as
  soon as it reaches the attack spot, and fights back when shot, instead of standing still. A coverage combat wing shot outside a help call fights fully only if its combined strength matches the attacker's ship, otherwise it escapes; arriving at a help call it always fights.
  [Pirate patrols](docs/changelog/traffic-protection.md#pirate-police-patrol).
- **Haulers can work beyond faction borders at any distance.** A same-faction escort joins
  before an outside-home trip, covers its pickup and delivery, and brings the hauler home.
  [Travel and escorts](docs/FACTION-ADVANCED-PRODUCTION.md#escorted-freight).
- **Selected pirate reserve docks can fill their 200,000 Tritanium shelves below source working buffers.**
  Incoming cargo covers the gap once; sources keep their own shelves, spare fits and factory bills.
  [Reserve and sale rules](docs/MINERAL-RESERVES.md).
- **Idle guard wings rearm and repair at home.** Wings short of charges or damaged dock at their
  home station, then return to standby outside; wings awaiting supplies stay docked.
  [Guard rearm](docs/FLIGHT-ASSIGNMENTS.md#flight-assignment-custody).
- **The world file stops gaining about 30,000 faction stock records a day.** Finished refinery,
  industry and mining records fold into totals a day after their job ends; stock is unchanged.
  [What is folded](docs/LIVING-ECONOMY-PERSISTENCE.md#finished-faction-custody-is-folded).
- **The server spends far less time reporting on itself and surveying ore.** Status samples and
  LU Monitor no longer re-check every pilot's fit, and mining wings reuse each system's belt survey. An open Economy tab
  re-reads the same faction at most every 30 seconds and rebuilds its Market view at most every 3 minutes (b28).
  [Measurements](docs/FLEET-SCALE.md#status-walks-and-ore-surveys-measured-2026-10-20).
- **Performance history uses far less disk.** The daily file in `_local/runtime-performance` gets one line a
  minute plus any 10-second window with a stall of half a second or more (was every 10 seconds, about 650 MB a
  day), and files older than 7 days are deleted;
  `EVEJS_RUNTIME_PERFORMANCE_HISTORY_MS` and `EVEJS_RUNTIME_PERFORMANCE_KEEP_DAYS` change both (`0` keeps all).
  [Performance files](packaging/docs/PERFORMANCE.md#measure-the-right-quantities).
- **Saves write less to disk and use less memory.** One thread folds the save journal into the world file, at least
  every 90 seconds (three threads did it about every 10 seconds), and SQLite's page caches are 64 MB and 32 MB (were
  200 MB each). A power cut or OS crash can now lose up to about 90 seconds of the newest saves (was 10-30 seconds);
  the world is never damaged and a stopped or killed server loses nothing.
  [Background checkpoints](docs/SQLITE-WRITE-DIAGNOSTICS.md#background-wal-checkpoints).
- **Start-up needs less memory.** The server clears start-up garbage at three points while it starts (a pause of
  about 1-3 seconds each, the last one skipped while a player is in space), so the start-up memory peak is lower.
  `EVEJS_BOOT_GC=0` turns it off. [Start-up collection](packaging/docs/PERFORMANCE.md#measure-the-right-quantities).
- **Pirate mining wings no longer freeze the server when many leave at once.** Their launches are spread over a few
  seconds (on a fresh world the first wings leave over about 30-40 seconds instead of in one 1-2 second freeze);
  `livingUniversePirateMiningSliceMs` (default 10 ms, `0` = all at once) sets the share of each pass.
  [Pirate mining](packaging/docs/PIRATE-MINING.md#existing-worlds).
- **A tree's world can live on a faster drive.** Name its store root in `_local/gameStore.root`;
  `StartServer.bat` uses it and refuses a root with no world.
  [Moving the world](docs/RUNNING.md#moving-the-world-to-another-drive).
- **New faction hauler crews aim for a mix of sizes.** Larger ships require finite supply;
  pilots fill legal special holds before cargo and the Monitor shows each bay's load.
  [Haulers and holds](docs/EMPIRE-ECONOMY.md#hauler-crews-and-holds).
- **Haulers put urgent work first, for every faction.** Grounded pilots and factory bills go before
  equipment, working buffers and reserves; each faction gets room in a busy delivery list.
  [Dispatch rules](docs/EMPIRE-ECONOMY.md#what-gets-hauled-first).

- **Faction haulers take fuller loads for their assigned task.** Each trip uses one ship's
  usable holds, within the destination need, protected source stock and value limits.
  [Freight rules](docs/EMPIRE-ECONOMY.md#what-gets-hauled-first).

- **Pirate advanced production uses EVE ingredient values.** New jobs pay the
  recipe value minus the physical faction part, capped at the old mineral bill.
  [Bills and saved jobs](docs/FACTION-ADVANCED-PRODUCTION.md#advanced-production).
- **Haulers serve their whole faction's space.** Small haulers can take freight and empty pickup
  trips of any distance in empire highsec or their pirate home claim, beyond their home base's area.
  [Travel rules](docs/EMPIRE-ECONOMY.md#what-gets-hauled-first).

- **Manufacturers run several build jobs at once.** Each has 2, 7, 9 or 10 build slots by skill
  tier, beside as many research slots; a faction's copying is capped at a quarter of its build
  slots. [Slots](docs/FACTION-ADVANCED-PRODUCTION.md#build-slots-research-slots-and-the-copying-share).
- **Every faction treasury receives 10 billion ISK once; the war subsidy is gone.** Existing worlds
  get it at the next start, new worlds as each treasury opens. Wartime buy orders spend real money
  only. [Faction money](docs/NPC-STATION-TRADING.md#money-and-opening-stock).

- **Empires patrol with four-ship police instead of raider gangs.** The "Roaming Pilots" in Guristas
  Kestrels are police on their own race's hulls, and miners, hunts and fights stop treating them as
  pirates. An existing world swaps them on its next start. [Why](docs/ISSUE-188-189-FACTION-POPULATION.md#employers-roles-and-operating-routes).
- **LU Monitor opens on the Atlas, filters pilots by region or missing cover, and prices every loss.**
  The feed shows fights ending, Doctrines counts who flies each fit, Fleets filters convoys by worth,
  and each empire has a faction page. [Details](docs/LU-MONITOR.md#four-runtime-reads-and-a-faction-page).
- **LU Monitor has an activity feed, a watchlist and Ctrl K.** Losses, hunts, fights and crews scroll
  along the bottom; pinned entities turn red in a fight; the Atlas replays heat; Doctrines flags
  wrong-sized guns. [The live layer](tools/lu-monitor/README.md#the-live-layer).
- **LU Monitor is six workspaces: Atlas, Population, Economy, Conflict, My crews and Server.**
  Conflict shows fights with both sides, hunts, hot systems, every corporation's losses and the war;
  the Sandbox slides over any of them. [Workspaces](tools/lu-monitor/README.md#workspaces).
- **LU Monitor's four maps are one Atlas.** Map, Territory, Fitting's map and Author share one stage
  of layers and presets, and authoring is a mode of it. A star, fleet or base opens in the inspector.
  [What each layer reads](tools/lu-monitor/README.md#atlas).
- **Every name in LU Monitor opens one inspector.** Click a system, fleet, pilot, corporation, base,
  hunt or crew on any tab to open it in a column on the right, with history, links in the address
  bar and one teleport. [How it works](tools/lu-monitor/README.md#the-inspector).
- **Faction pilots concentrate in at most five legal employers.** Existing worlds retire whole
  flights safely into the selected roster; pirate factions use every station-owning employer when
  fewer than five exist. [Custody rules](docs/changelog/npc-population-reconcile.md#retirement-now-finishes-custody-before-replacement).

- **Background planning and saving cause fewer pauses.** Industry and freight share
  permission checks within each planning slice, and SQLite checkpoints run off the
  gameplay thread. [Details](docs/FLEET-SCALE.md#planning-slices-and-checkpoint-pauses-measured-2026-09-17).
- **Lowsec requests accept tier 3 and tier 4 miners, with six trips per empire faction.** The nearest
  available escort meets the docked miners before departure, then covers their trip and return.
  [Expedition behavior](docs/changelog/mining.md#escort-defense-and-belt-arrivals).

- **Mining fleets hold position, flee pirates and defend against belt rats with drones.** Ore miners
  carry mining drones, arrive with ore earned off-grid, and return when their holds fill.
  [Mining cycles and Orca support](docs/changelog/mining.md#stationary-mining-drones-and-cycle-accounting).
- **Hovering a fleet on the territory map now answers without opening it.** The hover carries the
  fleet's state badge, what is in its hold with the client's own item art, a convoy's shipment
  value, and its route as a security-coloured strip.
  [Why](docs/LU-MONITOR.md#where-it-has-been-worth-going-is-conflicts-hunts-and-hottest-systems).

- **Mining wings share a system, one wing per belt or separate resource site.** They clear the
  requested ore, look for another site locally then in permitted neighbours, and return when full
  or out of sites. [Rules](docs/changelog/mining.md#one-mining-wing-per-asteroid-belt-2026-10-07).

- **Mining, patrol and defence fleets are tiered the way their pilots are.** A mining wing is four
  Ventures, four barges, four exhumers, or exhumers with an Orca boosting them; a patrol is
  frigates, cruisers, battlecruisers or a battleship — and its crew is as green as the wing.
  [Why](docs/LIVING-UNIVERSE.md#some-fleets-are-tiered-as-a-fleet).

- **A fleet on the Territory map shows you its ships, and hovering one lights its route.** The hover
  names the composition as one icon per hull type with a count instead of repeating a hull name four
  times, the selected fleet's roster draws each ship's own icon, and the fleets list carries a small
  stack of them. Pointing at a badge brightens that fleet's gate path whether or not Routes is on.
  [Why](docs/LU-MONITOR.md#the-claim-layers-draw-the-shape-a-table-can-only-count).
- **`Play.bat` opens LU Monitor for you**, once the server is up, in its own tab beside the game.
  It stays out of the way if the panel is already open, and `EVEJS_SKIP_MONITOR` turns it off.
  [Why](docs/RUNNING.md#one-window-one-tab-per-process).
- **Empire outposts spread out instead of stacking on the same few systems.** A system now holds at
  most two, employers are placed defence first and industry last, and an employer shut out of the
  system it wanted takes one next door. Factories settle behind the border rather than on it. A new
  population is needed to see it. [Why](docs/EMPIRE-TERRITORY.md#who-gets-which-system).
- **The server, the market and the monitor share one window, a named and coloured tab each.** No
  more guessing which of three consoles is which, and a tab that crashes stays open holding the
  reason. `node tools/dev-terminal.js install-profiles` adds an icon per tab as well. Needs Windows
  Terminal; without it each one opens the separate window it always did, now titled.
  [Why](docs/RUNNING.md#one-window-one-tab-per-process).
- **The Territory map is drawn in the factions' own colours, and pirates stop claiming the cluster.**
  Each empire keeps its game colour, a headquarters wears its faction's crest, a pirate holds only its
  nullsec home region with the lowsec it raids marked as a hunting ground, and the stage runs to the
  bottom of the window. [Why](docs/LU-MONITOR.md#the-claim-layers-draw-the-shape-a-table-can-only-count).
- **The Territory map draws fleets, not dots.** One badge per fleet — the job as the icon, the
  employer as the colour, an arrow toward its next gate — with its gate route dashed ahead of it.
  Click one for its members, its route and who it is flying with or fighting.
  [Why](docs/LU-MONITOR.md#the-claim-layers-draw-the-shape-a-table-can-only-count).
- **NPC retaliation weighs damage from multiple attackers.** A token hit no longer replaces
  the main attacker; remembered threats expire separately after 60 seconds without aggression.
  [Why](docs/NPC-ENGINE.md#retaliation-remembers-damage-from-multiple-attackers).

- **Guards follow threatened traffic.** Known attacks concentrate available protection around
  hauling and mining; unsafe departures wait when guards cannot cover them without abandoning home.
  [Why](docs/changelog/traffic-protection.md).

- **The ambient population moves in fixed sizes, from 1,000 to 20,000 pilots.** The config
  setting, `/population load` and LU Monitor's population control all offer the same eight sizes
  (1,000 to 5,000 in steps of 1,000, then 10,000, 15,000 and 20,000), and refuse anything in
  between by name. One thousand is the smallest population that gives all nine factions a
  worthwhile share.
  [Why a step, and why 1,000](docs/changelog/population-step-and-role-coverage.md#the-population-moves-in-thousands).
- **A switched-off feature says so instead of looking empty.** `/hireling status` on a server
  that has hirelings disabled used to print the same blank list a player with no crews gets;
  it now names the switch the server owner has to turn on. Every part of the Living Universe
  answers the same way.
- **NPC police and pirates fly ships that match their skill.** A veteran flies a Cerberus where a
  rookie flies a Kestrel, instead of every rank in a region flying the same fit. Haulers and miners
  still fly one hull per job.
  [Why](docs/changelog/pilot-tiering-and-fallback-fits.md).
- **Every NPC ship flies as the ship it is fitted as.** Align time, warp speed and cargo come off
  the fitted state and the pilot's own skills rather than the bare hull, so freight runs are about
  18% quicker and haulers carry 62% more in total. A Bustard's fleet hangar and a Miasmos's ore hold
  count towards what each may legally carry. [Why](docs/changelog/fitted-travel.md).
- **Freight is priced on the gates a route really flies** instead of an assumed 20 AU a system. The
  real average is 34.7 AU, so tight routes were over-priced and sprawling ones under-priced, and a
  slow freighter can now lose a long run to a faster industrial.
- **A hauler sizes a shipment by packing its holds** rather than by adding them up. A unit no longer
  straddles the ore hold and the cargo hold, and a run too big for the ship reports how many trips
  it needs.
- **The world has rookies in it.** Skill tiers are dealt across the population per job rather than
  falling out of whichever spawn group minted the pilot.
- **An NPC refinery's yield depends on the station and on who is refining.** It was one number in a
  config file for every dock in the cluster. Mineral inflow from mining drops about 12%.
- **Busy grids cost far less tick work.** Six costs in combat, movement, visibility and fitting,
  each found by profiling rather than guessed at: hulls were flown twice a tick to fill a log
  nobody reads, the lock sweep re-simulated the whole grid once per held lock, and a ship blowing up
  spell-checked its own wreck. Worst-tick outliers fall from 69% of windows to 6%.
  [The numbers](docs/changelog/fleet-tick-profile.md).
- **An idle server writes 6 KB per economy event instead of 14 MB.** One row per job, deposit and
  order rather than one row for the whole economy, and finished records are compacted instead of
  kept forever. Existing worlds migrate on the first write.
  [Why](docs/LIVING-ECONOMY-PERSISTENCE.md).
- **Your settings file is yours.** `config/xeve.json` is written only when missing and never
  overwritten, a setting the server no longer has is ignored rather than refusing the boot, and
  `xeve-patch uninstall` names every changed file at once with `repair` as the way through.
  [The kind table](docs/PACKAGING.md#files-the-patch-installs-but-does-not-own).
- **A crew you hire arrives properly.** It shows as yours the moment it lands rather than after the
  next login, flies from another system when you order it there, and undocks under power instead of
  appearing off-grid. The contract cap ceiling goes from 8 to 16.
- **Changing the population size no longer replaces every pilot in the world.** Growing 400 to 1,000
  keeps 350 of the 400. [Why](docs/changelog/npc-population-reconcile.md).
- **The overlay is generated from the tree that is actually played.** It was maintained by hand
  against EveJS 0.12.3.1 while the played server was 0.12.6, so nothing built after the port could
  reach another install at all. This is the change that matters most for anyone else running the
  mod. [Why](docs/PACKAGING.md).
- **LU Monitor needs no Python.** Same tool and same routes on `node:sqlite`.
- **Ambient bots leaving a station start looking for their warp seven seconds sooner.**

### Fixes

- **Corp members who were busy no longer stand idle for ever after a long server stop.** A member in the middle of an op or a haul now goes back to work; the idle time is not paid.
- **A corp op moved to another system no longer ends at once with "No ships left on the op".** After a move, or a "go mine that belt" order, a ship that never arrives is dropped after about 10 minutes instead of holding the op up for hours.
- **A planetary-industry factory pickup no longer burns inputs for nothing.** When one input is short, the trip takes inputs only in the recipe's ratio; when one is missing it takes none and charges no import tax. Stored goods still go home.
- **The ore in a dead miner's jetcan now counts as that miner's.** Before, the ore was collected and then disappeared.
- **Corp fits with rigs are no longer refused for "not enough CPU".** The fit check counts rigging skills, and the advice on how to fix a fit can name them.
- A corp's work queue no longer stops for good after 200 wage payments fail for good; only wages still owed count toward the 200 limit.
- **Killmails value ore, ammunition and other batch items by the unit.** An item's base price is for one batch (100 or more for ore and ammunition) and killmail values multiplied it by the unit count, so 825 Mercoxit read 15.8 billion ISK and 120 ammunition counted a hundred times over. Values are now per unit on the Monitor's killmail pages and in the stored loss value; killmails already stored keep the value they were saved with. [Details](docs/changelog/lu-monitor-killmail-values-and-dates.md).
- **Every mining upgrade counts for miners nobody watches.** Off-grid, a faction or LU Corp miner lost the modules
  from the eighth of its fit on, often a mining upgrade. Those fits now mine 4% to 21% more off-grid (a Retriever
  with one Mining Laser Upgrade I about 4%), so more NPC ore and ice reaches the stations.
- **A returning op no longer waits for ever on a ship repair at home that cannot find the ship.** When a returning pilot's issued ship is not kept at the base the repair looks at, the wait is now logged once and the pilot's current base (or the base the op saved) is used. If the ship still cannot be found 30 minutes after the first refusal, the repair is skipped (no charge) and the pilot is booked home so the op can settle. A repair that already reached the repair service, or a corp with money flow off, keeps waiting.
- **Wormhole mining anomalies and gas reservoirs are guarded by Sleepers, not pirate commanders.** The ore and gas
  packs call these guards Sleepers but spawned them from the pirate deadspace pool, so a wormhole ore deposit could be
  guarded by Dread Guristas, Shadow Serpentis or Domination ships. Each ore deposit, gas reservoir and the Shattered
  Debris Field now spawns the Sleepers its EVE University page lists (for example an Ordinary Perimeter Deposit: 3
  Emergent Patrollers and 2 Emergent Watchmen; Vital Core Reservoir: 4 Emergent and 4 Sleepless Keepers after its
  15-minute countdown). The guards are Sleeper ships with Sleeper loot, and ship counts per wave follow those pages
  (some sites gain or lose a few). Timers and triggers are unchanged, except that the Shattered Debris Field gains the
  delayed Sleeper wave it never had. Sites already placed change at their next wave. `wormholeSleeperGuardsEnabled`
  (on) turns it off.
- **Buying from a station's NPC stock no longer shows a false "market could not complete this request" error.** When the economy save was a little behind, the buy still went through but you got the popup, no delivery notice and no Market Transactions row, and buying again bought it a second time. The purchase now completes normally and the server finishes the seller-side save in the background; some other market errors raised while a save is pending now add that they may be a false positive.
- **Swapping ammo type in space no longer leaves launchers looking empty.**
- **A gas site change no longer freezes the server for seconds.**
- **Living Universe pilots no longer stay docked for good because of a hull claim the ledger had lost.**
- **Local in wormholes joins the delayed room.**
- **LU combat mission fixes:** deserter and clone enemies, a cap on stacked electronic warfare, and a chain-progress save that could be lost.
- **LU Corp PI colonies are no longer rebuilt after a pickup trip.** A PI pilot based away from the HQ lost its base for the trip, and with it its colonies, which were set up again (and the setup fee paid again) when it came back. The pilot now keeps its base until the trip ends, and a paid colony stays while its member is in the corp; only its product can change, on the same planet. A colony under its ship's security floor or out of reach waits, noted on the Plans page.
- **Local chat in wormhole space now switches channel.** On client 3724492 the Local window kept the previous system's roster and member count after a jump into a wormhole, and the "Channel changed to Local" line never appeared. Wormhole Local lists nobody until they speak, so the server sent an empty list, which the client ignores. You now see your own row in your own wormhole Local from the start; other pilots still appear only when they speak, and nobody is told you arrived.

- **Agents no longer offer the stock missions that do not work in this build.** 471 broken mission IDs are hidden at offer time until each is fixed and flown; a mission a player already holds or has accepted is never touched.
- **Blood Stained Stars and the career-agent missions are offered again.** The content-pack check now finds installed packs by their registry descriptor, so those agents restore their chains instead of reporting the pack missing.
- **The world save no longer stops the game for seconds while NPC flights and actors are written.** A save wrote every updated flight, actor and their encounter rows in one transaction (thousands of rows at full population) and the game waited for it. The save now runs in small steps, and the last one carries only new and deleted rows. A boot save also reuses the flight membership it read once at startup instead of reading it per flight, so the first save after a start no longer pays those reads. Rows still land together per flight, so a restart always sees each flight whole.
- **The first start after an update seeds the belts in steps instead of one long freeze.** The first boot wrote the belt mining rows in one flush; it now paces the same rows over smaller flushes, so the start no longer stalls on one long write. Belt contents are unchanged.
- **A corporation wallet move that times out is never paid twice.** A timed-out wallet answer prints the fixed `fund move of N ISK unsure: ...` line and the move finishes once under one command ID (reprocessing tax, wages, sale runs, bounty corp share, recruitment bonus and its refund). `CORPORATION_NOT_FOUND` counts as a definite refusal, so a later try takes a new command ID instead of staying unsure.
- **A wallet error that still saved no longer unbalances the Blueprint Fund.** The wallet helper can save a transfer and then answer an error after 5 s (one 10,000-pilot run: a 36,450,000 ISK fund move). The fund read it as not made, never counted the ISK as held and filled again early. An error answer now keeps the move pending and the fund settles it from the wallet balance; the reprocessing tax return also no longer gives the member's ISK back on an uncertain answer. [Details](docs/changelog/ambiguous-wallet-answer.md).
- **Mining wings can no longer fill past their hulls.** A ship whose ore hold could not be read used to mine with no limit (one pirate deposit summed about 80,000 m3). It now mines up to a 5,000 m3 fallback and the server logs `[MiningHold]` once per hull type; a wing's hold is also clamped to what its hulls carry, with one log line per flight.
- **The updater checks the saved NPC population before an upgrade (#689).** It stops if the saved population revision or corporate territory version fails the release's startup requirements, even if the installed code already has the new revision. Unreadable population rows and pending world writes also stop the update. These checks run before any backup or file replacement, even with `--yes`.
- **A backup stops if its world lease expires.** An expired or replaced lease stops the run before the backup is marked complete, so a copy made while the world may have reopened cannot be picked for restore.
- **Backups hold the Market database still while copying.** A busy Market writer, or a configured Market database the tool cannot safely open, stops the backup before a finished copy is published.

- **The update guard no longer lets a broken guard start the server.** If `tools/lu-update/guard.js` exists but fails to load or throws, the server now refuses to start (exit 1, the error is printed) instead of starting anyway. An install without the file starts as before.

- **`snapshotGameStore` no longer writes a ~200 MB copy under `/tmp`.** It needs `EVEJS_SNAPSHOT_DIR` (or an explicit `targetDir`) and fails with a clear message if neither is set. `verifyAllianceAi.js` is affected: set `EVEJS_SNAPSHOT_DIR` to a scratch folder before running it.

- **A belt keeps its ore types across restarts (#608).** The startup belt refill also threw away each belt's saved
  rocks, so every start drew the belt again from the current ore list, and a change to that list (such as turning on
  empire deep ores) changed the ore in belts players had already seen. Belts still refill at every start; their ore
  types and layout now stay. Only belts generated for the first time after a change get the new mix. The first start
  on this version draws every belt once more, then keeps it: turn on any belt setting you want (such as empire deep
  ores) before that first start.
  [Details](docs/LOWSEC-RESOURCE-POLICY.md#empire-deep-ores).
- **The scheduler no longer stops when the database is busy at a big world size (#628).** When its save lease ran out
  while the disk was busy, the scheduler helper used to crash (bills, expiry, timed jobs and global sites then waited
  for its restart). It now refuses the save, keeps every job queued and retries; each job still runs exactly once.
  Store writes in that state also stop waiting 5 s each on the lock. `EVEJS_OWNER_RECLAIM_RATE_LIMIT=0` restores the
  old behaviour.
- **Smaller hitches while Curse sites refill after a long stop (#616).** Each refill of a partly mined site now saves
  once instead of twice (about 45 ms less per refill on a 10,000-pilot world, one refill every 5 s at first).
- **Shorter save freezes on a busy disk (#430).** Faction freight, Curse site and pirate home deposit saves no
  longer hold the game up to 5 s while the save worker writes: they wait at most a quarter second and finish on the
  next pass. A rare missed wake-up that could freeze for the full 5 s is gone, and the `[DATABASE] sync fence`
  warning now names the save it waited behind.
- **Issued Corp ships rearm at home.** Their approved fit takes available ammunition
  through the normal work queue, shows missing stock, and resumes interrupted transfers
  without drawing the same rounds twice.

- **LU Corp pays an SRP claim once the corp has the ISK.** A claim the SRP division could not cover was refused for
  ever, even after the division was funded; it is now tried every 5 minutes and paid once. A refused join bonus is
  paid on a later Accept once the corp has the ISK, and a member waiting at a refinery gets its tax once funded.
- **Corp wallet payments no longer slow down as a corporation ages.** A corp wallet division kept every payment receipt;
  it now keeps the newest 2,048 and the last 2 days (at most 8,192) and drops older ones 256 at a time
  (`walletReceiptTrimEnabled`, on). Accepted risk: replaying a payment older than that pays it again.
- **LU Corp says why it cannot hire an applicant.** A hire is paid from the corp's recruitment wallet division (the
  Master Wallet unless changed), not your own wallet. When that division cannot pay, Accept is greyed out with the
  division and cost named, and any refused Accept is shown in the window and logged once.
- **LU Corp recruitment confirms both sides of the signing bonus.** A pending hire can resume after a wallet delay or server restart without charging the corp or paying the pilot twice.
- **`/corpmember buyback on|off` and `<percent> optional` now say no.** The corp buyback is always on and required; the command used to accept those words and then report a state the corp never had. Use `/corpmember buyback <percent>`.

- **The Monitor mixed duel no longer deletes an order it does not know.** A class or role without a mixed doctrine is now refused by name instead of being dropped silently from the order.

- **Two LU pilots lost together on one task no longer stay stuck in capsuleer recovery (#615).** They sat in
  'settling' for hours (38 h seen); now the task is held once and both finish recovery. A save still waiting after
  60 retries in a row is logged once: `[CapsuleerRecovery] ... blocker=CAPSULEER_SAVE_STILL_PENDING:<key>:<reason>`.
- **Asteroid Belt Remnants anomalies have rocks to mine again (#542).** The site showed only a station and its rats;
  its asteroids sat behind a gate EveJS does not have. It now holds 60 Veldspar, II- and III-Grade rocks at the warp-in,
  and the station objects and Minmatar banners are gone. [Details](docs/living-universe/technical/21-mining.md).
- **LU Monitor killmails name every victim and list only player and LU pilot kills.** Offline players and LU
  pilots are named instead of "Unknown" or "Character N"; rats and other NPC kills no longer fill the tab.
- **Moons have ores again after an update with the update tool (b26).** An install without the moon composition pack
  (`_local/gameStore/moon-compositions.json`) showed no moon ores to moon probes, refineries or the Metenox. An update
  now makes a missing pack with EveJS's own generator, as stock Setup does, and `node tools/lu-update.js moon-pack`
  does it by hand. An existing pack is never replaced. [Details](docs/LU-UPDATE-UPDATE.md#order-of-an-update).
- **Corp fleets recover interrupted combat credit.** Authored site progress, exact issued-ship losses, and pending on-grid
  kill reports can survive a restart. Fleet moves wait while credit is pending, and recall resumes once the credit is booked.

- **Corp fleets recover ammo withdrawals after a restart.** Each load remembers the chosen stock
  stacks before spending them. Overdue work uses the corp's saved Consumables division as soon as
  the server restarts. Fleet credit and recall wait for an in-flight withdrawal to settle.
- **A refused fleet payout stays owed.** The op retries the pilot's original share, and pilots who have
  reached home can resume their careers while the payout waits.

- **Issued ships keep their eight-order limit while warping.** Extra queued orders are refused and accepted orders run in the order you queued them after landing.
- **Corporation Projects stop on a refused save.** Unsaved progress and reward changes no longer return a success or send a completion notice.
  Manufacturing progress also keeps each delivered job's identity across interruptions: overlapping jobs no longer lose credit or credit a different project on retry.
  LU holds the claim and wage for a delivered manufacturing job until it can read the project.
- **A world with thousands of finished industry jobs no longer stalls the boot.** The start-up industry check re-read the
  whole jobs table for every finished job, holding the server for minutes on an old world. It now skips finished jobs and
  yields between rows.
- **A structure with a corp member's ship inside can be destroyed.** An NPC corp member or crew pilot docked in a
  player structure had its ship treated as a corporation's, which failed the asset-safety move and left the structure
  standing. Its items now go into a personal asset-safety wrap, with no notification sent.
- **An LU Corp fleet op keeps fighting a rat whose NPC controller was rebuilt.** The rebuilt rat lost the op's
  foe tag, stopped counting as hostile to the op's fleet, and the fleet stopped shooting it. The tag now
  survives the rebuild, so the fleet keeps shooting and no other op can claim the rat.
- **Ice and gas miners who lose their ship no longer wait for hours to rejoin a far mining trip (b25).** When the
  replacement pilot may not travel the wing's mining road, they go home and join the next job instead of retrying every
  minute. Each warned recovery now ends with one `[CapsuleerRecovery] ... event=done` log line.
- **The update tool frees backups it used to keep for good (b23 tool).** A backup left pinned by a cut-off update is named
  by `status` and unpinned by `recover`, `confirm-update` or the next update; `undo-update` keeps 2 backups, not 3, naming
  each removal; `list` shows each backup's whole size on disk. [Details](docs/LU-UPDATE-BACKUPS.md#pruning).
- **Phantom buy orders come back after a world-only restore.** A world started or restored on a market kept from a later
  run no longer leaves stations without phantom bids for good (`cycle_id_conflict`): the station moves to a fresh cycle
  revision and rolls. Still restore the world and the market together. [Details](docs/PHANTOM-BIDS.md#safety).
- **A faction surplus sell order can no longer be bought and resold into a standing buy order.** Surplus asks now
  list and reprice at least 2% above the best player or faction buy order in the region; one already
  below a buy order is replaced at the next review. If that would put the price above twice the faction's
  reference, nothing is listed and an older order under that bid is withdrawn. Only buy orders worth at least
  1M ISK (and 5% of the sell order) count, so a tiny buy order cannot push prices up. [Details](docs/NPC-STATION-TRADING.md#surplus-sales).
- **A big NPC delivery no longer drops a market price under a faction buy order.** When the economy restocks a
  station, the new price stays at least 2% above the highest empire or pirate faction buy order for that item in the
  region, so the delivery cannot be bought and resold straight into the faction's order. Player buy orders are not
  part of this rule. [Details](docs/LOCAL-MARKET-PRICES.md#the-price).
- **A player's overpriced buy order no longer pulls faction buy orders up with it.** Faction buy orders followed the best
  player buy order with no limit, so one unit bid at 50 times an item's worth made the faction bid about the same for up
  to 25 million ISK, and the player could sell into it. Ordinary faction bids now stay at or below LU's reference price,
  or up to 98% of the cheapest NPC shop line or faction sell order in the region when that is dearer (and always below 98%
  of the best sell price); urgent wartime bids keep their own capped premium.
- **Police meet raids.** Police answer real raider crews in watched and off-grid fights; timely arrivals help off-grid defenders.
  Empire police also answer raids on their own tracked traffic up to 5 jumps into lowsec along faction corridors. Late wings stay available.
  [Details](docs/living-universe/guide/31-combat-pilots-protection-and-police.md).
- **Economy events with no job no longer hold the game for up to 5 s while saves are busy (#438).** They are kept
  and handed to X-Eve at the next economy pulse, and the work around them (demand, deposit and stock records) now
  always finishes; before, a timed-out wait skipped that work and X-Eve missed the event until the next start.
- **A restart no longer mints a second copy of an economy event (#452, refs #438).** A job event that was
  saved but not yet acknowledged when the server stopped is picked up again under the same ID instead of a new one, so
  the X-Eve sinks see one effect, not two. While the save queue is busy, job-linked events wait on the shared 250 ms
  bucket and retry next tick instead of holding the tick for up to 5 s. Events with no job are not covered by the key (a restart can still duplicate them), and they and any event past the
  4,096 pending-event cap still use the 5 s wait, as do the ledger, rekey, bridge recovery and genesis saves, the
  scheduler's quarantine saves and the X-Eve `durable: true` saves (no live caller uses it); they are listed on #438.
- **Economy work retries busy saves without repeating stock or fees.** Pending checkpoints keep
  the same order and receipt, and X-Eve retries its busy handoff quietly.
  [Save behaviour](docs/living-universe/technical/60-performance-and-saves.md#resumable-economy-checkpoints).
- **Finished mining orders stay visible.** A new order for the same corporation and
  ore keeps earlier completed rows and their delivered quantities for the full day.
- **Mission rats drop loot.** Wrecks of mission and storyline mission rats were always empty; they now roll the same
  low-tier loot as belt rats of their hull size (frigate/destroyer, cruiser/battlecruiser, battleship). The 110 special
  mission ships drop loot too, by faction and size: Mordu's Legion T1 and meta items; Khanid and Thukker the same plus
  a rare Khanid Navy or Thukker module; haulers, freighters and Orcas minerals, ordinary ore, ice products and
  light filler; drones and fighters a little salvage. CONCORD and DED ships, empire navy ships (fighters included), the Gallente Federation Civilians and the capsule still drop nothing.
- **A kill mission's objective item drops in the wreck.** Missions that name an item to bring back now leave it in the
  wreck of the site's last kill, as in EVE, instead of putting it in your cargo hold. If the wreck disappears before you
  loot it, the item is put in your cargo hold once. A looted item that you lose is gone, as in EVE.
- **Rats and site guards wait at least 15 minutes after the first visit.** An unvisited belt, ore anomaly or nullsec
  skyhook stays quiet for 15-20 minutes after the first pilot arrives; the Sleeper, rogue drone and Serpentis guards of
  public ore and gas sites no longer fire on warp-in and appear on the same delay. Living Universe ships start a belt's
  wait only while a player is in the system. A replacement belt group now waits 20 minutes from the clear, not from the
  spawn. Settings: `asteroidBeltNpcRatFirstVisitDelayMinMs` / `...MaxMs` (never below 15 minutes).

- **Factions mine rare ore more often (b23).** Pirate mining wings no longer spend every trip on Tritanium, Pyerite and
  Mexallon, and a faction whose cheapest ore for a mineral keeps failing tries the next one.
  [Details](docs/MINERAL-RESERVES.md#mining-orders-and-ice-supply).
- **A server stop no longer looks clean when a save failed (b23).** A save blocked by a locked database is retried for up
  to 8 s during the stop; a table still unsaved is named in an ERROR, the stop exits non-zero, and the next start says so
  even if the stop was killed part-way. A healthy stop is unchanged. [Details](docs/SQLITE-WRITE-DIAGNOSTICS.md#a-stop-that-could-not-save-a-table).
- **Bills, expiry, timed jobs and global sites no longer stop for good when the disk is slow (b23).** A save that fails with
  "database is locked" is retried instead of ending the scheduler helper, and the server keeps restarting a helper that will
  not start, every 30 seconds, with a log line. [Why](docs/changelog/durable-scheduler-retry.md).
- **Pirates switch cleanly from a camp fight to a hunt.** A late hunt order clears the wing’s previous fight roles and
  tackler slots immediately; hunting hulls stay out of the camp fight group until their hunt order ends.

- **Mining missions accept the ore in your ore hold (#401).** Docked at the agent's station, a mining mission now counts
  the ore, ice or gas in the ship's mining, ice or gas hold as well as the cargo hold, and takes exactly the amount asked for
  from them. Courier and other missions still count only the cargo hold.
- **The Monitor no longer lists hundreds of police and escort wings as pending flights on a new world (#405).** Those
  wings were always flying: each one carries an added repair ship, and the population check counted it as a different
  flight. The check also lost the world's lore fleet setting after its first run, so later replacement pilots would
  have followed the older population plan. Now a saved world gets that setting back and clears the pending list at its
  next start (one `restored loreFleetRevision` line in the log), keeps every pilot, and later starts skip the full
  population check (about 1.5 s faster at 5,000 pilots). Changing `livingUniversePopulationSize` no longer turns those
  wings back into pending flights, and a resize up does not count its new pilots as repair ships.
- **Mining mission saves yield under disk load.** Pending holds and returns keep their
  saved receipts and retry before releasing a miner or reporting success.
  [Details](docs/living-universe/technical/60-performance-and-saves.md#bounded-mining-mission-fences).

- **A crash right after an AI pilot loses a ship no longer undoes a loss already reported as saved (#410).** The save check now waits for the save to finish, so after a restart the loss is either fully kept or cleanly undone. The `[PersistenceSummary]` line now shows `handoffSyncFallbacks` and `handoffSyncFallbackMaxMs` (how often a save had to wait, and the longest wait).
- **Ordinary rats no longer drop faction or deadspace loot in high-sec.** Commander belt spawns (Dread Guristas, Domination,
  Dark Blood, True Sansha, Shadow Serpentis) now appear only in low-sec and null-sec belts, and 0.9-1.0 systems have no belt
  rats. The old generic combat signatures (placeholder rats on faction loot) are off; Refuge and Sanctum commanders are about 3%.

- **Escorts keep guarding while a raider is just out of lock range.** A hired escort used to give up and fly back to its miner when the raider on grid was too far to lock (about 60 km), leaving the raider free. The escort now keeps its target and closes in; it only returns when the raider is dead, gone from the grid, warping, or the escort has to flee. An escort that cannot lock a raider on its grid now waits up to 90 seconds before going back to its miner, instead of returning at once.
- **Raids start beside their target (#356).** Living Universe encounters (for example pirate raids on miners and haulers) now start beside the target: the attackers appear about 30 km from the ship they attack, not somewhere around the belt or station, so fights start at once instead of minutes later or not at all. No save-format change.
- **A pirate faction's police now keep a patrol near its sister corporation's home.** When a Sansha miner or hauler was attacked at its production home (9RQ-L8), no police wing was within reach, because every Sansha police wing flew far-off patrols. The patrol plan now adds one home-guard route to any such home that no police route reaches, and one gang flies it. Only that gang changes; other factions are unchanged. This applies to new or rebuilt worlds; an existing world keeps its Sansha patrols until its population is rebuilt.
- **Empire haulers no longer freeze when their saved route is refused.** A hauler (or other empire flight) whose saved
  route the territory check refuses used to hold in place for ever; it now logs the reason once and, if the refusal has
  not cleared after 3 checks, goes home to its base station onto a legal route of that base (#390). Since bundle 29 a
  faction cargo hauler on its own planned freight route may cross another empire's space when its home high-sec does
  not join the two bases (police, combat wings, miners and patrols still keep to their own space), and a pick-up hauler
  sent home frees its purchase at once.

- **A docked guard now answers a help call at once.** A police wing sitting idle in a station counted as busy when its own next scheduled move was more than 10 minutes away, so it was skipped even right next to the attack.
- **An empire miner's escort no longer comes and goes every minute.** A preventive escort kept for a mining wing was released and re-called with the same wing whenever one of its checks blinked; it now stays through a 5-minute recovery window. A real attack report, a lost wing, or a long dock still ends it at once; a short unload dock (the miner undocks within 5 minutes) keeps it. An escort weaker than full cover that the call accepted is no longer dropped one check later and called back every minute; after a lost wing or a similar hard failure, that same wing is not sent to that miner again for 10 minutes (another may come). At the end of its shift (15 minutes plus a fixed 0-5 minute offset per escort, so escorts called together do not all change at once) an empire escort waits for its relief to arrive before it leaves for supplies, so the miner is never left alone; with no relief free it stays up to 15 minutes longer. A miner that has docked or stopped working is released at the shift end as before (#381, #404). The server log says why an escort was released and when a relief was sent and took over.
- **Faction buy orders at stations no region review covers are now checked too.** An old bid left at a base that stopped being a production base, or in a region without catalog stock, was never reconciled again, so its escrow could stay locked after a market reset. Each review now checks up to 8 such bids, taking turns, and releases the ones the market no longer has (#362).
- **Selling into a faction buy order that is no longer active now tells you.** The sale is refused (nothing is moved or paid), you get a message, and the server logs the refusal instead of failing silently.
- **Clean server stop for the living economy.** Stopping the server now lets a running economy pulse finish and saves one last economy checkpoint before the world is written out, instead of logging a failed write a millisecond after.
- **Hired crews no longer leave every two hours.** A crew stays until its contract or you send it home. A crew
  removed for any reason leaves the ore aboard its ships, haulers included, in jetcans your corporation can loot
  where the ships were; a ship in warp at that moment still loses its hold.
- **A hired mining crew's ore reaches you.** Each hauler run lands in your corporation's Deliveries hangar at the
  station you hired from, office or not. In an NPC corporation, the ore goes to your own hangar there.
- **LU Monitor counts the ore your hired crews mine.** My crews used to show 0 m³ mined for every crew.
  It now adds up what the crew's miners take from rocks, saved about once a minute and kept across
  restarts, and the hauled figure counts what the crew delivers.
- **Hired haulers pick up your jetcans.** A hired crew's hauler, or a single hired hauler, warped to
  your cans and sat beside them: its tractor beam refused cans you own. It now takes them on your loot
  rights, and a refused tractor is logged.

- **All of a hired crew's haulers collect cans.** Only the first hauler worked, and while it was away
  delivering nobody collected, so cans piled up. Each hauler now takes its own nearest can (never one a
  crewmate is pulling) and delivers on its own, and the others keep collecting meanwhile.
- **A hired mining crew no longer shows up twice.** A crew that stood down could stay in space with
  nothing tracking it, and its next order spawned the same pilots as a second fleet. Standing down
  now removes its ships.
- **Faction market safeguards.** Optional buying checks starter-shop player reserves,
  respects destination prices and limits source concentration, with read-only Market counters.
  Three Antimatter references follow build cost; defaults stay unchanged. [Limits](docs/NPC-STATION-TRADING.md#buying-safeguards-and-market-counters).

- **Faction market references follow build costs.** Placeholder and outlier prices are corrected, including T2 ammo per round.
  Factory bills and starter-shop prices stay as reviewed; needed replacement modules can travel alone above a hauler's value cap.

- **Pirate factions rebuild their own hulls like T1 ships.** Their recipes provide permanent
  access; each hull consumes its own faction's NET Resonators and minerals, without datacores
  or a research success roll. [Production rules](docs/FACTION-ADVANCED-PRODUCTION.md#advanced-production).

- **AI barges and exhumers mine every ore, not only Veldspar, Scordite, Pyroxeres and Plagioclase.** A Hulk, Covetor,
  Skiff or Mackinaw at a Kernite, Bistot or other belt used to sit there with no laser and bring nothing home, because it
  only carried a Simple crystal. It now loads the crystal of the same grade that mines the rock it works (or runs with
  none, as a player would, when there is no such crystal), both when you watch it and when no one does. A hull you
  order onto a rock from LU Command swaps to that rock's crystal too, instead of dropping the order.
- **A Living Universe wing that fights you stays and fights together.** Ships that chose to fight no longer warp off one by
  one: they lock you and stay on grid, and a ship that had already warped comes back. A wing that decides to leave goes
  together through its escape, stops targeting you, and the server log now says who ordered every warp (`[LivingWarp]`).
  A pirate gang that decides to leave now calls its faction for help first, like police and combat wings do.
  A wing that chose to fight and is being worn down re-thinks: once it is clearly losing it calls for help and leaves together.
- Mining trips already under way when the server restarts rebuild their native belt and keep mining their ordered ore.
- Mining wings without a reachable crew-recovery station cancel and fly home, keep their escape response, and can take new work after unloading.
- New characters on a world where AI pilots have already fought get a normal ID, a ship, and can log in.
- **A shot hauler or miner really gets away, and a wing that decides to leave really leaves.** Once you shot one, it chose
  where to flee and then sat still (or crept away) instead: its ship stopped every second. It now aligns and warps, burns out of
  a disruptor at full speed, jumps or docks as decided; a police, escort or pirate wing that chose to leave does the same.
  This now covers the market-operator and manufacturer ships that fly in many hauler groups, and ice miners, too: they get
  the lock warning, do not fire back, and escape like the hauler or miner beside them.
  One pointed by a warp disruptor after it had already started its warp no longer just sits there: it burns out of range
  first, then warps.

- **Police called for help reach you across the system.** Once your attack armed them, a wing with nothing in range cancelled its
  own warp again and again and stayed at the entry gate. Patrol warps had the same fault.

- **Pirate hunts, pirate mining and protection run at their intended pace.** They ran in only about one pass in five
  (gaps of one to four minutes between runs) because they were scheduled apart from the population update they depend
  on. They now run in step with it: hunts about every 2 s, protection about every 10 s, pirate mining about every 15 s.
- **Living Universe ships no longer blink out when they jump or dock.** Players on grid see the
  normal gate jump-out effect, or the ship turning in to the station, before it is gone.
- **NPC freight no longer freezes the server on a busy disk.** Sending out and settling faction
  freight used to wait for each save on the game thread (up to 12 s at a time); haulers now load
  and deliveries settle as their saves finish while the game keeps running.
- **People search finds Living Universe pilots.** Search by full or partial name lists them like
  players, and their info opens from the results.

- **Shot haulers and miners run for it.** At a gate they jump, at a station they dock; otherwise they
  warp to a station and dock, or to a celestial, and do not shoot back. Help is sized to your ship class.
  [How they flee](docs/changelog/traffic-protection.md#haulers-and-miners-under-fire-owner-rules-28-oct-2026).
- **Fresh worlds remove the old unlimited Jita market copy on every platform.** The server clears
  it safely before creating local minerals and the starter vendor, with a saved cleanup receipt.
  [Startup rules](docs/LOCAL-MARKET-PRICES.md#the-starter-shop).
- **Pirate miners and haulers call for help when shot.** Player attacks now reach nearby
  same-faction police patrols, including attacks on Production ships.
  [Patrol response](docs/changelog/traffic-protection.md#pirate-police-patrol).

- **Fighters fly in to attack.** Ordering a fighter ability on a target out of range no longer fails with "outside fighter ability range": the squadron flies toward the target and the ability starts, using its charge and cooldown, once it is in range. Point-targeted abilities still need the point in range.
- **Fighters load into a launch tube, or say why not.** A bay stack smaller than a full squadron
  loads as a smaller squadron and a leftover item in the tube is cleared. A refused load (class
  slots used, tube already loaded) keeps the fighters in the bay and shows tube and bay as they are.
- **A busy disk no longer freezes the server during mining or ship-loss saves.** AI miners' ore and
  rock changes and NPC loss checkpoints now wait for the disk journal instead of blocking the tick,
  so they land up to about a second later; nothing is lost in a crash. `[TickGap]` reports long stalls.

- **Manufacturer data names the actual factory wait.** Industry feeds report work, missing inputs,
  slots, datacores and research travel, with the time each state began when known.
  [Recorded reasons](docs/LIVING-ECONOMY-PERSISTENCE.md#manufacturer-idle-evidence).
- **Mining wings switch off their mining work before returning.** Leftover boosts and
  asteroid locks no longer strand a finished trip in space; real fights still hold the wing.
  [Return cleanup](docs/changelog/mining.md#mining-returns-2026-10-14).
- **A brief disk stall no longer ends the session or abandons pending saves.**
  Wallet helpers restart after unexpected exits; pilot recovery retries failed saves.
  [Persistence recovery](docs/LIVING-ECONOMY-PERSISTENCE.md#slow-storage-and-owner-recovery).
- **Refineries finish owed minerals after an update.** Run identities survive catalog
  rebuilds; interrupted conversions settle once at their original dock without consuming more ore.
  [Recovery](docs/LIVING-ECONOMY-PERSISTENCE.md#refinery-identities-and-recovery).
- **Unbuildable orders release their material claims.** A missing ingredient or usable
  blueprint lets other factory work proceed; the order keeps its age and reserves again later.
  [Reservation rule](docs/EXOTIC-MATERIALS.md#waiting-factory-orders).
- **A fight you warp to is there.** Random interdictions use pirate raiders within ten jumps, who
  fly there gate by gate and start the fight on arrival; one that can't happen is called off.
  [Why](docs/LU-MONITOR-FEEDBACK-SPEC.md#1-fights-that-can-happen).
- **Monitor shows pilots actually waiting for replacements.** Shortfalls separates
  destroyed ships, survivor rearm and first issues; losses name the hull and corporation.
  Offline needs say unavailable; a recovering pilot counts down to boarding. [Monitor](docs/LU-MONITOR.md#the-gather-to-build-chain-is-the-economy-workspace).

- **Living Universe ships keep their hull and fit when observers leave.** Quiet ships promoted
  to combat return to virtual travel without false losses or replacement requests.
  [Why](docs/NPC-ENGINE.md#lifecycle-ownership-survives-combat-promotion).

- **Pirates fight the ship in front of them instead of standing there.** A gang with no hunt on
  refused every target, so it flew with cold guns, no EWAR and no drones until someone shot it, then
  stopped again a minute later. [Why](docs/NPC-ENGINE.md#a-hunt-order-is-about-hunting-and-staging-is-most-pirates-most-of-the-time).

- **NPCs hold the range their guns actually reach.** Orbit distance was authored per profile and had
  never seen the fit, so a rail battleship fought at 4 km beside a blaster frigate; 1,056 of 1,406
  spawnable hulls were at the wrong distance. A hull now holds inside the shortest reach it carries,
  so its webs, points and neuts all land too.
  [Why](docs/NPC-ENGINE.md#the-orbit-distance-comes-off-the-fit-not-off-the-profile).

- **NPC drones stay out for the fight.** A wing was recalled between targets and again whenever the
  hull's threat memory lapsed, and the first drone lost wedged the launcher for the rest of the
  flight's life. [Why](docs/NPC-ENGINE.md#the-seven-module-lanes-and-what-gates-each).

- **A ship you have tackled is not deleted at the ten-minute mark.** The combat hold released on a
  timer even with a scrambler still on the hull, which is the despawn-mid-fight it exists to stop.
  It now only expires for a flight nobody is holding.

- **Six NPC fits no longer spawn with an empty launcher.** Four Angel and two Minmatar police hulls
  adopted a real player fit mounting two weapon families, and the declared ammo only loaded one of
  them. [Why](docs/SHIP-DOCTRINES.md#adopting-a-real-fit-and-what-the-ammo-does-about-it).

- **Closing the window the server prints to no longer kills the server.** A log line written to a
  console nobody was reading any more took the whole process down mid-tick, losing whatever the
  world had not yet written to disk. The line is dropped now; `server/logs/server.log` keeps it
  either way.

- **Defence fleets and escorts answer the ship that is actually killing them.** They used to
  dispatch at whichever attacker landed the last shot, so a hull under fire from three ships sent
  its help at the wrong one.
  [Why](docs/NPC-ENGINE.md#retaliation-remembers-damage-from-multiple-attackers).

- **Systems between 0.45 and 0.49 are highsec everywhere, not just on the map.** 119 systems the
  client calls 0.5 were highsec for patrols and lowsec for casualty odds at the same time, and an
  escort assignment that should have ended on arrival there did not.
  [Why](docs/NPC-ENGINE.md#the-security-band-and-what-an-unknown-system-means).

- **A delayed warp arrival can retry without disconnecting you.** If an unsent arrival update
  expires during a server stall, the server rebuilds it at a fresh timestamp.
  [Why](docs/changelog/warp-landing-retry.md).

- **The server stops getting slower the longer its economy has been running.** Nothing ever deleted
  the economy's event log, which had reached half a gigabyte — reloaded on every start and stumbled
  over for seconds at a time during play. It now keeps three days of it.
  [Why](docs/changelog/xeve-receipt-retention.md).
- **Drone hulls in living traffic fight with their drones out.** A Gila, an Ishtar or a
  Rattlesnake flying past used to die with a full bay, because only staged NPC-vs-NPC conflicts
  and hired escort wings ever launched. Ordinary traffic launches when it is drawn into a fight
  and pulls the wing back in when the fight ends. The drones count against the same per-system
  ship cap their hull does, so a busy system does not quietly cost several times what it looks
  like.
- **Catching one miner scatters the wing instead of emptying the belt.** The hull you have
  scrambled cannot warp out, so it stops trying to and turns its guns and ewar on you while the
  rest of its fleet leaves. Before this it was handed the same warp order as everybody else,
  failed it, and then sat there doing nothing.
- **A hired mining crew defends itself with the drones its doctrine promised.** A crew that was
  shot at computed whether the fight was winnable, decided to take it, and then ran away
  regardless — the seven functions its drone launch called had never been written. It now
  launches, holds the target, brings the survivors home when the threat is gone, and keeps count:
  a drone that dies is gone from the bay until the contract is re-crewed, and a crew that goes
  off-grid and comes back brings the rest of its bay with it.
- **Traffic you attack shoots back.** A hauler, a courier, a roamer — any living-universe ship,
  not just the escorts and patrols whose job it was — now answers fire with its guns, its ewar
  and its mid and low slot modules, and its wingmates come with it. Three separate gates were
  keeping them passive, and a ship whose pilot flew for no faction could not defend itself at
  all.
- **Fighting or tackled NPCs stay on grid when another ship dies.** Casualties and encounter
  completion wait for surviving opponents to disengage before regrouping their fleets.
  [Why](docs/changelog/npc-combat-survivors.md).
- **Killing a living-universe pilot gives you the killmail.** The record was being written and
  filed under nobody, so it reached neither your notification feed nor Character Sheet >
  Interactions > Combat Log. Their losses now enter your kill log the way any other pilot's do.
- **Ambient traffic docks, undocks and warps on time instead of hanging around.** NPCs in your
  system used to land at a station and sit for minutes before docking, or burn straight off an
  undock long past the point they should have warped.
  [Why](docs/changelog/living-universe-flight-scheduler.md).
- **Asking a quiet server for its living-universe status answers instead of erroring.** `/population
  status` threw whenever there was no population to report — on a fresh world before the first
  spawn, and on any server running with the living universe switched off. It now reports an empty
  world.
- **A web page in another tab can no longer slow your whole cluster down.** The redshift monitor on
  port 26400 accepted time-dilation orders from any origin; it now takes them only from its own, and
  command-line callers are unaffected.
- **Selecting an NPC in space no longer kills the Selected Item panel.** The client threw on every
  ball added to the grid, because the bounty call could not read the ids out of the Python set the
  client sends.
- **NPC turrets fire visibly again.** This affected every NPC that shoots.
  [Why](docs/changelog/npc-module-fx-graphicinfo.md).
- **NPC tanks stay on instead of blinking**, hardeners switch on, and a hull with no guns still runs
  its tank and its remote reps. The in-combat teardown sweep was undoing the activation twelve lines
  later.
- **Mining support pilots have a job title.** Every one of them in the world was an "Independent
  Capsuleer".
- **Minmatar and Amarr ambient shuttles are actually shuttles.** Both empires flew rookie frigates
  under the name.
- **Four Serpentis raider doctrines that could never spawn now do.** All four failed a drone bay
  check and silently never appeared in any region.
- **Cruiser traffic doctrines carry launchers that match the hull.** Launcher, charge and skill now
  agree on the heavy variant.
- **A hired mining crew's Porpoise actually boosts.** The engine had refused the activation for the
  life of the module and nothing read the refusal. The panel says which crews are boosting.
- **A hired escort wing leaves when its employer leaves, not the instant they align.**
- **Industrial mining crews can deploy.** Their authored zero bounty was being read as a rat's.
- **An unobserved miner mines properly.** Off-grid it mined at level zero with no skills, its drones
  contributed nothing at all, and it mined by estimate past its own cargo capacity. A Retriever now
  yields 74% more off-grid. [Why](docs/changelog/mining.md).
- **Ore stops appearing and vanishing.** A miner keeps its own hold across materialising rather than
  sharing it out evenly, a fleet only delivers if a hauler actually turned up, ore destroyed with a
  ship is recorded as lost instead of counted as still out there, and ore in flight survives a
  restart. [Why](docs/changelog/mining.md).
- **A miner whose mineral credit is refused goes back to work** instead of parking at a station for
  the life of the server.
- **A mining mission can send a miner to a belt in a system it is not in.** It used to pick only
  among systems that already had a miner in them, and wait when none did.
- **Operators:** a stale flight object refused by the cleanup guard that still lists live hulls is now logged (`cleanup refused: stale flight object`), never silent (#365). No player-visible change.

### If you are upgrading from v0.3.2

- **Existing LU Corps have no Trade goods division until the CEO picks one.** Nothing in any hangar division is offered
  for sale or stops counting as stock, and sale jobs deliver where they did. A corp new after the update gets division 5.
  Pick one in Settings > Divisions. [Details](docs/changelog/lu-corp-selling-v2.md#existing-worlds).
- **Existing LU Corps sell differently at once.** Below the wallet floor they now sell moon materials above the kept-back
  share, reprocess any ore whose minerals pay over 5% more, and hold at the 30-day low; sale runs fly at most 10 jumps
  under the default Steady stance (30 before). [Details](docs/changelog/lu-corp-selling-v2.md#existing-worlds).
- **Features switched on in this version stay off on a server that already has its settings file.** The server
  writes every setting into `config/xeve.json` at its first start, so an existing file keeps what it has (usually `false`) for
  `livingEconomyPirateProcurementEnabled`, `livingEconomyFactionSurplusSalesEnabled`,
  `livingEconomyMarketEscortedRoutesEnabled`, `livingEconomyFactionSurplusCategories` (now all five kinds),
  `miningMissionsEnabled`, `luMonitorMarketHistoryEnabled`,
  `luMissionsCombatEnabled`, `luMissionsMiningEnabled` and `luMissionsStationCourierEnabled`. Set them to `true` there to
  get them.

- **Set belt settings before the first start.** The first start on this version generates every asteroid belt once
  more and then keeps each belt's ore for good (#608). Turn on `livingEconomyEmpireDeepOresEnabled` (or any other ore
  setting you want) in `config/xeve.json` before that start; belts loaded at a start with it off keep the old mix.

- **LU Corp members follow the corp's own ladders after the update.** Until the CEO saves `[Auto Corp]` fittings and
  skill plans (empty example plans are created), members have no step to train or fly toward, and stored haulers
  become industrialists. Members stop buying hulls; a purchase that was pending is refunded once.
- **Existing LU Corps keep their old ladders.** On the first start, each corp with members gets its old ladders saved
  once as `[Auto Corp]` fittings and skill plans, for the CEO to keep or edit, so its members have steps at once; stored
  haulers become industrialists on the Hauler steps.
- **Corp hold ops get a time limit, running ones too.** A hold op is recalled after 60 minutes of running time by
  default (`playerCorpHoldLimitMinutes`, 0 = no limit, else 10-480; per op `/corpmember op limit <op> <minutes>`). A
  change to the setting takes effect at the next server start.
- **Your world's mining save (the asteroids of every system) is converted once as well, on the first start;
  the log says how many system records it found.** An older server
  refuses to start the Living Universe and the economy on a converted world (their save is stamped for this version), but
  its own mining code would still read the converted mining save and misread the belts. Never start an older server on
  this world; to go back, restore the backup taken before the first start.
- **Your world's save is converted once, on the first start, and an older server cannot read it
  afterwards.** The log names each converted record group. Back up before the first start; to go back
  to an older version, restore that backup (an older server refuses the converted save).
- **Do not start bundle 28 on a world saved by bundle 29: it would quietly reset the faction economy and the AI pilot
  population.** Bundle 29 stores both saves differently; bundle 28 does not refuse them but loads old or default data,
  and its next save overwrites the bundle 29 rows. To go back, use the update tool's undo (`node tools/lu-update.js undo-update`), which
  restores the pre-update backup (`_backup/lu-data/<date>-pre-update`).
- **The first start on EVE.js 0.12.8 takes about a minute longer.** The nine content packs in
  `content-packs/` install themselves, and the static tables the release changed are refreshed in
  place; neither touches characters, corporations, wallets or the market. Delete a pack file to run
  without that pack; the next start logs each leftover site it removes (`[Startup] Orphaned universe site purged`).
- **Rebuild the game database.** EVE.js 0.12.7 adds a static table this server did not have, and a
  database generated for 0.12.6 does not carry it. Your characters, corporations, wallets and
  market are untouched by the rebuild; only the generated static data changes.
- **Your pilots reshuffle once.** Employer, home station and route become facts about the pilot
  rather than about when you last started the server. Names and portraits are kept.
- **A population size that is not a whole thousand no longer starts.** `livingUniversePopulationSize`
  set to 400 (the old default) or any value between the steps is refused at start-up with the
  accepted values named; change it to 1000, 2000, 3000, 4000, 5000, 10000, 15000 or 20000. The
  shipped profile's 5,000 is unaffected.
- **Existing NPC worlds keep their employers.** A save from an older population revision refuses
  startup until an operator-authorized migration or rebuild; it is no longer reset automatically. A save
  at the current revision with an older roster is re-planned at startup, retiring its flights safely.
  [Why](docs/EMPIRE-EMPLOYERS.md#existing-worlds).
- **NPC mineral inflow from mining is about 12% lower**, because refinery yield is now a calculation
  rather than a flat config percentage.
- **Content generated from here on differs from before.** The seeded random number generators were
  consolidated, so worlds generated after this point will not match ones generated before it.

### Known issues

- On an existing LU world that is updated, LU Command stays visible (its setting was already on). Fresh installs hide LU Command. The Operations tab is hidden on both until the server owner turns `luCorpOpsEnabled` on.
- **The first Industry window open can freeze the client for a while (#528).** The server answers fast; for one test
  login, `industryDiagnosticOmitNpcStationFilters` leaves the NPC station build filters out of the facility list to
  show whether they cause it. Keep it off for play. [Details](docs/living-universe/technical/80-other-features.md).
- Every NPC shows the same placeholder portrait.
  [What real variety would cost](docs/BOT-PORTRAITS.md).
- Hiring a crew costs nothing. The price table is a quote and no wallet is debited anywhere.
- The alliance war has never killed anything outside the one system its staged duel runs in, and it
  cannot be packaged yet, so it reaches no install.
- Nothing in the world flies any of the 416 imported fits.
- A mining crew's drone defence has never put a drone in space. Seven `droneRuntime` functions
  the mining and hireling code calls have never been written, so the defence decision is made
  and then thrown away in favour of fleeing
  (`2026-09-03-seven-dronruntime-functions-are-called-and-none-of-them-exist`).
- A crew's drone defence has never been flown on a live server. The lane it needed exists and is
  tested, but no fight has been had with it
  (`2026-09-03-a-managed-crews-drone-defence-has-never-been-flown`).
- Ambient traffic never launches drones, so a Gila or a Rattlesnake fights with a full bay. Only
  staged NPC-vs-NPC conflicts and hired escort wings put drones in space
  (`2026-09-03-npc-hulls-cannot-launch-drones`).
- An attacked miner runs, and that is all it does. The whole wing warps off together — there is
  no drone defence, no aligning, and nothing that keeps a tackled miner fighting
  (`2026-09-03-an-attacked-miner-runs-and-that-is-the-whole-of-its-defence`).
- A miner that stays and fights fights with guns only, and it does not align out while it does.
  NPCs have no align-out movement mode at all, and the mining fleet's own drone defence is the
  one above.
- Missing replacement recipes can keep depleted NPC forces grounded; shortages are no longer filled by emergency hull grants.
- Every sniper fleet in a mixed duel ends the flight at the wrong range for its fit.
- `xeve-patch` installs onto a clean EveJS 0.12.3.1 baseline and refuses anything else. Against a
  0.12.6 tree use `status` and `modules` only.
- Corp mining shows at most 50 of your corporation's everyday miners on grid at once across the server, and a corp op brings its ships onto grid in batches of 25. Ships that haul, travel or rally are not limited. The limits stay until a fair 500-member speed test passes after 1.0.
- Corp mining ops can lose the ore in their ships' holds when their ore field expires. This is fixed in 1.0.1.
- If you set a job wage and the corp's Wages wallet is empty when a job finishes, that job's wage is skipped, not paid later. The Work page says 'corp wallet cannot pay the job wage'. Keep the Wages wallet topped up, or leave the wage at 0.
- Corp members mining on their own sell their ore to the corp only if the corp's buyback wallet has ISK and the corp has an office. If not, that ore is left behind and the member earns nothing for that stint. Keep the buyback wallet funded.
- If you dismiss a member while one of their corp industry jobs is still running, the corp will not deliver that job. Deliver it yourself in the Industry window, or wait until the member's jobs are finished before dismissing them.
- Corp auto-refuel only tops up a structure while its service modules are online. If a structure runs completely dry, put fuel in its fuel bay by hand and online its modules once; auto-refuel then takes over again.
- Operations are off in this build. If you switch Operations on, start a mining op and then switch Operations off again, the op keeps running and its Recall button disappears. Recall the op before switching off, or type `/corpmember op recall <op id>` as CEO.
- **15,000 AI pilots are supported in 1.0; 20,000 is experimental.** At 15,000 pilots the server stayed smooth in the 19 Dec runs (95% of ticks took 33 ms or less without corp fleets, 40 ms or less with 500 corp members; the limit is 100 ms) and used about 5.3-5.7 GB of memory. 20,000 starts and fits in memory, but the slowest 1% of ticks went just over the limit (110 ms) and one 1.8 s freeze happened, so it is offered as an experimental size, not a promise.
- **With about 500 corp members flying in one system, expect a short hitch about every 30 seconds.** One server tick takes 0.2-0.35 s instead of about 0.1 s, which feels like a brief rubber-band or a delayed module cycle, not a freeze. Without a corp fleet the same hitch comes about once a minute. A 500-member fleet also undocks as a stream (about 280 ships in 10 s, all 500 in 25 s), not all at once. Normal corp sizes spread over several systems were not measured and are expected to be lighter.
- **The first login right after a fresh world's very first start can freeze the server once for about 4.4 s** while the new character is saved. It was seen once per fresh start.
- **Regrouping and re-batching a corp op fleet in LU Command is not reliable yet.** A re-batched squad can vanish from the op. The fleet rework that fixes this comes after 1.0.
- **The LU Monitor's off-grid kill history does not include losses older than the fight records the world kept.** On a world that has run since before 22 Nov, off-grid losses from before that are not in the killboard.
- **The update tool does not reject a mistyped option: it is ignored without a warning** (for example `--dryrun` instead of `--dry-run` runs a real update). Type options exactly as shown and always run `--dry-run` first; backups and `undo-update` still protect your world.

---

## Released

Per-release notes, from v0.3.2 back to v0.1.0, are in
[packaging/CHANGELOG.md](packaging/CHANGELOG.md). History before 2026-08-21 exists only at release
granularity: the mod was distributed as an unpacked zip with no version control, so there is no
commit-level record to recover.
