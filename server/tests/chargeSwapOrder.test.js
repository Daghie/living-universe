"use strict";

// Swapping charge types in space: the client orders the two tuple quantity
// changes by time alone, so the removal must be dated before the load.
require("./helpers/isolatedGameStore");

const test = require("node:test");
const assert = require("node:assert/strict");

const DogmaService = require("../src/services/dogma/dogmaService");

function changesFor(previousState, nextState) {
  const changes = [];
  DogmaService.prototype._notifyChargeQuantityTransition.call(
    {
      _notifyModuleAttributeChanges: (_session, sent) => changes.push(...sent),
      _primeChargeTupleForQuantityTransition: () => true,
    },
    { sendNotification() {} },
    140000001, 9000001, 27, previousState, nextState, { when: 1000n },
  );
  // [4] is the change's time, [5] its new quantity.
  return changes.map((change) => [change[4], change[5]]);
}

test("a charge type swap removes the old charge before loading the new one", () => {
  assert.deepEqual(
    changesFor({ typeID: 20306, quantity: 40 }, { typeID: 20307, quantity: 60 }),
    [[999n, 0], [1000n, 60]],
  );
});

test("topping up or emptying keeps the event's own time", () => {
  assert.deepEqual(
    changesFor({ typeID: 20307, quantity: 40 }, { typeID: 20307, quantity: 60 }),
    [[1000n, 60]],
  );
  assert.deepEqual(
    changesFor({ typeID: 20307, quantity: 40 }, { typeID: 0, quantity: 0 }),
    [[1000n, 0]],
  );
});
