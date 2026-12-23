"use strict";

// Corp combat missions v1 (b34): what the sim's combatMissions dependency reads from the world. Engine reads are
// injected so a test needs no world. The agent index is the luMissions one (one Map pass over the static agent
// table, built once); the pay table is the owner-approved luMissions combat catalog.

const { AGENT_RANGE_MAX, DEFAULTS, agentRangeFor } = require("../playerCorpCombatMissions");

// The luMissions combat generator's own level bands (luMissionsCombatHighSecMaxLevel / LowSecMinLevel defaults).
const HIGHSEC_MAX_LEVEL = 4;

// Item 87 Q5: the radius of the member's own operation center (the Centers page SetCenter radius field, 0-5).
// The member's base comes from basePlacement.baseOf (saved base, else the HQ); the center is matched by its
// stationID, then the HQ center. Null when no center can say, so the caller falls back to the retired alias.
function centerRadiusOf({ centers, basePlacement }, member) {
  const corporationID = Number(member && member.corporationID) || 0;
  if (!corporationID || !centers || typeof centers.of !== "function") return null;
  let base = null;
  if (basePlacement && typeof basePlacement.baseOf === "function") {
    try {
      base = basePlacement.baseOf(member);
    } catch (_) {
      base = null;
    }
  }
  if (!base && Number(member && member.homeStationID)) base = { stationID: Number(member.homeStationID) };
  const stationID = Number(base && base.stationID) || 0;
  let view = null;
  try {
    view = centers.of(corporationID);
  } catch (_) {
    view = null;
  }
  const list = (view && Array.isArray(view.centers) && view.centers) || [];
  const center = (stationID && list.find((entry) => Number(entry && entry.stationID) === stationID))
    || list.find((entry) => entry && entry.isHQ === true) || null;
  const radius = center ? Number(center.radius) : NaN;
  return Number.isInteger(radius) && radius >= 0 && radius <= AGENT_RANGE_MAX ? radius : null;
}

function buildCombatMissionDeps({ enabled, settings, agentIndex, systemsWithin, isOrdinarySecurityAgent = () => true, getAgentByID,
  payTable, techLevelOf, adjustLp, centers = null, basePlacement = null, log = null,
  computeCorporationTax = null, isNpcCorporationID = () => false, adjustCorpLp = null }) {
  let bySystem = null;
  const pendingLp = { count: 0, loggedAt: -Infinity };
  function systemMap() {
    if (bySystem) return bySystem;
    const next = new Map();
    agentIndex.forEach((entry) => {
      if (entry.kind !== "encounter" || !entry.pirateKey || !(entry.level >= 1 && entry.level <= 5)) return;
      if (entry.band === "highsec" && entry.level > HIGHSEC_MAX_LEVEL) return;
      if (entry.band !== "highsec" && entry.band !== "lowsec") return;
      if (!next.has(entry.solarSystemID)) next.set(entry.solarSystemID, []);
      next.get(entry.solarSystemID).push(entry);
    });
    bySystem = next;
    return next;
  }

  return Object.freeze({
    enabled: () => enabled() === true,
    // The retired 0-10 CEO setting, still shown (an alias of the center radius below).
    settingsOf: (corporationID) => settings.of(corporationID),
    // Item 87 Q5: the effective agent range for this member - its Center Radius when a center says, else the
    // alias (default 5). The window planner passes this to candidates()/chooseAgent() instead of settings.rangeJumps.
    rangeFor: (member) => agentRangeFor({
      centerRadius: centerRadiusOf({ centers, basePlacement }, member),
      aliasRangeJumps: settings.of(Number(member && member.corporationID) || 0).rangeJumps,
    }),
    centerRadiusOf: (member) => centerRadiusOf({ centers, basePlacement }, member),
    // The ordinary Security agents of the combat bands in the base system and up to rangeJumps jumps out, and each
    // system's distance: what playerCorpCombatMissions.chooseAgent reads.
    candidates(systemID, rangeJumps = DEFAULTS.rangeJumps) {
      const home = Math.trunc(Number(systemID)) || 0;
      const jumpsBySystem = new Map();
      const agents = [];
      if (!home) return { agents, jumpsBySystem };
      const map = systemMap();
      const systems = [{ systemID: home, jumps: 0 }, ...(rangeJumps > 0 ? systemsWithin(home, rangeJumps) : [])];
      for (const system of systems) {
        jumpsBySystem.set(system.systemID, system.jumps);
        for (const entry of map.get(system.systemID) || []) {
          const record = getAgentByID(entry.agentID);
          if (record && isOrdinarySecurityAgent(record)) agents.push(entry);
        }
      }
      return { agents, jumpsBySystem };
    },
    // Item 87 lane C: the mission flight's intent (where the pilot docks to accept/deliver) from the agent record:
    // { agentID, agentSystemID, agentStationID } or null when the record cannot say. The catalog's agent entries
    // carry solarSystemID; the record carries stationID.
    missionIntentFor: (agentID) => {
      let record = null;
      try {
        record = getAgentByID(Number(agentID) || 0) || null;
      } catch (_) {
        record = null;
      }
      const systemID = Number(record && record.solarSystemID) || 0;
      const stationID = Number(record && record.stationID) || 0;
      return systemID > 0 && stationID > 0
        ? { agentID: Number(agentID) || 0, agentSystemID: systemID, agentStationID: stationID }
        : null;
    },
    // The catalog's pay by level: { isk, baseLP, ... }.
    payTable: () => payTable(),
    isT2: (hullTypeID) => techLevelOf(hullTypeID) >= 2,
    // Idempotent by key: a retry after an ambiguous write credits once.
    postLp({ characterID, issuerCorporationID, lp, key }) {
      const result = adjustLp(characterID, issuerCorporationID, lp, { changeType: "mission_reward", idempotencyKey: key });
      if (result && result.pending === true) {
        // X1-a: the bounded fence is still pending - the credit is queued, the same key retried finds its receipt. Not a refusal: counted, one INFO a minute.
        pendingLp.count += 1;
        const nowMs = Date.now();
        if (log && log.info && nowMs - pendingLp.loggedAt >= 60000) {
          pendingLp.loggedAt = nowMs;
          log.info(`[combatMissions] LP credits waiting for the persistence worker: ${pendingLp.count} so far (retried with the same key, never credited twice)`);
        }
      } else if ((!result || result.success !== true) && result?.errorMsg !== "IDEMPOTENCY_KEY_REUSED" && log) log.warn(`[combatMissions] LP ${key} refused: ${result && result.errorMsg}`);
      return result;
    },
    ...(computeCorporationTax && adjustCorpLp ? {
      // The stock corporation LP tax (its rounding, its rule for NPC corps) on a mission's LP. The rate is read from the
      // corporation record the caller holds: members are synthetic, so stock's per-character profile does not find them.
      lpTax(corporationID, corporation, lp) {
        const rate = Math.max(0, Math.min(1, Number(corporation && corporation.loyaltyPointTaxRate) || 0));
        const profile = { corporationID, isNPC: isNpcCorporationID(corporationID) === true, loyaltyPointTaxRate: rate };
        return { ...computeCorporationTax(profile, "LP", lp), rate };
      },
      // The corp's share into the corp LP wallet, once by key.
      postCorpLp({ corporationID, issuerCorporationID, lp, key }) {
        return adjustCorpLp(corporationID, issuerCorporationID, lp, { reason: "mission_reward_corporation_tax", idempotencyKey: key });
      },
    } : {}),
    pendingLpCount: () => pendingLp.count,
  });
}

module.exports = { buildCombatMissionDeps, centerRadiusOf, HIGHSEC_MAX_LEVEL };
