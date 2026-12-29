"use strict";

// The first 15-20 minutes at an ore or gas site in known space are quiet (owner order), as at belts:
// the clock starts when the first pilot is on grid. Only the TIME of the first wave changes: it becomes
// one of stock's own silent timers, armed as stock arms its wormhole Sleepers (armOnMiningWarp).
// Who comes is stock's. Wormhole space keeps stock's own 15 minute rule.

const belt = require("./beltQuietWindow");
if (typeof belt.resolveDelayMs !== "function" || typeof belt.LU_BELT_TIMING !== "boolean") {
  throw new Error("beltQuietWindow must export LU_BELT_TIMING and resolveDelayMs"); // else this would be off unnoticed
}

// THE switch. "known-space" = every ore and gas site there; "lu" = only sites LU itself places;
// "off" = stock's timing. The belts' switch (LU_BELT_TIMING) off means off here too.
const QUIET_SITES = "known-space";

const FAMILIES = new Set(["ore", "gas"]);
const isWormholeSystem = systemID => systemID >= 31_000_000 && systemID < 33_000_000;
const text = (value, fallback = "") => String(value || "").trim().toLowerCase() || fallback;

function covers(instance, mode) {
  const flags = instance?.runtimeFlags;
  if (mode === "off" || belt.LU_BELT_TIMING !== true || flags?.universeSeeded !== true ||
      flags.missionRuntime === true || flags.incursionRuntime === true || flags.generatedMining === true) return false;
  if (!(Number(instance.solarSystemID) > 0) || isWormholeSystem(Number(instance.solarSystemID))) return false;
  return mode === "known-space" || flags.luOwnedSite === true;
}

// unitInterval(text) -> 0..1, the same answer every time: a site keeps its delay through a restart.
function delayFirstWave(instance, template, hints, unitInterval, mode = QUIET_SITES) {
  if (!hints || !FAMILIES.has(text(instance?.siteFamily || template?.siteFamily || hints.siteFamily)) ||
      !covers(instance, mode)) return hints;
  let delaySeconds = 0;
  const retime = plan => {
    if (!plan || typeof plan !== "object" || text(plan.trigger, "on_load") !== "on_load") return plan;
    delaySeconds ||= Math.round(belt.resolveDelayMs({ read: key => require("../config")[key],
      random: () => unitInterval(`${instance.instanceID}:first-visit-delay`) }) / 1000);
    return { ...plan, trigger: "timer", delaySeconds, armOnMiningWarp: true };
  };
  return { ...hints,
    ...(Array.isArray(hints.encounters) ? { encounters: hints.encounters.map(retime) } : {}),
    ...(hints.encounter ? { encounter: retime(hints.encounter) } : {}) };
}

module.exports = { QUIET_SITES, delayFirstWave, isWormholeSystem };
