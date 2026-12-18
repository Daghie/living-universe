"use strict";

// Spreading a population across the four skill tiers, and the two properties
// that make it worth having: the same pilot gets the same tier on a replan, and
// a pilot that already has one is never given a different one.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const {
  DEFAULT_SKILL_TIER_WEIGHTS,
  PilotTierDistributionError,
  allocateTierTargets,
  assignSkillTiers,
  normalizeWeights,
} = require(path.join(
  repoRoot,
  "server/src/space/npc/governance/pilotTierDistribution",
));
const { SKILL_TIERS } = require(path.join(
  repoRoot,
  "server/src/space/npc/governance/roleTaxonomy",
));

function members(count, role = "hauler", prefix = "actor") {
  return Array.from({ length: count }, (unused, index) => ({
    id: `${prefix}_${String(index + 1).padStart(4, "0")}`,
    role,
  }));
}

function countByTier(result, list) {
  const counts = Object.fromEntries(SKILL_TIERS.map((tier) => [tier, 0]));
  for (const member of list) {
    counts[result.skillTierByID.get(member.id)] += 1;
  }
  return counts;
}

// ---------------------------------------------------------------------------
// The allocation
// ---------------------------------------------------------------------------

test("targets sum to the population, at every size", () => {
  // Four independent roundings do not sum to the total, which is the whole
  // reason for largest-remainder. 1 through 200 covers every remainder pattern
  // 20/40/30/10 can produce.
  for (let count = 0; count <= 200; count += 1) {
    const targets = allocateTierTargets(count);
    const total = SKILL_TIERS.reduce((sum, tier) => sum + targets[tier], 0);
    assert.equal(total, count, `targets for ${count} summed to ${total}`);
  }
});

test("the default weights are the imported authority's 20/40/30/10", () => {
  assert.deepEqual(allocateTierTargets(100), {
    entry: 20,
    competent: 40,
    experienced: 30,
    specialist: 10,
  });
  // Normalizing divides by a sum of floats, so these are the intended shares to
  // within a float step rather than exactly.
  const normalized = normalizeWeights(DEFAULT_SKILL_TIER_WEIGHTS);
  for (const [tier, share] of Object.entries(DEFAULT_SKILL_TIER_WEIGHTS)) {
    assert.ok(Math.abs(normalized[tier] - share) < 1e-9, `${tier} normalized to ${normalized[tier]}`);
  }
});

test("weights are normalized against each other, not required to sum to one", () => {
  // An operator setting 2/4/3/1 means the same thing as 0.2/0.4/0.3/0.1, and
  // nothing should make them do the arithmetic.
  assert.deepEqual(
    allocateTierTargets(100, { entry: 2, competent: 4, experienced: 3, specialist: 1 }),
    allocateTierTargets(100),
  );
});

test("a population too small to fill every tier is green rather than elite", () => {
  // The failure this whole module exists to end is a world with no rookies in
  // it, so a tie in the remainder has to break towards the weaker tier.
  const targets = allocateTierTargets(1);
  assert.equal(targets.competent, 1, "the single pilot takes the heaviest tier");
  assert.equal(targets.specialist, 0);

  const three = allocateTierTargets(3);
  assert.equal(three.specialist, 0, "three pilots do not produce a specialist");
});

test("weights that are all zero are refused rather than silently defaulted", () => {
  assert.throws(
    () => allocateTierTargets(10, { entry: 0, competent: 0, experienced: 0, specialist: 0 }),
    (error) => (
      error instanceof PilotTierDistributionError &&
      error.data.reason === "EMPTY_WEIGHTS"
    ),
  );
});

// ---------------------------------------------------------------------------
// The assignment
// ---------------------------------------------------------------------------

test("every member gets a declared tier and the mix matches the target", () => {
  const list = members(240);
  const result = assignSkillTiers({ members: list, seed: "seed-a" });
  assert.equal(result.skillTierByID.size, 240);
  for (const member of list) {
    assert.ok(
      SKILL_TIERS.includes(result.skillTierByID.get(member.id)),
      `${member.id} got ${result.skillTierByID.get(member.id)}`,
    );
  }
  assert.deepEqual(countByTier(result, list), result.targetsByRole.hauler);
});

test("each role is spread on its own, not the population as a whole", () => {
  // A role with three pilots should not be handed the leftovers of a role with
  // two hundred.
  const list = [...members(100, "hauler", "h"), ...members(20, "miner", "m")];
  const result = assignSkillTiers({ members: list, seed: "seed-a" });
  assert.deepEqual(result.assignedByRole.hauler, {
    entry: 20, competent: 40, experienced: 30, specialist: 10,
  });
  assert.deepEqual(result.assignedByRole.miner, {
    entry: 4, competent: 8, experienced: 6, specialist: 2,
  });
});

test("a replan gives the same pilot the same tier", () => {
  // Stability is what makes this safe to re-run on every boot. Nothing here
  // reads a clock or an index a resize renumbers.
  const list = members(240);
  const first = assignSkillTiers({ members: list, seed: "living-universe-genesis-1" });
  const second = assignSkillTiers({ members: list, seed: "living-universe-genesis-1" });
  for (const member of list) {
    assert.equal(first.skillTierByID.get(member.id), second.skillTierByID.get(member.id));
  }
});

test("a different seed produces a different assignment", () => {
  const list = members(240);
  const a = assignSkillTiers({ members: list, seed: "seed-a" });
  const b = assignSkillTiers({ members: list, seed: "seed-b" });
  const moved = list.filter(
    (member) => a.skillTierByID.get(member.id) !== b.skillTierByID.get(member.id),
  );
  assert.ok(moved.length > 0, "the seed has to actually reach the assignment");
});

test("adding pilots later cannot re-tier the ones already there", () => {
  // The property worth copying from his genesis, and the same guarantee
  // reconcilePopulationPlan gives flights on a resize.
  const original = members(100);
  const first = assignSkillTiers({ members: original, seed: "seed-a" });

  const grown = [
    ...original.map((member) => ({
      ...member,
      skillTier: first.skillTierByID.get(member.id),
    })),
    ...members(100, "hauler", "grown"),
  ];
  const second = assignSkillTiers({ members: grown, seed: "seed-a" });

  for (const member of original) {
    assert.equal(
      second.skillTierByID.get(member.id),
      first.skillTierByID.get(member.id),
      `${member.id} was re-tiered by a growth`,
    );
  }
  assert.deepEqual(second.assignedByRole.hauler, {
    entry: 40, competent: 80, experienced: 60, specialist: 20,
  });
});

test("only the shortfall is handed out", () => {
  // Twenty pilots already competent, against a target of forty: the twenty keep
  // it and exactly twenty more are given it.
  const list = members(100).map((member, index) => (
    index < 20 ? { ...member, skillTier: "competent" } : member
  ));
  const result = assignSkillTiers({ members: list, seed: "seed-a" });
  assert.deepEqual(result.assignedByRole.hauler, {
    entry: 20, competent: 40, experienced: 30, specialist: 10,
  });
  assert.equal(result.overAllocated.length, 0);
});

test("a shrink keeps its over-tiered pilots and says so", () => {
  // His genesis throws here. Ours cannot: livingUniversePopulationSize is 1 to
  // 5,000 and resizing a live world is a supported operation, so a shrink that
  // leaves too many specialists is the operator's doing rather than a defect.
  // The pilots are kept and the drift is reported.
  const list = members(10).map((member) => ({ ...member, skillTier: "specialist" }));
  const result = assignSkillTiers({ members: list, seed: "seed-a" });

  for (const member of list) {
    assert.equal(result.skillTierByID.get(member.id), "specialist");
  }
  const overAllocated = result.overAllocated.find((entry) => entry.tier === "specialist");
  assert.ok(overAllocated, "the drift has to be reported, not swallowed");
  assert.equal(overAllocated.held, 10);
  assert.equal(overAllocated.target, 1);
});

test("an unknown tier on a member is replaced rather than carried", () => {
  // A tier the taxonomy does not declare is a typo or a downgrade artefact, and
  // treating it as held would let it survive forever.
  const list = members(4).map((member) => ({ ...member, skillTier: "legendary" }));
  const result = assignSkillTiers({ members: list, seed: "seed-a" });
  for (const member of list) {
    assert.ok(SKILL_TIERS.includes(result.skillTierByID.get(member.id)));
  }
});

test("a member with no role is spread as the taxonomy's default role", () => {
  const list = members(10).map(({ id }) => ({ id }));
  const result = assignSkillTiers({ members: list, seed: "seed-a" });
  assert.ok(result.assignedByRole.traffic, "an unroled pilot lands in `traffic`");
  assert.equal(result.skillTierByID.size, 10);
});

test("five factions with consecutive pilot IDs each receive their own tier mix", () => {
  const factions = [500010, 500011, 500012, 500019, 500020];
  const list = members(5 * 52, "highsec_pirate").map((member, index) => ({
    ...member,
    factionID: factions[Math.floor(index / 52)],
  }));
  const result = assignSkillTiers({ members: list, seed: "living-universe-genesis-1" });
  for (const factionID of factions) {
    const faction = list.filter((member) => member.factionID === factionID);
    assert.deepEqual(countByTier(result, faction), allocateTierTargets(52), String(factionID));
    // The same draw as dealing that faction alone: adding other factions must
    // not move it, and the existing seed/ID ordering still decides each pilot.
    const alone = assignSkillTiers({ members: faction, seed: "living-universe-genesis-1" });
    for (const member of faction) {
      assert.equal(result.skillTierByID.get(member.id), alone.skillTierByID.get(member.id));
    }
  }
});

test("reconcile fills only a faction's own deficits and never changes a held tier", () => {
  const first = members(20, "police", "first").map((member, index) => ({
    ...member, factionID: 500001,
    skillTier: index < 4 ? "entry" : index < 12 ? "competent" : index < 18 ? "experienced" : "",
  }));
  const second = members(20, "police", "second").map((member) => ({
    ...member, factionID: 500003, skillTier: "specialist",
  }));
  const list = [...first, ...second];
  const result = assignSkillTiers({ members: list, seed: "reconcile-factions" });
  for (const member of list.filter((entry) => entry.skillTier)) {
    assert.equal(result.skillTierByID.get(member.id), member.skillTier, member.id);
  }
  assert.deepEqual(countByTier(result, first), allocateTierTargets(20));
  assert.equal(result.skillTierByID.get(first[18].id), "specialist");
  assert.equal(result.skillTierByID.get(first[19].id), "specialist");
  assert.deepEqual(result.overAllocated, [
    { role: "police", factionID: 500003, tier: "specialist", target: 2, held: 20 },
  ]);
});

test("roles and factionless pilots keep separate deals with the existing draw order", () => {
  const list = ["hauler", "miner"].flatMap((role) => (
    [undefined, 500001, "500003"].flatMap((factionID, index) => (
      members(17 + index, role, `${role}_${index}`).map((member) => ({ ...member, factionID }))
    ))
  ));
  const result = assignSkillTiers({ members: [...list].reverse(), seed: "existing-order" });
  for (const role of ["hauler", "miner"]) {
    const expectedTargets = Object.fromEntries(SKILL_TIERS.map((tier) => [tier, 0]));
    for (const factionID of [undefined, 500001, "500003"]) {
      const group = list.filter((member) => member.role === role && member.factionID === factionID);
      const alone = assignSkillTiers({ members: group, seed: "existing-order" });
      assert.deepEqual(countByTier(result, group), allocateTierTargets(group.length));
      for (const tier of SKILL_TIERS) expectedTargets[tier] += allocateTierTargets(group.length)[tier];
      for (const member of group) {
        assert.equal(result.skillTierByID.get(member.id), alone.skillTierByID.get(member.id));
      }
    }
    assert.deepEqual(result.targetsByRole[role], expectedTargets);
    assert.deepEqual(result.assignedByRole[role], expectedTargets);
  }
});
