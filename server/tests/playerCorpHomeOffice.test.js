"use strict";

require("./helpers/testEnv")();

// Operation centers, step 2: goods go to the corp office closest to where they
// were found. officeFor picks the office; the deposit calls bank into it; the
// buyback pins its office in the offer so a retry goes to the same one.

const assert = require("node:assert/strict");
const test = require("node:test");

const { createCorpHome } = require("../src/_secondary/playerCorporations/playerCorpHome");
const { createOperationCenters } = require("../src/_secondary/playerCorporations/centers/operationCenters");
const { createPrograms } = require("../src/_secondary/playerCorporations/playerCorpPrograms");

const CORP = 98000001;
const HQ_STATION = 60000001;
const NEAR_STATION = 60000002;
const HQ_SYSTEM = 30000001;
const NEAR_SYSTEM = 30000002;
const FAR_SYSTEM = 30000009;
const HQ_OFFICE = 1001;
const NEAR_OFFICE = 1002;

const STATIONS = {
  [HQ_STATION]: { stationID: HQ_STATION, solarSystemID: HQ_SYSTEM, stationName: "HQ Station" },
  [NEAR_STATION]: { stationID: NEAR_STATION, solarSystemID: NEAR_SYSTEM, stationName: "Near Station" },
};
// Jumps in a line: system N is |N - M| jumps from system M.
const jumps = (from, to) => Math.abs(from - to);

function world({ offices = [{ officeID: HQ_OFFICE, stationID: HQ_STATION }], withCenters = true, syncWaitMs = null } = {}) {
  const state = { offices: offices.slice(), grants: [], banks: [], transfers: [], warnings: [], failGrants: 0, pendingGrants: 0, effects: new Set() };
  const getCorporationOffices = () => state.offices;
  const getStationByID = (id) => STATIONS[id] || null;
  const getCorporationRecord = (id) => (id === CORP ? { corporationID: CORP, stationID: HQ_STATION, ceoID: 7 } : null);
  const centers = withCenters
    ? createOperationCenters({ getCorporationRecord, getCorporationOffices, getStationByID, getSolarSystem: () => ({ security: 0.9 }), jumps })
    : null;
  const itemStore = {
    grantItemsToOwnerLocationIdempotent(corporationID, officeID, flagID, entries, options) {
      state.grants.push({ corporationID, officeID, flagID, entries, receiptKey: options.receiptKey, fence: { syncWaitMs: options.syncWaitMs, caller: options.caller } });
      state.effects.add(options.receiptKey);   // the real store dedupes on the receipt key: the effect of a key happens once
      if (state.pendingGrants > 0) {
        state.pendingGrants -= 1;
        return { success: false, ambiguous: true, pending: true, errorMsg: "FLUSH_PENDING" };   // applied in memory, bounded fence still pending
      }
      if (state.failGrants > 0) {
        state.failGrants -= 1;
        throw new Error("write outcome unknown");
      }
      return { success: true, data: { itemIDs: [1], changes: [] } };
    },
    transferItemToOwnerLocation(itemID, corporationID, officeID, flagID, quantity) {
      state.banks.push({ itemID, corporationID, officeID, flagID, quantity });
      return { success: true, data: { changes: [] } };
    },
    findItemById: () => null,
    listOwnedItems: () => [],
  };
  const itemCustody = {
    CUSTODY_REASON: { NATIVE_WRECK_LOOT: "loot" },
    custodyRef: { nativeWreck: (id) => ({ wreck: id }), ownerLocation: (owner, location, flag) => ({ owner, location, flag }) },
    transfer(request) {
      state.transfers.push(request);
      return { success: true, data: { destinationChanges: [] } };
    },
  };
  const home = createCorpHome({
    getCorporationRecord,
    getStationByID,
    getCorporationOffices,
    itemStore,
    itemCustody,
    centers,
    ...(syncWaitMs ? { syncWaitMs } : {}),
    log: { warn: (text) => state.warnings.push(text) },
  });
  return { home, state, centers, getCorporationRecord, getCorporationOffices, getStationByID };
}

const BOTH = [{ officeID: HQ_OFFICE, stationID: HQ_STATION }, { officeID: NEAR_OFFICE, stationID: NEAR_STATION }];

test("officeFor: an explicit office wins over the closest one", () => {
  const { home } = world({ offices: BOTH });
  const picked = home.officeFor(CORP, { officeID: HQ_OFFICE, nearSystemID: NEAR_SYSTEM });
  assert.deepEqual(picked, { officeID: HQ_OFFICE, stationID: HQ_STATION, stationName: "HQ Station" });
});

test("officeFor: a lost explicit office falls through to the closest, and is warned about once", () => {
  const { home, state } = world({ offices: BOTH });
  const first = home.officeFor(CORP, { officeID: 5555, nearSystemID: NEAR_SYSTEM });
  assert.equal(first.officeID, NEAR_OFFICE);
  assert.equal(home.officeFor(CORP, { officeID: 5555, nearSystemID: NEAR_SYSTEM }).officeID, NEAR_OFFICE);
  assert.equal(state.warnings.length, 1);
  // An impounded explicit office counts as lost.
  state.offices[1] = { ...state.offices[1], impounded: true };
  assert.equal(home.officeFor(CORP, { officeID: NEAR_OFFICE, nearSystemID: NEAR_SYSTEM }).officeID, HQ_OFFICE);
});

test("officeFor: the closest office to a system, and the HQ without a system", () => {
  const { home } = world({ offices: BOTH });
  assert.equal(home.officeFor(CORP, { nearSystemID: NEAR_SYSTEM }).officeID, NEAR_OFFICE);
  assert.equal(home.officeFor(CORP, { nearSystemID: HQ_SYSTEM }).officeID, HQ_OFFICE);
  assert.equal(home.officeFor(CORP, { nearSystemID: FAR_SYSTEM }).officeID, NEAR_OFFICE, "nearer to the far system than the HQ is");
  assert.equal(home.officeFor(CORP).officeID, HQ_OFFICE);
  assert.equal(home.officeFor(CORP, {}).stationName, "HQ Station");
});

test("officeFor: without centers every call answers the HQ office", () => {
  const { home } = world({ offices: BOTH, withCenters: false });
  assert.equal(home.officeFor(CORP, { nearSystemID: NEAR_SYSTEM }).officeID, HQ_OFFICE);
});

test("officeFor: null when there is no office to take it", () => {
  const { home, state } = world({ offices: [] });
  assert.equal(home.officeFor(CORP, { nearSystemID: NEAR_SYSTEM }), null);
  assert.equal(home.officeFor(CORP), null);
  state.offices = [{ officeID: NEAR_OFFICE, stationID: NEAR_STATION }];
  // No office at the HQ, one elsewhere: the closest office still takes it.
  assert.equal(home.officeFor(CORP, { nearSystemID: NEAR_SYSTEM }).officeID, NEAR_OFFICE);
  assert.equal(home.officeFor(CORP), null);
});

test("drops go into the closest office and answer its station", () => {
  const { home, state } = world({ offices: BOTH });
  const items = home.dropToHangar({ corporationID: CORP, items: [{ typeID: 34, quantity: 5 }], key: "k1", nearSystemID: NEAR_SYSTEM });
  assert.equal(items.success, true);
  assert.equal(state.grants[0].officeID, NEAR_OFFICE);
  assert.equal(items.data.stationID, NEAR_STATION);
  assert.equal(items.data.stationName, "Near Station");

  const wreck = home.dropToHangar({ corporationID: CORP, items: [{ wreckID: 7, wreckItemID: 8, idempotencyKey: "w1" }], key: "w1", nearSystemID: NEAR_SYSTEM });
  assert.equal(wreck.success, true);
  assert.equal(state.transfers[0].to.location, NEAR_OFFICE);
  assert.equal(wreck.data.stationName, "Near Station");

  const banked = home.dropToHangar({ corporationID: CORP, items: [{ itemID: 3, quantity: 2 }], nearSystemID: NEAR_SYSTEM });
  assert.equal(banked.success, true);
  assert.equal(state.banks[0].officeID, NEAR_OFFICE);
  assert.equal(banked.data.stationID, NEAR_STATION);

  // No system: the HQ office, as before.
  home.dropToHangar({ corporationID: CORP, items: [{ itemID: 4 }] });
  assert.equal(state.banks[1].officeID, HQ_OFFICE);
});

test("with only the HQ office the drops behave as before", () => {
  const { home, state } = world();
  home.dropToHangar({ corporationID: CORP, items: [{ typeID: 34, quantity: 5 }], key: "k1", nearSystemID: NEAR_SYSTEM });
  home.dropToHangar({ corporationID: CORP, items: [{ itemID: 3 }], nearSystemID: FAR_SYSTEM });
  assert.equal(state.grants[0].officeID, HQ_OFFICE);
  assert.equal(state.banks[0].officeID, HQ_OFFICE);
});

test("drop error codes are unchanged", () => {
  const none = world({ offices: [] });
  assert.equal(none.home.dropToHangar({ corporationID: CORP, items: [{ typeID: 34, quantity: 1 }] }).errorMsg, "PLAYER_CORP_OFFICE_REQUIRED");
  assert.equal(none.home.dropToHangar({ corporationID: CORP, items: [{ itemID: 1 }] }).errorMsg, "PLAYER_CORP_OFFICE_REQUIRED");
  assert.equal(none.home.dropToHangar({ corporationID: CORP, items: [{ wreckID: 1, wreckItemID: 1 }] }).errorMsg, "PLAYER_CORP_OFFICE_REQUIRED");
  assert.equal(none.home.dropToHangar({ corporationID: 424242, items: [{ typeID: 34, quantity: 1 }] }).errorMsg, "PLAYER_CORP_HOME_REQUIRED");
});

function programsFor(w) {
  let row = { corporationID: CORP, buyback: { enabled: true, mode: "required", percent: 50, division: 1, hangarDivision: 1 } };
  return createPrograms({
    store: { getPrograms: () => row, savePrograms: (next) => { row = next; return { success: true }; }, listPrograms: () => [] },
    corpWallet: {},
    getCorporationRecord: w.getCorporationRecord,
    home: w.home,
    wallets: {},
  });
}

test("the buyback offer names the office closest to the miner's base", () => {
  const w = world({ offices: BOTH });
  const programs = programsFor(w);
  assert.equal(programs.buybackOffer({ corporationID: CORP, value: 1000, taxRate: 0, always: true, baseSystemID: NEAR_SYSTEM }).officeID, NEAR_OFFICE);
  assert.equal(programs.buybackOffer({ corporationID: CORP, value: 1000, taxRate: 0, always: true }).officeID, HQ_OFFICE);
  const none = programsFor(world({ offices: [] }));
  assert.equal(none.buybackOffer({ corporationID: CORP, value: 1000, taxRate: 0, always: true, baseSystemID: NEAR_SYSTEM }).reason, "NO_OFFICE");
});

test("a buyback retried after an ambiguous write uses the pinned office even if a nearer one appears", () => {
  const w = world({ offices: [{ officeID: HQ_OFFICE, stationID: HQ_STATION }] });
  const programs = programsFor(w);
  const offer = programs.buybackOffer({ corporationID: CORP, value: 1000, taxRate: 0, always: true, baseSystemID: NEAR_SYSTEM });
  assert.equal(offer.officeID, HQ_OFFICE);
  const request = { corporationID: CORP, key: "win1", hangarDivision: 1, ore: [{ typeID: 34, quantity: 10 }], ...offer };

  w.state.failGrants = 1;
  const first = programs.stockBuyback(request);
  assert.equal(first.success, false);
  assert.equal(first.retry, true);

  // A nearer office opens before the retry.
  w.state.offices.push({ officeID: NEAR_OFFICE, stationID: NEAR_STATION });
  assert.equal(w.home.officeFor(CORP, { nearSystemID: NEAR_SYSTEM }).officeID, NEAR_OFFICE, "the nearer office is now the closest");
  const second = programs.stockBuyback(request);
  assert.equal(second.success, true);
  assert.deepEqual(w.state.grants.map((grant) => grant.officeID), [HQ_OFFICE, HQ_OFFICE]);
  assert.deepEqual(w.state.grants.map((grant) => grant.receiptKey), ["win1:buyback", "win1:buyback"]);
});

test("an old pending buyback with no office falls back to the HQ office", () => {
  const w = world({ offices: BOTH });
  const programs = programsFor(w);
  const stocked = programs.stockBuyback({ corporationID: CORP, key: "old", hangarDivision: 1, ore: [{ typeID: 34, quantity: 10 }] });
  assert.equal(stocked.success, true);
  assert.equal(w.state.grants[0].officeID, HQ_OFFICE);
});

// ---- X1-d (R33: scoped to the ore buyback; money-critical) -----------------------------------------------------------------------------------------------------------
test("X1-d: stockBuyback's grant takes the bounded fence; a pending answer is { retry: true }, never a refusal; the retry under the same receipt key lands once", () => {
  const w = world({ syncWaitMs: () => 250 });
  const programs = programsFor(w);
  const request = { corporationID: CORP, key: "win-x1d", hangarDivision: 1, ore: [{ typeID: 34, quantity: 10 }] };
  w.state.pendingGrants = 1;
  const first = programs.stockBuyback(request);
  assert.equal(first.success, false);
  assert.equal(first.retry, true, "pending is unknown (ambiguous) all the way to the buyback: retry, not a final refusal");
  assert.deepEqual(w.state.grants[0].fence, { syncWaitMs: 250, caller: "playerCorp.buyback" });
  const second = programs.stockBuyback(request);
  assert.equal(second.success, true);
  assert.equal(w.state.grants.length, 2, "the retry reached the grant again");
  assert.deepEqual([...w.state.effects], ["win-x1d:buyback"], "one receipt key = one grant effect");
});

test("X1-d: every other dropToHangar caller keeps the full fence (no options, even with the budget dependency); only stockBuyback asks for the bounded one", () => {
  const w = world({ syncWaitMs: () => 250 });
  assert.equal(w.home.dropToHangar({ corporationID: CORP, key: "k-plain", items: [{ typeID: 34, quantity: 5 }] }).success, true);
  assert.equal(w.state.grants[0].fence.syncWaitMs, undefined);
  assert.equal(w.state.grants[0].fence.caller, undefined);
  const fs = require("node:fs"), path = require("node:path");
  const dir = path.join(__dirname, "../src/_secondary/playerCorporations");
  const users = [];
  (function walk(folder) {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".js") && /boundedFence:\s*true/.test(fs.readFileSync(full, "utf8").split("\n").filter(line => !/^\s*\/\//.test(line)).join("\n"))) users.push(path.relative(dir, full));   // code lines only: comments name the option too
    }
  })(dir);
  assert.deepEqual(users, ["playerCorpPrograms.js"], "boundedFence: true is asked for by the ore buyback only");
});

test("X1-d: a mixed drop with a pending grant executes no move; the retry executes each move once", () => {
  const w = world({ syncWaitMs: () => 250 });
  const request = { corporationID: CORP, key: "x1d:mixed", boundedFence: true, items: [{ typeID: 34, quantity: 5 }, { itemID: 900, quantity: 3 }] };
  w.state.pendingGrants = 1;
  const first = w.home.dropToHangar(request);
  assert.equal(first.success, false);
  assert.equal(first.ambiguous, true);
  assert.deepEqual(w.state.banks, [], "a pending grant runs no move");
  const second = w.home.dropToHangar(request);
  assert.equal(second.success, true, JSON.stringify(second));
  assert.equal(w.state.banks.length, 1, "the move ran once, on the retry");
  assert.deepEqual([...w.state.effects], ["x1d:mixed"], "the grant took effect once");
});
