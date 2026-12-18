"use strict";

// Plain-language texts for fit problems: what the CEO and members read in the
// LU Corp window. No ids, codes or JSON reach a player; those go to the log.
//
// describeRefusal(error, { fitName, hullName, typeName }) turns the error of
// luFleetCore's doctrine authoring (DoctrineAuthoringError; its `data` holds
// errorMsg, the NPC_DOCTRINE_* code, and the code's own fields) into
// { code, message, fix, resource? }. resource is set when the fit asks for more
// CPU, power grid or calibration than the hull has even with every fitting
// skill at V; the caller adds the heaviest modules to the fix.
//
// describeShortfall describes a fit that needs more than a pilot's skills give
// (the plan check, and a member's own skills), with the fix from fitAdvice.

const RESOURCES = Object.freeze({
  cpu: Object.freeze({ label: "CPU", unit: "tf" }),
  power: Object.freeze({ label: "power grid", unit: "MW" }),
  calibration: Object.freeze({ label: "calibration", unit: "" }),
});

const RESOURCE_OF_REASON = Object.freeze({
  NOT_ENOUGH_CPU: "cpu",
  NOT_ENOUGH_POWER: "power",
  NOT_ENOUGH_CALIBRATION: "calibration",
});

const RESOURCE_OF_CODE = Object.freeze({
  NPC_DOCTRINE_CPU_EXCEEDED: { resource: "cpu", load: "cpuLoad", output: "cpuOutput" },
  NPC_DOCTRINE_POWER_EXCEEDED: { resource: "power", load: "powerLoad", output: "powerOutput" },
  NPC_DOCTRINE_CALIBRATION_EXCEEDED: { resource: "calibration", load: "upgradeLoad", output: "upgradeCapacity" },
});

const FALLBACK = "can't be used by corp members; details are in the server log";

function round(value) {
  return Math.round((Number(value) || 0) * 10) / 10;
}

// "147.5 MW", "130 tf", "380" (calibration has no unit).
function amount(resource, value) {
  const unit = (RESOURCES[resource] || {}).unit;
  return `${round(value)}${unit ? ` ${unit}` : ""}`;
}

function levelName(level) {
  return ["", "I", "II", "III", "IV", "V"][level] || String(level);
}

function plural(count, word) {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

// "the Badger", or "this ship" when the hull's name is not known.
function theHull(hullName) {
  return hullName ? `the ${hullName}` : "this ship";
}

// The error's data: DoctrineAuthoringError spreads it on the error's own data.
function dataOf(error) {
  const data = error && typeof error === "object" && error.data && typeof error.data === "object" ? error.data : {};
  return data;
}

function codeOf(error) {
  const code = String(dataOf(error).errorMsg || "");
  return code.startsWith("NPC_DOCTRINE_") ? code.slice("NPC_DOCTRINE_".length) : code;
}

function describeRefusal(error, ctx = {}) {
  const fitName = ctx.fitName || "This fit";
  const hull = theHull(ctx.hullName);
  const typeName = typeof ctx.typeName === "function" ? ctx.typeName : () => null;
  const data = dataOf(error);
  const code = codeOf(error);
  const full = `NPC_DOCTRINE_${code}`;
  const item = (typeID, fallbackName) => {
    let name = fallbackName || null;
    try { name = name || typeName(typeID); } catch (_) { /* unknown */ }
    return name || "an item";
  };
  const out = (message, fix, extra = {}) => ({ code: code || null, message: `${fitName} ${message}`, fix, ...extra });
  const resourceRule = RESOURCE_OF_CODE[full];
  if (resourceRule) {
    const { resource } = resourceRule;
    const label = RESOURCES[resource].label;
    return out(
      `can't be flown by anyone: even with all fitting skills at V it needs ${amount(resource, data[resourceRule.load])} of ${label} ` +
        `and ${hull} has ${amount(resource, data[resourceRule.output])}.`,
      "Use lighter modules.",
      { resource },
    );
  }
  switch (code) {
    case "MODULE_TYPE_NOT_FOUND":
      return out("has an item this server doesn't know.", "Open the fit in the Fitting window and save it again, or replace the item.");
    case "NON_MODULE_IN_FIT":
      return out(`has ${item(data.typeID, data.name)} in a module slot, and it isn't a ship module.`, "Take it out of the slots (it can go in the cargo).");
    case "SHIP_RESTRICTION_FAILED":
      return out(`has ${item(data.typeID)}, which can't be fitted to ${hull}.`, "Replace it with a module this ship can use.");
    case "EXPLICIT_SLOT_INVALID":
      return out(`has ${item(data.typeID, data.name)} in a slot of the wrong kind for ${hull}.`, "Move it to a matching slot in the Fitting window.");
    case "EXPLICIT_SLOT_OCCUPIED":
      return out(`has two modules in the same slot (${item(data.typeID, data.name)} is one).`, "Save the fit again with one module per slot.");
    case "NO_FREE_SLOT":
      return out(`has no free slot for ${item(data.typeID, data.name)} on ${hull}.`, "Remove a module or use a hull with more slots.");
    case "TURRET_LIMIT_EXCEEDED":
      return out(`has ${plural(round(data.turretCount), "turret")}; ${hull} has ${plural(round(data.turretHardpoints), "turret hardpoint")}.`,
        "Remove turrets or use a hull with more hardpoints.");
    case "LAUNCHER_LIMIT_EXCEEDED":
      return out(`has ${plural(round(data.launcherCount), "launcher")}; ${hull} has ${plural(round(data.launcherHardpoints), "launcher hardpoint")}.`,
        "Remove launchers or use a hull with more hardpoints.");
    case "T2_LIMIT_EXCEEDED":
      return out(`has ${plural(round(data.techTwoModuleCount), "tech 2 module")}; the corp's ship rules allow ${round(data.maximum)} on ${hull}.`,
        "Swap some tech 2 modules for tech 1.");
    case "RARITY_BUDGET_EXCEEDED":
      return out("has more faction or deadspace modules than the corp's ship rules allow.", "Swap some of them for ordinary modules.");
    case "SPECIAL_GRADE_FORBIDDEN":
      return out(`has ${item(data.typeID, data.name)}, a special-grade module the corp's ship rules don't allow.`, "Replace it with an ordinary module.");
    case "CHARGE_TYPE_NOT_FOUND":
      return out("has a charge this server doesn't know.", "Open the fit in the Fitting window and save it again.");
    case "CHARGE_INCOMPATIBLE":
      return out(`has ${item(data.typeID, data.name)}, which doesn't fit the module it is loaded for.`, "Load a charge that module takes.");
    case "DRONE_BAY_CAPACITY_EXCEEDED":
      return out(`has drones that take ${round(data.droneBayVolumeM3)} m3 and ${hull} has ${round(data.droneCapacityM3)} m3 of drone bay.`,
        "Take some drones out of the bay.");
    case "DRONE_BANDWIDTH_EXCEEDED":
      return out(`has drones that need ${round(data.flightBandwidth)} Mbit/s of bandwidth; ${hull} has ${round(data.droneBandwidth)}.`,
        "Use fewer or smaller drones.");
    default:
      return out(FALLBACK + ".", "Fix or replace the fit in the Fitting window.");
  }
}

// The text for a failure with no doctrine error code (unknown ship, an error
// that is not a DoctrineAuthoringError).
function describeProblem(fitName, text) {
  return { code: null, message: `${fitName || "This fit"} ${text}`, fix: "Fix or replace the fit in the Fitting window." };
}

// "Power Grid Management IV (gives 151.8 MW)".
function describeSkillStep(step) {
  return `${step.name} ${levelName(step.level)}${step.effect ? ` (${step.effect})` : ""}`;
}

// The module part of a fix: "Medium Shield Extender I uses 40 MW, ..."
function describeHeavy(heavy, resource) {
  const list = (heavy || []).filter((entry) => entry && entry.uses > 0);
  if (list.length === 0) return "";
  return list.map((entry) => `${entry.name} uses ${amount(resource, entry.uses)}${entry.count > 1 ? ` (x${entry.count})` : ""}`).join(", ");
}

// A fit that needs more than a pilot's skills give. result: a fitOnline.check
// result (not ok); advice: fitAdvice.advise's answer or null; who: "a pilot
// trained through Hauler 1" / "this pilot".
function describeShortfall({ fitName, result, advice, who, planName }) {
  const resource = RESOURCE_OF_REASON[result && result.reason] || null;
  if (!resource) return { message: `${fitName} won't online with these skills.`, fix: "", resource: null };
  const label = RESOURCES[resource].label;
  const [load, output] = result[resource];
  const message = `${fitName} needs more ${label} than ${who.plans}. It uses ${amount(resource, load)}; ${who.pilot} has ${amount(resource, output)}.`;
  return { message, fix: describeFix({ advice, resource, planName }), resource };
}

function capital(text) {
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
}

// The fix for a CEO: skills to add to a plan, and/or modules to swap.
function describeFix({ advice, resource, planName }) {
  const parts = [];
  if (advice && advice.skill) {
    parts.push(`add ${describeSkillStep(advice.skill)} to ${planName || "a plan"}`);
  } else if (advice && advice.pair && advice.pair.length > 0) {
    parts.push(`add ${advice.pair.map(describeSkillStep).join(" and ")} to ${planName || "a plan"}`);
  }
  const heavy = describeHeavy(advice && advice.heavy, resource);
  if (heavy) parts.push(`swap a module: ${heavy}`);
  if (parts.length === 0) return "Lighten the fit or add fitting skills to its plans.";
  return `${capital(parts.join(", or "))}.`;
}

// What a member line says: the numbers, and what training would fix it.
function describeMemberShortfall({ result, advice }) {
  const resource = RESOURCE_OF_REASON[result && result.reason] || null;
  if (!resource) return { detail: null, fix: null, resource: null };
  const [load, output] = result[resource];
  const detail = `needs ${amount(resource, load)} of ${RESOURCES[resource].label}, has ${amount(resource, output)}`;
  let fix = null;
  if (advice && advice.skill) fix = `Training ${describeSkillStep(advice.skill)} fixes it.`;
  else if (advice && advice.pair && advice.pair.length > 0) fix = `Training ${advice.pair.map(describeSkillStep).join(" and ")} fixes it.`;
  else {
    const heavy = describeHeavy(advice && advice.heavy, resource);
    if (heavy) fix = `The fit is too heavy for its skills; ${heavy}.`;
  }
  return { detail, fix, resource };
}

module.exports = {
  FALLBACK,
  RESOURCES,
  RESOURCE_OF_REASON,
  amount,
  codeOf,
  describeFix,
  describeHeavy,
  describeMemberShortfall,
  describeProblem,
  describeRefusal,
  describeShortfall,
  levelName,
};
