"use strict";

// What a pilot flies when it cannot be given its own fit back.
//
// The sweep at the bottom is the one that earns its keep: it holds every
// fallback declared anywhere in the tree to the same rules, so declaring one is
// covering it.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const reference = require("./helpers/referenceData").linkReferenceData();
const skip = reference.available ? false : reference.reason;

const repoRoot = path.join(__dirname, "..", "..");
const {
  FALLBACK_PACKAGE_SUFFIX,
  checkAllFallbacks,
  checkFallbackPair,
  derivePilotSkillsForPair,
  listFallbackPairs,
  mergePilotSkillLists,
  resolveFallbackDoctrine,
  resolveFallbackDoctrineID,
} = require(path.join(
  repoRoot,
  "server/src/space/npc/governance/doctrineFallbacks",
));

const primary = Object.freeze({
  doctrineID: "scratch_primary",
  role: "highsec_pirate",
  subprofile: "roamer",
  equipmentBand: "elite",
  shipTypeID: 0,
  hullName: "Scratch Faction Hull",
});
const fallback = Object.freeze({
  doctrineID: "scratch_fallback",
  role: "highsec_pirate",
  subprofile: "roamer",
  equipmentBand: "elite",
  shipTypeID: 0,
  hullName: "Scratch Plain Hull",
});

function reasons(problems) {
  return problems.map((entry) => entry.reason).sort();
}

// ---------------------------------------------------------------------------
// The rules, one pair at a time
// ---------------------------------------------------------------------------

test("a well-formed pair has nothing wrong with it", () => {
  assert.deepEqual(checkFallbackPair(primary, fallback), []);
});

test("a doctrine cannot be its own fallback", () => {
  assert.deepEqual(reasons(checkFallbackPair(primary, primary)), ["FALLBACK_IS_SELF"]);
});

test("a fallback does not get a fallback of its own", () => {
  // One step, and no chains. A fallback is never issued as a primary, so it has
  // nothing to fall to -- and saying so is also what makes a cycle impossible
  // without walking the graph.
  assert.deepEqual(
    reasons(checkFallbackPair(primary, { ...fallback, fallbackDoctrineID: "scratch_third" })),
    ["FALLBACK_HAS_ITS_OWN_FALLBACK"],
  );
});

test("the pilot's job does not change when its ship does", () => {
  assert.deepEqual(
    reasons(checkFallbackPair(primary, { ...fallback, role: "hauler", subprofile: "bulk" })),
    ["FALLBACK_ROLE_MISMATCH", "FALLBACK_SUBPROFILE_MISMATCH"],
  );
});

test("a fallback cannot be a richer equipment band than its primary", () => {
  assert.deepEqual(
    reasons(checkFallbackPair({ ...primary, equipmentBand: "standard" }, fallback)),
    ["FALLBACK_BAND_RICHER"],
  );
  // The other direction is the point of the whole exercise.
  assert.deepEqual(
    checkFallbackPair(primary, { ...fallback, equipmentBand: "civilian" }),
    [],
  );
});

test("an unbanded fallback is never rejected for being too rich", () => {
  // An undeclared band ranks below every declared one, which is the safe
  // direction: nothing in the tree has to declare a band to gain a fallback.
  assert.deepEqual(checkFallbackPair(primary, { ...fallback, equipmentBand: "" }), []);
});

// ---------------------------------------------------------------------------
// The skill union
// ---------------------------------------------------------------------------

test("a pilot with a fallback has the skills for both fits", () => {
  const merged = mergePilotSkillLists(
    [{ typeID: 3300, level: 4, name: "Gunnery" }, { typeID: 3301, level: 3, name: "Small Turret" }],
    [{ typeID: 3301, level: 5, name: "Small Turret" }, { typeID: 3436, level: 2, name: "Drones" }],
  );
  assert.deepEqual(merged, [
    { typeID: 3300, level: 4, name: "Gunnery" },
    // The higher of the two wins, so neither fit is left short.
    { typeID: 3301, level: 5, name: "Small Turret" },
    { typeID: 3436, level: 2, name: "Drones" },
  ]);
});

test("provenance from both fits survives the merge", () => {
  const merged = mergePilotSkillLists(
    [{ typeID: 3300, level: 4, name: "Gunnery", sources: ["prerequisite:3452"] }],
    [{ typeID: 3300, level: 5, name: "Gunnery", sources: ["exact-fit-minimum:2929"] }],
  );
  assert.deepEqual(merged[0].sources, ["prerequisite:3452", "exact-fit-minimum:2929"]);
  assert.equal(merged[0].level, 5);
});

test("a skill with no provenance has no empty sources array", () => {
  // An empty array reads as provenance that was lost rather than never had,
  // which is the contract derivePilotSkills already keeps.
  const [entry] = mergePilotSkillLists([{ typeID: 3300, level: 4, name: "Gunnery" }]);
  assert.equal("sources" in entry, false);
});

// ---------------------------------------------------------------------------
// The sweep
// ---------------------------------------------------------------------------

test("every fallback declared anywhere in the tree obeys the rules", { skip }, () => {
  const problems = checkAllFallbacks();
  assert.deepEqual(
    problems,
    [],
    `fallback relationships that do not hold:\n${problems
      .map((entry) => `  ${entry.doctrineID} -> ${entry.fallbackDoctrineID}: ${entry.reason} (${entry.detail})`)
      .join("\n")}`,
  );
});

test("the import declares all 80 Pirate fallbacks", { skip }, () => {
  // Without this relationship the 80 `Pirate Fallback` records read as 80
  // duplicates of the 80 `Pirate` ones -- a fifth of the import, imported and
  // wasted. That is the defect this file exists to close, so the count is
  // asserted rather than assumed.
  const pairs = listFallbackPairs();
  assert.equal(pairs.length, 80);
  for (const pair of pairs) {
    assert.equal(pair.primary.packageRole, "Pirate");
    assert.equal(pair.fallback.packageRole, "Pirate Fallback");
    assert.equal(pair.fallback.packageID, `${pair.primary.packageID}${FALLBACK_PACKAGE_SUFFIX}`);
    // His four taxonomy axes agree as well as his identifiers do. Two
    // independent spellings of the relationship is why deriving it is safe.
    assert.equal(pair.fallback.role, pair.primary.role);
    assert.equal(pair.fallback.heritage, pair.primary.heritage);
    assert.equal(pair.fallback.skillTier, pair.primary.skillTier);
    assert.equal(pair.fallback.subprofile, pair.primary.subprofile);
  }
});

test("a pilot on an imported package can fly both of its fits", { skip }, () => {
  const [{ primary: importedPrimary, fallback: importedFallback }] = listFallbackPairs();
  const union = derivePilotSkillsForPair(importedPrimary, importedFallback);
  // Merging the finished lists rather than re-deriving a closure is what keeps
  // the import's own skill options: re-deriving produced 17 skills against the
  // primary's own 30, dropping every one of the authority file's overrides.
  assert.ok(union.length >= importedPrimary.pilotSkills.length);
  assert.ok(union.length >= importedFallback.pilotSkills.length);
  for (const skill of [...importedPrimary.pilotSkills, ...importedFallback.pilotSkills]) {
    const merged = union.find((entry) => entry.typeID === skill.typeID);
    assert.ok(merged, `skill ${skill.name} (${skill.typeID}) was dropped`);
    assert.ok(merged.level >= skill.level);
  }
});

test("the fallback resolves to a doctrine, not just to an id", { skip }, () => {
  const [{ primary: importedPrimary }] = listFallbackPairs();
  const id = resolveFallbackDoctrineID(importedPrimary.doctrineID);
  assert.equal(typeof id, "string");
  const resolved = resolveFallbackDoctrine(importedPrimary.doctrineID);
  assert.equal(resolved.doctrineID, id);
});

test("a doctrine with no fallback resolves to null rather than throwing", { skip }, () => {
  assert.equal(resolveFallbackDoctrineID("jita_hauler_civilian_badger_v1"), null);
  assert.equal(resolveFallbackDoctrine("jita_hauler_civilian_badger_v1"), null);
  assert.equal(resolveFallbackDoctrineID(""), null);
});
