"use strict";

// +510 global combat missions (owner GO 2 Dec 2026): builds
// server/src/_secondary/luMissions/generated/combat-global.json from generated/combat.json and the
// fixed ID plan (server/src/_secondary/luMissions/combatGlobalPlan.js).
//
//   node tools/lu-mission-builder/buildCombatGlobal.js           write the catalog and print a summary
//   node tools/lu-mission-builder/buildCombatGlobal.js --check   rebuild in memory; exit 1 if the file differs
//   --accept-changes   allow a changed or vanished content ID (default: refused, like buildCombat.js)
//
// P1 skeleton (plan 11 section 5): the ID block, the catalog kind, real stock scenery, the pinned stock
// dungeons and band-sized sites. The sites are COPIED from the proven block-1 catalog of the same base
// design, host pirate faction and level (same rooms, decor, waves and ship mix; the band was checked by
// buildCombat.js when combat.json was built). P2 (2 Dec 2026) adds the connected chains (five chains of
// three per group-level, part N in JOBS order) and each mission's reward from the level pay and the
// site's difficulty ratio, so an offer path without a generator (the stock chain continuation) still
// pays the table. P2 also repoints every wave ship at a guaranteed-loot LU profile (combat-global-loot
// builder); P5 replaces the words and P6 wires the first offer. P3 (2 Dec 2026) fits a copied site to the
// level difficulty caps (difficultyCaps.js: L1-L2 plain frigates, jammer/neutralizer counts, dps <=130 %
// of the level median) by resizing only the ships that break a cap, within the 70-130 % EHP band, and then
// fails the build unless every site passes the caps. P4 (2 Dec 2026) replaces every copied wave ship with
// the group's OWN reference ships (globalRosters.js: closest EHP same hull class, L1-L2 plain frigates,
// hard hulls only at L5), so a Mordu site fights Mordu hulls instead of the host pirate's; the fit then
// runs on the group's own level pool. Old block-1 sites are read, never written. The IDs do
// not move while the block is uninstalled; once installed a changed mission needs a new ID.
//
// Reads committed catalogs only (no world or market database), so the build is byte-identical anywhere.

const fs = require("fs");
const path = require("path");
const { REPO_ROOT, createReferences } = require("./references");
const { DESIGNS, JOBS } = require("./combatDesigns");
const { serialise, dedupeText, CAPS } = require("./buildCombat");
const { measureEntries, BAND } = require("./envelope");
const difficultyCaps = require("./difficultyCaps");
const globalRosters = require("./globalRosters");
const { groupText } = require("./combatGlobalText");
const plan = require("../../server/src/_secondary/luMissions/combatGlobalPlan");
const contentIds = require("../../server/src/_secondary/luMissions/contentIds");
const combatGlobalCatalog = require("../../server/src/_secondary/luMissions/combatGlobalCatalog");

const OUTPUT = path.join(REPO_ROOT, "server", "src", "_secondary", "luMissions", "generated", "combat-global.json");
const SOURCE = path.join(REPO_ROOT, "server", "src", "_secondary", "luMissions", "generated", "combat.json");
const LEVELS = [1, 2, 3, 4, 5];

// Every group in ID order: the nine block-2 groups (contentIds.COMBAT_GLOBAL_GROUP_KEYS) then the four
// block-3 deserter groups (COMBAT_GLOBAL2_GROUP_KEYS, owner 5 Dec 2026). hostFaction = the stock pirate
// whose scenery, stock dungeon and site layout the group's sites borrow. P0 resolves the Trig/Sleeper/
// Drifter dungeons; until then sanshas/angels, as plan 11 section 5 P2 says.
const GROUPS = Object.freeze([
  { key: "mordu", label: "Mordu's Legion", hostFaction: "guristas" },
  { key: "mercs", label: "Mercenary raiders", hostFaction: "angels" },
  { key: "deserters", label: "Amarr Navy deserters", hostFaction: "blood" },
  { key: "eom", label: "Equilibrium of Mankind", hostFaction: "blood" },
  { key: "clones", label: "Clone soldiers", hostFaction: "serpentis" },
  { key: "incursion", label: "Sansha's Nation incursion", hostFaction: "sanshas" },
  { key: "trig", label: "Triglavian Collective", hostFaction: "sanshas" },
  { key: "sleepers", label: "Sleepers", hostFaction: "angels" },
  { key: "drifters", label: "Drifters", hostFaction: "sanshas" },
  { key: "caldari_deserters", label: "Caldari Navy deserters", hostFaction: "blood" },
  { key: "minmatar_deserters", label: "Republic Fleet deserters", hostFaction: "blood" },
  { key: "gallente_deserters", label: "Federation Navy deserters", hostFaction: "blood" },
  { key: "renegades", label: "Outlaws and renegades", hostFaction: "blood" },
]);

const BASE_LABELS = Object.freeze({
  listeningPost: "Listening Post",
  supplyCacheRaid: "Supply Cache",
  smugglerWaystation: "Smuggler Waystation",
  hiddenShipyard: "Hidden Shipyard",
  convoyAmbush: "Convoy Ambush",
  commandRelay: "Command Relay",
  boosterLab: "Booster Lab",
  gateCamp: "Gate Camp",
  miningColonyRaid: "Mining Colony",
  slaverCompound: "Slaver Compound",
  wreckYard: "Wreck Yard",
  fuelDepot: "Fuel Depot",
  asteroidHideout: "Asteroid Hideout",
  beaconRace: "Beacon Race",
  siegeBattery: "Siege Battery",
  bloodPit: "Blood Pit",
  blackMarket: "Black Market",
  droneHive: "Drone Hive",
  researchLab: "Derelict Lab",
  ransomHulk: "Ransom Hulk",
  stolenArmory: "Stolen Armory",
  cultSanctum: "Cult Sanctum",
});

const SKELETON_LINES = Object.freeze({
  accepted: "Good. The bookmark is in your Agent Missions folder.",
  declined: "Very well. I will find another pilot for this.",
  quitted: "Then they keep operating. A pity.",
});

function baseLabelOf(designKey) {
  const label = BASE_LABELS[designKey];
  if (!label) throw new Error(`combatGlobal: no base label for ${designKey}`);
  return label;
}

// P1 words: one text per (group, base, job, level). P5 replaces them with the per-group lexicon;
// the shape (title + the seven message lines) is the one the shells and the stock dialog use.
function skeletonText(group, designKey, job, level, { target = "" } = {}) {
  const base = baseLabelOf(designKey);
  const jobLine = job === "destroy" ? `Destroy the ${target || "target"}.`
    : job === "recover" ? "Recover the item from the commander and bring it back to this station."
      : "Destroy every hostile ship at the site.";
  const scene = `${group.label} ships are operating from a ${base} in this system.`;
  return {
    title: `${group.label} ${base}`,
    lines: {
      "messages.mission.offered.agentsays": `${scene} ${jobLine} Level ${level} contract.`,
      "messages.mission.briefing": `${scene} ${jobLine}`,
      "messages.mission.accepted.agentsays": SKELETON_LINES.accepted,
      "messages.root.missioninprogress.agentsays": job === "destroy"
        ? `The ${target || "target"} is still standing. Destroy it.`
        : job === "recover" ? "I still need the item from the commander." : "The site is still held. Destroy every hostile ship.",
      "messages.mission.completed.agentsays": "The contract is complete. Good work, capsuleer.",
      "messages.mission.declined.agentsays": SKELETON_LINES.declined,
      "messages.mission.quitted.agentsays": SKELETON_LINES.quitted,
    },
  };
}

function checkSiteCaps(siteKey, site, failures) {
  for (const wave of site.waves) {
    if (!wave.ships.length || wave.ships.length > CAPS.npcsPerWave) failures.push(`${siteKey}: wave ${wave.label} has ${wave.ships.length} NPCs`);
  }
  if (site.rooms.length - 1 > CAPS.gates) failures.push(`${siteKey}: ${site.rooms.length - 1} gates`);
  if (!site.waves.some((wave) => wave.commander)) failures.push(`${siteKey}: no commander`);
  if (site.waves[site.waves.length - 1].room !== site.rooms.length - 1) failures.push(`${siteKey}: last wave not in the last room`);
}

// ---- P3 difficulty fitting -------------------------------------------------------------------------------
// A copied block-1 site is band-proven but not capped: its destroyer boss at L1, its cruisers at L2, its
// jammer/neutralizer battleships at L4 or its dps can break the plan's level caps (difficultyCaps.js).
// The fit finds, per (host faction), the stock block-1 ships it may copy instead: same hull class, no
// entity EWAR (L1-L2), no jammer/neutralizer, never a hard hull below L5, closest EHP, ties by profileID.
// It replaces only the ships that break a cap (one big hull becomes k twins so the site keeps its EHP),
// then recomputes the site stats and repairs the 70-130 % band and the dps cap. A site that already
// passes is untouched (same ships, same stats). The result is still a hard gate: checkCatalog below fails
// the build for any site the fit could not bring inside the caps.

// P4: replace every copied wave ship with the group's own roster ship of the stock slot's hull class,
// closest EHP to the stock ship (so a level keeps its difficulty shape). The P3 fit below then works on
// the group's own ships and only resizes what a cap still breaks.
function substituteGroupShips({ site, siteKey, groupKey, level, references, roster, envelope, failures }) {
  // Every wave keeps at least one ship through the fit, so `waves` ships is the site's minimum; a slot
  // over dpsCap/waves would put the irreducible site over the cap before any EHP-band work, and a slot
  // over bandMax/waves would overshoot the band ceiling of a one-ship-per-wave site.
  const waveCount = Math.max(1, (site.waves || []).length);
  const dpsCap = envelope && Number(envelope.dps) > 0 ? Number(envelope.dps) * difficultyCaps.DPS_CAP_RATIO : null;
  const maxDps = dpsCap ? dpsCap / waveCount : null;
  const maxEhp = envelope && Number(envelope.ehp) > 0 ? (Number(envelope.ehp) * BAND.max) / waveCount : null;
  for (const wave of site.waves || []) {
    for (let index = 0; index < wave.ships.length; index += 1) {
      const [stockProfileID, stockTypeID] = wave.ships[index];
      const facts = difficultyCaps.shipFacts(references, wave.ships[index]);
      const hullClass = references.hullClassOfType(stockTypeID) || facts.hullClass;
      if (!hullClass) {
        failures.push(`${siteKey}: stock ship ${stockProfileID} has no hull class`);
        continue;
      }
      const ship = globalRosters.pickRosterShip({ roster, hullClass, level, targetEhp: facts.ehp, envelope, maxDps, maxEhp });
      if (!ship) {
        failures.push(`${siteKey}: ${groupKey} has no ${hullClass} roster ship (slot ${stockProfileID})`);
        continue;
      }
      // Same wave slot, the group's hull and the group profile's display name (never a null label).
      wave.ships[index] = [ship.profileID, ship.typeID, ship.name];
    }
  }
}

// One fit pool per (group, level), built from the substituted sites of that group-level: a replacement
// never crosses into another group, and a band add takes a ship the group fields at that level.
function buildGroupPools(references, work) {
  const pools = new Map();
  for (const item of work) {
    const key = `${item.group.key}:${item.level}`;
    let pool = pools.get(key);
    if (!pool) pools.set(key, pool = new Map());
    for (const wave of item.site.waves || []) {
      for (const ship of wave.ships || []) {
        const facts = difficultyCaps.shipFacts(references, ship);
        const old = pool.get(facts.profileID);
        if (!old || facts.ehp > old.ehp) pool.set(facts.profileID, facts);
      }
    }
  }
  return pools;
}

// Deterministic twin: the eligible pool ship closest in EHP to `nearEhp`, or (largest) the biggest EHP.
function pickTwin(pool, predicate, { nearEhp = null, largest = false } = {}) {
  const rows = [...pool.values()].filter(predicate);
  if (!rows.length) return null;
  const byId = (a, b) => (a.profileID < b.profileID ? -1 : a.profileID > b.profileID ? 1 : 0);
  if (largest) return rows.sort((a, b) => b.ehp - a.ehp || byId(a, b))[0];
  return rows.sort((a, b) => Math.abs(a.ehp - nearEhp) - Math.abs(b.ehp - nearEhp) || byId(a, b))[0];
}

function twinLine(twin, count) {
  return `${count} x ${twin.profileID}`;
}

// Replace wave.ships[index] with `count` copies of the twin (stock profile ID; the caller prefixes it).
function putTwins(wave, index, twin, count) {
  wave.ships.splice(index, 1, ...Array.from({ length: count }, () => [twin.profileID, twin.typeID, twin.label]));
}

function measureSite(references, site) {
  const entries = site.waves.flatMap((wave) => wave.ships.map(([profileID, typeID]) => ({ profileID, typeID })));
  return measureEntries(references, entries);
}

/**
 * Fit one copied global site to the P3 caps. Returns { changed: [lines], errors: [lines] }; changed is empty
 * when the site's ships already passed (nothing is resized then). The site stats are always recomputed
 * from the ships: P4 substitutes the hulls even when no cap needs work, so the copied stats are stale.
 * `pool` is the group's own level pool (P4) of block-1-style ship facts.
 */
function fitSiteToCaps({ siteKey, site, level, host, groupKey, references, pool, envelope, band }) {
  const envEhp = Number(envelope && envelope.ehp);
  const envDps = Number(envelope && envelope.dps);
  const errors = [];
  if (!(envEhp > 0 && envDps > 0)) return { changed: [], errors: [`${siteKey}: no level envelope`] };
  const changed = [];
  const plainFrigate = (facts) => facts.hullClass === "frigate" && facts.ewar.length === 0;
  const noJamNeut = (facts) => !facts.jamNeut && !difficultyCaps.hardHullOf(facts);
  const broken = difficultyCaps.checkSite({ siteKey, site, references, stockDps: envDps, level }).length > 0;

  if (broken) {
    if (level <= 2) {
      // L1-L2: every ship a plain frigate (the plan's "all frigates and no EWAR/neut").
      for (const wave of site.waves) {
        for (let index = 0; index < wave.ships.length; index += 1) {
          const facts = difficultyCaps.shipFacts(references, wave.ships[index]);
          if (plainFrigate(facts)) continue;
          const twin = pickTwin(pool, plainFrigate, { nearEhp: facts.ehp });
          if (!twin) { errors.push(`${siteKey}: ${wave.label}: no plain frigate for ${facts.profileID}`); continue; }
          const count = Math.max(1, Math.round(facts.ehp / Math.max(1, twin.ehp)));
          putTwins(wave, index, twin, count);
          changed.push(`${wave.label}: ${facts.profileID} (${facts.hullClass || "unknown"}${facts.ewar.length ? "/" + facts.ewar.join("+") : ""}) -> ${twinLine(twin, count)}`);
          index += count - 1;
        }
      }
    } else {
      // L3/L4: keep the first `cap` jammer/neutralizer ships of the site, replace the rest.
      const cap = difficultyCaps.JAM_NEUT_CAP[level];
      if (cap !== undefined) {
        const seats = [];
        site.waves.forEach((wave, waveIndex) => wave.ships.forEach((ship, shipIndex) => {
          if (difficultyCaps.shipFacts(references, ship).jamNeut) seats.push({ waveIndex, shipIndex });
        }));
        for (let n = seats.length - 1; n >= cap; n -= 1) {
          const { waveIndex, shipIndex } = seats[n];
          const wave = site.waves[waveIndex];
          const facts = difficultyCaps.shipFacts(references, wave.ships[shipIndex]);
          const twin = pickTwin(pool, (candidate) => noJamNeut(candidate) && (!facts.hullClass || candidate.hullClass === facts.hullClass),
            { nearEhp: facts.ehp }) || pickTwin(pool, noJamNeut, { nearEhp: facts.ehp });
          if (!twin) { errors.push(`${siteKey}: ${wave.label}: no non-jam/neut twin for ${facts.profileID}`); continue; }
          const count = Math.max(1, Math.round(facts.ehp / Math.max(1, twin.ehp)));
          putTwins(wave, shipIndex, twin, count);
          changed.push(`${wave.label}: ${facts.profileID} (jam/neut) -> ${twinLine(twin, count)}`);
        }
      }
    }
    // Hard hulls below L5 (plan P3 d), recomputed after the replacements above.
    if (level < 5) {
      const seats = [];
      site.waves.forEach((wave, waveIndex) => wave.ships.forEach((ship, shipIndex) => {
        const facts = difficultyCaps.shipFacts(references, ship);
        const reason = difficultyCaps.hardHullOf(facts);
        if (reason) seats.push({ waveIndex, shipIndex, facts, reason });
      }));
      for (const seat of seats.reverse()) {
        const wave = site.waves[seat.waveIndex];
        const twin = pickTwin(pool, (candidate) => noJamNeut(candidate) && candidate.hullClass &&
          (!seat.facts.hullClass || candidate.hullClass === seat.facts.hullClass), { nearEhp: seat.facts.ehp }) ||
          pickTwin(pool, (candidate) => noJamNeut(candidate) && candidate.hullClass, { nearEhp: seat.facts.ehp });
        if (!twin) { errors.push(`${siteKey}: ${wave.label}: no twin for hard hull ${seat.facts.profileID}`); continue; }
        const count = Math.max(1, Math.round(seat.facts.ehp / Math.max(1, twin.ehp)));
        putTwins(wave, seat.shipIndex, twin, count);
        changed.push(`${wave.label}: ${seat.facts.profileID} (${seat.reason}) -> ${twinLine(twin, count)}`);
      }
    }
  }

  // Recompute the site stats, then keep the EHP band and the dps cap: add twins below the band, remove
  // ships above it or over the dps cap (never a commander, never a wave's last ship).
  const bandMin = Number(band && band.min) || 0.7;
  const bandMax = Number(band && band.max) || 1.3;
  const dpsCap = envDps * difficultyCaps.DPS_CAP_RATIO;
  let stats = measureSite(references, site);
  const addPredicate = level <= 2 ? plainFrigate : (facts) => noJamNeut(facts) && facts.hullClass;
  for (let step = 0; step < 400; step += 1) {
    let acted = false;
    if (stats.ehp < envEhp * bandMin) {
      // One add never overshoots the band: a group can field a hull far above the level median (an
      // incursion battleship next to a frigate site), so take the largest ship that still fits.
      const room = envEhp * bandMax - stats.ehp;
      const twin = pickTwin(pool, (facts) => addPredicate(facts) && facts.ehp <= room &&
        stats.dps + facts.dps <= dpsCap, { largest: true });
      const target = site.waves.filter((wave) => !wave.commander)
        .sort((a, b) => a.ships.length - b.ships.length)[0] || site.waves[0];
      if (twin && target && target.ships.length < CAPS.npcsPerWave) {
        target.ships.push([twin.profileID, twin.typeID, twin.label]);
        changed.push(`${target.label}: band add ${twin.profileID}`);
        stats = measureSite(references, site);
        acted = true;
      }
    }
    if (stats.dps > dpsCap) {
      let best = null;
      site.waves.forEach((wave, waveIndex) => {
        if (wave.commander || wave.ships.length <= 1) return;
        wave.ships.forEach((ship, shipIndex) => {
          const facts = difficultyCaps.shipFacts(references, ship);
          if (stats.ehp - facts.ehp < envEhp * bandMin) return;
          if (!best || facts.dps > best.dps || (facts.dps === best.dps && facts.ehp > best.ehp)) {
            best = { waveIndex, shipIndex, dps: facts.dps, ehp: facts.ehp };
          }
        });
      });
      if (best) {
        site.waves[best.waveIndex].ships.splice(best.shipIndex, 1);
        changed.push(`dps trim ${best.dps}`);
        stats = measureSite(references, site);
        acted = true;
      }
    }
    if (stats.ehp > envEhp * bandMax) {
      let best = null;
      site.waves.forEach((wave, waveIndex) => {
        if (wave.commander || wave.ships.length <= 1) return;
        wave.ships.forEach((ship, shipIndex) => {
          const facts = difficultyCaps.shipFacts(references, ship);
          if (!best || facts.ehp < best.ehp) best = { waveIndex, shipIndex, ehp: facts.ehp };
        });
      });
      if (best) {
        site.waves[best.waveIndex].ships.splice(best.shipIndex, 1);
        changed.push(`band trim ${best.ehp}`);
        stats = measureSite(references, site);
        acted = true;
      }
    }
    if (!acted) break;
  }
  if (stats.unknown && stats.unknown.length) errors.push(`${siteKey}: unknown ship type(s) ${stats.unknown.slice(0, 3).join(", ")}`);
  site.stats = {
    npcs: stats.npcs,
    ehp: stats.ehp,
    dps: stats.dps,
    bounty: stats.bounty,
    ratio: Math.round((stats.ehp / envEhp) * 1000) / 1000,
  };
  if (site.stats.ratio < bandMin || site.stats.ratio > bandMax) {
    errors.push(`${siteKey}: fitted EHP ratio ${site.stats.ratio} outside ${bandMin}-${bandMax}`);
  }
  return { changed, errors };
}

// The decor a site uses is the source site's own exact stock props, copied under the group's keys.
function copyDecor(sourceCatalog, trace, site, groupKey, failure) {
  const copied = {};
  for (const room of site.rooms) {
    const oldKey = String(room.decorKey || "");
    const prefix = `${trace.designKey}:${trace.hostFaction}:`;
    if (!oldKey.startsWith(prefix)) {
      failure(`${room.key}: decor key ${oldKey} is not ${prefix}...`);
      continue;
    }
    const newKey = `${trace.designKey}:${groupKey}:${oldKey.slice(prefix.length)}`;
    const props = sourceCatalog.decor && sourceCatalog.decor[oldKey];
    if (!Array.isArray(props)) {
      failure(`decor ${oldKey} missing from combat.json`);
      continue;
    }
    copied[newKey] = JSON.parse(JSON.stringify(props));
    room.decorKey = newKey;
  }
  return copied;
}

function buildCombatGlobal({ sourceCatalog, references } = {}) {
  // The plan and this builder must name the same groups in the same order (the ID index depends on it).
  if (GROUPS.length !== contentIds.COMBAT_GLOBAL_ALL_GROUP_KEYS.length ||
      GROUPS.some((group, index) => group.key !== contentIds.COMBAT_GLOBAL_ALL_GROUP_KEYS[index])) {
    throw new Error("combatGlobal: GROUPS order does not match contentIds.COMBAT_GLOBAL_ALL_GROUP_KEYS");
  }
  const source = sourceCatalog || JSON.parse(fs.readFileSync(SOURCE, "utf8"));
  const refs = references || createReferences();
  const { rosters } = globalRosters.buildGlobalRosters(refs);
  const failures = [];
  const fitted = [];
  const catalog = { version: 1, generatedBy: "tools/lu-mission-builder/buildCombatGlobal.js",
    band: source.band, pay: {}, reward: { mode: "level-pay-times-difficulty", difficultyMin: source.band.min,
      difficultyMax: source.band.max }, dungeons: {}, envelope: {}, text: {}, textCommon: {}, decor: {}, sites: {},
    chains: [], missions: [] };

  for (const level of LEVELS) {
    catalog.pay[level] = source.pay[level];
    catalog.envelope[level] = source.envelope[level];
  }
  const sourceByKey = new Map();
  for (const row of source.missions || []) {
    sourceByKey.set(`${row.base}:${row.factionKey}:${row.level}:${row.job}`, row);
  }

  // Pass 1: copy every planned site, give its ships the group's OWN roster ships, and collect the fit
  // pools. Pass 2 (below) fits each site to the caps with its group-level pool, copies decor and writes
  // the rows. Two passes because a fit pool needs every substituted site of that group-level first.
  const work = [];
  GROUPS.forEach((group) => {
    const host = group.hostFaction;
    for (const level of plan.GROUP_LEVELS[group.key]) {
      if (!(source.dungeons && source.dungeons[`${host}:${level}`] > 0)) {
        failures.push(`${group.key} L${level}: no stock client dungeon for host ${host}`);
      } else catalog.dungeons[`${host}:${level}`] = source.dungeons[`${host}:${level}`];
    }
    for (const baseIndex of plan.GROUP_BASE_INDEXES[group.key]) {
      const design = DESIGNS[baseIndex];
      if (!design) {
        failures.push(`${group.key}: no base design ${baseIndex}`);
        continue;
      }
      for (const level of plan.GROUP_LEVELS[group.key]) {
        JOBS.forEach((job, jobIndex) => {
          const sourceRow = sourceByKey.get(`${design.key}:${host}:${level}:${job}`);
          const siteKey = `global:${group.key}:${design.key}:${level}:${job}`;
          if (!sourceRow || !source.sites || !source.sites[sourceRow.site]) {
            failures.push(`${siteKey}: no source site ${design.key}:${host}:L${level}:${job} in combat.json`);
            return;
          }
          const site = JSON.parse(JSON.stringify(source.sites[sourceRow.site]));
          const targetWave = require("./waveLimits").rejoinWaves(site, sourceRow.targetWave);
          // P4: the group's own ships (same hull class, closest EHP) before the P3 fit and the loot rename.
          substituteGroupShips({ site, siteKey, groupKey: group.key, level, references: refs,
            roster: rosters[group.key], envelope: catalog.envelope[level], failures });
          work.push({ group, host, design, baseIndex, job, jobIndex, level, siteKey, site, sourceRow, targetWave });
        });
      }
    }
  });
  const pools = buildGroupPools(refs, work);

  for (const item of work) {
    const { group, host, design, baseIndex, job, jobIndex, level, siteKey, site, sourceRow } = item; // item.targetWave: rejoined index
    const trace = { designKey: design.key, hostFaction: host };
    // P3: fit the group's ships to the level difficulty caps before the loot profile rename below.
    const fit = fitSiteToCaps({ siteKey, site, level, host, groupKey: group.key, references: refs,
      pool: pools.get(`${group.key}:${level}`) || new Map(), envelope: catalog.envelope[level], band: catalog.band });
    for (const line of fit.errors) failures.push(`${siteKey}: ${line}`);
    if (fit.changed.length) fitted.push({ siteKey, changes: fit.changed });
    // P2 loot: every wave ship names this group's own profile copy (lu_global_<group>_<stock>), whose
    // loot table is the group's guaranteed one (buildCombatGlobalLoot.js writes it). Same hull, same
    // name, same behaviour; only the loot table differs, and only in these missions.
    for (const wave of site.waves) {
      for (const ship of wave.ships) {
        if (typeof ship[0] !== "string" || !ship[0]) failures.push(`${siteKey}: a wave ship has no profileID`);
        else ship[0] = `lu_global_${group.key}_${ship[0]}`;
      }
    }
    for (const copied of Object.entries(copyDecor(source, trace, site, group.key,
      (line) => failures.push(`${siteKey}: ${line}`)))) Object.assign(catalog.decor, { [copied[0]]: copied[1] });
    catalog.sites[siteKey] = site;
    checkSiteCaps(siteKey, site, failures);

    const design18 = baseIndex * JOBS.length + jobIndex;
    const ids = { design: design18, groupKey: group.key, level };
    const textKey = `${group.key}:${design.key}:${job}:${level}`;
    if (!catalog.text[textKey]) {
      const targetLabel = sourceRow.target ? sourceRow.target.label : "";
      let itemName = "";
      if (job === "recover" && sourceRow.itemTypeID) {
        const itemType = refs.typeOf(sourceRow.itemTypeID);
        if (!itemType) failures.push(`${siteKey}: no item type ${sourceRow.itemTypeID}`);
        else itemName = itemType.name;
      }
      // P5 words for every global group (generated per group/design/job/level from the shared design
      // templates and the group lexicon). A group without a lexicon fails the build; the skeleton text is
      // kept only so the failure list can still name every affected site in one run.
      const groupWords = groupText(group.key, design.key, job, { target: targetLabel, item: itemName, level });
      if (!groupWords) failures.push(`${siteKey}: no P5 text lexicon for group ${group.key}`);
      catalog.text[textKey] = groupWords || skeletonText(group, design.key, job, level, { target: targetLabel });
    }
    // Chains (owner 2 Dec 2026: connected missions, Part 1 / Part 2 / ...): the 15 missions of a
    // group-level are five chains of three, one chain per base design and the chain's parts in
    // JOBS order (clear -> destroy -> recover). The chain is the same site family and the same
    // level, so part N+1 is a step up in job, never in difficulty. One source of truth: the
    // parts list in catalog.chains; a row names its chain and its ordinal in it.
    const chainOrdinal = plan.GROUP_BASE_INDEXES[group.key].indexOf(baseIndex) + 1;
    catalog.missions.push({
      contentID: contentIds.combatGlobalContentID(ids),
      templateID: contentIds.combatGlobalTemplateID(ids),
      design: design18,
      base: design.key,
      job,
      groupKey: group.key,
      factionKey: host,
      level,
      textKey,
      site: siteKey,
      chainKey: `${group.key}:${level}:chain${chainOrdinal}`,
      part: jobIndex + 1,
      totalParts: JOBS.length,
      ...(sourceRow.targetWave !== undefined ? { targetWave: item.targetWave } : {}),
      ...(sourceRow.target ? { target: JSON.parse(JSON.stringify(sourceRow.target)) } : {}),
      ...(sourceRow.job === "recover" ? { itemTypeID: sourceRow.itemTypeID } : {}),
    });
  }

  if (catalog.missions.length) dedupeText(catalog);
  catalog.missions.sort((a, b) => a.contentID - b.contentID);

  // Chains: one per (group, level, base), parts in JOBS order. Built from the rows, so the parts list
  // and the rows can never disagree; every row must land in exactly one chain of three.
  const chainsByKey = new Map();
  for (const row of catalog.missions) {
    if (!chainsByKey.has(row.chainKey)) {
      chainsByKey.set(row.chainKey, { key: row.chainKey, groupKey: row.groupKey, level: row.level,
        parts: new Array(row.totalParts) });
    }
    const chain = chainsByKey.get(row.chainKey);
    if (chain.parts[row.part - 1] !== undefined) failures.push(`${row.chainKey}: part ${row.part} twice`);
    chain.parts[row.part - 1] = row.contentID;
  }
  for (const chain of chainsByKey.values()) {
    if (chain.parts.length !== JOBS.length || chain.parts.some((id) => id === undefined)) {
      failures.push(`${chain.key}: chain is not ${JOBS.length} complete parts`);
    }
  }
  catalog.chains = [...chainsByKey.values()].sort((a, b) => a.parts[0] - b.parts[0]);

  require("./waveLimits").limitCatalog(catalog, refs); // staggered waves, few tacklers; before rewards read the stats
  // Rewards (owner 2 Dec 2026: a mission's reward matches its level AND its difficulty). The level's
  // pay is the basis; the site's EHP ratio against the level envelope (the same band the builder
  // checked) scales the ISK legs. Baked per mission so an offer path that never sees a generator
  // (the stock chain continuation) still pays the level/difficulty table, not zero.
  for (const row of catalog.missions) {
    const site = catalog.sites[row.site];
    try {
      row.reward = combatGlobalCatalog.rewardsFor(catalog, row.level, site.stats.ratio);
    } catch (error) {
      failures.push(`${row.contentID}: reward: ${error.message}`);
    }
  }

  // The plan is the count pin: every planned mission is built exactly once, and nothing else is.
  const built = new Set(catalog.missions.map((row) => row.contentID));
  for (const planned of plan.plannedMissions()) {
    if (!built.has(planned.contentID)) failures.push(`plan ${planned.contentID} (${planned.groupKey} L${planned.level}) not built`);
  }
  if (catalog.missions.length !== plan.plannedMissions().length) {
    failures.push(`built ${catalog.missions.length} missions, plan ${plan.plannedMissions().length}`);
  }

  // P3 gate: every site must pass the difficulty caps after the fit; the fit never silently weakens a cap
  // it could not reach (the site stays as fitted and this fails the build).
  for (const failure of difficultyCaps.checkCatalog(catalog, { references: refs })) {
    failures.push(`${failure.siteKey}: ${failure.line}`);
  }
  return { catalog, failures, fitted };
}

// A content ID is its plan position x group x level, so reordering a group's bases (or changing a
// job's target or item) silently re-maps IDs players may hold. A changed or vanished ID needs
// --accept-changes and a retire plan; new IDs are free.
const pinKey = (row) => JSON.stringify([row.base, row.job, row.groupKey, row.level,
  row.target ? row.target.typeID : 0, row.itemTypeID || 0]);

function pinnedChanges(previous, catalog) {
  const problems = [];
  const now = new Map(catalog.missions.map((row) => [row.contentID, row]));
  for (const old of (previous && previous.missions) || []) {
    const row = now.get(old.contentID);
    if (!row) problems.push(`content ID ${old.contentID} disappeared (${pinKey(old)}); retire it explicitly or pass --accept-changes`);
    else if (pinKey(row) !== pinKey(old)) {
      problems.push(`content ID ${row.contentID} would change (${pinKey(old)} -> ${pinKey(row)}); give it a new ID or pass --accept-changes`);
    }
  }
  return problems;
}

function formatSummary(catalog) {
  const byLevel = {};
  for (const row of catalog.missions) byLevel[row.level] = (byLevel[row.level] || 0) + 1;
  const dungeons = Object.entries(catalog.dungeons).map(([key, id]) => `${key}=${id}`).join(", ");
  return `LU combatGlobal catalog: ${catalog.missions.length} missions ` +
    `(${Object.entries(byLevel).map(([level, count]) => `L${level} ${count}`).join(", ")}), ` +
    `${catalog.chains.length} chains of ${JOBS.length}\n` +
    `dungeons: ${dungeons}\n`;
}

function main(argv) {
  const { catalog, failures, fitted } = buildCombatGlobal();
  process.stdout.write(formatSummary(catalog));
  if (fitted.length) process.stdout.write(`P3 fit: ${fitted.length} of ${catalog.missions.length} sites resized to the level caps\n`);
  if (failures.length) {
    process.stderr.write(`BUILD FAILED (${failures.length}):\n${failures.map((line) => `  ${line}`).join("\n")}\n`);
    return 1;
  }
  const output = serialise(catalog);
  if (argv.includes("--check")) {
    const committed = fs.existsSync(OUTPUT) ? fs.readFileSync(OUTPUT, "utf8") : "";
    if (committed !== output) {
      process.stderr.write(`STALE: ${OUTPUT} differs from a fresh build; run buildCombatGlobal.js\n`);
      return 1;
    }
    process.stdout.write("combat-global.json is current\n");
    return 0;
  }
  if (!argv.includes("--accept-changes") && fs.existsSync(OUTPUT)) {
    const problems = pinnedChanges(JSON.parse(fs.readFileSync(OUTPUT, "utf8")), catalog);
    if (problems.length) {
      process.stderr.write(`PINNED IDS CHANGED (${problems.length}, nothing written):\n${problems.slice(0, 20).map((line) => `  ${line}`).join("\n")}\n`);
      return 1;
    }
  }
  fs.mkdirSync(path.dirname(OUTPUT), { recursive: true });
  fs.writeFileSync(OUTPUT, output);
  process.stdout.write(`wrote ${OUTPUT} (${catalog.missions.length} missions, ${output.length} bytes)\n`);
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { OUTPUT, SOURCE, GROUPS, buildCombatGlobal, pinnedChanges, formatSummary, skeletonText,
  fitSiteToCaps, buildGroupPools, substituteGroupShips };
