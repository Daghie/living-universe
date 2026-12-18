"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const referenceData = require("./helpers/referenceData");
referenceData.linkReferenceData();
const referenceSkip = referenceData.requireTables(["itemTypes", "industryBlueprints", "reprocessingStatic"]);
const test = require("node:test"), assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");
const fs = require("node:fs"), Module = require("node:module");
const database = require("../src/gameStore"), sqlite = require("../src/gameStore/sqliteStore");
const stateStore = require("../src/space/npc/ambientTraffic/livingEconomyState");
const industry = require("../src/space/npc/ambientTraffic/livingEconomyIndustry");
const workforce = require("../src/space/npc/ambientTraffic/livingEconomyIndustrialWorkforce");
const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
const owners = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const nativeAdapter = require("../src/space/npc/ambientTraffic/livingFactionShipBlueprintCopies");
const authority = require("../src/space/npc/ambientTraffic/livingEconomyBlueprintAuthority");
const { createFactionShipBlueprintCopies, POLICY } = require("../src/_secondary/factionShipBlueprintCopies");
const { createResourceUsage } = require("../src/_secondary/factionResourceUsage");
const DAY = POLICY.intervalOnlineMs, NOW = 1_800_000_000_000;
const byName = name => { const good = catalog.GOODS.find(g => g.name === name); assert.ok(good, name); return good; };
// Owner 23 Oct (#296/#308): these six now hold originals in the shipped data.
// Keep the copy-only safety fixtures independent of that production library.
const copyOnlyTypes = new Set(["Khizriel", "Machariel", "Worm", "Cruor", "Succubus", "Vindicator"]
  .map(name => byName(name).typeID));
const legacyRecipes = require("./fixtures/pirateOriginalLegacyRecipes.json").recipes;
const legacyGood = good => copyOnlyTypes.has(Number(good?.typeID))
  ? { ...good, factionRecipe: legacyRecipes[good.typeID] } : good;
const recipes = require("../src/space/npc/ambientTraffic/factionProductionRecipes");
test.beforeEach(t => {
  const realRecipe = recipes.recipe;
  t.mock.method(recipes, "recipe", (good, ...args) => realRecipe(legacyGood(good), ...args));
});
const filename = require.resolve("../src/space/npc/ambientTraffic/livingFactionShipBlueprintCopies");
const loaded = new Module(filename, module); loaded.filename = filename;
const nativeRequire = loaded.require.bind(loaded);
loaded.require = id => id === "./livingEconomyBlueprintAuthority" ? {
  listCorporations: () => authority.listCorporations().map(corporation => ({ ...corporation,
    blueprints: corporation.blueprints.filter(row => !copyOnlyTypes.has(row.productTypeID)) })),
} : nativeRequire(id);
loaded._compile(fs.readFileSync(filename, "utf8"), filename);
const adapter = loaded.exports;
test.after(() => database._closeSqliteForTests());

function fixture(t, wanted = [[500011, "Khizriel"]]) {
  const state = stateStore.buildDefaultState(); industry._testing.ensureIndustryState(state);
  state.industryWorkforceSeededAtMs = 1;
  state.manufacturerIdentityBridge = { authoritative: true };
  const stations = [], used = new Set(), balances = new Map(), requirements = [];
  for (const [factionID, name] of wanted) {
    const owner = owners.EMPLOYERS.find(row => row.factionID === factionID);
    let station = stations.find(row => row.factionID === factionID);
    if (!station) {
      station = { ...catalog.STATIONS[stations.length], corporationID: owner.corporationID,
        factionID, factionResourceAccess: true, security: -0.4, hubTier: "local", demand: {}, production: {} };
      stations.push(station);
      const pilotID = stations.length;
      state.industryPilots[pilotID] = { pilotID, characterID: pilotID, name: `Manufacturer ${pilotID}`,
        career: "manufacturer", stationID: station.stationID, corporationID: owner.corporationID, factionID,
        skills: {}, identityStatus: "authoritative", countsAsPopulation: true, employerPolicyGrandfathered: true,
        industryWorkAvailability: { allocated: true, available: true, usable: true, operational: false,
          schedulerEligible: true, status: "unknown", blocker: "ROLE_WORK_CONTRACT_UNRESOLVED_ISSUE_244" } };
    }
    const good = byName(name); used.add(`${factionID}:${good.typeID}`);
    const recipe = industry.getRecipe(good, owner.corporationID);
    for (const input of recipe.materials) balances.set(`${station.stationID}:${input.typeID}`, input.quantityPerRun * 3);
    requirements.push({ demandID: `order-${requirements.length}`, corporationID: owner.corporationID,
      stationID: station.stationID, preferredProducerStationID: station.stationID, typeID: good.typeID,
      remainingQuantity: 1, requirementKind: "hull", demandKind: "replacement", demandCreatedAtMs: NOW - 1000 });
  }
  const nativeCeiling = catalog.getProducerCeiling;
  t.mock.method(catalog, "getProducerCeiling", (station, good) => used.has(`${station.factionID}:${good.typeID}`)
    ? 1 : 0);
  const usage = { state: "available", has: (factionID, typeID) => used.has(`${factionID}:${typeID}`), revision: 1 };
  const checkpoint = (_state, _ids) => {
    assert.equal(stateStore.writeState(_state).success, true);
    assert.equal(stateStore.flushDurably().success, true);
    return true;
  };
  const context = onlineMs => ({ onlineMs, nowMs: NOW + onlineMs, stations, usage, requirements,
    workerIndex: workforce.createWorkerIndex(state) });
  const issuer = adapter.createIssuer(checkpoint, (_state) => checkpoint(_state, []));
  const deps = { stations, allStations: stations, factionScoped: true, priorityRequirements: requirements,
    getStockRow: (_map, stationID, typeID) => ({ quantity: balances.get(`${stationID}:${typeID}`) || 0, price: 1 }),
    adjustStock: async row => { const key = `${row.station.stationID}:${row.good.typeID}`;
      const next = (balances.get(key) || 0) + row.deltaQuantity; assert.ok(next >= 0); balances.set(key, next);
      return { success: true }; }, addEvent: () => {}, reportFailure: (_stage, _item, error) => { throw error; } };
  return { state, stations, used, usage, issuer, checkpoint, context, deps, balances, requirements,
    review: onlineMs => issuer.review(state, context(onlineMs)),
    copies: () => Object.values(state.industryBlueprints).filter(row => row.original !== true),
    nativeCeiling };
}

function coldRead(flush = true) {
  if (flush) assert.equal(database.flushTableSync("npcRuntimeState").success, true);
  const child = spawnSync(process.execPath, ["-e", `
    const {DatabaseSync}=require('node:sqlite');
    const db=new DatabaseSync(process.argv[1],{readOnly:true}); db.exec('PRAGMA query_only=ON; PRAGMA mmap_size=0;');
    const rows=db.prepare('SELECT key,json FROM npcRuntimeState ORDER BY key').all(); db.close();
    const state=JSON.parse(rows.find(r=>r.key==='livingEconomyMetaV2').json);
    state.industryBlueprints={};state.industryPilots={};state.industryJobs={};
    for(const r of rows) {const row=JSON.parse(r.json);
      if(r.key.startsWith('livingEconomyIndustryBlueprintsV2\\x1f'))state.industryBlueprints[row.blueprintAssetID]=row;
      if(r.key.startsWith('livingEconomyIndustryPilotsV2\\x1f'))state.industryPilots[row.pilotID]=row;
      if(r.key.startsWith('livingEconomyIndustryJobsV2\\x1f'))state.industryJobs[row.jobID]=row;
    }
    process.stdout.write(JSON.stringify(state));
  `, sqlite.getDatabasePath()], { encoding: "utf8", timeout: CHILD_TIMEOUT_MS });
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout);
}

test("24 online hours issue two one-run copies; a restarted usage clock adds no downtime", { skip: referenceSkip }, t => {
  const f = fixture(t), rows = {};
  const clock = createResourceUsage({ read: key => rows[key], put: (key, value) => { rows[key] = value; } });
  clock.advance(NOW); f.review(clock.onlineMs());
  for (let minute = 1; minute < 1440; minute++) clock.advance(NOW + minute * 60000);
  assert.equal(f.review(clock.onlineMs()).issued, 0);
  const resumedClock = createResourceUsage({ read: key => rows[key], put: (key, value) => { rows[key] = value; } });
  resumedClock.advance(NOW + 100 * DAY);
  assert.equal(clock.onlineMs(), DAY - 60000, "100 wall days offline earned nothing");
  resumedClock.advance(NOW + 100 * DAY + 60000);
  assert.equal(f.review(resumedClock.onlineMs()).issued, 2);
  assert.deepEqual(f.copies().map(c => [c.runsRemaining, c.materialEfficiency, c.timeEfficiency]), [[1, 0, 0], [1, 0, 0]]);
  assert.ok(f.copies().every(c => c.stationID === f.stations[0].stationID && c.factionID === 500011));
});

test("cap counts all idle copies of that faction and hull, tops up only to two, and full days are discarded", { skip: referenceSkip }, t => {
  const f = fixture(t); f.review(0); f.review(DAY);
  const first = f.copies()[0];
  first.stationID += 100;
  assert.equal(f.review(2 * DAY).issued, 0, "copies at another faction berth still count");
  first.runsRemaining = 0;
  assert.equal(f.review(2 * DAY + 1).issued, 0, "full shelf did not bank an immediately payable allowance");
  assert.equal(f.review(3 * DAY).issued, 1);
  assert.equal(f.copies().filter(c => c.runsRemaining > 0 && !c.inUseByJobID).length, 2);
  assert.equal(f.state.factionShipCopies.lanes["500011:78369"].copiesIssued, 3);
});

test("allowances are separate by faction and hull; listed and adopted originals receive nothing", { skip: referenceSkip }, t => {
  const f = fixture(t, [[500011, "Khizriel"], [500011, "Machariel"], [500010, "Worm"],
    [500012, "Cruor"], [500019, "Succubus"], [500020, "Vindicator"], [500010, "Alligator"],
    [500012, "Ashimmu"], [500012, "Bhaalgorn"]]);
  f.review(0);
  assert.equal(f.review(DAY).issued, 12, "six eligible hulls, two each");
  const counts = new Map(); for (const c of f.copies()) counts.set(`${c.factionID}:${c.productTypeID}`,
    (counts.get(`${c.factionID}:${c.productTypeID}`) || 0) + 1);
  assert.deepEqual([...counts.values()], [2, 2, 2, 2, 2, 2]);
  for (const name of ["Alligator", "Ashimmu", "Bhaalgorn"]) assert.ok(!f.copies().some(c => c.productTypeID === byName(name).typeID));
  const original = industry.createBlueprintAsset(f.state, { corporationID: f.stations[0].corporationID,
    stationID: f.stations[0].stationID, productTypeID: byName("Khizriel").typeID,
    blueprintTypeID: byName("Khizriel").typeID, original: true }, NOW);
  for (const copy of f.copies()) copy.runsRemaining = 0;
  f.review(2 * DAY);
  assert.equal(f.copies().filter(c => c.runsRemaining > 0 && c.productTypeID === byName("Khizriel").typeID).length, 0);
  assert.equal(original.original, true); assert.equal(original.runsRemaining, null);
});

test("saved partial time and issuance survive a cold reader; a large clock gap pays at most one day", { skip: referenceSkip }, t => {
  const f = fixture(t); f.review(0); f.review(DAY / 2);
  let restored = coldRead();
  assert.deepEqual(stateStore.readState().factionShipCopies, restored.factionShipCopies,
    "the normal world loader retains the same clocks as the independent SQLite reader");
  const issuer = adapter.createIssuer(f.checkpoint, state => f.checkpoint(state, []));
  assert.equal(issuer.review(restored, f.context(DAY - 1)).issued, 0);
  assert.equal(issuer.review(restored, f.context(DAY)).issued, 2);
  restored = coldRead(); const ids = Object.keys(restored.industryBlueprints);
  const resumed = adapter.createIssuer(f.checkpoint);
  assert.equal(resumed.review(restored, f.context(DAY)).issued, 0);
  assert.deepEqual(Object.keys(restored.industryBlueprints), ids);
  for (const c of Object.values(restored.industryBlueprints)) c.runsRemaining = 0;
  assert.equal(resumed.review(restored, f.context(40 * DAY)).issued, 2);
  for (const c of Object.values(restored.industryBlueprints)) c.runsRemaining = 0;
  assert.equal(resumed.review(restored, f.context(40 * DAY + 1)).issued, 0, "no daily catch-up flood");
});

test("a waiting faction hull builds through native industry once its daily copy is issued", { skip: referenceSkip }, async t => {
  const f = fixture(t); f.review(0);
  const before = new Map(f.balances);
  assert.equal((await industry.process(f.state, new Map(), f.deps, NOW)).installed, 0, "no datacores or BPC before issue");
  f.review(DAY);
  assert.deepEqual(f.balances, before, "issuance grants no materials and consumes none");
  assert.equal((await industry.process(f.state, new Map(), f.deps, NOW + DAY)).installed, 1);
  const [job] = Object.values(f.state.industryJobs);
  assert.equal(job.activity, "manufacturing"); assert.equal(job.productTypeID, byName("Khizriel").typeID);
  assert.equal(job.blueprintRunsCommitted, true); assert.equal(job.runs, 1);
  assert.equal(f.state.industryBlueprints[job.blueprintAssetID].runsRemaining, 0);
  for (const input of job.inputs) assert.equal(f.balances.get(`${job.stationID}:${input.typeID}`),
    before.get(`${job.stationID}:${input.typeID}`) - input.quantity, "each frozen input was debited once");
  assert.equal(await industry._testing.completeJob(f.state, job, new Map(), f.deps, job.endsAtMs + 1), true);
  assert.equal(f.balances.get(`${f.stations[0].stationID}:${job.productTypeID}`), 1);
  assert.equal(f.copies().length, 1, "the spent copy was released without spending the other one");
  assert.equal(await industry._testing.completeJob(f.state, job, new Map(), f.deps, job.endsAtMs + 2), false);
  assert.equal(f.balances.get(`${f.stations[0].stationID}:${job.productTypeID}`), 1, "replayed completion grants no second hull");
});

test("a refused checkpoint locks the same after-image; saved retry and lost reply never mint duplicates", { skip: referenceSkip }, t => {
  const f = fixture(t);
  let refuse = false, loseReply = false;
  const issuer = adapter.createIssuer((state, ids) => {
    if (refuse) throw Error("injected fence refusal");
    f.checkpoint(state, ids);
    if (loseReply) throw Error("injected lost flush reply");
    return true;
  });
  issuer.review(f.state, f.context(0)); refuse = true;
  assert.throws(() => issuer.review(f.state, f.context(DAY)), /injected fence refusal/);
  const ids = f.copies().map(c => c.blueprintAssetID);
  assert.equal(ids.length, 2); assert.ok(f.copies().every(c => c.inUseByJobID));
  const missing = f.state.industryBlueprints[ids[1]];
  delete f.state.industryBlueprints[ids[1]];
  assert.throws(() => issuer.review(f.state, f.context(DAY)), /PENDING_ASSET_MISSING/);
  assert.ok(f.state.industryBlueprints[ids[0]].inUseByJobID,
    "a missing sibling cannot publish the first copy before the pending issue is fenced");
  f.state.industryBlueprints[ids[1]] = missing;
  assert.equal((industry._testing.buildPriorityInputReservations(f.requirements, { economyState: f.state,
    stations: f.stations, readQuantity: () => 1000000000 }).get(f.stations[0].stationID)?.size || 0), 0);
  // A later ordinary world save can durably retain this locked pending intent.
  f.checkpoint(f.state, ids);
  const restored = coldRead(); refuse = false;
  const resumed = adapter.createIssuer(f.checkpoint);
  assert.equal(resumed.review(restored, f.context(DAY)).issued, 2);
  assert.deepEqual(Object.keys(restored.industryBlueprints), ids);
  for (const c of Object.values(restored.industryBlueprints)) c.runsRemaining = 0;
  loseReply = true;
  assert.throws(() => issuer.review(restored, f.context(2 * DAY)), /injected lost flush reply/);
  const committed = coldRead();
  assert.equal(adapter.createIssuer(f.checkpoint).review(committed, f.context(2 * DAY)).issued, 0);
  assert.equal(Object.values(committed.industryBlueprints).filter(c => c.runsRemaining > 0).length, 2);
});

test("one policy switch shares two daily copies across hulls, oldest waiting order first", { skip: referenceSkip }, t => {
  const f = fixture(t, [[500011, "Khizriel"], [500011, "Machariel"]]);
  f.requirements[1].demandCreatedAtMs -= 1000;
  const issuer = createFactionShipBlueprintCopies({ hulls: () => [byName("Khizriel"), byName("Machariel")], factionIDs: [500011],
    factionOf: corporationID => owners.getEmployer(corporationID)?.factionID || 0,
    recipeFor: industry.getRecipe, holdsOriginal: () => false, mayBuild: () => true,
    createAsset: industry.createBlueprintAsset, checkpoint: f.checkpoint, policy: { ...POLICY, issueScope: "faction" } });
  issuer.review(f.state, f.context(0)); assert.equal(issuer.review(f.state, f.context(DAY)).issued, 2);
  assert.ok(f.copies().every(c => c.productTypeID === byName("Machariel").typeID));
  assert.equal(issuer.review(f.state, f.context(2 * DAY)).issued, 2);
  assert.equal(f.copies().filter(c => c.productTypeID === byName("Khizriel").typeID).length, 2);
  assert.equal(issuer.review(f.state, f.context(3 * DAY)).issued, 0);
});

test("one review enumerates unrelated blueprints once for several eligible hulls", { skip: referenceSkip }, t => {
  const f = fixture(t, [[500011, "Khizriel"], [500011, "Machariel"]]);
  f.review(0);
  for (let i = 0; i < 5000; i++) f.state.industryBlueprints[`unrelated-${i}`] = {
    blueprintAssetID: `unrelated-${i}`, factionID: 500001, productTypeID: 800000 + i,
    original: false, runsRemaining: 1,
  };
  let walks = 0;
  f.state.industryBlueprints = new Proxy(f.state.industryBlueprints, { ownKeys(target) { walks++; return Reflect.ownKeys(target); } });
  const issuer = createFactionShipBlueprintCopies({ hulls: () => [byName("Khizriel"), byName("Machariel")], factionIDs: [500011],
    factionOf: corporationID => owners.getEmployer(corporationID)?.factionID || 0,
    recipeFor: industry.getRecipe, holdsOriginal: () => false, mayBuild: () => true,
    createAsset: industry.createBlueprintAsset, checkpoint: () => true });
  assert.equal(issuer.review(f.state, f.context(DAY)).issued, 4);
  assert.equal(walks, 1, "only the operation index sees unrelated blueprint rows");
});

test("the registered stage uses ordinary world saves for clocks and fences only issued assets", { skip: referenceSkip }, t => {
  const f = fixture(t); let onlineMs = 0, commits = 0, dirty = 0;
  t.mock.method(nativeAdapter, "createIssuer", adapter.createIssuer);
  const stage = require("../src/space/npc/ambientTraffic/livingEconomyPulseStages/21-factionShipCopies");
  const port = { runtimeState: f.state, getPilotProductionUsage: () => f.usage,
    getCorporationStockLedger: () => ({ factionResources: { usageSnapshot: () => ({ clock: { onlineMs } }) } }),
    createFactionSupply: () => ({ stations: () => f.stations }), workforce,
    listReplacementRequirements: () => f.requirements, markEconomyMetaDirty: () => { dirty++; },
    commitFactionSource: details => { commits++; assert.equal(details.sourceRecords.length, 2);
      f.checkpoint(f.state, details.sourceRecords.map(r => r.id)); } };
  stage.run({ port, nowMs: NOW }); onlineMs = DAY / 2; stage.run({ port, nowMs: NOW + onlineMs });
  assert.equal(commits, 0); assert.equal(dirty, 2, "clock changes are named meta mutations");
  onlineMs = DAY; assert.equal(stage.run({ port, nowMs: NOW + onlineMs }).issued, 2);
  assert.equal(commits, 1);
});

test("switching a started world to a shared allowance retains copies and starts a fresh interval", { skip: referenceSkip }, t => {
  const f = fixture(t, [[500011, "Khizriel"], [500011, "Machariel"]]);
  f.review(0); f.review(DAY);
  const ids = f.copies().map(c => c.blueprintAssetID);
  const issuer = createFactionShipBlueprintCopies({ hulls: () => [byName("Khizriel"), byName("Machariel")], factionIDs: [500011],
    factionOf: corporationID => owners.getEmployer(corporationID)?.factionID || 0, recipeFor: industry.getRecipe,
    holdsOriginal: () => false, mayBuild: () => true, createAsset: industry.createBlueprintAsset,
    checkpoint: f.checkpoint, policy: { ...POLICY, issueScope: "faction" } });
  assert.equal(issuer.review(f.state, f.context(DAY)).issued, 0);
  assert.deepEqual(f.copies().map(c => c.blueprintAssetID), ids);
  for (const c of f.copies()) c.runsRemaining = 0;
  assert.equal(issuer.review(f.state, f.context(2 * DAY - 1)).issued, 0);
  assert.equal(issuer.review(f.state, f.context(2 * DAY)).issued, 2);
});

test("a failed second copy-row write preserves the previous durable image and retries the same assets", { skip: referenceSkip }, t => {
  const f = fixture(t); f.review(0); coldRead();
  const write = database.write; let copyWrites = 0;
  const fault = t.mock.method(database, "write", (table, location, value, ...args) => {
    if (table === "npcRuntimeState" && value?.blueprintAssetID && ++copyWrites === 2)
      return { success: false, errorMsg: "injected second copy-row failure" };
    return write(table, location, value, ...args);
  });
  assert.throws(() => f.review(DAY));
  assert.equal(copyWrites, 2, "the fault interrupted a real entity-row save");
  const intended = f.copies().map(c => c.blueprintAssetID);
  assert.equal(intended.length, 2); assert.ok(f.copies().every(c => c.inUseByJobID));
  const previous = coldRead(false);
  assert.deepEqual(previous.industryBlueprints, {}, "staging quarantine prevents a half issue from reaching SQLite");
  assert.equal(previous.factionShipCopies.lanes["500011:78369"].serial, 0);
  fault.mock.restore();
  assert.equal(f.review(DAY).issued, 2);
  const saved = coldRead();
  assert.deepEqual(Object.keys(saved.industryBlueprints), intended);
  assert.equal(saved.factionShipCopies.pending, null);
  assert.ok(Object.values(saved.industryBlueprints).every(c => !c.inUseByJobID));
});

test("delivery uses a waiting order's staffed producer and unused hulls accrue no inactive backlog", { skip: referenceSkip }, t => {
  const f = fixture(t);
  const next = { ...f.stations[0], stationID: f.stations[0].stationID + 1 };
  f.stations.push(next);
  f.state.industryPilots[2] = { ...f.state.industryPilots[1], pilotID: 2, characterID: 2, stationID: next.stationID };
  f.requirements[0].preferredProducerStationID = next.stationID;
  f.review(0); f.review(DAY / 2);
  f.used.clear(); f.review(8 * DAY);
  assert.equal(f.copies().length, 0);
  f.used.add("500011:78369");
  assert.equal(f.review(8 * DAY + 1).issued, 0);
  assert.equal(f.review(8 * DAY + DAY / 2).issued, 2);
  assert.ok(f.copies().every(c => c.stationID === next.stationID));
});

test("a hull with a shipped original receives no daily copies", { skip: referenceSkip }, t => {
  const f = fixture(t);
  const issuer = nativeAdapter.createIssuer(f.checkpoint);
  const factionName = owners.getEmployer(f.stations[0].corporationID).factionName;
  const custodian = authority.listCorporations().find(row => row.factionName === factionName);
  assert.ok(custodian, "the faction has an original custodian");
  assert.equal(authority.corporationHoldsOriginalFor(custodian.corporationID, byName("Khizriel").typeID), true);
  assert.equal(f.usage.has(500011, byName("Khizriel").typeID), true);
  assert.equal(issuer.review(f.state, f.context(0)).issued, 0);
  assert.equal(issuer.review(f.state, f.context(DAY)).issued, 0);
  assert.equal(issuer.review(f.state, f.context(2 * DAY)).issued, 0);
  assert.deepEqual(f.copies(), []);
});
