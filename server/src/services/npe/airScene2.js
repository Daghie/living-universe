"use strict";

// The AIR tutorial's scene 2 (the combat site, template 9105), played as TQ played it. The pack's
// scene2 data is TQ's own: the fleet's orders after landing, the hostile fleet's warp-ins, and
// every ship's orders in the fight, cut into segments where its target changed. Each segment
// starts with what started it on TQ (a death, a task of the server graph, the pilot's web on the
// cruiser or first shot at the frigate) and runs its orders on that tick plus TQ's offset from
// it; one that lasts longer here than on TQ repeats TQ's last 10 ticks of it (TQ's brains gave
// their orders again every 10 ticks). The fight itself is real: the scene's ships hurt and kill
// each other with their own guns, so no two fights end alike (TQ's do not either). A shooter whose
// target dies takes TQ's next target for it when that death started a segment of its own, and
// otherwise the nearest enemy still fighting. The hostiles' guns hurt the fleet fleetDamage as hard
// as their hulls' damage, the fleet's guns the hostiles hostileDamage (both measured on TQ's fight). The pilot's lesson ships (the frigate, the cruiser
// and the battleships) are the pilot's alone, Balin is never shot down, and a Bowhead is hurt but
// not lost (it warps off on TQ's orders). The battleships hit the pilot's ship pilotDamage times as
// hard and the capsule pilotPodDamage times (TQ's first volley on it took its shield and armor),
// leaving 1 HP until the lesson has the pilot lose the ship (pilotDeaths: the server graph's
// player_in_pod) and then the capsule (the ship's death): from then their next hit kills. The
// pilot's own shots, and the frigate's and the cruiser's at the pilot, are real.

const authority = require("../dungeon/dungeonAuthority");
const timelines = require("../../space/runtime/scriptedTimelines");
const scene1 = require("./airScene1");
const jobs = require("./airEncounterJobs");
const log = () => require("../../utils/logger");
const ports = () => require("../dungeon/dungeonUniverseSiteService").airEncounterPorts;
const health = () => require("../../space/combat/damage");

function data() { return authority.getTemplateByID("evejs.air-tutorial:9105")?.airEncounter?.scene2 || null; }

// The lesson's own hostiles, by hull: the frigate, the cruiser and the two battleships.
const LESSON_TYPES = Object.freeze({ frigate: 57801, cruiser: 57802, battleship: 57803 });
// The Bowheads, by hull: hurt in the fight, never lost in it.
const BOWHEAD_TYPES = new Set([57800, 58161, 58162, 58163]);
function lessonKeys() {
  const keys = { frigate: null, cruiser: null, battleships: [] };
  for (const [key, ship] of Object.entries(data().ships)) {
    if (ship.typeID === LESSON_TYPES.frigate) keys.frigate = key;
    if (ship.typeID === LESSON_TYPES.cruiser) keys.cruiser = key;
    if (ship.typeID === LESSON_TYPES.battleship) keys.battleships.push(key);
  }
  return keys;
}


// One pilot's play of the scene: the trigger ticks seen, each ship's segment and its cancel.
const plays = new Map();
function playKey(scene, site) { return `${scene.sceneKey}:${site.instanceID}`; }
function owner(play) { return Number(play.site.ownership.characterID); }
function durable(characterID) { return jobs.state(characterID)?.encounter?.scene2 || {}; }
function record(characterID, mutate) {
  jobs.update(characterID, value => { value.encounter.scene2 = mutate({ ...(value.encounter.scene2 || {}) }); return value; });
}
function begin(scene, site, session) {
  const key = playKey(scene, site), known = plays.get(key);
  // Only the same scene's play: a scene rebuilt under the same key starts a new one.
  if (known && known.scene === scene) return known;
  if (known) stop(key, known);
  const play = { scene, site, anchors: new Map(), segments: new Map(), cancels: new Map(), pending: new Map(), firing: new Map(), orbits: new Map(), stops: [] };
  play.ctx = scene1.context(scene, site, session, { warp: (entity, who, point, warpFactor) => warpOff(scene, entity, point, warpFactor) });
  play.stops.push(timelines.addScriptedDamageRule(scene, `air-scene2:${site.instanceID}`, (attacker, target) => damageRule(play, attacker, target)));
  play.stops.push(timelines.addScriptedDeathListener(scene, `air-scene2:${site.instanceID}`, (entity, stamp) => died(play, entity, stamp)));
  play.stops.push(timelines.addScriptedLandingListener(scene, `air-scene2:${site.instanceID}`, (entity, stamp) => landed(play, entity, stamp)));
  plays.set(key, play);
  return play;
}
// The scene is over (the pilot is home, or the sites are gone).
function end(characterID) {
  for (const [key, play] of plays) if (owner(play) === Number(characterID)) stop(key, play);
}
function stop(key, play) {
  for (const cancel of [...play.cancels.values(), ...play.stops]) cancel();
  timelines.cancelSiteTimelines(play.scene, [play.site.instanceID]);
  plays.delete(key);
}

function schedule(play, label, steps, anchor) {
  return timelines.addScriptedTimeline(play.scene, label, steps, anchor, play.site.instanceID);
}

// A scene ship's key (the backdrop's slots carry a prefix), for a ship of this site only.
function keyOf(play, entity) {
  if (!entity?.airEncounterSlot || entity.airNpeOwnerCharacterID !== owner(play) || entity.airNpeInstanceID !== play.site.instanceID) return null;
  return String(entity.airEncounterSlot).replace(/^backdrop:/, "");
}
function shipOf(play, key) {
  const entity = scene1.shipEntity(play.scene, play.site, key);
  return entity && entity.airNpeInstanceID === play.site.instanceID && entity.destroying !== true ? entity : null;
}
// The pilot's ship or capsule, alive.
function isPilot(play, entity) { return Boolean(entity?.session) && Number(entity.session.characterID) === owner(play); }

function damageRule(play, attacker, target) {
  const shooter = keyOf(play, attacker);
  if (!shooter) return null;
  if (isPilot(play, target)) {
    const kind = require("../inventory/itemStore").isCapsuleTypeID(target.typeID) ? "pod" : "ship";
    const factor = (kind === "pod" && data().pilotPodDamage?.[shooter]) || data().pilotDamage?.[shooter];
    if (!factor) return null;
    if (play.anchors.has(data().pilotDeaths[kind].trigger)) {
      // Due: the death is accepted (the client's report, or now), and the hit lands in full.
      require("./airCombatRuntime").ensureDeath(owner(play), kind);
      return { multiplier: factor };
    }
    const max = health().getEntityMaxHealthLayers(target), now = health().getEntityCurrentHealthLayers(target, max);
    return { multiplier: factor, layerDamageLimits: { structure: Math.max(0, now.structure - 1) } };
  }
  const victim = keyOf(play, target);
  if (!victim) return null;
  const lesson = lessonKeys();
  if (victim === "balin" || [lesson.frigate, lesson.cruiser, ...lesson.battleships].includes(victim)) return { multiplier: 0 };
  // Each side hurts the other as on TQ (its fight lasted minutes): the hostiles' guns the fleet
  // fleetDamage as hard as their hulls' damage, the fleet's guns the hostiles hostileDamage.
  const hostileShooter = Boolean(data().ships[shooter]), hostileVictim = Boolean(data().ships[victim]);
  const multiplier = hostileShooter && !hostileVictim ? data().fleetDamage ?? 1 : !hostileShooter && hostileVictim ? data().hostileDamage ?? 1 : 1;
  if (BOWHEAD_TYPES.has(Number(target.typeID))) {
    const max = health().getEntityMaxHealthLayers(target), now = health().getEntityCurrentHealthLayers(target, max);
    return { multiplier, layerDamageLimits: { structure: Math.max(0, now.structure - 1) } };
  }
  return multiplier === 1 ? null : { multiplier };
}
// A death of the pilot's that is due with no battleship of the scene left to deal it (the tutorial
// was skipped): the accepted death comes all the same.
function pilotDies(play, kind) {
  if (lessonKeys().battleships.some(key => shipOf(play, key))) return;
  const pilot = play.ctx.pilot();
  if (!pilot || require("../inventory/itemStore").isCapsuleTypeID(pilot.typeID) !== (kind === "pod")) return;
  require("./airCombatRuntime").ensureDeath(owner(play), kind);
  require("./airCombatRuntime").dieNow(owner(play), kind);
}

function died(play, entity, stamp) {
  const characterID = owner(play);
  if (Number(entity.ownerID) === characterID && entity.itemID === jobs.state(characterID)?.encounter?.boardingHullID) {
    trigger(play, "death:pilot", stamp);
    return;
  }
  const key = keyOf(play, entity);
  if (!key) return;
  record(characterID, value => ({ ...value, gone: { ...value.gone, [key]: "dead" } }));
  const shooters = [...play.firing].filter(([, fire]) => fire.target === key).map(([shooter]) => [shooter, play.segments.get(shooter)]);
  trigger(play, `death:${key}`, stamp);
  require("./airCombatRuntime").noteDeath(characterID, key, entity);
  for (const [shooter, segment] of shooters) if (play.segments.get(shooter) === segment) fightOn(play, shooter);
}
function landed(play, entity, stamp) {
  const key = keyOf(play, entity);
  if (!key || !play.pending.has(key)) return;
  const index = play.pending.get(key);
  play.pending.delete(key);
  startSegment(play, key, index, stamp - 1);
}
// A shooter whose target died with nothing of TQ's next for it: the nearest enemy still in the
// fight (never Balin, whom no ship fires at on TQ, nor the pilot's lesson ships), orbited at its
// distance, with its weapon.
function fightOn(play, key) {
  const self = shipOf(play, key), fire = play.firing.get(key);
  play.firing.delete(key);
  if (!self || !fire) return;
  const lesson = lessonKeys(), excluded = new Set(["balin", lesson.frigate, lesson.cruiser, ...lesson.battleships]);
  const hostile = other => Boolean(data().ships[other]);
  const enemies = [...Object.keys(data().ships), ...Object.keys(scene1.data().ships)]
    .filter(other => other !== key && !excluded.has(other) && hostile(other) !== hostile(key))
    .map(other => shipOf(play, other)).filter(Boolean);
  const distance = entity => Math.hypot(entity.position.x - self.position.x, entity.position.y - self.position.y, entity.position.z - self.position.z);
  const next = enemies.sort((left, right) => distance(left) - distance(right))[0];
  if (!next) return;
  const target = keyOf(play, next);
  try {
    if (play.orbits.has(key)) play.scene.orbitShipEntity(self, next.itemID, play.orbits.get(key));
    ports().fire(play.scene, self, next, fire.kind);
    play.firing.set(key, { target, kind: fire.kind });
  } catch (error) {
    log().warn(`[AirScene2] ${key} fights on at ${target}: ${error.message}`);
  }
}

// Something that started segments on TQ, on this tick. Each trigger counts once; a ship only
// moves on to a later segment of its own.
function trigger(play, name, stamp) {
  if (play.anchors.has(name)) return;
  play.anchors.set(name, stamp);
  record(owner(play), value => ({ ...value, triggers: [...(value.triggers || []), name] }));
  for (const [key, segments] of Object.entries(data().tracks)) {
    const current = play.segments.get(key) ?? -1;
    const index = segments.findIndex((segment, at) => at > current && segment.trigger === name);
    if (index >= 0) startSegment(play, key, index, stamp);
  }
  for (const [kind, death] of Object.entries(data().pilotDeaths || {})) if (death.trigger === name) pilotDies(play, kind);
}
function startSegment(play, key, index, anchor) {
  play.cancels.get(key)?.();
  play.segments.set(key, index);
  // A ship not landed yet (its warp-in still under way, a fight faster than TQ's) takes its
  // segment as it lands.
  const ship = shipOf(play, key);
  if (data().arrivals.some(arrival => arrival.key === key) && (!ship || String(ship.mode || "").toUpperCase() === "WARP") && index > 0) {
    play.pending.set(key, index);
    return;
  }
  play.pending.delete(key);
  const segment = data().tracks[key][index];
  run(play, key, segment.orders, anchor, segment.loop ? { orders: segment.loop.orders, period: segment.loop.period, end: anchor + segment.length } : null);
}
// A segment's orders from its anchor; its loop's next round is laid out a tick before the round
// it follows ends, so that round's first orders run on their own tick. An order of a ship that is
// gone, or on one that is gone, is dropped.
function run(play, key, orders, anchor, loop) {
  const steps = scene1.steps(play.scene, play.ctx, anchor, orders.map(([tick, type, ...args]) => [tick, type, key, ...args]))
    .map(step => ({ stamp: step.stamp, run: () => {
      if (orders.some(order => anchor + order[0] === step.stamp && order[1] === "remove")) noteRemoved(owner(play), key);
      // What it shoots at and how far it orbits: where it fights on if its target dies (fightOn).
      for (const order of orders) if (anchor + order[0] === step.stamp) {
        if (order[1] === "fire") play.firing.set(key, { target: order[2], kind: order[3] });
        if (order[1] === "cease") play.firing.delete(key);
        if (order[1] === "orbit") play.orbits.set(key, order[3]);
      }
      try { step.run(); }
      catch (error) { if (!/_MISSING:/.test(error.message)) log().warn(`[AirScene2] ${key} at ${step.stamp}: ${error.message}`); }
    } }));
  if (loop) steps.push({ stamp: loop.end - 1, run: () => run(play, key, loop.orders, anchor + loop.period, { ...loop, end: loop.end + loop.period }) });
  play.cancels.set(key, schedule(play, `air-scene2:${play.site.instanceID}:${key}`, steps, anchor));
}
// A Bowhead's warp off: TQ's point and warp factor; it is removed from the grid by its "remove".
function warpOff(scene, entity, point, warpFactor) {
  const result = scene.warpDynamicEntityToPoint(entity, point, { warpSpeedAU: warpFactor / 1000, stopDistance: 0, warpJitter: null,
    ignoreWarpCapacitorCost: true, ignoreDeadspaceWarpRestriction: true, warpingFxSent: true });
  if (!result?.success) throw new Error(`AIR_SCENE2_WARP_FAILED:${result?.errorMsg}`);
  return result;
}

// Balin's shield transfers: his brain looks at the pilot on TQ's ticks (every 30 after the last),
// and with the pilot's shield under chainBelow gives one cycle, and another as each ends, until
// the server graph starts `until` (the battleships' attack, when he is pinned down).
function balinThinks(play, anchor) {
  const { thinks, period, cycleMs, chainBelow, until } = data().balin, cycleTicks = Math.round(cycleMs / 1000);
  const label = `air-scene2:${play.site.instanceID}:balin-thinks`;
  const think = stamp => {
    if (play.anchors.has(`task:${until}`)) return;
    const pilot = play.ctx.pilot(), balin = shipOf(play, "balin");
    if (!pilot || !balin) return;
    const max = health().getEntityMaxHealthLayers(pilot), now = health().getEntityCurrentHealthLayers(pilot, max);
    if (!(max.shield > 0 && now.shield / max.shield < chainBelow)) return;
    // The last cycle ends within this tick: the next one starts as it has.
    if ([...(balin.activeModuleEffects?.values() || [])].some(effect => Number(effect.targetID) === pilot.itemID)) {
      schedule(play, label, [{ stamp: stamp + 1, run: (scene, at) => think(at) }], stamp);
      return;
    }
    try {
      ports().assist(play.scene, balin, pilot, "shield");
    } catch (error) {
      log().warn(`[AirScene2] Balin's shield transfer refused: ${error.message}`);
      return;
    }
    schedule(play, label, [{ stamp: stamp + cycleTicks, run: (scene, at) => think(at) }], stamp);
  };
  const last = anchor + thinks[thinks.length - 1];
  const later = stamp => { think(stamp); if (!play.anchors.has(`task:${until}`)) schedule(play, label, [{ stamp: stamp + period, run: (scene, at) => later(at) }], stamp); };
  schedule(play, label, [
    ...thinks.slice(0, -1).map(tick => ({ stamp: anchor + tick, run: (scene, at) => think(at) })),
    { stamp: last, run: (scene, at) => later(at) },
  ], anchor);
}

// BALIN_WARP_TO_SITE_2 (from airScene1.depart): the fleet's orders after landing, and the ship
// that warps over later (TQ's Stratios II), from TQ's departure tick.
function land(scene, destination, session, anchor) {
  const play = begin(scene, destination, session), content = data();
  if (!content) return null;
  const orders = Object.entries(content.landing).flatMap(([key, list]) => list.map(([tick, type, ...args]) => [tick, type, key, ...args])).sort((a, b) => a[0] - b[0]);
  return schedule(play, `air-scene2-landing:${destination.instanceID}`, [
    ...content.lateArrivals.map(arrival => ({ stamp: anchor + arrival.tick + arrival.ticksIn, run: () => scene1.arriveLate(scene, destination, arrival, true) })),
    ...scene1.steps(scene, play.ctx, anchor, orders).map(step => ({ stamp: step.stamp, run: () => { try { step.run(); } catch (error) { log().warn(`[AirScene2] landing order at ${step.stamp}: ${error.message}`); } } })),
  ], anchor);
}


// SPAWN_UNIDENTIFIED_FLEET: the hostile fleet warps in, each ship seen ticksIn ticks into its warp
// as on TQ, and the fight starts.
function hostileSpec(arrival, extra = {}) {
  return scene1.spec(arrival.key, data().ships[arrival.key], { positionOffset: arrival.positionOffset, ...extra });
}
function spawn(scene, site, session) {
  const characterID = site.ownership.characterID;
  if (durable(characterID).spawned) return;
  record(characterID, value => ({ ...value, spawned: true }));
  const play = begin(scene, site, session), anchor = scene.nextDestinyStamp - 1;
  schedule(play, `air-scene2-arrivals:${site.instanceID}`, data().arrivals.map(arrival => ({
    stamp: anchor + arrival.tick + arrival.ticksIn, run: () => ports().actors(scene, site, [hostileSpec(arrival, { warpIn: arrival })]) })), anchor);
  trigger(play, "spawn", anchor);
  balinThinks(play, anchor);
}

// The server graph started a task, or the pilot did what a segment waits for ("webbed": the web
// on the cruiser, reported by the client as it is on TQ; "attacked:frigate": the pilot's first
// module on the frigate, on the tick its FX goes out).
function onTask(characterID, task) {
  for (const play of plays.values()) if (owner(play) === Number(characterID)) trigger(play, `task:${task}`, play.scene.nextDestinyStamp - 1);
}
function pilotDid(characterID, name, sameTick = false) {
  for (const play of plays.values()) if (owner(play) === Number(characterID)) trigger(play, name, play.scene.nextDestinyStamp - (sameTick ? 0 : 1));
}
require("../nodegraph/nodeGraphEvents").subscribeServerTasks((root, task) => {
  if (root?.ownerKey === "air") onTask(Number(root.characterID), task);
});

// The previous scene journal used a wave flag and different slots. Preserve the two lesson kills
// that the graph waits for, and recover the scripted combat from its saved task.
function restoreLegacyFight(characterID) {
  const current = jobs.state(characterID), combat = current?.encounter?.combat;
  const saved = durable(characterID);
  if (saved.spawned || !combat?.waves?.initial) return saved;

  const root = require("../character/characterState").getCharacterRecord(characterID)?.serverNodeGraphs?.[current.rootID];
  const keys = lessonKeys(), gone = { ...saved.gone }, destroyed = { ...combat.destroyed };
  const legacyKills = Object.values(destroyed);
  const triggers = ["spawn"];
  if (Object.keys(combat.provoked || {}).some(key => key.startsWith("hostile:frigate"))) triggers.push("attacked:frigate");
  const pastCruiser = ["player_engaged_battleship", "player_in_pod", "player_dead"].includes(root?.activeTask);
  const reachedCruiser = root?.activeTask === "cruiser_destroyed" || pastCruiser;
  const restoreKill = (role, completed) => {
    const key = keys[role], kill = legacyKills.find(entry => Number(entry?.typeID) === LESSON_TYPES[role]);
    if (key && (kill || completed)) {
      gone[key] = "dead";
      destroyed[key] ||= kill || { typeID: LESSON_TYPES[role] };
      triggers.push(`death:${key}`);
    }
  };
  restoreKill("frigate", reachedCruiser);
  if (reachedCruiser) triggers.push("task:cruiser_destroyed");
  if (combat.webbed) triggers.push("webbed");
  restoreKill("cruiser", pastCruiser);
  if (combat.deaths?.ship || ["player_in_pod", "player_dead"].includes(root?.activeTask)) triggers.push("task:player_in_pod");
  if (combat.deaths?.ship?.status === "complete") triggers.push("death:pilot");
  const migrated = { ...saved, spawned: true, gone, triggers: [...new Set([...triggers, ...(saved.triggers || [])])] };
  jobs.update(characterID, value => {
    value.encounter.scene2 = migrated;
    value.encounter.combat.destroyed = destroyed;
    return value;
  });
  return migrated;
}

// After a restart: the ships still there where they landed, each on the last segment its
// triggers reached, from now.
function restore(scene, site, session) {
  if (plays.has(playKey(scene, site)) || !data()) return;
  const characterID = site.ownership.characterID, saved = restoreLegacyFight(characterID);
  const play = begin(scene, site, session), anchor = scene.nextDestinyStamp - 1, gone = saved.gone || {};
  for (const arrival of data().lateArrivals) if (!gone[arrival.key]) scene1.arriveLate(scene, site, arrival, false);
  if (!saved.spawned) return;
  ports().actors(scene, site, data().arrivals.filter(arrival => !gone[arrival.key]).map(arrival => hostileSpec(arrival)));
  const fired = saved.triggers || [];
  for (const name of fired) play.anchors.set(name, anchor);
  for (const [kind, death] of Object.entries(data().pilotDeaths || {})) if (fired.includes(death.trigger)) pilotDies(play, kind);
  for (const [key, segments] of Object.entries(data().tracks)) {
    if (gone[key]) continue;
    let index = -1;
    for (const name of fired) {
      const next = segments.findIndex((segment, at) => at > index && segment.trigger === name);
      if (next >= 0) index = next;
    }
    if (index >= 0) startSegment(play, key, index, anchor - segments[index].from);
  }
  if (!fired.includes(`task:${data().balin.until}`)) balinThinks(play, anchor);
}
// The companions gone from the fight (dead, or warped off), not to be put back after a restart.
function goneKeys(characterID) { return Object.keys(durable(characterID).gone || {}); }
function noteRemoved(characterID, key) { record(characterID, value => ({ ...value, gone: { ...value.gone, [key]: "left" } })); }

module.exports = { data, lessonKeys, land, spawn, restore, end, onTask, pilotDid, goneKeys, noteRemoved, shipOf: (scene, site, key) => scene1.shipEntity(scene, site, key) };
