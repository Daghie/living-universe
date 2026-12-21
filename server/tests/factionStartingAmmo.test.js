"use strict";
require("./helpers/testEnv")({ isolate: false });
const test = require("node:test");
const assert = require("node:assert/strict");
const { EMPLOYERS } = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");
const { createFactionStartingAmmo } = require("../src/_secondary/factionStartingAmmo");

function fixture() {
  const rows = new Map(); let disk = new Map(), failWrite = "", failFlush = false, flushes = 0;
  const copy = row => row == null ? row : structuredClone(row);
  const options = {
    read: id => {
      if (rows.has(id)) return copy(rows.get(id));
      const children = [...rows].filter(([key]) => key.startsWith(id + "/"));
      return children.length ? Object.fromEntries(children.map(([key, row]) => [key.slice(id.length + 1), copy(row)])) : null;
    },
    write: (id, row) => { if (id === failWrite) return false; rows.set(id, copy(row)); return true; },
    remove: id => { rows.delete(id); return true; }, authorize: () => true,
    flush: () => { flushes++; if (failFlush) throw Error("disk unavailable"); disk = copy([...rows]); },
  };
  return { rows, pool: createFactionResources(options),
    restart() { rows.clear(); for (const [id, row] of disk) rows.set(id, row); return createFactionResources(options); },
    failWrite: id => { failWrite = id; }, failFlush: value => { failFlush = value; }, flushes: () => flushes };
}
const owners = [...new Map(EMPLOYERS.map(owner => [owner.factionID, owner])).values()];
const actorsFor = owner => [
  { actorID: `${owner.factionID}-a`, corporationID: owner.corporationID, homeStationID: 10, rounds: 100 },
  { actorID: `${owner.factionID}-b`, corporationID: owner.corporationID, homeStationID: 20, rounds: 300 },
];
// Synthetic validated bindings test arithmetic without defining any NPC fit.
const resolveFit = actor => ({ chargeBindings: [
  { moduleTypeID: 1, chargeTypeID: 101, quantityPerModule: actor.rounds / 2 },
  { moduleTypeID: 1, chargeTypeID: 101, quantityPerModule: actor.rounds / 2 },
  { moduleTypeID: 2, chargeTypeID: 102, quantityPerModule: 1 },
  { moduleTypeID: 3, chargeTypeID: 103, quantityPerModule: 100 },
] });
const create = (pool, extra = {}) => createFactionStartingAmmo({ resources: pool, resolveFit,
  weaponModule: id => id === 1 || id === 2, itemName: id => `synthetic charge ${id}`, ...extra });

test("nine factions get a million per used weapon type, crystals included, with spare ammo inside", () => {
  const h = fixture(); const actors = owners.flatMap(actorsFor);
  for (const owner of owners) for (const actor of actorsFor(owner)) h.pool.credit({
    corporationID: owner.corporationID, stationID: actor.homeStationID, token: `spares:${actor.actorID}`,
    items: [{ typeID: 101, quantity: actor.rounds * 2 }, { typeID: 102, quantity: 2 }],
  });
  const result = create(h.pool).initialize(actors, 2, 1000);
  assert.equal(result.ammoGranted, owners.length * (2_000_000 - 804));
  assert.equal(owners.length, 9);
  for (const owner of owners) {
    assert.equal(h.pool.available(owner.factionID, 101), 1_000_000);
    assert.equal(h.pool.available(owner.factionID, 102), 1_000_000);
    assert.equal(h.pool.available(owner.factionID, 101, 10), 250000);
    assert.equal(h.pool.available(owner.factionID, 101, 20), 750000);
    assert.equal(h.pool.available(owner.factionID, 102, 10), 500000);
    assert.equal(h.pool.available(owner.factionID, 103), 0, "mining burst has no weapon allowance");
    const plan = h.pool.getStartingAmmo(owner.factionID);
    assert.deepEqual(plan.lines.map(line => line.typeID), [101, 102]);
    assert.equal(plan.lines[0].spareQuantity, 800);
  }
});

test("depletion, restart, growth, retirement, clone respawn and base/fit changes never recalculate an allowance", () => {
  const h = fixture(), owner = owners[0], actors = actorsFor(owner);
  create(h.pool).initialize(actors, 2, 1000);
  const plan = h.pool.getStartingAmmo(owner.factionID);
  h.pool.reserve({ corporationID: owner.corporationID, stationID: 10, token: "spent",
    items: [{ typeID: 101, quantity: 250000 }] });
  h.pool.consume({ corporationID: owner.corporationID, token: "spent" });
  const pool = h.restart();
  const changes = [...actors, { ...actors[0], actorID: "growth", homeStationID: 30 },
    { ...actors[1], actorID: "retirement-replacement", stockGrantEligible: false },
    { ...actors[0], stockGeneration: 1, homeStationID: 40 }];
  const result = create(pool, { resolveFit: () => { throw Error("old allowance revalidated fits"); } }).initialize(changes, 2, 2000);
  assert.equal(result.ammoGranted, 0);
  assert.deepEqual(pool.getStartingAmmo(owner.factionID), plan);
  assert.equal(pool.available(owner.factionID, 101, 10), 0);
  assert.equal(pool.available(owner.factionID, 101, 30), 0);
  assert.equal(pool.available(owner.factionID, 101), 750000);
});

test("existing shelves anywhere reduce the one-time grant without copying remote stock", () => {
  const h = fixture(), owner = owners[0];
  h.pool.credit({ corporationID: owner.corporationID, stationID: 99, token: "legacy",
    items: [{ typeID: 101, quantity: 900000 }, { typeID: 102, quantity: 1100000 }] });
  create(h.pool).initialize(actorsFor(owner), 2, 1000);
  assert.equal(h.pool.available(owner.factionID, 101), 1000000);
  assert.equal(h.pool.available(owner.factionID, 101, 99), 900000);
  assert.equal(h.pool.available(owner.factionID, 101, 10), 25000);
  assert.equal(h.pool.available(owner.factionID, 102), 1100000);
  assert.equal(h.pool.available(owner.factionID, 102, 10), 0);
});

test("a failed plan/credit write rolls back; a failed flush stays fenced before a cached retry", () => {
  const h = fixture(), owner = owners[0];
  const id = `/factionStartingAmmoByID/${owner.factionID}`;
  h.failWrite(id);
  assert.throws(() => create(h.pool).initialize(actorsFor(owner), 2, 1000), /WRITE_FAILED/);
  assert.equal(h.pool.available(owner.factionID, 101), 0);
  assert.equal(h.rows.has(id), false);
  h.failWrite(""); h.failFlush(true);
  assert.throws(() => create(h.pool).initialize(actorsFor(owner), 2, 1000), /disk unavailable/);
  assert.throws(() => h.pool.getStartingAmmo(owner.factionID), /disk unavailable/);
  h.failFlush(false);
  assert.equal(create(h.pool).initialize(actorsFor(owner), 2, 2000).ammoGranted, 0);
  const pool = h.restart();
  assert.equal(pool.available(owner.factionID, 101), 1000000);
  assert.equal(pool.getStartingAmmo(owner.factionID).atMs, 1000);
});

test("unresolvable fits never freeze an empty list (101: no throw, retried) and a zero-weapon faction freezes its empty list", () => {
  const h = fixture(), owner = owners[0];
  // 101 FA-1: formerly a throw that rolled back every faction; now warned and left unmarked for a later start.
  assert.equal(create(h.pool, { resolveFit: () => null }).initialize(actorsFor(owner), 2, 1000).ammoGranted, 0);
  assert.equal(h.rows.size, 0);
  create(h.pool, { resolveFit: () => ({ chargeBindings: [] }) }).initialize(actorsFor(owner), 2, 1000);
  assert.deepEqual(h.pool.getStartingAmmo(owner.factionID).lines, []);
  assert.equal(create(h.pool).initialize(actorsFor(owner), 2, 2000).ammoGranted, 0);
});
