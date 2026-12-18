"use strict";

// Loading a fighter squadron into a launch tube (fighterMgr LoadFightersToTube).
//
// The handler used to answer `false` and do nothing, with no log line and no
// notification, for every refusal. The client had already drawn the squadron in
// the tube, so a refusal left it looking stuck until a relog. What has to hold:
//
//   a bay stack smaller than a full squadron loads as a smaller squadron
//   a refusal for a real rule (class slots, live squadron in the tube) logs one
//     line naming the reason and leaves the fighters in the bay
//   a ghost in the tube flag (not a squadron) is cleared and the load goes through
//   after any refusal the client is sent the tube and the bay stack again

require("./helpers/testEnv")();
const reference = require("./helpers/referenceData").linkReferenceData();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const srcRoot = path.join(__dirname, "..", "src", "services");
const needsReference = { skip: reference.available ? false : reference.reason };

const log = require(path.join(__dirname, "..", "src", "utils", "logger"));
const itemStore = require(path.join(srcRoot, "inventory", "itemStore"));
const { resolveItemByTypeID } = require(path.join(srcRoot, "inventory", "itemTypeRegistry"));
const FighterMgrService = require(path.join(srcRoot, "fighter", "fighterMgrService"));

const { ITEM_FLAGS, FIGHTER_TUBE_FLAGS } = itemStore;
const ARCHON = 23757; // 4 tubes, 3 light slots, 2 support slots, no heavy slots
const LIGHT_FIGHTER = 40360; // squadron of 12
const TRITANIUM = 34;
const OWNER_ID = 140000777;
let nextShipID = 990000100;

function fixture() {
  const shipID = nextShipID += 1;
  const host = {
    itemID: shipID,
    typeID: ARCHON,
    ownerID: OWNER_ID,
    locationID: 60003760,
    flagID: ITEM_FLAGS.ACTIVE_SHIP || 0,
  };
  const service = new FighterMgrService();
  service._getFighterControllerHost = () => host;
  const notifications = [];
  const session = {
    characterID: OWNER_ID,
    sendNotification(name, idType, payload) {
      notifications.push({ name, payload });
    },
  };
  const grant = (flagID, typeID, quantity) => {
    const result = itemStore.grantItemToOwnerLocation(
      OWNER_ID,
      shipID,
      flagID,
      resolveItemByTypeID(typeID),
      quantity,
    );
    assert.equal(result.success, true, JSON.stringify(result));
    return result.data.items[0];
  };
  const inFlag = (flagID) =>
    itemStore.listContainerItems(OWNER_ID, shipID, flagID);
  const warnings = [];
  const realWarn = log.warn;
  log.warn = (line) => { warnings.push(String(line)); };
  const restore = () => { log.warn = realWarn; };
  return { host, service, session, notifications, grant, inFlag, warnings, restore };
}

const TUBE_0 = FIGHTER_TUBE_FLAGS[0];
const TUBE_3 = FIGHTER_TUBE_FLAGS[3];

test("a bay stack smaller than a squadron loads as a smaller squadron", needsReference, () => {
  const f = fixture();
  try {
    const stack = f.grant(ITEM_FLAGS.FIGHTER_BAY, LIGHT_FIGHTER, 5);
    assert.equal(f.service.Handle_LoadFightersToTube([stack.itemID, TUBE_0], f.session), true);
    const tube = f.inFlag(TUBE_0);
    assert.equal(tube.length, 1);
    assert.equal(tube[0].stacksize, 5);
    assert.equal(f.inFlag(ITEM_FLAGS.FIGHTER_BAY).length, 0);
    const update = f.notifications.find((n) => n.name === "OnFighterTubeContentUpdate");
    assert.ok(update, "client is told what is in the tube");
    assert.equal(update.payload[3], 5);
  } finally { f.restore(); }
});

test("a stack larger than a squadron still loads exactly one squadron", needsReference, () => {
  const f = fixture();
  try {
    const stack = f.grant(ITEM_FLAGS.FIGHTER_BAY, LIGHT_FIGHTER, 20);
    assert.equal(f.service.Handle_LoadFightersToTube([stack.itemID, TUBE_0], f.session), true);
    assert.equal(f.inFlag(TUBE_0)[0].stacksize, 12);
    assert.equal(f.inFlag(ITEM_FLAGS.FIGHTER_BAY)[0].stacksize, 8);
  } finally { f.restore(); }
});

test("class slot limit: one logged reason, fighters stay in the bay, client resynced", needsReference, () => {
  const f = fixture();
  try {
    for (const tubeFlag of FIGHTER_TUBE_FLAGS.slice(0, 3)) {
      const loaded = f.grant(ITEM_FLAGS.FIGHTER_BAY, LIGHT_FIGHTER, 12);
      assert.equal(f.service.Handle_LoadFightersToTube([loaded.itemID, tubeFlag], f.session), true);
    }
    const fourth = f.grant(ITEM_FLAGS.FIGHTER_BAY, LIGHT_FIGHTER, 12);
    f.notifications.length = 0;
    f.warnings.length = 0;

    assert.equal(f.service.Handle_LoadFightersToTube([fourth.itemID, TUBE_3], f.session), false);

    assert.equal(f.inFlag(TUBE_3).length, 0);
    assert.equal(f.inFlag(ITEM_FLAGS.FIGHTER_BAY)[0].stacksize, 12);
    assert.equal(f.warnings.length, 1, f.warnings.join("\n"));
    assert.match(f.warnings[0], /LoadFightersToTube/);
    assert.match(f.warnings[0], /class|slot/i);
    assert.ok(
      f.notifications.some((n) => n.name === "OnFighterTubeContentEmpty" && n.payload[0] === TUBE_3),
      "tube is shown empty again",
    );
    assert.ok(
      f.notifications.some((n) => n.name === "OnFighterTubeTaskStatus" && n.payload[0] === TUBE_3 && n.payload[1] === "EMPTY"),
    );
    assert.ok(
      f.notifications.some((n) => n.name === "OnItemChange"),
      "the bay stack is sent again",
    );
  } finally { f.restore(); }
});

test("a live squadron in the tube: refused, logged, tube shown as loaded", needsReference, () => {
  const f = fixture();
  try {
    const first = f.grant(ITEM_FLAGS.FIGHTER_BAY, LIGHT_FIGHTER, 12);
    assert.equal(f.service.Handle_LoadFightersToTube([first.itemID, TUBE_0], f.session), true);
    const second = f.grant(ITEM_FLAGS.FIGHTER_BAY, LIGHT_FIGHTER, 12);
    f.notifications.length = 0;
    f.warnings.length = 0;

    assert.equal(f.service.Handle_LoadFightersToTube([second.itemID, TUBE_0], f.session), false);

    assert.equal(f.inFlag(TUBE_0).length, 1);
    assert.equal(f.inFlag(TUBE_0)[0].itemID, first.itemID);
    assert.equal(f.inFlag(ITEM_FLAGS.FIGHTER_BAY)[0].stacksize, 12);
    assert.equal(f.warnings.length, 1, f.warnings.join("\n"));
    assert.match(f.warnings[0], /occupied|already/i);
    const update = f.notifications.find((n) => n.name === "OnFighterTubeContentUpdate");
    assert.ok(update, "the tube is reported with the squadron it really holds");
    assert.equal(update.payload[1], first.itemID);
  } finally { f.restore(); }
});

test("a ghost item in the tube flag is cleared and the load goes through", needsReference, () => {
  const f = fixture();
  try {
    const ghost = f.grant(TUBE_0, TRITANIUM, 50);
    const stack = f.grant(ITEM_FLAGS.FIGHTER_BAY, LIGHT_FIGHTER, 12);

    assert.equal(f.service.Handle_LoadFightersToTube([stack.itemID, TUBE_0], f.session), true);

    const tube = f.inFlag(TUBE_0);
    assert.equal(tube.length, 1);
    assert.equal(tube[0].typeID, LIGHT_FIGHTER);
    const ghostNow = itemStore.findItemById(ghost.itemID);
    assert.ok(ghostNow, "the ghost is returned, not destroyed");
    assert.notEqual(ghostNow.flagID, TUBE_0);
    assert.equal(f.warnings.length, 1, f.warnings.join("\n"));
    assert.match(f.warnings[0], /stale|ghost/i);
  } finally { f.restore(); }
});
