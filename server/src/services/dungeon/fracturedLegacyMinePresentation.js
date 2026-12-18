"use strict";

const { buildGraphicInfoDict } = require("../../space/destiny/stream/actions");
const GUID = "effects.ProximityTrapExplosiveAOE";
const published = new WeakMap();

function play(scene, mine, rule, { startedAtSimMs, nowSimMs }) {
  if (Number(mine?.typeID) !== 90428 || !(Number(mine.itemID) > 0) || rule?.guid !== GUID ||
      rule.durationMs !== 15000 || rule.blastScale !== 10000 ||
      !Number.isFinite(rule.deathTimerSeconds) || rule.deathTimerSeconds < 8 ||
      !Number.isFinite(startedAtSimMs) || !Number.isFinite(nowSimMs) || nowSimMs < 0) {
    throw new Error("FRACTURED_MINE_PRESENTATION_INVALID");
  }
  const ageMs = nowSimMs - startedAtSimMs;
  if (ageMs < 0 || ageMs >= rule.durationMs) return true;
  let byMine = published.get(scene);
  if (!byMine) published.set(scene, byMine = new WeakMap());
  if (byMine.get(mine) === startedAtSimMs) return true;
  if (typeof scene.broadcastSpecialFx !== "function" ||
      typeof scene.getEntityByID === "function" && scene.getEntityByID(mine.itemID) !== mine) return false;

  // ControllerTrigger drives Triggered directly on both the
  // mine and its dedicated blast model. Its .get calls require a real mapping.
  // Ordinary terminal3 has no explosion bucket for this mine and also takes a
  // different FX cleanup branch: the caller must use plain removal after arming.
  const result = scene.broadcastSpecialFx(mine.itemID, GUID, {
    moduleID: mine.itemID,
    moduleTypeID: mine.typeID,
    targetID: mine.itemID, // FSD merges by target; each mine needs its own key.
    isOffensive: false,
    start: true,
    active: false,
    duration: Math.max(1, Math.ceil(rule.durationMs - ageMs)),
    repeat: 0, // A positive wire repeat is incremented by the client sequencer.
    // A cold scene can rebase a retained age before its own zero epoch. Do not
    // replace that valid anchor with runtimeClock's nonpositive-time fallback.
    startTime: 116444736000000000n + BigInt(Math.trunc(startedAtSimMs)) * 10000n,
    timeFromStart: ageMs * 10000,
    graphicInfo: buildGraphicInfoDict([
      ["Blast_Scale", rule.blastScale],
      ["deathTimer", rule.deathTimerSeconds],
    ]),
  }, mine);
  if (result?.stamp === null || result?.stamp === undefined) return false;
  // A fresh materialized ball can replay only the remaining finite lifetime.
  // Failed history admission remains retryable, with no premature local receipt.
  byMine.set(mine, startedAtSimMs);
  return true;
}

module.exports = { play };
