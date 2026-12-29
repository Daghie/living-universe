# AI pilots and corporations

LU has two separate kinds of AI pilot: the **galaxy's working population**, and **NPC members you recruit into your own player corporation**. They work differently.

For files and code, see the [technical page](../technical/10-factions-and-pilots.md).

## The galaxy's population

**How many.** The population setting counts people, not ships in space. It takes 1,000 to 5,000 in steps of 1,000, or 10,000, 15,000 or 20,000. Above 5,000 the server needs much more memory and a new world takes longer to start. The mod's play settings use 5,000, split like this:

| Job | Pilots at 5,000 | Pilots at 1,000 |
| --- | ---: | ---: |
| Travellers | 200 | 40 |
| Hauling and market | 778 | 138 |
| Manufacturers | 90 | 90 |
| Mining, support and salvage | 1,284 | 324 |
| Combat | 2,648 | 408 |

Starting skill levels: 20% entry, 40% competent, 30% experienced, 10% specialist.

**Changing the number.** Pick 5,000, 10,000, 15,000 or 20,000 on the **AI pilots living in your world** card in LU Monitor's Sandbox options (see [LU Monitor](50-lu-monitor.md#the-ai-pilot-count-card)). It applies at the next server start, and a saved world changes size at that start:
- **More pilots:** new pilots join evenly across factions and jobs. Each new police or convoy wing gets a logistics pilot, and every new pilot gets a starting stock grant (only above the most pilots the world has had before).
- **Fewer pilots:** the extra pilots leave evenly across factions and jobs. Idle pilots docked where their ship was issued leave at that start, and their ship and fit go back to their corporation's stock. Busy pilots finish their job, take no new one and leave at a later start; idle pilots elsewhere fly home first and also leave later. Manufacturers, scouts, and pilots you can see or who are in a fight never leave.
- **Where it ends:** every faction and job ends at its new share or at most one wing short; no new pilot ever pushes a group over its share. A group can stay above it only through pilots that never leave, or, after a grow, through its own older wings that keep flying. A world whose size never changed fills its wings as before.

While the server runs, `/population load <size>` in chat and the **Ambient population** setting on Debug's Server tab still raise the number at once. They refuse a lower one: "Lower pilot counts apply at the next server start: choose it on the pilot count card." A raise asked while the economy is in the middle of a pulse is refused too, with "The economy is in the middle of a pulse: try the new pilot count again in a few seconds." Just try again.

**Ship names.** An AI pilot's ship name ends with their number. Below pilot 10,000 it is the last four digits, as before; from pilot 10,000 the whole number shows (for example "... 10417").

**A normal working day.**
- Travellers fly their routes.
- Freight pilots wait for a pickup, load up, carry the goods and deliver them.
- Mining wings work their resources.
- Manufacturers run industry and research.
- Patrols fly their rounds.
- Reserve pilots wait to be called.

**Where they are.** Docked pilots still show in Local and in station guest lists. Flights near a player become real ships in space. Distant flights carry on as saved journeys, so a pilot you cannot see has not vanished.

**What decides their next move.** A pilot's job, employer, legal base, skills, equipment and current task all limit what happens next. A pilot can be ready but idle, waiting for stock, stuck for a legal route, heading home or recovering. Normal waits are 180 seconds docked and 300 seconds on duty, but work, combat or a reserve hold can last much longer.

## NPC members in your corporation

Since the Dynamic Corp update (PRs #485, #490 and follow-ups) your corporation works as one business: it plans what to build, builds its members' ships, and members do the work. Members no longer buy their own ships.

**Recruiting.**
- Applicants arrive at 1 to 6 per day, more with higher corporation reputation.
- They are rookies or veterans. Their careers are miner, combat, logistics, explorer or industrialist. There is no separate hauler career any more: hauling is one kind of industrialist work.
- The CEO accepts or rejects them. Applications expire after 24 hours, with at most 40 open.
- Recruitment campaigns cost 8 million ISK per day (general) or 15 million ISK per day (targeted), for up to 7 days.
- **Join bonus is a ceiling** (since bundle 22, installed 9 Nov 2026): each accepted pilot is paid only what it asked (half the rookies ask nothing; veterans ask about 10 times more). A bigger bonus attracts more of a career only while it covers more of that career's asks.
- A paid campaign is settled once an hour, and the CEO gets an EVE mail naming new applicants. Expired and turned-away applicants show in the Recruitment tab history. A payment that was uncertain is retried the next hour.
- A recruit with no ship places a starter ship order, and the corporation builds its first ship. A veteran may bring a ship of its own.
- Accepting an application keeps the same pending recruitment while its payment is uncertain. A retry or server restart resumes it; a confirmed join bonus is not charged or paid to the pilot again.

Members have names and portraits, and appear in your Members list and corporation chat.

**Members keep online hours** (on by default, `playerCorpMemberSchedulesEnabled`). Each member plays like a person: hardcore members 9 to 14 hours a day, normal ones 5 to 10, slackers 2 to 6, with days off, short breaks and sometimes two sessions a day. By default 20% are hardcore, 65% normal and 15% slackers. Most log on around an evening peak: 19:00 UTC, 01:00 UTC or 11:00 UTC. An offline member leaves Local and corporation chat, shows offline in the Members list, takes no new work and earns nothing. Work already started is finished first, and a member on an operation stays on it: hardcore members as long as needed, normal ones up to 2 hours past their session, slackers up to 1 hour. An operation calls only members who are online; members who log on later join in batches at least 5 minutes apart.

**Career ladders are your own.** Each corporation sets its ladders with saved corporation fittings and skill plans named `[Auto Corp] <Occupation> <N>`, for example `[Auto Corp] Miner 2`. The occupations are Miner, Combat, Fleet Logistics, Explorer and Industrial. A plan named `[Auto Corp] All <N>` is trained by every member. Members train the corporation's plans in step order and fly its fits. Flying a ship a member already holds needs only the skills of its fit, so adding a skill to an earlier plan never grounds it or sets off a replacement order; the plans' skills still gate moving up to a step. A lost ship is replaced at the highest step the member held, counted by the step's place in the ladder, so renaming or removing fits can shift it.
- Steps count from 1 with no gaps. A step with no fit of its own flies the fit below it. A step whose fit cannot be used is closed: members train toward it, but nobody gets its ship.
- A Miner or Hauler step can have several fits (for example ore, ice and gas).
- Each industrialist gets one kind of work: Hauler, Trader or Scientist. The corporation gives a new one the kind it has fewest of. A Trader may take goods from every corp hangar division when it sells them, so a sale no longer fails for want of a take role. In LU Corp's Settings, the hangar divisions of the functions can be shared: picking a division for one function leaves the others where they are (even all on one). The same page has a wallet picker for each payment (job fees, wages, reprocessing tax, op payouts, corp tax in; default the master wallet), the blocked-job mail switch (default on; the CEO also gets one summary at login), and the combat mission range (0 to 10 jumps, default 3) and top level (1 to 4, default 4). Each setting has a short line under it with what it does and its default.
- Extra tracks: a Salvager fit gives a logistics pilot a second ship for salvage, and a PI fit and plan make a member a planet pilot.
- Tackle and Scout are extra tracks of Combat: `[Auto Corp] Tackle <N>` and `[Auto Corp] Scout <N>` fits and plans. Every Combat pilot trains them after each Combat step and gets a Tackle ship and a Scout ship from the corporation, like any second ship. A fleet op fills its open Tackle and Scout slots with pilots whose ship for that role is ready, flies them in that ship, and puts their own ship back afterwards. If the CEO names a pilot for Tackle or Scout and the pilot has no ready ship, the op says why. A corporation with no Tackle or Scout fit works as before.
- The Ladders page of the LU Corp window shows each step, who flies it, and what is missing.
- **Combat Supply Hauler** (called Combat Logistics before 15 Dec 2026) is the Combat career's second ship: it hauls supplies for the combat center and is not a remote-repair role (that is Fleet Logistics). Plans and fits saved as `[Auto Corp] Combat Logistics <N>` still work; new examples use the new name.
- A corporation that existed before the update keeps its old ladders: at the first start they are saved once as `[Auto Corp]` fittings and skill plans for the CEO to keep or edit, and its old haulers become industrialists on the Hauler steps. A new corporation gets empty example plans; until the CEO saves fits and plans, its members have nothing to train or fly.

**Ships come from the corporation.** A member who needs a ship (first ship, replacement, upgrade, a second ship or a refit) places a ship order. The corporation builds the hull, the fit's modules, drones and one load of ammunition, and the member takes them from the corporation hangar at the headquarters office, fits the ship and owns it as a real item. The corporation needs an office at its headquarters station for this. On an upgrade the old ship goes back to the corporation, repackaged (its rigs are destroyed). A ship purchase left unfinished by the old system is refunded once.

**The corporation's industry.** The corporation works out a plan every 60 seconds (`playerCorpPlanningRefreshSeconds`).
- **What it builds, in this order:** ships for members with none, ship upgrades, your Corporation Projects (Manufacture item and Deliver item), ammunition for the last 7 days of use, and last a stock of spare hulls (2 of each ladder ship by default; the CEO can set 0 to 20).
- **Why a spare-hull row says Short:** all plans draw on one shared stock, and the spare hulls are planned last. Open a Short row (Production, Stock) and it says what is short (the hull, or which modules, with numbers) and which ship order, project or other fit took the stock first. The order of planning is unchanged.
- **What it counts as stock:** what the corporation owns in its headquarters office and Corp Deliveries. A member's own goods do not count.
- **Blockers:** when a plan cannot go on, the CEO gets one mail per blocker, and the Production page lists them. Examples: no blueprint, no member with the skills, no laboratory at the headquarters, a ladder step with no usable fit.
- **Blueprints:** the corporation never buys blueprints. It sets money aside in a blueprint fund (a wallet division the CEO picks in LU Corp's Settings; Division 1 is the master wallet itself, which sets nothing aside and moves nothing, and the server says so once in its log) and mails the CEO when the fund covers the first one; the CEO buys.
- **Jobs:** industrialists install real industry jobs for the corporation and deliver them. With nothing else to do they research the corporation's blueprints (material level to 10, then time level to 20) and make copies. The CEO can set a wage per finished job (0 by default).
- **Copies are capped (LU 261204.1):** one blueprint type gathers at most 10 copies in the corporation (counted across all centers) unless the CEO sets a higher copy goal on the Work Queue > Copying tab: any number up to 1000, and the limit for that blueprint then rises to that goal. The copies a new job makes are cut to the room left (a center at 9 gets a job for 1 copy), copies already made stay and are used as before, and a full center gets no new copy job of that type. One exception: when a waiting batch needs more runs than any copy at the center has or has coming, one copy sized for that batch may still be made, once per waiting batch.
- **Wages and reprocessing tax keep retrying (LU 261204.1):** if the corporation cannot read what it owes at that moment, a finished job's wage is kept in a separate saved row and paid on the first pass that can read, with nothing debited meanwhile. A tax reversal or funding that keeps getting a "this key is unusable" answer is tried 5 times and then parked for the owner to settle by hand; a parked tax no longer blocks other reprocessing. Plain outages (busy, timed out) are retried for as long as they last. An industry job whose install is only waiting for a save is retried after 60 seconds and is not shown as a failure. Only wages still owed count toward the corporation's limit of 200 failed wage payments, so its work queue no longer stops for good after 200 wages have failed for good.
- **Everyday ore mining also uses ore anomalies (LU 261204.1):** corporation miners may work ore anomalies near home as well as belts, at the same share the faction miners use (`livingUniverseOreAnomalyMiningPercent`; 0 means belts only).
- **Rare ore first (LU 1.0.2):** corporation miners look at belts and anomalies in the base's radius and security floor together. A belt or anomaly with rare ore their ship can mine (any moon ore, Mercoxit, Arkonor or Bistot, any grade) wins over a nearer ordinary site, whatever the anomaly share says, and those rocks are mined first. Longer trips count against a site, and a far rare site is skipped when it would leave less than half the mining time of the nearest one. A corporation mining operation keeps its usual rock order. A system with a player in it is skipped and the next best is taken. Mercoxit needs a deep-core miner; other ships leave it and mine the rest. In high security this holds only for an ore worth at least as much per m3 as the common ore the miner would mine otherwise; cheaper rare ore (most high-security moon ore) is mined in its normal turn. In low and null security rare ore goes first whatever it sells for. With the share at 0 no anomaly is used, belts are still ranked. With no rare ore in range nothing changes. A moon belt nobody has visited yet, or one that has just renewed, is usually taken only an hour or more after the first look. Retired moon ore fields stay retired.
- **Reprocessing:** ore is reprocessed only when a waiting job needs the minerals, by the member who wastes least.
- **Datacores:** an industrialist with Science V visits a research agent and brings the corporation datacores.

**The work queue.** Every task is an order in one queue per corporation: build, research, sell, deliver, reprocess, courier, planet pickup, ship pickup, relocation. Free members who are docked and online take the best order for their kind of work. A member with no ship is urgent, an upgrade is high, projects, ammunition and fuel are normal, and spare hulls are low. An order climbs as it waits. You can watch it on the Work Queue page.

**Hauling.** Hauler pilots move goods between the corporation's offices, fly courier contracts that anyone makes available to the corporation (collateral and reward go through the pilot's own wallet), and collect planet goods and ship kits. A trip takes 2 minutes plus 1 minute per jump and has no danger on the way.

**Hauler routes.** In the Corp window under Settings, Ships & stock, the CEO chooses how deliveries and couriers fly. **Safer** (the default) stays in high-sec whenever such a way exists, however long it is. When there is none (a trip to or from low-sec, for example), it leaves out low-sec systems as long as that costs at most 10 extra jumps for each one, and it uses null-sec only when there is no other way. **Shorter** takes the fewest jumps. Both go around systems where the corporation was attacked in the last 30 minutes, when there is a way around. A trip is never refused because of its route. A courier contract that would be late on the safe way takes a shorter way, also through low-sec or null-sec. Trips under way keep their way.

**Operation centers.** The headquarters is always a center. The CEO can add any station where the corporation has an office and give it roles: manufacturing, research, refining, trade, mining base or combat staging, with a work radius of 1 jump by default (5 at most). A center can also be a player structure that is anchored and set up; the mod never deploys a structure, but it keeps the fuel bay of a structure center stocked. Goods are then routed there: ore to the nearest refining center, minerals to the manufacturing center that needs them most, goods for sale to the nearest trade center.

**Pilot distribution (Centers tab).** Each center has a switch: **auto** (the default) sends a pilot to the lowest-security center within 0.1 of the best one that its ship can reach; **even** shares pilots over every center that its ship can reach. Each center also has a minimum field per role it has. A minimum is a minimum in both modes. Mining and combat minimums move pilots: the smallest target is filled first (ties by station), and what is left goes on by the switch, to centers with no minimum first. The other four roles (manufacturing, research, refining, trade) take a number but say "not used for placement yet", and it moves nobody. A minimum on a center that is off, lost or removed is kept and ignored (the card says so); removing the center deletes it. If a center that pilots can reach is empty, its card says so (in auto mode it names the lowest-security base; in even mode it says how many pilots there are for how many centers), and the CEO gets one mail per center for each empty spell. The first plans refresh after the update can mail once per corporation for every higher-security mining or combat center, because in auto mode those are empty by design.

**Selling.** The CEO can set a wallet floor (off by default). While the main wallet is under it, the corporation's trader sells what the plans do not need into real buy orders: ore first, gas, then spare minerals. A reserve share is never sold (25% by default). How far the trader reaches depends on its Marketing skill.

**Earning.** Members settle background work every 15 to 30 minutes, only while online.
- **Miners** mine (see below).
- **Combat pilots** rat.
- **Explorers** scan and hack data and relic sites within the range the CEO sets (1 jump by default). They earn no ISK: the loot goes to the corporation hangar. They bookmark combat and gas sites they find for the corporation. While the server is behind with saving, they start no new site and their work note reads "waiting for saves" (since 1.0.2).
- **Logistics pilots** with a salvage ship salvage the wrecks bookmarked in the corporation's To Salvage folder. No ISK; the loot goes to the corporation hangar.
- **Industrialists** take work from the queue.
- **Planet pilots** visit each colony every 7 days, sooner when its storage is full, and bring the goods home. Setup fees and customs tax are paid.

**Idle mining is real mining.** A trip takes 3 minutes plus 2 minutes per jump. It really takes ore out of the saved asteroids, so members can drain belts that you also mine. It skips any system a player is in, and the member picks another belt. The ore is no longer sold into LU's market stock: the corporation buys it from the miner (ore buyback, always on, 90% of its market value by default) and it lands as real ore in the corporation's office nearest the miner's base.

**Combat missions (on by default, `playerCorpCombatMissionsEnabled`).** A combat pilot does not only rat: when a Security agent is within the CEO's range, its window is a virtual daily mission for that agent. The CEO sets the range (0 to 10 jumps from the pilot's base, default 3) and the top mission level (1 to 4, default 4; it can only lower the ship's cap, and level 5 is not reachable) in the LU Corp window's Settings. The ship sets the cap: frigate level 1, destroyer 2, cruiser 3, battlecruiser 3, battleship 4, and a T2 hull one step up. A new pilot starts at level 1 and earns higher levels by finished missions (5 missions for level 2, 15 for level 3, 40 for level 4; these steps are new numbers and may change). A mission window earns the LU combat mission reward of that level in proportion to the part of a mission it works, plus the bounties and loot the same ship would earn ratting for the same time, so missions do not cut a pilot's income; corp tax applies as for ratting. The loyalty points go to the member's own LP wallet, once per window; since 1.0.2 a corporation with a loyalty point tax gets its share in the corporation's LP wallet, and the Corp window's Finance page counts it from then on. A lost ship fails the rest of the mission and records the loss like a ratting loss. With no agent in range, the switch off, or a top level of 0, the pilot rats as before. Virtual missions only: no ship flies a site (real flights and anomaly fleets come later).

Ratting results depend on ship class, skill, security level and a saved dice roll. No visible ship runs those sites. A member working alone earns 60% of what a player earns in the same ship. On an operation the share is 80%. About 15% of ratting income is loot. Earnings pay the member and corporation tax. High-sec pays at 1×, low-sec at 1.8× and null-sec at 2.6×.

**Work you can see.** When you are in the system, a salvaging member flies in and salvages the wrecks, an explorer hacks the safe data and relic cans, and a planet pilot's ship appears at the customs office, where it can be shot.

**Improving.** A change of the server's training speed first banks each member's training at the old speed (since b21, installed 7 Nov 2026). Members train the corporation's skill plans, prerequisites first. While the corporation has no plan for them, their training clock waits.

**Fleet days.** The CEO can call a mining operation, combat fleet or roam, with up to 5 open at once. Eligible members who are online stop idle work, travel to staging, do the job, return and report. Slots, ships and range (5 jumps by default, 10 at most) limit who attends. Industrialists fill the hauler slots.

| Operation | Default slots |
| --- | --- |
| Mining | 10 miners, 3 haulers, 3 escorts |
| Combat | 10 damage, 3 logistics, 2 tackle, 1 scout |

- A roam stops 3 minutes in each of 3 systems by default.
- New mining and combat operations start at a 0% pilot share and can be called at once; the CEO can raise the share before or after calling, until the fleet heads home. Only older saved operations with no share set wait for one before they can be called or scheduled. The share is taken from profit after confirmed station repairs and valued ammunition use, then split by each pilot's time under orders. A pilot sent home early earns a smaller share.
- Delivered mining ore keeps its recorded value and price sources, including market-history or catalog fallback. Later price changes do not reprice ore already accepted. This values the ore; it does not sell it or add a second cash income.
- Corp-supplied hulls and reusable fitted gear are capital, not another deduction from the profit pool. Their loss needs a replacement, not a cash ship-replacement payment to the pilot.
- Pilots resume their careers after their saved return and any station repair are confirmed. An unpaid profit share stays owed while they work. The CEO's Master Wallet reserve holds unpaid automatic repair bills and shares that would spend through it; it does not undo a payment already made.
- **A hold operation ends on a clock.** A fleet operation told to hold a system is recalled after 60 minutes of running time, with "Time limit reached" (`playerCorpHoldLimitMinutes`; 0 = no limit, else 10 to 480; a change takes effect at the next server start). The CEO can set a limit per operation with `/corpmember op limit <op> <minutes>`. Operations that were already running at the update are covered too. Other operations have no time limit.
- When an operation ends that no player of the corporation watched, the CEO gets one mail with the report.

**Operations you can see.** Ratting and exploration stay calculated. Operations are different: when a player is in an operation's staging system, its members appear as real ships.
- **Mining operation:** one mining fleet per group of members, up to 25 ships. Miners lock rocks and fill cans, and haulers pick them up and deliver. The ore goes to the operation. The fleet lasts up to 7 days. **A called mining operation rallies at its staging system and then waits for your order**: nobody mines until the CEO sends the squad to a belt from LU Command (right-click a belt on the map, or the Belt picker in the window). The card and crew say "Waiting for your order", the waiting has no time limit of its own, and the ore clock starts with the first belt order. Operations drafted or scheduled before the update wait too when they are called; an operation already called and ordered to a belt keeps mining. When the last observer leaves or the operation recalls, already-paid laser cycles finish and the saved cargo handoff must be confirmed before the ships leave or off-grid mining advances; every hold is delivered, the ships leave, and the operation carries on as a calculation until someone is back. A restart restores saved paid-cycle time, capacitor and ore on the issued hull; completed cargo is credited once. If the operation keeps working off grid, it starts from the confirmed handoff time.
- **Everyday mining in view (b33, on by default).** When you are in the system where a corporation member is doing its everyday ore mining (not an operation), the member appears at its belt in its own ship and fit and mines there. Nobody in the system: it mines as a calculation, as before. The ore it mines while you watch is paid to the corporation like any other mining window, and the time you saw it mining is counted once, so nothing is mined twice. Up to 25 ships per corporation in a system and 50 in the whole world; a member over the cap stays a calculation. A member called to an operation, sent to pick up a ship or on a work trip leaves the grid first. Known limits: miners only (no haulers, ice or gas yet, so ore stays in the ship's hold and cans until you leave); if you are still in the system when the member's 15 to 30 minute window closes, only the time you saw it mining is paid, and the part before you arrived is lost; a server crash loses the ore of the visit in progress. Switch: `playerCorpIdleOnGridEnabled` (default on; a change takes effect at the next server start).
- **Everyday ratting in view (b34, on by default).** When you are in the system where a corporation member's everyday ratting window ran last, the member appears in the ship it flies, at a combat anomaly about 20 km from the beacon (no anomaly: at the first asteroid belt; neither: nothing is drawn). It appears in place, sits still and unarmed and does not shoot the rats. It is a picture, not the window: bounty, loot, loss, ammo and tax stay the calculated result. The system shown is the one of the member's last closed window, because a window settles after it ran. A combat mission window shows nothing in space. The member is not drawn when `playerCorpCombatOnGridEnabled` is off, when you are not in that system, when the member is held or on an operation, or when this view already draws 25 ships. If you shoot it, the corporation loses nothing and the member is not drawn again in that window.
- **Hauling in view (b34, on by default).** When you are in a system a corporation courier or center haul is passing through, the hauler appears there in its own hull: it undocks, flies gate to gate and leaves, at the place its trip clock says it is. Cargo, pay and arrival stay the calculated result and nothing is saved, so a restart or leaving and coming back shows one hull and the trip is counted once. A hull shot down is not drawn again in that system and does not change the trip. Work trips and relocations are not shown. `playerCorpHaulOnGridEnabled` turns it off; this view draws at most 25 ships at once, and a member is drawn by one view at a time (hauling, mining or ratting).
- **Combat operation:** up to 25 ships fly as one fleet. They fight only pirates and rats near the operation, never capsuleers. Each kill pays the operation at the foe's bounty. A destroyed issued hull is booked as that exact ship's loss and the pilot returns for a corporation replacement. Surviving issued ships keep their fit, damage and remaining ammunition through observer changes and restart.
- **Rearming at home:** an issued ship keeps its hull and fitted modules. The existing ship-kit queue tops up the ammunition missing from its saved fit, uses available partial stock, and shows the remaining shortage in Work Queue. Loading unspent rounds is not an operation expense.
- A refill waits while its save is uncertain. A retry or restart resumes the same load without taking the ammunition twice.
- **A squad too weak for its site is not sent.** When a combat operation is called, the squad's strength must be more than 0.8 times the site's strongest wave. If the CEO did not name the site, the operation switches to the strongest site of the same kind in the system that the squad can take. Otherwise the call is refused: nobody leaves and the operation goes back to draft, with the reason in its log. `/corpmember op who` shows "strength: squad X against site Y". Out of sight, a squad at or under the bar ends with "Squad too weak" and loses nothing. Kills count the site's own ships.
- **Combat ships use their tank and warp out before they die** (on by default; `pilotBrainEnabled`, `playerCorpOpHullEscapeEnabled`). Combat operation ships run their fitted repairers, shield boosters, hardeners and capacitor boosters. A ship in danger (armor tank: armor under 25%; shield tank: shield under 20% or armor under 50%; any ship: structure under 75%) warps off the grid unless it is tackled. There it waits until its tank is back at 70%, for at most 5 minutes. A recovered ship warps back to the fleet; one that cannot recover leaves the operation and the member flies home, reported as "left the fight damaged". The CEO can switch this off per operation (`/corpmember op escape <op> on|off` or in the window). Mining operation ships do not do this.
- **A fleet keeps fighting a rat that was rebuilt.** The operation's mark on a rat survives when the server rebuilds the rat's AI, so the fleet keeps shooting it and no other operation can claim it.
- **Ordering them by hand:** you can order a combat operation's ships one by one: warp, approach, keep at range, follow, hold, retreat, assist or guard. Up to 8 orders can wait in a queue. An ordered ship leaves the operation's own AI until you resume it, the operation ends or the server restarts.

**How a fleet fights as one.** Combat operations, and fights the owner stages in the Monitor's Sandbox, use fleet-commander rules:
- One commander flies a ship fitted for tank only, with a target painter. The other ships anchor on it.
- The whole fleet flies at the speed of its slowest ship.
- The line shoots one called target. Long-range ships stand in a battle line. Close-range ships fly in wings of 5 and ignore the call, so 5 ships land on the same enemy.
- **In a corporation operation the fleet picks targets its ships can hit:** the call goes to the enemy that more of the fleet's weapons can really damage. A ship that hits its target badly takes the second target, or the enemy it hits best, and at least half of the ships that can hit a target stay on it. Ships with only jammers, dampeners or disruptors spread over the most dangerous enemies. The CEO's own call always wins.
- Logistics ships repair whichever friend the enemy is shooting.
- Tacklers split the enemy ships between them.
- Since bundle 28, in fleet-commander duels each enemy tackle group is also hunted by one of the side's lighter combat groups (never the one guarding the logistics ships, never a side's only combat group), so enemy frigates no longer fly free all fight.
- When the commander dies, the fleet elects a new leader.

**Losses and support.**
- A member who loses a ship returns home in a pod after 15 minutes and places a replacement ship order, which the corporation fills from stock or builds.
- Ore buyback is always on. It pays miners for their ore from a wallet division the CEO picks.
- Ship replacement can repay losses, and larger claims wait for the CEO. It approves claims up to 10 million ISK automatically.
- Ship replacement is off until you turn it on.
- Moving headquarters makes members relocate over about three 15-minute periods.

**Developer commands are off.** `/corpmember add`, `pay`, `fund`, `stock`, `lose`, `haul`, `ladder seed`, `recruit pulse`, `sim money`, `sim risk` and `npcdebug` create members, ISK or items out of nothing. They are refused unless the owner sets `playerCorpDevCommandsEnabled`.

**Downtime.** Background earnings catch up for at most 4 hours, and only online time counts. Turning member money flow off stops income and tax, but members keep existing and training.

### What the server log shows about your members

Every ten minutes the server log gets one `[CorpActivity]` line per working member: what it did (mining, ratting or a mission with its agent and level, an industry job), where, the ore and quantity, the ISK and LP it earned, and the reason if it earned nothing. Members who did nothing are one line per corporation, `idle xN`, with an example reason. One batch shows at most 30 lines. A sale a corporation could not make is logged with the station, the hangar division and the trader's name.

## Compared with real EVE

**Same**
- Pilots have jobs, homes, suitable ships and skill needs, and supplies and losses matter.
- Mining, production, freight, patrols, raids, tackle and logistics are recognisable EVE roles.
- Player corporations can organise mining fleets, combat fleets and roams.

**Different**
- The population has fixed numbers per job and faction.
- Corporation members earn from background calculations for much of their work, not from flying every site.
- Each corporation sets its own career ladders with saved fittings and skill plans.
- Members do not buy ships: the corporation builds them and the member takes a real ship from the corporation hangar. Ships recorded for members before the Dynamic Corp update stay as records.

**Missing**
- **Autonomous corporations in the full sense.** No AI founds a new corporation, runs its politics or conquers space.
- **Human habits of the working population.** Corporation members keep online hours with evening peaks; the galaxy's working population does not. Nothing was found for one person flying several characters.

## Known gaps

- The corporation cannot haul its own goods by courier contract from an NPC station; it moves them as deliveries between its offices.
- Gas, reactions and moon goods are outside the corporation's industry plans.
- Members have no agent standings, so in practice only level 1 research agents work with them.
- A Mining Logistics step can be saved and is shown, but members on it get no Mining Logistics work.
- Idle ratting is a calculated result. Exploring and salvage are worked out without a visible ship unless a player is in the system.
- Old saves can keep earlier employers, so totals may not match the table above.

## Not confirmed

**Unverified:** the settings in any installed world and the complete visual recruitment and operations journey on the current base. Targeted server-restart and isolated-world checks cover the recovery and payout rules above; those checks do not establish every client interaction or population/performance case. Rearm has focused and small Native inventory-owner coverage; its ordinary managed-queue and graphical journey remain unverified.

## See also

- [Factions and territory](10-factions-and-territory.md)
- [Real EVE primer](00-EVE-Online-primer.md)
