"use strict";

const test = require("node:test");
const assert = require("node:assert");
const path = require("path");

const kernel = require(
  path.join(__dirname, "../src/space/npc/ambientTraffic/livingRoamingKernel"),
);

// The first unit tests this module has ever had, and it needed no production
// change to get them: no module-scope state, no config reads, three requires,
// and a createState() already exported. The item that asked for this budgeted
// "about a day" to move process-wide state out of the way; there was none.

function spec(overrides = {}) {
  return {
    groupID: "roam_test",
    factionKey: "pirate",
    systemIDs: [30000001, 30000002, 30000003],
    ...overrides,
  };
}

test("a group needs an id and at least two systems to route between", () => {
  assert.throws(
    () => kernel._testing.normalizeTaskGroupSpec({ systemIDs: [1, 2] }),
    /require a groupID/,
  );
  assert.throws(
    () => kernel._testing.normalizeTaskGroupSpec(spec({ systemIDs: [30000001] })),
    /requires at least two route systems/,
  );
});

test("an unrecognised direction or engagement role falls back rather than throwing", () => {
  const normalized = kernel._testing.normalizeTaskGroupSpec(
    spec({ directionPolicy: "sideways", engagementRole: "referee" }),
  );
  assert.equal(normalized.directionPolicy, "deterministic");
  assert.equal(normalized.engagementRole, "either");
});

// The fingerprint is what tells the runtime a group's definition changed and its
// schedule has to be rebuilt, so it must be stable across identical specs and
// must move when anything meaningful does.
test("the definition fingerprint is stable for identical specs and moves when one changes", () => {
  const { normalizeTaskGroupSpec } = kernel._testing;
  const left = normalizeTaskGroupSpec(spec());
  const right = normalizeTaskGroupSpec(spec());
  assert.equal(left.definitionFingerprint, right.definitionFingerprint);

  const rerouted = normalizeTaskGroupSpec(spec({ systemIDs: [30000001, 30000009] }));
  assert.notEqual(left.definitionFingerprint, rerouted.definitionFingerprint);
});

test("players are excluded from targeting unless the spec opts in", () => {
  const { normalizeTaskGroupSpec } = kernel._testing;
  assert.equal(normalizeTaskGroupSpec(spec()).targetPolicy.playersExcluded, true);
  assert.equal(
    normalizeTaskGroupSpec(spec({ targetPolicy: { playersExcluded: false } }))
      .targetPolicy.playersExcluded,
    false,
  );
});

test("createState starts empty and carries its schema version", () => {
  const state = kernel.createState({ seed: 7 });
  assert.equal(state.schemaVersion, kernel.SCHEMA_VERSION);
  assert.deepEqual(state.groups, {});
  assert.equal(kernel.getStatus(state, 1_000).groups, 0);
});

test("upsertTaskGroup registers a group and getStatus counts it", () => {
  const state = kernel.createState({ seed: 1 });
  const result = kernel.upsertTaskGroup(state, spec(), 1_000);
  assert.ok(result, "upsert returns the group it stored");
  assert.equal(Object.keys(state.groups).length, 1);
  assert.equal(kernel.getStatus(state, 1_000).groups, 1);
});

test("upserting the same group twice does not duplicate it", () => {
  const state = kernel.createState({ seed: 1 });
  kernel.upsertTaskGroup(state, spec(), 1_000);
  kernel.upsertTaskGroup(state, spec(), 2_000);
  assert.equal(Object.keys(state.groups).length, 1);
});

test("removeTaskGroup takes the group and its index entries with it", () => {
  const state = kernel.createState({ seed: 1 });
  kernel.upsertTaskGroup(state, spec(), 1_000);
  kernel.removeTaskGroup(state, "roam_test", 2_000);
  assert.equal(Object.keys(state.groups).length, 0);
  assert.equal(kernel.getStatus(state, 2_000).groups, 0);
});

test("ensureState rebuilds a state that was persisted and read back", () => {
  const state = kernel.createState({ seed: 3 });
  kernel.upsertTaskGroup(state, spec(), 1_000);
  // What persistence does to it: a plain JSON round trip, losing every index.
  const revived = JSON.parse(JSON.stringify(state));
  delete revived.presenceIndex;
  delete revived.deadlineHeap;

  const ensured = kernel.ensureState(revived, 5_000);
  kernel.rebuildIndexes(ensured);
  kernel.rebuildDeadlineHeap(ensured);
  assert.equal(Object.keys(ensured.groups).length, 1);
  assert.equal(kernel.getStatus(ensured, 5_000).groups, 1);
});

// The deadline heap is the kernel's scheduler. Getting the ordering wrong means
// groups wake in the wrong order, which is invisible until a camp never fires.
test("the deadline heap always pops the earliest deadline", () => {
  const { heapPush, heapPop, compareDeadlines } = kernel._testing;
  const heap = [];
  for (const atMs of [500, 100, 900, 300, 700]) {
    heapPush(heap, { atMs, groupID: `g${atMs}` });
  }
  const popped = [];
  while (heap.length > 0) popped.push(heapPop(heap).atMs);
  assert.deepEqual(popped, [100, 300, 500, 700, 900]);
  assert.ok(compareDeadlines({ atMs: 1 }, { atMs: 2 }) < 0);
});

// Deliberately directional, and the reason is a gameplay one: two flights
// crossing the same gate in opposite directions are on different grids until one
// has completed the jump. Canonicalising this key would silently put them on the
// same edge and let them see each other early.
test("an edge key keeps its direction", () => {
  const { edgeKeyForSystems } = kernel._testing;
  assert.notEqual(
    edgeKeyForSystems(30000001, 30000002),
    edgeKeyForSystems(30000002, 30000001),
  );
  assert.equal(edgeKeyForSystems(30000001, 30000002), "edge:30000001:30000002");
  assert.notEqual(
    edgeKeyForSystems(30000001, 30000002),
    edgeKeyForSystems(30000001, 30000003),
  );
});

test("a tick on an empty state changes nothing", () => {
  const state = kernel.createState({ seed: 1 });
  const result = kernel.tick(state, 1_000, {});
  assert.ok(result, "tick returns a result on an empty state");
  assert.equal(kernel.getStatus(state, 1_000).groups, 0);
});

test("a group advances through its phases as the clock runs", () => {
  const state = kernel.createState({ seed: 42 });
  kernel.upsertTaskGroup(state, spec({
    timing: {
      initialDelay: 1_000,
      dwell: 1_000,
      transit: 1_000,
      camp: 1_000,
      cooldown: 1_000,
    },
  }), 0);

  const seen = new Set();
  for (let nowMs = 0; nowMs <= 30_000; nowMs += 500) {
    kernel.tick(state, nowMs, {});
    for (const group of Object.values(state.groups)) {
      if (group.phase) seen.add(group.phase);
    }
  }
  assert.ok(seen.size > 1, `a group that only ever held one phase never moved: ${[...seen]}`);
  for (const phase of seen) {
    assert.ok(
      Object.values(kernel.PHASE).includes(phase),
      `"${phase}" is not one of the declared phases`,
    );
  }
});

test("the kernel stays out of space/runtime.js's require graph", () => {
  // This is why it can be in the five-second lane at all. If a require creeps in
  // that reaches the space runtime, this module leaves the fast lane and nothing
  // else would say so.
  const loaded = Object.keys(require.cache)
    .filter((file) => file.includes(`${path.sep}space${path.sep}runtime.js`));
  assert.deepEqual(loaded, []);
});
