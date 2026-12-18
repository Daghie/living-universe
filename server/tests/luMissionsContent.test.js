"use strict";

// Mission builder v1 (#565), review change B: every LU mission and generated site template is registered
// at boot whatever the mission switches say, and a fault in one catalog or generator never takes the
// others down. An accepted LU kill or mining mission whose content ID and template both stop resolving
// is purged by the stock startup reconcile, so registration must not depend on any switch.
// Design: internal-docs/reviewers/missions/DESIGN-mission-builder-v1-20261118.md section 12 B.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkReferenceData();
const needsReference = {
  skip: reference.available && reference.linked.includes("missionAuthority")
    ? false
    : reference.reason || "mission reference table absent",
};

const missionAuthority = require("../src/services/agent/missionAuthority");
const dungeonAuthority = require("../src/services/dungeon/dungeonAuthority");
const runtime = require("../src/services/agent/agentMissionRuntime");
const config = require("../src/config");
const shells = require("../src/_secondary/luMissions/shells");
const content = require("../src/_secondary/luMissions/content");
const templateRegistry = require("../src/_secondary/luMissions/templateRegistry");
const { createLuMissionFramework, SHELL_SOURCE } = require("../src/_secondary/luMissions/framework");

const COMBAT_TEMPLATE_ID = "lu-missions:gen:combat:0:guristas:1";
const COMBAT_CONTENT_ID = 910200001;

function quietLog() {
  const lines = { warn: [], info: [] };
  return { lines, warn: (line) => lines.warn.push(line), info: (line) => lines.info.push(line) };
}

function combatShell() {
  return { ...shells.SHORTAGE_DELIVERY_SHELL, missionID: COMBAT_CONTENT_ID, missionKind: "encounter",
    missionTemplateID: COMBAT_TEMPLATE_ID };
}

function combatKind({ fileText = "{\"rows\":[1]}", shellsThrow = false } = {}) {
  return {
    kind: "combat",
    file: "combat.json",
    shells: (catalog) => {
      if (shellsThrow) throw new Error("bad shell row");
      return catalog.rows.length ? [combatShell()] : [];
    },
    templateSource: () => (parsed) => ({ templateID: `lu-missions:gen:combat:${parsed.design}:${parsed.factionKey}:${parsed.level}`,
      siteFamily: "mission", siteKind: "combat", populationHints: { encounters: [] } }),
    _fileText: fileText,
  };
}

function miningKind() {
  return {
    kind: "mining",
    file: "mining.json",
    shells: () => [{ ...shells.SHORTAGE_DELIVERY_SHELL, missionID: 910300011, missionKind: "mining",
      missionTemplateID: "lu-missions:gen:mining:1:1" }],
    templateSource: () => (parsed) => ({ templateID: `lu-missions:gen:mining:${parsed.template}:${parsed.level}`,
      siteFamily: "mission", siteKind: "mining", populationHints: {} }),
    _fileText: "{}",
  };
}

function register(kinds, log = quietLog()) {
  const files = Object.fromEntries(kinds.filter((kind) => kind.file).map((kind) => [kind.file, kind._fileText]));
  return content.registerContent({
    missionAuthority,
    templateRegistry,
    kinds,
    readCatalog: (file) => {
      if (!(file in files)) throw Object.assign(new Error(`ENOENT ${file}`), { code: "ENOENT" });
      return JSON.parse(files[file]);
    },
    log,
  });
}

function cleanup() {
  missionAuthority.registerExternalMissions([], {}, SHELL_SOURCE);
  templateRegistry._testing.reset();
}

test("B1 the core shells register with every mission switch off", needsReference, (t) => {
  t.after(cleanup);
  const saved = config.luMissionsFrameworkEnabled;
  t.after(() => { config.luMissionsFrameworkEnabled = saved; });
  config.luMissionsFrameworkEnabled = false;
  const result = register(content.coreKinds());
  assert.deepEqual(result.accepted.sort(), [shells.SHELL_IDS.SHORTAGE_DELIVERY, shells.SHELL_IDS.FREIGHT_COURIER].sort());
  assert.ok(missionAuthority.getMissionByID(shells.SHELL_IDS.SHORTAGE_DELIVERY));
  assert.ok(missionAuthority.getMissionByID(shells.SHELL_IDS.FREIGHT_COURIER));
});

test("B2 a generator's shells and site templates resolve with its switch off (no switch is read)", needsReference, (t) => {
  t.after(cleanup);
  const result = register([...content.coreKinds(), combatKind()]);
  assert.ok(result.accepted.includes(COMBAT_CONTENT_ID));
  assert.ok(missionAuthority.getMissionByID(COMBAT_CONTENT_ID), "content ID resolves");
  const template = dungeonAuthority.getTemplateByID(COMBAT_TEMPLATE_ID);
  assert.ok(template && template.siteFamily === "mission", "site template resolves through stock");
});

test("B3 a corrupt catalog file loses only its own kind; one WARN; the others resolve", needsReference, (t) => {
  t.after(cleanup);
  const log = quietLog();
  const result = register([...content.coreKinds(), combatKind({ fileText: "{not json" }), miningKind()], log);
  assert.equal(missionAuthority.getMissionByID(COMBAT_CONTENT_ID), null);
  assert.ok(missionAuthority.getMissionByID(910300011), "mining still registered");
  assert.ok(dungeonAuthority.getTemplateByID("lu-missions:gen:mining:1:1"), "mining template still served");
  assert.ok(missionAuthority.getMissionByID(shells.SHELL_IDS.SHORTAGE_DELIVERY), "core shells still registered");
  assert.deepEqual(result.faults, ["combat"]);
  assert.equal(log.lines.warn.length, 1);
  assert.match(log.lines.warn[0], /\[LuMissions\] content combat not registered/);
});

test("B4 a throwing shell builder loses only its own kind", needsReference, (t) => {
  t.after(cleanup);
  const result = register([...content.coreKinds(), combatKind({ shellsThrow: true }), miningKind()], quietLog());
  assert.deepEqual(result.faults, ["combat"]);
  assert.ok(missionAuthority.getMissionByID(910300011));
  assert.equal(dungeonAuthority.getTemplateByID(COMBAT_TEMPLATE_ID), null, "a faulted kind installs no template source");
});

test("B5 a missing catalog file is not a fault (the kind simply has no content yet)", needsReference, (t) => {
  t.after(cleanup);
  const log = quietLog();
  const kind = combatKind();
  const result = content.registerContent({ missionAuthority, templateRegistry, kinds: [...content.coreKinds(), kind],
    readCatalog: () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); }, log });
  assert.deepEqual(result.faults, []);
  assert.deepEqual(result.missing, ["combat"]);
  assert.equal(log.lines.warn.length, 0);
});

test("B6 one registration call for the whole LU list (one cache drop)", needsReference, (t) => {
  t.after(cleanup);
  const original = missionAuthority.registerExternalMissions;
  let calls = 0;
  missionAuthority.registerExternalMissions = (...args) => { calls += 1; return original(...args); };
  try {
    register([...content.coreKinds(), combatKind(), miningKind()]);
  } finally {
    missionAuthority.registerExternalMissions = original;
  }
  assert.equal(calls, 1);
});

test("B7 the framework no longer registers or drops shells when the content step owns them", needsReference, (t) => {
  t.after(cleanup);
  register(content.coreKinds());
  const original = missionAuthority.registerExternalMissions;
  let calls = 0;
  missionAuthority.registerExternalMissions = (...args) => { calls += 1; return original(...args); };
  const framework = createLuMissionFramework({ missionRuntime: runtime, missionAuthority, registerShells: false });
  try {
    framework.install();
    framework.uninstall();
  } finally {
    missionAuthority.registerExternalMissions = original;
  }
  assert.equal(calls, 0);
  assert.ok(missionAuthority.getMissionByID(shells.SHELL_IDS.SHORTAGE_DELIVERY), "shells survive the framework stopping");
});

test("B8 the content service always runs (enabled whatever the switches) and registers the core shells", needsReference, (t) => {
  t.after(cleanup);
  const service = require("../src/_secondary/luMissionsContent/server");
  const saved = config.luMissionsFrameworkEnabled;
  t.after(() => { config.luMissionsFrameworkEnabled = saved; });
  config.luMissionsFrameworkEnabled = false;
  assert.equal(service.enabled, true);
  const result = service.exec();
  assert.ok(result.accepted.includes(shells.SHELL_IDS.SHORTAGE_DELIVERY));
  assert.ok(missionAuthority.getMissionByID(shells.SHELL_IDS.FREIGHT_COURIER));
});
