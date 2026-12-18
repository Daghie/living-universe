"use strict";

// The fleet state line.
//
// Two 130-hull duels were read end to end off the log and neither could say
// whether logi repped the called ship or whether the FC was last standing,
// because the fleet layer printed nothing about its own decisions -- fifteen
// `[AllianceAI]` lines in eight minutes, all of them about fleets launching.
//
// What has to hold:
//
//   the commander is named, which is the whole of what ticket 001 was missing
//   the call is named, which is what ticket 002 cross-references against rep=
//   a logi fleet says what it is repping and how much landed
//   a fleet with no logi and no tackle carries neither set of fields
//   the line is one greppable token per field, whatever the label looks like
//   the interval gate lets a fleet's first line through and throttles the rest

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const telemetry = require(path.join(
  repoRoot,
  "server/src/_secondary/allianceAi/fleetTelemetry",
));

const SCENE = "solar-system:30000197";

function lineFor(overrides = {}) {
  return telemetry.describeFleetState({
    sceneKey: SCENE,
    label: "AMRR battleship snipers",
    sideIndex: 0,
    shipClass: "battleship",
    role: "sniper",
    phase: "engaged",
    fcEntityID: 1002,
    fcAlive: true,
    aliveCount: 20,
    targetEntityID: 2041,
    ...overrides,
  });
}

// A log line is read with grep and awk, so every field has to be one token and
// the field count has to be stable for a given fleet shape.
function fieldsOf(line) {
  const [tag, ...rest] = line.split(" ");
  assert.equal(tag, "[FleetState]");
  return Object.fromEntries(rest.map((field) => {
    const index = field.indexOf("=");
    return [field.slice(0, index), field.slice(index + 1)];
  }));
}

// ---------------------------------------------------------------------------
// What the line says
// ---------------------------------------------------------------------------

test("the line names the fleet, its commander and its call", () => {
  const fields = fieldsOf(lineFor());
  assert.equal(fields.scene, SCENE);
  assert.equal(fields.side, "0");
  assert.equal(fields.class, "battleship");
  assert.equal(fields.role, "sniper");
  assert.equal(fields.phase, "engaged");
  // Ticket 001: the FC's entity ID, so a reader can find it in `[FightLoss]`.
  assert.equal(fields.fc, "1002");
  assert.equal(fields.fcAlive, "yes");
  assert.equal(fields.alive, "20");
  // Ticket 002: the primary, cross-referenced against the enemy's `rep=`.
  assert.equal(fields.call, "2041");
});

test("a label with spaces in it stays one field", () => {
  // "AMRR battleship snipers" would otherwise split into three fields and
  // shunt every field after it one place along.
  const fields = fieldsOf(lineFor());
  assert.equal(fields.fleet, "AMRR-battleship-snipers");
});

test("a dead commander and a fleet with no call say so rather than printing zero", () => {
  const fields = fieldsOf(lineFor({ fcAlive: false, targetEntityID: 0, fcEntityID: 0 }));
  assert.equal(fields.fcAlive, "no");
  // `0` would read as an entity ID and an empty value would read as a broken
  // line, so both are the word.
  assert.equal(fields.call, "none");
  assert.equal(fields.fc, "none");
});

test("a logi fleet says what it is repping and how much landed", () => {
  const fields = fieldsOf(lineFor({
    label: "AMRR cruiser logi",
    shipClass: "cruiser",
    role: "logi",
    aliveCount: 10,
    logi: {
      count: 10,
      targetEntityID: 2041,
      applied: { amount: 4820.7, cycles: 37, reppers: 8 },
    },
  }));
  assert.equal(fields.logi, "10");
  assert.equal(fields.rep, "2041");
  // Rounded: nobody wants the decimals of a five-second repair total.
  assert.equal(fields.repApplied, "4821");
  assert.equal(fields.repCycles, "37");
  assert.equal(fields.repHulls, "8");
});

test("a logi fleet that repaired nothing is distinguishable from one that did", () => {
  // This is the whole question the assistance lane's tick cost could not
  // answer: a lane sweeping candidates and finding none looked identical to a
  // lane holding the battle line up.
  const idle = fieldsOf(lineFor({
    role: "logi",
    logi: { count: 10, targetEntityID: 0, applied: { amount: 0, cycles: 0, reppers: 0 } },
  }));
  assert.equal(idle.rep, "none");
  assert.equal(idle.repApplied, "0");
  assert.equal(idle.repCycles, "0");

  const working = fieldsOf(lineFor({
    role: "logi",
    logi: { count: 10, targetEntityID: 2041, applied: { amount: 900, cycles: 12, reppers: 6 } },
  }));
  assert.equal(working.repApplied, "900");
  assert.equal(working.repCycles, "12");
});

test("a tackle fleet says how many claims it is holding", () => {
  const fields = fieldsOf(lineFor({
    label: "AMRR frigate tackle",
    role: "tackle",
    tackle: { tacklerCount: 10, claimCount: 7 },
  }));
  assert.equal(fields.tacklers, "10");
  assert.equal(fields.claims, "7");
});

test("a fleet with neither logi nor tackle carries neither set of fields", () => {
  // A twelve-fleet grid would otherwise print `rep=none claims=0` on every
  // line of it, and the fields that are there would be harder to see.
  const fields = fieldsOf(lineFor());
  assert.ok(!("rep" in fields));
  assert.ok(!("repApplied" in fields));
  assert.ok(!("claims" in fields));
  assert.ok(!("tacklers" in fields));
});

test("a line built from nothing at all is still a readable line", () => {
  const fields = fieldsOf(telemetry.describeFleetState());
  assert.equal(fields.scene, "unknown");
  assert.equal(fields.fleet, "unknown");
  assert.equal(fields.fc, "none");
  assert.equal(fields.call, "none");
  assert.equal(fields.alive, "0");
});

// ---------------------------------------------------------------------------
// How often it says it
// ---------------------------------------------------------------------------

test("a fleet that has never printed a line is always due one", () => {
  // Otherwise a fleet that engages and dies inside one interval never says
  // what it was doing.
  assert.equal(telemetry.isStateLineDue(0, 0), true);
  assert.equal(telemetry.isStateLineDue(0, 1_000_000), true);
});

test("the interval throttles a fleet to one line per window", () => {
  const interval = telemetry.FLEET_STATE_INTERVAL_MS;
  assert.equal(telemetry.isStateLineDue(10_000, 10_000 + interval - 1), false);
  assert.equal(telemetry.isStateLineDue(10_000, 10_000 + interval), true);
  assert.equal(telemetry.isStateLineDue(10_000, 10_000 + interval + 1), true);
});

test("the interval is loose enough to leave the log readable", () => {
  // 15 `[AllianceAI]` lines in eight minutes was the budget this had to fit
  // inside. Ten fleets at this interval is 12 lines a minute.
  assert.ok(telemetry.FLEET_STATE_INTERVAL_MS >= 5_000);
});
