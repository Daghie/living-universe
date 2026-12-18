"use strict";

// LU sites dumped up to 33 ships on a pilot at once and fielded up to 105 frigates, many of
// them webbing and scrambling. Live missions send small waves set off by your own kills, with few tackle ships and
// frigates a minority. So a finished catalog gets, in this order:
//   - L3+: at most FRIGATE_MAX frigates a site. The rest (tacklers first) are traded for cruisers of the same faction
//     or group with the same hit points, never more damage per hit point, and no web, scram, ECM or neutralizer;
//   - waves of at most WAVE_MAX ships, at most TACKLE_MAX of them able to web or scramble; the rest follow in `split`
//     waves, each arriving when the one before it is cleared;
//   - timed waves become kill-triggered. Beacon Race keeps its timers (it is a race), but no wave of it arrives while
//     it would put more than GRID_MAX ships in the room (`maxAlive`).
// Deterministic and idempotent.

const { shipFacts, hardHullOf } = require("./difficultyCaps");

const WAVE_MAX = Object.freeze({ 1: 5, 2: 6, 3: 8, 4: 10, 5: 10 });
const TACKLE_MAX = Object.freeze({ 1: 1, 2: 1, 3: 1, 4: 2, 5: 2 });
const GRID_MAX = Object.freeze({ 1: 6, 2: 8, 3: 10, 4: 14, 5: 14 });
const FRIGATE_MAX = Object.freeze({ 3: 12, 4: 16, 5: 16 }); // L1-L2 are frigate levels
const EHP_BAND = Object.freeze({ min: 0.7, max: 1.3 }); // envelope.js BAND
const BAD_REPLACEMENT_EWAR = Object.freeze(["web", "scram", "ecm", "neut"]);

const tackles = (facts) => facts.ewar.includes("web") || facts.ewar.includes("scram");

// design:faction:level:job, or global:group:design:level:job
function siteParts(siteKey) {
  const parts = siteKey.split(":");
  return parts[0] === "global"
    ? { group: parts[1], design: parts[2], level: Number(parts[3]), global: true }
    : { design: parts[0], group: parts[1], level: Number(parts[2]), global: false };
}
const siteLevel = (siteKey) => siteParts(siteKey).level;
const timedByDesign = (siteKey) => siteParts(siteKey).design === "beaconRace";

// One wave as the list of waves that replaces it: tacklers dealt out first, then each other ship to the emptiest part.
function splitWave(wave, level, facts) {
  const tacklers = wave.ships.filter((ship) => tackles(facts(ship)));
  const count = Math.max(Math.ceil(wave.ships.length / WAVE_MAX[level]), Math.ceil(tacklers.length / TACKLE_MAX[level]));
  if (count <= 1) return [wave];
  const parts = Array.from({ length: count }, () => []);
  tacklers.forEach((ship, index) => parts[index % count].push(ship));
  for (const ship of wave.ships.filter((entry) => !tackles(facts(entry)))) {
    parts.reduce((low, part) => (part.length < low.length ? part : low)).push(ship);
  }
  return parts.map((ships, index) => (index === 0 ? { ...wave, ships }
    : { label: wave.label, room: wave.room, trigger: "wave_cleared", split: true, ships }));
}

// A copy of an already limited site is rejoined before it is refitted, so the fit works on whole waves. Returns the
// index in the rejoined list of the wave at `waveIndex`.
function rejoinWaves(site, waveIndex = 0) {
  const waves = [];
  let moved = 0;
  site.waves.forEach((wave, index) => {
    if (wave.split) waves[waves.length - 1].ships.push(...wave.ships);
    else waves.push(wave);
    if (index === waveIndex) moved = waves.length - 1;
  });
  site.waves = waves;
  return moved;
}

const frigatesOf = (site, facts) =>
  site.waves.reduce((sum, wave) => sum + wave.ships.filter((ship) => facts(ship).hullClass === "frigate").length, 0);

// The cruisers each faction or group already fields at each level, the only ones a frigate may be traded for.
function cruiserPools(catalog, facts) {
  const pools = new Map();
  for (const [siteKey, site] of Object.entries(catalog.sites)) {
    const { group, level } = siteParts(siteKey);
    const key = `${group}:${level}`;
    if (!pools.has(key)) pools.set(key, new Map());
    for (const wave of site.waves) {
      for (const ship of wave.ships) {
        const row = facts(ship);
        if (row.hullClass !== "cruiser" || row.ewar.some((family) => BAD_REPLACEMENT_EWAR.includes(family))) continue;
        if (level < 5 && hardHullOf(row)) continue;
        pools.get(key).set(ship[0], { ship, ...row });
      }
    }
  }
  return pools;
}

// The pool cruiser of median hit points among those no harder hitting, hit point for hit point, than `ratio`.
function pickCruiser(pool, ratio) {
  const rows = [...(pool ? pool.values() : [])].sort((a, b) => a.ehp - b.ehp || (a.profileID < b.profileID ? -1 : 1));
  if (!rows.length) return null;
  const gentle = rows.filter((row) => row.dps / row.ehp <= ratio);
  if (gentle.length) return gentle[Math.floor((gentle.length - 1) / 2)];
  return rows.reduce((best, row) => (row.dps / row.ehp < best.dps / best.ehp ? row : best));
}

// Trades this site's frigates above the level's limit for cruisers, wave by wave so each wave keeps its share of hit
// points. Updates site.stats. Returns how many frigates left (0 = nothing to do, or the faction has no cruiser).
function tradeFrigates(siteKey, site, pool, facts, bountyOf) {
  const { level } = siteParts(siteKey);
  const max = FRIGATE_MAX[level];
  if (!max) return 0;
  const total = frigatesOf(site, facts);
  if (total <= max) return 0;
  const isFrigate = (ship) => facts(ship).hullClass === "frigate";
  const open = site.waves.filter((wave) => !wave.commander && wave.ships.some(isFrigate));
  const all = open.flatMap((wave) => wave.ships.filter(isFrigate).map(facts));
  const openCount = all.length;
  const excess = Math.min(total - max, openCount);
  const cruiser = pickCruiser(pool, all.reduce((s, r) => s + r.dps, 0) / Math.max(1, all.reduce((s, r) => s + r.ehp, 0)));
  if (!cruiser || !excess) return 0;
  const envelopeEhp = site.stats.ehp / site.stats.ratio;
  let { ehp, dps, bounty } = site.stats;
  let carry = 0;
  let seen = 0;
  let removed = 0;
  const added = [];
  for (const wave of open) {
    const frigates = wave.ships.filter(isFrigate);
    seen += frigates.length;
    const take = Math.round((excess * seen) / openCount) - removed; // proportional, and sums to `excess`
    if (!take) continue;
    const leaving = [...frigates].sort((a, b) => Number(tackles(facts(b))) - Number(tackles(facts(a)))).slice(0, take);
    for (const ship of leaving) {
      wave.ships.splice(wave.ships.indexOf(ship), 1);
      const row = facts(ship);
      carry += row.ehp; ehp -= row.ehp; dps -= row.dps; bounty -= bountyOf(ship[0]);
    }
    removed += take;
    while (carry >= cruiser.ehp / 2 || !wave.ships.length) {
      wave.ships.push([...cruiser.ship]);
      added.push(wave);
      carry -= cruiser.ehp; ehp += cruiser.ehp; dps += cruiser.dps; bounty += bountyOf(cruiser.ship[0]);
    }
  }
  // Keep the site inside the stock hit-point band.
  const step = (wave, sign) => {
    ehp += sign * cruiser.ehp; dps += sign * cruiser.dps; bounty += sign * bountyOf(cruiser.ship[0]);
  };
  while (ehp > envelopeEhp * EHP_BAND.max) {
    const wave = added.filter((entry) => entry.ships.length > 1).pop();
    if (!wave) break;
    added.splice(added.lastIndexOf(wave), 1);
    wave.ships.splice(wave.ships.map((ship) => ship[0]).lastIndexOf(cruiser.ship[0]), 1);
    step(wave, -1);
  }
  while (ehp < envelopeEhp * EHP_BAND.min) {
    const wave = open.reduce((low, entry) => (entry.ships.length < low.ships.length ? entry : low));
    wave.ships.push([...cruiser.ship]);
    step(wave, 1);
  }
  site.stats = {
    npcs: site.waves.reduce((sum, wave) => sum + wave.ships.length, 0),
    ehp: Math.round(ehp),
    dps: Math.round(dps * 10) / 10,
    bounty: Math.round(bounty),
    ratio: Math.round((ehp / envelopeEhp) * 1000) / 1000,
  };
  return removed;
}

// Timers and simultaneous openers. Returns how many waves changed.
function gateWaves(siteKey, site, level) {
  let changed = 0;
  const onGrid = new Map(); // room -> ships that arrive without a kill
  site.waves.forEach((wave, index) => {
    const firstOfRoom = !onGrid.has(wave.room);
    if (firstOfRoom) onGrid.set(wave.room, 0);
    if (timedByDesign(siteKey)) {
      if (!firstOfRoom && wave.maxAlive !== GRID_MAX[level]) {
        wave.maxAlive = GRID_MAX[level];
        changed += 1;
      }
      return;
    }
    if (wave.trigger === "wave_cleared") return;
    const arriving = onGrid.get(wave.room) + wave.ships.length;
    if (index > 0 && !firstOfRoom && (wave.trigger === "timer" || arriving > GRID_MAX[level])) {
      wave.trigger = "wave_cleared";
      delete wave.delaySeconds;
      changed += 1;
    } else onGrid.set(wave.room, arriving);
  });
  return changed;
}

/** Applies the limits to every site in place; returns how many changes it made (0 = already within them). */
function limitCatalog(catalog, references) {
  const cache = new Map();
  const facts = (ship) => {
    if (!cache.has(ship[0])) cache.set(ship[0], shipFacts(references, ship));
    return cache.get(ship[0]);
  };
  const profiles = references.profiles();
  const pools = cruiserPools(catalog, facts);
  const rows = new Map();
  for (const row of catalog.missions) {
    if (!rows.has(row.site)) rows.set(row.site, []);
    rows.get(row.site).push(row);
  }
  let changes = 0;
  for (const [siteKey, site] of Object.entries(catalog.sites)) {
    const { group, level, global } = siteParts(siteKey);
    // A global profile is the group's copy of a stock one (lu_global_<group>_<stock>), with the same bounty.
    const bountyOf = (profileID) => {
      const stock = global ? String(profileID).replace(`lu_global_${group}_`, "") : profileID;
      return Number((profiles.get(stock) || {}).bounty) || 0;
    };
    const targets = (rows.get(siteKey) || []).filter((row) => Number.isInteger(row.targetWave));
    const pool = pools.get(`${group}:${level}`);
    if (FRIGATE_MAX[level] && frigatesOf(site, facts) > FRIGATE_MAX[level] && pickCruiser(pool, 0)) {
      const wanted = targets.map((row) => row.targetWave);
      const whole = structuredClone(site.waves);
      targets.forEach((row, index) => { row.targetWave = rejoinWaves({ waves: structuredClone(whole) }, wanted[index]); });
      rejoinWaves(site);
      changes += tradeFrigates(siteKey, site, pool, facts, bountyOf);
    }
    const waves = [];
    const moved = [];
    for (const wave of site.waves) {
      moved.push(waves.length);
      waves.push(...splitWave(wave, level, facts));
    }
    if (waves.length !== site.waves.length) {
      changes += Math.abs(waves.length - site.waves.length);
      site.waves = waves;
      for (const row of targets) row.targetWave = moved[row.targetWave];
    }
    changes += gateWaves(siteKey, site, level);
  }
  return changes;
}

module.exports = { WAVE_MAX, TACKLE_MAX, GRID_MAX, FRIGATE_MAX, siteParts, siteLevel, timedByDesign, limitCatalog, rejoinWaves };
