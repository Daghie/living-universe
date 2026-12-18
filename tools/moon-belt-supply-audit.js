#!/usr/bin/env node
"use strict";

// Static reference JSON only. No gameStore, world database, scene, stock or
// market is opened. Run under the shared one-core audit caps; output is JSON.
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const policy = require("../server/src/_secondary/moonBeltPolicy");
const corridors = require("../server/src/space/npc/ambientTraffic/livingLowsecCorridors");
const root = path.resolve(__dirname, "..");
function materials(rows) {
  return rows.map(row => [Number(row.materialTypeID ?? row.materialID ?? row.typeID), Number(row.quantity)])
    .sort((a, b) => a[0] - b[0]);
}
function audit(options = {}) {
  const referenceRoot = options.referenceRoot || path.join(root, "_local/gameStore/data");
  const sources = {};
  function read(table, key) {
    const payload = JSON.parse(fs.readFileSync(path.join(referenceRoot, table, "data.json"), "utf8"));
    sources[table] = payload.source;
    assert.ok(Array.isArray(payload[key]), `${table}.${key}`);
    return payload[key];
  }
  const types = new Map(read("itemTypes", "types").map(row => [row.typeID, row]));
  const profiles = new Map(read("reprocessingStatic", "reprocessingTypes").map(row => [row.typeID, row]));
  const rawNames = new Set(policy.ORES.map(row => row.name));
  const allGrades = [...types.values()].filter(row => rawNames.has(row.name.replace(/^Compressed /, "")));
  assert.equal(allGrades.length, 120, "60 raw and 60 compressed reference identities");
  for (const ore of policy.ORES) {
    const type = types.get(ore.typeID), profile = profiles.get(ore.typeID);
    assert.equal(type?.name, ore.name); assert.equal(type.categoryID, 25);
    assert.equal(type.volume, 10); assert.equal(profile?.portionSize, 100);
    assert.ok(profile.materials.length > 0, ore.name);
  }
  let inventoryCompared = 0;
  if (options.inventoryPath) {
    const inventory = JSON.parse(fs.readFileSync(options.inventoryPath, "utf8"));
    assert.equal(inventory.items.length, 120); assert.equal(inventory.profiles.length, 120);
    assert.equal(inventory.sdeTypeMaterials.length, 120);
    const preservedProfiles = new Map(inventory.profiles.map(row => [row.typeID, row]));
    const preservedSde = new Map(inventory.sdeTypeMaterials.map(row => [row._key, row]));
    for (const captured of inventory.items) {
      const type = types.get(captured.typeID), profile = profiles.get(captured.typeID);
      for (const field of ["name", "groupID", "categoryID", "volume", "portionSize", "basePrice", "published"])
        assert.equal(type?.[field], captured[field], `${captured.name}.${field}`);
      assert.equal(profile?.portionSize, preservedProfiles.get(captured.typeID).portionSize);
      assert.deepEqual(materials(profile.materials), materials(preservedProfiles.get(captured.typeID).materials), captured.name);
      assert.deepEqual(materials(profile.materials), materials(preservedSde.get(captured.typeID).materials), `${captured.name} SDE`);
      inventoryCompared++;
    }
  }
  // A compressed item is refinable cargo with the same vector, never geology.
  for (const ore of policy.ORES) {
    const compressed = allGrades.find(row => row.name === `Compressed ${ore.name}`);
    assert.equal(compressed?.volume, 0.1);
    assert.equal(policy.ore(compressed.typeID), null);
    assert.deepEqual(materials(profiles.get(compressed.typeID).materials), materials(profiles.get(ore.typeID).materials));
  }
  const systems = read("solarSystems", "solarSystems"), bySystem = new Map(systems.map(row => [row.solarSystemID, row]));
  const belts = read("asteroidBelts", "belts");
  const rows = Object.fromEntries(["highsec", "lowsec", "nullsec"].map(band => [band, {
    eligibleSystems: new Set(), eligibleBelts: 0, occupiedBelts: 0, firstGenerationRocks: 0,
    firstGenerationM3: 0, firstGenerationByTier: {}, firstGenerationByGrade: [0, 0, 0],
    firstGenerationOutputs: {}, expectedOutputsAt100Percent: {}, expectedOutputsAt50Percent: {},
  }]));
  const occupiedSystems = { highsec: new Set(), lowsec: new Set(), nullsec: new Set() };
  const identities = new Set(); let excludedBelts = 0, minBeltID = Infinity, maxBeltID = 0;
  function addOutput(target, id, quantity) { target[id] = (target[id] || 0) + quantity; }
  for (const belt of belts) {
    const system = bySystem.get(belt.solarSystemID);
    if (corridors.isExcludedSystem(system)) { excludedBelts++; continue; }
    const band = corridors.classifySecurity(system.security), row = rows[band];
    if (!row) { excludedBelts++; continue; }
    assert.ok(Number.isSafeInteger(belt.itemID) && belt.itemID > 0 && belt.itemID < 500_000_000);
    minBeltID = Math.min(minBeltID, belt.itemID); maxBeltID = Math.max(maxBeltID, belt.itemID);
    row.eligibleBelts++; row.eligibleSystems.add(system.solarSystemID);
    const rocks = policy.definitions(belt, band);
    if (!rocks.length) continue;
    row.occupiedBelts++; occupiedSystems[band].add(system.solarSystemID);
    assert.equal(rocks.length, 2);
    assert.equal(rocks.reduce((sum, rock) => sum + rock.quantity * 10, 0), policy.CAP_M3[band]);
    for (const rock of rocks) {
      assert.ok(!identities.has(rock.itemID)); identities.add(rock.itemID);
      const nextID = policy.entityID(belt.itemID, 2, rock.itemID % 2);
      assert.ok(!identities.has(nextID)); identities.add(nextID);
      row.firstGenerationRocks++; row.firstGenerationM3 += rock.quantity * 10;
      row.firstGenerationByTier[rock.tier] = (row.firstGenerationByTier[rock.tier] || 0) + 1;
      row.firstGenerationByGrade[rock.grade]++;
      for (const material of profiles.get(rock.typeID).materials)
        addOutput(row.firstGenerationOutputs, material.materialTypeID, rock.quantity / 100 * material.quantity);
    }
  }
  function namedOutputs(outputs) {
    return Object.entries(outputs).map(([typeID, quantity]) => ({ typeID: Number(typeID), name: types.get(Number(typeID))?.name, quantity }))
      .sort((a, b) => a.typeID - b.typeID);
  }
  for (const [band, row] of Object.entries(rows)) {
    row.eligibleSystems = row.eligibleSystems.size;
    row.occupiedSystems = occupiedSystems[band].size;
    row.expectedOccupiedBelts = row.eligibleBelts * policy.PRESENCE;
    row.expectedStandingM3 = row.expectedOccupiedBelts * policy.CAP_M3[band];
    row.maximumRenewalM3PerOnlineHour = row.firstGenerationM3 / (policy.RENEWAL_MS / 3_600_000);
    const allowed = policy.tiers(band), unitsPerRock = policy.CAP_M3[band] / 2 / 10;
    for (const ore of policy.ORES.filter(ore => allowed.includes(ore.tier))) {
      const tierWeight = allowed.length === 1 ? 1 : ore.tier === allowed[0] ? 2 / 3 : 1 / 3;
      const probability = tierWeight / 4 * policy.GRADE_WEIGHTS[ore.grade];
      const expectedRocks = row.expectedOccupiedBelts * 2 * probability;
      for (const material of profiles.get(ore.typeID).materials) {
        addOutput(row.expectedOutputsAt100Percent, material.materialTypeID, expectedRocks * unitsPerRock / 100 * material.quantity);
        addOutput(row.expectedOutputsAt50Percent, material.materialTypeID,
          expectedRocks * Math.floor(unitsPerRock / 100 * material.quantity * 0.5));
      }
    }
    for (const key of ["firstGenerationOutputs", "expectedOutputsAt100Percent", "expectedOutputsAt50Percent"])
      row[key] = namedOutputs(row[key]);
  }
  return { schema: "x-eve.moon-belt-supply-audit.v1", policyRevision: policy.REVISION,
    worldOpened: false, rawGrades: policy.ORES.length, compressedCargoGrades: 60, inventoryCompared,
    sources, totalStaticSystems: systems.length, totalStaticBelts: belts.length, excludedBelts,
    beltIDRange: { min: minBeltID, max: maxBeltID }, distinctTwoGenerationIDs: identities.size,
    policy: { eligibleBeltChance: policy.PRESENCE, maxRocksPerBelt: 2, capM3: policy.CAP_M3,
      tierWeights: { highsec: { R4: 2 / 3, R8: 1 / 3 }, nullsec: { R16: 2 / 3, R32: 1 / 3 }, lowsec: { R64: 1 } },
      gradeWeights: policy.GRADE_WEIGHTS, renewalOnlineHours: policy.RENEWAL_MS / 3_600_000 }, bands: rows,
    interpretation: "Potential standing geology, before mining/waste/hauling. Renewal throughput is an upper envelope assuming instantaneous full depletion; mining and travel add time. 50% refining is illustrative, not a live pilot/dock yield. Existing artificial fields and native moon extractions are not counted. No price or funded sale is inferred." };
}
if (require.main === module) {
  const argv = process.argv.slice(2), argument = flag => argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined;
  const result = audit({ inventoryPath: argument("--inventory"), referenceRoot: argument("--reference-root") });
  const output = `${JSON.stringify(result, null, 2)}\n`;
  if (argument("--out")) fs.writeFileSync(argument("--out"), output);
  process.stdout.write(output);
}
module.exports = { audit };
