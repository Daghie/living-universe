/**
 * Crew panel bridge: lets tools/crew-panel issue /hireling commands.
 *
 * The panel reads the game store directly and never needs this to show you a
 * crew. Hiring is different: hire() needs a live session, because it takes the
 * home station from wherever that character is docked. So the button has to be
 * pressed from inside the server, and this is the smallest thing that can press
 * it -- an HTTP listener on loopback that resolves a character to its session
 * and calls the same entry point chat does.
 *
 *   GET  /health    liveness, no auth
 *   GET  /context   crew catalog, feature switches, and who is logged in
 *   POST /hire      { characterID, crewTypeID } or { characterID, role }
 *
 * Every hire goes through executeIndustrialHirelingCommand, the function
 * services/chat/chatCommands.js calls for "/hireling". The docked check, the
 * security-band rules, the contract limit, the runtime presence reconcile and
 * the error wording are all its work, not ours. A button and a slash command
 * therefore cannot drift apart.
 *
 * Auth is a token written to _local/crewPanel/bridge.json at startup, which is
 * also how the panel discovers the port. Anything that can read that file can
 * already read the game store beside it.
 *
 * Set EVEJS_CREW_PANEL_BRIDGE=0 to keep it off.
 */

"use strict";

const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const path = require("path");

// Everything the server proper provides is required lazily, the logger
// included. That keeps this file loadable under a bare `node` with no
// node_modules and no native build, which is what lets tools/crew-panel test
// it directly instead of only through a booted server.
let logModule = null;
function log() {
  if (!logModule) {
    try {
      logModule = require(path.join(__dirname, "../../utils/logger"));
    } catch (_error) {
      logModule = { debug() {}, warn() {}, err() {} };
    }
  }
  return logModule;
}

const TREE_ROOT = path.resolve(__dirname, "../../../..");
const DEFAULT_HANDSHAKE_PATH = path.join(TREE_ROOT, "_local", "crewPanel", "bridge.json");

// Overridable so that anything running this module outside a live server --
// tools/crew-panel/test_bridge_service.js, in the tree it is testing -- can be
// pointed somewhere harmless. Without it, a test run beside a running server
// deletes that server's real handshake and takes its hire buttons down.
function handshakePath() {
  const override = String(process.env.EVEJS_CREW_PANEL_BRIDGE_HANDSHAKE || "").trim();
  return override || DEFAULT_HANDSHAKE_PATH;
}

// Clear of everything docs/RUNNING.md lists, and of 26050 which the panel
// itself serves on.
const DEFAULT_PORT = 26051;
const DEFAULT_HOST = "127.0.0.1";
const MAX_BODY_BYTES = 16 * 1024;

let httpServer = null;
let bridgeToken = null;
let unregisterShutdownHook = null;

function isDisabledByEnvironment() {
  const raw = String(process.env.EVEJS_CREW_PANEL_BRIDGE || "").trim().toLowerCase();
  return ["0", "false", "off", "no"].includes(raw);
}

function resolvePort() {
  const configured = Math.trunc(Number(process.env.EVEJS_CREW_PANEL_BRIDGE_PORT) || 0);
  return configured > 0 && configured < 65536 ? configured : DEFAULT_PORT;
}

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

// ---------- Living Universe seams ----------
// Required lazily and defensively: a stock EveJS tree has no industrialHirelings
// module at all, and a bridge that throws at boot would take the whole secondary
// service loader's log with it.

function loadHirelingSeams() {
  try {
    const base = path.join(__dirname, "../../services/industrialHirelings");
    return {
      command: require(path.join(base, "industrialHirelingCommand")),
      catalog: require(path.join(base, "industrialMiningCrewCatalog")),
      contracts: require(path.join(base, "industrialHirelingContracts")),
      structureLocation: require(path.join(__dirname, "../../services/structure/structureLocation")),
      sessionRegistry: require(path.join(__dirname, "../../services/chat/sessionRegistry")),
      worldData: require(path.join(__dirname, "../../space/worldData")),
      config: require(path.join(__dirname, "../../config")),
    };
  } catch (error) {
    log().debug(`[CrewPanel] industrial hirelings not present: ${error.message}`);
    return null;
  }
}

function describeSystem(seams, systemID) {
  if (!systemID) return { systemID: 0, systemName: null, security: null };
  try {
    const row = seams.worldData.getSolarSystemByID(systemID);
    if (row) {
      return {
        systemID,
        systemName: row.solarSystemName ? String(row.solarSystemName) : null,
        security: Number.isFinite(Number(row.security)) ? Number(row.security) : null,
      };
    }
  } catch (_error) { /* worldData is optional here; IDs still work */ }
  return { systemID, systemName: null, security: null };
}

/**
 * One entry per logged-in character, with everything the hire buttons need to
 * decide what is possible before the player clicks: docked or not, the security
 * band they are docked in, and how much of their contract allowance is spent.
 */
function collectPilots(seams, nowMs) {
  const service = seams.contracts.getDefaultContractService();
  const maxActive = Math.max(
    1,
    toPositiveInt(seams.config.industrialHirelingsMaxActivePerCharacter, 2),
  );
  const pilots = [];
  const seen = new Set();

  for (const session of seams.sessionRegistry.getSessions()) {
    const characterID = toPositiveInt(session && session.characterID, 0);
    if (!characterID || seen.has(characterID)) continue;
    seen.add(characterID);

    const systemID = toPositiveInt(
      session && session._space && session._space.systemID,
      toPositiveInt(session && (session.solarsystemid2 || session.solarsystemid), 0),
    );
    const system = describeSystem(seams, systemID);
    const docked = seams.structureLocation.isDockedSession(session) === true;

    let activeContracts = 0;
    try {
      const listed = service.listForCharacter(characterID);
      const contracts = (listed && listed.success === true &&
        Array.isArray(listed.data && listed.data.contracts))
        ? listed.data.contracts
        : [];
      activeContracts = contracts.filter(
        (contract) => ["active", "paused"].includes(String(contract.state || "")),
      ).length;
    } catch (_error) { /* a read failure must not hide the pilot */ }

    pilots.push({
      characterID,
      characterName: String(
        (session && (session.characterName || session.userName)) || `Character ${characterID}`,
      ),
      docked,
      dockedLocationID: docked ? toPositiveInt(seams.structureLocation.getDockedLocationID(session), 0) : 0,
      dockedLocationKind: seams.structureLocation.getDockedLocationKind(session),
      ...system,
      // Which of the six tiers the security rules permit here. Null when
      // undocked, because hire() reads the band from the docked system.
      securityBand: docked && system.security !== null
        ? seams.catalog.resolveSecurityBand(system.security)
        : null,
      activeContracts,
      maxActiveContracts: maxActive,
      atContractLimit: activeContracts >= maxActive,
      nowMs,
    });
  }

  pilots.sort((a, b) => a.characterName.localeCompare(b.characterName));
  return pilots;
}

function collectCatalog(seams) {
  return seams.catalog.listIndustrialMiningCrewPackages().map((entry) => ({
    crewTypeID: entry.crewTypeID,
    tier: entry.tier,
    tierLabel: entry.tierLabel,
    name: entry.name,
    composition: entry.composition,
    hullCount: entry.hullCount,
    pricing: entry.pricing,
    allowedSecurityClasses: entry.security.allowedSecurityClasses,
    requiredCrewOvermatch: entry.threatDoctrine.requiredCrewOvermatch,
    maximumThreatBountyISK: entry.threatDoctrine.maximumThreatBountyISK,
    hulls: entry.memberSlots.reduce((tally, slot) => {
      const existing = tally.find((row) => row.shipTypeName === slot.shipTypeName);
      if (existing) existing.count += 1;
      else tally.push({ shipTypeName: slot.shipTypeName, role: slot.role, count: 1 });
      return tally;
    }, []),
  }));
}

function buildContext(seams, nowMs = Date.now()) {
  const service = seams.contracts.getDefaultContractService();
  const featureState = typeof service.getMiningCrewFeatureState === "function"
    ? service.getMiningCrewFeatureState()
    : null;
  const crewModeEnabled = featureState
    ? featureState.crewModeEnabled === true
    : seams.config.industrialMiningCrewsEnabled === true;
  return {
    ok: true,
    serverTime: nowMs,
    hirelingsEnabled: seams.config.industrialHirelingsEnabled === true,
    crewModeEnabled,
    // Mirrors the reasoning in buildHelpText(): legacy hiring only disappears
    // when crew mode is on and the legacy switch is explicitly false.
    legacyHiringEnabled: !(
      crewModeEnabled &&
      seams.config.industrialMiningCrewsLegacyHiringEnabled === false
    ),
    contractHours: toPositiveInt(seams.config.industrialHirelingsDefaultContractHours, 0),
    catalog: collectCatalog(seams),
    pilots: collectPilots(seams, nowMs),
  };
}

/**
 * Hire on behalf of a character. Returns the slash command's own message,
 * verbatim, so a failure here reads the same as a failure in chat.
 */
function performHire(seams, body) {
  const characterID = toPositiveInt(body && body.characterID, 0);
  if (!characterID) {
    return { statusCode: 400, body: { success: false, message: "A characterID is required." } };
  }

  const session = seams.sessionRegistry.findSessionByCharacterID(characterID);
  if (!session) {
    return {
      statusCode: 409,
      body: {
        success: false,
        message: "That character is not logged in. Hiring takes the home station " +
          "from wherever you are docked, so the character has to be online.",
      },
    };
  }

  const crewTypeID = String((body && body.crewTypeID) || "").trim().toLowerCase();
  const role = String((body && body.role) || "").trim().toLowerCase();
  let argumentText;
  if (crewTypeID) {
    if (!seams.catalog.resolveIndustrialMiningCrewPackage(crewTypeID)) {
      return {
        statusCode: 400,
        body: { success: false, message: `Unknown crew package: ${crewTypeID}.` },
      };
    }
    argumentText = `hire crew ${crewTypeID}`;
  } else if ([seams.contracts.ROLE.MINER, seams.contracts.ROLE.HAULER].includes(role)) {
    argumentText = `hire ${role}`;
  } else {
    return {
      statusCode: 400,
      body: { success: false, message: "Supply a crewTypeID, or a role of miner or hauler." },
    };
  }

  const result = seams.command.executeIndustrialHirelingCommand(session, argumentText);
  const success = result && result.success === true;
  log().debug(
    `[CrewPanel] ${session.characterName || characterID} /hireling ${argumentText} -> ` +
      `${success ? "ok" : "refused"}`,
  );
  return {
    // A refusal is a well-formed answer about game state, not a protocol error:
    // 200 keeps the panel's one error path for things that actually broke.
    statusCode: 200,
    body: {
      success,
      message: String((result && result.message) || "").trim(),
      command: `/hireling ${argumentText}`,
    },
  };
}

// ---------- HTTP ----------

function tokensMatch(supplied) {
  if (!bridgeToken || typeof supplied !== "string") return false;
  const a = Buffer.from(supplied);
  const b = Buffer.from(bridgeToken);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function isAuthorized(request) {
  const header = String(request.headers.authorization || "");
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? tokensMatch(match[1].trim()) : false;
}

function sendJSON(response, statusCode, payload) {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  response.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(body.length),
    "Cache-Control": "no-store",
  });
  response.end(body);
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("request body too large"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text) { resolve({}); return; }
      try {
        const parsed = JSON.parse(text);
        resolve(parsed && typeof parsed === "object" ? parsed : {});
      } catch (error) {
        reject(new Error(`body is not JSON: ${error.message}`));
      }
    });
    request.on("error", reject);
  });
}

async function handleRequest(seams, request, response) {
  const route = String(request.url || "").split("?", 1)[0].replace(/\/+$/, "") || "/";

  if (request.method === "GET" && (route === "/health" || route === "/")) {
    sendJSON(response, 200, { ok: true, service: "crewPanelBridge", serverTime: Date.now() });
    return;
  }

  if (!isAuthorized(request)) {
    sendJSON(response, 401, { ok: false, error: "bad or missing bridge token" });
    return;
  }

  if (request.method === "GET" && route === "/context") {
    sendJSON(response, 200, buildContext(seams));
    return;
  }

  if (request.method === "POST" && route === "/hire") {
    let body;
    try {
      body = await readBody(request);
    } catch (error) {
      sendJSON(response, 400, { success: false, message: error.message });
      return;
    }
    const result = performHire(seams, body);
    sendJSON(response, result.statusCode, result.body);
    return;
  }

  sendJSON(response, 404, { ok: false, error: `no such route: ${request.method} ${route}` });
}

function writeHandshake(host, port) {
  const target = handshakePath();
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const payload = {
    host,
    port,
    token: bridgeToken,
    pid: process.pid,
    startedAtMs: Date.now(),
  };
  // 0600 is honoured on POSIX and ignored on Windows, where the file inherits
  // the ACL of _local/ -- the same protection the game store itself has.
  fs.writeFileSync(target, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
}

/**
 * True when the handshake on disk names a live process that is not this one.
 *
 * The token in that file is the only copy -- the bridge keeps it in memory and
 * writes it once, at listen. So deleting another process's handshake does not
 * inconvenience it, it permanently locks the panel out until that server
 * restarts. Worth a syscall to check before unlinking.
 */
function handshakeBelongsToAnotherLiveProcess() {
  let pid = 0;
  try {
    pid = Math.trunc(Number(JSON.parse(fs.readFileSync(handshakePath(), "utf8")).pid) || 0);
  } catch (_error) {
    return false; // absent, or unreadable and therefore not worth protecting
  }
  if (!pid || pid === process.pid) return false;
  try {
    // Signal 0 tests for existence without delivering anything.
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means it exists but belongs to another user, which still counts.
    return error && error.code === "EPERM";
  }
}

function removeHandshake(options = {}) {
  if (options.onlyIfOurs === true && handshakeBelongsToAnotherLiveProcess()) {
    log().debug("[CrewPanel] leaving the handshake alone; it belongs to a running server");
    return false;
  }
  try {
    fs.unlinkSync(handshakePath());
  } catch (_error) { /* already gone */ }
  return true;
}

function start() {
  if (httpServer) return httpServer;
  const seams = loadHirelingSeams();
  if (!seams) {
    log().debug("[CrewPanel] bridge not started: no industrial hirelings module in this tree");
    return null;
  }

  bridgeToken = crypto.randomBytes(32).toString("hex");
  const port = resolvePort();

  httpServer = http.createServer((request, response) => {
    Promise.resolve(handleRequest(seams, request, response)).catch((error) => {
      log().err(`[CrewPanel] request failed: ${error.message}`);
      if (!response.headersSent) {
        sendJSON(response, 500, { ok: false, error: error.message });
      }
    });
  });

  httpServer.on("error", (error) => {
    log().err(`[CrewPanel] bridge could not listen on ${DEFAULT_HOST}:${port}: ${error.message}`);
    httpServer = null;
    removeHandshake();
  });

  httpServer.listen(port, DEFAULT_HOST, () => {
    writeHandshake(DEFAULT_HOST, port);
    log().debug(`[CrewPanel] hire bridge on http://${DEFAULT_HOST}:${port} (token in ${handshakePath()})`);
  });

  if (!unregisterShutdownHook) {
    const database = require(path.join(__dirname, "../../gameStore"));
    unregisterShutdownHook = database.registerShutdownHook("crew-panel-bridge", () => {
      removeHandshake();
      if (httpServer) {
        httpServer.close();
        httpServer = null;
      }
    });
  }

  return httpServer;
}

module.exports = {
  enabled: true,
  serviceName: "crewPanelBridge",
  exec() {
    if (isDisabledByEnvironment()) {
      log().debug("[CrewPanel] bridge disabled by EVEJS_CREW_PANEL_BRIDGE");
      // Clear a handshake left by a previous run of this tree, so the panel
      // does not chase a dead port -- but never one a live server is relying on.
      removeHandshake({ onlyIfOurs: true });
      return null;
    }
    return start();
  },
  __testing: {
    DEFAULT_HANDSHAKE_PATH,
    handshakePath,
    handshakeBelongsToAnotherLiveProcess,
    removeHandshake,
    buildContext,
    collectCatalog,
    collectPilots,
    isDisabledByEnvironment,
    loadHirelingSeams,
    performHire,
    resolvePort,
    // Tests run in the tree they are testing, where the real logger writes to
    // server/logs/server.log -- possibly while a server is writing to it too.
    useLogger(stub) { logModule = stub; },
  },
};
