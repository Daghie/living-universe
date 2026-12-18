"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
const industry = require("../src/space/npc/ambientTraffic/livingEconomyIndustry");
const workforce = require("../src/space/npc/ambientTraffic/livingEconomyIndustrialWorkforce");
const mobilization = require("../src/space/npc/ambientTraffic/livingEconomyMobilization");
const recipes = require("../src/space/npc/ambientTraffic/factionProductionRecipes");
const stateStore = require("../src/space/npc/ambientTraffic/livingEconomyState");
const adapter = require("../src/space/npc/ambientTraffic/livingExoticMaterials");
const exoticCatalog = require("../src/_secondary/exoticMaterials/exoticCatalog");
const invention = require("../src/_secondary/exoticMaterials/factionInvention");
const employers = require("../src/space/npc/ambientTraffic/factionProductionOwners");

const owner = employers.EMPLOYERS.find(row => row.factionID === 500010);
const good = name => {
  const row = catalog.GOODS.find(row => row.name === name);
  assert.ok(row, name);
  return row;
};
const production = good("'Arbalest' Cruise Launcher I");
const advanced = ["Hammerhead", "Hobgoblin", "Mining Drone"].map((name, index) => ({
  good: good(`${name} II`), source: good(`${name} I`), blueprint: 900001 + index * 2,
}));
const ids = new Map(exoticCatalog.DATACORES.map((name, index) => [name, 9000 + index]));
exoticCatalog.DECRYPTORS.forEach((row, index) => ids.set(row.name, 9100 + index));
for (const row of exoticCatalog.PIRATE_FACTIONS) ids.set(row.ingredient, row.expectedTypeID);
for (const row of exoticCatalog.RELIC_LOOT) ids.set(row.name, row.expectedTypeID);
const exotic = exoticCatalog.createExoticCatalog({ resolveName: name => ids.get(name) || 0 });
const cores = [ids.get("Datacore - Mechanical Engineering"), ids.get("Datacore - Electronic Engineering")];
const definitions = advanced.flatMap(row => [
  { blueprintTypeID: row.blueprint, blueprintName: `${row.source.name} Blueprint`, maxProductionLimit: 300,
    activities: { manufacturing: { products: [{ typeID: row.source.typeID, quantity: 1 }] },
      copying: { time: 48000 }, invention: { time: 3600,
        materials: cores.map(typeID => ({ typeID, quantity: 1 })),
        products: [{ typeID: row.blueprint + 1, quantity: 10, probability: 0.34 }] } } },
  { blueprintTypeID: row.blueprint + 1,
    activities: { manufacturing: { products: [{ typeID: row.good.typeID, quantity: 1 }] } } },
]);
const index = invention.createInventionIndex({ definitions });
const now = 1_800_000_000_000;

// #273: a specialist's skill map, ten build slots and ten research slots.
const SPECIALIST_SKILLS = Object.freeze({ 3387: 5, 24625: 4, 3406: 5, 24624: 4 });

function fixture(t, { budget = 4, stations = 1, datacores = 0, materials = true, employer = owner,
  pilotsPerStation = 8, pilotSkills = {} } = {}) {
  adapter._testing.install({ catalog: exotic, index });
  t.after(() => adapter._testing.reset());
  t.mock.method(mobilization, "scaleUp", () => budget);
  const productionRecipe = industry.getRecipe(production);
  t.mock.method(recipes, "recipe", (item, ...args) => {
    const row = advanced.find(row => row.good.typeID === item.typeID);
    return row ? adapter.industry.finiteRecipe({ permanentAccess: true, materials: [{ typeID: 34,
      typeName: "Tritanium", quantityPerRun: 1 }], blueprintTypeID: row.blueprint + 1,
      productQuantityPerRun: 1, timePerRunSeconds: 600, maxProductionLimit: 300 }, item)
      : item.typeID === production.typeID ? productionRecipe : null;
  });
  const bases = catalog.STATIONS.slice(0, stations).map(row => ({ ...row,
    corporationID: employer.corporationID, factionID: employer.factionID, factionResourceAccess: true,
    hubTier: "local", security: -0.4, demand: {}, production: {} }));
  const targets = new Map();
  t.mock.method(catalog, "getProducerCeiling", (base, item) => targets.get(`${base.stationID}:${item.typeID}`) || 0);
  const state = stateStore.buildDefaultState();
  industry._testing.ensureIndustryState(state);
  state.industryPilots = {};
  for (const base of bases) {
    for (let i = 0; i < pilotsPerStation; i++) {
      const pilotID = Object.keys(state.industryPilots).length + 1;
      state.industryPilots[pilotID] = { pilotID, characterID: pilotID, name: `Manufacturer ${pilotID}`,
        career: "manufacturer", stationID: base.stationID, corporationID: employer.corporationID,
        factionID: employer.factionID, skills: { ...pilotSkills }, identityStatus: "authoritative", countsAsPopulation: true,
        employerPolicyGrandfathered: true, researchSpecialization: true, manufacturingSlots: 1, scienceSlots: 1,
        industryWorkAvailability: { allocated: true, available: true, usable: true, operational: false,
          schedulerEligible: true, status: "unknown", blocker: "ROLE_WORK_CONTRACT_UNRESOLVED_ISSUE_244" } };
    }
  }
  state.nextIndustryPilotNumber = 10000;
  state.industryWorkforceSeededAtMs = 1;
  state.manufacturerIdentityBridge = { authoritative: true };
  const account = { factionID: employer.factionID, cashISK: 10000, escrowISK: 0 };
  state.procurement.factions = { [employer.factionID]: account };
  const materialIDs = new Set([34, ...industry.getRecipe(production).materials.map(row => row.typeID)]);
  const balances = new Map();
  for (const base of bases) {
    for (const typeID of materialIDs) balances.set(`${base.stationID}:${typeID}`, materials ? 100000000 : 0);
    for (const typeID of cores) balances.set(`${base.stationID}:${typeID}`, datacores);
  }
  const failures = [];
  const deps = { stations: bases, allStations: bases, factionScoped: true, priorityRequirements: [],
    reportFailure: (stage, item, error) => failures.push(`${stage}: ${error.message}`),
    getStockRow: (_map, stationID, typeID) => ({ quantity: balances.get(`${stationID}:${typeID}`) || 0, price: 1 }),
    adjustStock: async adjustment => {
      const key = `${adjustment.station.stationID}:${adjustment.good.typeID}`;
      const next = (balances.get(key) || 0) + adjustment.deltaQuantity;
      assert.ok(next >= 0, `negative stock ${key}`);
      balances.set(key, next);
      return { success: true };
    }, addEvent: () => {}, quoteCopyInstallationCost: () => ({ totalCost: 100 }),
    accountForCopyInstallation: () => account, checkpointCopyInstallation: () => true };
  const want = (item, base = bases[0], priority = 0) => {
    targets.set(`${base.stationID}:${item.typeID}`, 10);
    if (priority) deps.priorityRequirements.push({ typeID: item.typeID, remainingQuantity: priority,
      corporationID: employer.corporationID, stationID: base.stationID, demandKind: "replacement",
      requirementKind: "fitting", preferredProducerStationID: base.stationID });
  };
  const sourceCopy = (row, runs = 10) => industry._testing.createBlueprintAsset(state, {
    corporationID: employer.corporationID, stationID: bases[0].stationID + 100,
    blueprintTypeID: row.blueprint, productTypeID: row.source.typeID, original: false, runsRemaining: runs }, 1);
  return { state, bases, deps, want, sourceCopy, balances, account,
    pulse: async (time = now, expectedFailures = []) => {
      const result = await industry.process(state, new Map(), deps, time);
      assert.deepEqual(failures, expectedFailures, "only the injected reservation failures were reported");
      return result;
    },
    jobs: () => Object.values(state.industryJobs) };
}

test("ready production starts behind more unfunded invention candidates than the pulse budget", async t => {
  const f = fixture(t, { budget: 2, stations: 10 });
  for (const base of f.bases) for (const row of advanced) f.want(row.good, base, 10);
  for (const row of advanced) f.sourceCopy(row);
  f.want(production, f.bases.at(-1));
  const candidates = await industry._testing.buildCandidates(f.state, new Map(), f.deps.getStockRow, now,
    { ...f.deps, workerIndex: workforce.createWorkerIndex(f.state) });
  assert.equal(candidates.filter(row => row.recipe.finiteRuns).length, 30);
  assert.equal(candidates.at(-1).good.typeID, production.typeID, "production sorts behind the unfunded requests");
  let blueprintWalks = 0, checkpoints = 0, inventionPlans = 0;
  for (let i = 0; i < 4000; i++) f.state.industryBlueprints[`unrelated-${i}`] = {
    blueprintAssetID: `unrelated-${i}`, factionID: 500011, blueprintTypeID: i + 20000,
    productTypeID: i + 30000, original: false, runsRemaining: 1,
  };
  f.state.industryBlueprints = new Proxy(f.state.industryBlueprints, {
    ownKeys(target) { blueprintWalks++; return Reflect.ownKeys(target); },
  });
  const plan = adapter.industry.planInvention;
  t.mock.method(adapter.industry, "planInvention", options => { inventionPlans++; return plan(options); });
  f.deps.workBudget = { checkpoint: async () => { checkpoints++; } };
  const result = await f.pulse();
  assert.equal(result.installed, 1);
  assert.deepEqual(f.jobs().map(job => job.activity), ["manufacturing"]);
  assert.equal(f.jobs()[0].productTypeID, production.typeID);
  assert.equal(f.state.metrics.industryInstallBudgetSaturatedPulses || 0, 0);
  assert.ok(inventionPlans <= 3 * candidates.length, "each candidate has bounded science checks");
  assert.ok(blueprintWalks <= checkpoints + 2,
    `${blueprintWalks} blueprint walks across ${checkpoints} cooperative slice boundaries`);
});

function mixed(t, budget, options = {}) {
  const f = fixture(t, { budget, datacores: 10, ...options });
  f.want(production);
  f.want(advanced[0].good, f.bases[0], 10);
  f.want(advanced[1].good);
  f.want(advanced[2].good, f.bases[0], 1000);
  f.sourceCopy(advanced[0]);
  industry._testing.createBlueprintAsset(f.state, { corporationID: owner.corporationID,
    stationID: f.bases[0].stationID, blueprintTypeID: advanced[1].blueprint + 1,
    productTypeID: advanced[1].good.typeID, original: false, runsRemaining: 10 }, 1);
  return f;
}

test("starts go to all ready production, then invention, then copying", async t => {
  for (const budget of [1, 2, 3, 4]) await t.test(`budget ${budget}`, async t => {
    const f = mixed(t, budget);
    const result = await f.pulse();
    assert.equal(result.installed, budget);
    assert.deepEqual(f.jobs().map(job => job.activity),
      ["manufacturing", "manufacturing", "invention", "copying"].slice(0, budget));
  });
});

test("science cannot take the last running-job places from ready production", async t => {
  const f = mixed(t, 4);
  for (let i = 0; i < 318; i++) f.state.industryJobs[`busy-${i}`] = {
    jobID: `busy-${i}`, status: "running", activity: "manufacturing", activityGroup: "manufacturing",
    pilotID: 50000 + i, stationID: 70000000, productTypeID: 60000 + i, endsAtMs: now + 10000000,
  };
  const result = await f.pulse();
  assert.equal(result.activeJobs, 320);
  assert.equal(result.installed, 2);
  assert.deepEqual(f.jobs().slice(318).map(job => job.activity), ["manufacturing", "manufacturing"]);
});

test("a candidate admitted to production does not also queue science later in that pulse", async t => {
  const f = mixed(t, 8);
  assert.equal((await f.pulse()).installed, 4);
  assert.deepEqual(f.jobs().map(job => job.activity),
    ["manufacturing", "manufacturing", "invention", "copying"]);
  assert.deepEqual(f.jobs().filter(job => job.inventionFor > 0).map(job => job.inventionFor),
    [advanced[2].good.typeID]);
});

test("source copying starts with zero datacores and missing assembly inputs; running and unused copies stop duplicates", async t => {
  const f = fixture(t, { datacores: 0, materials: false, stations: 2 });
  for (const base of f.bases) f.want(advanced[0].good, base, 10);
  assert.equal((await f.pulse()).installed, 1);
  const [job] = f.jobs();
  assert.equal(job.activity, "copying");
  assert.equal(job.status, "running");
  assert.equal(job.copyRuns, 10);
  assert.equal(job.installationReceipt.amountISK, 100);
  assert.equal(f.account.cashISK, 9900);
  await f.pulse(now + 600000);
  assert.equal(f.jobs().length, 1, "one source copy per faction/product while copying runs");
  await industry._testing.completeJob(f.state, job, new Map(), f.deps, job.endsAtMs + 1);
  await f.pulse(job.endsAtMs + 600000);
  assert.equal(f.jobs().length, 1, "an unused qualifying source copy at either base stops another copy");
  assert.equal(adapter.industry.pickSourceCopy(f.state.industryBlueprints, owner.corporationID,
    advanced[0].blueprint).runsRemaining, 10);
  assert.equal(f.account.cashISK, 9900);
  assert.ok(cores.every(typeID => f.bases.every(base =>
    f.balances.get(`${base.stationID}:${typeID}`) === 0)));
});

test("a waiting source copy does not permit invention without local datacores", async t => {
  const f = fixture(t, { datacores: 0 });
  f.want(advanced[0].good);
  const copy = f.sourceCopy(advanced[0]);
  assert.equal((await f.pulse()).installed, 0);
  assert.deepEqual(f.jobs(), []);
  assert.equal(copy.runsRemaining, 10);
  assert.equal(copy.inUseByJobID, null);
  assert.equal(f.account.cashISK, 10000);
});

test("fresh faction states prioritize production and prepare source copies without datacores", async t => {
  const factionEmployers = [...new Map(employers.EMPLOYERS.map(row => [row.factionID, row])).values()];
  assert.equal(factionEmployers.length, 9);
  for (const employer of factionEmployers) await t.test(employer.factionName, async t => {
    const f = fixture(t, { employer, budget: 2, datacores: 0 });
    f.want(production);
    f.want(advanced[0].good, f.bases[0], 10);
    assert.equal((await f.pulse()).installed, 2);
    assert.deepEqual(f.jobs().map(job => [job.activity, job.status]),
      [["manufacturing", "running"], ["copying", "running"]]);
    assert.ok(f.jobs().every(job => job.corporationID === employer.corporationID));
    assert.equal(f.account.cashISK, 9900);
    assert.ok(cores.every(typeID => f.balances.get(`${f.bases[0].stationID}:${typeID}`) === 0));
  });
});

test("an unpaid copying hold does not spend the start budget of a later affordable copy", async t => {
  const f = fixture(t, { budget: 1, datacores: 10 });
  f.want(advanced[0].good, f.bases[0], 1000);
  f.want(advanced[2].good);
  f.deps.quoteCopyInstallationCost = request => ({ totalCost:
    request.blueprintTypeID === advanced[0].blueprint ? 20000 : 100 });
  assert.equal((await f.pulse()).installed, 1);
  assert.deepEqual(f.jobs().map(job => [job.activity, job.status]),
    [["copying", "reserving"], ["copying", "running"]]);
  assert.match(f.jobs()[0].lastError, /waiting-for-copy-installation-ISK/);
  assert.equal(f.jobs()[0].endsAtMs, 0);
  assert.equal(f.account.cashISK, 9900);
});

// A source copy that starts later (its installation fee was unpaid on the first pulse) must announce
// industry_job_started like every other job: once, when it goes running, and never while it only waits for the fee.
test("a source copy announces industry_job_started once, also when it starts on a later pulse after an unpaid hold", async t => {
  const f = fixture(t, { budget: 1, datacores: 10 });
  const started = [];
  f.deps.addEvent = (kind, _jobID, payload) => { if (kind === "industry_job_started") started.push(payload); };
  f.want(advanced[0].good, f.bases[0], 1000);
  f.deps.quoteCopyInstallationCost = () => ({ totalCost: 20000 });
  await f.pulse();
  assert.deepEqual(f.jobs().map(job => [job.activity, job.status]), [["copying", "reserving"]]);
  assert.equal(started.length, 0, "a copy waiting for its fee has not started");
  f.account.cashISK = 100000; // the quote is frozen on the job; the wallet is what the copy waited for
  await f.pulse();
  assert.deepEqual(f.jobs().map(job => [job.activity, job.status]), [["copying", "running"]]);
  assert.equal(started.length, 1, "announced when it goes running");
  assert.equal(started[0].activity, "copying");
  assert.equal(started[0].industryJobID, f.jobs()[0].jobID);
  assert.equal(started[0].endsAtMs, f.jobs()[0].endsAtMs);
  await f.pulse();
  assert.equal(started.length, 1, "later pulses do not announce it again");
});

test("a source copy that is paid at once is announced exactly once", async t => {
  const f = fixture(t, { budget: 1, datacores: 10 });
  const started = [];
  f.deps.addEvent = (kind, _jobID, payload) => { if (kind === "industry_job_started") started.push(payload); };
  f.want(advanced[0].good, f.bases[0], 1000);
  await f.pulse();
  assert.deepEqual(f.jobs().map(job => [job.activity, job.status]), [["copying", "running"]]);
  assert.equal(started.length, 1);
  assert.equal(started[0].activity, "copying");
});

test("a missing original leaves the start budget for a later source copy", async t => {
  const f = fixture(t, { budget: 1 });
  f.want(advanced[0].good, f.bases[0], 1000);
  f.want(advanced[2].good);
  const sourceCandidate = adapter.industry.sourceCopyCandidate;
  t.mock.method(adapter.industry, "sourceCopyCandidate", (candidate, ...args) =>
    candidate.good.typeID === advanced[0].good.typeID ? null : sourceCandidate(candidate, ...args));
  assert.equal((await f.pulse()).installed, 1);
  assert.equal(f.jobs().length, 1);
  assert.equal(f.jobs()[0].activity, "copying");
  assert.equal(f.jobs()[0].inventionFor, advanced[2].good.typeID);
  assert.ok(f.state.metrics.industryInventionWaitingForT1Original > 0);
});

test("a refused input reservation leaves the start budget for another ready line", async t => {
  const f = fixture(t, { budget: 1 });
  f.want(production, f.bases[0], 1000);
  f.want(advanced[1].good);
  industry._testing.createBlueprintAsset(f.state, { corporationID: owner.corporationID,
    stationID: f.bases[0].stationID, blueprintTypeID: advanced[1].blueprint + 1,
    productTypeID: advanced[1].good.typeID, original: false, runsRemaining: 10 }, 1);
  const adjust = f.deps.adjustStock;
  f.deps.adjustStock = row => row.sourceRecords[0].id === "LEI-00000001"
    ? { success: false, error: Error("reservation refused") } : adjust(row);
  assert.equal((await f.pulse(now, ["industry: reservation refused", "industry: reservation refused",
    "industry: reservation refused"])).installed, 1);
  assert.deepEqual(f.jobs().map(job => job.status), ["reserving", "running"]);
  assert.equal(f.jobs()[1].productTypeID, advanced[1].good.typeID);
});

// Issue #273, owner decisions of 6 Oct 2026: build slots by tier in a pool of
// their own, and copying capped at a quarter of the faction's build slots.
const copyCapHeld = f => f.state.metrics.industryCopyStartsHeldByFactionCap || 0;

test("one Manufacturer builds and researches at once: the two pools are separate", async t => {
  const f = mixed(t, 8, { pilotsPerStation: 1 });
  assert.equal((await f.pulse()).installed, 2);
  assert.deepEqual(f.jobs().map(job => [job.activity, job.activityGroup, job.pilotID]),
    [["manufacturing", "manufacturing", 1], ["invention", "science", 1]]);
  const index = workforce.createWorkerIndex(f.state);
  assert.equal(index.freeSlots(f.bases[0].stationID, "manufacturing"), 0);
  assert.equal(index.freeSlots(f.bases[0].stationID, "science"), 0);
});

test("a full research pool does not stop building, and a full build pool does not stop research", async t => {
  await t.test("research full", async t => {
    const f = mixed(t, 8, { pilotsPerStation: 1 });
    f.state.industryJobs.busy = { jobID: "busy", status: "running", activity: "copying", activityGroup: "science",
      pilotID: 1, stationID: f.bases[0].stationID, productTypeID: 1, endsAtMs: now + 10000000 };
    assert.equal((await f.pulse()).installed, 1);
    assert.deepEqual(f.jobs().map(job => job.activity), ["copying", "manufacturing"]);
  });
  await t.test("build full", async t => {
    const f = mixed(t, 8, { pilotsPerStation: 1 });
    f.state.industryJobs.busy = { jobID: "busy", status: "running", activity: "manufacturing",
      activityGroup: "manufacturing", pilotID: 1, stationID: f.bases[0].stationID, productTypeID: 1,
      endsAtMs: now + 10000000 };
    assert.equal((await f.pulse()).installed, 1);
    assert.deepEqual(f.jobs().map(job => job.activity), ["manufacturing", "invention"]);
  });
});

test("a faction's running copy jobs stop at a quarter of its build slots", async t => {
  // Eight Manufacturers with one build slot each: 8 build slots, so 2 copies.
  const f = fixture(t, { budget: 8, datacores: 0 });
  assert.equal(workforce.createWorkerIndex(f.state).factionBuildSlots(owner.factionID), 8);
  assert.equal(workforce.createWorkerIndex(f.state).factionCopySlotCap(owner.factionID), 2);
  for (const row of advanced) f.want(row.good);
  assert.equal((await f.pulse()).installed, 2);
  assert.deepEqual(f.jobs().map(job => job.activity), ["copying", "copying"]);
  assert.equal(copyCapHeld(f), 1, "the third copy was held by the cap, not by a missing slot");
  assert.equal(workforce.createWorkerIndex(f.state).freeSlots(f.bases[0].stationID, "science"), 6);
  // The cap is a ceiling on what runs: when one copy completes, the next starts.
  const [first] = f.jobs();
  await industry._testing.completeJob(f.state, first, new Map(), f.deps, first.endsAtMs + 1);
  assert.equal((await f.pulse(first.endsAtMs + 600000)).installed, 1);
  assert.equal(f.jobs().filter(job => job.activity === "copying").length, 3);
  assert.deepEqual(new Set(f.jobs().map(job => job.inventionFor)),
    new Set(advanced.map(row => row.good.typeID)), "each wanted product got its one source copy");
});

test("the copy cap follows the tier slots: ten specialists may run 25 copies", async t => {
  const f = fixture(t, { budget: 8, pilotsPerStation: 10, pilotSkills: SPECIALIST_SKILLS });
  const index = workforce.createWorkerIndex(f.state);
  assert.equal(index.factionBuildSlots(owner.factionID), 100);
  assert.equal(index.factionCopySlotCap(owner.factionID), 25);
  assert.equal(index.freeSlots(f.bases[0].stationID, "manufacturing"), 100);
  assert.equal(index.freeSlots(f.bases[0].stationID, "science"), 100);
  for (const row of advanced) f.want(row.good);
  assert.equal((await f.pulse()).installed, 3);
  assert.equal(copyCapHeld(f), 0);
});

test("copy jobs already running above the cap are never cancelled; no new one starts", async t => {
  const f = fixture(t, { budget: 8, datacores: 0 });
  for (let i = 0; i < 5; i++) f.state.industryJobs[`old-copy-${i}`] = { jobID: `old-copy-${i}`,
    status: "running", activity: "copying", activityGroup: "science", pilotID: i + 1,
    corporationID: owner.corporationID, stationID: f.bases[0].stationID, productTypeID: 70000 + i,
    endsAtMs: now + 10000000 };
  for (const row of advanced) f.want(row.good);
  assert.equal((await f.pulse()).installed, 0);
  assert.equal(f.jobs().length, 5);
  assert.ok(f.jobs().every(job => job.status === "running" && job.activity === "copying"));
  assert.equal(copyCapHeld(f), 3);
});

test("the copy share is a ceiling, not a reservation: invention may fill every research slot", async t => {
  // Two Manufacturers: 2 build slots (so 1 copy at most) and 2 research slots.
  const f = fixture(t, { budget: 8, datacores: 10, pilotsPerStation: 2 });
  assert.equal(workforce.createWorkerIndex(f.state).factionCopySlotCap(owner.factionID), 1);
  for (const row of advanced.slice(0, 2)) { f.want(row.good); f.sourceCopy(row); }
  assert.equal((await f.pulse()).installed, 2);
  assert.deepEqual(f.jobs().map(job => job.activity), ["invention", "invention"]);
  assert.equal(workforce.createWorkerIndex(f.state).freeSlots(f.bases[0].stationID, "science"), 0);
  assert.equal(copyCapHeld(f), 0);
});

test("copying another faction's work does not count against this faction's cap", async t => {
  const other = employers.EMPLOYERS.find(row => row.factionID === 500011);
  const f = fixture(t, { budget: 8, datacores: 0 });
  for (let i = 0; i < 9; i++) f.state.industryJobs[`foreign-${i}`] = { jobID: `foreign-${i}`,
    status: "running", activity: "copying", activityGroup: "science", pilotID: 90000 + i,
    corporationID: other.corporationID, stationID: 70000000, productTypeID: 70000 + i, endsAtMs: now + 10000000 };
  for (const row of advanced) f.want(row.good);
  assert.equal((await f.pulse()).installed, 2);
});

test("production still goes first when every Manufacturer has ten slots of each kind", async t => {
  for (const budget of [1, 2, 3, 4]) await t.test(`budget ${budget}`, async t => {
    const f = mixed(t, budget, { pilotSkills: SPECIALIST_SKILLS });
    assert.equal((await f.pulse()).installed, budget);
    assert.deepEqual(f.jobs().map(job => job.activity),
      ["manufacturing", "manufacturing", "invention", "copying"].slice(0, budget));
  });
});

test("the 320 running-job ceiling still holds with free slots of both kinds", async t => {
  const f = mixed(t, 8, { pilotSkills: SPECIALIST_SKILLS });
  for (let i = 0; i < 318; i++) f.state.industryJobs[`busy-${i}`] = {
    jobID: `busy-${i}`, status: "running", activity: "manufacturing", activityGroup: "manufacturing",
    pilotID: 50000 + i, stationID: 70000000, productTypeID: 60000 + i, endsAtMs: now + 10000000,
  };
  const result = await f.pulse();
  assert.equal(result.activeJobs, 320);
  assert.equal(result.installed, 2);
  assert.deepEqual(f.jobs().slice(318).map(job => job.activity), ["manufacturing", "manufacturing"]);
  assert.equal(f.jobs().length, 320, "four lines were ready and eight starts allowed; two places were left");
  assert.equal(workforce.createWorkerIndex(f.state).freeSlots(f.bases[0].stationID, "science"), 80);
  assert.equal(workforce.createWorkerIndex(f.state).freeSlots(f.bases[0].stationID, "manufacturing"), 78);
});

const idleState = require("../src/_secondary/manufacturerIdleState");
const idleRows = f => Object.values(f.state.industryPilots);

test("#276 records NOTHING_TO_BUILD with unknown age for an old world, without changing eligibility", async t => {
  const f = fixture(t);
  assert.equal((await f.pulse()).installed, 0);
  for (const row of idleRows(f)) {
    assert.equal(row.idleReason, "NOTHING_TO_BUILD");
    assert.equal(row.idleSinceMs, 0);
    assert.equal(row.workAvailabilityBlocker, "NOTHING_TO_BUILD");
    assert.equal(row.industryWorkAvailability.blocker, "NOTHING_TO_BUILD");
    assert.equal(row.industryWorkAvailability.schedulerEligible, true);
    assert.equal(row.industryWorkAvailability.operational, false);
  }
  await f.pulse(now + 1000);
  assert.ok(idleRows(f).every(row => row.idleSinceMs === 0), "observing the same state does not invent its start");
});

test("#276 local input shortages become WORKING only for the worker who gets the actual job", async t => {
  const f = fixture(t, { materials: false });
  f.want(production);
  assert.equal((await f.pulse()).installed, 0);
  assert.ok(idleRows(f).every(row => row.idleReason === "NO_INPUTS_AT_WORKPLACE"));
  for (const key of f.balances.keys()) f.balances.set(key, 100000000);
  assert.equal((await f.pulse(now + 600000)).installed, 1);
  const job = f.jobs()[0], row = f.state.industryPilots[job.pilotID];
  assert.equal(row.idleReason, "WORKING");
  assert.equal(row.idleSinceMs, now + 600000);
  assert.equal(row.workAvailabilityBlocker, null);
  assert.equal(row.industryWorkAvailability.blocker, null);
  assert.ok(idleRows(f).filter(other => other !== row).every(other => other.idleReason !== "WORKING"));
  await f.pulse(now + 600001);
  assert.equal(row.idleReason, "WORKING");
  assert.equal(row.idleSinceMs, now + 600000, "a continuing job retains its state entry time");
});

test("#276 completed work changes state once and its idle age survives save normalization", async t => {
  const f = fixture(t);
  f.want(production);
  await f.pulse();
  const job = f.jobs()[0], row = f.state.industryPilots[job.pilotID];
  assert.equal(row.idleReason, "WORKING");
  assert.equal(row.idleSinceMs, job.startedAtMs);
  f.want(production); // Supply the completed shelf so no replacement job is needed.
  f.balances.set(`${job.stationID}:${production.typeID}`, 100000000);
  const ended = Math.max(job.endsAtMs + 1, now + 600000);
  await f.pulse(ended);
  assert.equal(job.status, "completed");
  assert.equal(row.idleReason, "NOTHING_TO_BUILD");
  assert.equal(row.idleSinceMs, ended);
  const restored = stateStore._testing.normalizeState(JSON.parse(JSON.stringify(f.state)));
  assert.equal(restored.industryPilots[row.pilotID].idleReason, row.idleReason);
  assert.equal(restored.industryPilots[row.pilotID].idleSinceMs, ended);
  await f.pulse(ended + 1);
  assert.equal(row.idleSinceMs, ended);
});

test("#276 an unfunded attempt records AWAITING_DATACORES, then its inventing worker records WORKING", async t => {
  const f = fixture(t, { datacores: 0 });
  f.want(advanced[0].good);
  f.sourceCopy(advanced[0]);
  assert.equal((await f.pulse()).installed, 0);
  assert.ok(idleRows(f).every(row => row.idleReason === "AWAITING_DATACORES"));
  for (const typeID of cores) f.balances.set(`${f.bases[0].stationID}:${typeID}`, 10);
  assert.equal((await f.pulse(now + 600000)).installed, 1);
  assert.equal(f.jobs()[0].activity, "invention");
  assert.equal(f.state.industryPilots[f.jobs()[0].pilotID].idleReason, "WORKING");
});

test("#276 preparing a missing source copy is WORKING; other workers await its blueprint", async t => {
  const f = fixture(t, { datacores: 0 });
  f.want(advanced[0].good);
  assert.equal((await f.pulse()).installed, 1);
  const job = f.jobs()[0];
  assert.equal(job.activity, "copying");
  assert.equal(f.state.industryPilots[job.pilotID].idleReason, "WORKING");
  await f.pulse(now + 600000); // Beyond the production cooldown, while the source copy is still running.
  assert.ok(idleRows(f).filter(row => row.pilotID !== job.pilotID)
    .every(row => row.idleReason === "AWAITING_BLUEPRINT"));
});

test("#276 the global active-job ceiling records NO_FREE_SLOT without starting work", async t => {
  const f = fixture(t);
  f.want(production);
  for (let i = 0; i < 320; i++) f.state.industryJobs[`foreign-${i}`] = {
    jobID: `foreign-${i}`, status: "running", activity: "manufacturing", activityGroup: "manufacturing",
    pilotID: 50000 + i, stationID: 70000000, productTypeID: 60000 + i, endsAtMs: now + 10000000,
  };
  assert.equal((await f.pulse()).installed, 0);
  assert.equal(f.jobs().length, 320);
  assert.ok(idleRows(f).every(row => row.idleReason === "NO_FREE_SLOT"));
});

test("#276 a faction copy-slot ceiling records NO_FREE_SLOT while research slots remain free", async t => {
  const f = fixture(t, { pilotsPerStation: 8 });
  f.want(advanced[0].good);
  for (let i = 0; i < 2; i++) f.state.industryJobs[`capped-copy-${i}`] = {
    jobID: `capped-copy-${i}`, status: "running", activity: "copying", activityGroup: "science",
    pilotID: 50000 + i, corporationID: owner.corporationID, stationID: 70000000,
    productTypeID: 60000 + i, endsAtMs: now + 10000000,
  };
  assert.equal((await f.pulse()).installed, 0);
  assert.equal(workforce.createWorkerIndex(f.state).freeSlots(f.bases[0].stationID, "science"), 8);
  assert.ok(idleRows(f).every(row => row.idleReason === "NO_FREE_SLOT"));
});

test("#276 work beyond the pulse start budget records AWAITING_SCHEDULER", async t => {
  const f = fixture(t, { budget: 1, stations: 2 });
  for (const base of f.bases) f.want(production, base);
  assert.equal((await f.pulse()).installed, 1);
  const waiting = idleRows(f).filter(row => row.stationID !== f.jobs()[0].stationID);
  assert.ok(waiting.length > 0);
  assert.ok(waiting.every(row => row.idleReason === "AWAITING_SCHEDULER"));
  assert.equal(f.jobs().length, 1, "display evidence never spends another start");
});

test("#276 a reservation failure records JOB_PENDING, then the scheduler's actual input shortage", async t => {
  const f = fixture(t);
  f.want(production);
  const adjust = f.deps.adjustStock;
  f.deps.adjustStock = async () => ({ success: false, error: new Error("injected input refusal") });
  const failures = industry.getRecipe(production).materials.map(() => "industry: injected input refusal");
  assert.equal((await f.pulse(now, failures)).installed, 0);
  const job = f.jobs()[0], row = f.state.industryPilots[job.pilotID];
  assert.equal(job.status, "reserving");
  assert.equal(row.idleReason, "JOB_PENDING");
  f.deps.adjustStock = adjust;
  for (const key of f.balances.keys()) f.balances.set(key, 0);
  await f.pulse(now + 1, failures);
  assert.equal(row.idleReason, "NO_INPUTS_AT_WORKPLACE");
  assert.equal(row.idleSinceMs, now + 1);
  for (const key of f.balances.keys()) f.balances.set(key, 100000000);
  await f.pulse(now + 2, failures);
  assert.equal(job.status, "running");
  assert.equal(row.idleReason, "WORKING");
  assert.equal(row.idleSinceMs, now + 2);
});

test("#276 an existing worker restriction records NOT_SCHEDULABLE without clearing its reservation", async t => {
  const f = fixture(t, { pilotsPerStation: 1 });
  f.want(production);
  const [row] = idleRows(f);
  row.researchReservation = { id: "owned-project" };
  assert.equal((await f.pulse()).installed, 0);
  assert.equal(row.idleReason, "NOT_SCHEDULABLE");
  assert.deepEqual(row.researchReservation, { id: "owned-project" });
});

test("#276 the recorder shares workforce/job walks and never reads unrelated world actors", () => {
  const fstate = stateStore.buildDefaultState();
  const pilot = fstate.industryPilots[1] = { pilotID: 1, career: "manufacturer", stationID: 6001,
    employerPolicyGrandfathered: true, industryWorkAvailability: { schedulerEligible: true } };
  Object.defineProperty(fstate, "actors", { get() { assert.fail("no world actor scan is permitted"); } });
  let workerWalks = 0, jobWalks = 0;
  fstate.industryPilots = new Proxy(fstate.industryPilots, {
    ownKeys(target) { workerWalks++; return Reflect.ownKeys(target); },
  });
  for (let i = 0; i < 4000; i++) fstate.industryJobs[`old-${i}`] = { jobID: `old-${i}`, status: "completed" };
  fstate.industryJobs = new Proxy(fstate.industryJobs, {
    ownKeys(target) { jobWalks++; return Reflect.ownKeys(target); },
  });
  workforce.createWorkerIndex(fstate);
  const expected = { workerWalks, jobWalks };
  workerWalks = 0; jobWalks = 0;
  const recorder = idleState.createRecorder(now);
  workforce.createWorkerIndex(fstate, recorder);
  recorder.evaluated(6001); recorder.finish();
  assert.deepEqual({ workerWalks, jobWalks }, expected, "recording adds no workforce or job-table walks");
  assert.equal(pilot.idleReason, "NOTHING_TO_BUILD");
});

test("#276 yielded planning writes idle evidence to the current synchronized worker row", async t => {
  const f = fixture(t);
  f.want(production);
  const detached = f.state.industryPilots[1];
  let replaced = false;
  f.deps.workBudget = { checkpoint: async () => {
    if (replaced) return;
    replaced = true;
    f.state.industryPilots = structuredClone(f.state.industryPilots);
  } };
  assert.equal((await f.pulse()).installed, 1);
  assert.equal(replaced, true);
  assert.notEqual(f.state.industryPilots[1], detached);
  const job = f.jobs()[0], current = f.state.industryPilots[job.pilotID];
  assert.equal(current.idleReason, "WORKING");
  assert.equal(current.idleSinceMs, now);
});
