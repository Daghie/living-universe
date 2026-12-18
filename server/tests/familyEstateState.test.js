"use strict";

// This must be the first require in the file. All three modules under test do
//
//   const database = require(path.join(__dirname, "../../gameStore"));
//
// at module scope -- familyEstatePrologueState.js:5, familyEstateClaimState.js:5
// and familyEstateProjectState.js:5 -- and gameStore/index.js refuses to load
// inside a node:test process without the isolation attestation this helper
// writes. So the preamble is not a convenience here, it is the difference
// between the file loading and the file throwing at require time.
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const prologueState = require(
  path.join(__dirname, "../src/services/estate/familyEstatePrologueState"),
);
const claimState = require(
  path.join(__dirname, "../src/services/estate/familyEstateClaimState"),
);
const projectState = require(
  path.join(__dirname, "../src/services/estate/familyEstateProjectState"),
);

// Why only these functions, and why they are still worth covering.
//
// The three family-estate state modules bind the real game store singleton at
// module scope. There is no injection point: no factory, no setStore, nothing
// like the injectable store `livingCorporationStock.js` uses. So every function
// that reads or writes -- readState, writeState, updateState, ensureState,
// readFamilyEstateClaimState, readPrologueRecord and their siblings -- is
// unreachable from a unit test without standing up a store, and none of them
// appear below.
//
// What is reachable is the layer underneath: the exported normalizers. Those are
// pure functions of (persisted blob) -> (valid in-memory shape), and they are
// where the real risk lives, because they are what every persisted record from
// every earlier schema version has to survive. That is the whole of the estate
// group's persistence contract and it had no coverage at all.

const {
  appendHistory: appendPrologueHistory,
  cloneValue,
  normalizePrologueRecord,
} = prologueState;

const {
  ESTATE_CAPABILITIES,
  FAMILY_ESTATE_CLAIM_VERSION,
  appendHistory: appendClaimHistory,
  normalizeFamilyEstateClaimState,
} = claimState;

const {
  LEDGER_LIMIT,
  PROCUREMENT_RESERVATION_LIMIT,
  PROJECT_DEFINITIONS,
  SCHEMA_VERSION,
  appendLedger,
  normalizeState,
} = projectState;

// -- familyEstatePrologueState -----------------------------------------------

test("an empty prologue record normalizes to a not-started record with every field present", () => {
  const record = normalizePrologueRecord();
  assert.equal(record.version, 1);
  assert.equal(record.characterID, null);
  assert.equal(record.status, "not_started");
  assert.equal(record.currentMission, 0);
  assert.equal(record.startedAtMs, null);
  assert.equal(record.completedAtMs, null);
  assert.equal(record.skillFloorApplied, false);
  assert.equal(record.sunesisShipID, null);
  assert.equal(record.gnosisShipID, null);
  assert.deepEqual(record.encounterEntityIDs, []);
  assert.deepEqual(record.destroyedEncounterEntityIDs, []);
  assert.deepEqual(record.history, []);
  assert.equal(typeof record.updatedAtMs, "number");
  assert.ok(record.updatedAtMs > 0);
});

test("encounter entity ids are deduplicated and reduced to positive integers", () => {
  const record = normalizePrologueRecord({
    encounterEntityIDs: [5, 5, "7", 0, -3, null, undefined, "abc", 2.9, 7, false, {}],
  });
  assert.deepEqual(record.encounterEntityIDs, [5, 7, 2]);
});

test("a destroyed entity that was never part of the encounter is dropped", () => {
  const record = normalizePrologueRecord({
    encounterEntityIDs: [11, 12],
    destroyedEncounterEntityIDs: [12, 12, 99, 0, "13"],
  });
  assert.deepEqual(record.encounterEntityIDs, [11, 12]);
  assert.deepEqual(record.destroyedEncounterEntityIDs, [12]);
});

test("prologue timestamps reject junk, truncate fractions and floor at one millisecond", () => {
  const record = normalizePrologueRecord({
    startedAtMs: "not a time",
    enteredEstateAtMs: 0,
    encounterSpawnedAtMs: -1,
    estateGridClearedAtMs: 1_700_000_000_123.9,
    estateDockedAtMs: "1700000000456",
    estateClaimedAtMs: Number.NaN,
  });
  assert.equal(record.startedAtMs, null);
  assert.equal(record.enteredEstateAtMs, null);
  assert.equal(record.encounterSpawnedAtMs, null);
  assert.equal(record.estateGridClearedAtMs, 1_700_000_000_123);
  assert.equal(record.estateDockedAtMs, 1_700_000_000_456);
  assert.equal(record.estateClaimedAtMs, null);
});

// Current behaviour, asserted rather than endorsed: the normalizer's positive-int
// guard is `Math.trunc(Number(value) || 0) > 0`, and Infinity passes it. Every
// other non-finite value (NaN, a non-numeric string, null) becomes 0 and falls
// through to the fallback, so Infinity is the single hole.
test("an infinite prologue timestamp is stored as infinity rather than rejected", () => {
  const record = normalizePrologueRecord({ startedAtMs: Number.POSITIVE_INFINITY });
  assert.equal(record.startedAtMs, Number.POSITIVE_INFINITY);
  // ...and it does not survive a persistence round trip: JSON turns it into null.
  assert.equal(JSON.parse(JSON.stringify(record)).startedAtMs, null);
  // A negative infinity is refused, because the guard is a `> 0` test.
  assert.equal(
    normalizePrologueRecord({ startedAtMs: Number.NEGATIVE_INFINITY }).startedAtMs,
    null,
  );
});

test("the characterID argument overrides a conflicting characterID in the record", () => {
  assert.equal(normalizePrologueRecord({ characterID: 99 }, 42).characterID, 42);
  // Only nullish defers to the record, so an explicit 0 wins and then fails the
  // positive-integer guard -- it does not fall back to the record's 99.
  assert.equal(normalizePrologueRecord({ characterID: 99 }, 0).characterID, null);
  assert.equal(normalizePrologueRecord({ characterID: 99 }, null).characterID, 99);
  assert.equal(normalizePrologueRecord({ characterID: 99 }).characterID, 99);
  assert.equal(normalizePrologueRecord({ characterID: "77" }).characterID, 77);
  assert.equal(normalizePrologueRecord({ characterID: -5 }).characterID, null);
});

test("an unrecognized prologue status falls back to not started", () => {
  assert.equal(normalizePrologueRecord({ status: "  ACTIVE " }).status, "active");
  assert.equal(normalizePrologueRecord({ status: "halfway" }).status, "not_started");
  assert.equal(normalizePrologueRecord({ status: 7 }).status, "not_started");
});

test("a complete prologue is pinned to the last mission and always carries a completion time", () => {
  const record = normalizePrologueRecord({ status: "complete", currentMission: 1 });
  assert.equal(record.currentMission, 3);
  assert.ok(record.completedAtMs > 0);
  // An incomplete record is clamped into the mission range instead.
  assert.equal(normalizePrologueRecord({ currentMission: 9 }).currentMission, 3);
  assert.equal(normalizePrologueRecord({ currentMission: -4 }).currentMission, 0);
  assert.equal(normalizePrologueRecord({ currentMission: 2.7 }).currentMission, 2);
  // ...and an incomplete record never claims a completion time, even if the blob does.
  assert.equal(normalizePrologueRecord({ completedAtMs: 1_700_000_000_000 }).completedAtMs, null);
});

test("appending prologue history normalizes the entry and keeps the newest hundred", () => {
  const record = normalizePrologueRecord();
  appendPrologueHistory(record, "  started  ", "", 1_700_000_000_000);
  assert.deepEqual(record.history, [
    { atMs: 1_700_000_000_000, action: "started", detail: null },
  ]);

  appendPrologueHistory(record, "x".repeat(200), "y".repeat(400), 1_700_000_000_001);
  assert.equal(record.history[1].action.length, 80);
  assert.equal(record.history[1].detail.length, 240);

  // FAMILY_ESTATE_PROLOGUE_HISTORY_LIMIT is 100 and is not exported.
  for (let index = 0; index < 150; index += 1) {
    appendPrologueHistory(record, `step-${index}`, null, 1_700_000_001_000 + index);
  }
  assert.equal(record.history.length, 100);
  assert.equal(record.history[0].action, "step-50");
  assert.equal(record.history[99].action, "step-149");
});

test("cloneValue produces an independent deep copy through json", () => {
  const original = { nested: { list: [1, 2, 3] } };
  const copy = cloneValue(original);
  assert.deepEqual(copy, original);
  copy.nested.list.push(4);
  assert.deepEqual(original.nested.list, [1, 2, 3]);
  // Being a JSON round trip, it drops what JSON drops.
  assert.deepEqual(cloneValue({ keep: 1, gone: undefined, alsoGone() {} }), { keep: 1 });
});

// -- familyEstateClaimState ---------------------------------------------------

test("an empty claim state normalizes to unclaimed with every capability present as a boolean", () => {
  const state = normalizeFamilyEstateClaimState();
  assert.equal(state.version, FAMILY_ESTATE_CLAIM_VERSION);
  assert.equal(state.status, "unclaimed");
  assert.equal(state.ownerCorporationID, null);
  assert.equal(state.claimantCharacterID, null);
  assert.equal(state.claimedAtMs, null);
  assert.equal(state.progressStage, "damaged");
  assert.deepEqual(state.explicitRolesByCharacterID, {});
  assert.deepEqual(state.history, []);

  assert.deepEqual(
    Object.keys(state.capabilities).sort(),
    Object.keys(ESTATE_CAPABILITIES).sort(),
  );
  for (const [key, value] of Object.entries(state.capabilities)) {
    assert.equal(typeof value, "boolean", `${key} must be a boolean`);
  }
  // Shelter is the only capability that is on unless it is explicitly switched off.
  assert.equal(state.capabilities.shelter, true);
  for (const key of Object.keys(ESTATE_CAPABILITIES)) {
    if (key === "shelter") continue;
    assert.equal(state.capabilities[key], false, key);
  }
});

test("only an explicit false switches shelter off, and only an explicit true switches anything else on", () => {
  assert.equal(
    normalizeFamilyEstateClaimState({ capabilities: { shelter: false } }).capabilities.shelter,
    false,
  );
  assert.equal(
    normalizeFamilyEstateClaimState({ capabilities: { shelter: 0 } }).capabilities.shelter,
    true,
  );
  const truthy = normalizeFamilyEstateClaimState({
    capabilities: { market: 1, industry: "true", reactions: true, notACapability: true },
  });
  assert.equal(truthy.capabilities.market, false);
  assert.equal(truthy.capabilities.industry, false);
  assert.equal(truthy.capabilities.reactions, true);
  assert.equal(
    Object.prototype.hasOwnProperty.call(truthy.capabilities, "notACapability"),
    false,
  );
});

test("junk role entries are dropped and only founder and steward survive", () => {
  const state = normalizeFamilyEstateClaimState({
    explicitRolesByCharacterID: {
      0: "founder",
      "-9": "steward",
      notANumber: "founder",
      12: "pirate",
      34: "  STEWARD  ",
      56: "founder",
      78: null,
      90: 5,
    },
  });
  assert.deepEqual(state.explicitRolesByCharacterID, { 34: "steward", 56: "founder" });
});

test("the claimant is always recorded as founder, overriding whatever role the blob gave them", () => {
  const state = normalizeFamilyEstateClaimState({
    ownerCorporationID: 98_000_001,
    claimantCharacterID: 90_000_001,
    explicitRolesByCharacterID: { 90_000_001: "steward" },
  });
  assert.equal(state.status, "claimed");
  assert.equal(state.progressStage, "claimed");
  assert.ok(state.claimedAtMs > 0);
  assert.equal(state.explicitRolesByCharacterID["90000001"], "founder");
});

test("a claim needs both an owner corporation and a claimant to count as claimed", () => {
  assert.equal(
    normalizeFamilyEstateClaimState({ ownerCorporationID: 98_000_001 }).status,
    "unclaimed",
  );
  assert.equal(
    normalizeFamilyEstateClaimState({ claimantCharacterID: 90_000_001 }).status,
    "unclaimed",
  );
  // An unclaimed state never carries a claim timestamp, even if the blob does.
  assert.equal(
    normalizeFamilyEstateClaimState({ claimedAtMs: 1_700_000_000_000 }).claimedAtMs,
    null,
  );
});

test("the context supplies the structure and holding corporation only when the blob does not", () => {
  const fromContext = normalizeFamilyEstateClaimState({}, {
    structureID: 1_040_000_000_001,
    holdingCorporationID: 98_000_002,
  });
  assert.equal(fromContext.structureID, 1_040_000_000_001);
  assert.equal(fromContext.holdingCorporationID, 98_000_002);

  const fromBlob = normalizeFamilyEstateClaimState(
    { structureID: 1_040_000_000_009, holdingCorporationID: 98_000_009 },
    { structureID: 1_040_000_000_001, holdingCorporationID: 98_000_002 },
  );
  assert.equal(fromBlob.structureID, 1_040_000_000_009);
  assert.equal(fromBlob.holdingCorporationID, 98_000_009);

  // A junk blob value falls through to the context rather than sticking.
  const junk = normalizeFamilyEstateClaimState(
    { structureID: -1 },
    { structureID: 1_040_000_000_001 },
  );
  assert.equal(junk.structureID, 1_040_000_000_001);
});

test("claim history is bounded at two hundred and fifty entries keeping the newest", () => {
  // FAMILY_ESTATE_HISTORY_LIMIT is 250 and is not exported.
  const entries = Array.from({ length: 400 }, (_unused, index) => ({
    atMs: 1_700_000_000_000 + index,
    action: `event-${index}`,
  }));
  const state = normalizeFamilyEstateClaimState({ history: entries });
  assert.equal(state.history.length, 250);
  assert.equal(state.history[0].action, "event-150");
  assert.equal(state.history[249].action, "event-399");

  // A non-array history is not an error, it is an empty history.
  assert.deepEqual(normalizeFamilyEstateClaimState({ history: "corrupt" }).history, []);
});

test("appending claim history normalizes the entry and keeps the boundary", () => {
  const state = normalizeFamilyEstateClaimState();
  appendClaimHistory(state, {
    atMs: 1_700_000_000_000,
    action: "  capability_unlocked  ",
    actorCharacterID: "90000001",
    corporationID: 0,
    targetCharacterID: -1,
    capability: "  REPROCESSING ",
    reason: "z".repeat(500),
  });
  assert.deepEqual(state.history, [{
    atMs: 1_700_000_000_000,
    action: "capability_unlocked",
    actorCharacterID: 90_000_001,
    corporationID: null,
    targetCharacterID: null,
    capability: "reprocessing",
    reason: "z".repeat(240),
  }]);

  // An entirely empty entry is still recorded, with a synthesized action and time.
  appendClaimHistory(state, {});
  assert.equal(state.history.length, 2);
  assert.equal(state.history[1].action, "unknown");
  assert.ok(state.history[1].atMs > 0);
  assert.equal(state.history[1].capability, null);

  for (let index = 0; index < 300; index += 1) {
    appendClaimHistory(state, { atMs: 1_700_000_001_000 + index, action: `bulk-${index}` });
  }
  assert.equal(state.history.length, 250);
  assert.equal(state.history[249].action, "bulk-299");
});

// -- familyEstateProjectState -------------------------------------------------

test("an empty project state normalizes to the full default shape with every project present", () => {
  const state = normalizeState({}, 1_700_000_000_000);
  assert.equal(state.version, SCHEMA_VERSION);
  assert.deepEqual(
    Object.keys(state.projects).sort(),
    Object.keys(PROJECT_DEFINITIONS).sort(),
  );
  assert.deepEqual(state.ledger, []);
  assert.deepEqual(state.commercial, {
    lastSettledAtMs: 1_700_000_000_000,
    totalGrossISK: 0,
    totalExpenseISK: 0,
    totalNetISK: 0,
    settlements: 0,
  });
  assert.equal(state.updatedAtMs, 1_700_000_000_000);

  for (const [key, definition] of Object.entries(PROJECT_DEFINITIONS)) {
    const project = state.projects[key];
    assert.equal(project.key, key);
    assert.equal(project.status, "available");
    assert.equal(project.iskCommitted, 0);
    assert.equal(project.startedAtMs, null);
    assert.equal(project.completedAtMs, null);
    assert.equal(project.funding.status, "none");
    assert.equal(project.procurement.status, "inactive");
    assert.equal(project.procurement.autoStart, true);
    assert.deepEqual(project.procurement.reservations, {});
    // One contribution counter per declared material, and nothing else.
    assert.deepEqual(
      Object.keys(project.contributed).sort(),
      definition.materials.map((material) => String(material.typeID)).sort(),
    );
    for (const count of Object.values(project.contributed)) {
      assert.equal(count, 0);
    }
  }
});

test("a malformed persisted blob round-trips into a valid project state", () => {
  const state = normalizeState({
    version: "banana",
    projects: {
      stabilization: {
        status: "halfway",
        contributed: { 34: 9_999_999_999, 9999: 5, notANumber: 3 },
        iskCommitted: 1e12,
        startedAtMs: -1,
        completedBy: "n".repeat(300),
        funding: "corrupt",
        procurement: 7,
      },
    },
    commercial: "corrupt",
    ledger: { not: "an array" },
    updatedAtMs: "later",
  }, 1_700_000_000_000);

  assert.equal(state.version, SCHEMA_VERSION);
  assert.equal(state.updatedAtMs, 1_700_000_000_000);
  assert.equal(state.commercial.lastSettledAtMs, 1_700_000_000_000);
  assert.deepEqual(state.ledger, []);
  // The project the blob omitted entirely is still built from its definition.
  assert.equal(state.projects.reprocessing.status, "available");

  const project = state.projects.stabilization;
  assert.equal(project.status, "available");
  // Contributions are clamped to the requirement and keyed only by declared material.
  assert.equal(project.contributed["34"], PROJECT_DEFINITIONS.stabilization.materials
    .find((material) => material.typeID === 34).quantity);
  assert.equal(Object.prototype.hasOwnProperty.call(project.contributed, "9999"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(project.contributed, "notANumber"), false);
  assert.equal(project.iskCommitted, PROJECT_DEFINITIONS.stabilization.iskCost);
  assert.equal(project.startedAtMs, null);
  assert.equal(project.completedBy.length, 80);
  assert.equal(project.funding.status, "none");
  assert.equal(project.funding.amountISK, 0);
  assert.equal(project.procurement.status, "inactive");
  assert.deepEqual(project.procurement.reservations, {});
});

// This test used to pin the bug rather than the fix. The record normalizers defended themselves
// with a default parameter, which fires for `undefined` only, so a persisted `null` reached
// `value.status` and threw a TypeError out of the function whose whole job is repairing a
// malformed blob -- and `readState` has no catch around `normalizeState`, so that save never
// opened again. The guard is now `rawValue && typeof rawValue === "object"`, matching how the rest
// of the file treats a nested object, and `null` is absorbed like every other junk type already
// was. The fourth case is `normalizeProcurementReservation`, which had the same hole; the item
// named three because the reservation loop happens to guard its own argument at the call site.
test("a null project, funding or procurement blob is repaired rather than crashing the normalizer", () => {
  for (const blob of [
    { projects: { stabilization: null } },
    { projects: { stabilization: { funding: null } } },
    { projects: { stabilization: { procurement: null } } },
  ]) {
    const project = normalizeState(blob, 1_700_000_000_000).projects.stabilization;
    assert.equal(project.status, "available", JSON.stringify(blob));
    assert.equal(project.funding.status, "none", JSON.stringify(blob));
    assert.equal(project.procurement.status, "inactive", JSON.stringify(blob));
    assert.deepEqual(project.procurement.reservations, {}, JSON.stringify(blob));
  }

  // `normalizeProcurementReservation` had the same default-parameter hole. It is unreachable from
  // a persisted blob -- the reservation loop guards its own argument at the call site -- so the
  // item named three functions rather than four. What the fix buys here is that a `null`
  // reservation and a junk-string reservation now normalize to exactly the same record, which is
  // the invariant the other three were missing.
  const reservationsFrom = (reservation) => normalizeState({
    projects: { stabilization: { procurement: { reservations: { r1: reservation } } } },
  }, 1_700_000_000_000).projects.stabilization.procurement.reservations;
  assert.deepEqual(reservationsFrom(null), reservationsFrom("corrupt"));

  // The same fields as any other junk type are still absorbed cleanly.
  const survived = normalizeState({
    projects: { stabilization: { funding: [], procurement: "corrupt" } },
  }, 1_700_000_000_000);
  assert.equal(survived.projects.stabilization.funding.status, "none");
  assert.equal(survived.projects.stabilization.procurement.status, "inactive");
});

test("a project key the definitions no longer know is dropped unless money is still in flight", () => {
  const dropped = normalizeState({
    projects: {
      stabilization: {},
      retiredProject: {
        procurement: { reservations: { r1: { status: "delivered", escrowStatus: "paid" } } },
      },
    },
  }, 1_700_000_000_000);
  assert.deepEqual(
    Object.keys(dropped.projects).sort(),
    Object.keys(PROJECT_DEFINITIONS).sort(),
  );

  for (const reservation of [
    { status: "reserved" },
    { status: "delivery_pending" },
    { status: "delivered", escrowStatus: "escrowed" },
    { status: "cancelled", escrowStatus: "pending" },
  ]) {
    assert.throws(
      () => normalizeState({
        projects: { retiredProject: { procurement: { reservations: { r1: reservation } } } },
      }, 1_700_000_000_000),
      (error) => {
        assert.equal(error.code, "FAMILY_ESTATE_PROJECT_MIGRATION_REQUIRED");
        assert.equal(error.projectKey, "retiredProject");
        return true;
      },
      JSON.stringify(reservation),
    );
  }
});

test("the ledger is truncated to its limit keeping the newest entries", () => {
  let state = normalizeState({}, 1_700_000_000_000);
  const total = LEDGER_LIMIT + 50;
  for (let index = 0; index < total; index += 1) {
    state = appendLedger(state, {
      id: `entry-${index}`,
      atMs: 1_700_000_000_000 + index,
      kind: "contribution",
    });
  }
  assert.equal(state.ledger.length, LEDGER_LIMIT);
  assert.equal(state.ledger[0].id, `entry-${total - LEDGER_LIMIT}`);
  assert.equal(state.ledger[LEDGER_LIMIT - 1].id, `entry-${total - 1}`);
});

test("a ledger entry without an id is discarded and the rest are normalized", () => {
  const state = normalizeState({}, 1_700_000_000_000);
  appendLedger(state, { atMs: 1_700_000_000_000, kind: "no id here" });
  assert.deepEqual(state.ledger, []);

  appendLedger(state, {
    id: "x".repeat(200),
    atMs: "1700000000500",
    kind: null,
    projectKey: "",
    characterID: 0,
    quantity: -5,
    grossISK: 12.345,
    netISK: "7.006",
    note: "n".repeat(400),
  });
  assert.equal(state.ledger.length, 1);
  const entry = state.ledger[0];
  assert.equal(entry.id.length, 120);
  assert.equal(entry.atMs, 1_700_000_000_500);
  assert.equal(entry.kind, "unknown");
  assert.equal(entry.projectKey, null);
  assert.equal(entry.characterID, null);
  assert.equal(entry.quantity, 0);
  // Money is rounded to two decimal places rather than kept at full float width.
  assert.equal(entry.grossISK, 12.35);
  assert.equal(entry.netISK, 7.01);
  assert.equal(entry.note.length, 240);
});

test("the closed history limit keeps the newest procurement reservations", () => {
  assert.equal(projectState.PROCUREMENT_CLOSED_RESERVATION_LIMIT, PROCUREMENT_RESERVATION_LIMIT);
  const total = PROCUREMENT_RESERVATION_LIMIT + 200;
  const reservations = {};
  for (let index = 0; index < total; index += 1) {
    reservations[`res-${index}`] = {
      status: "delivered",
      closedAtMs: 1_700_000_000_000 + index,
      quantity: 1,
    };
  }
  const state = normalizeState({
    projects: { stabilization: { procurement: { reservations } } },
  }, 1_700_000_000_000);

  const kept = state.projects.stabilization.procurement.reservations;
  assert.equal(Object.keys(kept).length, PROCUREMENT_RESERVATION_LIMIT);
  assert.equal(Object.prototype.hasOwnProperty.call(kept, "res-199"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(kept, "res-200"), true);
  assert.equal(Object.prototype.hasOwnProperty.call(kept, `res-${total - 1}`), true);
});

test("open reservations survive even when they outnumber the closed history limit", () => {
  const total = PROCUREMENT_RESERVATION_LIMIT + 200;
  const reservations = {};
  for (let index = 0; index < total; index += 1) {
    reservations[`res-${index}`] = { status: "reserved", quantity: 1 };
  }
  const state = normalizeState({
    projects: { stabilization: { procurement: { reservations } } },
  }, 1_700_000_000_000);

  assert.equal(
    Object.keys(state.projects.stabilization.procurement.reservations).length,
    total,
  );
});

for (const open of [1, PROCUREMENT_RESERVATION_LIMIT, PROCUREMENT_RESERVATION_LIMIT + 1]) {
  test(`closed history stays bounded when the open reservation count is ${open}`, () => {
    const limit = PROCUREMENT_RESERVATION_LIMIT;
    const reservations = {};
    for (let i = 0; i < open; i += 1) {
      reservations[`open-${i}`] = {
        status: i % 2 ? "reserved" : "delivery_pending",
        escrowStatus: "escrowed",
        escrowOperationID: `escrow-${i}`,
      };
    }
    // Insert newest first so truncating by insertion order would lose it.
    for (let i = limit; i >= 0; i -= 1) {
      reservations[`closed-${i}`] = { status: "delivered", escrowStatus: "paid", closedAtMs: i + 1 };
    }
    const state = normalizeState({ projects: { stabilization: { procurement: { reservations } } } });
    const kept = state.projects.stabilization.procurement.reservations;
    assert.equal(Object.keys(kept).length, open + limit);
    assert.equal(kept["closed-0"], undefined);
    assert.equal(kept["closed-1"].status, "delivered");
    assert.equal(kept[`closed-${limit}`].status, "delivered");
    for (let i = 0; i < open; i += 1) {
      const row = kept[`open-${i}`];
      assert.equal(row.status, reservations[`open-${i}`].status);
      assert.equal(row.escrowStatus, "escrowed");
      assert.equal(row.escrowOperationID, `escrow-${i}`);
    }
  });
}

test("a reservation with a corporation, destination and cost gets stable escrow identifiers", () => {
  const build = () => normalizeState({
    projects: {
      stabilization: {
        procurement: {
          corporationID: 98_000_001,
          reservations: {
            "res-1": {
              status: "reserved",
              destinationStructureID: 1_040_000_000_001,
              typeID: 34,
              quantity: 1_000,
              totalISK: 25_000,
            },
          },
        },
      },
    },
  }, 1_700_000_000_000);

  const first = build().projects.stabilization.procurement.reservations["res-1"];
  const second = build().projects.stabilization.procurement.reservations["res-1"];

  assert.equal(first.reservationID, "res-1");
  assert.equal(first.jobID, "res-1");
  // The corporation falls through from the procurement record to the reservation.
  assert.equal(first.corporationID, 98_000_001);
  assert.equal(first.escrowOperationID, "estate-delivery:98000001:res-1:escrow");
  assert.equal(first.refundOperationID, "estate-delivery:98000001:res-1:refund");
  assert.equal(first.walletOperationID, first.escrowOperationID);
  assert.equal(first.walletFingerprint, first.escrowFingerprint);
  // Stable across normalizations, which is what makes them safe idempotency keys.
  assert.equal(second.escrowFingerprint, first.escrowFingerprint);
  assert.equal(second.refundFingerprint, first.refundFingerprint);
  assert.match(first.escrowFingerprint, /^family-estate-delivery-escrow-v1\|98000001\|/u);
  assert.match(first.refundFingerprint, /^family-estate-delivery-refund-v1\|98000001\|/u);
});

test("an existing escrow identifier is preserved rather than regenerated", () => {
  const state = normalizeState({
    projects: {
      stabilization: {
        procurement: {
          corporationID: 98_000_001,
          reservations: {
            "res-1": {
              status: "reserved",
              destinationStructureID: 1_040_000_000_001,
              totalISK: 25_000,
              escrowOperationID: "operator-set-this",
              escrowFingerprint: "operator-fingerprint",
            },
          },
        },
      },
    },
  }, 1_700_000_000_000);

  const reservation = state.projects.stabilization.procurement.reservations["res-1"];
  assert.equal(reservation.escrowOperationID, "operator-set-this");
  assert.equal(reservation.escrowFingerprint, "operator-fingerprint");
  assert.equal(reservation.walletOperationID, "operator-set-this");
});
