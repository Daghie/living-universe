"use strict";
// EveJS's own gas sites in 1 of 4 systems (LU exception, 23 Dec), in the real world data, site plan and
// site runtime: how many, which, and that no open site goes before its time.
const isolation = require("./helpers/testEnv")({
  universeSiteCountDefault: 0,
  universeSiteCountsByFamily: { gas_nebula: 1, wormhole_gas: 1 },
});
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");
const reference = require("./helpers/referenceData");
reference.linkReferenceData();
const world = reference.linkWorldData();
const skip = !world.available && world.reason;
const config = require("../src/config");
const share = require("../src/_secondary/evejsGasShare");

const START = 1_800_000_000_000, DAY = 86_400_000, HOUR = 3_600_000;
const BANDS = ["highsec", "lowsec", "nullsec", "wormhole"];
const familyOf = band => band === "wormhole" ? "wormhole_gas" : "gas_nebula";
let runtime, universe, authority, known, systems;
function setup(t) {
  setShare(25);
  t.after(() => { setShare(25); if (runtime) runtime.resetRuntimeForTests(); });
  if (systems) return runtime.resetRuntimeForTests();
  process.env.EVEJS_CONTENT_PACKS_DIR = path.join(isolation.storeRoot, "gas-packs");
  require("../src/contentPacks/contentPackManager")
    .installContentPack(path.join(__dirname, "../../content-packs/evejs-gas-sites-1.2.2.json"), { engineVersion: "0.12.9" });
  runtime = require("../src/services/dungeon/dungeonRuntime");
  universe = require("../src/services/dungeon/dungeonUniverseRuntime");
  authority = require("../src/services/dungeon/dungeonAuthority");
  known = require("../src/_secondary/knownSpaceGasSites");
  runtime.resetRuntimeForTests();
  systems = require("../src/space/worldData").getSolarSystems().map(row => Number(row.solarSystemID));
}
function setShare(knownSpace, wormholes = knownSpace) {
  config[share.SETTING.gas_nebula] = knownSpace; config[share.SETTING.wormhole_gas] = wormholes;
}
const plan = systemID => universe._testing.resolveSystemSitePlan(systemID, { families: ["gas_nebula", "wormhole_gas"] });
function hostsByBand() {
  const found = Object.fromEntries(BANDS.map(band => [band, []]));
  for (const id of systems) for (const entry of plan(id)) { assert.equal(entry.count, 1); found[entry.band].push(id); }
  return found;
}
// A ship enters the system: what stock does then, with nothing left out but the ice.
const visit = (systemID, nowMs) => assert.equal(universe.ensureSystemUniversePersistentSites(systemID, { nowMs, force: true, includeMining: false }).success, true);
const OPEN = { full: true, lifecycleStates: ["seeded", "active", "paused"] };
const openGas = (systemID, family) => runtime.listInstancesBySystem(systemID, OPEN).filter(row => row.metadata.spawnFamilyKey === family);
const endSites = nowMs => universe.advanceUniversePersistentSites({ nowMs, emitExpiryEvents: false });
const nothingDue = nowMs => { const next = universe.getUniversePersistentLifecycleBoundary(nowMs); assert.ok(!next || next.boundaryAtMs > nowMs, JSON.stringify(next)); };
// One system of a band that keeps its gas, one that does not.
function pair(band) {
  setShare(100); const all = hostsByBand()[band]; setShare(25); const chosen = new Set(hostsByBand()[band]);
  return [all.find(id => chosen.has(id)), all.find(id => !chosen.has(id))];
}

test("25 % of the systems in every band, 100 gives EveJS's number again; LU's own groups do not move", { skip }, t => {
  setup(t);
  const now = hostsByBand(), groups = known.listGroups().length;
  setShare(100);
  const stock = hostsByBand();
  assert.equal(known.listGroups().length, groups);
  assert.ok(groups > 1000);
  for (const band of BANDS) {
    const part = 100 * now[band].length / stock[band].length;
    t.diagnostic(`${band}: EveJS ${stock[band].length}, now ${now[band].length} = ${part.toFixed(1)} %`);
    assert.ok(stock[band].length > 500, band); assert.ok(Math.abs(part - 25) <= 1, `${band} ${part}`);
    const every = new Set(stock[band]); assert.ok(now[band].every(id => every.has(id)));
  }
  assert.equal(new Set(Object.values(stock).flat()).size, Object.values(stock).flat().length);
  setShare(25, 100);
  assert.deepEqual(hostsByBand(), { ...now, wormhole: stock.wormhole });
  setShare(100, 25);
  assert.deepEqual(hostsByBand(), { ...stock, wormhole: now.wormhole });
  for (const family of authority.listUniverseSpawnFamilies()) if (!Object.hasOwn(share.SETTING, family)) {
    setShare(0); assert.equal(share.leavesOut(family, stock.highsec[0]), false, family);
  }
});

test("a new process with an empty world picks the same systems", { skip }, t => {
  setup(t);
  // Each host with the family planned there: the number of a system does not say it (32000002 has nebula gas).
  const hosts = systems.flatMap(id => plan(id).map(entry => [entry.family, id]));
  assert.ok(hosts.length > 1000 && hosts.every(([family]) => Object.hasOwn(share.SETTING, family)), `${hosts.length} hosts`);
  const child = `const share = require(${JSON.stringify(path.join(__dirname, "../src/_secondary/evejsGasShare"))});
    const d = { percent: () => 25, sites: () => [] }, hosts = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    process.stdout.write(JSON.stringify(hosts.filter(([family, id]) => !share.leavesOut(family, id, d)).map(([, id]) => id)));`;
  const there = new Set(JSON.parse(execFileSync(process.execPath, ["-e", child],
    { input: JSON.stringify(hosts), encoding: "utf8", timeout: CHILD_TIMEOUT_MS, maxBuffer: 1 << 24 })));
  for (const [, id] of hosts) assert.ok(there.has(id), String(id));
});

for (const band of ["highsec", "wormhole"]) {
  test(`${band}: an open EveJS site stays to its end where none is planned any more; an emptied one comes back in its own system`, { skip }, t => {
    setup(t);
    const [host, out] = pair(band), family = familyOf(band);
    setShare(100);
    for (const id of [host, out]) visit(id, START);
    const first = openGas(host, family)[0], last = openGas(out, family)[0];
    assert.ok(first && last); assert.equal(last.timers.expiresAtMs, START + DAY);
    setShare(25);
    for (const nowMs of [START + HOUR, START + 2 * HOUR]) for (const id of [host, out]) visit(id, nowMs);
    assert.deepEqual(openGas(out, family), [last], "red without runningOut: the visit takes it away");
    assert.deepEqual(openGas(host, family), [first]);
    // The site in the system that keeps its gas is emptied: the next one opens there, not next door.
    runtime.setLifecycleState(first.instanceID, "completed", { nowMs: START + 3 * HOUR, lifecycleReason: "depleted" });
    endSites(START + 3 * HOUR + 1);
    const [next, ...more] = openGas(host, family);
    assert.ok(next && next.instanceID !== first.instanceID); assert.equal(more.length, 0);
    assert.equal(openGas(out, family)[0].instanceID, last.instanceID);
    // The other one's time is up: no successor, no row left that is due for ever, none after a visit.
    const end = START + DAY + 1;
    endSites(end); nothingDue(end);
    assert.deepEqual(openGas(out, family), []); assert.ok(!runtime.getInstance(last.instanceID));
    visit(out, end + HOUR); visit(host, end + HOUR);
    assert.deepEqual(openGas(out, family), []); assert.equal(openGas(host, family).length, 1);
  });
}

test("an open 1.0.2 site in a wormhole stays with what is left in it; EveJS's comes after it, in 1 of 4 systems", { skip }, t => {
  setup(t);
  const [host, out] = pair("wormhole");
  setShare(100);
  const old = new Map();
  for (const id of [host, out]) {
    const [definition] = universe.listDesiredUniverseDungeonSiteDefinitions([id], START, { families: ["wormhole_gas"] }).definitions;
    const { instanceID } = runtime.createInstance({ ...definition, siteKind: "anomaly", siteKey: `sceneanomalysite:${id}:${definition.metadata.siteID}`,
      metadata: { ...definition.metadata, gasPolicyVersion: 1, definitionHash: "1.0.2" }, lifecycleState: "active", nowMs: START });
    runtime.setLifecycleState(instanceID, "active", { nowMs: START, expiresAtMs: START + DAY });
    runtime.mergeSpawnState(instanceID, { miningRockRemainingByID: { 77: 40 } });
    old.set(id, runtime.getInstance(instanceID));
  }
  setShare(25);
  for (const nowMs of [START + HOUR, START + 2 * HOUR]) for (const id of [host, out]) {
    visit(id, nowMs);
    assert.deepEqual(openGas(id, "wormhole_gas"), [old.get(id)], "one site, its clouds and its time as saved");
  }
  const end = START + DAY + 1;
  endSites(end); nothingDue(end);
  for (const id of [host, out]) visit(id, end + HOUR);
  assert.deepEqual(openGas(out, "wormhole_gas"), []);
  const [next, ...more] = openGas(host, "wormhole_gas");
  assert.ok(next); assert.equal(more.length, 0); assert.equal(next.metadata.gasPolicyVersion, undefined);
});

// About half of 1.0.2's sites are saved ended, and one can be mined out with ships still in it. Such a row has EveJS's
// number under another key. Red when only the open old sites keep EveJS's away: the visit opens EveJS's site, then stock
// follows up the ended one as well: two open sites with one number, one place and one set of clouds, for ever.
for (const [family, band] of [["wormhole_gas", "wormhole"], ["gas_nebula", "highsec"]])
test(`${band}: a visit before stock has cleared an ended 1.0.2 site opens nothing; after that one site, never two`, { skip }, t => {
  setup(t);
  known.listGroups(); // LU has looked already: this row stands for the systems no LU group has
  const [host] = pair(band);
  const [definition] = universe.listDesiredUniverseDungeonSiteDefinitions([host], START - DAY, { families: [family] }).definitions;
  const { instanceID } = runtime.createInstance({ ...definition, siteKind: "anomaly", siteKey: `sceneanomalysite:${host}:${definition.metadata.siteID}`,
    metadata: { ...definition.metadata, gasPolicyVersion: 1, definitionHash: "1.0.2" }, lifecycleState: "active", nowMs: START - DAY });
  runtime.setLifecycleState(instanceID, "despawned", { nowMs: START - HOUR, lifecycleReason: "expired" });
  visit(host, START);
  assert.deepEqual(openGas(host, family), []);
  assert.ok(runtime.getInstance(instanceID), "the visit leaves the ended one to stock's lifecycle");
  for (let nowMs = START + HOUR; nowMs < START + 3 * DAY; nowMs += 9 * HOUR) {
    endSites(nowMs); nothingDue(nowMs); visit(host, nowMs + 1);
    const open = openGas(host, family);
    assert.equal(open.length, 1); assert.equal(open[0].metadata.siteID, definition.metadata.siteID);
    assert.equal(open[0].metadata.gasPolicyVersion, undefined);
  }
  assert.equal(runtime.getInstance(instanceID), null);
});

test("LU's own sites do not follow the number: a moved 1.0.2 site and a new one stay as they are in a system without EveJS's", { skip }, t => {
  setup(t);
  const kept = new Set(Object.values(hostsByBand()).flat());
  const groups = known.listGroups().filter(row => row.band === "highsec" && row.members.every(id => !kept.has(id)));
  assert.ok(groups.length >= 2);
  // From the end: the rows above visited the first systems, and LU's service remembers its groups.
  const [fresh, played] = groups.slice(-2), systemID = played.members[0];
  const template = authority.getSpawnProfile("gas_nebula").templateIDs[0];
  const { instanceID } = runtime.createInstance({ templateID: template, solarSystemID: systemID, siteFamily: "gas", siteKind: "anomaly",
    siteOrigin: "universe_dungeon", siteKey: `sceneanomalysite:${systemID}:1`, lifecycleState: "active", instanceScope: "shared", nowMs: START,
    expiresAtMs: START + DAY, position: { x: 1, y: 2, z: 3 }, runtimeFlags: { universeSeeded: true, universePersistent: false, luOwnedSite: true },
    metadata: { siteID: 8_310_000_000_001, spawnFamilyKey: "gas_nebula", gasPolicyVersion: 1 },
    spawnState: { siteID: 8_310_000_000_001, miningRockRemainingByID: { 77: 40 } } });
  const before = runtime.getInstance(instanceID);
  visit(systemID, START + HOUR); visit(fresh.members[0], START + HOUR);
  const opened = openGas(fresh.members[0], "lu_known_gas");
  assert.equal(opened.length, 1);
  visit(systemID, START + 2 * HOUR); visit(fresh.members[0], START + 2 * HOUR);
  assert.deepEqual(runtime.getInstance(instanceID), before);
  assert.deepEqual(openGas(systemID, "gas_nebula"), [before]);
  assert.deepEqual(openGas(fresh.members[0], "lu_known_gas"), opened); assert.deepEqual(openGas(fresh.members[0], "gas_nebula"), []);
});
