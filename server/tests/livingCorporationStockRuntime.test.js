"use strict";

// The ledger, wired to the world that uses it.
//
// livingCorporationStock.test.js proves the ledger's own arithmetic against a
// scratch repository. This file proves the part that arithmetic cannot: that a
// real population gets stocked, that losing a ship debits the corporation that
// owned it, and that running a corporation dry actually changes what its pilots
// fly. Before the ledger, a loss incremented `actor.replacementCount` and an
// identical hull appeared.
//
// These need the static universe, because the population plan walks the real
// route table. World lane; they skip in the fast one.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;

const repoRoot = path.join(__dirname, "..", "..");
const config = require(path.join(repoRoot, "server/src/config"));

const GROUNDING_GATE = "livingUniverseCorporationStockGroundUnsuppliedPilots";

// The deficit path below is the gate's *off* behaviour, so pin it rather than
// inheriting whatever the operator has in config/xeve.json -- this file went
// red the moment somebody turned grounding on for their world.
function withGroundingOff(body) {
  const had = Object.prototype.hasOwnProperty.call(config, GROUNDING_GATE);
  const previous = config[GROUNDING_GATE];
  config[GROUNDING_GATE] = false;
  try {
    return body();
  } finally {
    if (had) {
      config[GROUNDING_GATE] = previous;
    } else {
      delete config[GROUNDING_GATE];
    }
  }
}

// An instance of its own rather than the process singleton, built on first use so a skipped run
// still does not load the runtime. Running a corporation dry is the point of this file, and on
// the singleton it was the next file's corporation that was dry.
let runtimeApi = null;
function runtime() {
  if (!runtimeApi) {
    runtimeApi = require(path.join(
      repoRoot,
      "server/src/space/npc/ambientTraffic/livingUniverseRuntime",
    )).createLivingUniverseRuntime();
  }
  return runtimeApi;
}

const { emptyShelf, deliverFit } = require("./helpers/deploymentStock");
const T1 = 1_700_000_000_000;
let populationEpoch = T1;

// A small population is enough: this is about the ledger, not about coverage of
// the route table.
function stockedPopulation(size = 40) {
  const api = runtime();
  // Recovery receipts survive runtime resets; each disposable world has its
  // own epoch even when its actor numbers repeat.
  const nowMs = ++populationEpoch;
  const state = api.plan.buildPopulationPlan(size, nowMs);
  api._testing.setRuntimeStateForTest(state, nowMs);
  const ledger = api.machines.getCorporationStockLedger();
  ledger.clear();
  const result = api.machines.ensureCorporationStockGenesis(state, nowMs);
  return { api, state, ledger, result, nowMs };
}

// An ordinary pilot: employed, in a hull, and with nothing cheaper to drop to.
// The last clause matters since the hull ladder landed -- a pirate placed on an
// imported package doctrine now carries a fallback fit, and losing its ship
// swaps the hull instead of taking the deficit these cases are about.
function anyActor(state) {
  return Object.values(state.actors).find((actor) => (
    Number(actor.corporationID) > 0 &&
    Number(actor.shipTypeID) > 0 &&
    !actor.fallbackDoctrineID
  ));
}

test("genesis issues every flying pilot the hull it is already in", { skip }, () => {
  const { state, ledger, result } = stockedPopulation();

  const eligible = Object.values(state.actors).filter((actor) => (
    Number(actor.corporationID) > 0 && Number(actor.shipTypeID) > 0
  ));
  assert.ok(eligible.length > 0, "the population must have pilots with employers");
  assert.equal(result.issued, eligible.length);

  // A pilot owns nothing. What it holds is corporation property, and the ledger
  // is what says so.
  for (const actor of eligible) {
    assert.equal(actor.stockDrawn, true);
  }
  const summary = ledger.getSummary();
  assert.equal(summary.issued, eligible.length);
  assert.equal(summary.deficits, 0);
});

test("genesis is idempotent, so a restart grants nothing", { skip }, () => {
  const { api, state, ledger } = stockedPopulation();
  const afterFirst = ledger.getSummary();

  const second = api.machines.ensureCorporationStockGenesis(state, T1 + 1_000);

  assert.equal(second.granted, 0);
  assert.equal(second.issued, 0);
  assert.deepEqual(ledger.getSummary(), afterFirst);
});

test("a resize stocks and issues only the pilots it minted", { skip }, () => {
  const { api, state, ledger } = stockedPopulation(40);
  const issuedBefore = ledger.getSummary().issued;

  const grown = api.plan.reconcilePopulationPlan(state, 120, T1 + 3_600_000);
  api._testing.setRuntimeStateForTest(grown.state, T1 + 3_600_000);
  const result = api.machines.ensureCorporationStockGenesis(grown.state, T1 + 3_600_000);

  // The pilots that survived the resize keep the hulls they already held, so
  // only the new ones are issued anything.
  assert.ok(result.issued > 0, "new pilots must be issued hulls");
  assert.equal(ledger.getSummary().issued, issuedBefore + result.issued);
});

test("losing a ship debits the corporation that owned it", { skip }, () => {
  const { api, state, ledger, nowMs } = stockedPopulation();
  const actor = anyActor(state);
  const corporationID = Number(actor.corporationID);
  const shipTypeID = Number(actor.shipTypeID);
  const before = ledger.getStock(corporationID, shipTypeID);
  const originalIssueToken = actor.stockReservationID;

  api.machines.recordShipDestruction(actor, "physical", { nowMs });

  const after = ledger.getStock(corporationID, shipTypeID);
  // internal-docs/DECISIONS-queue-20261002.md, Capsuleer respawn design (3 Oct):
  // the clone prepares at home before taking a finite replacement fit.
  assert.equal(after.lost, Number(before.lost || 0) + 1);
  assert.equal(after.onHand, Number(before.onHand));
  assert.equal(ledger.deployments.getIssue(corporationID, originalIssueToken).status, "lost");
  assert.equal(actor.stockDrawn, false);
  const recovery = api.capsuleers.get(actor);
  assert.equal(recovery.phase, "home");
  api.capsuleers.tick(recovery.readyAtMs);
  assert.equal(actor.stockDrawn, true);
  assert.equal(ledger.getStock(corporationID, shipTypeID).onHand, Number(before.onHand) - 1);
  assert.notEqual(actor.stockReservationID, originalIssueToken);
  const settled = ledger.getSummary();
  api.capsuleers.tick(recovery.readyAtMs + 1);
  assert.deepEqual(ledger.getSummary(), settled, "recovery must not issue another fit");
  assert.equal(state.metrics.stockHullsLost, 1);
  assert.equal(state.metrics.stockReplacementsIssued, 1);
  assert.ok(
    ledger.listReceipts(5).some((receipt) => receipt.kind === "loss"),
    "the loss must be receipted",
  );
});

test("a corporation with nothing left cannot supply a replacement", { skip }, () => {
  withGroundingOff(() => {
    const { api, state, ledger, nowMs } = stockedPopulation();
    const actor = anyActor(state);
    const corporationID = Number(actor.corporationID);
    const shipTypeID = Number(actor.shipTypeID);

    // Empty the shelf for this hull, leaving only what pilots are already holding.
    emptyShelf(ledger, actor);
    const factionID = require("../src/space/npc/ambientTraffic/factionProductionOwners")
      .getEmployer(corporationID).factionID;
    assert.equal(ledger.factionResources.available(factionID, shipTypeID, actor.homeStationID), 0);

    assert.equal(api.machines.drawHullForActor({ ...actor, actorID: "empty-probe" }, shipTypeID), "refused");

    // And the world does something about it rather than replacing the hull out of
    // nothing. This pilot's doctrine declares no fallback, so there is nothing
    // cheaper for it to drop to and the shortfall is receipted as a deficit
    // instead of passing silently.
    const deficitsBefore = ledger.getSummary().deficits;
    api.machines.recordShipDestruction(actor, "physical", { nowMs });
    assert.equal(ledger.getSummary().deficits, deficitsBefore);
    assert.equal(actor.stockDrawn, false);
    api.capsuleers.tick(api.capsuleers.get(actor).readyAtMs);
    assert.equal(actor.stockDrawn, false, "a clone cannot manufacture a fit on an empty shelf");
    assert.equal(api.capsuleers.get(actor).blocker, "CAPSULEER_WAITING_FOR_FINITE_FIT");
  });
});

test("the runtime counts refusals where an operator can see them", { skip }, () => {
  const { api, state, ledger, nowMs } = stockedPopulation();
  const actor = anyActor(state);
  const corporationID = Number(actor.corporationID);
  const shipTypeID = Number(actor.shipTypeID);
  emptyShelf(ledger, actor);

  api.machines.recordShipDestruction(actor, "physical", { nowMs });
  // The owner-approved home preparation precedes the stock request; see the
  // Capsuleer respawn design in internal-docs/DECISIONS-queue-20261002.md (3 Oct).
  assert.equal(Number(state.metrics.stockRefusals || 0), 0);
  const readyAtMs = api.capsuleers.get(actor).readyAtMs;
  api.capsuleers.tick(readyAtMs);

  assert.ok(
    Number(state.metrics.stockRefusals) > 0,
    "a refused replacement must be counted, because it is the shortage the economy answers",
  );
  assert.equal(state.metrics.stockHullsLost, 1);
  assert.equal(state.metrics.stockRefusals, 1);
  api.capsuleers.tick(readyAtMs + 60_000);
  assert.equal(state.metrics.stockRefusals, 1, "a retry must not count the same shortage twice");
});

// ---------------------------------------------------------------------------
// Genesis, meeting the hull ladder
// ---------------------------------------------------------------------------
//
// Both of genesis's inputs changed underneath it on 2026-09-01 and neither suite
// noticed, because neither mentioned a package doctrine or a skill tier. The
// ladder moves 136 of 400 pilots onto imported package hulls -- a different
// `shipTypeID` -- and `doctrineSkillTierForDoctrineID` now returns a real tier
// for those, where before it returned "" for every pilot in the world. Genesis
// keys stock on `(corporation, hull)` and passes that tier into `ledger.credit`,
// so both changes land squarely on it.
//
// 400 rather than the 40 the cases above use: the ladder only reaches police and
// pirate pilots, and a small population may not draw one.
function ladderActors(state) {
  return Object.values(state.actors).filter((actor) => (
    String(actor.doctrineID || "").startsWith("package_") &&
    Number(actor.corporationID) > 0 &&
    Number(actor.shipTypeID) > 0
  ));
}

test("genesis stocks the hull the ladder put the pilot in", { skip }, () => {
  const { state, ledger } = stockedPopulation(400);
  const placed = ladderActors(state);
  assert.ok(placed.length > 0, "no pilot was placed on a package hull by the ladder");

  // Every ladder pilot's CURRENT hull has a stock row it was issued out of. A
  // genesis that ran before the ladder -- or off the profile row the pilot was
  // minted with -- leaves a hole here, because the pre-ladder hull is a
  // different type ID.
  for (const actor of placed) {
    const row = ledger.getStock(Number(actor.corporationID), Number(actor.shipTypeID));
    assert.ok(row, `${actor.actorID} flies a hull its corporation was never stocked with`);
    assert.ok(Number(row.issued) > 0, `${actor.actorID}'s hull was stocked but never issued`);
    assert.equal(actor.stockDrawn, true);
  }

  // And nothing was stocked that nobody flies: the keys the ledger holds are
  // exactly the keys the finished population asks for.
  const flown = new Set(Object.values(state.actors)
    .filter((actor) => Number(actor.corporationID) > 0 && Number(actor.shipTypeID) > 0)
    .map((actor) => `${actor.corporationID}:${actor.shipTypeID}`));
  for (const key of flown) {
    const [corporationID, shipTypeID] = key.split(":").map(Number);
    assert.ok(ledger.getStock(corporationID, shipTypeID), `nothing stocked for ${key}`);
  }
});

test("a package hull's stock row carries the skill tier it demands", { skip }, () => {
  const { state, ledger } = stockedPopulation(400);
  const placed = ladderActors(state);
  assert.ok(placed.length > 0, "no pilot was placed on a package hull by the ladder");

  // The tier on the row is what the HULL demands, not what this pilot earned --
  // that distinction is what `drawHullForActor` compares on. It was "" for every
  // row in the world until the ladder started spawning package doctrines, so a
  // non-empty one here is the whole point.
  const tiered = placed.filter((actor) => {
    const row = ledger.getStock(Number(actor.corporationID), Number(actor.shipTypeID));
    return row && String(row.skillTier || "") !== "";
  });
  assert.ok(
    tiered.length > 0,
    "no stock row carries a skill tier, so the tier never reached ledger.credit",
  );
  for (const actor of tiered) {
    const row = ledger.getStock(Number(actor.corporationID), Number(actor.shipTypeID));
    assert.ok(
      ["entry", "competent", "experienced", "specialist"].includes(row.skillTier),
      `${row.hullName} was stocked at an undeclared tier "${row.skillTier}"`,
    );
  }
});
