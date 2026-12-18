"use strict";

// Who owns a pilot, and the two source-level facts that make the answer single-valued.
//
// The played world once held four single-pilot flights claiming four actors that all
// named a fifth, four-ship pirate flight instead. Reconcile now refuses that shape --
// `livingUniverseGenesis.test.js` pins the refusal, and the case beside it pins that
// neither writer can produce the shape in the first place. Both of those are behaviour
// tests over the planners.
//
// This file is the source guard under them, and it exists because the behaviour tests
// cannot see what makes them true. A flight's `actorIDs` and each actor's `flightID`
// are the same fact written from two ends, and they stay consistent only because both
// ends are written once, together, at mint, and never assigned again. Add a fifth
// assignment anywhere and every case above still passes -- the planners keep emitting
// consistent states -- while the runtime quietly gains the ability to pull them apart.
//
// Fast lane: it reads files and loads nothing.

require("./helpers/testEnv")({ isolate: false });

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const RUNTIME = "server/src/space/npc/ambientTraffic/livingUniverseRuntime.js";

function assignmentSites(source, pattern) {
  return source
    .split("\n")
    .map((line, index) => [index + 1, line.trim()])
    .filter(([, line]) => !line.startsWith("//") && pattern.test(line));
}

test("a flight's actor list is only ever built at mint", () => {
  const source = fs.readFileSync(path.join(repoRoot, RUNTIME), "utf8");
  // The two mint loops each build a local `actorIDs` array and push into it:
  // buildPopulationPlan, and reconcile's mint pass. Nothing else may.
  const sites = assignmentSites(source, /(\.actorIDs\s*=|\bactorIDs\.(push|splice|pop|shift|unshift)\s*\()/);
  assert.equal(
    sites.length,
    2,
    `${RUNTIME} builds a flight's actor list at ${sites.length} sites, expected the 2 mint ` +
      `loops: ${JSON.stringify(sites)}. A flight whose actor list changes after mint can end up ` +
      "claiming an actor that names a different flight, which is the corruption the reconcile " +
      "guard survives rather than prevents.",
  );
});

test("an actor's flight is only ever assigned at mint", () => {
  const source = fs.readFileSync(path.join(repoRoot, RUNTIME), "utf8");
  // Inside the two mint loops the actor record is built as an object literal with
  // `flightID,` in it, so a later `x.flightID =` anywhere is the thing to catch.
  const sites = assignmentSites(source, /\.flightID\s*=[^=]/);
  assert.deepEqual(
    sites,
    [],
    `${RUNTIME} reassigns an actor's flightID. The back-reference is what lets reconcile tell ` +
      "the rightful claimant from the impostor; if it can be rewritten, it stops being evidence.",
  );
});

test("the flight-only persistence mark is never used where the actor list changes", () => {
  const source = fs.readFileSync(path.join(repoRoot, RUNTIME), "utf8");
  // Actors and flights are separate row groups in the split snapshot, so a flight row
  // can be persisted without its actor rows. `markFlightDirty(flight, { actors: false })`
  // is the switch that does it, and it is correct only for scalar fields. Every current
  // caller changes a reservation ID, a combat pin, a hunt window or lastError.
  const marks = assignmentSites(source, /markFlightDirty\([^)]*actors:\s*false/);
  assert.ok(marks.length > 0, "the flight-only mark should still exist; update this guard if it went");
  for (const [line] of marks) {
    // The mutation a flight-only mark accompanies is on the lines just above it.
    const window = source.split("\n").slice(Math.max(0, line - 6), line).join("\n");
    assert.ok(
      !/\.actorIDs\s*=|actorIDs\.(push|splice|pop|shift|unshift)\s*\(/.test(window),
      `${RUNTIME}:${line} skips the actor rows while the actor list changed. That persists a ` +
        "flight's new claim against the previous run's actor rows, which is exactly a flight " +
        "claiming actors that name somebody else.",
    );
  }
});
