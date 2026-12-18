"use strict";

// A wing tackler without its scram flies its rung's own fit.
//
// Owner, 28 Oct 2026 (fights-tackle; coordinator, played-world review): one
// pilot per laddered wing is pointed at its rung's `_tackler` variant, but a
// played world's corporations were never granted Warp Scrambler I stock or
// originals. A variant pilot whose fit cannot be reserved would then wait at its
// base and hold the whole wing at home. It degrades instead: it flies the rung
// (disruptor tackle, as before this change) and the wing departs as it always
// did. The next time the ladder may move the pilot (no issued stock) it is
// offered the variant again, so a corporation that stocks scrams gets its
// tackler back without anybody deciding it.

const path = require("path");
const actorLoadout = require(path.join(__dirname, "../governance/actorLoadout"));

let loreMiningMetadata = null;
function configureLoreMining(actor) {
  if (!["miner", "mining_support"].includes(actor.role)) return;
  const lore = require("../governance/loreFleetLadder");
  loreMiningMetadata ||= require("../../../_secondary/multiRoleMiningFits").createMiningFitMetadata({
    getFits: (tier, row) => lore.getMiningFits(row,tier),
    getSupportFits: (id,row) => lore.getMiningSupportFits(row),
    profileID: require("./ambientTrafficNpcCatalog").getLoreProfileID,
    assignDoctrine: actorLoadout.assignDoctrine,
    mergeSkills: require("../governance/doctrineFallbacks").mergePilotSkillLists,
  });
  loreMiningMetadata.configure(actor);
}
let rungByVariantID = null;
function rungFor(actor) {
  const doctrineID = String(actor && actor.doctrineID || "");
  if (!doctrineID.endsWith("_tackler")) return null;
  if (!rungByVariantID) {
    const catalog = require(path.join(__dirname, "../governance/packageDoctrineCatalog"));
    const rungs = new Map(catalog.getPackageDoctrines().map((doctrine) => [doctrine.doctrineID, doctrine]));
    rungByVariantID = new Map(catalog.getPackageTacklerVariants()
      .map((variant) => [variant.doctrineID, rungs.get(variant.tacklerOf)])
      .filter(([, rung]) => Boolean(rung)));
  }
  return rungByVariantID.get(doctrineID) || null;
}

// Point the pilot at its rung; returns what to put back if the rung cannot be
// drawn either, or null when the pilot is not flying a tackler variant.
function degrade(actor) {
  const lore = actor?.loreFleetRevision === 1;
  if (lore && actor.stockDrawn === true) return null; // An issued fallback cannot change without returning custody.
  const rung = lore ? require("../governance/loreFleetLadder").lowerDoctrineForActor(
    actor.primaryDoctrineID ? { ...actor, doctrineID: actor.primaryDoctrineID } : actor) : rungFor(actor);
  if (!rung) return null;
  const fields = lore ? [...actorLoadout.DOCTRINE_FIELDS, ...actorLoadout.PRIMARY_SHADOW_FIELDS.map(([field]) => field),
    "miningFits", "miningFitRole", "loreFleetPrimaryMiningFamily", "miningProfile", "miningSupportProfile"]
    : actorLoadout.DOCTRINE_FIELDS;
  const before = Object.fromEntries(fields.map((field) => [field, actor[field]]));
  if (lore) {
    actorLoadout.swapToFallback(actor, rung, {
      profileID: require("./ambientTrafficNpcCatalog").getLoreProfileID(rung.doctrineID),
    });
    if (actor.role === "police") actor.subprofile = actor.loreFleetSubprofile;
    configureLoreMining(actor);
    return before;
  }
  const fallbacks = require(path.join(__dirname, "../governance/doctrineFallbacks"));
  actorLoadout.assignDoctrine(actor, rung, {
    profileID: rung.doctrineID,
    fallbackDoctrineID: fallbacks.resolveFallbackDoctrineID(rung.doctrineID),
  });
  return before;
}

function restore(actor, before) {
  if (!actor || !before) return;
  for (const [field, value] of Object.entries(before)) {
    if (value === undefined) delete actor[field];
    else actor[field] = value;
  }
  actorLoadout.notifyFit(actor);
}

module.exports = { rungFor, degrade, restore };
