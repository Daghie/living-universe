"use strict";

// b26 #530: the outside-PR features' settings in the LU Monitor (Debug drawer and player Sandbox).
// A whitelist checked against the real config schema and against the code that reads each key, a
// write through saveConfig like the four Sandbox options, refusal (never clamping) out of range,
// and a player subset without the developer keys.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const config = require("../src/config");
const feature = require("../src/_secondary/luMonitor/featureSettings");
const monitorTesting = require("../src/_secondary/luMonitor/server").__testing;

const ROOT = path.join(__dirname, "..", "..");
const TOKEN = "f".repeat(64);

function fakeConfig({ values = {}, sources = {}, saves = [], refuse = null } = {}) {
  const defaults = Object.fromEntries(config.getConfigDefinitions()
    .filter((entry) => feature.FEATURE_SETTINGS.some((setting) => setting.key === entry.key))
    .map((entry) => [entry.key, entry.defaultValue]));
  return {
    ...defaults,
    ...values,
    getConfigDefinitions: () => config.getConfigDefinitions(),
    getConfigStateSnapshot: () => ({ sources }),
    saveConfig(writes, options) {
      if (refuse) { const error = new Error("invalid"); error.errors = [refuse]; throw error; }
      saves.push({ writes, options });
      Object.assign(this, writes);
    },
  };
}

function call(seams, method, url, body = null) {
  return new Promise((resolve) => {
    const response = {
      writeHead(code) { this.code = code; },
      end(payload) { resolve({ code: this.code, body: JSON.parse(payload.toString("utf8")) }); },
    };
    const chunks = body === null ? [] : [Buffer.from(JSON.stringify(body))];
    const request = {
      method, url, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      on(event, handler) {
        if (event === "data") for (const chunk of chunks) handler(chunk);
        if (event === "end") handler();
        return this;
      },
    };
    monitorTesting.handleRequest(seams, request, response);
  });
}

test("every whitelisted key is a real schema key whose type and range fit the schema's", () => {
  const definitions = new Map(config.getConfigDefinitions().map((entry) => [entry.key, entry]));
  for (const setting of feature.FEATURE_SETTINGS) {
    const definition = definitions.get(setting.key);
    assert.ok(definition, `${setting.key} is in the config schema`);
    assert.equal(definition.configFile || definition.domain, "xeve", `${setting.key} lives in config/xeve.json`);
    const type = typeof definition.defaultValue;
    assert.equal(type, { boolean: "boolean", number: "number", choice: "string" }[setting.kind], `${setting.key} kind`);
    if (setting.range) {
      if (Number.isFinite(definition.minValue)) assert.ok(setting.range.minimum >= definition.minValue, `${setting.key} min`);
      if (Number.isFinite(definition.maxValue)) assert.ok(setting.range.maximum <= definition.maxValue, `${setting.key} max`);
      assert.ok(definition.defaultValue >= setting.range.minimum && definition.defaultValue <= setting.range.maximum,
        `${setting.key}: the default is inside the offered range`);
    }
    if (setting.kind === "choice") assert.ok(setting.choices.includes(definition.defaultValue));
    assert.ok(["live", "restart", "newWorld", "newCrews", "nextLogin"].includes(setting.applies));
  }
});

test("live-read check: each key is still read where and how its 'applies' wording says", () => {
  for (const setting of feature.FEATURE_SETTINGS) {
    assert.ok(setting.readers.length > 0, `${setting.key} names its reader`);
    for (const [file, text] of setting.readers) {
      const source = fs.readFileSync(path.join(ROOT, file), "utf8");
      assert.ok(source.includes(text),
        `${setting.key}: "${text}" is no longer in ${file}; re-check when it applies and update featureSettings.js`);
    }
  }
  // LU Corp copies its settings once, when its server starts, so its keys need a restart.
  const corpServer = fs.readFileSync(path.join(ROOT, "server/src/_secondary/playerCorporations/server.js"), "utf8");
  assert.equal((corpServer.match(/loadSettings\(\)/g) || []).length, 1, "LU Corp reads its settings once at start");
  for (const setting of feature.FEATURE_SETTINGS.filter((entry) => entry.key.startsWith("playerCorp") && entry.key !== "playerCorpDevCommandsEnabled")) {
    assert.equal(setting.applies, "restart", `${setting.key} applies at the next start`);
  }
});

test("the player list leaves out the developer keys; Debug lists every key with its file and source", () => {
  const player = feature.readFeatureSettings({ config: fakeConfig() }, "player");
  const ids = player.settings.map((setting) => setting.id);
  assert.ok(!ids.includes("playerCorpDevCommandsEnabled"));
  assert.ok(!ids.includes("playerCorpPlanningRefreshSeconds"));
  assert.ok(ids.includes("livingUniverseSoloPilotPercent") && ids.includes("miningMissionsStopAtOrderedAmount"));
  assert.ok(!ids.some((id) => id.startsWith("playerCorp") || id === "pilotBrainEnabled"),
    "LU Corp's keys are not in the player Sandbox (coordinator 17 Nov)");
  assert.deepEqual(ids.length, 14, "2 shares of EveJS's gas sites (23 Dec) + 5 LU pilot/mining keys + solo split switch (b28) + 3 hired-crew switches (#483, #486, #489) + foe tags (#482) + the AI pilot count (19 Nov) + gas crews (#577) + the corp window switch (LU Corp UI v2)");
  assert.ok(!ids.includes("luCorpUiMode"), "LU Corp v2 is parked (owner order 24 Nov 11:07): the corp window switch is not in the player Sandbox");
  assert.ok(ids.includes("livingUniversePopulationSize"), "the pilot count is in the player Sandbox");
  assert.ok(ids.includes("livingUniverseSoloSplitEnabled") && !ids.includes("livingUniverseSoloSplitMaxPerPulse"), "b28: switch for players, rate Debug only");
  for (const [id, label] of [["livingUniverseEvejsGasSystemsPercent", "EveJS gas sites in known space"], ["livingUniverseEvejsWormholeGasSystemsPercent", "EveJS gas sites in wormholes"]]) {
    const gas = player.settings.find((setting) => setting.id === id);
    assert.ok(gas, `${id} is in the player Sandbox (owner rule 22 Dec)`);
    assert.deepEqual([gas.label, gas.value, gas.unit, gas.locked], [label, 25, "% of systems", false]);
    assert.match(gas.note, /No restart needed/); assert.match(gas.note, /open now stays until it is empty or its time is up/);
  }
  assert.ok(ids.includes("fleetOpFoeTagsEnabled"), "the owner's #482 exception is writable in the player Sandbox");
  assert.ok(player.settings.every((setting) => !("source" in setting) && !("configFile" in setting)));
  const debug = feature.readFeatureSettings({ config: fakeConfig({ sources: { pilotBrainEnabled: "config/xeve.json" } }) }, "debug");
  assert.equal(debug.settings.length, feature.FEATURE_SETTINGS.length);
  const brain = debug.settings.find((setting) => setting.id === "pilotBrainEnabled");
  assert.equal(brain.configFile, "config/xeve.json");
  const pilots = debug.settings.find((setting) => setting.id === "livingUniversePopulationSize");
  assert.equal(pilots.configFile, "evejs.config.x-eve.local.json", "Debug names the file a pilot-count save really writes (saveLocalProfile), not config/xeve.json");
  assert.equal(brain.value, true);
  assert.equal(brain.appliesText, "Applies at the next server start.");
  assert.equal(brain.readOnly, true, "LU Corp's keys are read-only rows in Debug");
  assert.equal(brain.locked, true);
  assert.match(brain.lockedReason, /Owned by LU Corp/);
  assert.deepEqual(player.withoutSetting, [], "every outside-PR feature has a switch now (owner, 17 Nov)");
});

test("a change is one saveConfig into config/xeve.json with the revision the page read", () => {
  const saves = [];
  const seams = { config: fakeConfig({ saves }) };
  const before = feature.readFeatureSettings(seams, "player");
  const missing = feature.applyFeatureSettings(seams, { changes: {} }, "player");
  assert.equal(missing.statusCode, 400);
  const stale = feature.applyFeatureSettings(seams, { expectedRevision: "nope", changes: { livingUniverseNoobMinersEnabled: true } }, "player");
  assert.equal(stale.statusCode, 409);
  assert.equal(saves.length, 0);
  const done = feature.applyFeatureSettings(seams, { expectedRevision: before.revision,
    changes: { livingUniverseNoobMinersEnabled: false, livingUniverseOreAnomalyMiningPercent: 25, livingUniverseSoloPilotPercent: 10 } }, "player");
  assert.equal(done.statusCode, 200);
  assert.equal(done.body.ok, true);
  assert.equal(saves.length, 1, "one write for all three");
  assert.deepEqual(saves[0].writes, { livingUniverseNoobMinersEnabled: false, livingUniverseOreAnomalyMiningPercent: 25,
    livingUniverseSoloPilotPercent: 10 });
  assert.deepEqual(saves[0].options, { domains: ["xeve"] });
  assert.match(done.body.applied.find((entry) => entry.id === "livingUniverseNoobMinersEnabled").message, /off\. Applies at once\./);
  // b28 solo split: the percent applies live (saved worlds split/merge toward it while the switch is on).
  assert.match(done.body.applied.find((entry) => entry.id === "livingUniverseSoloPilotPercent").message, /Applies at once/);
  assert.notEqual(done.body.revision, before.revision);
});

test("out of range, wrong type, unknown or Debug-only keys are refused, never clamped", () => {
  const saves = [];
  const seams = { config: fakeConfig({ saves }) };
  const { revision } = feature.readFeatureSettings(seams, "player");
  const answer = feature.applyFeatureSettings(seams, { expectedRevision: revision, changes: {
    livingUniverseSoloPilotPercent: 60, livingUniverseOreAnomalyMiningPercent: "a lot", livingUniverseNoobMinersEnabled: "yes",
    playerCorpScheduleSpread: "flat", playerCorpDevCommandsEnabled: true, skillTrainingSpeed: 5 } }, "player");
  assert.equal(answer.body.ok, false);
  assert.equal(saves.length, 0, "nothing written");
  const errors = Object.fromEntries(answer.body.refused.map((entry) => [entry.id, entry.error]));
  assert.match(errors.livingUniverseSoloPilotPercent, /from 0 to 50/);
  assert.match(errors.livingUniverseOreAnomalyMiningPercent, /takes a number/);
  assert.match(errors.livingUniverseNoobMinersEnabled, /on or off/);
  assert.match(errors.playerCorpScheduleSpread, /Not a setting offered here/, "LU Corp keys are not offered to players");
  // In Debug they are offered as read-only rows: shown, never written.
  const debugSeams = { config: fakeConfig({ saves }) };
  const debugRead = feature.readFeatureSettings(debugSeams, "debug");
  const debugAnswer = feature.applyFeatureSettings(debugSeams, { expectedRevision: debugRead.revision,
    changes: { playerCorpScheduleSpread: "flat", playerCorpHoldLimitMinutes: 30, playerCorpDevCommandsEnabled: true } }, "debug");
  assert.equal(debugAnswer.body.refused.length, 3);
  assert.ok(debugAnswer.body.refused.every((entry) => /Owned by LU Corp/.test(entry.error)));
  assert.equal(saves.length, 0, "no LU Corp key written from Debug either");
  assert.match(errors.playerCorpDevCommandsEnabled, /Not a setting offered here/, "a developer key is Debug only");
  assert.match(errors.skillTrainingSpeed, /Not a setting offered here/, "not a feature key at all");
});

test("a key fixed by an env var or profile is locked; a schema refusal is reported, not claimed", () => {
  const saves = [];
  const locked = { config: fakeConfig({ saves, sources: { livingUniverseNoobMinersEnabled: "env" } }) };
  const read = feature.readFeatureSettings(locked, "player");
  const miners = read.settings.find((setting) => setting.id === "livingUniverseNoobMinersEnabled");
  assert.equal(miners.locked, true);
  const refused = feature.applyFeatureSettings(locked, { expectedRevision: read.revision, changes: { livingUniverseNoobMinersEnabled: false } }, "player");
  assert.match(refused.body.refused[0].error, /start-up settings/);
  assert.equal(saves.length, 0);
  const failing = { config: fakeConfig({ refuse: "livingUniverseOreAnomalyMiningPercent is not valid." }) };
  const revision = feature.readFeatureSettings(failing, "player").revision;
  const notSaved = feature.applyFeatureSettings(failing, { expectedRevision: revision, changes: { livingUniverseOreAnomalyMiningPercent: 30 } }, "player");
  assert.equal(notSaved.body.ok, false);
  assert.deepEqual(notSaved.body.applied, []);
  assert.match(notSaved.body.refused[0].error, /Not saved: livingUniverseOreAnomalyMiningPercent is not valid/);
});

test("the bridge routes: GET and POST /player/features (subset) and /features (every key)", async () => {
  monitorTesting.setBridgeTokenForTest(TOKEN);
  const saves = [];
  const seams = { config: fakeConfig({ saves }) };
  const player = await call(seams, "GET", "/player/features");
  assert.equal(player.code, 200);
  assert.ok(!player.body.settings.some((setting) => setting.id === "playerCorpDevCommandsEnabled"));
  const debug = await call(seams, "GET", "/features");
  assert.ok(debug.body.settings.some((setting) => setting.id === "playerCorpDevCommandsEnabled"));
  const saved = await call(seams, "POST", "/player/features",
    { expectedRevision: player.body.revision, changes: { miningMissionsStopAtOrderedAmount: true } });
  assert.equal(saved.code, 200);
  assert.equal(saved.body.ok, true);
  assert.deepEqual(saves[0].writes, { miningMissionsStopAtOrderedAmount: true });
  const devFromPlayer = await call(seams, "POST", "/player/features",
    { expectedRevision: saved.body.revision, changes: { playerCorpDevCommandsEnabled: true } });
  assert.equal(devFromPlayer.body.ok, false);
  assert.equal(saves.length, 1);
});

// #530 review note 1: the lock follows the real config manager's labels, so a renamed label in
// manager.js cannot quietly unlock a key the owner pinned in an x-eve profile.
test("a key pinned in evejs.config.x-eve.json or x-eve.local.json is locked, through a real config manager", () => {
  const os = require("node:os");
  const { createConfigManager } = require("../src/config/manager");
  const schema = require("../src/config/schema");
  for (const [file, key] of [["evejs.config.x-eve.json", "livingUniverseNoobMinersEnabled"],
    ["evejs.config.x-eve.local.json", "livingUniverseSoloHaulerLandingEnabled"]]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "lu-530-lock-"));
    try {
      fs.writeFileSync(path.join(root, file), JSON.stringify({ [key]: true }));
      const real = createConfigManager({ rootDir: root, schemaDefinitions: schema });
      const read = feature.readFeatureSettings({ config: real }, "debug");
      const row = read.settings.find((setting) => setting.id === key);
      assert.equal(row.source, file, `${file} is the source the manager reports`);
      assert.equal(row.value, true);
      assert.equal(row.locked, true, `${key} pinned in ${file} is locked`);
      const other = read.settings.find((setting) => setting.id === "miningMissionsStopAtOrderedAmount");
      assert.equal(other.locked, false, "an unpinned key stays writable");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

// #530 review note 2: one config snapshot per read, not one per key.
test("a read takes one config snapshot", () => {
  let snapshots = 0;
  const counting = fakeConfig();
  const inner = counting.getConfigStateSnapshot;
  counting.getConfigStateSnapshot = () => { snapshots += 1; return inner(); };
  feature.readFeatureSettings({ config: counting }, "debug");
  assert.equal(snapshots, 1);
});

test("LU Corp v2 parked (owner order 24 Nov 11:07): no switch in the Monitor (player or Debug), setting 'ours' is refused plainly, the xeve key keeps its values", () => {
  assert.equal(feature.FEATURE_SETTINGS.some((entry) => entry.key === "luCorpUiMode"), false);
  for (const audience of ["player", "debug"]) {
    const seams = { config: fakeConfig({}) };
    const read = feature.readFeatureSettings(seams, audience);
    assert.equal(read.settings.some((entry) => entry.id === "luCorpUiMode"), false, audience);
    const answer = feature.applyFeatureSettings(seams, { expectedRevision: read.revision, changes: { luCorpUiMode: "ours" } }, audience);
    assert.equal(answer.body.ok, false);
    assert.match(answer.body.refused[0].error, /Not a setting offered here/, audience);
  }
  const definition = config.getConfigDefinitions().find((entry) => entry.key === "luCorpUiMode");
  assert.deepEqual(definition.allowedValues, ["tokeiito", "ours"]);
  assert.equal(definition.defaultValue, "tokeiito");
});
