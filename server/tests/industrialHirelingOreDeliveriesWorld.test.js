"use strict";

// A hired crew's ore, end to end through the real item store: granted at the
// hire station into the employer's player corporation's Deliveries hangar, at a
// station where the corp has no office. An employer in an NPC corporation gets
// the ore in their own hangar there instead.
require("./helpers/testEnv")();
const reference = require("./helpers/referenceData");
const linked = reference.linkWorldData();
const skip = linked.available ? false : linked.reason;
const test = require("node:test");
const assert = require("node:assert/strict");

const STATION = 60003760;
// Where the employer lives, so the corporation they found has its HQ office
// there and none at the hire station.
const HQ_STATION = 60008494;
const VELDSPAR = 1230;
const SCORDITE = 1228;
const CORP_MEMBER = 90000101;
const NPC_MEMBER = 90000102;
const HANGAR = 4;
const CORP_DELIVERIES = 62;

function seedCharacter(characterID, name) {
  const characters = require("../src/services/character/characterState");
  const written = characters.writeCharacterRecord(characterID, {
    characterID,
    characterName: name,
    corporationID: 1000044,
    stationID: HQ_STATION,
    homeStationID: HQ_STATION,
    solarSystemID: 30002187,
    balance: 0,
  });
  assert.equal(written && written.success, true, `seed ${name}`);
}

function itemsAt(ownerID, flagID) {
  const items = require("../src/services/inventory/itemStore");
  // Ore only: a new character's hangar also holds the starter ship.
  return items.listContainerItems(ownerID, STATION, flagID)
    .filter((item) => [VELDSPAR, SCORDITE].includes(Number(item.typeID)))
    .reduce((byType, item) => {
      byType[item.typeID] = (byType[item.typeID] || 0) + Number(item.stacksize ?? item.quantity ?? 0);
      return byType;
    }, {});
}

test("a crew's ore lands in the employer's corp Deliveries at a station with no office", { skip }, () => {
  const corporationState = require("../src/services/corporation/corporationState");
  const { createOreHandoverService, STATUS } =
    require("../src/services/industrialHirelings/industrialHirelingOreHandover");

  seedCharacter(CORP_MEMBER, "Ore Handover Employer");
  const founded = corporationState.createCustomCorporation(CORP_MEMBER, "Ore Handover Holdings");
  assert.equal(founded.success, true, founded.errorMsg);
  const corporationID = founded.data.corporationID;
  const runtimeState = require("../src/services/corporation/corporationRuntimeState");
  assert.equal(
    runtimeState.getOfficesAtStation(STATION)
      .filter((office) => Number(office && office.corporationID) === corporationID).length,
    0,
    "the corporation has no office at the hire station",
  );

  const handover = createOreHandoverService({ findSession: () => null });
  const delivery = {
    manifestID: "world-ore-1",
    fleetID: 1,
    lines: [{ typeID: VELDSPAR, units: 400 }, { typeID: SCORDITE, units: 120 }],
    deliveredAtMs: Date.now(),
  };
  const hire = { contractID: "crew-world-1", ownerCharacterID: CORP_MEMBER, homeStationID: STATION, crewName: "Test Crew" };
  const handed = handover.handleDelivery({ hireContract: hire, delivery });
  assert.equal(handed.success, true, handed.errorMsg);
  assert.equal(handed.data.status, STATUS.DELIVERED, handed.data.lastError || "");
  // A repeat of the delivery and a reconcile pass change nothing.
  assert.equal(handover.handleDelivery({ hireContract: hire, delivery }).duplicate, true);
  handover.reconcile();

  assert.deepEqual(itemsAt(corporationID, CORP_DELIVERIES), { [VELDSPAR]: 400, [SCORDITE]: 120 });
  assert.deepEqual(itemsAt(CORP_MEMBER, HANGAR), {}, "nothing in the employer's own hangar");
});

test("an employer in an NPC corporation finds the ore in their own hangar at the hire station", { skip }, () => {
  const { createOreHandoverService, STATUS } =
    require("../src/services/industrialHirelings/industrialHirelingOreHandover");
  seedCharacter(NPC_MEMBER, "Ore Handover Freelancer");
  const handover = createOreHandoverService({ findSession: () => null });
  const handed = handover.handleDelivery({
    hireContract: { contractID: "crew-world-2", ownerCharacterID: NPC_MEMBER, homeStationID: STATION },
    delivery: { manifestID: "world-ore-2", lines: [{ typeID: VELDSPAR, units: 75 }], deliveredAtMs: Date.now() },
  });
  assert.equal(handed.data.status, STATUS.DELIVERED);
  assert.deepEqual(itemsAt(NPC_MEMBER, HANGAR), { [VELDSPAR]: 75 });
});
