# Driving the server from an external app

How a process that is not the EVE client reads this world and orders bots around. Everything here
exists on branch `feature/combat-crews` today; none of it needs a core file edit. Surveyed
2026-08-22 by reading the source and grepping the routes — the gateway and bridge were not
exercised end-to-end, so treat exact payload shapes as things to confirm at the first call.

Read this before scoping an RTS layer, a fleet commander, or any companion app. The command
channel, the bridge pattern, and the in-engine order seam already exist; what does not exist is an
order *queue*, and the two capacity ceilings at the bottom bound what "commanding a fleet" can mean.

## Two working command surfaces

### The web gateway: declared browser-call policy

`server/src/_secondary/express/evejsWebGateway.js` serves `/_evejs-web/v1` on port 26002. Auth is
the `x-evejs-web-token` header against `EVEJS_WEB_GATEWAY_TOKEN`; loopback peers get in without a
token. ~27 routes: `/call`, `/bound/bind` + `/bound/call`, `/session/select` (mints a persistent
session, returns a `bridgeSessionID`), `/space/snapshot`, `/session/flight-status`, `/chat/read`,
`/chat/send`, `/character-control/claim|renew|release`, SSE at `/events`.

**Browser calls require declared session scope and dispatch paths.** Character calls use a
live `bridgeSessionID`, mutations require top-level `confirm: true`, and nested bind calls
receive the same authorization checks as ordinary bound calls. Calls with unresolved
ownership or privilege checks, including `slash.SlashCmd`, are refused. See
[Browser service-call policy](WEB-CALL-POLICY.md) for companion compatibility and the blocked
audit findings. `/chat/send` broadcasts local chat and never reaches the command dispatcher.

### The bridge pattern — the shape to copy for real features

`server/src/_secondary/luMonitor/server.js` is the validated template: a hand-rolled `http` server
on `127.0.0.1:26051`, auto-discovered by the secondary loader, zero core edits. Routes `/health`,
`/context`, `/hire`, `/order`, `/dismiss`, `/rats`, `/ratclear`. Auth is a handshake file at
`_local/luMonitor/bridge.json` — host, port, random token, pid — written at listen, deleted at
shutdown, so its absence *is* the "server down" signal. Kill switch `EVEJS_LU_MONITOR_BRIDGE=0`.

Its `performOrder` is the whole external-command pattern in ~45 lines:
`findSessionByCharacterID(characterID)` → `executeIndustrialHirelingCommand(session, "order 3 mine")`
→ return the server's own reply verbatim. The bridge reimplements no game rule — docked checks,
security bands, error wording all stay in the mod, so a button and a slash command cannot drift.

**`executeChatCommand` itself works the same way, which opens all 309 commands rather than one.**
`performSpawnRats` in the same file is `executeChatCommand(session, "/npc 5 guristas", null, {})` —
the `null` is the chat hub, and `emitChatFeedback` does nothing without one, so the answer comes
back to the caller instead of into the player's chat window. Replies now carry
`{handled, success, message}`. The handler reports acceptance or refusal directly;
LU-Monitor uses that boolean. Amount caps, in-space checks and pool resolution stay
in the handler. See [the mod API](MOD-API.md#command-replies-and-standing-orders) for
reply and order-ID semantics.

A new control surface (an `rtsBridge`, say) should be a sibling copy of this file wired to the
seams below, not a new route on the gateway — and per the seam pilot's lesson, register each hook
in its own `try`/`catch`.

## The in-engine order seams

**Materialized bots: `npcService.issueManualOrder(entityID, order)`** (implemented in
`space/npc/npcBehaviorLoop.js`, re-exported from `npcService.js` alongside `wakeNpcController`).
The order shape, per `normalizeManualOrder`:
`{type: attack|orbit|follow|holdFire|stop|returnHome, targetID, movementMode, orbitDistanceMeters,
followRangeMeters, allowWeapons, keepLock, allowPodKill}`. Issuing one promotes a` nativeAmbient`
controller to `nativeCombat` and zeroes its think timer so it re-decides on the next tick. Follow
with `wakeNpcController(entityID, 0)`. Existing callers prove the seam end-to-end:
`/capnpctarget` (`services/chat/capitalNpc/capitalNpcCommandHandlers.js`) and the mining/hireling
bridge (`services/mining/miningNpcOperations.js`).

**It is one latched slot, not a queue.** An accepted request returns an opaque `orderID`,
also stored on the standing `manualOrder`. A replacement receives a fresh ID, a refusal
preserves the current ID, and clearing the slot removes it. Compare IDs to distinguish
your standing order from a later one. Waypoints and completion tracking stay in the
external app; acceptance does not mean arrival or a kill.

`setBehaviorOverrides(entityID, overrides)` is the companion knob for per-bot tuning — Living
Universe already drives it from `livingUniverseRuntime.js`. Commit `74700c8` widened the
friendly-fire gate so a manual `attack` order can target another NPC; before that, NPC-vs-NPC
combat was impossible.

**Virtual flights: `scheduleEncounter` in `livingConflictRuntime.js`** accepts explicit
`attackerFlightIDs` / `defenderFlightIDs`, so an external planner can stage fights between Living
Universe flights that have no controller yet. This is the only order channel for the virtual layer
— see the ceiling below.

**Reads come from SQLite, not the bridge.** `tools/lu-monitor/` opens
`_local/gameStore/gamestore.sqlite` with `mode=ro` and reads the `npcRuntimeState` grouped rows
(pilots, flights, encounters, roaming groups) — the query patterns and the prebuilt name cache are
in `tools/lu-monitor/bots.js` and `names.json`. Snapshot staleness is ~25 s at 5,000 actors
([BOT-PANEL.md](BOT-PANEL.md#the-25-second-problem)); design displays around it rather than
fighting it. `npcRegistry.listControllersBySystem` is the live-side read, with one loose end:
controller records are plain spread objects, so pin the field shape before serving it to a UI.

## The two ceilings

- **Only materialized bots have controllers**: 180 ships globally, 64 per system. "Command the
  fleet in Tama" means at most 64 hulls answering `issueManualOrder`; everything else is a virtual
  flight that answers only to `scheduleEncounter`.
- **NPC thinking gets 2 ms and 3 controllers per 100 ms tick** (`npcBehaviorLoop.js` constants), so
  ordered bots obey sluggishly under load. [FLEET-SCALE.md](FLEET-SCALE.md) names the measurement
  that would size any fix — the cost of one NPC think under `EVEJS_TICK_PROFILE` — and it has not
  been taken. Take it before promising responsiveness.

Design context: [AGENT-LAYER.md](AGENT-LAYER.md) for what the bot population is and the politics
layer an RTS would sit beside, [LU-MONITOR.md](LU-MONITOR.md) / [BOT-PANEL.md](BOT-PANEL.md) for
the two shipped panels built on these same seams.
