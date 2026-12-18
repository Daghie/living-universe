"use strict";

// b28 #520: the start-up orphan-site sweep named only counts. A start that purges a site now says which
// template and which system, one line per site (capped), so the log shows what was removed and where.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const log = require("../src/utils/logger");
const dungeonRuntime = require("../src/services/dungeon/dungeonRuntime");
const dungeonAuthority = require("../src/services/dungeon/dungeonAuthority");
const worldData = require("../src/space/worldData");
const universe = require("../src/services/dungeon/dungeonUniverseRuntime");

function orphan(instanceID, templateID, solarSystemID) {
  return {
    instanceID, templateID, solarSystemID, siteOrigin: "universe_dungeon", siteFamily: "",
    runtimeFlags: { universeSeeded: true }, metadata: {},
  };
}

function runSweep(t, instances) {
  const lines = [];
  t.mock.method(log, "info", (message) => { lines.push(String(message)); });
  t.mock.method(dungeonRuntime, "listInstancesByLifecycle", (state) => (state === "active" ? instances : []));
  t.mock.method(dungeonAuthority, "getTemplateByID", () => null); // every template is gone
  t.mock.method(dungeonRuntime, "purgeInstances", (ids) => ({ removedCount: ids.length, removedInstanceIDs: ids }));
  t.mock.method(worldData, "getSolarSystemByID", (id) => (id === 30000142 ? { solarSystemName: "Jita" } : null));
  const sweep = universe.resetStartupOrphanedUniverseSites({});
  return { sweep, lines };
}

test("a purged site is named by template and system in the log", (t) => {
  const { sweep, lines } = runSweep(t, [orphan(501, "tpl-gone-a", 30000142)]);
  assert.equal(sweep.purgedCount, 1);
  const named = lines.filter((line) => line.includes("tpl-gone-a"));
  assert.equal(named.length, 1, "one line for the purged site");
  assert.match(named[0], /template=tpl-gone-a/);
  assert.match(named[0], /system=30000142/);
  assert.match(named[0], /Jita/);
});

test("no purged site, no per-site line", (t) => {
  const { sweep, lines } = runSweep(t, []);
  assert.equal(sweep.purgedCount, 0);
  assert.deepEqual(lines, []);
});

test("a big purge is capped and says how many more", (t) => {
  const many = [];
  for (let i = 0; i < 45; i += 1) many.push(orphan(1000 + i, `tpl-${i}`, 30000142));
  const { lines } = runSweep(t, many);
  assert.equal(lines.filter((line) => /template=tpl-/.test(line)).length, 25);
  assert.ok(lines.some((line) => /20 more/.test(line)), "the rest is counted");
});
