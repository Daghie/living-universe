"use strict";
const FACTIONS = [500010, 500011, 500012, 500019, 500020];
const RENEWAL_MS = 24 * 60 * 60_000;
// THE CLOCK. Renewal counts real (wall-clock) time since 13 Oct 2026, so time the server was off counts. Only this
// function decides. To use server online time again, return `state.onlineMs`.
const clockOf = (_state, nowMs) => nowMs;
const PREFIX = "living-universe:pirate-home:";
// 101 MN7: a native site that stays pruned/unreadable this long (in this process) will not come back; the deposit is
// settled like a mined-out one (ordinary 24 h renewal) instead of showing NATIVE_SITE_UNAVAILABLE for the world's life.
const UNAVAILABLE_GRACE_MS = 10 * 60_000;
// Scanner/overlay names; swap IDs here to rename home deposits. Build 3396210:
// "Veldspar Deposit" / "Small Omber Deposit"; no client messages include "Home".
const DUNGEON_NAME_IDS = Object.freeze({ Veldspar: 710483, Omber: 112344 });
const SITE_ID_BASE = 9_700_000_000;

function template(templateID, resolve) {
  const name = String(templateID).startsWith(PREFIX) ? String(templateID).slice(PREFIX.length) : "";
  if (!["Veldspar", "Omber"].includes(name)) return null;
  const ore = resolve(name);
  if (!ore?.typeID || !(ore.volume > 0)) throw Error(`PIRATE_HOME_ORE_UNAVAILABLE:${name}`);
  const volumeM3 = name === "Veldspar" ? 20000 : 6000;
  const rocks = [{ key: templateID + ":rock", typeID: ore.typeID, oreTypeID: ore.typeID,
    kind: "ore", label: name, count: 1, quantity: Math.floor(volumeM3 / ore.volume),
    positionOffset: { x: 8000, y: 0, z: 0 } }];
  const resources = { oreTypeIDs: [ore.typeID], iceTypeIDs: [], gasTypeIDs: [], hasAnyResources: true };
  return { templateID, source: "living-universe", sourcePriority: 100,
    resolvedName: `Home ${name} Deposit`, title: `Home ${name} Deposit`, dungeonNameID: DUNGEON_NAME_IDS[name],
    siteFamily: "ore", siteKind: "anomaly", siteOrigin: "living_universe_authored",
    archetypeID: 27, entryObjectTypeID: 28356, difficulty: 1,
    rooms: [{ roomId: "entry", title: "Home Mineral Deposit", groups: [], spawnEntries: [] }],
    entryRoomKey: "room:entry", connections: [], gates: [],
    resourceComposition: resources, resourceFamily: "ore", resourceYieldKind: "ore",
    populationHints: { siteFamily: "ore", siteKind: "anomaly", encounter: null, encounters: [],
      containers: [], hazards: [], environmentProps: [], lootProfiles: [],
      completion: { mode: "resource_depletion", fallback: "extract_available_resources" },
      exactClientContent: false, resources, resourceFamily: "ore", resourceYieldKind: "ore", miningRocks: rocks,
      safeFromNpc: true, dangerousWarpIn: false },
  };
}

// Twenty-two fixed slots in LU metadata; quantities stay in the ordinary
// mining/dungeon stores. Only this online clock authorizes a new generation.
// Creation uses a stable site key, recovering a crash after dungeon commit.
function createHomeDeposits(d) {
  let previousAtMs = null, nextAtMs = 0;
  const unavailableSince = new Map(); // memory only: no save-format change; a restart restarts the grace
  function update(nowMs) {
    if (nowMs < nextAtMs) return;
    nextAtMs = nowMs + 60_000;
    const root = d.state();
    if (!root) return;
    const state = root.pirateHomeDeposits ||= { revision: 1, onlineMs: 0, deposits: {} };
    state.onlineMs += previousAtMs === null ? 0 : Math.min(60_000, Math.max(0, nowMs - previousAtMs));
    previousAtMs = nowMs;
    const missingSlots = FACTIONS.some(factionID => Array.from({ length: [500011, 500020].includes(factionID) ? 5 : 4 },
      (_, index) => `${factionID}:${index}`).some(id => !Object.hasOwn(state.deposits, id)));
    let homes;
    try { homes = missingSlots ? d.homes() : []; }
    catch (error) { state.lastError = String(error.code || error.message || error); finish(); return; }
    function checkpoint(row) {
      row.checkpointPending = true;
      const result = d.checkpoint(nowMs);
      if (result === false || result?.success === false) throw Error("PIRATE_HOME_DEPOSIT_CHECKPOINT_FAILED");
      delete row.checkpointPending;
    }
    function finish() {
      state.recordedAtMs = nowMs; state.revision++;
      // Ordinary clock/rock/error metadata joins the normal persistence batch.
      // Only custody transitions above/below require a synchronous fence.
      d.markMeta?.();
    }
    let slotsChanged = false;
    for (const factionID of FACTIONS) {
      const bases = homes.filter(row => row.factionID === factionID);
      if (!bases.length) continue;
      const count = [500011, 500020].includes(factionID) ? 5 : 4;
      for (let index = 0; index < count; index++) {
        const id = `${factionID}:${index}`;
        if (Object.hasOwn(state.deposits, id)) continue;
        const home = bases[index % bases.length], name = index === 4 ? "Omber" : "Veldspar";
        try {
          const authored = d.template(PREFIX + name), rock = authored.populationHints.miningRocks[0];
          state.deposits[id] = { depositID: id, factionID, systemID: home.systemID, stationID: home.stationID,
            siteID: SITE_ID_BASE + factionID * 10 + index, siteKey: `lu:pirate-home:${id}`,
            templateID: authored.templateID, typeID: rock.oreTypeID, volumeM3: name === "Veldspar" ? 20000 : 6000,
            originalQuantity: rock.quantity, remainingQuantity: rock.quantity, generation: 1,
            depletedAtOnlineMs: null, instanceID: null };
          slotsChanged = true;
          if (state.slotErrors) delete state.slotErrors[id];
        } catch (error) {
          (state.slotErrors ||= {})[id] = String(error.code || error.message || error);
        }
      }
    }
    // Persist the slot/generation intent before creating or replacing any site.
    try {
      if (slotsChanged || state.checkpointPending) checkpoint(state);
      state.lastError = null;
    } catch (error) {
      // #430: a pending checkpoint (bounded save wait ran out) is a wait, not an error; the next pass retries it.
      if (error.pending !== true) state.lastError = String(error.code || error.message || error);
      finish(); return;
    }
    const remainders = new Map();
    const remainingFor = row => {
      if (!remainders.has(row.systemID)) remainders.set(row.systemID, d.remaining(row.systemID));
      return remainders.get(row.systemID);
    };
    const depleted = (row, instance) => {
      row.remainingQuantity = 0; row.depletedAtOnlineMs = clockOf(state, nowMs); row.renewInMs = RENEWAL_MS;
      row.lastError = null;
      // Commit the deadline before closing the site. Recovery repeats the close
      // without moving that deadline or issuing another generation.
      checkpoint(row);
      if (instance?.lifecycleState === "active") d.complete(instance.instanceID, nowMs);
    };
    // Missing/pruned custody never authorizes replacement ore at once: the slot reports it for the grace period, then
    // settles it as depleted (one warn) so it renews through the ordinary 24 h path. Returns true when it settled.
    const unavailable = (row, instance) => {
      const since = unavailableSince.get(row.depositID) ?? nowMs;
      unavailableSince.set(row.depositID, since);
      if (nowMs - since < UNAVAILABLE_GRACE_MS) { row.lastError = "NATIVE_SITE_UNAVAILABLE"; return false; }
      unavailableSince.delete(row.depositID);
      require("../utils/logger").warn(`[LivingUniverse] Pirate home deposit ${row.depositID} (system ${row.systemID}): its native site ` +
        `was pruned or its saved rocks are missing for ${Math.round((nowMs - since) / 60_000)} min; settled as depleted, it renews in 24 h.`);
      depleted(row, instance);
      return true;
    };
    for (const [id, row] of Object.entries(state.deposits)) {
      if (!row || typeof row !== "object" || Array.isArray(row)) {
        (state.slotErrors ||= {})[id] = "INVALID_DEPOSIT_ROW";
        continue; // Corrupt custody is held for repair, never replaced by new ore.
      }
      try {
        // A failed fence retains its intent in memory. Retry it before closing,
        // creating or seeding a native site, including after an ambiguous save.
        if (row.checkpointPending) checkpoint(row);
        let instance = d.find(row.siteKey);
        if (row.depletedAtOnlineMs !== null) {
          if (instance?.lifecycleState === "active" && instance.metadata?.generation === row.generation)
            d.complete(instance.instanceID, nowMs);
          row.renewInMs = Math.max(0, row.depletedAtOnlineMs + RENEWAL_MS - clockOf(state, nowMs));
          row.lastError = null;
          if (row.renewInMs > 0) continue;
          row.generation++; row.depletedAtOnlineMs = null; row.instanceID = null;
          row.remainingQuantity = row.originalQuantity; row.entityIDs = null; row.renewInMs = 0;
          checkpoint(row);
        }
        const currentGeneration = instance?.metadata?.generation === row.generation;
        if (row.instanceID && (!currentGeneration || instance.lifecycleState !== "active")) {
          // An independently completed/pruned native site cannot authorize free
          // replacement ore. Its saved rocks must prove depletion first.
          const saved = remainingFor(row);
          if (row.entityIDs?.length && row.entityIDs.every(id => saved[id]?.siteInstanceID === row.instanceID && saved[id]?.remainingQuantity === 0)) depleted(row, instance);
          else unavailable(row, instance);
          continue;
        }
        if (!currentGeneration) {
          if (instance?.lifecycleState === "active") d.complete(instance.instanceID, nowMs);
          // 102 D1: no save here (one per site froze the server). A restart finds the site again by its fixed key.
          instance = d.create(row, nowMs);
        }
        row.instanceID = instance.instanceID; // rides the ordinary save (finish marks it)
        if (instance.lifecycleState !== "active") { depleted(row, instance); continue; }
        // Once seeded, read only the saved rocks. Rebuilding the system's full
        // anomaly geometry for each of 22 slots every minute is unnecessary.
        let freshlySeeded = null;
        if (!row.entityIDs?.length) {
          const site = d.site(row.systemID, row.instanceID);
          if (!site) throw Error(`PIRATE_HOME_SITE_UNAVAILABLE:${row.depositID}`);
          d.seed(row.systemID, site);
          row.entityIDs = site.rocks.map(rock => rock.itemID);
          freshlySeeded = new Map(site.rocks.map(rock => [rock.itemID, rock.miningRemainingQuantity]));
        }
        const saved = remainingFor(row);
        if (row.entityIDs.some(id => saved[id]?.siteInstanceID !== row.instanceID && !freshlySeeded?.has(id))) {
          unavailable(row, instance);
          continue; // Missing custody never authorizes replenishment.
        }
        row.lastError = null; unavailableSince.delete(row.depositID);
        row.remainingQuantity = row.entityIDs.reduce((sum, id) => sum + Math.max(0, Number(
          saved[id]?.siteInstanceID === row.instanceID ? saved[id].remainingQuantity : freshlySeeded.get(id)) || 0), 0);
        if (!row.remainingQuantity) depleted(row, instance);
      } catch (error) {
        if (error.pending !== true) row.lastError = String(error.code || error.message || error); // #430: a wait
      }
    }
    finish();
  }
  function systems(typeID) {
    const state = d.state()?.pirateHomeDeposits;
    if (state?.checkpointPending) return [];
    return [...new Set(Object.values(state?.deposits || {})
      .filter(row => row && row.typeID === typeID && row.instanceID && !row.checkpointPending && !row.lastError && row.remainingQuantity > 0 && row.depletedAtOnlineMs === null)
      .map(row => row.systemID))];
  }
  return { update, systems };
}

module.exports = { createHomeDeposits, template, PREFIX, RENEWAL_MS, FACTIONS, clockOf };
