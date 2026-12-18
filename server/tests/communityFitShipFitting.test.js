"use strict";

// "Fit ship" from a Community Fittings entry. The client reads the fit from
// GetCommunityFittings, turns its fitData into modulesByFlag / dronesByType /
// cargo, and calls invBroker.FitFitting with the items it found in the hangar
// -- the same call a player's own saved fit makes. This proves a catalog fit
// goes through that real path onto a docked hull.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const repoRoot = path.join(__dirname, "..", "..");
const reference = require("./helpers/referenceData").linkReferenceData();
// Fits are validated against item types; without reference data every one is dropped.
const skip = reference.available ? false : reference.reason;

const gameStore = require(path.join(repoRoot, "server/src/gameStore"));
const fittingStore = require(path.join(repoRoot, "server/src/_secondary/fitting/fittingStore"));
const catalogModule = require(
  path.join(repoRoot, "server/src/_secondary/fitting/communityFits/communityFitCatalog"),
);
const items = require(path.join(repoRoot, "server/src/services/inventory/itemStore"));
const InvBrokerService = require(path.join(repoRoot, "server/src/services/inventory/invBrokerService"));
const skillState = require(path.join(repoRoot, "server/src/services/skills/skillState"));

const FIXTURE = path.join(__dirname, "fixtures/communityFits/fitall-community-fits-fixture.json");
const STATION_ID = 60003760;
const PILOT_ID = 90000611;
const { CARGO_HOLD, DRONE_BAY, HANGAR } = items.ITEM_FLAGS;

test.after(() => {
  catalogModule.setCommunityFitCatalogPathForTests(null);
  fittingStore.resetSavedFittingStoreForTests();
});

test("a Community Fittings fit fits a docked Vexor through invBroker.FitFitting", { skip }, () => {
  catalogModule.setCommunityFitCatalogPathForTests(FIXTURE);
  fittingStore.resetSavedFittingStoreForTests();

  const payload = fittingStore.getCommunityFittingsResponse();
  const entry = payload.entries
    .map(([, keyVal]) => Object.fromEntries(keyVal.args.entries))
    .find((fields) => fields.shipTypeID === 626);
  assert.ok(entry, "the Vexor community fit is listed");
  const fitData = entry.fitData.items.map((tuple) => tuple.items);

  assert.equal(gameStore.write("characters", `/${PILOT_ID}`, {
    characterID: PILOT_ID,
    characterName: "Community fit tester",
    stationID: STATION_ID,
  }).success, true);
  // An "All V" pilot, so the fit is judged on the hull, not on missing skills.
  skillState.ensureCharacterPublishedSkills(PILOT_ID);
  const ship = items.grantItemsToCharacterLocation(PILOT_ID, STATION_ID, HANGAR, [
    { itemType: entry.shipTypeID, quantity: 1, options: { singleton: 1 } },
  ]);
  assert.equal(ship.success, true, JSON.stringify(ship));
  const shipID = ship.data.items[0].itemID;

  // What the client sends: the hangar items of each type the fit needs.
  const itemsByType = {};
  const modulesByFlag = {};
  const dronesByType = {};
  const cargoItemsByType = {};
  for (const [typeID, flagID, quantity] of fitData) {
    const grant = items.grantItemsToCharacterLocation(PILOT_ID, STATION_ID, HANGAR, [
      { itemType: typeID, quantity, options: flagID === DRONE_BAY || flagID === CARGO_HOLD ? {} : { singleton: 0 } },
    ]);
    assert.equal(grant.success, true, `grant ${typeID}: ${JSON.stringify(grant)}`);
    (itemsByType[typeID] ||= []).push(...grant.data.items.map((item) => item.itemID));
    if (flagID === DRONE_BAY) dronesByType[typeID] = (dronesByType[typeID] || 0) + quantity;
    else if (flagID === CARGO_HOLD) cargoItemsByType[typeID] = (cargoItemsByType[typeID] || 0) + quantity;
    else modulesByFlag[flagID] = typeID;
  }

  const session = {
    characterID: PILOT_ID,
    charid: PILOT_ID,
    userid: PILOT_ID,
    stationid: STATION_ID,
    stationID: STATION_ID,
    locationid: STATION_ID,
    shipID,
    shipid: shipID,
    sendNotification() {},
  };
  const broker = new InvBrokerService();
  const refusals = [];
  const validate = broker._validateFittingMove.bind(broker);
  broker._validateFittingMove = (...args) => {
    const verdict = validate(...args);
    if (!verdict || !verdict.success) refusals.push([args[2] && args[2].typeID, verdict && verdict.errorMsg]);
    return verdict;
  };
  const fitResult = broker.Handle_FitFitting(
    [shipID, null, itemsByType, STATION_ID, { modulesByFlag, dronesByType }, cargoItemsByType, true],
    session,
    {},
  );

  const fitted = items.listContainerItems(PILOT_ID, shipID, null)
    .map((item) => [item.typeID, item.flagID, item.singleton ? 1 : item.quantity || item.stacksize || 1]);
  for (const [typeID, flagID] of fitData.filter(([, flag]) => flag !== DRONE_BAY && flag !== CARGO_HOLD)) {
    assert.ok(
      fitted.some(([fittedType, fittedFlag]) => fittedType === typeID && fittedFlag === flagID),
      `type ${typeID} fitted in flag ${flagID}; ship holds ${JSON.stringify(fitted)}; refusals ${JSON.stringify(refusals)}; FitFitting returned ${JSON.stringify(fitResult, (k, v) => typeof v === "bigint" ? String(v) : v)}`,
    );
  }
  for (const [typeID, flagID, quantity] of fitData.filter(([, flag]) => flag === DRONE_BAY)) {
    const inBay = fitted
      .filter(([fittedType, fittedFlag]) => fittedType === typeID && fittedFlag === flagID)
      .reduce((sum, [, , count]) => sum + count, 0);
    assert.equal(inBay, quantity, `drones ${typeID} in bay; ship holds ${JSON.stringify(fitted)}`);
  }
});
