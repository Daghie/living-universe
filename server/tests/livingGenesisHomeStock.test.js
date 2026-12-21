"use strict";

// Where a pilot's first ships are credited, and when a newer world may be granted.
//
// #242 credits each pilot one issued ship and two complete spare fits. The user's
// rule for a first generation: the goods are at THAT PILOT'S home station, under
// its employer, and replacements travel by hauler from there. The world that was
// played already credited genesis at each pilot's own home station (3,361 of 3,361
// pilots that kept their employer match), so the rule is tested rather than
// changed. docs/EMPIRE-ECONOMY.md's "lowest-ID authorized headquarters" sentence
// is about older shared balances with no address, not about ship grants.
//
// The second half is the world-newer-than-ledger rule: a population built after
// the ledger's genesis may grant a pilot nobody was ever granted for, and never a
// pilot that any corporation was ever granted for, whoever employs it now.
// The 3 Oct 2026 #257 owner decision separately allows one correction per actor
// slot for our-error rebuilds, without requiring same-person continuity.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const { createFixtureSaveRetry } = require("./helpers/retryBusyFixtureSave");

// Replay a busy fixture from its fresh state and cleared ledger; keep its original result assertions.
function fixtureTest(name, options, run) {
  return test(name, options, async t => createFixtureSaveRetry(t, {
    resetFixture: () => require("../src/space/npc/ambientTraffic/livingCorporationStock").createCorporationStockLedger().clear(),
    resetTables: ["livingCorporationStock"],
  })(run));
}
const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;

const T1 = 1_700_000_000_000;
const HOUR = 3_600_000;

function build() {
  const runtime = require("../src/space/npc/ambientTraffic/livingUniverseRuntime")
    .createLivingUniverseRuntime({
      livingEconomyRuntime: {
        shouldHoldReplacementFlight: () => false,
        getAllocationRetirementBlockers: () => [],
      },
    });
  return runtime;
}

function fresh(runtime, size, now = T1) {
  const state = runtime.plan.buildPopulationPlan(size, now);
  runtime._testing.setRuntimeStateForTest(state, now);
  const ledger = runtime.machines.getCorporationStockLedger();
  ledger.clear();
  return { state, ledger };
}

const grantToken = actor => `pilot-genesis:${actor.actorID}`;
const grantOf = (ledger, actor) => ledger.deployments.getIssue(actor.corporationID, grantToken(actor));

function balances(ledger) {
  const totals = new Map();
  for (const row of ledger.factionResources.listBalances()) {
    if (!(row.available > 0)) continue;
    totals.set(`${row.factionID}:${row.stationID}:${row.typeID}`, row.available);
  }
  return totals;
}

function expectedAvailable(ledger, actors) {
  // #287: a hauler may draw a larger finite fit from shared stock while all
  // three small starter fits remain. Count full grants minus actual issues,
  // rather than assuming every pilot drew one third of its own grant.
  const expected = new Map();
  for (const actor of actors) {
    const grant = grantOf(ledger, actor);
    assert.ok(grant, `${actor.actorID} has a genesis grant`);
    for (const item of grant.items) {
      const key = `${actor.factionID}:${grant.stationID}:${item.typeID}`;
      expected.set(key, (expected.get(key) || 0) + item.quantity);
    }
  }
  for (const actor of actors) {
    const issue = ledger.deployments.getIssue(actor.corporationID, actor.stockReservationID);
    assert.equal(issue?.status, "issued", `${actor.actorID} has one actual issued fit`);
    assert.equal(issue.actorID, actor.actorID);
    assert.equal(Number(issue.shipTypeID), Number(actor.shipTypeID));
    assert.equal(Number(issue.stationID), Number(actor.homeStationID));
    for (const item of issue.items) {
      const key = `${actor.factionID}:${issue.stationID}:${item.typeID}`;
      expected.set(key, (expected.get(key) || 0) - item.quantity);
    }
  }
  return expected;
}

// #252 d9789f2b: the one-time alternate equipment sets have their own
// authority and tokens. Cost the authored fit difference independently of
// balances, then prove that each receipt credits exactly that set at home.
function expectedMiningKits(ledger, actors) {
  const resolveFit = require("../src/space/npc/ambientTraffic/livingDeploymentFits")
    .createDeploymentFitResolver(require("../src/space/npc/npcData"));
  const { kitItems } = require("../src/_secondary/multiRoleMiningFits");
  const { AUTHORITY, tokenFor } = require("../src/_secondary/multiRoleMiningKits");
  const expected = new Map();
  let sets = 0, units = 0;
  for (const actor of actors) for (const family of ["ice", "gas"]) {
    const items = kitItems(actor, family, resolveFit);
    if (!items.length) continue;
    const receipt = ledger.deployments.getIssue(actor.corporationID, tokenFor(actor.actorID, family));
    assert.ok(receipt, `${actor.actorID} has its ${family} set`);
    assert.equal(receipt.authority, AUTHORITY);
    assert.equal(receipt.status, "credited");
    assert.equal(receipt.actorID, actor.actorID);
    assert.equal(Number(receipt.stationID), Number(actor.homeStationID));
    assert.deepEqual(receipt.items, items);
    assert.ok(items.every(item => item.typeID !== actor.shipTypeID), "equipment sets grant no hull");
    sets++;
    for (const item of items) {
      const key = `${actor.factionID}:${actor.homeStationID}:${item.typeID}`;
      expected.set(key, (expected.get(key) || 0) + item.quantity);
      units += item.quantity;
    }
  }
  return { expected, sets, units };
}

const miningKitReceipts = ledger => ledger.factionResources.listCustody()
  .filter(row => row.authority === "living-universe-mining-kits");

fixtureTest("a first generation credits every pilot's fits at its own home station, in every faction", { skip, timeout: 170000 }, () => {
  const runtime = build();
  const { state, ledger } = fresh(runtime, 1000);
  const result = runtime.machines.ensureCorporationStockGenesis(state, T1);
  const actors = Object.values(state.actors);
  assert.equal(result.granted, actors.length);
  assert.equal(result.issued, actors.length);
  assert.equal(result.deficits, 0);

  const factions = new Set();
  const rolesByFaction = new Map();
  let awayFromHeadquarters = 0;
  const headquarters = new Map(state.corporateTerritories.corporations.map(c => [
    Number(c.corporationID), new Set(c.bases.filter(b => b.kind === "headquarters").map(b => Number(b.stationID))),
  ]));
  for (const actor of actors) {
    const grant = grantOf(ledger, actor);
    assert.equal(Number(grant.stationID), Number(actor.homeStationID), `${actor.actorID} granted at home`);
    assert.equal(Number(grant.corporationID), Number(actor.corporationID), `${actor.actorID} under its employer`);
    assert.equal(actor.stockDrawn, true);
    assert.equal(Number(actor.stockBaseStationID), Number(actor.homeStationID));
    factions.add(Number(actor.factionID));
    if (!rolesByFaction.has(Number(actor.factionID))) rolesByFaction.set(Number(actor.factionID), new Set());
    rolesByFaction.get(Number(actor.factionID)).add(actor.role);
    if (!headquarters.get(Number(actor.corporationID))?.has(Number(actor.homeStationID))) awayFromHeadquarters += 1;
  }
  assert.equal(factions.size, 9, "empire and pirate factions are all covered");
  const roles = ["market_operator", "manufacturer", "hauler", "miner", "mining_support",
    "salvager", "escort", "police", "combat"];
  for (const [factionID, factionRoles] of rolesByFaction) {
    assert.equal(factionRoles.has("shuttle"), false, `${factionID} converts shuttle places to haulers`);
    assert.equal(factionRoles.has("courier"), false, `${factionID} converts courier places to haulers`);
    for (const role of roles) assert.ok(factionRoles.has(role), `${factionID} includes ${role} entitlement`);
    // #267, 462a7a91a: fresh empire four-ship wings are police patrols;
    // pirate factions retain raiders. Saved pilots keep their existing roles.
    assert.equal(factionRoles.has("highsec_pirate"), ![500001, 500002, 500003, 500004].includes(factionID),
      `${factionID} grants the authored patrol or raider formation`);
  }
  assert.ok(awayFromHeadquarters > 0, "some pilots are based away from their corporation's headquarters");

  // Station balances equal exactly what the pilots at that station were granted
  // less the fit each drew: nothing pooled at a headquarters, nothing granted twice.
  const expected = expectedAvailable(ledger, actors);
  const kits = expectedMiningKits(ledger, actors);
  assert.equal(result.kitsGranted, kits.sets);
  assert.equal(result.kitUnitsGranted, kits.units);
  assert.equal(miningKitReceipts(ledger).length, kits.sets);
  for (const [key, quantity] of kits.expected) expected.set(key, (expected.get(key) || 0) + quantity);
  // Owner decision, 3 October 2026: the faction's frozen weapon-ammo
  // allowance includes these two spare fits and adds only the difference.
  for (const factionID of factions) {
    for (const line of ledger.factionResources.getStartingAmmo(factionID).lines) {
      for (const base of line.bases) {
        const key = `${factionID}:${base.stationID}:${line.typeID}`;
        expected.set(key, (expected.get(key) || 0) + base.quantity);
      }
    }
  }
  // Owner, 8 October 2026 (#275): salvage alone is an additional opening
  // allowance, 5,000 of every published type split between two workplaces.
  const types = require("../src/services/inventory/itemTypeRegistry").listItemTypes()
    .filter(type => type.published && ["Salvaged Materials", "Ancient Salvage"].includes(type.groupName));
  assert.equal(types.filter(type => type.groupName === "Salvaged Materials").length, 41);
  assert.equal(types.filter(type => type.groupName === "Ancient Salvage").length, 19);
  assert.equal(result.salvageGranted, 9 * 60 * 5000);
  for (const factionID of factions) {
    const plan = ledger.factionResources.getStartingSalvage(factionID);
    assert.equal(plan.bases.length, 2);
    for (const base of plan.bases) {
      assert.equal(base.quantity, 2500);
      for (const type of types) {
        const key = `${factionID}:${base.stationID}:${type.typeID}`;
        expected.set(key, (expected.get(key) || 0) + 2500);
      }
    }
  }
  const held = balances(ledger);
  for (const [key, quantity] of expected) assert.equal(held.get(key) || 0, quantity, key);
  for (const [key, quantity] of held) assert.equal(expected.get(key) || 0, quantity, `unexpected stock ${key}`);
});

fixtureTest("an interrupted genesis leaves nothing behind and a rerun, then a restart, conserves every unit", { skip, timeout: 170000 }, () => {
  const runtime = build();
  const { state, ledger } = fresh(runtime, 1000);
  const real = ledger.deployments.credit;
  let calls = 0;
  ledger.deployments.credit = function credit(details) {
    calls += 1;
    if (calls === 300) throw new Error("GENESIS_INTERRUPTED");
    return real.call(this, details);
  };
  try {
    assert.throws(() => runtime.machines.ensureCorporationStockGenesis(state, T1), /GENESIS_INTERRUPTED/);
  } finally {
    ledger.deployments.credit = real;
  }
  assert.equal(balances(ledger).size, 0, "a batch that threw credited nothing");
  assert.equal(ledger.isGenesisComplete(), false);
  assert.ok(Object.values(state.actors).every(actor => !actor.stockReservationID && actor.stockDrawn !== true));

  const first = runtime.machines.ensureCorporationStockGenesis(state, T1 + 1);
  assert.equal(first.granted, Object.keys(state.actors).length);
  const afterFirst = balances(ledger);
  const again = runtime.machines.ensureCorporationStockGenesis(state, T1 + 2);
  assert.equal(again.granted, 0, "a restart grants nobody twice");
  assert.equal(again.issued, 0);
  assert.deepEqual([...balances(ledger)].sort(), [...afterFirst].sort());
});

function settleOutgoing(state, ledger, at) {
  const supply = require("../src/space/npc/ambientTraffic/livingDeploymentSupply").createDeploymentSupply({
    getLedger: () => ledger,
    resolveFit: require("../src/space/npc/ambientTraffic/livingDeploymentFits")
      .createDeploymentFitResolver(require("../src/space/npc/npcData")),
    getReserveDepth: () => 2, getSkillTier: () => "", markActorDirty() {},
  });
  for (const record of Object.values(state.retirements || {})) {
    if (!state.flights[record.outgoingFlightID]) continue;
    for (const actorID of record.outgoingActorIDs) {
      const returned = supply.returnHeldFit(state.actors[actorID], record, at);
      assert.equal(returned.success, true, returned.errorMsg);
      assert.equal(returned.status, "returned");
    }
    record.state = "equipment_returned";
    record.equipmentSettledAtMs = at;
    record.heldEquipment = record.heldEquipment.map(row => ({ ...row, status: row.status === "none" ? "none" : "returned" }));
  }
}

fixtureTest("a growth pilot's grant lands at its home station and a retirement replacement is not granted", { skip, timeout: 170000 }, () => {
  const runtime = build();
  const { state: first, ledger } = fresh(runtime, 1000);
  runtime.machines.ensureCorporationStockGenesis(first, T1);
  const before = new Set(Object.keys(first.actors));
  // Owner no-reshuffle rule, internal-docs/DECISIONS-queue-20261002.md (3 Oct):
  // growth keeps working pilots; only an already committed retirement settles.
  const outgoing = Object.values(first.flights).find(flight =>
    flight.actorIDs.some(actorID => first.actors[actorID].role === "market_operator"));
  assert.ok(outgoing);
  outgoing.retirementOperationID = "saved-home-stock-retirement";

  const phase1 = runtime.plan.reconcilePopulationPlan(structuredClone(first), 1200, T1 + HOUR);
  settleOutgoing(phase1.state, ledger, T1 + HOUR + 1);
  const grown = runtime.plan.reconcilePopulationPlan(phase1.state, 1200, T1 + HOUR + 2).state;
  runtime._testing.setRuntimeStateForTest(grown, T1 + HOUR + 3);
  const minted = Object.values(grown.actors).filter(actor => !before.has(actor.actorID));
  const eligible = minted.filter(actor => actor.stockGrantEligible === true);
  const replacements = minted.filter(actor => actor.stockGrantEligible === false);
  assert.ok(eligible.length > 0, "growth created new beneficiaries");
  assert.ok(replacements.length > 0, "committed retirement created finite-stock replacements");

  const result = runtime.machines.ensureCorporationStockGenesis(grown, T1 + HOUR + 4);
  assert.equal(result.recovered, 0, "a staged growth genesis credit cannot also receive a correction grant");
  assert.equal(result.granted, eligible.length);
  for (const actor of eligible) {
    const grant = grantOf(ledger, actor);
    assert.ok(grant, `${actor.actorID} granted`);
    assert.equal(Number(grant.stationID), Number(actor.homeStationID));
    assert.equal(Number(grant.corporationID), Number(actor.corporationID));
  }
  for (const actor of replacements) assert.equal(grantOf(ledger, actor), null, `${actor.actorID} is not a new beneficiary`);
  for (const actor of Object.values(grown.actors)) {
    if (before.has(actor.actorID)) assert.ok(grantOf(ledger, actor), "existing pilots keep their single grant");
  }
});

function cloneAsNewPilot(state, source, number) {
  const actor = structuredClone(source);
  actor.actorID = `living_actor_${String(number).padStart(4, "0")}`;
  actor.stockReservationID = null;
  actor.stockDrawn = false;
  actor.awaitingStockShipTypeID = 0;
  delete actor.stockGrantEligible;
  state.actors[actor.actorID] = actor;
  return actor;
}

fixtureTest("a rebuilt world preserves genesis claims and corrects unsupplied reused slots once", { skip, timeout: 170000 }, () => {
  const runtime = build();
  const { state: original, ledger } = fresh(runtime, 1000);
  runtime.machines.ensureCorporationStockGenesis(original, T1);
  const frozen = ledger.deployments.genesis(() => []);

  // The same ledger, a rebuilt world. Three old pilot numbers come back under
  // another employer of their faction and at another station; three numbers are
  // new; one is a reshape replacement; one already holds an issued ship.
  const world2 = runtime.plan.buildPopulationPlan(1000, T1 + 2 * HOUR);
  world2.createdAtMs = Number(frozen.atMs) + 1;
  const all = Object.values(world2.actors);
  const reusedSlots = all.slice(0, 3);
  reusedSlots.forEach(actor => {
    assert.ok(grantOf(ledger, actor), "precondition: the old number was granted");
    const other = all.find(candidate => Number(candidate.factionID) === Number(actor.factionID) &&
      Number(candidate.corporationID) !== Number(actor.corporationID));
    assert.ok(other, "the faction has another employer");
    actor.corporationID = other.corporationID;
    actor.corporationName = other.corporationName;
    actor.homeStationID = other.homeStationID;
  });
  const brandNew = [9001, 9002, 9003].map((n, index) => cloneAsNewPilot(world2, all[20 + index], n));
  const replacement = cloneAsNewPilot(world2, all[30], 9004);
  replacement.stockGrantEligible = false;
  const holder = cloneAsNewPilot(world2, all[31], 9005);
  // "Already holds an issued ship" must be a REAL issue OF ITS OWN: a token the ledger has no record of
  // is a ghost claim (an earlier commit), cleared and drawn again - see the ghost-claim row below. Aliasing
  // another actor's issue would be a state checkDeparture refuses (issued.actorID !== actor.actorID).
  // The holder's own issue is drawn from station stock BEFORE beforeBalances, so the equation is unchanged.
  runtime._testing.setRuntimeStateForTest(world2, T1 + 2 * HOUR);
  assert.equal(runtime.machines.drawHullForActor(holder, holder.shipTypeID), "drawn", "precondition: the holder draws its own fit");
  const holderToken = holder.stockReservationID;
  const holderIssue = ledger.deployments.getIssue(Number(holder.corporationID), holderToken);
  assert.ok(holderIssue, "precondition: the holder's token is a real ledger issue");
  assert.equal(holderIssue.actorID, holder.actorID, "the holder's issue belongs to the holder, not to another pilot");
  assert.equal(holderIssue.status, "issued");
  holder.stockDrawn = true;
  // Every pilot of the rebuilt world that kept its number holds the ship the ledger
  // issued to that number; the three reused actor slots hold nothing, so the
  // ships issued to their old numbers are orphaned and go back to the pool.
  let orphanedUnits = 0;
  for (const actor of all) { actor.stockReservationID = original.actors[actor.actorID].stockReservationID; actor.stockDrawn = true; }
  for (const actor of reusedSlots) {
    const old = original.actors[actor.actorID];
    orphanedUnits += ledger.deployments.getIssue(old.corporationID, old.stockReservationID).items
      .reduce((sum, item) => sum + item.quantity, 0);
    actor.stockReservationID = null; actor.stockDrawn = false;
  }
  runtime._testing.setRuntimeStateForTest(world2, T1 + 2 * HOUR);
  assert.equal(holder.stockReservationID, holderToken);

  const beforeBalances = balances(ledger);
  const beforeKits = miningKitReceipts(ledger);
  const result = runtime.machines.ensureCorporationStockGenesis(world2, T1 + 2 * HOUR + 1);
  assert.equal(result.granted, brandNew.length, "only the three never-granted pilots are granted");
  for (const actor of brandNew) {
    const grant = grantOf(ledger, actor);
    assert.ok(grant, `${actor.actorID} is a new beneficiary`);
    assert.equal(Number(grant.stationID), Number(actor.homeStationID));
  }
  for (const actor of reusedSlots) assert.equal(grantOf(ledger, actor), null, `${actor.actorID} was granted before; never again`);
  assert.equal(grantOf(ledger, replacement), null);
  assert.equal(grantOf(ledger, holder), null);
  assert.equal(holder.stockReservationID, holderToken, "the holder's real claim is neither cleared nor re-drawn");
  assert.equal(ledger.deployments.getIssue(Number(holder.corporationID), holderToken).actorID, holder.actorID);
  // Deliberate rule change: issue #257 owner decision S1 (2 Oct 2026) requires
  // generated recovery for our-error rebuilds, per the 3 Oct 2026 owner decision.
  // Reused numbers do not establish personal continuity. Original genesis tokens still
  // never re-grant; the separate correction receipt restores the current home.
  assert.equal(result.recovered, reusedSlots.length);
  assert.ok(reusedSlots.every(actor => Number(actor.awaitingStockShipTypeID) === 0 && actor.stockDrawn === true),
    "our-error rebuilt slots receive their once-only correction at the current home");
  const recoveryToken = require("../src/_secondary/pilotFitRecovery").recoveryToken;
  const corrections = reusedSlots.map(actor => ledger.deployments.getIssue(actor.corporationID, recoveryToken(world2, actor)));
  for (let index = 0; index < reusedSlots.length; index++) {
    assert.equal(Number(corrections[index].stationID), Number(reusedSlots[index].homeStationID));
    assert.equal(corrections[index].fitRecovery.classification, "our-error-rebuild-or-displacement");
  }

  // The books move only by genesis/correction spares, intact orphan returns,
  // the replacement's finite draw and the new pilots' one-time equipment sets.
  const afterBalances = balances(ledger);
  let net = 0;
  for (const key of new Set([...afterBalances.keys(), ...beforeBalances.keys()])) {
    net += (afterBalances.get(key) || 0) - (beforeBalances.get(key) || 0);
  }
  const units = items => items.reduce((sum, item) => sum + item.quantity, 0);
  const granted3 = brandNew.reduce((sum, actor) => sum + units(grantOf(ledger, actor).items) / 3 * 2, 0);
  assert.equal(replacement.stockDrawn, true, "a replacement draws the stock that exists");
  const drawn = ledger.deployments.getIssue(replacement.corporationID, replacement.stockReservationID);
  const correctedAvailable = corrections.reduce((sum, operation) => sum + units(operation.items) / 3 * 2, 0);
  // The migration cohort includes all five newly introduced actor slots,
  // including the replacement and the already-issued holder. Equipment
  // entitlement is separate from the once-only complete genesis fit.
  const newKitActors = [...brandNew, replacement, holder];
  const kits = expectedMiningKits(ledger, newKitActors);
  assert.equal(result.kitsGranted, kits.sets);
  assert.equal(result.kitUnitsGranted, kits.units);
  const afterKits = miningKitReceipts(ledger);
  assert.equal(afterKits.length, beforeKits.length + kits.sets);
  const oldTokens = new Set(beforeKits.map(row => row.token));
  assert.ok(afterKits.filter(row => !oldTokens.has(row.token)).every(row =>
    newKitActors.some(actor => actor.actorID === row.actorID)), "prior actor slots receive no new kit");
  const afterByToken = new Map(afterKits.map(row => [row.token, row]));
  for (const receipt of beforeKits) assert.deepEqual(afterByToken.get(receipt.token), receipt);
  assert.equal(net, granted3 + correctedAvailable - units(drawn.items) + orphanedUnits + kits.units,
    "genesis/correction spares, the replacement's draw, intact orphan returns and receipted new-pilot kits");
  const replay = runtime.machines.ensureCorporationStockGenesis(world2, T1 + 2 * HOUR + 2);
  assert.equal(replay.granted, 0);
  assert.equal(replay.recovered, 0);
  assert.equal(replay.kitsGranted, 0);
  assert.deepEqual(miningKitReceipts(ledger), afterKits);
  assert.deepEqual([...balances(ledger)].sort(), [...afterBalances].sort());
});

fixtureTest("a ghost hull claim is cleared and drawn once (fresh number: one fit from stock); real claims are never touched", { skip, timeout: 170000 }, () => {
  const runtime = build();
  const { state: original, ledger } = fresh(runtime, 1000);
  runtime.machines.ensureCorporationStockGenesis(original, T1);
  const frozen = ledger.deployments.genesis(() => []);
  const world2 = runtime.plan.buildPopulationPlan(1000, T1 + 2 * HOUR);
  world2.createdAtMs = Number(frozen.atMs) + 1;
  const all = Object.values(world2.actors);
  for (const actor of all) { actor.stockReservationID = original.actors[actor.actorID].stockReservationID; actor.stockDrawn = true; }
  const ghost = all[7];
  const ghostCorp = Number(ghost.corporationID);
  ghost.stockReservationID = "fixture-ghost-claim:7";
  assert.equal(ledger.deployments.getIssue(ghostCorp, ghost.stockReservationID), null, "precondition: no ledger record");
  // A real claim carries its fit state; clearing it would wipe this.
  const real = all[8];
  real.shipCondition = { fixtureKeep: 1 }; real.shipEquipment = { fixtureKeep: 1 };
  // F2: a ghost with a FRESH number: no genesis issue exists to re-adopt, so the clear must draw exactly one fit.
  const fresh9 = cloneAsNewPilot(world2, all[40], 9006);
  fresh9.stockGrantEligible = false;
  fresh9.stockReservationID = "fixture-ghost-claim:9006";
  fresh9.stockDrawn = true;
  const freshCorp = Number(fresh9.corporationID);
  assert.equal(ledger.deployments.getIssue(freshCorp, fresh9.stockReservationID), null, "precondition: no ledger record");
  const tokensBefore = new Map(all.map(actor => [actor.actorID, actor.stockReservationID]));
  runtime._testing.setRuntimeStateForTest(world2, T1 + 2 * HOUR);
  const before = balances(ledger);
  runtime.machines.ensureCorporationStockGenesis(world2, T1 + 2 * HOUR + 1);
  // Over-clear detector: exactly one claim changed, every real claim keeps its token and its ledger issue.
  const changed = all.filter(actor => actor.stockReservationID !== tokensBefore.get(actor.actorID));
  assert.deepEqual(changed.map(actor => actor.actorID), [ghost.actorID], "only the ghost's claim is replaced");
  for (const actor of all) {
    assert.ok(ledger.deployments.getIssue(Number(actor.corporationID), actor.stockReservationID),
      `${actor.actorID} holds a real ledger issue`);
    assert.equal(actor.stockDrawn, true);
  }
  const redrawn = ledger.deployments.getIssue(ghostCorp, ghost.stockReservationID);
  const units = redrawn.items.reduce((sum, item) => sum + item.quantity, 0);
  assert.deepEqual([real.shipCondition, real.shipEquipment], [{ fixtureKeep: 1 }, { fixtureKeep: 1 }], "a real claim keeps its fit state");
  assert.ok(units > 0);
  // The fresh-number ghost drew its own fit exactly once.
  assert.notEqual(fresh9.stockReservationID, "fixture-ghost-claim:9006", "the fresh ghost's claim was replaced");
  const freshIssue = ledger.deployments.getIssue(freshCorp, fresh9.stockReservationID);
  assert.ok(freshIssue, "the fresh ghost holds a real issue");
  assert.equal(freshIssue.actorID, fresh9.actorID);
  assert.equal(freshIssue.status, "issued");
  const freshUnits = freshIssue.items.reduce((sum, item) => sum + item.quantity, 0);
  assert.ok(freshUnits > 0);
  const after = balances(ledger);
  let net = 0;
  for (const key of new Set([...after.keys(), ...before.keys()])) net += (after.get(key) || 0) - (before.get(key) || 0);
  const freshKits = expectedMiningKits(ledger, [fresh9]);
  assert.equal(net, -freshUnits + freshKits.units,
    "the fresh ghost drew one fit from stock (plus its receipted kit); the existing-number ghost re-adopted its genesis issue (net 0)");
  const afterReplay = new Map(after);
  runtime.machines.ensureCorporationStockGenesis(world2, T1 + 2 * HOUR + 2);
  assert.deepEqual([...balances(ledger)].sort(), [...afterReplay].sort(), "a second pass moves nothing");
  assert.equal(ledger.deployments.getIssue(freshCorp, fresh9.stockReservationID).actorID, fresh9.actorID);
});

fixtureTest("a world that is not newer than its ledger still grants only flagged growth pilots", { skip, timeout: 170000 }, () => {
  const runtime = build();
  const { state, ledger } = fresh(runtime, 1000);
  runtime.machines.ensureCorporationStockGenesis(state, T1);
  const frozen = ledger.deployments.genesis(() => []);
  state.createdAtMs = Number(frozen.atMs) - 1;
  const all = Object.values(state.actors);
  const extra = cloneAsNewPilot(state, all[40], 9101);
  runtime._testing.setRuntimeStateForTest(state, T1 + 1);
  assert.equal(runtime.machines.ensureCorporationStockGenesis(state, T1 + 1).granted, 0);
  assert.equal(grantOf(ledger, extra), null);
  extra.stockGrantEligible = true;
  assert.equal(runtime.machines.ensureCorporationStockGenesis(state, T1 + 2).granted, 1);
  assert.ok(grantOf(ledger, extra));
});
