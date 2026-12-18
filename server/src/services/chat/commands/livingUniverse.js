"use strict";

// Living Universe operator commands: /traffic, /population, /economy and
// /event. These lived next to handleMissileNpcCommand in the 0.12.8 monolith,
// so 0.12.9's decomposition would have swept them into commands/npcCommands.js.
// They are not GM NPC-spawn commands, and keeping ~275 LU lines out of a stock
// file is the difference between re-merging them on every EveJS release and
// never touching them again.

const {
  ROLE_CONTENT,
  ROLE_GML,
  ROLE_PROGRAMMER,
  normalizeRoleValue,
} = require("../../account/accountRoleProfiles");
const spaceRuntime = require("../../../space/runtime");
const ambientTrafficRuntime = require(
  "../../../space/npc/ambientTraffic/ambientTrafficRuntime"
);
const livingUniverseRuntime = require(
  "../../../space/npc/ambientTraffic/livingUniverseRuntime"
);
const livingEconomyRuntime = require(
  "../../../space/npc/ambientTraffic/livingEconomyRuntime"
);
const { simNow } = require("../../../space/npc/ambientTraffic/livingSimClock");
const stageCelestialPlacement = require("../../../_secondary/stageCelestialPlacement");
const {
  executeOperatorCommand: executeLiveEventOperatorCommand,
} = require("../../../space/liveEvents/liveEventOperator");
const {
  isSpaceSessionReady,
} = require("./commandSessionLocation");
const {
  handledResult,
  rejectedResult,
} = require("./commandReplies");

function handleAmbientTrafficCommand(session, argumentText, chatHub, options) {
  const subcommand = String(argumentText || "status").trim().toLowerCase() || "status";
  if (subcommand === "status" || subcommand === "list") {
    return handledResult(
      chatHub,
      session,
      options,
      ambientTrafficRuntime.formatStatus(),
    );
  }
  if (subcommand === "depart" || subcommand === "now") {
    ambientTrafficRuntime.departNow();
    return handledResult(
      chatHub,
      session,
      options,
      `Ambient convoy departure requested. ${ambientTrafficRuntime.formatStatus()}`,
    );
  }
  if (subcommand === "reset") {
    ambientTrafficRuntime.reset();
    return handledResult(
      chatHub,
      session,
      options,
      `Ambient convoy route reset. ${ambientTrafficRuntime.formatStatus()}`,
    );
  }
  return rejectedResult(
    chatHub,
    session,
    options,
    "Usage: /traffic [status|depart|reset]",
  );
}

// The dev stage hook must answer with a failed reply naming the error, never an opaque bridge failure.
function handleLivingUniverseCommand(session, argumentText, chatHub, options) {
  try {
    return handleLivingUniverseCommandUnguarded(session, argumentText, chatHub, options);
  } catch (error) {
    if (!/^\s*stage\b/i.test(String(argumentText || ""))) throw error;
    return rejectedResult(chatHub, session, options,
      `/population stage failed: ${error && error.message ? error.message : String(error)}`);
  }
}

// `/population stage arrive <count> [seconds] [busiest | gateID] [faction=...]`: see livingUniverseRuntime.stageFlightsArriving.
// The pilot is not moved: the reply names the incoming gate and the flights, the scenario warps there itself.
function stageArrive(session, parts, factionOption, chatHub, options) {
  const usage = "Usage: /population stage arrive <count> [seconds] [busiest | gateID] [faction=empire|pirate|<factionID>] [family=<hauler|convoy|police|...>]";
  const count = Math.trunc(Number(parts[2]) || 0);
  const secondsWord = parts[3];
  const gateWord = parts[4];
  const gateID = /^\d+$/.test(gateWord || "") ? Number(gateWord) : 0;
  if (count < 1 || parts.length > 5 || (secondsWord !== undefined && !(Number(secondsWord) > 0)) ||
      (gateWord !== undefined && gateWord !== "busiest" && !gateID)) {
    return rejectedResult(chatHub, session, options, usage);
  }
  const holdSeconds = secondsWord === undefined ? 120 : Number(secondsWord);
  const systemID = Number(session && (session.solarsystemid2 || session.solarsystemid)) || 0;
  const staged = livingUniverseRuntime.stageFlightsForPresence(spaceRuntime, systemID, count, 0, simNow(), true,
    { arrive: true, parkSeconds: holdSeconds, ...(gateID ? { gateID } : { busiestGate: true }), ...factionOption });
  const scene = spaceRuntime.getSceneForSession(session);
  const gateName = (id) => {
    const gate = ((scene && scene.staticEntities) || []).find((entity) => entity.itemID === Number(id));
    return (gate && (gate.stargateName || gate.name)) || `gate ${id}`;
  };
  const reasons = Object.entries(staged.rejected || {}).sort((a, b) => b[1] - a[1]).slice(0, 8)
    .map(([reason, flights]) => `${reason}=${flights}`).join(", ");
  const gates = Object.entries(staged.gateCounts || {}).sort((a, b) => b[1] - a[1]).slice(0, 8)
    .map(([id, flights]) => `${gateName(id)} (${id}) x${flights}`).join(", ");
  const arrivals = staged.arrivals || [];
  const launched = (staged.launchedFromDock || []).length;
  // Exact count: a scenario's setup must fail when fewer flights were staged than it needs.
  return handledResult(chatHub, session, options,
    `Staged ${staged.length} of ${count} flight(s) arriving through gate ${staged.gateID || "(none)"}` +
    `${staged.gateID ? ` (${gateName(staged.gateID)})` : ""} in system ${systemID}` +
    `${launched > 0 ? ` (${launched} launched from their dock)` : ""}` +
    `${staged.length > 0 ? `: ${staged.map((id) => { const arrival = arrivals.find((row) => row.flightID === id); return arrival && arrival.family ? `${id} (${arrival.family})` : id; }).join(", ")}. Jumped in from system ${arrivals[0] ? arrivals[0].fromSystemID : 0} by the real jump-in (jump cloak on), held ${holdSeconds}s.` : "."}` +
    `${staged.length < count && reasons ? ` Not staged: ${reasons}.` : ""}` +
    `${staged.length < count && gates ? ` Eligible flights arrive by: ${gates}.` : ""}`,
    staged.length >= count);
}

function handleLivingUniverseCommandUnguarded(session, argumentText, chatHub, options) {
  const subcommand = String(argumentText || "status").trim().toLowerCase() || "status";
  const parts = subcommand.split(/\s+/).filter(Boolean);
  if (subcommand === "status" || subcommand === "list") {
    return handledResult(
      chatHub,
      session,
      options,
      livingUniverseRuntime.formatStatus(),
    );
  }
  if (subcommand === "depart" || subcommand === "now") {
    // L15: null while the population is still starting up (nothing departs yet).
    if (livingUniverseRuntime.departNow() === null) {
      return handledResult(chatHub, session, options,
        `No departures requested: ${livingUniverseRuntime.formatStatus()}`);
    }
    return handledResult(
      chatHub,
      session,
      options,
      `Living-universe departures requested. ${livingUniverseRuntime.formatStatus()}`,
    );
  }
  if (subcommand === "reset") {
    try {
      livingUniverseRuntime.reset();
    } catch (error) {
      // A reset beside a populated stock ledger is refused with its own explanation.
      if (error && error.code === "LIVING_UNIVERSE_SAVED_WORLD_UNUSABLE_WITH_LEDGER") {
        return rejectedResult(chatHub, session, options, String(error.message));
      }
      throw error;
    }
    return handledResult(
      chatHub,
      session,
      options,
      `Living-universe population reset. ${livingUniverseRuntime.formatStatus()}`,
    );
  }
  // /population stage <crossing|gate> <count> [percent] [system name]: dev staging for the
  // real-presence Gridcheck scenarios. Moves real flights; test trees only.
  // crossing: the percent may be "<n>s" = n seconds of the crossing left (crossings shorter than
  // that are not staged), so the flights are still mid-warp however long the player's jump takes.
  // gate: a "busiest" word picks the gate of the caller's system that most eligible flights leave
  // by, moves the caller's ship beside it (the move /tr makes) and parks the flights there.
  if (parts[0] === "stage") {
    const kind = parts[1];
    // faction=empire|pirate|<factionID> (any mode): only flights of that faction are candidates.
    const factionToken = parts.slice(2).find((word) => word.startsWith("faction="));
    let faction;
    if (factionToken) {
      parts.splice(parts.indexOf(factionToken, 2), 1);
      const wantedFaction = factionToken.slice("faction=".length);
      if (wantedFaction === "empire" || wantedFaction === "pirate") faction = wantedFaction;
      else if (/^\d+$/.test(wantedFaction) && Number(wantedFaction) > 0) faction = Number(wantedFaction);
      else return rejectedResult(chatHub, session, options, "faction= takes empire, pirate or a factionID (a number).");
    }
    // family=<hauler|convoy|police|...> (any mode): only flights of that family are candidates.
    const familyToken = parts.slice(2).find((word) => word.startsWith("family="));
    let family;
    if (familyToken) {
      parts.splice(parts.indexOf(familyToken, 2), 1);
      family = familyToken.slice("family=".length);
      if (!family || !require("../../../space/npc/ambientTraffic/flightFamilies").hasFamily(family)) {
        const known = require("../../../space/npc/ambientTraffic/flightFamilies").listFamilies().map((row) => row.id || row.key || row.family).filter(Boolean).join(", ");
        return rejectedResult(chatHub, session, options, `family= takes a flight family${known ? ` (${known})` : ""}.`);
      }
    }
    const factionOption = { ...(faction === undefined ? {} : { faction }), ...(family === undefined ? {} : { family }) };
    // arrive <count> [seconds] [busiest | gateID]: flights whose route ENTERS this system through that gate (default: the busiest
    // one) are jumped in through it by the real jump-in (cloaked, jumpIn + LivingArrival lines, gateArrival record), held seconds.
    if (kind === "arrive") return stageArrive(session, parts, factionOption, chatHub, options);
    const busiest = kind === "gate" && parts.slice(3).includes("busiest");
    if (busiest) parts.splice(parts.indexOf("busiest", 3), 1);
    // "celestial": park the flight beside a planet/belt/moon away from gates, stations and other NPCs
    // (landed in open space, the escape-ladder checks for shots away from a gate), and put the caller
    // 15 km from it. Held at least 90 s.
    const celestial = parts.slice(3).includes("celestial");
    if (celestial) parts.splice(parts.indexOf("celestial", 3), 1);
    // "station": park ONE hauler in station dwell beside the station nearest the caller (E3/E8), held >= 90 s.
    const stationStage = kind === "station";
    const count = Math.trunc(Number(parts[2]) || 0);
    const remainingSeconds = kind === "crossing" && /^\d+(\.\d+)?s$/.test(parts[3] || "") ? parseFloat(parts[3]) : 0;
    const percent = kind === "gate" ? 99 : stationStage ? 0 : (remainingSeconds > 0 ? 0 : Number(parts[3]));
    const parkSeconds = stationStage ? Math.max(90, Number(parts[3]) > 0 ? Number(parts[3]) : 120) : celestial ? Math.max(90, Number(parts[3]) > 0 && kind === "gate" ? Number(parts[3]) : 120)
      : kind === "gate" ? (Number(parts[3]) > 0 ? Number(parts[3]) : 120) : 0;
    const nameWords = parts.slice(4);
    if ((kind !== "crossing" && kind !== "gate" && !stationStage) || (stationStage && (count !== 1 || celestial || busiest || nameWords.length > 0)) || count < 1 || !Number.isFinite(percent)) {
      return rejectedResult(chatHub, session, options,
        "Usage: /population stage <crossing <count> <percent | seconds-left>s [system name | @gate] | gate <count> [seconds] [busiest] [system name] | <crossing|gate> <count> ... celestial | station 1 [seconds] | arrive <count> [seconds] [busiest | gateID]> [faction=empire|pirate|<factionID>] [family=<hauler|convoy|police|...>]");
    }
    const worldData = require("../../../space/worldData");
    let systemID = Number(session && (session.solarsystemid2 || session.solarsystemid)) || 0;
    // The stargate beside the caller: "@gate" stages in the system behind it; "gate" staging parks at it.
    const scene = spaceRuntime.getSceneForSession(session);
    const ship = scene && typeof scene.getShipEntityForSession === "function" ? scene.getShipEntityForSession(session) : null;
    let nearestGate = null;
    if (ship && ship.position) {
      let best = Infinity;
      for (const entity of scene.staticEntities || []) {
        if (entity.kind !== "stargate" || !entity.position) continue;
        const meters = Math.hypot(entity.position.x - ship.position.x, entity.position.y - ship.position.y,
          entity.position.z - ship.position.z);
        if (meters < best) { best = meters; nearestGate = entity; }
      }
    }
    if (nameWords.length === 1 && nameWords[0] === "@gate") {
      if (!nearestGate) return rejectedResult(chatHub, session, options, "No stargate beside you.");
      systemID = Number(nearestGate.destinationSolarSystemID) || systemID;
      nameWords.length = 0;
    }
    if (nameWords.length > 0) {
      const wanted = nameWords.join(" ").toLowerCase();
      const found = worldData.getSolarSystems().find((system) =>
        String(system.solarSystemName || system.name || "").toLowerCase() === wanted);
      if (!found) return rejectedResult(chatHub, session, options, `No solar system named ${wanted}.`);
      systemID = Number(found.solarSystemID || found.itemID);
    }
    if (celestial && (busiest || nameWords.length > 0)) {
      return rejectedResult(chatHub, session, options, "celestial stages in the system you are in: no busiest, no system name.");
    }
    if (busiest && nameWords.length > 0) {
      return rejectedResult(chatHub, session, options, "busiest picks a gate of the system you are in: give no system name.");
    }
    const staged = livingUniverseRuntime.stageFlightsForPresence(
      spaceRuntime, systemID, count, percent, simNow(), kind === "gate" || celestial || stationStage,
      {
        ...(stationStage ? { station: true, parkSeconds, ...(ship && ship.position ? { nearPoint: { ...ship.position } } : {}) } : celestial ? { celestial: true, parkSeconds, ...(remainingSeconds > 0 ? { remainingSeconds } : {}) }
          : busiest ? { busiestGate: true, parkSeconds }
          : kind === "gate" && nearestGate ? { gateID: nearestGate.itemID, parkSeconds }
            : remainingSeconds > 0 ? { remainingSeconds } : {}),
        ...factionOption,
      });
    if (busiest) {
      // The flights are parked at the busiest gate: put the caller's ship beside it.
      const gate = staged.length > 0 && scene
        ? (scene.staticEntities || []).find((entity) => entity.kind === "stargate" && entity.itemID === staged.gateID) : null;
      if (gate) {
        // Static stargate entities have a position but no direction (the stock /tr falls back to +x):
        // land off the gate's surface (radius + 1.5 km, 3 km from the centre when the radius is unknown; inside the 2.5 km jump reach), facing it.
        // base-fix5: beside the FIRST parked hull (3-5 km from it, same sphere around the gate), not the fixed +x point:
        // on a big gate that point is a gate diameter from the hulls, which land on their own spawn side.
        const hulls = (staged.parked || []).flatMap((entry) => entry.points || []);
        const beside = stageCelestialPlacement.pilotPointBesideHull(gate, hulls);
        const toGate = { x: gate.position.x - beside.x, y: gate.position.y - beside.y, z: gate.position.z - beside.z };
        const toGateLength = Math.hypot(toGate.x, toGate.y, toGate.z) || 1;
        const moved = spaceRuntime.teleportSessionShipToPoint(session, beside,
          { direction: { x: toGate.x / toGateLength, y: toGate.y / toGateLength, z: toGate.z / toGateLength }, refreshOwnerSession: true });
        if (!moved || !moved.success) {
          return rejectedResult(chatHub, session, options,
            `Staged ${staged.length} flight(s) at gate ${staged.gateID} but could not move your ship there.`);
        }
        nearestGate = gate;
      }
    }
    // celestial: the caller is put 15 km from the first flight's point; the reply names the flight and
    // its distances (a scenario cannot bind from a slash reply: it locks 'npc within=10km' after warping).
    let celestialText = "";
    if (celestial && (staged.placements || []).length > 0) {
      const first = staged.placements[0];
      const near = stageCelestialPlacement.pilotPointNear(first.point);
      const moved = spaceRuntime.teleportSessionShipToPoint(session, near.point,
        { direction: near.direction, refreshOwnerSession: true });
      if (!moved || !moved.success) {
        return rejectedResult(chatHub, session, options,
          `Staged ${first.flightID} beside celestial ${first.anchorID} but could not move your ship there.`);
      }
      const km = (found) => (found ? `${(found.meters / 1000).toFixed(1)} km (${found.itemID})` : "none");
      celestialText = ` Flight ${first.flightID} sits beside ${first.anchorKind} ${first.anchorID}; nearest gate ${km(first.nearestGate)}, ` +
        `nearest station ${km(first.nearestStation)}; you are 15 km from it; held ${parkSeconds}s.`;
    }
    // station: the reply names the flight and its distance (a scenario cannot bind from a slash reply).
    let stationText = "";
    if (stationStage && (staged.placements || []).length > 0) {
      const first = staged.placements[0];
      // The station is the hauler's own route berth, which may not be the one the caller undocked from:
      // the caller is put 12 km from the hauler (like celestial) so both are on one grid.
      const near = stageCelestialPlacement.pilotPointNear(first.point, 12_000);
      const moved = spaceRuntime.teleportSessionShipToPoint(session, near.point,
        { direction: near.direction, refreshOwnerSession: true });
      if (!moved || !moved.success) {
        return rejectedResult(chatHub, session, options,
          `Staged ${first.flightID} beside station ${first.stationID} but could not move your ship there.`);
      }
      stationText = ` Flight ${first.flightID} sits ${(first.surfaceMeters / 1000).toFixed(1)} km off station ${first.stationID} ` +
        `(${(first.centerMeters / 1000).toFixed(1)} km from its centre) undocked (station departure); you are 12 km from it; held ${parkSeconds}s.`;
    }
    // Say why when fewer flights were staged than asked: the rejection counts of the filter, the
    // biggest first. In "gate" mode only flights whose outgoing gate is the gate beside the CALLER
    // qualify (that gate is named in the reply).
    const reasons = Object.entries(staged.rejected || {}).sort((a, b) => b[1] - a[1]).slice(0, 8)
      .map(([reason, flights]) => `${reason}=${flights}`).join(", ");
    const launched = (staged.launchedFromDock || []).length;
    // Which gates the eligible flights do leave by (named), when fewer than asked were staged.
    const gateName = (gateID) => {
      const gate = ((scene && scene.staticEntities) || []).find((entity) => entity.itemID === Number(gateID));
      return (gate && (gate.stargateName || gate.name)) || `gate ${gateID}`;
    };
    const gates = Object.entries(staged.gateCounts || {}).sort((a, b) => b[1] - a[1]).slice(0, 8)
      .map(([gateID, flights]) => `${gateName(gateID)} (${gateID}) x${flights}`).join(", ");
    // Exact count: a scenario's setup must fail when fewer flights were staged than it needs.
    return handledResult(chatHub, session, options,
      `Staged ${staged.length} of ${count} flight(s) ${stationStage ? "beside a station" : celestial ? "beside a celestial" : kind === "gate" ? `at the ${busiest ? "busiest " : ""}gate ${nearestGate ? nearestGate.itemID : "(none beside you)"}` : remainingSeconds > 0 ? `with ${remainingSeconds}s of the crossing left` : `${percent}% through the crossing`} in system ${systemID}` +
      `${launched > 0 ? ` (${launched} launched from their dock)` : ""}.` +
      `${(staged.crossings || []).length > 0 ? ` Crossings (s long/s left): ${staged.crossings.map((c) => `${Math.round(c.durationMs / 1000)}/${Math.round(c.remainingMs / 1000)}`).join(" ")}.` : ""}` +
      `${kind === "gate" && !celestial && (staged.parked || []).length > 0 ? ` Parked landed in gate dwell at gate ${staged.parked[0].gateID}, held ${staged.parked[0].holdSeconds}s${(() => { const m = staged.parked.flatMap((p) => p.surfaceMeters || []); return m.length > 0 ? `, ${m.length} hull(s) ${(Math.min(...m) / 1000).toFixed(1)}-${(Math.max(...m) / 1000).toFixed(1)} km off the gate surface` : ""; })()}.` : ""}` +
      `${staged.length < count && reasons ? ` Not staged: ${reasons}.` : ""}` +
      `${staged.length < count && gates ? ` Eligible flights leave by: ${gates}.` : ""}${celestialText}${stationText}`,
      staged.length >= count && (!(celestial || stationStage) || (staged.placements || []).length >= count));
  }
  if (parts[0] === "load" || parts[0] === "size") {
    const target = Math.trunc(Number(parts[1]) || 0);
    // The runtime's sizes, the same list the config schema allows: whole
    // thousands to 5,000, then 10,000, 15,000 and 20,000.
    const { POPULATION_SIZES } = livingUniverseRuntime.plan;
    if (!POPULATION_SIZES.includes(target)) {
      return rejectedResult(
        chatHub,
        session,
        options,
        `Usage: /population load <${POPULATION_SIZES.join("|")}>. ` +
        "This rebuilds the virtual population but preserves the living economy.",
      );
    }
    const status = livingUniverseRuntime.resizePopulation(target);
    if (status && status.refused) return rejectedResult(chatHub, session, options, status.refusal);
    return handledResult(
      chatHub,
      session,
      options,
      `Living-universe load set to ${status.actorCount} actors in ` +
      `${status.flightCount} flights. The economy was preserved.`,
    );
  }
  if (
    subcommand === "conflict" ||
    subcommand === "conflicts" ||
    subcommand === "fights"
  ) {
    return handledResult(
      chatHub,
      session,
      options,
      livingUniverseRuntime.formatConflicts(),
    );
  }
  if (
    subcommand === "battle" ||
    subcommand === "fight" ||
    subcommand === "major"
  ) {
    if (!isSpaceSessionReady(session)) {
      return rejectedResult(
        chatHub,
        session,
        options,
        "You must be undocked to stage a living-universe battle.",
      );
    }
    const result = livingUniverseRuntime.startBattleForSession(session);
    return handledResult(
      chatHub,
      session,
      options,
      result.success
        ? result.alreadyActive
          ? `${result.encounterID} is already active in this system: ` +
            `${result.battleClass}, ${result.plannedShipCount} ships. ` +
            `Watch Local for the distress call.`
          : `${result.encounterID} staged in this system: ` +
            `${result.attackerShipCount} attackers versus ` +
            `${result.defenderShipCount} defenders. Contact begins in about ` +
            `${result.startsInSeconds}s; watch Local, then use /population rescue.`
        : result.errorMsg === "NO_BATTLE_FLEETS_AVAILABLE"
          ? "No free campaign fleets are available to stage a battle right now."
          : result.errorMsg === "LIVING_UNIVERSE_STARTING_UP"
            ? `No battle yet: ${livingUniverseRuntime.formatStatus()}`
            : result.errorMsg === "LIVING_UNIVERSE_DISABLED"
              ? "No battle: the Living Universe is off (livingUniverseEnabled)."
          : `Battle staging failed: ${result.errorMsg || "BATTLE_STAGING_FAILED"}.`,
      result.success === true,
    );
  }
  if (
    subcommand === "rescue" ||
    subcommand === "distress" ||
    subcommand === "warp"
  ) {
    if (!isSpaceSessionReady(session)) {
      return rejectedResult(
        chatHub,
        session,
        options,
        "You must be in space to warp to a distress signal.",
      );
    }
    const result = livingUniverseRuntime.warpToActiveDistress(session);
    return handledResult(
      chatHub,
      session,
      options,
      result.success
        ? `Warp requested to distress signal ${result.encounterID}.`
        : result.errorMsg === "NO_ACTIVE_DISTRESS_SIGNAL"
          ? "There is no active distress signal in this system."
          : `Distress warp failed: ${result.errorMsg || "WARP_REQUEST_FAILED"}.`,
      result.success === true,
    );
  }
  return rejectedResult(
    chatHub,
    session,
    options,
    "Usage: /population [status|depart|reset|load <1000-5000|10000|15000|20000>|conflicts|battle|rescue]",
  );
}

// Market lane C (owner 7 Dec 2026): the trade wars, read-only. `/tradewars` lists the campaigns the
// factions are running (who, where, how big, how it is going, who moved what); `/tradewars stats`
// prints the combat-effect counters the owner asked to watch: the fights the NPC world is having now,
// beside what the wars are spending. Nothing here buys, sells, starts or ends anything.
function handleTradeWarsCommand(session, argumentText, chatHub, options) {
  const subcommand = String(argumentText || "status").trim().toLowerCase() || "status";
  if (subcommand === "status" || subcommand === "list" || subcommand === "wars") {
    return handledResult(chatHub, session, options, livingEconomyRuntime.formatTradeWars());
  }
  if (subcommand === "stats" || subcommand === "combat") {
    const war = livingEconomyRuntime.getTradeWarSummary();
    let conflict = {};
    try {
      conflict = livingUniverseRuntime.getStatus()?.conflict || {};
    } catch (error) {
      return rejectedResult(chatHub, session, options,
        `The trade wars are readable, but the combat counters are not: ${error.message}`);
    }
    const metrics = conflict.metrics || {};
    let hullsLost = 0;
    for (const campaign of conflict.campaigns || []) {
      hullsLost += Math.max(0, Math.trunc(Number(campaign.metrics && campaign.metrics.shipLosses) || 0));
    }
    let patrol = 0, hunt = 0;
    try {
      for (const flight of livingUniverseRuntime.inspect.listFlights() || []) {
        if (String(flight.family || "") === "police") patrol += 1;
        else if (String(flight.family || "") === "pirate") hunt += 1;
      }
    } catch (_error) { /* the flight read is optional; the counters still answer */ }
    const n = (value) => Number(value || 0).toLocaleString("en-US");
    return handledResult(chatHub, session, options,
      `Trade-war combat check since server start: ${n(metrics.encountersScheduled)} encounters scheduled, ` +
      `${n(metrics.encountersResolved)} resolved, ${n(metrics.encountersCalledOff)} called off; ` +
      `${n(hullsLost)} hulls lost in fights; ${n(metrics.responsesDispatched)} police responses dispatched, ` +
      `${n(metrics.responsesArrived)} arrived. Wings: ${n(patrol)} patrol, ${n(hunt)} pirate hunt. ` +
      `Wars: ${n(war.warsOpen)} open, ${n(war.warGoods)} goods, ` +
      `${n(war.warSpendISK)} of ${n(war.warBudgetISK)} ISK spent, score ${n(war.warScoreUnits)} units. ` +
      "Rates per hour need the sampler: set livingEconomyTradeWarCombatSampleEnabled and run " +
      "tools/markets-combat-effect.js over two runs.");
  }
  return rejectedResult(chatHub, session, options, "Usage: /tradewars [status|stats]");
}

function handleLivingEconomyCommand(session, argumentText, chatHub, options) {
  const subcommand = String(argumentText || "status").trim().toLowerCase() || "status";
  if (subcommand === "status" || subcommand === "list") {
    return handledResult(
      chatHub,
      session,
      options,
      livingEconomyRuntime.formatStatus(),
    );
  }
  if (subcommand === "jobs" || subcommand === "freight") {
    return handledResult(
      chatHub,
      session,
      options,
      livingEconomyRuntime.formatJobs(),
    );
  }
  if (subcommand === "stations" || subcommand === "stock") {
    return handledResult(
      chatHub,
      session,
      options,
      livingEconomyRuntime.formatStations(),
    );
  }
  if (
    subcommand === "orders" ||
    subcommand === "procurement" ||
    subcommand === "buyorders"
  ) {
    return handledResult(
      chatHub,
      session,
      options,
      livingEconomyRuntime.formatProcurement(),
    );
  }
  if (
    subcommand === "industry" ||
    subcommand === "manufacturing" ||
    subcommand === "builds"
  ) {
    return handledResult(
      chatHub,
      session,
      options,
      livingEconomyRuntime.formatIndustry(),
    );
  }
  if (
    subcommand === "losses" ||
    subcommand === "replacements" ||
    subcommand === "combat"
  ) {
    return handledResult(
      chatHub,
      session,
      options,
      livingEconomyRuntime.formatLosses(),
    );
  }
  if (
    subcommand === "salvage" ||
    subcommand === "recovery" ||
    subcommand === "wrecks"
  ) {
    return handledResult(
      chatHub,
      session,
      options,
      livingEconomyRuntime.formatSalvage(),
    );
  }
  return rejectedResult(
    chatHub,
    session,
    options,
    "Usage: /economy [status|jobs|stations|orders|industry|losses|salvage]",
  );
}

function hasLiveEventOperatorRole(session) {
  const role = normalizeRoleValue(
    session && (session.accountRole ?? session.role),
    0n,
  );
  return (role & (ROLE_GML | ROLE_CONTENT | ROLE_PROGRAMMER)) !== 0n;
}

function handleLiveEventCommand(session, argumentText, chatHub, options) {
  if (!hasLiveEventOperatorRole(session)) {
    return rejectedResult(
      chatHub,
      session,
      options,
      "The /event command requires a GM, content, or programmer role.",
    );
  }
  const result = executeLiveEventOperatorCommand(argumentText, {
    session,
    spaceRuntime,
  });
  return handledResult(chatHub, session, options, result.message, result.success === true);
}

module.exports = {
  handleAmbientTrafficCommand,
  handleLivingUniverseCommand,
  handleLivingEconomyCommand,
  handleTradeWarsCommand,
  handleLiveEventCommand,
};
