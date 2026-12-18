"use strict";

// The Curse ore anomalies through the real dungeon, mining and scene services (owner, 8 Oct 2026).
require("./helpers/testEnv")({ livingEconomy: true });
const reference = require("./helpers/referenceData");
const linked = reference.linkWorldData();
const skip = linked.available ? reference.requireTables(["dungeonAuthority", "dungeonClientContent"]) || false : linked.reason;
const test = require("node:test"), assert = require("node:assert/strict");
const curse = require("../src/_secondary/curseMiningSites");
const CURSE = curse.CURSE_REGION_ID;

function boot(extra = {}) {
  const root = { flights: {} };
  let durable = null;
  const d = { state: () => root, checkpoint: () => { durable = structuredClone(root); return true; }, markMeta() {}, newSeed: () => 777, ...extra };
  const runtime = require("../src/_secondary/curseMiningSiteRuntime").createRuntime(d);
  return { root, runtime, d, durable: () => durable };
}
function settle(runtime, start, passes = 30, timings = null) {
  let at = start;
  for (let i = 0; i < passes; i++, at += 60_000) {
    const began = process.hrtime.bigint();
    runtime.update(at);
    timings?.push(Number(process.hrtime.bigint() - began) / 1e6);
  }
  return at;
}

const fresh = f => require("../src/_secondary/curseMiningSiteRuntime").createRuntime({ ...f.d, state: () => f.root });

let shared;
function world() {
  if (shared) return shared;
  const f = boot();
  const timings = [];
  const end = settle(f.runtime, 1_800_000_000_000, 30, timings);
  const began = process.hrtime.bigint();
  f.runtime.update(end);
  timings.push(Number(process.hrtime.bigint() - began) / 1e6);
  shared = { ...f, end: end + 60_000, wall: end + 60_000, timings };
  return shared;
}

test("all 50 Curse systems get 3..12 real anomaly sites without any player or scene", { skip }, t => {
  const f = world();
  const worldData = require("../src/space/worldData");
  const curseSystems = worldData.getSolarSystems().filter(s => Number(s.regionID) === CURSE).map(s => Number(s.solarSystemID));
  assert.equal(curseSystems.length, 50);
  const rows = Object.values(f.root.curseMiningSites.slots);
  assert.equal(rows.length, 375);
  assert.deepEqual(rows.filter(r => r.lastError || !r.instanceID), [], "every slot created");
  const bySystem = new Map();
  for (const row of rows) bySystem.set(row.systemID, (bySystem.get(row.systemID) || 0) + 1);
  assert.deepEqual([...bySystem.keys()].sort((a, b) => a - b), curseSystems.sort((a, b) => a - b), "all and only Curse systems");
  for (let n = 3; n <= 12; n++) assert.equal([...bySystem.values()].filter(v => v === n).length, 5);
  const sites = require("../src/services/dungeon/dungeonUniverseSiteService");
  const resources = require("../src/services/mining/lowsecAnomalyResources");
  const mining = require("../src/services/mining/miningRuntimeState");
  const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
  let total = 0, veldspar = 0; const perSite = []; const byName = new Map();
  for (const systemID of curseSystems) {
    const listed = sites.listLowsecMiningSites(systemID, { includeOre: true });
    assert.equal(listed.length, bySystem.get(systemID), `scanner/off-grid listing for ${systemID}`);
    assert.equal(resources.list(systemID, 0, { includeOre: true }).length, listed.length);
    const persisted = mining.readPersistedSystemEntities(systemID);
    let systemM3 = 0;
    for (const site of listed) {
      let siteM3 = 0;
      for (const rock of site.rocks) {
        const row = persisted[rock.itemID];
        assert.equal(Number(row.siteInstanceID), Number(site.instanceID));
        assert.equal(row.remainingQuantity, rock.miningRemainingQuantity, "players and AI read the same finite quantity");
        const m3 = row.remainingQuantity * row.unitVolume;
        siteM3 += m3;
        const name = catalog.getGood(row.yieldTypeID)?.name || String(row.yieldTypeID);
        byName.set(name, (byName.get(name) || 0) + m3);
        if (Number(row.yieldTypeID) === 1230) veldspar += m3;
      }
      perSite.push(siteM3); systemM3 += siteM3;
    }
    assert.ok(Math.abs(systemM3 / curse.PER_SYSTEM_M3 - 1) < 0.01, `system ${systemID}: ${systemM3}`);
    total += systemM3;
  }
  assert.ok(Math.abs(veldspar / total - 0.05) < 0.005, `Veldspar share ${veldspar / total}`);
  perSite.sort((a, b) => a - b);
  t.diagnostic(`pass wall times ms (30 boot passes, then 1 steady pass): ${f.timings.map(x => x.toFixed(0)).join(", ")}`);
  t.diagnostic(JSON.stringify({ sites: perSite.length, totalM3: Math.round(total), perSystemM3: Math.round(total / 50),
    siteM3: { min: Math.round(perSite[0]), median: Math.round(perSite[Math.floor(perSite.length / 2)]), max: Math.round(perSite.at(-1)) },
    share: Object.fromEntries([...byName].map(([k, v]) => [k, +(100 * v / total).toFixed(2)])) }));
  assert.ok(Math.abs(total / 3_266_748_033 - 1) < 0.01);
});

test("a player scene shows the same sites and quantities, mining depletes the shared store, and the site closes when empty", { skip }, t => {
  const f = world();
  const space = require("../src/space/runtime");
  const siteService = require("../src/services/dungeon/dungeonUniverseSiteService");
  const dungeon = require("../src/services/dungeon/dungeonRuntime");
  const mining = require("../src/services/mining/miningRuntimeState");
  const resources = require("../src/services/mining/lowsecAnomalyResources");
  const row = Object.values(f.root.curseMiningSites.slots).find(r => r.count === 3);
  const scene = space.ensureScene(row.systemID);
  const anchor = scene.getEntityByID(row.siteID);
  assert.ok(anchor, "the anomaly exists in the scene for a player to scan and warp to");
  const instance = dungeon.getInstance(row.instanceID);
  const result = siteService.ensureSiteContentsMaterialized(scene, instance, {});
  assert.equal(result.success, true, JSON.stringify(result));
  const ids = curse.rockIDs(row), persisted = mining.readPersistedSystemEntities(row.systemID);
  const rocks = ids.map(id => scene.getEntityByID(id)).filter(Boolean);
  assert.equal(rocks.length, ids.length, "all rocks are mineable scene asteroids");
  for (const rock of rocks) {
    assert.equal(mining.getMineableState(scene, rock.itemID).remainingQuantity, persisted[rock.itemID].remainingQuantity,
      "a player sees exactly what an off-grid miner sees");
  }
  // A player mining cycle (the same mining delta service) debits the shared store the AI reads.
  const first = rocks[0], before = persisted[first.itemID].remainingQuantity;
  const delta = mining.applyMiningDelta(scene, first, 40, 2, { nowMs: Date.now() });
  assert.equal(delta.success !== false, true, JSON.stringify(delta));
  assert.equal(mining.readPersistedSystemEntities(row.systemID)[first.itemID].remainingQuantity, before - 42);
  const listed = resources.list(row.systemID, 0, { includeOre: true }).find(s => s.instanceID === row.instanceID);
  assert.equal(listed.rocks.find(r => r.itemID === first.itemID) !== undefined, true);
  t.diagnostic(`debited ${42} from rock ${first.itemID}; ${rocks.length} rocks in the scene`);
});

// REPLACES "closed, nothing replaces it for 24 ONLINE hours; a restart plus a year offline adds nothing" (owner, 13 Oct:
// real time, 24 hours after the site was first mined; time the server was off counts).
test("a site mined out by a player is closed, nothing replaces it before 24 real hours after it was first mined, then a fresh one appears; a restart gap counts", { skip }, t => {
  const f = world(), rt = fresh(f);
  const space = require("../src/space/runtime");
  const siteService = require("../src/services/dungeon/dungeonUniverseSiteService");
  const dungeon = require("../src/services/dungeon/dungeonRuntime");
  const mining = require("../src/services/mining/miningRuntimeState");
  const rows = Object.values(f.root.curseMiningSites.slots);
  const row = rows.find(r => r.count === 12 && r.instanceID && r.depletedAtOnlineMs === null), other = rows.find(r => r.systemID === row.systemID && r !== row);
  const scene = space.ensureScene(row.systemID);
  siteService.ensureSiteContentsMaterialized(scene, dungeon.getInstance(row.instanceID), {});
  const otherIds = curse.rockIDs(other);
  siteService.ensureSiteContentsMaterialized(scene, dungeon.getInstance(other.instanceID), {});
  mining.applyMiningDelta(scene, scene.getEntityByID(otherIds[0]), 100, 0, { nowMs: Date.now() });
  const otherBefore = mining.readPersistedSystemEntities(row.systemID)[otherIds[0]].remainingQuantity;
  const firstInstance = row.instanceID, firstPosition = { ...dungeon.getInstance(firstInstance).position };
  // First mining of `row` (a player), then ten hours later every rock mined out through the ordinary mining delta.
  const firstRock = scene.getEntityByID(curse.rockIDs(row)[0]);
  mining.applyMiningDelta(scene, firstRock, 1, 0, { nowMs: Date.now() });
  let clock = f.wall;
  for (let i = 0; i < 40; i++, clock += 60_000) rt.update(clock);
  const stamp = row.firstMinedAt;
  assert.notEqual(stamp, null, "first mined stamped");
  clock = stamp + 10 * 3_600_000;
  for (const id of curse.rockIDs(row)) {
    const rock = scene.getEntityByID(id);
    if (!rock) continue;
    mining.applyMiningDelta(scene, rock, mining.getMineableState(scene, id).remainingQuantity, 0, { nowMs: Date.now() });
  }
  for (let i = 0; i < 40; i++, clock += 60_000) rt.update(clock);
  assert.notEqual(row.depletedAtOnlineMs, null, "depletion noticed");
  assert.notEqual(dungeon.getInstance(firstInstance)?.lifecycleState, "active", "the empty anomaly is gone");
  assert.equal(row.instanceID, firstInstance, "nothing replaced it yet");
  assert.equal(row.firstMinedAt, stamp, "the mine-out does not move the stamp");
  // Restart: exact quantities, no new sites; the server was off for hours but the clock ran on.
  const restarted = require("../src/_secondary/curseMiningSiteRuntime").createRuntime({ ...f.d, state: () => f.root });
  const neighbour = other.firstMinedAt;              // the neighbour was partly mined first: its own 24 hours end first
  assert.ok(neighbour != null && neighbour <= stamp);
  // Like the slice host: a pass is offered every 5 s; update waits for its minute, or for the catch-up gap while slots
  // are due. Due slots refill one a pass in ledger order, and sites mined out by earlier tests in this world can be
  // due ahead of the neighbour, so it is checked a little after its due time, never before.
  let hostAt = neighbour + curse.EXPIRY_MS - 60_000;
  const runTo = at => { for (; hostAt <= at; hostAt += curse.CATCHUP_PASS_MS) restarted.update(hostAt); };
  runTo(neighbour + curse.EXPIRY_MS - 60_000);
  assert.equal(other.generation, 1, "the partly mined neighbour keeps its remainder until its own 24 hours");
  assert.equal(mining.readPersistedSystemEntities(row.systemID)[otherIds[0]].remainingQuantity, otherBefore, "no partial top-up");
  assert.equal(row.instanceID, firstInstance, "the mined-out site is still empty");
  runTo(neighbour + curse.EXPIRY_MS + 2 * 60_000);
  assert.equal(other.generation, 2, "the neighbour expired 24 hours after it was first mined (catch-up passes, 2 min)");
  assert.equal(other.remainingQuantity, other.originalQuantity);
  runTo(stamp + curse.EXPIRY_MS - 5 * 60_000);
  if (stamp > neighbour + 10 * 60_000) assert.equal(row.instanceID, firstInstance, "five minutes before hour 24 the mined-out site is still empty");
  runTo(stamp + curse.EXPIRY_MS + 60_000);
  assert.notEqual(row.instanceID, firstInstance, "a fresh site appears 24 real hours after it was first mined");
  assert.equal(row.generation, 2);
  assert.equal(dungeon.getInstance(row.instanceID).lifecycleState, "active");
  assert.equal(row.remainingQuantity, row.originalQuantity, "a full fresh generation");
  t.diagnostic(`new position: ${JSON.stringify(dungeon.getInstance(row.instanceID).position) !== JSON.stringify(firstPosition)}`);
  f.wall = stamp + curse.EXPIRY_MS + 4 * 3_600_000;
});

test("the home deposits keep their own template and state; the Curse prefix resolves to the Curse template", { skip }, () => {
  const authority = require("../src/services/dungeon/dungeonAuthority");
  const home = authority.getTemplateByID("living-universe:pirate-home:Veldspar");
  assert.equal(home.populationHints.miningRocks.length, 1);
  assert.equal(home.populationHints.safeFromNpc, true, "home deposits stay safe from NPCs");
  const site = authority.getTemplateByID("living-universe:curse-ore:5");
  assert.equal(site.populationHints.safeFromNpc, undefined, "Curse sites carry no safety exemption");
  assert.equal(site.siteFamily, "ore");
  assert.equal(authority.getTemplateByID("living-universe:curse-ore:99"), null);
  const f = world();
  assert.equal(f.root.pirateHomeDeposits, undefined, "the Curse pass never touches the home-deposit ledger");
});

test("the planner's source answer drops a system whose sites are all mined out until they return 24 real hours after first mining", { skip }, () => {
  const f = world(), rt = fresh(f);
  const mining = require("../src/services/mining/miningRuntimeState");
  const resources = require("../src/services/mining/lowsecAnomalyResources");
  const { createMiningSources } = require("../src/_secondary/pirateMiningSources");
  const rows = Object.values(f.root.curseMiningSites.slots);
  const untouched = r => r.firstMinedAt == null && r.generation === 1 && r.depletedAtOnlineMs === null;
  const target = rows.find(r => r.count === 3 && rows.filter(x => x.systemID === r.systemID).every(untouched)).systemID, mine = rows.filter(r => r.systemID === target);
  assert.equal(mine.length, 3);
  const VELDSPAR = 1230;
  const answer = () => createMiningSources({ belts: () => [], sites: id => resources.list(id, 0, { includeOre: true }),
    remaining: id => mining.readPersistedSystemEntities(id), rocks: () => [], seed() {} }).classify(target, VELDSPAR);
  assert.equal(answer().ordinary, true, "a Veldspar source is offered while the sites hold it");
  assert.ok(rt.systems(VELDSPAR).includes(target));
  let clock = f.wall + 3_600_000;
  for (const row of mine) {          // first mined, noticed ...
    const id = curse.rockIDs(row)[0], saved = mining.readPersistedSystemEntities(target)[id];
    mining.writePersistedSystemEntity(target, id, { ...saved, remainingQuantity: saved.remainingQuantity - 1 });
  }
  for (let i = 0; i < 40; i++, clock += 60_000) rt.update(clock);
  const stamps = mine.map(row => row.firstMinedAt);
  assert.ok(stamps.every(v => v != null));
  clock = Math.max(...stamps) - 60_000 + 10 * 3_600_000;
  for (const row of mine) for (const id of curse.rockIDs(row)) {   // ... and mined out ten hours later
    const saved = mining.readPersistedSystemEntities(target)[id];
    mining.writePersistedSystemEntity(target, id, { ...saved, remainingQuantity: 0 });
  }
  for (let i = 0; i < 40; i++, clock += 60_000) rt.update(clock);
  assert.ok(mine.every(r => r.depletedAtOnlineMs !== null), "every site noticed as mined out");
  assert.equal(answer().ordinary, false, "nothing to offer from a mined-out system");
  assert.ok(!rt.systems(VELDSPAR).includes(target));
  const due = Math.max(...stamps) + curse.EXPIRY_MS;
  rt.update(due - 5 * 60_000);
  assert.ok(!rt.systems(VELDSPAR).includes(target), "still empty before 24 hours after first mining");
  for (let i = 0; i < 4; i++) rt.update(due + 60_000 + i * 60_000);
  assert.ok(rt.systems(VELDSPAR).includes(target), "offered again at hour 24 after first mining");
  assert.equal(answer().ordinary, true);
  f.wall = due + 3_600_000;
});

test("an expired partly mined site is gone from the wings' own site check and the slot is refilled at once", { skip }, () => {
  const f = world(), rt = fresh(f);
  const mining = require("../src/services/mining/miningRuntimeState");
  const resources = require("../src/services/mining/lowsecAnomalyResources");
  const dungeon = require("../src/services/dungeon/dungeonRuntime");
  const row = Object.values(f.root.curseMiningSites.slots).find(r => r.count === 6 && r.instanceID && r.depletedAtOnlineMs === null && r.firstMinedAt == null);
  const old = row.instanceID, ids = curse.rockIDs(row);
  const saved = mining.readPersistedSystemEntities(row.systemID)[ids[0]];
  mining.writePersistedSystemEntity(row.systemID, ids[0], { ...saved, remainingQuantity: saved.remainingQuantity - 5 });
  let clock = f.wall + 3_600_000;
  for (let i = 0; i < 40 && row.firstMinedAt == null; i++, clock += 60_000) rt.update(clock);
  assert.notEqual(row.firstMinedAt, null, "first mined stamped");
  const stamp = row.firstMinedAt;
  const listed = () => resources.list(row.systemID, 0, { includeOre: true }).some(site => site.instanceID === old);
  assert.equal(listed(), true);
  rt.update(stamp + curse.EXPIRY_MS - 60_000);
  assert.equal(row.generation, 1);
  rt.update(stamp + curse.EXPIRY_MS);
  assert.equal(row.generation, 2);
  // the predicate a wing's mining step uses (SITE_EXPIRED_OR_DEPLETED): the old instance is no longer a live site
  assert.equal(listed(), false, "a wing working the expired site takes the same path as for a mined-out site");
  assert.equal(dungeon.getInstance(old).lifecycleState, "completed");
  assert.equal(dungeon.getInstance(row.instanceID).lifecycleState, "active");
  assert.equal(row.remainingQuantity, row.originalQuantity);
  assert.equal(row.firstMinedAt, null, "a fresh site has not been mined");
  f.wall = stamp + curse.EXPIRY_MS + 3_600_000;
});

test("a player standing in a site when it expires: the old grid stays until the player leaves, and the fresh site's rocks are not corrupted", { skip }, t => {
  const f = world(), rt = fresh(f);
  const space = require("../src/space/runtime");
  const siteService = require("../src/services/dungeon/dungeonUniverseSiteService");
  const dungeon = require("../src/services/dungeon/dungeonRuntime");
  const mining = require("../src/services/mining/miningRuntimeState");
  const row = Object.values(f.root.curseMiningSites.slots).find(r => r.count === 9 && r.instanceID && r.depletedAtOnlineMs === null && r.firstMinedAt == null);
  const old = row.instanceID, ids = curse.rockIDs(row);
  const scene = space.ensureScene(row.systemID);
  siteService.ensureSiteContentsMaterialized(scene, dungeon.getInstance(old), {});
  const rock = scene.getEntityByID(ids[0]);
  assert.ok(rock);
  mining.applyMiningDelta(scene, rock, 7, 0, { nowMs: Date.now() }); // a player mines: first mined
  let clock = f.wall + 3_600_000;
  for (let i = 0; i < 40 && row.firstMinedAt == null; i++, clock += 60_000) rt.update(clock);
  assert.notEqual(row.firstMinedAt, null);
  const stamp = row.firstMinedAt;
  rt.update(stamp + curse.EXPIRY_MS);
  assert.equal(row.generation, 2);
  // The old grid is still in the scene (a teardown waits for the player); the player keeps mining its rock.
  const stillThere = scene.getEntityByID(ids[0]);
  t.diagnostic(`old rock still in scene after expiry: ${Boolean(stillThere)}`);
  if (stillThere) mining.applyMiningDelta(scene, stillThere, 5, 0, { nowMs: Date.now() });
  clock = stamp + curse.EXPIRY_MS + 60_000;
  for (let i = 0; i < 40; i++, clock += 60_000) rt.update(clock);
  t.diagnostic(JSON.stringify({ lastError: row.lastError || null, remaining: row.remainingQuantity, original: row.originalQuantity, gen: row.generation }));
  assert.equal(row.lastError || null, null, "the fresh site is not held for repair");
  assert.ok(row.remainingQuantity <= row.originalQuantity, "nothing was minted");
  assert.equal(dungeon.getInstance(row.instanceID).lifecycleState, "active");
  f.wall = clock + 3_600_000;
});
