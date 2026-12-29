const fs = require('fs'), path = require('path'), cp = require('child_process');
const PORT = path.resolve(__dirname, '..', '..').split(path.sep).join('/');
const P = require(path.join(__dirname, 'paths.js'));
const FRESH = P.FRESH;
const LU_PROFILE = P.PATCHES + '/files/evejs.config.x-eve.json';

let pass = 0, fail = 0;
function check(label, cond, detail) {
  if (cond) { pass++; console.log('  PASS  ' + label); }
  else { fail++; console.log('  FAIL  ' + label + (detail ? '\n        ' + detail : '')); }
}
// Each probe runs in a fresh process: the config manager resolves state at require time.
function probe(root, code, env) {
  const out = cp.execFileSync(process.execPath, ['-e', code], {
    cwd: path.join(root, 'server'), encoding: 'utf8',
    env: { ...process.env, ...(env || {}) },
  });
  return JSON.parse(out);
}

const xeveSchema = require(path.join(PORT, 'server/src/config/schema/xeve.js'));
const xeveKeys = xeveSchema.map(e => e.key);
// Sections are derived for the same reason the key count is: a new module section is the
// mod's own growth, and a literal here went stale the moment allianceAi was added and
// turned section B red on arithmetic that says nothing about the port.
const XEVE_SECTIONS = [...new Set(xeveSchema.map(e => e.section))];
// The mod's key count is read from the schema, never typed here: it grows whenever a
// module gains a setting, and a literal turns that into three red checks that say
// nothing about the port. STOCK_KEY_COUNT is deliberately still a literal - stock
// gaining or losing a setting IS news, and this is the check that reports it.
const XEVE_KEY_COUNT = xeveKeys.length;
// Tracks paths.js CURRENT_STOCK, and has to be retyped when that moves: 0.12.6 carried 168,
// 0.12.7.1 carried 170, 0.12.8 carried 172, 0.12.9-beta carries 167. Both earlier moves were
// reported as failures for a whole cycle because the baseline had been left behind rather than
// because anything was wrong with the port.
//
// 0.12.9-beta is the first fall. It adds three (posConsumeFuelWhileServerOffline,
// sovereigntyOneTimeParityReset and randomSeed, the seed behind common/random.js) and drops
// eight. localChatAuthorityEnabled is gone outright. proxyAllowedHosts and
// proxyUnhandledHostPolicy became LEGACY_TOMBSTONES, refused as unknown. The five abyssal FX and
// debug keys moved into the new abyssal tree, which decides visuals in
// abyssal/runtime/abyssalVisualPolicy.js instead. All eight are in manager.js's DELETE_KEYS, and
// none of Living Universe's own 184 keys is in that set.
//
// 261018.1 carries 176: nine arrive and none go. customsInspectionEnabled,
// customsInspectionScanDelayMs and customsInspectionPromptTimeoutSeconds for customs scans;
// eventSchedules and campaignTrailEnabled for the seasonal campaign; logRetentionHours and
// logArchiveMaxMegabytes for log archive pruning; homefrontPopulationPreset and
// homefrontCustomSitesPerType for Homefront sites.
//
// 261028.1 carries 179: three arrive and none go. skinrDesignIterationMultiplier for SKINR design
// slots, loginCampaigns for login reward schedules, planetResourceAbundanceMultiplier for PI.
//
// 261108.1 carries 185: six arrive and none go. missionStandingGainMultiplier for mission
// standing gains, qaStarterSystemPicker for the QA starter dialog, voidReplayEnabled for Void
// Replay, and incursionOrganicHighSecEnabled / LowSec / NullSec for organic Incursions.
//
// 261115.2 carries 186: one arrives and none go. serverHealthWindowEnabled gives staff accounts
// the Server Health window at login.
//
// 261126.2 carries 184: one arrives and three go. academyShipsEnabled arrives (and
// newCharacterExperienceMode now ships "disabled"); playerConnectToken, turretHitChanceAdditive
// and sovereigntyOneTimeParityReset are gone, all three kept in manager.js's LEGACY_TOMBSTONES.
// Measured, not derived: getConfigDefinitions() = 556 = 184 + 363 xeve + 9 recorded non-xeve.
//
// 261223.2 carries 189 (261130.2 was not re-measured here): five arrive against 261126.2 and none go:
// asteroidBeltNpcRatEliteBountyFactor, asteroidBeltNpcRatEliteRatio, dailyGoalMonthlyItemRewards,
// sovereigntyIndexDecayMultiplier and sovereigntyIndexGainMultiplier.
const STOCK_KEY_COUNT = 189;

// Four Living Universe settings are registered in the stock `mining` domain rather than in
// `xeve`, so "port total = stock + xeve" was short by four from the day they were added and
// nobody could tell that from the arithmetic. Naming them makes the count check say what it
// means and turns a fifth one appearing into news instead of a number that is off again.
const NON_XEVE_ADDED_KEYS = [
  'miningNpcCustodyPersistenceEnabled',
  'miningNpcCycleJournalEnabled',
  'miningNpcCycleJournalMaxRows',
  'miningNpcEconomyDeliveryEnabled',
  // LU settings in the stock `gameplay` and `npc` domains, added by merged PRs before the
  // 261115.2 port and first counted at that port's verify-config run.
  'newCharacterStartingIsk',
  'sandboxRatLootChanceMultiplier',
  'asteroidBeltNpcRatFirstVisitDelayMinMs',
  'asteroidBeltNpcRatFirstVisitDelayMaxMs',
  'crimewatchLivingPilotCriminalEnabled',
];
const ADDED_KEY_COUNT = XEVE_KEY_COUNT + NON_XEVE_ADDED_KEYS.length;

console.log('\nA. schema registration');
const a = probe(PORT, `const c=require("./src/config");const k=require("./src/config/schema/xeve.js").map(e=>e.key);
console.log(JSON.stringify({present:k.filter(x=>x in c).length,total:k.length,defs:c.getConfigDefinitions().length}))`);
check('all ' + XEVE_KEY_COUNT + ' xeve keys resolve',
  a.present === XEVE_KEY_COUNT && a.total === XEVE_KEY_COUNT, JSON.stringify(a));
check('total definitions = ' + STOCK_KEY_COUNT + ' stock + ' + XEVE_KEY_COUNT + ' xeve + ' +
  NON_XEVE_ADDED_KEYS.length + ' recorded non-xeve = ' + (STOCK_KEY_COUNT + ADDED_KEY_COUNT),
  a.defs === STOCK_KEY_COUNT + ADDED_KEY_COUNT, 'got ' + a.defs);

console.log('\nB. config/xeve.json generation');
const xevePath = path.join(PORT, 'config/xeve.json');
if (fs.existsSync(xevePath)) fs.unlinkSync(xevePath);
probe(PORT, `const c=require("./src/config");c.initializeConfigFiles();console.log("{}")`);
check('initializeConfigFiles() created config/xeve.json', fs.existsSync(xevePath));
if (fs.existsSync(xevePath)) {
  const gen = JSON.parse(fs.readFileSync(xevePath, 'utf8'));
  const sections = Object.keys(gen);
  const keyCount = sections.reduce((s, k) => s + Object.keys(gen[k]).length, 0);
  check('xeve.json holds all ' + XEVE_KEY_COUNT + ' keys', keyCount === XEVE_KEY_COUNT,
    'got ' + keyCount);
  const missingSections = XEVE_SECTIONS.filter(s => !sections.includes(s));
  const extraSections = sections.filter(s => !XEVE_SECTIONS.includes(s));
  check('xeve.json has all ' + XEVE_SECTIONS.length + ' module sections the schema declares',
    missingSections.length === 0 && extraSections.length === 0,
    (missingSections.length ? 'missing: ' + missingSections.join(',') + '  ' : '') +
    (extraSections.length ? 'unexpected: ' + extraSections.join(',') : ''));
  console.log('        sections: ' + sections.join(', '));
}

console.log('\nC. x-eve profile override layer');
const profileDest = path.join(PORT, 'evejs.config.x-eve.json');
// Step 2 installs this file for real. Only stage a temporary copy when it is absent, and
// only remove a copy this script made - never the installed artifact.
const profileWasInstalled = fs.existsSync(profileDest);
if (!profileWasInstalled) fs.copyFileSync(LU_PROFILE, profileDest);
check('x-eve profile installed by step 2', profileWasInstalled, 'absent - staged a temp copy');
const profile = JSON.parse(fs.readFileSync(LU_PROFILE, 'utf8'));
try {
  const c = probe(PORT, `const c=require("./src/config");const s=c.getConfigStateSnapshot();
  console.log(JSON.stringify({vals:{familyEstateEnabled:c.familyEstateEnabled,livingUniverseEnabled:c.livingUniverseEnabled,livingUniversePopulationSize:c.livingUniversePopulationSize},
  src:s.sources.familyEstateEnabled, srcPop:s.sources.livingUniversePopulationSize, srcUntouched:s.sources.ambientTrafficEnabled}))`);
  check('profile flips familyEstateEnabled false -> true', c.vals.familyEstateEnabled === true);
  check('profile flips livingUniverseEnabled false -> true', c.vals.livingUniverseEnabled === true);
  check('profile overrides population 1000 -> 5000', c.vals.livingUniversePopulationSize === 5000, 'got ' + c.vals.livingUniversePopulationSize);
  check('provenance reports evejs.config.x-eve.json', c.src === 'evejs.config.x-eve.json', 'got ' + c.src);
  check('untouched key still reports config/xeve.json', c.srcUntouched === 'config/xeve.json', 'got ' + c.srcUntouched);
  const unknownProfileKeys = Object.keys(profile).filter((k) => !xeveKeys.includes(k));
  check('all ' + Object.keys(profile).length + ' profile keys are known to the schema',
    unknownProfileKeys.length === 0, 'unknown: ' + unknownProfileKeys.join(', '));
} catch (e) {
  check('profile loads without validation errors', false, String(e.stdout || e.message).slice(0, 400));
}

console.log('\nD. precedence: EVEJS_* env beats the profile');
try {
  const d = probe(PORT, `const c=require("./src/config");const s=c.getConfigStateSnapshot();
  console.log(JSON.stringify({v:c.livingUniversePopulationSize,src:s.sources.livingUniversePopulationSize}))`,
    { EVEJS_LIVING_UNIVERSE_POPULATION_SIZE: '2000' });
  check('env overrides profile value', d.v === 2000, 'got ' + d.v);
  check('provenance reports env', d.src === 'env', 'got ' + d.src);
} catch (e) { check('env precedence', false, String(e.stdout || e.message).slice(0, 300)); }

console.log('\nE. no regression to stock ' + P.CURRENT_STOCK + ' settings');
const code = `const c=require("./src/config");const o={};for(const k of Object.keys(c)) o[k]=c[k];console.log(JSON.stringify(o))`;
const freshCfg = probe(FRESH, code);
const portCfg = probe(PORT, code);
const stockKeys = Object.keys(freshCfg);
// Two stock settings are DELIBERATELY changed. Living Universe edits both defaults, and on
// 0.12.3.1 that was enough because the schema was the only layer. 0.12.6 ships config/mining.json
// above the schema, so the mod's value has to be written there as well or it never takes effect.
// The profiles they name come from the mod's own industrialCrewDoctrineCatalog, registered
// through npcData.js by step 3. Both are inert until miningNpcStartupFleetCount rises above its
// default of 0. Everything else must still resolve exactly as stock.
// logLevel is the third, and it is a performance change rather than a gameplay one:
// stock ships config/server.json with logLevel 2, which measured at ~40% of the tick
// because the debug gate never closed. See docs/changelog/fleet-tick-profile.md.
const INTENDED_CONFIG_DEVIATIONS = {
  miningNpcStartupFleetProfileOrPool: 'industrial_crew_venture',
  miningNpcStartupHaulerProfileOrPool: 'industrial_crew_miasmos',
  logLevel: 1,
  // Owner decision D2 (port 261108.1): stock now ships false; LU's ordinary belts refill only
  // through this startup reset (luConfigPinBeltStartupReset.test.js).
  asteroidBeltStartupReset: true,
};
const allDrifted = stockKeys.filter(k => JSON.stringify(freshCfg[k]) !== JSON.stringify(portCfg[k]));
const drifted = allDrifted.filter(k => portCfg[k] !== INTENDED_CONFIG_DEVIATIONS[k]);
const missingIntent = Object.keys(INTENDED_CONFIG_DEVIATIONS)
  .filter(k => portCfg[k] !== INTENDED_CONFIG_DEVIATIONS[k]);
const intendedCount = Object.keys(INTENDED_CONFIG_DEVIATIONS).length;
check('all ' + stockKeys.length + ' stock keys resolve as in stock-' + P.CURRENT_STOCK + ', bar ' + intendedCount +
  ' recorded changes', drifted.length === 0,
  drifted.length ? 'drifted: ' + drifted.join(', ') : '');
check('all ' + intendedCount + ' recorded stock-setting changes are actually applied',
  missingIntent.length === 0, 'not applied: ' + missingIntent.join(', '));
for (const k of allDrifted.filter(k => INTENDED_CONFIG_DEVIATIONS[k])) {
  console.log('        changed: ' + k + '  ' + JSON.stringify(freshCfg[k]) +
    ' -> ' + JSON.stringify(portCfg[k]));
}
// Named rather than counted: a delta that is merely the right size can still be the wrong keys.
const stockKeySet = new Set(stockKeys);
const addedKeys = Object.keys(portCfg).filter(k => !stockKeySet.has(k));
const xeveKeySet = new Set(xeveKeys);
const unexpectedAdded = addedKeys.filter(k => !xeveKeySet.has(k) && !NON_XEVE_ADDED_KEYS.includes(k));
const missingNonXeve = NON_XEVE_ADDED_KEYS.filter(k => !addedKeys.includes(k));
check('port tree adds exactly ' + ADDED_KEY_COUNT + ' keys: ' + XEVE_KEY_COUNT + ' xeve + ' +
  NON_XEVE_ADDED_KEYS.length + ' recorded non-xeve',
  addedKeys.length === ADDED_KEY_COUNT && unexpectedAdded.length === 0 && missingNonXeve.length === 0,
  'delta ' + addedKeys.length +
    (unexpectedAdded.length ? '; unrecorded: ' + unexpectedAdded.join(', ') : '') +
    (missingNonXeve.length ? '; recorded but absent: ' + missingNonXeve.join(', ') : ''));
check('the ' + P.CURRENT_STOCK + ' baseline still carries ' + STOCK_KEY_COUNT + ' stock keys',
  stockKeys.length === STOCK_KEY_COUNT, 'got ' + stockKeys.length);

if (!profileWasInstalled) {
  fs.unlinkSync(profileDest);
  console.log('(removed the temporary copy of evejs.config.x-eve.json)');
}
console.log('\n===== ' + pass + ' passed, ' + fail + ' failed =====');
process.exit(fail ? 1 : 0);
