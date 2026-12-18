"use strict";
const path = require("path");
const { createExpeditions, orderFilled, isRequestMiner } = require(path.join(__dirname, "livingLowsecExpeditions"));
const permission = require(path.join(__dirname, "livingLowsecExpeditionPermission"));
const corridors = require(path.join(__dirname, "livingLowsecCorridors"));
const territories = require(path.join(__dirname, "livingTerritories"));
const tickProfiler = require(path.join(__dirname, "../../tickProfiler"));
const log = require(path.join(__dirname, "../../../utils/logger"));
const { performance } = require("perf_hooks");

// b30 item 1 step 0 (measure only): at 10k single mine calls took 250-634 ms and the logs could not
// say which part. The parts of one mine call are tick-profile sections (EVEJS_TICK_PROFILE=1); a call
// of SLOW_MINE_WARN_MS or more is a WARN line naming flight, branch and part ms; the slowest call of
// each minute is an info line (under the tick profile, or when it was slow). Memory only; no behaviour change.
const SLOW_MINE_WARN_MS = 100, SLOW_MINE_LOG_MS = 50, SLOW_MINE_WARN_GAP_MS = 10_000;
let activeMineCall = null;
function mt(part, fn) {
  const call = activeMineCall, startedAt = performance.now();
  try {
    return tickProfiler.section(`livingUniverse.expeditions.mine.${part}`, fn);
  } finally {
    // Inclusive ms per part (continue can run inside materialized).
    if (call) call.parts[part] = (call.parts[part] || 0) + performance.now() - startedAt;
  }
}
const roundMs = ms => Math.round(ms * 10) / 10;

function createPirateSupplyTargets(d) {
  // Native refining vectors depend on static reference data and the effective
  // yield, not on stock or permissions. Keep this small cache in the adapter;
  // the planner still reads current yield, custody and rights every dispatch.
  let yieldService;
  const yieldCache = new Map();
  function portion(typeID, _stationID, efficiency) {
    const service = d.reprocessing?.();
    if (service !== yieldService) { yieldService = service; yieldCache.clear(); }
    const key = `${typeID}:${efficiency}`;
    if (!yieldCache.has(key)) {
      if (yieldCache.size >= 256) yieldCache.delete(yieldCache.keys().next().value);
      yieldCache.set(key, require("./livingEconomyReprocessing").describeOrePortion(service, typeID, efficiency));
    }
    return yieldCache.get(key);
  }
  return require("../../../_secondary/pirateMiningSupply").createMiningSupply({
      shortfalls: () => (d.supplyShortfalls?.() || []).map(row => row.reservePolicyRevision && row.mineralTypeID
        ? { ...row, oreTypeID: 0, shortfall: row.mineralShortfall } : row),
      ores: require("./livingEconomyReprocessing").listOreGoods(),
      spawnable: typeID => require("../../../services/mining/lowsecResourcePolicy").isSpawnableOre(typeID),
      unavailable: d.unavailable,
      hasSource: d.hasSource,
      efficiency: stationID => d.efficiency?.(stationID) ?? 0.5,
      portion,
      systemsIn: systemIDs => {
        const intelligence = require("../../../services/mining/miningResourceIntelligence").getDefaultResourceIntelligenceService();
        // Injected authorities may expose the original interface only. Its
        // global candidates retain the same downstream lawful-system filter.
        const candidates = intelligence.createCandidateView?.(systemIDs) ||
          (typeID => intelligence.effectiveSystemsForAsteroidType(typeID));
        return typeID => [...new Set([...candidates(typeID), ...(d.homeDepositSystems?.(typeID) || [])])];
      },
      systems: typeID => [...new Set([
        ...require("../../../services/mining/miningResourceIntelligence").getDefaultResourceIntelligenceService()
          .effectiveSystemsForAsteroidType(typeID), ...(d.homeDepositSystems?.(typeID) || []),
      ])],
      corridor: factionID => corridors.forWorld(d.world).corridors.find(c => c.pirateFactionID === factionID),
      paths: (miner, corridor) => {
        const authority = corridors.forWorld(d.world);
        const reach = require("./territoryReach");
        // The existing moon convoy commute allows low/null transit. Mining
        // destinations remain restricted to this faction's admitted corridor.
        return reach.paths(reach.reach(authority.graph, [miner.currentSystemID],
          id => !authority.excludes(id) && ["nullsec", "lowsec"].includes(authority.classify(id)), corridor.limits.maxStagingJumps));
      },
  });
}

function createExpeditionRuntime(d) {
  const deposits = d.checkpoint ? require("../../../_secondary/pirateHomeDepositRuntime").createRuntime(d) : null;
  if (deposits) d = { ...d, homeDepositSystems: deposits.systems };
  // Curse's public ore anomalies (2a: they exist; nothing here makes miners choose them yet).
  const curseSites = d.checkpoint ? require("../../../_secondary/curseMiningSiteRuntime").createRuntime(d) : null;
  // Failed surveys are local dispatch hints, never ore custody. A five-minute
  // retry and 256-entry ceiling let the next nearest source enter the bounded
  // queue without permanently hiding a renewed site or accumulating history.
  const unavailableSources = new Map();
  d = { ...d, unavailable: (typeID, systemID, nowMs) =>
    (unavailableSources.get(`${typeID}:${systemID}`) || 0) > nowMs };
  let dispatchAtMs = 0;
  let pirateSources = null;
  const unavailable = (typeID, systemID) => {
    const key = `${typeID}:${systemID}`;
    if (!unavailableSources.has(key) && unavailableSources.size >= 256)
      unavailableSources.delete(unavailableSources.keys().next().value);
    unavailableSources.set(key, dispatchAtMs + 5 * 60_000);
  };
  function site(systemID, typeID, seed = true, selection = null) {
    const anomaly = require(path.join(__dirname, "../../../services/mining/lowsecAnomalyResources"));
    const anomalies = anomaly.list(systemID, typeID, { includeOre: true }).filter(row =>
      selection?.homeBackup === undefined ||
      require("../../../_secondary/pirateMiningSources").isHomeBackup(row) === selection.homeBackup);
    const moon = anomalies.find(row => !selection || selection.pass.canUse({ systemID,
      instanceID: row.instanceID, anchorID: Number(row.anchor.itemID) }, selection.miner, true));
    if (!moon && anomalies.length && selection) selection.reason = "occupied";
    if (moon) {
      if (selection && !selection.pass.canUse({ systemID, instanceID: moon.instanceID,
        anchorID: Number(moon.anchor.itemID) }, selection.miner, true)) {
        selection.reason = "occupied"; return null;
      }
      if (seed) anomaly.seed(systemID, moon);
      return { systemID, anchorID: Number(moon.anchor.itemID), dutyAnchorID: Number(moon.anchor.itemID),
        instanceID: moon.instanceID, entityIDs: moon.rocks.map(r => r.itemID), position: { ...moon.anchor.position },
        resourceFamily: "ore", kind: "duty", systemIDs: [systemID] };
    }
    const moonOre = require("../../../_secondary/moonBeltPolicy").ore(typeID);
    if (selection && !moonOre) {
      const selected = selection.pass.select(selection.miner,
        { systemID, resourceFamily: "ore", yieldTypeIDs: [typeID] }, selection.nowMs,
        { first: true, pirate: true });
      selection.reason = selected.reason;
      const belt = selected.belt;
      return belt?.position ? { systemID, anchorID: Number(belt.itemID), dutyAnchorID: Number(belt.itemID),
        position: { ...belt.position }, resourceFamily: "ore", kind: "duty", systemIDs: [systemID] } : null;
    }
    const offGrid = d.offGrid();
    const query = { systemID, yieldTypeIDs: [typeID], seedBaselines: false };
    let rocks = offGrid.listOffGridMineables(query);
    if (seed && !rocks.length) {
      // An enriched system need not put every ore in its first belt. Seed
      // candidates until the requested ore exists, retaining saved depletion.
      // A previously seeded source needs no new belt build. This dispatch-local
      // read retains moon availability/renewal checks and never caches a miss.
      for (const belt of d.world.getAsteroidBeltsForSystem(systemID)) {
        if (moonOre && !require("../../../_secondary/moonBeltPolicy").occupied(Number(belt.itemID),
          require("../../../services/mining/lowsecResourcePolicy").resolveSystemResourceBand(systemID))) continue;
        if (offGrid.listOffGridMineables({ systemID, beltID: belt.itemID, yieldTypeIDs: [typeID] }).length) break;
      }
      rocks = offGrid.listOffGridMineables(query);
    }
    for (const rock of rocks) {
      const belt = d.world.getAsteroidBeltsForSystem(systemID).find(b => Number(b.itemID) === rock.beltID);
      const entity = d.runtime().scenes.get(systemID)?.getEntityByID(rock.entityID);
      const anchor = belt || entity;
      if (!anchor?.position) continue;
      if (selection && !selection.pass.canUse({ systemID, dutyAnchorID: rock.beltID,
        anchorID: Number(anchor.itemID) }, selection.miner, true)) {
        selection.reason = "occupied"; continue;
      }
      return { systemID, anchorID: Number(anchor.itemID), dutyAnchorID: rock.beltID,
        entityIDs: belt && !moonOre ? null : rocks.filter(row => row.beltID === rock.beltID).map(row => row.entityID), position: { ...anchor.position },
        resourceFamily: "ore", kind: "duty", systemIDs: [systemID] };
    }
    if (!seed) {
      const belt = d.world.getAsteroidBeltsForSystem(systemID)[0];
      const policy = require(path.join(__dirname, "../../../services/mining/lowsecResourcePolicy"));
      if (moonOre) {
        const band = policy.resolveSystemResourceBand(systemID);
        const mining = require("../../../services/mining/miningRuntimeState");
        const candidate = d.world.getAsteroidBeltsForSystem(systemID).find(row => {
          if (!policy.moonBelts.occupied(Number(row.itemID), band)) return false;
          const saved = mining.readMoonBeltSlot(systemID, row.itemID);
          // Advertise only a fresh, interrupted or due generation. A survey
          // creates no baselines; the supplied miner/escort claim prepares it.
          const generation = !saved ? 1 : saved.phase === "preparing" ? saved.generation
            : mining.isMoonBeltRenewalDue(systemID, row.itemID) ? saved.generation + 1 : 0;
          return generation > 0 && policy.moonBelts.definitions(row, band, generation)
            .some(rock => rock.typeID === Number(typeID));
        });
        if (candidate) return { systemID, dutyAnchorID: candidate.itemID };
      } else if (belt && policy.familyForTypeID(typeID)) return { systemID, dutyAnchorID: belt.itemID };
    }
    return null;
  }

  function route(flight, selected) {
    return { ...selected, stationID: flight.lowsecExpedition.homeStationID,
      station: d.world.getStationByID(flight.lowsecExpedition.homeStationID),
      yieldTypeIDs: flight.lowsecExpedition.typeID ? [flight.lowsecExpedition.typeID] : undefined,
      // Native belts lose their rows at each server start and must rebuild here; instanced sites stay finite (LU Mining, 3 Nov).
      seedBaselines: !selected.instanceID };
  }
  // Ordinary ore stays corridor-admitted; moon candidates use all approved bands.
  // Both static indexes are built once and cached by their owners.
  let admitted = null;
  function systemsForOre(typeID) {
    admitted ||= new Set(corridors.forWorld(d.world).admittedSystemIDs());
    const intelligence = require(path.join(__dirname, "../../../services/mining/miningResourceIntelligence"))
      .getDefaultResourceIntelligenceService();
    return intelligence.effectiveSystemsForAsteroidType(typeID).filter(id =>
      require("../../../_secondary/moonBeltPolicy").ore(typeID) || admitted.has(Number(id)));
  }
  const operations = createExpeditions({ ...d, site, systemsForOre,
    meetingGraph: () => corridors.forWorld(d.world).graph,
    meetingMode: typeID => require("../../../_secondary/moonBeltPolicy").ore(typeID) ? "moon" : "ore",
    meetingAllowed(factionID, systemID, typeID) {
      const authority = corridors.forWorld(d.world), band = authority.classify(systemID);
      if (authority.excludes(systemID)) return false;
      return band === "highsec" ? require("./livingEmpireTerritory").forWorld(d.world).permits(factionID, systemID)
        : band === "lowsec" || band === "nullsec" && Boolean(require("../../../_secondary/moonBeltPolicy").ore(typeID));
    },
    meetingPoint(miner, systemIDs) {
      const anchor = systemIDs.length > 1 ? d.world.getStargatesForSystem(miner.currentSystemID)
        .find(gate => Number(gate.destinationSolarSystemID) === Number(systemIDs[1]))
        : d.world.getStationByID(miner.operationalBaseStationID);
      return anchor?.position ? { systemID: miner.currentSystemID, anchorID: Number(anchor.itemID) } : null;
    },
    beginMining(flight, selected, now) { d.ensureManifest(flight, route(flight, selected), now); },
    // b30 item 1: the instance IDs mineCall() below treats as live, for the expedition gate's shared look.
    liveSiteInstances(systemID, typeID) {
      return require(path.join(__dirname, "../../../services/mining/lowsecAnomalyResources"))
        .list(systemID, typeID, { includeOre: true }).map(s => s.instanceID);
    },
    mine(flight, selected, now, done, context = {}) {
      const startedAt = performance.now(), call = { branch: "wait", parts: {} };
      activeMineCall = call;
      try {
        return mineCall(flight, selected, now, done, context, call);
      } finally {
        activeMineCall = null;
        noteMineCall(flight, selected, call, performance.now() - startedAt, now);
      }
    },
  });
  function mineCall(flight, selected, now, done, context, call) {
      const duty = mt("route", () => route(flight, selected));
      const expired = selected.instanceID && mt("siteCheck", () => !require(path.join(__dirname, "../../../services/mining/lowsecAnomalyResources"))
        .list(selected.systemID, flight.lowsecExpedition.typeID, { includeOre: true })
        .some(s => s.instanceID === selected.instanceID));
      if (expired) {
        done = true;
      }
      if (flight.materialized) return mt("materialized", () => {
        call.branch = "materialized";
        if (!flight.miningFleetID) d.register(flight, duty, now);
        // #330 switch B: holding the ordered units ends the work like a full hold.
        done ||= d.nativeReady?.(flight) === true || orderFilled(d, flight);
        d.captureCargo(flight, duty, now, done);
        if (!done) return false;
        d.captureHulls(flight);
        if (!context.returning && !orderFilled(d, flight) && continueMining(flight, duty, now, call)) return false;
        d.stopMining(flight);
        return true;
      });
      if (!done) { context.unchanged = true; return false; }   // T3d v3: nothing written (caller skips its mark)
      // A frozen settlement still owns the ore mined before the site expired (#330).
      if (expired && !flight.miningManifest?.pendingVirtualMining) {
        call.branch = "expired";
        flight.miningManifest.completedAtMs ||= now;
        flight.miningManifest.lastError = "SITE_EXPIRED_OR_DEPLETED";
        d.mark(flight);
        return context.returning || orderFilled(d, flight) || !continueMining(flight, duty, now, call);
      }
      call.branch = "virtual";
      if (!mt("virtual", () => d.mineVirtual(flight, duty, now))) return false;
      return context.returning || orderFilled(d, flight) || !continueMining(flight, duty, now, call);
  }
  function continueMining(flight, duty, now, call) {
    call.continued = true;
    return mt("continue", () => d.continueMining?.(flight, duty, now));
  }
  let mineWindow = { startedAtMs: 0, calls: 0, totalMs: 0, slowest: null }, lastWarnAtMs = -Infinity;
  function noteMineCall(flight, selected, call, ms, now) {
    if (now - mineWindow.startedAtMs >= 60_000) {
      const { calls, totalMs, slowest } = mineWindow;
      if (slowest && (slowest.ms >= SLOW_MINE_LOG_MS || tickProfiler.isEnabled())) {
        log.info(`[LowsecMine] last minute: calls=${calls} totalMs=${totalMs.toFixed(1)} slowest=${JSON.stringify(slowest)}`);
      }
      mineWindow = { startedAtMs: now, calls: 0, totalMs: 0, slowest: null };
    }
    mineWindow.calls += 1; mineWindow.totalMs += ms;
    if (mineWindow.slowest && ms <= mineWindow.slowest.ms && ms < SLOW_MINE_WARN_MS) return;
    const record = { flightID: flight.flightID, branch: call.branch, continued: Boolean(call.continued), ms: roundMs(ms),
      parts: Object.fromEntries(Object.entries(call.parts).map(([part, partMs]) => [part, roundMs(partMs)])),
      instanced: Boolean(selected.instanceID), seedBaselines: !selected.instanceID,
      systemID: selected.systemID, typeID: flight.lowsecExpedition?.typeID, atMs: now };
    if (!mineWindow.slowest || ms > mineWindow.slowest.ms) mineWindow.slowest = record;
    if (ms >= SLOW_MINE_WARN_MS && now - lastWarnAtMs >= SLOW_MINE_WARN_GAP_MS) {
      lastWarnAtMs = now;
      log.warn(`[LowsecMine] slow mine call ${record.ms} ms: ${JSON.stringify(record)}`);
    }
  }

  function listSites(typeID, corporationID) {
    if (!typeID) return [];
    const state = d.state();
    const plan = territories.forState(state);
    const miners = Object.values(state?.flights || {}).filter(f => isRequestMiner(f) &&
      (!corporationID || f.homeCorporationID === corporationID) && f.phase === "docked" && !f.missionJourney && !d.holdUnits(f));
    if (!miners.length) return [];
    const result = [];
    for (const systemID of systemsForOre(typeID)) {
      const reachable = miners.some(f => {
        const corporation = plan.corporation(f.homeCorporationID);
        return corporation?.specialty && permission.planAvoidingIncursion(d.world, corporation.factionID, f.currentSystemID, systemID, 32, typeID);
      });
      if (!reachable) continue;
      const candidate = site(systemID, typeID, false);
      if (candidate) result.push({ ...candidate, routeID: `expedition:${systemID}`, expedition: true });
    }
    return result;
  }
  const dispatchPirates = require("../../../_secondary/pirateMining").createPirateMining({ ...d,
    sliceMs: () => d.pirateMiningSliceMs?.() || 0,
    supplyTargets: createPirateSupplyTargets({ ...d,
      hasSource: (systemID, typeID, pass) => pirateSources.classify(systemID, typeID, pass) }),
    rendezvousPath(escort, miner) {
      const authority = corridors.forWorld(d.world), reach = require("./territoryReach");
      const corridor = authority.corridors.find(c => c.pirateFactionID === miner.homeFactionID);
      if (!corridor) return null;
      return reach.paths(reach.reach(authority.graph, [escort.currentSystemID],
        id => !authority.excludes(id) && ["nullsec", "lowsec"].includes(authority.classify(id)),
        corridor.limits.maxStagingJumps)).get(miner.currentSystemID) || null;
    },
    destinations(miner, moon) {
      const authority = corridors.forWorld(d.world);
      const corridor = authority.corridors.find(c => c.pirateFactionID === miner.homeFactionID);
      if (!corridor) return [];
      const allowed = new Set([...corridor.homeSystemIDs, ...corridor.admitted.map(row => row.systemID)]);
      const reach = require("./territoryReach");
      const paths = reach.paths(reach.reach(authority.graph, [miner.currentSystemID],
        id => !authority.excludes(id) && (moon
          ? ["nullsec", "lowsec"].includes(authority.classify(id)) : allowed.has(id)),
        moon ? corridor.limits.maxStagingJumps : Infinity));
      const targets = moon ? corridor.admitted.map(row => row.systemID) : corridor.homeSystemIDs;
      return targets.filter(id => paths.has(id)).map(systemID => ({ systemID, systemIDs: paths.get(systemID) }));
    },
    site(systemID, moon, typeID, selection) {
      if (typeID && !moon) {
        if (pirateSources) {
          return pirateSources.site(systemID, typeID, selection);
        }
        const selected = site(systemID, typeID, true, selection);
        if (!selected && !selection?.reason) {
          unavailable(typeID, systemID);
        }
        return selected && { ...selected, typeID };
      }
      if (moon) {
        // Old artificial sites drain first; otherwise use finite R64 belts.
        const policy = require("../../../services/mining/lowsecResourcePolicy");
        if (typeID) { const found = site(systemID, typeID, true, selection); return found && { ...found, typeID }; }
        const types = new Set(require("../../../services/mining/lowsecResourcePolicy").MOON_TYPE_IDS);
        const selected = require("../../../services/dungeon/dungeonUniverseSiteService").listLowsecMiningSites(systemID)
          .find(s => s.rocks.some(r => types.has(r.miningYieldTypeID)) && (!selection ||
            selection.pass.canUse({ systemID, instanceID: s.instanceID,
              anchorID: Number(s.anchor.itemID) }, selection.miner, true)));
        if (!selected) {
          const band = policy.resolveSystemResourceBand(systemID);
          for (const belt of d.world.getAsteroidBeltsForSystem(systemID)) {
            if (!policy.moonBelts.occupied(Number(belt.itemID), band)) continue;
            if (selection && !selection.pass.canUse({ systemID, dutyAnchorID: belt.itemID }, selection.miner, true)) {
              selection.reason = "occupied"; continue;
            }
            const rock = d.offGrid().listOffGridMineables({ systemID, beltID: Number(belt.itemID) })
              .find(row => policy.moonBelts.ore(row.yieldTypeID));
            if (!rock) continue;
            const found = site(systemID, rock.yieldTypeID, false, selection);
            if (found) return { ...found, typeID: rock.yieldTypeID };
          }
          return null;
        }
        const selectedTypeID = selected.rocks.find(r => types.has(r.miningYieldTypeID)).miningYieldTypeID;
        const found = site(systemID, selectedTypeID, true, selection);
        return found && { ...found, typeID: selectedTypeID };
      }
      const selectedBelt = selection?.pass.select(selection.miner,
        { systemID, resourceFamily: "ore" }, selection.nowMs, { first: true, pirate: true });
      if (selection) selection.reason = selectedBelt.reason;
      const belt = selection ? selectedBelt.belt : d.world.getAsteroidBeltsForSystem(systemID).find(b =>
        d.offGrid().listOffGridMineables({ systemID, beltID: Number(b.itemID) }).length);
      if (belt?.position) return { systemID, anchorID: Number(belt.itemID), dutyAnchorID: Number(belt.itemID),
        position: { ...belt.position }, resourceFamily: "ore", kind: "duty", systemIDs: [systemID] };
      const resources = require("../../../services/mining/lowsecAnomalyResources");
      const candidates = resources.list(systemID, 0, { includeOre: true });
      const selected = candidates.find(row => !selection || selection.pass.canUse({ systemID,
        instanceID: row.instanceID, anchorID: Number(row.anchor.itemID) }, selection.miner, true));
      if (!selected && candidates.length && selection) selection.reason = "occupied";
      if (!selected) return null;
      if (selection && !selection.pass.canUse({ systemID, instanceID: selected.instanceID,
        anchorID: Number(selected.anchor.itemID) }, selection.miner, true)) {
        selection.reason = "occupied"; return null;
      }
      resources.seed(systemID, selected);
      return { systemID, anchorID: Number(selected.anchor.itemID), dutyAnchorID: Number(selected.anchor.itemID),
        instanceID: selected.instanceID, entityIDs: selected.rocks.map(r => r.itemID),
        position: { ...selected.anchor.position }, resourceFamily: "ore", kind: "duty", systemIDs: [systemID] };
    },
  });
  // The pirate pass's per-call mining-source reader; a resumed slice (L14) needs the same one.
  function withPirateSources(nowMs, run) {
    dispatchAtMs = nowMs;
    {
      const resources = require("../../../services/mining/lowsecAnomalyResources");
      pirateSources = require("../../../_secondary/pirateMiningSources").createMiningSources({
        belts: systemID => d.world.getAsteroidBeltsForSystem(systemID),
        beltTypeIDs: d.ordinaryOreTypes,
        ordinaryOrePresent: d.ordinaryOrePresent,
        sites: systemID => resources.list(systemID, 0, { includeOre: true }),
        remaining: systemID => require("../../../services/mining/miningRuntimeState").readPersistedSystemEntities(systemID),
        rocks: (systemID, pass) => d.beltDispatch && pass
          ? [...pass.survey(systemID, nowMs).values()].flat()
          : d.offGrid().listOffGridMineables({ systemID, seedBaselines: false }),
        beltSite: d.beltDispatch ? (systemID, typeID, selection) => {
          if (require("../../../_secondary/moonBeltPolicy").ore(typeID)) return site(systemID, typeID, true, selection);
          // Active sites were already surveyed once by pirateSources. Use the
          // same native belt pass without asking the anomaly owner again.
          const selected = selection.pass.select(selection.miner,
            { systemID, resourceFamily: "ore", yieldTypeIDs: [typeID] }, nowMs, { first: true, pirate: true });
          selection.reason = selected.reason;
          const belt = selected.belt;
          return belt?.position ? { systemID, anchorID: Number(belt.itemID), dutyAnchorID: Number(belt.itemID),
            position: { ...belt.position }, resourceFamily: "ore", kind: "duty", systemIDs: [systemID] } : null;
        } : null,
        moonOre: typeID => require("../../../_secondary/moonBeltPolicy").ore(typeID),
        seed: resources.seed, unavailable,
      });
      try { return run(); }
      finally { pirateSources = null; }
    }
  }
  // T2: the three parts of the 15 s call, named in a tick profile; untimed, one call.
  const profile = d.profile || ((_label, run) => run());
  // T2 item C (b29 perf): the same three parts, one per host stage of a sliced pass
  // (livingModules/pirateMining.js), in this order and with this pass time.
  const pirateParts = {
    deposits(nowMs) { dispatchAtMs = nowMs; profile("pirateMining.deposits", () => deposits?.update(nowMs)); },
    curseSites(nowMs) { dispatchAtMs = nowMs; profile("pirateMining.curseSites", () => curseSites?.update(nowMs)); },
    dispatch(nowMs) {
      dispatchAtMs = nowMs;
      profile("pirateMining.dispatch", () => withPirateSources(nowMs, () => dispatchPirates(nowMs)));
    },
  };
  return { ...operations, listSites, pirateParts, dispatchPirates(nowMs) {
    // Deposit faults cannot suppress mining on other native sites. The core
    // records expected row/checkpoint faults; finally also covers an adapter fault.
    try { try { pirateParts.deposits(nowMs); } finally { pirateParts.curseSites(nowMs); } }
    finally { pirateParts.dispatch(nowMs); }
  },
  // b30: a Curse catch-up pass (one due refill, about 75 ms at 10k) every 5 s while slots are still due after
  // a long stop, asked by the 1 s slice host; a cheap check otherwise.
  curseCatchUp(nowMs) {
    if (!curseSites?.catchUpDue?.(nowMs)) return false;
    profile("pirateMining.curseSites", () => curseSites.update(nowMs));
    return true;
  },
  // L14: the next slice of a pirate pass cut by livingUniversePirateMiningSliceMs, if one is open.
  resumePirates(nowMs) {
    return dispatchPirates.pending?.() ? withPirateSources(nowMs, () => dispatchPirates.resume(nowMs)) : false;
  },
  pirateMiningMetrics: () => dispatchPirates.metrics?.() || null };
}

module.exports = { createExpeditionRuntime, createPirateSupplyTargets };
