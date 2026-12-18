"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;

// Owner, 28 Oct 2026 (fights-tackle-refit): an existing world's wings were
// issued their fits before the wing tackler existed. At boot, one pilot per
// wing -- the smallest hull, the pick the ladder makes -- is refit to its
// tackler fit if its faction has the modules in stock at that base; otherwise
// it keeps its fit. Nothing is granted: the old fit goes back to the shelf.
// LU Fights, 28 Oct: a variant that adds a web is not refit while the web is
// missing; it is refit at the next boot once webs are in stock.

const repoRoot = path.join(__dirname, "..", "..");
const config = require(path.join(repoRoot, "server/src/config"));
const { emptyShelf } = require("./helpers/deploymentStock");
const T1 = 1_700_000_000_000;
const GATE = "livingUniverseCorporationStockGroundUnsuppliedPilots";
const ambient = name => require(path.join(repoRoot, "server/src/space/npc/ambientTraffic", name));
const typeID = name => require(path.join(repoRoot, "server/src/space/npc/governance/doctrineAuthoring"))
  .itemTypeIDByName(name, "test");

function withGroundingOn(body) {
  const had = Object.prototype.hasOwnProperty.call(config, GATE);
  const previous = config[GATE];
  config[GATE] = true;
  try { return body(); } finally { if (had) config[GATE] = previous; else delete config[GATE]; }
}

let resolveFit = null;
function fitOf(actor, doctrineID = actor.doctrineID, profileID = actor.profileID) {
  resolveFit ||= ambient("livingDeploymentFits").createDeploymentFitResolver(
    require(path.join(repoRoot, "server/src/space/npc/npcData")), null, { readRevision: null });
  return resolveFit({ ...actor, doctrineID, profileID });
}
const difference = (left, right) => require(path.join(repoRoot, "server/src/_secondary/wingTacklerRefit")).difference(left, right);

function freshWorld() {
  const api = ambient("livingUniverseRuntime").createLivingUniverseRuntime();
  const state = api.plan.buildPopulationPlan(400, T1);
  api._testing.setRuntimeStateForTest(state, T1);
  const ledger = api.machines.getCorporationStockLedger();
  ledger.clear();
  api.machines.ensureCorporationStockGenesis(state, T1);
  return { api, state, ledger };
}
const wingOf = (state, actor) => Object.values(state.flights).find(f => (f.actorIDs || []).includes(actor.actorID));
const wingActors = (state, flight) => flight.actorIDs.map(id => state.actors[id]).filter(Boolean);

// Turn a fresh-world tackler into a played-world pilot: its variant fit goes
// back, the shelf is emptied, and it is issued the old fit it would have had.
function makeExisting({ state, ledger }, actor, oldFields) {
  const corporationID = Number(actor.corporationID);
  const issue = ledger.deployments.getIssue(corporationID, actor.stockReservationID);
  assert.equal(issue.status, "issued");
  const stationID = Number(issue.stationID);
  assert.equal(stationID, Number(actor.homeStationID), "issued at home");
  assert.equal(ledger.deployments.returnFit({ corporationID, token: actor.stockReservationID, actorID: actor.actorID,
    stationID, remainingItems: issue.items, operationID: `test-existing:${actor.actorID}` }).success, true);
  emptyShelf(ledger, actor);
  Object.assign(actor, oldFields);
  const fit = fitOf(actor);
  assert.ok(fit, "the old fit resolves");
  actor.stockGeneration = Number(actor.stockGeneration || 0) + 1;
  const token = `${actor.actorID}:${actor.stockGeneration}:${actor.doctrineID}`;
  ledger.deployments.credit({ corporationID, stationID, token: `test-old-fit:${actor.actorID}`, items: fit.items });
  const details = { corporationID, stationID, token, actorID: actor.actorID, shipTypeID: Number(actor.shipTypeID),
    items: fit.items, skillTier: actor.skillTier, nowMs: T1 };
  assert.equal(ledger.deployments.reserve(details).success, true);
  assert.equal(ledger.deployments.issue(details).success, true);
  Object.assign(actor, { stockReservationID: token, stockDrawn: true, stockBaseStationID: stationID,
    awaitingStockShipTypeID: 0, shipEquipment: null, shipCondition: null });
  // Its wing is docked at that base.
  const flight = wingOf(state, actor);
  flight.phase = "docked";
  flight.materialized = false;
  return { flight, stationID, oldFit: fit };
}

function rungFields(actor) {
  const before = { ...actor };
  ambient("livingTacklerStock").degrade(actor);
  const fields = Object.fromEntries(require(path.join(repoRoot, "server/src/space/npc/governance/actorLoadout"))
    .DOCTRINE_FIELDS.map(field => [field, actor[field]]));
  Object.assign(actor, before);
  return fields;
}

function credit(ledger, actor, stationID, items, tag) {
  if (!items.length) return;
  ledger.deployments.credit({ corporationID: Number(actor.corporationID), stationID,
    token: `test-${tag}:${actor.actorID}`, items });
}
const shelf = (ledger, actor, stationID, id) =>
  Number(ledger.deployments.get(Number(actor.corporationID)).bases?.[stationID]?.[id] || 0);
function totals(ledger, actor, stationID, ids) {
  const issue = ledger.deployments.getIssue(Number(actor.corporationID), actor.stockReservationID);
  return Object.fromEntries(ids.map(id => [id, shelf(ledger, actor, stationID, id) +
    Number(issue.items.find(item => item.typeID === id)?.quantity || 0)]));
}

// A tackler pilot of the fresh plan whose variant needs exactly `want` from stock
// on top of its rung's fit.
function findTackler(state, predicate) {
  for (const actor of Object.values(state.actors)) {
    if (!String(actor.doctrineID).endsWith("_tackler") || !(Number(actor.corporationID) > 0) || actor.stockDrawn !== true) continue;
    const flight = wingOf(state, actor);
    if (!flight) continue;
    const fields = rungFields(actor);
    const rungFit = fitOf(actor, fields.doctrineID, fields.profileID);
    const variantFit = fitOf(actor);
    if (rungFit && variantFit && predicate(difference(variantFit.items, rungFit.items))) return { actor, fields, rungFit, variantFit };
  }
  return null;
}
const SCRAM = () => typeID("Warp Scrambler I");
const WEB = () => typeID("Stasis Webifier I");
const needsScramAndWeb = need => need.length === 2 && need.some(i => i.typeID === SCRAM()) && need.some(i => i.typeID === WEB());
const needsScramOnly = need => need.length === 1 && need[0].typeID === SCRAM() && need[0].quantity === 1;

test("boot refits one pilot per existing wing when its faction stocks the scram and web; the disruptor goes back", { skip }, () => {
  withGroundingOn(() => {
    const fresh = freshWorld();
    const { api, state, ledger } = fresh;
    const found = findTackler(state, needsScramAndWeb);
    assert.ok(found, "a tackler whose variant adds a scram and a web");
    const { actor, fields, variantFit } = found;
    const variantID = actor.doctrineID;
    const { flight, stationID, oldFit } = makeExisting(fresh, actor, fields);
    assert.equal(wingActors(state, flight).filter(a => String(a.doctrineID).endsWith("_tackler")).length, 0);
    credit(ledger, actor, stationID, difference(variantFit.items, oldFit.items), "tackle-modules");
    const ids = [...new Set([...oldFit.items, ...variantFit.items].map(item => item.typeID))];
    const before = totals(ledger, actor, stationID, ids);

    const outcome = api.machines.reconcileWingTacklers(state, T1);
    assert.ok(outcome.refit >= 1, JSON.stringify(outcome));
    assert.equal(actor.doctrineID, variantID, "the tackler flies its rung's tackler fit");
    assert.equal(wingActors(state, flight).filter(a => String(a.doctrineID).endsWith("_tackler")).length, 1,
      "exactly one tackler in the wing");
    const issue = ledger.deployments.getIssue(Number(actor.corporationID), actor.stockReservationID);
    assert.equal(issue.status, "issued");
    assert.deepEqual(issue.items, variantFit.items);
    assert.equal(shelf(ledger, actor, stationID, SCRAM()), 0, "the scram was drawn from stock");
    assert.equal(shelf(ledger, actor, stationID, WEB()), 0, "the web was drawn from stock");
    for (const gone of difference(oldFit.items, variantFit.items)) {
      assert.equal(shelf(ledger, actor, stationID, gone.typeID), gone.quantity, `replaced ${gone.typeID} back on the shelf`);
    }
    assert.deepEqual(totals(ledger, actor, stationID, ids), before, "no item created or lost");
    assert.equal(actor.tacklerRefitIntent, undefined);
    assert.equal(api.machines.shouldHoldFlightAwaitingStock(flight, T1), false, "the wing departs");
  });
});

test("scram in stock and no web needed: the scram-only tackler is refit", { skip }, () => {
  withGroundingOn(() => {
    const fresh = freshWorld();
    const { api, state, ledger } = fresh;
    const found = findTackler(state, needsScramOnly);
    assert.ok(found, "a tackler whose variant needs only the scram");
    const { actor, fields, variantFit } = found;
    const variantID = actor.doctrineID;
    const { stationID, oldFit } = makeExisting(fresh, actor, fields);
    credit(ledger, actor, stationID, [{ typeID: SCRAM(), quantity: 1 }], "scram");
    api.machines.reconcileWingTacklers(state, T1);
    assert.equal(actor.doctrineID, variantID);
    const issue = ledger.deployments.getIssue(Number(actor.corporationID), actor.stockReservationID);
    assert.deepEqual(issue.items, variantFit.items);
    // Prop mod, tank and guns are the rung's: only the point changed.
    assert.deepEqual(difference(oldFit.items, variantFit.items).length, 1);
  });
});

test("scram in stock but the added web missing: no refit and the wing departs; webs arrive, the next boot refits", { skip }, () => {
  withGroundingOn(() => {
    const fresh = freshWorld();
    const { api, state, ledger } = fresh;
    const found = findTackler(state, needsScramAndWeb);
    const { actor, fields } = found;
    const variantID = actor.doctrineID;
    const { flight, stationID, oldFit } = makeExisting(fresh, actor, fields);
    credit(ledger, actor, stationID, [{ typeID: SCRAM(), quantity: 1 }], "scram");
    const token = actor.stockReservationID;
    api.machines.reconcileWingTacklers(state, T1);
    assert.equal(actor.doctrineID, fields.doctrineID, "keeps its fit");
    assert.equal(actor.stockReservationID, token);
    assert.equal(shelf(ledger, actor, stationID, SCRAM()), 1, "nothing drawn");
    assert.deepEqual(ledger.deployments.getIssue(Number(actor.corporationID), token).items, oldFit.items);
    assert.equal(api.machines.shouldHoldFlightAwaitingStock(flight, T1), false, "the wing departs");

    credit(ledger, actor, stationID, [{ typeID: WEB(), quantity: 1 }], "web");
    api.machines.reconcileWingTacklers(state, T1);
    assert.equal(actor.doctrineID, variantID, "refit at the next boot");
  });
});

test("no scram in stock: the fit is unchanged and the wing still departs", { skip }, () => {
  withGroundingOn(() => {
    const fresh = freshWorld();
    const { api, state, ledger } = fresh;
    const { actor, fields } = findTackler(state, needsScramOnly);
    const { flight, oldFit } = makeExisting(fresh, actor, fields);
    const token = actor.stockReservationID;
    const receipts = ledger.deployments.get(Number(actor.corporationID)).receipts?.length;
    api.machines.reconcileWingTacklers(state, T1);
    assert.equal(actor.doctrineID, fields.doctrineID);
    assert.equal(actor.stockReservationID, token);
    assert.deepEqual(ledger.deployments.getIssue(Number(actor.corporationID), token).items, oldFit.items);
    assert.equal(ledger.deployments.get(Number(actor.corporationID)).receipts?.length, receipts, "no stock moved");
    assert.equal(api.machines.shouldHoldFlightAwaitingStock(flight, T1), false, "the wing departs");
  });
});

test("a pilot away from its base is not refit until its wing is docked there; a second boot does nothing", { skip }, () => {
  withGroundingOn(() => {
    const fresh = freshWorld();
    const { api, state, ledger } = fresh;
    const { actor, fields, variantFit } = findTackler(state, needsScramOnly);
    const variantID = actor.doctrineID;
    const { flight, stationID } = makeExisting(fresh, actor, fields);
    credit(ledger, actor, stationID, [{ typeID: SCRAM(), quantity: 1 }], "scram");
    flight.phase = "virtual_transit";
    api.machines.reconcileWingTacklers(state, T1);
    assert.equal(actor.doctrineID, fields.doctrineID, "not refit under a flying ship");
    assert.equal(shelf(ledger, actor, stationID, SCRAM()), 1);
    flight.phase = "docked";
    api.machines.shouldHoldFlightAwaitingStock(flight, T1);
    assert.equal(actor.doctrineID, variantID, "refit at its first docked hold at the base");
    const token = actor.stockReservationID;
    const receipts = ledger.deployments.get(Number(actor.corporationID)).receipts?.length;
    const outcome = api.machines.reconcileWingTacklers(state, T1);
    assert.equal(outcome.refit, 0, "the second boot refits nothing");
    assert.equal(actor.stockReservationID, token);
    assert.deepEqual(ledger.deployments.getIssue(Number(actor.corporationID), token).items, variantFit.items);
    assert.equal(ledger.deployments.get(Number(actor.corporationID)).receipts?.length, receipts, "no stock moved");
  });
});

test("an existing role-pack Merlin wing gets its tackle Merlin when every module is in stock", { skip }, () => {
  withGroundingOn(() => {
    const fresh = freshWorld();
    const { api, state, ledger } = fresh;
    const plain = id => id.replace("_tackle_v1", "_v1");
    const actor = Object.values(state.actors).find(a => /_merlin_tackle_v1$/.test(a.doctrineID) &&
      Number(a.corporationID) > 0 && a.stockDrawn === true && wingOf(state, a) &&
      wingActors(state, wingOf(state, a)).some(m => m.doctrineID === plain(a.doctrineID)));
    assert.ok(actor, "a tackle Merlin beside a plain Merlin");
    const variantID = actor.doctrineID;
    const variantFit = fitOf(actor);
    const mate = wingActors(state, wingOf(state, actor)).find(m => m.doctrineID === plain(variantID));
    const fields = Object.fromEntries(require(path.join(repoRoot, "server/src/space/npc/governance/actorLoadout"))
      .DOCTRINE_FIELDS.map(field => [field, mate[field]]));
    const { flight, stationID, oldFit } = makeExisting(fresh, actor, fields);
    const need = difference(variantFit.items, oldFit.items);
    assert.ok(need.some(item => item.typeID === SCRAM()), "the tackle Merlin needs a scram from stock");
    const ids = [...new Set([...oldFit.items, ...variantFit.items].map(item => item.typeID))];
    const tacklers = () => wingActors(state, flight).filter(a => /_tackle_v1$/.test(a.doctrineID));
    // Every Merlin in the wing is the same hull; the first one (wing order) is
    // picked, so the books are kept over the whole wing.
    const wingTotals = () => {
      const sum = Object.fromEntries(ids.map(id => [id, shelf(ledger, actor, stationID, id)]));
      for (const pilot of wingActors(state, flight)) {
        const issue = ledger.deployments.getIssue(Number(pilot.corporationID), pilot.stockReservationID);
        for (const item of issue?.items || []) if (item.typeID in sum) sum[item.typeID] += item.quantity;
      }
      return sum;
    };

    // One module short: no refit.
    credit(ledger, actor, stationID, need.filter(item => item.typeID !== SCRAM()), "tackle-merlin-partial");
    api.machines.reconcileWingTacklers(state, T1);
    assert.equal(tacklers().length, 0, "the wing keeps its Merlin fits without the scram");

    credit(ledger, actor, stationID, [{ typeID: SCRAM(), quantity: need.find(item => item.typeID === SCRAM()).quantity }], "scram");
    const before = wingTotals();
    api.machines.reconcileWingTacklers(state, T1);
    assert.equal(tacklers().length, 1, "exactly one tackle Merlin");
    const tackler = tacklers()[0];
    assert.deepEqual(ledger.deployments.getIssue(Number(tackler.corporationID), tackler.stockReservationID).items, variantFit.items);
    assert.equal(shelf(ledger, actor, stationID, SCRAM()), 0, "the scram was drawn");
    assert.deepEqual(wingTotals(), before, "no item created or lost");
    api.machines.reconcileWingTacklers(state, T1);
    assert.equal(tacklers().length, 1, "a second boot does nothing");
    assert.equal(api.machines.shouldHoldFlightAwaitingStock(flight, T1), false, "the wing departs");
  });
});

test("a fresh world is unchanged by the boot refit", { skip }, () => {
  withGroundingOn(() => {
    const { api, state } = freshWorld();
    const doctrines = Object.fromEntries(Object.values(state.actors).map(a => [a.actorID, [a.doctrineID, a.stockReservationID]]));
    const outcome = api.machines.reconcileWingTacklers(state, T1);
    assert.equal(outcome.refit, 0);
    // Work bound: every wing is settled at boot, so a docked hold afterwards
    // costs one set lookup, not a wing scan.
    assert.equal(outcome.waiting, 0);
    assert.equal(outcome.unchanged, Object.keys(state.flights).length);
    assert.deepEqual(Object.fromEntries(Object.values(state.actors).map(a => [a.actorID, [a.doctrineID, a.stockReservationID]])), doctrines);
  });
});

// A crash between the stock transaction and the pilot's save: the saved intent
// owns both tokens, and the next boot finishes the pilot from the ledger rather
// than returning the new fit as an orphan or moving stock again.
test("a refit committed to stock but not to the pilot is finished at the next boot", { skip }, () => {
  withGroundingOn(() => {
    const fresh = freshWorld();
    const { api, state, ledger } = fresh;
    const { actor, fields, variantFit } = findTackler(state, needsScramOnly);
    const variantID = actor.doctrineID;
    const { stationID } = makeExisting(fresh, actor, fields);
    credit(ledger, actor, stationID, [{ typeID: SCRAM(), quantity: 1 }], "scram");
    const saved = JSON.parse(JSON.stringify(actor));
    api.machines.reconcileWingTacklers(state, T1);
    assert.equal(actor.doctrineID, variantID);
    const newToken = actor.stockReservationID;
    const intent = { revision: 1, id: `tackler-refit:${newToken}`, corporationID: Number(actor.corporationID), stationID,
      shipTypeID: Number(actor.shipTypeID), oldToken: saved.stockReservationID,
      oldItems: ledger.deployments.getIssue(Number(actor.corporationID), saved.stockReservationID).items,
      newToken, generation: actor.stockGeneration, doctrineID: variantID, profileID: actor.profileID, items: variantFit.items };
    for (const key of Object.keys(actor)) if (!(key in saved)) delete actor[key];
    Object.assign(actor, saved, { tacklerRefitIntent: intent });
    const receipts = ledger.deployments.get(Number(actor.corporationID)).receipts?.length;
    api.machines.ensureCorporationStockGenesis(state, T1);
    assert.equal(actor.doctrineID, variantID, "the pilot is finished from the ledger");
    assert.equal(actor.stockReservationID, newToken);
    assert.equal(actor.tacklerRefitIntent, undefined);
    assert.equal(ledger.deployments.getIssue(Number(actor.corporationID), newToken).status, "issued", "not returned as an orphan");
    assert.equal(ledger.deployments.get(Number(actor.corporationID)).receipts?.length, receipts, "no stock moved again");
  });
});

test("an intent saved before its stock moved is dropped at the next boot when the stock is gone; the pilot keeps its fit", { skip }, () => {
  withGroundingOn(() => {
    const fresh = freshWorld();
    const { api, state, ledger } = fresh;
    const { actor, fields, variantFit } = findTackler(state, needsScramOnly);
    const variantID = actor.doctrineID;
    const { stationID, oldFit } = makeExisting(fresh, actor, fields);
    const oldToken = actor.stockReservationID;
    const generation = Number(actor.stockGeneration) + 1;
    const newToken = `${actor.actorID}:${generation}:${variantID}`;
    const profileID = state.actors[actor.actorID].profileID;
    const intent = { revision: 1, id: `tackler-refit:${newToken}`, corporationID: Number(actor.corporationID), stationID,
      shipTypeID: Number(actor.shipTypeID), oldToken, oldItems: oldFit.items, newToken, generation,
      doctrineID: variantID, profileID: fitOf(actor) && actor.profileID, items: variantFit.items };
    // No scram on the shelf: the transaction rolls back whole and the pilot keeps its fit.
    actor.tacklerRefitIntent = JSON.parse(JSON.stringify(intent));
    api.machines.ensureCorporationStockGenesis(state, T1);
    assert.equal(actor.tacklerRefitIntent, undefined);
    assert.equal(actor.stockReservationID, oldToken);
    assert.equal(ledger.deployments.getIssue(Number(actor.corporationID), oldToken).status, "issued");
    assert.equal(ledger.deployments.getIssue(Number(actor.corporationID), newToken), null);
    assert.ok(profileID);
  });
});
