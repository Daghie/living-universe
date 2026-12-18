"use strict";

require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const { createDeploymentFitResolver } = require("../src/space/npc/ambientTraffic/livingDeploymentFits");
const { createDeploymentSupply } = require("../src/space/npc/ambientTraffic/livingDeploymentSupply");

function fixture() {
  const calls = { profile: 0, loadout: 0, validation: 0 };
  // Synthetic metadata tests read sharing, not an authored gameplay fit.
  const profiles = new Map([["a", { shipTypeID: 10, loadoutID: "one" }],
    ["b", { shipTypeID: 10, loadoutID: "one" }]]);
  const loadouts = new Map([["one", { modules: [{ typeID: 20 }],
    governance: { doctrineID: "synthetic", role: "miner", equipmentBand: "standard" } }]]);
  const npcData = {
    getNpcProfile: id => (calls.profile++, structuredClone(profiles.get(id) || null)),
    getNpcLoadout: id => (calls.loadout++, structuredClone(loadouts.get(id) || null)),
  };
  const resolve = createDeploymentFitResolver(npcData, doctrine => {
    calls.validation++;
    return { success: true, data: { fittedItems: doctrine.modules,
      chargeBindings: [], droneBay: doctrine.droneBay || [] } };
  });
  return { calls, profiles, loadouts, resolve };
}

test("a departure pass shares complete fits across pilots and rereads metadata next pass", () => {
  const f = fixture(), pass = f.resolve.createPass();
  const expected = f.resolve({ profileID: "a", shipTypeID: 10 });
  f.calls.profile = f.calls.loadout = 0;
  for (let i = 0; i < 5000; i++) assert.deepEqual(pass({ actorID: String(i),
    profileID: i % 2 ? "a" : "b", shipTypeID: 10 }), expected);
  assert.equal(f.calls.profile, 2);
  assert.equal(f.calls.loadout, 1);
  assert.equal(f.calls.validation, 1);
  f.loadouts.get("one").modules = [{ typeID: 21 }];
  const next = f.resolve.createPass();
  assert.deepEqual(next({ profileID: "a", shipTypeID: 10 }).items,
    [{ typeID: 10, quantity: 1 }, { typeID: 21, quantity: 1 }]);
  assert.equal(f.calls.profile, 3);
  assert.equal(f.calls.loadout, 2);
});

test("refits and every actor fitting override match the uncached native resolver", () => {
  const f = fixture(), pass = f.resolve.createPass();
  const actor = { profileID: "a", shipTypeID: 10 };
  const changes = [{ doctrineID: "other" }, { role: "escort" }, { equipmentBand: "elite" },
    { droneBay: [{ typeID: 30, quantity: 2 }] }, { pilotSkills: { floor: 5 } },
    { shipTypeID: 11 }, { profileID: "missing" }, { profileID: "b", shipTypeID: 10 }];
  for (const change of changes) {
    Object.assign(actor, change);
    assert.deepEqual(pass(actor), f.resolve(actor), JSON.stringify(change));
  }
  actor.droneBay[0].quantity = 3;
  actor.pilotSkills.floor = 4;
  assert.deepEqual(pass(actor), f.resolve(actor));
  assert.ok(pass(actor).items.some(row => row.typeID === 30 && row.quantity === 3));
  assert.equal(pass(null), null);
  assert.equal(pass({ profileID: "missing", shipTypeID: 10 }), null);
  f.profiles.set("missing", { shipTypeID: 10, loadoutID: "one" });
  assert.ok(f.resolve.createPass()({ profileID: "missing", shipTypeID: 10 }));
});

test("shared fit reads never cache issued custody, hull identity, or equipment contents", () => {
  const f = fixture(), actor = { actorID: "pilot", corporationID: 1, profileID: "a",
    shipTypeID: 10, stockDrawn: true, stockReservationID: "issued" };
  let issue = { status: "issued", actorID: actor.actorID, shipTypeID: actor.shipTypeID,
    items: f.resolve(actor).items }, issueReads = 0;
  const supply = createDeploymentSupply({ resolveFit: f.resolve,
    getLedger: () => ({ deployments: { getIssue: () => (issueReads++, issue) } }) });
  const pass = supply.createDeparturePass();
  assert.equal(pass([actor]), true);
  assert.deepEqual([actor].map(f.resolve), [f.resolve(actor)], "ordinary resolvers ignore callback index arguments");
  assert.deepEqual([[actor]].map(supply.canDepart), [true], "ordinary departure checks ignore callback index arguments");
  issue.status = "returned";
  assert.equal(pass([actor]), false);
  issue.status = "issued"; issue.actorID = "another";
  assert.equal(pass([actor]), false);
  issue.actorID = actor.actorID; issue.shipTypeID = 11;
  assert.equal(pass([actor]), false);
  issue.shipTypeID = 10; issue.items = [{ typeID: 10, quantity: 1 }];
  assert.equal(pass([actor]), false);
  issue.items = f.resolve(actor).items;
  assert.equal(pass([actor]), true);
  issue = null;
  assert.equal(pass([actor]), false);
  actor.stockDrawn = false;
  assert.equal(pass([actor]), false);
  assert.equal(issueReads, 8);
});

test("an injected fit resolver stays live when it has no pass factory", () => {
  const actor = { actorID: "pilot", corporationID: 1, shipTypeID: 10,
    stockDrawn: true, stockReservationID: "issued" };
  const issue = { status: "issued", actorID: actor.actorID, shipTypeID: 10,
    items: [{ typeID: 10, quantity: 1 }] };
  let fit = { items: issue.items }, calls = 0;
  const supply = createDeploymentSupply({ resolveFit: () => (calls++, fit),
    getLedger: () => ({ deployments: { getIssue: () => issue } }) });
  const pass = supply.createDeparturePass();
  assert.equal(pass([actor]), true);
  fit = null;
  assert.equal(pass([actor]), false);
  assert.equal(calls, 2);
});
