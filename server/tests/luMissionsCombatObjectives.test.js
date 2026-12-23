"use strict";

// a combat mission says what has to die, in its text and on arrival at the site.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const referenceData = require("./helpers/referenceData");
const reference = referenceData.linkReferenceData();
const { createReferences } = require("../../tools/lu-mission-builder/references");
const combatCatalog = require("../src/_secondary/luMissions/combatCatalog");
const notices = require("../src/_secondary/luMissions/combatObjectiveNotices");
const combat = require("../src/_secondary/luMissions/generated/combat.json");
const global = require("../src/_secondary/luMissions/generated/combat-global.json");

const needsReference = { skip: reference.available === false ? reference.reason || "no reference data" : false };
const KEYS = ["messages.mission.offered.agentsays", "messages.mission.briefing", "messages.root.missioninprogress.agentsays"];

test("every combat mission opens its text with what has to die", () => {
  for (const catalog of [combat, global]) {
    for (const row of catalog.missions) {
      const shell = combatCatalog.buildShell(catalog, row);
      const want = row.job === "destroy" ? `Destroy the ${row.target.label}.`
        : row.job === "recover" ? /^Retrieve the [^.<]+\./
          : "Destroy all enemies.";
      for (const key of KEYS) {
        const line = shell.localizedMessages[key].text;
        assert.ok(typeof want === "string" ? line.startsWith(want) : want.test(line), `${row.contentID} ${key}: ${line.slice(0, 90)}`);
      }
    }
  }
});

test("the recover item names match the item data, and every recover job's item is listed", needsReference, () => {
  const references = createReferences();
  for (const [typeID, name] of Object.entries(combatCatalog.RECOVER_ITEM_NAMES)) {
    assert.equal(references.typeOf(Number(typeID)).name, name, typeID);
  }
  for (const row of [...combat.missions, ...global.missions]) {
    if (row.job === "recover") assert.ok(combatCatalog.RECOVER_ITEM_NAMES[row.itemTypeID], `${row.contentID}: ${row.itemTypeID}`);
  }
});

test("landing at the site of an accepted combat mission shows its objective; elsewhere or for other missions, nothing", () => {
  const handlers = [];
  const shown = [];
  let missions = [{ contentID: 910400153, instanceID: 7 }];
  const service = notices.createCombatObjectiveNotices({
    events: { on: (name, fn) => { handlers.push([name, fn]); return () => handlers.splice(0); } },
    objectiveOf: notices.objectiveLookup(),
    missions: () => missions,
    atSite: (ship, instanceID) => instanceID === 7 && ship.position.x === 0,
    notify: (session, text) => shown.push(text),
  });
  service.attach();
  assert.deepEqual(handlers.map(([name]) => name), ["playerLandedOnGrid"]);
  const land = (x) => handlers[0][1]({ session: { characterID: 1 }, position: { x, y: 0, z: 0 } }, 30000142);
  land(1e9);
  assert.deepEqual(shown, []);
  land(0);
  assert.deepEqual(shown, ["Destroy the Radio Telescope."]);
  missions = [{ contentID: 14118, instanceID: 7 }];
  land(0);
  assert.equal(shown.length, 1, "not an LU combat mission");
  service.stop();
  assert.equal(handlers.length, 0);
});

test("MW12 with two accepted sites in range, the line is the one whose site is nearest, once", () => {
  const lines = { 1: "Far mission.", 2: "Near mission." };
  const handlers = [];
  const shown = [];
  const scene = { staticEntities: [
    { dungeonSiteInstanceID: 11, position: { x: 200_000, y: 0, z: 0 } },
    { dungeonSiteInstanceID: 22, position: { x: 250_000, y: 0, z: 0 } },
    { dungeonSiteInstanceID: 22, position: { x: 5_000, y: 0, z: 0 } },
  ] };
  const ports = notices.createEnginePorts({ engine: { livingPilotEvents: null, space: { getSceneForSession: () => scene } },
    log: { warn() {} } });
  const service = notices.createCombatObjectiveNotices({
    ...ports,
    events: { on: (name, fn) => { handlers.push(fn); return () => {}; } },
    objectiveOf: (contentID) => lines[contentID] || null,
    missions: () => [{ contentID: 1, instanceID: 11 }, { contentID: 2, instanceID: 22 }],
    notify: (session, text) => shown.push(text),
  });
  service.attach();
  handlers[0]({ session: { characterID: 1 }, position: { x: 0, y: 0, z: 0 } });
  assert.deepEqual(shown, ["Near mission."]);
});
