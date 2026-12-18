"use strict";

// Mission builder v1 (#565): builds server/src/_secondary/luMissions/generated/combat.json, the 975 LU combat
// missions (13 designs x 3 jobs x 5 pirate factions x levels 1-5; 6 designs / 450 missions in v1, 13 since combat
// mix B2, 22 Nov 2026). Design: internal-docs/reviewers/missions/DESIGN-mission-builder-v1-20261118.md sections 2.4,
// 2.5, 10 and 12; B2: internal-docs/reviewers/missions/DESIGN-combat-missions-mix-B2-20261122.md.
//
//   node tools/lu-mission-builder/buildCombat.js           write the catalog and print the balance report
//   node tools/lu-mission-builder/buildCombat.js --check   rebuild in memory; exit 1 if the committed file differs
//   --accept-changes   allow a changed or vanished content ID (default: refused, like buildMining.js).
//                      For retiring only: retire, never re-map (an ID keeps its meaning for ever; a changed design gets a new ID).
//
// Reads reference data only (content packs, npcProfiles, itemTypes, typeDogma; never a world or market
// database). The build FAILS (nothing written) when: a ship, structure or item does not resolve, a destroy target
// is not a group 319 structure inside its tier's hit point cap (combatDesigns TARGET_HP_CAP), a site is
// outside 70-130 % of its level's stock median hit points (owner Q1 = A), or a site cap is broken
// (design 12 D: amount/maxSpawnEntries per wave, NPCs <= 96 per wave, gates <= 6, containers <= 24,
// exact props <= 512). Same inputs -> byte-identical output.

const fs = require("fs");
const path = require("path");
const { createReferences, REPO_ROOT } = require("./references");
const { buildRosters, shipsFor, PIRATES } = require("./rosters");
const { buildEnvelope, measureEntries, singlePirateOf, bandCheck, BAND } = require("./envelope");
const { buildPay } = require("./pay");
const { DESIGNS, JOBS, ROLE_HULL, L1_DESTROYER_BOSS_SHARE, l1DestroyerBoss, FLAVOUR_ROLES, flavourOf, patternOf, levelLayout, OUTER_ROOMS, TARGET_GROUP_ID, TARGET_HP_CAP, designIndex, targetTier, targetSpec } = require("./combatDesigns");
const { missionText, bandOf } = require("./combatText");
const contentIds = require("../../server/src/_secondary/luMissions/contentIds");

const OUTPUT = path.join(REPO_ROOT, "server", "src", "_secondary", "luMissions", "generated", "combat.json");
const LEVELS = [1, 2, 3, 4, 5];
const CAPS = Object.freeze({ npcsPerWave: 96, gates: 6, containers: 24, exactProps: 512 });
const MAX_PROPS_PER_ROOM = 48;
// Variety batch (12 Dec 2026): bases 0-12 are the original thirteen. Their outer-room decor is picked right after
// base 12, before any later base takes stock rooms, so adding bases never moves a decor pick of an older site.
const ORIGINAL_BASES = 13;
const V1_BASES = 6; // designs 0-5 shipped in v1: their decor picks must not move
const SHIP_VARIETY = 4; // rotate among a class's 4 most used stock ships
const FLAVOUR_POOL = 6; // b31: swarm rotates among the 6 most used
const PROP_FIELDS = Object.freeze(["typeID", "typeName", "groupID", "categoryID", "role", "groupTag", "order",
  "objectNameID", "objectName", "localName", "positionOffset", "dunRotation", "suppressSlimName",
  "suppressSlimGraphicID", "label", "dunObjectNameID", "nameID", "sourceRadius"]);

// ---- decor ----------------------------------------------------------------------------------------------

function stockRoomsByFaction(references) {
  const rooms = {}; // factionKey -> [{ id, props }]
  for (const level of LEVELS) {
    for (const template of Object.values(references.securityPack(level))) {
      const factionKey = singlePirateOf(template);
      if (!factionKey) continue;
      const byRoom = new Map();
      for (const prop of (template.populationHints && template.populationHints.environmentProps) || []) {
        if (!prop || prop.exact !== true || !(Number(prop.typeID) > 0) || !prop.roomKey) continue;
        if (!byRoom.has(prop.roomKey)) byRoom.set(prop.roomKey, []);
        byRoom.get(prop.roomKey).push(prop);
      }
      for (const [roomKey, props] of byRoom) {
        (rooms[factionKey] = rooms[factionKey] || []).push({ id: `${template.templateID}:${roomKey}`, props });
      }
    }
  }
  for (const list of Object.values(rooms)) list.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return rooms;
}

function distance(prop) {
  const p = prop.positionOffset || {};
  return Math.hypot(Number(p.x) || 0, Number(p.y) || 0, Number(p.z) || 0);
}

function trimProp(prop) {
  const out = {};
  for (const field of PROP_FIELDS) if (prop[field] !== undefined) out[field] = JSON.parse(JSON.stringify(prop[field]));
  return out;
}

// Same prop list (type and position) = the same scenery, though the stock packs hold it under several templates.
function sceneryOf(room) {
  return room.props.map((prop) => `${prop.typeID}@${Math.round(distance(prop))}`).sort().join(",");
}

function bestRoom(roomsOfFaction, keywords, used, skipScenery) {
  const words = keywords.map((word) => word.toLowerCase());
  let best = null;
  for (const room of roomsOfFaction) {
    if (used.has(room.id) || (skipScenery && skipScenery.has(sceneryOf(room)))) continue;
    const score = room.props.filter((prop) => words.some((word) =>
      String(prop.typeName || "").toLowerCase().includes(word))).length;
    if (!best || score > best.score || (score === best.score && room.props.length > best.room.props.length)) {
      best = { room, score };
    }
  }
  return best && best.score >= 1 ? best : null;
}

// The stock room of this faction whose exact props best match the keywords (unused by this faction yet).
// `fallback` words (combat mix B2) count only when no unused room matches a keyword: two tiers, not one sum
// (review B2 MUST 2: twenty debris props used to beat six habitation modules). `usedScenery` (B2 bases only):
// skip a room whose scenery this faction already shows, unless only such rooms match the keywords.
function pickDecorRoom(roomsOfFaction, keywords, used, { fallback = [], usedScenery = null, reuse = false } = {}) {
  let best = null;
  let tier = 1;
  for (const [words, wordsTier] of [[keywords, 1], [fallback, 2]]) {
    if (!words.length) continue;
    best = (usedScenery && bestRoom(roomsOfFaction, words, used, usedScenery)) || bestRoom(roomsOfFaction, words, used, null);
    tier = wordsTier;
    if (best) break;
  }
  if (!best && reuse) {
    // Stock 261126.2 ships a newer client build whose rooms hold different scenery (some debris rooms are gone): when
    // every matching room is already used by an earlier design of this faction, a design room (reuse: true) shares
    // the best match (same scenery twice) rather than failing the build. Never taken while an unused room matches.
    for (const [words, wordsTier] of [[keywords, 1], [fallback, 2]]) {
      if (!words.length) continue;
      best = bestRoom(roomsOfFaction, words, new Set(), null);
      tier = wordsTier;
      if (best) break;
    }
  }
  if (!best) throw new Error(`no stock decor room matches ${[...keywords, ...fallback].join("/")}`);
  used.add(best.room.id);
  const props = [...best.room.props]
    .sort((a, b) => distance(a) - distance(b) || Number(a.typeID) - Number(b.typeID))
    .slice(0, MAX_PROPS_PER_ROOM)
    .map(trimProp);
  return { source: best.room.id, score: best.score, tier, scenery: sceneryOf(best.room), props };
}

// ---- ships ----------------------------------------------------------------------------------------------

function shipRow(references, ship) {
  const stats = references.statsOfType(ship.typeID);
  if (!stats) throw new Error(`no dogma for ${ship.profileID} (${ship.typeID})`);
  return { profileID: ship.profileID, typeID: ship.typeID, label: ship.name, ehp: stats.ehp };
}

// Variety batch: a design may keep an EWAR family out of its low levels (`noScramBelow`: the Black Market has no warp
// scramblers or disruptors below L3). While a site is being filled, BLOCKED_FAMILIES names the families to leave out.
let BLOCKED_FAMILIES = new Set();
function allowedShipsFor(references, rosters, factionKey, level, hullClass) {
  const found = shipsFor(rosters, factionKey, level, hullClass);
  if (!BLOCKED_FAMILIES.size) return found;
  const { resolveEntityEwarSpecs } = require("../../server/src/space/npc/npcEntityEwarCatalog");
  const { behaviorEwarFamilies } = require("./difficultyCaps");
  const blocked = (ship) => {
    const attributes = references.attributeMapOfType(ship.typeID);
    const families = new Set([...resolveEntityEwarSpecs(attributes).map((spec) => spec.family), ...behaviorEwarFamilies(attributes)]);
    return [...BLOCKED_FAMILIES].some((family) => families.has(family));
  };
  return { ...found, ships: found.ships.filter((ship) => !blocked(ship)) };
}

function classShips(references, rosters, factionKey, level, hullClass, flavour = "mixed") {
  const { ships } = allowedShipsFor(references, rosters, factionKey, level, hullClass);
  if (!ships.length) throw new Error(`no ${hullClass} for ${factionKey} at any level`);
  // b31 flavours: mixed = the 4 most used stock ships in use order; swarm = the 6 most used, smallest first; brawl =
  // the 4 most used, biggest first (ties by profileID). Fill takes the first ship that fits, so the order is the flavour.
  const byId = (a, b) => (a.profileID < b.profileID ? -1 : a.profileID > b.profileID ? 1 : 0);
  const rows = ships.slice(0, flavour === "swarm" ? FLAVOUR_POOL : SHIP_VARIETY).map((ship) => shipRow(references, ship));
  if (flavour === "swarm") rows.sort((a, b) => a.ehp - b.ehp || byId(a, b));
  if (flavour === "brawl") rows.sort((a, b) => b.ehp - a.ehp || byId(a, b));
  return rows;
}

// The commander: the strongest ship of its class that is at most COMMANDER_SHARE of the site; when even the
// smallest is bigger (low levels, heavy factions), the same search runs one role lighter.
const COMMANDER_SHARE = 0.3;
const classesOf = (role, level) => [].concat(ROLE_HULL[role][level]);
const LIGHTER_ROLES = Object.freeze(["heavy", "line", "screen"]);
function commanderShip(references, rosters, factionKey, level, targetEhp, { destroyerBoss = false } = {}) {
  // b31 L1 destroyer boss: the smallest destroyer of the faction's OWN L1 roster (never a higher level's).
  const ownL1 = level === 1 && destroyerBoss ? allowedShipsFor(references, { [factionKey]: { 1: ((rosters[factionKey] || {})[1] || {}) } }, factionKey, 1, "destroyer").ships : [];
  if (ownL1.length) {
    const boss = ownL1.slice(0, SHIP_VARIETY).map((ship) => shipRow(references, ship))
      .sort((a, b) => a.ehp - b.ehp || (a.profileID < b.profileID ? -1 : 1))[0];
    if (boss.ehp <= targetEhp * L1_DESTROYER_BOSS_SHARE) return boss;
  }
  const roles = ["commander", "heavy", "line", "screen"];
  let smallest = null;
  for (const role of roles) {
    // b31: the commander may be any ship of its class in the roster (not only the 4 most used), so an L2 site gets a
    // cruiser boss where only a less used cruiser fits the 30 % share (Guristas: Pithum cruisers of 3,225+ EHP).
    const list = classesOf(role, level).flatMap((hullClass) => allowedShipsFor(references, rosters, factionKey, level, hullClass).ships
      .map((ship) => shipRow(references, ship)))
      .sort((a, b) => b.ehp - a.ehp || (a.profileID < b.profileID ? -1 : 1));
    const fit = list.find((ship) => ship.ehp <= targetEhp * COMMANDER_SHARE);
    if (fit) return fit;
    const last = list[list.length - 1];
    if (!smallest || last.ehp < smallest.ehp) smallest = last;
  }
  return smallest;
}

/**
 * Ships per wave so the site's summed hit points come as close as one ship allows to `targetEhp`. Within a
 * role's class the ships rotate (variety); a ship bigger than what the wave still needs is skipped for the
 * next one that fits, and a wave stops when one more ship would overshoot more than it would leave short.
 */
function fillWaves(references, rosters, design, factionKey, level, targetEhp,
  { destroyerBoss = false, flavour = "mixed", rotationOffset = 0 } = {}) {
  const commander = commanderShip(references, rosters, factionKey, level, targetEhp, { destroyerBoss });
  const roleMap = (flavour === "brawl" && level < 3 ? null : FLAVOUR_ROLES[flavour]) || {};
  const fillable = design.waves.filter((wave) => !wave.commander);
  const weightSum = fillable.reduce((sum, wave) => sum + wave.weight, 0);
  const rest = Math.max(0, targetEhp - commander.ehp);
  const rotation = {}; // hull class -> next index (starts at the variant's offset)
  // b31: what a wave falls short of carries to the next wave (overshoots do not), so split waves of chunky ships still
  // sum to the site's target (patterns P2-P5 make waves smaller than one big L2-L5 ship).
  let carry = 0;
  const filled = design.waves.map((wave) => {
    if (wave.commander) return { wave, ships: [commander] };
    const goal = Math.max(0, (rest * wave.weight) / weightSum + carry);
    const ships = [];
    const turns = {}; // role -> ships taken (a role with a list of classes takes them in turn)
    let sum = 0;
    for (let step = 0; step < CAPS.npcsPerWave * 2 && ships.length < CAPS.npcsPerWave; step += 1) {
      const authored = wave.roles[step % wave.roles.length];
      const role = roleMap[authored] || authored;
      const classes = classesOf(role, level);
      const hullClass = classes[(turns[role] || 0) % classes.length];
      turns[role] = (turns[role] || 0) + 1;
      const list = classShips(references, rosters, factionKey, level, hullClass, flavour);
      const start = rotation[hullClass] ?? rotationOffset;
      let pickIndex = -1;
      for (let offset = 0; offset < list.length; offset += 1) {
        if (list[(start + offset) % list.length].ehp <= goal - sum) {
          pickIndex = (start + offset) % list.length;
          break;
        }
      }
      if (pickIndex < 0 && ships.length === 0) {
        // b31: an empty wave whose class has nothing that fits takes the biggest fitting ship of a lighter role
        // (heavy -> line -> screen) before overshooting with its own class (an L2 cruiser in a small rear wave).
        const lighter = LIGHTER_ROLES.slice(LIGHTER_ROLES.indexOf(role) + 1)
          .flatMap((next) => classesOf(next, level))
          .flatMap((next) => classShips(references, rosters, factionKey, level, next, flavour))
          .filter((ship) => ship.ehp <= goal)
          .sort((a, b) => b.ehp - a.ehp || (a.profileID < b.profileID ? -1 : 1));
        if (LIGHTER_ROLES.includes(role) && lighter.length) {
          ships.push(lighter[0]);
          sum += lighter[0].ehp;
          continue;
        }
      }
      if (pickIndex < 0) {
        // Nothing fits: the smallest ship, only if it brings the wave closer (always for an empty wave).
        pickIndex = list.reduce((best, ship, index) => (ship.ehp < list[best].ehp ? index : best), 0);
        const ship = list[pickIndex];
        if (ships.length > 0 && sum + ship.ehp - goal >= goal - sum) break;
      }
      const ship = list[pickIndex];
      rotation[hullClass] = pickIndex + 1;
      ships.push(ship);
      sum += ship.ehp;
    }
    carry = Math.max(0, goal - sum);
    return { wave, ships };
  });
  return balanceSite(filled, targetEhp);
}

// b31: every wave needs at least one ship, so small split waves of chunky ships can leave a site well off its
// target. Remove (never a wave's last ship, never the commander) or repeat a wave's smallest ship while that brings
// the site's hit points closer to the target; stops inside +/-15 % or when no step helps. Deterministic.
const BALANCE_TOLERANCE = 0.15;
function balanceSite(filled, targetEhp) {
  const total = () => filled.reduce((sum, { ships }) => sum + ships.reduce((s, ship) => s + ship.ehp, 0), 0);
  for (let step = 0; step < 400; step += 1) {
    const now = total();
    if (Math.abs(now - targetEhp) <= targetEhp * BALANCE_TOLERANCE) break;
    let best = null;
    filled.forEach(({ wave, ships }, waveIndex) => {
      if (wave.commander) return;
      if (now > targetEhp && ships.length > 1) {
        ships.forEach((ship, shipIndex) => {
          const gap = Math.abs(now - ship.ehp - targetEhp);
          if (!best || gap < best.gap) best = { gap, waveIndex, shipIndex, remove: true };
        });
      }
      if (now < targetEhp && ships.length < CAPS.npcsPerWave) {
        const smallest = ships.reduce((low, ship) => (ship.ehp < low.ehp ? ship : low), ships[0]);
        const gap = Math.abs(now + smallest.ehp - targetEhp);
        if (!best || gap < best.gap) best = { gap, waveIndex, ship: smallest, remove: false };
      }
    });
    if (!best || best.gap >= Math.abs(now - targetEhp)) break;
    const { ships } = filled[best.waveIndex];
    if (best.remove) ships.splice(best.shipIndex, 1);
    else ships.push(best.ship);
  }
  return filled;
}

// ---- build ----------------------------------------------------------------------------------------------

function resolveTypeByName(references, name) {
  for (const type of references.itemTypes().values()) if (type.name === name) return type;
  throw new Error(`no item type named "${name}"`);
}

// The destroy target: a group 319 structure inside its tier's hit point cap (review B2 MUST 1).
function resolveTarget(references, design, factionKey, level) {
  const spec = targetSpec(design, factionKey, level);
  const type = spec.name ? resolveTypeByName(references, spec.name) : references.typeOf(spec.typeID);
  if (!type) throw new Error(`no item type ${spec.typeID}`);
  if (Number(type.groupID) !== TARGET_GROUP_ID) throw new Error(`target ${type.name} is group ${type.groupID}, not ${TARGET_GROUP_ID}`);
  const tier = targetTier(level);
  const hp = references.hitPointsOfType(type.typeID);
  if (!(hp > 0) || hp > TARGET_HP_CAP[tier]) throw new Error(`target ${type.name} has ${hp} hit points (${tier} cap ${TARGET_HP_CAP[tier]})`);
  const label = spec.label || type.name;
  // Variety batch: the overview name of the target says the job, for players who never read the briefing.
  return { typeID: Number(type.typeID), label, ...(design.markObjective ? { overviewLabel: `${label} [DESTROY]` } : {}) };
}

function buildCombat({ references = createReferences() } = {}) {
  const { rosters } = buildRosters(references);
  const envelope = buildEnvelope(references);
  const pay = buildPay(references);
  const stockRooms = stockRoomsByFaction(references);
  const failures = [];
  const report = [];
  const catalog = { version: 1, generatedBy: "tools/lu-mission-builder/buildCombat.js", band: BAND, pay: {},
    dungeons: {}, envelope: {}, text: {}, textCommon: {}, decor: {}, sites: {}, missions: [] };

  for (const level of LEVELS) {
    catalog.pay[level] = pay[level];
    catalog.envelope[level] = { npcs: envelope[level].all.npcs, ehp: envelope[level].all.ehp,
      dps: envelope[level].all.dps, bounty: envelope[level].all.bounty, templates: envelope[level].all.templates };
    for (const factionKey of contentIds.PIRATE_FACTION_KEYS) {
      const pinned = envelope[level][factionKey];
      if (!(pinned && pinned.dungeonID > 0)) failures.push(`L${level} ${factionKey}: no stock client dungeon`);
      else catalog.dungeons[`${factionKey}:${level}`] = pinned.dungeonID;
    }
  }

  const usedRooms = {};
  const usedScenery = {};
  // b31 outer rooms: stock scenery of the faction not used yet; when none is left, the design's first room's scenery.
  // Run once after the original bases (so their picks stay put) and once more at the end for the later bases.
  const resolveOuterDecor = () => {
    for (const [key, { factionKey, spec, twin }] of [...outerDecor.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
      try {
        catalog.decor[key] = pickDecorRoom(stockRooms[factionKey] || [], spec.decor, usedRooms[factionKey] || new Set(),
          { fallback: spec.fallback, usedScenery: usedScenery[factionKey] || null }).props;
      } catch (_error) {
        catalog.decor[key] = JSON.parse(JSON.stringify(catalog.decor[twin] || []));
      }
    }
    outerDecor.clear();
  };
  const outerDecor = new Map(); // b31 outer approach rooms: decor picked after every design room (design picks stay put)
  DESIGNS.forEach((design, baseIndex) => {
    for (const factionKey of contentIds.PIRATE_FACTION_KEYS) {
      // Variety batch: a design may run for some factions only (a drone hive is for drones; no Guristas cult sanctum).
      if (Array.isArray(design.factions) && !design.factions.includes(factionKey)) continue;
      // Decor per design and faction (same scenery at every level and job); a stock room is used once per faction.
      // B2 bases (index >= V1_BASES) also skip scenery the faction already shows; v1 picks stay as they were.
      const used = usedRooms[factionKey] = usedRooms[factionKey] || new Set();
      const scenery = usedScenery[factionKey] = usedScenery[factionKey] || new Set();
      const decorKeys = design.rooms.map((room, roomIndex) => {
        const decorKey = `${design.key}:${factionKey}:${roomIndex}`;
        try {
          const picked = pickDecorRoom(stockRooms[factionKey] || [], room.decor, used,
            { fallback: room.fallback || [], usedScenery: baseIndex >= V1_BASES ? scenery : null, reuse: true });
          scenery.add(picked.scenery);
          catalog.decor[decorKey] = picked.props;
        } catch (error) {
          failures.push(`${decorKey}: ${error.message}`);
          catalog.decor[decorKey] = [];
        }
        return decorKey;
      });
      const factionIndex = contentIds.PIRATE_FACTION_KEYS.indexOf(factionKey);
      for (const level of LEVELS) {
        const levelEnvelope = envelope[level].all;
        // b31 Variety V1: one site per design, faction, level AND job (same rooms and decor, own flavour and ships).
        const buildSite = (job, jobIndex) => {
          const flavour = flavourOf(baseIndex, job, factionIndex);
          const pattern = patternOf(baseIndex, job, factionIndex, level);
          const layout = levelLayout(design, level, pattern);
          const shaped = { ...design, rooms: layout.rooms, waves: layout.waves };
          const decorKeyOf = (room) => {
            if (room.outer === undefined) return decorKeys[room.designRoom];
            const key = `${design.key}:${factionKey}:outer${room.outer + 1}`;
            outerDecor.set(key, { factionKey, spec: OUTER_ROOMS[room.outer], twin: decorKeys[0] });
            return key;
          };
          let filled;
          BLOCKED_FAMILIES = new Set(design.noScramBelow && level < design.noScramBelow ? ["scram"] : []);
          try {
            filled = fillWaves(references, rosters, shaped, factionKey, level, levelEnvelope.ehp,
              { destroyerBoss: l1DestroyerBoss(flavour), flavour, rotationOffset: jobIndex + baseIndex });
          } catch (error) {
            failures.push(`${design.key} ${factionKey} L${level} ${job}: ${error.message}`);
            return null;
          } finally {
            BLOCKED_FAMILIES = new Set();
          }
          const entries = filled.flatMap(({ ships }) => ships);
          const stats = measureEntries(references, entries);
          const band = bandCheck(stats.ehp, levelEnvelope);
          const siteKey = `${design.key}:${factionKey}:${level}:${job}`;
          catalog.sites[siteKey] = {
            flavour,
            pattern,
            rooms: shaped.rooms.map((room) => ({ key: room.key, label: room.label, decorKey: decorKeyOf(room) })),
            waves: filled.map(({ wave, ships }) => ({
              label: wave.label,
              room: wave.room,
              trigger: wave.trigger,
              ...(wave.delaySeconds ? { delaySeconds: wave.delaySeconds } : {}),
              ...(wave.commander ? { commander: true } : {}),
              ships: ships.map((ship) => [ship.profileID, ship.typeID, ship.label]),
            })),
            stats: { npcs: stats.npcs, ehp: stats.ehp, dps: stats.dps, bounty: stats.bounty, ratio: band.ratio },
          };
          if (!band.ok) failures.push(`${siteKey}: ${Math.round(band.ratio * 100)} % of stock median EHP`);
          checkCaps(catalog, siteKey, failures);
          return { siteKey, filled, roomCount: shaped.rooms.length };
        };
        for (const job of JOBS) {
          const built = buildSite(job, JOBS.indexOf(job));
          if (!built) continue;
          const { siteKey, filled, roomCount } = built;
          const design18 = designIndex(baseIndex, job);
          const ids = { design: design18, factionKey, level };
          let target = null;
          let itemName = "";
          try {
            if (job === "destroy") {
              target = resolveTarget(references, design, factionKey, level);
            }
            if (job === "recover") {
              const type = references.typeOf(design.itemTypeID);
              if (!type) throw new Error(`no item type ${design.itemTypeID}`);
              itemName = type.name;
            }
          } catch (error) {
            failures.push(`${design.key}/${job} ${factionKey} L${level}: ${error.message}`);
            continue;
          }
          // b31 briefing bands: the key carries band and variant (one text per level of a design, job and faction).
          const { band, variant } = bandOf(level);
          const textKey = `${design.key}:${job}:${factionKey}:${target ? target.label : itemName || "-"}:${band.key}:${variant}`;
          if (!catalog.text[textKey]) {
            catalog.text[textKey] = missionText(design.key, job, factionKey,
              { target: target ? target.label : "", item: itemName, level, frozenTitle: baseIndex < V1_BASES });
          }
          const targetWave = filled.findIndex(({ wave }) => wave.room === roomCount - 1);
          const row = {
            contentID: contentIds.combatContentID(ids),
            templateID: contentIds.combatTemplateID(ids),
            design: design18,
            base: design.key,
            job,
            factionKey,
            level,
            textKey,
            site: siteKey,
            ...(job === "destroy" ? { targetWave } : {}),
            ...(target ? { target } : {}),
            ...(job === "recover" ? { itemTypeID: design.itemTypeID } : {}),
          };
          catalog.missions.push(row);
          report.push(row);
        }
      }
    }
    if (baseIndex === ORIGINAL_BASES - 1) resolveOuterDecor();
  });
  resolveOuterDecor();
  require("./waveLimits").limitCatalog(catalog, references); // staggered waves, few tacklers
  dedupeText(catalog);
  catalog.missions.sort((a, b) => a.contentID - b.contentID);
  return { catalog, failures, report, envelope };
}

// Text dedupe (b31 drones, keeps combat.json under its pin): the briefing is the offer line on one paragraph (derived at
// runtime, combatCatalog.textOf) and a line that is identical in every text moves once into catalog.textCommon.
function dedupeText(catalog) {
  const BRIEFING = "messages.mission.briefing";
  const OFFERED = "messages.mission.offered.agentsays";
  const all = Object.values(catalog.text);
  for (const words of all) {
    if (words.lines[BRIEFING] === words.lines[OFFERED].replace(/<br><br>/g, " ")) delete words.lines[BRIEFING];
  }
  catalog.textCommon = {};
  for (const [name, value] of Object.entries(all[0].lines)) {
    if (all.every((words) => words.lines[name] === value)) catalog.textCommon[name] = value;
  }
  for (const words of all) for (const name of Object.keys(catalog.textCommon)) delete words.lines[name];
}

function checkCaps(catalog, siteKey, failures) {
  const site = catalog.sites[siteKey];
  for (const wave of site.waves) {
    if (!wave.ships.length || wave.ships.length > CAPS.npcsPerWave) failures.push(`${siteKey}: wave ${wave.label} has ${wave.ships.length} NPCs`);
  }
  if (site.rooms.length - 1 > CAPS.gates) failures.push(`${siteKey}: ${site.rooms.length - 1} gates`);
  const props = site.rooms.reduce((sum, room) => sum + (catalog.decor[room.decorKey] || []).length, 0);
  if (props > CAPS.exactProps) failures.push(`${siteKey}: ${props} exact props`);
  if (!site.waves.some((wave) => wave.commander)) failures.push(`${siteKey}: no commander`);
  if (site.waves[site.waves.length - 1].room !== site.rooms.length - 1) failures.push(`${siteKey}: last wave not in the last room`);
}

// One line per mission and per table entry: diffs stay readable and the file stays small.
function serialise(catalog) {
  const lines = ["{"];
  const keys = Object.keys(catalog);
  keys.forEach((key, keyIndex) => {
    const value = catalog[key];
    const last = keyIndex === keys.length - 1 ? "" : ",";
    if (Array.isArray(value)) {
      lines.push(`  ${JSON.stringify(key)}: [`);
      value.forEach((item, index) => lines.push(`    ${JSON.stringify(item)}${index === value.length - 1 ? "" : ","}`));
      lines.push(`  ]${last}`);
    } else if (value && typeof value === "object") {
      const entries = Object.entries(value);
      lines.push(`  ${JSON.stringify(key)}: {`);
      entries.forEach(([k, v], index) => lines.push(`    ${JSON.stringify(k)}: ${JSON.stringify(v)}${index === entries.length - 1 ? "" : ","}`));
      lines.push(`  }${last}`);
    } else {
      lines.push(`  ${JSON.stringify(key)}: ${JSON.stringify(value)}${last}`);
    }
  });
  lines.push("}");
  return `${lines.join("\n")}\n`;
}

// Pinned IDs (review b29 #2): a combat content ID is its design position x job x faction x level, so reordering a
// design (or changing a job's target or item) silently re-maps IDs that players may hold. Same rule as
// buildMining.js: a changed or vanished ID needs --accept-changes (and a retire plan); new IDs are free.
const pinKey = (row) => JSON.stringify([row.base, row.job, row.factionKey, row.level,
  row.target ? row.target.typeID : 0, row.itemTypeID || 0]);

function pinnedChanges(previous, catalog) {
  const problems = [];
  const now = new Map(catalog.missions.map((row) => [row.contentID, row]));
  for (const old of (previous && previous.missions) || []) {
    const row = now.get(old.contentID);
    if (!row) problems.push(`content ID ${old.contentID} disappeared (${pinKey(old)}); retire it explicitly or pass --accept-changes`);
    else if (pinKey(row) !== pinKey(old)) {
      problems.push(`content ID ${row.contentID} would change (${pinKey(old)} -> ${pinKey(row)}); give it a new ID or pass --accept-changes`);
    }
  }
  return problems;
}

function main(argv) {
  const { catalog, failures } = buildCombat();
  const { formatReport } = require("./report");
  process.stdout.write(formatReport(catalog));
  if (failures.length) {
    process.stderr.write(`BUILD FAILED (${failures.length}):\n${failures.map((line) => `  ${line}`).join("\n")}\n`);
    return 1;
  }
  const output = serialise(catalog);
  if (argv.includes("--check")) {
    const committed = fs.existsSync(OUTPUT) ? fs.readFileSync(OUTPUT, "utf8") : "";
    if (committed !== output) {
      process.stderr.write(`STALE: ${OUTPUT} differs from a fresh build; run buildCombat.js\n`);
      return 1;
    }
    process.stdout.write("combat.json is current\n");
    return 0;
  }
  if (!argv.includes("--accept-changes") && fs.existsSync(OUTPUT)) {
    const problems = pinnedChanges(JSON.parse(fs.readFileSync(OUTPUT, "utf8")), catalog);
    if (problems.length) {
      process.stderr.write(`PINNED IDS CHANGED (${problems.length}, nothing written):\n${problems.slice(0, 20).map((line) => `  ${line}`).join("\n")}\n`);
      return 1;
    }
  }
  fs.mkdirSync(path.dirname(OUTPUT), { recursive: true });
  fs.writeFileSync(OUTPUT, output);
  process.stdout.write(`wrote ${OUTPUT} (${catalog.missions.length} missions, ${output.length} bytes)\n`);
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { OUTPUT, CAPS, buildCombat, pinnedChanges, serialise, fillWaves, pickDecorRoom, stockRoomsByFaction,
  resolveTarget, dedupeText };
