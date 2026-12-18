"use strict";

require("./helpers/testEnv")();

// Interruptible activities (work queue phase 2, P2-2): a work trip claimed in
// the member ledger cuts the member's idle window at once, pro rata, like an
// op, and no window starts until the trip is released; instant work does not
// cut; ops keep their own calls and behave as before.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createSimulation } = require("../src/_secondary/playerCorporations/playerCorpSimulation");
const { DeadlineQueue } = require("../src/space/liveEvents/deadlineQueue");
const { createMemberLedger, TRIP_KINDS } = require("../src/_secondary/playerCorporations/members/memberLedger");
const { syncTripHolds, tripHoldListener } = require("../src/_secondary/playerCorporations/members/workHolds");
const { createWorkQueue } = require("../src/_secondary/playerCorporations/jobs/workQueue");

const CORP = 98000001;
const MINER_ID = 90000001;
const MIN = 60 * 1000;
const T0 = 1_000_000_000;

const MINER = {
  characterID: MINER_ID, corporationID: CORP, careerRole: "miner", state: "active", actorNumber: 9000001,
  homeStationID: 60000001, homeSystemID: 1, skills: {}, pilot: { characterName: "Test Pilot" },
  hangar: [{ hullID: "m-1", typeID: 17478, name: "Retriever", source: "issued", itemID: 1, rungID: "miner_2" }],
  activeHullID: "m-1",
};
const ORE_RUNG = { rungID: "miner_2", step: 2, index: 1, hullTypeID: 17478, requirements: [], modules: [{ typeID: 482, quantity: 2 }] };

function memoryRepo() {
  const rows = new Map();
  return {
    rows,
    read: (table, path) => {
      if (rows.has(path)) return { success: true, data: JSON.parse(JSON.stringify(rows.get(path))) };
      const data = {};
      for (const [key, value] of rows) if (key.startsWith(`${path}/`)) data[key.slice(path.length + 1)] = JSON.parse(JSON.stringify(value));
      return { success: true, data };
    },
    write: (table, path, value) => { rows.set(path, JSON.parse(JSON.stringify(value))); return { success: true }; },
    remove: (table, path) => { rows.delete(path); return { success: true }; },
  };
}

// A miner's simulation and the ledger wired to it as playerCorporations/wiring.js does.
// rows and repo may be passed in to build a second runtime over the same
// state (a restart).
function world({ rows = new Map(), repo = memoryRepo(), clock = { t: T0 }, ledgerExtra = {}, onReview = () => {} } = {}) {
  const stored = new Map([[MINER_ID, { ...MINER }]]);
  const windows = [];
  const warnings = [];
  const log = { warn: (line) => warnings.push(line), info: () => {} };
  let simulation = null;
  const ledger = createMemberLedger({ repo, table: "t", now: () => clock.t, log, ...tripHoldListener(() => simulation, log), ...ledgerExtra });
  simulation = createSimulation({
    store: {
      getMember: (id) => stored.get(id) || null,
      listMembers: () => [...stored.values()],
      getSimulation: (id) => rows.get(id) || null,
      saveSimulation: (row) => { rows.set(row.characterID, JSON.parse(JSON.stringify(row))); return { success: true }; },
      getSimulationSettings: () => ({}),
      saveSimulationSettings: () => ({ success: true }),
    },
    members: { settleMember: () => {}, getMemberActor: () => ({ pilotSkills: [] }), reviewShip: async (id) => onReview(id), recordLoss: () => ({ success: true }) },
    ladders: { getLadder: () => [ORE_RUNG], listCareers: () => ["miner"] },
    idleMining: {
      plan: (request) => ({
        success: true,
        data: { systemID: request.homeSystemID, beltID: 9, jumps: 0, minedMs: 1, cyclesRun: 1, allocations: [{ entityID: 9, requestedQuantity: 5, transferredQuantity: 5, yieldTypeID: 1230 }] },
      }),
      commit: () => ({ success: true, data: { ore: [{ typeID: 1230, quantity: 5 }] } }),
    },
    oreMarket: {
      price: async ({ ore }) => ({ success: true, data: { sales: ore.map((entry) => ({ ...entry, value: 10 * entry.quantity })), marketAnswered: true } }),
      deliver: async () => ({ success: true }),
    },
    wallets: { post: () => ({ success: true }) },
    corpWallet: { adjust: async () => ({ success: true }) },
    treasury: { recordWindow: (window) => { windows.push(window); return { success: true }; }, recordSkipped: () => {} },
    getCorporationRecord: () => ({ corporationID: CORP, taxRate: 0 }),
    DeadlineQueue,
    createRandom: () => () => 0.5,
    systemName: (id) => `System ${id}`,
    systemSecurity: () => 0.9,
    miningHullClassOf: () => "barge",
    now: () => clock.t,
    setTimer: () => null,
    clearTimer: () => {},
  });
  return {
    simulation, ledger, rows, repo, clock, windows, warnings, stored,
    row: () => rows.get(MINER_ID),
    advance: (ms) => { clock.t += ms; },
    // The windows a pass settles now.
    settle: async () => { await simulation.kick(); },
  };
}

const naturalLength = (row) => {
  const { windowLengthMs } = require("../src/_secondary/playerCorporations/playerCorpSimulation");
  return windowLengthMs(row.actorNumber, row.serial);
};

test("the trip kinds are the trips of the plan (travel ahead of its ledger kind)", () => {
  assert.deepEqual([...TRIP_KINDS].sort(), ["courier", "haul", "kit", "pi", "relocate", "travel"]);
});

test("a haul claimed mid-window cuts it pro rata, starts no window until released, then windows resume from the release", async () => {
  const w = world();
  w.simulation.track(MINER_ID);
  w.advance(5 * MIN);
  assert.equal(w.ledger.claim(CORP, MINER_ID, { kind: "haul", ref: "haul:d-1", label: "Hauling ore" }).success, true);
  assert.deepEqual(w.simulation.holdOf(MINER_ID), { ref: "haul:d-1", kind: "haul", cutAtMs: T0 + 5 * MIN });

  // The cut window settles a minute after the cut (the grace in which a
  // failed start is undone), paid up to the cut.
  w.advance(MIN);
  await w.settle();
  assert.equal(w.windows.length, 1, "the cut window settles");
  const cut = w.row().lastWindow;
  assert.equal(cut.windowStartMs, T0);
  assert.equal(cut.windowEndMs, T0 + 5 * MIN, "pro rata: five minutes of work");
  assert.equal(cut.cutBy, "haul:d-1");
  assert.equal(cut.cutByOp, undefined, "only an op names an op");

  // An hour on the trip: no window.
  w.advance(59 * MIN);
  await w.settle();
  assert.equal(w.windows.length, 1, "held: no idle window during the trip");
  assert.equal(w.simulation.describeMemberWindow(MINER_ID, w.clock.t).nextWindowInSeconds, null);

  assert.equal(w.ledger.release(CORP, MINER_ID, "haul:d-1").data.released, true);
  const resumed = w.row();
  assert.equal(resumed.hold, null);
  assert.equal(resumed.settledThroughMs, T0 + 65 * MIN, "idle work resumes from the release");
  assert.equal(resumed.heldMs, 60 * MIN);

  w.advance(naturalLength(resumed));
  await w.settle();
  assert.equal(w.windows.length, 2);
  const next = w.row().lastWindow;
  assert.equal(next.windowStartMs, T0 + 65 * MIN, "the trip's hour is never paid as idle time");
  assert.equal(next.cutBy, undefined);
});

test("a member held on a ship pickup trip still reviews its ships once a window, so the trip can end", async () => {
  const reviews = [];
  const w = world({ onReview: (id) => reviews.push(id) });
  w.simulation.track(MINER_ID);
  w.advance(5 * MIN);
  assert.equal(w.ledger.claim(CORP, MINER_ID, { kind: "kit", ref: `kit:${MINER_ID}`, label: "Ship pickup trip" }).success, true);
  w.advance(MIN);
  await w.settle();
  assert.equal(w.windows.length, 1, "the cut window settles");
  const length = naturalLength(w.row());
  const before = reviews.length;

  // Many window lengths at the hub, well past the catch-up cap: a review each
  // time, never a window, and the held time is not skipped as a backlog.
  for (let i = 0; i < 12; i += 1) {
    w.advance(length);
    await w.settle();
  }
  assert.equal(w.windows.length, 1, "held: no idle window");
  assert.ok(reviews.length - before >= 10, `reviews while held (${reviews.length - before})`);
  assert.equal(w.row().settledThroughMs, T0 + 5 * MIN, "nothing skipped while held");
  assert.equal(Number(w.row().skippedMs) || 0, 0);
  assert.equal(w.simulation.describeMemberWindow(MINER_ID, w.clock.t).nextWindowInSeconds, null);

  // The review gives the trip up: the kit hold goes and windows resume.
  const releasedAt = w.clock.t;
  assert.equal(w.ledger.release(CORP, MINER_ID, `kit:${MINER_ID}`).data.released, true);
  assert.equal(w.row().hold, null);
  assert.equal(w.row().settledThroughMs, releasedAt);
});

test("endOp with no op id never ends a trip hold", () => {
  const w = world();
  w.simulation.track(MINER_ID);
  w.advance(5 * MIN);
  w.ledger.claim(CORP, MINER_ID, { kind: "haul", ref: "haul:d-1", label: "Hauling ore" });
  w.advance(10 * MIN);
  assert.equal(w.simulation.endOp(MINER_ID).data.held, false);
  assert.equal(w.simulation.holdOf(MINER_ID).ref, "haul:d-1");
});

test("a haul hold is not woken for ship reviews", async () => {
  const reviews = [];
  const w = world({ onReview: (id) => reviews.push(id) });
  w.simulation.track(MINER_ID);
  w.advance(5 * MIN);
  w.ledger.claim(CORP, MINER_ID, { kind: "haul", ref: "haul:d-1", label: "Hauling ore" });
  w.advance(MIN);
  await w.settle();
  const before = reviews.length;
  w.advance(3 * naturalLength(w.row()));
  await w.settle();
  assert.equal(reviews.length, before);
});

test("a window already settling finishes as it was; the time after it up to the claim is idle work", async () => {
  const w = world();
  w.simulation.track(MINER_ID);
  // The window's end is past and it is in the middle of settling.
  const pending = { key: `pcs:${MINER_ID}:1`, serial: 1, stage: "priced", activity: "mining", windowStartMs: T0, windowEndMs: T0 + 20 * MIN };
  w.rows.set(MINER_ID, { ...w.row(), pending });
  w.advance(25 * MIN);
  assert.equal(w.ledger.claim(CORP, MINER_ID, { kind: "courier", ref: "courier:7" }).success, true);
  assert.equal(w.simulation.holdOf(MINER_ID).cutAtMs, T0 + 25 * MIN, "cut at the claim");
  await w.settle();
  const settled = w.row().lastWindow;
  assert.deepEqual([settled.windowStartMs, settled.windowEndMs], [T0, T0 + 20 * MIN], "the settling window finishes as it was");
  assert.equal(settled.cutBy, undefined, "and is not marked as cut");
  w.advance(60 * MIN);
  await w.settle();
  const gap = w.row().lastWindow;
  assert.deepEqual([gap.windowStartMs, gap.windowEndMs, gap.cutBy], [T0 + 20 * MIN, T0 + 25 * MIN, "courier:7"], "then the five idle minutes before the claim");
  assert.equal(w.row().serial, 3, "then held: no new window");
  assert.equal(w.simulation.holdOf(MINER_ID).ref, "courier:7");
});

test("an install, a delivery or a trade claim does not cut the window", async () => {
  for (const kind of ["install", "deliver", "trade"]) {
    const w = world();
    w.simulation.track(MINER_ID);
    w.advance(5 * MIN);
    assert.equal(w.ledger.claim(CORP, MINER_ID, { kind, ref: `${kind}:x` }).success, true);
    assert.equal(w.simulation.holdOf(MINER_ID), null, kind);
    const length = naturalLength(w.row());
    w.advance(length);
    await w.settle();
    assert.equal(w.row().lastWindow.windowEndMs - w.row().lastWindow.windowStartMs, length, `${kind}: a whole window`);
  }
});

test("an op claim in the ledger is left to the ops' own calls", () => {
  const w = world();
  w.simulation.track(MINER_ID);
  assert.equal(w.ledger.claim(CORP, MINER_ID, { kind: "op", ref: `op:5:${MINER_ID}` }).success, true);
  assert.equal(w.simulation.holdOf(MINER_ID), null);
});

test("reconcile's release of an orphan trip resumes windows", async () => {
  const w = world();
  w.ledger.registerSource("deliveries", () => [], ["haul"]);
  w.simulation.track(MINER_ID);
  w.advance(5 * MIN);
  w.ledger.claim(CORP, MINER_ID, { kind: "haul", ref: "haul:gone" });
  w.advance(MIN);
  await w.settle();
  w.advance(29 * MIN);
  w.ledger.reconcile(CORP);
  assert.equal(w.simulation.holdOf(MINER_ID).ref, "haul:gone", "one pass of grace");
  w.advance(MIN);
  const out = w.ledger.reconcile(CORP);
  assert.deepEqual(out.released.map((entry) => entry.ref), ["haul:gone"]);
  assert.equal(w.simulation.holdOf(MINER_ID), null);
  assert.equal(w.row().settledThroughMs, T0 + 36 * MIN);
  w.advance(naturalLength(w.row()));
  await w.settle();
  assert.equal(w.row().lastWindow.windowStartMs, T0 + 36 * MIN);
});

test("reconcile's claim-back of a live trip holds the member", () => {
  const w = world();
  w.ledger.registerSource("pi", () => [{ memberID: MINER_ID, kind: "pi", ref: `pi:${MINER_ID}:40000001` }], ["pi"]);
  w.simulation.track(MINER_ID);
  w.advance(3 * MIN);
  assert.equal(w.ledger.reconcile(CORP).reclaimed.length, 1);
  assert.deepEqual(w.simulation.holdOf(MINER_ID), { ref: `pi:${MINER_ID}:40000001`, kind: "pi", cutAtMs: T0 + 3 * MIN });
});

test("a trip whose start fails at once does not chop the window", async () => {
  const w = world();
  w.simulation.track(MINER_ID);
  w.advance(5 * MIN);
  w.ledger.claim(CORP, MINER_ID, { kind: "haul", ref: "haul:d-2" });
  w.advance(2000);
  w.ledger.release(CORP, MINER_ID, "haul:d-2");
  assert.equal(w.simulation.holdOf(MINER_ID), null);
  const length = naturalLength(w.row());
  w.advance(length);
  await w.settle();
  assert.equal(w.row().lastWindow.windowEndMs - w.row().lastWindow.windowStartMs, length, "the window keeps its natural end");
});

test("a restart with a trip hold on the row stays held; one whose ledger entry is gone resumes", async () => {
  const first = world();
  first.simulation.track(MINER_ID);
  first.advance(5 * MIN);
  first.ledger.claim(CORP, MINER_ID, { kind: "kit", ref: `kit:${MINER_ID}` });
  first.advance(MIN);
  await first.settle();
  assert.equal(first.windows.length, 1);
  first.simulation.stop();

  // Same rows and ledger, a new runtime.
  const second = world({ rows: first.rows, repo: first.repo, clock: first.clock });
  second.simulation.start();
  const synced = syncTripHolds({ ledger: second.ledger, simulation: second.simulation, members: [...second.stored.values()], now: () => second.clock.t });
  assert.deepEqual(synced, { begun: [], ended: [] }, "the ledger still holds the trip");
  second.advance(90 * MIN);
  await second.settle();
  assert.equal(second.windows.length, 0, "still held after the restart");
  assert.equal(second.row().serial, 2);
  assert.equal(second.simulation.holdOf(MINER_ID).ref, `kit:${MINER_ID}`);

  // The ledger entry went while the server was down: the next start resumes it.
  second.repo.remove("t", `/memberLedger/${CORP}/${MINER_ID}`);
  second.simulation.stop();
  const third = world({ rows: first.rows, repo: first.repo, clock: first.clock });
  third.simulation.start();
  const ended = syncTripHolds({ ledger: third.ledger, simulation: third.simulation, members: [...third.stored.values()], now: () => third.clock.t });
  assert.deepEqual(ended.ended, [{ memberID: MINER_ID, ref: `kit:${MINER_ID}` }]);
  assert.equal(third.simulation.holdOf(MINER_ID), null);
  assert.equal(third.row().settledThroughMs, third.clock.t);
});

test("a trip the ledger holds with no hold on the row is held from its claim at start", () => {
  const w = world();
  w.simulation.track(MINER_ID);
  // Claimed before the simulation listened (or before this step).
  w.repo.write("t", `/memberLedger/${CORP}/${MINER_ID}`, { memberID: MINER_ID, kind: "haul", ref: "haul:old", sinceMs: T0 + 4 * MIN });
  w.advance(10 * MIN);
  const synced = syncTripHolds({ ledger: w.ledger, simulation: w.simulation, members: [...w.stored.values()], now: () => w.clock.t });
  assert.deepEqual(synced.begun, [{ memberID: MINER_ID, ref: "haul:old" }]);
  assert.equal(w.simulation.holdOf(MINER_ID).cutAtMs, T0 + 4 * MIN);
});

test("ops behave as before: beginOp/endOp cut with the op's id and read old rows", async () => {
  const w = world();
  w.simulation.track(MINER_ID);
  w.advance(5 * MIN);
  assert.equal(w.simulation.beginOp(MINER_ID, "op-1").data.cutAtMs, T0 + 5 * MIN);
  assert.deepEqual(w.simulation.opHold(MINER_ID), { opID: "op-1", cutAtMs: T0 + 5 * MIN });
  await w.settle();
  assert.equal(w.row().lastWindow.cutByOp, "op-1");
  assert.equal(w.simulation.describeMemberWindow(MINER_ID, w.clock.t).onOp, "op-1");
  w.advance(MIN / 2);
  w.simulation.endOp(MINER_ID, "op-1");
  assert.equal(w.row().settledThroughMs, T0 + 5 * MIN + MIN / 2, "an op is never undone, however short");
  assert.equal(w.row().opMs, MIN / 2);

  // A row saved before holds were general: row.op.
  const old = world();
  old.simulation.track(MINER_ID);
  const { hold: _hold, ...plain } = old.row();
  old.rows.set(MINER_ID, { ...plain, op: { opID: "op-9", cutAtMs: T0 } });
  assert.deepEqual(old.simulation.holdOf(MINER_ID), { ref: "op:op-9", kind: "op", cutAtMs: T0 });
  assert.equal(old.simulation.describeMemberWindow(MINER_ID, T0).onOp, "op-9");
  old.advance(10 * MIN);
  assert.equal(old.simulation.endHold(MINER_ID, "haul:x").data.held, false, "another ref does not end it");
  old.simulation.endOp(MINER_ID, "op-9");
  const ended = old.row();
  assert.equal(ended.op, undefined, "the old field goes");
  assert.equal(ended.hold, null);
  assert.equal(ended.settledThroughMs, T0 + 10 * MIN);
});

test("the ledger listener: once per new entry, kind on release, a throwing listener never reaches the claimer", () => {
  const events = [];
  const repo = memoryRepo();
  const ledger = createMemberLedger({
    repo, table: "t",
    onClaim: (event) => events.push(["claim", event.kind, event.ref]),
    onRelease: (event) => events.push(["release", event.kind, event.ref]),
  });
  ledger.claim(CORP, MINER_ID, { kind: "haul", ref: "haul:1" });
  ledger.claim(CORP, MINER_ID, { kind: "haul", ref: "haul:1" });
  ledger.claim(CORP, MINER_ID, { kind: "pi", ref: "pi:1" });
  ledger.release(CORP, MINER_ID, "haul:other");
  ledger.release(CORP, MINER_ID, "haul:1");
  assert.deepEqual(events, [["claim", "haul", "haul:1"], ["release", "haul", "haul:1"]]);

  const warnings = [];
  const throwing = createMemberLedger({
    repo: memoryRepo(), table: "t", log: { warn: (line) => warnings.push(line) },
    onClaim: () => { throw new Error("boom"); },
    onRelease: () => { throw new Error("boom"); },
  });
  assert.equal(throwing.claim(CORP, MINER_ID, { kind: "haul", ref: "haul:1" }).success, true);
  assert.equal(throwing.release(CORP, MINER_ID, "haul:1").data.released, true);
  assert.equal(warnings.length, 2);
});

test("the dispatcher offers trip-kind work only to members whose own work it is", async () => {
  // An industrialist with no sub: its own role is industrialist, not hauler.
  const members = [{ memberID: 90000003, career: "industrialist", homeStationID: 60000001 }];
  const run = async (kind, needs) => {
    const queue = createWorkQueue({
      repo: memoryRepo(), table: "t", now: () => T0, ledger: createMemberLedger({ repo: memoryRepo(), table: "t" }),
      members: () => members, log: { info: () => {}, warn: () => {} },
    });
    const started = [];
    queue.consumer({
      type: "job", kind, roles: ["hauler"],
      fit: () => ({ cost: 0 }),
      start: (corpID, order, member) => { started.push(member.memberID); return { success: true, ref: "r" }; },
      finished: () => false,
    });
    // The order's needs let an industrialist take it; the consumer's roles say whose own work it is.
    queue.publish(CORP, "p", [{ orderID: "job:1", type: "job", needs }]);
    await queue.dispatch(CORP);
    return started;
  };
  assert.deepEqual(await run("install", { roles: ["industrialist"] }), [90000003], "instant work goes to anyone who fits");
  assert.deepEqual(await run("haul", { roles: ["industrialist"] }), [], "a trip is not offered as other work");
  assert.deepEqual(await run("haul", { onlyMemberID: 90000003 }), [90000003], "a trip only for that member is its own work");
});

test("production Simulation wiring forwards both accepted fleet owners after Ops is constructed", () => {
  const fs = require("node:fs"), path = require("node:path"), { parse } = require("acorn");
  const source = fs.readFileSync(path.join(__dirname, "../src/_secondary/playerCorporations/wiring.js"), "utf8");
  const calls = [];
  function visit(node) {
    if (!node || typeof node !== "object") return;
    if (node.type === "CallExpression" && node.callee?.type === "Identifier" && node.callee.name === "createSimulation") calls.push(node);
    for (const [key, value] of Object.entries(node)) {
      if (key === "start" || key === "end") continue;
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value === "object") visit(value);
    }
  }
  visit(parse(source, { ecmaVersion: "latest", sourceType: "script" }));
  assert.equal(calls.length, 1, "check the actual production factory call, not a hand-wired test copy");
  const options = calls[0].arguments[0];
  assert.equal(options.type, "ObjectExpression");
  const selected = options.properties.filter(property => ["acceptedOpOf", "acceptedReleaseOf"].includes(property.key?.name));
  const expressions = selected.map(property => source.slice(property.start, property.end)).join(",");
  const { callbacks, setOwner } = new Function("let ops = null; const callbacks = {" + expressions + "}; return { callbacks, setOwner(next) { ops = next; } };")();
  assert.equal(typeof callbacks.acceptedOpOf, "function");
  assert.equal(typeof callbacks.acceptedReleaseOf, "function");
  const member = { characterID: 9108101, corporationID: 98000001 }, opID = "98000001-1";
  assert.equal(callbacks.acceptedOpOf(member), null);
  assert.equal(callbacks.acceptedReleaseOf(member, opID), undefined, "unconstructed Ops cannot grant release");
  const held = {}, released = { success: true, data: {}, isCurrent: () => true }, observed = [];
  const owner = {
    acceptedCareerHold(id) { assert.equal(this, owner); observed.push(["hold", id]); return held; },
    acceptedCareerRelease(pilot, operationID) { assert.equal(this, owner); observed.push(["release", pilot, operationID]); return released; },
  };
  setOwner(owner);
  assert.equal(callbacks.acceptedOpOf(member), held);
  assert.equal(callbacks.acceptedReleaseOf(member, opID), released, "preserve the exact release proof and freshness function");
  assert.deepEqual(observed, [["hold", member.characterID], ["release", member, opID]]);
});
