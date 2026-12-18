"use strict";

// Reproducible minimum shelves for two complete wing fits and two wing reloads.
// This plans demand only. It never grants goods or changes invention limits.
const fs = require("node:fs"), path = require("node:path");
const ROOT = path.join(__dirname, "..");
const DATA_FILE = path.join(ROOT, "server/src/_secondary/loreFleetStockTargets.json");
const POPULATION = 5000, SPARE_FITS = 2, AMMO_RELOADS = 2;

function planStockTargets({ actors, variantsOf, resolveFit, itemClass, itemName, spareFits = SPARE_FITS, ammoReloads = AMMO_RELOADS, extraFits = [] }) {
  const wings = new Map();
  let pilots = 0;
  for (const actor of actors) {
    const perPilot = new Map();
    for (const candidate of variantsOf(actor)) {
      const fit = resolveFit(candidate);
      if (!fit) throw new Error("STOCK_TARGET_FIT_UNRESOLVED: " + candidate.doctrineID);
      for (const item of fit.items) perPilot.set(item.typeID, Math.max(perPilot.get(item.typeID) || 0, item.quantity));
    }
    const wingID = actor.flightID || actor.actorID;
    if (!wings.has(wingID)) wings.set(wingID, new Map());
    const wing = wings.get(wingID);
    for (const [typeID, quantity] of perPilot) wing.set(typeID, (wing.get(typeID) || 0) + quantity);
    pilots++;
  }
  const maximum = new Map();
  for (const wing of wings.values()) for (const [typeID, quantity] of wing) maximum.set(typeID, Math.max(maximum.get(typeID) || 0, quantity));
  // Empty initial cells still have one complete replacement fit as a floor.
  for (const fit of extraFits) for (const item of fit.items) maximum.set(item.typeID, Math.max(maximum.get(item.typeID) || 0, item.quantity));
  const items = [...maximum].sort(([a], [b]) => a - b).map(([typeID, wingUnits]) => {
    const kind = itemClass(typeID);
    if (!["hull", "module", "drone", "charge"].includes(kind)) throw new Error("STOCK_TARGET_CLASS_REQUIRED: " + typeID);
    return { typeID, name: itemName(typeID), kind, wingUnits, targetQuantity: wingUnits * (kind === "charge" ? ammoReloads : spareFits) };
  });
  return { schema: "lore-fleet-wing-stock-targets/1", population: POPULATION, pilots, wings: wings.size,
    spareFits, ammoReloads, includes: ["selected fit", "tier-below fit", "mining alternates", "unpopulated matrix cells"], items };
}

function gamePlan() {
  const lore = require(path.join(ROOT, "server/src/space/npc/governance/loreFleetLadder"));
  const api = require(path.join(ROOT, "server/src/space/npc/ambientTraffic/livingUniverseRuntime")).createLivingUniverseRuntime();
  const state = api.plan.buildPopulationPlan(POPULATION, 1_700_000_000_000, { loreFleetRevision: lore.REVISION, scoutRevision: 1 });
  const loadout = require(path.join(ROOT, "server/src/space/npc/governance/actorLoadout"));
  const profiles = require(path.join(ROOT, "server/src/space/npc/ambientTraffic/ambientTrafficNpcCatalog"));
  const registry = require(path.join(ROOT, "server/src/services/inventory/itemTypeRegistry"));
  const resolveFit = require(path.join(ROOT, "server/src/space/npc/ambientTraffic/livingDeploymentFits"))
    .createDeploymentFitResolver(require(path.join(ROOT, "server/src/space/npc/npcData")));
  function variantsOf(actor) {
    const variants = new Map([[actor.doctrineID, actor]]);
    const add = doctrine => {
      if (!doctrine || variants.has(doctrine.doctrineID)) return;
      const candidate = { ...actor, skillTier: doctrine.skillTier };
      loadout.assignDoctrine(candidate, doctrine, { profileID: profiles.getLoreProfileID(doctrine.doctrineID) });
      variants.set(doctrine.doctrineID, candidate);
    };
    const lower = lore.lowerDoctrineForActor(actor);
    add(lower);
    for (const tier of new Set([actor.skillTier, lower?.skillTier].filter(Boolean))) {
      const candidate = { ...actor, skillTier: tier };
      const fits = actor.role === "miner" ? lore.getMiningFits(candidate, tier) : lore.getMiningSupportFits(candidate);
      for (const doctrine of Object.values(fits || {})) add(doctrine);
    }
    return [...variants.values()];
  }
  const extraFits = new Map();
  for (const cell of lore.listCells().concat(lore.getAlternateCells())) {
    if (extraFits.has(cell.doctrineID)) continue;
    const doctrine = lore.getDoctrine(cell.doctrineID);
    const actor = { role: doctrine.role };
    loadout.assignDoctrine(actor, doctrine, { profileID: profiles.getLoreProfileID(doctrine.doctrineID) });
    const fit = resolveFit(actor);
    if (!fit) throw new Error("STOCK_TARGET_MATRIX_FIT_UNRESOLVED: " + cell.doctrineID);
    extraFits.set(cell.doctrineID, fit);
  }
  return planStockTargets({ actors: Object.values(state.actors).filter(lore.loreActor), variantsOf, resolveFit,
    extraFits: [...extraFits.values()],
    itemName: typeID => registry.resolveItemByTypeID(typeID).name,
    itemClass: typeID => ({ 6: "hull", 7: "module", 8: "charge", 18: "drone" })[registry.resolveItemByTypeID(typeID).categoryID] });
}

function main(argv) {
  require(path.join(ROOT, "server/tests/helpers/testEnv"))();
  const world = require(path.join(ROOT, "server/tests/helpers/referenceData")).linkWorldData();
  if (!world.available) throw new Error(world.reason);
  const plan = gamePlan();
  if (argv.includes("--write")) fs.writeFileSync(DATA_FILE, JSON.stringify(plan, null, 2) + "\n");
  console.log(JSON.stringify({ pilots: plan.pilots, wings: plan.wings, items: plan.items.length, write: argv.includes("--write") }));
}
module.exports = { planStockTargets, gamePlan, DATA_FILE, SPARE_FITS, AMMO_RELOADS };
if (require.main === module) main(process.argv.slice(2));
