"use strict";

// Which hull a pilot's skill has earned it.
//
// The rule settled on 2026-09-01 is that a skill tier picks the hull and the fit
// that comes with a hull is fixed. These cases hold the ladder to that: the
// rungs exist and climb, the roles that are wired are wired on purpose, and the
// two kinds of package that must never be drawn as a first hull are not.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const reference = require("./helpers/referenceData").linkReferenceData();
const skip = reference.available ? false : reference.reason;

const repoRoot = path.join(__dirname, "..", "..");
const ladder = require(path.join(
  repoRoot,
  "server/src/space/npc/governance/skillTierHullLadder",
));
const { SKILL_TIERS } = require(path.join(
  repoRoot,
  "server/src/space/npc/governance/roleTaxonomy",
));

test("every ladder carries all four rungs", { skip }, () => {
  const ladders = ladder.listLadders();
  assert.ok(ladders.length > 0, "expected at least one ladder");
  for (const entry of ladders) {
    assert.deepEqual(
      Object.keys(entry.rungs).sort(),
      [...SKILL_TIERS].sort(),
      `${entry.role}/${entry.heritage}/${entry.subprofile} is missing a rung`,
    );
  }
});

// A gap here is worse than a missing ladder. A missing ladder leaves the pilot
// in the hull the spawn group gave it; a gap would leave one tier of one
// heritage silently un-promoted while its neighbours climbed.
test("a ladder climbs to a different hull rather than repeating one", { skip }, () => {
  const climbed = ladder.listLadders().filter((entry) => (
    new Set(Object.values(entry.rungs)).size > 1
  ));
  assert.equal(
    climbed.length,
    ladder.listLadders().length,
    "every wired ladder should change doctrine at least once across its four tiers",
  );
});

test("only the roles with no job axis are wired", { skip }, () => {
  // `hauler` and `miner` are excluded because their hull already varies on a
  // job axis the route selection reads; `combat` because its Generalist
  // ladders repeat one frigate per heritage and it also holds the alliance-war
  // line hulls. Both are recorded in the module header, and this is the case
  // that fails if somebody adds a role without reading it.
  assert.deepEqual(Object.keys(ladder.LADDER_ROLES).sort(), ["highsec_pirate", "police"]);
  assert.equal(ladder.isLadderRole("hauler"), false);
  assert.equal(ladder.isLadderRole("miner"), false);
  assert.equal(ladder.isLadderRole("combat"), false);
});

test("a Pirate Fallback is never a rung", { skip }, () => {
  const { getPackageDoctrines } = require(path.join(
    repoRoot,
    "server/src/space/npc/governance/packageDoctrineCatalog",
  ));
  const fallbackIDs = new Set(
    getPackageDoctrines()
      .filter((doctrine) => String(doctrine.packageRole).trim() === "Pirate Fallback")
      .map((doctrine) => doctrine.doctrineID),
  );
  assert.ok(fallbackIDs.size > 0, "expected the imported fallback packages to exist");
  for (const entry of ladder.listLadders()) {
    for (const [tier, doctrineID] of Object.entries(entry.rungs)) {
      assert.equal(
        fallbackIDs.has(doctrineID),
        false,
        `${entry.role}/${entry.heritage} ${tier} draws a fallback package as a primary hull`,
      );
    }
  }
});

test("heritage comes off the race for police and the pirate faction for pirates", { skip }, () => {
  assert.equal(ladder.resolveActorHeritage({ role: "police", raceID: 1 }), "caldari");
  assert.equal(ladder.resolveActorHeritage({ role: "police", raceID: 2 }), "minmatar");
  assert.equal(ladder.resolveActorHeritage({ role: "police", raceID: 4 }), "amarr");
  assert.equal(ladder.resolveActorHeritage({ role: "police", raceID: 8 }), "gallente");
  // Ours are plural and his are not. The mapping is a table for exactly this.
  assert.equal(
    ladder.resolveActorHeritage({ role: "highsec_pirate", pirateFactionKey: "angels" }),
    "angel",
  );
  assert.equal(
    ladder.resolveActorHeritage({ role: "highsec_pirate", pirateFactionKey: "sanshas" }),
    "sansha",
  );
});

// An actor with nothing to look a heritage up by gets no hull rather than the
// first row in the table. Handing a factionless pirate Guristas hulls would be
// inventing an affiliation the world never gave it.
test("an unknown heritage is a miss, not the first row", { skip }, () => {
  assert.equal(ladder.resolveActorHeritage({ role: "highsec_pirate", pirateFactionKey: "" }), "");
  assert.equal(
    ladder.resolveLadderDoctrineForActor(
      { role: "highsec_pirate", pirateFactionKey: "", skillTier: "entry" },
    ),
    null,
  );
  assert.equal(
    ladder.resolveLadderDoctrineForActor({ role: "police", raceID: 0, skillTier: "entry" }),
    null,
  );
});

test("an unwired role and an undeclared tier both resolve to nothing", { skip }, () => {
  assert.equal(
    ladder.resolveLadderDoctrineForActor({ role: "hauler", raceID: 1, skillTier: "entry" }),
    null,
  );
  assert.equal(
    ladder.resolveLadderDoctrineForActor({ role: "police", raceID: 1, skillTier: "" }),
    null,
  );
  assert.equal(
    ladder.resolveLadderDoctrineForActor({ role: "police", raceID: 1, skillTier: "legendary" }),
    null,
  );
});

test("a better pilot of the same role and heritage gets a better hull", { skip }, () => {
  const caldariPolice = SKILL_TIERS.map((tier) => ladder.resolveLadderDoctrineForActor(
    { role: "police", raceID: 1 },
    tier,
  ));
  for (const [index, doctrine] of caldariPolice.entries()) {
    assert.ok(doctrine, `no rung for ${SKILL_TIERS[index]}`);
    assert.equal(doctrine.skillTier, SKILL_TIERS[index]);
  }
  const hulls = caldariPolice.map((doctrine) => doctrine.hullName);
  assert.equal(new Set(hulls).size, hulls.length, `expected four distinct hulls, got ${hulls}`);
});

// The subprofile decides which of a role's several ladders the pilot climbs, and
// a police pilot on the wrong one flies a Paladin instead of a Zealot. An actor
// that carries a declared subprofile uses it; one that does not gets the default
// the module names out loud rather than whichever row iterated first.
test("a declared subprofile picks its own ladder, and the default is used otherwise", { skip }, () => {
  const declared = ladder.resolveLadderDoctrineForActor(
    { role: "police", raceID: 4, subprofile: "heavy_response" },
    "specialist",
  );
  const defaulted = ladder.resolveLadderDoctrineForActor({ role: "police", raceID: 4 }, "specialist");
  assert.equal(declared.subprofile, "heavy_response");
  assert.equal(defaulted.subprofile, ladder.LADDER_ROLES.police.defaultSubprofile);
  assert.notEqual(declared.doctrineID, defaulted.doctrineID);
});

test("a subprofile no ladder covers falls to the default rather than missing", { skip }, () => {
  const resolved = ladder.resolveLadderDoctrineForActor(
    { role: "police", raceID: 1, subprofile: "not_a_police_job" },
    "entry",
  );
  assert.ok(resolved);
  assert.equal(resolved.subprofile, ladder.LADDER_ROLES.police.defaultSubprofile);
});
