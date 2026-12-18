"use strict";

// A test that switches a subsystem off in its own config and then asserts a
// non-zero result out of that subsystem is always wrong, and nothing catches it
// on the branch that writes it.
//
// It arrived as a clean auto-merge on 2026-09-08. `fix/piracy-camp-combat-hold`
// added `livingUniverseCorporationStockEnabled: false` to a journey test's
// runtime config so the respawn path could run without the supply layer refusing
// a hull; `feat/traffic-based-patrols` added
// `assert.equal(runtime.machines.ensureCorporationStockGenesis(state, now).issued, 2)`
// a dozen lines below it. Neither line touches the other, so git took both, and
// the merged file asserted that a switched-off subsystem had issued two hulls.
// The world lane failed on `0 !== 2` twenty minutes later, on a merge that had
// written neither line.
//
// The class is mechanically detectable, which is the only reason this file
// exists. A gated reader returns a documented quiet value when its gate is off --
// subsystemGates.js rule 2 -- so "the expected value in this assertion is not the
// quiet one" is a decidable question about the source text, and it is decided
// here rather than by whoever merges next.
//
// WHAT IT DOES NOT DO. It does not resolve the config a test actually runs
// under: that would mean executing every test file, which is the lane it is
// guarding. It reads the config literals in the file and the gated readers the
// file calls, so its unit is the file rather than the case. A file that turns a
// gate off for one case and asserts a live result in another is a false positive,
// and the escape hatch is the marker below rather than a change here -- a file
// like that is worth a human's second look even when it is right.
//
// ADDING A READER. Only functions whose gated return is documented belong in
// GATED_READERS, with the quiet value written out. A function whose off-path
// return is "whatever it happens to do" cannot be checked and must not be listed:
// a wrong entry here fails a correct test, which is the one thing worse than the
// merge it prevents.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const repoRoot = path.join(__dirname, "..", "..");
const { GATES, gatesOf } = require(path.join(repoRoot, "server/src/config/subsystemGates"));

const TESTS_DIR = __dirname;
const SELF = path.basename(__filename);

// A case that means to assert the quiet result of a switched-off subsystem, or
// that turns a gate off in one case and not another, says so on the line above.
const OPT_OUT = /gated-assertion:\s*intentional/;

// Each entry: the gate whose "off" makes this function go quiet, and every
// literal its quiet return is made of. Both are read out of the function body,
// not guessed.
//
//   ensureCorporationStockGenesis  livingUniverseRuntime.js: with the gate off it
//                                  returns { granted: 0, issued: 0, deficits: 0,
//                                  rows: 0 } before touching the ledger.
//   drawHullForActor               the same gate, and its quiet answer is the
//                                  string "refused" -- `if (!actor ||
//                                  !isCorporationStockEnabled()) return "refused"`.
const GATED_READERS = Object.freeze({
  ensureCorporationStockGenesis: Object.freeze({
    gate: "livingUniverse.corporationStock",
    quiet: Object.freeze(["0"]),
  }),
  drawHullForActor: Object.freeze({
    gate: "livingUniverse.corporationStock",
    quiet: Object.freeze(['"refused"']),
  }),
});

const KEY_TO_GATE_ID = new Map(
  Object.entries(GATES).map(([id, gate]) => [gate.key, id]),
);

// The assert forms whose expected value is a literal this check can read. An
// `assert.ok` has no expected argument at all: asserting the truthiness of a
// gated result is the claim, so the call itself is the evidence.
const COMPARISONS = new Set(["equal", "strictEqual", "deepEqual", "deepStrictEqual", "notEqual"]);

function literalsIn(text) {
  const found = text.match(/"[^"]*"|'[^']*'|\b\d[\d_]*\b|\btrue\b|\bfalse\b/g) || [];
  return found.map((token) => (
    token.startsWith("'") ? `"${token.slice(1, -1)}"` : token.replace(/_/g, "")
  ));
}

// The index just past the `)` that closes the `(` at `open`. Quote-aware,
// because an argument may carry a parenthesis inside a string.
function matchingParen(source, open) {
  let depth = 0;
  let quote = null;
  for (let i = open; i < source.length; i += 1) {
    const char = source[i];
    if (quote) {
      if (char === "\\") i += 1;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") quote = char;
    else if (char === "(") depth += 1;
    else if (char === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

// Top-level commas only, so an argument that is an object literal or a nested
// call stays in one piece.
function splitArguments(text) {
  const parts = [];
  let depth = 0;
  let quote = null;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (quote) {
      if (char === "\\") i += 1;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") quote = char;
    else if ("([{".includes(char)) depth += 1;
    else if (")]}".includes(char)) depth -= 1;
    else if (char === "," && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts.map((part) => part.trim());
}

// The `assert.<method>(` that encloses `index`, or null when the call is not
// inside one -- a bare call with no assertion on it claims nothing.
function enclosingAssertion(source, index) {
  const pattern = /\bassert\.(\w+)\s*\(/g;
  let match;
  let best = null;
  while ((match = pattern.exec(source)) !== null) {
    const open = match.index + match[0].length - 1;
    if (open > index) break;
    const close = matchingParen(source, open);
    if (close > index) best = { method: match[1], open, close };
  }
  return best;
}

function lineOf(source, index) {
  return source.slice(0, index).split("\n").length;
}

// Every gate key this file switches off in a config literal, with the line that
// did it. `key: false` is the only shape the tree uses -- testEnv sets the rest
// through the environment, and those are the tree's defaults rather than one
// test's opinion.
function disabledKeysIn(source) {
  const disabled = new Map();
  const pattern = /\b(\w+)\s*:\s*false\b/g;
  let match;
  while ((match = pattern.exec(source)) !== null) {
    if (KEY_TO_GATE_ID.has(match[1]) && !disabled.has(match[1])) {
      disabled.set(match[1], lineOf(source, match.index));
    }
  }
  return disabled;
}

function optedOut(source, index) {
  const lines = source.slice(0, index).split("\n");
  const previous = lines[lines.length - 2] || "";
  const own = lines[lines.length - 1] || "";
  return OPT_OUT.test(previous) || OPT_OUT.test(own);
}

// `readers` is a parameter so the chain walk below can be exercised against a
// gate that has a parent: both readers the tree declares hang off a gate
// subsystemGates.js declares flat, and a rule proved only where it is a no-op is
// a rule nobody has proved.
function contradictionsIn(file, source, readers = GATED_READERS) {
  const disabled = disabledKeysIn(source);
  if (disabled.size === 0) return [];

  const found = [];
  for (const [reader, spec] of Object.entries(readers)) {
    const offKey = gatesOf(spec.gate)
      .map((gate) => gate.key)
      .find((key) => disabled.has(key));
    if (!offKey) continue;

    const pattern = new RegExp(`\\b${reader}\\s*\\(`, "g");
    let match;
    while ((match = pattern.exec(source)) !== null) {
      const callOpen = match.index + match[0].length - 1;
      const assertion = enclosingAssertion(source, callOpen);
      if (!assertion || optedOut(source, match.index)) continue;

      const args = splitArguments(source.slice(assertion.open + 1, assertion.close));
      let claimsLive;
      if (assertion.method === "ok") {
        // `assert.ok(!result...)` asserts the absence, which is the quiet claim.
        claimsLive = !args[0].trimStart().startsWith("!");
      } else if (COMPARISONS.has(assertion.method)) {
        const expected = args[1];
        if (expected === undefined) continue;
        const literals = literalsIn(expected);
        // Nothing literal to read -- a comparison against a variable is a claim
        // this check cannot judge, and guessing is how it would fail a good test.
        if (literals.length === 0) continue;
        claimsLive = assertion.method === "notEqual"
          ? literals.every((literal) => spec.quiet.includes(literal))
          : literals.some((literal) => !spec.quiet.includes(literal));
      } else {
        continue;
      }
      if (!claimsLive) continue;

      found.push(
        `${file}:${lineOf(source, match.index)} asserts a live result from ${reader}(), ` +
        `whose subsystem this file switches off at line ${disabled.get(offKey)} ` +
        `(${offKey}: false). With the gate off it returns ${spec.quiet.join(", ")}. ` +
        "Assert the quiet value, stop disabling the gate, or mark the line " +
        "`// gated-assertion: intentional -- <why>`.",
      );
    }
  }
  return found;
}

test("no test asserts a live result from a subsystem its own config switches off", () => {
  const files = fs.readdirSync(TESTS_DIR)
    .filter((name) => name.endsWith(".test.js") && name !== SELF);
  const complaints = files.flatMap((name) => (
    contradictionsIn(name, fs.readFileSync(path.join(TESTS_DIR, name), "utf8"))
  ));
  assert.deepEqual(complaints, [], `\n${complaints.join("\n\n")}\n`);
});

// The check is only worth its lane time if it would have caught the merge that
// produced it, so it is run against that merge's text.
test("the 2026-09-08 merge text is what this check calls a contradiction", () => {
  const merged = [
    'const runtime = createLivingUniverseRuntime({',
    '  config: { livingUniverseCorporationStockEnabled: false },',
    '});',
    'assert.equal(runtime.machines.ensureCorporationStockGenesis(state, now).issued, 2);',
  ].join("\n");
  const complaints = contradictionsIn("merged.test.js", merged);
  assert.equal(complaints.length, 1);
  assert.match(complaints[0], /ensureCorporationStockGenesis/);
  assert.match(complaints[0], /livingUniverseCorporationStockEnabled: false/);
});

test("a case that asserts the quiet value of a disabled gate is left alone", () => {
  const deliberate = [
    'const config = { livingUniverseCorporationStockEnabled: false };',
    'assert.equal(api.machines.ensureCorporationStockGenesis(state, now).issued, 0);',
    'assert.deepEqual(api.machines.ensureCorporationStockGenesis(state, now),',
    '  { granted: 0, issued: 0, deficits: 0, rows: 0 });',
    'assert.equal(api.drawHullForActor(actor, hull), "refused");',
  ].join("\n");
  assert.deepEqual(contradictionsIn("quiet.test.js", deliberate), []);
});

// A gate is off when anything above it is off, which is what `gatesOf` says and
// what a test disabling only the master switch means. `industrialHirelings.mining`
// is the chained gate this proves it against: it requires industrialHirelings,
// which requires livingUniverse.
test("a parent gate switched off counts as much as the gate itself", () => {
  const readers = { assignMiningSite: { gate: "industrialHirelings.mining", quiet: ["0"] } };
  const viaParent = [
    'const config = { livingUniverseEnabled: false };',
    'assert.equal(api.assignMiningSite(crew).sites, 3);',
  ].join("\n");
  const complaints = contradictionsIn("parent.test.js", viaParent, readers);
  assert.equal(complaints.length, 1);
  assert.match(complaints[0], /livingUniverseEnabled/);
});

test("the marker is what a deliberate contradiction says, and it is per line", () => {
  const marked = [
    'const config = { livingUniverseCorporationStockEnabled: false };',
    '// gated-assertion: intentional -- proves the fixture, not the gate',
    'assert.equal(api.machines.ensureCorporationStockGenesis(state, now).issued, 2);',
    'assert.equal(api.machines.ensureCorporationStockGenesis(state, later).issued, 3);',
  ].join("\n");
  const complaints = contradictionsIn("marked.test.js", marked);
  assert.equal(complaints.length, 1, "the marker covers its own line and no other");
  assert.match(complaints[0], /:4 /);
});

// A call nobody asserts on proves nothing either way, and a gate this tree does
// not declare is not this check's business.
test("an unasserted call and an undeclared key are both left alone", () => {
  const quiet = [
    'const config = { livingUniverseCorporationStockEnabled: false };',
    'api.machines.ensureCorporationStockGenesis(state, now);',
    'const drawn = api.drawHullForActor(actor, hull);',
  ].join("\n");
  assert.deepEqual(contradictionsIn("unasserted.test.js", quiet), []);

  const undeclared = [
    'const config = { someOtherThingEnabled: false };',
    'assert.equal(api.drawHullForActor(actor, hull), "drawn");',
  ].join("\n");
  assert.deepEqual(contradictionsIn("undeclared.test.js", undeclared), []);
});

// The map is a claim about two functions in the tree, and a rename would leave it
// checking nothing while still passing.
test("every gated reader named here exists, and its gate is declared", () => {
  const runtime = fs.readFileSync(
    path.join(repoRoot, "server/src/space/npc/ambientTraffic/livingUniverseRuntime.js"),
    "utf8",
  );
  for (const [reader, spec] of Object.entries(GATED_READERS)) {
    assert.match(runtime, new RegExp(`function ${reader}\\s*\\(`), `${reader} is gone`);
    assert.ok(gatesOf(spec.gate).length > 0);
  }
});
