"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");

test("expedition admission reuses persisted ore and checks a changed source after a miss", t => {
  let ports;
  t.mock.method(require("../src/space/npc/ambientTraffic/livingLowsecExpeditions"), "createExpeditions", dependencies => {
    ports = dependencies;
    return {};
  });
  t.mock.method(require("../src/_secondary/pirateMining"), "createPirateMining", () => () => {});
  t.mock.method(require("../src/space/npc/ambientTraffic/livingEconomyReprocessing"), "listOreGoods", () => []);
  t.mock.method(require("../src/services/mining/lowsecAnomalyResources"), "list", () => []);
  const { createExpeditionRuntime } = require("../src/space/npc/ambientTraffic/livingLowsecExpeditionRuntime");
  const belt = { itemID: 100001, position: { x: 1, y: 2, z: 3 } };
  const rock = { entityID: 5000000100001, beltID: belt.itemID, yieldTypeID: 1230, remainingQuantity: 100 };
  let saved = [rock], reads = 0, builds = 0;
  const offGrid = { listOffGridMineables(options) {
    reads++;
    if (options.seedBaselines !== false) builds++;
    return saved.filter(row => row.remainingQuantity > 0 && (!options.beltID || options.beltID === row.beltID));
  } };
  createExpeditionRuntime({ world: { getAsteroidBeltsForSystem: () => [belt] },
    offGrid: () => offGrid, runtime: () => ({ scenes: new Map() }) });
  const before = structuredClone(saved);
  for (let dispatch = 0; dispatch < 64; dispatch++) {
    const selected = ports.site(30000140, rock.yieldTypeID);
    assert.equal(selected.dutyAnchorID, belt.itemID);
    assert.deepEqual(selected.position, belt.position);
  }
  assert.equal(builds, 0, "64 supplied admissions must not rebuild an already persisted belt");
  assert.equal(reads, 64, "each admission reads current availability once");
  assert.deepEqual(saved, before, "the source read changes no quantity or custody");

  saved = [];
  assert.equal(ports.site(30000140, rock.yieldTypeID), null);
  assert.equal(builds, 1, "a missing source still attempts ordinary baseline seeding");
  saved = [{ ...rock, entityID: rock.entityID + 1 }];
  assert.equal(ports.site(30000140, rock.yieldTypeID).dutyAnchorID, belt.itemID,
    "a later source is visible immediately; admission retains no miss");
  assert.equal(builds, 1);
});
