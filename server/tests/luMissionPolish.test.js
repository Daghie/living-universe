"use strict";

// b28 mission polish (owner play-test of the Sobaseki sample, 18 Nov 2026): every LU mission title starts
// with "LU - " wherever the player sees it, and a mining mission's site holds exactly the ore it asks for.
// Pure data checks over the shells and the committed sample data; no world.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");

const shells = require("../src/_secondary/luMissions/shells");
const data = require("../src/_secondary/luMissionSample/data.json");

test("supply and courier shells are titled 'LU - ...'", () => {
  assert.equal(shells.LU_TITLE_PREFIX, "LU - ");
  for (const shell of [shells.SHORTAGE_DELIVERY_SHELL, shells.FREIGHT_COURIER_SHELL]) {
    assert.match(shell.localizedName.text, /^LU - \S/, shell.missionID);
  }
  assert.equal(shells.luTitle("Station Supply Shortage"), "LU - Station Supply Shortage");
  assert.equal(shells.luTitle("LU - Station Supply Shortage"), "LU - Station Supply Shortage", "never twice");
});

test("every sample mission and both sample site templates are titled 'LU - ...'", () => {
  assert.equal(data.missions.length, 3);
  for (const mission of data.missions) assert.match(mission.localizedName.text, /^LU - \S/, mission.missionID);
  for (const template of Object.values(data.templates)) {
    for (const field of ["title", "name", "resolvedName"]) assert.match(template[field], /^LU - \S/, `${template.templateID} ${field}`);
  }
  assert.match(data.templates["lu-missions:sample-mining-1"].populationHints.missionName, /^LU - \S/);
});

test("Navy Survey Claim: the rock holds exactly the ore the mission asks for (stock: rock = objective)", () => {
  const mission = data.missions.find(row => row.missionID === 910000002);
  const template = data.templates["lu-missions:sample-mining-1"];
  const wanted = mission.killMission.objectiveQuantity;
  const rocks = template.populationHints.miningRocks.filter(rock => rock.typeID === mission.killMission.objectiveTypeID);
  assert.equal(rocks.reduce((sum, rock) => sum + rock.quantity, 0), wanted, "no ore is left over");
  assert.equal(template.populationHints.objectiveQuantity, wanted);
  assert.equal(template.missionResource.objectiveQuantity, wanted);
  assert.equal(template.populationHints.miningRocks.length, rocks.length, "no other ore in the pocket");
});

test("the committed data.json is what the build tool writes (regenerated, not hand-edited)", () => {
  const { execFileSync } = require("node:child_process");
  const path = require("node:path");
  const fs = require("node:fs");
  const os = require("node:os");
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "lu-sample-")), "data.json");
  execFileSync(process.execPath, [path.join(__dirname, "../../tools/lu-mission-sample/buildSampleData.js"), "--out", out]);
  assert.deepEqual(JSON.parse(fs.readFileSync(out, "utf8")), data);
});

// Item 2: the combat sample was barren (no props). It now carries the stock "The Guristas Spies" (L1
// security mission 875) dressing in its post room, the dungeon it is laid out after, and a little debris in
// the entry room, every piece placed exactly and kept clear of the acceleration gate.
test("the combat sample site carries the Guristas Spies dressing, clear of the gate", () => {
  const template = data.templates["lu-missions:sample-combat-1"];
  const props = template.populationHints.environmentProps;
  const rooms = new Set(template.siteSceneProfile.roomProfiles.map(room => room.roomKey));
  const byRoom = room => props.filter(prop => prop.roomKey === room);
  assert.ok(byRoom("room:lu-post").length >= 10, `${byRoom("room:lu-post").length} props in the post`);
  assert.ok(byRoom("room:lu-entry").length >= 2, "a little debris at the warp-in");
  assert.ok(props.some(prop => prop.typeID === 16796), "the Guristas Bunker");
  const gate = template.siteSceneProfile.gateProfiles[0];
  for (const prop of props) {
    assert.ok(rooms.has(prop.roomKey), `${prop.key}: ${prop.roomKey}`);
    assert.equal(prop.exact, true, `${prop.key} is placed, not scattered`);
    assert.ok(prop.typeID > 0 && prop.positionOffset, prop.key);
    if (prop.roomKey !== gate.roomKey) continue;
    const d = Math.hypot(prop.positionOffset.x - gate.positionOffset.x, prop.positionOffset.y - gate.positionOffset.y,
      prop.positionOffset.z - gate.positionOffset.z);
    assert.ok(d >= 5000, `${prop.key} is ${Math.round(d)} m from the gate`);
  }
});
