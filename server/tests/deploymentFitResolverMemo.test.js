"use strict";

require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path");
const database = require("../src/gameStore");
const { createDeploymentFitResolver, createCatalogRevisionReader } =
  require("../src/space/npc/ambientTraffic/livingDeploymentFits");

// Synthetic metadata: these tests read the memo, not an authored gameplay fit.
const validate = calls => doctrine => {
  calls.validation++;
  return { success: true, data: { fittedItems: doctrine.modules,
    chargeBindings: [], droneBay: doctrine.droneBay || [] } };
};

function stubFixture() {
  const calls = { profile: 0, loadout: 0, validation: 0 };
  const profiles = new Map([["a", { shipTypeID: 10, loadoutID: "one" }],
    ["b", { shipTypeID: 10, loadoutID: "one" }]]);
  const loadouts = new Map([["one", { modules: [{ typeID: 20 }],
    governance: { doctrineID: "synthetic", role: "miner", equipmentBand: "standard" } }]]);
  const catalog = {
    getNpcProfile: id => (calls.profile++, structuredClone(profiles.get(id) || null)),
    getNpcLoadout: id => (calls.loadout++, structuredClone(loadouts.get(id) || null)),
  };
  let revision = 0;
  const resolve = createDeploymentFitResolver(catalog, validate(calls), { readRevision: () => revision });
  const uncached = createDeploymentFitResolver(catalog, validate({ validation: 0 }), { readRevision: null });
  return { calls, profiles, loadouts, resolve, uncached, bump: () => { revision++; } };
}

test("a status walk over 5,000 pilots reads each distinct fit once", () => {
  const f = stubFixture();
  const actors = Array.from({ length: 5000 }, (_, i) => ({ actorID: String(i),
    profileID: i % 2 ? "a" : "b", shipTypeID: 10 }));
  for (let walk = 0; walk < 3; walk++) for (const actor of actors) f.resolve(actor);
  assert.equal(f.calls.profile, 2);
  assert.equal(f.calls.loadout, 2);
  assert.equal(f.calls.validation, 1, "both profiles share one doctrine");
  assert.equal(f.resolve.work.resolved, 2);
  assert.equal(f.resolve.work.memoHits, 14_998);
  for (const actor of actors.slice(0, 4)) assert.deepEqual(f.resolve(actor), f.uncached(actor));
});

test("the memo answers what an uncached read would, through refits and revisions", () => {
  const f = stubFixture();
  const actor = { profileID: "a", shipTypeID: 10 };
  const changes = [{ doctrineID: "other" }, { role: "escort" }, { equipmentBand: "elite" },
    { droneBay: [{ typeID: 30, quantity: 2 }] }, { pilotSkills: { floor: 5 } },
    { shipTypeID: 11 }, { profileID: "missing" }, { profileID: "b", shipTypeID: 10 }];
  for (const change of changes) {
    Object.assign(actor, change);
    assert.deepEqual(f.resolve(actor), f.uncached(actor), JSON.stringify(change));
  }
  // In-place edits to a pilot's drone bay change the key without a new object.
  actor.droneBay[0].quantity = 3;
  assert.ok(f.resolve(actor).items.some(row => row.typeID === 30 && row.quantity === 3));

  // A remembered miss stays a miss until the catalog's revision moves.
  const missing = { profileID: "missing", shipTypeID: 10 };
  assert.equal(f.resolve(missing), null);
  f.profiles.set("missing", { shipTypeID: 10, loadoutID: "one" });
  assert.equal(f.resolve(missing), null, "an unrevised catalog is not reread");
  f.bump();
  assert.ok(f.resolve(missing), "a revision rereads a remembered miss");

  f.loadouts.get("one").modules = [{ typeID: 21 }];
  f.bump();
  assert.deepEqual(f.resolve({ profileID: "a", shipTypeID: 10 }).items,
    [{ typeID: 10, quantity: 1 }, { typeID: 21, quantity: 1 }]);
  assert.ok(f.resolve.work.memoResets >= 2);
});

test("a stub catalog without a revision is read live on every call", () => {
  const calls = { profile: 0, loadout: 0, validation: 0 };
  const catalog = { getNpcProfile: () => (calls.profile++, { shipTypeID: 10, loadoutID: "one" }),
    getNpcLoadout: () => (calls.loadout++, { modules: [] }) };
  const resolve = createDeploymentFitResolver(catalog, validate(calls));
  resolve({ profileID: "a", shipTypeID: 10 });
  resolve({ profileID: "a", shipTypeID: 10 });
  assert.equal(calls.profile, 2);
});

// The real catalog keys its own row index on these two tables' gameStore
// mutation revisions, so the production writers are gameStore write and remove.
// This file links no reference data: the tables written here are scratch
// tables, never the shared static ones linkReferenceData would junction in.
test("gameStore writes and removes on the NPC catalogs refresh the memo", () => {
  const dataDir = require("../src/gameStore/storeRoot").resolveDataDir();
  for (const table of ["npcProfiles", "npcLoadouts"]) {
    database.ensureTable(table);
    assert.equal(fs.lstatSync(path.join(dataDir, table)).isSymbolicLink(), false,
      `${table} must be a scratch table, not linked reference data`);
  }
  const rows = table => database.read(table, "/").data?.[table === "npcProfiles" ? "profiles" : "loadouts"] || [];
  const catalog = {
    getNpcProfile: id => structuredClone(rows("npcProfiles").find(row => row?.profileID === id) || null),
    getNpcLoadout: id => structuredClone(rows("npcLoadouts").find(row => row?.loadoutID === id) || null),
  };
  const profile = { profileID: "memo_probe_profile", shipTypeID: 10, loadoutID: "memo_probe_loadout" };
  const loadout = { loadoutID: "memo_probe_loadout", modules: [{ typeID: 20 }] };
  const writeRows = () => {
    assert.equal(database.write("npcProfiles", "/", { profiles: [structuredClone(profile)] }).success, true);
    assert.equal(database.write("npcLoadouts", "/", { loadouts: [structuredClone(loadout)] }).success, true);
  };
  writeRows();
  const resolve = createDeploymentFitResolver(catalog, validate({ validation: 0 }),
    { readRevision: createCatalogRevisionReader(database) });
  const actor = { profileID: "memo_probe_profile", shipTypeID: 10 };
  const items = () => resolve(actor)?.items.map(row => row.typeID);
  assert.deepEqual(items(), [10, 20]);
  resolve(actor);
  assert.equal(resolve.work.resolved, 1, "an unchanged catalog is answered from the memo");

  loadout.modules = [{ typeID: 21 }];
  writeRows();
  assert.deepEqual(items(), [10, 21], "a loadout rewrite is visible on the next call");

  assert.equal(database.write("npcLoadouts", "/loadouts/0/modules", [{ typeID: 22 }]).success, true);
  assert.deepEqual(items(), [10, 22], "a row-path write is visible on the next call");

  assert.equal(database.remove("npcProfiles", "/profiles/0").success, true);
  assert.equal(resolve(actor), null, "a removed profile resolves to no fit");
});
