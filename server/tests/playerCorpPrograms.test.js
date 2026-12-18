"use strict";

// A player corporation's ore buyback and SRP: idle ore sold to a buyback lands
// in the corp hangar as real items and the member is paid untaxed from a corp
// division; a buyback that does not beat the market after tax gets no ore in
// optional mode; idle losses file SRP claims that pay at once under the
// auto-approve limit and wait for the CEO over it; SRP cover shrinks a
// member's cash buffer; and both records feed reputation.
//
// Ported from the LU Corp test of the same name that #485 (Dynamic Corp)
// deleted: #485 keeps the buyback and SRP code, so the old assertions are run
// against it. Changes for #485's design, nothing else:
// - the buyback is always on and required (no switch, no optional mode;
//   setBuyback ignores enabled and mode), and its office comes from
//   home.officeFor;
// - LU stock hulls (playerCorpHullSupply) are gone: a hull's SRP value is
//   injected (hullValue) and here reads the fake market's price, as before;
// - LU Corp's static ladders are gone: a fixed test ladder (Venture with two
//   Miner I, Retriever, Merlin; skills derived by item name) stands in.
// Not ported:
// - "with buyback at 85% and tax at 10%, optional buyback gets no ore":
//   removed by design (no optional mode);
// - the optional-mode half of "optional buyback buys only above the market
//   after tax" and of the /corpmember buyback message: removed by design;
// - "a corp that cannot pay sells to the market instead": #485 has no seed
//   pool to sell idle ore into (real market, phase A), so the ore is left
//   behind and the window earns nothing; the test checks that instead;
// - the cash-buffer half of "SRP cover shrinks a member's cash buffer":
//   removed by design (members no longer buy hulls; nextPurchase is gone);
//   its fixed-amount SRP half is ported.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const reference = require("./helpers/referenceData").linkReferenceData();
// Ladders, hull names and prices all need the item registry.
const skip = reference.available ? false : reference.reason;

const src = path.join(__dirname, "..", "src");
const { DeadlineQueue } = require(path.join(src, "space/liveEvents/deadlineQueue"));
const { createRandom } = require(path.join(src, "_secondary/playerCorporations/playerCorpRecruitment"));
const { hullClassForGroup } = require(path.join(src, "_secondary/playerCorporations/playerCorpFieldWork"));
const { createPrograms } = require(path.join(src, "_secondary/playerCorporations/playerCorpPrograms"));
const { createPlayerCorpMemberStore } = require(path.join(src, "_secondary/playerCorporations/playerCorpMemberStore"));
const { executeCorpMemberCommand } = require(path.join(src, "_secondary/playerCorporations/playerCorpMemberCommand"));

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const T0 = Date.UTC(2026, 9, 21, 12, 0, 0);
const HOME_STATION_ID = 60_003_760;
const HOME_SYSTEM_ID = 30_000_142;
const REGION_ID = 10_000_002;
const SOURCE_ID = require(path.join(src, "services/corporation/corpReadOnlyEmployeeProjection")).PLAYER_CORP_MEMBER_PILOT_SOURCE_ID;
const CORP_ID = 98_000_701;
const CEO_ID = 90_000_071;
const OFFICE_ID = 77_000_071;
const VELDSPAR = 1230;
const VELDSPAR_PRICE = 15;
const MERLIN = 603;

function memoryRepo() {
  const tables = {};
  function walk(table, pathArg, create) {
    const segments = String(pathArg).split("/").filter(Boolean);
    let node = tables[table] || (create ? (tables[table] = {}) : null);
    for (const segment of segments.slice(0, -1)) {
      if (!node) return { parent: null };
      if (!(segment in node)) {
        if (!create) return { parent: null };
        node[segment] = {};
      }
      node = node[segment];
    }
    return { parent: node, key: segments[segments.length - 1] };
  }
  return {
    read(table, pathArg) {
      const { parent, key } = walk(table, pathArg, false);
      return parent && key in parent ? { success: true, data: parent[key] } : { success: false, errorMsg: "ENTRY_NOT_FOUND", data: null };
    },
    write(table, pathArg, value) {
      const { parent, key } = walk(table, pathArg, true);
      parent[key] = JSON.parse(JSON.stringify(value));
      return { success: true };
    },
    remove(table, pathArg) {
      const { parent, key } = walk(table, pathArg, false);
      if (parent) delete parent[key];
      return { success: true };
    },
  };
}

// The market daemon's seed stock, with its adjustment ledger.
function fakeMarket(rows = {}) {
  const stock = new Map(Object.entries(rows).map(([key, row]) => [key, { ...row }]));
  const ledger = new Map();
  return {
    stock,
    ledger,
    async call(method, payload) {
      if (method === "GetSeedStocks") {
        return payload.keys
          .map((key) => {
            const row = stock.get(`${key.station_id}:${key.type_id}`);
            return row ? { station_id: key.station_id, type_id: key.type_id, quantity: row.quantity, price: row.price } : null;
          })
          .filter(Boolean);
      }
      if (method === "AdjustSeedStock") {
        const prior = ledger.get(payload.adjustment_id);
        if (prior) return { ...prior.response, applied: false };
        const key = `${payload.station_id}:${payload.type_id}`;
        const existing = stock.get(key);
        if (existing && payload.create_only) return { station_id: payload.station_id, type_id: payload.type_id, quantity: existing.quantity, applied: false };
        if (!existing && !payload.allow_create) throw new Error("seed stock not found");
        const row = existing || { quantity: 0, price: 999_999 };
        row.quantity += payload.delta_quantity;
        if (row.quantity < 0) throw new Error("seed stock quantity cannot become negative");
        stock.set(key, row);
        const response = { station_id: payload.station_id, type_id: payload.type_id, quantity: row.quantity, applied: true };
        ledger.set(payload.adjustment_id, { ...payload, response });
        return response;
      }
      throw new Error(`unexpected ${method}`);
    },
  };
}

// A corp wallet with division balances that refuses to go below zero, and
// dedupes on command ID like the wallet process.
function fakeCorpWallet(balances = {}) {
  const state = { balances: new Map(Object.entries(balances).map(([key, value]) => [Number(key), value])), journal: [] };
  return {
    state,
    journal: state.journal,
    getBalance: (corporationID, division) => state.balances.get(division) || 0,
    async adjust(corporationID, division, delta, entry, metadata) {
      if (state.journal.some((line) => line.commandID === metadata.commandID)) return { success: true, duplicate: true };
      const balance = state.balances.get(division) || 0;
      if (balance + delta < 0) return { success: false, errorMsg: "INSUFFICIENT_FUNDS" };
      state.balances.set(division, Math.round((balance + delta) * 100) / 100);
      state.journal.push({ corporationID, division, delta, ...entry, commandID: metadata.commandID });
      return { success: true };
    },
  };
}

function buildCorp(options = {}) {
  const pilotDirectory = require(path.join(src, "space/npc/ambientTraffic/livingUniversePilotDirectory"));
  const doctrineAuthoring = require(path.join(src, "space/npc/governance/doctrineAuthoring"));
  const skillTrainingMath = require(path.join(src, "services/skills/training/skillTrainingMath"));
  const liveFittingState = require(path.join(src, "services/fitting/liveFittingState"));
  const itemTypeRegistry = require(path.join(src, "services/inventory/itemTypeRegistry"));
  const realCatalog = require(path.join(src, "space/npc/ambientTraffic/livingEconomyCatalog"));
  const { createMiningOffGridCycleService } = require(path.join(src, "services/mining/miningOffGridCycle"));
  const { createPlayerCorpMemberService } = require(path.join(src, "_secondary/playerCorporations/playerCorpMemberService"));
  const { createSkillTraining } = require(path.join(src, "_secondary/playerCorporations/playerCorpTraining"));
  const { createMemberWallets } = require(path.join(src, "_secondary/playerCorporations/playerCorpWallet"));
  const { createCorpHome } = require(path.join(src, "_secondary/playerCorporations/playerCorpHome"));
  const { createTreasury } = require(path.join(src, "_secondary/playerCorporations/playerCorpTreasury"));
  const { createIdleMining } = require(path.join(src, "_secondary/playerCorporations/playerCorpIdleMining"));
  const { createOreMarket } = require(path.join(src, "_secondary/playerCorporations/playerCorpOreMarket"));
  const { createSimulation } = require(path.join(src, "_secondary/playerCorporations/playerCorpSimulation"));

  const repo = options.repo || memoryRepo();
  const clock = options.clock || { ms: T0 };
  const market = options.market || fakeMarket({
    [`${HOME_STATION_ID}:${VELDSPAR}`]: { quantity: 1000, price: VELDSPAR_PRICE },
    [`${HOME_STATION_ID}:${MERLIN}`]: { quantity: 5, price: 350_000 },
  });
  const corpWallet = options.corpWallet || fakeCorpWallet({ 1000: 500_000_000 });
  const store = createPlayerCorpMemberStore({ repo });
  const corp = { corporationID: CORP_ID, isNPC: false, stationID: HOME_STATION_ID, ceoID: CEO_ID, taxRate: options.taxRate ?? 0.1 };
  const getCorporationRecord = (id) => (id === CORP_ID ? { ...corp } : null);
  const stations = [{ stationID: HOME_STATION_ID, solarSystemID: HOME_SYSTEM_ID, regionID: REGION_ID, stationName: "Jita IV - Moon 4" }];
  const getStationByID = (id) => stations.find((station) => station.stationID === id) || null;
  const typeName = (typeID) => doctrineAuthoring.itemNameByTypeID(typeID);
  const itemStore = require(path.join(src, "services/inventory/itemStore"));
  const treasury = createTreasury({ store, now: () => clock.ms });
  const wallets = createMemberWallets({ store, now: () => clock.ms });
  const economyCatalog = { getGood: realCatalog.getGood, STATIONS: stations };
  const hullClassOf = (typeID) => {
    const record = itemTypeRegistry.resolveItemByTypeID(typeID);
    return record ? hullClassForGroup(record.groupName) : null;
  };
  const home = createCorpHome({
    getCorporationRecord,
    getStationByID,
    getCorporationOffices: () => (options.noOffice ? [] : [{ officeID: OFFICE_ID, stationID: HOME_STATION_ID }]),
    itemStore,
    typeName,
    // Released receipts are retired at once, not in the batch a second later:
    // the item store is shared by every test here, and a fresh corp reuses the
    // same member IDs and window keys, so a receipt left pending by one test
    // would turn the next test's deposit into a replay.
    deferRelease: (flush) => flush(),
  });
  let sim = null;
  let programs = null;
  const service = createPlayerCorpMemberService({
    store,
    pilotDirectory,
    chatRuntime: { syncSyntheticCorporationMembers() {}, upsertSyntheticCorporationMembers() {}, removeSyntheticPilotMembers() {} },
    getCorporationRecord,
    getStationByID,
    sourceID: SOURCE_ID,
    ladders: ladders(),
    training: createSkillTraining({ skillTrainingMath, liveFittingState, typeName }),
    wallets,
    home,
    onMemberLost: (member, hull) => {
      treasury.recordLoss({ corporationID: member.corporationID, characterID: member.characterID, typeID: hull && hull.typeID, name: hull && hull.name });
      if (programs) programs.fileClaim({ member, hull, cause: "idle" });
    },
    srpCoverFraction: (member, typeID) => (programs ? programs.coverFraction(member.corporationID, typeID) : 0),
    moneyFlowEnabled: () => (sim ? sim.moneyFlow().enabled : true),
    DeadlineQueue,
    typeName,
    setTimer: () => ({}),
    clearTimer: () => {},
    now: () => clock.ms,
  });
  const realPrograms = createPrograms({
    store,
    corpWallet,
    getCorporationRecord,
    home,
    wallets,
    // #485: injected (wiring reads the economy catalog); here the fake
    // market's price, as LU Corp's stock quote gave.
    hullValue: (typeID) => {
      const row = market.stock.get(`${HOME_STATION_ID}:${typeID}`);
      return row && row.price ? row.price : 0;
    },
    hullClassOf,
    systemName: () => "Jita",
    moneyFlowEnabled: () => (sim ? sim.moneyFlow().enabled : true),
    now: () => clock.ms,
    setTimer: () => ({}),
    clearTimer: () => {},
  });
  programs = options.wrapPrograms ? options.wrapPrograms(realPrograms) : realPrograms;
  const rocks = {};
  for (let index = 0; index < 20; index += 1) {
    const entityID = 500_000_000 + index;
    rocks[entityID] = { entityID, beltID: 40_009_001, yieldTypeID: VELDSPAR, yieldKind: "ore", unitVolume: 0.1, remainingQuantity: 2_000_000 };
  }
  const transactions = options.transactions || new Map();
  sim = createSimulation({
    store,
    members: service,
    ladders: ladders(),
    idleMining: createIdleMining({
      offGrid: createMiningOffGridCycleService({
        buildMiningModuleSnapshot: ({ moduleItem }) => ({ moduleID: moduleItem.itemID, family: "ore", miningAmountM3: 60, durationMs: 60_000 }),
        readPersistedSystemEntities: () => rocks,
      }),
      miningState: {
        applyPersistedMiningBatch(request) {
          const existing = transactions.get(request.transactionID);
          if (existing) return { success: true, data: existing };
          const results = request.allocations.map((allocation) => {
            const rock = rocks[allocation.entityID];
            const acceptedQuantity = Math.min(allocation.requestedQuantity, rock.remainingQuantity);
            rock.remainingQuantity -= acceptedQuantity;
            return { entityID: allocation.entityID, requestedQuantity: allocation.requestedQuantity, acceptedQuantity };
          });
          const data = { transactionID: request.transactionID, results };
          transactions.set(request.transactionID, data);
          return { success: true, data };
        },
      },
      belts: (systemID) => (systemID === HOME_SYSTEM_ID ? [{ itemID: 40_009_001 }] : []),
      neighbours: () => [],
      skillMap: () => new Map(),
      holdCapacityM3: () => 5000,
    }),
    oreMarket: createOreMarket({ catalog: economyCatalog, getStationByID, marketDaemon: market }),
    wallets,
    corpWallet,
    treasury,
    getCorporationRecord,
    DeadlineQueue,
    createRandom,
    now: () => clock.ms,
    setTimer: () => ({}),
    clearTimer: () => {},
    systemName: () => "Jita",
    hullClassOf,
    systemSecurity: () => 0.95,
    programs,
  });
  return { service, sim, programs: realPrograms, store, clock, market, corpWallet, treasury, wallets, itemStore, repo, transactions, corp };
}

// #485: a fixed ladder per career, each rung's skills derived from its hull
// and modules by item name as LU Corp's ladders were. Built once.
const TEST_LADDER_SPECS = Object.freeze({
  miner: [["Venture", [["Miner I", 2]]], ["Retriever", [["Strip Miner I", 2]]]],
  combat: [["Merlin", []]],
});
let sharedLadders = null;
function ladders() {
  if (sharedLadders) return sharedLadders;
  const doctrineAuthoring = require(path.join(src, "space/npc/governance/doctrineAuthoring"));
  const byRole = {};
  for (const [role, rungs] of Object.entries(TEST_LADDER_SPECS)) {
    byRole[role] = rungs.map(([hullName, moduleSpecs], index) => {
      const hullTypeID = doctrineAuthoring.itemTypeIDByName(hullName);
      const modules = moduleSpecs.map(([name, quantity]) => ({ typeID: doctrineAuthoring.itemTypeIDByName(name), quantity }));
      return {
        index,
        step: index + 1,
        rungID: `${role}_${index + 1}`,
        label: hullName,
        hullTypeID,
        hullName,
        modules,
        charges: [],
        requirements: doctrineAuthoring.derivePilotSkills([hullTypeID, ...modules.map((entry) => entry.typeID)])
          .map(({ typeID, level }) => ({ typeID, level, name: doctrineAuthoring.itemNameByTypeID(typeID) })),
      };
    });
  }
  sharedLadders = {
    getLadder: (role) => byRole[role] || [],
    isAvailable: () => true,
    listCareers: () => Object.keys(byRole),
    listHullDoctrines: () => [],
  };
  return sharedLadders;
}

function addMember(corp, careerRole, hullNames = [], tier = "rookie") {
  const doctrineAuthoring = require(path.join(src, "space/npc/governance/doctrineAuthoring"));
  const hulls = hullNames.map((name) => ({ typeID: doctrineAuthoring.itemTypeIDByName(name, "test"), name, source: "starter" }));
  const added = corp.service.addMember({ corporationID: CORP_ID, careerRole, tier, hulls });
  assert.equal(added.success, true, added.errorMsg);
  return added.data.member.characterID;
}

async function runUntil(corp, untilMs, stopWhen = () => false) {
  while (corp.clock.ms < untilMs && !stopWhen()) {
    corp.clock.ms = Math.min(untilMs, corp.clock.ms + MINUTE);
    corp.service.processArrivals(corp.clock.ms);
    for (let guard = 0; guard < 50; guard += 1) {
      const before = corp.sim.stats().pops;
      await corp.sim.kick();
      if (stopWhen() || corp.sim.stats().pops === before) break;
    }
    await corp.programs.idle();
  }
}

function hangarOre(corp) {
  return (corp.itemStore.listOwnedItems(CORP_ID, { locationID: OFFICE_ID }) || [])
    .filter((item) => Number(item.typeID) === VELDSPAR)
    .reduce((sum, item) => sum + Number(item.quantity || item.stacksize || 0), 0);
}

function clearHangar(corp) {
  for (const item of corp.itemStore.listOwnedItems(CORP_ID, { locationID: OFFICE_ID }) || []) {
    corp.itemStore.removeInventoryItem(item.itemID, { removeContents: true });
  }
}

function minedOre(corp, characterID) {
  // Every window's ore, from the roid transactions this member committed.
  let total = 0;
  for (const [transactionID, data] of corp.transactions) {
    if (!transactionID.startsWith(`pcs:${characterID}:`)) continue;
    total += data.results.reduce((sum, entry) => sum + entry.acceptedQuantity, 0);
  }
  return total;
}

function stop(corp) {
  corp.sim.stop();
  corp.service.stop();
  return corp.programs.stop();
}

const CEO = { corporationID: CORP_ID, requestedByCharacterID: CEO_ID };

// ---- no reference data needed ----

test("work count: SRP cover and buyback offers read each corp's programs row once, and see every change", () => {
  const repo = memoryRepo();
  const store = createPlayerCorpMemberStore({ repo });
  let reads = 0;
  const counting = { ...store, getPrograms: (id) => { reads += 1; return store.getPrograms(id); } };
  const corps = [98_000_801, 98_000_802, 98_000_803];
  const programs = createPrograms({
    store: counting,
    corpWallet: fakeCorpWallet(),
    getCorporationRecord: (id) => (corps.includes(id) ? { corporationID: id, isNPC: false, ceoID: CEO_ID, taxRate: 0.1 } : null),
    home: {
      resolve: (id) => ({ corporationID: id, stationID: HOME_STATION_ID, office: { officeID: OFFICE_ID } }),
      officeFor: () => ({ officeID: OFFICE_ID }),
    },
    wallets: { post: () => ({ success: true }) },
    hullValue: () => 1_000_000,
    setTimer: () => ({}),
    clearTimer: () => {},
  });
  // A busy row: claims and events the policy reads must not copy.
  for (const corporationID of corps) {
    store.savePrograms({
      corporationID,
      srp: { enabled: true, coverIdle: true, basis: "percent", percent: 50 },
      buyback: { enabled: true, percent: 95, mode: "optional" },
      claims: Array.from({ length: 150 }, (_, index) => ({ claimID: `${corporationID}-${index}`, status: "paid", createdAtMs: T0 })),
      buybackEvents: Array.from({ length: 200 }, (_, index) => ({ key: `k${index}`, atMs: T0, quantity: 1, value: 1, paid: 1 })),
    });
  }
  for (let round = 0; round < 500; round += 1) {
    for (const corporationID of corps) {
      assert.equal(programs.coverFraction(corporationID, MERLIN), 0.5);
      assert.equal(programs.buybackOffer({ corporationID, value: 1000, taxRate: 0.1 }).take, true);
    }
  }
  assert.equal(reads, corps.length, "one read per corp, not one per question");
  // A change through the module is seen at once, and costs one read to make.
  reads = 0;
  assert.equal(programs.setSrp({ corporationID: corps[0], requestedByCharacterID: CEO_ID, percent: 100 }).success, true);
  assert.equal(programs.setBuyback({ corporationID: corps[1], requestedByCharacterID: CEO_ID, enabled: false }).success, true);
  assert.equal(programs.coverFraction(corps[0], MERLIN), 1);
  // #485: the buyback is always on; enabled: false is ignored.
  assert.equal(programs.buybackOffer({ corporationID: corps[1], value: 1000, taxRate: 0.1 }).take, true);
  assert.equal(programs.coverFraction(corps[2], MERLIN), 0.5);
  assert.equal(reads, 2, "only the two writes read their rows");
});

test("the buyback is always on and takes the ore at its percent; no office, a bad percent or a non-CEO is refused", () => {
  // #485: was "optional buyback buys only above the market after tax;
  // required buys at any price". The buyback has no switch and no optional
  // mode any more; the required half and the refusals are kept.
  const repo = memoryRepo();
  const store = createPlayerCorpMemberStore({ repo });
  let office = true;
  const programs = createPrograms({
    store,
    corpWallet: fakeCorpWallet(),
    getCorporationRecord: (id) => (id === CORP_ID ? { corporationID: id, isNPC: false, ceoID: CEO_ID, taxRate: 0.1 } : null),
    home: {
      resolve: (id) => ({ corporationID: id, stationID: HOME_STATION_ID, office: office ? { officeID: OFFICE_ID } : null }),
      officeFor: () => (office ? { officeID: OFFICE_ID } : null),
    },
    wallets: { post: () => ({ success: true }) },
  });
  const offer = () => programs.buybackOffer({ corporationID: CORP_ID, value: 1_000_000, taxRate: 0.1 });
  assert.deepEqual([offer().take, offer().payment], [true, 900_000], "on by default at 90%");
  programs.setBuyback({ ...CEO, percent: 50, mode: "optional" });
  assert.deepEqual([offer().take, offer().payment], [true, 500_000], "below market and an optional mode still take");
  office = false;
  assert.equal(offer().reason, "NO_OFFICE");
  assert.equal(programs.setBuyback({ ...CEO, percent: 101 }).errorMsg, "PLAYER_CORP_BUYBACK_PERCENT_INVALID");
  assert.equal(programs.setBuyback({ corporationID: CORP_ID, requestedByCharacterID: 5, enabled: false }).errorMsg, "PLAYER_CORP_PROGRAMS_CEO_REQUIRED");
});

test.afterEach(() => {
  require(path.join(src, "space/npc/ambientTraffic/livingUniversePilotDirectory")).clear({ sourceID: SOURCE_ID });
});

test("with buyback at 95% and tax at 10%, idle ore lands in the corp hangar and members are paid untaxed", { skip }, async () => {
  const corp = buildCorp();
  clearHangar(corp);
  const miners = [addMember(corp, "miner", ["Venture"]), addMember(corp, "miner", ["Venture"])];
  const set = corp.programs.setBuyback({ ...CEO, enabled: true, percent: 95 });
  assert.equal(set.success, true, set.errorMsg);
  assert.equal(set.data.breakEvenPercent, 90);
  corp.sim.start();
  await runUntil(corp, T0 + HOUR);

  let mined = 0;
  let paid = 0;
  for (const characterID of miners) {
    const units = minedOre(corp, characterID);
    assert.ok(units > 0, "the member mined");
    mined += units;
    const wallet = corp.wallets.getWallet(characterID);
    const credits = wallet.journal.filter((entry) => entry.amount > 0);
    assert.ok(credits.length >= 2, `${credits.length} buyback windows`);
    for (const entry of credits) assert.equal(entry.reason, "Ore sold to the corp buyback at 95%");
    paid += credits.reduce((sum, entry) => sum + entry.amount, 0);
    const window = corp.store.getSimulation(characterID).lastWindow;
    assert.equal(window.tax, 0, "buyback sales are not taxed");
    assert.equal(window.buyback.percent, 95);
    assert.match(window.summary, /sold to the corp buyback at 95%/);
    // Each payment is 95% of the ore's regional value.
    assert.equal(window.buyback.payment, Math.round(window.buyback.value * 0.95 * 100) / 100);
  }
  // Real ore, in the home office's first division, exactly what was mined.
  assert.equal(hangarOre(corp), mined);
  const stacks = corp.itemStore.listOwnedItems(CORP_ID, { locationID: OFFICE_ID }).filter((item) => Number(item.typeID) === VELDSPAR);
  assert.ok(stacks.every((item) => Number(item.flagID) === 115));
  // The corp paid from its master wallet, one line per window, and took no tax.
  const lines = corp.corpWallet.journal;
  assert.ok(lines.length > 0 && lines.every((line) => line.delta < 0 && /^Ore buyback: /.test(line.description)), JSON.stringify(lines[0]));
  assert.equal(Math.round(-lines.reduce((sum, line) => sum + line.delta, 0) * 100) / 100, Math.round(paid * 100) / 100);
  assert.equal(new Set(lines.map((line) => line.commandID)).size, lines.length);
  // No ore reached the market.
  assert.equal([...corp.market.ledger.keys()].filter((key) => /^pcs:/.test(key)).length, 0);
  const treasury = corp.treasury.describe(CORP_ID, corp.clock.ms);
  assert.deepEqual(treasury.byActivity.map((entry) => entry.activity), ["buyback"]);
  assert.equal(treasury.totals.tax, 0);
  const described = corp.programs.describe({ corporationID: CORP_ID, characterID: CEO_ID });
  assert.equal(described.data.buyback.buying, true);
  assert.equal(described.data.week.buyback.quantity, mined);
  assert.equal(described.data.week.buyback.paid, Math.round(paid * 100) / 100);
  await stop(corp);
});

test("required buyback takes the ore below market, and a corp that cannot pay leaves the ore behind", { skip }, async () => {
  const corp = buildCorp({ corpWallet: fakeCorpWallet({ 1000: 0 }) });
  clearHangar(corp);
  const miner = addMember(corp, "miner", ["Venture"]);
  corp.programs.setBuyback({ ...CEO, enabled: true, percent: 85 });
  corp.sim.start();
  await runUntil(corp, T0 + 31 * MINUTE);
  // The master wallet is empty. #485 by design (real market, phase A): there
  // is no seed pool to sell the ore to, so the ore is left behind and the
  // window earns nothing (LU Corp sold it to the market and taxed it).
  let window = corp.store.getSimulation(miner).lastWindow;
  assert.ok(!window.buyback);
  assert.match(window.note, /could not pay its buyback, so the ore was left behind/);
  assert.equal(window.tax, 0);
  assert.equal(window.net, 0);
  assert.equal(hangarOre(corp), 0);
  corp.corpWallet.state.balances.set(1000, 100_000_000);
  const before = minedOre(corp, miner);
  await runUntil(corp, T0 + 2 * HOUR);
  window = corp.store.getSimulation(miner).lastWindow;
  assert.equal(window.buyback.percent, 85);
  assert.equal(hangarOre(corp), minedOre(corp, miner) - before);
  await stop(corp);
});

test("a restart after the ore is stocked, before the window saves it, stocks and pays once", { skip }, async () => {
  const repo = memoryRepo();
  const clock = { ms: T0 };
  const market = fakeMarket({ [`${HOME_STATION_ID}:${VELDSPAR}`]: { quantity: 1000, price: VELDSPAR_PRICE } });
  const corpWallet = fakeCorpWallet({ 1000: 500_000_000 });
  const transactions = new Map();
  let crashed = false;
  const first = buildCorp({
    repo,
    clock,
    market,
    corpWallet,
    transactions,
    wrapPrograms: (programs) => ({
      ...programs,
      stockBuyback(request) {
        const result = programs.stockBuyback(request);
        if (!crashed) {
          crashed = true;
          throw new Error("process died");
        }
        return result;
      },
    }),
  });
  clearHangar(first);
  const miner = addMember(first, "miner", ["Venture"]);
  first.programs.setBuyback({ ...CEO, enabled: true, percent: 95 });
  first.sim.start();
  await runUntil(first, T0 + 31 * MINUTE, () => crashed);
  assert.equal(crashed, true);
  assert.equal(first.store.getSimulation(miner).pending.stage, "priced");
  assert.equal(first.store.getSimulation(miner).pending.buyback.paid, true);
  await stop(first);

  const second = buildCorp({ repo, clock, market, corpWallet, transactions });
  second.sim.start();
  await runUntil(second, T0 + 90 * MINUTE);
  assert.equal(hangarOre(second), minedOre(second, miner), "each window's ore once");
  const windows = second.store.getSimulation(miner).serial - 1;
  assert.equal(corpWallet.journal.length, windows, "one payment per window");
  const credited = second.wallets.getWallet(miner).journal.filter((entry) => entry.amount > 0).length;
  assert.equal(credited, windows);
  await stop(second);
});

test("an idle loss under the auto-approve limit pays out at once; one over it waits for the CEO", { skip }, async () => {
  const corp = buildCorp();
  const ratter = addMember(corp, "combat", ["Merlin", "Merlin", "Merlin"]);
  const set = corp.programs.setSrp({ ...CEO, enabled: true, percent: 100, autoApproveLimit: 1_000_000 });
  assert.equal(set.success, true);
  assert.equal(set.data.srp.coverIdle, true, "idle losses are covered by default");
  corp.sim.setRiskMultiplier(1e6);
  corp.sim.start();
  await runUntil(corp, T0 + 31 * MINUTE);

  let claims = corp.programs.describe({ corporationID: CORP_ID, characterID: CEO_ID }).data.claims;
  assert.equal(claims.recent.length, 1);
  const first = claims.recent[0];
  assert.equal(first.status, "paid");
  assert.equal(first.auto, true);
  assert.equal(first.amount, 350_000, "a Merlin's catalog price");
  assert.equal(first.hullName, "Merlin");
  const srpLine = corp.corpWallet.journal.find((line) => /^SRP: /.test(line.description));
  assert.equal(srpLine.delta, -350_000);
  assert.ok(corp.wallets.getWallet(ratter).journal.some((entry) => entry.amount === 350_000 && /^SRP for the Merlin/.test(entry.reason)));

  // Raise the bar: the next loss waits.
  corp.programs.setSrp({ ...CEO, autoApproveLimit: 100_000 });
  await runUntil(corp, T0 + 2 * HOUR, () => corp.programs.describe({ corporationID: CORP_ID, characterID: CEO_ID }).data.claims.open.length > 0);
  claims = corp.programs.describe({ corporationID: CORP_ID, characterID: CEO_ID }).data.claims;
  assert.equal(claims.open.length, 1);
  const waiting = claims.open[0];
  assert.equal(waiting.status, "pending");
  assert.equal(corp.corpWallet.journal.filter((line) => /^SRP: /.test(line.description)).length, 1, "not paid yet");
  // Only the CEO decides, and approving pays.
  assert.equal((await corp.programs.approveClaim({ corporationID: CORP_ID, requestedByCharacterID: 1, claimID: waiting.claimID })).errorMsg, "PLAYER_CORP_PROGRAMS_CEO_REQUIRED");
  const approved = await corp.programs.approveClaim({ ...CEO, claimID: waiting.claimID });
  assert.equal(approved.success, true);
  assert.equal(approved.data.claim.status, "paid");
  assert.equal(corp.corpWallet.journal.filter((line) => /^SRP: /.test(line.description)).length, 2);
  assert.equal((await corp.programs.approveClaim({ ...CEO, claimID: waiting.claimID })).errorMsg, "PLAYER_CORP_SRP_CLAIM_DECIDED");
  await stop(corp);
});

test("a denied claim pays nothing, a loss SRP does not cover files no claim, and an unfunded payout waits", { skip }, async () => {
  const corpWallet = fakeCorpWallet({ 1000: 0 });
  const corp = buildCorp({ corpWallet });
  const ratter = addMember(corp, "combat", ["Merlin", "Merlin", "Merlin"]);
  corp.programs.setSrp({ ...CEO, enabled: true, coverIdle: false });
  assert.equal(corp.service.recordLoss({ characterID: ratter }).success, true);
  assert.equal(corp.programs.describe({ corporationID: CORP_ID, characterID: CEO_ID }).data.claims.open.length, 0);

  corp.programs.setSrp({ ...CEO, coverIdle: true, autoApproveLimit: 0 });
  corp.clock.ms += 20 * MINUTE;
  corp.service.processArrivals(corp.clock.ms);
  assert.equal(corp.service.recordLoss({ characterID: ratter }).success, true);
  let open = corp.programs.describe({ corporationID: CORP_ID, characterID: CEO_ID }).data.claims.open;
  assert.equal(open.length, 1);
  const denied = corp.programs.denyClaim({ ...CEO, claimID: open[0].claimID });
  assert.equal(denied.data.claim.status, "denied");

  corp.programs.setSrp({ ...CEO, autoApproveLimit: 1_000_000 });
  corp.clock.ms += 20 * MINUTE;
  corp.service.processArrivals(corp.clock.ms);
  assert.equal(corp.service.recordLoss({ characterID: ratter }).success, true);
  await corp.programs.idle();
  open = corp.programs.describe({ corporationID: CORP_ID, characterID: CEO_ID }).data.claims.open;
  assert.equal(open.length, 1);
  assert.equal(open[0].status, "approved");
  assert.equal(open[0].lastError, "the SRP division cannot cover it");
  // Once the division has the ISK, the next attempt pays it.
  corpWallet.state.balances.set(1000, 10_000_000);
  corp.clock.ms += 6 * MINUTE;
  corp.programs.describe({ corporationID: CORP_ID, characterID: CEO_ID });
  await corp.programs.idle();
  const data = corp.programs.describe({ corporationID: CORP_ID, characterID: CEO_ID }).data;
  assert.equal(data.claims.open.length, 0);
  assert.deepEqual(data.claims.recent.map((claim) => claim.status), ["paid", "denied"]);
  assert.equal(data.week.srp.paid, 1);
  assert.equal(data.week.srp.denied, 1);
  assert.equal(corp.wallets.getWallet(ratter).journal.filter((entry) => /^SRP/.test(entry.reason)).length, 1);
  await stop(corp);
});

test("a fixed SRP amount per hull class pays no more than the hull is worth", { skip }, async () => {
  // #485: was "SRP cover shrinks a member's cash buffer: full cover buys with
  // the price alone"; members no longer buy hulls, so the cash-buffer half
  // is gone by design. The fixed-amount half is kept.
  const corp = buildCorp();
  corp.programs.setSrp({ ...CEO, enabled: true, coverIdle: true, basis: "fixed", hullClass: "frigate", amount: 200_000 });
  assert.deepEqual(corp.programs.srpAmount(CORP_ID, MERLIN), { value: 350_000, amount: 200_000, hullClass: "frigate" });
  corp.programs.setSrp({ ...CEO, hullClass: "frigate", amount: 5_000_000 });
  assert.equal(corp.programs.srpAmount(CORP_ID, MERLIN).amount, 350_000);
  await stop(corp);
});

test("the buyback and SRP record feed reputation", { skip }, async () => {
  const corp = buildCorp();
  clearHangar(corp);
  const [buyback, srp] = corp.programs.reputationInputs();
  const context = () => ({ corporation: corp.corp, nowMs: corp.clock.ms });
  // #485: the buyback is always on, so it is never "No ore buyback".
  assert.equal(buyback.evaluate(context()).off, false);
  assert.deepEqual(srp.evaluate(context()), { points: 0, detail: "No SRP", off: true });
  addMember(corp, "miner", ["Venture"]);
  const ratter = addMember(corp, "combat", ["Merlin", "Merlin"]);
  corp.programs.setBuyback({ ...CEO, enabled: true, percent: 95 });
  corp.programs.setSrp({ ...CEO, enabled: true });
  assert.equal(srp.evaluate(context()).points, 2, "SRP on with nothing settled yet");
  corp.sim.start();
  await runUntil(corp, T0 + HOUR);
  // 95% against 90% after tax: two points plus a point per two percent.
  const bought = buyback.evaluate(context());
  assert.equal(bought.points, 5);
  assert.match(bought.detail, /^Buyback paid .* ISK this week \(\+5% vs market\)$/);
  assert.equal(corp.service.recordLoss({ characterID: ratter }).success, true);
  await corp.programs.idle();
  assert.deepEqual(srp.evaluate(context()), { points: 8, detail: "SRP paid 1 of 1 claim this week" });
  // A claim left waiting more than a day counts against it.
  corp.programs.setSrp({ ...CEO, autoApproveLimit: 0 });
  corp.clock.ms += 20 * MINUTE;
  corp.service.processArrivals(corp.clock.ms);
  assert.equal(corp.service.recordLoss({ characterID: ratter }).success, true);
  corp.clock.ms += 25 * HOUR;
  assert.deepEqual(srp.evaluate(context()), { points: 2, detail: "SRP paid 1 of 2 claims this week, 1 overdue" });
  await stop(corp);
});

test("/corpmember programs, buyback, srp and claim drive the same programs", { skip }, async () => {
  const corp = buildCorp();
  const session = { corporationID: CORP_ID, characterID: CEO_ID };
  const run = (text) => executeCorpMemberCommand(session, text, { service: corp.service, programs: corp.programs });
  // #485: the buyback is always required.
  assert.match(run("buyback 95").message, /^Buyback 95% required\. Members sell to the corp always\.$/);
  assert.match(run("buyback 80 required").message, /^Buyback 80% required/);
  assert.equal(run("srp on").message.startsWith("SRP on: 100% of hull value"), true);
  assert.match(run("srp limit 0").message, /auto-approve up to 0 ISK/);
  assert.match(run("srp fixed frigate 200000").message, /^SRP on/);
  assert.equal(run("srp fixed dreadnought 1").message, "Hull classes: frigate, destroyer, cruiser, battlecruiser, battleship, covert_ops, other.");
  const ratter = addMember(corp, "combat", ["Merlin", "Merlin"]);
  corp.service.recordLoss({ characterID: ratter });
  const listed = run("programs").message;
  assert.match(listed, /^Buyback 80% required, paid from division 1/);
  assert.match(listed, /open: 98000701-1 .*: Merlin \(350,000 ISK of 350,000 ISK\) waiting for approval/);
  const approved = await run("claim approve 98000701-1");
  assert.match(approved.message, /paid$/);
  const intruder = executeCorpMemberCommand({ corporationID: CORP_ID, characterID: 1 }, "buyback 80", { service: corp.service, programs: corp.programs });
  assert.equal(intruder.message, "Only the CEO runs the corp's programs.");
  await stop(corp);
});

test("SRP payouts a restart interrupted resume from the row", { skip }, async () => {
  const repo = memoryRepo();
  const clock = { ms: T0 };
  const corpWallet = fakeCorpWallet({ 1000: 10_000_000 });
  const first = buildCorp({ repo, clock, corpWallet });
  const ratter = addMember(first, "combat", ["Merlin", "Merlin"]);
  first.programs.setSrp({ ...CEO, enabled: true });
  // The process dies after the corp is debited, before the member is paid.
  const store = createPlayerCorpMemberStore({ repo });
  const row = store.getPrograms(CORP_ID);
  store.savePrograms({ ...row, claims: [{
    claimID: `${CORP_ID}-1`, serial: 1, lossKey: "loss:x", cause: "idle", characterID: ratter, name: "x", typeID: MERLIN,
    hullName: "Merlin", hullClass: "frigate", value: 350_000, amount: 350_000, basis: "percent", percent: 100,
    division: 1000, commandID: `pcp-srp:${CORP_ID}:1`, status: "debited", auto: true, createdAtMs: T0, decidedAtMs: T0,
  }], nextClaimSerial: 2 });
  await stop(first);
  const second = buildCorp({ repo, clock, corpWallet });
  assert.equal(second.programs.start().data.resumedCorporations, 1);
  await second.programs.idle();
  assert.equal(second.store.getPrograms(CORP_ID).claims[0].status, "paid");
  assert.equal(corpWallet.journal.length, 0, "the corp was not debited again");
  assert.equal(second.wallets.getBalance(ratter), 350_000);
  await stop(second);
});

test("b35: an ore buyback the corp makes is one [sales] INFO line - member, quantity, ISK paid, wallet, percent and rule - once per event key", () => {
  const infos = [];
  const store = createPlayerCorpMemberStore({ repo: memoryRepo() });
  const programs = createPrograms({
    store,
    corpWallet: fakeCorpWallet(),
    getCorporationRecord: (id) => ({ corporationID: id, isNPC: false, ceoID: CEO_ID, taxRate: 0.1 }),
    home: { resolve: (id) => ({ corporationID: id, stationID: HOME_STATION_ID, office: { officeID: OFFICE_ID } }), officeFor: () => ({ officeID: OFFICE_ID }) },
    wallets: { post: () => ({ success: true }) },
    hullValue: () => 1_000_000,
    log: { info: (line) => infos.push(String(line)), warn() {}, debug() {} },
    setTimer: () => ({}),
    clearTimer: () => {},
  });
  const event = { corporationID: 98_000_901, characterID: 90_000_005, name: "Mira Miner", key: "w1", quantity: 4000, value: 48_000, paid: 43_200, percent: 90, marketNet: 48_000, atMs: T0 };
  assert.equal(programs.recordBuyback(event).success, true);
  assert.equal(infos.length, 1);
  assert.equal(infos[0], "[sales] corp=98000901 bought 4000 units of ore from Mira Miner (90000005) for 43,200 ISK from the master wallet (90% of the market net 48,000 ISK) reason=ore buyback program");
  assert.equal(programs.recordBuyback(event).data.duplicate, true);
  assert.equal(infos.length, 1, "a replayed event key is not logged twice");
});

test("b35: a buyback log line that throws still records the buyback and answers success", () => {
  const warns = [];
  const store = createPlayerCorpMemberStore({ repo: memoryRepo() });
  const programs = createPrograms({
    store,
    corpWallet: fakeCorpWallet(),
    getCorporationRecord: (id) => ({ corporationID: id, isNPC: false, ceoID: CEO_ID, taxRate: 0.1 }),
    home: { resolve: (id) => ({ corporationID: id, stationID: HOME_STATION_ID, office: { officeID: OFFICE_ID } }), officeFor: () => ({ officeID: OFFICE_ID }) },
    wallets: { post: () => ({ success: true }) },
    hullValue: () => 1_000_000,
    log: { info() { throw new Error("log boom"); }, warn: (line) => warns.push(String(line)), debug() {} },
    setTimer: () => ({}),
    clearTimer: () => {},
  });
  const event = { corporationID: 98_000_902, characterID: 90_000_006, name: "Ray", key: "w9", quantity: 10, value: 100, paid: 90, percent: 90, marketNet: 100, atMs: T0 };
  const answer = programs.recordBuyback(event);
  assert.equal(answer.success, true);
  assert.equal(answer.data.duplicate, false);
  assert.equal(programs.recordBuyback(event).data.duplicate, true, "the event was recorded");
  assert.ok(warns.some((line) => line.includes("buyback line not logged: log boom")), JSON.stringify(warns));
});

// ---- X1-d money-critical row (R33): a pending stock of the bought ore is a RETRY, never the refund branch --------------------------------------------------------------
async function buybackWindowRun({ onStock }) {
  const repo = memoryRepo();
  const clock = { ms: T0 };
  const market = fakeMarket({ [`${HOME_STATION_ID}:${VELDSPAR}`]: { quantity: 1000, price: VELDSPAR_PRICE } });
  const corpWallet = fakeCorpWallet({ 1000: 500_000_000 });
  const transactions = new Map();
  const seen = { refunds: 0, stocks: 0 };
  const corp = buildCorp({
    repo, clock, market, corpWallet, transactions,
    wrapPrograms: (programs) => ({
      ...programs,
      stockBuyback(request) { seen.stocks += 1; return onStock(programs, request, seen); },
      refundBuyback(request) { seen.refunds += 1; return programs.refundBuyback(request); },
    }),
  });
  clearHangar(corp);
  const miner = addMember(corp, "miner", ["Venture"]);
  corp.programs.setBuyback({ ...CEO, enabled: true, percent: 95 });
  corp.sim.start();
  await runUntil(corp, T0 + 90 * MINUTE);
  const result = { seen, hangar: hangarOre(corp), mined: minedOre(corp, miner), payments: corpWallet.journal.length, windows: corp.store.getSimulation(miner).serial - 1 };
  await stop(corp);
  return result;
}

test("X1-d money: a pending stock of the bought ore is ambiguous end to end - the window retries, refundBuyback is NOT called, the ore lands once, one payment per window", { skip }, async () => {
  let held = 1;
  const result = await buybackWindowRun({
    onStock(programs, request) {
      const real = programs.stockBuyback(request);          // the grant applied in memory
      if (held > 0) { held -= 1; return { success: false, retry: true, errorMsg: "FLUSH_PENDING" }; }   // what stockBuyback answers for a pending bounded fence
      return real;
    },
  });
  assert.equal(result.seen.refunds, 0, "no refund on a pending stock");
  assert.ok(result.seen.stocks >= 2, "the window retried");
  assert.equal(result.hangar, result.mined, "each window's ore once");
  assert.equal(result.payments, result.windows, "one payment per window, no refund entry");
});

test("X1-d money BITE: the same pending treated as a plain failure ({ retry: false }) takes the refund branch - the row above discriminates it", { skip }, async () => {
  let held = 1;
  const result = await buybackWindowRun({
    onStock(programs, request) {
      if (held > 0) { held -= 1; return { success: false, retry: false, errorMsg: "FLUSH_PENDING" }; }
      return programs.stockBuyback(request);
    },
  });
  assert.ok(result.seen.refunds >= 1, "a non-retry failure refunds the corp (what a pending answer must never do)");
});
