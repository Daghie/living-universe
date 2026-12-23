"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const home = require("../src/_secondary/pirateHomeDeposits");

function fixture() {
  let state = { flights: {} }, durable = null, sequence = 0, created = 0, reads = 0, sites = 0;
  const instances = new Map(), persisted = new Map();
  const resolve = name => ({ typeID: name === "Veldspar" ? 1230 : 1227, volume: name === "Veldspar" ? 0.1 : 0.6 });
  const d = { state: () => state, checkpoint: () => { durable = structuredClone(state); },
    template: id => home.template(id, resolve),
    homes: () => home.FACTIONS.map(factionID => ({ factionID, stationID: factionID * 10, systemID: factionID })),
    find: key => instances.get(key),
    create: row => { created++; const instance = { instanceID: ++sequence, lifecycleState: "active", metadata: { generation: row.generation }, row: structuredClone(row) }; instances.set(row.siteKey, instance); return instance; },
    site: (_systemID, instanceID) => (sites++, { instanceID, rocks: [{ itemID: [...instances.values()].find(i => i.instanceID === instanceID).row.siteID,
      miningRemainingQuantity: [...instances.values()].find(i => i.instanceID === instanceID).row.originalQuantity }] }),
    seed(systemID, site) {
      if (!persisted.has(systemID)) persisted.set(systemID, {});
      for (const rock of site.rocks) if (persisted.get(systemID)[rock.itemID]?.siteInstanceID !== site.instanceID)
        persisted.get(systemID)[rock.itemID] = { remainingQuantity: rock.miningRemainingQuantity, siteInstanceID: site.instanceID };
    },
    remaining: systemID => { reads++; return structuredClone(persisted.get(systemID)); },
    complete: instanceID => { [...instances.values()].find(i => i.instanceID === instanceID).lifecycleState = "completed"; },
  };
  const restart = () => { state = structuredClone(durable); return home.createHomeDeposits(d); };
  return { d, update: home.createHomeDeposits(d).update, restart, persisted, instances,
    get state() { return state; }, get created() { return created; }, get reads() { return reads; }, get sites() { return sites; } };
}

test("exactly four finite 20,000 m3 Veldspar slots per faction and two small Isogen backups", () => {
  const f = fixture(); f.update(1000);
  const rows = Object.values(f.state.pirateHomeDeposits.deposits);
  assert.equal(rows.length, 22); assert.equal(f.created, 22); assert.equal(f.reads, 5);
  for (const faction of home.FACTIONS) {
    const veld = rows.filter(row => row.factionID === faction && row.typeID === 1230);
    assert.equal(veld.length, 4); assert.ok(veld.every(row => row.originalQuantity === 200000 && row.volumeM3 === 20000));
  }
  assert.deepEqual(rows.filter(row => row.typeID === 1227).map(row => row.factionID), [500011, 500020]);
  f.update(2000); assert.equal(f.created, 22, "no per-tick regeneration or resource scan"); assert.equal(f.reads, 5);
});

// REPLACES "depletion renews only after 24 ONLINE hours, with no restart or offline accumulation" (owner, 13 Oct 2026:
// real time; time the server was off counts).
test("depletion renews 24 real hours after it was mined out; a restart keeps the deadline and downtime counts", () => {
  const f = fixture(); f.update(1000);
  const row = Object.values(f.state.pirateHomeDeposits.deposits)[0];
  f.persisted.get(row.systemID)[row.siteID].remainingQuantity = 0;
  f.update(61000);
  const stamp = f.state.pirateHomeDeposits.deposits[row.depositID].depletedAtOnlineMs, deadline = stamp + home.RENEWAL_MS;
  assert.equal(stamp, 61000);
  const restored = f.restart();
  restored.update(deadline - 120000);                       // restart mid-wait: the deadline is kept
  assert.equal(f.created, 22);
  assert.equal(f.state.pirateHomeDeposits.deposits[row.depositID].depletedAtOnlineMs, stamp);
  restored.update(deadline - 60000); assert.equal(f.created, 22);
  restored.update(deadline + 30 * 3_600_000);                // a long stop passes the deadline: renewed at the first pass
  assert.equal(f.created, 23);
  assert.equal(f.state.pirateHomeDeposits.deposits[row.depositID].generation, 2);
  assert.equal(f.persisted.get(row.systemID)[row.siteID].remainingQuantity, 200000);
  const again = f.restart(); again.update(deadline + 60 * 3_600_000);
  assert.equal(f.created, 23); assert.equal(f.persisted.get(row.systemID)[row.siteID].remainingQuantity, 200000);
});

test("a ledger saved by the online-clock code loads: a deposit that was waiting is due at once and refilled, not wiped", () => {
  const f = fixture(); f.update(1000);
  const row = Object.values(f.state.pirateHomeDeposits.deposits)[0];
  f.persisted.get(row.systemID)[row.siteID].remainingQuantity = 0;
  f.update(61000);
  row.depletedAtOnlineMs = 3_600_000;                       // an online-time stamp of the earlier code
  f.state.pirateHomeDeposits.onlineMs = 3_700_000;
  const created = f.created;
  const restored = f.restart();
  assert.doesNotThrow(() => restored.update(1_800_000_000_000));
  assert.equal(f.state.pirateHomeDeposits.deposits[row.depositID].generation, 2);
  assert.equal(f.created, created + 1);
  assert.equal(f.persisted.get(row.systemID)[row.siteID].remainingQuantity, 200000);
});

test("a row fault after dungeon creation leaves other slots running and recovers the same instance", () => {
  const f = fixture(), create = f.d.create;
  f.d.create = row => {
    const instance = create(row);
    if (row.depositID === "500010:0") throw Error("stop-after-site-write");
    return instance;
  };
  assert.doesNotThrow(() => f.update(1000));
  assert.equal(f.created, 22);
  assert.equal(f.state.pirateHomeDeposits.deposits["500010:0"].lastError, "stop-after-site-write");
  assert.equal(Object.values(f.state.pirateHomeDeposits.deposits).filter(row => row.entityIDs?.length).length, 21);
  f.d.create = create;
  const resumed = f.restart(); resumed.update(100 * home.RENEWAL_MS);
  assert.equal(f.created, 22);
  assert.equal(Object.values(f.state.pirateHomeDeposits.deposits).length, 22);
});

test("a stop after depletion checkpoint closes the same generation without moving its renewal deadline", () => {
  const f = fixture(); f.update(1000);
  const row = Object.values(f.state.pirateHomeDeposits.deposits)[0], complete = f.d.complete;
  f.persisted.get(row.systemID)[row.siteID].remainingQuantity = 0;
  f.d.complete = () => { throw Error("stop-before-close"); };
  assert.doesNotThrow(() => f.update(61000));
  assert.equal(row.lastError, "stop-before-close");
  f.d.complete = complete;
  const resumed = f.restart(); resumed.update(121000); // REPLACED (13 Oct 2026): a 100-day gap would now count and renew; one minute later keeps the deadline
  const saved = f.state.pirateHomeDeposits.deposits[row.depositID];
  assert.equal(saved.depletedAtOnlineMs, 61000); assert.equal(saved.renewInMs, home.RENEWAL_MS - 60000); // one real minute has passed; 61000 = the real clock at that pass (13 Oct 2026)
  assert.equal(f.instances.get(row.siteKey).lifecycleState, "completed"); assert.equal(f.created, 22);
});

test("native completion must prove depletion and cannot bypass the online renewal delay", () => {
  const f = fixture(); f.update(1000);
  const [row, stillFull] = Object.values(f.state.pirateHomeDeposits.deposits);
  f.persisted.get(row.systemID)[row.siteID].remainingQuantity = 0;
  f.d.complete(row.instanceID); f.d.complete(stillFull.instanceID);
  f.update(61000);
  assert.equal(f.created, 22);
  assert.equal(f.state.pirateHomeDeposits.deposits[row.depositID].renewInMs, home.RENEWAL_MS);
  assert.equal(f.state.pirateHomeDeposits.deposits[stillFull.depositID].lastError, "NATIVE_SITE_UNAVAILABLE");
  assert.equal(f.state.pirateHomeDeposits.deposits[stillFull.depositID].depletedAtOnlineMs, null);
});

test("a stop after renewal intent recreates only that new generation, even with a shared system read", () => {
  const f = fixture(); f.update(1000);
  const row = Object.values(f.state.pirateHomeDeposits.deposits)[1], checkpoint = f.d.checkpoint;
  f.persisted.get(row.systemID)[row.siteID].remainingQuantity = 0;
  f.update(61000);
  f.d.checkpoint = now => {
    checkpoint(now);
    const saved = f.state.pirateHomeDeposits.deposits[row.depositID];
    if (saved.generation === 2 && !saved.instanceID) throw Error("stop-after-renewal-intent");
  };
  for (let minute = 1; minute < 1440; minute++) f.update(61000 + minute * 60000);
  assert.doesNotThrow(() => f.update(61000 + home.RENEWAL_MS));
  assert.equal(row.lastError, "stop-after-renewal-intent");
  assert.equal(f.created, 22);
  f.d.checkpoint = checkpoint;
  f.restart().update(100 * home.RENEWAL_MS);
  assert.equal(f.created, 23); assert.equal(f.persisted.get(row.systemID)[row.siteID].remainingQuantity, 200000);
  assert.equal(f.state.pirateHomeDeposits.deposits[row.depositID].remainingQuantity, 200000);
  f.restart().update(200 * home.RENEWAL_MS); assert.equal(f.created, 23);
});


test("clock updates read saved rocks once per system and missing custody never creates replacement ore", () => {
  const f = fixture(); f.update(1000);
  assert.equal(f.sites, 22);
  f.update(61000);
  assert.equal(f.sites, 22); assert.equal(f.reads, 10);
  const row = Object.values(f.state.pirateHomeDeposits.deposits)[0];
  delete f.persisted.get(row.systemID)[row.siteID];
  f.update(121000);
  assert.equal(f.created, 22); assert.equal(f.sites, 22);
  assert.equal(f.state.pirateHomeDeposits.deposits[row.depositID].lastError, "NATIVE_SITE_UNAVAILABLE");
});

test("an idle online hour marks metadata without any durable flush", () => {
  const f = fixture(); f.update(1000);
  let checkpoints = 0, marks = 0;
  f.d.checkpoint = () => { checkpoints++; };
  f.d.markMeta = () => { marks++; };
  for (let minute = 1; minute <= 60; minute++) f.update(1000 + minute * 60000);
  assert.equal(checkpoints, 0);
  assert.equal(marks, 60);
  assert.equal(f.state.pirateHomeDeposits.onlineMs, 3600000);
  assert.equal(f.created, 22);
});

test("a failed renewal fence retries before any new ore can be created", () => {
  const f = fixture(); f.update(1000);
  const row = Object.values(f.state.pirateHomeDeposits.deposits)[0];
  f.persisted.get(row.systemID)[row.siteID].remainingQuantity = 0;
  f.update(61000);
  // Arrange an already earned deadline on the real clock (13 Oct 2026).
  const due = row.depletedAtOnlineMs + home.RENEWAL_MS;
  const checkpoint = f.d.checkpoint;
  f.d.checkpoint = () => { throw Error("disk-fence-failed"); };
  f.update(due + 60000);
  assert.equal(row.generation, 2); assert.equal(row.checkpointPending, true);
  assert.equal(row.lastError, "disk-fence-failed"); assert.equal(f.created, 22);
  f.update(due + 120000); assert.equal(f.created, 22);
  f.d.checkpoint = checkpoint; f.update(due + 180000);
  assert.equal(f.created, 23); assert.equal(row.lastError, null);
  assert.equal(row.checkpointPending, undefined);
  assert.equal(f.persisted.get(row.systemID)[row.siteID].remainingQuantity, 200000);
  f.restart().update(100 * home.RENEWAL_MS); assert.equal(f.created, 23);
});

test("a bad row cannot hide another slot's depletion, and recovered errors clear during renewal", () => {
  const f = fixture(); f.update(1000);
  const [bad, depleted] = Object.values(f.state.pirateHomeDeposits.deposits), find = f.d.find;
  f.d.find = key => { if (key === bad.siteKey) throw Error("bad-native-row"); return find(key); };
  depleted.lastError = "NATIVE_SITE_UNAVAILABLE";
  f.persisted.get(depleted.systemID)[depleted.siteID].remainingQuantity = 0;
  f.update(61000);
  assert.equal(bad.lastError, "bad-native-row");
  assert.equal(depleted.depletedAtOnlineMs, 61000); // real clock at that pass
  assert.equal(depleted.lastError, null);
  assert.equal(f.instances.get(depleted.siteKey).lifecycleState, "completed");
});

test("a corrupt slot is held for repair without minting ore or interrupting the other rows", () => {
  const f = fixture(); f.update(1000);
  const [bad, good] = Object.values(f.state.pirateHomeDeposits.deposits);
  f.state.pirateHomeDeposits.deposits[bad.depositID] = null;
  f.persisted.get(good.systemID)[good.siteID].remainingQuantity = 0;
  assert.doesNotThrow(() => f.update(61000));
  assert.equal(f.created, 22); assert.equal(f.state.pirateHomeDeposits.deposits[bad.depositID], null);
  assert.equal(f.state.pirateHomeDeposits.slotErrors[bad.depositID], "INVALID_DEPOSIT_ROW");
  assert.equal(good.depletedAtOnlineMs, 61000); // real clock at that pass
});

test("homes discovered after an empty first update in the same runtime create all fixed slots", () => {
  const f = fixture(), native = require("../src/_secondary/pirateHomeDepositRuntime");
  let homeReads = 0;
  const runtime = native.createRuntime({ ...f.d, world: { getStationByID: id => ({ stationID: id, solarSystemID: id / 10 }) },
    api: {
      itemTypeRegistry: { resolveItemByName: name => ({ success: true,
        match: { typeID: name === "Veldspar" ? 1230 : 1227, volume: name === "Veldspar" ? 0.1 : 0.6 } }) },
      livingLowsecCorridors: { forWorld() { homeReads++; return { corridors: home.FACTIONS.map(factionID =>
        ({ pirateFactionID: factionID, homeSystemIDs: [factionID] })) }; } },
      dungeonRuntime: { findInstanceBySiteKey: f.d.find, createInstance(spec) {
        return f.d.create(f.state.pirateHomeDeposits.deposits[spec.metadata.pirateHomeDepositID]);
      } },
      dungeonUniverseSiteService: { listLowsecMiningSites: systemID => [...f.instances.values()]
        .filter(i => i.row.systemID === systemID).map(i => f.d.site(systemID, i.instanceID)) },
      lowsecAnomalyResources: { seed: f.d.seed }, miningRuntimeState: { readPersistedSystemEntities: f.d.remaining },
    } });
  runtime.update(1000); assert.equal(f.created, 0);
  for (const factionID of home.FACTIONS) f.state.flights[factionID] = { pirateMining: {},
    homeFactionID: factionID, operationalBaseStationID: factionID * 10 };
  runtime.update(61000); assert.equal(f.created, 22); assert.equal(homeReads, 2);
  runtime.update(121000); assert.equal(homeReads, 2, "a completed slot roster needs no further world scan");
});

// #430 (b31): this ledger's checkpoint now waits from the shared 250 ms tick budget. A pending answer is a wait:
// no lastError, the slot stays held (checkpointPending), no new ore, and the next pass after it lands finishes once.
test("a pending renewal fence is a wait, not an error: no lastError, no ore until it lands, then once (#430)", () => {
  const f = fixture(); f.update(1000);
  const row = Object.values(f.state.pirateHomeDeposits.deposits)[0];
  f.persisted.get(row.systemID)[row.siteID].remainingQuantity = 0;
  f.update(61000);
  const due = row.depletedAtOnlineMs + home.RENEWAL_MS;
  const checkpoint = f.d.checkpoint;
  f.d.checkpoint = () => { throw Object.assign(Error("PIRATE_HOME_DEPOSIT_CHECKPOINT_PENDING"), { pending: true }); };
  f.update(due + 60000);
  assert.equal(row.checkpointPending, true); assert.equal(f.created, 22);
  assert.ok(!row.lastError, `no lastError: ${row.lastError}`);
  assert.ok(!f.state.pirateHomeDeposits.lastError, `no ledger lastError: ${f.state.pirateHomeDeposits.lastError}`);
  f.d.checkpoint = checkpoint; f.update(due + 120000);
  assert.equal(f.created, 23); assert.equal(row.checkpointPending, undefined); assert.ok(!row.lastError);
});

// 101 MN7: a pruned native site / missing saved rocks used to leave NATIVE_SITE_UNAVAILABLE for the world's life.
// The deposit now settles as depleted after a grace (one warn) and renews through the ordinary 24 h path.
const logger = require("../src/utils/logger");
function stuckRow(f) { f.update(1000); return Object.values(f.state.pirateHomeDeposits.deposits)[0]; }
function runMinutes(f, from, minutes) { for (let m = 1; m <= minutes; m++) f.update(from + m * 60000); return from + minutes * 60000; }

test("101-MN7a a pruned site with unread rocks is settled once and renews; home is available again, one warn", t => {
  const warns = []; t.mock.method(logger, "warn", (...a) => { warns.push(a.join(" ")); });
  const f = fixture(), row = stuckRow(f);
  f.d.complete(row.instanceID);                                   // pruned before its rocks read 0
  let now = runMinutes(f, 1000, 1);
  assert.equal(row.lastError, "NATIVE_SITE_UNAVAILABLE", "first pass still reports it (pinned by the older row)");
  now = runMinutes(f, now, 12);
  assert.equal(row.lastError, null); assert.ok(row.depletedAtOnlineMs !== null && row.renewInMs > 0, "settled as depleted");
  assert.equal(warns.filter(line => line.includes(row.depositID)).length, 1, warns.join("\n"));
  const available = r => Boolean(r.instanceID && !r.lastError && r.remainingQuantity > 0 && r.depletedAtOnlineMs === null); // systems() predicate (a system holds several deposits)
  assert.equal(available(row), false, "not available while renewing");
  now = runMinutes(f, now, 1500);                                 // past the 24 h renewal
  assert.equal(row.generation, 2); assert.equal(f.created, 23);
  assert.equal(row.lastError, null);
  assert.equal(available(row), true, "home available again");
  assert.equal(warns.filter(line => line.includes(row.depositID)).length, 1, "no later warn");
});

test("101-MN7b missing saved rocks on an active site are settled once, same path", t => {
  const warns = []; t.mock.method(logger, "warn", (...a) => { warns.push(a.join(" ")); });
  const f = fixture(), row = stuckRow(f);
  delete f.persisted.get(row.systemID)[row.siteID];
  runMinutes(f, 1000, 14);
  assert.equal(row.lastError, null); assert.ok(row.depletedAtOnlineMs !== null);
  assert.equal(f.created, 22, "no replacement ore at once");
  assert.equal(warns.filter(line => line.includes(row.depositID)).length, 1, warns.join("\n"));
});

test("101-MN7c a site that comes back within the grace is not settled and does not warn", t => {
  const warns = []; t.mock.method(logger, "warn", (...a) => { warns.push(a.join(" ")); });
  const f = fixture(), row = stuckRow(f), saved = f.persisted.get(row.systemID)[row.siteID];
  delete f.persisted.get(row.systemID)[row.siteID];
  let now = runMinutes(f, 1000, 3);
  assert.equal(row.lastError, "NATIVE_SITE_UNAVAILABLE");
  f.persisted.get(row.systemID)[row.siteID] = saved;               // custody read again
  now = runMinutes(f, now, 20);
  assert.equal(row.lastError, null); assert.equal(row.depletedAtOnlineMs, null);
  assert.equal(warns.filter(line => line.includes(row.depositID)).length, 0);
});

function runWith(f, from, minutes, u) { for (let m = 1; m <= minutes; m++) u(from + m * 60000); return from + minutes * 60000; }
const mine = (warns, row) => warns.filter(line => line.includes(row.depositID)).length;

// F1-F3 (grace not reset on recovery, settle path, restart mid-grace, 24 h boundary).
test("101-MN7d a flapping custody restarts the grace (no settle 6 min into a second outage)", t => {
  const warns = []; t.mock.method(logger, "warn", (...a) => { warns.push(a.join(" ")); });
  const f = fixture(), row = stuckRow(f), saved = f.persisted.get(row.systemID)[row.siteID];
  delete f.persisted.get(row.systemID)[row.siteID];
  let now = runMinutes(f, 1000, 7);
  assert.equal(row.lastError, "NATIVE_SITE_UNAVAILABLE");
  f.persisted.get(row.systemID)[row.siteID] = saved; now = runMinutes(f, now, 2);
  assert.equal(row.lastError, null);
  delete f.persisted.get(row.systemID)[row.siteID]; now = runMinutes(f, now, 6);
  assert.equal(row.lastError, "NATIVE_SITE_UNAVAILABLE", "second outage gets a fresh 10 min grace");
  assert.equal(row.depletedAtOnlineMs, null); assert.equal(mine(warns, row), 0);
  now = runMinutes(f, now, 6);
  assert.ok(row.depletedAtOnlineMs !== null); assert.equal(mine(warns, row), 1);
});

test("101-MN7e a restart mid-grace restarts the grace (memory only) and still settles once", t => {
  const warns = []; t.mock.method(logger, "warn", (...a) => { warns.push(a.join(" ")); });
  const f = fixture();
  f.d.markMeta = () => f.d.checkpoint(); // the ordinary save between passes; creating a site saves nothing itself (102 D1)
  const first = stuckRow(f), id = first.depositID;
  delete f.persisted.get(first.systemID)[first.siteID];
  let now = runMinutes(f, 1000, 8);
  const restored = f.restart();
  now = runWith(f, now, 8, restored.update);
  const row = f.state.pirateHomeDeposits.deposits[id];
  assert.equal(row.lastError, "NATIVE_SITE_UNAVAILABLE", "grace restarted after the restart");
  assert.equal(row.depletedAtOnlineMs, null); assert.equal(mine(warns, row), 0);
  now = runWith(f, now, 4, restored.update);
  assert.ok(row.depletedAtOnlineMs !== null, "settled 10+ min after the restart");
  assert.equal(mine(warns, row), 1);
  now = runWith(f, now, 30, restored.update);
  assert.equal(mine(warns, row), 1, "no repeat");
});

test("101-MN7f no free ore: settled active site is closed and renews only after the full 24 h", t => {
  t.mock.method(logger, "warn", () => {});
  const f = fixture(), row = stuckRow(f);
  delete f.persisted.get(row.systemID)[row.siteID];
  let now = runMinutes(f, 1000, 11);
  const stamp = row.depletedAtOnlineMs;
  assert.ok(stamp !== null);
  assert.equal(f.instances.get(row.siteKey).lifecycleState, "completed", "old site closed at settle");
  const due = stamp + home.RENEWAL_MS;
  f.update(due - 60000); assert.equal(f.created, 22, "not renewed a minute early");
  f.update(due + 1000); assert.equal(f.created, 23); assert.equal(row.generation, 2);
  assert.equal(row.remainingQuantity, row.originalQuantity);
});

// 102 D1: a pass used to save the whole pilot store once per created site (23 saves on a new world, a 1.2-1.8 s freeze).
// Now only the intent is saved; a created row rides the ordinary save. restart() loads what the last save wrote.
function saving(f, fail = () => null) {
  const log = [], checkpoint = f.d.checkpoint;
  f.d.checkpoint = now => {
    log.push(f.created);
    const error = fail(log.length);
    if (error) throw error;
    checkpoint(now);
  };
  return log;
}
const deposits = f => Object.values(f.state.pirateHomeDeposits.deposits);
const pendingError = () => Object.assign(Error("PENDING"), { pending: true });

test("102-D1a 22 new sites make one save, the intent before the first create", () => {
  const f = fixture(), log = saving(f); let marked = 0; f.d.markMeta = () => { marked++; };
  f.update(1000);
  assert.deepEqual(log, [0]);
  assert.equal(f.created, 22); assert.equal(marked, 1, "the created rows ride the ordinary save");
  assert.ok(deposits(f).every(row => row.checkpointPending === undefined && row.instanceID && row.entityIDs.length));
  assert.equal(home.createHomeDeposits(f.d).systems(1230).length, 5);
});

test("102-D1b a save that stays pending over three passes is never repeated per row", () => {
  const f = fixture(); let broken = true;
  const log = saving(f, () => broken ? pendingError() : null);
  for (let pass = 0; pass < 3; pass++) f.update(1000 + pass * 60000);
  assert.equal(log.length, 3, "one intent save a pass"); assert.equal(f.created, 0, "nothing created before the intent is saved");
  broken = false; f.update(181000);
  assert.equal(log.length, 4); assert.equal(f.created, 22);
  broken = true;
  for (let pass = 4; pass < 7; pass++) f.update(1000 + pass * 60000);
  assert.equal(log.length, 4, "created rows are not fenced: no save while the disk is slow");
  assert.equal(f.created, 22);
  assert.ok(deposits(f).every(row => row.checkpointPending === undefined && !row.lastError));
});

test("102-D1c stopped after the creates, before the ordinary save: each site is found by its fixed key, one site, ore once", () => {
  const f = fixture(); f.update(1000);
  const sites = [...f.instances.values()].map(i => i.instanceID), first = deposits(f)[0];
  f.persisted.get(first.systemID)[first.siteID].remainingQuantity = 1234; // mined before the stop
  const restarted = f.restart();
  assert.ok(deposits(f).every(row => row.instanceID === null), "the disk holds the intent only");
  restarted.update(61000);
  assert.equal(f.created, 22, "no second site");
  assert.deepEqual([...f.instances.keys()].sort(), deposits(f).map(row => `lu:pirate-home:${row.depositID}`).sort());
  assert.deepEqual(deposits(f).map(row => row.instanceID), sites);
  assert.equal(deposits(f)[0].remainingQuantity, 1234, "ore kept, not reseeded");
  assert.equal(deposits(f).slice(1).filter(row => row.remainingQuantity !== row.originalQuantity).length, 0);
});

test("102-D1d stopped between the intent and the create: created once at the next start", () => {
  const f = fixture(), create = f.d.create;
  f.d.create = () => { throw Error("killed"); };
  f.update(1000); assert.equal(f.created, 0);
  f.d.create = create;
  f.restart().update(61000);
  assert.equal(f.created, 22); assert.equal(f.instances.size, 22);
  f.restart().update(121000); assert.equal(f.created, 22);
});

test("102-D1e a mined-out row and a renewal are still on disk before the old site closes and the new one is made", () => {
  const f = fixture(); f.update(1000);
  const row = deposits(f)[0], id = row.depositID;
  let disk = null; const checkpoint = f.d.checkpoint, complete = f.d.complete, create = f.d.create, seen = [];
  f.d.checkpoint = now => { checkpoint(now); disk = structuredClone(f.state.pirateHomeDeposits.deposits[id]); };
  f.d.complete = (...a) => { seen.push(["close", disk?.depletedAtOnlineMs, disk?.generation]); return complete(...a); };
  f.d.create = next => { seen.push(["create", disk?.depletedAtOnlineMs, disk?.generation]); return create(next); };
  f.persisted.get(row.systemID)[row.siteID].remainingQuantity = 0;
  f.update(61000);
  assert.deepEqual(seen, [["close", 61000, 1]]);
  f.update(61000 + home.RENEWAL_MS);
  assert.deepEqual(seen.slice(1), [["create", null, 2]]);
});
