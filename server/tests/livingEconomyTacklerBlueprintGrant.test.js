"use strict";
require("./helpers/testEnv")({ blueprintOriginalsInUse: true });
const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;

// Owner, 28 Oct 2026 (fights-tackle-refit): a played world's BPO genesis ran
// before the wing tackler fits existed, and genesis replays its frozen bill, so
// its factions never got the Warp Scrambler I, Stasis Webifier I, 125mm Railgun I
// and 1MN Afterburner I originals. They get those once -- only the ones their
// library lists, genesis never granted and they do not already hold -- under a
// receipt of their own, so a restart never grants them again.

const TACKLER = ["Warp Scrambler I Blueprint", "Stasis Webifier I Blueprint", "125mm Railgun I Blueprint",
  "1MN Afterburner I Blueprint"];

function modules(...factions) {
  const authority = require("../src/space/npc/ambientTraffic/livingEconomyBlueprintAuthority");
  return { authority, corporations: factions.map(f => authority.listCorporations().find(row => row.factionName === f)),
    genesis: require("../src/space/npc/ambientTraffic/livingEconomyBlueprintGenesis"),
    industry: require("../src/services/industry/industryRuntimeState"),
    items: require("../src/services/inventory/itemStore") };
}
const originals = (items, id) => Object.values(items.getAllItems())
  .filter(row => Number(row.ownerID) === id && Number(row.singleton) === 1).map(row => Number(row.typeID)).sort();
const isTackler = bp => TACKLER.includes(bp.blueprintName);

// A played world: genesis already ran from the library as it was before.
function oldGenesis({ genesis, industry }, c) {
  const bill = c.blueprints.filter(bp => !isTackler(bp));
  const result = industry.seedBlueprintsForOwner(c.corporationID, c.headquarters.stationID, bill, {
    isCorporation: true, receiptKey: genesis.receiptKeyFor(c.corporationID),
    receiptMetadata: { source: "living-economy-bpo-genesis", revision: 1, blueprints: bill } });
  assert.equal(result.success, true);
}

test("a played world gets only the missing tackler originals, once", { skip }, t => {
  const m = modules("Caldari State", "Guristas Pirates");
  const { authority, corporations, genesis, items } = m;
  t.mock.method(authority, "listCorporations", () => corporations);
  for (const c of corporations) oldGenesis(m, c);
  assert.equal(genesis.runGenesis({ force: true }).granted, 0, "genesis replays its old bill");
  const before = Object.fromEntries(corporations.map(c => [c.corporationID, originals(items, c.corporationID)]));

  const grant = genesis.runTacklerBlueprintGrant({ force: true });
  assert.equal(grant.failures, 0);
  const expected = corporations.reduce((sum, c) => sum + c.blueprints.filter(isTackler).length, 0);
  assert.ok(expected >= 4, `the libraries list tackler originals (${expected})`);
  assert.equal(grant.granted, expected);
  for (const c of corporations) {
    const added = originals(items, c.corporationID);
    const want = [...before[c.corporationID], ...c.blueprints.filter(isTackler).map(bp => Number(bp.blueprintTypeID))].sort();
    assert.deepEqual(added, want, `${c.corporationName} holds its old library plus the tackler originals`);
  }

  const after = Object.fromEntries(corporations.map(c => [c.corporationID, originals(items, c.corporationID)]));
  for (let boot = 0; boot < 2; boot++) {
    genesis.runGenesis({ force: true });
    assert.equal(genesis.runTacklerBlueprintGrant({ force: true }).granted, 0, "a restart grants nothing");
  }
  assert.deepEqual(Object.fromEntries(corporations.map(c => [c.corporationID, originals(items, c.corporationID)])), after);
});

test("a fresh world's genesis already holds them: no grant and no receipt", { skip }, t => {
  const { authority, corporations, genesis, items } = modules("Minmatar Republic");
  t.mock.method(authority, "listCorporations", () => corporations);
  genesis.runGenesis({ force: true });
  const before = originals(items, corporations[0].corporationID);
  assert.equal(genesis.runTacklerBlueprintGrant({ force: true }).granted, 0);
  assert.deepEqual(originals(items, corporations[0].corporationID), before);
  assert.equal(items.getIdempotentGrantReceipt(genesis.tacklerGrantReceiptKeyFor(corporations[0].corporationID)).found, false);
});

test("an original the corporation already holds is not granted again", { skip }, t => {
  const m = modules("Gallente Federation");
  const { authority, corporations: [c], genesis, industry, items } = m;
  t.mock.method(authority, "listCorporations", () => [c]);
  oldGenesis(m, c);
  const scram = c.blueprints.find(bp => bp.blueprintName === "Warp Scrambler I Blueprint");
  assert.ok(scram);
  assert.equal(industry.seedBlueprintForOwner(c.corporationID, c.headquarters.stationID, {
    blueprintTypeID: scram.blueprintTypeID, isCorporation: true, original: true }).success, true);
  const grant = genesis.runTacklerBlueprintGrant({ force: true });
  assert.equal(grant.granted, c.blueprints.filter(isTackler).length - 1);
  assert.equal(originals(items, c.corporationID).filter(typeID => typeID === Number(scram.blueprintTypeID)).length, 1);
});
