"use strict";

// Saved fit pointers are small metadata; quantities and custody stay in the
// existing deployment ledger. Callers share their validated fit resolver.
function fitActor(actor, family = "ore") {
  const fit = actor?.miningFits?.[family];
  return fit ? { ...actor, ...fit } : family === "ore" && !actor?.miningFits ? actor : null;
}

function difference(left, right) {
  const other = new Map((right || []).map(item => [Number(item.typeID), Number(item.quantity)]));
  return (left || []).map(item => ({ typeID: Number(item.typeID),
    quantity: Math.max(0, Number(item.quantity) - (other.get(Number(item.typeID)) || 0)) })).filter(item => item.quantity > 0);
}

function kitItems(actor, family, resolveFit) {
  const ore = fitActor(actor, actor.loreFleetRevision === 1 ? actor.loreFleetPrimaryMiningFamily || "ore" : "ore"), candidate = fitActor(actor, family);
  if (!ore || !candidate || Number(ore.shipTypeID) !== Number(candidate.shipTypeID)) return [];
  const nextFit = resolveFit(candidate), oreFit = resolveFit(ore);
  return nextFit && oreFit ? difference(nextFit.items, oreFit.items) : [];
}

// Two complete ore spares, one boarding fit if grounded, and exactly one
// inactive alternate set. While an alternate is aboard its returned ore
// equipment is protected too; it is needed to resume ore work on that hull.
function reservePackages(actor, resolveFit, depth = 2, boarding = actor.stockDrawn !== true) {
  const baseFamily = actor.loreFleetRevision === 1 ? actor.loreFleetPrimaryMiningFamily || "ore" : "ore";
  const ore = resolveFit(fitActor(actor, baseFamily));
  if (!ore) return [];
  const active = actor.miningFitRole || "ore";
  const packages = [];
  const add = (items, kind) => { if (items?.length) packages.push({ items, kind }); };
  if (boarding) add(resolveFit(actor)?.items, "initial-issue");
  for (let index = 0; index < depth; index++) add(ore.items, "spare");
  // An old world's Venture is kept in custody until a factory supplies the
  // pilot's legal tier hull. That transition needs one more complete ore fit.
  if (!boarding && Number(actor.shipTypeID) !== Number(fitActor(actor, "ore").shipTypeID)) add(ore.items, "tier-upgrade");
  const alternates = actor.loreFleetRevision === 1 ? ["ore", "ice", "gas"].filter(family => family !== baseFamily) : ["ice", "gas"];
  for (const family of alternates) if (family !== active || boarding) add(kitItems(actor, family, resolveFit), `${family}-kit`);
  if (active !== baseFamily && !boarding) add(difference(ore.items, resolveFit(actor)?.items), baseFamily + "-kit");
  return packages;
}

function reserveItems(actor, resolveFit, depth = 2, boarding = actor.stockDrawn !== true) {
  const totals = new Map();
  for (const { items } of reservePackages(actor, resolveFit, depth, boarding)) for (const item of items) {
    totals.set(Number(item.typeID), (totals.get(Number(item.typeID)) || 0) + Number(item.quantity));
  }
  return [...totals].filter(([, quantity]) => quantity > 0).sort(([a], [b]) => a - b)
    .map(([typeID, quantity]) => ({ typeID, quantity }));
}

function createMiningFitMetadata({ getFits, getSupportFits, profileID, assignDoctrine, mergeSkills }) {
  function configure(actor, { newPilot = false, replacingHull = false } = {}) {
    const fits = actor.role === "miner" ? getFits(actor.skillTier, actor.loreFleetRevision === 1 ? actor : newPilot || replacingHull ? undefined : actor)
      : actor.role === "mining_support" ? getSupportFits(actor.doctrineID, actor) : null;
    if (!fits) return false;
    const pointers = Object.fromEntries(Object.entries(fits).map(([family, fit]) => [family, {
      doctrineID: fit.doctrineID, profileID: profileID(fit.doctrineID), shipTypeID: fit.shipTypeID,
      equipmentBand: fit.equipmentBand, droneBay: fit.droneBay,
    }]));
    if (Object.values(pointers).some(pointer => !pointer.profileID || !(pointer.shipTypeID > 0))) return false;
    if (newPilot && actor.role === "miner" && !actor.stockDrawn && !actor.primaryDoctrineID) {
      const initial = actor.loreFleetRevision === 1 ? fits.primary || fits.ore : fits.ore;
      assignDoctrine(actor, initial, { profileID: profileID(initial.doctrineID) });
    }
    const snapshot = () => JSON.stringify([actor.miningFits, actor.pilotSkills, actor.miningFitRole,
      ...(actor.loreFleetRevision === 1 ? [actor.loreFleetPrimaryMiningFamily,actor.miningProfile,actor.miningSupportProfile] : [])]);
    const before = snapshot();
    actor.miningFits = pointers;
    actor.pilotSkills = Object.values(fits).reduce((skills, fit) => mergeSkills(skills, fit.pilotSkills), actor.pilotSkills || []);
    actor.miningFitRole ||= Object.entries(pointers).find(([, fit]) => fit.doctrineID === actor.doctrineID)?.[0] || "ore";
    if (actor.loreFleetRevision === 1) {
      actor.loreFleetPrimaryMiningFamily = fits.primary?.miningProfile?.resourceFamily || "ore";
      actor.miningFitRole = Object.entries(pointers).find(([,fit]) => fit.doctrineID === actor.doctrineID)?.[0] ||
        (pointers[actor.miningFitRole] ? actor.miningFitRole : "ore");
      const current = fits[actor.miningFitRole];
      if (actor.role === "miner") actor.miningProfile = current?.miningProfile;
      else actor.miningSupportProfile = current?.miningSupportProfile;
    }
    return before !== snapshot();
  }
  return { configure };
}

// A loss's evidence still describes the destroyed ship. Its supply request can
// ask for the owner's current tier fit without changing salvage or old custody.
function replacementFit(actor, { getFits, profileID, resolveFit }) {
  if (actor?.role !== "miner") return null;
  const fits = getFits(actor.skillTier, actor.loreFleetRevision === 1 ? { ...actor, primaryDoctrineID: null } : undefined);
  const ore = actor.loreFleetRevision === 1 ? fits?.primary || fits?.ore : fits?.ore;
  if (!ore) return null;
  const replacement = { ...actor, ...ore, profileID: profileID(ore.doctrineID) };
  const fit = resolveFit(replacement);
  return fit ? { shipTypeID: ore.shipTypeID, profileID: replacement.profileID,
    deploymentItems: fit.items, droneBay: ore.droneBay } : null;
}

module.exports = { fitActor, difference, kitItems, reservePackages, reserveItems, createMiningFitMetadata, replacementFit };
