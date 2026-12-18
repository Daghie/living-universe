"use strict";
// b22 B5 item 4, Perf row 11b (VERDICT D1): shared-sighting starts must not make discovery visits expensive.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createPirateHunts } = require("../src/space/npc/ambientTraffic/livingPirateHunts");
const { createSharedHuntBudget } = require("../src/_secondary/livingCombatPilots/sharedHuntBudget");

const SYSTEM = 1, MIN = 60_000;
function build({ budgetOn = true, perFaction = 400 } = {}) {
  const actors = {}, flights = {}, reads = { n: 0 };
  const factionOfCorp = id => 500001 + (id - 10);
  for (let i = 0; i < perFaction; i++) for (let k = 0; k < 5; k++) {
    const id = `f${k}_${i}`;
    actors[`a${id}`] = { actorID: `a${id}`, shipTypeID: 2, corporationID: 10 + k, pilot: {} };
    const f = { flightID: id, family: "pirate", currentSystemID: SYSTEM, actorIDs: [`a${id}`], entityIDs: [] };
    if (i % 10 === 0) f.pirateRole = "scout";
    let hunt = null;   // every read of pirateHunt is one predicate evaluation of a population scan
    Object.defineProperty(f, "pirateHunt", { get() { reads.n++; return hunt; }, set(v) { hunt = v; }, enumerable: true, configurable: true });
    flights[id] = f;
  }
  const state = { metrics: {}, actors, flights };
  const report = P => ({ source: "sighting", certainty: "confirmed", observerFlightID: "raider", observedAtMs: 1, expiresAtMs: 6_000_000, targetID: 1000 + P,
    targetCharacterID: P, systemID: SYSTEM, typeID: 1, location: { anchorID: 500, position: { x: 0, y: 0, z: 0 } } });
  const budget = createSharedHuntBudget({ config: () => ({ smallPercent: 100 }) });
  // factions 0-3: 32 reports each, all naming players already hunted (live lease) or on the SMALL cooldown; faction 4 = control, 1 fresh report
  const sharedBy = new Map();
  for (let k = 0; k < 4; k++) {
    const list = [];
    for (let j = 0; j < 32; j++) {
      const P = 1_000_000 + k * 100 + j;
      const p = budget.prepare({ characterID: P, faction: 500001 + k, reportID: "r", own: false, now: 0 });
      budget.commit(p, { characterID: P, faction: 500001 + k, huntID: `h${P}`, leaderFlightID: "none", leaderRole: "scout", leaderGen: {}, now: 0 });
      if (j % 2) { budget.huntEnded(P, `h${P}`); budget.tryEnd(P, 0, 0); }     // cooldown-only (30 min)
      list.push(report(P));
    }
    sharedBy.set(500001 + k, list);
  }
  sharedBy.set(500005, [report(2_000_000)]);
  const anchors = [{ itemID: 500, kind: "stargate", position: { x: 0, y: 0, z: 0 }, destinationSolarSystemID: 2 }];
  const seams = {
    budget: budgetOn ? budget : null, getCorporationAffiliation: id => ({ factionID: factionOfCorp(id) }),
    readFactionReports: (flight, now) => (sharedBy.get(factionOfCorp(actors[flight.actorIDs[0]].corporationID)) || []).map(r => ({ ...r, observedAtMs: now })),
    fleetOf: () => null, bands: { isHuntingGround: () => true },
    runtime: { huntBudget: budgetOn ? budget : null, protection: { callManager: { liveCallsAgainst: () => 0 } },
      journeys: { pathTo: (a, b) => (a === b ? [a] : [a, b]),
        assign(id, spec) { const f = flights[id]; if (f.missionJourney) return { success: false };
          f.missionJourney = { ownerID: spec.ownerID, kind: spec.kind, status: "arrived", home: { systemID: SYSTEM }, destination: spec.destination, casualties: [] }; return { success: true }; },
        divert: () => ({ success: true }), returnHome(id) { flights[id].missionJourney.pending = { returning: true }; return { success: true }; } },
      machines: { getCorporationStockLedger: () => ({ deployments: { getIssue: () => null } }), isFlightAssignmentSupplied: () => true, isFlightPinnedByCombat: () => false, followFlightHuntGate: () => true },
      persistence: { markFlightDirty() {} }, plan: { getRouteDefinition: () => null }, pass: { open: () => ({ livingState: state }) } },
    world: { getStaticSceneForSystem: () => anchors, getStargatesForSystem: () => anchors, getStationByID: () => null },
    policy: { isHuntingGround: id => Number(id) > 0 }, hunterIntel: { canSee: () => false, fresh: () => [], clear() {} },
    registry: { getControllerByEntityID: () => null }, equipment: { points: () => [], isPoint: () => false },
    orders: { enable() {}, reset() {}, set() {}, get: () => null }, deployments: { permitsHunt: () => true },
    sites: { listLowsecMiningSites: () => [] }, npcEquipment: { resolveNpcHostileModuleDefinition: () => null },
    transition: { promote() {} }, log: { info() {}, warn() {} },
  };
  const hunts = createPirateHunts(seams);
  const space = { scenes: new Map() };
  return { flights, state, hunts, reads, budget, tick: now => hunts.tick({ runtime: space, nowMs: now, pass: new Map([["livingState", state]]) }) };
}

test("row 11b: 2000 flights, 4 factions of stale shared reports + a control faction with 1 fresh report", () => {
  const w = build(); const N = Object.keys(w.flights).length;
  assert.equal(N, 2000);
  const perPass = [], times = [];
  for (let pass = 0; pass < 30; pass++) {            // 60 s of 2 s hunts passes
    w.reads.n = 0;
    const t0 = process.hrtime.bigint();
    w.tick(10 + pass * 2000);
    times.push(Number(process.hrtime.bigint() - t0) / 1e6);
    perPass.push(w.reads.n);
  }
  const hunting = Object.values(w.flights).filter(f => f.pirateHunt);
  assert.equal(hunting.length, 1, "the control faction started exactly one hunt");
  assert.ok(hunting[0].pirateHunt.id.endsWith(":small:"));
  const stats = w.hunts.stats();
  assert.equal(stats.sharedStarts, 1);
  assert.ok(stats.sharedAttempts <= 1, `shared start() calls that reached ranking: ${stats.sharedAttempts} over 60 s (stale reports are dropped before start)`);
  // population scans: update loop + patrolScouts (native) + ONE hunt-index scan per pass, rebuilt once after the one success; nothing per visit
  const worst = Math.max(...perPass);
  assert.ok(worst <= 5 * N + 64, `flight predicate reads in one pass ${worst} (N=${N})`);
  assert.ok(Math.max(...perPass.slice(3)) <= 3 * N + 64, `steady state ${Math.max(...perPass.slice(3))}`);
  times.sort((a, b) => a - b);
  console.log(`# row 11b median hunts pass (2000 flights, budget on) ${times[15].toFixed(3)} ms; reads/pass steady ${perPass[10]}`);
});

// Load-hardening (#457): this row failed the first pass under parallel lanes (added 0.73 ms: on 1.81, off 1.10) and
// passed alone (-0.002 ms: on 0.554, off 0.559). The budget-on pass does by design ONE extra population scan (the
// shared hunt index, N flight reads) plus one budget.get per stale shared report; that memory-bound walk slows more
// than the rest of the pass when other processes share the cache, so a fixed 0.5 ms bar measured the host, not the
// code. The row now asserts the added WORK by count (deterministic: at most one extra scan, at most one budget lookup
// per shared report, no prepare/commit/claim in steady state) and keeps the wall bar scaled from the same process's
// budget-off median: max(0.5 ms, off). On a quiet host off is ~0.56 ms, so the bar stays ~0.5 ms; a regression that
// adds per-visit scans or lookups fails the count on any host.
test("row 11b added median pass cost vs the same world with the budget off <= 0.5 ms (printed)", () => {
  // Budget on and off interleaved pass by pass (same 0.5 ms bar): a median of two back-to-back
  // 40-pass runs picked up whatever else the host did between them (#343). Thread CPU time is no
  // fix on Linux: it advances in whole 1-4 ms scheduler ticks, so a ~1.5 ms pass reads 1 or 2 ms
  // and a median flips by a full tick on noise (CI: on 1.998, off 1.002 for identical code). A
  // nanosecond wall clock, with the on/off order alternating every pass, puts host noise on both
  // sides alike; the median of 80 per-pass differences then ignores the passes it still hit.
  const PASSES = 80, wallMs = () => Number(process.hrtime.bigint()) / 1e6;
  const timed = (w, now) => { const t0 = wallMs(); w.tick(now); return wallMs() - t0; };
  const median = list => [...list].sort((x, y) => x - y)[list.length >> 1];
  const counted = new Set(["get", "prepare", "commit", "claimSecondary", "endCheck", "retire"]);
  const measure = () => {
    const won = build({ budgetOn: true }), woff = build({ budgetOn: false }); const ton = [], toff = [], added = [];
    const calls = {}, work = [];
    for (const name of counted) { const real = won.budget[name]; won.budget[name] = (...args) => { calls[name] = (calls[name] || 0) + 1; return real(...args); }; }
    for (let pass = 0; pass < PASSES; pass++) {
      const now = 10 + pass * 2000; let a, b;
      for (const name of counted) calls[name] = 0;
      won.reads.n = 0; woff.reads.n = 0;
      if (pass % 2) { b = timed(woff, now); a = timed(won, now); } else { a = timed(won, now); b = timed(woff, now); }
      ton.push(a); toff.push(b); added.push(a - b);
      work.push({ addedReads: won.reads.n - woff.reads.n, ...calls });
    }
    return [median(added), median(ton), median(toff), work];
  };
  measure();                                             // warm up
  const [cost, on, off, work] = measure();
  const N = 2000, sharedReports = 4 * 32 + 1, steady = work.slice(3);
  const worstOf = key => Math.max(...steady.map(row => row[key] || 0));
  console.log(`# row 11b added median pass cost ${cost.toFixed(3)} ms (on ${on.toFixed(3)}, off ${off.toFixed(3)}); ` +
    `steady added reads/pass ${worstOf("addedReads")}, budget.get/pass ${worstOf("get")}`);
  assert.ok(worstOf("addedReads") <= N + 64, `budget on adds at most ONE population scan per pass (${worstOf("addedReads")} added reads, N=${N})`);
  assert.ok(worstOf("get") <= sharedReports, `at most one budget lookup per shared report per pass (${worstOf("get")})`);
  for (const name of ["prepare", "commit", "claimSecondary"]) assert.equal(worstOf(name), 0, `steady state: no ${name} for stale reports`);
  assert.ok(worstOf("endCheck") <= 1 && worstOf("retire") <= 1, "one END check and one retirement sweep per pass");
  const bar = Math.max(0.5, off);
  assert.ok(cost <= bar, `added ${cost} ms (bar ${bar.toFixed(3)} ms = max(0.5, budget-off median))`);
});
