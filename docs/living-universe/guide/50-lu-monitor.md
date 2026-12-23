# LU Monitor and the in-game panels

LU gives you a browser panel, **LU Monitor**, for watching and running the server, and two in-game windows, **LU Command** and **LU Corp**.

For files and code, see the [technical page](../technical/50-lu-monitor.md).

## Player view and Debug

**Layout (December 2026).** The player view opens on a landing page (Market, Atlas and Killmail doors, a small
**Debug mode** button and the server status bottom right). Inside, the LUmon menu at the top left holds Atlas, Market,
Killmails and a gear for Sandbox options; there is no header tab bar and no status line any more. Debug mode is only on
the landing page. The Market is the game's Regional Market window: Browse and Quickbar on the left (a star saves an
item in this browser; the Quickbar groups them like Browse), Details and Groups on the right, **ISK / jump** is the unit
price divided by the jumps from the **Origin System** box (your current system, Jita when nobody is logged in; a wrong
name goes red), and the region menu starts with **New Eden (All Systems)**. It opens on your character's region, and
searching a system switches to New Eden. Station View, Inventory Pricer (work in progress) and Fit Finder (work in
progress) open as windows of their own with a Back to Market button. Items with no orders show NO MARKET DATA. The
market pulse, the All regions table, the book filter box and depth bars are gone from this view. The group icons need
`node tools/lu-monitor/build_icons.js tools/lu-monitor/icons.json` run once (icons.json is not in git).
LU Monitor opens as the **player view** every time it starts. Since bundle 29 its tabs run along the top, the page is dark, and a line under the tabs says what the open tab shows and how often it updates, with **Refresh now** (the Atlas tab has neither). It has four tabs and shows nothing about what factions or AI pilots are doing:

| Tab | What you see | What you can change |
| --- | --- | --- |
| **Market** | Since bundle 29 it works like the game's market window. Pick a region. The left side lists every item with at least one buy or sell order there, in the game's market groups: a group with nothing on the market is left out, and each group shows how many items it holds. Each item shows units for sale, units wanted and its lowest sell. The search box finds items on the market by name (type 2 letters or more); tick **Also search items nobody trades** to add up to 25 more of the game's items as "No orders". Pick an item to see, on the right, its lowest sell, highest buy, spread, units for sale and wanted, then its **Sellers** (cheapest first) and **Buyers** (dearest first) with price, quantity and station, and for buyers minimum volume and range. Each side sorts by any column and filters by station or system; a bar behind each row shows how much of the side is at that price or better. Type your system in **Jumps from** (the page remembers the last system you typed; the first time it fills in where you are) to add **Jumps** and **ISK / jump**, with the best marked. **All regions** lists every region's lowest sell and highest buy for the item. **Price history** shows under the book only while `luMonitorMarketHistoryEnabled` is on (on by default since bundle 30). **Market pulse**, a line above the list, opens to the region's widest spreads and most stock for sale; close it and **Show Market pulse** brings it back. The market tree works with the keyboard: Tab to a group, an item or **Show more**, and Enter or Space opens it. **A station's market** (every sell and buy order there and the NPC shop's stock) opens when you click a station name in a book, or with **Station market**. The old **Order list** with its Station ID and type ID boxes is gone. The market is read at most once a minute. No owner and no order age, like the in-game market. The Market opens on The Forge and then on the last region you picked; the item card also shows the base price, and price history has 30, 90 and 365 day buttons. The page address names the open item or killmail, so a bookmark or Back reopens it, and the pill in the header says whether the server answered and how long ago. | Region, search, sort and filters. View only. |
| **Killmails** | Kills between players and LU pilots on a grid in the last 30 days (player vs LU pilot, LU pilot vs player, LU pilot vs LU pilot, player vs player) and, since bundle 29, LU pilots' **off-grid battles** (below), newest first, 50 a page: when, kind (**On grid** or **Off-grid battle**), system, ship lost, pilot, killed by (the final blow and its ship, plus how many more pilots), value. Rats and other NPC kills are not listed. Every victim and attacker is named, offline players too; an NPC attacker shows as its ship and faction. **All**, **On grid** and **Off-grid battles** filter the list, each with its count; the search box finds a pilot, ship or system on the page shown. Click a row for the full killmail: the ship's fitting ring, every item by slot and hold with what dropped and what was destroyed, the values, and every attacker by damage with ship, weapon, share, final blow and top damage. Kills from before b26 show an LU pilot attacker only by its ship, so a pilot killed only by LU pilots before b26 is not listed. The list updates every 30 seconds. Since the 1.0 build the page reads like a killboard: the week's six most valuable kills on top, then every kill in a table you can sort, search and scroll; a kill's page shows one square per fitting slot with the module's icon, the victim and attackers with portraits and logos, and what was destroyed or dropped; your own losses to rats are listed too, marked NPC. Off-grid history only reaches back as far as the fight records the world kept, so on a world that has run since before 22 Nov 2026 older off-grid losses are not listed. | Filter, search and paging; open a killmail and go back. |
| **Atlas** | The star map: stars by security colour, gates, region and system names. No resources (ore, ice, gas, moons), no fleets, no territory. | Pan, zoom, click a star for its name, security and region. Zooming out stops at about the size where the whole cluster fits, and a drag can push the map only about a tenth of the screen off. |
| **Sandbox options** | Skill training speed, corporation recruitment rate (0.5x to 10x slider in 0.5x steps, default 1x; applies at once and keeps an off-step saved value like 1.3x until moved), industry and science job speed, rat loot chance, new-player starting ISK, each with its allowed range. **AI pilots living in your world**: 5,000, 10,000, 15,000 or 20,000 pilots for the next server start, see [the card](#the-ai-pilot-count-card). **LU features** (b26): solo haulers and miners (share; a new world is cut to it, and a saved world follows it while "Split wings in saved worlds" is on, b28), fearless entry-level miners, solo haulers landing 10 km off, miners at ore anomalies (share), ore orders that stop at the ordered amount, and for hired mining crews: working ore anomalies, boosters parking in range and ore compression (on by default), and gas crews (hire, mine gas sites, search; off by default). Each says whether a change applies at once, to crews that come on grid next, or to a new world only. LU Corp fleet ops keeping their foes tagged (#482) can be switched too (owner's exception, on by default); LU Corp's other settings are not changed here. There is no corp window switch: players always get LU Corp (see [LU Corp v2](#in-the-game-lu-corp-v2)). | Pick a preset, move the recruitment slider, or type a value and Apply. A value outside the range is refused, not rounded. A value fixed by the server's start-up settings cannot be changed here. A new industry and science job speed also re-times jobs already running; if that fails, the Monitor says so and saving the same speed again retries it (1.0.2; a server restart forgets the retry). |

### The AI pilot count card

**AI pilots living in your world** is the first row of LU features, with buttons for 5,000, 10,000, 15,000 and 20,000 pilots and the badge "Applies at the next server start."
- Under it is one line per size: the memory it needs while the server runs and while it starts, and how much it writes to disk per hour. Only 5,000 is measured; the others say "(estimates)". Each extra 1,000 pilots needs about 0.15 GB more memory running and about 0.25 GB more while starting, a new world takes longer to start, and your game client needs its own memory on top.
- 20,000 says "Experimental: tested on big machines only. AI pilots may react more slowly." 15,000 is no longer marked experimental.
- A line turns red when that size needs more than 70% of this computer's memory at start-up.
- At the next start a saved world grows or shrinks to the new size. Pilots are added or removed evenly across factions and roles; busy pilots finish their work first and leave at a later start. See [AI pilots](11-ai-pilots-and-corporations.md#the-galaxys-population).
- After a start that changed the size, **Last resize** says how many pilots were added, or how many left and how many are still finishing their work.
- The choice is saved to `evejs.config.x-eve.local.json`, so it beats the shipped profile's 10,000 and survives updates. Only an environment override locks it.

**Debug** is everything below: the full operator Monitor. Reach it with the **Debug mode** button in the player view's header (since bundle 29; before, a small button in the bottom-right corner); it asks you to confirm first. There is no password, so anyone at the PC can open it: the player view is a view, not a lock. **Player view** in the Debug header goes back, and so does restarting the Monitor.

### Off-grid battles in Killmails (since bundle 29)

An off-grid battle is a fight between LU pilots settled away from any player. No ship was on a grid, so the game wrote no killmail. The server has kept a record of each ship such a fight destroys since bundle 28, and the Killmails tab lists them since bundle 29. There is no setting to switch this on or off.

- Only fights between pilots are listed, as for grid kills.
- The value is an estimate, marked with an approximately-equals sign: the ship and its whole fit at base prices.
- **Killed by** names the pilot on the other side flying the most valuable hull, and counts every pilot who fought on that side. The campaign shows under it when the battle was part of one.
- The full killmail shows the whole fit destroyed and nothing dropped, with no damage, weapon or share columns. It says: "Damage and drops are not simulated for off-grid battles."
- At most 16 attackers are kept per loss; the killmail then says "Showing 16 of N pilots". A very large fit may have been shortened when it was recorded, and the killmail says so.
- Losses are kept 30 days, up to 5,000 of them. Only battles fought after the server began recording are listed; the note above the list gives the date of the oldest one kept.
- A battle a player watched was fought on a real grid, so its losses are ordinary killmails, not off-grid rows.

## LU Monitor basics (Debug)

- In Debug it opens on **Atlas**.
- There are seven tabs: **Atlas, Population, Economy, Market, Conflict, My crews, Server**.
- The bar under the tabs names the character your orders use, where they are and whether the panel is connected. Check it before giving an order. If several characters are online, pick one there.
- The open tab refreshes every 5 seconds. Since bundle 28 the **Economy** tab re-reads the same faction at most every 30 seconds (a click or a filter change reads at once), and its **Market** view can be up to 3 minutes old.
- **Freeze** stops the panel refreshing. It does not pause the universe or block orders.
- **Refresh** reads once and leaves Freeze as it was.
- If a read fails, the last good answer stays on screen with its age and a problem message. Check for that before trusting positions.

## The tabs

| Tab | What you see | What you can change |
| --- | --- | --- |
| **Atlas** | Star map, security colours, traffic, territory, pirate hunting grounds, bases, fleets, routes, resources | Pan, zoom, map presets, layers. Open any system or fleet. Zoom and drag stop near the cluster's edges, as in the player view; jumping to a system or fleet can still centre one at the edge. |
| **Population** | Pilots, Fleets, Corporations, Doctrines (fits) and Workforce (Manufacturers). A wing on a probe gank (off by default) shows as **Ganking** with its stage (Waiting out the timer, Scanning with probes, Engaging), its target and the time left (`gank in M:SS`); a system's Traffic card lists Target, Stage and Gank in. | Search, filter, sort and save filters. The **Module** box finds ships whose fit carries a module (type part of its name, for example "warp scrambler"); it works with every other filter and is greyed out in Workforce. Nothing here edits a pilot or fit. |
| **Economy** | Per-faction Overview, Mining, Stock, Factories, Deliveries, Waiting pilots, Market | Choose faction and filters. It is a view only and cannot buy goods or start jobs. |
| **Market** | Faction orders and phantom buy orders: where, item, buy or sell, price, volume left. With the Debug box ticked also who posted each order, its age and the order IDs; a shop stock spot check. Phantom orders show once you pick a region or station. **Station** card (b26): one station's sell and buy orders and NPC shop stock; with Debug also source, owner, order ID and issue time. | Filters, sort and paging. It is a view only and cannot place, change or fill orders. |
| **Conflict** | Engagements, alliance war, hunts, help calls, sightings, battle reports, losses | Filters and time windows. You can rearrange battle sides, which only changes the display. |
| **My crews** | Hired crews: state, threat, travel, deliveries, losses | Hire while docked, give orders, dismiss crews. Dismissing asks you to confirm, destroys the hulls and archives the contract. |
| **Server** | Population totals, real and virtual ships, health, routes, memory, trends; while Incursion avoidance runs, the systems avoided and the flights rerouted or waiting; **LU missions** rows (since bundle 29): offers and faults, the mission counts loaded at start, and one row per mission type (a type whose switch is off says "generator off") | **Settings:** population size, real-ship limit, hostile gate camps. |

Hired crews are no longer offered, so the Hire controls are unavailable.

## Server settings

- **Ambient population (1,000 to 5,000 in steps of 1,000, or 10,000, 15,000 or 20,000):** a value such as 1,500 is refused. Raising it re-plans the population now and adds pilots; pilots at work and real ships are kept, and the economy is kept. A lower value is refused with "Lower pilot counts apply at the next server start: choose it on the pilot count card." Above 5,000 it takes longer and the server needs much more memory.
- **Real-ship limit (1 to 2,000):** how many AI ships can exist as real ships at once. The shipped setting is 360.
- **Hostile gate camps:** turns roaming pirate camps on or off, and still depends on the wider conflict system being on.

Each change is handled separately, so one can apply while another is refused. The result lists each.

**Settings set elsewhere are locked** (since b21, installed 7 Nov 2026). If a setting is also set by an environment override, by the shipped settings profile (`evejs.config.x-eve.json`) or by your local profile (`evejs.config.x-eve.local.json`), its control is disabled and Apply is refused with a message saying which source wins. The shipped profile sets the real-ship limit and gate camps, so those two controls are locked in a normal install. To change them, remove or change the value in the file that sets it. The update tool keeps your copy of the shipped profile and only adds new settings to it. A value put in the local profile also locks the control.

## Clicking on things

Click any name to open the **inspector**, which stays open as you change tabs. Ctrl K searches everything, and **Watch** pins an item.

| You click | You see |
| --- | --- |
| System | Overview, Traffic, Activity, Gas sites, Grid (your own ship and targets only) |
| Fleet | Overview, Members, Route |
| Pilot | Fit, Cargo, Pilot |
| Corporation or faction | Overview, Fleets or Corporations, Territory |
| Crew | Overview, Orders. Issue orders from My crews. |
| Battle | Report, Groups |

**Teleport here** moves your own character. It does not move the NPC you clicked.

## Owner tools

**Sandbox** (for testing; it changes the running world, and only skill training speed, recruitment rate and the LU features are saved to disk):
- **Skill training & recruitment** card: everyone's training speed (see [skills and training](25-skills-and-training.md)), and the **Corporation recruitment** slider (0.5x to 10x in 0.5x steps, default 1x) that multiplies how fast NPC pilots apply to join player corporations without changing the 40 open-application cap, 24-hour expiry or corporation member cap. Applies at once and writes `playerCorpRecruitmentRate` to `config/xeve.json`; a saved value between steps (e.g. `1.3x`) is shown as-is until you move the slider and press Apply. An environment or profile override disables the slider and names what wins.
- Spawn pirates beside you (up to 50) or warping in (up to 25). The amounts offered are 1, 3, 5, 10, 20 and 50.
- Stage an Amarr versus Caldari battle, with up to 120 ships a side plus commanders.
- Clear rats within 250 km, or across a system. System clears ask you to confirm, and they remove all NPCs in scope, not just your spawns.
- **LU features** drawer (b26): the same feature settings as the player Sandbox, plus how many wings a saved world splits or merges every 30 seconds (1 to 10; splitting never goes above 4, and merging is slower), each with the key, its file and where its value comes from, saved to `config/xeve.json`. The AI pilot count row offers 1,000 to 4,000 as well and a number box, and is saved to `evejs.config.x-eve.local.json` like the player card. LU Corp's ten settings (pilot brain, hull escape, member schedules and mix, logon spread, hold limit, plan refresh, developer commands) are listed read-only with their values: they belong to the LU Corp feature and are changed in the config file.

**Author** (on Atlas): paint the starting map of territory, pirate hunting grounds and camp gates. Saving writes the starting map only. An existing world needs a reset to use it.

**Battle reports.** A battle ends after 10 minutes without a kill. The history keeps up to 30 days and 20,000 kills, so old battles disappear. The panel scans for new kills at most every 5 seconds.

<a id="panel-limits"></a>**Panel limits.** The Server tab trend graph holds the last 120 successful reads. Saved Population filters are limited to 20 per browser, so older ones are lost when you save more. The Server tab's universe status is cached for 30 seconds (setting luMonitorUniverseCacheSeconds, 30 to 60) and the panel shows how old the data is. Since bundle 30, once that time has passed the tab is shown the last status (up to 2 minutes old) while the next one is read just after, so the status can be one poll older than before.

**Stuck work is shown (1.0.2).** When there is something to report, the Server tab has red tiles for refinery runs set aside, refinery runs waiting (ore taken, not all minerals delivered for over an hour) and factory jobs set aside, and `/economy status` has a "Held work" line. A set-aside refinery run is now paid by itself only where the records prove the mineral is owed and the station dock is usable; it is checked once per server start (at most 5 released per economy pass), and what cannot be proven stays set aside. Factory jobs set aside are not retried.

**Economy industry view at large populations (bundle 30).** The industry view of each page is rebuilt at most every 2 minutes, in short pieces between game ticks. While the economy is rebuilding its own index (at 10,000 pilots that is nearly always) the view says the index is refreshing and how old the shown data is. The first open of a page, or one whose last view is more than 5 minutes old, shows the saved snapshot for a few seconds while the live view is built. Territory, Pilots, Events, Market and the coverage column are also built in pieces. A piece that holds the game for more than 100 ms writes `[LUMonitor] <part>: one of N turns held the thread X ms (thread cpu Y ms; ran through <steps>)` to the server log, at most once a minute per part.

**Pending flights (#405).** Police and escort wings that fly with an added repair ship now count as their planned flights, so the Server tab no longer shows about 660 pending flights that were really flying. A saved world clears that list at its next start without adding, removing or renaming any pilot, and later starts skip the slow full population check. A world that lost its lore fleet setting in an earlier check gets it back. Changing the population size keeps those wings counted correctly.

**Activity strip:** the time bar replays heat from recorded losses and hunts. Ships do not rewind, and sightings are not included.

## What works when the server is stopped

| Works from saved data | Needs the running server |
| --- | --- |
| Map, names and art, if built | Pilots, Fleets, Workforce, Doctrines lists |
| My crews contract cards (no orders) | Engagements, help calls, alliance war, activity feed |
| System Traffic from the last save | Battle reports |
| Saved Server counts | Live map layers, memory, health |
| Economy and Corporations from saved data (market stock shows unavailable, not zero) | Hiring and orders, LU Command |

## In the game: LU Command

Open it from its Neocom button or with `/lucommand` (off on a fresh install: no Neocom button, no star-map keys, no "Open LU Command" button in LU Corp, and `/lucommand` says it is turned off while `/lucommand corp` still opens LU Corp; the owner turns it on with `luCommandWindowEnabled`; a change applies to logins after a server restart. A world updated from an older LU that already had the setting keeps LU Command visible). It shows your hired crews and called corporation squads, with positions, work and alerts. Press **V** for the zoom view, which covers the normal map and needs it in 3D mode. Zoom from region down to grid.

- **Crew orders:** Mine, Haul, Escort me, Stand by, Go home, Withdraw, depending on the crew's role.
- **Ship orders on grid:** move, approach, orbit, stop, mine, unload, or hand control back to the crew.
- **Combat squads also:** attack, tackle, assist, guard, repair, retreat, warp, range, target calls and formations.

The window refreshes your crews every 4 seconds and the live grid every 2 seconds. A grid is real when ships exist, and labelled simulated otherwise. You only command your own crews and members, never every NPC. Up to 40 ships per order.

## In the game: LU Corp

Open it from its Neocom button or with `/lucommand corp`. It runs your corporation's NPC members and its industry (redesigned with the Dynamic Corp update, PR #485). The menu on the left is grouped: Corp, Work, Money, and Settings at the bottom. The header shows members against the limit, the main wallet, earnings in the last 24 hours with the tax rate, and reputation.

| Page | Use it for |
| --- | --- |
| Overview | What needs the CEO, by area (Production, People, Ladders, Money, Recruitment); who is working, production, operations, earnings |
| Members | Roster grouped by state, career or online; member detail with Summary, Fits & ships, Skills, Work and History |
| Centers | Operation centers and their roles (needs a corporation office at the station) |
| Ladders | One career at a time: each step, open or closed, who flies it, what to fix |
| Production | Goals, Blockers, Jobs, Hulls & ammo, Other offices, Couriers & R&D |
| Work Queue | Open, assigned and blocked work orders, 25 rows a page |
| Operations | Call or schedule mining, fleet or roam operations; slots, roles, ship orders, hold time limit, warp-out switch. **Off by default in the 1.0 build:** the tab is hidden and the server refuses to create, schedule, call, reinforce, join or move an op until the server owner sets `luCorpOpsEnabled` to true. An op already running still finishes, pays out and brings its members home; a scheduled op that has not been called goes back to draft |
| Recruitment | Applications, bonuses, campaigns |
| Programs | Ore buyback (always on) and ship replacement |
| Finance | Earnings, tax, wallets |
| Settings | Ships & stock, Hangar divisions, Industry, Tax & wallet |

The window comes in three sizes by width: large from 1,180 pixels, medium from 900, small below that (the menu becomes an icon strip). Only the CEO can change things; for other members the controls are disabled, and the server refuses the change as well.

The window refreshes every 10 seconds. It is not a purely passive view: each refresh settles recruitment that is due, marks open applications as seen by the CEO (so no new-applicant mail is sent for them) and starts any buyback or ship-replacement payout that is due.

## In the game: LU Corp v2

**Parked until after 1.0 (owner order, 24 Nov 2026).** The game has one corp window: LU Corp (Tokeiito's window). The Sandbox no longer has the "Corp window players get" switch, a saved `luCorpUiMode` of `ours` is ignored (the server logs one line at start when it finds one), and nobody gets LU Corp v2. All of its code stays in the tree. What follows describes the window as built, for when it comes back.

A second, smaller corp window that can replace LU Corp. It opens from the same LU Corp Neocom button, so there is only ever one button. It shows the same corporation, members and operations as LU Corp, and its actions go through the same server rules (only the CEO can change things). While it is parked the `luCorpUiMode` value (`tokeiito` or `ours`) does nothing: `tokeiito` is what every player gets.

When it is switched back on, `ours` would replace LU Corp for players who log in after the change (and after a restart). With `ours`, LU Corp's own pages (Production, Work Queue, Centers, Ladders, Recruitment, Programs, Finance, Settings) are not in the game, because LU Corp v2 does not have them yet.

| Page | Use it for |
| --- | --- |
| Overview | HQ and office, who is working, **Needs attention** (no HQ or office, members without ships, missing fits or plans, everyone offline) and the last op call with who could not come and why |
| Members | Name, career, ship, what each member is doing, online state, warnings |
| Where | Members grouped by where they most likely are (an estimate: their op's staging, where they travel to, else their home system), with **Show on map** (opens the star map on that system); pick members (+) and **Draft op for N picked**: a fleet, roam or mining op with one slot per picked member, staged at the system picked last (mining waits docked at the HQ). The server still decides who answers, so check **Would come now** before you call |
| Settings | The CEO sets which hangar division each function uses (any function on any division, even all on one), which wallet pays job fees, wages and the reprocessing tax and takes op bounties and the corp tax, the Blueprint Fund (Master wallet or division 2-7) and the blocked-job mail switch. A mix that risks selling or using your own assets is allowed and shown with a warning; the server never refuses it |
| Operations | Draft a mining, fleet or roam op (a mining op with no belt waits docked at the HQ; fleet and roam stage in the CEO's current system); for each open op, who would come now and why the others cannot, the squad strength against its site; Call, Recall, Close; recent reports |

**A first op that gets members:** members need a ship (corp industry builds it from a saved `[Auto Corp]` fit, an office and ISK), a saved fit for that ship, and must be online and not busy. Overview's **Needs attention** names what is missing. Draft the op, read **Would come now** and the reasons under **Could not come**, fix those, then Call. After a call, Overview keeps the list of who could not come, even when the empty op has already closed.

The window refreshes every 10 seconds while it is open, like LU Corp. Targets, slots and roles are set in LU Command (with `tokeiito` in LU Corp).

## Compared with real EVE

**Same**
- Familiar subjects: systems, factions, fits, mining, industry, kill records, corporation wallets and recruitment.

**Different**
- LU Monitor shows the whole galaxy's NPC work and shortages. Real players learn things through Local, fleets and markets.
- The owner can change population, ship limits and training speed, teleport and spawn.
- LU Command gives strategy-game orders to hired crews.

**Missing**
- The Market view has no buy or sell controls.
- Server tab: "work status: evaluating N of M pilots" can show after a restart until every pilot has been checked again (since bundle 22, installed 9 Nov 2026).
- **Phantom buy orders** block in Economy, Market (since b21, installed 7 Nov 2026): shows the state of phantom buy orders: stations and rows on sale, ISK paid today against the world ceiling, top player share and refusals, with warnings near the limits (on in the shipped settings since bundle 26; see [market](23-market.md)). Other new market data from b21 (resolved trading switches, buying guards, trade counts, top sell offers by fee) is in the panel's data answer, not shown on screen.
- Replay is not a recording of ship movement.
- The Economy tab shows invention as not modelled there.

## Known gaps

- **Numbers can drift a little:** the cached Server tab figures can differ slightly from a full count; an owner check (`?verify=1`, at most once per 10 minutes) lists any difference.

- Traffic comes from the last saved snapshot, so a pilot may have moved since. Its age is shown.
- Some messages claim everything except hiring works with the server off. That is too optimistic, as the table above shows.
- Battle sides are inferred and can be ambiguous, and off-grid battles in Conflict's battle reports show hull values only (the Killmails tab values the whole fit).
- The Market list gives units for sale and wanted per item, not the number of sellers and buyers (since bundle 29). Open the item for every order.
- Off-grid battles are not fought shot by shot: their killmails have no damage and no drops, and their values are base-price estimates.
- Monitor keeps no audit log of who changed a setting.
- LU Command needs its client module delivered at login, and may ask you to relog.
- Since bundle 28 LU Command's window is sent just after login for every account instead of inside the login, so a player's login package is about 11 KB, not about 228 KB.

## Not confirmed

**Unverified:** how any of this looks when running. No panel, server or client was started for this page. Actual settings in an installed world were not read. Second-pass tests ran on 6 Nov 2026 on the code under test, as documentation evidence only. The bundle 29 Market and Killmails text was checked against the code on 18 Nov 2026, not against a running panel.

## See also

- [Skills and training](25-skills-and-training.md)
- [AI pilots and corporations](11-ai-pilots-and-corporations.md)
- [Real EVE primer](00-EVE-Online-primer.md)
