"use strict";

// b33 corp mining in view: who is mining where right now, as op-shaped records
// for the op squads (playerCorpOpSquads deps.idle), and what each member did
// on grid in its open window (on-grid time and ore, memory only).
//
// A window (15 to 30 minutes) is settled after it ran, so the belt shown is predicted: the
// belt of the member's last closed ore-mining window. The settle takes the
// member's on-grid time and ore (take) and passes the belt to the plan, so
// what the player saw is where the ore is credited. Nothing here writes a row:
// the numbers reach the saved window at settle. A crash loses at most the
// unsettled visit (its time then counts as virtual).

const POLL_GAP_CAP_MS = 15 * 1000;
const REFRESH_MS = 60 * 1000;

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function createIdlePresence(deps = {}) {
  const { store, getScene } = deps;
  for (const [name, value] of Object.entries({ store, getScene })) {
    if (!value) throw new TypeError(`createIdlePresence requires ${name}`);
  }
  const enabledFn = typeof deps.enabled === "function" ? deps.enabled : () => true;
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  let releaseFn = null;
  // (characterID) -> whether the member's idle hull flies right now. Without
  // it (tests) any member in an observed system counts.
  let liveFn = null;
  // (characterID, systemID) -> whether the member is sheltering under danger
  // in THAT system (b33/73): the hiding time still counts as on-grid time,
  // with no ore. Other systems are unaffected (hidden only where it fled from).
  const heldFn = typeof deps.held === "function" ? deps.held : null;
  let wakeFn = typeof deps.wake === "function" ? deps.wake : () => {};

  // characterID -> { serial, ms, ore: Map(typeID -> units) }
  const onGrid = new Map();
  let candidates = [];
  let refreshedAtMs = 0;
  let dirty = true;
  let lastAccrueMs = 0;

  const enabled = () => Boolean(enabledFn());

  function refresh(nowMs) {
    if (!dirty && nowMs - refreshedAtMs < REFRESH_MS) return;
    dirty = false;
    refreshedAtMs = nowMs;
    const found = [];
    for (const member of store.listMembers({})) {
      if (!member || member.state !== "active") continue;
      const characterID = toPositiveInt(member.characterID, 0);
      const row = characterID ? store.getSimulation(characterID) : null;
      if (!row || row.pending || row.hold || row.op) continue;
      const last = row.lastWindow;
      if (!last || last.activity !== "mining" || last.lost || last.siteID) continue;
      const systemID = toPositiveInt(last.systemID, 0);
      const beltID = toPositiveInt(last.beltID, 0);
      const shipTypeID = toPositiveInt(last.shipTypeID, 0);
      if (!systemID || !beltID || !shipTypeID) continue;
      found.push({
        characterID,
        corporationID: toPositiveInt(member.corporationID, 0),
        name: String(member.pilot && member.pilot.characterName || characterID),
        serial: toPositiveInt(row.serial, 0),
        systemID,
        beltID,
        shipTypeID,
      });
    }
    candidates = found;
  }

  // The open window's entry of a member. An entry of an older window keeps its
  // unsettled ore (it is paid once, in the next window) but not its time.
  function heldFor(characterID, serial) {
    let held = onGrid.get(characterID);
    if (!held) {
      held = { serial, ms: 0, ore: new Map() };
      onGrid.set(characterID, held);
    } else if (held.serial < serial) {
      held.serial = serial;
      held.ms = 0;
    }
    return held;
  }

  function observed(systemID) {
    const scene = getScene(systemID);
    return Boolean(scene && scene.sessions instanceof Map && scene.sessions.size > 0);
  }

  // One op-shaped record per (corp, system, belt); the squads decide, per poll,
  // whether anybody is watching. Also accrues the on-grid time of watched members.
  function listIdleOps() {
    if (!enabled()) return [];
    const nowMs = now();
    refresh(nowMs);
    const gap = lastAccrueMs ? Math.min(Math.max(0, nowMs - lastAccrueMs), POLL_GAP_CAP_MS) : 0;
    lastAccrueMs = nowMs;
    const groups = new Map();
    for (const entry of candidates) {
      // Time is counted only for a hull that flies: not for a second belt, a
      // member over the hull cap or one whose spawn failed. A member sheltering
      // from danger still spends the window on grid (hiding, no ore), so its
      // time is counted too -- else the window dice would roll ore+loss for it.
      const held = heldFn ? heldFn(entry.characterID, entry.systemID) === true : false;
      if (gap > 0 && observed(entry.systemID) && (held || !liveFn || liveFn(entry.characterID))) {
        heldFor(entry.characterID, entry.serial).ms += gap;
      }
      const key = `${entry.corporationID}-idle-${entry.systemID}`;
      if (!groups.has(key)) {
        groups.set(key, {
          opID: key,
          corporationID: entry.corporationID,
          status: "running",
          staging: { solarSystemID: entry.systemID, beltID: entry.beltID },
          squads: { miner: { squadID: "miner", order: null } },
          attendees: {},
        });
      }
      const group = groups.get(key);
      // One belt per fleet: members predicted on another belt of the system wait.
      if (group.staging.beltID !== entry.beltID) continue;
      group.attendees[entry.characterID] = {
        characterID: entry.characterID, name: entry.name, shipTypeID: entry.shipTypeID, state: "staged", squadID: "miner",
      };
    }
    return [...groups.values()];
  }

  // Ore the squads delivered, for the member's open window.
  function creditOre(corporationID, opID, byCharacter) {
    for (const [characterID, entry] of Object.entries(byCharacter || {})) {
      const id = toPositiveInt(characterID, 0);
      const known = candidates.find((candidate) => candidate.characterID === id);
      // A member dropped at a refresh while its hull still flies: credit its open entry.
      const serial = known ? known.serial : (onGrid.get(id) || {}).serial;
      if (!serial) continue;
      const held = heldFor(id, serial);
      for (const line of entry.ore || []) {
        const typeID = toPositiveInt(line.typeID, 0);
        const quantity = toPositiveInt(line.quantity, 0);
        if (typeID && quantity) held.ore.set(typeID, (held.ore.get(typeID) || 0) + quantity);
      }
    }
    return { success: true };
  }

  // A hull lost on grid: its visit's ore went with it.
  function markLost(corporationID, opID, characterID) {
    onGrid.delete(toPositiveInt(characterID, 0));
  }

  // The settle takes what the member did on grid in window `serial` (once).
  function take(characterID, serial) {
    const id = toPositiveInt(characterID, 0);
    const held = onGrid.get(id);
    const known = candidates.find((candidate) => candidate.characterID === id);
    const wanted = toPositiveInt(serial, 0);
    if (!held || held.serial > wanted) return { ms: 0, ore: [], beltID: 0, systemID: 0 };
    onGrid.delete(id);
    return {
      ms: held.serial === wanted ? Math.round(held.ms) : 0,
      ore: [...held.ore].map(([typeID, quantity]) => ({ typeID, quantity })).sort((left, right) => left.typeID - right.typeID),
      beltID: known ? known.beltID : 0,
      systemID: known ? known.systemID : 0,
    };
  }

  // A hold is set on the member (op call, ship kit, work trip): its idle hull
  // is virtualized and its ore credited NOW, before the op squad can spawn it,
  // and it leaves the idle list. Hook: simulation.beginHold.
  function memberHeld(characterID) {
    const id = toPositiveInt(characterID, 0);
    if (id && releaseFn) {
      try { releaseFn(id); } catch (_) { /* the poll's own checks still drop it */ }
    }
    candidates = candidates.filter((entry) => entry.characterID !== id);
    dirty = true;
  }

  // A window closed (a new prediction) or a member changed: look again.
  function windowClosed() {
    dirty = true;
    if (enabled()) wakeFn();
  }

  return Object.freeze({
    creditOre,
    enabled,
    listIdleOps,
    markLost,
    memberHeld,
    setLive(fn) { liveFn = typeof fn === "function" ? fn : null; },
    setRelease(fn) { releaseFn = typeof fn === "function" ? fn : null; },
    setWake(fn) { wakeFn = typeof fn === "function" ? fn : () => {}; },
    take,
    windowClosed,
  });
}

module.exports = { POLL_GAP_CAP_MS, REFRESH_MS, createIdlePresence };
