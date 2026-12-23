# LU-Monitor

**It opens as the player Monitor.** Four tabs -- Market, Killmails, Atlas (the star map only) and
Sandbox options -- and nothing about what factions or AI pilots are doing. Everything below this
section is **Debug**, the full operator Monitor, reached from the **Debug mode** button in the
header. [The player Monitor](#the-player-monitor).

## The player Monitor

What `node panel.js` serves at `/` until somebody switches to Debug, and again after every
restart. `node panel.js --debug` starts in Debug.

Layout A (#561, owner 18 Nov): tabs along the top, a status pill (server online and how old the
last read is), a status line under the tabs saying what the open view shows, with **Refresh now**,
and a **Debug mode** button in the header. Dark only. Text scales with the window (about 15 px at
1366 wide, 20 px at 2560) and each view fills the window, scrolling inside its panels. Colours are
the shared sheet's (`app/playerTheme.css`): every text colour at least 4.5 : 1, sell sky blue and
buy orange (colour-blind safe, always also written), security with H / L / N after its number.

| Tab | Shows | Reads |
| --- | --- | --- |
| **Market** (Figma draft, 15 Dec 2026) | The game's Regional Market window. Left: Browse (the whole market-group tree, a level per opened group, from marketTree.json) and Quickbar (items you starred, kept in this browser), with a search. Right: Details (the item, Sellers over Buyers with Jumps, Quantity, Price, Location, buyers' Range and Min., ISK / jump and Expires in; NPC SEEDED tag on seed stock only, none on stock the Living Universe delivered; cheapest green, highest red) and Groups (every item in the group); Price History with 1M-MAX under the chart. The title menu picks a region or **New Eden** (every region, best 1,000 a side). **More Services**: Station View (a tab; a station name in a book opens it), Inventory Pricer and Fit Finder (WIP). Origin System sets where jumps count from. Character name, wallet and portrait in the corner. | `/api/player/market/tree?group=`, `/api/player/market/types?q=`, `/api/player/market/type?typeID=&regionID=` (0 = New Eden) and `/api/player/market/history` when an item is open, at most once a minute; `/api/player/character` once a minute |
| **Killmails** (#561) | Kills between players and LU pilots, and LU off-grid battles, newest first, 50 a page: when, kind (On grid / Off-grid battle, in words), system, ship lost, pilot, killed by (+ how many more pilots; the campaign for an off-grid battle), value (about for off-grid). Filter All / On grid / Off-grid battles with counts; a search over the page. A row opens the full killmail: fitting ring, items by slot and hold, values, attackers. An off-grid battle says damage and drops are not simulated and has no damage columns. No rats or other NPC kills. | `/api/player/killmails?kind=` every 30 s while open; `/api/player/killmail?id=` or `?ref=` once per opened kill |
| **Atlas** | Unchanged: stars by security, gates, region and system names; pan, zoom, click for name, security, region. No resources, fleets or claims. Zoom out stops just past the whole cluster; a drag can push it about 10% off screen (#544). | `/api/map`, once |
| **Sandbox options** | Cards: skill training speed, corporation recruitment rate (0.5x–10x slider), industry/science job speed, rat loot chance, new-player starting ISK, each with its value, presets or slider, a custom box (for non-sliders) and its allowed range. **LU features** (b26 #530) beside them: the outside-PR features' settings, each saying when a change applies. LU Corp's settings are read-only in the Debug drawer. | `/api/player/settings`, `/api/player/features`; each press posts one change |

**Debug: the header button.** Labelled **Debug mode**. It opens the page's own box, *Switch to Debug
mode?*, and only **Switch to Debug** posts `/api/mode`; the page reloads into the operator Monitor,
whose header has **Player view** to go back. **There is no password, by owner decision: the player
view is a view, not a security boundary**; anyone at the PC can press the button. A restart is the
player Monitor again.

**What player mode closes.** In player mode `panel.js` answers only the player page and its
reads (`/api/mode`, `/api/map`, `/api/systems`, `/api/player/*`, plus `/api/stations`, `/api/art` and the client-art images); every other route, including
`/api/map/traffic`, the ore/ice/gas overlay and every command, is 403 `PLAYER_MODE`. The bridge's
`/player/*` routes send no debug data whatever they are asked, and build each answer from a
fixed field list. The settings write and the mode switch need same-origin and a JSON body.

**Monitor UI v1: the server half (traded items, pruned tree, off-grid kills).** Contract for the
page: `internal-docs/reviewers/monitor/API-monitor-ui-v1-20261118.md`. Four player reads:

- `/api/player/market/items?regionID=&group=&q=&sort=&dir=&offset=&limit=` lists only items with
  at least one order in the region (best sell/buy, spread, units for sale and wanted). The game
  server reads the market program's per-region summary (`GetRegionBest`, the rows the game
  client's market window gets; no market-program change) once per region per minute; this process
  keeps it up to 30 s and never past the game server's own cache expiry, so a page sees data at
  most a minute old (4 regions, about 2 MB each), shares one in-flight read, and filters, sorts and
  pages it (`marketRegionView.js`), so the browser never gets the full list. Nothing polls.
  Sellers/buyers counts are not in that summary; the list gives units.
- `/api/player/market/tree?regionID=&full=1` is the market-group tree pruned to those items, each
  group with its count. `marketTree.json` missing: `available:false`, an empty tree, and the list
  still works ungrouped. Without `regionID` the route is the old one-level tree.
- `/api/player/killmails?kind=all|grid|offgrid` merges the grid kills with the recorded off-grid
  kills (`offgridKillView.js`) newest first, with counts for the filter. An off-grid row is pilot
  against pilot, shows the hull and fit value as an estimate, and the true attacker count.
- `/api/player/killmail?ref=` opens one off-grid kill in the grid killmail's shape plus `source`,
  `noDamageRecord`, `attackersShown`, `trimmed`: the whole fit shown destroyed, no damage and no
  drops (a paper fight). The recorder keeps 5,000 rows / 30 days; only fights after it was
  installed have a row.

The solo-split status block stays in the operator `/api/universe`; no player route carries it
(pinned by `server/tests/luMonitorUiV1.test.js`).

**Sandbox options refuse, never round.** A value outside the range is refused with the range in
the message and nothing is saved. Ranges are the config schema's (rat loot 0.5-5, starting ISK 0-1,000,000,000,000) with two
exceptions: skill training is 0.01-1000, the range its live control applies, and industry/science
time is 0.1-100 here only (Debug and the config file still take any value above 0).
An option fixed by an `EVEJS_*` variable or profile is shown locked.
[docs/SANDBOX-SETTINGS.md](../../docs/SANDBOX-SETTINGS.md).

**The AI pilot count is chosen for the next start.** The LU features list opens with *AI pilots
living in your world* (`livingUniversePopulationSize`): buttons for 5,000, 10,000, 15,000 and 20,000
pilots, badged *Applies at the next server start.* Under it is one line per size with the memory it
needs running and at start-up and the disk it writes per hour (5,000 measured, the rest marked
estimates); 15,000 and 20,000 are marked experimental, and a line turns red when its start-up memory
is over 70% of this computer's memory. After a start that changed the size, a *Last resize* line
counts the pilots added, or those that left and those still finishing their work. The choice is saved
to `evejs.config.x-eve.local.json`, which beats the shipped profile's 5,000, so only an `EVEJS_*`
variable locks it. Debug's LU features drawer has the same row with 1,000 to 4,000 as well and a
number box. [The resize](../../docs/living-universe/guide/11-ai-pilots-and-corporations.md#the-galaxys-population).

## Debug: the operator Monitor

Seven workspaces, each answering one question: **Atlas** (where), **Population** (who is out
there), **Economy** (what is being built), **Market** (who sells and buys what, where), **Conflict** (who is fighting whom), **My crews**
(what your hired crews are doing) and **Server** (what the world and the process are doing).
The switch at the top lists them; [Workspaces](#workspaces) below.

**My crews** is a window onto your hired industrial crews — who is on contract, where they
are, what is in their holds, how long they have left — and a drawer under them that hires the
next one. Tier 0 plus the hiring half of tier 1 of
[docs/LU-MONITOR.md](../../docs/LU-MONITOR.md).

**Population** is who is out there as tables you can page through: pilots, fleets,
corporations and the industrial workforce. **Economy** follows ore from the belt to a finished
hull one NPC corporation at a time. **Conflict** puts the fights under way, the hunts, the
hottest systems, every corporation's losses and the alliance war side by side. **Server** is
the whole cluster's counts, with the trend this page has watched them take, and the process
behind them. The **Atlas** is the same cluster as a picture — 5,485 stars and the gates between
them, with claims, bases, fleets and pilots as layers on top.

**One system, or one ship, is the inspector's.** Who else is in a solar system and what each
of them is doing (the old Local space tab) is a system's **Traffic** tab, and your own ship and
what you have locked is its **Grid** tab. One ship drawn the way the game draws it — hull in
the middle, slots around it, in the client's own art — is a pilot's **Fit** tab (the old Fitting
tab), for anything in the cluster.

**The Sandbox slides over whatever is open.** It is where **Spawn rats on my grid** and the
staged fleet battle live: they put hostile NPCs in front of you, which is how you find out
whether the fit or the escort wing you just paid for works. It opens from the header, and from
a system's **Spawn rats here** and the alliance war's **Stage a battle**.

**The bar under the switch says who the panel is acting as.** Which character, docked or in
space, where, how many contract slots are in use, and whether the in-server bridge is
reachable. Hiring and everything in the Sandbox act as that character; picking a different one
there changes both at once. The system it names opens in the inspector, on its Traffic tab.

**Every name opens the inspector.** A system, fleet, pilot, corporation, base, hunt or crew
named in any workspace opens in one column on the right, which stays put when you switch.
[The inspector](#the-inspector) below.

**The Sandbox and the Atlas's Author mode are the two places that change something**, with the
inspector's one teleport. Everything else reads. Every button in the Sandbox changes the running world and nothing on it is written to
disk; **Author mode** is the other way round — it writes one file into the tree and touches no
running world at all.

**Freeze holds every workspace.** The control beside the clock stops all polling, so a page you
are reading stays where it is: no row moving as you reach for it, no number changing
between reading it and saying it out loud, no screenshot catching two different polls.
**Refresh** does not obey it — it reads once and leaves the page frozen, because a frozen
page that ignored an explicit request to read would be a button that does nothing.

**Reading never writes, with one stated exception.** The game store is opened `mode=ro`, so you
can leave the panel open while you play, and the server does not need to be stopped or even
running. The exception is Author mode's **Save**, and it is deliberately narrow: one POST
route, one constant path — `server/src/space/npc/ambientTraffic/authored/startingMap.json` —
and nothing about that path comes from a request. [Author mode](#author-mode) below.

**Hiring goes through the server, not the database.** A crew's home station is
wherever you are docked, so `hire()` needs a live session and an external process does
not have one. The buttons post to a small service inside the server instead, which
resolves your character to its session and runs the same code `/hireling` runs. No
server, no hire buttons; everything else still works.

## Run it

```
LUMonitor.bat
```

or the same thing by hand:

```
node panel.js --open
```

**It reads the tree it lives in.** The default game store is resolved from where `panel.js`
sits — `<tree>/tools/lu-monitor/panel.js`, so `<tree>/_local/gameStore/gamestore.sqlite` —
which means a copy of this tree anywhere reads its own world, and no file here names a
particular tree. The startup banner prints the path it settled on.

To watch a different tree, pass one. `LUMonitor.bat` forwards every argument:

```
LUMonitor.bat --db "..\..\..\<other-tree>\_local\gameStore\gamestore.sqlite"
```

Then open <http://127.0.0.1:26050/>.

Port 26050 is clear of everything in `docs/RUNNING.md` (26000-26003, 40110/40111, 5222),
and it binds to loopback like the rest of the stack.

## Workspaces

**The switch at the top shows the seven workspaces** (Market, the order book, joined in b23). The eleven tabs they replaced are gone.
An old link naming one still lands where its content went:

| Old tab | Now |
| --- | --- |
| Crews | **My crews** |
| Pilots, Fitting's picker | **Population** → Pilots |
| Map, Territory's map, Fitting's map, Author | **Atlas** (Author is a mode of it) |
| Local space | the system inspector's **Traffic** and **Grid** tabs; a link lands on the Atlas |
| Fitting's ring, cargo and pilot card | the pilot inspector's **Fit**, **Cargo** and **Pilot** tabs; a link lands on Population |
| Industry | **Economy**, less its Losses view |
| Territory (Hunts), Alliances, Industry's Losses | **Conflict** |
| Universe | **Server** |
| Sandbox | the **Sandbox** slide-over |

**Only the workspace you are on polls.** It reads its routes while it is open and stops when you
leave it. The inspector's one open entity and the context bar poll on top of that, whichever
workspace is showing, and so do [the live layer](#the-live-layer)'s two: the activity feed's
`/api/events` (only what is newer than its last read), and the watchlist, which reuses whatever
the open workspace already read and otherwise asks each route it needs at most once per poll.

**The page opens on the Atlas.** The pulse in the header takes its time from whichever
workspace last read, so it does not depend on the landing page, and the page still reads the
contracts once at boot so My crews has its numbers before you open it.

**Each workspace says which half answered.** A source line under the switch says **live**,
**snapshot** or **down**, and how old the read is: Population, Economy, My crews and Server
each have a game-store half to fall back to, and Conflict and Market are live-only and say so.

**A link can name the workspace.** When you open an entity over any workspace but the Atlas, the
address bar reads `#/<type>/<id>[/<tab>]?ws=<workspace>`, and loading it opens that workspace with
the entity on top. `#/?ws=population` opens a workspace with nothing in the inspector. A `?ws=`
naming an old tab lands on its workspace; one naming nothing the page knows opens the Atlas and
says so.

## My crews

The old Crews tab, whole: the totals, a card per contract with its orders, and the hire drawer
under them. Three things are new.

- **The source line says which half answered.** The cards are the game store's contract rows,
  read off disk, so they survive a stopped server: the line says **snapshot**, when it was read,
  and how long before that the newest contract was written. Orders and hiring go through the
  bridge, and the line says whether it is **live** or **down**.
- **Orders that bind to your ship name it.** *Mine*, *haul* and *follow* bind to whatever the
  owner is flying when you press them, so the card names the owner and the system the bridge
  last saw them in. An owner who is not logged in has nothing to bind to, and the card says so.
  The card redraws when the hiring context lands, not only when the contracts are read.
- **On Atlas** opens the crew in the inspector and centres the Atlas on its system. It reads,
  so it is not drawn in the warning colour.

The system a crew is in, the one it is assigned to and the one it is heading to are links, as
they were.

## The hire buttons

Six rows, one per crew tier, each with the composition, the quoted price and a **Hire**
button. A row is greyed out with the reason in place of its price rather than failing when
you press it — *Dock to hire*, *At the 2 contract limit*, *Not permitted in highsec* — and
those reasons are recomputed every poll, so undocking greys them within five seconds. Below
them sit the legacy single miner and hauler hires, which disappear when the server has
`industrialMiningCrewsLegacyHiringEnabled` off.

**They live in a drawer under your crews, folded shut.** Collapsed, its one line still says
how many of your contract slots are in use and how many tiers this security band will sign —
or, when none of them will, the reason. Click the line to open it.

A hire prints the server's own reply, verbatim, along with the slash command it was
equivalent to. **Refusals are the game's wording, not this tool's** — the button calls
`executeIndustrialHirelingCommand()`, the same function `chatCommands.js` calls, so a
button and a slash command cannot drift apart. The panel duplicates none of the rules.

Pick which character you are hiring as from the context bar under the switch, when more than
one is logged in.

## The Sandbox

**A slide-over, not a workspace.** It opens over whatever is showing, from the **Sandbox**
button in the header, from a system's **Spawn rats here** in the inspector, and from the
alliance war's **Stage a battle** in Conflict; **Close** or Esc puts you back where you were.
Everything in it changes the running world and nothing in it is written to disk, so it is edged
in the warning colour.

**It names its target before anything can be pressed.** Every command here acts on the acting
character's grid, so the line at the top says whose grid, in which system. Opened from a system
that character is in, the target is that system. Opened from one they are not in, it says
nothing here can act there and to teleport first, rather than offering a target the command
cannot reach.

### Spawn rats on my grid

The first pane: seven faction rows, and three choices that apply to all of them.

| Choice | Options | What changes |
| --- | --- | --- |
| **How many** | 1, 3, 5, 10, 20, 50 | Hulls per press. |
| **Arrival** | Beside me, Warp in, Warp in and chase | `/npc`, `/npcw`, `/wnpc`. Beside me puts them ~20 km off; the other two warp them to you, the third with a propulsion override so they run you down. |
| **Grade** | Belt, Deadspace, Officer | Which of the faction's spawn pools is used. Officer hulls will kill most solo ships. |

The factions are the five pirate blocs, rogue drones, and a mixed pirate pool. **A grade a
faction has no pool for is greyed out with the reason on it** — rogue drones have no
officers — and so is every button while you are docked, because a spawn needs a grid to put
the hulls on. Both are recomputed every poll from the server's own NPC data, and a pool
that has no authored entries in this tree is never drawn at all.

**Warp arrivals cap at 25, beside-me at 50.** Ask for more than the delivery allows and the
number moves down to the largest one that fits, so the button always says what it will send.

Everything here is one slash command: the button prints the server's reply verbatim and the
command it was equivalent to, exactly as a hire does. Refusals — *You must be in space
before using /npc* — are `chatCommands.js`'s own wording. Spawns are transient: hostile on
arrival, never written to disk, and they shoot whatever is closest, your crews included.

**The Clear the field pane takes more than the spawner made.** `/npcclear` filters on entity type, not
on who spawned what, so clearing 250 km around you removes the belt rats and any ambient
Living Universe hostiles in range along with the ones you spawned. The system-wide one
takes the lot, and needs a second click to confirm. Everything it removes comes back on the
server's own schedule; CONCORD is never touched either way.

Below the rat clears sit two more rows: **wrecks and containers**, which run `/testclear` (within about
20 km) and `/sysjunkclear` (the whole system) instead of `/npcclear` — so they take wrecks
and containers, not NPCs, and a wreck spawned by `/wreck` or dropped by anything else in
range goes with them either way. The system-wide one arms on the first click like its rat
counterpart. Unlike the rat clears, these need no NPC catalog: they stay live even when a
tree has no spawn pool data loaded.

## The inspector

**Every name on the page opens one column on the right.** A system, a fleet, a pilot, a
corporation, a base, a hunt, one of your crews or a faction: click it in any workspace and the inspector
opens it, and every name inside the inspector opens the next thing. Fleet, member, fit,
corporation, base is a trail of clicks, not a search per step. The column sits beside the
workspaces rather than inside one, so switching leaves it where it is.

| Entity | Tabs | Reads |
| --- | --- | --- |
| system | Overview, Traffic, Activity, Gas sites, Grid | `/api/territory`, `/api/bots?system=`, `/api/fleets?all=1`, `/api/gas-sites?system=`, `/api/fit?characterID=` |
| fleet | Overview, Members, Route | `/api/fleets?all=1` |
| pilot | Fit, Cargo, Pilot | `/api/fitdetail?actorID=` |
| corporation | Overview, Fleets, Territory | `/api/industry`, `/api/fleets?corp=`, `/api/territory` |
| base | Overview | `/api/territory` |
| hunt | Ledger | `/api/territory` |
| crew | Overview, Orders | `/api/contracts` |
| faction | Overview, Corporations, Territory | `/api/territory` |

**It reads one route per poll.** Gas sites uses a targeted system resource read;
other tabs use the routes the workspaces already read. It reads only the route
behind the inspector tab you are on. The pilot's three tabs share
`/api/fitdetail` because `/api/pilots` cannot filter by actor, and the fit answer already
carries the corporation, job, fleet and route. There is no one-fleet route either:
`/api/fleets?all=1` is the same population walk the bridge already caches.

**Entities are keyed by the server's ID, never by name.** A ref is `<type>:<id>`. A base has no
ID on the wire, so its ID is `<stationID>-<corporationID>`: one corporation's office at one
station.

**Back, forward and the crumbs work like a browser's.** The history holds 50 entries, and each
remembers the tab you left it on, so going back to a pilot lands on their cargo if that is where
you were. **⤢** widens the column to 640 px, and the Fit tab adds the fitting ring beside the
slot list. **×** closes it and keeps the history.

**The crumbs are one row, each as wide as its name.** When they overflow it, the oldest fold into a
**…** menu, and a crumb in the menu goes back as far as one on the row would. Each crumb, and the
circle beside the title, carries an icon for its entity. A fleet wears its type's icon under the
Atlas's **Marker** setting: the drawn glyph, its lead hull's art or the EVE window icon. Systems,
pilots, corporations, bases, hunts, crews and factions each have a drawn icon of their own.

**The address bar is a link to what is open.** Opening an entity writes
`#/<type>/<id>[/<tab>][?ws=<workspace>]` into the URL, and loading that URL opens it again, over
the same workspace. The `?ws=` is left off on the Atlas, where the page opens anyway. A link the panel
cannot parse says why in a line under the context bar, and the page opens as it normally
does. A link to something that is no longer in the read, such as a fleet that has docked,
opens the column and says it is not there.

**There is one teleport, and it names who moves.** The action bar at the foot of the column
says which character it moves and where to. A working mining wing lands you on its belt rather
than at the gate. The refusal rules are the same for every entity: nobody logged in, a place
the read did not name, or already standing in the system with nothing further to aim at. It
posts `/api/teleport { characterID, systemID, anchorID, flightID }`, and it is the page's only
teleport. Anything that changes the world is drawn in the warning colour. **Spawn rats here**
only appears when the acting character is in that system, because rats spawn on that
character's grid, and it opens the [Sandbox](#the-sandbox) with that system as its target.

**The Atlas rings whatever is open.** The open entity's system gets a white ring on the
[Atlas](#atlas); a fleet's route is drawn under the stars, and a pilot or a fleet also rings
where it is heading and where it is based. The action bar offers **Show on Atlas** for anything
with a place, **Follow on Atlas** for a fleet (the camera re-centres each time the inspector's
own read of it lands, so following costs no request), and **Paint on Atlas** for a corporation
or a faction, which sets the Atlas's scope to it and turns its claim and bases on.

**A corporation's Territory tab is the old claim card.** Why its headquarters is where it is, a
registered headquarters the placement disagreed with, what a pirate holds against what it only
hunts, how many systems it holds and how many stations it was refused, and every base with the
permission it stands on: owned, a faction station, or hosted outside its empire. Its faction is a
link.

**A faction page is its cooperating corporations added up.** It is the runtime's operator
projection of each empire, carried on the `/api/territory` answer the page already reads, keyed by
the server's faction ID. **Overview** has the pilots and flights (available, committed, grounded),
the patrols, escorts, responses and returns, the pilots waiting for hulls, and the unserved systems
and unstaffed bases; **Corporations** lists its specialty corporations; **Territory** lists the
unserved systems and the bases with no flight, all as links. The counts are recorded deployments
and custody, not observed coverage, and exclude the industry workers; the page says both. A faction
has no place of its own, so there is no teleport. Faction names open it from a corporation's
Territory tab, a system's *Claimed by*, and the link under the Atlas's scope picker.

**The caveats travel with the content.** A virtual pilot's fit says it is the doctrine's. Hull
numbers say the fit could not be built. Hold sizes from the hull's catalogue say so. A working
mining wing says it has no hold yet. A convoy with no manifest is not reported as an empty
hold. The Traffic tab's snapshot gives its age and generation, and a fleet's route says exact
positions are a diagnostic. A doctrine that could not be fitted to its hull says it is a doctrine
bug, not a display one.

**A bridge that is down reads as down.** The column prints the bridge's error and "Nothing here
is zero; it is unread" rather than drawing a count. A read that lands and then drops keeps the
last numbers on screen with their age.

## The live layer

Three things sit over every workspace: the activity feed along the bottom, the watchlist under
the context bar, and **Find** (Ctrl K). None of them writes anything, and each subject in them is a
link into [the inspector](#the-inspector).

### The activity feed

What just happened, newest first: **losses**, **hunt** ledger steps, **fights** starting and ending, your
**crews** hired, delivering and changing, and the alliance **war**'s defence operations. The chips
narrow it to combat, hunts or crews, **Watched only** to rows naming something on the watchlist,
and **Hide** collapses it (remembered in `localStorage`).

It reads `/api/events`, a merge the server does at read time over records it already keeps with
a time on them. An ended fight is the conflict runtime's own resolved record (it keeps the last
250, for 30 days), placed at the moment it ended with the ships it cost. Nothing is recorded for the
feed, which is why two things are missing:

- **Flight state changes.** At five thousand pilots they would be most of every screenful.
- **Which order a crew was given.** A contract keeps one "last changed" time, so the row says
  *updated* with the state and order it is in now.

The first read asks for the ring's whole depth (500), so the Atlas's time bar has the activity
window to plot; every read after that asks only for what is newer. A stopped server keeps the rows
already on the page, with the status line saying **down** and how old they are: a feed that
emptied on a restart would hide exactly the losses that caused it.

### The watchlist

**Watch** in the inspector's head pins the open entity, up to twelve, in `localStorage` under
`luMonitor.watch`; a thirteenth is refused rather than quietly dropping the oldest. Each chip
opens its entity, **×** unpins it, and it says what the entity is doing now:

| Watched | Its chip reads | Red when |
| --- | --- | --- |
| a system | `/api/conflicts` | there is a fight in it, or a loss in it in the last 15 minutes |
| a fleet | `/api/fleets?all=1` | it is engaged, or lost a hull in the last 15 minutes |
| a crew | `/api/contracts` | it has lost a hull since it was pinned |
| a pilot, corporation, base or hunt | no route of its own | it is named in a loss in the last 15 minutes |

The losses come from the feed, which is polling anyway. The three routes are read **after** the
open workspace's poll, and a route the workspace read in that poll is reused rather than asked
again: Conflict open with a fleet watched costs nothing extra, and a watchlist of systems alone
costs `/api/conflicts` once per poll and nothing else.

### Find (Ctrl K)

Ctrl K (or **Find** in the header) opens one box that searches systems off the star map, fleets
off the last `/api/fleets` read, corporations off the names the fleet and territory reads carried,
and pilots on the server with `/api/pilots?q=<text>&limit=8`, sent once the typing pauses. Enter
opens the highlighted result; the arrows move. The top result carries its actions: **Teleport**
the acting character to its system (the inspector's one teleport, under its refusal rules),
**Spawn rats** there in the Sandbox, and **Watch** it. It adds no route.

## A system's Traffic tab (was Local space)

Open a system in the inspector and its **Traffic** tab lists every ambient flight in there as a
card: the corporation and faction, what the flight is doing, the pilots aboard with their hulls
and their career records, and where it calls home. Above the cards sit any fight in the system
and a row of counts — in space, real ships on grid, docked, pirates, gate camps, fights, and what
the pilots are doing.

**Your own system is one click away.** The context bar names the system the acting character is
in, and it opens on this tab. Any other system opens from wherever it is named, or from the
Atlas's **Find a system** box, which searches the names already in the page — so the tab keeps
working with nothing running at all. The busiest systems, which the old tab offered when nothing
was chosen, are on [Server](#server)'s road network card.

**The activity words are the server's, not this tool's.** `Mining`, `Camping a gate`,
`Hunting roamers`, `Fighting` and the rest are `resolveFlightAssignment`'s own
answers, reimplemented in `bots.js` with the branch order kept intact — a wing on a gank
(`Ganking`) outranks all others, an encounter
outranks a camp, a camp outranks the family's usual job. `bots.test.js` pins that order,
because it is the thing that would silently drift and put a believable but wrong word on
a card.

**Ganking** (#543; only with `livingUniverseGankEnabled` on, off by default) is a wing on a probe gank. In
Population the Doing cell shows its stage (Waiting out the timer, Scanning with probes, Engaging), the target
and the time left until it lands (`gank in M:SS`, hidden timer and scan together); here the card lists
Ganking (the band and probe kind), Target, Stage and Gank in.

Four things worth knowing about what you are looking at:

- **Almost nothing is a real ship.** Living Universe materializes a flight only when a
  player is on grid with it, capped at 180 hulls across the whole cluster against a
  population of 5,000. On the played world I measured 6 materialized flights out of 2,789.
  Cards for real ships get an accent stripe and an **on grid** badge; everything else says
  **virtual**. Nothing in the EVE client draws that distinction, which is the single most
  useful thing on the tab.
- **Docked pilots are the ones Local hides.** `resolveActorPresence` sets
  `localVisible: !docked`, so a docked flight is a real crew at a real station that the
  game deliberately keeps out of your Local. They are folded away at the bottom of the
  page, counted but out of the way.
- **These pilots have histories.** Trips completed and hulls lost are on the actor record,
  so a Badger on the Jita undock can tell you it has run 29 trips and been killed twice.
- **Fights show both sides.** An active encounter gets a red banner with the attacker and
  defender counts, and both flights' cards carry the same `LUC-` reference, so you can see
  who is shooting whom.

### It is a snapshot, and it says how old it is

**This is the one thing to understand about the tab.** Living Universe holds the population
in memory and writes it on an interval that scales with size — 5 s per thousand actors, so
**25 s at the shipped population of 5,000**, capped at 30 s
(`getPersistenceIntervalMs`). The tab reads what was written, not what the server is
thinking.

So the tab always states the snapshot's age and generation, and turns amber past a minute,
which is what a stopped or restarting server looks like from here.

And **nothing on this tab counts down.** A stale row's `nextTransitionAtMs` has usually
already fired in memory, so a ticking countdown would go negative and read as a bug rather
than as old data. The cards print `next step 4m ago` from a static read and leave it at
that. If you want live, that needs a bridge route — tier 2 in
[docs/BOT-PANEL.md](../../docs/BOT-PANEL.md).

### What it costs to read

A poll is one filtered scan of the flight rows plus an exact-key fetch of just the pilots in
that system. Measured against the played world's 196 MB store, 2,789 flights and 5,000
pilots:

| | Time |
| --- | ---: |
| A system read (Jita, 110 flights, 138 pilots) | 60 ms |
| The busiest-systems tally, whole population | 45 ms |

Pushing the system filter into SQLite with `json_extract` is what buys that; decoding all
2,789 flight rows in this process instead measured 140 ms. All of it lands in this process,
not on the server's 100 ms tick.

The guard on that filter matters more than it looks. `json_extract` **raises** on a
malformed row rather than returning null, and the exception takes down the whole query — so
one corrupt record used to read as an empty system. It is now wrapped in
`NOT json_valid(json) OR json_extract(...)`, an `OR` rather than an `AND` so the bad row
still comes back and gets reported instead of vanishing. `bots.test.js` has the test that
caught it.

### Where the buttons come from

The server side is `server/src/_secondary/luMonitor/server.js` — auto-discovered by
`secondaryServiceLoader.js`, **zero core file edits**. It binds `127.0.0.1:26051` and
serves these routes, plus the read-only ones the later views added (`/alliance`, `/universe`,
`/industry`, `/losses`, `/fitdetail`, `/pilots`, `/fleets`, `/conflicts`, `/territory`):

| Route | Does |
| --- | --- |
| `GET /health` | liveness, no auth |
| `GET /context` | the crew catalog, the rat catalog, the feature switches, and who is logged in |
| `GET /fit?characterID=` | your ship and every ship you have locked, slot by slot |
| `POST /hire` | `{characterID, crewTypeID}` or `{characterID, role}` |
| `POST /order` | `{characterID, contract, order}` — `mine`, `haul`, `follow`, `standby`, `home`, `withdraw` |
| `POST /dismiss` | `{characterID, contract}` — stands the crew down and archives the contract |
| `POST /rats` | `{characterID, poolID, amount, delivery}` — `beside`, `warp`, `chase` |
| `POST /ratclear` | `{characterID, scope}` — `grid` or `system` |
| `POST /wreckclear` | `{characterID, scope}` — `grid` or `system`, wrecks and containers via `/testclear`/`/sysjunkclear` |
| `POST /teleport` | `{characterID, systemID}` — moves that character to that system via `/solar` |

Every one of them turns into the slash command chat would run, so a button and a
`/hireling` line cannot drift apart. The rat routes go one level up and call
`executeChatCommand` itself, which keeps the in-space check, the spawn caps, the pool
resolver and every refusal message where they already live. **Dismissal is the only
irreversible one**: it destroys the hulls rather than storing them, and frees the contract
slot. The panel arms it on the first click and posts on the second, and does the same for
the system-wide rat clear.

**The chat-command routes read success off the message text, because there is nothing else.**
`executeChatCommand` answers every command with `{handled, message}` and no success flag,
unlike `executeIndustrialHirelingCommand`. Both spawns and the clear open their success
line with a verb no refusal in those handlers uses (`Spawned`/`Cleared`), and `/solar` opens
its with `Teleported to`; that verb is what decides the colour of the box. The message itself
is always passed through verbatim, so a wrong guess would mis-colour a reply and never
reword one. Each route brings its own predicate — a spawn's would call a refused jump a
success and the other way round.

Two things worth knowing before touching either rat route. `/npcw` and `/wnpc` **validate
the amount against 50 and then quote 25 in the refusal** — `MAX_NPC_WARP_COMMAND_SPAWN_COUNT`
is not the number the check uses — so the panel caps warp arrivals at 25 itself, on the
documented side of the discrepancy. And `/npcclear` **does not only remove command spawns**,
whatever `doc/CommandGuide.txt` says: `clearNpcControllersInSystem` walks every NPC
controller in scope and filters on entity type, not on origin.

On start it writes `_local/luMonitor/bridge.json` with its host, port and a fresh
random token, and deletes it on shutdown. That one file is both how the panel finds the
bridge and how it authenticates, and its absence is what "server not running" looks
like. `bridge.js` re-reads it on every call, so restarting the server does not mean
restarting the panel.

Set `EVEJS_LU_MONITOR_BRIDGE=0` to turn hiring off and leave the rest of the panel
alone. `EVEJS_LU_MONITOR_BRIDGE_PORT` moves the port.

**The bridge is found next to the game store, not next to the panel.**
`default_handshake_path` walks up from whatever `--db` resolved to, so the handshake it
looks for is always the one belonging to the tree being read. Watch another tree and the
hire buttons need *that* tree's server to have this service in it — until this branch
merges, that means hiring works against the tree this panel lives in and is dark against
the play tree.

### Three states, not two

A stopped server and a running server whose handshake has gone missing both leave the file
absent and both turn the hire buttons off, but they want opposite advice. So when the file
is absent the panel probes `/health` on port 26051, which needs no token precisely so it
can answer this:

| What it finds | What it says |
| --- | --- |
| handshake present | ready, and the port it will use |
| absent, nothing listening | the server is not running, or the bridge is switched off |
| absent, bridge answering | **restart the server** — the token was only ever written once |

That last case has no other cure. `writeHandshake` runs at listen and nowhere else, so a
bridge that is up without its file cannot be talked to again until it restarts. The startup
banner and the page both say so.

## A system's Grid tab: what the ship you have locked is fitted with

The system inspector's **Grid** tab is your own ship and every ship you have locked, module by
module: slot family, name, whether it is online, and the charge in it
if it has one. Empty slots are counted, so a half-fit crew hull reads as one at a glance.
Distance is surface to surface, the same number the client's target bar shows.

**Locked is the selection**, because it is the only one the server has a word for. There is
no click-to-select here — the route reads `getTargets(session)`, which is exactly what your
target bar draws from, so what the panel lists is what is on your screen and nothing else.

Two things this card cannot do:

- **It goes quiet when the server does.** The Traffic tab beside it falls back to the game
  store; a fit does not exist there. It lives on a live entity in a scene, so a stopped
  server means no card, and being docked means no card either. A crew that is still virtual
  — travelling, or in a system with no player in it — has a doctrine but no modules.
- **It is not a mechanic.** This is the whole fit, with no scan, no `shipScanResistance`
  roll and no module needed. The in-game way to learn the same thing is a **Ship Scanner
  I/II**, which is implemented (`space/modules/scannerModuleRuntime.js`, effect 46
  `shipScan`) and answers into the client's own scan window — it honours resistance, so it
  shows less. There is no slash command that prints a fitting. If this panel is ever put in
  front of players, `GET /fit` is the route to take away.

It is the acting character's grid wherever it is opened from, so opened on a system that
character is not in, the tab says whose grid it is showing and where.

It reads players and NPCs the same way, from two sources: anything with a real ship item
goes through `listFittedItemsForLocation`, and native NPCs — which have no inventory rows at
all — go through `npcEquipment`. So a Guristas rat you just spawned lists its launchers and
its missiles.

## A pilot's Fit, Cargo and Pilot tabs (was Fitting)

Open a pilot in the inspector and its **Fit** tab is the slot list with the ship's align, warp
and speed; **⤢** widens the column to 640 px and draws the same fit the way the game draws it:
the hull in the middle and its slots in arcs around it, in the client's own art. Module icons,
the 512 px ship render and CCP's slot frames all come off your own copy of the EVE client's
shared cache — nothing is downloaded and nothing is redrawn. **Cargo** is every hold with what is
in it, and **Pilot** is who is flying it: the job, the destination, the corporation, the hull and
the name on it, and whether any of it is a real hull yet.

**Any pilot in the cluster opens here**, from Population's Pilots view, a fleet's member list, a
system's Traffic cards, a loss in Conflict or a delivery in Economy. Almost all of them are
virtual — the materialization cap is a couple of hundred — so what comes back is **the
doctrine's fit: what would materialise if you warped to them.** The tab says which of the two it
is rather than letting them blur together.

**Where the pilot is lives on the Atlas.** **Show on Atlas** in the action bar rings where it is,
where it is heading and where it is based, and draws the route it is flying.

**The picker is Population's Pilots view.** The Fitting tab's search and its role, hull,
corporation and cargo filters are the Pilots view's, applied on the server before the cap, and
[Population](#pilots) says what each means — including why **Cargo** means the manifest rather
than the hold.

### What the card says about a virtual pilot

Three consequences of reading a virtual pilot, all of them printed on the page rather than
left to be discovered:

- **The fit is per-doctrine, not per-pilot.** Every pilot flying the same loadout shows an
  identical one, because that is what would appear. No module damage, no offline state, no
  half-burnt ammo — none of those exist until an actor is materialized.
- **A materialized pilot takes the live path instead** and gets the true fit for free. That
  is the one case where the two answers differ, and the live one wins.
- **Cargo only exists for a pilot with a job.** A hauler mid-run carries a real freight
  manifest and a miner carries the ore it has cut this cycle; both show, typeIDs and all. A
  roaming combat pilot has no cargo ledger, so the readout is *no manifest* — not an empty
  hold, which would claim we had looked inside a ship that does not exist yet.

**Cargo for a live ship is every hold, not one number.** A Miasmos has 1,360 m³ of general
cargo and a 63,000 m³ ore hold and a unit cannot be split between them, so the holds are
listed separately with their own bars. Capacity comes off the **fitted** attribute map
wherever there is a real ship item to build one from, so expanders and rigs count; where
there is not — a native NPC hull, which has no inventory rows at all — it falls back to the
hull's catalogue figure and **says so on the card.**

**The Pilot tab is the pilot, not the ship.** Job, duty family, current system, destination,
corporation, faction, role, what it is doing, hull, class, the name on the hull, doctrine and
loadout. The destination is the
end of the route the flight is currently pointed at, so it flips at the turn rather than
going stale halfway home; a pilot with no route — a roamer, or one between assignments — has
**no** destination rather than being credited with the system it happens to be sitting in,
and one parked on its own endpoint says *arrived*.

Like the Grid tab, this needs the server running: a fit lives on an entity or on
a doctrine resolved inside the running process, and neither is in the game store.

### Teleport me here

**The action bar's teleport moves you to the pilot.** Reading a doctrine's fit off a pilot four
regions away usually ends in wanting to go and look at the ship, so the pilot's action bar offers
the inspector's one teleport: it names the character the **context bar** acts as, and the system
the pilot is in. It posts `POST /teleport { characterID, systemID, anchorID, flightID }`, which
runs **`/solar <systemID>`** as that character; everything that decides what happens is the
command's, and its wording is printed verbatim beside the slash command it was equivalent to.
Like `/solar` in chat it does not count toward the pilot's jump goal, and like every other button
here it is **not** GM-gated — if the panel is ever handed to players, this is the second route to
gate after `/fitdetail`.

The system goes over the wire as an **ID, not a name**. Three reasons the button greys out, each
also enforced by the command itself: *nobody is logged in*, *where this is is unknown*, and
*already in this system*. [The inspector](#the-inspector) has the rules for every entity.

### The art is optional, and its absence is not a failure

The icons are the client's own and live nowhere else, so they need the shared cache — which
lives outside the repository, at `EVEJS_CLIENT_PATH`, and is not in git. Without it the ring
draws exactly the same layout in **names**, and the widened Fit tab and Economy's footnote say
what is missing.

`LUMonitor.bat` builds `icons.json` on first run, the same way it builds `names.json`. By
hand:

```
node build_icons.js icons.json
node build_icons.js icons.json --client <the client shared cache>
```

It finds the cache from `--client`, then `EVEJS_CLIENT_PATH` (which
`tools/ClientSETUP/scripts/EvEJSConfig.bat` already sets for the launcher), then the stock
install location. `panel.js --client <path>` overrides it at serve time.

The build is a 150 MB parse of `types.jsonl` and takes under a second. It resolves four
lookups so the panel does none of them at runtime:

| Kind | Chain |
| --- | --- |
| Modules, charges, ore | `types.jsonl` `iconID` → `icons.jsonl` → `tq/resfileindex.txt` → `ResFiles/<shard>/<hash>` |
| Ships | `types.jsonl` `graphicID` → `graphics.jsonl` `iconFolder` → `<folder>/<graphicID>_64.png` and `_512.jpg`, then the same resfile hop |
| Chrome | a named list of `res:/ui/texture/classes/{fitting,shipui}/…` and `res:/ui/texture/windowicons/…`, resolved the same way |

On client build 3396210 that is 36,522 icons, 14,569 ship renders and 82 chrome textures, in
a 3.2 MB cache. The chrome half is the fitting ring's own art plus the eleven window icons
the territory map's marker styles draw, which are cached under a `windowicons/` prefix
because they come from a different res path than everything else in that list. The resfiles are stored **uncompressed** — the bytes on disk start with the
PNG or JPEG magic — so serving one is a read and a content-type sniff. Their names contain
their own content hash, which is why the art routes send `Cache-Control: immutable`: a
fitting ring is fifty images and the inspector repolls every few seconds.

**Rebuild it when the client build changes.** `build_icons.js` warns by name about any
chrome texture a new build renamed, because a ring missing one draws slightly wrong rather
than breaking — the failure nobody notices.

## Population

Who is out there, one table per question. The segmented control at the top switches between
**Pilots**, **Fleets**, **Corporations**, **Doctrines** and **Workforce**, and the line beside it says which
half answered and how old the read is. Every row opens its entity in
[the inspector](#the-inspector), and the corporation, system and fleet cells inside a row open
theirs. Only the view showing polls, and only its own route:

| View | Reads | Filtered |
| --- | --- | --- |
| Pilots | `/api/pilots`, plus `/api/pilots/systems` for the histogram | on the server, before the cap |
| Fleets | `/api/fleets?all=1`, or `?corp=` when scoped to one | corporation on the server; family, state, where, hull count and cargo worth on the page, over a complete answer |
| Corporations | `/api/industry` | search on the page, over a complete answer |
| Doctrines | `/api/doctrines`, at most every 30 s | search and lint on the page, over a complete answer |
| Workforce | `/api/pilots?role=Manufacturer` | on the server, before the cap |

### Pilots

Every ambient pilot in the cluster as one table, a hundred rows at a time: who they are and
who they fly for, the hull with its group, where they are and where that leg ends, what
they are out doing, what the ship can actually carry and how fast it aligns and warps, and
whether any of it is a real hull.

Search matches a pilot's name, the hull's own name and the corporation alike; the system box
takes a name or an ID; role, hull group, corporation and presence are dropdowns built
from whatever the search matched; **Cargo** narrows to ships carrying a manifest; and **Cover**
narrows to pilots waiting for cover. **Uncovered means the protection layer is tracking the
flight and no escort is on station**: the same two tests the territory read's protection list
uses, so the two agree. A flight that never asked for cover is not uncovered; it is not in the
question.
**Cargo means the manifest, not the hold.** A hauler on a freight job and a miner mid-cycle are
carrying; everything else has holds with nothing recorded in them. It is read off the same two
ledgers the Cargo tab draws from — the flight's freight job and the actor's ore hold — so the
answer does not change when a pilot materializes. Loot a real ship picked up off a wreck is in its
hold and not in the ledger, and this will not count it. A server older than the filter ignores
it and hands back the whole list, and the view says so.

**Module** (#544) finds ships whose fit carries a module: type part of its name, not case sensitive
("warp scrambler" finds Warp Scrambler I and II). A virtual pilot is matched on its doctrine's loadout, a
real ship also on what it actually has fitted. It combines with every other filter and the region bars, is
kept by **Save these filters**, and is greyed out in Workforce, where a member has no fit.

**Every filter is applied on the server, before the cap**, so "any miners?" is answered
against all 5,000 pilots rather than against the hundred that happened to come back. Clicking
a row opens that pilot in [the inspector](#the-inspector); the corporation, system and
destination in a row open theirs, and the **Doing** cell opens the fleet the pilot flies in.

**Ship can** is the *fitted* ship, not the hull row. Every doctrine in the registry differs
from its own catalogue hull — the median by 48% on align time, purely because the pilot's
skills are on the fit and not on the hull — so a row that printed the hull would be wrong on
every ship in the cluster. A pilot whose fit could not be built shows the hull's numbers in
amber rather than passing them off as the fit, and a special hold is printed beside general
cargo because a Miasmos carries 550 m³ of the first and 63,000 m³ of the second.

**Paging is the server's.** It holds the sorted match set, so page two continues page one
rather than being a differently-ordered hundred, and because it reports how many pages there
are, Next stops at the last one instead of walking off into an empty table.

Live-only: a pilot and the fit behind it live in the running server's memory and nowhere on
disk. With the server stopped the source line says **down**, the last page stays on screen with
its age while the filters are unchanged, and the Server workspace is the one that falls back to
the snapshot.

**Where these are, by region.** A histogram over the table rolls the matched pilots up into
regions with the page's own star map. It reads `/api/pilots/systems`, which walks the whole
matched set, so it is read when its filters change or once a minute rather than on every poll,
and it says how old it is. That route knows the role, hull, corporation, cargo and module filters and
nothing else; when the search box, a system or a presence is set, the histogram says it
counted without them. **Clicking a region's bar filters the table to that region**, on the
server (`region=`, the SDE's region ID), and lists the region's systems for narrowing to one;
**Every region** or the same bar again clears it. The histogram itself is never narrowed by the
region it is picking from. **Show on Atlas** paints the matched role on the Atlas as the live
population fill, and scopes it to the filtered corporation.

**Saved filters.** *On grid now* (presence: real ships), *Carrying cargo*, *Uncovered pilots*
and *Convoys over 1 B* are built in; the last opens Fleets with its cargo floor at a billion.
**Save these filters** keeps the search, module, system, region and dropdowns in this browser's
`localStorage` under a name made from them, up to 20; **×** forgets one.

### Fleets

Every fleet out, one row each: its label and ID, the corporation, the family, the state, where
it is and where it is heading, how many hulls, what its cargo is worth and what it is doing.
`/api/fleets` is not capped, so the corporation filter goes to the server (a corporation's fleets
are one corporation's walk) and family, state, place (a system or region name), minimum hull count
and **cargo worth at least** narrow the answer on the page without another request. The cargo floor
is kept in `localStorage`, because "convoys over a billion" is a standing question. A docked flight with no mission is a berth, not
a fleet, and is not listed.

### Corporations

The `/api/industry` summary rows, biggest producer first: headquarters, stations, how supplied
their stations are, jobs running and stalled, what they built in the last day, replacement
cover and losses. This is the one Population view with a snapshot half: with the server
stopped the rows come off the game store and the source line says **snapshot** and how old.
Economy is where the chain behind each number is.

### Doctrines

Every doctrine the tree authors, across its six catalogs, with its hull, the hull's class, the
pilots flying it and two lint rules the server runs over each fit:

- **Weapon size against hull class.** A cruiser carrying small turrets, the "frigate guns"
  bug that has shipped twice, is flagged with the module names. The size is the weapon's
  `chargeSize` and the class the hull's group, read from reference data; the table is the one
  `tools/doctrine-fit/reviewPackageFits.js` uses. A hull with no weapon expectation (a barge, an
  industrial) is not flagged.
- **Hull numbers only.** A fit the dogma engine could not build falls back to the hull's own
  speed and align, with the reason.

**Neither rule replaces `validateDoctrine`**, which proves a fit is legal; these flag a legal fit
that is probably not the one meant. See [docs/SHIP-DOCTRINES.md](../../docs/SHIP-DOCTRINES.md).

**Pilots is who flies it now.** The bridge tallies each actor's doctrine in one walk of the
flights, at most once per five seconds and only while something asks for `/api/doctrines`. A zero
is a real zero; when the population is not loaded or cannot be walked, the column says "not
counted" and the note says why, rather than printing a zero. **A row opens a pilot flying it**: the
click asks `/api/pilots` for up to 250 pilots in that hull and opens the first whose doctrine it is,
or says nobody among them flies it.

The server walks the catalogs once per run (in chunks, so the walk never stalls a tick) and keeps
the list until restart. The counts change with every loss, so the page re-reads the route at most
every 30 seconds while the view is open, not on every poll.

### Workforce

The Manufacturer role, which used to be a choice on the old Pilots tab's Role dropdown. An
industrialist has no ship, so its row swaps the three ship columns for station and slots,
activity and product, and the number of lines held; the Presence slot filters by activity.
Its policy line comes off the same answer: how many manufacturers the identity join found,
how many economy rows it read, how many legacy rows still wait to be joined to a manufacturer,
and which R&D skill-policy revisions the page's rows carry.

## Server

The whole cluster on one page, and the process running it. This was the Universe tab. Named
bands, in the order you would read them: nine **Population** tiles — pilots, flights, real ships,
virtual, in space, docked, busy systems, fights, pirates — then **Subsystems**, the settings
drawer, **the road network**, **what the cluster is doing**, the faction role allocation, and
last, at half the type, what the **server process** is costing in memory.

**Each population tile draws the trend this page has watched.** The server keeps no history of
its counts, so the page keeps its own: one sample per `/api/universe` read, the newest 120,
which at the shipped five-second poll is ten minutes. Only Server polls that route, so the line
has gaps where you were elsewhere, and the band says the trend is this page's, kept only while it
is open. One read is not a trend, so nothing is drawn until there are two.

**Real ships against virtual is the tile to read first.** Only a materialized hull is a ship you
can shoot; everyone else in your Local is a virtual pilot doing real work. On the played world that
is 6 of 2,789. Nothing in the EVE client answers it.

This workspace **reads live and falls back to disk in the same view**,
so every band carries its own *live* or *snapshot* pill. The bar at the top says *live from the
server* or *game store snapshot* and gives the snapshot's age either way — the activity chips come
off disk even when everything above them is live, because the stored row is the only place a
flight's *job* is written, and that band says so. With the
server stopped the counts still work and the health, memory and settings sections say why they are
missing rather than showing zeros.

### The road network: counts, and a few names

How many routes exist, how many systems and gate legs they cover, how many pilots are on one and
how many are off the network altogether — then the five busiest routes, the five systems with
the most somebody heading for them, and the five busiest systems in the population snapshot.
**Every system named on the card opens in the inspector.** The routes themselves are drawn on
the Atlas: the card's **Traffic preset** button opens it with flow per gate, so this card keeps
the counts rather than the tables it used to.

**Where they are heading is not where they are.** A hauler four jumps out of Jita counts in
Jita's inbound, which is the number a player is actually asking. A flight sitting on its own
endpoint has arrived rather than being on the way, and the row separates the two, so a hub does
not read as permanently inbound.

Two halves, deliberately apart. The topology is what the world was built with and survives
an empty population: a world that has not spawned yet still has its roads, and reporting
zero routes would read as a broken network rather than an unbuilt population. The traffic is
this second's. **Off the network** is roamers and flights between assignments — a handful is
normal, and more of them than there are travellers means the planner is behind.

Live-only, and said so rather than zeroed with the server down. Every stored flight names a
route, so the traffic could be counted off disk, but the network those names point at is
built at boot and never written — reporting the travellers without the roads would be worse
than reporting neither. The busiest systems are the exception: they come off the population
snapshot, are pilled **snapshot**, and still draw with the server stopped.

### LU missions rows (mission builder v1)

Live only, in the Subsystems band. `/api/universe` carries `luMissions` (the missions framework's
`stats()`; `mergeUniverse` forwards it, null while the service is off). Rows drawn: one for the
framework (offers, offer faults, unavailable; red on any offer fault), one with the boot counts
(`boot.combat`, `boot.mining`, `boot.stationCourier`, `boot.retired`, the numbers on the
`[LuMissions] enabled` line), and one per generator that reports `registered`:
`generators.<kind> = { registered, offers, offerFaults, unavailable, enabled, setting, accepted, completed, quits }`
(accepted/completed/quits are per-process lower bounds); a kind with boot content but no generator shows a
"generator off" row. Every field is optional; an absent one is left out rather than shown as zero. Numbers only, operator only.
`mergeUniverse` also forwards `incursionAvoid` and `population.soloSplit`, which it used to drop.

### The settings change the running world

| Setting | What it does | Cost |
| --- | --- | --- |
| Corporation recruitment (slider) | Multiplies how fast NPC pilots apply to join player corporations (0.5x to 10x in 0.5x steps; default 1x). Lives in **Sandbox** alongside Skill training speed; writes `playerCorpRecruitmentRate` in `config/xeve.json` | Immediate |
| Ambient population | Re-plans the population, exactly as `/population load <n>` does: 1,000 to 5,000 in steps of 1,000, or 10,000, 15,000 or 20,000. Raising adds pilots now; a lower count is refused (*Lower pilot counts apply at the next server start: choose it on the pilot count card.*) | Seconds, longer above 5,000, where the server needs much more memory. Busy and materialized flights are kept; the living economy is preserved |
| Real ships at once | The cap on physical hulls cluster-wide | Immediate. Raising it costs tick time in busy systems |
| Hostile gate camps | Whether pirates roam and camp | Immediate |
| Skill training speed | Multiplier 0.01 to 1000x; keeps earned skill points (in **Sandbox**) | Live |

The settings are a drawer, like hiring: it is the one control surface on a page of readouts, and
its collapsed line says how many values you have changed but not saved. Each control carries its
own note as a hover dot. Apply is disabled until something is actually different, and a save
reports the server's own wording for each change. Two things to know before pressing it:

- **The last two write `config/xeve.json`**, which is a tracked file, so a save is a working-tree
  change. Population is not a config write at all — the key behind it is read when the server
  starts, so writing it here would look like it had worked and change nothing until a restart. The
  player Sandbox's pilot count card is where it is written, for the next start.
- **A control marked *shadowed* will not take.** An `EVEJS_*` env var or an x-eve profile beats
  anything written to the config file, and the label names whichever it is. The value would be
  written and then ignored.

If two panels are open, or somebody runs `/population load` while yours is up, the save is refused
with *These settings changed since the page read them* and the controls redraw from the server. The
guard is a hash of the current values rather than a counter, so it notices a change made from chat
just as readily as one made from the other page.

**Polling this workspace is cheap; the thing behind it is not.** `getStatus()` walks every actor and
every flight on the tick thread, so the bridge caches the walk for five seconds and the page says
how old the copy it drew is. Refreshing faster than that gets the same walk, not another one.

## Economy

**Ore goes in somewhere and hulls come out somewhere.** This workspace is the line between them,
one NPC corporation at a time — because a corporation is the unit that owns the station, holds
the stock, installs the job and issues the replacement hull. It was the Industry tab, less its
Losses view: losses are combat first, so every corporation's are in [Conflict](#conflict), and
Shortfalls links to one corporation's there.

Across the top is the whole cluster's chain in the chain's own order — **ore in, refined, held, on
the line, built, pilots uncovered** — with the joints drawn, because each number is downstream of the
one to its left. Under it, one line saying what the strip does not carry and how old each cached
figure is.

Down the left is **every corporation, and it is the navigation.** One row each: stations owned, how
well supplied it is, jobs building now, and how many of its own pilots it could not currently
re-ship. Filter by corporation or system name, sort by any of six columns; both happen in the browser
over rows already on screen, so neither costs a request. The workspace opens on the biggest producer.

The rest is **one view at a time**, all of them that corporation's, each button carrying its own
count so nothing is hidden silently:

- **Overview** — the corporation in six numbers, the stock it is deepest in, and the gaps. Each panel
  is titled after the view it leads to.
- **Gather** — ore by type with what is still waiting on a pulse to be credited, and the recent
  deliveries beside it naming the pilots who flew each one, their fleet and their corporation, all
  of them links.
- **Stock** — materials it can spend on the left, products its factories have finished on the right,
  each against the target the station is meant to hold.
- **Factory** — the client's own industry window, in the panel's palette: **Blueprints, Facilities
  and Jobs** behind one strip of filters. Blueprints is the corporation's library the way the
  client's blueprint window shows yours — art, ME and TE with a bar under each, runs remaining,
  the activity tiles with the one it is inside lit amber — except that the bar is progress to the
  research target the economy is actually grinding toward, and an original the economy *invented*
  (most of them; only 13 corporations hold real ones) is dimmed and says "assumed". Jobs leads with
  the client's countdown-over-bar status cell; a job with no material reads "stalled" in amber and
  one past its finish time reads overdue in red, because neither is honestly 31% done. Facilities
  is the jobs grouped by station with the system's security beside each. Everything in the strip
  narrows the list under it and asks the server nothing.
- **Shortfalls** — which hulls, modules and rounds it is short of for its own pilots, and the losses
  still waiting for a hull. **Its losses in Conflict** opens the Conflict loss list narrowed to this
  corporation, each loss joined to the demand it raised.
- **Compare** — the ten-column table across every corporation, for when the question really is a
  comparison. Clicking a row there picks it, exactly as the rail does; clicking the corporation's
  name opens it in the inspector instead.

Switching view asks the server nothing: one corporation's detail arrives whole, and the views are
ways of drawing it.

**Every row that names an item draws it,** in the client's own art — the same `icon/<typeID>` route
the fitting ring uses. With no client shared cache the icons are simply not drawn and the tables are
the list of names they always were, so nothing here depends on having built `icons.json`.

Like the Atlas, this one **pins the viewport**: the rail scrolls, the view scrolls, and the page
does not.

**The source line says which half answered.** Live from the server, with how old the server's
cached copy is; or the game store's snapshot, with its age, and the one thing a snapshot cannot
carry: station stock is the market daemon's ledger and is never written to the game store, so
held and target figures are blank rather than zero. The head's pill says the same, where it used
to say *live* whatever had answered. Two other caveats it puts on its own footnote line: a **warming stock cache** reports zero for stock it has not read
yet, and the **replacement audit** is up to a minute old, because it walks every pilot's whole
requirement package and must not be driven by a five-second poll.

**Polling it is cheap; the walk behind it is not.** Measured on a generated world — 1,684 stations
across 168 corporations — the projection is about 44 ms on the tick thread, so the bridge caches it
for five seconds and says how old the copy you are looking at is. One corporation's detail is a
second request rather than part of the poll, because every station's stock for every owner is
thousands of rows.

## Market

The order book, read-only: faction orders (each faction's open station sells, open station buys and
standing procurement bids) and phantom bids (the system-funded buy orders), with region, system,
station, item, side, price, volume left of entered, and age. Filters: region (name or ID), station
ID, item type IDs, side and, in Debug, owner kind. Sort by location, price, volume or age.

**Who posted an order is Debug data.** With **Debug** ticked (the default on this operator panel)
the server sends the two kinds as separate tables with owner, faction, order ID or phantom cycle
and state, plus the **faction order-ID range** (first and last daemon order ID, open and retained).
Unticked, it sends one list with none of that, the way the in-game market browser shows orders.
The server decides whether Debug may be sent at all (`EVEJS_LU_MONITOR_MARKET_DEBUG=0` refuses it,
and then `debug=1` in a URL changes nothing); the player Monitor no longer reads this list
(bundle 29): its Market reads traded items and one item's book through `/api/player/market/items` and
`/api/player/market/type`, which never send debug data (the game server's `/player/market/orders` is kept, unused by the panel). Unticked, rows carry no age (phantom
bids have none, so age would name them), and the spot check answers only when the server allows
debug.

**Browse items** (#531): the market-group tree (from `marketTree.json`, built by `build_market_tree.js` from the SDE) and a name search; pick an item and a region for its sellers and buyers, as the game's market window lists them, or **All regions** for every region's best sell and buy. The item header card shows best prices, spread, quantities, base price and volume; tables sort by column and filter by station or system, with a depth bar per row; the last ten items are listed under the search, and the player page's address (`#item=...&region=...`) reopens an item. Debug adds source, owner and order ID. **Price history** (switch `luMonitorMarketHistoryEnabled`, on by default since b30) charts the item's daily price and volume, all regions together.

**Load a station** (b26): type a station name (suggestions come from `names.json`, so they work
with the server down), press **Load**, and the Station card lists every sell and buy order there
and the NPC shop's stock, with an item filter. With Debug ticked each row also shows its source,
owner, order ID and issue time. The read is on request only and kept a minute; when the market
cannot be read the card says why instead of showing an empty station. The player Monitor has the
same view under its Market tab, without the Debug columns.

**Phantom bids need a region or a station.** They live only in the market daemon, about 87,000
rows world-wide, so the tab reads one daemon page (100 rows) for the chosen region or station,
with **Next** for the following page. A filtered page can be shorter than 100.

**The shop stock spot check** compares the economy's cached stock at one station with the market
daemon's own answer for up to 25 goods and marks each match, difference or missing row. It runs
only when you press **Check**.

What it costs, and why: [docs/LU-MONITOR.md § The Market workspace](../../docs/LU-MONITOR.md#the-market-workspace-reads-the-order-book).

## Atlas

New Eden at three zooms: **70 regions, 799 constellations, 5,485 stars and the 6,989 gates between
them.** Drag to pan, scroll to zoom, hover anything to name it, click a star, a fleet badge or a
base to open it in the inspector, or a region to fall into it. The Server workspace answers "what
is the cluster doing" as a column of numbers; this answers the same question in the only form where
*the hostiles are all in one corner of Molden Heath* is one glance.

**Zoom and pan stop at the cluster's edges** (#544). Zooming out stops at 1.02 times the scale where the
whole cluster fits (`MAP_MIN_SCALE_FACTOR`), and a drag or wheel pan can push the cluster at most a tenth
of the stage off screen (`MAP_PAN_MARGIN` 0.1). Moves the page makes itself, such as jumping to a system
or a fleet, use a looser bound (`clampFree`), so a system at the map's edge can still be centred. The
player Atlas (`app/player.js`) uses the same zoom and pan limits.

**It is the one map on the panel.** The Map tab, the Territory tab's map view, the map beside the
Fitting ring and the Author tab were four stages over one cluster, each with its own bar, key and
pinned card. They are one stage now. What each was for is a **layer** in the panel on the left,
and what each looked like is a **preset**.

### Layers, and what each one reads

**A layer is a request.** Turning one off drops its read from the next poll, and turning one on
asks for it at once rather than five seconds later.

| Layer | Draws | Reads |
| --- | --- | --- |
| **Fill** | The colour of the stars: security, recent activity, undocked density, the traffic snapshot's pilots, hostiles, gate camps, fights or real hulls, or a live count of one role in space | Security and activity read nothing extra. Undocked density is one `/api/pilots/systems` walk per corporation in scope. The snapshot fills are `/api/map/traffic`, and *Fights* adds `/api/conflicts`. A live role is `/api/pilots/systems?role=` |
| **Names** | By zoom (the stock labels), bases only, every system, or none | — |
| **Territory claims** | Each corporation's operating areas, or one border per faction; stars outside the claim are dimmed while the claim is drawn | `/api/territory` |
| **Pirate hunting grounds** | The lowsec a pirate raids, dashed, apart from the nullsec it holds | `/api/territory` |
| **Bases & HQs** | Base badges, supply routes, the registered-HQ marker, base names, and a crest on a region tile | `/api/territory` |
| **Fleets**, with **Routes** and **Flow per gate** | One badge per fleet with its job, state and heading; the gate route it is flying; or one thin line per gate, wider with volume, with one arrow for the way most fleets went and the count on hover. Under them, one switch per fleet type (see below) | `/api/fleets` per corporation in scope, or one `all=1` walk for every faction |
| **Ore & moon goo** | Which lowsec carries the advanced ore and the moon ore, and which does not | `/api/territory/resources`, once per page |
| **Activity heat** | A halo per system in proportion to its recorded activity weight | `/api/territory` |
| **You & your crews** | The amber ring on your pilot, and a ring where each crew on contract is | `/api/contracts` |
| **Hull pips (exact positions)** | One pip per hull in no fleet, filled for a real hull and hollow for a virtual position | `/api/pilots/systems` per corporation; not drawn for every faction at once |

The base stage is the star map and the client art, once per page, and `/api/territory` and
`/api/map/traffic` every poll. The territory read feeds the claim layers and the region tiles'
colours alike, so the borders and the tile wash are never two reads apart. **Scope** picks whose
claim is drawn: every faction, one faction, one corporation, or nobody. The count beside a faction
in the picker is also its cost, because the pips walk the population once per corporation.

**The fleet types are the fleet key.** While Fleets or Flow per gate is on, the panel lists mining,
freight, patrol, escort, defence, pirate raid, gate camp, salvage and other, each with the glyph its
badges wear under the current **Marker** and how many fleets of that kind the walk holds. A type
switched off leaves everything fleet-derived on the stage: its badges, routes, crossings and gate
flow, the region tiles' counts and hovers, and the strip's totals. The walk still reads every
fleet, so switching a type is a repaint, not a request, and the inspector still opens a hidden
fleet. The Activity feed is not filtered.

**The flown part of a route is drawn for one fleet at a time**: the fleet under the pointer and the
fleet open in the inspector, at every zoom and whatever the route switches say. A trail on every
fleet at once was the clutter the old **Trails** switch added; the fleet being asked about is the
one worth it.

Fleets and pips are where a fleet or a hull is this second, an operator diagnostic rather than
intelligence: a wing has usually moved on by the time you arrive, and a virtual one is on no grid.
The key no longer carries a footer saying so.

### Presets

| Preset | Reproduces | Is |
| --- | --- | --- |
| **Overview** | the Map tab | security fill, names by zoom, you and your crews |
| **Territory** | the Territory tab's map | claims, hunting grounds, bases, fleets and routes, bases named |
| **Traffic** | — | the snapshot's pilots, every faction's fleets and flow per gate |
| **Combat** | — | the fights fill, activity heat, fleets, hunting grounds and routes |
| **Economy** | — | miners in space, bases, fleets, flow and the ore bands |
| **My crews** | — | you and your crews, and the bases |

The built-ins cannot be overwritten, so each one always puts its old picture back. **Save view**
keeps the current fill, names, scope and layers under a name, in the browser's `localStorage`
under `luMonitor.atlas.presets`; **×** forgets one.

**Some settings are yours, not the view's.** The fleet badges' **Marker** and **Corner**, the
fleet-type switches and whether the key is folded are kept across restarts in
`luMonitor.atlas.settings`. No preset changes them, a saved view does not store them, and changing
one leaves the current preset lit.

### The Atlas and the inspector

Clicking a star, a fleet badge or a base opens it in the [inspector](#the-inspector), which is
where the old pinned cards went: the system's Overview, Traffic and Activity tabs, the fleet's
members and route, and the base's standing. Whatever the inspector has open is ringed on the
stage in white; a fleet's route is drawn under the stars, and a pilot or a fleet also rings where
it is heading and where it is based. The inspector's action bar has **Show on Atlas**, **Follow on
Atlas** for a fleet, and **Paint on Atlas** for a corporation. Its one teleport replaces the
buttons that were on the Map tab's card, its crew list and the Territory tab's fleet card.

### The time bar and replay

Under the stage: the activity window the server ages its heat over (six hours, half-life one
hour, as `/api/territory` publishes them), with every event the feed holds plotted across it in
its kind's colour. **Play** plays the window's heat back to now in about 24 seconds, from the
window's start or from wherever the head is paused, turning the **Activity heat** layer on if it was
off. **Pause** holds the head. Drag along the track, or press anywhere on it, to put the head there;
dragging pauses. **Live**, reaching now, leaving the Atlas or entering Author mode puts the live heat
back.

**Each tick is a door.** Hovering one shows a card with the event's kind, time and system and
everyone it names. Clicking it opens the event's subject in the inspector (the first entity its feed
line names: the pilot lost, the hunt) and flies the stage to its system.

The replay runs on the page, over the feed's own records, and decays each event with the weight
and half-life the server published, so it is the server's arithmetic rather than a second one.
**Positions are not recorded, so only activity replays**: nothing moves on the stage. And the
feed carries losses and hunts but not sightings or threat reports, so the replayed heat runs
cooler than the live layer's. The bar says both.

### The zoom swaps the subject, not the labels

Furthest out you are reading a cluster of seventy **region tiles** and the pipes between them;
halfway in the regions dissolve into the stars and the links between constellations; closest in it
is the **star map** it has always been. One camera, one canvas, three things drawn on it.

| Tier | What it is | What it is for |
| --- | --- | --- |
| **Cluster** | Seventy named tiles, washed in their holder's colour, joined by the boundaries gates actually cross | *Which regions is anything happening in* |
| **Region** | The stars and the constellation links, with the region name as a watermark. No constellation bubbles: the claim blobs and layer halos are the fills this tier is read by | *Whereabouts inside them* |
| **System** | Every star, every gate, every name | *Which star* |

**Every handover is a cross-fade, never a cut.** Each layer has a *band* of scales it dissolves
across rather than a threshold it appears at, and the bands overlap — so through the middle of a
handover both pictures are on the stage at part strength and whatever you were following is never
lost at the moment the picture changes. The tiering would be worth much less without it: a subject
that swaps between two frames is a subject you have to re-find every time you zoom.

**The mouse wheel is the only zoom control**, and the only way back out. The tier buttons and
**Whole cluster** are gone and nothing replaced them; the key names the tier you are in. Clicking a
tile *flies* into its region — eased, and in log space, so halving and doubling feel like the same
move — because a tile is a door into the region rather than a card about it.

**A tile is a name, a colour and four numbers**, and the numbers are what the tier is opened for.
The **security spine** along the bottom edge is the one no label could say: *Domain is 151 highsec,
38 lowsec and no nullsec* is a route decision at a glance rather than a drill-down. The wash and
border are the faction holding it, read from the same live territory payload the claim layers
draw their borders from — so the two cannot disagree, and a region that changes hands in play
changes colour on the next poll. A bridge that cannot be read leaves every tile neutral and the key
says **no territory read**, because an unclaimed region and an unread one otherwise draw as exactly
the same grey box.

**The tiles cannot be hand-placed, so they relax.** Dotlan's universe map is a drawing somebody
positioned by hand; ours is generated, and seventy labels dropped on seventy centroids overlap
badly — Placid, Essence and Verge Vendor land almost on top of one another. So each tile is sprung
to its region's real centroid and pushed off its neighbours until nothing collides: 38 genuinely
overlapping pairs become one that overlaps by 0.6 px, at a mean drift of about 300 grid units on
regions some 800 across. It runs once per stage size and is cached, so panning and zooming never
re-run it and the picture never shuffles under you.

**The key follows the zoom.** Its rows come and go with the layers they describe and dim while one
is arriving, so it is a readout of what is on the stage rather than a glossary of what might be —
at cluster scale four fifths of the old legend was about marks that were not being drawn. Your own
pilot's ring is named at every tier while **You & your crews** is on, because *where am I* is the
question a map is opened with.

**There is one key**, bottom left, and it folds to its title bar. Under the stage's own rows it
carries what only the claim layers draw and a glance cannot read: the base-type switches, the
heat, the pip counts and the ore bands, each while its layer is on. The factions list, the claim
and hunting-ground rows, the dashed-station row and the fleet legend are cut; the hovers say those
things about the one thing under the pointer. The fleet types are keyed by their own switches in the
layer panel. It is open on first run, and whether it is folded is remembered.

It is one `createMapView`, and the claim layers and Author mode are two sets of hooks copied onto
it in turn, so both get the same camera and the same tiering. The claim layers spend it: bases
and fleets coarsen at both upper tiers rather than staying 21 px wide over a shrinking jump — a
base goes octagon, dot, crest-on-a-tile; a fleet goes badge, chevron, count-on-a-tile; and a route
goes gate path, faint gate path, a thin line between two tiles, wider with the number of fleets
crossing that boundary, with one arrow for the way most went and the count on hover.
[Why](../../docs/LU-MONITOR.md#the-claim-layers-draw-the-shape-a-table-can-only-count).

**The layout is CCP's, not ours.** `mapSolarSystems.jsonl` carries a `position2D` beside the real
3D `position`, and it is the schematic layout the client's own 2D star map uses — already flattened,
already spread so stars do not overlap. Measured on this SDE it puts all 5,485 systems on distinct
pixels at a grid as coarse as 1000 × 1158, and their nearest neighbours sit a near-uniform 56 grid
units apart (1st percentile 52, 90th 60). So there is no projection invented here, no jitter and no
force-directed relaxation — the work every third-party EVE map had to do before that field existed.

On the bar above the stage:

| Control | What it does |
| --- | --- |
| **Find a system** | Client-side, over names already in the page. Jumps, pins, and opens the system in the inspector |
| **Gates** | The 6,989 legs on or off. Off is worth it at high zoom, where a leg to a system three regions away crosses the view as a line to nowhere |
| **My pilot** | Centre on the chosen character's system |
| **Author** | Author mode; [below](#author-mode) |

The security fill is the panel's own `--good`/`--warn`/`--bad` at the same 0.45 and 0.0 thresholds
every security number elsewhere uses. The bar's right-hand end says how old the traffic snapshot
is and how many systems have pilots in them, docked included, and counts the fleet layer as
*N fleets · H high · L low · X null*, banded by each fleet's current system on those thresholds.

**Labels fade rather than swap.** Region names come in as a big dim watermark in their holder's
colour and back off again as the system names arrive around 0.55 px per grid unit — neighbours
about 31 px apart. Both are placed biggest-region-first and skipped where one would land on a name
already drawn: a cluster-wide view with 5,485 names on it is a solid block of text, and canvas will
happily draw it.

**The base stage's three fetches have three lifetimes.** `/api/map` is asked once per page load:
the topology has no age, no live half and no server dependency, so it draws with the game server
stopped and never has to say where it came from. `/api/map/traffic` is repolled, and it is the same
up-to-25-second game store snapshot every other offline reader here uses — the bar prints its age,
because a nine-hour-old crowd drawn as if it were this second's is the one way this map could
actively mislead. `/api/territory` is repolled for the claim layers and the tiles' colours: lose it
and the topology, the stars and the crowd are all still drawn, the claim layers keep the last
report, and the tiles go neutral.

The overlay is deliberately **not** taken from the live bridge. A per-system histogram of 5,000
pilots is not something `getStatus()` reports, and adding one would mean editing a Living Universe
file to serve a picture — where the snapshot already carries `currentSystemID` on every flight row
and costs one indexed scan. The whole Atlas is panel-side: no core edits and no mod edits.

**3,005 of the SDE's 8,490 systems are not on the map**, and the bar says 5,485 rather than 8,490
because of it. Wormhole and abyssal space have no `position2D` and no stargates — they are genuinely
off the gate network, and a map claiming all 8,490 would be lying about a third of them.

The hover over a star says who is in it: the bases and fleets standing there, the snapshot's pilots,
real hulls, hostiles and gate camps, and what is fighting there with its observation caveat — an
unwatched fight is fought virtually until somebody arrives.

**Gate camps are counted as gangs, not as pilots** — every other band on the map is a head count,
and this one is not. A camp is a roaming group that has stopped on a gate; two of them in one
system is the number that changes a route, where "fourteen pilots camping" is the same fact in a
unit nobody plans in. It is its own colour ramp for the same reason *Fights* is: on a map where
*Hostiles* is already red, a camp drawn in that red is a camp nobody can pick out of the pirates.
The band comes off the persisted snapshot with the other three, so it works with the server
stopped, and it asks `bots.js`'s own `flightActivity()` rather than re-testing `roamingPhase` — an
encounter outranks a camp there, and a gang already in a fight is drawn as a fight.

The stars are painted on a **canvas**, the only one in the panel. As SVG they are 12,500 nodes,
which the browser will assemble once and then refuse to drag at 60 Hz; the painter batches every
dot of one colour into a single fill, puts all 6,989 jumps in one path, and rejects anything
outside the visible rectangle before it costs a draw.

## Conflict

Who is fighting whom, now and lately. It brings together three things that used to be apart:
Territory's Hunts view, the Alliances tab, and Industry's Losses view. A line of six numbers
leads — engagements now, losses in the last day, hunts active, the hottest system, final blows
to players, and the alliance war — and the cards under it each keep their last good read through
a restart.

**Everything here is live, and the source line says so.** A fight exists only in the running
conflict state, the loss ring and the alliance war are the runtime's memory, and the hunts are
aged by the process that holds the population, so there is no snapshot half. When a read drops,
the line names which of the five went **down** and each card keeps its last read.

| Card | Reads |
| --- | --- |
| Engagements now | `/api/conflicts`, and `/api/fleets?all=1` only while there is a fight to pair |
| Hunts, hottest systems | `/api/territory` (with the window you pick) |
| Battles | `/api/battles?minLosses=`; a report is `/api/battle?id=`, read by the inspector |
| Losses | `/api/losses`, or `/api/industry?corporationID=` when narrowed to one corporation |
| Alliance war | `/api/alliance` |

### Engagements now

Every encounter under way: where, the kind and battle class, how many ships, whether anybody is
watching, and when it ends. **Both sides are fleets you can open.** The runtime names an
encounter's flights rather than its sides, so a side is the faction (or corporation) its flights
fly for, read off `/api/fleets` by encounter. That walk is only made while there is a fight: a
quiet cluster costs this card nothing but `/api/conflicts`. A side the population does not list
as a fleet — a security response, a player, an ambient spawn — is said to be one rather than
drawn empty.

### Hunts and the hottest systems

The hunts are Territory's old table: every live and recently finished hunt with its phase, the
runtime's own reason, its contact and how current that is, its support and ETA, and now the
ledger's newest step. **A hunt's state opens its ledger in the inspector**, beside the fleets it
names; clicking the rest of the row folds its steps open in place. Old hunts are drawn as old
rather than dropped.

The hottest systems rank the areas by heat and **say how the heat is counted**: the event weights
and the half-life are the server's own, published on the same read, and the card prints them.

### Losses

A killboard that ends in an invoice. **Every corporation's losses**, newest first, from the
runtime's loss ring (500 at most, for 30 days): when, which hull, which pilot (open it on its
fit), whose, which fleet it flew in while that fleet is still out, where and at what security, and
*how* — an encounter with its campaign and who was on the other side, a player's final blow by
name, or a hull destroyed on a real grid. Rolled up by hull and by system underneath.

**Every loss carries its cost.** Each loss is joined to the replacement demand it raised, with the
economy's own cost to replace hull and fitting and how far the re-ship has got, and a loss the
economy raised no demand for is shown as exactly that. The cluster list reads the costs from one
pass over every corporation's demands, so it needs no narrowing, and unlike one corporation's
detail (capped at its 50 newest demands) an older loss still finds its cost. Narrow it to one
corporation — the picker, the **⋮** on a row, or Economy's Shortfalls — and it reads that
corporation's industry detail instead. When the costs cannot be read (the economy is off, or the
bridge predates the read) the cost column goes and the strip says why. **Live only:** a snapshot
read says the log is not in the game store rather than drawing a quiet cluster.

The cluster list is `/api/losses`, a route over the one read the bridge already made: `/industry`
reads the whole ring once per five-second window to count each corporation's badge, and
`/losses` lists that same read rather than making another. The demand pass shares that window.

### Battles

Every fight on record, newest first, and what each side lost in it. A row gives where and when,
how long it lasted, both sides by their biggest groups with ships and ISK lost, and a **Report**
link that opens the battle in the inspector. The filters are kind, size (2+ ships lost by default)
and text; size is the only one that reads again.

**Two kinds, from two records the server already keeps.** Nothing new is written.

| Kind | Source | Kept | Value | Damage |
| --- | --- | --- | --- | --- |
| On grid | Killmails in one system with no gap over 10 minutes | The killmail table is never pruned; the bridge reads the last 30 days | Hull and fit, from the killmail | Per pilot |
| Off grid | One encounter the scheduler resolved without hulls, from the loss log's `conflict` rows | 500 losses for 30 days | Hull base price only | Unknown |

A battle's ID is `g<first killID>` or `e<encounterID>`, so `#/battle/g2229` is a link that
survives a restart.

**The report is two columns of pilots, the way a killboard draws one.** Each side has its ISK
lost, efficiency (the other side's losses over both), ships lost and damage inflicted; its groups
(alliance, else corporation, else faction); and a row per pilot and hull with what they lost,
damage taken, damage done with their share of the side's, and kills. A lost ship's row is tinted. A
Living Universe pilot opens on its fit. The **Groups** tab lists the groups one per row.

**Sides are the bridge's reading of who shot whom**, because neither record keeps sides. A group
that shot another is on the other side from it; a group that only helped goes with the side it
helped. The arrow on a group moves it across, and every total is recomputed on the page. Moves are
not saved and cost no request; **Put the sides back** undoes them.

Three limits the report states rather than hides:

- **Sandbox duel hulls have no owner**, so their killmails put both fleets in one "Unaffiliated"
  group. The report counts kills inside one group and says they tell it nothing about sides.
- **An off-grid battle lists losses only.** The survivors are known by name through the loss
  log's `opponentName`, which sometimes names the victim's own corporation; that loss is counted
  the same way.
- **A player is named only while logged in**, like the loss list's final blows. Otherwise the row
  reads `Character <id>`.

The bridge keeps a digest of each killmail it has read (at most 20,000, for 30 days) and polls
with `killmailState.listKillmailsSince`, which walks the table from its newest record to a time
bound. Each scan starts two minutes behind the newest kill already read, so a late-committed
killmail is still picked up, and there is at most one scan per five-second window. The first read
after a start loads the killmail index and the name tables, which took about a second on the
tree's world; later reads took 3–30 ms.

### The alliance war

The two AI alliances fighting each other — the proof of concept in
`server/src/_secondary/allianceAi/`. One card per alliance, because the question this card answers
is usually "who is winning". An alliance fleet is the alliance AI's own record rather than a
Living Universe flight, so its ID is printed rather than linked; its system is a link.

To watch a fight rather than a table, **Stage a battle** opens the [Sandbox](#the-sandbox), whose
**Stage a fleet battle** pane builds both fleets by hand: a box per class and role that has an
authored fit, per side, plus how far apart the two sides land (0.5–200 km, default 10). **Amarr on
the left, Caldari on the right**, dropped either side of your ship and each side clustered within a
kilometre. The two orders of battle are independent; a side needs at least one hull and takes at
most 120. Every side gets a max-tank commander on top of its line, flying the heaviest class it
brought. Those hulls are not fleet records, so nothing on this card moves because of them.

Each card carries the home system and Fortizar, the live fleet count against the cap for each of
the three roles, the ore ledger, and a row per fleet saying what it is doing:

| Column | What it means |
| --- | --- |
| Fleet | The fleet's ID. Raids name the enemy wing they are hunting, so these match up across cards. |
| Doing | Plain words, not a state name: *mining a belt*, *hauling ore home*, *in transit, 32s out*, *defending home*. |
| Where | System, and the belt when it is sitting on one. A fleet outside its own home shows the system first — that is a raid, or a raid on the way back. |
| Hulls | `3/4 hulls` when the fleet is real, `virtual` when nobody is in its system to see it. |
| Ore | What that wing is carrying, and how full it is. |

Red is a fleet in a fight, amber is one in transit, struck through is one that died and is
waiting out its replacement cooldown.

**Ore delivered and ore in holds are separate numbers on purpose.** Ore only becomes alliance
property when a wing reaches its own Fortizar; the amount sitting in holds is what a raid is
trying to destroy before that happens.

**This card needs the server running.** The alliance AI keeps its fleets and its ledger in memory
only, so there is nothing on disk to fall back to — a stopped server means the card says so rather
than showing a stale or empty war. **The war is off by default**, so on a fresh install the card
says it is off and why off is not the same as empty, until `xeve.allianceWarEnabled` turns it on;
it explains itself the same way when the module is absent from the tree. Either way the rest of
the panel is unaffected — the Sandbox's staged fights build their sides from the doctrine catalog
and never need a war.

## Author mode

The rest of the panel answers "what is the world doing". Author mode answers "where should the
factions start", and it answers it by letting you draw the answer on the Atlas. What comes out is
a document — `server/src/space/npc/ambientTraffic/authored/startingMap.json` — reviewed as a diff
like any other source file, and consumed the next time the NPC world is reset.
[docs/MAP-AUTHORING-PLAN.md](../../docs/MAP-AUTHORING-PLAN.md) is the plan it implements.

**It is a mode of the Atlas, and the stage says so.** **Author** on the Atlas's bar swaps the layer
panel for the authoring tools, puts a dashed amber frame round the stage, and puts a bar across the
top of it saying whether there are unsaved edits, with **Save** and **Exit authoring**. The camera
stays where it was, so the stretch of lowsec you were reading is the stretch you paint. The claim
layers stop reading while the brush is out. **Leaving with unsaved edits asks first**, and
agreeing puts the document back to the copy on disk; a page that cannot ask does not leave.

**Three of the four layers are drawable.** Faction territory — which highsec systems each empire
holds — pirate hunting grounds, and gate camps. Bases are the fourth and are hand-written rather
than drawn; the reason is two paragraphs down.

**The editor refuses an illegal pick rather than drawing it and marking it.** Click a highsec
star on the hunting-grounds layer, or a lowsec one on the territory layer, and nothing is added;
the star says why, in the words the server's own modules use. That only works because none of the
legality is decided here: `/api/authored/context` runs `livingLowsecCorridors.createAuthority`
and `livingEmpireTerritory.highsec` — the same derivations the world build runs — over a world
assembled from the `map.json` this panel already serves, and the mode knows two things about a
system, whether it is in the admitted list and what reason was recorded against it.

**Bases are not drawn here, and that is the same rule rather than an exception to it.** Whether a
station may host a base is half "which faction owns this station", answered by the affiliation
registry out of the game database — which this panel does not read, and which nothing in
`map.json` can stand in for. A bases brush here could refuse nothing. So the layer is hand-written
into the document and checked where its check lives: after a world reset, the corporate territory
audit names every authored placement it refused and why, under `authoredBases`.

| Tool | What it does |
| --- | --- |
| Brush | Click a star to add it, click it again to take it out. |
| Lasso | Drag a loop; every legal star inside it is added and the rest are counted as refused. |
| Fill | Click a star and spread along **gates** for N jumps, stopping at the first system the chosen faction or corridor may not have. |

**A camp is a gate, not a star**, so it is drawn differently: pick a system and the panel
beside the stage lists the gates out of it, with a button for each end. Both ends, because a
border needs an explicit location in each direction and the one you want is not always the one
you are standing in.

**Seed from universe** fills the layer and target you are on with what the world does today, so
an edit starts from the current geography rather than from an empty stage. On a corridor that is
the systems the derivation works and the gates leading out of them; on the territory layer it is
the audited claims of the chosen faction. The count is on the button, because a corridor seeds
two to eighteen rows and a faction seeds several hundred. Three things worth knowing before you
press it:

- **It is scoped to what you are looking at**, not to the document. Seeding all four layers at
  once would write about two thousand rows into a file that is read as a diff.
- **A seed on its own changes nothing.** Every layer is additive, so a document that mirrors the
  derivation produces the same world the empty one does. What it buys is the current geography as
  chips you can take away from and add to.
- **It is one entry on the undo stack**, and it is an unsaved edit like any other until you press
  Save. It refuses what the brush refuses, and says how many it dropped and why.

Bases cannot be seeded, for the same reason they cannot be drawn.

**Undo** is per change and the last fifty of them. **Save** validates through the server's own
validator before anything reaches the disk and bumps the document's revision; a refused save
says what was wrong and leaves both the file and the revision alone.

The document is written beside itself and renamed, so a panel killed mid-save cannot leave a
truncated file for the next world build to choke on. On Windows that rename fails while anything
else has the document open — most often this panel, which reads it on the request before the one
that saves — so Save waits out a handful of short pauses before reporting a failure. It does not
wait on an error that means something else: a full disk is reported on the first try.

**Nothing here reaches a world that already exists.** The territory plan is computed at
population build and persisted as `corporateTerritories`, so authored geography takes effect
through `ResetNPCWorld` — [docs/NPC-WORLD-RESET.md](../../docs/NPC-WORLD-RESET.md). That suits a
once-off seeding pass and makes the edit-and-look loop a world reset rather than a refresh.

**What the world build does with it.** Every layer is additive and none of it bypasses a filter.

- An authored **hunting-ground** system is added to the corridor's *candidates*, never to its
  admissions: it walks the same filters a region-derived system does — security band, exclusions,
  a route from the pirate home, a route from the owning empire's own highsec — and one that fails
  any of them is reported in the corridor audit with the reason, not silently dropped.
- An authored **camp** survives only if its system was admitted and the gate it names is a real
  reciprocal stargate.
- An authored **territory** claim is merged in `owner()`, which reaches every consumer at once.
  It is admitted when the system is highsec and the recorded region is the world's, and the
  overlay audit says of each claim whether it added a system the generated table left ownerless,
  confirmed one it already agreed about, or reassigned one it gave to somebody else.
- An authored **base** skips the scoring competition and no check: hosting, faction ownership, the
  band, the station's own faction, and whether there is work of its specialty within reach. A
  refused placement is named with its reason rather than replaced by a scored base elsewhere, and
  authored bases count against the base budget rather than adding to it.

A tree that has never been authored carries an empty document and behaves exactly as it did
before authoring existed.

**One caveat about `map.json`.** One of the four exclusion rules reads a system's `factionID`,
and the star map only started carrying it with authoring. A cache built before that makes Author
mode say so in its alert strip rather than quietly offering a handful of systems the world build will
refuse. Rebuild it with `node build_map.js map.json`.

## First run: build the two caches

### The names

Without it, everything shows as raw IDs. It takes about two seconds and only needs
redoing when the client build changes:

```
node build_names.js names.json
```

That writes 3.2 MB: 8,490 systems, 5,210 stations, 40,928 asteroid belts, 13,978
stargates and 693 hulls. `LUMonitor.bat` builds it for you, and rebuilds it if it finds a
cache from before belts, gates and hulls existed.

All of it comes out of `server/src/space/worldData.js`, which has already composed the real
station names and already holds a movement-attribute table with a `typeName` on every
entry. Doing the places from raw SDE instead would mean parsing `mapMoons.jsonl` (213 MB)
and `mapPlanets.jsonl` (49 MB) on every start. Region names are the one exception, read
from `mapRegions.jsonl`, because `worldData` only carries `regionName` on station records
and that would leave all of wormhole space blank.

Belts and gates are in there for local space, which reads a miner's
`miningManifest.beltID` and a camp's `roamingGateID`. Hulls are there because Living
Universe never resolves one itself: `getActorShipDisplayName` builds "Amarr Constructions
Mining Vessel" for the client overview, and the actor record carries only a `shipTypeID`.

### The star map

The Atlas's geometry. Without it the Atlas says so and every other workspace is unaffected:

```
node build_map.js map.json
```

That writes 337 KB — 79 KB over the wire — from two SDE files totalling 8 MB: 5,485 systems with
a schematic position, 6,989 deduplicated gate legs, 70 region and 799 constellation label anchors.
`LUMonitor.bat` builds it for you if it is not there. Rebuild it when the SDE build changes; delete
the file to force it.

It carries **no names**. `panel.js` owns the one name cache, and `/api/map` attaches names to the
geometry as it serves it, so "Jita" is spelled in exactly one place in this tool. Coordinates come
out as integers in **screen convention** — X right, Y *down* — because the file exists only to be
drawn and a consumer that forgot the flip would get a mirrored New Eden that still looks plausible.

It also carries **nothing above system level beyond the label anchors**, and that is deliberate.
The Atlas's two upper tiers need four more things — each region's high/low/null split, which
region each constellation belongs to, and the region-to-region and constellation-to-constellation
links weighted by how many gates cross them — and all four are derivable from the systems and the
gates already in the file. So `describeMap` walks them once as it serves, rather than
`build_map.js` writing them.

The reason is that `map.json` is generated, gitignored and built from an SDE most checkouts do not
have. A field added at build time arrives only for whoever rebuilds, and a panel whose cluster view
is silently empty because its cache predates the feature is much the worse of the two failure
modes. The walk is 5,485 systems and 6,989 edges in about 5 ms, `panel.js` serializes the result
once and hands out the bytes for the life of the process, and every `map.json` ever built gains the
tier with no rebuild. It takes the payload from 337 KB to 414 KB, still fetched once per page load.

## How fresh is it

**Crews are near-live. A system's Traffic tab is a snapshot up to 30 s old.** They are different
because the two halves of the game persist on different schedules, and the difference is
worth knowing before you trust a number.

`gameStore` flushes on a 2 second debounce and the hireling scheduler ticks every
`industrialHirelingsSchedulerIntervalMs` (5 s by default), so the crews tab is at worst a
couple of seconds behind state that only moves every five. It polls on that same 5 s beat
and ticks the countdowns locally in between.

The ambient population is written every 25 s at the shipped size of 5,000 actors, so the Traffic
tab says its own age instead of pretending. Details in
[It is a snapshot](#it-is-a-snapshot-and-it-says-how-old-it-is) above.

If a poll fails the last good data stays on screen and the header marks it stale, rather
than blanking mid-restart. Only the open workspace polls.

## The money is quoted, not charged

**Nothing in this panel costs you ISK, because nothing in Living Universe 0.3.0 charges
for a crew.** Pressing Hire on the Rorqual Industrial Division debits nothing; the
9.7 B on the card is a price list, not a bill.

`mobilizationFeeISK`, `refundableLossEscrowISK`, `activePayrollISKPerHour` and
`contractBalanceISK` are copied from `industrialMiningCrewCatalog.js` onto the contract
at hire and are then read by nothing — there is no wallet call anywhere in
`server/src/services/industrialHirelings/`.

So the panel shows the **quoted** rate, and a **notional spend** figure that is this
tool's own arithmetic (rate x time elapsed). Neither is a debt the game is tracking.
If payroll is ever implemented, this is the panel that will show it.

## Two other things the data will tell you

- **"unmaterialized" crew is normal.** `industrialHirelingSceneLifecycle.js` only turns
  crews into real ships while you are on grid; away from you they are virtual.
- **Hull losses and lost crew are different numbers.** `recordHullLoss()` increments the
  contract's `statistics.hullLosses` and does not touch `members[]`; a member's
  `state: "lost"` is set by the runtime. The panel shows both.

## Development

```
node fixture.js                # build a throwaway game store
node --test *.test.js          # 178 tests, panel half and in-server half both
```

**Every test file here is `*.test.js`, and that is load-bearing.** The in-server half used
to be `test_bridge_service.js`, which no suite's glob matched, so it ran only when someone
remembered to type it — and it sat red for a day before anyone did. Name a new one to match
or nothing will run it.

**These do not run from `npm --prefix server test`.** That command covers `server/tests/` only, so
a panel edit checked with it has had nothing run against it. From the repository root,
`npm --prefix server run test:all` runs the server suite and this one and reports both;
`npm --prefix server run test:panel` runs only this one.

**An old fixture is no longer a failing fixture.** Both halves bake absolute timestamps —
one contract is deliberately minutes from expiry, and the population records a snapshot
age — so a wall-clock read used to fail on the file's age and the only cure was
remembering to rebuild. Each suite now reads the moment the fixture was written
(`__fixtureBuiltAt` for contracts, the manifest's `snapshotUpdatedAtMs` for the
population) and passes it in as `nowMs`, so every age and every "due in" figure is the
same however stale the file is.

**Running the in-server half used to break a live server's hire buttons.**
`exec()` clears a stale handshake on its way out, and with the path hardcoded that meant
unlinking the running server's real `bridge.json` — whose token is the only copy, so
hiring stayed dark until the next restart. Two fixes: the path now honours
`EVEJS_LU_MONITOR_BRIDGE_HANDSHAKE`, which the test points at a temp file, and the
cleanup skips any handshake naming a live process that is not this one. Four checks cover
it, including one asserting the tree's real handshake is untouched either way.

`bridge_service.test.js` runs `_secondary/luMonitor/server.js` against stub seams — no
database, no Living Universe module, no native build, just `node`. It proves the part
that is ours: that a button becomes the right `/hireling` argument text, that an offline
character is refused before the game sees it, and that the context tells the panel
enough to grey out the impossible. Hiring itself is the mod's, and its verify scripts
cover it.

`fixture_contracts.js` drives Living Universe's own contract service — `hire()`,
`issueOrder()`, `pause()`, `recordHaulDelivery()`, `recordHullLoss()` — against an
in-memory repo, so the fixture holds genuine records rather than hand-written JSON. It
covers both `schemaVersion: 2` crew contracts and the legacy `schemaVersion: 1` single
pilot shape, which has no `members[]`, no `cargoState` and no payroll fields.

It opens no database and loads no native module, so it runs wherever `node` does.

**The population half of the fixture is hand-written, and that is a real weakness.**
`fixturePopulation.js` cannot do what `fixture_contracts.js` does: asking
`livingUniverseRuntime.js` for a population means loading `gameStore`, which means
`better-sqlite3`, which is the native dependency this tool exists without. So the rows are
pinned a different way — every field name and value was read out of the played world
(generation 469, 5,000 actors in 2,789 flights), and the IDs are real, so belt 40140121
really does resolve to "Sukirah IX - Asteroid Belt 2". If Living Universe changes the record
shape those rows go stale silently. `verifyLivingUniverse*.js` in the server is what
actually guards the writer.

What the fixture does do is be awkward on purpose: every branch of `flightActivity`
including the precedence between them, all three presence states, a flight whose actor rows
are missing, an encounter in another system, an encounter already resolved, and a system
that has to stay out of the results.

`node fixture.js --no-node` builds the population half alone, skipping the contract
generator (which loads the Living Universe contract service and prints its banner).

The panel was originally Python because `sqlite3` was stdlib there and `better-sqlite3`
needs an ABI rebuild whenever the host Node changes. Node 22+ ships `node:sqlite`, which
removes that reason: the panel is now Node like the rest of the workspace, still with no
install step, no `node_modules`, and no native build. It never loads the server tree's
`better-sqlite3`.

(Both server trees' `better-sqlite3` loads fine under Node 24.19.0 / ABI 137 as of
2026-08-21 — verified by opening each tree's real game store. If you ever do hit a
`NODE_MODULE_VERSION` mismatch after a Node upgrade, the fix is
`npm --prefix server rebuild better-sqlite3` in that tree. This panel is unaffected
either way.)

### The page is a set of modules, and no build step

`panel.html` used to be the whole panel: 1,465 lines of CSS, 180 of markup and 5,970 of JavaScript
in one inline `<script>`, 7,625 lines in a file. It is 195 lines of markup now. The stylesheet is
`app/panel.css` and the behaviour is one ES module per workspace or card under `app/`, loaded by the browser
straight off disk — **there is still no bundler, no transpiler and no `npm install` to run**, which
is the same rule the rest of this tree keeps.

Three things are worth knowing before adding to it:

- **The workspaces and the shell import each other.** `shell.js` polls every workspace; the
  workspaces read which one is showing and which pilot is chosen. That cycle is fine because every
  crossing sits inside a function body — nothing reads a half-evaluated module while the graph is
  still loading. Top-level code in a workspace module registers listeners and nothing else, and
  that is the rule that keeps it true. `main.js` imports every module that registers listeners
  explicitly for the same reason: a module nobody imports registers none and quietly does nothing.
- **Shared state is a live binding, and only its owner writes it.** `core.js` exports
  `clockSkewMs`, `lastGoodAtMs` and `latest` as `export let`, so a reader anywhere always sees the
  current value; assigning one from another module is a `SyntaxError` rather than a second source of
  truth. The writers are `markGood()` and `setLatest()`. The same pattern covers the places one
  module reaches into another's state: `clearRatResult`, `openSandbox`, `narrowLosses` and
  `openConflictLosses`.
- **`appModules.test.js` is the safety net.** A module that calls `esc` without importing it parses,
  links and only throws when a player opens that workspace. That test walks every module's AST and fails
  on any name it uses but never declares or imports, which is the one failure this layout can have
  that nothing else would catch.

`app/package.json` is a two-word file saying `"type": "module"`, so Node reads the same files the
browser does when the tests mount them. It is a marker, not a package: there is nothing to install.

### Files

| File | Purpose |
| --- | --- |
| `panel.js` | HTTP server on loopback. Serves the page, `app/`, and the `/api` routes below. |
| `panel.html` | The page: markup only. The seven workspaces' sections, the inspector column, the Sandbox slide-over, the watch bar, the activity feed and the Find palette, and nothing else. |
| `app/panel.css` | The stylesheet, all of it. |
| `app/main.js` | The entry: imports every module that registers listeners, then calls `boot()`, `bootInspector()`, `bootFeed()` and `bootWatch()`. |
| `app/feed.js` | The activity feed: the `/api/events` store the time bar and the watchlist also read, and the strip along the bottom. |
| `app/watch.js` | The watchlist: pins in `localStorage`, the chips and their state, and the inspector's Watch button. |
| `app/palette.js` | Find (Ctrl K): the search over the page's own reads, the pilot search, and the top result's actions. |
| `app/timebar.js` | The Atlas's time bar and the replay's heat, recomputed from the server's published weights and half-life. |
| `app/entityRouter.js` | Refs (`<type>:<id>`), deep-link hashes and the inspector's history. Pure: no DOM, no fetch. |
| `app/links.js` | `entLink`, the one way a view draws an entity mention, and the one document-level listener that opens `[data-ent]`, follows `[data-go]` and opens the Sandbox for `[data-sandbox]`. Views register no link handlers. |
| `app/inspector.js` | The inspector column: one renderer per entity type, the action bar and its teleport, and deep links. |
| `app/core.js` | The helpers every view draws with, the clock all of them read, and `noteRead`/`recentRead`, the last good answer per URL the watchlist and the palette reuse. |
| `app/art.js` | The client's art manifest, `thumb`, `chrome`, the two labels, and `artProblem` for the places that say it is missing. |
| `app/shell.js` | The seven-workspace switch, old tab names sent to their workspaces, freeze, the poll loop, `?ws=` links, and My crews' own read. |
| `app/population.js` | The Population workspace: Pilots, Fleets, Corporations and Workforce, the region histogram and saved filters. |
| `app/economy.js` | The Economy workspace: the rail, the views and the comparison table. Exports `itemCell` and `secCell` for the loss list. |
| `app/conflict.js` | The Conflict workspace: engagements, the headline strip, the source line and the poll over its three cards. |
| `app/hunts.js`, `app/allianceWar.js`, `app/losses.js` | Conflict's cards: hunts and hottest systems, the alliance war, and the loss list with its per-corporation join. |
| `app/server.js` | The Server workspace: population tiles and their trend ring, subsystems, settings, the road network card and the process. |
| `app/systemTraffic.js` | The system inspector's Traffic and Grid tabs, as markup. |
| `app/fitting.js` | The fitting ring and the holds, as markup, for the pilot inspector's Fit and Cargo tabs. |
| `app/crews.js`, `app/hiring.js`, `app/sandbox.js` | My crews' cards, the context bar and the hire drawer, and the Sandbox slide-over. |
| `app/atlas.js` | The Atlas: the layer panel, presets, the bar, which reads each layer needs, Author mode's entry and exit, and the rings for whatever the inspector has open. |
| `app/atlasView.js` | The page's one `createMapView`, in a module of its own so the two modes can import the stage without importing each other. |
| `app/map.js` | The shared cluster (topology, traffic, fights, region holders) and `createMapView`, the painter and its camera, tiers, hover and hit tests. |
| `app/territoryMap.js` | The Atlas's claim layers as hooks on the stage: claims, hunting grounds, bases, fleets, flow, ore, heat and pips, their key, and the switches that buy their reads. |
| `app/author.js` | Author mode as hooks on the stage, its tools and its save bar. |
| `store.js` | Read-only `node:sqlite` connections and table probes. Shared by every reader. |
| `reader.js` | Game store to normalized contracts. Pure, no HTTP. |
| `bots.js` | Game store to one system's ambient population. Pure, no HTTP. |
| `universe.js` | Game store to the whole population, and the live/snapshot merge. Pure, no HTTP. |
| `map.js` | `map.json` plus names to a drawable topology, and the game store to per-system pilot counts. Pure, no HTTP. |
| `bridge.js` | Client for the in-server bridge. The only path out of this tool into a running world. |
| `authoredMapStore.js` | The one file this tool writes: read, validate and save the authored starting map at a constant path. The server's own validator, required rather than reimplemented. |
| `authoringContext.js` | What Author mode may draw, derived by running the server's own corridor authority and highsec band check over a world built from `map.json`. |
| `resourceContext.js` | Which lowsec systems are worth mining, derived by running the server's own `lowsecResourcePolicy` and corridor authority over the same world. Feeds the Atlas's **Ore &amp; moon goo** layer. |
| `gamestoreRows.js` | The `(key, json)` row encoding, mirroring `sqliteStore.js`. |
| `names.js` | ID to name lookups, degrading to raw IDs when the cache is absent. |
| `build_names.js` | Builds `names.json` from `worldData` plus `mapRegions.jsonl`. |
| `build_map.js` | Builds `map.json` from `mapSolarSystems.jsonl` and `mapStargates.jsonl`. |
| `sde.js` | Which SDE the two build scripts read, answered once so they cannot disagree. |
| `icons.js` | Serves the client's art out of its shared cache, and refuses any path that would leave `ResFiles`. |
| `build_icons.js` | Builds `icons.json` from the SDE plus the client's `resfileindex.txt`. |
| `fixture_contracts.js` | Generates real contract records via the LU service. |
| `fixturePopulation.js` | The hand-built ambient population for the fixture. |
| `fixture.js` | Writes both into a scratch game store. |
| `reader.test.js` | Tests the contract reader against the fixture. |
| `bots.test.js` | Tests the population reader, and pins the reimplemented rules. |
| `universe.test.js` | Tests the cluster-wide tally against an independent row-by-row count, and the merge. |
| `map.test.js` | Tests the build's projection against a hand-written SDE, the reader's degradations, and both routes. |
| `bridge.test.js` | Tests bridge discovery, the hire and rat routes, and the offline paths. |
| `bridge_service.test.js` | Tests `_secondary/luMonitor/server.js` against stub seams. |
| `icons.test.js` | Tests the art loader against a scratch cache -- no EVE client and no SDE needed. |
| `panelDom.js` | The fake DOM the page's modules are mounted against, and the vm loader that mounts them. Records document-level listeners, and has a `localStorage` stub, a `location` whose hash can be set, and `clickMention` for firing the link listener. |
| `entityRouter.test.js` | The router without a page: ref and hash round-trips, refusals with a reason, and the history's cap, truncation and per-entry tabs. |
| `panelInspector.test.js` | The inspector mounted: the fleet-to-base thread, surviving a workspace switch, back and forward, deep links, the teleport body, the caveats and the bridge-down state; and Local space's and Fitting's cases, moved with their content to the Traffic, Grid, Fit, Cargo and Pilot tabs. Each `panel<Workspace>.test.js` proves its workspace draws a mention that opens it. |
| `panelLive.test.js` | The live layer mounted: a watch surviving a reload, a watched system with a fight turning red, the watchlist reusing the workspace's read, the twelve-pin cap, feed rows opening their subjects and staying when the bridge drops, the feed's filters, Ctrl K and the pilot search, the Doctrines view and its row opening a pilot flying it, and the replay's heat and the time bar: play, pause and Live, the scrubber's drag, and a tick's hover card and click. |
| `operatorReadModel.test.js` | The server's universe payload joined to the panel's merge, and the recorded shapes of `/events` and `/doctrines` (`operatorReadModel.goldens.json`). |
| `panelShell.test.js` | The workspace switch: the seven workspaces and no old tab on the page, each old name landing on its workspace, and a workspace that polls only while it is open. |
| `panel<Workspace>.test.js` | One file per workspace, each mounting the real module graph against a synthetic payload: `panelCrews` (My crews), `panelPopulation`, `panelAtlas`, `panelEconomy`, `panelConflict`, `panelServer`, and `panelSandbox` for the slide-over. |
| `panelAtlas.test.js` | The Atlas mounted: presets, which reads each layer costs, the scope and the key, the exact-positions caveat, the inspector in both directions, Author mode's entry, save and exit, and the three tiers against a recording 2D context. |
| `panelTerritoryMapPaint.test.js` | The claim layers' painter against a recording 2D context: the shape of the work rather than coordinates. |
| `authoredMapWrite.test.js` | The write route and the legality context: that the path is a constant, that an invalid document changes nothing on disk, that a target held open briefly is waited out and one that never frees is reported, and that the context is the server's derivation rather than a second one. |
| `appModules.test.js` | Walks every `app/` module and fails on a name it uses but never imports. |

Routes, all on loopback:

| Route | Serves | Needs the server? |
| --- | --- | --- |
| `GET /api/contracts` | your crews | no |
| `GET /api/bots?system=<id>` | one system's population | no |
| `GET /api/traffic` | the busiest systems | no |
| `GET /api/universe` | the whole population, live where it can be | no, but it is fresher when it is |
| `GET /api/universe/settings` | the three writable settings and where their values come from | yes |
| `POST /api/universe/settings` | applies them; `{ expectedRevision, changes }`, refused with the current state when the revision is stale | yes |
| `GET /api/systems?q=<text>` | system name search | no |
| `GET /api/map` | the star map: 5,485 systems, 6,989 gate legs, region label anchors, names attached. Fetched once; 503 with the build command when `map.json` is absent | no |
| `GET /api/map/traffic` | pilots, real hulls and hostiles per system, off the snapshot, with its age | no |
| `GET /api/authored/map` | the hand-authored starting map as it is on disk, with any validation errors against it rather than instead of it | no |
| `POST /api/authored/map` | **the one route here that writes a file.** `{ document }`, validated by the server's own validator and saved to a constant path; a refusal is a 400 carrying every reason | no |
| `GET /api/authored/context` | what may legally be drawn per corridor, and the reason recorded against everything else — the server's own corridor authority run over `map.json`. Memoised; unavailable when `map.json` is absent | no |
| `GET /api/territory/resources` | which lowsec systems carry the advanced ore families and the R4–R64 moon ore fields and which carry only the progression families — the server's own resource policy and corridor authority run over `map.json`. Static and memoised; deliberately not part of `/api/territory`, so the overlay still draws with the game server down | no |
| `GET /api/territory?window=<ms>&corp=<id>&limit=<n>` | where the cluster has been dangerous, every live and finished hunt with the reasons it took each step, who asked for cover and did not get it, the corporate territories, and the exact live positions in a block of their own | yes |
| `GET /api/hiring` | catalog, switches, who is logged in and where | yes |
| `GET /api/fit?characterID=<id>` | your ship and your locked targets, fitted | yes |
| `GET /api/industry?corporationID=<id>` | the gather-to-build chain, one summary row per corporation, and one corporation's detail (its losses and demands included) when asked. Since b29 (#578) the material and product rows leave out their per-station rows (about 13 of 22 MB; the count `factionStock.stationRows` stays); `&stationRows=1` (exactly `1`) brings them back, cached apart from the default answer. While the economy rebuilds its industry index in time slices, the answer can come from the last index, marked `indexRefreshing: true` with `indexAgeMs` (never older than 60 s; the bridge does not cache it and asks again next poll); `work.timingMs` adds `indexSlices` and `indexMaxSliceMs` after a sliced build. The detail sections `custody`, `receipts` and `stockBalances` are left out too; `detail.sectionCounts` gives each one's row count, and `&detail=custody` (or `receipts`, `stockBalances`) with `&offset=` and `&limit=` returns one page of that section (200 rows by default, 1,000 at most; `detail.sectionPage` says which). The default answer is about 3.4 MB (was about 22 MB). | no, but it is fresher when it is |
| `GET /api/market?factionID=<id>` / `?stationID=<id>` | the Economy tab's Market view (faction-market Phase 0, read-only): cluster tiles (stations with stock, with a faction sell or buy order, empty shelves), busiest trading stations overall and for the faction with the history-coverage note, the top 30 goods' price spread, and that faction's station headers; `stationID` instead gives one station's goods (stock, target, public/faction split, listed price against the reference, faction asks and bids). Built by the runtime only on request (`getMarketSnapshot`; about 2 s on the first call after a boot), retained 3 minutes (b28 #578; was 60 s; the answer carries its age `ageMs`), asked by the view at most once a minute and only while it is open | yes |
| `GET /api/losses?limit=<n>` | every corporation's losses, newest first, named and placed; the ring `/industry` already reads, listed. Each row's `replacement` is the demand it raised (`{ valueISK, status, requestedUnits, fulfilledUnits }`, null when none); `replacementCosts` says whether the costs could be read at all | yes |
| `GET /api/conflicts` | the fights under way, one row per encounter | yes |
| `GET /api/events?since=<ms>&kinds=<csv>&limit=<n>` | the activity feed: losses, hunt ledger steps, fights starting and ending, crew contract times and alliance defence operations, newest first, each `{ atMs, kind, key, text, refs }` with `{n}` tokens in `text` naming `refs[n]` in server IDs. `cursor` is the next `since`; `sources` says which kinds are running and why not. A read-time merge over records the runtime already keeps: each source read at most once per 5 s, names joined only onto the events returned | yes |
| `GET /api/doctrines` | every authored doctrine with its hull, hull class, how many pilots fly it now (null: not counted, with `pilotCounts.reason`) and its lint, `[{ rule, message }]` for weapon size against hull class and hull-number fallbacks. The catalogs are walked once per server run; the pilot tally at most once per 5 s | yes |
| `GET /api/alliance` | the two AI alliances, their fleets, caps and ore | yes |
| `GET /api/fitdetail?actorID=<id>` | one ambient pilot in full: slots, hardpoints, every hold and its contents. Virtual unless that pilot happens to be materialized | yes |
| `GET /api/fitdetail?characterID=<id>&entityID=<id>` | the same for your own ship or something you have locked. Anything else is refused | yes |
| `GET /api/pilots?q=&system=&region=&limit=&page=&role=&corp=&hull=&presence=&cargo=&uncovered=1&module=` | every ambient pilot in the cluster, filtered and paged, each row carrying its fitted ship's cargo, align and warp and whether it is `carryingCargo`; `matched` and `pages` so the table can say "showing 100 of 812, page 1 of 9". `region` is the SDE region ID; `uncovered=1` keeps the pilots whose flight the protection layer tracks with no escort on station. `cargo=carrying` filters and pages on this side, because the manifest is the living economy's. `module` keeps ships whose fit carries a module whose name contains it (not case sensitive) | yes |
| `GET /api/pilots/systems?role=&corp=&hull=&cargo=&module=` | which systems hold ships matching those filters, tallied off the **whole** matched set rather than a capped page, plus the corporation's registered headquarters. Nothing at all when no filter is set: "highlight everywhere" is not a highlight | yes |
| `GET /api/fleets?corp=&all=1` | the same population grouped by **flight**: one row per fleet of the named corporation (by name or ID), with its members — each carrying its hull's name, its role, its skill tier and its `shipTypeID`, so the panel can draw the hull as well as name it — its phase, the runtime's own activity word, the gate route it is on and how far along it is, the gate it is crossing and when it lands, and the flights it is escorting, escorted by or fighting. Docked flights with no mission are berths, not fleets, and are left out. Nothing when no filter is set | yes |
| `GET /api/art` | whether there is client art to draw, and which half is missing when there is not | no |
| `GET /icon/<typeID>` | the 64 px item icon: a module, a charge, an ore, a hull | no |
| `GET /render/<typeID>` | the 512 px ship render. 404 for anything that is not a hull | no |
| `GET /chrome/<name>` | one named fitting-window or ship-UI texture, e.g. `fitting/moduleframe` | no |
| `POST /api/hire` | hires a crew | yes |
| `POST /api/order` | issues one order to one contract | yes |
| `POST /api/dismiss` | dismisses a contract, freeing its slot | yes |
| `POST /api/rats` | spawns hostile NPCs on your grid | yes |
| `POST /api/ratclear` | clears NPCs around you, or system-wide | yes |
| `POST /api/wreckclear` | clears wrecks/containers around you, or system-wide | yes |
| `POST /api/teleport` | moves the chosen character to `systemID`, via `/solar` | yes |
| `POST /api/allianceskirmish` | stages an alliance raid wing against a defence wing on your grid; `hullsPerSide` sizes the wings, `shipClass` picks the hull class, `separationMeters` sets how far apart the two sides land | yes |
| `POST /api/fcduel` | stages both alliances' FC fleets on your grid: max-tank commanders, anchored lines, one called target; `hullsPerSide` sizes the lines, `shipClass` picks the hull class, `separationMeters` sets how far apart the two sides land, `stationStepMeters` sets how much further out each line hull holds station than the one before it (0 puts the whole line on one station) | yes |
| `POST /api/mixedduel` | **what the panel's fleet spawner posts.** Stages Amarr (left) against Caldari (right) on your grid, each side a commander plus the line you asked for. `sides` is two objects of `{ battleship: { sniper, brawler }, cruiser: { sniper, brawler } }`, Amarr first — the two need not match, and a side is capped at 120 hulls. `separationMeters` sets how far apart they land. Without `sides`, the older `hullsPerSide` / `shipClass` pair still gets one class split half snipers and half brawlers | yes |

The one file outside this directory is
`server/src/_secondary/luMonitor/server.js` — the bridge itself, which has to live where
the sessions are. **A system's Traffic tab needs none of it.**

`names.json`, `map.json`, `icons.json`, `fixture-gamestore.sqlite` and `*.log` are generated.
They are gitignored and safe to delete.

### Reading the real thing

Two tables, both using the grouped-row layout declared in `ROW_GROUPS` in
`sqliteStore.js` — one row per entity, keyed `<group><U+001F><entityID>`. If that grouping
ever changes upstream, `gamestoreRows.js` is the only file to update.

| Table | Rows | On the played world |
| --- | --- | ---: |
| `industrialHirelingContracts` | `contracts`, `archive` | one per contract |
| `npcRuntimeState` | `livingUniverseActorsV2` | 5,000 pilots |
| | `livingUniverseFlightsV2` | 2,789 flights |
| | `livingUniverseActorsColdV1`, `livingUniverseFlightsColdV1` | since b29: one per pilot / flight (big, stable fields; the Monitor does not read them) |
| | `livingUniverseEncountersV2` | 47 fights |

`npcRuntimeState` also holds three whole-row documents. `livingUniverseStorageV2` is the
manifest, and it is the useful one: written last and only marked `complete` once every
collection row is in place, so it is what tells the panel whether the snapshot can be
trusted and how old it is.

## Next

**A system's Traffic tab** is read-only by design and the next two steps both need the bridge.
Tier 2 in `docs/BOT-PANEL.md` is a live pilot list: `listPilotsForSystem` is already
exported from `livingUniversePilotDirectory.js` and returns presence straight out of memory,
sub-second fresh, with **no Living Universe file edited** — it just carries no flight detail,
so it complements the snapshot rather than replacing it. Tier 4 is the physical NPC view via
`npcRegistry.listControllersBySystem`, which is what would show belt rats and mission rats
rather than only ambient traffic.

**Crews:** hiring is done, **commanding is not.** The rest of tier 1 in `docs/LU-MONITOR.md` is
issuing the existing orders — mine, haul, standby, home, withdraw, destination, dismiss —
as buttons on each contract card. The hard part is already built: the bridge resolves a
character to a session and `executeIndustrialHirelingCommand` takes any subcommand, so
an order button is a fourth route and a row of buttons on `renderCard`.

Two things that make orders less trivial than hires. They are per-contract rather than
per-character, so the panel has to pass a contract selector the server can resolve;
and `mine` and `haul` bind to the ship you are flying *right now*
(`assignedSystemID` / `assignedTargetID` come off the session), so an order issued from
a browser tab acts on wherever the character happens to be at that instant — which is
worth saying on the button.

### Skill training & recruitment in the Sandbox

Open the **Sandbox → Skill training & recruitment** card to change skill training speed and the
corporation recruitment rate live. Skill training shows the active multiplier beside presets and a
custom number field; Apply saves it across restarts and UPDATE installs. Earned SP is kept, and
queued deadlines and learning attributes update through the existing notification path.
[Limits, persistence, environment precedence and display refresh](../../docs/LU-MONITOR.md#skill-training-speed).
