"use strict";

// Followup1 r2 (F3; R39 1 Dec 18:18 STRICT FAIL, timing only): the game-thread
// fences >= 1 s the rehearsal measured were the player-corp industry item
// syncs and the off-grid conflict checkpoint. The run telemetry named the
// callers (runtimeTick.outsideTick.syncCallers "via"):
//   items 1,270 ms  industryRuntimeState.js:5620 output grant, via industryWorker
//   items 1,987 ms  itemCustody.js:1706 material commit, via industryInstallItemCustody
//   items 2,740 ms  itemCustody.js:1971 blueprint install, via industryInstallItemCustody
//   npcRuntimeState 2,649 ms  prepareConflictResolution -> lu.checkpoint:conflict
// Each caller now opts into the existing shared #430 bounded wait (the X1 fence
// options and the bounded retirement checkpoint): a held worker answers pending
// within one budget, the caller keeps its intent and retries its idempotent
// step, so nothing moves twice and nothing is lost.
// RED on c75d75a37: every one of these fences is the full 5 s one.

require("./helpers/testEnv")({ persistenceDirect: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const { setTimeout: delay } = require("node:timers/promises");
const store = require("../src/gameStore");
const worker = require("../src/gameStore/persistenceWorker");
const itemStore = require("../src/services/inventory/itemStore");
const industryCustody = require("../src/services/inventory/industryInstallItemCustody");
const { getSyncWaitMs } = require("../src/_secondary/persistenceSyncBudget");
const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
const world = require("./helpers/livingWorld");

// A held persistence worker: every direct wait runs out immediately instead of
// sleeping the 5 s fence in a test, and the granted wait is recorded. The
// shared budget clocks what production would have granted (persistenceSyncBudget
// reads performance.now through the real store).
function holdWorker(t) {
  const waits = [];
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  const mock = t.mock.method(worker, "waitDirect", (seq, timeoutMs, caller) => {
    Atomics.wait(sleeper, 0, 0, 2);
    waits.push({ timeoutMs, caller });
    return { durable: false, timedOut: true, error: "held worker" };
  });
  return { waits, release: () => mock.mock.restore() };
}

const OWNER = 90000999, OFFICE = 777, FLAG = 4, ESCROW = 788, DESTINATION = 789, TRITANIUM = 34;

function stackAt(ownerID, locationID, flagID, typeID) {
  return itemStore.listContainerItems(ownerID, locationID, flagID || null)
    .find(item => Number(item.typeID) === typeID) || null;
}

test("F3-1 an industry install material commit waits the shared budget under a held worker and commits once", async t => {
  store.ensureTable("items");
  assert.equal(itemStore.grantItemsToOwnerLocation(OWNER, OFFICE, FLAG,
    [{ itemType: TRITANIUM, quantity: 10 }]).success, true);
  const stack = stackAt(OWNER, OFFICE, FLAG, TRITANIUM);
  assert.ok(stack, "the office stack exists");
  assert.equal(store.flushTableSync("items").success, true, "warm clean items table");
  const staged = industryCustody.stageMaterial({ actorID: 1, ownerID: OWNER, itemID: stack.itemID,
    quantity: 10, sourceLocationID: OFFICE, sourceFlagID: FLAG, escrowLocationID: ESCROW,
    boundedFence: true, idempotencyKey: "fu1-r2:stage:1" });
  assert.equal(staged.success, true, JSON.stringify(staged).slice(0, 300));
  assert.equal(itemStore.findItemById(stack.itemID).locationID, ESCROW, "staged into escrow");
  const command = { actorID: 1, ownerID: OWNER, itemID: stack.itemID, quantity: 10,
    escrowLocationID: ESCROW, boundedFence: true, idempotencyKey: "fu1-r2:commit:1" };

  await delay(1100); // refill the process-wide shared #430 budget
  const held = holdWorker(t);
  const budget = getSyncWaitMs();
  const first = industryCustody.commitMaterial(command);
  assert.equal(first.success, false);
  assert.equal(first.ambiguous, true, "a pending fence is never a success");
  assert.equal(first.errorMsg, "FLUSH_PENDING");
  assert.ok(held.waits.length >= 1, JSON.stringify(held.waits));
  assert.ok(held.waits.every(row => Number.isFinite(row.timeoutMs) && row.timeoutMs <= budget),
    `every wait comes from the shared budget: ${JSON.stringify(held.waits)}`);
  assert.ok(held.waits.some(row => row.caller === "industry.install.material.commit"),
    `the caller names itself: ${JSON.stringify(held.waits)}`);
  assert.equal(itemStore.findItemById(stack.itemID), null, "the consume is in the cache once");

  held.release();
  await delay(1100); // the queued batch commits; the budget refills
  const retried = industryCustody.commitMaterial(command);
  assert.equal(retried.success, true, JSON.stringify(retried).slice(0, 300));
  assert.equal(itemStore.findItemById(stack.itemID), null, "the retry consumes nothing more");
  const replay = industryCustody.commitMaterial(command);
  assert.equal(replay.success, true, "a replay answers from the receipt");
  assert.equal(itemStore.findItemById(stack.itemID), null, "and still consumes nothing more");
});

test("F3-2 an industry install blueprint move waits the shared budget under a held worker and lands once", async t => {
  store.ensureTable("items");
  assert.equal(itemStore.grantItemsToOwnerLocation(OWNER, OFFICE, FLAG,
    [{ itemType: 691, quantity: 1, options: { singleton: 1 } }]).success, true);
  const blueprint = stackAt(OWNER, OFFICE, FLAG, 691);
  assert.ok(blueprint, "the office blueprint exists");
  assert.equal(store.flushTableSync("items").success, true, "warm clean items table");
  const staged = industryCustody.stageBlueprint({ actorID: 1, ownerID: OWNER, itemID: blueprint.itemID,
    quantity: 1, sourceLocationID: OFFICE, sourceFlagID: FLAG, escrowLocationID: ESCROW,
    boundedFence: true, idempotencyKey: "fu1-r2:stage-blueprint:1" });
  assert.equal(staged.success, true, JSON.stringify(staged).slice(0, 300));
  const command = { actorID: 1, ownerID: OWNER, itemID: blueprint.itemID, quantity: 1,
    escrowLocationID: ESCROW, destinationLocationID: DESTINATION, destinationFlagID: FLAG,
    boundedFence: true, idempotencyKey: "fu1-r2:install-blueprint:1" };

  await delay(1100); // refill the process-wide shared #430 budget
  const held = holdWorker(t);
  const budget = getSyncWaitMs();
  const first = industryCustody.installBlueprint(command);
  assert.equal(first.success, false);
  assert.equal(first.ambiguous, true, "a pending fence is never a success");
  assert.equal(first.errorMsg, "FLUSH_PENDING");
  assert.ok(held.waits.length >= 1, JSON.stringify(held.waits));
  assert.ok(held.waits.every(row => Number.isFinite(row.timeoutMs) && row.timeoutMs <= budget),
    `every wait comes from the shared budget: ${JSON.stringify(held.waits)}`);
  assert.ok(held.waits.some(row => row.caller === "industry.install.blueprint.install"),
    `the caller names itself: ${JSON.stringify(held.waits)}`);
  assert.equal(Number(itemStore.findItemById(blueprint.itemID).locationID), DESTINATION,
    "the move is in the cache once");

  held.release();
  await delay(1100); // the queued batch commits; the budget refills
  const retried = industryCustody.installBlueprint(command);
  assert.equal(retried.success, true, JSON.stringify(retried).slice(0, 300));
  assert.equal(Number(itemStore.findItemById(blueprint.itemID).locationID), DESTINATION,
    "the retry does not move it again");
  const replay = industryCustody.installBlueprint(command);
  assert.equal(replay.success, true, "a replay answers from the receipt");
  assert.equal(Number(itemStore.findItemById(blueprint.itemID).locationID), DESTINATION,
    "and still does not move it again");
});

// The conflict fixture of livingCapsuleerConflict.test.js: the production
// runtime with a recording state store, so prepareResolution's fence options
// are observable and a held worker (a pending answer) defers the encounter.
function conflictFixture() {
  const rows = {}, receipts = new Map();
  let flushResult = { success: true }, adapters;
  const options = [];
  const config = { ...require("../src/config"), livingUniverseCorporationStockEnabled: true };
  const api = createLivingUniverseRuntime({
    config,
    spaceRuntime: { scenes: new Map() },
    npcData: { getNpcProfile: () => ({ profileID: "fixture", shipTypeID: 50, combatStrength: 1 }),
      getNpcLoadout: () => ({ modules: [], cargo: [] }) },
    deploymentSupply: { resolveFit: () => ({ items: [{ typeID: 50, quantity: 1 }] }),
      canDepart: actors => actors.every(actor => actor.stockDrawn === true) },
    livingStateStore: {
      writeState: () => ({ success: true }),
      flushDurably(value) { options.push(value); return flushResult; },
    },
    worldData: { ...require("../src/space/worldData"),
      getStationByID: id => id === 100 ? { stationID: 100, solarSystemID: 1 } : null,
      getSolarSystemByID: () => ({ security: 0.8 }), getStaticSceneForSystem: () => [],
      getStargatesForSystem: () => [] },
    capsuleerStorage: { list: c => structuredClone(rows[c] || {}), put(c, id, row) {
      (rows[c] ||= {})[id] = structuredClone(row); return structuredClone(row); } },
    corporationStockLedger: { deployments: { lose(details) {
      receipts.set(details.operationID, structuredClone(details)); return { success: true }; },
      getIssue: (_corp, token) => ({ status: "lost", token, actorID: "a", stationID: 100,
        shipTypeID: 50, items: [{ typeID: 50, quantity: 1 }],
        lossSettlement: { receiptID: token } }) } },
    livingEconomyRuntime: { registerReplacementLoss: () => [], notifyCapsuleerCargoLoss: () => true,
      registerSalvageOpportunity() {}, getFlightCargo: () => [] },
    livingConflictRuntime: { tick(_state, _now, ports) { adapters = ports; return { changed: false }; } },
  });
  const dead = world.actor("a", { role: "police", flightID: "f", corporationID: 999,
    pilot: { characterID: 42 }, homeStationID: 100, homeSystemID: 1, currentSystemID: 3,
    shipTypeID: 50, stockDrawn: true, stockReservationID: "original", stockGeneration: 0 });
  const survivor = world.actor("b", { ...dead, actorID: "b", pilot: { characterID: 43 },
    stockReservationID: "survivor" });
  const flight = world.flight("f", [dead, survivor], { family: "police", routeID: "r",
    homeStationID: 100, homeSystemID: 1, currentSystemID: 3, encounterID: "battle",
    phase: "virtual_transit", entityIDs: [] });
  const encounter = { encounterID: "battle", kind: "patrol", targetSystemID: 3,
    attackerFlightID: "f", victimActorIDs: ["a"], participantSnapshots: {},
    targetPosition: { x: 0, y: 0, z: 0 } };
  world.installUniverse({ runtime: api,
    actors: [dead, survivor], flights: [flight], encounters: { battle: encounter } });
  api.pass.dispatchConflict({ scenes: new Map() }, 1000);
  return { adapters, options, encounter, receipts,
    holdPending() { flushResult = { success: false, pending: true, errorMsg: "FLUSH_PENDING" }; },
    healthy() { flushResult = { success: true }; } };
}

test("F3-3 the conflict checkpoint asks for the bounded budget, defers on pending, and resumes the same intents", () => {
  const f = conflictFixture();
  const budget = getSyncWaitMs();
  f.holdPending();
  assert.equal(f.adapters.prepareResolution(f.encounter, ["a"], 1000), false,
    "a pending checkpoint must defer the encounter, not resolve it");
  const used = f.options.at(-1);
  assert.equal(used.caller, "lu.checkpoint-bounded:conflict",
    `the conflict checkpoint names its bounded caller: ${JSON.stringify(used)}`);
  assert.ok(Number.isFinite(used.syncWaitMs) && used.syncWaitMs <= budget,
    `the wait comes from the shared budget: ${JSON.stringify(used)}`);
  const intent = f.encounter.capsuleerLossIntents.a;
  assert.ok(intent && intent.lossID, "the loss intent is kept while pending");
  f.healthy();
  assert.equal(f.adapters.prepareResolution(f.encounter, ["a"], 2000), true,
    "the retry fences the kept intent");
  assert.equal(f.encounter.capsuleerLossIntents.a.lossID, intent.lossID,
    "the retry re-fences the same intent, it never duplicates it");
  assert.equal(f.receipts.size, 0, "preparing a resolution touches no stock yet");
});

// (F3-4, the retirement-runtime mechanism row, was dropped at RV12: its bounded
// branch already ships in c75d75a37:livingRetirementRuntime.js, so it could not
// be RED on the base. F3-3 is the RED row for the checkpoint change.)
