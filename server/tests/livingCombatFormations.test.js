"use strict";

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const policy = require("../src/space/npc/ambientTraffic/livingFactionPlacementPolicy");
const npcCatalog = require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog");

const SUPPORTED_TIERS = [1_000, 2_000, 3_000, 4_000, 5_000];
const ROLE_GROUP_SIZES = {
  escort: [3],
  police: [3, 4],
  highsec_pirate: [4],
  combat: [3],
};

function formationPilots(role, entries) {
  return (role === "escort" ? 2 : 0) +
    entries.reduce((sum, entry) => sum + entry.size * entry.count, 0);
}

test("combat quotas are complete and deterministic at every supported tier", () => {
  for (const target of SUPPORTED_TIERS) {
    const first = policy.populationFactionRoleTargets(target);
    const second = policy.populationFactionRoleTargets(target);
    assert.deepEqual(second.combatQuotas, first.combatQuotas, `${target} allocation rotated`);
    for (const factionID of policy.ACTIVE_FACTION_IDS) {
      const row = first.combatQuotas[factionID];
      const empire = policy.EMPIRE_FACTION_IDS.includes(factionID);
      assert.equal(row.escort + row.police + row.highsec_pirate + row.combat, row.combatBlock);
      assert.ok(row.escort >= 5, `${target}/${factionID} needs salvage plus an escort formation`);
      assert.ok(row.police >= 3, `${target}/${factionID} needs a police formation`);
      assert.ok(row.combat >= 3, `${target}/${factionID} needs a combat formation`);
      for (const role of policy.COMBAT_ROLES) {
        const entries = row.formations[role];
        assert.equal(formationPilots(role, entries), row[role], `${target}/${factionID}/${role} has a partial formation`);
        assert.ok(entries.every(entry => Number.isInteger(entry.count) && entry.count >= 1));
        assert.ok(entries.every(entry => ROLE_GROUP_SIZES[role].includes(entry.size)));
      }
      if (empire) {
        assert.equal(row.highsec_pirate, 0, `${target}/${factionID}: an empire fields no raiders`);
        assert.deepEqual(row.formations.police.map(entry => entry.size), [3, 4],
          `${target}/${factionID}: an empire flies three- and four-ship police`);
      } else {
        assert.ok(row.highsec_pirate >= 4, `${target}/${factionID} needs a raider gang`);
        assert.deepEqual(row.formations.police.map(entry => entry.size), [3]);
      }
    }
  }
});

test("an empire's four-ship police are the raider gangs a pirate faction flies", () => {
  for (const target of SUPPORTED_TIERS) {
    const quotas = policy.factionCombatQuotas(target);
    for (const [index, factionID] of policy.ACTIVE_FACTION_IDS.entries()) {
      const [, police, gang] = policy.FIXED_COMBAT_ROLE_ROWS[target][index];
      const row = quotas[factionID];
      if (policy.EMPIRE_FACTION_IDS.includes(factionID)) {
        assert.equal(row.police, police + gang);
        assert.equal(row.formations.police.find(entry => entry.size === 4).count, gang / 4);
      } else {
        assert.equal(row.police, police);
        assert.equal(row.highsec_pirate, gang);
      }
    }
  }
  assert.equal(policy.factionFieldsRole(policy.EMPIRE_FACTION_IDS[0], "highsec_pirate"), false);
  assert.equal(policy.factionFieldsRole(policy.PIRATE_FACTION_IDS[0], "highsec_pirate"), true);
  assert.deepEqual(policy.combatFormationSizes(policy.EMPIRE_FACTION_IDS[0], "police"), [3, 4]);
  assert.deepEqual(policy.combatFormationSizes(policy.PIRATE_FACTION_IDS[0], "police"), [3]);
  for (const factionID of policy.EMPIRE_FACTION_IDS) {
    const patrol = policy.rolePolicy(factionID, "police").corporationID;
    assert.deepEqual(policy.corporationFamilies(patrol), ["police"],
      "an empire's patrol corps has no pirate family");
  }
});

test("combat role catalogs expose only complete formation sizes", () => {
  let groups = null;
  try {
    groups = new Map(npcCatalog.getAmbientTrafficGeneratedRows("npcSpawnGroups")
      .map(group => [group.spawnGroupID, group]));
  } catch (_error) {
    // The fast lane has no SDE item table. The world lane below still checks
    // the expanded entry counts; the fast lane can verify the policy IDs.
  }
  for (const [role, sizes] of Object.entries(ROLE_GROUP_SIZES)) {
    for (const size of sizes) {
      const legalID = npcCatalog.LIVING_UNIVERSE_GROUPS[`rolePack_${role}_${size}`];
      assert.ok(legalID, `${role} ${size}-ship group is missing`);
      if (groups) {
        assert.ok(groups.has(legalID), `${role} ${size}-ship group is missing from the catalog`);
        assert.equal(groups.get(legalID).entries.reduce((sum, entry) => sum + entry.count, 0), size);
      } else assert.match(legalID, new RegExp(`_${size}$`));
    }
    for (const invalidSize of [1, 2, 3, 4].filter(candidate => !sizes.includes(candidate))) {
      assert.equal(
        npcCatalog.LIVING_UNIVERSE_GROUPS[`rolePack_${role}_${invalidSize}`],
        undefined,
        `${role} exposes a ${invalidSize}-ship role group`,
      );
    }
  }
});

test("the salvage coverage pack has one salvager and two combat escorts", () => {
  const row = policy.listCoverageRows().find(candidate => candidate.roles[0] === "salvager");
  assert.deepEqual(row.roleSequence, ["salvager", "escort", "escort"]);
  assert.equal(row.size, 3);
  assert.equal(row.roleSequence.filter(role => role === "escort").length, 2);
  assert.equal(policy.COVERAGE_PACKS.find(pack => pack.key === "salvageWing").size, 3);
});
