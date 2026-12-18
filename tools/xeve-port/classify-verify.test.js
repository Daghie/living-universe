"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { classify } = require("./classify-verify");

const samples = [
  ["Cannot find module 'picocolors'", "ENV", "MODULE_NOT_FOUND: picocolors"],
  ["SqliteError: unable to open database file", "ENV", "no gameStore database (run tools/DatabaseCreator)"],
  ["Family estate verification requires a seeded gameStore", "ENV", "needs a seeded gameStore"],
  ["cannot prepare a scratch world: SNAPSHOT_DIR_NOT_CONFIGURED: set EVEJS_SNAPSHOT_DIR", "ENV", "needs a configured snapshot directory"],
  ["cannot prepare a scratch world: SOURCE_NOT_FOUND: gameStore/gamestore.sqlite", "ENV", "no gameStore database to snapshot (run tools/DatabaseCreator)"],
  ["acquired persistence owner world epoch=42\npersistence owner world epoch 42 is stale or inactive", "TEARDOWN", "the script fenced itself - world epoch 42 went stale while this run still held it, so it is the script's own teardown and no other process"],
  ["GAMESTORE_PROCESS_OWNERSHIP_VIOLATION", "ENV", "gameStore ownership/lease"],
  ["persistence owner world is active in another instance", "ENV", "another process holds the gameStore lease (stop the game server, wait a minute)"],
  ["market daemon RPC connect timeout", "ENV", "needs a running service (market daemon / server)"],
  ["the selected gameStore does not contain living-universe actors", "ENV", "needs a populated world (run the server once)"],
  ["portrait source 123 is missing", "ENV", "needs the portrait image store (run the server once)"],
  ["shutdown finalization failed", "TEARDOWN", "verification passed; beforeExit shutdown failed after the script closed SQLite"],
  ["TypeError: runtime.sync is not a function", "PORT", "runtime.sync is not a function"],
  ["ReferenceError: tick is not defined", "PORT", "tick is not defined"],
  ["TypeError: Cannot read properties of undefined (reading 'actors')", "PORT", "reads 'actors' of undefined"],
  ["AssertionError: all flights in a player-occupied system must receive a visibility check\n    at main", "PORT", "all flights in a player-occupied system must receive a visibility check"],
  ["Error: gameStore shutdown is in progress", "PORT", "Error: gameStore shutdown is in progress"],
  ["", "PORT", "(no output)"],
  ["ISOLATED_SERVICE_DENIED: 127.0.0.1:40111", "ENV", "isolation refused an external path or service; inspect the script before allowing it"],
];
for (const [out, kind, reason] of samples) test(`classifier: ${out.slice(0, 65) || "empty output"}`, () => assert.deepEqual(classify({ out }), [kind, reason]));

test("a successful daemon connection cannot hide a later assertion", () => {
  assert.deepEqual(classify({ out: "[MarketDaemonClient] Connected to market daemon RPC at 127.0.0.1:40111\nAssertionError: expected a replacement\n    at main" }), ["PORT", "expected a replacement"]);
});
test("a self-fenced process with an assertion is not called a clean teardown", () => {
  assert.deepEqual(classify({ out: "acquired persistence owner world epoch=42\npersistence owner world epoch 42 is stale or inactive\nAssertionError: budget exceeded\n    at main" }), ["PORT", "budget exceeded"]);
});
