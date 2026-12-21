# LU Command - agent guide

Status: written 19 Dec 2026, checked against LU 261219.1. Audience: coding agents and developers who change LU Command
(the in-game RTS window over the star map: hired crews (being removed after 1.0), corp op squads, crew grid, zoom map) or the client-delivery path
that carries every LU window to the client at login. Read this before touching any file in section 1.

Tags: **V** = read in code at LU 261219.1, cited as `file:line`; **I** = inferred (reason given). Line numbers drift:
search by function name first, use the number only as a hint. Short names:
`LC/` = `server/src/_secondary/luCommand/`, `CD/` = `server/src/_secondary/clientDelivery/`,
`PC/` = `server/src/_secondary/playerCorporations/`, `UI2/` = `server/src/_secondary/luCorpUi/`,
`XEVE` = `server/src/config/schema/xeve.js`, `svc` = `LC/luCommandService.js`, `win` = `LC/client/window.py`,
`zoom` = `LC/client/zoomView.py`.

Boundary: the LU Corp window (its page code, corp ops, recruitment, programs, money) belongs to
[LU-CORP-AGENT-GUIDE.md](LU-CORP-AGENT-GUIDE.md) (sections 1.4, 1.5, 6). This guide covers only how LU Command carries
that window and where its handlers call into corp code. The step-by-step delivery mechanism, the client class list and
the visual description of the window are in [CLIENT-UI-DELIVERY.md](CLIENT-UI-DELIVERY.md); this guide links to it
instead of repeating it.

## 0. Rules before you edit

1. **LU Command is hidden in the public 1.0 build.** `luCommandWindowEnabled` defaults to `false` (V `XEVE:789-791`).
   Test every change with the switch OFF as well as ON: OFF must still deliver the login module, because LU Corp rides in
   it (V `LC/server.js:204-206`, `enabled: true`).
2. **The Command-off build only REMOVES code, by exact text.** `COMMAND_OFF_EDITS` are four literal
   `String.replace` anchors in `window.py` (V `LC/server.js:138-148`). If you touch any of these four lines
   (`win:1111`, `:1147`, `:3744`, `:3756`) update the anchor in the same change and run `luHideCommandOps.test.js` (H2b
   pins each anchor exactly once, no Python needed: V `server/tests/luHideCommandOps.test.js:90-95`). A missed anchor
   silently ships the Command button in the public build (flaw CMD-6).
3. **The login module is one Python 2.7 compile unit made of five files** joined in order: `lu_ui.py`, `window.py`,
   `regionSpread.py`, `zoomView.py`, `corpLoader.py` (V `LC/server.js:29`, comment :23-28). A Python `import` of a second LU file cannot
   work. ASCII bytes only (V `LC/server.js:165`, CLIENT-UI-DELIVERY "Before you change client code").
4. **Size budgets are tests, not comments.** Login module as sent (stripPython + deflate 9 + base64) <= 200,000 bytes and at
   most 4,000 bytes over the 129,056 base (V `server/tests/luCommandPageSplit.test.js:42-57`); Corp chunk <= 262,144
   (V same file :59-67). The "about 217 KB" comment in `CD/clientLoginDelivery.js:31` is stale (flaw CMD-18).
5. **LU Command stores nothing.** All writes happen in the callees (hireling command, crew ship orders, corp services).
   Money and save order rules are theirs; never add a store write or ISK move inside `svc` (V section 2).
6. **Every request is JSON text, bounded and whitelisted.** Use `decodeRequest(args, new Set([...]))` (V `svc:124-133`,
   4096-byte cap `svc:15`); an unknown field is refused. A normal "no" is `{success:true, ok:false, message}`; a thrown
   error becomes `{success:false, message}` (V `svc:151-171`).
7. **Any handler that changes corp state must not be in `READS`** or the 5 s GetCorp cache serves stale data (V `svc:1984-1996`).
   A new read-only handler should be added to `READS`, or every call clears that cache (flaw CMD-15).
8. **A new "Command-only" handler must be added to `COMMAND_ONLY_HANDLERS`** (V `svc:149`) or it stays reachable with the
   switch OFF (flaw CMD-5).
9. **A client change reaches a player only at their next login** (corp page code: at the first Corp open after that
   login). Agents never start or restart the EVE client; ask for a re-login or use the dev loop in CLIENT-UI-DELIVERY
   "Development loop" (I: sections 3 and 4.4).
10. Check section 10 for flaws in the code you touch, and add a test that FAILS on today's code before fixing.

## 1. Module map (V `wc -l` at LU 261219.1)

### 1.1 Server
| File | Lines | Job |
|---|---:|---|
| `LC/server.js` | 221 | Secondary-service entry (always enabled, :206). `exec()` :207-219 registers the `luCommand` RPC service and the client module with clientDelivery. Builds the login source (`readClientSource` :125-131), the Corp page chunk (`readClientPageText` :152-167, `readClientPageSource` :172-186), theme and layout lines, and the Command-off edits (:138-148). |
| `LC/luCommandService.js` | 2126 | The `luCommand` RPC service: 37 `Handle_*` methods (:1033-1946), op squads shown as crews (:532-976), GetCorp reply cache (:247), order token bucket (:412-424), `open()` for `/lucommand` (:1950-1980, not a `Handle_` method), lazy default wiring (:2022-2097), `lu-client.log` writer (:2099-2110). |
| `LC/crewGrid.js` | 573 | Grid snapshots for a crew: live from the space scene or simulated (`createCrewGrid` returns `summarize, snapshot, pilotSnapshot, beltState, orderContext`). |
| `CD/clientLoginDelivery.js` | 215 | Module registry; `compose()` :146 wraps the stock login expression once per module; `acknowledge()` :178 answers `ClientReady`. Shared by every LU client module (LU Command, LU missions client, Corp UI v2). |
| `CD/bootstrap.py` | 174 | Runs in the client once per module per login: waits for `sm`/`session`, calls `ClientReady`, fetches the source if needed, evals it, calls `install()`. |
| `CD/clientPythonSource.js` | 57 | `stripPython`: empties comment and blank lines, keeps line numbers so client tracebacks match the files. |
| `PC/luCommandBridge.js` | 647 | `buildCorpDependencies()` = the `corp` object `svc` reads (V `svc:2088`). Corp guide section 1.5 owns it. |

### 1.2 Client (`LC/client/`)
| File | Lines / bytes | Job |
|---|---|---|
| `lu_ui.py` | 1084 / 47,860 | Widget kit, theme merge, layout engine, client error sink (`lu_report_error`, `lu_run`). Shared with the Corp window. |
| `window.py` | 3758 / 189,549 | `install()` :854; `Controller` :923 (events, open, watch, dispose); `RtsLayer` :1463 (HUD on one star map); `NeocomButton` :3554; `StarMap` key patch :3673. Poll constants `POLL_MS = 4000`, `GRID_POLL_MS = 2000` (:9-10). |
| `regionSpread.py` | 81 / 3,719 | GENERATED region offset table for the zoom map (`tools/lu-command/build-region-spread.js`, header :1-5). Do not hand-edit. |
| `zoomView.py` | 5111 / 259,920 | The zoom map: cluster -> region -> system -> planet -> grid in one camera; `make_zoom_view(kit)` returns `ZoomView`. Half of the login module by size. |
| `corpLoader.py` | 184 / 8,073 | Lazy loader of the Corp page chunk and the LU Corp Neocom button (boundary). |
| `layouts/command.*.json` | 8 files | HUD layouts (page `command`): banner, card, drawer, feed, overview, readout, roster, topbar. Ride in the login module. The other 27 files in `layouts/` are Corp pages (corp guide, LU-UI-MODDING). |
| `theme.json`, `lu_ui_pages.py`, `corpWindow.py` | | Corp chunk only (boundary). |

### 1.3 Stock hooks and helpers
| File | Job |
|---|---|
| `server/src/network/tcp/handshake.js:182-191` | `composeClientLoginDelivery`: finds the delivery through `globalThis[Symbol.for("lu.clientLoginDelivery.v1")]`; none or a throw -> stock login unchanged (V). |
| `server/src/services/chat/chatCommands.js:403, 603, 1391-1395` | `lucommand` in the command list, help line, handler -> `openForSession` (V). |
| `XEVE:787-826` | `luCommandWindowEnabled`, `luCorpOpsEnabled`, `luCorpUiMode` (V). |
| `tools/lu-update/set-corp-ops-on.py` | Install-time flip for `luCorpOpsEnabled` (V header :1-15); see LU-UPDATE-UPDATE. |
| `tools/lu-command/lu-ui-check.js`, `lu-ui-schema.json` | Layout checker (named in LU-UI-MODDING; I: not read here). |

## 2. Data model and persistence

- **No table, no row, no file of its own.** No store write in `LC/*.js`; the store reads are the table write generations for the
  cache stamp (V `svc:2091`) and the saved belt rows (V `svc:2048`, below). Everything else is per-process memory and is lost on restart (V):
  `readySessions` WeakSet (`svc:248`), `orderBuckets` Map <= 512 (`svc:92-94`), `clientErrorWindow` Map (`svc:251`),
  `corpReplies` 5 s cache (`svc:247`), crewGrid `origins` <= 64 and system cache 10 s (`crewGrid.js:14, 20-21`),
  `pageEncoded` (`LC/server.js:171`), per-module encoded source (`CD/clientLoginDelivery.js:104-112`).
  Client state such as control groups and formations lives in the client controller only (V `win:947-948`; lost at re-login, I: a new login builds a new controller).
- **What it reads:** hireling contracts of the pilot in state `active|paused` (hired crews: being removed after 1.0) (V `svc:1000-1005`); saved rock rows of a belt
  through `beltState` (V `crewGrid.js:543-563`, injected `readBeltRows` :546, wired to
  `miningRuntimeState.readPersistedSystemEntities` at `svc:2048`; a belt with no rows reads as unknown, which the grid treats as full);
  corp tables listed in `CORP_REPLY_TABLES` for the cache stamp (V `svc:195-203`).
- **Old worlds:** nothing to migrate for Command itself (V: no store writes). What an existing install keeps is a config
  question, see section 6.
- **Logs:** client tracebacks go to `lu-client.log` in the data root's `logs` folder, hourly-rotated (V `svc:2099-2110`,
  bounds 3000 chars a line and 20 lines a minute per character, `svc:16-17`).

## 3. What runs when

- **Server: no tick, timer or deadline queue.** Everything is request-driven (V: no `setInterval`/scheduler in `LC/*.js`).
- **Login:** the handshake calls `compose` (V `handshake.js:182`). LU Command's deflated source is far over the 64 KiB inline
  limit (V `CD/clientLoginDelivery.js:33`), so it always goes as bootstrap only and the client fetches the source right
  after login through `ClientReady` stage `source` (V `CD/clientLoginDelivery.js:152-163, 183-185`; I that it is always
  over: the test budget alone is 129-133 KB as sent). `readClientSource` re-reads and re-strips the five files at every
  compose and every source fetch; only the deflate is cached while the text is the same (V `LC/server.js:125-131`,
  `CD/clientLoginDelivery.js:104-112`).
- **Install:** `bootstrap.py` waits up to 240 x 500 ms for `sm`/`session`, then per character tries `ClientReady` up to
  6 x 1.5 s, evals the module, calls `install()`, acknowledges `installed` (V `CD/bootstrap.py:64-76, 135-168`). The
  server then puts the session in `readySessions` (V `svc:1039`).
- **Client polling (only while the zoom view is open):** `GetState` every 4 s (refetch when older than 3.5 s),
  `GetSystem` once per system, `GetGrid` every 2 s for a live grid and 4 s for a simulated one (V `win:9-10`,
  `win:3318-3332`; zoom grid discs: `zoom` `GridLoop` :3549, a 250 ms loop asking each visible disc at the same 2 s / 4 s pace).
- **Corp page chunk:** fetched once per character module on the first Corp open (`GetClientPage`), then reused until the
  next login or character change (V `LC/client/corpLoader.py:42-73, 98-100`).
- **GetCorp cache:** key `corporationID:characterID`, stamp = write generations of the nine corp tables; hit only if the
  stamp is equal and the entry is under 5 s old; every non-`READS` handler clears the whole cache before and (async) after
  it runs; the `ops` part is never cached (V `svc:204, 240-247, 1326, 1984-1996`).

## 4. Main flows

### 4.1 Delivery and open
Full step list and sequence diagram: CLIENT-UI-DELIVERY "How it works". LU Command specifics (V):
1. Module text = `LU_CORP_WINDOW_MODE = "<mode>"`, then `LU_UI_COMMAND_LAYOUTS_JSON = ...`, then the five files, then
   `stripPython`; with Command OFF it goes through `withoutCommand` first (`LC/server.js:125-131`).
2. Per-process token (`CD/clientLoginDelivery.js:89`) and `VERSION = "0.20.0"` (`svc:14`) must both match in
   `acknowledge`, else `STALE_CLIENT_CODE` (`CD/clientLoginDelivery.js:181-183`).
3. Open triggers, all requiring `readySessions`: `/lucommand` -> notify `OnLuCommandOpen`, `/lucommand view` ->
   `OnLuCommandOpenView`, `/lucommand corp` -> `OnLuCommandOpenCorp` (`svc:1950-1980`). Not ready -> one of three
   texts from the client's last `ClientReady` stage (`notLoadedMessage`): stale client code (the only "server restart or update" text),
   code arrived but did not finish installing, or the client never reported in (CMD-3/CMD-25 fixed in 1.0.1). The Neocom button and the `V` key on the
   3D star map open the same zoom view client side (`win:3554`, `:3673`).
4. In the client, `Controller.watch` attaches an `RtsLayer` to the stock map view every 500 ms while usable
   (`win:1147-1171`); `open_command` opens the star map and enters the zoom view (`win:1111-1130`).

### 4.2 Hired crews (the `/hireling` path)
**Hired crews are an early concept being removed after 1.0; do not build on it.** The removal keeps the window, corp op squads (4.3), the corp pilots/fleets pages and the grid code they use; only the `Hire`/`Order`/`Dismiss` crew path and the hired-crew grid go.
`Hire` checks the crew package id, then runs the text command `hire crew <id>` through
`executeIndustrialHirelingCommand`, the same path as `/hireling` and LU Monitor (V `svc:1-6, 1164-1173`). `Order`
whitelists `mine`, `haul`, `escort`, `standby`, `home`, `withdraw` (V `svc:43`), spends an order token, and for a crew with hulls out on
another belt runs `order <s> standby` and then `order <s> mine <site>` as two commands (V `svc:1176-1203`; flaw CMD-1).
`Dismiss` runs `dismiss <serial>` (V `svc:1940-1946`). All prices, payroll and refusals are the hireling command's
(see the hired-crews docs in section 11).

### 4.3 Corp op squads as crews
For each op in `rallying|running|returning` and each squad with live attendees, a pseudo-crew is built with serial
`100000 + op.serial * 10 + squadIndex` (V `svc:60-64, 787`); the squad index must stay below 10 (V `svc:61`).
`findOpSquad` recognises serials >= 100000 (V `svc:848-853`). Orders go to `ops.orderSquad/fleetOrder/shipOrder/sendHome/
joinSquad/moveOp` in `PC/playerCorpOps.js` (corp guide section 4). Combat squads take 15 per-hull order kinds
(V `svc:69-85`); warp/align targets may be anywhere in the system (V `svc:87`).

### 4.4 Crew grid
`GetGrid` serial 0 = the pilot's own grid, an op squad serial = its op grid, else the hired crew's grid (hired crews: being removed after 1.0); a crew between
systems has no grid (V `svc:1145-1162`). Live when the crew's saved entity ids still exist in the scene (V
`crewGrid.js:142-168`); the grid is drawn around one origin kept until the crew's centre drifts 20 km (V `:116-123`);
radius 150 km, at most 80 entities and 40 rocks (V `:10-12`). Not live -> `simulatedSnapshot` places hulls on a ring,
LU flights at seeded positions and seeded rocks (14 when the belt has no saved rows), marked `live:false`
(V `crewGrid.js:423-496, 471-473`). Per-hull orders are checked against live scene ids, at most 40 ships, targets within
150 km of the origin (V `svc:55, 1205-1283`, ids check `:1219-1226`).

## 5. Money and item moves

LU Command moves no ISK and no items itself (V: no wallet or item call in `LC/*.js`). Handlers that cause moves in their
callees: `Hire`/`Dismiss` (hireling payment and payroll) (hired crews: being removed after 1.0), `AcceptApplication` (join bonus from the corp recruitment
division), `StartCampaign`, `SetBuyback`, `SetSrp`, `ApproveClaim`, `DenyClaim`, `IssueHull`/`ReturnHull` (corp hangar
items), `CorpCall` (for example the spending reserve), and the op handlers (V handler list `svc:1286-1938`). Their keys and
save order are documented in the corp guide section 5 and [LU-FREIGHT-AGENT-GUIDE.md](LU-FREIGHT-AGENT-GUIDE.md) sections 4.8-4.10 and 5 (hired crews: being removed after 1.0). These handlers carry no request id and no order
token (V: `spendOrder` is called only in `Order`, `ShipOrder`, `OrderSquad`, `FleetOrder`, `MemberOrder`, `MoveOp`,
`svc:1184, 1210, 1751, 1785, 1825, 1849`); safety against a double click rests on the callee (flaw CMD-4).

## 6. Switches

| Key | Section / env | Default at LU 261219.1 | Read where | Live or restart |
|---|---|---|---|---|
| `luCommandWindowEnabled` | `industrialHirelings` / `EVEJS_LU_COMMAND_WINDOW_ENABLED` | **false** (V `XEVE:787-797`) | `LC/server.js:118-120` (login source, Corp chunk line), `svc:390-392` (each request) | Code reads the live config object on every login and request (V). A hand edit of `config/xeve.json` is loaded only at server start (V `server/src/config/manager.js:1135-1139`; `saveConfig` re-applies live, `:1121`, but no Monitor control writes this key: V `LU Monitor featureSettings.js` has no entry). So: restart, then players log in again. |
| `luCorpOpsEnabled` | `luCorpUi` / `EVEJS_LU_CORP_OPS_ENABLED` | **false** (V `XEVE:798-810`) | Corp chunk line `LC/server.js:162`; `svc:404`; op refusals in PC | Corp guide section 6. |
| `luCorpUiMode` | `luCorpUi` / `EVEJS_LU_CORP_UI_MODE` | `tokeiito` (V `XEVE:812-826`) | `UI2/mode.js` | **No effect in 1.0:** `V2_PARKED = true` makes `readMode` return the default whatever is stored (V `UI2/mode.js:17, 26-28`). |

**What `luCommandWindowEnabled = false` does (V):**
- Login module: the four `COMMAND_OFF_EDITS` remove the Command Neocom button, the star-map keys (`V`), the open path and
  the attach loop (`LC/server.js:138-148`). The LU Corp loader and its Neocom button stay, and so does the staff-only
  Server Health button (`install_health_button` `win:3620`, installed at `:3755`).
- Corp chunk: `LU_COMMAND_ENABLED = False`, so LU Corp hides "Open LU Command" (`LC/server.js:159-162`).
- Server: `GetState`, `GetSystem`, `GetGrid`, `Hire`, `Order`, `ShipOrder` are refused with "LU Command is turned off in
  this build. LU Corp works as usual (/lucommand corp)." (`svc:148-149, 1997-2005`); `/lucommand` and `/lucommand view` get
  the same message, `/lucommand corp` still opens LU Corp (`svc:1950-1953`).
- NOT refused: `Dismiss`, `OrderSquad`, `FleetOrder`, `MemberOrder`, `MoveOp` and all corp handlers (`svc:149`). "Command
  hidden" means the UI is hidden plus six refusals, not every Command RPC refused (flaw CMD-5).

**Code default vs schema default:** the code tests `!== false` (V `LC/server.js:119, 122`, `svc:391, 404`), so an object
without the key reads ON. The real config object starts from every schema default (corp guide section 6, "How settings
arrive"), so at runtime the key is always present; only tests or callers passing a bare object see ON.

**What an existing install keeps (V `server/src/config/manager.js:1049-1063`):** on start the config manager writes a key
only when it is MISSING from the file, with its schema default. An install whose `config/xeve.json` already holds
`luCommandWindowEnabled: true` (written by an earlier build) keeps LU Command visible; a fresh install, or a file without
the key, gets `false`. The repo's tracked `config/xeve.json` does not carry the key (V `git grep`), so fresh installs get it
from the schema. Operations: see LU-UPDATE-UPDATE "Settings that ship off in the 1.0 public build" and the flip script.

**Other settings Command reads (V; the crew keys are for hired crews, which are being removed after 1.0):** `industrialHirelingsMaxActivePerCharacter` (crew limit, `svc:995-998`); gates
`industrialHirelings`, `industrialMiningCrews`, `industrialHirelings.remoteSites` (`features()`, `svc:394-399`) and
`industrialHirelings.gasSites` (gas crews in the catalog, `svc:979`); `miningNpcManagedDefenseScanRangeMeters`
(`crewGrid.js:135-138`). In the tracked `config/xeve.json` hirelings are off and mining crews are on
(`industrialHirelingsEnabled: false`, `industrialMiningCrewsEnabled: true`, V).

## 7. Invariants (break one = bug)

1. The login module is exactly five files evaluated as one module (V `LC/server.js:29`, comment :23-28).
2. A page name maps to a fixed server-side entry, never to a path (V `LC/server.js:32-38`, `:153`).
3. Client and server must agree on token and `VERSION`, else `STALE_CLIENT_CODE` (V `CD/clientLoginDelivery.js:181-183`,
   `svc:1053`). `GetClientPage` checks `VERSION` only (flaw CMD-13).
4. Command-off edits only remove code and leave the module byte-identical with Command ON (V `LC/server.js:133-137`,
   test `luHideCommandOps.test.js` H2/H2b).
5. Login module <= 200,000 bytes as sent and <= 4,000 over its base; Corp chunk <= 262,144; corp page code never in the
   login module; HUD layouts never in the Corp chunk (V `luCommandPageSplit.test.js:33-67`, `luCommandHudRender.test.js:159`).
6. Whole login payload within 256 KiB on staff and player logins, with every registered module listed (V
   `CD/clientLoginDelivery.js:20-23`, `clientLoginDeliveryHandshake.test.js:72-123`).
7. The server never trusts client ship ids: checked against the live scene, <= 40 per order (V `svc:55, 1219-1226`).
8. Op squad index < 10 (V `svc:61`).
9. Corp state changes go through a handler not in `READS` (V `svc:1984`).
10. A bad HUD layout never removes the HUD: it falls back to the built-in order (V `win:826-834, 1797-1815`).

## 8. How to test

- Fast lane from `server/`: `npm test` (runs `tools/fast-lane.js` with `tests/quiet.env`); one file:
  `node --env-file=tests/quiet.env --test tests/<file>.test.js` (V `server/package.json`, `tools/fast-lane.js:49`).
- Server side: `luCommandService.test.js` (60 tests, stub deps, includes grid origin rows), `luHideCommandOps.test.js`
  (20: both switches, anchors, refusals, flip script), `luCommandPageSplit.test.js` (budgets), `clientLoginDelivery.test.js`,
  `clientLoginDeliveryHandshake.test.js`, `luCommandClientErrorLog.test.js`, `luCommandGasCrew.test.js`,
  `luCorpUiSeam.test.js`, `playerCorpLuCommandBridge.test.js` (V file list, `git ls-files server/tests`).
- Client side (Python helpers in `server/tests/helpers/luCommand/`): `luCommandHudRender.test.js` (HUD vs the recorded base
  `fixtures/luCommandHudBase.json`, with mutants), `luCommandZoomMap3D.test.js`, `luCommandCrewFraming.test.js`,
  `luCommandRegionSpread.test.js`, `luCommandServerHealthButton.test.js`, `clientPythonSource.test.js`,
  `playerCorpLuUiKit.test.js` (the Python 2 source guard over every login file).
- **Python rows skip when `python3` is missing** (V `luCommandHudRender.test.js:36`, `luHideCommandOps.test.js:278`).
  A green run with skips does not prove the client: check the skip count. The helpers run the client code under Python 3;
  the real client is 2.7 (flaw CMD-21).
- No automated test draws the zoom map's `Frame`/`Draw`; the real client is checked by hand through gridcheck
  (CLIENT-UI-DELIVERY "How it was verified").
- Rule: prove a fix with a test that fails on the old code; for a client change also see it in the running client.

## 9. Seams

With stock EveJS (V): the handshake login hook (`handshake.js:182-191`); the `/lucommand` chat command
(`chatCommands.js:403, 603, 1391-1395`); three schema keys (`XEVE:787-826`). In the client, no stock file is changed:
`win` monkey-patches `MapViewPanel.OnShortcutKeyDown` (undone only if still ours) and registers Neocom buttons through the
client's Neocom extension classes (`win:3554-3618, 3673-3725`). Gridcheck patches inside `buildTidiSignedFunc`; LU wraps
its call site, so both coexist (CLIENT-UI-DELIVERY "How it works").

With the rest of LU: hireling command and contracts (crews) (hired crews: being removed after 1.0), `miningNpcOperations` crew ship orders, the space scenes and
ambient traffic flights (grid), `miningRuntimeState` saved rock rows, corp ops and services through
`PC/luCommandBridge.buildCorpDependencies()` (corp guide 1.5), LU missions client and Corp UI v2 as other modules on the same
delivery (`server/src/_secondary/luMissionsClient/service.js:66`, `UI2/server.js`).

## 10. Known flaws (ids from the LU team's flaw list; none reproduced by a test yet)

Severity: M money/data, S stuck, W display, P perf, X maintenance. In the public 1.0 build most Command paths are off
(section 6), so the flaws below bite only where `luCommandWindowEnabled` is true, unless noted.

| Id | Sev | Flaw (V file:line) | Workaround |
|---|---|---|---|
| CMD-1 | S | (hired crews: being removed after 1.0) `Order` with a belt on a crew already out: `standby` then `mine` as two commands; if `mine` is refused the crew is left on standby and only the second refusal is shown (`svc:1189-1199`). | Give the mine order again. |
| CMD-2 | S | Any exception in the zoom view's frame loop closes the whole view; only a game-log notify line, no `lu-client.log` traceback (`zoom:3532-3542`). `GridLoop` and `Poll` swallow errors silently (`zoom:3566-3569`, `win:1652-1655`); `GridPoll` closes the grid with an alert instead (CMD-9). | Reopen; reproduce with gridcheck for a traceback. |
| CMD-3 | S | FIXED 1.0.1: a failed source fetch is retried within the connect attempts (6 x 1.5 s); only when all fail does the client print `SOURCE_FETCH_FAILED` once, and `/lucommand` says "did not finish installing" (no restart blame; `CD/bootstrap.py`, `svc` `notLoadedMessage`). | Log in again. |
| CMD-4 | M (unsure) | Money handlers (`Hire`, `AcceptApplication`, `StartCampaign`, `CorpCall`, programs) have no request id and no order token; double-click safety rests on the callees (section 5). | None needed if callees refuse repeats (not traced). |
| CMD-5 | X | Command OFF refuses only six handlers; `Dismiss`, `OrderSquad`, `FleetOrder`, `MemberOrder` still answer a direct RPC (`svc:149`). Likely intended for running ops; not documented elsewhere. | Know it when you rely on "Command off". |
| CMD-6 | X | Command-off edits are exact-text replaces; a moved anchor silently leaves the piece in the public build (`LC/server.js:144-148`). Only test H2b catches it. | Run `luHideCommandOps.test.js` on every `window.py` change. |
| CMD-7 | W | `luCorpUiMode` schema text describes `ours` as working; `V2_PARKED` ignores it (`UI2/mode.js:17`, `XEVE:812-826`). | Do not offer the setting. |
| CMD-8 | W | `/lucommand` with no active service says "off on this server (luCommandWindowEnabled)", but the module always loads; the real cause is a failed `exec()` (`svc:2014-2017`). | Check the server start log. |
| CMD-9 | W | Flat grid view closes on one failed `GetGrid`, including a network blip (`win:3318-3332`). | Reopen. |
| CMD-13 | W | `GetClientPage` checks `VERSION`, not the per-process token; only matters for hot edits without a restart (`svc:1048-1058`). | Restart + re-login after client edits. |
| CMD-14 | P | One `GetState` calls `ops.describe` three times; each squad order or grid poll rebuilds every op squad (`svc:762, 862, 876, 848-853`). Cost not measured. | - |
| CMD-15 | P | `LogClientError` is not in `READS`, so each client error line clears the GetCorp cache (`svc:1984`). Bites with Command OFF too (LU Corp uses it). | - |
| CMD-17/18 | X | `VERSION` is a hand-kept constant; stale size comments ("about 217 KB", "244,8xx", bridge header names old modules) (`svc:14`, `CD/clientLoginDelivery.js:31`, `luCommandPageSplit.test.js:43`). | Trust the tests, not the comments. |
| CMD-21 | X | Client test rows skip without `python3` and run under Python 3, not 2.7 (section 8). | Check skip counts. |

Smaller items (simulated-grid wording, origin eviction order, move-order origin race, unpruned error map, silent Neocom install
failure, the giant client closures) are in the LU team's flaw list only.

## 11. Other docs for this area (link, do not repeat)

- [CLIENT-UI-DELIVERY.md](CLIENT-UI-DELIVERY.md): the delivery mechanism, client classes known to work, mistakes already
  made, the gridcheck dev loop, and the full visual description of the LU Command window (zoom view, ship orders, combat
  orders). Main developer reference for client code; parts are stale (gridcheck tool paths, one crew-setting default):
  see the doc-fix list kept with the LU team.
- [CLIENT-CODE.md](CLIENT-CODE.md): how to read the client's own Python (`code.ccp`). Current.
- [LU-UI-MODDING.md](LU-UI-MODDING.md): editing layouts and the theme (Corp window and the `command.*` HUD layouts).
  Its "next Corp open" timing is not exact (section 3 above).
- [LU-CORP-AGENT-GUIDE.md](LU-CORP-AGENT-GUIDE.md): the Corp window, corp ops, switches, money. Owner of everything corp.
- [LU-FREIGHT-AGENT-GUIDE.md](LU-FREIGHT-AGENT-GUIDE.md): hired-crew contracts, orders, expiry and ore handover behind the `/hireling` path (hired crews: being removed after 1.0).
- [LU-UPDATE-UPDATE.md](LU-UPDATE-UPDATE.md) "Settings that ship off in the 1.0 public build": install-side handling of
  both switches and the Operations flip.
- Player text: `living-universe/guide/50-lu-monitor.md` "In the game: LU Command" (current, includes the hidden note) and
  `living-universe/guide/02-first-days.md`. `RTS-IDEA.md` is an idea document only (historical).
- `living-universe/technical/50-lu-monitor.md` also describes LU Command but is older (11-23) and predates the Corp
  window and hide-switch work: partly stale, prefer this guide.
- `living-universe/technical/90-file-index.md` lists the files; its LU Command row is slightly stale (says four sources).
