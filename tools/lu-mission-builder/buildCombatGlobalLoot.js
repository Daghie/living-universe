"use strict";

// +510 global combat missions (owner 2 Dec 2026): builds
// server/src/_secondary/luMissions/generated/combat-global-loot.json - the guaranteed loot of every rat in
// these missions - from the committed combat-global.json and the 261126.2 reference data.
//
//   node tools/lu-mission-builder/buildCombatGlobalLoot.js           write the loot file and print a summary
//   node tools/lu-mission-builder/buildCombatGlobalLoot.js --check   rebuild in memory; exit 1 if it differs
//
// Why: buildCombatGlobal.js points every wave ship at an LU copy of its stock profile
// (lu_global_<group>_<stock profileID>). The stock profile's own loot table is a belt table with an
// emptyChance (0.22 small / 0.18 medium / 0.08 large), so "every rat drops loot" (owner 2 Dec 2026) would
// still leave empty wrecks. Each group gets one table per hull size: the same belt selectors (same T1/meta
// loot, no faction/deadspace), emptyChance 0 and at least one entry. A rat's LU profile names its group's
// table, so the guarantee lives in the mission's own profiles and never changes a belt rat's loot.
//
// Reads the committed catalog plus _local/gameStore/data (static reference data, never a world save).

const fs = require("fs");
const path = require("path");
const { REPO_ROOT, createReferences } = require("./references");
const globalRosters = require("./globalRosters");

const CATALOG = path.join(REPO_ROOT, "server", "src", "_secondary", "luMissions", "generated", "combat-global.json");
const OUTPUT = path.join(REPO_ROOT, "server", "src", "_secondary", "luMissions", "generated",
  "combat-global-loot.json");
const TABLE_PREFIX = "lu_global_";
const PROFILE_PREFIX = "lu_global_";
const SIZE_TABLES = Object.freeze({ small: "loot_belt_normal_small", medium: "loot_belt_normal_medium",
  large: "loot_belt_normal_large" });
// P4 mission-safe ranges (plan P4 scaled profiles): a stock belt/deadspace behaviour can aggro far beyond
// the mission room (the Clone Soldier belt behaviour is 200 km/300 km leash; some navy commanders 250 km;
// a Sleeper Psychopomp 330 km). The copied profile gets a mission-only behaviour row capped to the
// mission norm P0 measured (<=60 km aggression, <=90 km leash); nothing else in the row changes.
const MISSION_AGGRESSION_METERS = 60000;
const MISSION_LEASH_METERS = 90000;

function profileIDsOf(catalog) {
  // groupKey -> Set(stock profileID), from every mission's own site (a site belongs to one group).
  const byGroup = new Map();
  for (const row of catalog.missions || []) {
    const site = catalog.sites && catalog.sites[row.site];
    if (!site || !Array.isArray(site.waves)) throw new Error(`combatGlobalLoot: row ${row.contentID} has no site waves`);
    if (!byGroup.has(row.groupKey)) byGroup.set(row.groupKey, new Set());
    const profiles = byGroup.get(row.groupKey);
    for (const wave of site.waves) {
      for (const ship of wave.ships || []) {
        const profileID = String(ship[0] || "");
        const prefix = `${PROFILE_PREFIX}${row.groupKey}_`;
        if (!profileID.startsWith(prefix)) {
          throw new Error(`combatGlobalLoot: ${row.site}: ship profile ${profileID} is not ${prefix}...`);
        }
        profiles.add(profileID.slice(prefix.length));
      }
    }
  }
  return byGroup;
}

function buildCombatGlobalLoot({ catalog, references = createReferences() } = {}) {
  catalog = catalog || JSON.parse(fs.readFileSync(CATALOG, "utf8"));
  const failures = [];
  const profiles = references.profiles();
  const tables = new Map(); // group|size -> table row
  const lootProfiles = new Map();
  const behaviorProfiles = new Map(); // mission-safe behaviour rows, by ID

  // The profile's stock behaviour, capped to the mission norm when it reaches outside the room. Returns
  // the behaviour profile ID the copied profile must use (the stock ID when it is already mission-safe).
  function missionBehaviorOf(profile, where) {
    const stock = references.behaviorProfile(profile.behaviorProfileID);
    if (!stock) {
      failures.push(`${where}: profile ${profile.profileID} behaviour ${profile.behaviorProfileID} is not in the reference data`);
      return null;
    }
    const aggression = Number(stock.aggressionRangeMeters) || 0;
    const leash = Number(stock.leashRangeMeters) || 0;
    if (aggression <= MISSION_AGGRESSION_METERS && leash <= MISSION_LEASH_METERS) return stock.behaviorProfileID;
    const behaviorProfileID = `${PROFILE_PREFIX}mission_${stock.behaviorProfileID}`;
    if (!behaviorProfiles.has(behaviorProfileID)) {
      behaviorProfiles.set(behaviorProfileID, {
        ...JSON.parse(JSON.stringify(stock)),
        behaviorProfileID,
        aggressionRangeMeters: Math.min(aggression || MISSION_AGGRESSION_METERS, MISSION_AGGRESSION_METERS),
        leashRangeMeters: Math.min(leash || MISSION_LEASH_METERS, MISSION_LEASH_METERS),
        description: `${stock.description || stock.name || stock.behaviorProfileID} LU global mission copy: ` +
          "mission-room aggression/leash.",
      });
    }
    return behaviorProfileID;
  }

  function stockTableOf(profileID, where) {
    const profile = profiles.get(profileID);
    if (!profile) {
      failures.push(`${where}: stock profile ${profileID} is not in the reference data`);
      return null;
    }
    const belt = Object.entries(SIZE_TABLES).find(([, tableID]) => profile.lootTableID === tableID)?.[0] || null;
    // P4: the group's own ships (Sleeper/Trig/Drifter/incursion/EDENCOM families) sit on pending loot
    // tables; the ship's hull class then decides which belt table's selectors the guaranteed table copies.
    const size = belt || globalRosters.lootSizeOf(globalRosters.hullClassOf(references, profile.shipTypeID));
    if (!size) {
      failures.push(`${where}: stock profile ${profileID} (lootTableID ${profile.lootTableID}) has no hull class for a belt table size`);
      return null;
    }
    return { profile, size };
  }

  // One table per (group, hull size) actually used, copied from the belt table of that size: same
  // selectors and quantities, but emptyChance 0 and at least one entry (the owner's "every rat drops").
  function tableFor(groupKey, size) {
    const key = `${groupKey}|${size}`;
    if (tables.has(key)) return tables.get(key);
    const source = references.lootTable(SIZE_TABLES[size]);
    if (!source || !Array.isArray(source.selectors) || source.selectors.length === 0) {
      throw new Error(`combatGlobalLoot: reference table ${SIZE_TABLES[size]} is missing or has no selectors`);
    }
    const table = {
      lootTableID: `${TABLE_PREFIX}${groupKey}_${size}`,
      name: `LU Global Mission Loot - ${groupKey} ${size}`,
      description: `Guaranteed low-tier mission loot for the ${groupKey} global missions' ${size} hulls. ` +
        "Same selectors as the belt table of the size, emptyChance 0 and at least one entry, so every " +
        "destroyed mission rat drops loot. Faction, deadspace and officer items are excluded by the selectors.",
      mode: source.mode || "rule",
      minEntries: 1,
      maxEntries: Math.max(1, Number(source.maxEntries) || 1),
      emptyChance: 0,
      allowDuplicates: source.allowDuplicates === true,
      selectors: JSON.parse(JSON.stringify(source.selectors)),
    };
    tables.set(key, table);
    return table;
  }

  for (const [groupKey, stockIDs] of profileIDsOf(catalog)) {
    for (const stockID of [...stockIDs].sort()) {
      const found = stockTableOf(stockID, `group ${groupKey}`);
      if (!found) continue;
      const profileID = `${PROFILE_PREFIX}${groupKey}_${stockID}`;
      if (lootProfiles.has(profileID)) {
        failures.push(`${profileID}: duplicate LU profile`);
        continue;
      }
      const table = tableFor(groupKey, found.size);
      const behaviorProfileID = missionBehaviorOf(found.profile, `group ${groupKey}`);
      // Deserter groups (globalRosters.deserterNameOf): the copy is a renamed deserter with no empire faction,
      // so killing it costs no standing with the empire it was named for.
      const deserter = globalRosters.DESERTER_GROUPS.includes(groupKey);
      const stockName = String(found.profile.name || "");
      const displayName = globalRosters.deserterNameOf(groupKey, stockName);
      lootProfiles.set(profileID, {
        // The whole stock row (same hull, name, corporation, faction, behaviour, loadout) with only the
        // ID, the loot table and (when the stock behaviour reaches outside the room) the mission-safe
        // behaviour copy replaced; aliases are dropped so a name query never becomes ambiguous.
        ...JSON.parse(JSON.stringify(found.profile)),
        profileID,
        lootTableID: table.lootTableID,
        ...(behaviorProfileID ? { behaviorProfileID } : {}),
        ...(deserter ? {
          name: displayName,
          ...(found.profile.shipNameTemplate ? { shipNameTemplate: globalRosters.deserterNameOf(groupKey, found.profile.shipNameTemplate) } : {}),
          factionID: 0, corporationID: 0, allianceID: 0,
        } : {}),
        description: `${found.profile.description || found.profile.name} LU global mission copy: guaranteed loot.`,
        aliases: [],
      });
    }
  }

  // Every ship of every site must resolve to a generated LU profile (a missed ship would spawn on its
  // stock belt table and could wreck empty).
  for (const row of catalog.missions || []) {
    const site = catalog.sites[row.site];
    for (const wave of site.waves || []) {
      for (const ship of wave.ships || []) {
        if (!lootProfiles.has(String(ship[0]))) failures.push(`${row.site}: ship ${ship[0]} has no LU profile`);
      }
    }
  }

  const output = {
    version: 1,
    generatedBy: "tools/lu-mission-builder/buildCombatGlobalLoot.js",
    source: "combat-global.json",
    tablePrefix: TABLE_PREFIX,
    profilePrefix: PROFILE_PREFIX,
    tables: [...tables.values()].sort((a, b) => String(a.lootTableID).localeCompare(String(b.lootTableID))),
    behaviorProfiles: [...behaviorProfiles.values()]
      .sort((a, b) => String(a.behaviorProfileID).localeCompare(String(b.behaviorProfileID))),
    profiles: Object.fromEntries([...lootProfiles.entries()].sort(([left], [right]) => left.localeCompare(right))),
  };
  return { output, failures };
}

function main(argv) {
  const { output, failures } = buildCombatGlobalLoot();
  const serialised = `${JSON.stringify(output, null, 1)}\n`;
  process.stdout.write(`LU combatGlobal loot: ${output.tables.length} tables, ` +
    `${Object.keys(output.profiles).length} mission-only profiles, ` +
    `${output.behaviorProfiles.length} mission-safe behaviour rows\n`);
  if (failures.length) {
    process.stderr.write(`BUILD FAILED (${failures.length}):\n${failures.slice(0, 40).map((line) => `  ${line}`).join("\n")}\n`);
    return 1;
  }
  if (argv.includes("--check")) {
    const committed = fs.existsSync(OUTPUT) ? fs.readFileSync(OUTPUT, "utf8") : "";
    if (committed !== serialised) {
      process.stderr.write(`STALE: ${OUTPUT} differs from a fresh build; run buildCombatGlobalLoot.js\n`);
      return 1;
    }
    process.stdout.write("combat-global-loot.json is current\n");
    return 0;
  }
  fs.mkdirSync(path.dirname(OUTPUT), { recursive: true });
  fs.writeFileSync(OUTPUT, serialised);
  process.stdout.write(`wrote ${OUTPUT} (${serialised.length} bytes)\n`);
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { OUTPUT, CATALOG, TABLE_PREFIX, PROFILE_PREFIX, SIZE_TABLES, buildCombatGlobalLoot };
