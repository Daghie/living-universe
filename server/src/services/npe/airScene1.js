"use strict";

// The AIR tutorial's scene 1 (the rescue site, template 9103), played as TQ played it. The pack's
// scene1 data is TQ's own: its ships with their masses and landing points, the backdrop's orbits,
// each companion's warp-in, and every order TQ gave them, by tick, after the server graph 685
// message it followed (BALIN_SPAWN, BALIN_REPAIR_PLAYER, BALIN_WARP_TO_SITE_2). This plays it back
// on the same ticks (scriptedTimelines). Its ships are scripted NPCs: nothing else moves them.

const authority = require("../dungeon/dungeonAuthority");
const { random } = require("../../common/random");
const { addScriptedTimeline } = require("../../space/runtime/scriptedTimelines");

const ports = () => require("../dungeon/dungeonUniverseSiteService").airEncounterPorts;
const engine = () => require("../../space/runtime/destinyMovementEngine");

function data() { return authority.getTemplateByID("evejs.air-tutorial:9103")?.airEncounter?.scene1 || null; }
function offset(base, vector) { return { x: base.x + vector.x, y: base.y + vector.y, z: base.z + vector.z }; }
// The backdrop's slots keep the "backdrop:" prefix the fleet's code tells them apart by.
function slotOf(key) { return data().ships[key]?.role === "backdrop" ? `backdrop:${key}` : key; }
function companionKeys() { return Object.entries(data().ships).filter(([, ship]) => ship.role === "companion").map(([key]) => key); }
function shipEntity(scene, site, key) {
  const slot = slotOf(key);
  return scene.getDynamicEntities().find(entity => entity.airEncounterSlot === slot && entity.airNpeOwnerCharacterID === site.ownership.characterID);
}
function siteObject(scene, site, dunObjectID) {
  for (const entity of [...scene.staticEntitiesByID.values(), ...scene.getDynamicEntities()]) {
    if (Number(entity.dunObjectID) === dunObjectID && [entity.dungeonSiteInstanceID, entity.airNpeInstanceID].includes(site.instanceID)) return entity;
  }
  return null;
}
// The escorts that warp in with Balin: TQ gives each slot another hull every run. Rolled once per
// run of the encounter (kept with it, so a restart or the combat site shows the same ship), each
// slot from the pack's pool, always a mix: at least minBig big hulls and minSmall smaller ones.
function rollFleet() {
  const { pool, big, minBig, minSmall = 0 } = data().fleetHulls, bigHulls = new Set(big), smallHulls = pool.filter(typeID => !bigHulls.has(typeID));
  const pick = list => list[Math.floor(random() * list.length)];
  const hulls = Object.fromEntries(Object.entries(data().ships).filter(([, ship]) => ship.rolled).map(([key]) => [key, pick(pool)]));
  // Too few of one kind: random slots of the other kind take a hull of it.
  const topUp = (wanted, least) => {
    const others = Object.keys(hulls).filter(key => !wanted.includes(hulls[key]));
    for (let count = Object.keys(hulls).length - others.length; count < least && others.length; count++) hulls[others.splice(Math.floor(random() * others.length), 1)[0]] = pick(wanted);
  };
  topUp(big, minBig);
  topUp(smallHulls, minSmall);
  return hulls;
}
function hullOf(characterID, key, ship) {
  const jobs = require("./airEncounterJobs"), encounter = jobs.state(characterID)?.encounter;
  if (!ship.rolled || !data().fleetHulls || !encounter) return null;
  if (!encounter.fleetHulls) jobs.update(characterID, value => ({ ...value, encounter: { ...value.encounter, fleetHulls: rollFleet() } }));
  return jobs.state(characterID).encounter.fleetHulls[key];
}
// The ships that come burning: BURNING.bowheads of the Bowheads and BURNING.escorts of the escorts
// that warp in with Balin, picked once per run (kept with it). On TQ the damage is on a ship from
// its first sight on (it comes with the ship), so a burning ship is spawned damaged, in scene 1 and
// at the combat site alike. Balin is whole. The backdrop's [AIR] hulls spawn with their SDE
// starting damage, which matches the damage the pack recorded for them on TQ.
const BURNING = Object.freeze({ bowheads: 2, escorts: 5 });
const BOWHEAD_TYPES = new Set([57800, 58161, 58162, 58163]);
// How a burning ship is damaged: armour nearly gone and the structure hit, which the client shows
// as fire and smoke (a ship with most of its armour left shows none). One of these per ship.
const BURNING_STATES = Object.freeze([
  Object.freeze({ shieldCharge: 0.3, armorDamage: 0.9, damage: 0.4 }),
  Object.freeze({ shieldCharge: 0.2, armorDamage: 0.95, damage: 0.45 }),
  Object.freeze({ shieldCharge: 0.4, armorDamage: 0.8, damage: 0.3 }),
]);
function burningKeys(characterID) {
  const jobs = require("./airEncounterJobs"), encounter = jobs.state(characterID)?.encounter;
  if (!encounter) return [];
  if (encounter.burning) return encounter.burning;
  const shuffle = list => { for (let at = list.length - 1; at > 0; at--) { const other = Math.floor(random() * (at + 1)); [list[at], list[other]] = [list[other], list[at]]; } return list; };
  const ships = Object.entries(data().ships).filter(([key, ship]) => ship.role === "companion" && key !== "balin").map(([key]) => key);
  const bowheads = ships.filter(key => BOWHEAD_TYPES.has(Number(data().ships[key].typeID))), escorts = ships.filter(key => data().ships[key].rolled);
  const chosen = [...shuffle(bowheads).slice(0, BURNING.bowheads), ...shuffle(escorts).slice(0, BURNING.escorts)];
  jobs.update(characterID, value => ({ ...value, encounter: { ...value.encounter, burning: chosen } }));
  return chosen;
}
// The hull a ship of the scene has in this pilot's run (its rolled one, if rolled).
function hullTypeOf(characterID, key) { const ship = data().ships[key]; return (ship && hullOf(characterID, key, ship)) || ship?.typeID || null; }
function spec(key, ship, extra = {}, characterID = null) {
  const rolled = hullOf(characterID, key, ship), hull = rolled && require("../inventory/itemTypeRegistry").resolveItemByTypeID(rolled);
  // A rolled escort has its hull's own mass, as TQ's escorts had.
  const hullFields = hull ? { typeID: rolled, label: hull.name, mass: hull.mass } : { typeID: ship.typeID, label: ship.label, mass: ship.mass, ...(ship.maxVelocity ? { maxVelocity: ship.maxVelocity } : {}) };
  const at = characterID === null ? -1 : burningKeys(characterID).indexOf(key);
  const burning = at >= 0 ? { conditionState: { ...BURNING_STATES[at % BURNING_STATES.length] } } : {};
  return { key: slotOf(key), ...hullFields, ...burning, positionOffset: ship.positionOffset, scripted: true, ...(ship.standings ? { standings: ship.standings } : {}), ...extra };
}

// One order, as TQ sent it. A movement order and the SetSpeedFraction TQ sent with it in the same
// tick go out together, as TQ's pair.
function apply(scene, context, order, speed) {
  const [type, who, ...args] = order;
  const entity = who === "pilot" ? context.pilot() : shipEntity(scene, context.site, who);
  if (!entity) throw new Error(`AIR_SCENE1_SHIP_MISSING:${who}`);
  const target = ref => ref === "pilot" ? context.pilot() : ref.startsWith("dun:") ? siteObject(scene, context.site, Number(ref.slice(4))) : shipEntity(scene, context.site, ref);
  // TQ's brains give a ship's orbit or follow again while it flies it; each goes out.
  const speedOption = speed === undefined ? { resend: true } : { speedFraction: speed, resend: true };
  switch (type) {
    case "follow": case "orbit": {
      const other = target(args[0]);
      if (!other) throw new Error(`AIR_SCENE1_TARGET_MISSING:${args[0]}`);
      return type === "follow" ? scene.followShipEntity(entity, other.itemID, args[1], speedOption) : scene.orbitShipEntity(entity, other.itemID, args[1], speedOption);
    }
    case "speed": return setSpeed(scene, entity, args[0]);
    case "goto": {
      // TQ's GotoPoint and SetSpeedFraction: the fraction is set first, so the GotoPoint does not
      // send one of its own.
      if (speed !== undefined) entity.speedFraction = speed;
      engine().dispatchGotoPointEntity(scene, entity, context.point(args[0]));
      return speed === undefined || setSpeed(scene, entity, speed);
    }
    case "stop": return scene.stopShipEntity(entity);
    // TQ's own mass and max speed changes (not a web's), in their place among the tick's
    // orders. They are the ship's new Dogma bases too, so a web after it takes its share of the
    // new max speed (none of TQ's comes while a web is on the ship).
    case "mass": case "maxSpeed": {
      const previousState = { inertia: entity.inertia, mass: entity.mass, maxVelocity: entity.maxVelocity };
      const field = type === "mass" ? "mass" : "maxVelocity";
      entity.scriptedDogmaBases = { ...entity.scriptedDogmaBases, [field]: args[0] };
      entity[field] = args[0];
      return scene.broadcastShipPrimeUpdates(entity, { previousState });
    }
    // TQ's slim of the ship with its signature radius (TQ sends one with most speed changes).
    case "slim": {
      entity.slimSignatureRadius = args[0];
      return scene.broadcastSlimItemChanges([entity]) > 0;
    }
    case "warp": return context.warp(entity, who, context.point(args[0]), args[2]);
    // TQ's Warping FX for the tick's warps, all ahead of the warp orders, in TQ's short form.
    case "warpfx": {
      const [name, fxArgs] = require("../../space/destiny/stream/actions").buildOnSpecialFXPayload(entity.itemID, "effects.Warping", { active: false });
      return scene.queueBubbleHistory([{ stamp: scene.nextDestinyStamp, payload: [name, fxArgs.slice(0, 9)] }]);
    }
    case "assist": return context.assist(entity, target(args[0]), args[1]);
    // Scene 2's fight: a weapon or EWAR start on a target, TQ's stop of one, and a ship gone
    // from the grid (a Bowhead's warp off).
    case "fire": {
      const other = target(args[0]);
      if (!other) throw new Error(`AIR_SCENE1_TARGET_MISSING:${args[0]}`);
      return ports().fire(scene, entity, other, args[1]);
    }
    case "cease": return ports().cease(scene, entity, args[1]);
    case "remove": return ports().withdraw(scene, entity);
    default: throw new Error(`AIR_SCENE1_ORDER_UNKNOWN:${type}`);
  }
}
function setSpeed(scene, entity, fraction) {
  // An NPC's own pseudo session, as its brain and its modules use.
  return scene.setSpeedFraction(entity.session || { characterID: 0, _space: { systemID: scene.systemID, shipID: entity.itemID }, sendNotification() {} }, fraction);
}

// A phase's orders from its anchor tick: [tick, type, who, ...] each, a movement order's speed
// folded into it.
function steps(scene, context, anchorStamp, orders) {
  const out = [];
  for (let index = 0; index < orders.length; index++) {
    const [tick, type, who] = orders[index], next = orders[index + 1];
    const paired = ["follow", "orbit", "goto"].includes(type) && next && next[0] === tick && next[1] === "speed" && next[2] === who;
    const order = orders[index].slice(1), speed = paired ? next[3] : undefined;
    if (paired) index++;
    // A warp order carries its own SetSpeedFraction(1), as TQ's does.
    if (type === "speed" && next && next[0] === tick && next[1] === "warp" && next[2] === who && orders[index][3] === 1) continue;
    out.push({ stamp: anchorStamp + tick, run: () => apply(scene, context, order, speed) });
  }
  return out;
}

// The pilot's session now: a reconnect replaces the one a timeline started with (and a
// disconnect clears that one, so the pilot is found by the site's owner).
function liveSession(characterID, session = null) {
  const found = characterID ? require("../chat/sessionRegistry").findSessionByCharacterID(characterID) : null;
  return found && !found.socket?.destroyed ? found : session;
}
function context(scene, site, session, extra = {}) {
  return {
    site,
    pilot: () => scene.getShipEntityForSession(liveSession(site.ownership.characterID, session)),
    point: vector => offset(site.position, vector),
    ...extra,
  };
}

// The backdrop, there from the start, each orbiting its POI.
function backdrop(scene, site) {
  const content = data();
  // A backdrop ship with atRescue false only shows at the combat site (it warps over later).
  const missing = Object.entries(content.ships).filter(([key, ship]) => ship.role === "backdrop" && ship.atRescue !== false && !shipEntity(scene, site, key));
  if (!missing.length) return;
  ports().actors(scene, site, missing.map(([key, ship]) => spec(key, ship)));
  const keys = new Set(missing.map(([key]) => key)), start = content.start.filter(order => keys.has(order[1]));
  const ctx = context(scene, site, null);
  for (const step of steps(scene, ctx, 0, start.map(order => [0, ...order]))) step.run();
}

// BALIN_SPAWN: the companions warp in, each on its tick, then TQ's orders after landing.
function spawn(scene, site, session) {
  const content = data(), anchor = scene.nextDestinyStamp - 1, ctx = context(scene, site, session);
  const arrivals = content.arrivals.map(arrival => ({
    // Seen, as on TQ, ticksIn ticks after the tick its warp started.
    stamp: anchor + arrival.tick + arrival.ticksIn,
    run: () => ports().actors(scene, site, [spec(arrival.key, content.ships[arrival.key], { warpIn: arrival }, site.ownership.characterID)]),
  }));
  return addScriptedTimeline(scene, `air-scene1-spawn:${site.instanceID}`, [...arrivals, ...steps(scene, ctx, anchor, content.timeline.spawn)], anchor, site.instanceID);
}
function playing(scene, label) { return [...(scene.scriptedTimelines || [])].some(timeline => timeline.label === label); }

// After a restart: the companions where they landed, with what TQ gave them after landing.
function restore(scene, site, session) {
  if (playing(scene, `air-scene1-spawn:${site.instanceID}`)) return;
  const content = data(), ctx = context(scene, site, session);
  const missing = companionKeys().filter(key => !shipEntity(scene, site, key));
  if (!missing.length) return;
  ports().actors(scene, site, missing.map(key => spec(key, content.ships[key], {}, site.ownership.characterID)));
  const keys = new Set(missing);
  for (const step of steps(scene, ctx, 0, content.timeline.spawn.filter(order => keys.has(order[2])).map(order => [0, ...order.slice(1)]))) step.run();
}

// BALIN_REPAIR_PLAYER: Balin's remote armour repair, then his shield transfer, one cycle each.
function repair(scene, site, session) {
  const ctx = context(scene, site, session, { assist: (source, target, family) => ports().assist(scene, source, target, family) }), anchor = scene.nextDestinyStamp - 1;
  return addScriptedTimeline(scene, `air-scene1-repair:${site.instanceID}`, steps(scene, ctx, anchor, data().timeline.repair), anchor, site.instanceID);
}

// BALIN_WARP_TO_SITE_2: everyone aligns on the combat site, then warps there. `warp` warps one
// ship (the pilot's own warp is the pilot's session's). The Bowheads and the backdrop's Nestors
// follow later: TQ's pilot, gone from site 1 by then, sees each only arrive, ticksIn ticks into
// its warp to the combat site.
function depart(scene, site, session, destination, warp) {
  const content = data(), anchor = scene.nextDestinyStamp - 1;
  const ctx = context(scene, site, session, { point: vector => offset(destination.position, vector), warp });
  addScriptedTimeline(scene, `air-scene1-late:${destination.instanceID}`, content.lateArrivals.map(arrival => ({
    stamp: anchor + arrival.tick + arrival.ticksIn, run: () => arriveLate(scene, destination, arrival, true) })), anchor, destination.instanceID);
  // What the fleet does at the combat site, from TQ's departure tick on (airScene2).
  require("./airScene2").land(scene, destination, session, anchor);
  return addScriptedTimeline(scene, `air-scene1-departure:${site.instanceID}`, steps(scene, ctx, anchor, content.timeline.departure), anchor, site.instanceID);
}
// A late ship at the combat site: mid-warp as TQ showed it, or (after a restart) where it landed.
function arriveLate(scene, destination, arrival, inWarp) {
  const old = shipEntity(scene, destination, arrival.key);
  if (old && old.airNpeInstanceID === destination.instanceID) return;
  if (old) ports().withdraw(scene, old);
  const ship = data().ships[arrival.key];
  ports().actors(scene, destination, [spec(arrival.key, ship, { positionOffset: arrival.positionOffset, ...(inWarp ? { warpIn: arrival } : {}) }, destination.ownership.characterID)]);
}

// Each ship's warp to the combat site, [key, point, warp factor], in TQ's order.
function departureWarps(destination) {
  return data().timeline.departure.filter(order => order[1] === "warp").map(([, , key, point, , warpFactor]) => [key, offset(destination.position, point), warpFactor]);
}
// The fleet: the companions that warp to the combat site with the pilot.
function fleetKeys() { return departureWarps({ position: { x: 0, y: 0, z: 0 } }).map(([key]) => key).filter(key => key !== "pilot"); }
// After a restart at the combat site: the fleet, and the ships that followed it, where TQ's
// warps landed them.
function restoreAtCombatSite(scene, site, keys) {
  const content = data(), wanted = new Set(keys);
  const missing = departureWarps({ position: { x: 0, y: 0, z: 0 } }).filter(([key]) => wanted.has(key) && !shipEntity(scene, site, key));
  if (missing.length) ports().actors(scene, site, missing.map(([key, point]) => spec(key, content.ships[key], { positionOffset: point }, site.ownership.characterID)));
  if (!playing(scene, `air-scene1-late:${site.instanceID}`))
    for (const arrival of content.lateArrivals) arriveLate(scene, site, arrival, false);
}

// The departure is still being played (not lost with a restart).
function departing(scene, site) { return playing(scene, `air-scene1-departure:${site.instanceID}`); }

module.exports = { liveSession, departing, data, companionKeys, hullTypeOf, fleetKeys, slotOf, shipEntity, siteObject, spec, steps, context, arriveLate, playing, backdrop, spawn, restore, repair, depart, departureWarps, restoreAtCombatSite };
