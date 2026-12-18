"use strict";

// b31 token collision follow-up: the catch-all diagnostic. One line per deposit naming the deposit's fields and the first stack
// frames of the FACTION_TOKEN_COLLISION error = the throw site, whatever path it takes. Behaviour unchanged.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

let api = null;
try { api = require("../src/_secondary/collisionSite"); } catch (_error) { /* module missing = RED by the assert below */ }
const need = () => { assert.ok(api && typeof api.describeCollisionSite === "function", "src/_secondary/collisionSite.js exists"); return api; };

const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");
const owners = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const EMPLOYER = owners.EMPLOYERS.find(row => !row.pirate);

function collisionFromRealSite() {
  const cache = new Map();
  const pool = createFactionResources({
    read: id => {
      if (cache.has(id)) return structuredClone(cache.get(id));
      const children = [...cache].filter(([key]) => key.startsWith(`${id}/`));
      return children.length ? Object.fromEntries(children.map(([key, value]) => [key.slice(id.length + 1), structuredClone(value)])) : null;
    },
    write: (id, value) => { cache.set(id, structuredClone(value)); return true; }, remove: id => cache.delete(id), flush: () => {}, authorize: () => true });
  const base = { corporationID: EMPLOYER.corporationID, stationID: 60003925, token: "collide:1", authority: "test", nowMs: 1 };
  pool.credit({ ...base, items: [{ typeID: 34, quantity: 5 }] });
  try { pool.credit({ ...base, items: [{ typeID: 34, quantity: 6 }] }); } catch (error) { return error; }
  throw new Error("expected a collision");
}
const deposit = { depositID: "LEM-living_flight_0056:mining:1:000137", status: "pending", corporationID: 10, custodyMode: "route-station",
  creditRawOre: false, resourceFamily: "ore", arrivalStationID: 100, destinationStationID: 100, creditedTypeIDs: [34],
  pirateOreSettlement: { token: "pirate-ore:x", keptItems: Array.from({ length: 80 }, (_, i) => ({ typeID: 1000 + i, quantity: 1 })) } };

test("collision site: one line with the deposit fields, a trimmed plan and the real throw site's frames", () => {
  const error = collisionFromRealSite();
  assert.equal(error.message, "FACTION_TOKEN_COLLISION");
  assert.equal(need().isTokenCollision(error), true);
  const line = need().describeCollisionSite(deposit, error);
  assert.ok(!line.includes("\n"), "one line");
  for (const part of ["token collision", "deposit=LEM-living_flight_0056:mining:1:000137", "status=pending", "corporationID=10", "custodyMode=route-station",
    "family=ore", "arrival=100", "destination=100", "creditedTypeIDs=1", "plan="]) assert.ok(line.includes(part), `${part} in ${line}`);
  assert.match(line, /livingFactionResources\.js:\d+/, `the throw site is named: ${line}`);
  assert.ok(line.length < 1700, `bounded line (${line.length}; cap raised 1200 -> 1700 for the two 300-char fingerprint inputs)`);
  assert.ok((line.match(/ \| /g) || []).length <= 3, "at most 4 frames");
});

test("collision site: only FACTION_TOKEN_COLLISION counts; a missing stack or deposit does not throw", () => {
  assert.equal(need().isTokenCollision(new Error("OTHER")), false);
  assert.equal(need().isTokenCollision(null), false);
  assert.match(need().describeCollisionSite(undefined, { message: "FACTION_TOKEN_COLLISION" }), /\(no stack\)/);
});

test("collision site (source pin): the catch-all logs once per deposit and then does exactly what settlementFailed always did", () => {
  const runtime = fs.readFileSync(path.join(__dirname, "..", "src", "space", "npc", "ambientTraffic", "livingEconomyRuntime.js"), "utf8").replace(/\r\n/g, "\n");
  const at = runtime.indexOf("const settlementFailed = (deposit, error) => {");
  assert.ok(at > 0);
  const body = runtime.slice(at, at + 1500);
  assert.match(body, /collisionSites\.isTokenCollision\(error\) && !collisionReported\.has\(deposit\?\.depositID\) && !collisionSiteReported\.has\(deposit\?\.depositID\)/);
  assert.ok(body.indexOf("describeCollisionSite") < body.indexOf("deposit.lastUpdatedAtMs = nowMs"), "diagnostic first");
  assert.ok(body.indexOf("miningDepositSettlementFailures") > 0 && body.indexOf('failItem(runtimeState, "miningSettlement", deposit, error, nowMs, reportFailure)') > 0, "unchanged accounting + failItem");
});

test("collision site: the WARN names the stored row's status and BOTH fingerprint inputs (capped), log-only", () => {
  const error = collisionFromRealSite();
  const line = need().describeCollisionSite(deposit, error);
  // stored: credited 5 x type 34 at 60003925; new attempt: 6 x type 34. Both inputs must be readable in the line.
  assert.match(line, /stored=credited /, `stored status in: ${line}`);
  assert.match(line, /storedInputs=\[\"credited\",60003925,\[\{\"typeID\":34,\"quantity\":5\}\]/, `stored inputs in: ${line}`);
  assert.match(line, /newInputs=\[\"credited\",60003925,\[\{\"typeID\":34,\"quantity\":6\}\]/, `new inputs in: ${line}`);
  assert.ok(line.length < 1700, `bounded line (${line.length})`);
  assert.ok(!line.includes("\n"), "one line");
  // The error itself is unchanged: same message, the detail is not enumerable (never serialised into a result/row).
  assert.equal(error.message, "FACTION_TOKEN_COLLISION");
  assert.deepEqual(Object.keys(error), []);
  // A collision without detail (older throw sites, plain Error) still describes.
  assert.ok(!/stored=/.test(need().describeCollisionSite(deposit, { message: "FACTION_TOKEN_COLLISION" })));
});

test("collision site (source pin): all three move throw sites attach the detail", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "src", "space", "npc", "ambientTraffic", "livingFactionResources.js"), "utf8");
  assert.equal((src.match(/throw tokenCollision\(old, fingerprint\);/g) || []).length, 3);
  assert.ok(!/throw new Error\("FACTION_TOKEN_COLLISION"\)/.test(src), "no bare throw left");
});
