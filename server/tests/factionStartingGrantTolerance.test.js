"use strict";
// 101 FA-1 / FA-2: one bad pilot or station never rolls back or blocks the other factions' starting grants.
// Owner SUPER CRITICAL 19 Dec 2026. Rows: (a) ammo pilot, (b) missing salvage workplace, (c) removed manufacturer station.
require("./helpers/testEnv")({ isolate: false });
const test = require("node:test");
const assert = require("node:assert/strict");
const logger = require("../src/utils/logger");
const { EMPLOYERS } = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");
const { createFactionStartingAmmo } = require("../src/_secondary/factionStartingAmmo");
const { policy, types, factions, memoryLedger, grantor } = require("./helpers/startingSalvage");

function captureWarn(t) {
  const lines = [];
  t.mock.method(logger, "warn", (...args) => { lines.push(args.join(" ")); });
  return lines;
}
function ammoFixture(authorize = () => true) {
  const rows = new Map(), copy = row => row == null ? row : structuredClone(row);
  const options = {
    read: id => {
      if (rows.has(id)) return copy(rows.get(id));
      const children = [...rows].filter(([key]) => key.startsWith(id + "/"));
      return children.length ? Object.fromEntries(children.map(([key, row]) => [key.slice(id.length + 1), copy(row)])) : null;
    },
    write: (id, row) => { rows.set(id, copy(row)); return true; }, remove: id => { rows.delete(id); return true; },
    authorize, flush: () => {},
  };
  return { rows, pool: createFactionResources(options) };
}
const owners = [...new Map(EMPLOYERS.map(owner => [owner.factionID, owner])).values()];
const pilots = owner => [
  { actorID: `${owner.factionID}-a`, corporationID: owner.corporationID, homeStationID: 10 },
  { actorID: `${owner.factionID}-b`, corporationID: owner.corporationID, homeStationID: 20 },
];
const fitOf = () => ({ chargeBindings: [{ moduleTypeID: 1, chargeTypeID: 101, quantityPerModule: 50 }] });
const ammo = (pool, resolveFit) => createFactionStartingAmmo({ resources: pool, resolveFit,
  weaponModule: id => id === 1, itemName: id => `synthetic charge ${id}` });

test("101-a one pilot with no fit is skipped by name; every other pilot and faction is still granted", t => {
  const warns = captureWarn(t), h = ammoFixture();
  const actors = owners.flatMap(pilots), bad = actors[0];
  const result = ammo(h.pool, actor => actor.actorID === bad.actorID ? null : fitOf()).initialize(actors, 2, 1000);
  assert.ok(result.ammoGranted > 0);
  for (const owner of owners) assert.ok(h.pool.getStartingAmmo(owner.factionID), `faction ${owner.factionID} marked`);
  const ours = warns.filter(line => line.includes(bad.actorID));
  assert.equal(ours.length, 1, "ONE warn line names the pilot");
  assert.match(ours[0], /starting ammo/i);
  // The good pilot b of the bad pilot's faction still counts: its 50 rounds x reserve 2 sit in the weight.
  assert.ok(h.pool.available(owners[0].factionID, 101) >= 1_000_000);
});

test("101-a a pilot with no home station is skipped by name, not thrown", t => {
  const warns = captureWarn(t), h = ammoFixture();
  const actors = owners.flatMap(pilots); actors[1].homeStationID = 0;
  ammo(h.pool, fitOf).initialize(actors, 2, 1000);
  for (const owner of owners) assert.ok(h.pool.getStartingAmmo(owner.factionID));
  assert.equal(warns.filter(line => line.includes(actors[1].actorID)).length, 1);
});

test("101-a a faction whose every pilot is unusable gets no marker (retried later) and the others still proceed", t => {
  const warns = captureWarn(t), h = ammoFixture();
  const dead = new Set(pilots(owners[0]).map(actor => actor.actorID));
  ammo(h.pool, actor => dead.has(actor.actorID) ? null : fitOf()).initialize(owners.flatMap(pilots), 2, 1000);
  assert.equal(h.pool.getStartingAmmo(owners[0].factionID), null, "no frozen empty list for a faction with no usable pilot");
  for (const owner of owners.slice(1)) assert.ok(h.pool.getStartingAmmo(owner.factionID));
  assert.ok(warns.some(line => line.includes(String(owners[0].factionID))), "the faction is named");
});

test("101-b a missing salvage workplace skips that pilot with one named warn; every faction is still granted", t => {
  const warns = captureWarn(t), h = memoryLedger();
  const actors = factions.map((owner, index) => ({ actorID: `m${index}`, role: "manufacturer", corporationID: owner.corporationID,
    homeStationID: 1000 + index }));
  const stations = new Map(actors.map(actor => [actor.homeStationID, { stationName: `S${actor.homeStationID}` }]));
  stations.delete(actors[0].homeStationID);
  const second = factions.map((owner, index) => ({ actorID: `n${index}`, role: "manufacturer", corporationID: owner.corporationID,
    homeStationID: 2000 + index }));
  for (const actor of second) stations.set(actor.homeStationID, { stationName: `S${actor.homeStationID}` });
  const all = [...actors, ...second];
  const grant = policy.createFactionStartingSalvage({ resources: h.pool, listTypes: () => types,
    workplaces: list => policy.manufacturerWorkplaces(list, { owners: require("../src/space/npc/ambientTraffic/factionProductionOwners"),
      world: { getStationByID: id => stations.get(id) || null }, selectedFactories: () => [] }) });
  const result = grant.initialize(all, 1000, "creation");
  assert.equal(result.salvageFactions, 9);
  assert.equal(h.pool.getStartingSalvage(factions[0].factionID).bases.length, 1, "bad station left out, good one kept");
  assert.equal(warns.filter(line => line.includes(String(actors[0].homeStationID))).length, 1, "ONE warn names the station");
});

test("101-c a removed manufacturer station: faction with no workplace left is warned and skipped, the rest are granted", t => {
  const warns = captureWarn(t), h = memoryLedger();
  const actors = factions.map((owner, index) => ({ actorID: `m${index}`, role: "manufacturer", corporationID: owner.corporationID,
    homeStationID: 1000 + index }));
  const stations = new Map(actors.slice(1).map(actor => [actor.homeStationID, { stationName: `S${actor.homeStationID}` }]));
  const grant = policy.createFactionStartingSalvage({ resources: h.pool, listTypes: () => types,
    workplaces: list => policy.manufacturerWorkplaces(list, { owners: require("../src/space/npc/ambientTraffic/factionProductionOwners"),
      world: { getStationByID: id => stations.get(id) || null }, selectedFactories: () => [] }) });
  const result = grant.initialize(actors, 1000, "creation");
  assert.equal(result.salvageFactions, 8);
  assert.equal(h.pool.getStartingSalvage(factions[0].factionID), null, "no marker: granted once a workplace exists");
  assert.ok(warns.some(line => line.includes(String(factions[0].factionID)) && line.includes(String(actors[0].homeStationID))));
  const again = grant.initialize(actors, 2000, "creation");
  assert.equal(again.salvageFactions, 0); // still missing; no throw, no double grant
});

test("101-c a data update that breaks the salvage type list warns once and grants nothing instead of throwing", t => {
  const warns = captureWarn(t), h = memoryLedger();
  const grant = policy.createFactionStartingSalvage({ resources: h.pool, listTypes: () => types.slice(1),
    workplaces: () => [{ factionID: factions[0].factionID, bases: [{ stationID: 1, stationName: "S", corporationID: factions[0].corporationID }] }] });
  assert.deepEqual(grant.initialize([], 1000, "creation"), { salvageGranted: 0, salvageFactions: 0 });
  assert.equal(warns.filter(line => /GROUP_COUNT/.test(line)).length, 1);
});

test("101-a an invalid charge binding skips that pilot and an unknown charge item skips that charge, by name", t => {
  const warns = captureWarn(t), h = ammoFixture(), actors = owners.flatMap(pilots), bad = actors[0];
  const result = createFactionStartingAmmo({ resources: h.pool, weaponModule: id => id === 1 || id === 2,
    itemName: id => id === 102 ? null : `synthetic charge ${id}`,
    resolveFit: actor => ({ chargeBindings: [{ moduleTypeID: 1, chargeTypeID: 101, quantityPerModule: actor.actorID === bad.actorID ? -1 : 50 },
      { moduleTypeID: 2, chargeTypeID: 102, quantityPerModule: 5 }] }) }).initialize(actors, 2, 1000);
  assert.ok(result.ammoGranted > 0);
  for (const owner of owners) assert.ok(h.pool.getStartingAmmo(owner.factionID));
  assert.equal(warns.filter(line => line.includes(bad.actorID)).length, 1);
  assert.ok(warns.some(line => line.includes("charge type 102")));
});

// Reviewer finding 1 (REPRODUCED probe P2): a pilot home that is no authorized base of the faction.
test("101-d ammo: a pilot whose home station is not an authorized base is skipped by name; the rest are granted", t => {
  const warns = captureWarn(t), h = ammoFixture((employer, stationID) => stationID !== 20);
  const actors = owners.flatMap(pilots), bad = actors[1];
  const result = ammo(h.pool, fitOf).initialize(actors, 2, 1000);
  assert.ok(result.ammoGranted > 0);
  for (const owner of owners) assert.ok(h.pool.getStartingAmmo(owner.factionID), `faction ${owner.factionID} marked`);
  const ours = warns.filter(line => line.includes(bad.actorID));
  assert.equal(ours.length, 1, "ONE warn line names the pilot");
  assert.match(ours[0], /not an authorized base/);
  assert.equal(h.pool.available(owners[0].factionID, 101, 20), 0, "nothing was put at the refused station");
  assert.ok(h.pool.available(owners[0].factionID, 101, 10) > 0, "the pilot at the good station is granted");
});

test("101-d salvage: a workplace that exists but is no base of the faction is skipped by name; its other workplace is granted", t => {
  const warns = captureWarn(t), h = memoryLedger();
  const refused = require("./helpers/startingSalvage");
  const pool = require("../src/space/npc/ambientTraffic/livingFactionResources").createFactionResources({
    read: id => h.pool && h.cache.has(id) ? structuredClone(h.cache.get(id)) : (() => {
      const children = [...h.cache].filter(([key]) => key.startsWith(id + "/"));
      return children.length ? Object.fromEntries(children.map(([key, value]) => [key.slice(id.length + 1), structuredClone(value)])) : null;
    })(),
    write: (id, value) => { h.cache.set(id, structuredClone(value)); return true; }, remove: id => (h.cache.delete(id), true),
    flush: () => {}, authorize: (employer, stationID) => stationID !== 1 });
  const result = refused.grantor(pool, 2).initialize([], 1000, "creation");
  assert.equal(result.salvageFactions, 9, "every faction is still granted");
  assert.deepEqual(pool.getStartingSalvage(factions[0].factionID).bases.map(base => base.stationID), [2], "refused base left out");
  assert.equal(warns.filter(line => line.includes("workplace station 1 ")).length, 1, "ONE warn names the station");
});
