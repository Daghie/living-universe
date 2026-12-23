"use strict";

// The large PI fixture of the corp boot freeze (1.0.2): 15 PI pilots, 52
// paid colonies on 23 planets and a planet table of about 0.2 MB, over the REAL
// eve.js planetRuntimeStore and planetStaticData in a throwaway game store.
// Require ../testEnv first.

require("../isolatedGameStore");

const fs = require("node:fs");
const path = require("node:path");

// Static tables only (DatabaseCreator output, never written).
const DATA = path.join(__dirname, "../../../../_local/gameStore/data");
const available = ["itemTypes", "typeDogma", "planetSchematics"].every((name) => fs.existsSync(path.join(DATA, name)));
if (available) {
  for (const name of ["itemTypes", "typeDogma", "planetSchematics"]) {
    const to = path.join(process.env.EVEJS_GAMESTORE_DATA_DIR, name);
    if (!fs.existsSync(to)) fs.symlinkSync(path.join(DATA, name), to, "junction");
    process.on("exit", () => { try { fs.unlinkSync(to); } catch (_) { /* gone already */ } });
  }
}

const PC = "../../../src/_secondary/playerCorporations";
const gameStore = require("../../../src/gameStore");
const planetRuntimeStore = require("../../../src/services/planet/planetRuntimeStore");
const planetStaticData = require("../../../src/services/planet/planetStaticData");
const { createPiEveJs } = require(`${PC}/pi/piEveJs`);
const { createPiRates } = require(`${PC}/pi/piRates`);
const { createPiColonies } = require(`${PC}/pi/colonies`);
const { createPiPlanning } = require(`${PC}/pi/piPlanning`);
const { memoryRepo } = require("./piFakes");

const CORP = 98000001;
const NOW = Date.UTC(2026, 11, 22, 12, 0, 0);
const TABLE = "corpPlanning";
const SYSTEMS = [30900001, 30900002, 30900003];
const PLANET_TYPES = [2016, 11, 13, 2015, 2014, 2017, 2063, 12];
const PILOTS = 15;
const COLONIES = 52;
const PLANETS_USED = 23;
const TABLE_BYTES = 200_000;

// 23 planets in three systems (8, 8, 7).
const PLANETS = Array.from({ length: PLANETS_USED }, (_, i) => ({
  planetID: 40910001 + i,
  solarSystemID: SYSTEMS[Math.floor(i / 8)],
  typeID: PLANET_TYPES[i % PLANET_TYPES.length],
  celestialIndex: (i % 8) + 1,
  radius: 5_000_000,
  security: 0.5,
  itemName: `Boot ${i + 1}`,
}));

function tableBytes() {
  const result = gameStore.read("planetRuntimeState", "/");
  return result && result.success ? JSON.stringify(result.data).length : 0;
}

// Calls of the whole planet table (every one copies it).
function countTableReads() {
  const original = gameStore.read;
  const counter = { reads: 0, restore: () => { gameStore.read = original; } };
  gameStore.read = function read(table, rowPath, ...rest) {
    if (table === "planetRuntimeState" && rowPath === "/") counter.reads += 1;
    return original.call(this, table, rowPath, ...rest);
  };
  return counter;
}

function createEveJs() {
  return createPiEveJs({ planetRuntimeStore, planetStaticData, planets: PLANETS });
}

function pilots() {
  return Array.from({ length: PILOTS }, (_, i) => ({
    memberID: 90000001 + i,
    name: `PI Pilot ${i + 1}`,
    // 1 + Interplanetary Consolidation planets: 7 pilots with 4, 8 with 3 = 52.
    skills: { 2505: i % 3 === 0 ? 4 : 5, 2495: i < 7 ? 3 : 2 },
    piStep: 1,
    system: SYSTEMS[i % SYSTEMS.length],
  }));
}

function planningDeps(repo) {
  const members = pilots();
  const byID = new Map(members.map((member) => [member.memberID, member]));
  return {
    repo,
    table: TABLE,
    workAreaOf: (memberID) => ({ solarSystemID: byID.get(memberID).system, radius: 0, floor: null }),
    areaSystems: (area) => [{ systemID: area.solarSystemID, jumps: 0 }],
    securityOf: () => 0.5,
    now: () => NOW,
  };
}

// The planet records (what anybody ever surveyed) up to about 0.2 MB, and the
// corp's 52 paid colonies in `repo`. -> { repo, members, bytes }
function seed() {
  const eveJs = createEveJs();
  const rates = createPiRates({ eveJs });
  const repo = memoryRepo();
  const colonies = createPiColonies({ repo, table: TABLE, eveJs, rates, now: () => NOW });
  for (const meta of PLANETS) planetRuntimeStore.getOrCreatePlanetResources(meta, eveJs.resourceTypesOf(meta.typeID));
  for (let extra = 0; tableBytes() < TABLE_BYTES; extra += 1) {
    const meta = { planetID: 40920001 + extra, solarSystemID: 30900009, typeID: PLANET_TYPES[extra % PLANET_TYPES.length] };
    planetRuntimeStore.getOrCreatePlanetResources(meta, eveJs.resourceTypesOf(meta.typeID));
  }
  const goods = eveJs.tierOneGoods();
  const members = pilots();
  let installed = 0;
  members.forEach((member, index) => {
    const own = PLANETS.filter((meta) => meta.solarSystemID === member.system);
    const count = 1 + member.skills[2495];
    for (let slot = 0; slot < count; slot += 1) {
      const meta = own[(index + slot * 2 + (slot > 3 ? 1 : 0)) % own.length];
      const ccLevel = member.skills[2505];
      const made = goods.filter((product) => !rates.rateFor({ planetID: meta.planetID, product, ccLevel }).reason);
      const product = made[(Math.floor(index / SYSTEMS.length) + slot) % made.length];
      const result = colonies.install({ corporationID: CORP, characterID: member.memberID, planetID: meta.planetID, product, ccLevel });
      if (!result.success) throw new Error(`fixture colony not installed: ${result.errorMsg}`);
      if (!result.data.created) continue;
      const record = result.data.record;
      repo.write(TABLE, `/piColonies/${CORP}/${member.memberID}/${meta.planetID}`, { ...record, setupPaid: true, setupPaidAt: NOW - 3600_000, lastPickupAt: NOW - 3600_000 });
      installed += 1;
    }
  });
  if (installed !== COLONIES) throw new Error(`fixture has ${installed} colonies, not ${COLONIES}`);
  return { repo, members, bytes: tableBytes() };
}

// The PI side as it is right after a start: empty rate caches over the same
// saved rows. -> { eveJs, rates, colonies, planning, rateCalls }
function coldPi(repo) {
  const eveJs = createEveJs();
  const real = createPiRates({ eveJs });
  const seen = new Set();
  const rateCalls = { cold: 0, coldReads: [], onCold: null, reads: null };
  const rates = Object.freeze({
    rateFor(request = {}) {
      const key = `${request.planetID}:${request.product}:${request.ccLevel}:${request.kind || ""}`;
      if (seen.has(key)) return real.rateFor(request);
      const before = rateCalls.reads ? rateCalls.reads.reads : 0;
      const rate = real.rateFor(request);
      seen.add(key);
      rateCalls.cold += 1;
      if (rateCalls.reads) rateCalls.coldReads.push(rateCalls.reads.reads - before);
      if (rateCalls.onCold) rateCalls.onCold(key);
      return rate;
    },
  });
  const colonies = createPiColonies({ repo, table: TABLE, eveJs, rates, now: () => NOW });
  const planning = createPiPlanning({ eveJs, rates, colonies, ...planningDeps(repo) });
  return { eveJs, rates, colonies, planning, rateCalls };
}

module.exports = {
  available, CORP, NOW, TABLE, PLANETS, COLONIES, PILOTS, PLANETS_USED,
  gameStore, planetRuntimeStore, planetStaticData,
  createEveJs, coldPi, countTableReads, pilots, seed, tableBytes,
};
