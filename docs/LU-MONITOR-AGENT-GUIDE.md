# LU Monitor - agent guide

Status: written 19 Dec 2026, checked against an earlier dev build (1.0.1). Audience: coding agents and developers who change the LU Monitor
(the browser panel for players and operators, and the bridge inside the game server that feeds it). Read this before touching
any file in section 1. Player text lives elsewhere (section 11).

Tags: **V** = read in code at an earlier commit, cited as `file:line`; **I** = inferred (reason given). Sections changed for 1.0.2 cite a 1.0.2 build. Line numbers drift: search by function name first, use the number only as a hint. Short names:
`S` = `server/src/_secondary/luMonitor/server.js`, `FS` = `server/src/_secondary/luMonitor/featureSettings.js`,
`TL/` = `tools/lu-monitor/`, `PN` = `TL/panel.js`, `BR` = `TL/bridge.js`, `A/` = `TL/app/`, `XEVE` = `server/src/config/schema/xeve.js`.

## 0. Rules before you edit

1. There are TWO processes. The bridge (`S`) runs inside the game server and is the only part that reads live memory or
   writes anything. The panel (`PN`) is a separate Node process that serves the pages, reads the saved game store read-only and
   proxies to the bridge. Do not put world reads in the panel or page code in the bridge (V `S:9350-9393`, `TL/store.js:14-16`).
2. Every bridge GET runs on the game thread. A new route that walks pilots, flights or the economy needs a cache or a sliced
   build like the existing ones (section 3), and a name in `MEASURED_ROUTES` (V `S:8948-8972`) so the block ledger can name it.
3. A new route needs THREE edits: the bridge branch in `handleRequest` (`S:8974`), the client method in `BR`, and the panel
   route in `PN` (plus `PLAYER_GET_ROUTES` if the player page reads it; `PLAYER_POST_ROUTES` and the POST allow-list for a write). Unit tests that call the collector through `__testing`
   do not prove the route exists: `/player/orders` was in `MEASURED_ROUTES`, the client and the panel for a long time but had no
   bridge branch (fixed in 1.0). Add a test that goes through `handleRequest`.
4. Player answers are built from explicit field lists, never by copying the debug answer (V `S:5540-5567`,
   `marketBrowserRoutes.js:114-143`). A new field shows on the player page only if you add it to the list on purpose.
5. Player mode is a view, not a security boundary: one panel-wide variable, switched by `POST /api/mode` with no password, by
   design (V `PN:154`, comment `PN:421-426`, `PN:838-845`). Do not describe it as access control.
6. Every settings write carries `expectedRevision` (a hash of current values) and gets 409 with fresh values when it is stale
   (V `S:5424-5444`, `FS:282-289`). Keep the guard on any new settings route.
7. Settings go through the config manager (`saveConfig`, or `saveLocalProfile` for the pilot count), never by writing JSON
   files by hand (V `S:5507`, `S:5734`, `FS:322-323`). A key set by an environment variable or an x-eve profile is shown locked and
   refused (V `S:5312-5323`, `S:5465-5470`, `FS:187`, `FS:201-202`).
8. (`/hire` and the My crews workspace belong to hired crews: out of use, code kept; do not build on it or delete it.) Hire, rats, rat clear, wreck clear and teleport go through the same entry as the slash command
   (`executeIndustrialHirelingCommand`, or `runPanelCommand` -> `executeChatCommand`), so game rules apply (V `S:737`, `S:856`,
   `S:905`, `S:1338-1355`, `S:1425`). The staged fights (`/allianceskirmish`, `/fcduel`, `/mixedduel`) call the alliance AI
   spawner directly (V `S:982-1026`, `S:1085-1129`, `S:1224-1268`). Rule: call the owner's function, never re-implement it.
9. Page modules register listeners at import and do nothing else; every module must be imported by `A/main.js` or it silently
   does nothing. `TL/appModules.test.js` catches unbound names (V `A/main.js:1-15`).
10. Agents read the live Monitor through bridge GETs (token in `_local/luMonitor/bridge.json`), never by opening the game store
    or market databases (I: project rule; the panel's own readers are for the panel process only).

## 1. Module map (V `wc -l` at an earlier commit)

### 1.1 In-server bridge (`server/src/_secondary/luMonitor/`)
| File | Lines | Job |
|---|---|---|
| `server.js` | 9545 | Service `luMonitorBridge`: HTTP listener, auth, every route, all caches, settings writes, sandbox commands. `exec()` -> `start()` (V `S:9395-9407`). |
| `featureSettings.js` | 333 | Whitelist of feature switches shown in the "LU features" lists; read/apply with revision (V `FS:39-160`, `FS:247`, `FS:282`). |
| `pilotCountChoices.js` | 107 | Choices for the pilot-count card; only 20,000 carries `experimental: true` (V `pilotCountChoices.js:12-15`). |
| `marketBrowser.js` / `marketBrowserRoutes.js` | 676 / 187 | Market item browser, station view, history, pulse (reads the market daemon; seam to the market area). |
| `marketOrders.js` | 196 | Faction orders, phantom bids and stock check for the Market workspace. |
| `battleReports.js` | 859 | Groups kills into battles; kill lists for the player Killmails tab. |
| `killmailView.js` / `killmailViewRoutes.js` / `offgridKillView.js` | 335 / 241 / 191 | One killmail, debug and player versions; off-grid kills. |

### 1.2 Panel process and client (`tools/lu-monitor/`)
| File | Lines | Job |
|---|---|---|
| `panel.js` | 1114 | HTTP server for both pages, port 26050, mode switch, POST guard, proxies to the bridge (V `PN:76`, `PN:154`, `PN:473`). |
| `bridge.js` | 815 | Bridge client: reads the handshake on every call, maps errors to plain text, per-route timeouts (V `BR:18-36`, `BR:125-245`). |
| `store.js` | 27 | Read-only SQLite open (`DatabaseSync` with `readOnly: true`) (V `TL/store.js:14-16`). |
| `reader.js`, `universe.js`, `industryOffline.js`, `bots.js`, `map.js`, `names.js`, `icons.js` | - | Saved-world readers and caches used when the server is down; `names.json`, `map.json`, `icons.json` are generated by the `build_*.js` scripts and the launcher (V `TL/LUMonitor.sh:24-30`). |
| `fixture.js`, `fixture_contracts.js`, `fixturePopulation.js`, `gamestoreRows.js` | 148 / 291 / 432 / 252 | Build a throwaway game store for panel tests. |
| `panelDom.js` | 205 | DOM stub used by the `panel*.test.js` files. |
| `sellSecurity.js` | 15 | `sellSecurityFilter(params)`: the Pricer's high-sec / null-sec buyer filter, split out so it is testable without `market.sqlite` (V `sellSecurity.js:1-15`; used at `marketTools.js:12`, `:557`, `:591`). |
| Other helpers | - | `authoredMapStore.js`, `authoringContext.js`, `resourceContext.js` (Atlas Author), `marketRegionView.js`, `marketTools.js` (853 lines; the Pricer's sell finder, `handleSellFinder`; opens `market.sqlite` per query and closes it, so no handle is kept), `marketTree.js`, `luMadeStock.js`, `build_market_tree.js` (market views), `sde.js` (bare-node copy of the SDE path helper). |

### 1.3 Browser pages (`tools/lu-monitor/app/`, plain ES modules, no bundler)
- Debug (operator) page `TL/panel.html` -> `A/main.js`. Seven workspaces: Atlas (landing), Population, Economy, Market, Conflict,
  My crews (hired crews: out of use, code kept), Server (V `A/shell.js:27-35`). Largest modules: `territoryMap.js` 4167, `economy.js` 3028, `map.js` 2112,
  `population.js` 1601, `inspector.js` 1283, `server.js` 1281 lines (V `wc -l`).
- Player page `TL/player.html` -> `A/player.js` with `playerMarket.js`, `playerMarketBrowser.js`, `playerKillmail.js`,
  `playerFeatures.js`, `playerTools.js`, `playerStation.js`. In player mode the panel serves only `player*` files plus
  `fitting.js`, `core.js`, `art.js` (V `PN:439-444`). The page has a character picker in the header corner
  (`#charmenu` in `player.html`, `drawCharMenu` / `chooseCharacter` in `A/player.js:117-136`) and, in the Pricer, two checkboxes
  "High-sec only" and "Exclude null-sec" (`A/playerTools.js:196-198`, choice kept in `localStorage` key `luMonitor.sellSec`, `:150`, `:262`).

## 2. Data model and persistence

- The Monitor owns no game-store tables and writes no rows (V: no `gameStore.write` in `S`; the only store read is
  `engine.gameStore.read("miningMissionState", "/missionsByID")` at `S:6651`).
- Files it writes: the handshake `_local/luMonitor/bridge.json` = `{host, port, token, pid, startedAtMs}`, mode 0600, written on
  listen and removed on shutdown (V `S:9298-9311`, `S:9339`, `S:9383-9390`); settings through `saveConfig` into the key's own
  config file (`config/xeve.json`, `config/gameplay.json` ...) or, for the pilot count only, `saveLocalProfile` into
  `evejs.config.x-eve.local.json` (V `S:5507`, `S:5734`, `FS:322-323`); the Atlas Author document through the panel route
  `POST /api/authored/map`: a temporary file, then `fs.renameSync` onto the target (V `TL/authoredMapStore.js:75-78`).
- Everything else is module-level memory in `S` (caches, section 3) and in the page (state per module, a few `localStorage`
  keys such as `luMonitor.feed.open`, V `A/feed.js:33`).

## 3. What runs when

### 3.1 Server side
- Start: secondary-service loader -> `exec()`. Off when env `EVEJS_LU_MONITOR_BRIDGE` is `0/false/off/no` (then a stale
  handshake from this tree is removed only if no live pid owns it) (V `S:136-139`, `S:9399-9404`). `start()` returns null when
  the hireling seams (hired crews: out of use, code kept) cannot be built (V `S:9352-9356`); other seams are optional and only drop a section (V `S:258-274`).
- Token: 32 random bytes, new on every start, memory only (V `S:9358`). Listener `127.0.0.1:26051`, port override env
  `EVEJS_LU_MONITOR_BRIDGE_PORT` (V `S:128-129`, `S:141-144`). No request timeout or connection cap is set (V `S:9361`).
- No tick of its own. Work happens per request, plus off-request rebuilds (`setImmediate` and sliced builds) started by a request
  that found a stale answer (V `S:5750-5787`, `S:3663-3668`).

### 3.2 Caches and limits (the Monitor's performance contract)
| What | Value | V |
|---|---|---|
| Short window (territory, pilot activity, losses, industry) | 5 s + 1.5 s slack | `S:5105-5113` |
| Universe status (`/universe`) | `luMonitorUniverseCacheSeconds`, default 30, clamped 30-60 s; stale served up to 120 s while rebuilt | `S:5117-5127`, `S:5750`, `XEVE:1395` |
| `/universe?verify=1` drift check | at most once per 10 min | `S:5797` |
| `/pilots` | reuse 30 s, stale max 120 s, 8 answers, 2 builds at once, sliced | `S:3663-3668` |
| `/territory` | stale max 60 s, 8 answers, sliced | `S:4505-4506` |
| `/industry` | 5 s, 32 entries, rebuild at most every 120 s, stale max 300 s, 3 failures -> error state, body cache 32 MiB | `S:6473-6497`, `S:8581`, `S:9023-9041` |
| `/events` | sources stale max 60 s, 1 entry, sliced; limit max 500 | `S:7659-7670` |
| `/market` world | 180 s; unsettled stock 10 s; 5,000 stations; top 30 items; 8 station drill-downs | `S:8707-8722` |
| Bridge body | 16 KiB | `S:130`, `S:4975-4993` |
| Panel body | 8 KiB; Author map 2 MiB | `PN:102-103`, `PN:826-827` |
| Client timeouts | 4 s default; 20 s every POST; 15 s market reads | `BR:21-30` |
Uncached routes (handler called per request): `/fit`, `/fitdetail`, `/fleets`, `/fleet`, `/conflicts`, `/calls`, `/alliance`,
`/battles`, `/battle`, `/resource-sites` (V `S:9001`, `S:9048-9062`, `S:9084-9100`, `S:9215`, `S:9226-9260`). Their cost per call
is not measured (I).

### 3.3 Page side
- Debug page interval = `--interval` (default 5 s) injected as `data-poll-ms` (V `PN:79`, `PN:184`, `A/core.js:10`). Every
  interval: the OPEN workspace polls, then the watchlist; also `api/hiring` on every tab; a 1 s timer ages the source pills
  (V `A/shell.js:300-312`). Inspector and feed run their own interval timers (V `A/inspector.js:1282`, `A/feed.js:212`).
- Throttles in the page: Economy industry 30 s (V `A/economy.js:2945-2948`), Economy market 60 s (V `A/economy.js:2417`),
  Market workspace 15 s (V `A/market.js:22`), Doctrines 30 s (V `A/population.js:1160`), help calls `max(10 s, interval)`
  (V `A/hunts.js:396`). Since 1.0.2 the inspector's timer holds `api/industry` to 30 s too; opening it or switching a tab still
  reads at once (V `A/inspector.js:1096` at an earlier commit).
- A section repaint is held while a field has focus or a button is pressed in it (1.0.2, V `A/core.js:152-161` at an earlier commit), so
  Apply works on the first click. The player page's 5 s refresh leaves a focused input alone (V `A/player.js:720-730`).
- Trade wars parked by switching trade war off are not listed on the Monitor or in war status (V `SEC/factionMarkets/campaigns.js:855`,
  `warStatus.js:45` at an earlier commit).
- Player page: fixed 5 s timer, not `--interval` (V `A/player.js:901`); Killmails 30 s (V `A/player.js:26`), market book 60 s (V `A/playerMarket.js:24`), character once a minute (V `A/player.js:147`).
- Freeze stops all polls; explicit clicks still read.

## 4. Main flows

### 4.1 A read
Page `fetch("api/x")` (no-store) -> panel route (403 `PLAYER_MODE` if player mode and not allowed, V `PN:478-483`) -> `Bridge`
method -> handshake read -> `GET /x` with `Authorization: Bearer <token>` -> `measuredHandleRequest` -> route branch -> JSON with
`Cache-Control: no-store` (V `BR:125-150`, `S:8963-8972`, `S:4952-4971`). Only `GET /health` and `GET /` skip the token
(V `S:8977-8985`).

### 4.2 Bridge offline wording (`BR`)
- No handshake: probe `GET /health` on 26051 (600 ms). Answering = "server up, handshake gone, restart the server"; silent =
  "server not running or bridge off". The probe ignores a custom port (V `BR:31-36`, `BR:150-184`).
- Connect errors (`ECONNREFUSED`, ...) = "handshake exists but nothing is listening"; `ECONNRESET` says the connection was dropped
  mid-request (V `BR:205-223`). An oversize body gets a 413 that names the limit (1.0.1).
- Non-2xx with `{success:false, message}` and status < 500 = a refusal shown in the server's words, `online:true`; any other
  non-2xx = `online:false`, "Bridge returned HTTP n" (V `BR:225-239`). The client body is not size-limited (V `BR:82-109`).

### 4.3 Bridge routes (V `S:8974-9296`; method GET unless marked)
| Group | Routes |
|---|---|
| Health/context | `/health`, `/` (no token), `/context` |
| Universe | `/universe` (`?verify=1`), `/universe/retirements`, `/universe/settings` (GET + POST), `/doctrines` |
| Population | `/pilots`, `/pilots/systems`, `/fleets`, `/fleet`, `/fit`, `/fitdetail`, `/players/inventory` |
| Conflict | `/conflicts`, `/territory`, `/calls`, `/alliance`, `/losses`, `/battles`, `/battle`, `/events` |
| Economy/market | `/industry`, `/market`, `/market/orders`, `/market/stock-check`, `/market/station`, `/market/type`, `/market/type/regions`, `/market/history`, `/market/pulse`, `/resource-sites`, `/gas-sites` |
| Player | `/player/character` (`?characterID=`), `/player/orders` (`?characterID=`; branch added in 1.0), `/player/market/orders`, `/player/market/{station,type,type/regions,history,pulse,items}`, `/player/killmail`, `/player/killmails`, `/player/features` (GET + POST), `/player/settings` (GET + POST) |
| Kills | `/killmail` |
| Features | `/features` (GET + POST) |
| POST commands | `/hire`, `/order`, `/dismiss`, `/rats`, `/ratclear`, `/wreckclear`, `/teleport`, `/allianceskirmish`, `/fcduel`, `/mixedduel` (V `S:9262-9280`) |
Anything else = 404 `no such route` (V `S:9295`). The route list in the comment at the top of `S` (lines 11-67) is out of date;
trust `handleRequest`. `/allianceskirmish` and `/fcduel` have no page caller (V: 0 hits in `A/`).

### 4.4 Panel guards
- Binds `127.0.0.1` by default; `--host` changes it with no warning (V `PN:982-983`, `PN:995`, `PN:1079`). No auth of its own.
- Starts in player mode; `--debug` starts in debug (V `PN:152-154`, `PN:1002`, `PN:1074`).
- POST allow-list (V `PN:796-803`, including `/api/player/character`); `Sec-Fetch-Site`, when present, must be
  `same-origin` (V `PN:811-815`); `api/mode`, `api/player/settings`, `api/player/features`, `api/features` and,
  since 1.0, `api/player/character` also need `Content-Type: application/json`, else 415 `JSON body required` (V
  `PN:817-824`).
- Player mode allows only `PLAYER_GET_ROUTES` / `PLAYER_POST_ROUTES` (V `PN:430-438`); `/api/player/character` is in both
  (V `PN:432`, `PN:435`).

### 4.5 Character switcher (1.0; all V)
- Bridge: `loggedInCharacters(seams)` lists every logged-in character once, registry order (`S:282-296`); `pickCharacter(list, id)`
  returns the one asked for, else the first (`S:298-301`). `GET /player/character?characterID=` answers `character` plus a
  `characters` list (names only, `S:303-318`, route `S:9154-9158`); `GET /player/orders?characterID=` answers that character's open
  orders (`collectPlayerOrders`, `S:430-433`, route `S:9160-9164`). An unknown id is the first character.
- Panel: `POST /api/player/character` with `{characterID}` sets one panel-wide variable `chosenCharacterID` (0 = first), answers
  `{ok, characterID}` and never calls the bridge (V `PN:834-836`; `PN:438`). Every player read then follows it: header (`PN:547`),
  My Orders (`PN:542`), the Pricer's character (`PN:528`) and which docked pilot the Station View opens on (`PN:510-512`). The pick
  is memory only: a panel restart goes back to the first character, and all browsers on the panel share it (I: variable has no
  persistence and no per-session key). The panel adds `portraitUrl` for each listed character (`PN:549-556`); an older game server
  that sends no list gives a one-entry list.
- Client: `BR:628-638` (`playerOrders(characterID)`, `playerCharacter(characterID)`). Page: the corner opens a list only when more
  than one character is logged in (`A/player.js:117-125`); a pick fades the portrait, posts, re-reads the header and calls
  `market.characterChanged()` so an open My Orders, Pricer or Station window reads again (`A/player.js:126-136`,
  `A/playerMarket.js:969-974`).

## 5. Money and item moves

The Monitor moves no ISK or items itself. Three paths reach money through other owners:
- `POST /hire` (hired crews: out of use, code kept) runs the hireling command, which charges the hire (V `S:1387-1446`; charging is the hireling area's code).
- `POST /player/settings` `newCharacterStartingIsk`: range from the schema, 0 to 1,000,000,000,000; affects only characters
  created afterwards (V `S:5625-5633`, `server/src/config/schema/gameplay.js:61-65`).
- `POST /player/settings` `industryJobSpeedMultiplier`: saves the config, then re-times running jobs by `old/new`; if the re-time
  fails the speed stays saved, the reply says so, and saving the same speed again retries it, scaling each job once
  (1.0.2, V `S:5601-5636` at an earlier commit). The pending retry is memory only and a server restart forgets it; a later speed change then scales those jobs from the
  configured speed.

- Server workspace (1.0.2, V `A/server.js:687-691`, `S:6038` at an earlier commit): a red tile shows only when there is something to
  say: refinery runs set aside, refinery runs waiting (ore taken, not all minerals delivered for over 1 h), factory jobs set
  aside. `/economy status` has a `Held work` line (V `AT/livingEconomyRuntime.js:10109`).

## 6. Switches (default at an earlier commit)

| Key | Default | Live / restart | V |
|---|---|---|---|
| env `EVEJS_LU_MONITOR_BRIDGE` | on | restart | `S:136-139` |
| env `EVEJS_LU_MONITOR_BRIDGE_PORT` | 26051 | restart | `S:141-144` |
| env `EVEJS_LU_MONITOR_BRIDGE_HANDSHAKE` | `_local/luMonitor/bridge.json` | restart (tests) | `S:121-124` |
| env `EVEJS_LU_MONITOR_MARKET_DEBUG` | debug fields allowed | read at first use, then fixed until restart | `S:8863-8898`, `marketBrowserRoutes.js:20-23`, `:90` |
| `luMonitorUniverseCacheSeconds` | 30 (30-60) | live (read per call) | `XEVE:1395-1406`, `S:5123-5127` |
| `luMonitorMarketHistoryEnabled` | true | live (read per call) | `XEVE:1408-1418`, `marketBrowserRoutes.js:93` |
| `luMonitorEvidenceSeconds` | 120 (30-600) | read by the LU runtime, not the Monitor | `XEVE:1419-1430` |
| Panel `--port` / `--interval` / `--host` / `--debug` / `--bridge` | 26050 / 5 s / 127.0.0.1 / player / derived from db path | panel restart | `PN:982-1007` |

Settings the Monitor WRITES (owned by other areas; listed so you know the Monitor can change them):
- Operator Server tab (`UNIVERSE_SETTINGS`, V `S:5183-5284`): `skillTrainingSpeed` 0.01-1000, clamped, live through the skill
  queue owner; `populationTarget` 1,000-5,000 by 1,000 and 10,000/15,000/20,000, live re-plan, a lower value refused;
  `livingUniverseMaxMaterializedGlobal` 1-2,000, live (V read per call, `server/src/space/npc/npcPhysicalBudget.js:66-68`);
  `recruitmentRate` (`playerCorpRecruitmentRate`, 0.5-10, applies at once; 1.0.1);
  `livingConflictRoamingEnabled`, live per the comment at `S:5164-5170` (I: the module host gate read was not traced).
- Player Sandbox options (`PLAYER_SETTINGS`, V `S:5638` at an earlier commit): `recruitmentRate` (since 1.0.2, a 0.5x-10x slider in
  0.5 steps that reuses the operator entry; `S:5653`), `skillTrainingSpeed`, `industryJobSpeedMultiplier` 0.1-100,
  `sandboxRatLootChanceMultiplier`, `newCharacterStartingIsk`. Out of range = refused, never clamped (V `S:5679-5686`).
- LU features lists (`FS:39-160`): 12 player-visible keys, 1 debug-only (`livingUniverseSoloSplitMaxPerPulse`), 14 LU Corp keys
  shown read-only. Each entry says when it applies (live, restart, newWorld, newCrews, nextLogin; V `FS:12-18`, `FS:166`).
  `livingUniversePopulationSize` is written to the local profile and applies at the next start (V `FS:44-46`). The pilot-count card
  offers 5,000 (measured), 10,000, 15,000 and 20,000; only 20,000 gets the text "Experimental: tested on big machines
  only. AI pilots may react more slowly." (V `pilotCountChoices.js:12-15`, `:36`, `:73`). For the corp
  keys and why they need a restart see the corp guide, section 6.

## 7. Invariants

1. The bridge never stops a server boot: a failed listen logs, clears the handshake and returns (V `S:9370-9374`).
2. The token is never logged and lives only in memory and the 0600 handshake (V `S:9358`, `S:9298-9311`).
3. Settings writes are revision-guarded and report each key as applied or refused; they are NOT all-or-nothing: an `apply`
   setting that succeeded stays applied when a later config save fails (V `S:5481-5520`, `S:5719-5740`).
4. The universe revision is a hash of values, not a counter, so a slash-command or file edit also causes a 409 (V `S:5358-5373`).
5. Player routes answer from field lists; `/player/market/orders` forces `debug:false` (V `S:5550-5564`).
6. Only the open workspace polls; author mode never polls, so a re-read cannot wipe edits (V `A/shell.js:1-3`, `A/atlas.js:376-382`).

## 8. How to test

- Panel and client tests: `npm run test:panel` from `server/` = `node --experimental-vm-modules --test ../tools/lu-monitor/*.test.js`
  (V `server/package.json:20`). Page modules are mounted on `TL/panelDom.js`; player-mode gating runs over a real socket in
  `TL/panelPlayerMode.test.js`.
- Server-half tests in `server/tests/`: `luMonitorPlayer`, `luMonitorPlayerCharacter`, `luMonitorFeatureSettings`,
  `luMonitorMarketOrders`, `luMonitorPilotCount`, `luMonitorUiV1`, `luMonitorRuntimeReads`, `luMonitorHelpCalls`,
  `luMonitorHelpSightings`, `luMonitorMixedDuelSides`, `luMonitorNotSavingRuntime`, `luMonitorOffgridRealTime797`,
  `jobMMonitorRouteLabels`, `jobM5MonitorParts` (V `git ls-tree`).
- Tests added by 1.0 (V files present): `TL/sellSecurity.test.js` (new, 4 tests: filter off,
  high-sec only, exclude null-sec, both boxes and unknown security); `server/tests/luMonitorPlayerCharacter.test.js` (two characters
  logged in: header lists both, follows the id asked for, unknown id falls back); `server/tests/luMonitorPlayer.test.js` (`GET
  /player/orders` through `handleRequest`); `TL/panelPlayerMode.test.js` (the character pick is same-origin and JSON-body only and
  never reaches the bridge, over a real socket); `server/tests/luMonitorPilotCount.test.js` (15,000 no longer marked). I: that these
  tests fail if the behaviour breaks was not checked here.
- Tests added by 1.0.1: `TL/marketToolsHandles.test.js` (no database handle kept), `TL/launchScriptsOrder.test.js` (market tree before icons), new rows in `TL/bridge.test.js`, `TL/bridge_service.test.js` and `TL/icons.test.js` (V files present).
- New collector field in `/universe`: update `TL/operatorReadModel.goldens.json` too.
- A route test must go through `handleRequest` (or a real socket), not only the `__testing` export (rule 3).
- Lanes, slice and when tests may run: the test-infrastructure skill and repository rules; not repeated here.

## 9. Seams

- Stock files: none edited. The bridge is loaded by `server/src/secondaryServiceLoader.js` and reaches the engine through
  `engine.*` getters and `server/src/config` (`saveConfig`, `saveLocalProfile`, definitions) (V `S:164-256`).
- Other LU areas, at the call boundary only: hireling command/catalog/contracts (hired crews: out of use, code kept), chat commands, skill training control,
  industry runtime (`retimeInstalledIndustryJobs`), living universe inspect/resize, living economy snapshots, market daemon
  client, killmail state, player corporations (read-only rows in the features list).
- `server/src/_secondary/healthMonitor/` is the server health sampler, not part of the LU Monitor; the Server tab health card is
  built from `/universe` (V `A/server.js:639` `renderUniverseHealth`; V no reference to `healthMonitor` in `server/src/_secondary/luMonitor/` or `tools/lu-monitor/`).

## 10. Known flaws (open at an earlier commit unless marked fixed)

- MON-F2: fixed in 1.0.2: the two settings files answer on their own, so a saved value is no longer shown as "Not saved".
- MON-F3: fixed in 1.0.2: a failed job re-time is said plainly and can be retried. Limit: the retry is forgotten at a restart.
- MON-F4 (SEC, unsure): the panel has no auth and no Host/Origin check; same-origin checks do not stop a DNS-rebinding page;
  `--host` accepts any address (V `PN:811-825`, `PN:995`; attack not tested).
- MON-F6: fixed in 1.0.2: the inspector's periodic `api/industry` read waits 30 s, like the Economy tab.
- MON-F7 (X): the header route list in `S` and two route-name lists in comments are stale; `FS:20` names a test file that is
  `server/tests/luMonitorFeatureSettings.test.js`.

## 11. Other docs for this area (link; do not repeat)

- Player text: `docs/living-universe/guide/50-lu-monitor.md` (current, 19 Dec).
- Technical reference: `docs/living-universe/technical/50-lu-monitor.md` (dated 23 Nov; tables still useful; some lines stale,
  e.g. "six workspaces", old line numbers, and "shadowed settings can save" which the code now refuses).
- Tool readme: `tools/lu-monitor/README.md` (long operator manual and route list; check routes against `handleRequest`).
- History: `docs/LU-MONITOR.md` (crews + panel build history, mixed with hireling facts (hired crews: out of use, code kept)), `docs/LU-MONITOR-FEEDBACK-SPEC.md`
  (spec of a finished rework), `docs/BOT-PANEL.md` (Traffic panel investigation; its file names `names.json` and an outside `sidecar/monitor/server.js` are stale: `names.json` is generated, the sidecar is not in the repository). Read for "why", not for current values.
- Sandbox options for players: `docs/SANDBOX-SETTINGS.md`. Corp keys shown in the features list: `docs/LU-CORP-AGENT-GUIDE.md`
  section 6. Market data behind the Market tabs: `docs/LU-MARKET-AGENT-GUIDE.md`. Alliance test fights and spawn buttons (war off): `docs/LU-EVENTS-AGENT-GUIDE.md` section 4.4. Config layers and the live/restart tags: `docs/LU-PERF-AGENT-GUIDE.md` section 6.
