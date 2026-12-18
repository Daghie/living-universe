// Serialise every rule that decides what the Living Universe looks like, and diff it.
//
// POPULATION_REVISION means drift in server/src/space/npc/ambientTraffic/ does not produce a
// bug report -- it rebuilds every persisted world from scratch. The proof that a refactor in
// there changed nothing has so far been a dump written to a temp directory and deleted at the
// end of the session, which the next session has to invent again. This is that dump, kept.
//
//   node dump-living-world.js                 check against the committed baseline
//   node dump-living-world.js --write         rewrite the baseline (a deliberate world rebuild)
//   node dump-living-world.js --out <file>    write the dump somewhere else and stop
//   node dump-living-world.js --check <file>  compare against some other dump
//
// Exit 0 identical, 1 drifted, 2 misuse. Run it before and after any change in that directory;
// a clean `--check` is the claim "the population did not renumber", made mechanically.
//
// Hermetic on purpose: no gameStore, no world data, no running server, so it works with the
// game server up and from a clean checkout. Route pools and affiliations are driven by
// fixtures below rather than the real universe -- what is pinned is the RULE that turns
// governance and routes into a choice, not the star map it runs against. Anything needing the
// real universe belongs in a verify script.

const fs = require('fs');
const path = require('path');

const TREE = path.join(__dirname, '..', '..');
const AMBIENT = path.join(TREE, 'server/src/space/npc/ambientTraffic');
const BASELINE = path.join(__dirname, 'living-world.baseline.json');

const flightFamilies = require(path.join(AMBIENT, 'flightFamilies'));
const flightRoles = require(path.join(AMBIENT, 'flightFamilies/roles'));
const affiliations = require(path.join(AMBIENT, 'livingUniverseAffiliations'));

// Read out of the source rather than importing it: requiring livingUniverseRuntime.js pulls
// space/runtime.js, which constructs the world and starts the 100 ms tick.
function readPopulationRevision() {
  const source = fs.readFileSync(path.join(AMBIENT, 'livingUniverseRuntime.js'), 'utf8');
  const match = /const POPULATION_REVISION = (\d+);/.exec(source);
  return match ? Number(match[1]) : null;
}

// ---------------------------------------------------------------------------- fixtures

// Sizes worth pinning: the small end where quantisation bites, the tuned mid-range, and the
// remainder family's floor when the shares over-subscribe.
const POPULATION_TARGETS = [1, 7, 25, 50, 100, 200, 400, 800, 1200, 2000];

// Percentiles across a family, which is what spreads it over equipment tiers.
const BAND_SAMPLES = 20;

const ROUTES = [
  { routeID: 'r-feeder-hi', routeClass: 'feeder', lowSecurity: false, minimumSecurity: 0.9 },
  { routeID: 'r-regional-hi', routeClass: 'regional', lowSecurity: false, minimumSecurity: 0.7 },
  { routeID: 'r-bulk-hi', routeClass: 'bulk', lowSecurity: false, minimumSecurity: 0.6 },
  { routeID: 'r-trunk-hi', routeClass: 'trunk', lowSecurity: false, minimumSecurity: 0.5 },
  { routeID: 'r-feeder-lo', routeClass: 'feeder', lowSecurity: true, minimumSecurity: 0.3 },
  { routeID: 'r-trunk-lo', routeClass: 'trunk', lowSecurity: true, minimumSecurity: 0.1 },
];

const NETWORK_SPECS = {
  network: ROUTES,
  pirate: ROUTES.filter((route) => route.minimumSecurity <= 0.7),
};

const DUTY_SPECS = {
  all: [
    { routeID: 'd-ore-hi', resourceFamily: 'ore', riskBand: 'highsec' },
    { routeID: 'd-ore-lo', resourceFamily: 'ore', riskBand: 'lowsec' },
    { routeID: 'd-ice-hi', resourceFamily: 'ice', riskBand: 'highsec' },
    { routeID: 'd-ice-lo', resourceFamily: 'ice', riskBand: 'lowsec' },
  ],
};

// One governance row per shape the route pools branch on.
const GOVERNANCE_CASES = {
  none: [],
  feeder: [{ logisticsProfile: { logisticsClass: 'feeder', lowSecurityAccess: false } }],
  regional: [{ logisticsProfile: { logisticsClass: 'regional', lowSecurityAccess: false } }],
  trunk: [{ logisticsProfile: { logisticsClass: 'trunk', lowSecurityAccess: false } }],
  lowsecAccess: [{ logisticsProfile: { logisticsClass: 'trunk', lowSecurityAccess: true } }],
  oreHighsec: [{ miningProfile: { resourceFamily: 'ore', operatingBand: 'highsec' } }],
  oreLowsec: [{ miningProfile: { resourceFamily: 'ore', operatingBand: 'lowsec' } }],
  iceHighsec: [{ miningProfile: { resourceFamily: 'ice', operatingBand: 'highsec' } }],
};

// Stations owned by authored corporations, so no static table is read and the dump stays
// hermetic. Four empires, because the role pools are per faction.
const STATIONS = [
  { label: 'caldari', station: { stationID: 60003760, corporationID: 1000014, stationRaceID: 1 }, system: { factionID: 500001 } },
  { label: 'minmatar', station: { stationID: 60004588, corporationID: 1000056, stationRaceID: 2 }, system: { factionID: 500002 } },
  { label: 'amarr', station: { stationID: 60008494, corporationID: 1000063, stationRaceID: 4 }, system: { factionID: 500003 } },
  { label: 'gallente', station: { stationID: 60011866, corporationID: 1000101, stationRaceID: 8 }, system: { factionID: 500004 } },
];

const SEEDS = ['0:1', '0:2', '17:340', '99:1000', '1787000000000:living_flight_0007'];

// ---------------------------------------------------------------------------- the dump

function buildDump() {
  const families = flightFamilies.listFamilies();

  const familyRows = families.map((family) => ({
    key: family.key,
    planOrder: family.planOrder,
    emitOrder: family.emitOrder,
    shipsPerFlight: family.shipsPerFlight,
    assignment: family.assignment,
    campaignAssignment: family.campaignAssignment || null,
    roamingAssignment: family.roamingAssignment || null,
    bands: family.bands.map((band) => ({ upTo: band.upTo === undefined ? null : band.upTo, group: band.group })),
    hostileTo: [...family.hostileTo],
    roams: family.roams === true,
    roamingSide: family.roamingSide || null,
    aggressiveSpawn: family.aggressiveSpawn === true,
    usesPirateFaction: family.usesPirateFaction === true,
    logisticsRouted: family.logisticsRouted === true,
    dutyAnchored: family.dutyAnchored === true,
    hasRoutePool: typeof family.routePool === 'function',
  }));

  const populationPlans = {};
  for (const target of POPULATION_TARGETS) {
    populationPlans[target] = flightFamilies.buildPopulationTemplates(target);
  }

  const spawnGroupBands = {};
  for (const family of families) {
    spawnGroupBands[family.key] = Array.from({ length: BAND_SAMPLES }, (unused, index) => (
      flightFamilies.chooseBandGroup(family.key, index, BAND_SAMPLES)
    ));
  }

  // Route pools, per family, per governance shape, per position in the family. familyIndex
  // matters: police alternate between circulation and the front every fourth flight.
  const routePools = {};
  for (const family of families) {
    const perCase = {};
    for (const [caseName, governanceRows] of Object.entries(GOVERNANCE_CASES)) {
      perCase[caseName] = [0, 1, 2, 3].map((familyIndex) => {
        const pool = flightFamilies.chooseRoutePool(family.key, {
          familyIndex,
          governanceRows,
          networkSpecs: NETWORK_SPECS,
          dutySpecs: DUTY_SPECS,
          route: ROUTES[0],
        });
        return pool === null ? null : pool.map((route) => route.routeID);
      });
    }
    routePools[family.key] = perCase;
  }

  const hostility = [];
  for (const left of families) {
    for (const right of families) {
      if (flightFamilies.areFamiliesHostile(left.key, right.key)) {
        hostility.push(`${left.key}:${right.key}`);
      }
    }
  }

  const roamingSides = flightFamilies.getRoamingSides();

  const roles = {};
  for (const role of [
    'shuttle', 'hauler', 'escort', 'police', 'miner', 'mining_support', 'highsec_pirate',
    'traffic', 'cartographer',
  ]) {
    roles[role] = {
      capabilities: flightRoles.buildCapabilities(role),
      shipDisplaySuffix: flightRoles.getShipDisplaySuffix(role),
      armedResponder: flightRoles.isArmedResponder(role),
    };
  }

  // Every family against every empire against every seed. This is the row the pilot
  // directory persists, so a change here renames corporations on saved actors.
  const affiliationRows = [];
  for (const family of families) {
    if (family.populationEnabled === false) continue;
    for (const place of STATIONS) {
      for (const seed of SEEDS) {
        const row = affiliations.resolveAffiliation({
          family: family.key,
          station: place.station,
          system: place.system,
          seed,
        });
        affiliationRows.push({
          family: family.key,
          place: place.label,
          seed,
          corporationID: row.corporationID,
          corporationName: row.corporationName,
          factionID: row.factionID,
          profession: row.profession,
          stationCorporationID: row.stationCorporationID,
        });
      }
    }
  }
  for (const pirateFactionKey of Object.keys(affiliations.PIRATE_CORPORATION_BY_KEY)) {
    const row = affiliations.resolveAffiliation({
      family: 'pirate',
      station: STATIONS[0].station,
      system: STATIONS[0].system,
      seed: SEEDS[0],
      pirateFactionKey,
    });
    affiliationRows.push({
      family: `pirate:${pirateFactionKey}`,
      place: STATIONS[0].label,
      seed: SEEDS[0],
      corporationID: row.corporationID,
      corporationName: row.corporationName,
      factionID: row.factionID,
      profession: row.profession,
      stationCorporationID: row.stationCorporationID,
    });
  }

  return {
    schemaVersion: 1,
    populationRevision: readPopulationRevision(),
    families: familyRows,
    emitOrder: families.map((family) => family.key),
    planOrder: flightFamilies.listFamiliesForPlanning().map((family) => family.key),
    populationPlans,
    spawnGroupBands,
    routePools,
    hostility,
    roamingSides: {
      aggressor: roamingSides.aggressor ? roamingSides.aggressor.key : null,
      responder: roamingSides.responder ? roamingSides.responder.key : null,
    },
    roles,
    spawnGroups: flightFamilies.LIVING_UNIVERSE_GROUPS,
    affiliationRows,
  };
}

// ---------------------------------------------------------------------------- diffing

// Every leaf that differs, by path. Whole-object equality says "it changed"; this says which
// of 400 rows, which is the difference between a two-minute check and an afternoon.
function diff(left, right, at = '', out = []) {
  if (out.length >= 200) return out;
  const bothObjects =
    left && right && typeof left === 'object' && typeof right === 'object' &&
    Array.isArray(left) === Array.isArray(right);
  if (!bothObjects) {
    if (JSON.stringify(left) !== JSON.stringify(right)) {
      out.push(`${at || '(root)'}: ${JSON.stringify(left)} -> ${JSON.stringify(right)}`);
    }
    return out;
  }
  const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])];
  for (const key of keys) {
    diff(left[key], right[key], at ? `${at}.${key}` : key, out);
  }
  return out;
}

// ---------------------------------------------------------------------------- entry

function main(argv) {
  const has = (name) => argv.includes(name);
  const value = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : null;
  };
  for (const arg of argv) {
    if (arg.startsWith('--') && !['--write', '--out', '--check', '--help'].includes(arg)) {
      console.error('dump-living-world: unrecognised argument "' + arg + '"');
      return 2;
    }
  }
  if (has('--help')) {
    console.log(fs.readFileSync(__filename, 'utf8')
      .split('\n').filter((line) => line.startsWith('//')).slice(0, 12).join('\n'));
    return 0;
  }

  const dump = buildDump();
  const text = JSON.stringify(dump, null, 1) + '\n';
  const counts =
    `${dump.families.length} families, ${Object.keys(dump.populationPlans).length} population ` +
    `plans, ${dump.affiliationRows.length} affiliation rows, POPULATION_REVISION ` +
    `${dump.populationRevision}`;

  const outPath = value('--out');
  if (outPath) {
    fs.writeFileSync(outPath, text);
    console.log(`wrote ${outPath} -- ${counts}`);
    return 0;
  }
  if (has('--write')) {
    fs.writeFileSync(BASELINE, text);
    console.log(`baseline rewritten -- ${counts}`);
    console.log('If this was not a deliberate world rebuild, revert it: the saved worlds of');
    console.log('everyone running this build were built by the rules you just overwrote.');
    return 0;
  }

  const comparePath = value('--check') || BASELINE;
  if (!fs.existsSync(comparePath)) {
    console.error(`no baseline at ${comparePath}; write one with --write`);
    return 2;
  }
  const differences = diff(JSON.parse(fs.readFileSync(comparePath, 'utf8')), dump);
  if (differences.length === 0) {
    console.log(`identical to ${path.basename(comparePath)} -- ${counts}`);
    return 0;
  }
  console.log(`DRIFT against ${path.basename(comparePath)}: ${differences.length} difference(s)`);
  console.log('Every persisted world is rebuilt when these change. Intended? --write the baseline');
  console.log('and bump POPULATION_REVISION. Not intended? This is the regression.\n');
  for (const line of differences.slice(0, 40)) console.log('  ' + line);
  if (differences.length > 40) console.log(`  ... and ${differences.length - 40} more`);
  return 1;
}

process.exit(main(process.argv.slice(2)));
