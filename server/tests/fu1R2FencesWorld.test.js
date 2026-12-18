"use strict";

// Followup1 r2 (F3; R39 1 Dec 18:18): the boot+29 s industryJobs fence (1,299 ms)
// and the job output grant (items, 1,270 ms) both came from the corp industry
// worker. Telemetry named the sites: industryRuntimeState.js:2712
// (reserveIndustryJobID, via industryWorker install) and :5620 (output grant,
// via industryWorker deliver). Both steps are resumable -- a refused
// reservation creates no job; a pending output grant is re-fenced by its
// idempotent receipt on the next attempt -- so they now wait from the shared
// #430 budget. Under a held worker the caller answers pending inside one
// budget, nothing is installed or delivered early, and the retry settles
// exactly once.
// Followup1 r2 (RV12 nit 2): a PENDING output-receipt fence must count as the
// receipt being found -- the outputs are already granted in the cache -- or the
// capacity preflight runs against them and a constrained (POS/array) output
// answers "not enough space" for goods the job already has. F3-6 pins that.
// RED on c75d75a37: both fences are issued with no syncWaitMs (the 5 s fence),
// and a pending receipt is treated as no receipt.

require("./helpers/testEnv")({ durableFenceQueue: true });
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const store = require("../src/gameStore");
const { getSyncWaitMs } = require("../src/_secondary/persistenceSyncBudget");

const HQ = 60003760, TYPE = 587, FUNDS = 100000000;

// A held persistence worker: the next `hold(n)` fences that carry a bounded
// wait answer pending, every other fence is real.
function heldFenceMock() {
  const seen = [];
  const realFlush = store.flushTableSync;
  let held = 0;
  store.flushTableSync = (table, options) => {
    if (held > 0 && options && Number.isFinite(options.syncWaitMs)) {
      held -= 1;
      seen.push({ table, options });
      return { success: false, errorMsg: "FLUSH_PENDING", flushed: false,
        pending: true, busy: true, timedOut: true };
    }
    return realFlush.call(store, table, options);
  };
  return {
    seen,
    hold: count => { held = count; },
    remaining: () => held,
    restore: () => { store.flushTableSync = realFlush; },
  };
}

// One member/corp at the test station with a blueprint and two runs' materials
// in the input hangar (the playerCorpProjectNativeWorld fixture, trimmed).
async function buildCorpFixture({ member, name, operationKey }) {
  for (const table of ["characters", "walletAuthorityState", "corporationRuntime", "factions", "dungeonRuntimeState"]) {
    store.ensureTable(table);
  }
  assert.equal(store.write("characters", `/${member}`, { characterID: member,
    characterName: name, stationID: HQ, homeStationID: HQ, corporationID: 1000169,
    raceID: 2, bloodlineID: 4 }).success, true);
  const corps = require("../src/services/corporation/corporationState");
  const created = corps.createCustomCorporation(member, name, {
    stationID: HQ, foundingOperationID: operationKey,
  });
  assert.equal(created.success, true);
  const corpID = created.data.corporationID;
  require("../src/services/skills/skillState").ensureCharacterPublishedSkills(member);
  const wallet = require("../src/services/corporation/corpWalletState");
  assert.equal((await wallet.setCorporationWalletDivisionBalanceAsync(corpID, 1000, FUNDS,
    { reason: `Isolated ${name} funds` }, { actionKey: `${operationKey}-funds` })).success, true);
  const industry = require("../src/services/industry/industryRuntimeState");
  const items = require("../src/services/inventory/itemStore");
  const { INDUSTRY_STATUS } = require("../src/services/industry/industryConstants");
  const definition = require("../src/services/industry/industryStaticData")
    .getBlueprintDefinitionByProductTypeID(TYPE);
  assert.ok(definition, "the Rifter blueprint definition is available");
  const roles = (1n << 63n) - 1n;
  const session = { characterID: member, charid: member, characterName: name,
    corporationID: corpID, corpid: corpID, stationID: HQ, stationid: HQ,
    solarsystemid2: 30000142, roles, corprole: roles, rolesAtHQ: roles,
    rolesAtAll: roles, sendNotification() {} };
  const locations = industry.resolveFacilityLocations(HQ, corpID, null, session);
  const input = locations.find(row => row.flagID === 115);
  const output = locations.find(row => row.flagID === 117);
  assert.ok(input && output, "the facility has input and output locations");
  const blueprint = items.grantItemsToOwnerLocation(corpID, input.itemID, input.flagID,
    [{ itemType: definition.blueprintTypeID, quantity: 1, options: { singleton: 1 } }]);
  assert.equal(blueprint.success, true);
  assert.equal(items.grantItemsToOwnerLocation(corpID, input.itemID, input.flagID,
    definition.activities.manufacturing.materials.map(row => ({ itemType: row.typeID, quantity: row.quantity * 2 + 10 }))).success, true);
  return { member, corpID, wallet, industry, items, INDUSTRY_STATUS, definition,
    session, input, output, blueprintID: blueprint.data.items[0].itemID };
}

test("F3-5 a corp industry job reservation and output grant wait a bounded budget under a held worker and settle once",
  { skip: !reference.available && reference.reason }, async () => {
    const f = await buildCorpFixture({ member: 140000222,
      name: "Bounded industry test corporation", operationKey: "fu1-r2-bounded-industry" });
    const { industry, items, corpID, session, wallet, input, output } = f;
    const request = { activityID: 1, blueprintID: f.blueprintID, facilityID: HQ, runs: 2,
      inputLocation: { itemID: input.itemID, flagID: input.flagID, ownerID: corpID },
      outputLocation: { itemID: output.itemID, flagID: output.flagID, ownerID: corpID },
      account: [corpID, 1000] };

    const budget = getSyncWaitMs();
    const held = heldFenceMock();
    try {
      // 1. Held: the job ID reservation answers pending and installs nothing.
      held.hold(1);
      await assert.rejects(() => industry.installIndustryJob(session, request));
      assert.ok(held.seen.length >= 1, "the reservation fence ran");
      const reserve = held.seen[0];
      assert.equal(reserve.table, "industryJobs");
      assert.equal(reserve.options.caller, "industry.reserve");
      assert.ok(Number.isFinite(reserve.options.syncWaitMs) && reserve.options.syncWaitMs <= budget,
        `the reservation wait comes from the shared budget: ${JSON.stringify(reserve.options)}`);
      assert.equal(industry.listJobsByOwner(corpID, true).length, 0,
        "a pending reservation installs no job");
      assert.equal(wallet.getCorporationWalletBalance(corpID, 1000), FUNDS,
        "and charges nothing");

      // 2. Healthy: the same request installs the job once.
      held.hold(0);
      const installed = await industry.installIndustryJob(session, request);
      assert.equal(installed.success, true, JSON.stringify(installed).slice(0, 300));
      const jobID = installed.data.jobID;
      const balance = wallet.getCorporationWalletBalance(corpID, 1000);
      assert.equal(balance, FUNDS - installed.data.quote.totalCost,
        "the install cost is charged once");
      assert.equal(industry.markIndustryJobReady(jobID).success, true);

      // 3. Held at delivery: the output grant answers pending; the job is not
      //    delivered. The retry's receipt fence is held too (one bounded wait)
      //    and then settles from the cached, once-only grant.
      held.seen.length = 0;
      held.hold(1);
      assert.throws(() => industry.deliverIndustryJob(session, jobID), "the held grant refuses the delivery");
      assert.ok(held.seen.length >= 1, "the output grant fence ran");
      assert.equal(industry.getJobByID(jobID).status, f.INDUSTRY_STATUS.READY,
        "a pending grant does not deliver the job");
      assert.equal(wallet.getCorporationWalletBalance(corpID, 1000), balance,
        "and moves no money");
      held.hold(1);
      const delivered = industry.deliverIndustryJob(session, jobID);
      assert.equal(delivered.success, true, JSON.stringify(delivered).slice(0, 300));
      assert.ok(held.seen.length >= 2, `the retry receipt fence is bounded too: ${JSON.stringify(held.seen)}`);
      assert.ok(held.seen.every(row => row.table === "items" &&
        row.options.caller === "industry.deliver.output" &&
        Number.isFinite(row.options.syncWaitMs) && row.options.syncWaitMs <= budget),
      `every delivery fence is bounded and named: ${JSON.stringify(held.seen)}`);
      const hulls = () => items.listContainerItems(corpID, output.itemID)
        .filter(row => row.typeID === TYPE && row.flagID === output.flagID)
        .reduce((sum, row) => sum + Number(row.stacksize ?? row.quantity), 0);
      assert.equal(hulls(), 2, "exactly the job's runs, granted once");
      assert.equal(wallet.getCorporationWalletBalance(corpID, 1000), balance,
        "delivery moves no money");
      assert.throws(() => industry.deliverIndustryJob(session, jobID),
        "a delivered job refuses a second delivery");
      assert.equal(hulls(), 2, "and a second delivery grants nothing");
    } finally {
      held.restore();
    }
  });

test("F3-6 a pending output-receipt fence skips the capacity preflight (no 'not enough space' for granted outputs)",
  { skip: !reference.available && reference.reason }, async () => {
    const f = await buildCorpFixture({ member: 140000223,
      name: "Bounded industry container test corporation", operationKey: "fu1-r2-bounded-container" });
    const { industry, items, corpID, session, input, output } = f;
    // A 5,000 m3 Medium Freight Container as the output: two packaged Rifters
    // (2 x 2,500 m3) fit exactly at install, and once they are granted (in the
    // cache) the container holds no free space for a retry's preflight.
    assert.equal(items.grantItemsToOwnerLocation(corpID, output.itemID, output.flagID,
      [{ itemType: 33009, quantity: 1, options: { singleton: 1 } }]).success, true);
    const container = items.listContainerItems(corpID, output.itemID, null)
      .find(item => Number(item.typeID) === 33009);
    assert.ok(container, "the output container exists");
    assert.equal(Number(container.capacity), 5000, "a 5,000 m3 container");
    const request = { activityID: 1, blueprintID: f.blueprintID, facilityID: HQ, runs: 2,
      inputLocation: { itemID: input.itemID, flagID: input.flagID, ownerID: corpID },
      outputLocation: { itemID: container.itemID, flagID: output.flagID, ownerID: corpID },
      account: [corpID, 1000] };
    const installed = await industry.installIndustryJob(session, request);
    assert.equal(installed.success, true, JSON.stringify(installed).slice(0, 300));
    const jobID = installed.data.jobID;
    assert.equal(industry.markIndustryJobReady(jobID).success, true);
    const hulls = () => items.listContainerItems(corpID, container.itemID, null)
      .filter(row => Number(row.typeID) === TYPE)
      .reduce((sum, row) => sum + Number(row.stacksize ?? row.quantity), 0);

    const budget = getSyncWaitMs();
    const held = heldFenceMock();
    try {
      // Attempt 1: the fresh grant lands in the cache and its fence answers pending.
      held.hold(1);
      assert.throws(() => industry.deliverIndustryJob(session, jobID), "the held grant refuses the delivery");
      assert.equal(hulls(), 2, "the granted outputs are in the container once");
      assert.equal(industry.getJobByID(jobID).status, f.INDUSTRY_STATUS.READY);
      // Attempt 2: the receipt is in the cache but both fences of the retry
      // (the receipt lookup and the grant's own receipt fence) answer pending.
      // The old preflight saw the granted hulls fill the container and refused
      // with "There is not enough space in the industry job output location."
      held.hold(2);
      let retryError = null;
      try { industry.deliverIndustryJob(session, jobID); } catch (error) { retryError = error; }
      assert.ok(retryError, "the held receipt fence refuses the retry");
      const text = JSON.stringify(retryError.machoErrorResponse || retryError.message || retryError);
      assert.doesNotMatch(text, /not enough space/i,
        `a pending receipt is not an output overflow: ${text}`);
      assert.match(text, /Failed to deliver the industry job outputs/,
        `the retry answers the pending grant: ${text}`);
      assert.equal(held.remaining(), 0, "the retry spent its bounded receipt fences");
      assert.ok(held.seen.every(row => row.table === "items" &&
        row.options.caller === "industry.deliver.output" &&
        Number.isFinite(row.options.syncWaitMs) && row.options.syncWaitMs <= budget),
      `every fence here is bounded and named: ${JSON.stringify(held.seen)}`);
    } finally {
      held.restore();
    }
    const delivered = industry.deliverIndustryJob(session, jobID);
    assert.equal(delivered.success, true, JSON.stringify(delivered).slice(0, 300));
    assert.equal(hulls(), 2, "delivered once into the container");
  });

after(async () => { await store.shutdown(); require("../src/gameStore/sqliteStore").close(); });
