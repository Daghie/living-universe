"use strict";

// b30 hireling pass (internal-docs/reviewers/perf-scale/DESIGN-hireling-pass-world-scan-20261121.md).
// industrialHirelings.pass runs every 5 s. With no crews at all it still cloned every pilot in the
// directory (listPilots: every Living Universe pilot) to find its own, and fully re-synced Local and
// corporation chat for its source (a rebuild and compare of every synthetic member). Logged as
// 260-630 ms TickGaps at 10k and up to 1.1 s on a fresh 5k world, and its steady cost was not
// measured at all (only runs of 250 ms or more were recorded).
//
// Rows: no crews -> no clone and one chat sync after start-up (RED on the parent); the last crew
// pilot leaving still publishes its chat leave before the directory forgets it, then the next pass
// skips; a failed pass changes nothing and the cleanup still runs on the next good one; a release
// between passes makes the next pass run once (R14 MUST 1); a pilot left behind is removed; the
// pass result carries part ms (MUST 2); the source index matches the clone; and every run of a
// wrapped timer is counted.

// Not isolated, as livingUniversePilotDirectory.test.js: the real directory row mints identities.
require("./helpers/testEnv")({ isolate: false });
const test = require("node:test");
const assert = require("node:assert/strict");
const {
  PILOT_SOURCE_ID,
  createIndustrialHirelingIdentityService,
} = require("../src/services/industrialHirelings/industrialHirelingIdentity");

// A directory with Living Universe pilots in it, and the hireling's own (if any). Records every call.
function fakeDirectory({ luPilots = 1000, hirelingIDs = [] } = {}) {
  const calls = [];
  const sources = new Map();
  for (let i = 0; i < luPilots; i++) sources.set(3_100_000_000 + i, "ambient_living_universe");
  for (const id of hirelingIDs) sources.set(id, PILOT_SOURCE_ID);
  return {
    calls,
    sources,
    listPilots() {
      calls.push(["listPilots"]);
      return [...sources].map(([characterID, pilotSourceID]) => ({ characterID, pilotSourceID }));
    },
    listCharacterIDsBySource(sourceID) {
      calls.push(["listCharacterIDsBySource", sourceID]);
      return [...sources].filter(([, source]) => source === sourceID).map(([characterID]) => characterID);
    },
    removePilots(characterIDs, options) {
      calls.push(["removePilots", [...characterIDs], options.sourceID]);
      for (const id of characterIDs) if (sources.get(id) === options.sourceID) sources.delete(id);
      return { removedCharacterIDs: characterIDs };
    },
    syncActorChanges() { return { pilots: [] }; },
  };
}

function fakeChat(log) {
  return {
    syncSyntheticLocalMembers(pilots, options) { log.push(["localSync", pilots.length, options.sourceID]); },
    syncSyntheticCorporationMembers(pilots, options) { log.push(["corpSync", pilots.length, options.sourceID]); },
    upsertSyntheticLocalMembers() {},
    upsertSyntheticCorporationMembers() {},
    removeSyntheticPilotMembers(ids, options) { log.push(["chatRemove", [...ids], options.sourceID]); },
  };
}

function service(directory, chatLog) {
  // One log for directory and chat calls, so their order is visible.
  const chatRuntime = fakeChat(chatLog);
  return createIndustrialHirelingIdentityService({
    pilotDirectory: directory,
    contractService: { listActiveContracts: () => ({ success: true, data: { contracts: [] } }) },
    chatRuntime,
    contactBook: { publish() {} },
  });
}

test("RED: with no crews, no pass clones the pilot directory, and chat is synced once after start-up", () => {
  const directory = fakeDirectory({ luPilots: 1000 });
  const chatLog = [];
  const identities = service(directory, chatLog);
  const results = [1, 2, 3].map(i => identities.syncActiveContractPresence([], 1_000 * i));
  assert.equal(directory.calls.filter(([name]) => name === "listPilots").length, 0,
    "listPilots (a clone of every pilot) is never called (parent: once per pass)");
  assert.deepEqual(chatLog, [["localSync", 0, PILOT_SOURCE_ID], ["corpSync", 0, PILOT_SOURCE_ID]],
    "both chat syncs run on the first pass only (parent: on every pass)");
  assert.deepEqual(results.map(r => r.data.chatSynced), [true, false, false]);
  assert.ok(results.every(r => r.success === true));
  assert.equal(directory.sources.size, 1000, "no Living Universe pilot is touched");
});

test("the last crew pilot leaving: chat leave first, then the directory forgets it; the next pass skips", () => {
  const crewID = 9_000_001;
  const directory = fakeDirectory({ luPilots: 50, hirelingIDs: [crewID] });
  const log = [];
  const realRemove = directory.removePilots;
  directory.removePilots = (ids, options) => { log.push(["removePilots", [...ids]]); return realRemove.call(directory, ids, options); };
  const identities = service(directory, log);
  const first = identities.syncActiveContractPresence([], 1_000);
  assert.deepEqual(log, [
    ["localSync", 0, PILOT_SOURCE_ID],
    ["corpSync", 0, PILOT_SOURCE_ID],
    ["removePilots", [crewID]],
  ], "Local and corporation chat publish the leave before the directory record goes (XMPP names the pilot)");
  assert.equal(first.data.chatSynced, true);
  assert.equal(directory.sources.has(crewID), false);
  assert.equal(directory.sources.size, 50, "only the hireling source is removed");
  const second = identities.syncActiveContractPresence([], 2_000);
  assert.equal(second.data.chatSynced, false);
  assert.equal(log.length, 3, "nothing more: no crew now, none before");
});

test("a failed pass syncs nothing and keeps its state; the next good pass still cleans up", () => {
  const crewID = 9_000_002;
  const directory = fakeDirectory({ luPilots: 10, hirelingIDs: [crewID] });
  const log = [];
  const identities = service(directory, log);
  // An active contract with no known system: ensureContractPresence fails, so the pass has failures.
  const failed = identities.syncActiveContractPresence([{ contractID: "c1", state: "active" }], 1_000);
  assert.equal(failed.success, false);
  assert.equal(failed.data.chatSynced, false);
  assert.deepEqual(log, []);
  assert.equal(directory.sources.has(crewID), true, "nothing removed on a failed pass");
  const good = identities.syncActiveContractPresence([], 2_000);
  assert.equal(good.success, true);
  assert.equal(good.data.chatSynced, true);
  assert.equal(directory.sources.has(crewID), false, "the stale crew pilot is cleaned up");
  assert.deepEqual(log, [["localSync", 0, PILOT_SOURCE_ID], ["corpSync", 0, PILOT_SOURCE_ID]]);
});

test("R14 MUST 1: a contract released between two passes makes the next pass run the full block once", () => {
  const crewID = 9_000_020;
  const directory = fakeDirectory({ luPilots: 10 });
  const log = [];
  const identities = service(directory, log);
  identities.syncActiveContractPresence([], 1_000);
  assert.equal(identities.syncActiveContractPresence([], 2_000).data.chatSynced, false, "settled: no crews, none before");
  // Between two passes a crew is hired and dismissed: release writes this source itself.
  directory.sources.set(crewID, PILOT_SOURCE_ID);
  identities.releaseContractPresence({ contractID: "between", pilotIdentityID: crewID });
  assert.equal(directory.sources.has(crewID), false);
  log.length = 0;
  const next = identities.syncActiveContractPresence([], 3_000);
  assert.equal(next.data.chatSynced, true, "the write put the flag back to unknown: one full pass");
  assert.deepEqual(log, [["localSync", 0, PILOT_SOURCE_ID], ["corpSync", 0, PILOT_SOURCE_ID]]);
  assert.equal(identities.syncActiveContractPresence([], 4_000).data.chatSynced, false, "and then quiet again");
});

test("a crew pilot left in the directory with no contract (start, then a crash) is found and removed on the next pass", () => {
  const crewID = 9_000_021;
  const directory = fakeDirectory({ luPilots: 10 });
  const log = [];
  const realRemove = directory.removePilots;
  directory.removePilots = (ids, options) => { log.push(["removePilots", [...ids]]); return realRemove.call(directory, ids, options); };
  const identities = service(directory, log);
  identities.syncActiveContractPresence([], 1_000);
  identities.syncActiveContractPresence([], 2_000);
  log.length = 0;
  directory.sources.set(crewID, PILOT_SOURCE_ID); // written past this service
  const next = identities.syncActiveContractPresence([], 3_000);
  assert.equal(next.data.chatSynced, true);
  assert.deepEqual(log, [["localSync", 0, PILOT_SOURCE_ID], ["corpSync", 0, PILOT_SOURCE_ID], ["removePilots", [crewID]]]);
  assert.equal(directory.sources.has(crewID), false, "never kept for ever");
});

test("R14 MUST 2: the pass result carries each part's ms and whether chat was synced", () => {
  const identities = service(fakeDirectory({ luPilots: 10 }), []);
  const first = identities.syncActiveContractPresence([], 1_000).data;
  const second = identities.syncActiveContractPresence([], 2_000).data;
  for (const data of [first, second]) {
    for (const part of ["stale", "local", "corporation", "remove"]) {
      assert.equal(typeof data.partMs[part], "number", part);
      assert.ok(data.partMs[part] >= 0, part);
    }
  }
  assert.equal(first.chatSynced, true);
  assert.equal(second.chatSynced, false);
});

test("same result: the source index finds exactly the stale hireling pilots listPilots found", () => {
  const ids = [9_000_010, 9_000_011];
  const viaIndex = fakeDirectory({ luPilots: 20, hirelingIDs: ids });
  const viaClone = fakeDirectory({ luPilots: 20, hirelingIDs: ids });
  delete viaClone.listCharacterIDsBySource; // an older directory: the clone path is the fallback
  const logIndex = [], logClone = [];
  service(viaIndex, logIndex).syncActiveContractPresence([], 1_000);
  service(viaClone, logClone).syncActiveContractPresence([], 1_000);
  const removed = d => d.calls.filter(([name]) => name === "removePilots").map(([, list, source]) => [list, source]);
  assert.deepEqual(removed(viaIndex), removed(viaClone));
  assert.deepEqual(removed(viaIndex), [[ids, PILOT_SOURCE_ID]]);
  assert.deepEqual(logIndex, logClone, "same chat calls");
  assert.deepEqual([...viaIndex.sources].sort(), [...viaClone.sources].sort(), "same directory after");
});

test("the real directory's source index lists exactly the IDs listPilots tags with that source", () => {
  const directory = require("../src/space/npc/ambientTraffic/livingUniversePilotDirectory");
  directory.clear();
  try {
    const actor = n => ({ actorID: `traffic-actor-${n}`, role: "traffic", currentSystemID: 30_000_142 });
    directory.syncActors([actor(1), actor(2), actor(3)], { sourceID: "ambient_living_universe" });
    directory.syncActors([actor(4), actor(5)], { sourceID: PILOT_SOURCE_ID });
    const viaClone = directory.listPilots().filter(p => p.pilotSourceID === PILOT_SOURCE_ID).map(p => p.characterID);
    const viaIndex = directory.listCharacterIDsBySource(PILOT_SOURCE_ID);
    assert.equal(viaIndex.length, 2);
    assert.deepEqual([...viaIndex].sort(), [...viaClone].sort());
    assert.equal(directory.listCharacterIDsBySource("ambient_living_universe").length, 3);
    assert.deepEqual(directory.listCharacterIDsBySource("no_such_source"), []);
  } finally {
    directory.clear();
  }
});

test("every run of a wrapped timer is counted, not only the slow ones", (t) => {
  const ledger = require("../src/utils/mainThreadBlockLedger");
  ledger._testing.reset();
  const clock = { ms: 1_000 };
  t.mock.method(performance, "now", () => clock.ms);
  const run = ledger.wrapTimer("hireling.test", (ms) => { clock.ms += ms; });
  for (const ms of [20, 150, 40, 300]) run(ms);
  const row = ledger.summarize().timerRuns.find(entry => entry.label === "hireling.test");
  assert.deepEqual(row, { label: "hireling.test", calls: 4, totalMs: 510, maximumMs: 300, over100: 2 });
  assert.equal(ledger.summarize().slowTimers.find(entry => entry.label === "hireling.test").calls, 1,
    "the slow-run record is unchanged: only the 300 ms run");
  ledger._testing.reset();
});
