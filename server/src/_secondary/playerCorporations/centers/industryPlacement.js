"use strict";

// Operation centers step 11a: industrialists live at the industry center where
// their jobs run. Pure: all inputs are passed in.
//
// Builders (industrialists whose sub is not Hauler; haulers live where their
// last delivery left them) are spread over the manufacturing and research hubs
// in proportion to the open batches there, at least one per hub with work,
// sticky: a builder keeps its hub while the hub still has room for it. They
// stay docked, so there is no security floor. With no batches anywhere a
// builder keeps its hub, else stays where it lives when that is a hub, else
// goes to the first hub. With every hub at the HQ nobody is placed (the
// caller then leaves industrialists at the HQ as before).
//
// A hub may carry a minimum (the per-center minimum the owner set for its
// manufacturing or research role): builders go to it first, smallest target
// first, those already there first; the rest follow the open batches as
// before, and a hub is never taken below its minimum for work. A builder an
// op or a trip holds keeps its hub and is never used to fill another hub's
// minimum.
//
// hubs: [{ stationID, solarSystemID, stationName, isHQ, manufacturing, research }]
// in tie order (the HQ first, then by station ID); work: { [stationID]: open
// batches }; minimums: { [stationID]: builders wanted } (optional);
// previous: the saved assignments by character ID.

const toId = (value) => Math.trunc(Number(value)) || 0;

function isBuilder(member) {
  return Boolean(member) && member.careerRole === "industrialist" && member.subOccupation !== "hauler" &&
    (member.state === undefined || member.state === "active");
}

function reasonOf(hub) {
  const name = hub.stationName || String(hub.stationID);
  return hub.manufacturing ? `Builds at ${name}` : `Researches at ${name}`;
}

// How many builders each hub takes: [{ hub, quota }].
function quotasOf(hubs, work, count) {
  const loaded = hubs.filter((hub) => (Number(work[hub.stationID]) || 0) > 0);
  if (!loaded.length) return null;
  const weight = (hub) => Number(work[hub.stationID]) || 0;
  // Fewer builders than hubs with work: the busiest hubs get one each.
  if (count <= loaded.length) {
    const busiest = [...loaded].sort((a, b) => (weight(b) - weight(a)) || (hubs.indexOf(a) - hubs.indexOf(b))).slice(0, count);
    return loaded.map((hub) => ({ hub, quota: busiest.includes(hub) ? 1 : 0 }));
  }
  const rows = loaded.map((hub) => ({ hub, quota: 1 }));
  const left = count - loaded.length;
  const total = loaded.reduce((sum, hub) => sum + weight(hub), 0);
  const exact = loaded.map((hub) => (left * weight(hub)) / total);
  rows.forEach((row, index) => {
    row.quota += Math.floor(exact[index]);
  });
  let spare = count - rows.reduce((sum, row) => sum + row.quota, 0);
  const order = rows.map((row, index) => ({ row, fraction: exact[index] - Math.floor(exact[index]) }))
    .sort((a, b) => (b.fraction - a.fraction) || (weight(b.row.hub) - weight(a.row.hub)) || (hubs.indexOf(a.row.hub) - hubs.indexOf(b.row.hub)));
  for (const entry of order) {
    if (spare <= 0) break;
    entry.row.quota += 1;
    spare -= 1;
  }
  return rows;
}

// The minimums the hubs actually carry, smallest target first: [{ hub, wanted }].
function minimumsOf(hubs, minimums) {
  if (!minimums || typeof minimums !== "object") return [];
  const byStation = new Map(hubs.map((hub) => [toId(hub.stationID), hub]));
  const out = [];
  for (const [stationID, value] of Object.entries(minimums)) {
    const hub = byStation.get(toId(stationID));
    const wanted = Math.trunc(Number(value) || 0);
    if (hub && wanted > 0) out.push({ hub, wanted });
  }
  return out.sort((a, b) => (a.wanted - b.wanted) || (toId(a.hub.stationID) - toId(b.hub.stationID)));
}

function placeBuilders(input = {}) {
  const hubs = Array.isArray(input.hubs) ? input.hubs.filter((hub) => toId(hub.stationID)) : [];
  const members = Array.isArray(input.members) ? input.members : [];
  const work = input.work && typeof input.work === "object" ? input.work : {};
  const previous = input.previous && typeof input.previous === "object" ? input.previous : {};
  const onOp = typeof input.onOp === "function" ? input.onOp : () => false;
  const minimums = minimumsOf(hubs, input.minimums);
  if (!hubs.some((hub) => !hub.isHQ)) return {};
  const hubOfStation = new Map(hubs.map((hub) => [toId(hub.stationID), hub]));
  const builders = members.filter(isBuilder).sort((a, b) => toId(a.characterID) - toId(b.characterID));
  const assignments = {};
  const give = (member, hub) => {
    assignments[toId(member.characterID)] = {
      stationID: toId(hub.stationID),
      solarSystemID: toId(hub.solarSystemID),
      stationName: hub.stationName || null,
      reason: reasonOf(hub),
      careerRole: "industrialist",
      builder: true,
    };
  };
  const keptHubOf = (member) => {
    const kept = previous[toId(member.characterID)];
    return kept && kept.builder ? hubOfStation.get(toId(kept.stationID)) : null;
  };
  // Where a builder lives today: its hub, else where it lives when that is a hub.
  const liveHubOf = (member) => keptHubOf(member) || hubOfStation.get(toId(member.homeStationID)) || null;
  // The builders a minimum puts at its hub, smallest target first, and those
  // already there first. A held builder keeps its hub and fills no other.
  const at = new Map();
  const pinned = new Set();
  if (minimums.length) {
    const heldAt = new Map();
    for (const member of builders) {
      const hub = keptHubOf(member);
      if (hub && onOp(member)) heldAt.set(toId(hub.stationID), (heldAt.get(toId(hub.stationID)) || 0) + 1);
    }
    const here = (member, hub) => {
      const home = liveHubOf(member);
      return Boolean(home) && toId(home.stationID) === toId(hub.stationID);
    };
    for (const { hub, wanted } of minimums) {
      let need = wanted - (at.get(toId(hub.stationID)) || 0) - (heldAt.get(toId(hub.stationID)) || 0);
      if (need <= 0) continue;
      const eligible = builders.filter((member) => !pinned.has(toId(member.characterID)) && !(keptHubOf(member) && onOp(member)))
        .sort((a, b) => (Number(here(b, hub)) - Number(here(a, hub))) || (toId(a.characterID) - toId(b.characterID)));
      for (const member of eligible) {
        if (need <= 0) break;
        give(member, hub);
        pinned.add(toId(member.characterID));
        at.set(toId(hub.stationID), (at.get(toId(hub.stationID)) || 0) + 1);
        need -= 1;
      }
    }
  }
  const quotas = quotasOf(hubs, work, builders.length);
  if (!quotas) {
    for (const member of builders) {
      if (pinned.has(toId(member.characterID))) continue;
      const kept = previous[toId(member.characterID)];
      const home = hubOfStation.get(toId(kept && kept.builder ? kept.stationID : member.homeStationID));
      give(member, home || hubs[0]);
    }
    return assignments;
  }
  const room = new Map(quotas.map((row) => [toId(row.hub.stationID), row.quota]));
  for (const [stationID, count] of at) {
    if (room.has(stationID)) room.set(stationID, room.get(stationID) - count);
  }
  const unplaced = [];
  for (const member of builders) {
    if (pinned.has(toId(member.characterID))) continue;
    const kept = previous[toId(member.characterID)];
    const hub = kept && kept.builder ? hubOfStation.get(toId(kept.stationID)) : null;
    if (onOp(member) && hub) {
      give(member, hub);
      if (room.has(toId(hub.stationID))) room.set(toId(hub.stationID), room.get(toId(hub.stationID)) - 1);
      continue;
    }
    if (hub && (room.get(toId(hub.stationID)) || 0) > 0) {
      give(member, hub);
      room.set(toId(hub.stationID), room.get(toId(hub.stationID)) - 1);
    } else {
      unplaced.push(member);
    }
  }
  for (const member of unplaced) {
    const row = quotas.find((entry) => (room.get(toId(entry.hub.stationID)) || 0) > 0);
    const hub = row ? row.hub : quotas[0].hub;
    give(member, hub);
    if (row) room.set(toId(hub.stationID), room.get(toId(hub.stationID)) - 1);
  }
  return assignments;
}

module.exports = { isBuilder, placeBuilders };
