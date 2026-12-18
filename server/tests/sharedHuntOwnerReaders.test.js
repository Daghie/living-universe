"use strict";
// b22 B5 item 4, Test Orch addition 8b: EVERY reader of a journey ownerID (grep census, file:line) must still parse a ':small:' tag.
// The tag is a suffix on ids minted while a SMALL lease is live: "pirate-hunt:<flight>:<ms>:small:" and "protection:call:<epoch>:<id>:small:".
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { homeReportExempt } = require("../src/space/npc/ambientTraffic/hunterReportRelay");
const { PREFIX } = require("../src/_secondary/livingCombatPilots/callManager");

const SRC = path.join(__dirname, "../src");
const CALL = "protection:call:ab12cd:call-7", CALL_SMALL = CALL + ":small:";
const HUNT = "pirate-hunt:flight-9:123456", HUNT_SMALL = HUNT + ":small:";
const read = rel => fs.readFileSync(path.join(SRC, rel), "utf8");

// The census: each journey-ownerID string reader, with the exact source line it must still contain and the check it implies.
const READERS = [
  ["space/npc/ambientTraffic/livingMissionJourney.js", 'String(flight.missionJourney?.ownerID || "").startsWith(CALL_OWNER)', id => id.startsWith("protection:call:")],
  ["space/npc/ambientTraffic/hunterReportRelay.js", 'String(flight?.missionJourney?.ownerID || "").startsWith("protection:call:")', id => id.startsWith("protection:call:")],
  ["space/npc/ambientTraffic/livingFlightAssignments.js", 'String(flight.missionJourney.ownerID || "").startsWith("LUC-")', id => !id.startsWith("LUC-")],
  ["space/npc/ambientTraffic/livingProtection.js", 'String(f.missionJourney.ownerID).startsWith("protection:")', id => id.startsWith("protection:")],
  ["space/npc/ambientTraffic/livingProtection.js", 'journey?.ownerID?.startsWith("protection:") && !owners.has(journey.ownerID)', id => id.startsWith("protection:")],
  ["_secondary/luMonitor/server.js", 'owner.startsWith("protection:") ? owner.split(":")[1] || null : null', id => id.split(":")[1] === "call"],
  ["_secondary/livingCombatPilots/callEngine.js", '!String(f.missionJourney?.ownerID || "").startsWith(PREFIX)', id => id.startsWith(PREFIX)],
  ["_secondary/livingCombatPilots/callManager.js", 'isCallOwner: ownerID => String(ownerID || "").startsWith(PREFIX)', id => id.startsWith(PREFIX)],
];

test("8b census: every journey-ownerID string reader still exists at the listed place (a new reader fails this row)", () => {
  for (const [file, needle] of READERS) assert.ok(read(file).includes(needle), `${file}: ${needle}`);
  // the full grep census of journey ownerID string operations in src/ (no other reader may appear unreviewed)
  const known = new Set(READERS.map(r => r[0]));
  known.add("space/npc/ambientTraffic/livingUniverseRuntime.js"); known.add("space/npc/ambientTraffic/livingCapsuleerGroups.js");
  const hits = [];
  const walk = dir => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p); else if (/ambientTraffic|livingCombatPilots|luMonitor/.test(p) && p.endsWith(".js")) {
      const rel = path.relative(SRC, p).split(path.sep).join("/");
      if (/missionJourney\??\.ownerID[^;\n]*\.(startsWith|endsWith|split|indexOf|lastIndexOf|slice|match)\(|journey\??\.ownerID\??\.(startsWith|endsWith|split)\(/.test(fs.readFileSync(p, "utf8"))) hits.push(rel); } } };
  walk(SRC);
  for (const rel of hits) assert.ok(known.has(rel), `unreviewed journey ownerID reader: ${rel}`);
});

for (const [label, id] of [["call", CALL_SMALL], ["hunt", HUNT_SMALL]]) {
  test(`8b every reader parses a ':small:' ${label} owner exactly as the untagged one`, () => {
    for (const [file, , parses] of READERS) {
      const plain = label === "call" ? CALL : HUNT;
      assert.equal(parses(id), parses(plain), `${file} (${id})`);
    }
  });
}

test("8b the unit-reachable readers: homeReportExempt and isCallOwner treat a SMALL call wing like a native one", () => {
  const wing = ownerID => ({ missionJourney: { ownerID } });
  assert.equal(homeReportExempt(wing(CALL)), true);
  assert.equal(homeReportExempt(wing(CALL_SMALL)), true);
  assert.equal(homeReportExempt(wing(HUNT_SMALL)), false, "a hunt owner is not a call owner, tagged or not");
  assert.equal(CALL_SMALL.startsWith(PREFIX), true);
});

test("8b the lastIndexOf(':') reader in livingUniverseRuntime only runs for escort journeys (a SMALL hunt/call owner never reaches it)", () => {
  const src = read("space/npc/ambientTraffic/livingUniverseRuntime.js");
  const at = src.indexOf('ownerID.slice("protection:".length, ownerID.lastIndexOf(":"))');
  assert.ok(at > 0);
  const guard = src.slice(Math.max(0, at - 700), at);
  assert.match(guard, /journey\.kind === "traffic_escort" \|\| journey\.kind === "shipment_escort"/);
  assert.match(guard, /!ownerID\.startsWith\("protection:mark:"\)/);
  // call wings fly kind security_response (callEngine KIND), never an escort kind
  assert.equal(require("../src/_secondary/livingCombatPilots/callEngine").KIND, "security_response");
});

test("8b MUTANT target: a tag put in front of the owner breaks the prefix readers (this row goes RED if the tag is moved)", () => {
  const bad = ":small:" + CALL;
  assert.equal(bad.startsWith(PREFIX), false);
  const file = fs.readFileSync(path.join(SRC, "_secondary/livingCombatPilots/callManager.js"), "utf8");
  assert.match(file, /\$\{PREFIX\}\$\{epoch\}:\$\{id\}\$\{smallLeased \? SMALL_TAG : ""\}/, "the tag is a suffix after the call id");
  const coord = fs.readFileSync(path.join(SRC, "space/npc/ambientTraffic/pirateHuntCoordinator.js"), "utf8");
  assert.match(coord, /`pirate-hunt:\$\{leader\.flightID\}:\$\{now\}\$\{verdict && verdict\.mode === "small" \? SMALL_TAG : ""\}`/);
});
