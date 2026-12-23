"use strict";

// The subset test imports the Living Universe runtime, which opens the game store: isolate it first (testEnv must be the first require).
require("./helpers/testEnv")();

// Owner order 19 Nov 2026: the player Sandbox picks how many AI pilots live in the world (plan section 4). The card's size choices,
// memory warnings and wording come from one table (pilotCountChoices.js); the choice is written to evejs.config.x-eve.local.json so it beats
// the x-eve profile's 5,000 pin that an update keeps on every install.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const config = require("../src/config");
const feature = require("../src/_secondary/luMonitor/featureSettings");
const table = require("../src/_secondary/luMonitor/pilotCountChoices");

const KEY = "livingUniversePopulationSize";
const GiB = 1024 ** 3;

function fakeConfig({ values = {}, sources = {}, saves = [], locals = [], withLocal = true } = {}) {
  const defaults = Object.fromEntries(config.getConfigDefinitions()
    .filter((entry) => feature.FEATURE_SETTINGS.some((setting) => setting.key === entry.key))
    .map((entry) => [entry.key, entry.defaultValue]));
  const fake = {
    ...defaults, [KEY]: 5000, ...values,
    getConfigDefinitions: () => config.getConfigDefinitions(),
    getConfigStateSnapshot: () => ({ sources }),
    saveConfig(writes, options) { saves.push({ writes, options }); Object.assign(this, writes); },
  };
  if (withLocal) fake.saveLocalProfile = function saveLocalProfile(writes) { locals.push(writes); Object.assign(this, writes); };
  return fake;
}

const card = (answer) => answer.settings.find((entry) => entry.id === KEY);

test("the player card: four sizes, default 5,000, next-start badge, one line per size with estimates marked", () => {
  const answer = feature.readFeatureSettings({ config: fakeConfig() }, "player");
  const entry = card(answer);
  assert.ok(entry, "the player Sandbox offers the pilot count");
  assert.equal(entry.label, "AI pilots living in your world");
  assert.deepEqual(entry.choices, [5000, 10000, 15000, 20000]);
  assert.equal(entry.value, 5000);
  assert.equal(entry.applies, "restart");
  assert.equal(entry.appliesText, "Applies at the next server start.");
  assert.equal(entry.choicesOnly, true);
  assert.match(entry.note, /At that start pilots are added or removed evenly across factions and roles; pilots that are busy finish their work first and leave at a later start\./);
  assert.ok(!/lowering keeps the pilots already working/.test(entry.note), "the shrink exists now: no 'lowering keeps' sentence");
  assert.equal(((entry.note + " " + entry.appliesText).match(/next server start/g) || []).length, 1, "the next-start wording is printed once (the badge), not twice");
  assert.ok(!/reset the NPC world/i.test(entry.note), "no 'reset the NPC world' text (owner, 19 Nov)");
  assert.equal(table.SHRINK_AT_RESTART, true, "the shrink code landed (Perf Resize): the card says pilots are added or removed");
  assert.match(entry.note, /0\.15 GB more memory while the server runs and about 0\.25 GB more while it starts \(estimate\)/);
  assert.deepEqual(entry.choiceInfo.map((row) => [row.value, row.estimate, row.experimental]),
    [[5000, false, false], [10000, true, false], [15000, true, false], [20000, true, true]]);
  assert.match(entry.choiceInfo[0].text, /3\.5-4 GB while running, 5\.5-6 GB at start-up, about 4 GB written to disk per hour\./);
  assert.match(entry.choiceInfo[1].text, /about 4\.5 GB while running, about 7\.1 GB at start-up, about 8 GB written .*\(estimates\)/);
  assert.match(entry.choiceInfo[3].text, /about 6 GB while running, about 9\.6 GB at start-up, about 15 GB .*Experimental: tested on big machines only/);
  assert.ok(!/Experimental/.test(entry.choiceInfo[1].text), "10,000 is not marked experimental");
});

test("the table is one place: the red line follows the machine's memory (70% of it for the start-up figure)", () => {
  const levels = bytes => table.describeChoices(bytes).map((row) => row.level);
  assert.deepEqual(levels(32 * GiB), ["ok", "ok", "ok", "ok"]);
  assert.deepEqual(levels(16 * GiB), ["ok", "ok", "ok", "ok"], "9.6 GB < 70% of 16 GB (11.2)");
  assert.deepEqual(levels(12 * GiB), ["ok", "ok", "ok", "red"], "9.6 GB > 8.4");
  assert.deepEqual(levels(8 * GiB), ["red", "red", "red", "red"]);
  assert.match(table.describeChoices(8 * GiB)[3].text, /more than 70% of this computer's 8 GB/);
  assert.deepEqual(levels(0), ["ok", "ok", "ok", "ok"], "an unreadable memory size warns about nothing");
});

test("a pick is written to the local x-eve profile, never to the domain file, with the next-start wording", () => {
  const saves = [], locals = [];
  const seams = { config: fakeConfig({ saves, locals }) };
  const before = feature.readFeatureSettings(seams, "player");
  const done = feature.applyFeatureSettings(seams, { expectedRevision: before.revision, changes: { [KEY]: 10000 } }, "player");
  assert.equal(done.statusCode, 200);
  assert.equal(done.body.ok, true);
  assert.deepEqual(locals, [{ [KEY]: 10000 }]);
  assert.equal(saves.length, 0, "not into config/xeve.json (the profile pin would beat it)");
  assert.match(done.body.applied[0].message, /10000\. Applies at the next server start\./);
  assert.equal(card(done.body).value, 10000);
  // A pick together with an ordinary key: the ordinary key still goes to its domain file.
  const mixed = feature.applyFeatureSettings(seams, { expectedRevision: done.body.revision,
    changes: { [KEY]: 15000, livingUniverseNoobMinersEnabled: false } }, "player");
  assert.equal(mixed.body.ok, true);
  assert.deepEqual(saves.map((save) => save.writes), [{ livingUniverseNoobMinersEnabled: false }]);
  assert.deepEqual(locals.at(-1), { [KEY]: 15000 });
});

test("only the offered sizes are accepted from a player: 7,000, 25,000, text and 'unchanged' are not written", () => {
  const saves = [], locals = [];
  const seams = { config: fakeConfig({ saves, locals }) };
  const { revision } = feature.readFeatureSettings(seams, "player");
  for (const bad of [7000, 2000, 25000, "10000", 10000.5, null]) {
    const answer = feature.applyFeatureSettings(seams, { expectedRevision: revision, changes: { [KEY]: bad } }, "player");
    assert.equal(answer.body.ok, false, String(bad));
    assert.equal(answer.body.refused[0].id, KEY);
  }
  const wording = feature.applyFeatureSettings(seams, { expectedRevision: revision, changes: { [KEY]: 7000 } }, "player").body.refused[0].error;
  assert.match(wording, /takes 5,000, 10,000, 15,000, 20,000/);
  const same = feature.applyFeatureSettings(seams, { expectedRevision: revision, changes: { [KEY]: 5000 } }, "player");
  assert.equal(same.body.ok, true);
  assert.deepEqual([saves.length, locals.length], [0, 0], "nothing written");
});

test("locked only by an environment variable: the profile pin and the local file do not lock the card", () => {
  const read = sources => card(feature.readFeatureSettings({ config: fakeConfig({ sources }) }, "player"));
  assert.equal(read({ [KEY]: "evejs.config.x-eve.json" }).locked, false, "the shipped profile's 5,000 pin is beaten by the local profile");
  assert.equal(read({ [KEY]: "evejs.config.x-eve.local.json" }).locked, false);
  assert.equal(read({ [KEY]: "default" }).locked, false);
  const env = read({ [KEY]: "env" });
  assert.equal(env.locked, true);
  assert.match(env.lockedReason, /Fixed by the server's start-up settings/);
  const refused = feature.applyFeatureSettings({ config: fakeConfig({ sources: { [KEY]: "env" } }) },
    { expectedRevision: feature.readFeatureSettings({ config: fakeConfig({ sources: { [KEY]: "env" } }) }, "player").revision, changes: { [KEY]: 10000 } }, "player");
  assert.equal(refused.body.ok, false);
});

test("Debug keeps every 1,000 step for tests and shows where the value comes from", () => {
  const locals = [];
  const seams = { config: fakeConfig({ locals, sources: { [KEY]: "evejs.config.x-eve.json" } }) };
  const read = feature.readFeatureSettings(seams, "debug");
  const entry = card(read);
  assert.deepEqual(entry.choices, [1000, 2000, 3000, 4000, 5000, 10000, 15000, 20000]);
  assert.ok(!("choicesOnly" in entry) && !("choiceInfo" in entry));
  assert.equal(entry.source, "evejs.config.x-eve.json");
  const done = feature.applyFeatureSettings(seams, { expectedRevision: read.revision, changes: { [KEY]: 2000 } }, "debug");
  assert.equal(done.body.ok, true);
  assert.deepEqual(locals, [{ [KEY]: 2000 }]);
});

test("a config object without the local-profile writer REFUSES the pick: it is never written where the profile pin would beat it", () => {
  const saves = [];
  const seams = { config: fakeConfig({ saves, withLocal: false }) };
  const { revision } = feature.readFeatureSettings(seams, "player");
  const done = feature.applyFeatureSettings(seams, { expectedRevision: revision, changes: { [KEY]: 10000, livingUniverseNoobMinersEnabled: false } }, "player");
  assert.equal(done.body.ok, false);
  assert.match(done.body.refused.find((entry) => entry.id === KEY).error, /Not saved: cannot save pilot count: update needed/);
  assert.equal(card(done.body).value, 5000, "the card still says what the server runs");
  assert.ok(!saves.some((save) => KEY in save.writes), "never into config/xeve.json");
  assert.deepEqual(saves.map((save) => save.writes), [{ livingUniverseNoobMinersEnabled: false }], "the other key in the same save still went through");
  assert.deepEqual(done.body.applied.map((entry) => entry.id), ["livingUniverseNoobMinersEnabled"], "and is reported as applied; the pick only as refused");
});

test("the real config manager: saveLocalProfile beats the profile pin, keeps other keys, refuses bad values and leaves the file alone", () => {
  const schemaDefinitions = require("../src/config/schema");
  const { createConfigManager } = require("../src/config/manager");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evejs-pilotcount-"));
  try {
    fs.mkdirSync(path.join(root, "config"), { recursive: true });
    fs.writeFileSync(path.join(root, "evejs.config.x-eve.json"), JSON.stringify({ [KEY]: 5000, livingUniverseEnabled: true }) + "\n");
    fs.writeFileSync(path.join(root, "evejs.config.x-eve.local.json"), JSON.stringify({ livingUniverseSoloPilotPercent: 10 }) + "\n");
    const manager = createConfigManager({ rootDir: root, schemaDefinitions });
    manager.initializeConfigFiles();
    assert.equal(manager[KEY], 5000, "the shipped profile pin is what the server reads");
    manager.saveLocalProfile({ [KEY]: 10000 });
    assert.equal(manager[KEY], 10000, "the local profile wins over the pin");
    const local = JSON.parse(fs.readFileSync(path.join(root, "evejs.config.x-eve.local.json"), "utf8"));
    assert.deepEqual(local, { livingUniverseSoloPilotPercent: 10, [KEY]: 10000 }, "flat map, the operator's other key kept");
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, "evejs.config.x-eve.json"), "utf8"))[KEY], 5000, "the shipped profile is not touched");
    assert.equal(manager.getConfigStateSnapshot().sources[KEY], "evejs.config.x-eve.local.json");
    const before = fs.readFileSync(path.join(root, "evejs.config.x-eve.local.json"), "utf8");
    assert.throws(() => manager.saveLocalProfile({ [KEY]: 12500 }), /1000|multiple/i, "not a step of 1,000");
    assert.throws(() => manager.saveLocalProfile({ [KEY]: 25000 }));
    assert.throws(() => manager.saveLocalProfile({ notASetting: 1 }), /Unknown setting/);
    assert.equal(fs.readFileSync(path.join(root, "evejs.config.x-eve.local.json"), "utf8"), before, "a refused write leaves the file alone");
    assert.equal(manager[KEY], 10000);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// Reviewer 2 / Perf Pop Caps: the card may only offer sizes the runtime plans for and the schema allows.
test("every size the card offers a player is a size the runtime has a plan for and the schema allows", () => {
  const universe = require("../src/space/npc/ambientTraffic/livingUniverseRuntime").createLivingUniverseRuntime({ config: {} });
  const sizes = universe.plan.POPULATION_SIZES;
  assert.ok(Array.isArray(sizes) && sizes.length > 0, "the runtime lists the sizes it has role tables for");
  const definition = config.getConfigDefinitions().find((entry) => entry.key === KEY);
  for (const value of table.playerValues()) {
    assert.ok(sizes.includes(value), `${value} is in plan.POPULATION_SIZES`);
    assert.ok(universe.plan.isPopulationSize(value), `${value} is a plan size`);
    assert.ok(!Array.isArray(definition.allowedValues) || definition.allowedValues.includes(value), `${value} is in the schema's allowedValues`);
    assert.ok(value >= definition.minValue && value <= definition.maxValue, `${value} is inside the schema's range`);
  }
  // The card's own range (Debug may type any 1,000 step) stays inside the schema's.
  const card = feature.FEATURE_SETTINGS.find((entry) => entry.key === KEY);
  assert.ok(card.range.minimum >= definition.minValue && card.range.maximum <= definition.maxValue);
  for (const value of card.debugChoices) assert.ok(sizes.includes(value), `Debug choice ${value} has a plan too`);
});

// Design resize-at-restart 2.3: the card says what the last restart did to the world size (counts only).
test("the last resize is one plain line of counts on the card, from status.populationAllocation.migration.resize", () => {
  const shrink = { kind: "shrink", fromSize: 10000, toSize: 5000, atMs: 1, leftAtStart: 4960, leftLater: 0, leavingLater: 210, stuckCount: 2,
    stuck: [{ operationID: "op-1", flightID: "flight-secret-9", state: "x", blockers: ["cargo"] }] };
  assert.equal(table.describeResize(shrink),
    "World size 10,000 -> 5,000: 4,960 pilots left at the resize start, 210 finish their work and leave at a later start.");
  assert.equal(table.describeResize({ ...shrink, leavingLater: 0 }), "World size 10,000 -> 5,000: 4,960 pilots left at the resize start.");
  // Starts after the resize: leftAtStart stays, leftLater grows.
  assert.equal(table.describeResize({ ...shrink, leftLater: 150, leavingLater: 60 }),
    "World size 10,000 -> 5,000: 4,960 pilots left at the resize start, 150 more since, 60 finish their work and leave at a later start.");
  assert.equal(table.describeResize({ ...shrink, leftLater: 210, leavingLater: 0 }),
    "World size 10,000 -> 5,000: 4,960 pilots left at the resize start, 210 more since.");
  assert.equal(table.describeResize({ kind: "grow", fromSize: 5000, toSize: 10000, atMs: 1, added: 5000 }),
    "World size 5,000 -> 10,000: 5,000 pilots added at the resize start.");
  for (const bad of [null, undefined, "x", {}, { kind: "shrink" }, { kind: "grow", fromSize: 5000, toSize: 10000 }, { kind: "other", fromSize: 1, toSize: 2 },
    { kind: "shrink", fromSize: -1, toSize: 5000, leftAtStart: 1 }, { kind: "shrink", fromSize: "a", toSize: 5000, leftAtStart: 1 }]) {
    assert.equal(table.describeResize(bad), null, JSON.stringify(bad));
  }
  const withLine = card(feature.readFeatureSettings({ config: fakeConfig(), resize: shrink }, "player"));
  assert.match(withLine.lastResize, /^World size 10,000 -> 5,000: 4,960 pilots left at the resize start/);
  assert.ok(!/flight-secret|op-1|cargo|stuck/.test(JSON.stringify(withLine)), "no flight, operation or blocker detail reaches the player");
  assert.ok(!("lastResize" in card(feature.readFeatureSettings({ config: fakeConfig() }, "player"))), "absent when the world was never resized");
  assert.ok(!("lastResize" in card(feature.readFeatureSettings({ config: fakeConfig(), resize: shrink }, "debug"))), "the player card only");
  // The POST answer keeps the line.
  const seams = { config: fakeConfig(), resize: shrink };
  const read = feature.readFeatureSettings(seams, "player");
  assert.match(card(feature.applyFeatureSettings(seams, { expectedRevision: read.revision, changes: {} }, "player").body).lastResize, /4,960/);
});

test("the Monitor reads the last resize from the cached light universe status and never throws", () => {
  const { lastResizeOf } = require("../src/_secondary/luMonitor/server").__testing;
  const resize = { kind: "grow", fromSize: 5000, toSize: 10000, added: 5000 };
  // The status is cached for a window; each read here is a window apart so each sees its own stub.
  const T = 4_000_000_000_000;
  assert.deepEqual(lastResizeOf({ livingUniverse: { getStatus: () => ({ populationAllocation: { migration: { resize } } }) } }, T), resize);
  assert.equal(lastResizeOf({}, T + 100_000), null, "no runtime");
  assert.equal(lastResizeOf({ livingUniverse: { getStatus: () => ({ populationAllocation: { migration: { resize: null } } }) } }, T + 200_000), null);
  assert.equal(lastResizeOf({ livingUniverse: { getStatus: () => ({}) } }, T + 300_000), null);
  assert.equal(lastResizeOf({ livingUniverse: { getStatus: () => { throw new Error("mid-reset"); } } }, T + 400_000), null);
});

test("MON-F2: one file saved and the other failed: each file answers for itself", () => {
  for (const failing of ["saveConfig", "saveLocalProfile"]) {
    const seams = { config: fakeConfig() };
    seams.config[failing] = () => { throw new Error("disk full"); };
    const before = feature.readFeatureSettings(seams, "player");
    const answer = feature.applyFeatureSettings(seams, { expectedRevision: before.revision,
      changes: { [KEY]: 10000, livingUniverseNoobMinersEnabled: false } }, "player");
    const [saved, lost] = failing === "saveConfig" ? [KEY, "livingUniverseNoobMinersEnabled"] : ["livingUniverseNoobMinersEnabled", KEY];
    assert.equal(answer.body.ok, false);
    assert.deepEqual(answer.body.applied.map((entry) => entry.id), [saved], failing);
    assert.deepEqual(answer.body.refused.map((entry) => entry.id), [lost], failing);
    assert.match(answer.body.refused[0].error, /Not saved: disk full/);
  }
});
