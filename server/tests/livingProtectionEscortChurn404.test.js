"use strict";
// #404 (+ reopened #381): preventive escort churn. Fake clock, no world, no wall time.
// A: a weak wing the call itself accepted is not withdrawn 'power-short' a cover tick later, a wing of power 0 is never
//    picked, and after a hard-term withdrawal the same (client, wing) pair is not paired again for 10 min.
// B: at the 15-min supplies point the relief is sent first; the old wing leaves when the relief is on station
//    (hard cap 2 x 15 min); a client that no longer needs cover is released as before.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createProtection, shiftOffsetMs, POLICY } = require("../src/space/npc/ambientTraffic/livingProtection");
const employers = require("../src/services/corporation/empireEmployers");

const MIN = 60_000;
function fixture({ guards = [["guard", 4]], miners = ["miner"], overrides = {}, travelMs = {} } = {}) {
  const state = { flights: {}, corporateTerritories: { corporations: [] } };
  const systems = { 1: { factionID: 500004, security: 0.9 }, 2: { factionID: 500004, security: 0.9 } };
  const lines = [];
  const journeys = {
    pathTo: (a, b) => a === b ? [a] : [a, b],
    assign(id, spec) {
      const f = state.flights[id];
      if (f.missionJourney) return { success: false };
      f.missionJourney = { ...spec, status: "outbound" };
      return { success: true };
    },
    divert(id, ownerID, destination) {
      const f = state.flights[id];
      if (f.missionJourney?.ownerID !== ownerID) return { success: false };
      Object.assign(f.missionJourney, { destination, status: "outbound" });
      delete f.missionJourney.arrivedAfter;
      return { success: true };
    },
    returnHome(id, ownerID) {
      const f = state.flights[id];
      if (f?.missionJourney?.ownerID !== ownerID) return { success: false };
      f.missionJourney = null;
      return { success: true };
    },
  };
  const add = (id, role, employer, phase, force) => {
    const f = { flightID: id, family: role === "miner" ? "miner" : "escort", routeID: "r", currentSystemID: 1,
      homeCorporationID: employer.corporationID, homeSystemID: 1, operationalBaseStationID: employer.corporationID * 100,
      actorIDs: [id], actors: [{ role, corporationID: employer.corporationID, factionID: employer.factionID,
        homeStationID: employer.corporationID * 100 }], force, phase, nextTransitionAtMs: 0 };
    state.flights[id] = f;
    state.corporateTerritories.corporations.push({ corporationID: employer.corporationID,
      bases: [{ stationID: employer.corporationID * 100, systemID: 1, operatingSystemIDs: [1, 2] }] });
    return f;
  };
  const d = { state: () => state, actors: f => f.actors, mark() {}, power: f => f.force,
    getCorporationAffiliation: () => ({ factionID: 500004 }), available: f => !f.grounded, system: id => systems[id],
    journeys, destination: f => ({ systemID: f.currentSystemID, anchorID: f.currentSystemID * 1000 }),
    log: { info: m => lines.push(m) } };
  const p = createProtection(d, { factionCorporations: [9], ...overrides });
  const mining = employers.forSpecialty(500004, "mining"), escort = employers.forSpecialty(500004, "escort");
  const clients = miners.map(id => add(id, "miner", mining, "in_space", 0));
  const wings = guards.map(([id, force]) => add(id, "escort", escort, "docked", force));
  const calls = () => lines.filter(l => l.includes("help call made") && l.includes("attackerClass=none"));
  const releases = () => lines.filter(l => l.includes("escort released"));
  // Every wing reaches its anchor 20 s after it is sent (travelMs overrides per wing).
  const sweep = now => {
    p.tick(now);
    for (const g of wings) {
      const j = g.missionJourney;
      if (j && j.status === "outbound" && !j.arrivedAfter) j.arrivedAfter = now + (travelMs[g.flightID] ?? 20_000);
      if (j && j.arrivedAfter && now >= j.arrivedAfter) j.status = "arrived";
    }
  };
  const order = (c = clients[0]) => c.securityAssignment;
  const onStation = (c = clients[0]) => Boolean(order(c)) && order(c).flightIDs.length > 0 &&
    order(c).flightIDs.every(id => state.flights[id].missionJourney?.ownerID === order(c).ownerID &&
      state.flights[id].missionJourney.status === "arrived");
  return { p, d, state, miner: clients[0], clients, wings, lines, calls, releases, sweep, order, onStation,
    guard: wings[0], guard2: wings[1], guard3: wings[2] };
}

// #404 round 2: an order's supplies point is 15 min + its own 0..5 min offset (CPL item 5). First 10 s sweep at or after it.
const shiftAt = (order, from = 1000) => from + Math.ceil((15 * MIN + shiftOffsetMs(order.ownerID)) / 10_000) * 10_000;

// ---------------------------------------------------------------- A: power-short loop
test("#404 R1: a preventive call that accepted a 0.6 wing keeps it (no 'power-short' on the next cover tick)", () => {
  const fx = fixture({ guards: [["guard", 0.6]] });
  fx.sweep(1000);
  const first = fx.order()?.ownerID;
  assert.ok(first, "the call accepts the weak wing");
  for (let t = 11_000; t <= 1000 + 10 * MIN; t += 10_000) fx.sweep(t);
  assert.equal(fx.releases().length, 0, fx.releases().join("\n"));
  assert.equal(fx.calls().length, 1, `calls: ${fx.calls().length}`);
  assert.equal(fx.order()?.ownerID, first, "same assignment kept");
});

test("#404 R1 control: the same wing getting weaker than when it was sent (it loses a hull) is withdrawn 'power-short'", () => {
  const fx = fixture({ guards: [["guard", 0.6]] });
  fx.sweep(1000);
  fx.sweep(11_000);
  fx.guard.force = 0.3;                                   // one of its two hulls is gone
  fx.sweep(21_000);
  assert.equal(fx.order(), null);
  assert.match(fx.releases()[0] || "", /reason=protection-withdrawn term=power-short /);
});

test("#404 R2: a wing of power 0 is never selected; a wing of power > 0 is (control)", () => {
  const fx = fixture({ guards: [["guard", 0], ["guard2", 0.5]] });
  for (let t = 1000; t <= 1000 + 2 * MIN; t += 10_000) fx.sweep(t);
  assert.equal(fx.guard.missionJourney ?? null, null, "power 0 wing never sent");
  assert.ok(fx.calls().every(l => !/chosen=.*\bguard\b(?!2)/.test(l)), fx.calls().join("\n"));
  assert.deepEqual(fx.order()?.flightIDs, ["guard2"]);
  const zero = fixture({ guards: [["guard", 0]] });
  for (let t = 1000; t <= 1000 + 2 * MIN; t += 10_000) zero.sweep(t);
  assert.equal(zero.order() ?? null, null, "nothing to send");
  assert.equal(zero.calls().length, 0);
});

test("#404 R3: after a hard-term withdrawal the same client+wing pair is not paired again for 10 min; another wing is", () => {
  const fx = fixture({ guards: [["guard", 4], ["guard2", 3]] });
  fx.sweep(1000);
  assert.deepEqual(fx.order().flightIDs, ["guard"]);
  fx.guard.grounded = true; fx.guard2.grounded = true;    // hard term; nobody else free this sweep
  fx.sweep(11_000);
  assert.match(fx.releases()[0], /term=guard-unavailable/);
  fx.guard.grounded = false; fx.guard2.grounded = false;
  fx.sweep(21_000);
  assert.deepEqual(fx.order()?.flightIDs, ["guard2"], "the other wing answers, not the withdrawn one");
  // guard2 now withdrawn too (hard term): the first wing is still inside its 10 min, so nobody is paired.
  fx.guard2.grounded = true;
  fx.sweep(31_000);
  fx.guard2.grounded = false;
  for (let t = 41_000; t < 11_000 + 10 * MIN; t += 10_000) {
    fx.sweep(t);
    assert.ok(!fx.order()?.flightIDs.includes("guard"), `guard re-paired at ${t}`);
    assert.ok(!fx.order()?.flightIDs.includes("guard2"), `guard2 re-paired at ${t}`);
  }
  fx.sweep(11_000 + 10 * MIN + 10_000);
  assert.deepEqual(fx.order()?.flightIDs, ["guard"], "after 10 min the pair may meet again");
});

// ---------------------------------------------------------------- B: 15-min supplies hand-over
test("#404 R4: at 15 min with cover still needed the relief is sent first; the old wing leaves when it is on station (0 s uncovered)", () => {
  const fx = fixture({ guards: [["guard", 4], ["guard2", 3]] });
  let uncovered = 0, handovers = 0, last = null;
  for (let t = 1000; t <= 1000 + 40 * MIN; t += 10_000) {
    fx.sweep(t);
    if (t >= 31_000 && !fx.onStation()) uncovered += 10_000;
    if (fx.order()?.ownerID !== last) { if (last) handovers++; last = fx.order()?.ownerID; }
  }
  assert.equal(uncovered, 0, `uncovered ${uncovered / 1000} s\n${fx.lines.join("\n")}`);
  assert.ok(handovers >= 2, `hand-overs ${handovers}`);
  const supplies = fx.releases().filter(l => /returning-for-supplies/.test(l));
  assert.ok(supplies.length >= 2);
  assert.equal(fx.releases().length, supplies.length, fx.releases().join("\n"));
  assert.ok(fx.lines.some(l => /escort relief on station client=miner/.test(l)));
  // The wing leaves at the hand-over: past its shift end (15 min + 0..5 min), well before its cap 15 min later.
  for (const l of supplies) {
    const held = Number(/heldMs=(\d+)/.exec(l)[1]);
    assert.ok(held >= 15 * MIN && held < 21 * MIN, l);
  }
});

test("#404 R5: no relief available -> the old wing stays until 2 x 15 min, then releases with 'supplies release without relief'", () => {
  const fx = fixture({ guards: [["guard", 4]] });
  fx.sweep(1000);
  const cap = shiftAt(fx.order()) + 15 * MIN;              // its shift end + 15 min (the hard cap shifts with it)
  for (let t = 11_000; t < cap; t += 10_000) {
    fx.sweep(t);
    if (t >= 31_000) assert.ok(fx.onStation(), `uncovered at ${t}`);
  }
  assert.equal(fx.releases().length, 0, fx.releases().join("\n"));
  fx.sweep(cap);
  const released = fx.releases();
  assert.equal(released.length, 1, fx.lines.join("\n"));
  assert.match(released[0], /reason=protection-returning-for-supplies/);
  assert.equal(fx.lines.filter(l => /supplies release without relief client=miner /.test(l)).length, 1, fx.lines.join("\n"));
});

test("#404 R6 (B2 control): a client that no longer needs cover at 15 min is released at 15 min, no relief sent", () => {
  const fx = fixture({ guards: [["guard", 4], ["guard2", 3]] });
  fx.sweep(1000);
  const at = shiftAt(fx.order());
  for (let t = 11_000; t < at; t += 10_000) fx.sweep(t);
  fx.miner.phase = "docked"; fx.miner.nextTransitionAtMs = at + 2 * MIN;     // a short (graced) unload dock
  fx.sweep(at);
  assert.equal(fx.order(), null);
  assert.match(fx.releases()[0], /reason=protection-returning-for-supplies/);
  assert.equal(fx.guard2.missionJourney ?? null, null, "no relief for a docked client");
  assert.equal(fx.p.relief("miner"), null);
});

test("#404 R6b: a relief already on its way is called off when the client stops needing cover", () => {
  const fx = fixture({ guards: [["guard", 4], ["guard2", 3]] });
  fx.sweep(1000);
  const at = shiftAt(fx.order());
  for (let t = 11_000; t <= at; t += 10_000) fx.sweep(t);
  assert.ok(fx.p.relief("miner"), "relief sent");
  assert.equal(fx.guard2.missionJourney?.ownerID, fx.p.relief("miner").ownerID);
  fx.miner.phase = "docked"; fx.miner.nextTransitionAtMs = 1000 + 60 * MIN;    // long dock
  fx.sweep(at + 10_000);
  assert.equal(fx.order(), null);
  assert.equal(fx.p.relief("miner"), null);
  assert.equal(fx.guard2.missionJourney, null, "relief wing sent home");
});

test("#404 R8: during a hand-over no wing is booked twice (old order, relief, a second client)", () => {
  const fx = fixture({ guards: [["g1", 4], ["g2", 3], ["g3", 2], ["g4", 1]], miners: ["m1", "m2"] });
  let overlaps = 0;
  for (let t = 1000; t <= 1000 + 50 * MIN; t += 10_000) {
    fx.sweep(t);
    const booked = new Map();
    const book = (id, owner) => { if (booked.has(id) && booked.get(id) !== owner) throw new Error(`${id} booked by ${booked.get(id)} and ${owner} at ${t}`); booked.set(id, owner); };
    for (const c of fx.clients) {
      const o = c.securityAssignment, r = fx.p.relief(c.flightID);
      if (o) for (const id of o.flightIDs) { book(id, o.ownerID); assert.equal(fx.state.flights[id].missionJourney?.ownerID, o.ownerID, `${id} journey is the order's at ${t}`); }
      if (r) {
        overlaps++;
        for (const id of r.flightIDs) { book(id, r.ownerID); assert.equal(fx.state.flights[id].missionJourney?.ownerID, r.ownerID); }
        assert.ok(!r.flightIDs.some(id => o?.flightIDs.includes(id)), "relief never names a wing of the old order");
      }
    }
    for (const g of fx.wings) {
      const owner = g.missionJourney?.ownerID;
      if (owner) assert.ok([...booked.values()].includes(owner), `${g.flightID} holds an unknown owner ${owner} at ${t}`);
    }
  }
  assert.ok(overlaps > 0, "a hand-over overlap was observed");
  for (const c of fx.clients) assert.ok(c.securityAssignment, `${c.flightID} covered at the end`);
});

// ---------------------------------------------------------------- R7 regression controls in this fixture
test("#404 R7: a reported threat keeps today's floor: the wing falling below the threat's need is withdrawn 'power-short'", () => {
  const fx = fixture({ guards: [["guard", 4]] });
  fx.sweep(1000);
  fx.p.report(fx.miner, { id: "distress:1", source: "distress", systemID: 1, strength: 2 }, 2000);   // needs 2.5
  fx.sweep(11_000);
  assert.equal(fx.releases().length, 0, fx.lines.join("\n"));
  fx.guard.force = 3;                                    // still above 2.5
  fx.sweep(21_000);
  assert.equal(fx.releases().length, 0, fx.lines.join("\n"));
  fx.guard.force = 2;                                    // below 2.5
  fx.sweep(31_000);
  assert.match(fx.releases()[0] || "", /term=power-short/, fx.lines.join("\n"));
});

test("#404 R9 (round 2, CPL): with one slot per sweep a relief goes before a background call; a reported call still goes first", () => {
  // Background (no report): the relief takes the one slot, the uncovered miner is answered next sweep.
  const fx = fixture({ guards: [["g1", 4], ["g2", 3], ["g3", 2]], miners: ["m1", "m2"], overrides: { maxCallsPerTick: 1 } });
  const [m1, m2] = fx.clients;
  m2.phase = "docked"; m2.nextTransitionAtMs = 1000 + 60 * MIN;          // not working yet
  fx.sweep(1000);
  const at = shiftAt(m1.securityAssignment);
  for (let t = 11_000; t < at; t += 10_000) fx.sweep(t);
  assert.deepEqual(m1.securityAssignment?.flightIDs, ["g1"]);
  m2.phase = "in_space";
  fx.sweep(at);                                                           // m1 is due a relief, m2 is uncovered
  assert.deepEqual(fx.p.relief("m1")?.flightIDs, ["g2"], fx.lines.join("\n"));
  assert.equal(m2.securityAssignment ?? null, null, "the background call waits one sweep");
  fx.sweep(at + 10_000);
  assert.deepEqual(m2.securityAssignment?.flightIDs, ["g3"], fx.lines.join("\n"));
  // Urgent (reported): the uncovered miner's report keeps its half of the budget, ahead of the relief.
  const ur = fixture({ guards: [["g1", 4], ["g2", 3]], miners: ["m1", "m2"], overrides: { maxCallsPerTick: 1 } });
  const [u1, u2] = ur.clients;
  u2.phase = "docked"; u2.nextTransitionAtMs = 1000 + 60 * MIN;
  ur.sweep(1000);
  const uat = shiftAt(u1.securityAssignment);
  for (let t = 11_000; t < uat; t += 10_000) ur.sweep(t);
  u2.phase = "in_space"; u2.routeID = "r2";                               // its own route: the report is not m1's
  ur.p.report(u2, { id: "distress:9", source: "distress", systemID: 2, strength: 1 }, uat - 1);
  ur.sweep(uat);
  // The reported call (a security_response these escort wings do not take) used the one slot, answered or not.
  assert.ok(ur.lines.some(l => /help call made client=m2 .*kind=security_response/.test(l)), ur.lines.join("\n"));
  assert.equal(ur.p.relief("m1"), null, "no relief took the reported call's slot");
  assert.deepEqual(u1.securityAssignment?.flightIDs, ["g1"], "m1 keeps its wing meanwhile");
});

test("#404 R3b (CPL): normal ends (report gone, docking) do not part the pair; a hard term does (control)", () => {
  for (const [term, parts] of [["no-report-and-not-preventive", false], ["not-working", false], ["guard-journey-lost", true]]) {
    const fx = fixture({ guards: [["guard", 4], ["guard2", 3]] });
    fx.sweep(1000);
    assert.deepEqual(fx.order().flightIDs, ["guard"]);
    fx.p.release(fx.miner, 5000, "protection-withdrawn", term);
    assert.equal(fx.order(), null, term);
    fx.sweep(11_000);
    assert.deepEqual(fx.order()?.flightIDs, [parts ? "guard2" : "guard"], `${term}\n${fx.lines.join("\n")}`);
  }
});

test("#404 R4b (CPL): a relief that travelled 6 min serves a full 15 min after the hand-over", () => {
  const fx = fixture({ guards: [["guard", 4], ["guard2", 3]], travelMs: { guard2: 6 * MIN } });
  const handovers = [];
  let last = null;
  for (let t = 1000; t <= 1000 + 50 * MIN; t += 10_000) {
    fx.sweep(t);
    if (fx.order()?.ownerID !== last) { if (last && fx.order()) handovers.push({ t, wings: fx.order().flightIDs.join(",") }); last = fx.order()?.ownerID; }
  }
  assert.ok(handovers.length >= 2, JSON.stringify(handovers));
  assert.equal(handovers[0].wings, "guard2");
  assert.ok(handovers[0].t >= 1000 + 21 * MIN, "guard2 took over after its 6 min trip");
  assert.ok(handovers[1].t - handovers[0].t >= 15 * MIN, `guard2 served ${(handovers[1].t - handovers[0].t) / MIN} min`);
});

// ---------------------------------------------------------------- Round 2 (live Gridcheck ruling, CPL f01bdafb)
// Live: 0 reliefs sent in 1.06 h, 90 of 91 supplies releases in one burst at the 2 x 15-min cap.
// L1: relief rows only got the call slots left over after the uncovered rows. L2: a belt miner holds a mining
// missionJourney, which the first-call demand filter skips, so its relief row never formed.
function scale({ covered, background, spareWings }) {
  const miners = [], guards = [];
  for (let i = 0; i < covered + background; i++) miners.push(`m${String(i).padStart(3, "0")}`);
  for (let i = 0; i < covered + spareWings; i++) guards.push([`g${String(i).padStart(3, "0")}`, 4]);
  const fx = fixture({ guards, miners });
  const due = fx.clients.slice(0, covered), uncovered = fx.clients.slice(covered);
  // Background rows that can never be answered: their system is outside every base's operating area.
  for (const c of uncovered) c.currentSystemID = 3;
  let t = 1000;
  for (; due.some(c => !c.securityAssignment) && t < 1000 + 10 * MIN; t += 10_000) fx.sweep(t);
  assert.ok(due.every(c => c.securityAssignment), "every due client covered first");
  for (; t < 1000 + 12 * MIN; t += 10_000) fx.sweep(t);
  // Same call wave: every order reaches its supplies point in the same sweep.
  const start = t;
  for (const c of due) c.securityAssignment.startedAtMs = start;
  return { fx, due, uncovered, start };
}
const withoutRelief = fx => fx.lines.filter(l => l.includes("supplies release without relief"));
const reliefSent = fx => fx.lines.filter(l => l.includes("escort relief sent"));

test("#404 R10 (RED at scale, L1): 40 clients due in one sweep + 20 unanswerable background rows -> every client gets its relief, 0 'without relief'", () => {
  const { fx, due, start } = scale({ covered: 40, background: 20, spareWings: 40 });
  for (let t = start; t <= start + 2 * 15 * MIN + POLICY.shiftStaggerMs + 10_000; t += 10_000) fx.sweep(t);
  assert.equal(withoutRelief(fx).length, 0, withoutRelief(fx).slice(0, 3).join("\n"));
  assert.ok(reliefSent(fx).length >= due.length, `reliefs sent ${reliefSent(fx).length}`);
  for (const c of due) {
    assert.ok(fx.lines.some(l => l.includes(`escort relief on station client=${c.flightID} `)), `${c.flightID} relieved`);
    assert.ok(c.securityAssignment, `${c.flightID} still covered`);
  }
});

test("#404 R11 (RED, L2): a belt miner holding its mining journey still gets its relief at 15 min", () => {
  const fx = fixture({ guards: [["guard", 4], ["guard2", 3]] });
  for (let t = 1000; t < 1000 + 5 * MIN; t += 10_000) fx.sweep(t);
  assert.deepEqual(fx.order().flightIDs, ["guard"]);
  fx.miner.missionJourney = { ownerID: "mining:op1", kind: "mining_continuation", status: "arrived" };
  for (let t = 1000 + 5 * MIN; t <= 1000 + 22 * MIN; t += 10_000) fx.sweep(t);
  assert.ok(fx.lines.some(l => /escort relief sent client=miner /.test(l)), fx.lines.join("\n"));
  assert.deepEqual(fx.order()?.flightIDs, ["guard2"], "guard2 took over");
  assert.equal(withoutRelief(fx).length, 0);
});

test("#404 R12 (TO): 120 clients called in one wave + 20 background rows, wings free -> reliefs sent, hand-overs spread, no one-tick release wave", () => {
  const { fx, due, start } = scale({ covered: 120, background: 20, spareWings: 120 });
  const perTick = [];
  for (let t = start; t <= start + 2 * 15 * MIN + POLICY.shiftStaggerMs + 10_000; t += 10_000) {
    const before = fx.releases().length;
    fx.sweep(t);
    perTick.push(fx.releases().length - before);
  }
  // TO item 7: a relief is sent for every due client (wings are free for all of them).
  for (const c of due) assert.ok(fx.lines.some(l => l.includes(`escort relief sent client=${c.flightID} `)), `${c.flightID} relief sent`);
  assert.equal(withoutRelief(fx).length, 0);
  assert.ok(Math.max(...perTick) <= 16, `max releases in one sweep ${Math.max(...perTick)}`);
  assert.ok(due.every(c => c.securityAssignment), "nobody left uncovered");
});

test("#404 R13: 'supplies release without relief' names how many relief calls were tried (reliefAttempts)", () => {
  const fx = fixture({ guards: [["guard", 4]] });
  for (let t = 1000; t <= 1000 + 30 * MIN + POLICY.shiftStaggerMs; t += 10_000) fx.sweep(t);
  const line = withoutRelief(fx)[0] || "";
  const n = Number(/reliefAttempts=(\d+)/.exec(line)?.[1]);
  assert.ok(n > 0, line);
  // CPL C2 (a): at most one attempt per retryMs (15 s): every second 10 s sweep from the shift end to the cap = 45.
  assert.equal(n, 45, line);
});

test("#404 R14 (CPL item 5): 40 orders started in one sweep get shift ends spread over >= 4 min; each offset is stable (restart too)", () => {
  const { fx, due, start } = scale({ covered: 40, background: 0, spareWings: 40 });
  const offsets = due.map(c => shiftOffsetMs(c.securityAssignment.ownerID));
  for (const o of offsets) assert.ok(o >= 0 && o <= 5 * MIN && o % 1000 === 0, `offset ${o}`);
  assert.ok(Math.max(...offsets) - Math.min(...offsets) >= 4 * MIN, `spread ${(Math.max(...offsets) - Math.min(...offsets)) / 1000} s`);
  // Derived from the ownerID alone: the same value on every call and for a fresh module instance (a restart).
  const fresh = require("node:module").createRequire(__filename);
  delete fresh.cache[fresh.resolve("../src/space/npc/ambientTraffic/livingProtection")];
  const again = fresh("../src/space/npc/ambientTraffic/livingProtection").shiftOffsetMs;
  assert.deepEqual(due.map(c => again(c.securityAssignment.ownerID)), offsets);
  // Live: with wings free for all, each relief goes out at its own order's shift end, so the sends spread over >= 4 min
  // (no one-tick wave) and none goes before 15 min + its own offset.
  const sentAt = new Map();
  for (let t = start; t <= start + 21 * MIN; t += 10_000) {
    const before = fx.lines.length;
    fx.sweep(t);
    for (const l of fx.lines.slice(before)) {
      const id = /escort relief sent client=(\S+) /.exec(l)?.[1];
      if (id && !sentAt.has(id)) sentAt.set(id, t);
    }
  }
  assert.equal(sentAt.size, due.length, `reliefs sent ${sentAt.size}`);
  for (const [i, c] of due.entries()) assert.ok(sentAt.get(c.flightID) - start >= 15 * MIN + offsets[i], c.flightID);
  const times = [...sentAt.values()];
  assert.ok(Math.max(...times) - Math.min(...times) >= 4 * MIN, `relief sends span ${(Math.max(...times) - Math.min(...times)) / 1000} s`);
});

test("#404 R15 (TO item 9/10): wings short (120 due, 20 free) -> releases spread over >= 4 min of ticks, <= 10 'without relief' per sweep", () => {
  const { fx, start } = scale({ covered: 120, background: 0, spareWings: 20 });
  // A wing that goes for supplies stays out of service (resupplying) for the rest of the row: free wings stay short.
  const home = fx.d.journeys.returnHome;
  fx.d.journeys.returnHome = (id, ownerID, now) => {
    const r = home(id, ownerID, now);
    if (r.success) fx.state.flights[id].grounded = true;
    return r;
  };
  const perTick = new Map();
  for (let t = start; t <= start + 2 * 15 * MIN + POLICY.shiftStaggerMs + 10_000; t += 10_000) {
    const before = withoutRelief(fx).length;
    fx.sweep(t);
    const n = withoutRelief(fx).length - before;
    if (n) perTick.set(t, n);
  }
  const ticks = [...perTick.keys()];
  assert.ok(ticks.length > 0, `some clients had no relief; sent ${reliefSent(fx).length} released ${fx.releases().length} covered ${fx.clients.filter(c => c.securityAssignment).length}\n${fx.releases().slice(0, 3).join("\n")}`);
  assert.ok(Math.max(...ticks) - Math.min(...ticks) >= 4 * MIN, `releases span ${(Math.max(...ticks) - Math.min(...ticks)) / 1000} s`);
  assert.ok(Math.max(...perTick.values()) <= 10, `max 'without relief' in one sweep ${Math.max(...perTick.values())}`);
  for (const l of withoutRelief(fx)) assert.ok(Number(/reliefAttempts=(\d+)/.exec(l)?.[1]) > 0, l);
});

test("#404 R16 (CPL C2): 120 unanswerable reliefs + 20 background rows -> background gets >= half the non-urgent slots every sweep", () => {
  const { fx, due, uncovered, start } = scale({ covered: 120, background: 20, spareWings: 0 });
  const background = new Set(uncovered.map(c => c.flightID));
  // A call attempt asks for its client's destination once; covered clients' orders are not in this set.
  let attempts = 0;
  const destination = fx.d.destination;
  fx.d.destination = f => { if (background.has(f.flightID)) attempts++; return destination(f); };
  const floorShare = Math.floor(POLICY.maxCallsPerTick / 2);              // no urgent rows: all 16 slots are non-urgent
  let checked = 0, reliefTried = 0;
  for (let t = start + 20 * MIN + 10_000; t <= start + 29 * MIN; t += 10_000) {   // every order past its shift end
    attempts = 0;
    fx.sweep(t);
    assert.ok(attempts >= floorShare, `background attempts ${attempts} at +${(t - start) / 1000} s`);
    checked++;
  }
  for (const c of due) if (fx.p.relief(c.flightID) == null) reliefTried++;
  assert.ok(checked > 40 && reliefTried === due.length, `${checked} sweeps; no relief could be found`);
  assert.equal(withoutRelief(fx).length, 0, "still inside every hard cap");
});

// H-1 (R32 owed row): the relief answers 'wait' (a staged stock mark is owed). Not a release, not a dropRelief, not a
// 'supplies release without relief' - for 3+ passes the order and the relief stay as they are; a real 'no' still drops it.
test("H-1 relief: relief on station + guard 'wait' -> no dropRelief, no hand-over, no 'supplies release without relief', 3 passes; a real 'no' drops it (control)", () => {
  for (const verdict of ["wait", "no"]) {
    const fx = fixture({ guards: [["guard", 4], ["guard2", 3]] });
    fx.d.available = f => (f.stockWait ? "wait" : !f.grounded);
    let t = 1000;
    fx.sweep(t);
    const oldOrder = fx.order();
    for (; t < 1000 + 40 * MIN && !fx.p.relief("miner"); t += 10_000) fx.sweep(t);
    const relief = fx.p.relief("miner");
    assert.ok(relief, "relief sent");
    if (verdict === "wait") fx.guard2.stockWait = true; else fx.guard2.grounded = true;
    const releasesBefore = fx.releases().length;
    for (let i = 0; i < 6; i++, t += 10_000) fx.sweep(t);
    if (verdict === "wait") {
      assert.equal(fx.p.relief("miner"), relief, "relief kept on 'wait'");
      assert.equal(fx.order(), oldOrder, "old order untouched");
      assert.equal(fx.releases().length, releasesBefore, "no release / hand-over:\n" + fx.releases().join("\n"));
      assert.equal(withoutRelief(fx).length, 0, "no 'supplies release without relief'");
    } else {
      assert.equal(fx.p.relief("miner"), null, "a definite 'no' drops the relief as before");
    }
  }
});
