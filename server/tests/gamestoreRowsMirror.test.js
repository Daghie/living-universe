"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");

const sqliteStore = require(path.join(repoRoot, "server/src/gameStore/sqliteStore"));
const splitStorage = require(path.join(
  repoRoot,
  "server/src/space/npc/ambientTraffic/livingEconomySplitStorage",
));
const mirror = require(path.join(repoRoot, "tools/lu-monitor/gamestoreRows.js"));
const industryOffline = require(path.join(repoRoot, "tools/lu-monitor/industryOffline.js"));

// LU Monitor runs as its own process and reads the game store directly, so it
// carries a hand-written copy of sqliteStore.js's row encoding. A copy nothing
// checks is a copy that drifts: the mirror declared 3 of npcRuntimeState's 13
// row groups for as long as the living economy has existed, which is why the
// Industry tab could only ever run live -- its stations, jobs and ore deposits
// are all in the 10 groups the panel could not explode.
//
// These tests are the thing that makes the copy safe. They require the real
// sqliteStore.js, which loads clean: gameStore/index.js is the module that
// refuses to open inside `node --test` without an attestation, and this is the
// encoding module beneath it. So the drift is red in the five-second lane
// rather than in a panel tab quietly showing zeros.

test("the mirror declares exactly the npcRuntimeState row groups sqliteStore does", () => {
  const upstream = sqliteStore.rowGroupsFor(mirror.NPC_TABLE);
  assert.ok(Array.isArray(upstream), `sqliteStore has no row groups for ${mirror.NPC_TABLE}`);
  assert.deepEqual(
    [...mirror.NPC_ROW_GROUPS].sort(),
    [...upstream].sort(),
    "tools/lu-monitor/gamestoreRows.js NPC_ROW_GROUPS has drifted from " +
      "ROW_GROUPS.npcRuntimeState in server/src/gameStore/sqliteStore.js",
  );
});

test("the mirror declares exactly the hireling contract row groups sqliteStore does", () => {
  const upstream = sqliteStore.rowGroupsFor(mirror.CONTRACTS_TABLE);
  assert.ok(Array.isArray(upstream), `sqliteStore has no row groups for ${mirror.CONTRACTS_TABLE}`);
  assert.deepEqual([...mirror.CONTRACTS_ROW_GROUPS].sort(), [...upstream].sort());
});

test("the mirror declares exactly the faction stock row groups sqliteStore does", () => {
  const upstream = sqliteStore.rowGroupsFor(mirror.CORPORATION_STOCK_TABLE);
  assert.ok(Array.isArray(upstream),
    `sqliteStore has no row groups for ${mirror.CORPORATION_STOCK_TABLE}`);
  assert.deepEqual(
    [...mirror.CORPORATION_STOCK_ROW_GROUPS].sort(),
    [...upstream].sort(),
  );
});

test("every faction stock group explodes and round-trips through the real store encoding", () => {
  const table = { meta: { schemaVersion: 2 } };
  for (const group of sqliteStore.rowGroupsFor(mirror.CORPORATION_STOCK_TABLE)) {
    table[group] = { [`${group}-1`]: { id: `${group}-1`, value: 42 } };
  }
  const rows = mirror.explodeToRows(table, mirror.CORPORATION_STOCK_ROW_GROUPS);
  assert.deepEqual(rows, sqliteStore.explodeToRows(mirror.CORPORATION_STOCK_TABLE, table));
  assert.deepEqual(sqliteStore.assembleFromRows(mirror.CORPORATION_STOCK_TABLE, rows), table);
});

test("every named group constant is one of the groups the table actually stores", () => {
  const upstream = new Set(sqliteStore.rowGroupsFor(mirror.NPC_TABLE));
  for (const [name, value] of Object.entries(mirror)) {
    if (!name.endsWith("_GROUP")) continue;
    assert.ok(
      upstream.has(value),
      `${name} = ${JSON.stringify(value)} is not a group of ${mirror.NPC_TABLE}`,
    );
  }
});

test("the separator is the same byte in both files", () => {
  assert.equal(mirror.ROW_KEY_SEP, sqliteStore.ROW_KEY_SEP);
  assert.equal(mirror.ROW_KEY_SEP, "\u001f");
});

// The encoding half. The panel's explodeToRows takes the group list as its
// second argument where sqliteStore's takes the table name and looks the groups
// up itself, so the two cannot be compared by signature -- only by what they
// emit for the same table object.

function sampleTable() {
  const table = {
    // Ungrouped documents: stored whole, must pass through untouched.
    livingUniverseStorageV2: { generation: 7, status: "complete" },
    livingUniverseMetaV2: { populationSize: 2 },
    livingUniverseRoamingV2: { groups: [] },
    // A group that is present but empty still has to round-trip.
    livingUniverseEncountersV2: {},
  };
  // One entity in every declared group, so a group the mirror forgot shows up
  // as an un-exploded blob rather than as rows.
  for (const group of sqliteStore.rowGroupsFor("npcRuntimeState")) {
    if (group === "livingUniverseEncountersV2") continue;
    table[group] = { [`${group}-1`]: { id: `${group}-1`, value: 42 } };
  }
  return table;
}

test("the panel's explodeToRows emits the same rows as sqliteStore's", () => {
  const table = sampleTable();
  const upstreamRows = sqliteStore.explodeToRows(mirror.NPC_TABLE, table);
  const mirrorRows = mirror.explodeToRows(table, mirror.NPC_ROW_GROUPS);
  assert.deepEqual(mirrorRows, upstreamRows);
});

test("rows the panel writes round-trip through the real assembleFromRows", () => {
  const table = sampleTable();
  const rows = mirror.explodeToRows(table, mirror.NPC_ROW_GROUPS);
  const rebuilt = sqliteStore.assembleFromRows(mirror.NPC_TABLE, rows);
  assert.deepEqual(rebuilt, table);
});

test("the panel's splitRowKey inverts the row keys sqliteStore writes", () => {
  const rows = sqliteStore.explodeToRows(mirror.NPC_TABLE, sampleTable());
  const groups = new Set(sqliteStore.rowGroupsFor(mirror.NPC_TABLE));
  for (const rowKey of Object.keys(rows)) {
    const [group, entityKey] = mirror.splitRowKey(rowKey);
    if (entityKey === null) {
      // Either a whole-row document or an empty group skeleton.
      assert.equal(rowKey, group);
      continue;
    }
    assert.ok(groups.has(group), `${rowKey} split to a group nothing declares: ${group}`);
    assert.equal(`${group}${mirror.ROW_KEY_SEP}${entityKey}`, rowKey);
  }
});

test("groupRowPrefix selects every entity of its group and nothing else", () => {
  const rows = sqliteStore.explodeToRows(mirror.NPC_TABLE, sampleTable());
  const prefix = mirror.groupRowPrefix(mirror.ECONOMY_INDUSTRY_JOBS_GROUP);
  const matched = Object.keys(rows).filter((key) => key.startsWith(prefix));
  assert.deepEqual(matched, [
    `${mirror.ECONOMY_INDUSTRY_JOBS_GROUP}\u001flivingEconomyIndustryJobsV2-1`,
  ]);
});

// The economy's own half of the mirror, added when the persisted-rows reader
// arrived. The groups above are what the row *keys* are; these are what the rows
// mean -- which flat row holds the counters, and which group lands under which
// key on the runtime state. The reader assembles a state object out of exactly
// that mapping, so a rename upstream is a tab reading zeros unless it is red
// here first.

test("the mirror's economy flat-row keys are the paths the split storage writes", () => {
  const paths = splitStorage.V2_PATHS;
  assert.equal(mirror.ECONOMY_MANIFEST_KEY, paths.manifest.replace(/^\//, ""));
  assert.equal(mirror.ECONOMY_META_KEY, paths.meta.replace(/^\//, ""));
  assert.equal(mirror.ECONOMY_META_HOT_KEY, paths.metaHot.replace(/^\//, ""));
  assert.equal(mirror.ECONOMY_METRICS_KEY, paths.metaMetrics.replace(/^\//, ""));
  assert.equal(mirror.ECONOMY_INDUSTRY_HISTORY_KEY, paths.metaIndustryHistory.replace(/^\//, ""));
  assert.equal(mirror.ECONOMY_EVENTS_KEY, paths.events.replace(/^\//, ""));
  assert.equal(mirror.ECONOMY_TELEMETRY_KEY, paths.telemetry.replace(/^\//, ""));
  assert.equal(mirror.ECONOMY_CLOCKS_KEY, paths.clocks.replace(/^\//, ""));
  assert.equal(mirror.ECONOMY_MINERAL_POLICY_KEY, paths.mineralPolicy.replace(/^\//, ""));
});

test("no economy flat row is also a row group, or the prefix scan would eat it", () => {
  const groups = new Set(sqliteStore.rowGroupsFor(mirror.NPC_TABLE));
  for (const key of [
    mirror.ECONOMY_MANIFEST_KEY,
    mirror.ECONOMY_META_KEY,
    mirror.ECONOMY_EVENTS_KEY,
    mirror.ECONOMY_TELEMETRY_KEY,
    mirror.ECONOMY_CLOCKS_KEY,
  ]) {
    assert.ok(!groups.has(key), `${key} is declared both as a flat row and as a group`);
  }
});

test("the offline reader files every group under the state key the runtime writes it from", () => {
  const specByPath = new Map(
    splitStorage.COLLECTION_SPECS.map((spec) => [spec.path.replace(/^\//, ""), spec]),
  );
  for (const collection of industryOffline.COLLECTIONS) {
    const spec = specByPath.get(collection.group);
    assert.ok(
      spec,
      `industryOffline reads ${collection.group}, which the economy does not store`,
    );
    assert.equal(
      collection.stateKey,
      spec.stateKey,
      `industryOffline files ${collection.group} under ${collection.stateKey}, but ` +
        `livingEconomySplitStorage writes it from ${spec.stateKey}`,
    );
  }
});

test("every state key the industry projection reads is one the reader supplies", () => {
  // The projection reads five keys off the state. Four are collections the
  // reader assembles; `metrics` is the meta row. If a sixth appears, this is
  // the test that says the offline half went blind to it.
  const supplied = new Set([
    ...industryOffline.COLLECTIONS.map((collection) => collection.stateKey),
    "metrics",
  ]);
  for (const stateKey of [
    "industryJobs", "miningDeposits", "replacementDemands", "metrics",
  ]) {
    assert.ok(supplied.has(stateKey), `the offline reader supplies no ${stateKey}`);
  }
});

test("both refuse an entity key carrying the separator", () => {
  const table = { livingUniverseActorsV2: { ["a\u001fb"]: {} } };
  assert.throws(
    () => mirror.explodeToRows(table, mirror.NPC_ROW_GROUPS),
    /reserved separator/,
  );
  assert.throws(
    () => sqliteStore.explodeToRows(mirror.NPC_TABLE, table),
    /reserved separator/,
  );
});
