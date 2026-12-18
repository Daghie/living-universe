"use strict";

// b22 D3 (#364 part 2, item 14 observability): one INFO line per CHANGE per hull, never per think. Logging only: nothing here
// reads or writes game state. The last signature per hull lives in a WeakMap keyed by the entity (dies with the hull).
//
//   [LivingEscortStay] ship=<id> flight=<id> kind=<order|branch|stay-start|stay-end> <key=value ...>
//
// kind=order      the native Protection order per hull (type attack|follow|resume, target, success / errorMsg)
// kind=branch     engageAttackers: which branch the wing took (attack near / follow-warp) + target IDs
// kind=stay-start beginDefense answer (untilMs, or refused)
// kind=stay-end   the readDefenseStay term that revoked the stay
const path = require("path");
const logger = require(path.join(__dirname, "../../../utils/logger"));

const last = new WeakMap();   // hull -> Map(kind -> signature)

function clean(value) {
  const text = String(value === undefined || value === null || value === "" ? "none" : value);
  return /\s/.test(text) ? text.replace(/\s+/g, "_") : text;
}

/** Writes the line only when `fields` differs from the hull's last line of this kind. Returns true when written. */
function note(hull, kind, fields) {
  if (!hull || typeof hull !== "object") return false;
  let seen = last.get(hull);
  if (!seen) { seen = new Map(); last.set(hull, seen); }
  const body = Object.keys(fields).map(key => `${key}=${clean(fields[key])}`).join(" ");
  if (seen.get(kind) === body) return false;
  seen.set(kind, body);
  try {
    logger.info(`[LivingEscortStay] ship=${Math.trunc(Number(hull.itemID)) || 0} flight=${clean(hull.livingUniverseFlightID)} kind=${kind} ${body}`);
  } catch (_) { /* logging only */ }
  return true;
}

/** Forget a hull's last signatures (a stay that ended may start again with the same facts and must log again). */
function reset(hull, kind = null) {
  const seen = hull && last.get(hull);
  if (!seen) return;
  if (kind) seen.delete(kind); else last.delete(hull);
}

module.exports = { note, reset };
