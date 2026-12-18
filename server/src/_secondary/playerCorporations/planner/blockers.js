"use strict";

// Blocker codes the planner can put on a plan. ceoOnly blockers go to the top
// of the Plans page; the rest are listed quietly under the plan, because the
// corp can fix them itself in later steps (mining, buying, copying).

const BLOCKERS = Object.freeze({
  NO_BLUEPRINT: Object.freeze({ code: "NO_BLUEPRINT", ceoOnly: true }),
  BPC_RUNS_SHORT: Object.freeze({ code: "BPC_RUNS_SHORT", ceoOnly: false }),
  NO_SKILLED_MEMBER: Object.freeze({ code: "NO_SKILLED_MEMBER", ceoOnly: true }),
  NEEDS_INVENTION: Object.freeze({ code: "NEEDS_INVENTION", ceoOnly: true }),
  OUT_OF_SCOPE: Object.freeze({ code: "OUT_OF_SCOPE", ceoOnly: true }),
  MATERIALS_SHORT: Object.freeze({ code: "MATERIALS_SHORT", ceoOnly: false }),
  // Step 3: a datacore an invention needs is short and no member brings any
  // (R&D agents need an industrialist with Science V).
  NO_DATACORE_SOURCE: Object.freeze({ code: "NO_DATACORE_SOURCE", ceoOnly: true }),
  // Step 3 (2026-11-09, D1): a plan needs invention and the HQ
  // station has no laboratory; the reason names the nearest one. The mod
  // never rents an office itself.
  NO_LAB: Object.freeze({ code: "NO_LAB", ceoOnly: true }),
  // A member's ship order for a rung with no usable "[Auto Corp]" saved fit.
  NO_FIT: Object.freeze({ code: "NO_FIT", ceoOnly: true }),
  // A finished item (module, charge, drone, booster...) no blueprint makes:
  // named, faction, officer. Only loot brings it, so a fit that needs it
  // waits and its members fly the step below (2026-11-09).
  NO_SOURCE: Object.freeze({ code: "NO_SOURCE", ceoOnly: true }),
  // Operation centers (step 1): a center with roles has lost its corp office
  // (lib/centers/operationCenters). Its station ID rides in typeID so the
  // mail-once logic (code + typeID) mails each lost center once.
  CENTER_NO_OFFICE: Object.freeze({ code: "CENTER_NO_OFFICE", ceoOnly: true }),
  // Operation centers (step 4a): miners or combat pilots whose hull class has
  // no center it survives in (lib/centers/placement). typeID is a stable
  // number per career and hull class, so each group is mailed once.
  CENTER_NO_SAFE_BASE: Object.freeze({ code: "CENTER_NO_SAFE_BASE", ceoOnly: true }),
  // Operation centers (step 8b): a decommissioned center's office holds
  // nothing hauleable any more, so the CEO can end the rental. typeID is the
  // station ID (one mail per center).
  CENTER_EMPTIED: Object.freeze({ code: "CENTER_EMPTIED", ceoOnly: true }),
  // Operation centers (step 9): miners docked at a guarded base that lost
  // guards. typeID is the station ID (one mail per episode and base).
  CENTER_COVER_LOST: Object.freeze({ code: "CENTER_COVER_LOST", ceoOnly: true }),
  // Pilot distribution (Q8): a center that qualifies for a role but stays
  // empty. typeID is the station ID, so it is mailed once per center per empty
  // spell and again after it filled and emptied again.
  CENTER_EMPTY_QUALIFIED: Object.freeze({ code: "CENTER_EMPTY_QUALIFIED", ceoOnly: true }),
  // Player structures S2: a structure center stopped offering a role it
  // offered (its manufacturing, laboratory or reprocessing service went
  // offline). typeID is the structure ID times ten plus the role's number, so
  // each (structure, role) is mailed once and again after it came back.
  CENTER_SERVICE_OFFLINE: Object.freeze({ code: "CENTER_SERVICE_OFFLINE", ceoOnly: true }),
  // Player structures S3: a structure center is under attack (reinforced), was
  // destroyed or unanchored, or runs out of fuel within 7 days with the refuel
  // stuck. typeID is the structure ID: one mail per structure and episode, and
  // each clears when it no longer holds. They read as sentences ("<structure>
  // <text>") in the mail.
  CENTER_STRUCTURE_REINFORCED: Object.freeze({ code: "CENTER_STRUCTURE_REINFORCED", ceoOnly: true }),
  CENTER_STRUCTURE_LOST: Object.freeze({ code: "CENTER_STRUCTURE_LOST", ceoOnly: true }),
  // PI phase 3: a PI good is short and no PI pilot of the corp can make it in
  // its work areas (no pilot, a command center too low, or no planet makes it).
  NO_PI_SOURCE: Object.freeze({ code: "NO_PI_SOURCE", ceoOnly: true }),
  CENTER_FUEL_LOW: Object.freeze({ code: "CENTER_FUEL_LOW", ceoOnly: true }),
});

const BLOCKER_CODES = Object.freeze(Object.keys(BLOCKERS));

function isCeoOnly(code) {
  return Boolean(BLOCKERS[code] && BLOCKERS[code].ceoOnly);
}

module.exports = { BLOCKERS, BLOCKER_CODES, isCeoOnly };
