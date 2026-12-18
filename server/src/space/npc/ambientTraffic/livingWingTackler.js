"use strict";

// Which hull of a wing is its tackler.
//
// Owner decision, 28 Oct 2026 (tackler option 1): one tackler per guard
// (police/defence), escort and raider wing, and the escorts that ride inside a
// salvage or convoy crew. It is the smallest, fastest hull of the wing that
// really carries a point -- a web alone holds nobody -- and the wing's last
// surviving ship keeps tackling. Named once when the wing materialises; the
// behaviour loop reads `entity.npcWingTackler` and the protection combat deals
// the tacklers out one per target.

const path = require("path");
const npcTackle = require(path.join(__dirname, "../npcTackle"));

// Wings that fight as wings. Pirate scouts are the hunt's own tacklers and are
// handled by the hunt; haulers, miners and the rest only run.
const WING_FAMILIES = Object.freeze(new Set(["police", "defence", "escort", "pirate"]));
// Crews that carry their own escort hulls: only those hulls may tackle.
const CREW_FAMILIES = Object.freeze(new Set(["salvage", "convoy"]));
const CREW_ESCORT_ROLES = Object.freeze(new Set(["escort", "police", "combat"]));

const toNumber = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);

function eligible(flight, entity) {
  const family = String(flight && flight.family || "");
  if (WING_FAMILIES.has(family)) return true;
  return CREW_FAMILIES.has(family) && CREW_ESCORT_ROLES.has(String(entity && entity.npcRole || ""));
}

// Between two hulls of the same size the one built to tackle wins: a scram
// (it also kills an MWD) and a web each count one.
function tackleScore(entity) {
  const families = new Set(npcTackle.tackleModules(entity).map(e => e.definition && e.definition.family));
  return (families.has("warpScrambler") ? 1 : 0) + (families.has("stasisWebifier") ? 1 : 0);
}

/**
 * Name the wing's tackler and return its itemID, or 0 when the wing has none.
 * `hasPoint` is injectable so the rule can be tested without reference data
 * (an injected `hasPoint` with no `score` ranks every fit alike).
 */
function designate(flight, entities, {
  hasPoint = npcTackle.hasPoint,
  score = hasPoint === npcTackle.hasPoint ? tackleScore : () => 0,
} = {}) {
  const hulls = (Array.isArray(entities) ? entities : []).filter(Boolean);
  for (const entity of hulls) delete entity.npcWingTackler;
  if (!flight || flight.pirateRole === "scout") return 0;
  const candidates = hulls
    .map((entity, index) => ({ entity, index }))
    .filter(({ entity }) => eligible(flight, entity) && hasPoint(entity));
  if (candidates.length <= 0) return 0;
  candidates.sort((left, right) => (
    toNumber(left.entity.mass) - toNumber(right.entity.mass) ||
    score(right.entity) - score(left.entity) ||
    toNumber(right.entity.maxVelocity) - toNumber(left.entity.maxVelocity) ||
    left.index - right.index
  ));
  const chosen = candidates[0].entity;
  chosen.npcWingTackler = true;
  return toNumber(chosen.itemID);
}

module.exports = { designate, tackleScore, WING_FAMILIES, CREW_FAMILIES };
