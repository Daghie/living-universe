"use strict";

// +510 global combat missions, P3 difficulty caps (plan 11 section 5 P3, rows section 6 R4).
// The builder check (tools/lu-mission-builder/difficultyCaps.js) must FAIL on:
//   - a site over 130 % of its level's stock median dps (the 2x mutant below);
//   - an incursion battleship in an L4 site (hard hull below L5);
//   - an EWAR ship in an L1 site (L1-L2: no EWAR, no neutralizer);
// and every one of the 510 generated sites must pass. The old block-1 catalog is pinned byte for byte:
// P3 caps the NEW global sites only and the 1,170 old missions must stay unchanged.
//
// RED proof on the P2 head 51b82b055: difficultyCaps.js does not exist there, so the four cap rows throw
// (MODULE_NOT_FOUND) while the block-1 pin row still passes. The committed regenerated catalog's own stats
// are cross-checked against the same hull measurement (a hand-edited stats.dps cannot hide a dps breach).

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const reference = require("./helpers/referenceData").linkReferenceData();
const needsReference = { skip: reference.available ? false : reference.reason };

const GENERATED = path.join(__dirname, "..", "src", "_secondary", "luMissions", "generated");
const CATALOG_PATH = path.join(GENERATED, "combat-global.json");
const COMBAT_PATH = path.join(GENERATED, "combat.json");
const catalog = JSON.parse(fs.readFileSync(CATALOG_PATH, "utf8"));
const combatCatalogData = JSON.parse(fs.readFileSync(COMBAT_PATH, "utf8"));

const contentIds = require("../src/_secondary/luMissions/contentIds");
const plan = require("../src/_secondary/luMissions/combatGlobalPlan");
const GROUP_KEYS = contentIds.COMBAT_GLOBAL_ALL_GROUP_KEYS;

// The block-1 catalog bytes are frozen for P3 ("old sites pass unchanged - they must"). PORTIN: the port tree
// ships the 48M1 known-reds catalog (same 1,170 missions/dungeons/envelope/text/band, pay identical; the deltas
// are decor scenery, 13 serpentis L5 'SafeGuard'->'Safeguard' labels and pay.4's stock sample count 180->193),
// so the freeze is the port baseline: any P3/P4 build that moves a block-1 byte turns this row red.
// The block-1 ORIGINAL missions (the 13 original bases, 1,170 missions) are frozen: a digest over their rows, sites, decor, text and the
// shared tables. The 12 Dec 2026 variety batch appended nine more bases to combat.json, so the whole-file hash no longer applies; this
// digest was taken from the committed file BEFORE the batch and equals the one of the batch's file, i.e. nothing original moved.
const ORIGINAL_BASES = ["listeningPost", "supplyCacheRaid", "smugglerWaystation", "hiddenShipyard", "convoyAmbush", "commandRelay",
  "boosterLab", "gateCamp", "miningColonyRaid", "slaverCompound", "wreckYard", "fuelDepot", "asteroidHideout"];
// 16 Dec 2026 (pull request 772 rebuild): the 197 original sites that the rebuilt builder changes (listed in helpers/pr772RebuiltSites.js,
// owner: "(b) rebuild the combat mission data with the builder (one source of truth)") are excluded here and pinned in luMissionsCombatRebuiltSites.test.js.
const REBUILT_SITES = new Set(require("./helpers/pr772RebuiltSites").REBUILT_COMBAT_SITES);
function frozenBlock1Digest(data) {
  const isOriginal = (key) => ORIGINAL_BASES.includes(String(key).split(":")[0]);
  const hash = crypto.createHash("sha256");
  const rows = data.missions.filter((row) => ORIGINAL_BASES.includes(row.base) && !REBUILT_SITES.has(row.site));
  for (const row of rows) hash.update(JSON.stringify(row) + "\n");
  for (const key of Object.keys(data.sites).filter((key) => isOriginal(key) && !REBUILT_SITES.has(key)).sort()) hash.update(key + JSON.stringify(data.sites[key]) + "\n");
  for (const key of Object.keys(data.decor).filter(isOriginal).sort()) hash.update(key + JSON.stringify(data.decor[key]) + "\n");
  for (const row of rows) hash.update(row.textKey + JSON.stringify(data.text[row.textKey]) + "\n");
  hash.update(JSON.stringify([data.band, data.pay, data.envelope, data.dungeons, data.textCommon]));
  return hash.digest("hex");
}
// 12 Dec 2026: re-pinned when big waves were split into staggered ones (same ships, stats and pay).
// 16 Dec 2026: re-pinned to the digest of the old sites OUTSIDE the 271 rebuilt ones (same value with the author's and the rebuilt combat.json: nothing else moved).
const FROZEN_BLOCK1_DIGEST = "da7c17792a89ea496728a561d858d42c550f78ad45ae2127d088b538475639b8";
// The stock level medians the caps are read from (combat.json envelope.dps; section 2 of the plan).
const STOCK_DPS = { 1: 14.1, 2: 116.6, 3: 415.7, 4: 1624.1, 5: 3062.4 };
const SITES_PER_LEVEL = { 1: 237, 2: 267, 3: 309, 4: 282, 5: 297 }; // 135/150/180/165/180 before the 12 Dec 2026 variety bases

// Loaded lazily so the pre-P3 base fails row by row (MODULE_NOT_FOUND), not at file load.
const caps = () => require("../../tools/lu-mission-builder/difficultyCaps");
const refs = () => require("../../tools/lu-mission-builder/references").createReferences();

const cloneCatalog = () => JSON.parse(JSON.stringify(catalog));
const siteOfLevel = (data, level) => Object.keys(data.sites).find((key) => Number(key.split(":")[3]) === level);

test("P3 caps: all 1392 generated sites pass the level caps, with the level medians pinned", needsReference, () => {
  const references = refs();
  const failures = caps().checkCatalog(catalog, { references });
  assert.deepEqual(failures, [], `cap failures: ${JSON.stringify(failures.slice(0, 5))}`);

  const byLevel = {};
  for (const [siteKey, site] of Object.entries(catalog.sites)) {
    const level = Number(siteKey.split(":")[3]);
    byLevel[level] = (byLevel[level] || 0) + 1;
    const cap = STOCK_DPS[level] * caps().DPS_CAP_RATIO;
    const dps = caps().shipDps(references, site);
    assert.ok(dps <= cap + 1e-9, `${siteKey}: ${dps} dps over the L${level} cap ${cap}`);
    assert.equal(site.stats.dps, dps, `${siteKey}: the catalog stat is the hull measurement`);
    assert.ok(site.stats.ratio >= catalog.band.min && site.stats.ratio <= catalog.band.max,
      `${siteKey}: difficulty ${site.stats.ratio} inside the band`);
  }
  assert.deepEqual(byLevel, SITES_PER_LEVEL);

  // (b/c) L1-L2: every ship a plain frigate (no EWAR, no neutralizer).
  for (const level of [1, 2]) {
    for (const [siteKey, site] of Object.entries(catalog.sites)) {
      if (Number(siteKey.split(":")[3]) !== level) continue;
      for (const wave of site.waves) {
        for (const ship of wave.ships) {
          const facts = caps().shipFacts(references, ship);
          assert.equal(facts.hullClass, "frigate", `${siteKey}: ${facts.profileID} is a frigate`);
          assert.deepEqual(facts.ewar, [], `${siteKey}: ${facts.profileID} carries no EWAR`);
        }
      }
    }
  }
  // (b) L3 at most 1 jammer/neutralizer ship, L4 at most 2.
  const JAM_NEUT_CAP = { 3: 1, 4: 2 };
  for (const [level, cap] of Object.entries(JAM_NEUT_CAP)) {
    for (const [siteKey, site] of Object.entries(catalog.sites)) {
      if (Number(siteKey.split(":")[3]) !== Number(level)) continue;
      const count = site.waves.flatMap((wave) => wave.ships)
        .filter((ship) => caps().shipFacts(references, ship).jamNeut).length;
      assert.ok(count <= cap, `${siteKey}: ${count} jammer/neutralizer ships (cap ${cap})`);
    }
  }
  // (d) no hard hull below L5.
  for (const [siteKey, site] of Object.entries(catalog.sites)) {
    if (Number(siteKey.split(":")[3]) >= 5) continue;
    for (const wave of site.waves) {
      for (const ship of wave.ships) {
        assert.equal(caps().hardHullOf(caps().shipFacts(references, ship)), null,
          `${siteKey}: ${ship[0]} is not a hard hull below L5`);
      }
    }
  }
});

test("P3 caps: the per-group max-level table is exactly the plan's", () => {
  const levelsByGroup = {};
  for (const row of catalog.missions) {
    (levelsByGroup[row.groupKey] = levelsByGroup[row.groupKey] || new Set()).add(row.level);
  }
  for (const groupKey of GROUP_KEYS) {
    const expected = plan.GROUP_LEVELS[groupKey];
    const actual = [...(levelsByGroup[groupKey] || [])].sort((a, b) => a - b);
    assert.deepEqual(actual, [...expected].sort((a, b) => a - b), `${groupKey}: levels = the plan table`);
    assert.equal(Math.max(...actual), Math.max(...expected), `${groupKey}: max level respected`);
    for (const level of expected) {
      assert.equal(catalog.missions.filter((row) => row.groupKey === groupKey && row.level === level).length,
        plan.GROUP_BASE_INDEXES[groupKey].length * 3, `${groupKey} L${level}: ${plan.GROUP_BASE_INDEXES[groupKey].length} bases x 3 jobs`);
    }
  }
});

test("P3 caps bite: a site at twice the level dps cap fails", needsReference, () => {
  const references = refs();
  const mutant = cloneCatalog();
  // Grow the highest-dps L1 site with copies of its strongest (plain frigate) ship until it is over 2x the
  // level cap. All L1 ships are plain frigates, so only the dps rule can fire.
  const siteKey = Object.keys(mutant.sites)
    .filter((key) => Number(key.split(":")[3]) === 1)
    .sort((a, b) => caps().shipDps(references, mutant.sites[b]) - caps().shipDps(references, mutant.sites[a]))[0];
  const site = mutant.sites[siteKey];
  const cap = STOCK_DPS[1] * caps().DPS_CAP_RATIO;
  const strongest = site.waves.flatMap((wave) => wave.ships)
    .map((ship) => ({ ship, dps: caps().shipFacts(references, ship).dps }))
    .sort((a, b) => b.dps - a.dps)[0].ship;
  for (let step = 0; step < 200 && caps().shipDps(references, site) <= cap * 2; step += 1) site.waves[0].ships.push(strongest);
  assert.ok(caps().shipDps(references, site) > cap * 2, `${siteKey}: the mutant is over 2x the L1 cap`);
  assert.deepEqual(caps().checkCatalog(mutant, { references }).filter((failure) => failure.rule !== "dps"), [],
    "the grown site only breaks the dps cap");
  const failures = caps().checkCatalog(mutant, { references });
  assert.ok(failures.some((failure) => failure.siteKey === siteKey && failure.rule === "dps"),
    `${siteKey}: the over-cap dps is caught`);
});

test("P3 caps bite: an incursion battleship in an L4 site fails", needsReference, () => {
  const references = refs();
  const mutant = cloneCatalog();
  const siteKey = siteOfLevel(mutant, 4);
  // Incursion Sansha's Nation Battleship (type 2855, "Intaki Colliculus").
  mutant.sites[siteKey].waves[0].ships[0] = ["lu_global_incursion_parity_incursion_sansha_2855_intaki_colliculus", 2855, "Intaki Colliculus"];
  const failures = caps().checkCatalog(mutant, { references });
  assert.ok(failures.some((failure) => failure.siteKey === siteKey && failure.rule === "hardHull"),
    `${siteKey}: the incursion battleship below L5 is caught`);
});

test("P3 caps bite: an EWAR ship in an L1 site fails", needsReference, () => {
  const references = refs();
  const mutant = cloneCatalog();
  const siteKey = siteOfLevel(mutant, 1);
  // Pithi Saboteur (type 17002): a Deadspace Guristas frigate whose hull carries entity ECM.
  mutant.sites[siteKey].waves[0].ships[0] = ["lu_global_mordu_parity_pithi_saboteur", 17002, "Pithi Saboteur"];
  const facts = caps().shipFacts(references, mutant.sites[siteKey].waves[0].ships[0]);
  assert.equal(facts.hullClass, "frigate", "the mutant is still a frigate, so only the EWAR rule can bite");
  assert.ok(facts.ewar.includes("ecm"), "the mutant hull carries entity ECM");
  const failures = caps().checkCatalog(mutant, { references });
  assert.ok(failures.some((failure) => failure.siteKey === siteKey && failure.rule === "ewar"),
    `${siteKey}: the L1 EWAR ship is caught`);
});

test("P3 caps are a builder gate: a fresh build reports no cap failures and is the committed catalog",
  needsReference, () => {
    const builder = require("../../tools/lu-mission-builder/buildCombatGlobal");
    const { serialise } = require("../../tools/lu-mission-builder/buildCombat");
    const built = builder.buildCombatGlobal({ references: refs() });
    assert.deepEqual(built.failures, [], "the builder gate reports no cap failure");
    // The committed catalog is exactly a fresh build: the fit is deterministic and nothing was hand-edited.
    assert.equal(serialise(built.catalog), fs.readFileSync(CATALOG_PATH, "utf8"), "committed catalog = fresh build");
    // P4 group rosters re-fitted the catalog: the group's own ships need fewer cap resizes than the
    // P3 host-pirate copies (P3 touched 171; P4 touched 159 of 510). The five deserter groups add
    // their own pools, so the 1392-site build touches 594 (313 before the 12 Dec 2026 clone and deserter fix, 311 after it, 356 after the behaviour-EWAR cap fix, 594 with the variety bases); the pin still bites on a build that stops fitting.
    // 589 since the frigate cap (12 Dec 2026, waveLimits.js) changed the source sites.
    // 590 since the 16 Dec 2026 pull request 772 rebuild (owner: "(b) rebuild the combat mission data with the builder (one source of truth)"; 589 before).
    assert.equal(built.fitted.length, 590, "the deserter build fit touched 590 sites");
    assert.ok(built.fitted.every((entry) => entry.changes.length > 0), "every fitted site has a change line");
  });

test("old sites pass unchanged: the original 1,170 block-1 missions are frozen (digest), block 1 now holds 1,650", () => {
  assert.equal(frozenBlock1Digest(combatCatalogData), FROZEN_BLOCK1_DIGEST, "the original block-1 missions are frozen");
  assert.equal(combatCatalogData.missions.filter((row) => row.design < 39).length, 1170, "block 1 keeps its 1,170 original missions");
  assert.equal(combatCatalogData.missions.length, 1650, "plus 480 variety missions");
  for (const row of combatCatalogData.missions) {
    assert.equal(contentIds.parseContentID(row.contentID).kind, "combat", `old ID ${row.contentID} keeps its kind`);
    assert.ok(row.contentID < contentIds.COMBAT_GLOBAL_BASE, `old ID ${row.contentID} stays out of block 2`);
  }
  assert.equal(catalog.missions.length, 1392, "the new catalog is the 1392 block-2+3 missions");
  for (const row of catalog.missions) assert.equal(contentIds.parseContentID(row.contentID).kind, "combatGlobal");
});
