"use strict";

require("./helpers/testEnv")();

// Remote work by skill range (playerCorporations/jobs/workRange, work queue phase 2, P2-1).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const {
  FACILITY_RANGE_BY_SKILL_LEVEL, INDUSTRY_DISTANCE_SKILL_BY_ACTIVITY, MARKETING, MARKETING_JUMPS_BY_LEVEL,
  SCIENTIFIC_NETWORKING, SUPPLY_CHAIN_MANAGEMENT, createWorkRange,
} = require("../src/_secondary/playerCorporations/jobs/workRange");

// Stations: A (system 1, region 10), A2 (system 1), B (system 2, 4 jumps), C
// (system 3, 12 jumps), D (system 4, 6 jumps, another region), E (system 5, no route).
const A = 60000001;
const A2 = 60000011;
const B = 60000002;
const C = 60000003;
const D = 60000004;
const E = 60000005;
const SYSTEM = { [A]: 1, [A2]: 1, [B]: 2, [C]: 3, [D]: 4, [E]: 5 };
const REGION = { 1: 10, 2: 10, 3: 10, 4: 20, 5: 10 };
const JUMPS = { "1:2": 4, "1:3": 12, "1:4": 6 };
const deps = {
  systemOf: (stationID) => SYSTEM[stationID] || 0,
  regionOf: (stationID) => REGION[SYSTEM[stationID]] || 0,
  jumps: (from, to) => JUMPS[`${from}:${to}`] ?? JUMPS[`${to}:${from}`] ?? NaN,
};
const member = (skills, baseStationID = A) => ({ skills, baseStationID });

test("the tables are eve.js's: facility range 0, 5, 10, 15, 20, 25; Marketing station, system, 5, 10, 20, region", () => {
  assert.deepEqual({ ...FACILITY_RANGE_BY_SKILL_LEVEL }, { 0: 0, 1: 5, 2: 10, 3: 15, 4: 20, 5: 25 });
  assert.deepEqual({ ...MARKETING_JUMPS_BY_LEVEL }, { 0: -1, 1: 0, 2: 5, 3: 10, 4: 20, 5: 32767 });
  assert.deepEqual({ ...INDUSTRY_DISTANCE_SKILL_BY_ACTIVITY }, { 1: 24268, 3: 24270, 4: 24270, 5: 24270, 8: 24270, 11: 45750 });
  assert.equal(MARKETING, 16598);
});

// Against a real eve.js tree (EVEJS_REPO_ROOT): the copies match its source.
const root = process.env.EVEJS_REPO_ROOT;
const services = root ? path.join(root, "server", "src", "services") : null;
const hasTree = Boolean(services && fs.existsSync(path.join(services, "industry", "industryConstants.js")));
test("the copies match eve.js's source", { skip: hasTree ? false : "no eve.js tree in EVEJS_REPO_ROOT" }, () => {
  const tableIn = (file, name) => {
    const text = fs.readFileSync(path.join(services, file), "utf8");
    const body = text.match(new RegExp(`const ${name} = (?:Object\\.freeze\\()?\\{([^}]*)\\}`))[1];
    return Object.fromEntries([...body.matchAll(/(\d+):\s*([A-Z_]+|\d+)/g)].map(([, level, value]) => [level, value]));
  };
  assert.deepEqual(tableIn("industry/industryConstants.js", "FACILITY_RANGE_BY_SKILL_LEVEL"),
    Object.fromEntries(Object.entries(FACILITY_RANGE_BY_SKILL_LEVEL).map(([level, value]) => [level, String(value)])));
  assert.deepEqual(tableIn("market/marketRules.js", "JUMPS_PER_SKILL_LEVEL"),
    { 0: "RANGE_STATION", 1: "RANGE_SOLAR_SYSTEM", 2: "5", 3: "10", 4: "20", 5: "RANGE_REGION" });
  const topology = fs.readFileSync(path.join(services, "market", "marketTopology.js"), "utf8");
  assert.match(topology, /const RANGE_STATION = -1;/);
  assert.match(topology, /const RANGE_SOLAR_SYSTEM = 0;/);
  assert.match(topology, /const RANGE_REGION = 32767;/);
});

test("industryRange: Supply Chain Management for manufacturing, Scientific Networking for science", () => {
  const range = createWorkRange(deps);
  assert.equal(range.industryRange(1, {}), 0);
  assert.equal(range.industryRange(1, { [SUPPLY_CHAIN_MANAGEMENT]: 1 }), 5);
  assert.equal(range.industryRange(1, { [SUPPLY_CHAIN_MANAGEMENT]: 5, [SCIENTIFIC_NETWORKING]: 0 }), 25);
  assert.equal(range.industryRange(5, { [SUPPLY_CHAIN_MANAGEMENT]: 5 }), 0, "copying reads Scientific Networking");
  assert.equal(range.industryRange(8, { [SCIENTIFIC_NETWORKING]: 2 }), 10);
  assert.equal(range.industryRange(4, { [String(SCIENTIFIC_NETWORKING)]: 3 }), 15, "string keys too");
  assert.equal(range.rangeSkillName(1), "Supply Chain Management");
  assert.equal(range.rangeSkillName(3), "Scientific Networking");
});

test("industryRange reads eve.js's tables when given, else the copies", () => {
  const range = createWorkRange({ ...deps, industryConstants: {
    FACILITY_RANGE_BY_SKILL_LEVEL: { 0: 1, 1: 2, 2: 3, 3: 4, 4: 5, 5: 6 }, INDUSTRY_DISTANCE_SKILL_BY_ACTIVITY: { 1: 99 },
  } });
  assert.equal(range.industryRange(1, { 99: 2 }), 3);
  const broken = createWorkRange({ ...deps, industryConstants: { FACILITY_RANGE_BY_SKILL_LEVEL: { 0: 0 } } });
  assert.equal(broken.industryRange(1, { [SUPPLY_CHAIN_MANAGEMENT]: 2 }), 10, "an incomplete table: the copy");
});

test("inIndustryRange: from the base's system; the same system at level 0; an unknown route is refused", () => {
  const range = createWorkRange(deps);
  assert.deepEqual(range.inIndustryRange(member({}), 1, A), { ok: true, jumps: 0 }, "the base station itself");
  assert.deepEqual(range.inIndustryRange(member({}), 1, A2), { ok: true, jumps: 0 }, "the same solar system");
  assert.deepEqual(range.inIndustryRange(member({}), 1, B), { ok: false, jumps: 4 });
  assert.deepEqual(range.inIndustryRange(member({ [SUPPLY_CHAIN_MANAGEMENT]: 1 }), 1, B), { ok: true, jumps: 4 });
  assert.deepEqual(range.inIndustryRange(member({ [SUPPLY_CHAIN_MANAGEMENT]: 2 }), 1, C), { ok: false, jumps: 12 });
  assert.deepEqual(range.inIndustryRange(member({ [SUPPLY_CHAIN_MANAGEMENT]: 3 }), 1, C), { ok: true, jumps: 12 });
  assert.deepEqual(range.inIndustryRange(member({ [SUPPLY_CHAIN_MANAGEMENT]: 5 }), 1, E), { ok: false, jumps: null }, "no route");
  assert.deepEqual(range.inIndustryRange(member({ [SUPPLY_CHAIN_MANAGEMENT]: 5 }), 1, 60000099), { ok: false, jumps: null }, "unknown station");
  assert.deepEqual(range.inIndustryRange(member({ [SUPPLY_CHAIN_MANAGEMENT]: 5 }, 0), 1, B), { ok: false, jumps: null }, "no base");
  assert.deepEqual(range.inIndustryRange(member({}), 1, 0), { ok: true, jumps: 0 }, "work with no station");
  // Without routes only the base station itself.
  const blind = createWorkRange({});
  assert.deepEqual(blind.inIndustryRange(member({ [SUPPLY_CHAIN_MANAGEMENT]: 5 }), 1, A), { ok: true, jumps: 0 });
  assert.deepEqual(blind.inIndustryRange(member({ [SUPPLY_CHAIN_MANAGEMENT]: 5 }), 1, A2), { ok: false, jumps: null });
});

test("sellRange and inSellRange: Marketing levels, and the same region", () => {
  const range = createWorkRange(deps);
  assert.deepEqual([0, 1, 2, 3, 4, 5].map((level) => range.sellRange({ [MARKETING]: level })), [-1, 0, 5, 10, 20, Infinity]);
  assert.deepEqual(range.inSellRange(member({}), A), { ok: true, jumps: 0 }, "level 0: its own station");
  assert.equal(range.inSellRange(member({}), A2).ok, false, "level 0: not another station in the system");
  assert.deepEqual(range.inSellRange(member({ [MARKETING]: 1 }), A2), { ok: true, jumps: 0 });
  assert.equal(range.inSellRange(member({ [MARKETING]: 1 }), B).ok, false);
  assert.deepEqual(range.inSellRange(member({ [MARKETING]: 2 }), B), { ok: true, jumps: 4 });
  assert.equal(range.inSellRange(member({ [MARKETING]: 4 }), C).ok, true);
  assert.equal(range.inSellRange(member({ [MARKETING]: 3 }), C).ok, false);
  assert.equal(range.inSellRange(member({ [MARKETING]: 5 }), D).ok, false, "region range does not cross into another region");
  assert.equal(range.inSellRange(member({ [MARKETING]: 3 }), D).ok, false, "6 jumps, but another region: eve.js sells nothing");
  assert.equal(range.inSellRange(member({ [MARKETING]: 5 }), E).ok, false, "no route");
  assert.equal(createWorkRange({ systemOf: deps.systemOf, jumps: deps.jumps }).inSellRange(member({ [MARKETING]: 5 }), B).ok, false, "no region known: refused");
});
