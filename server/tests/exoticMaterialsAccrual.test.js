"use strict";
// #261/#262 exotic-material accrual: X1/X2 rates, caps, online-only time,
// exactly-once lot receipts, and refusal handling. No reference data needed:
// the catalog resolves names through an injected table.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");
const employers = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const exoticCatalog = require("../src/_secondary/exoticMaterials/exoticCatalog");
const policy = require("../src/_secondary/exoticMaterials/exoticPolicy");
const { createExoticAccrual } = require("../src/_secondary/exoticMaterials/exoticAccrual");

const HOUR = 3_600_000;
const empire = employers.EMPLOYERS.find(e => !e.pirate);
const guristas = employers.EMPLOYERS.find(e => e.pirate && e.factionID === 500010);

function fakeCatalog() {
  const ids = new Map();
  exoticCatalog.DATACORES.forEach((name, index) => ids.set(name, 9000 + index));
  exoticCatalog.DECRYPTORS.forEach((row, index) => ids.set(row.name, 9100 + index));
  for (const row of exoticCatalog.PIRATE_FACTIONS) ids.set(row.ingredient, row.expectedTypeID);
  for (const row of exoticCatalog.RELIC_LOOT) ids.set(row.name, row.expectedTypeID);
  return exoticCatalog.createExoticCatalog({ resolveName: name => ids.get(name) || 0 });
}

function harness({ authorized = true } = {}) {
  const cache = new Map();
  const disk = new Map(), dirty = new Set();
  let failFlush = false, failPending = false, allow = authorized;
  const copy = value => value == null ? value : structuredClone(value);
  const options = {
    read: id => {
      if (cache.has(id)) return copy(cache.get(id));
      if (id.lastIndexOf("/") > 0) return null; // a row miss; only group roots list children
      const children = [...cache].filter(([k]) => k.startsWith(`${id}/`));
      return children.length ? Object.fromEntries(children.map(([k, v]) => [k.slice(id.length + 1), copy(v)])) : null;
    },
    write: (id, value) => { cache.set(id, copy(value)); dirty.add(id); return true; },
    remove: id => { cache.delete(id); dirty.add(id); return true; },
    flush: () => {
      if (failFlush && [...dirty].some(id => id.includes(failFlush))) { failFlush = false; throw Error("disk unavailable"); }
      if (failPending && [...dirty].some(id => id.includes(failPending))) {
        failPending = false; throw require("../src/_secondary/persistencePending").pendingError({ pending: true }, "DEPLOYMENT_STOCK_FENCE_PENDING");
      }
      for (const id of dirty) { if (cache.has(id)) disk.set(id, copy(cache.get(id))); else disk.delete(id); }
      dirty.clear();
    },
    authorize: (employer, station) => allow && ((employer.corporationID === empire.corporationID && station === 10) ||
      (employer.corporationID === guristas.corporationID && (station === 20 || station === 30))),
  };
  const catalog = fakeCatalog();
  const h = {
    catalog, cache,
    pool: createFactionResources(options),
    pilots: 1000,
    weights: lane => {
      if (lane === "datacore") return { weights: new Map([[9000, 1], [9010, 1]]), lotFloor: 4 };
      if (lane === "decryptor") return { weights: new Map(catalog.decryptors.map(row => [row.typeID, 1])), lotFloor: 1 };
      if (lane === "ownIngredient") return { weights: new Map([[83469, 1]]), lotFloor: 160 };
      return { weights: new Map([[25594, 2], [25592, 1]]), lotFloor: 13 };
    },
    failures: [],
    setAuthorized: value => { allow = value; },
    failFlush: value => { failFlush = value; },
    failFlushPending: value => { failPending = value; },
    restart() { cache.clear(); dirty.clear(); for (const [id, row] of disk) cache.set(id, copy(row)); h.pool = createFactionResources(options); h.accrual = build(); },
  };
  function build() {
    return createExoticAccrual({ pool: h.pool, catalog, datacoreMultiplier: () => h.multiplier,
      factions: () => [{ factionID: empire.factionID, pirate: false }, { factionID: guristas.factionID, pirate: true }],
      roster: () => h.pilots,
      demand: (_factionID, lane) => h.weights(lane),
      sourceBase: factionID => factionID === empire.factionID
        ? { stationID: 10, corporationID: empire.corporationID } : { stationID: 20, corporationID: guristas.corporationID },
      employerAt: factionID => factionID === empire.factionID ? empire.corporationID : guristas.corporationID,
      onFailure: (item, error) => h.failures.push({ item, error: error.message }),
    });
  }
  h.accrual = build();
  return h;
}

function runOnlineHours(h, hours, startOnlineMs = 0, startNowMs = 1_000_000) {
  for (let hour = 1; hour <= hours; hour += 1) h.accrual.review(startOnlineMs + hour * HOUR, startNowMs + hour * HOUR);
}
const lots = (h, prefix) => h.pool.listReceipts().filter(r => String(r.token).startsWith(prefix));
const sum = items => items.reduce((total, item) => total + item.quantity, 0);

test("#275/#253 rates: 80 datacores/day (10x), 1 decryptor per 6 days, 24 own NET/day for a reference pirate", () => {
  // Owner, 6 Oct 2026: triple only the datacore lane; 8 Nov 2026 (#253): 6x; 6 Dec 2026 (MINING-REACH r2): 10x. The configured multiplier is tested in datacoreSupplyMultiplier.test.js.
  assert.equal(policy.DATACORE_VERIFICATION_MULTIPLIER, 10);
  assert.equal(policy.dailyRate("datacore", { pilots: 1000 }), 80);
  assert.equal(policy.dailyRate("decryptor", { pilots: 1000 }), 1 / 6);
  assert.equal(policy.dailyRate("ownIngredient", { pilots: 1000, pirate: true }), 24);
  assert.equal(policy.dailyRate("ownIngredient", { pilots: 1000, pirate: false }), 0, "empires have no own-ingredient consumer");
  // Size scaling: zero without a roster, clamp(sqrt(n/1000), 0.25, 2) otherwise.
  assert.equal(policy.sizeFactor(0), 0);
  assert.equal(policy.sizeFactor(250), 0.5);
  assert.equal(policy.sizeFactor(10), 0.25);
  assert.equal(policy.sizeFactor(100_000), 2);
  assert.equal(policy.dailyRate("datacore", { pilots: 250 }), 40);
});

test("caps are 28 online days of rate or one indivisible lot, and full lanes discard instead of banking", () => {
  assert.equal(policy.laneCap("datacore", { pilots: 1000 }), 2240);
  assert.equal(policy.laneCap("decryptor", { pilots: 1000 }), 5);
  assert.equal(policy.laneCap("ownIngredient", { pilots: 1000, pirate: true, lotFloor: 160 }), 672);
  assert.equal(policy.laneCap("ownIngredient", { pilots: 10, pirate: true, lotFloor: 160 }), 168);
  assert.equal(policy.laneCap("ownIngredient", { pilots: 10, pirate: false, lotFloor: 160 }), 0);
  const full = policy.advance({ progress: 0.9, elapsedMs: HOUR, rate: 8, cap: 224, held: 224 });
  assert.deepEqual([full.units, full.progress, full.reason], [0, 0, "CAP_FULL"]);
  const reaching = policy.advance({ progress: 0, elapsedMs: HOUR, rate: 240, cap: 224, held: 220 });
  assert.deepEqual([reaching.units, reaching.progress, reaching.reason], [4, 0, "CAP_REACHED"]);
  const idle = policy.advance({ progress: 0.7, elapsedMs: HOUR, rate: 8, cap: 224, held: 0, hasDemand: false });
  assert.deepEqual([idle.units, idle.progress, idle.reason], [0, 0, "NO_CONSUMER"]);
  const lump = policy.advance({ progress: 0, elapsedMs: 24 * HOUR, rate: 24, cap: 672, held: 0 });
  assert.equal(lump.units, 1, "one review never pays more than an hour of online time");
});

test("#253 the engine follows the configured multiplier at each review: 3 -> 24 a day, 10 -> 80 a day, invalid -> 80 (default 10)", () => {
  for (const [multiplier, expected] of [[3, 24], [10, 80], [0, 80], [undefined, 80]]) {
    const h = harness();
    h.multiplier = multiplier;
    h.accrual.review(0, 1_000_000);
    runOnlineHours(h, 24);
    assert.equal(sum(lots(h, `exotic:${empire.factionID}:datacore:`).flatMap(r => r.items)), expected, "multiplier " + multiplier);
  }
});

test("a reference faction accrues 80 datacores (10x) and a pirate 24 own NET per online day, as receipted lots", () => {
  const h = harness();
  h.accrual.review(0, 1_000_000); // starts clocks empty: no retrospective allocation
  assert.equal(lots(h, "exotic:").length, 0);
  runOnlineHours(h, 24);
  const datacores = lots(h, `exotic:${empire.factionID}:datacore:`);
  const total = sum(datacores.flatMap(r => r.items));
  // #275 owner decision above; hourly fractions now credit exactly 80 (MINING-REACH r2, 10x).
  assert.equal(total, 80, `datacores credited ${total}`);
  assert.ok(datacores.every(r => r.stationID === 10 && r.authority === "exotic-generation"));
  assert.equal(new Set(datacores.map(r => r.token)).size, datacores.length, "one token per lot");
  const nets = lots(h, `exotic:${guristas.factionID}:ownIngredient:`);
  assert.equal(sum(nets.flatMap(r => r.items)), 24);
  assert.ok(nets.every(r => r.items.every(i => i.typeID === 83469) && r.stationID === 20), "own NET, own base");
  assert.equal(lots(h, `exotic:${empire.factionID}:ownIngredient:`).length, 0, "empires get no NET");
  assert.equal(h.pool.available(guristas.factionID, 83469, 20), 24);
  assert.equal(h.pool.available(guristas.factionID, 83469, 10), 0, "nothing is credited away from the source base");
  // Decryptors: one per six online days.
  runOnlineHours(h, 24 * 11, 24 * HOUR, 1_000_000 + 24 * HOUR);
  const decryptors = sum(lots(h, `exotic:${empire.factionID}:decryptor:`).flatMap(r => r.items));
  assert.equal(decryptors, 2, "12 online days -> 2 decryptors");
});

test("wall-clock downtime pays nothing: only online time advances a lane", () => {
  const h = harness();
  h.accrual.review(0, 0);
  // A week of wall time passes while the server is offline; online time moves 10 minutes.
  h.accrual.review(10 * 60_000, 7 * 24 * HOUR);
  const credited = sum(lots(h, "exotic:").flatMap(r => r.items));
  assert.ok(credited <= 1, `credited ${credited}`);
  // A rolled-back store clock is re-baselined rather than paid.
  h.accrual.review(5 * 60_000, 7 * 24 * HOUR + 1);
  assert.equal(h.pool.readExoticSource(`${empire.factionID}:datacore`).lastReason, "CLOCK_REBASED");
});

test("caps hold: a full lane stops generating and the potential is discarded", () => {
  const h = harness();
  h.pilots = 10; // pirate NET cap = max(160 lot, ceil(24*0.25*28)=168)
  h.accrual.review(0, 0);
  runOnlineHours(h, 24 * 40);
  const held = h.pool.available(guristas.factionID, 83469);
  assert.equal(held, 168, "stops exactly at the cap");
  const row = h.pool.readExoticSource(`${guristas.factionID}:ownIngredient`);
  assert.equal(row.lastReason, "CAP_FULL");
  assert.ok(row.discarded > 0);
  assert.equal(row.progress, 0, "no backlog is banked");
});

test("lot credits are exactly-once across a lost flush reply and a restart", () => {
  const h = harness();
  h.accrual.review(0, 0);
  runOnlineHours(h, 3);
  const before = sum(lots(h, `exotic:${guristas.factionID}:ownIngredient:`).flatMap(r => r.items));
  const row = h.pool.readExoticSource(`${guristas.factionID}:ownIngredient`);
  // A restart restores the last flushed state; reviewing the same online hour again
  // replays the same serial and token, never a second credit.
  h.restart();
  h.accrual.review(3 * HOUR, 3 * HOUR);
  const after = sum(lots(h, `exotic:${guristas.factionID}:ownIngredient:`).flatMap(r => r.items));
  assert.equal(after, before);
  assert.equal(h.pool.readExoticSource(`${guristas.factionID}:ownIngredient`).serial, row.serial);
  // A fence that fails after staging keeps the lot and its row together; the
  // next review neither re-credits nor rolls the serial back.
  h.failFlush(`${guristas.factionID}:ownIngredient`); // the reply to this one lot's fence is lost
  h.accrual.review(4 * HOUR, 4 * HOUR);
  const staged = h.pool.readExoticSource(`${guristas.factionID}:ownIngredient`);
  assert.equal(staged.serial, row.serial + 1);
  assert.equal(staged.lastToken, `exotic:${guristas.factionID}:ownIngredient:${row.serial + 1}`);
  h.accrual.review(4 * HOUR + 10 * 60_000, 4 * HOUR + 10 * 60_000);
  const unique = lots(h, `exotic:${guristas.factionID}:ownIngredient:`).map(r => r.token);
  assert.equal(new Set(unique).size, unique.length);
  row.serial = h.pool.readExoticSource(`${guristas.factionID}:ownIngredient`).serial;
  // A token found with different contents is quarantined, never re-rolled.
  h.pool.credit({ corporationID: guristas.corporationID, stationID: 20, token: `exotic:${guristas.factionID}:ownIngredient:${row.serial + 1}`,
    items: [{ typeID: 1, quantity: 1 }] });
  h.accrual.review(6 * HOUR, 6 * HOUR);
  const quarantined = h.pool.readExoticSource(`${guristas.factionID}:ownIngredient`);
  assert.equal(quarantined.lastReason, "QUARANTINED");
  assert.equal(quarantined.serial, row.serial);
  h.accrual.review(7 * HOUR, 7 * HOUR);
  assert.equal(h.pool.readExoticSource(`${guristas.factionID}:ownIngredient`).serial, row.serial, "lane stays stopped");
  assert.ok(h.failures.some(f => f.error === "FACTION_TOKEN_COLLISION"));
});

test("an unauthorized base refuses the lot without a later catch-up lump", () => {
  const h = harness();
  h.accrual.review(0, 0);
  h.setAuthorized(false);
  runOnlineHours(h, 12);
  assert.equal(lots(h, "exotic:").length, 0);
  assert.equal(h.pool.readExoticSource(`${guristas.factionID}:ownIngredient`).lastReason, "CREDIT_REFUSED");
  h.setAuthorized(true);
  runOnlineHours(h, 1, 12 * HOUR, 12 * HOUR);
  const credited = sum(lots(h, `exotic:${guristas.factionID}:ownIngredient:`).flatMap(r => r.items));
  assert.equal(credited, 1, "one online hour after re-authorization pays one hour, not thirteen");
});

test("lanes without consumers or a roster stay at zero", () => {
  const h = harness();
  h.weights = () => ({ weights: new Map(), lotFloor: 1 });
  h.accrual.review(0, 0);
  runOnlineHours(h, 48);
  assert.equal(lots(h, "exotic:").length, 0);
  const h2 = harness();
  h2.pilots = 0;
  h2.accrual.review(0, 0);
  runOnlineHours(h2, 48);
  assert.equal(lots(h2, "exotic:").length, 0);
});

test("relic loot accrues only the two orphaned rig salvage types, weighted by use", () => {
  const h = harness();
  h.accrual.review(0, 0);
  runOnlineHours(h, 24 * 3);
  const loot = lots(h, `exotic:${empire.factionID}:relicLoot:`).flatMap(r => r.items);
  const byType = new Map();
  for (const item of loot) byType.set(item.typeID, (byType.get(item.typeID) || 0) + item.quantity);
  assert.deepEqual([...byType.keys()].sort(), [25592, 25594]);
  // Owner decision 4 Oct 2026: 16 per online day (was a provisional 8 => 24).
  assert.equal(byType.get(25594) + byType.get(25592), 48);
  assert.ok(byType.get(25594) > byType.get(25592));
});

test("owner decision 4 Oct 2026: relic loot accrues 16 per online day at reference size", () => {
  assert.equal(policy.DAILY_RATE.relicLoot, 16);
  assert.equal(policy.dailyRate("relicLoot", { pilots: 1000 }), 16);
  assert.equal(policy.dailyRate("relicLoot", { pilots: 250 }), 8, "scaled by faction size like every lane");
  assert.equal(policy.dailyRate("relicLoot", { pilots: 0 }), 0);
  assert.equal(policy.laneCap("relicLoot", { pilots: 1000, lotFloor: 13 }), 16 * 28);
  // Through the real accrual and receipts: one online day pays 16 rig salvage at the source base.
  const h = harness();
  h.accrual.review(0, 0);
  runOnlineHours(h, 24);
  const loot = lots(h, `exotic:${empire.factionID}:relicLoot:`);
  assert.equal(sum(loot.flatMap(r => r.items)), 16);
  assert.ok(loot.every(r => r.stationID === 10));
  assert.equal(h.pool.available(empire.factionID, 25594, 10) + h.pool.available(empire.factionID, 25592, 10), 16);
});

test("the catalog is name-authored, reports unresolved names and never admits a wrong group", () => {
  const catalog = exoticCatalog.createExoticCatalog({
    resolveName: name => name === "Guristas NET Resonator" ? 83469 : name === "Parity Decryptor" ? 7 : 0,
    resolveType: typeID => typeID === 7 ? { groupID: 333 } : { groupID: 334 },
  });
  assert.equal(catalog.pirate(500010).ingredientTypeID, 83469);
  assert.equal(catalog.decryptors.length, 0, "a decryptor name resolving outside group 1304 is refused");
  assert.ok(catalog.problems.some(p => p.name === "Parity Decryptor" && p.reason === "GROUP_MISMATCH"));
  assert.ok(catalog.problems.some(p => p.name === "Datacore - Rocket Science" && p.reason === "TYPE_UNRESOLVED"));
  assert.deepEqual(catalog.pirateHull("Rattlesnake"), { factionID: 500010, hullClass: "battleship", netPerHull: 160 });
  assert.equal(catalog.pirateHull("Caracal"), null);
  assert.equal(exoticCatalog.PIRATE_FACTIONS.reduce((n, f) => n + Object.keys(f.hulls).length, 0), 17, "all 17 pirate hulls map to their own NET");
});

test("a lost source base moves only the future source; credited stock stays put", () => {
  const h = harness();
  let base = 20;
  h.accrual = createExoticAccrual({ pool: h.pool, catalog: h.catalog,
    factions: () => [{ factionID: guristas.factionID, pirate: true }], roster: () => 1000,
    demand: (_f, lane) => h.weights(lane),
    sourceBase: () => ({ stationID: base, corporationID: guristas.corporationID }),
    employerAt: (_f, stationID) => stationID === base ? guristas.corporationID : 0 });
  h.accrual.review(0, 0);
  runOnlineHours(h, 2);
  assert.equal(h.pool.available(guristas.factionID, 83469, 20), 2);
  base = 30; // headquarters moved; the old base is no longer authorized for this faction
  runOnlineHours(h, 1, 2 * HOUR, 2 * HOUR);
  const row = h.pool.readExoticSource(`${guristas.factionID}:ownIngredient`);
  assert.equal(row.stationID, 30);
  assert.equal(row.previousStationID, 20);
  assert.equal(h.pool.available(guristas.factionID, 83469, 20), 2, "old stock is not moved");
});

test("F5 (b31 P3b): a PENDING fence after staging keeps the lot and is not reported as a failure; the next review neither re-credits nor rolls back", () => {
  const h = harness();
  h.accrual.review(0, 0);
  runOnlineHours(h, 3);
  const row = h.pool.readExoticSource(`${guristas.factionID}:ownIngredient`);
  h.failFlushPending(`${guristas.factionID}:ownIngredient`);
  h.accrual.review(4 * HOUR, 4 * HOUR);
  const staged = h.pool.readExoticSource(`${guristas.factionID}:ownIngredient`);
  assert.equal(staged.serial, row.serial + 1, "the lot is committed in the cache");
  assert.equal(h.failures.length, 0, "pending is not a failure (no onFailure, no STALLED)");
  const before = sum(lots(h, `exotic:${guristas.factionID}:ownIngredient:`).flatMap(r => r.items));
  h.accrual.review(4 * HOUR + 10 * 60_000, 4 * HOUR + 10 * 60_000);
  assert.equal(h.pool.readExoticSource(`${guristas.factionID}:ownIngredient`).serial, staged.serial, "no rollback, no second lot");
  assert.equal(sum(lots(h, `exotic:${guristas.factionID}:ownIngredient:`).flatMap(r => r.items)), before);
});
