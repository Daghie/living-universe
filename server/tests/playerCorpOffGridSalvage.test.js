"use strict";

require("./helpers/testEnv")();

const assert = require("node:assert/strict");
const test = require("node:test");

const { createOffGridSalvage, salvageAccessBonus, MAX_CYCLES_PER_WRECK } = require("../src/_secondary/playerCorporations/salvage/offGridSalvage");
const { createSalvageWork } = require("../src/_secondary/playerCorporations/salvage/salvageWork");
const { createAutoCorpFits } = require("../src/_secondary/playerCorporations/careers/autoCorpFits");
const { createRandom } = require("../src/_secondary/playerCorporations/playerCorpRecruitment");

const CORP = 98000001;
const MEMBER = 2129000110;
const SYSTEM = 30000146;
const SALVAGER_I = 25861;
const SALVAGING = 25863;
const TACKLE_I = 25902;
const BANTAM = 582;

const TYPE_ATTRIBUTES = {
  [SALVAGER_I]: { 902: 5, 73: 10000, 183: SALVAGING },
  [TACKLE_I]: { 902: 10 },
};
const typeAttributes = (typeID) => TYPE_ATTRIBUTES[typeID] || {};

function world({ sessions = 0, chance = 55, scene = true } = {}) {
  const wrecks = new Map();
  const items = new Map();
  const calls = { custody: [], deposits: [], destroyed: [], cascaded: [], moved: [], released: [] };
  const addWreck = (wreck, rows = []) => {
    wrecks.set(wreck.wreckID, { systemID: SYSTEM, corporationID: CORP, lootRightCorpID: CORP, createdAtMs: 1000, expiresAtMs: 9e15, position: { x: 0, y: 0, z: 0 }, ...wreck });
    items.set(wreck.wreckID, rows);
  };
  const receipts = new Map();
  // playerCorpHome.dropToHangar: a wreck row's loot (one entry, keyed by its
  // own idempotency key) or the salvaged materials (a grant keyed per wreck).
  const home = {
    dropToHangar(request) {
      const wreckEntry = request.items.find((entry) => entry.wreckItemID);
      if (wreckEntry) {
        assert.equal(request.items.length, 1);
        assert.equal(request.key, wreckEntry.idempotencyKey, "the drop key is the custody key");
        calls.custody.push({ ...request, wreckID: wreckEntry.wreckID, wreckItemID: wreckEntry.wreckItemID, idempotencyKey: wreckEntry.idempotencyKey });
        const rows = items.get(wreckEntry.wreckID) || [];
        items.set(wreckEntry.wreckID, rows.filter((row) => row.wreckItemID !== wreckEntry.wreckItemID));
        return { success: true, data: {} };
      }
      const previous = receipts.get(request.key);
      if (previous) {
        return JSON.stringify(previous) === JSON.stringify(request.items)
          ? { success: true, data: { duplicate: true } }
          : { success: false, ambiguous: true, errorMsg: "IDEMPOTENCY_RECEIPT_MISMATCH" };
      }
      receipts.set(request.key, request.items);
      calls.deposits.push(request);
      return { success: true, data: {} };
    },
    releaseReceipt(key, corporationID) {
      calls.released.push(key);
      assert.equal(corporationID, CORP, "the drop record of that corp goes too");
      receipts.delete(key);
    },
  };
  const sceneObj = { sessions: new Map(Array.from({ length: sessions }, (_, i) => [i, {}])) };
  const offGrid = createOffGridSalvage({
    bookmarks: {
      markDone({ corporationID, bookmarkIDs }) {
        calls.moved.push({ corporationID, bookmarkIDs });
        return { success: true, data: { moved: bookmarkIDs.length } };
      },
    },
    wrecks: {
      listNativeWrecks: () => [...wrecks.values()],
      listNativeWreckItemsForWreck: (wreckID) => items.get(wreckID) || [],
      destroyNativeWreck(wreckID, options) {
        calls.destroyed.push({ wreckID, options });
        wrecks.delete(wreckID);
        return { success: true };
      },
      removeNativeWreckCascade(wreckID) {
        calls.cascaded.push(wreckID);
        wrecks.delete(wreckID);
        return { success: true };
      },
    },
    getScene: () => (scene ? sceneObj : null),
    salvager: {
      buildSalvageChanceSnapshot: (wreck, bonus) => ({ chancePercent: typeof chance === "function" ? chance(wreck, bonus) : chance }),
      buildSalvageRewardEntries: (wreck, { callbacks }) => [{ itemType: 25598, quantity: 1 + Math.floor(callbacks.random() * 3) }],
    },
    home,
    createRandom,
  });
  return { offGrid, addWreck, wrecks, items, calls };
}

const BOOKMARK = { bookmarkID: 900000010, locationID: SYSTEM, x: 0, y: 0, z: 0, memo: "Gurista Hideaway" };

test("the access bonus is the salvager's 902 times Salvaging, plus rigs", () => {
  assert.equal(salvageAccessBonus({ moduleTypeID: SALVAGER_I, salvagingLevel: 5, typeAttributes }), 25);
  assert.equal(salvageAccessBonus({ moduleTypeID: SALVAGER_I, salvagingLevel: 3, extraTypeIDs: [TACKLE_I, TACKLE_I], typeAttributes }), 35);
  assert.equal(salvageAccessBonus({ moduleTypeID: SALVAGER_I, salvagingLevel: 0, typeAttributes }), 0);
});

test("a site's corp wrecks are looted to the corp hangar, salvaged, removed, and the bookmark moves", () => {
  const { offGrid, addWreck, wrecks, calls } = world();
  addWreck({ wreckID: 980350000001 }, [{ wreckItemID: 1, typeID: 34, quantity: 100 }, { wreckItemID: 2, typeID: 1000, quantity: 1, singleton: 2 }]);
  addWreck({ wreckID: 980350000002, position: { x: 50_000, y: 0, z: 0 } });
  // Another corp's wreck, and one far off the site: both left alone.
  addWreck({ wreckID: 980350000003, corporationID: 98000002, lootRightCorpID: 98000002 });
  addWreck({ wreckID: 980350000004, position: { x: 10_000_000, y: 0, z: 0 } });

  const done = offGrid.salvageSite({ corporationID: CORP, characterID: MEMBER, bookmark: BOOKMARK, accessBonusPercent: 25 });
  assert.equal(done.success, true);
  assert.deepEqual(done.data.wrecks.map((wreck) => wreck.wreckID), [980350000001, 980350000002]);
  assert.ok(done.data.wrecks.every((wreck) => wreck.salvaged && wreck.cycles >= 1));
  // Loot goes through custody, keyed per wreck row, acting as the corp.
  assert.deepEqual(calls.custody.map((call) => [call.wreckItemID, call.actorID, call.division, call.idempotencyKey]), [
    [1, CORP, 1, "dc-salvage:980350000001:1000:1"],
    [2, CORP, 1, "dc-salvage:980350000001:1000:2"],
  ]);
  assert.equal(calls.deposits.length, 2);
  assert.ok(calls.deposits.every((deposit) => deposit.division === 1 && deposit.corporationID === CORP));
  // The scene is loaded: destroyNativeWreck with it, never a bare call.
  assert.deepEqual(calls.destroyed.map((call) => call.wreckID), [980350000001, 980350000002]);
  assert.ok(calls.destroyed.every((call) => call.options.scene && call.options.broadcast === true));
  assert.deepEqual([...wrecks.keys()].sort(), [980350000003, 980350000004]);
  assert.deepEqual(calls.moved, [{ corporationID: CORP, bookmarkIDs: [BOOKMARK.bookmarkID] }]);
  assert.equal(calls.released.length, 2);
  // Both the wreck loot and the salvaged materials go to the office closest to the bookmark's system.
  assert.ok(calls.custody.every((call) => call.nearSystemID === SYSTEM));
  assert.ok(calls.deposits.every((deposit) => deposit.nearSystemID === SYSTEM));
});

test("with no scene loaded the wreck rows are removed without loading one", () => {
  const { offGrid, addWreck, calls } = world({ scene: false });
  addWreck({ wreckID: 980350000001 });
  const done = offGrid.salvageSite({ corporationID: CORP, characterID: MEMBER, bookmark: BOOKMARK, accessBonusPercent: 25 });
  assert.equal(done.success, true);
  assert.deepEqual(calls.cascaded, [980350000001]);
  assert.equal(calls.destroyed.length, 0);
});

test("a player in the system leaves the site for on-grid salvage", () => {
  const { offGrid, addWreck, calls } = world({ sessions: 1 });
  addWreck({ wreckID: 980350000001 }, [{ wreckItemID: 1, typeID: 34, quantity: 1 }]);
  const done = offGrid.salvageSite({ corporationID: CORP, characterID: MEMBER, bookmark: BOOKMARK, accessBonusPercent: 25 });
  assert.equal(done.errorMsg, "SALVAGE_PLAYER_IN_SYSTEM");
  assert.equal(calls.custody.length + calls.deposits.length + calls.moved.length, 0);
});

test("a wreck that can't be salvaged is looted and left; the bookmark still moves", () => {
  const { offGrid, addWreck, wrecks, calls } = world({ chance: 0 });
  addWreck({ wreckID: 980350000001 }, [{ wreckItemID: 1, typeID: 34, quantity: 1 }]);
  const done = offGrid.salvageSite({ corporationID: CORP, characterID: MEMBER, bookmark: BOOKMARK, accessBonusPercent: 0 });
  assert.equal(done.success, true);
  assert.equal(done.data.wrecks[0].salvaged, false);
  assert.equal(calls.custody.length, 1);
  assert.equal(calls.deposits.length, 0);
  assert.ok(wrecks.has(980350000001));
  assert.equal(calls.moved.length, 1);
});

test("a low chance gives up after the cycle cap", () => {
  const { offGrid, addWreck } = world({ chance: 0.000001 });
  addWreck({ wreckID: 980350000001 });
  const done = offGrid.salvageSite({ corporationID: CORP, characterID: MEMBER, bookmark: BOOKMARK, accessBonusPercent: 0 });
  assert.equal(done.data.wrecks[0].cycles, MAX_CYCLES_PER_WRECK);
  assert.equal(done.data.wrecks[0].salvaged, false);
});

test("a wreck's salvage rolls the same on a retry, so its receipt matches", () => {
  const { offGrid, addWreck, calls } = world();
  const wreck = { wreckID: 980350000001 };
  addWreck(wreck);
  const first = offGrid.salvageSite({ corporationID: CORP, characterID: MEMBER, bookmark: BOOKMARK, accessBonusPercent: 25 });
  // As if the removal had never happened: the same wreck comes back.
  addWreck(wreck);
  const again = offGrid.salvageSite({ corporationID: CORP, characterID: MEMBER, bookmark: BOOKMARK, accessBonusPercent: 25 });
  assert.equal(again.success, true);
  assert.deepEqual(again.data.rewards, first.data.rewards);
  assert.deepEqual(again.data.wrecks, first.data.wrecks);
  assert.equal(calls.deposits[0].key, "dc-salvage:980350000001:1000");
});

test("a reused wreck ID after a reboot gets its own keys", () => {
  const { offGrid, addWreck, calls } = world();
  addWreck({ wreckID: 980350000001, createdAtMs: 1000 });
  offGrid.salvageSite({ corporationID: CORP, characterID: MEMBER, bookmark: BOOKMARK, accessBonusPercent: 25 });
  addWreck({ wreckID: 980350000001, createdAtMs: 5000 });
  offGrid.salvageSite({ corporationID: CORP, characterID: MEMBER, bookmark: BOOKMARK, accessBonusPercent: 25 });
  assert.deepEqual(calls.deposits.map((deposit) => deposit.key), ["dc-salvage:980350000001:1000", "dc-salvage:980350000001:5000"]);
});

test("expired wrecks are skipped", () => {
  const { offGrid, addWreck } = world();
  addWreck({ wreckID: 980350000001, expiresAtMs: 1 });
  const done = offGrid.salvageSite({ corporationID: CORP, characterID: MEMBER, bookmark: BOOKMARK, accessBonusPercent: 25 });
  assert.equal(done.success, true);
  assert.equal(done.data.wrecks.length, 0);
});

// ---- salvage work ----

function fitsWith(fittings) {
  return createAutoCorpFits({
    getOwnerFittings: () => Object.fromEntries(fittings.map((fit) => [fit.fittingID, fit])),
    resolveItem: (typeID) => ({ [SALVAGER_I]: { name: "Salvager I", categoryID: 7 }, [TACKLE_I]: { name: "Large Salvage Tackle I", categoryID: 7 }, 3634: { name: "Medium Shield Extender I", categoryID: 7 } })[typeID] || null,
    typeAttributes,
    refreshMs: 0,
  });
}

const CORMORANT = 16238;
const SALVAGE_FIT = {
  fittingID: 2,
  name: "[Auto Corp] Salvager 1 Cormorant",
  shipTypeID: CORMORANT,
  fitData: [[SALVAGER_I, 27, 1], [SALVAGER_I, 28, 1], [TACKLE_I, 92, 1], [TACKLE_I, 93, 1]],
};
const LOGI_FIT = { fittingID: 3, name: "[Auto Corp] Fleet Logistics 1", shipTypeID: BANTAM, fitData: [[3634, 19, 1]] };

test("a Salvager step fit reads as a step of the Salvager sub occupation", () => {
  const fits = fitsWith([SALVAGE_FIT, LOGI_FIT]);
  assert.deepEqual(fits.stepFits(CORP).map((entry) => [entry.name, entry.parsed.key, entry.parsed.step]), [
    ["[Auto Corp] Salvager 1 Cormorant", "salvage", 1],
    ["[Auto Corp] Fleet Logistics 1", "logistics", 1],
  ]);
  assert.deepEqual(fits.describe(CORP, 2).modules, ["Salvager I x2", "Large Salvage Tackle I x2"]);
});

// The Salvager 1 step as playerCorporations/careers/corpLadders builds it: fitted when a
// Salvager 1 fit is saved, else closed.
function laddersWith(fittings) {
  const saved = fittings.find((fit) => /Salvager 1/.test(fit.name));
  const rung = {
    index: 0, step: 1, rungID: "salvage_1", branchID: "salvage", label: "Salvager 1 Cormorant",
    hullTypeID: CORMORANT, hullName: "Cormorant",
    fit: saved ? { fittingID: saved.fittingID, name: saved.name } : null,
    closed: saved ? null : { reason: "NO_FIT", detail: "[Auto Corp] Salvager 1" },
  };
  return { getBranchLadder: (branchID) => (branchID === "salvage" ? [rung] : []) };
}

function work({ fittings = [SALVAGE_FIT], level = 3, queue = [BOOKMARK], site, areaSystems } = {}) {
  const runs = [];
  const salvageWork = createSalvageWork({
    fits: fitsWith(fittings),
    ladders: laddersWith(fittings),
    bookmarks: { listToSalvage: () => queue },
    offGrid: {
      salvageSite(request) {
        runs.push(request);
        return site ? site(request) : { success: true, data: { systemID: SYSTEM, wrecks: [{ wreckID: 1, salvaged: true }, { wreckID: 2, salvaged: false }], loot: [], rewards: [] } };
      },
    },
    typeAttributes,
    skillLevel: (characterID, typeID) => (typeID === SALVAGING ? level : 0),
    systemName: () => "Ikuchi",
    ...(areaSystems ? { areaSystems } : {}),
  });
  return { salvageWork, runs };
}

// A logistics pilot: its logi Bantam and its salvage Cormorant.
const member = {
  characterID: MEMBER,
  corporationID: CORP,
  hangar: [
    { hullID: "1", typeID: BANTAM, name: "Bantam" },
    { hullID: "2", typeID: CORMORANT, name: "Cormorant", branchID: "salvage", rungID: "salvage_1" },
  ],
};

test("a logistics member salvages the oldest To Salvage site with its fit's bonus", () => {
  const later = { ...BOOKMARK, bookmarkID: 900000020 };
  const { salvageWork, runs } = work({ queue: [later, BOOKMARK] });
  const done = salvageWork.run({ member });
  assert.equal(done.worked, true);
  assert.match(done.note, /salvaged 1 of 2 wrecks at Gurista Hideaway in Ikuchi/);
  assert.equal(runs[0].bookmark.bookmarkID, BOOKMARK.bookmarkID);
  // Salvager I (5) x Salvaging 3 + two Large Salvage Tackle I (10 each).
  assert.equal(runs[0].units[0].accessBonusPercent, 35);
});

test("salvage work waits for a fit, a salvager, the skill and a bookmark", () => {
  assert.match(work({ fittings: [LOGI_FIT] }).salvageWork.run({ member }).note, /no saved \[Auto Corp\] Salvager 1 fit/);
  const noSalvager = { ...SALVAGE_FIT, fitData: [[TACKLE_I, 92, 1]] };
  assert.match(work({ fittings: [noSalvager] }).salvageWork.run({ member }).note, /has no salvager/);
  assert.match(work({ level: 0 }).salvageWork.run({ member }).note, /not trained in Salvaging/);
  assert.match(work({ queue: [] }).salvageWork.run({ member }).note, /nothing in To Salvage/);
  assert.match(work().salvageWork.run({ member: { ...member, hangar: member.hangar.slice(0, 1) } }).note, /no salvage ship yet/);
});

test("a salvager takes only To Salvage sites in its base's area (step 5)", () => {
  const near = { ...BOOKMARK, bookmarkID: 900000030, locationID: 30000147 };
  const far = { ...BOOKMARK, bookmarkID: 900000005, locationID: 30009999 };
  // The far site is the oldest, but not in the area: the near one is worked.
  const area = () => [{ systemID: SYSTEM, jumps: 0 }, { systemID: 30000147, jumps: 1 }];
  const { salvageWork, runs } = work({ queue: [near, far], areaSystems: area });
  const done = salvageWork.run({ member });
  assert.equal(done.worked, true);
  assert.deepEqual(runs.map((run) => run.bookmark.bookmarkID), [900000030]);
  // Only sites outside the area: nothing to do, and none is worked.
  const outside = work({ queue: [far], areaSystems: area });
  const idle = outside.salvageWork.run({ member });
  assert.equal(idle.worked, false);
  assert.equal(idle.note, "nothing in To Salvage inside its base's radius");
  assert.equal(outside.runs.length, 0);
  // No area (no placement): any site, as before.
  const open = work({ queue: [far], areaSystems: () => null });
  assert.equal(open.salvageWork.run({ member }).worked, true);
  assert.equal(open.runs[0].bookmark.bookmarkID, 900000005);
});

test("a site with a player in its system is skipped for the next one", () => {
  const second = { ...BOOKMARK, bookmarkID: 900000020, locationID: 30000147 };
  const { salvageWork, runs } = work({
    queue: [BOOKMARK, second],
    site: (request) => (request.bookmark.locationID === SYSTEM
      ? { success: false, errorMsg: "SALVAGE_PLAYER_IN_SYSTEM" }
      : { success: true, data: { systemID: 30000147, wrecks: [], loot: [], rewards: [] } }),
  });
  const done = salvageWork.run({ member });
  assert.equal(runs.length, 2);
  assert.match(done.note, /found no wrecks left/);
});

test("empty sites are cleared in passing; the window works the first site with wrecks", () => {
  const empty1 = { ...BOOKMARK, bookmarkID: 900000001, memo: "Pithi wreck" };
  const empty2 = { ...BOOKMARK, bookmarkID: 900000002, memo: "Pithi wreck" };
  const live = { ...BOOKMARK, bookmarkID: 900000012 };
  const { salvageWork, runs } = work({
    queue: [live, empty2, empty1],
    site: (request) => ({ success: true, data: { systemID: SYSTEM, wrecks: request.bookmark.bookmarkID === 900000012 ? [{ wreckID: 1, salvaged: true }] : [], loot: [], rewards: [] } }),
  });
  const done = salvageWork.run({ member });
  assert.deepEqual(runs.map((run) => run.bookmark.bookmarkID), [900000001, 900000002, 900000012]);
  assert.match(done.note, /salvaged 1 of 1 wrecks at Gurista Hideaway in Ikuchi \(and cleared 2 empty sites\)/);
  assert.equal(done.systemID, SYSTEM);
});

test("a queue of only empty sites is cleared in one window", () => {
  const { salvageWork, runs } = work({
    queue: [BOOKMARK, { ...BOOKMARK, bookmarkID: 900000020 }],
    site: () => ({ success: true, data: { systemID: SYSTEM, wrecks: [], loot: [], rewards: [] } }),
  });
  const done = salvageWork.run({ member });
  assert.equal(runs.length, 2);
  assert.match(done.note, /found no wrecks left at 2 To Salvage sites/);
});
