"use strict";

// Followup2 W93 (DIAG-missions-20261128 options A + D, round 2): LU combat waves stand in GROUPS, not one
// clump. Old layout: every wave was one ring 20-30 km from the room's warp-in, inside the stock 50 km NPC
// acquisition floor, so the whole opener aggroed at once. New layout (combatCatalog.buildGroupLayout):
// group centres on a ray seeded by the site key, the room's first group 44-46 km from the warp-in, every
// later group 10-12 km past the one before and its whole ring beyond 50 km; a wave of more than 8 ships is
// split in 2-3 groups, each group's ring sized from its own ships. A destroy job's structure (lu-target)
// stands at the centre of its wave's first group, and that group's ring is at least the structure's static
// type radius + 3 km, so no guard ship spawns inside the structure's own ball. Positions only: no trigger,
// aggro or catalog change. The room warp-in is the room anchor (0,0,0): offsets are added to it by
// dungeonUniverseSiteService.

// isolate: false because R8 reads the static item type radius (`itemTypes`) from _local/gameStore/data,
// the same table the runtime registry reads; the test writes nothing. A missing refdata link fails R8
// with a named message rather than silently testing the 10 km fallback.
require("./helpers/testEnv")({ isolate: false });
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const combatCatalog = require("../src/_secondary/luMissions/combatCatalog");
const contentIds = require("../src/_secondary/luMissions/contentIds");
const { resolveItemByTypeID } = require("../src/services/inventory/itemTypeRegistry");

const CATALOG_PATH = path.join(__dirname, "..", "src", "_secondary", "luMissions", "generated", "combat.json");
const catalog = JSON.parse(fs.readFileSync(CATALOG_PATH, "utf8"));
const kind = combatCatalog.contentKind();
const templateOf = kind.templateSource(catalog);

const ROOM_SPACING_M = 31457280; // rooms 2^25 m apart; half of it is the room's own half-space
const GROUP_MIN_M = 10000; // owner spacing: consecutive groups 10-12 km apart
const GROUP_MAX_M = 12000;
const OPENER_MIN_M = 40000; // option D: the room opener stands at least 40 km out
const OPENER_MAX_M = 50000; // so it is the only group inside the stock 50 km acquisition floor
const LATER_MIN_M = 50000;
const ACQUISITION_FLOOR_M = 50000; // stock npcBehaviorLoop NPC_MIN_ACQUISITION_RANGE_METERS
const RING_BASE_M = 4000;
const RING_SQRT_M = 600;
const MAX_RING_SHIP_DISTANCE_SLACK_M = 1; // offsets are rounded to whole metres
const TARGET_GROUP_SLACK_M = 5000; // lu-target may stand inside its group's ring or within 5 km of it
const MAX_GROUP_CENTRE_M = 95000; // measured: last centre of the biggest room 90.6 km; farthest ring ship 95.2 km
const STRUCTURE_RADIUS_FALLBACK_M = 10000; // combatCatalog's fallback when the static type record has no radius
const STRUCTURE_GUARD_CLEARANCE_M = 3000; // a destroy first group rings the structure at this clearance
const STRUCTURE_GUARD_MIN_MARGIN_M = 2000; // R8: every guard ship this far outside the structure radius

const rows = catalog.missions;
// Re-pinned 13 Dec 2026: the nine new mission types and the split waves changed the counts.
const SITE_COUNT = 1650;
const WAVE_COUNT = 7446; // 16 Dec 2026 Blood Pit screen group (owner 16 Dec 12:56 "#772 Blood Pit = (1) add a small frigate/cruiser screen group"); was 7445
const SPLIT_WAVE_COUNT = 395; // 16 Dec 2026 Blood Pit screen group (owner 16 Dec 12:56 "#772 Blood Pit = (1) add a small frigate/cruiser screen group"); was 394 // // was 400, same rebuild
const NPC_COUNT = 32320; // 16 Dec 2026 Blood Pit screen group (owner 16 Dec 12:56 "#772 Blood Pit = (1) add a small frigate/cruiser screen group"); was 32264 // // 16 Dec 2026 pull request 772 rebuild: combat.json rebuilt with the builder, owner "(b) rebuild the combat mission data with the builder (one source of truth)"; was 32257
const GROUP_COUNT = 7841; // 16 Dec 2026 Blood Pit screen group (owner 16 Dec 12:56 "#772 Blood Pit = (1) add a small frigate/cruiser screen group", helpers/pr772BloodPitSites.js); was 7839 // // 16 Dec 2026 pull request 772 rebuild: combat.json rebuilt with the builder, owner "(b) rebuild the combat mission data with the builder (one source of truth)"; was 7845
const ROOM_COUNT = 3865;
const GATE_CHECK_COUNT = 17802; // was 17804, same rebuild
const GROUP_PAIR_COUNT = 4402; // was 4410 before the 16 Dec 2026 pull request 772 rebuild (helpers/pr772RebuiltSites.js)
const DESTROY_COUNT = 550;
const DESTROY_GUARD_SHIP_COUNT = 2631; // 16 Dec 2026 Blood Pit screen group (owner 16 Dec 12:56 "#772 Blood Pit = (1) add a small frigate/cruiser screen group"); was 2618 // // (was 2614, 16 Dec 2026 rebuild, see helpers/pr772RebuiltSites.js) ships in the destroy first groups
const DESTROY_TARGET_TYPE_COUNT = 61; // distinct destroy target structure types in the catalog

function template(row) {
  return templateOf(contentIds.parseTemplateID(row.templateID));
}

function objectiveOf(row) {
  return row.job === "destroy" && row.target
    ? { waveIndex: row.targetWave, typeID: row.target.typeID }
    : null;
}

function structureRadiusOf(typeID) {
  const typeRecord = resolveItemByTypeID(typeID);
  const radius = Number(typeRecord && typeRecord.radius);
  return Number.isFinite(radius) && radius > 0 ? radius : STRUCTURE_RADIUS_FALLBACK_M;
}

function groupDistance(a, b) {
  return Math.hypot(a.centerX - b.centerX, a.centerZ - b.centerZ);
}

function waveShapeOf(site) {
  return site.waves.map((wave) => `${wave.room}:${wave.ships.length}`).join("|");
}

// Groups of one wave are listed in ship order; the group list carries no ship indexes, so walk the
// wave's offsets in the same order the groups were cut from it.
function offsetsOfGroup(layout, groups, group) {
  const waveGroups = groups.filter((entry) => entry.waveIndex === group.waveIndex);
  let start = 0;
  for (const entry of waveGroups) {
    if (entry === group) break;
    start += entry.size;
  }
  return layout.offsetsByWave.get(group.waveIndex).slice(start, start + group.size);
}

// R1: group centres are 10-12 km apart, and the template ships stand exactly on the plan the layout built
// (so this row fails if buildTemplate stops using it).
test("R1 per-room group centres: every group 10-12 km from its nearest neighbour group", () => {
  let groups = 0;
  let pairs = 0;
  let npcEntries = 0;
  for (const row of rows) {
    const site = catalog.sites[row.site];
    const layout = combatCatalog.buildGroupLayout(row.site, site, objectiveOf(row));
    for (const [, roomGroups] of layout.groupsByRoom) {
      // A shared group (a split part, or a wave past the 95 km limit) stands on another's spot; spacing is between the groups that have their own.
      for (const group of roomGroups) {
        groups += 1;
        if (group.shared) continue;
        let nearest = Infinity;
        for (const other of roomGroups) {
          if (other === group || other.shared) continue;
          nearest = Math.min(nearest, groupDistance(group, other));
        }
        if (nearest !== Infinity) {
          pairs += 1;
          assert.ok(nearest >= GROUP_MIN_M, `${row.site}: group ${group.waveIndex}/${group.centerX},${group.centerZ} is ${Math.round(nearest)} m from its neighbour`);
          assert.ok(nearest <= GROUP_MAX_M, `${row.site}: group ${group.waveIndex}/${group.centerX},${group.centerZ} is ${Math.round(nearest)} m from its neighbour`);
        }
      }
    }
    // The product template must carry exactly these offsets.
    const built = template(row);
    for (const encounter of built.populationHints.encounters) {
      const offsets = layout.offsetsByWave.get(encounter.waveIndex - 1);
      let index = 0;
      for (const entry of encounter.spawnEntries) {
        if (entry.entityKind !== "npc") continue;
        assert.deepEqual(entry.positionOffset, offsets[index], `${row.site}: ${entry.key} is not on its group plan`);
        index += 1;
        npcEntries += 1;
      }
    }
  }
  assert.equal(groups, GROUP_COUNT);
  assert.equal(pairs, GROUP_PAIR_COUNT);
  assert.equal(npcEntries, NPC_COUNT);
});

// R2: at warp-in only the room's first group is inside the stock 50 km floor. The opener centre stands
// 44-46 km out; every later group's centre and every one of its ships are > 50 km from the warp-in.
test("R2 opener >= 40 km from warp-in, every later group centre and ship > 50 km at spawn", () => {
  let openers = 0;
  let laterGroups = 0;
  for (const row of rows) {
    const layout = combatCatalog.buildGroupLayout(row.site, catalog.sites[row.site], objectiveOf(row));
    for (const [roomIndex, roomGroups] of layout.groupsByRoom) {
      assert.ok(roomGroups.length >= 1, `${row.site}: room ${roomIndex} has no group`);
      const [opener, ...later] = roomGroups;
      const openerDistance = Math.hypot(opener.centerX, opener.centerZ);
      openers += 1;
      assert.ok(openerDistance >= OPENER_MIN_M, `${row.site}: room ${roomIndex} opener ${Math.round(openerDistance)} m from warp-in`);
      assert.ok(openerDistance <= OPENER_MAX_M, `${row.site}: room ${roomIndex} opener ${Math.round(openerDistance)} m from warp-in`);
      for (const group of later) {
        laterGroups += 1;
        if (group.shared) continue; // it stands where another group of the room stood
        const centreDistance = Math.hypot(group.centerX, group.centerZ);
        assert.ok(centreDistance > LATER_MIN_M, `${row.site}: room ${roomIndex} group ${group.waveIndex} centre ${Math.round(centreDistance)} m from warp-in`);
        for (const offset of offsetsOfGroup(layout, roomGroups, group)) {
          const distance = Math.hypot(offset.x, offset.y, offset.z);
          assert.ok(distance > ACQUISITION_FLOOR_M, `${row.site}: room ${roomIndex} group ${group.waveIndex} ship ${Math.round(distance)} m from warp-in`);
        }
      }
    }
  }
  assert.equal(openers, ROOM_COUNT);
  assert.equal(laterGroups, GROUP_COUNT - ROOM_COUNT);
});

// R3: a group's ring is sized from that group's ships only (4 km + 0.6 km x sqrt(count), the old formula),
// except a destroy job's first group, whose ring is at least the structure's static type radius + 3 km; no
// ship leaves its ring, and every wave of more than 8 ships is split in 2-3 groups (small waves stay one).
test("R3 ring radius follows the group's own ship count; waves over 8 ships are split in 2-3 groups", () => {
  let groups = 0;
  let splitWaves = 0;
  let singleWaves = 0;
  for (const row of rows) {
    const site = catalog.sites[row.site];
    const layout = combatCatalog.buildGroupLayout(row.site, site, objectiveOf(row));
    for (const [roomIndex, roomGroups] of layout.groupsByRoom) {
      const guardGroup = objectiveOf(row)
        ? roomGroups.find((group) => group.waveIndex === row.targetWave) || null
        : null;
      for (const group of roomGroups) {
        groups += 1;
        let radius = RING_BASE_M + Math.round(RING_SQRT_M * Math.sqrt(group.size));
        if (group === guardGroup || (group.shared && guardGroup && group.centerX === guardGroup.centerX &&
            group.centerZ === guardGroup.centerZ)) {
          radius = Math.max(radius, structureRadiusOf(row.target.typeID) + STRUCTURE_GUARD_CLEARANCE_M);
        }
        assert.equal(group.radius, radius, `${row.site}: room ${roomIndex} group ${group.waveIndex} ring ${group.radius} m for ${group.size} ships`);
        for (const offset of offsetsOfGroup(layout, roomGroups, group)) {
          const distance = Math.hypot(offset.x - group.centerX, offset.z - group.centerZ);
          assert.ok(distance <= radius + MAX_RING_SHIP_DISTANCE_SLACK_M, `${row.site}: ship ${Math.round(distance)} m from a ${radius} m ring`);
        }
      }
    }
    site.waves.forEach((wave, waveIndex) => {
      const waveGroups = layout.groupsByRoom.get(wave.room).filter((group) => group.waveIndex === waveIndex);
      if (wave.ships.length > 8) {
        splitWaves += 1;
        assert.ok(waveGroups.length >= 2 && waveGroups.length <= 3, `${row.site}: ${wave.ships.length}-ship wave has ${waveGroups.length} groups`);
      } else {
        singleWaves += 1;
        assert.equal(waveGroups.length, 1, `${row.site}: ${wave.ships.length}-ship wave has ${waveGroups.length} groups`);
      }
    });
  }
  assert.equal(groups, GROUP_COUNT);
  assert.equal(splitWaves, SPLIT_WAVE_COUNT);
  assert.equal(singleWaves, WAVE_COUNT - SPLIT_WAVE_COUNT);
});

// R4: the layout is seeded by the site ID: the same site gives byte-identical offsets on every call, and
// two different sites whose waves have the SAME shape (room and ship counts) still get different offsets.
test("R4 determinism: same site ID byte-identical twice; different site IDs with one wave shape differ", () => {
  const offsetsJson = (row) => JSON.stringify(template(row).populationHints.encounters
    .map((encounter) => encounter.spawnEntries.map((entry) => entry.positionOffset)));
  const row = rows[0];
  assert.equal(offsetsJson(row), offsetsJson(row), `${row.site} is not stable between calls`);
  const byShape = new Map();
  let pair = null;
  for (const candidate of rows) {
    const shape = waveShapeOf(catalog.sites[candidate.site]);
    if (!byShape.has(shape)) {
      byShape.set(shape, candidate);
    } else if (!pair) {
      pair = [byShape.get(shape), candidate];
    }
  }
  assert.ok(pair, "no two sites share a wave shape to tell the site seed apart");
  assert.notEqual(offsetsJson(pair[0]), offsetsJson(pair[1]), `${pair[0].site} and ${pair[1].site} share one layout`);
});

// R5: every NPC of every generated site stands on a finite offset inside its room and clear of the room's
// acceleration gate by more than 5 km.
test("R5 all 1650 sites: finite offsets, inside the room, no ship within 5 km of the room gate", () => {
  let npcs = 0;
  let gateChecks = 0;
  const halfRoom = ROOM_SPACING_M / 2;
  for (const row of rows) {
    const built = template(row);
    const gatesByRoom = new Map(built.siteSceneProfile.gateProfiles.map((gate) => [gate.roomKey, gate.positionOffset]));
    for (const encounter of built.populationHints.encounters) {
      const gate = gatesByRoom.get(encounter.roomKey);
      for (const entry of encounter.spawnEntries) {
        if (entry.entityKind !== "npc") continue;
        npcs += 1;
        const offset = entry.positionOffset;
        assert.ok(Number.isFinite(offset.x) && Number.isFinite(offset.y) && Number.isFinite(offset.z), `${row.site}: ${entry.key} offset is not finite`);
        assert.ok(Math.abs(offset.x) < halfRoom && Math.abs(offset.z) < halfRoom, `${row.site}: ${entry.key} leaves its room`);
        if (!gate) continue;
        gateChecks += 1;
        const distance = Math.hypot(offset.x - gate.x, offset.y - gate.y, offset.z - gate.z);
        assert.ok(distance > 5000, `${row.site}: ${entry.key} is ${Math.round(distance)} m from the room gate`);
      }
    }
  }
  assert.equal(npcs, NPC_COUNT);
  assert.equal(gateChecks, GATE_CHECK_COUNT);
});

// R6: a destroy job's lu-target structure stands WITH its wave's first guard group: its offset is inside
// that group's ring or within 5 km of the centre, so the group's ships guard it at spawn.
test("R6 every destroy job's lu-target stands in its wave's first guard group", () => {
  let targets = 0;
  for (const row of rows) {
    if (row.job !== "destroy") continue;
    const site = catalog.sites[row.site];
    const layout = combatCatalog.buildGroupLayout(row.site, site, objectiveOf(row));
    const built = template(row);
    const target = built.populationHints.encounters
      .flatMap((encounter) => encounter.spawnEntries)
      .find((entry) => entry.key === "lu-target");
    assert.ok(target, `${row.site}: destroy job without an lu-target structure`);
    const firstGroup = layout.groupsByRoom.get(site.waves[row.targetWave].room)
      .find((group) => group.waveIndex === row.targetWave);
    assert.ok(firstGroup, `${row.site}: target wave ${row.targetWave} has no group`);
    const distance = Math.hypot(target.positionOffset.x - firstGroup.centerX, target.positionOffset.z - firstGroup.centerZ);
    assert.ok(distance <= firstGroup.radius + TARGET_GROUP_SLACK_M, `${row.site}: lu-target is ${Math.round(distance)} m from its first group (ring ${firstGroup.radius} m)`);
    targets += 1;
  }
  assert.equal(targets, DESTROY_COUNT);
});

// R7: every group CENTRE stays within 95 km of its room anchor. Measured: the last centre of the biggest
// room (5 groups) is 90.6 km out; the farthest ring ship is 95.2 km out (a centre bound, not a ship bound).
test("R7 no group centre stands more than 95 km from its room anchor", () => {
  let groups = 0;
  for (const row of rows) {
    const layout = combatCatalog.buildGroupLayout(row.site, catalog.sites[row.site], objectiveOf(row));
    for (const [, roomGroups] of layout.groupsByRoom) {
      for (const group of roomGroups) {
        groups += 1;
        const distance = Math.hypot(group.centerX, group.centerZ);
        assert.ok(distance <= MAX_GROUP_CENTRE_M, `${row.site}: group ${group.waveIndex}/${group.centerX},${group.centerZ} is ${Math.round(distance)} m from its room anchor`);
      }
    }
  }
  assert.equal(groups, GROUP_COUNT);
});

// R8: no guard ship spawns inside the destroy target's own ball. Every ship of a destroy job's first guard
// group stands at least the structure's static type radius + 2 km from the lu-target (the ring is placed at
// radius + 3 km, so the 2 km row leaves room for metre rounding). The static type radius is the same
// `itemTypes` table the runtime reads (dungeonUniverseSiteService killableStructure typeRecord.radius).
test("R8 every destroy first-group ship stands >= structure radius + 2 km from the lu-target", () => {
  let rowsChecked = 0;
  let shipsChecked = 0;
  const targetTypes = new Set();
  for (const row of rows) {
    if (row.job !== "destroy") continue;
    const site = catalog.sites[row.site];
    const layout = combatCatalog.buildGroupLayout(row.site, site, objectiveOf(row));
    const firstGroup = layout.groupsByRoom.get(site.waves[row.targetWave].room)
      .find((group) => group.waveIndex === row.targetWave);
    assert.ok(firstGroup, `${row.site}: target wave ${row.targetWave} has no group`);
    const built = template(row);
    const target = built.populationHints.encounters
      .flatMap((encounter) => encounter.spawnEntries)
      .find((entry) => entry.key === "lu-target");
    assert.ok(target, `${row.site}: destroy job without an lu-target structure`);
    const typeRecord = resolveItemByTypeID(row.target.typeID);
    const structureRadius = Number(typeRecord && typeRecord.radius);
    assert.ok(Number.isFinite(structureRadius) && structureRadius > 0,
      `${row.site}: no static item type radius for ${row.target.typeID} - is _local/gameStore/data linked?`);
    targetTypes.add(row.target.typeID);
    const encounter = built.populationHints.encounters.find((entry) => entry.waveIndex - 1 === row.targetWave);
    assert.ok(encounter, `${row.site}: target wave ${row.targetWave} has no encounter`);
    const guardShips = encounter.spawnEntries.filter((entry) => entry.entityKind === "npc").slice(0, firstGroup.size);
    assert.equal(guardShips.length, firstGroup.size, `${row.site}: first group has ${firstGroup.size} ships but the template carries ${guardShips.length}`);
    for (const ship of guardShips) {
      shipsChecked += 1;
      const distance = Math.hypot(
        ship.positionOffset.x - target.positionOffset.x,
        ship.positionOffset.y - target.positionOffset.y,
        ship.positionOffset.z - target.positionOffset.z,
      );
      assert.ok(distance >= structureRadius + STRUCTURE_GUARD_MIN_MARGIN_M,
        `${row.site}: first-group ship ${ship.key} is ${Math.round(distance)} m from the target (structure radius ${structureRadius} m)`);
    }
    rowsChecked += 1;
  }
  assert.equal(rowsChecked, DESTROY_COUNT);
  assert.equal(shipsChecked, DESTROY_GUARD_SHIP_COUNT);
  assert.equal(targetTypes.size, DESTROY_TARGET_TYPE_COUNT);
});
