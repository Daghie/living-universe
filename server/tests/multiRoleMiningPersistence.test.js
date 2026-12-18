"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");

test("existing-world ice/gas grants stay spent across separate processes and a world epoch change", () => {
  const root = path.resolve(__dirname, "../src");
  const run = body => {
    const result = spawnSync(process.execPath, ["--max-old-space-size=768", "-e", `
      const ledger = require(${JSON.stringify(path.join(root, "space/npc/ambientTraffic/livingCorporationStock"))}).createCorporationStockLedger();
      const universe = require(${JSON.stringify(path.join(root, "space/npc/ambientTraffic/livingUniverseState"))});
      const { grantMiningKits } = require(${JSON.stringify(path.join(root, "_secondary/multiRoleMiningKits"))});
      const resolveFit = actor => ({ items: [{ typeID: 1, quantity: 1 },
        { typeID: { ore: 2, ice: 3, gas: 4 }[actor.doctrineID], quantity: 2 }] });
      const grant = state => grantMiningKits({ state, actors: Object.values(state.actors), ledger, resolveFit, nowMs: 100 });
      ${body}
      process.exit(0);
    `], { env: { ...process.env, EVEJS_GAMESTORE_OWNER_ROLE: "standalone" }, encoding: "utf8", timeout: CHILD_TIMEOUT_MS });
    assert.equal(result.status, 0, `${result.error || ""}\n${result.stdout}\n${result.stderr}`);
    return result.stdout;
  };
  run(`const state = universe.buildDefaultState(); state.createdAtMs = 1;
    const pointers = Object.fromEntries(["ore", "ice", "gas"].map(family => [family, { doctrineID: family, shipTypeID: 1 }]));
    state.actors.pilot = { actorID: "pilot", corporationID: 42, homeStationID: 10, shipTypeID: 1,
      doctrineID: "ore", miningFits: pointers };
    state.miningKitMigration = { revision: 1, actorIDs: ["pilot"] };
    universe.writeState(state, { force: true, fullRewrite: true });
    if (!universe.flushDurably().success) throw Error("population not durable");
    if (grant(state).kitsGranted !== 2) throw Error("initial kit grant missing");
    ledger.deployments.transfer({ corporationID: 42, stationID: 10, destinationStationID: 11,
      token: "spent-kit", items: [{ typeID: 3, quantity: 1 }] });`);
  run(`const state = universe.readState();
    if (grant(state).kitsGranted !== 0) throw Error("restart granted equipment twice");
    state.createdAtMs = 999; if (grant(state).kitsGranted !== 0) throw Error("world epoch refilled a spent kit");`);
  const output = run(`console.log("RESULT=" + JSON.stringify(ledger.deployments.get(42).bases));`);
  const bases = JSON.parse(output.match(/RESULT=(.+)/)[1]);
  assert.equal(bases[10][3], 1); assert.equal(bases[10][4], 2);
  assert.equal(bases[10][1], undefined, "the allowance grants no hull");
});
