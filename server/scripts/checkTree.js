"use strict";

// Child-process helper for tests/playerCorpRealData.test.js.
//   node scripts/checkTree.js <eve.js tree root>
// Loads LU Corp from the tree's own server/src and checks it against that
// tree's real engine (item registry, dogma, hold registry, skill math): the
// engine modules the corp code names are present, a sample corp's saved
// "[Auto Corp]" fit and plans build a ladder step, every Magic 14 skill
// resolves, and a Kryos's special holds grow with Gallente Hauler. Prints one
// JSON line; the test parses the last line that starts with "{".
//
// It must run outside node:test (eve.js's gameStore refuses to open there) and
// only with a throwaway store: EVEJS_GAMESTORE_DATA_DIR must be set (the test's
// own isolated store is inherited) and must not be the tree's _local store.
// The sample fits and plans are in memory; no world data is read or written.

const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(process.argv[2] || "");
if (!fs.existsSync(path.join(root, "server", "src", "config"))) {
  console.error(`checkTree: not an eve.js tree: ${root}`);
  process.exit(2);
}
const dataDir = process.env.EVEJS_GAMESTORE_DATA_DIR ? path.resolve(process.env.EVEJS_GAMESTORE_DATA_DIR) : "";
const localDir = path.join(root, "_local");
if (!dataDir || dataDir === root || dataDir.startsWith(localDir + path.sep) || dataDir === localDir) {
  console.error("checkTree: refusing to run without a throwaway EVEJS_GAMESTORE_DATA_DIR outside the tree's _local");
  process.exit(2);
}

const src = path.join(root, "server", "src");
const corp = path.join(src, "_secondary", "playerCorporations");
const load = (...parts) => require(path.join(corp, ...parts));

const access = load("runtimeAccess.js");
const { createDoctrineLite } = load("adapters", "doctrineLite.js");
const { createSkillTraining } = load("playerCorpTraining.js");
const { createAutoCorpFits } = load("careers", "autoCorpFits.js");
const { createCorpSkillPlans } = load("careers", "corpSkillPlans.js");
const { createCorpLadders } = load("careers", "corpLadders.js");
const { MAGIC_14, stepName } = load("careers", "occupations.js");
const { createHoldProfile, holdProfileDeps } = load("ships", "holdProfile.js");

const engine = {
  itemTypeRegistry: access.game("itemTypeRegistry"),
  liveFittingState: access.game("liveFittingState"),
  skillTrainingMath: access.game("skillTrainingMath"),
};
const optional = (key) => { try { return access.game(key); } catch (_) { return {}; } };

const CORP = 98000001;
const CEO = 90000001;
const doctrine = createDoctrineLite({ itemTypeRegistry: engine.itemTypeRegistry, liveFittingState: engine.liveFittingState });
const typeName = (typeID) => { const r = engine.itemTypeRegistry.resolveItemByTypeID(typeID); return r && r.name ? String(r.name) : null; };
const training = createSkillTraining({ skillTrainingMath: engine.skillTrainingMath, liveFittingState: engine.liveFittingState, typeName });
const holdProfile = createHoldProfile({
  ...holdProfileDeps({
    liveFittingState: engine.liveFittingState,
    itemTypeRegistry: engine.itemTypeRegistry,
    specialShipHoldRegistry: optional("specialShipHoldRegistry"),
    miningInventory: optional("miningInventory"),
    fleetHangarInventory: optional("fleetHangarInventory"),
  }),
});

const unresolved = [];
const idOf = (name) => {
  try { return doctrine.itemTypeIDByName(name, "checkTree"); } catch (_) { unresolved.push(name); return 0; }
};

// The sample corp: one saved fit, "[Auto Corp] Miner 1", a Venture with a
// Miner I, and the plans "All 1" (the Magic 14, level 1) and "Miner 1".
const ventureID = idOf("Venture");
const minerID = idOf("Miner I");
const magic14 = MAGIC_14.map(idOf);
const fitted = [{ typeID: minerID, flagID: engine.liveFittingState.selectAutoFitFlagForType({ typeID: ventureID }, [], minerID) }];
const fittings = {
  1: { fittingID: 1, name: stepName("miner", 1), shipTypeID: ventureID, fitData: fitted.map((m) => [m.typeID, m.flagID, 1]) },
};
const planRecords = [
  { planID: "p1", name: stepName("all", 1), description: "", requirements: magic14.map((typeID) => ({ typeID, level: 1 })) },
  { planID: "p2", name: stepName("miner", 1), description: "", requirements: [{ typeID: idOf("Mining"), level: 2 }] },
];
const memory = { [`/examplesCreated/${CORP}`]: { atMs: 1 } };
const fits = createAutoCorpFits({
  getOwnerFittings: (ownerID) => (ownerID === CORP ? fittings : {}),
  resolveItem: (typeID) => engine.itemTypeRegistry.resolveItemByTypeID(typeID),
  typeAttributes: (typeID) => engine.liveFittingState.getTypeDogmaAttributes(typeID) || {},
  refreshMs: 0,
});
const plans = createCorpSkillPlans({
  listCorpPlans: (id) => (id === CORP ? planRecords : []),
  createCorpPlan: () => { throw new Error("checkTree creates no plans"); },
  repo: { read: (key) => memory[key] || null, write: (key, value) => { memory[key] = value; return { success: true }; } },
  refreshMs: 0,
});
const ladders = createCorpLadders({
  doctrineAuthoring: doctrine, fits, plans, training,
  getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, ceoID: CEO, isNPC: false } : null),
  holdProfile,
});

const rungView = (rung) => ({
  rungID: rung.rungID, closed: rung.closed || null, hullTypeID: rung.hullTypeID,
  modules: (rung.modules || []).length, requirements: (rung.requirements || []).length,
});
const careers = {};
for (const career of ["miner", "combat", "logistics", "explorer", "industrialist"]) {
  careers[career] = ladders.getLadder(career, CORP).map(rungView);
}

// A Kryos's special holds at Gallente Hauler 0 and 5.
const kryosID = idOf("Kryos");
const GALLENTE_HAULER = idOf("Gallente Hauler");
const holdsAt = (level) => {
  const out = {};
  for (const hold of holdProfile.holdsOf(kryosID, new Map([[GALLENTE_HAULER, level]]))) out[hold.key] = hold.m3;
  return out;
};

process.stdout.write(`${JSON.stringify({
  probe: access.probe().filter((row) => row.status !== "ok"),
  available: ladders.isAvailable(),
  ladders: careers,
  magic14,
  unresolved,
  kryos: { hullTypeID: kryosID, level0: holdsAt(0), level5: holdsAt(5) },
})}\n`);
process.exit(0);
