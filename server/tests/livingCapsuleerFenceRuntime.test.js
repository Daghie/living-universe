"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const world = require("./helpers/livingWorld");
const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");

// Capsuleer option (b): the runtime's half of the fence. A row may move on only after
// a SUCCESSFUL persistState that ran after its effects (staged().count moved), and
// once the journal took a batch after that persist (epoch() > the mark taken right
// after the rows were staged). An early return or a failed write must not count.

function fixture({ answers = [], journal = true } = {}) {
  const marks = { value: 3 };
  const store = {
    buildDefaultState: () => world.buildUniverseState({ actors: [] }),
    // Staging moves the mark: a mark read before writeState would be 3, after it 7.
    writeState: () => { const answer = answers.shift() || { success: true }; if (answer.success) marks.value = 7; return answer; },
    flushDurably: () => ({ success: true }),
  };
  if (journal) Object.assign(store, { journalMark: () => marks.value, journalEpoch: () => 0 });
  const api = createLivingUniverseRuntime({
    config: require("../src/config"),
    log: { info() {}, warn() {}, debug() {}, error() {} },
    spaceRuntime: { scenes: new Map() },
    npcData: { getNpcProfile: () => null, getNpcLoadout: () => null },
    livingEconomyRuntime: {
      getStatus: () => ({ enabled: false }), shouldHoldReplacementFlight: () => false,
      auditReplacementCoverage: () => ({}), auditReplacementActor: () => null,
      foldReplacementCoverage: () => ({}), getRoleWorkEvidence: () => null,
    },
    livingStateStore: store,
  });
  world.installUniverse({ runtime: api, actors: [world.actor("a-1")] });
  return { api, marks, fence: api._testing.capsuleerFenceForTest() };
}

const refused = () => ({ success: false, errorMsg: "LIVING_UNIVERSE_STORAGE_SNAPSHOT_INVALID", rolledBack: true });

test("only a successful persist moves the fence's staged count, with the mark taken after staging", () => {
  const f = fixture({ answers: [{ success: true }, refused()] });
  assert.ok(f.fence, "a store with the journal API gets a fence");
  f.api._testing.markActorDirtyForTest("a-1");
  const before = f.fence.staged().count;
  assert.equal(f.api.persistence.checkpoint(1000), true);
  assert.equal(f.fence.staged().count, before + 1);
  assert.equal(f.fence.staged().mark, 7, "the mark is read after the rows were staged");

  assert.equal(f.api.persistence.checkpoint(2000), true, "nothing dirty: an early return");
  assert.equal(f.fence.staged().count, before + 1, "an early return does not count");

  f.api._testing.markActorDirtyForTest("a-1");
  assert.equal(f.api.persistence.checkpoint(3000), false);
  assert.equal(f.fence.staged().count, before + 1, "a refused (rolled-back) write does not count");
  assert.equal(f.fence.capMs() > 0, true);
});

test("a store without the journal API gets no fence, so the capsuleer keeps its own saves", () => {
  assert.equal(fixture({ journal: false }).fence, null);
});
