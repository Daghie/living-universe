"use strict";

// The default stockpile (step 1 spec, "Default stockpile"): spare hulls with
// their fit, worked out from the career ladders.
//
// For every rung that a member of the corp flies now (the highest rung whose
// skills it has) or will reach next (the first rung it has not), and for the
// first rung of every career (starter kits: a new recruit's fitted first hull
// plus one replacement at the default count; step 2 plan, phase 5), the corp
// keeps `spares` hulls (default 2, 0 turns the stockpile off), each with the
// modules of the rung's "[Auto Corp] <Occupation> <N>" saved fit and one full load of
// its charges.
//
// Quantities, per kit (one entry per hull):
//   hull     spares
//   module   rung module quantity x spares
//   drone    the fit's drone bay x spares (fighters: its fighter bay)
//   cargo    everything the fit carries in cargo x spares: ammo (the module
//            loads and the reloads; the client saves loaded charges into the
//            cargo count), scripts, boosters, fuel, spare modules
//   charge   only for a rung without cargo lines: quantityPerModule x the
//            number of modules that load it x spares, one load per ship
//
// Two steps on one hull with one fit (a step that keeps the fit below it)
// are one kit, and `spares` of it cover both; the same hull with another fit
// is another kit (kitIDOf). A rung with no saved fit (or a fit
// the doctrine authoring refused) stocks the hull alone and carries a note.
// A rung with no hull type (an unknown name) is skipped.
//
// A Miner step may have several fits too (variants): a Miner stocks every
// fit of the step it flies and of the next one, and step 1's every fit is a
// starter kit. A Miner ladder with one fit per step stocks as before.
//
// A Hauler pilot flies one ship per fit of its step (lib/careers/occupations
// ownShips, variants): it stocks every variant of the step it flies and of
// the next one, and no kit of its occupation's own ladder. Step 1 of the
// Hauler ladder is a starter kit when the corp has an industrial pilot.

const { AUTO_CORP_PREFIX } = require("../careers/autoCorpFits");
const { stepsOf } = require("../careers/corpLadders");
const { flightRequirements, heldIndexOf } = require("../careers/rungSkills");
const { SUB_OCCUPATIONS, hasVariants, normalizeCareer, ownShipsSubOf } = require("../careers/occupations");

const DEFAULT_SPARES = 2;
const MAX_SPARES = 20;

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

// A spare count as stored: an integer 0..MAX_SPARES, or null when invalid.
function normaliseSpares(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || Math.trunc(numeric) !== numeric || numeric < 0 || numeric > MAX_SPARES) return null;
  return numeric;
}

// [{ typeID, quantity }] lines, typeIDs merged.
function countLines(list) {
  const counts = new Map();
  for (const entry of Array.isArray(list) ? list : []) {
    const typeID = toPositiveInt(entry && entry.typeID, 0);
    const quantity = toPositiveInt(entry && entry.quantity, 0);
    if (typeID && quantity) counts.set(typeID, (counts.get(typeID) || 0) + quantity);
  }
  return [...counts].map(([typeID, quantity]) => ({ typeID, quantity }));
}

// What one ship of a kit must have before a member takes it: the modules,
// drones and fighters. Cargo comes as far as the corp has it.
function requiredLines(perShip) {
  return [...(perShip.modules || []), ...(perShip.drones || []), ...(perShip.fighters || [])];
}

// What a ship carries besides its modules: cargo (with its ammo), or one
// load of charges for a rung without cargo lines, then drones and fighters.
function carriedLines(perShip) {
  const cargo = perShip.cargo && perShip.cargo.length ? perShip.cargo : perShip.charges || [];
  return [...cargo, ...(perShip.drones || []), ...(perShip.fighters || [])];
}

// The rung's fit as lines for one ship: [{ typeID, quantity }] for modules,
// charges (one load), drones, fighters and cargo, typeIDs merged per kind.
function fitLines(rung) {
  const modules = new Map();
  for (const entry of Array.isArray(rung.modules) ? rung.modules : []) {
    const typeID = toPositiveInt(entry && entry.typeID, 0);
    const quantity = toPositiveInt(entry && entry.quantity, 1);
    if (typeID) modules.set(typeID, (modules.get(typeID) || 0) + quantity);
  }
  const charges = new Map();
  for (const entry of Array.isArray(rung.charges) ? rung.charges : []) {
    const typeID = toPositiveInt(entry && entry.typeID, 0);
    if (!typeID) continue;
    const loaders = (Array.isArray(entry.moduleTypeIDs) ? entry.moduleTypeIDs : [])
      .reduce((sum, moduleTypeID) => sum + (modules.get(toPositiveInt(moduleTypeID, 0)) || 0), 0);
    const perShip = toPositiveInt(entry.quantityPerModule, 1) * Math.max(1, loaders);
    charges.set(typeID, (charges.get(typeID) || 0) + perShip);
  }
  const drones = countLines(rung.drones);
  const fighters = countLines(rung.fighters);
  const cargo = countLines(rung.cargo);
  return {
    modules: [...modules].map(([typeID, quantity]) => ({ typeID, quantity })),
    charges: [...charges].map(([typeID, quantity]) => ({ typeID, quantity })),
    drones,
    fighters,
    cargo,
  };
}

// A kit's identity: the hull, or for a branch rung (a salvage ship, its own
// fit on a hull a career may share, e.g. the Cormorant) the hull and rung.
// A variant rung (one Hauler fit of a step) is the hull, the branch and its
// fit, so a higher step that inherits the fit shares the kit of the step it
// came from; a variant with a refused fit is the hull and rung.
// Ladders from names, phase 4: steps on one hull may carry different fits,
// so a step with a fit of its own is the hull and that fit; steps that share
// a fit (one keeps the fit below it) share the kit.
function kitIDOf(rung) {
  const hullTypeID = toPositiveInt(rung && rung.hullTypeID, 0);
  if (rung && rung.branchID) {
    const variantFit = rung.variantOf && rung.fit && !rung.closed ? toPositiveInt(rung.fit.fittingID, 0) : 0;
    return variantFit ? `${hullTypeID}:${rung.branchID}_f${variantFit}` : `${hullTypeID}:${rung.rungID}`;
  }
  const fittingID = toPositiveInt(rung && rung.fit && !rung.closed && rung.fit.fittingID, 0);
  return fittingID ? `${hullTypeID}:f${fittingID}` : `${hullTypeID}`;
}

// rungs: [{ rung }] in the order members were read (duplicates fine).
// Returns kits in first-seen order:
//   [{ key, hullTypeID, hullName, fit: name | null, note: string | null,
//      perShip: { modules: [{ typeID, quantity }], charges, drones, fighters, cargo },
//      lines: [{ typeID, quantity }] }]   // hull first, for `spares` ships
function deriveStockpile({ rungs, spares = DEFAULT_SPARES } = {}) {
  const count = normaliseSpares(spares);
  if (!count) return [];
  const kits = new Map();
  for (const entry of Array.isArray(rungs) ? rungs : []) {
    const rung = entry && (entry.rung || entry);
    const hullTypeID = toPositiveInt(rung && rung.hullTypeID, 0);
    const kitID = kitIDOf(rung);
    if (!hullTypeID || kits.has(kitID)) continue;
    const fitted = Boolean(rung.fit) && !rung.closed;
    const perShip = fitted ? fitLines(rung) : { modules: [], charges: [], drones: [], fighters: [], cargo: [] };
    let note = null;
    const fitLabel = (rung.closed && rung.closed.detail) || `${AUTO_CORP_PREFIX} ${rung.label || rung.hullName || "step"}`;
    if (!rung.fit) note = `no saved ${fitLabel} fit: hull only`;
    else if (rung.closed) note = `${rung.fit.name} can't be used (${rung.closed.detail || rung.closed.reason}): hull only`;
    const lines = [{ typeID: hullTypeID, quantity: count }];
    for (const line of [...perShip.modules, ...carriedLines(perShip)]) {
      const existing = lines.find((candidate) => candidate.typeID === line.typeID);
      if (existing) existing.quantity += line.quantity * count;
      else lines.push({ typeID: line.typeID, quantity: line.quantity * count });
    }
    kits.set(kitID, {
      key: `stock:${kitID}`,
      kitID,
      hullTypeID,
      hullName: rung.hullName || null,
      fit: fitted ? rung.fit.name : null,
      note,
      perShip,
      lines,
    });
  }
  return [...kits.values()];
}

// The rungs a corp's members fly now or reach next, from the member service,
// the per-corp ladders and the skill training (skills settled to now along
// the corp's skill plans, as the simulation trains them).
function createStockpileRungReader({ listMembers, ladders, training, now = Date.now }) {
  if (typeof listMembers !== "function" || !ladders || !training) {
    throw new TypeError("createStockpileRungReader requires listMembers, ladders and training");
  }
  return function readRungs(corporationID) {
    const nowMs = now();
    const out = [];
    const members = listMembers(corporationID) || [];
    for (const member of members) {
      const ladder = ladders.getLadder(member.careerRole, corporationID) || [];
      let skills = member.skills || {};
      try {
        const planFor = typeof ladders.trainingPlan === "function"
          ? (current) => ladders.trainingPlan({ ...member, corporationID }, current)
          : null;
        skills = training.settle(skills, member.trainedThroughMs, ladder, nowMs, planFor).skills;
      } catch (_) {
        // The points stored so far still say which rungs it has.
      }
      // A step a member has held stays flown when a plan gains a skill: its fit's
      // skills are enough, as for flying the ship (the plans' skills gate moving up).
      const held = Math.max(heldIndexOf(member), ...(member.hangar || []).filter((hull) => !hull.branchID && hull.rungID)
        .map((hull) => {
          const held = ladder.find((rung) => rung.rungID === hull.rungID);
          return held && Number.isFinite(Number(held.index)) ? Number(held.index) : -1;
        }));
      const flies = (rung) => training.requirementsMet(skills, rung.requirements) ||
        (Number(rung.index) <= held && Boolean(rung.fit) && training.requirementsMet(skills, flightRequirements(rung)));
      // a Hauler pilot flies only its Hauler ships.
      const own = ownShipsSubOf(member.careerRole, member.subOccupation);
      if (ladder.length && !own && ladder.some((rung) => rung.variantOf)) {
        // A Miner ladder with several fits on a step: every fit of the
        // highest step it flies one of, and of the step after it.
        const steps = stepsOf(ladder);
        let flown = null;
        for (const group of steps) if (group.rungs.some((rung) => flies(rung))) flown = group;
        const coming = steps.find((group) => group.step === (flown ? flown.step + 1 : 1)) || null;
        for (const group of [flown, coming]) if (group) for (const rung of group.rungs) out.push({ careerRole: member.careerRole, rung });
      } else if (ladder.length && !own) {
        let current = null;
        for (const rung of ladder) if (flies(rung)) current = rung;
        // Moving up still waits for the plans' skills: the next step is the first not flown.
        const next = ladder[current ? ladder.indexOf(current) + 1 : 0] || null;
        if (current) out.push({ careerRole: member.careerRole, rung: current });
        if (next) out.push({ careerRole: member.careerRole, rung: next });
      }
      // Its career's second ships (a logistics pilot's salvage ship) and its
      // own sub's ships (a Hauler pilot's): the branch rung it flies now and
      // the one it reaches next.
      const branches = typeof ladders.branchesFor === "function"
        ? ladders.branchesFor({ ...member, corporationID }, skills) || []
        : (member.careerRole && typeof ladders.listBranches === "function" ? ladders.listBranches(member.careerRole) || [] : []);
      for (const branchID of branches) {
        const branch = ladders.getBranchLadder(branchID, corporationID) || [];
        if (hasVariants(branchID)) {
          // Every variant of the highest step it flies one of, and of the step after it.
          const steps = stepsOf(branch);
          let flown = null;
          for (const group of steps) if (group.rungs.some((rung) => training.requirementsMet(skills, rung.requirements))) flown = group;
          const coming = steps.find((group) => group.step === (flown ? flown.step + 1 : 1)) || null;
          for (const group of [flown, coming]) if (group) for (const rung of group.rungs) out.push({ careerRole: member.careerRole, rung });
          continue;
        }
        let flown = null;
        for (const rung of branch) if (training.requirementsMet(skills, rung.requirements)) flown = rung;
        const coming = training.nextRung(branch, skills);
        if (flown) out.push({ careerRole: member.careerRole, rung: flown });
        if (coming) out.push({ careerRole: member.careerRole, rung: coming });
      }
    }
    // Starter kits, after the members' own rungs.
    const careers = typeof ladders.listCareers === "function" ? ladders.listCareers() || [] : [];
    for (const careerRole of careers) {
      const ladder = ladders.getLadder(careerRole, corporationID) || [];
      // Every fit of step 1 when it has several (Miner variants).
      const firsts = ladder.some((rung) => rung.variantOf) ? (stepsOf(ladder)[0] || { rungs: [] }).rungs : ladder.slice(0, 1);
      for (const first of firsts) out.push({ careerRole, rung: first, starter: true });
    }
    // Hauler starter kits: every variant of step 1, when the corp has a pilot
    // of the occupation the sub belongs to.
    for (const [key, sub] of Object.entries(SUB_OCCUPATIONS)) {
      if (!sub.ownShips || typeof ladders.getBranchLadder !== "function") continue;
      if (!members.some((member) => normalizeCareer(member.careerRole) === sub.of)) continue;
      const first = stepsOf(ladders.getBranchLadder(key, corporationID) || [])[0];
      if (first) for (const rung of first.rungs) out.push({ careerRole: sub.of, rung, starter: true });
    }
    return out;
  };
}

module.exports = {
  DEFAULT_SPARES, MAX_SPARES, carriedLines, createStockpileRungReader, deriveStockpile, fitLines, kitIDOf, normaliseSpares,
  requiredLines,
};
