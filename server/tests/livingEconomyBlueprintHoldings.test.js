"use strict";

// The corporations' real originals, put to work.
//
// Genesis and the ownership gate both stop short of using the 1,445 originals:
// one grants them, the other consults them, and no job ever touched one. These
// cases pin the part that does -- the economy adopting a real blueprint item,
// marking it installed while it works, releasing it after, and writing finished
// research back onto the item the client reads.
//
// They grant real items into real stations, so they need the static universe.
// World lane; they skip in the fast one.

require("./helpers/testEnv")({ blueprintOriginalsInUse: true });

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;

const repoRoot = path.join(__dirname, "..", "..");

// Hyasyoda holds the Kestrel original (the Bantam left the lists, #296 owner decision 3, 7 Oct 2026); Republic Fleet holds the Rifter. Both
// pairings are the ones the ownership gate already pins, so a failure here is
// about the holdings bridge rather than about the library.
const HYASYODA = 1000005;
const HYASYODA_HQ_STATION_ID = 60000430;
const BANTAM_TYPE_ID = 602; // the Kestrel
const BANTAM_BLUEPRINT_TYPE_ID = 949; // the Kestrel Blueprint

let modules = null;
function load() {
  if (!modules) {
    modules = {
      genesis: require(path.join(
        repoRoot,
        "server/src/space/npc/ambientTraffic/livingEconomyBlueprintGenesis",
      )),
      holdings: require(path.join(
        repoRoot,
        "server/src/space/npc/ambientTraffic/livingEconomyBlueprintHoldings",
      )),
      industry: require(path.join(
        repoRoot,
        "server/src/space/npc/ambientTraffic/livingEconomyIndustry",
      )),
      runtime: require(path.join(
        repoRoot,
        "server/src/services/industry/industryRuntimeState",
      )),
    };
  }
  return modules;
}

function seededHoldings() {
  const { genesis, holdings } = load();
  genesis.runGenesis({ force: true });
  holdings.invalidate();
  return holdings;
}

test("the gate reads the config entry", { skip }, () => {
  const { holdings } = load();
  assert.equal(holdings.isEnabled(), true);
});

test("a corporation's real original is found by design", { skip }, () => {
  const holdings = seededHoldings();

  const original = holdings.findOriginal(
    HYASYODA,
    BANTAM_BLUEPRINT_TYPE_ID,
    BANTAM_TYPE_ID,
  );

  assert.ok(original, "Hyasyoda holds the Kestrel original and it was not found");
  assert.ok(original.itemID > 0);
  assert.equal(original.typeID, BANTAM_BLUEPRINT_TYPE_ID);
  assert.equal(original.ownerID, HYASYODA);
  assert.equal(original.locationID, HYASYODA_HQ_STATION_ID);
  assert.equal(original.flagID, 115);
  assert.equal(original.facilityID, HYASYODA_HQ_STATION_ID);
  assert.equal(original.original, true);
  assert.equal(original.runsRemaining, -1);
  assert.equal(original.jobID, 0, "a freshly granted original is not installed");
});

test("the faction industry employer shares the custodian's original and its global lock", { skip }, () => {
  const holdings = seededHoldings();
  const { forSpecialty, EMPIRES } = require("../src/services/corporation/empireEmployers");
  const caldari = EMPIRES.find(e => e.name === "Caldari");
  const minmatar = EMPIRES.find(e => e.name === "Minmatar");
  const employer = forSpecialty(caldari.factionID, "industry");
  const original = holdings.findOriginal(employer.corporationID, BANTAM_BLUEPRINT_TYPE_ID, BANTAM_TYPE_ID);
  const custodian = holdings.findOriginal(HYASYODA, BANTAM_BLUEPRINT_TYPE_ID, BANTAM_TYPE_ID);
  assert.equal(original.itemID, custodian.itemID);
  assert.equal(original.ownerID, HYASYODA);
  assert.equal(holdings.lock(original.itemID, "LEI-00000200"), true);
  assert.equal(holdings.lock(custodian.itemID, "LEI-00000201"), false);
  assert.equal(holdings.findOriginal(forSpecialty(minmatar.factionID, "industry").corporationID,
    BANTAM_BLUEPRINT_TYPE_ID, BANTAM_TYPE_ID), null);
  assert.equal(holdings.findOriginal(forSpecialty(caldari.factionID, "mining").corporationID,
    BANTAM_BLUEPRINT_TYPE_ID, BANTAM_TYPE_ID), null);
  holdings.release(original.itemID, "LEI-00000200");
});

// The refusal that matters: a corporation that holds no original of a design
// has nothing for the economy to adopt, so it keeps inventing one.
test("a design the corporation does not hold has no original to adopt", { skip }, () => {
  const holdings = seededHoldings();
  const RIFTER_TYPE_ID = 587;
  const RIFTER_BLUEPRINT_TYPE_ID = 688;

  assert.equal(
    holdings.findOriginal(HYASYODA, RIFTER_BLUEPRINT_TYPE_ID, RIFTER_TYPE_ID),
    null,
  );
});

// The whole point of the exercise: the client's own blueprint window reports the
// corporation's original as installed in a job, because it is the same record.
test("a locked original reads as installed through the blueprint service", { skip }, () => {
  const holdings = seededHoldings();
  const { runtime } = load();
  const original = holdings.findOriginal(HYASYODA, BANTAM_BLUEPRINT_TYPE_ID, BANTAM_TYPE_ID);

  assert.equal(holdings.lock(original.itemID, "LEI-00000042"), true);

  const instance = runtime.getBlueprintByItemID(original.itemID);
  assert.ok(instance, "the blueprint service stopped answering for a locked original");
  assert.equal(
    instance.jobID,
    holdings.LOCK_TOKEN_BASE + 42,
    "the original does not report the job holding it",
  );
  // The blueprint never moved: no facility took custody of it, so it still
  // reports the headquarters hangar it has sat in since genesis.
  assert.equal(Number(instance.ownerID), HYASYODA);

  assert.equal(holdings.release(original.itemID, "LEI-00000042"), true);
  assert.equal(runtime.getBlueprintByItemID(original.itemID).jobID, null);
});

// One original, one job. This is the scarcity that makes holding the blueprint
// mean something, and it is why the economy binds copying rather than the
// factory floor.
test("two jobs cannot work one original at the same time", { skip }, () => {
  const holdings = seededHoldings();
  const original = holdings.findOriginal(HYASYODA, BANTAM_BLUEPRINT_TYPE_ID, BANTAM_TYPE_ID);

  assert.equal(holdings.lock(original.itemID, "LEI-00000100"), true);
  assert.equal(
    holdings.lock(original.itemID, "LEI-00000101"),
    false,
    "a second job took an original already working",
  );
  assert.equal(holdings.release(original.itemID, "LEI-00000100"), true);
  assert.equal(holdings.lock(original.itemID, "LEI-00000101"), true);
  holdings.release(original.itemID, "LEI-00000101");
});

// A player who installed a real industry job against a corporation blueprint
// holds a real job ID. The economy freeing that would hand back a blueprint the
// industry service still believes is busy.
test("the economy never releases a lock that is not its own", { skip }, () => {
  const holdings = seededHoldings();
  const { runtime } = load();
  const original = holdings.findOriginal(HYASYODA, BANTAM_BLUEPRINT_TYPE_ID, BANTAM_TYPE_ID);
  const REAL_JOB_ID = 970000000000123;

  runtime.updateBlueprintState(original.itemID, (current) => ({
    ...current,
    jobID: REAL_JOB_ID,
  }));

  assert.equal(holdings.lock(original.itemID, "LEI-00000200"), false);
  assert.equal(holdings.release(original.itemID, "LEI-00000200"), false);
  assert.equal(
    runtime.getBlueprintState(original.itemID).jobID,
    REAL_JOB_ID,
    "the economy walked over a real industry job's blueprint lock",
  );

  runtime.updateBlueprintState(original.itemID, (current) => ({ ...current, jobID: null }));
});

// Research is the half that makes the originals worth owning: the corporation's
// library improves over the life of the world, on the record the client reads.
test("finished research lands on the real blueprint", { skip }, () => {
  const holdings = seededHoldings();
  const { runtime } = load();
  const original = holdings.findOriginal(HYASYODA, BANTAM_BLUEPRINT_TYPE_ID, BANTAM_TYPE_ID);

  assert.equal(holdings.applyResearch(original.itemID, {
    materialEfficiency: 8,
    timeEfficiency: 16,
  }), true);

  const instance = runtime.getBlueprintByItemID(original.itemID);
  assert.equal(instance.materialEfficiency, 8);
  assert.equal(instance.timeEfficiency, 16);

  // Research never goes backwards: a job finishing with a lower target than the
  // blueprint already carries leaves it alone.
  holdings.applyResearch(original.itemID, { materialEfficiency: 2, timeEfficiency: 4 });
  const after = runtime.getBlueprintByItemID(original.itemID);
  assert.equal(after.materialEfficiency, 8);
  assert.equal(after.timeEfficiency, 16);
});

// A world seeded before the originals were put to work carries them
// unresearched. Adopting one raises it rather than dropping the economy onto
// ME0 blueprints and making 223 designs more expensive overnight.
test("an unresearched original is raised to the serviceable floor", { skip }, () => {
  const holdings = seededHoldings();
  const { runtime } = load();
  const original = holdings.findOriginal(HYASYODA, BANTAM_BLUEPRINT_TYPE_ID, BANTAM_TYPE_ID);

  runtime.updateBlueprintState(original.itemID, (current) => ({
    ...current,
    materialEfficiency: 0,
    timeEfficiency: 0,
  }));

  const raised = holdings.raiseToServiceableFloor(
    holdings.findOriginal(HYASYODA, BANTAM_BLUEPRINT_TYPE_ID, BANTAM_TYPE_ID),
  );

  assert.equal(raised.materialEfficiency, holdings.SERVICEABLE_MATERIAL_EFFICIENCY);
  assert.equal(raised.timeEfficiency, holdings.SERVICEABLE_TIME_EFFICIENCY);
  assert.equal(
    runtime.getBlueprintState(original.itemID).materialEfficiency,
    holdings.SERVICEABLE_MATERIAL_EFFICIENCY,
    "the floor was not written back to the item",
  );
});

// Nothing releases a lock across a restart -- the economy's job is gone and its
// blueprint is still marked installed. Boot is where that is knowable.
test("a lock left by a job that did not survive a restart is released", { skip }, () => {
  const holdings = seededHoldings();
  const { runtime } = load();
  const original = holdings.findOriginal(HYASYODA, BANTAM_BLUEPRINT_TYPE_ID, BANTAM_TYPE_ID);

  assert.equal(holdings.lock(original.itemID, "LEI-00000300"), true);

  const adopted = [original.itemID];

  // The job the economy still believes is live keeps its blueprint.
  let result = holdings.reconcileLocks(adopted, ["LEI-00000300"]);
  assert.equal(result.released, 0);
  assert.equal(result.retained, 1);
  assert.equal(
    runtime.getBlueprintState(original.itemID).jobID,
    holdings.LOCK_TOKEN_BASE + 300,
  );

  // The job that did not survive does not.
  result = holdings.reconcileLocks(adopted, []);
  assert.equal(result.released, 1, "a stranded lock was not released");
  assert.equal(runtime.getBlueprintState(original.itemID).jobID, null);
});

function economyStateFixture() {
  const { industry } = load();
  const economyState = { metrics: {} };
  industry._testing.ensureIndustryState(economyState);
  return economyState;
}

function candidateAt(stationID) {
  return {
    station: { stationID, systemID: 30000144, corporationID: HYASYODA },
    good: { typeID: BANTAM_TYPE_ID, name: "Kestrel" },
    recipe: {
      blueprintTypeID: BANTAM_BLUEPRINT_TYPE_ID,
      blueprintName: "Kestrel Blueprint",
    },
    runs: 1,
  };
}

// The swap the whole item is about: the planner stops inventing an original for
// a design the corporation genuinely holds, and works from the real item.
test("the planner adopts the real original instead of inventing one", { skip }, () => {
  seededHoldings();
  const { industry } = load();
  const economyState = economyStateFixture();

  const original = industry._testing.ensureBlueprintOriginal(
    economyState,
    candidateAt(HYASYODA_HQ_STATION_ID),
    Date.now(),
  );

  assert.ok(original.blueprintItemID > 0, "the planner invented an original anyway");
  assert.equal(original.original, true);
  assert.equal(
    original.materialEfficiency,
    load().holdings.SERVICEABLE_MATERIAL_EFFICIENCY,
  );
});

// A corporation holds one original and produces at up to 33 stations. They all
// have to reach the same handle, or the lock guards nothing.
test("every station of a corporation shares one handle on one original", { skip }, () => {
  seededHoldings();
  const { industry } = load();
  const economyState = economyStateFixture();
  const nowMs = Date.now();

  const first = industry._testing.ensureBlueprintOriginal(
    economyState, candidateAt(HYASYODA_HQ_STATION_ID), nowMs,
  );
  const second = industry._testing.ensureBlueprintOriginal(
    economyState, candidateAt(60000463), nowMs,
  );

  assert.equal(first.blueprintAssetID, second.blueprintAssetID);
  assert.equal(
    Object.values(economyState.industryBlueprints)
      .filter((row) => row.original === true).length,
    1,
    "a second station minted a second original for one real blueprint",
  );
});

// A design the corporation holds no original of keeps the old path exactly.
test("an unheld design still gets an invented original", { skip }, () => {
  seededHoldings();
  const { industry } = load();
  const economyState = economyStateFixture();
  const candidate = candidateAt(HYASYODA_HQ_STATION_ID);
  candidate.good = { typeID: 587, name: "Rifter" };
  candidate.recipe = { blueprintTypeID: 688, blueprintName: "Rifter Blueprint" };

  const original = industry._testing.ensureBlueprintOriginal(
    economyState, candidate, Date.now(),
  );

  assert.equal(original.blueprintItemID, 0, "an unheld design adopted something");
  assert.equal(original.original, true);
});

// The band the lock tokens live in must never reach the real allocator's floor,
// or the client would read an economy lock as a player's industry job.
test("a lock token cannot be mistaken for a real industry job", { skip }, () => {
  const { holdings } = load();
  const REAL_JOB_ID_FLOOR = 970000000000000;

  assert.ok(holdings.LOCK_TOKEN_BASE < REAL_JOB_ID_FLOOR);
  assert.equal(holdings.isLivingEconomyLockToken(REAL_JOB_ID_FLOOR), false);
  assert.equal(holdings.isLivingEconomyLockToken(REAL_JOB_ID_FLOOR + 1), false);
  assert.equal(holdings.isLivingEconomyLockToken(holdings.LOCK_TOKEN_BASE + 1), true);
  assert.equal(holdings.isLivingEconomyLockToken(0), false);
  assert.equal(holdings.lockTokenForJobID("not-a-job"), 0);
});

// Owner, 3 Nov 2026 (Monitor owned blueprints): the Monitor listed only the
// blueprints a factory had touched, so the Guristas library (Gila, Mamba,
// Rattlesnake ...) looked missing. The owned list is every original the
// faction's library corporations hold, worked or not.
test("a faction's owned originals include the ones no factory has touched", { skip }, () => {
  const holdings = seededHoldings();
  const GURISTAS = 1000127;
  const GURISTAS_FACTION = 500010;
  const CALDARI_FACTION = 500001;
  const guristas = holdings.listOwnedOriginals(GURISTAS);
  assert.ok(guristas.length >= 90, `Guristas hold their library (${guristas.length})`);
  const names = new Set(guristas.map(row => row.productTypeName));
  for (const hull of ["Gila", "Mamba", "Rattlesnake", "Worm"]) {
    assert.ok(names.has(hull), `Guristas own the ${hull} original`);
  }
  const gila = guristas.find(row => row.productTypeName === "Gila");
  assert.equal(gila.corporationID, GURISTAS);
  assert.equal(gila.original, true);
  assert.ok(gila.blueprintItemID > 0);
  assert.equal(gila.blueprintName, "Gila Blueprint");
  assert.equal(gila.authorityClass, "pirate_exception_bpo", "the Gila is built from research copies");
  assert.equal(guristas.find(row => row.productTypeName === "Mamba").authorityClass, "genuine_normal_bpo");
  assert.ok(gila.stationID > 0);
  assert.ok(gila.stationName.includes("Guristas"), gila.stationName);
  assert.deepEqual(holdings.listFactionOwnedOriginals(GURISTAS_FACTION).map(row => row.blueprintItemID),
    guristas.map(row => row.blueprintItemID));
  const caldari = holdings.listFactionOwnedOriginals(CALDARI_FACTION);
  assert.deepEqual([...new Set(caldari.map(row => row.corporationID))].sort(),
    [1000005, 1000015], "both Caldari custodians' originals count");
  assert.ok(caldari.some(row => row.blueprintTypeID === BANTAM_BLUEPRINT_TYPE_ID));
  assert.deepEqual(holdings.listOwnedOriginals(98190102), [], "an employer holds no library");
});

// Owner order, 3 Nov 2026: every faction, not only the Guristas. Each of the
// nine (four empires through their custodians, five pirates through their own
// corporation) owns exactly the originals its library lists once genesis ran.
test("all nine factions own their whole library, empire and pirate alike", { skip }, () => {
  const holdings = seededHoldings();
  const authority = require("../src/space/npc/ambientTraffic/livingEconomyBlueprintAuthority");
  const factions = [500001, 500002, 500003, 500004, 500010, 500011, 500012, 500019, 500020];
  for (const factionID of factions) {
    const corporations = holdings.libraryCorporationsForFaction(factionID);
    assert.ok(corporations.length >= 1, `faction ${factionID} has a library corporation`);
    const listed = authority.listCorporations()
      .filter(row => corporations.includes(Number(row.corporationID)))
      .reduce((sum, row) => sum + new Set(row.blueprints.map(bp => bp.blueprintTypeID)).size, 0);
    const owned = holdings.listFactionOwnedOriginals(factionID);
    assert.equal(owned.length, listed, `faction ${factionID} owns every original its library lists`);
    assert.ok(owned.every(row => row.original === true && row.blueprintName && row.stationID > 0));
  }
});
