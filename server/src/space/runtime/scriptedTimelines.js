"use strict";

// Orders a script gives on given Destiny ticks (the AIR tutorial's scenes, played tick by tick as
// TQ played them). The scene's feature tick (scene/sceneFeatureHooks.js, after its Gameplay tick)
// runs a step once its tick is the next Destiny tick, as any gameplay action: what it queues and
// sends carries that tick's stamp. A step that throws is
// logged and the rest still run.

const path = require("path");
const log = require(path.join(__dirname, "../../utils/logger"));

// steps: [{ stamp, run(scene, stamp) }] in the order they run within a tick; anchor: the tick
// the steps' own ticks count from, if they have one. Returns a cancel.
function addScriptedTimeline(scene, label, steps, anchor = null, siteInstanceID = null) {
  if (!(scene.scriptedTimelines instanceof Set)) scene.scriptedTimelines = new Set();
  const timeline = { label, anchor, siteInstanceID, steps: [...steps].sort((a, b) => a.stamp - b.stamp), next: 0 };
  scene.scriptedTimelines.add(timeline);
  return () => scene.scriptedTimelines.delete(timeline);
}

function cancelSiteTimelines(scene, siteInstanceIDs) {
  if (!(scene.scriptedTimelines instanceof Set)) return;
  const ids = new Set(siteInstanceIDs);
  for (const timeline of scene.scriptedTimelines) {
    if (ids.has(timeline.siteInstanceID)) scene.scriptedTimelines.delete(timeline);
  }
}

function runScriptedTimelines(scene, frame) {
  if (!(scene.scriptedTimelines instanceof Set) || scene.scriptedTimelines.size === 0) return;
  for (const timeline of [...scene.scriptedTimelines]) {
    while (scene.scriptedTimelines.has(timeline) &&
      timeline.next < timeline.steps.length && timeline.steps[timeline.next].stamp <= frame.stamp) {
      const step = timeline.steps[timeline.next++];
      try {
        step.run(scene, frame.stamp);
      } catch (error) {
        log.warn(`[ScriptedTimeline] ${timeline.label} step at ${step.stamp} failed in tick ${frame.stamp}: ${error && error.stack ? error.stack : error}`);
      }
    }
    if (timeline.next >= timeline.steps.length) scene.scriptedTimelines.delete(timeline);
  }
}

// How much of a shot lands when a script decides it (TQ scaled the AIR battle's damage per
// shooter and target). resolve(attacker, target, stamp) returns null (the shot as it is), or
// { multiplier, layerDamageLimits }: the shot times multiplier, each layer taking at most its limit
// (in HP, none spilling over to the next). The first rule with an answer wins.
function addScriptedDamageRule(scene, label, resolve) {
  if (!(scene.scriptedDamageRules instanceof Set)) scene.scriptedDamageRules = new Set();
  const rule = { label, resolve };
  scene.scriptedDamageRules.add(rule);
  return () => scene.scriptedDamageRules.delete(rule);
}
function resolveScriptedDamage(scene, attacker, target) {
  if (!scene || !(scene.scriptedDamageRules instanceof Set) || scene.scriptedDamageRules.size === 0) return null;
  for (const rule of scene.scriptedDamageRules) {
    try {
      const answer = rule.resolve(attacker, target, scene.nextDestinyStamp);
      if (answer) return answer;
    } catch (error) {
      log.warn(`[ScriptedTimeline] damage rule ${rule.label} failed: ${error && error.stack ? error.stack : error}`);
    }
  }
  return null;
}

// Deaths a script follows: listener(entity, stamp, attacker) for every ship that dies in the
// scene, with the Destiny tick its destruction goes out in.
function addScriptedDeathListener(scene, label, listener) {
  if (!(scene.scriptedDeathListeners instanceof Set)) scene.scriptedDeathListeners = new Set();
  const entry = { label, listener };
  scene.scriptedDeathListeners.add(entry);
  return () => scene.scriptedDeathListeners.delete(entry);
}
function notifyScriptedDeath(scene, entity, attacker = null) {
  if (!scene || !(scene.scriptedDeathListeners instanceof Set) || scene.scriptedDeathListeners.size === 0) return;
  for (const entry of [...scene.scriptedDeathListeners]) {
    try {
      entry.listener(entity, scene.nextDestinyStamp, attacker);
    } catch (error) {
      log.warn(`[ScriptedTimeline] death listener ${entry.label} failed: ${error && error.stack ? error.stack : error}`);
    }
  }
}

// Landings a script follows: listener(entity, stamp) for every ship of the scene that drops out of
// warp, with the Destiny tick of its landing.
function addScriptedLandingListener(scene, label, listener) {
  if (!(scene.scriptedLandingListeners instanceof Set)) scene.scriptedLandingListeners = new Set();
  const entry = { label, listener };
  scene.scriptedLandingListeners.add(entry);
  return () => scene.scriptedLandingListeners.delete(entry);
}
function notifyScriptedLanding(scene, entity) {
  if (!scene || !(scene.scriptedLandingListeners instanceof Set) || scene.scriptedLandingListeners.size === 0) return;
  for (const entry of [...scene.scriptedLandingListeners]) {
    try {
      entry.listener(entity, scene.nextDestinyStamp);
    } catch (error) {
      log.warn(`[ScriptedTimeline] landing listener ${entry.label} failed: ${error && error.stack ? error.stack : error}`);
    }
  }
}

module.exports = { addScriptedTimeline, cancelSiteTimelines, runScriptedTimelines, addScriptedDamageRule, resolveScriptedDamage, addScriptedDeathListener, notifyScriptedDeath, addScriptedLandingListener, notifyScriptedLanding };
