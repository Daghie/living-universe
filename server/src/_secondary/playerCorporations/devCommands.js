"use strict";

// dynamicCorp's own developer shortcuts, on top of LU's. Off unless the
// devCommands setting is on (lib/corpCommand.js refuses them otherwise).
//
//   /corpmember add <career> [rookie|veteran] hull <ship name>
//     A member who brought that ship, exactly as a veteran applicant does
//     (hull source "brought"). For testing ops on a server whose market
//     daemon is down, where members cannot buy a hull.

//   /corpmember ladder seed
//     Step 1 of the miner, combat, industrialist and logistics ladders for
//     the caller's corp: an "[Auto Corp] <Occupation> 1" saved fitting each,
//     and the step's skill plan filled with the skills that fit needs. The
//     CEO does this in the client's Fitting and Skill Plans windows; this is
//     for a server with no client (Gridcheck).

//   /corpmember stock <division 1-7> <quantity> <item name>
//     Puts that many of an item into a division of the corp's HQ office, as
//     if a member had hauled it in (blueprints, minerals, ammo for the corp's
//     industry). For a server with no client to move items with.

//   /corpmember haul <fromOfficeID> <toOfficeID> <typeID> <quantity>
//     One center delivery (priority normal) of that type from one corp office
//     to another, for tests and the gridcheck self-test (operation centers,
//     step 7). Not a player feature.

//   /corpmember drop <division 1-7> <quantity> <item name>
//     A member's drop of that many of an item into a division of the HQ
//     office, as members' grants arrive (playerCorpHome.dropToHangar): the
//     division is then stacked (Stack All) and the drop recorded under its
//     key. For checking the stacking on a server with no member work to wait for.

const HULL_SOURCE_BROUGHT = "brought";

// null when the text is not one of ours, else { careerRole, tier, hullName }.
function parseAddWithHull(argumentText) {
  const match = String(argumentText || "").trim().match(/^add\s+(\S+)(?:\s+(rookie|veteran))?\s+hull\s+(.+)$/i);
  if (!match) return null;
  return { careerRole: match[1].toLowerCase(), tier: (match[2] || "rookie").toLowerCase(), hullName: match[3].trim() };
}

function sessionCorporationID(session) {
  const numeric = Math.trunc(Number(session && (session.corporationID || session.corpid)) || 0);
  return numeric > 0 ? numeric : 0;
}

// null when the text is not `haul ...`, else { fromOfficeID, toOfficeID, typeID, quantity } (0 for a bad number).
function parseHaul(argumentText) {
  const match = String(argumentText || "").trim().match(/^haul(?:\s+(\S+))?(?:\s+(\S+))?(?:\s+(\S+))?(?:\s+(\S+))?\s*$/i);
  if (!match) return null;
  const [fromOfficeID, toOfficeID, typeID, quantity] = match.slice(1).map((value) => Math.trunc(Number(value) || 0));
  return { fromOfficeID, toOfficeID, typeID, quantity };
}

// Step 1 fits, by item name. Flags: high slots 27.., low slots 11...
const SEED_STEPS = Object.freeze([
  { occupation: "Miner", hull: "Venture", modules: [["Miner I", 27], ["Miner I", 28]] },
  { occupation: "Combat", hull: "Merlin", modules: [["Light Electron Blaster I", 27], ["Light Electron Blaster I", 28], ["Light Electron Blaster I", 29]] },
  { occupation: "Industrial", hull: "Iteron Mark V", modules: [["Expanded Cargohold I", 11]], skills: ["Industry"] },
  { occupation: "Fleet Logistics", hull: "Bantam", modules: [["Small Remote Shield Booster I", 27], ["Small Remote Shield Booster I", 28]] },
]);

function seedLadders(session, deps) {
  const path = require("node:path");
  const engine = require(path.join(__dirname, "..", "..", "modApi"));
  const corporationID = sessionCorporationID(session);
  if (!corporationID) return { success: false, message: "Join or found a player corporation first." };
  const typeIDOf = (name) => deps.resolveTypeID(name);
  const skillsFor = (typeIDs) => {
    const levels = new Map();
    for (const typeID of typeIDs) {
      for (const requirement of engine.liveFittingState.getRequiredSkillRequirements(typeID) || []) {
        const skillTypeID = Number(requirement.skillTypeID || requirement.typeID) || 0;
        const level = Number(requirement.level || requirement.requiredLevel) || 0;
        if (skillTypeID && level > (levels.get(skillTypeID) || 0)) levels.set(skillTypeID, level);
      }
    }
    return [...levels.entries()];
  };
  const plans = engine.corpSkillPlanState;
  const done = [];
  for (const step of SEED_STEPS) {
    const shipTypeID = typeIDOf(step.hull);
    const modules = step.modules.map(([name, flagID]) => [typeIDOf(name), flagID]);
    if (!shipTypeID || modules.some(([typeID]) => !typeID)) {
      return { success: false, message: `${step.occupation}: an item of that fit is not in this server's data.` };
    }
    const name = `[Auto Corp] ${step.occupation} 1`;
    const fitting = {
      name,
      description: "Seeded by /corpmember ladder seed",
      shipTypeID,
      fitData: modules.map(([typeID, flagID]) => [typeID, flagID, 1]),
    };
    // Seeding again replaces the step's fitting instead of adding a second one.
    const existingFit = Object.values(engine.fittingStore.getOwnerFittings(corporationID) || {})
      .find((entry) => entry && entry.name === name);
    const saved = existingFit
      ? engine.fittingStore.updateFitting(corporationID, existingFit.fittingID, fitting)
      : engine.fittingStore.saveFitting(corporationID, fitting);
    if (!saved || saved.success !== true) {
      return { success: false, message: `${name}: the fitting was refused (${(saved && saved.errorMsg) || "UNKNOWN"}).` };
    }
    const requirements = skillsFor([shipTypeID, ...modules.map(([typeID]) => typeID)]);
    // Skills the step's work needs beyond flying the fit (an industrialist's Industry).
    for (const skillName of step.skills || []) {
      const skillTypeID = typeIDOf(skillName);
      if (skillTypeID && !requirements.some(([typeID]) => typeID === skillTypeID)) requirements.push([skillTypeID, 1]);
    }
    const existing = (plans.listCorpPlans(corporationID) || []).find((plan) => plan && plan.name === name);
    try {
      if (existing) plans.updateCorpPlan(corporationID, existing.planID || existing.id, { requirements });
      else plans.createCorpPlan(corporationID, { name, description: "Seeded by /corpmember ladder seed", requirements });
    } catch (error) {
      return { success: false, message: `${name}: the skill plan was refused (${error.message}).` };
    }
    done.push(`${step.occupation} 1 (${step.hull}, ${requirements.length} skills)`);
  }
  return { success: true, message: `Seeded: ${done.join("; ")}.` };
}

// deps: { service, resolveTypeID(name) -> typeID|0, typeName(typeID) }
// Returns a { success, message } result, or null when the text is not ours.
function stockHangar(session, match, deps) {
  const path = require("node:path");
  const engine = require(path.join(__dirname, "..", "..", "modApi"));
  const { CORP_HANGAR_FLAGS } = require("./playerCorpHome");
  const corporationID = sessionCorporationID(session);
  if (!corporationID) return { success: false, message: "Join or found a player corporation first." };
  const division = Math.trunc(Number(match[1]));
  const quantity = Math.trunc(Number(match[2]));
  const typeID = deps.resolveTypeID(match[3].trim());
  if (!(division >= 1 && division <= 7) || !(quantity > 0)) {
    return { success: false, message: "Usage: /corpmember stock <division 1-7> <quantity> <item name>" };
  }
  if (!typeID) return { success: false, message: `No published item named "${match[3].trim()}".` };
  const corporation = engine.corporationState.getCorporationRecord(corporationID);
  const hqStationID = Number(corporation && corporation.stationID) || 0;
  const office = (engine.corporationRuntimeState.getCorporationOffices(corporationID) || [])
    .find((entry) => entry && Number(entry.stationID) === hqStationID && entry.impounded !== true);
  if (!office) return { success: false, message: "The corporation has no office at its HQ." };
  const granted = engine.itemStore.grantItemsToOwnerLocationIdempotent(
    corporationID, office.officeID, CORP_HANGAR_FLAGS[division - 1], [{ itemType: typeID, quantity }],
    { receiptKey: `dev-stock:${corporationID}:${typeID}:${Date.now()}` },
  );
  if (!granted || granted.success !== true) {
    return { success: false, message: `Could not stock it: ${(granted && granted.errorMsg) || "UNKNOWN"}` };
  }
  return { success: true, message: `${quantity} x ${deps.typeName(typeID) || typeID} in division ${division} of the HQ office.` };
}

// /corpmember drop: deps.devDrop(corporationID, division, typeID, quantity) ->
// dropToHangar's answer. Returns a { success, message } result.
function dropIntoHangar(session, match, deps) {
  const corporationID = sessionCorporationID(session);
  if (!corporationID) return { success: false, message: "Join or found a player corporation first." };
  const usage = { success: false, message: "Usage: /corpmember drop <division 1-7> <quantity> <item name>" };
  if (!match) return usage;
  const division = Math.trunc(Number(match[1]));
  const quantity = Math.trunc(Number(match[2]));
  if (!(division >= 1 && division <= 7) || !(quantity > 0)) return usage;
  if (!deps.devDrop) return { success: false, message: "Corporation members are not running on this server." };
  const typeID = deps.resolveTypeID(match[3].trim());
  if (!typeID) return { success: false, message: `No published item named "${match[3].trim()}".` };
  const dropped = deps.devDrop(corporationID, division, typeID, quantity);
  if (!dropped || dropped.success !== true) {
    return { success: false, message: `Could not drop it: ${(dropped && dropped.errorMsg) || "UNKNOWN"}` };
  }
  const { stationName, itemIDs } = dropped.data || {};
  return {
    success: true,
    message: `${quantity} x ${deps.typeName(typeID) || typeID} dropped into division ${division} at ${stationName || "the HQ office"}` +
      ` and the division stacked; the goods sit in ${(itemIDs || []).length ? `item ${itemIDs.join(", ")}` : "the division"}.`,
  };
}

function executeDevCommand(session, argumentText, deps) {
  const stock = String(argumentText || "").trim().match(/^stock\s+(\d+)\s+(\d+)\s+(.+)$/i);
  if (stock) return stockHangar(session, stock, deps);
  if (/^drop(\s|$)/i.test(String(argumentText || "").trim())) {
    return dropIntoHangar(session, String(argumentText || "").trim().match(/^drop\s+(\d+)\s+(\d+)\s+(.+)$/i), deps);
  }
  if (/^ladder\s+seed\s*$/i.test(String(argumentText || "").trim())) return seedLadders(session, deps);
  const haul = parseHaul(argumentText);
  if (haul) {
    if (!deps.devHaul) return { success: false, message: "Center deliveries are not running on this server." };
    if (!(haul.fromOfficeID > 0 && haul.toOfficeID > 0 && haul.typeID > 0 && haul.quantity > 0)) {
      return { success: false, message: "Usage: /corpmember haul <fromOfficeID> <toOfficeID> <typeID> <quantity>" };
    }
    const result = deps.devHaul(sessionCorporationID(session), haul.fromOfficeID, haul.toOfficeID, haul.typeID, haul.quantity);
    return result && result.success === true
      ? { success: true, message: `Delivery ${result.data.deliveryID} created (${result.data.kind}, ${result.data.lines.length} stack(s)).` }
      : { success: false, message: `Could not create the delivery: ${(result && result.errorMsg) || "UNKNOWN"}` };
  }
  const parsed = parseAddWithHull(argumentText);
  if (!parsed) return null;
  if (!deps.service) return { success: false, message: "Corporation members are not running on this server." };
  const typeID = deps.resolveTypeID(parsed.hullName);
  if (!typeID) return { success: false, message: `No published ship named "${parsed.hullName}".` };
  const result = deps.service.addMember({
    corporationID: sessionCorporationID(session),
    careerRole: parsed.careerRole,
    tier: parsed.tier,
    hulls: [{ typeID, name: deps.typeName(typeID) || parsed.hullName, source: HULL_SOURCE_BROUGHT }],
  });
  if (!result || result.success !== true) {
    return { success: false, message: `Could not add a member: ${result && result.errorMsg || "UNKNOWN"}` };
  }
  const { member, pilot } = result.data;
  const active = (member.hangar || []).find((hull) => hull.hullID === member.activeHullID);
  return {
    success: true,
    message: `${pilot.characterName} (${member.tier} ${member.careerRole}, ${member.characterID}) joined with a ` +
      `${deps.typeName(typeID) || parsed.hullName}${active ? ", and flies it" : ", but cannot fly it yet"}.`,
  };
}

// `/corpmember npcdebug <entityID> [...]`: what the NPC engine holds for each
// hull — its manual order, behaviour overrides, movement and think state. For
// diagnosing a squad that sits still. deps.npcService / deps.getScene.
function describeNpc(entityID, deps) {
  const controller = deps.npcService.getControllerByEntityID(entityID);
  if (!controller) return `${entityID}: no controller`;
  const scene = deps.getScene(Number(controller.systemID) || 0);
  const entity = scene && typeof scene.getEntityByID === "function" ? scene.getEntityByID(entityID) : null;
  const order = controller.manualOrder || null;
  const overrides = controller.behaviorOverrides || null;
  const pick = (object, keys) => (object
    ? keys.filter((key) => object[key] !== undefined && object[key] !== null)
      .map((key) => `${key}=${typeof object[key] === "object" ? JSON.stringify(object[key]) : object[key]}`).join(" ")
    : "-");
  const nowMs = Date.now();
  return [
    `${entityID} ${controller.profileID || "?"} sys=${controller.systemID} op=${controller.operatorKind || "-"}:${controller.operatorID || "-"}`,
    `  entity: ${entity ? `mode=${entity.mode} speed=${Math.round(Number(entity.speedFraction) * 100) || 0}% target=${entity.targetEntityID || "-"}` : "not in scene"}`,
    `  order: ${pick(order, ["type", "targetID", "movementMode", "gotoPoint", "orbitDistanceMeters", "allowWeapons", "orderID"])}`,
    `  overrides: ${pick(overrides, ["movementMode", "autoAggro", "autoAggroTargetClasses", "orbitDistanceMeters", "returnToHomeWhenIdle"])}`,
    `  combat: group=${controller.combatGroupID || (entity && entity.combatGroupID) || "-"} team=${controller.combatTeamID || "-"} ` +
      `relation=${deps.relationOf ? deps.relationOf(controller, entity) : "-"}`,
    `  state: current=${controller.currentTargetID || 0} preferred=${controller.preferredTargetID || 0} anchor=${controller.anchorID || 0} ` +
      `dormant=${controller.dormant === true || controller.combatDormant === true} nextThinkIn=${Math.round(((Number(controller.nextThinkAtMs) || 0) - nowMs) / 1000)}s`,
  ].join("\n");
}

function executeNpcDebug(argumentText, deps) {
  const match = String(argumentText || "").trim().match(/^npcdebug\s+(.+)$/i);
  if (!match) return null;
  const ids = match[1].split(/[\s,]+/).map((id) => Math.trunc(Number(id) || 0)).filter((id) => id > 0).slice(0, 8);
  if (!ids.length) return { success: false, message: "Usage: /corpmember npcdebug <entityID> [entityID...]" };
  return { success: true, message: ids.map((id) => describeNpc(id, deps)).join("\n") };
}

module.exports = { executeDevCommand, executeNpcDebug, parseAddWithHull, parseHaul };
