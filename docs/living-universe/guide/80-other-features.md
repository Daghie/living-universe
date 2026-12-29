# Other features

The Amarr parade and other things LU changes that have no page of their own.

For files and code, see the [technical page](../technical/80-other-features.md).

## Live events

Live events are not an advertised 1.0 feature; their future use is being studied. With the shipped settings the server still runs one of them: a small independent mining operation in high-sec.

## The Amarr parade

A ceremonial fleet of 1 Avatar, 2 Aeons and 4 Revelation Navy Issues visits stations in Amarr, staying 7 minutes at each.
- The ships are unpiloted, so they do not show in Local.
- They do not lock nearby players.
- The formation parks 90 km off the station it is visiting, not at the station.
- **Attack it and the flagship answers.** A doomsday effect lands after 6 seconds for 2 million EM damage, then has a 1-minute cooldown.
- There is no bounty and no loot.
- The parade is removed after the system is empty for a minute, and a fully destroyed one is rebuilt after 10 minutes.

## Other things you may notice

| What you see | What it is |
| --- | --- |
| LU pilots in Local, search and Show Info | AI pilots share normal identity and chat views. Delayed Local does not get an automatic AI roster. Portraits fall back to a placeholder. |
| Hired pilots in Contacts | Your active contracts add their pilots to your contacts. |
| Slash commands | Inspection and test commands for traffic, population, economy and events, and older ones for items, fits, skills and transport. Event controls need a staff role. |
| Standing after an NPC kill | Your standing with that faction can drop, and rise slightly with up to 2 of its enemies, within 10-minute windows. |
| Wrecks after LU losses | They match the hull, carry loot rights and drop fits, cargo and set loot. |
| Mission wrecks | Since the 261223.2 port, what stock mission and storyline rats drop is EveJS's own loot, sized to the hull; Living Universe's special mission tables are gone (no rare Khanid Navy or Thukker items from them, and freighters carry more minerals). LU's own missions keep their authored loot. A kill mission's objective item is in the wreck of the site's last kill; if that wreck vanishes before you loot it, the item goes to your cargo hold once. |
| Starting ISK | New characters start with 2,000,000 ISK. Existing characters are unchanged. |
| Rat loot chance | A setting from 0.5 to 5 (default 1, no change) scales how often belt, site and mission rat wrecks drop loot, capped at 100%. Player and AI-pilot wrecks are not affected. |
| Industry and science time | The industry job speed setting covers manufacturing and science jobs for players. LU faction factories keep their own timing. |
| Fixes in b21 (since 7 Nov 2026) | Structure access-group changes now survive a restart. Stack All works in jetcans and other containers. Relogging into an Abyssal run from character select works, and the run's timer shows again after a relog. |
| Map statistics (since bundle 22) | The Map's Statistics colours include LU traffic: pilots in space and docked (known space only, each pilot once), LU gate jumps, and off-grid LU fight losses. Counts cover the last 24 hours and survive a server restart (saved every 5 minutes and at shutdown; a crash loses at most 5 minutes). |
| Warps cost capacitor (EveJS 261115.2 base) | Your warp uses capacitor: more for a heavier ship and a longer warp. Short on capacitor, you warp as far as it carries you and are told so. A jump drive needs capacitor too. LU's AI pilots are not charged. |
| Tracking Computer and similar modules (EveJS 261115.2 base) | A running Tracking Computer, Bastion or Missile Guidance Computer now counts in your turret's numbers, and Show Info and the fitting window show it. |
| Security status from rat bounties (EveJS 261115.2 base) | The security status you gain for killing rats arrives with the bounty payout, not at the kill. The amount is the same. |
| Fighters (EveJS 261115.2 base) | A carrier's fighters can take any target in the system. The carrier control range of about 60 km is gone. |
| Server Health window (EveJS 261115.2 base) | Staff accounts get a Server Health window. `/health` in chat opens it, and so does a Server Health Neocom button that LU Command adds (stock has no button). Players never get the window or the button. A setting turns it off. |
| `/help` (EveJS 261115.2 base) | A player sees only the commands a player may run. A staff command typed by a player says that it needs a staff role. |
| Industry window first open (test switch, #528) | The first time you open the Industry window the client can freeze for a while. A test setting, off by default, leaves the NPC stations' build and invention filters out of the window's station list so one test login shows whether they cause it. With it on, the window no longer stops you picking a blueprint the station does not accept; the server refuses the install instead. Keep it off for play. |
| Sites | Combat, exploration and resource sites use the normal dungeon system, placed by security, pirate faction, wormhole class and sovereignty. Content packs add moon ore and other sites. |

Much of the rest is small hooks that connect LU to stock features such as bookmarks, mail, calendars and bills, or developer tools. None of it adds a separate activity.

## Which missions an agent offers

Since the port to EveJS 261223.2 a regular Security, Mining or Distribution agent in high-sec or low-sec draws
each new mission at random from EveJS's missions and Living Universe's, about half each, and avoids quick
repeats over both, also after a restart. `luMissionsOfferSharePercent` (default 50) sets Living Universe's part;
if the side whose turn it is has nothing, the other one offers. Career, epic arc, storyline, COSMOS and research
agents give only EveJS's own missions. The share settings in the sections below apply inside Living Universe's
turns. Not played yet.

## LU mission sample agents (on by default)

Three level 1 Caldari Navy agents at **Sobaseki X - Moon 1 - Caldari Navy Assembly Plant** show in that station's Agents tab:
Haruki Kaalaki (Security), Mai Otsada (Mining) and Kenji Raata (Distribution). Each offers one mission written for LU, run by the
game's own mission system with its normal rewards. The Security site has a Guristas bunker and wreckage; the Mining agent's rock
holds exactly the 5,000 Banidine it asks for. The server owner can remove them with `luMissionSampleEnabled`.

## Supply missions (on by default)

With `luMissionsFrameworkEnabled` (on by default) and the living economy on, supply missions are always on (the old `luMissionsShortageDeliveryEnabled` setting is retired and ignored), and a
Distribution agent at an empire faction station that is short of a good can offer you a supply mission
instead of a stock courier mission: "bring N of this item to my station".

- **What is short:** what the faction's own pilots still need at that station to replace lost ships and modules,
  minus what is in its stock there and what its haulers are already bringing. A good must stay short for about
  15 minutes before agents ask for it.
  The faction's own industry and haulers keep working on the same need, so your delivery and theirs can both
  arrive; the extra becomes ordinary stock.
- **Size:** set by the agent's level, at most 500 m3 and 1 million ISK at level 1, up to 30,000 m3 and
  60 million ISK at level 5.
- **Pay:** the good's reference price plus 15%, and a 10% bonus inside the agent's usual bonus time. The faction
  pays from its own money: the reward is set aside when the offer is made, so a faction without spare cash makes
  no offer. Loyalty points and standing are the stock ones.
- **Delivery:** put the goods in this station's item hangar, or have them in your ship's hold while docked here,
  and complete at the agent. The goods go into the faction's station stock.
- **Limits:** at most 2 open supply missions per pilot and 20 per faction; together a faction never sets aside
  more than a tenth of its spendable cash. An offer you do not accept is withdrawn after 120 minutes, or as soon as
  the station is no longer short.
- Buying the good below its reference price and delivering it is allowed; that is the trade.
- **Title by kind of good:** the title says what is short: Minerals, Ice Products, Moon Goods, Fuel, Ammunition, Modules,
  Ship Hulls, Salvage, Datacores or Planetary Goods ("LU - Freelance job: Station Supply: Minerals"). Any other good keeps the plain
  "LU - Freelance job: Station Supply Shortage". Only the title and the briefing differ; the rules above are the same.
- **In the client:** LU missions (these and the sample agents' missions) show in Opportunities and the mission
  tracker under their own title and briefing. A small client add-on sent at login does this; no client files change.
  Every LU mission title starts with "LU - " (for example "LU - Station Supply: Minerals"), so you can tell them from the
  game's own missions in the journal, Opportunities and the agent window.
  The station-supply, courier and freight missions are named **"Freelance job"** (for example "LU - Freelance job: Courier: Quafe"):
  what a faction asks of any pilot who will do the delivery. Only the name says so; the rules are unchanged. A job
  you accepted before this keeps its old title until you complete it.
  A mission you accepted before the "LU - " titles arrived keeps its old title until you complete it.

## Freight courier missions (on by default)

With `luMissionsFrameworkEnabled` and `luMissionsFreightCourierEnabled` on (and the living economy on), a
Distribution agent at a station that LU faction freight leaves from can offer a courier mission along one of
those real routes: the destination is where the faction's haulers are taking goods, and the cargo is the good
they haul. Both switches are on by default (the courier switch since bundle 28).

- It is a normal courier mission: the cargo is in your item hangar when you accept, you deliver all of it to the
  destination station, and you get the usual courier reward, loyalty points and standing.
- **Size:** level 1 and 2 agents keep the cargo to 450 m3 and send you only to high-sec stations; the cargo's
  value is capped by level (50,000 ISK at level 1 up to 3 million ISK at level 5).
- The faction's own stock does not move with it, and the faction does not pay: it is the stock courier,
  on a real LU route. When it is Living Universe's turn, a supply mission (above) comes first if the agent's station is short of a good.

## Station courier missions (on by default)

With `luMissionsFrameworkEnabled` and `luMissionsStationCourierEnabled` on, a Distribution agent in high-sec or
low-sec that has no supply or freight mission to give offers an LU courier: ten themes (sealed reports, data sheets,
hydrogen batteries, holoreels, frozen food, Quafe, frozen plant seeds, electronic parts, antibiotics,
spirits), each titled "LU - Freelance job: Courier: ...". An agent never ends up with "no offer": when no LU mission fits,
the game's own courier is offered.

- It is a normal courier mission: the cargo is in your item hangar when you accept, you take all of it to the
  destination station and report in, and you get the usual courier reward, loyalty points and standing.
- **Where to:** the game picks the destination as it does for every courier: a station of the agent's own faction,
  1-3 gate jumps away for a level 1 agent up to 5-7 for level 5, in the agent's own security band when there is one.
- **Size:** small and cheap by agent level: at most 450 m3 at levels 1 and 2 up to 30,000 m3 at level 5, and a cargo
  worth no more than the courier pay of the level (13,800 ISK at level 1 up to 312,000 ISK at level 5), so selling the
  cargo never beats the run.
- `luMissionsCourierSharePercent` (default 100) is the share of Living Universe's turns at those agents that are LU couriers.
  An agent can offer any of the themes that fit it, and skips the last 8 it offered you (since 1.0.2).

## LU mining missions (on by default)

With `luMissionsFrameworkEnabled` and `luMissionsMiningEnabled` on, a Mining agent of level 1 to 4 in high-sec or
low-sec offers one of 74 LU mining missions, each titled "LU - ..." (for example "LU - Starting Simple"). They are
built from the game's 40 mining mission pockets, rock for rock, so the site looks and works like the stock one.

- **Exact ore:** the rocks in the pocket hold exactly the ore the mission asks for, no more, no less. Ore in your
  cargo hold, ore hold, ice hold or gas hold, or in your item hangar at the agent's station, counts at hand-in.
- **Levels:** each pocket is offered at its own level, exactly as in the game. Every ore pocket is also offered at one
  more level (levels 1-3 one level up with a bigger order, level 4 one level down with a smaller one); ice and gas pockets
  only at their own level, because they need ice and gas modules.
- **Pay:** the same as the stock mission at that agent: the Mining agent's level table, with loyalty points and standing
  as stock, so low-sec pays more loyalty points by the stock security rule. No extra guards are added in low-sec;
  the few pockets that have guards in the game keep them.
- `luMissionsMiningSharePercent` (default 100) is the share of Living Universe's turns at those agents that are LU missions; the
  rest are the game's own. `luMissionsMiningRewardPercent` (default 100) scales ISK and bonus against stock.
- An agent draws from all of its level's missions and skips the last 8 it offered you (since 1.0.2).
- **After a server crash right after accepting** (within a few seconds), the mission's site can be missing, as for the game's own missions: quit the mission and take a new one.

## LU combat missions (on by default)

With `luMissionsFrameworkEnabled` and `luMissionsCombatEnabled` on, Security agents offer LU combat missions
against the pirate faction that operates in their system: the Guristas, the Angel Cartel, the Blood Raiders,
Sansha's Nation or the Serpentis, or against Rogue Drones (about one offer in six at any agent, one in three at mining corporations, six in ten in drone space). There are 1,650 of them, each titled "LU - ..." (for example
"LU - Guristas Listening Post").

- **Where:** Security agents of levels 1 to 4 in high-sec and of every level, 1 to 5, in low-sec. High-sec level 5
  agents and null-sec agents keep the game's own missions.
- **What you do:** twenty-two kinds of site (the thirteen listed here plus Beacon Race, Black Market, Blood Pit, Cult Sanctum, Drone Hive, Ransom Hulk, Research Lab, Siege Battery and Stolen Armory; Listening Post, Supply Cache, Smuggler Waystation, Hidden Shipyard, Convoy
  Ambush, Command Relay, Booster Lab, Gate Camp, Mining Colony Raid, Slaver Compound, Wreck Yard, Fuel Depot, Asteroid
  Hideout) with one to three rooms joined by acceleration gates, each with three jobs:
  - *clear the site*: destroy every pirate ship, including the commander who arrives last;
  - *destroy the target*: destroy one structure (a lookout, a silo, a shipyard and so on); its guards do not have to die;
  - *recover an item*: kill the commander, take the item from the can it drops and bring it back to the agent.
  The Convoy Ambush sends its main body a minute after you arrive, the Gate Camp its reinforcements after 45 seconds and
  the Wreck Yard its salvage escort after a minute, whether you are ready or not.
- **Scenery:** every room is dressed with real scenery from the game's own missions against the same pirate faction
  (bunkers, walls, wrecks, rocks). You can select, approach and orbit it.
- **Difficulty:** the same as the game's own missions of that level: the pirates' total hit points are within 70-130 %
  of the middle game mission of the level. Since bundle 31 the three jobs of a site (clear, destroy, recover) each have
  their own fight in the same rooms: a mixed fight, a swarm of smaller ships, or a brawl with fewer, bigger ships, and
  the waves come differently: one after another, a reinforcement on a timer, or the last room's waves trickling in.
  The layout grows with the level: level 1 is one pocket with two waves (the boss is the second), level 2 has one or
  two rooms and three waves, level 3 two or three rooms and three or four waves, levels 4 and 5 three or four rooms and four or
  five waves. Smaller sites gain approach rooms in front at higher levels. The agent's briefing also changes with the level: local trouble at levels 1-2, an
  organised operation at level 3 and a major threat at levels 4-5, with a line about the pirate faction you will meet.
  Each level has its own ships: frigates at level 1, with a destroyer boss in some brawls; frigates, destroyers and cruisers at level 2; cruisers and battlecruisers at level 3;
  battleships with frigate and cruiser tacklers at level 4; cruisers and battleships at level 5.
- **Where the pirates stand, and when they attack (LU 261204.1).** A wave no longer stands in one ring around the warp-in, which made the whole wave attack at once. Its ships stand in one to three groups (a wave of more than 8 ships is split in two, more than 16 in three). The first group is 44-46 km from where you arrive, and each later group is about 10-12 km further out, so on arrival only the first group is inside the pirates' 50 km notice range. A destroy mission's target structure stands with its first group, and that group stands clear of the structure. The pirates also stay quiet until woken: a group wakes when you come within 20 km of one of its ships, or when you (or anyone) hit one of its ships or its target structure. Sister groups stay quiet. Their kill bounty is kept. The layout of a site is the same on every start.
- **Pay:** a table per level (since bundle 31): base ISK / time bonus / loyalty points of 46,000 / 43,750 / 71 at
  level 1 (the game's own level 1 pay), 130,000 / 120,000 / 200 at level 2, 380,000 / 350,000 / 550 at level 3,
  1,000,000 / 900,000 / 1,500 at level 4 and 2,600,000 / 2,400,000 / 4,000 at level 5, plus the game's low-sec loyalty
  point increase and your Negotiation and Connections skills. Standing is the game's own. Pirate
  bounties are paid on top as usual. `luMissionsCombatRewardPercent` (default 100) scales ISK, bonus and loyalty points of these missions; the global missions below keep their own pay.
- `luMissionsCombatSharePercent` (default 100) is the share of Living Universe's turns at those agents that are LU missions; the rest
  are the game's own.
- `luMissionsCombatMenuSize` (default 16, 3-39) is how many different missions an agent has on offer in one day (the
  same list for every pilot, a new list the next day, at most what it can offer, 42 to 63 per level). No repeats: while its list has
  others, an agent never offers you one of the last 8 missions it offered you, nor a mission on the site layout of
  its last 4 offers. All three jobs at one kind of site count as the same site. A server restart does not forget
  this: the list is filled again from your saved mission history. LU mining and courier agents follow the same idea:
  mining and station couriers draw from all their jobs (not only a few per day) and skip your last 8 there, and the
  courier jobs (Hot Cargo, Rush Order, The Tail and the distance runs) never give the same kind twice in a row. A
  freight courier agent with several routes gives you another route when you ask again right after an offer; if you
  did other missions in between, a route can come back. With one route it is the same route.
- The 1,392 global missions (464 three-part arcs: Mordu's Legion, mercenaries, navy deserters per empire, Equilibrium of Mankind, clone soldiers,
  Sansha incursions, Triglavians, Sleepers and Drifters) are offered by the same Security agents when
  `luMissionsCombatGlobalEnabled` is on (default). Most groups run at mission levels 1-5; clone soldiers stop at level 3,
  Sansha incursions start at level 2, Triglavians and Sleepers at level 3, and Drifters are level 5 only.
  `luMissionsCombatGlobalSharePercent` (default 25) is how many of
  those agents' offers are global instead of LU combat: about one in four, so a day's offers mix both. Only the first
  part of a three-part mission arc is offered from the list; finishing it offers the next part at the same agent. The
  agent's own empire picks which navy-deserter group it uses. Their ISK reward follows the mission level and its site's
  difficulty; their loyalty points scale with the agent's system security and your Connections skill, like the game's own
  missions, for every part of the arc. Turning it off (or setting the share to 0) leaves the
  normal LU combat offers exactly as they were.
- `luMissionsCombatHighSecMaxLevel` (default 4) and `luMissionsCombatLowSecMinLevel` (default 1) move the level limits.
- Turning combat missions off stops new offers only; a mission you already hold can still be finished.
- If the server restarts while you are in a site, a wave you had started but not finished comes back at full strength
  (as for the game's own missions).
- **After a server crash right after accepting** (within a few seconds), the mission's site can be missing, as for the game's own missions: quit the mission and take a new one.

## Compared with real EVE

**Same**
- Fitted ships, NPC fights and wrecks.

**Different**
- Killing a faction's NPCs can raise standing with its enemies.
- The parade uses a scripted doomsday, not a fitted module.

**Missing**
- A wide range of group events.

## Known gaps


## Not confirmed

**Unverified:** how any of this looks in a running game, and the settings in any installed world. This page comes from reading the code only.

## See also

- [AI pilots and corporations](11-ai-pilots-and-corporations.md)
- [Mining](21-mining.md)
- [LU Monitor](50-lu-monitor.md)
- [Real EVE primer](00-EVE-Online-primer.md)
