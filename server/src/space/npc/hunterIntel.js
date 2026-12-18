"use strict";

// Sensor truth stays here. Consumers get dated reports, never a live target.
const AU = 149_597_870_700;
const SENSOR = Object.freeze({
  sightRangeMeters: 250_000,
  sightIntervalMs: 2_000,
  scanRangeMeters: 14 * AU,
  scanIntervalMs: 10_000,
  probeDurationMs: 30_000,
  probeMovementMeters: 10_000,
  preciseLifetimeMs: 10_000,
  reportLifetimeMs: 60_000,
  maxReports: 32,
  maxCandidates: 8,
  maxSamplesPerTick: 64,
});

const point = (p) => p && [p.x, p.y, p.z].every(Number.isFinite)
  ? { x: p.x, y: p.y, z: p.z } : null;
const distance = (a, b) => a && b
  ? Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z) : Infinity;
const copy = (value) => value ? JSON.parse(JSON.stringify(value)) : null;
const systemID = (scene, observer) => Number(scene.systemID || scene.solarSystemID || observer.systemID || observer.solarSystemID) || 0;
// A presence alert < a search lead that the next scan renews < a confirmed fix.
const evictionTier = (report) => report.source === "local" ? 0 : report.source === "scan" ? 1 : 2;
const characterID = (target) => Number(target.npcPilotCharacterID || target.pilotCharacterID || target.characterID || target.controllerOwnerID || target.session?.characterID || target.ownerID) || 0;

// The public warp destinations a scan can narrow a sighting to: celestials and belts, plus anomalies,
// which every pilot sees in the probe scanner and can warp to without a probe. Signatures are NOT
// here: they need a scan to resolve, and this rule invents no probes. Pure, so the hostile-wing
// player search (livingGank/playerSearch) runs exactly the hunter's own scan rule.
const PUBLIC_CANDIDATE_KINDS = Object.freeze(["station", "stargate", "planet", "moon", "asteroidBelt", "universeAnomalySite"]);
function scanCandidates(origin, targetPosition, locations, options = {}) {
  const from = point(origin), target = point(targetPosition);
  if (!from || !target) return [];
  const kinds = Array.isArray(options.kinds) && options.kinds.length ? options.kinds : PUBLIC_CANDIDATE_KINDS;
  const maxCandidates = Math.max(1, Number(options.maxCandidates) || SENSOR.maxCandidates);
  const radius = distance(from, target);
  const candidates = (locations || []).filter(location => {
    if (!location || !kinds.includes(location.kind) || !point(location.position)) return false;
    const r = distance(from, location.position);
    if (r > SENSOR.scanRangeMeters || Math.abs(r - radius) > AU) return false;
    if (r < SENSOR.sightRangeMeters || radius < SENSOR.sightRangeMeters) return true;
    const p = location.position;
    const cosine = ((p.x - from.x) * (target.x - from.x) +
      (p.y - from.y) * (target.y - from.y) + (p.z - from.z) * (target.z - from.z)) / (r * radius);
    return cosine >= Math.SQRT1_2;
  });
  // Hunters visit what is nearest to them first; the order is the searcher's, never the target's.
  if (options.order === "distance") candidates.sort((a, b) => distance(from, a.position) - distance(from, b.position));
  return candidates.slice(0, maxCandidates).map(location => ({
    id: Number(location.itemID || location.stationID) || 0,
    position: point(location.position),
    kind: String(location.kind || ""),
  }));
}

function createHunterIntel({ canSense = () => true, canHunt = () => true, onReport = () => {} } = {}) {
  const scenes = new WeakMap();
  const sensors = new WeakMap();

  function sceneState(scene) {
    let state = scenes.get(scene);
    if (!state) {
      state = { observers: new Map(), budgetAtMs: -1, samples: 0, scanQueue: [], scanOwner: null };
      scenes.set(scene, state);
    }
    return state;
  }

  function register(scene, observer, controller, now) {
    const state = sceneState(scene);
    state.observers.set(observer.itemID, { observer, controller });
    let sensor = sensors.get(controller);
    if (!sensor || sensor.scene !== scene || sensor.observer !== observer) {
      sensor = { scene, observer, nextScanAtMs: now + SENSOR.scanIntervalMs,
        iterator: null, probe: null, visited: new Map(), queued: false };
      sensors.set(controller, sensor);
      controller.hunterReports = [];
    }
    return sensor;
  }

  function observable(observer, target, now = Date.now()) {
    const until = Math.max(Number(target?.timedInvulnerabilityUntilMs) || 0,
      Number(target?.undockInvulnerabilityUntilMs) || 0);
    const timedProtection = until > 0 ? until > now :
      target?.timedInvulnerabilityActive === true || target?.undockInvulnerabilityActive === true;
    return Boolean(target && target.kind === "ship" && target.itemID !== observer.itemID &&
      point(target.position) && !target.isCloaked && !target.cloakMode && !target.cloaked &&
      target.mode !== "WARP" && !target.invulnerable &&
      !target.isInvulnerable && !timedProtection && canSense(observer, target));
  }

  function sensorsAvailable(observer) {
    return Boolean(point(observer.position) && observer.mode !== "WARP" &&
      !observer.isCloaked && !observer.cloakMode && !observer.cloaked &&
      observer.hunterSensorsDisabled !== true &&
      (observer.scanResolution === undefined || Number(observer.scanResolution) > 0));
  }

  function canSee(observer, target, now = Date.now()) {
    return sensorsAvailable(observer) && observable(observer, target, now) &&
      !(observer.bubbleID && target.bubbleID && observer.bubbleID !== target.bubbleID) &&
      distance(observer.position, target.position) <= SENSOR.sightRangeMeters;
  }

  function fresh(controller, now) {
    controller.hunterReports = (controller.hunterReports || []).filter(r => r.expiresAtMs > now);
    return controller.hunterReports;
  }

  function receive(controller, report, now) {
    const reports = fresh(controller, now);
    const old = reports.find(r => r.targetID === report.targetID);
    if (old && (old.observedAtMs > report.observedAtMs ||
      (old.source === "gate" && old.observedAtMs === report.observedAtMs && report.source !== "gate") ||
      (report.source === "local" && old.source !== "local"))) return;
    controller.hunterReports = reports.filter(r => r.targetID !== report.targetID);
    controller.hunterReports.push(copy(report));
    // Over the cap the oldest report of the lowest tier goes. One scan writes a report
    // per sensed ship, which would otherwise push the sighting it just wrote off the list.
    while (controller.hunterReports.length > SENSOR.maxReports) {
      let victim = 0;
      controller.hunterReports.forEach((r, index) => {
        if (evictionTier(r) < evictionTier(controller.hunterReports[victim])) victim = index;
      });
      controller.hunterReports.splice(victim, 1);
    }
    controller.nextThinkAtMs = Math.min(controller.nextThinkAtMs ?? now, now);
  }

  function friendly(a, b) {
    return Boolean(a === b ||
      (a.livingUniverseFlightID && a.livingUniverseFlightID === b.livingUniverseFlightID) ||
      (Number(a.corporationID) > 0 && a.corporationID === b.corporationID) ||
      (Number(a.allianceID) > 0 && a.allianceID === b.allianceID));
  }

  function publish(scene, observer, controller, report, now) {
    receive(controller, report, now);
    if (report.source === "gate") onReport(copy(report), now);
    for (const [id, member] of sceneState(scene).observers) {
      if (scene.dynamicEntities.get(id) !== member.observer) {
        sceneState(scene).observers.delete(id);
      } else if (friendly(observer, member.observer) && canSense(observer, member.observer)) {
        receive(member.controller, report, now);
      }
    }
    return copy(report);
  }

  function report(scene, observer, target, source, now, location = null) {
    return { source, observerID: observer.itemID, targetID: target.itemID,
      observerCorporationID: Number(observer.corporationID) || 0,
      observerAllianceID: Number(observer.allianceID) || 0,
      observerFlightID: observer.livingUniverseFlightID || null,
      targetActorID: target.livingUniverseActorID || null,
      targetFlightID: target.livingUniverseFlightID || null,
      targetNpcCorporationID: target.npcEntityType === "npc" || target.npcProfileID ||
        target.livingUniverseActorID ? Number(target.corporationID) || 0 : 0,
      targetCharacterID: characterID(target), systemID: systemID(scene, observer),
      observedAtMs: now, expiresAtMs: now + SENSOR.reportLifetimeMs,
      contactRevision: Number(target.hunterContactRevision) || 0,
      preciseUntilMs: location?.position ? now + SENSOR.preciseLifetimeMs : 0,
      certainty: source === "local" ? "presence" : source === "scan" ? "approximate" : "confirmed",
      ...(source !== "local" ? { typeID: target.typeID || null } : {}), location };
  }

  function sight(scene, observer, controller, target, now) {
    register(scene, observer, controller, now);
    if (!canSee(observer, target, now) || !canHunt(observer, target, now)) return null;
    const previous = fresh(controller, now).find(r => r.targetID === target.itemID);
    if (previous?.source === "sighting" && previous.observerID === observer.itemID &&
      now - previous.observedAtMs < SENSOR.sightIntervalMs) return null;
    return publish(scene, observer, controller,
      report(scene, observer, target, "sighting", now,
        { kind: "sighting", position: point(target.position) }), now);
  }

  // A coarse range/bearing sector narrows PUBLIC destinations only. It cannot
  // turn an unlisted safe spot into a celestial or expose the ship's coordinates.
  function publicCandidates(scene, observer, target) {
    return scanCandidates(observer.position, target.position, scene.staticEntities || []);
  }

  function update(scene, observer, controller, now) {
    let sensor = register(scene, observer, controller, now);
    fresh(controller, now);
    for (const [id, until] of sensor.visited) if (until <= now) sensor.visited.delete(id);
    if (!sensorsAvailable(observer)) {
      sensor.probe = null;
      sensor.iterator = null;
      sensor.nextScanAtMs = now + SENSOR.scanIntervalMs;
      return;
    }
    if (sensor.probe) {
      const p = sensor.probe;
      const target = scene.dynamicEntities.get(p.targetID);
      if (!observable(observer, target, now) || !canHunt(observer, target, now) ||
        (Number(target.hunterContactRevision) || 0) !== p.contactRevision ||
        distance(observer.position, target.position) > SENSOR.scanRangeMeters ||
        distance(p.position, target.position) > SENSOR.probeMovementMeters) {
        sensor.probe = null;
      } else if (now >= p.completesAtMs) {
        publish(scene, observer, controller, report(scene, observer, target, "probe", now,
          { kind: "private", position: point(target.position) }), now);
        sensor.probe = null;
      }
    }
    if (now < sensor.nextScanAtMs) return;
    const budget = sceneState(scene);
    if (!sensor.queued && !(budget.scanOwner === controller && budget.budgetAtMs === now)) {
      budget.scanQueue.push(controller);
      sensor.queued = true;
    }
    if (budget.budgetAtMs !== now) {
      budget.budgetAtMs = now;
      budget.samples = 0;
      budget.scanProcessed = false;
      budget.scanOwner = budget.scanQueue.shift();
      const ownerSensor = sensors.get(budget.scanOwner);
      if (ownerSensor) ownerSensor.queued = false;
    }
    if (budget.scanProcessed) return;
    budget.scanProcessed = true;
    // Behavior thinks are staggered. Service the queued observer here, even if
    // another ship's think reached the scene's sensor budget first this tick.
    controller = budget.scanOwner;
    sensor = sensors.get(controller);
    if (!sensor || sensor.scene !== scene || now < sensor.nextScanAtMs) return;
    observer = sensor.observer;
    if (scene.dynamicEntities.get(observer.itemID) !== observer || !sensorsAvailable(observer)) return;
    if (!sensor.iterator) sensor.iterator = scene.dynamicEntities.values();
    let scanReport = null;
    while (budget.samples < SENSOR.maxSamplesPerTick) {
      const entry = sensor.iterator.next();
      if (entry.done) {
        sensor.iterator = null;
        sensor.nextScanAtMs = now + SENSOR.scanIntervalMs;
        break;
      }
      budget.samples += 1;
      const target = entry.value;
      if (!target || target === observer || target.kind !== "ship" || !canSense(observer, target)) continue;
      // Presence is an alert only; even a cloaked ship contributes no location.
      receive(controller, report(scene, observer, target, "local", now), now);
      if (!observable(observer, target, now) || !canHunt(observer, target, now) ||
        distance(observer.position, target.position) > SENSOR.scanRangeMeters) continue;
      if (canSee(observer, target, now)) {
        sight(scene, observer, controller, target, now);
        if (distance(observer.position, target.position) <= 150_000) continue;
      }
      const previous = fresh(controller, now).find(r => r.targetID === target.itemID);
      if (previous?.source === "probe" && previous.preciseUntilMs > now) continue;
      const candidates = publicCandidates(scene, observer, target);
      scanReport = report(scene, observer, target, "scan", now, { kind: "public-search", candidates });
      receive(controller, scanReport, now);
      if (!sensor.probe && observer.hunterProbingDisabled !== true &&
        candidates.every(p => (sensor.visited.get(p.id) || 0) > now)) {
        // A synthetic combat-probe cycle, shared by NPC and player prey.
        // Small signatures need longer; no equipment or pilot skills are invented.
        const signature = Math.max(1, Number(target.signatureRadius) || 100);
        sensor.probe = { targetID: target.itemID, position: point(target.position),
          contactRevision: Number(target.hunterContactRevision) || 0,
          completesAtMs: now + SENSOR.probeDurationMs * Math.max(1, 100 / signature) };
      }
    }
    // One radio update per scan batch. Sampling many ships cannot multiply the
    // all-observer delivery walk by the number of candidates in that batch.
    if (scanReport) publish(scene, observer, controller, scanReport, now);
    if (sensor.iterator) { budget.scanQueue.push(controller); sensor.queued = true; }
  }

  function destination(scene, observer, controller, now, targetID = null) {
    const sensor = sensors.get(controller);
    if (!sensor || !sensorsAvailable(observer)) return null;
    if (targetID && sensor.searchTarget?.report.targetID !== targetID) sensor.searchTarget = null;
    if (sensor.searchTarget) {
      const search = sensor.searchTarget;
      if (search.report.expiresAtMs <= now) sensor.searchTarget = null;
      else if (distance(observer.position, search.position) <= SENSOR.sightRangeMeters) {
        sensor.visited.set(search.id, now + SENSOR.reportLifetimeMs);
        sensor.searchTarget = null;
      } else return copy(search);
    }
    for (const r of [...fresh(controller, now)].reverse()) {
      if (targetID && r.targetID !== targetID) continue;
      if (r.systemID !== systemID(scene, observer)) continue;
      if (r.source === "probe" && r.preciseUntilMs > now) {
        const target = scene.dynamicEntities.get(r.targetID);
        // Reject a stale fix at the sensor boundary; never substitute new coordinates.
        if (observable(observer, target, now) && canHunt(observer, target, now) &&
          (Number(target.hunterContactRevision) || 0) === r.contactRevision &&
          distance(r.location?.position, target.position) <= SENSOR.probeMovementMeters) {
          return { position: point(r.location.position), report: copy(r) };
        }
      }
      if (r.source === "gate") {
        const gate = (scene.staticEntities || []).find(p => p.itemID === r.location.gateID);
        if (gate && distance(observer.position, gate.position) > SENSOR.sightRangeMeters) {
          return { position: point(gate.position), report: copy(r) };
        }
      }
      if (r.source === "scan") {
        for (const p of r.location?.candidates || []) {
          if ((sensor.visited.get(p.id) || 0) > now) continue;
          if (distance(observer.position, p.position) <= SENSOR.sightRangeMeters) {
            sensor.visited.set(p.id, now + SENSOR.reportLifetimeMs);
            continue;
          }
          sensor.searchTarget = { id: p.id, position: point(p.position), report: copy(r) };
          return copy(sensor.searchTarget);
        }
      }
    }
    return null;
  }

  function witnessGate(scene, target, gate, now) {
    if (!gate?.destinationSolarSystemID || distance(target.position, gate.position) > SENSOR.sightRangeMeters) return;
    for (const [id, member] of sceneState(scene).observers) {
      if (scene.dynamicEntities.get(id) !== member.observer) continue;
      if (!canSee(member.observer, target, now) || !canHunt(member.observer, target, now)) continue;
      publish(scene, member.observer, member.controller,
        report(scene, member.observer, target, "gate", now,
          { kind: "gate", gateID: gate.itemID, exitSystemID: gate.destinationSolarSystemID }), now);
    }
  }

  return { update, sight, destination, witnessGate, register, canSee, fresh,
    clear(controller, now) {
      const sensor = sensors.get(controller);
      if (sensor) {
        const state = sceneState(sensor.scene);
        state.scanQueue = state.scanQueue.filter(queued => queued !== controller);
        state.observers.delete(sensor.observer.itemID);
      }
      sensors.delete(controller);
      controller.hunterReports = [];
      controller.huntCancelledAtMs = now;
    },
    deliver(scene, observer, controller, report, now) {
      register(scene, observer, controller, now);
      if (report && report.expiresAtMs > now && report.observedAtMs > (controller.huntCancelledAtMs || 0) &&
        ((report.observerFlightID && report.observerFlightID === observer.livingUniverseFlightID) ||
          (report.observerCorporationID > 0 && report.observerCorporationID === observer.corporationID) ||
          (report.observerAllianceID > 0 && report.observerAllianceID === observer.allianceID))) {
        receive(controller, report, now);
      }
    },
    latest: (controller, now) => copy(fresh(controller, now).filter(r => r.source !== "local")
      .sort((a, b) => b.observedAtMs - a.observedAtMs || Number(b.source === "gate") - Number(a.source === "gate"))[0]),
    metrics: scene => ({ samples: sceneState(scene).samples, observers: sceneState(scene).observers.size }) };
}

module.exports = { createHunterIntel, scanCandidates, SENSOR, PUBLIC_CANDIDATE_KINDS };
