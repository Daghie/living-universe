"use strict";

// What PlayerConnect needs to prepare a player's client for this server: its
// health, public CA certificate, ports and client patch recipes. All of it is
// public, so the routes take no credential and serve only fixed files.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const config = require("../../config");
const log = require("../../utils/logger");
const {
  CLIENT_COMPATIBILITY_PROFILE,
  XMPP_SERVER_PORT,
} = require("../../network/protocolProfile");
const {
  probeGameGreeting,
} = require("../../utils/gameServerHealth");

const {
  adoptLegacyCertificateFilesOnce,
  certificateFilePath,
} = require("../../config/certificateFiles");

const CA_CERT_PATH = certificateFilePath("xmpp-ca-cert.pem");
const PROFILE_VERSION = 1;
const RECIPE_DIR = path.join(__dirname, "../../../../tools/ClientSETUP");
// The recipes local setup applies, by the client file each one patches. A list
// holds the recipe for the retail file first, then upgrades from older patches.
// .dockerignore names these files: the Docker image needs them too.
const RECIPE_FILES = Object.freeze({
  blue: Object.freeze(["blue_patch_recipe.json"]),
  exefile: Object.freeze(["crash_upload_patch_recipe.json"]),
  launchDarkly: Object.freeze([
    "launchdarkly_patch_recipe.json",
    "launchdarkly_localhost_upgrade_recipe.json",
  ]),
});
// The health route is open and each probe opens a game-port connection, so
// callers within this window share one probe.
const GAME_PROBE_REUSE_MS = 1000;

let gameGreetingProbe = probeGameGreeting;
let sharedProbe = null;
let sharedProbeAt = 0;
let cachedPatches = null;

function probeGameShared(port, host) {
  const age = Date.now() - sharedProbeAt;
  if (!sharedProbe || age < 0 || age >= GAME_PROBE_REUSE_MS) {
    sharedProbeAt = Date.now();
    sharedProbe = Promise.resolve()
      .then(() => gameGreetingProbe(port, undefined, { host }))
      // ignored: a probe that fails is reported as an unhealthy game server
      .catch(() => false);
  }
  return sharedProbe;
}

function getClientBuild() {
  return String(CLIENT_COMPATIBILITY_PROFILE.clientBuild);
}

// Throws when a recipe is missing or is for another client build: a player must
// never be handed a patch for a client this server does not accept.
function loadPatchRecipes(directory = RECIPE_DIR, build = getClientBuild()) {
  const patches = {};
  for (const [target, fileNames] of Object.entries(RECIPE_FILES)) {
    patches[target] = fileNames.map((fileName) => {
      const recipe = JSON.parse(
        fs.readFileSync(path.join(directory, fileName), "utf8").replace(/^\uFEFF/u, ""),
      );
      if (String(recipe.supportedBuild) !== build) {
        throw new Error(
          `${fileName} is for client build ${recipe.supportedBuild}; this server serves ${build}`,
        );
      }
      return recipe;
    });
  }
  return patches;
}

function getPatchRecipes() {
  cachedPatches ||= loadPatchRecipes();
  return cachedPatches;
}

function getUrlEndpoint(value, fallbackPort) {
  try {
    const url = new URL(value);
    return {
      host: url.hostname,
      port: Number(url.port) || (url.protocol === "https:" ? 443 : 80),
    };
  } catch (_error) {
    // ignored: an unparsable URL advertises the loopback default
    return { host: "127.0.0.1", port: fallbackPort };
  }
}

function buildConnectionProfile() {
  const proxyPort = Number(config.microservicesPort) || 26002;
  const image = getUrlEndpoint(config.imageServerUrl, 26001);
  return {
    ok: true,
    service: "playerconnect",
    profileVersion: PROFILE_VERSION,
    build: getClientBuild(),
    gamePort: Number(config.serverPort) || 26000,
    proxyPort,
    gatewayPort: proxyPort + 1,
    imagePort: image.port,
    xmppPort: XMPP_SERVER_PORT,
    // Where the server tells the client to go. PlayerConnect uses these names
    // only to route that traffic to the address the player entered.
    publicHost: getUrlEndpoint(config.microservicesPublicUrl, proxyPort).host,
    imageHost: image.host,
    xmppHost: getXmppHost(),
    patches: getPatchRecipes(),
  };
}

function readCaBuffer() {
  adoptLegacyCertificateFilesOnce();
  try {
    return fs.readFileSync(CA_CERT_PATH);
  } catch (_error) {
    // ignored: no CA file; null means there is none to serve
    return null;
  }
}

function sha256Hex(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function getXmppHost() {
  try {
    const { getXmppConnectHost } = require("../../services/chat/xmppConfig");
    return getXmppConnectHost();
  } catch (_error) {
    // ignored: the chat config is not loaded in this process; null means no XMPP host
    return null;
  }
}

function resolveGameProbeHost(bindHost) {
  const normalized = String(bindHost || "").trim();
  if (
    !normalized ||
    normalized === "0.0.0.0" ||
    normalized === "::" ||
    normalized === "[::]"
  ) {
    return "127.0.0.1";
  }
  return normalized;
}

function mountPlayerConnectEndpoints(app) {
  if (!app || typeof app.get !== "function") {
    return;
  }

  app.get("/playerconnect/health", async (req, res) => {
    const caBuffer = readCaBuffer();
    const gamePort = Number((config && config.serverPort) || 26000) || 26000;
    const gameProbeHost = resolveGameProbeHost(
      config && config.gameServerBindHost,
    );
    const gameGreetingValid = await probeGameShared(gamePort, gameProbeHost);

    res.status(gameGreetingValid ? 200 : 503).json({
      ok: gameGreetingValid,
      service: "playerconnect",
      error: gameGreetingValid ? null : "game_server_unhealthy",
      build: getClientBuild(),
      xmppHost: getXmppHost(),
      gamePort,
      // Keep the legacy response field while tightening its
      // meaning from "TCP accepted" to "complete greeting validated".
      gamePortOpen: gameGreetingValid,
      gameGreetingValid,
      caSha256: caBuffer ? sha256Hex(caBuffer) : null,
      time: new Date().toISOString(),
    });
  });

  app.get("/playerconnect/profile", (req, res) => {
    let profile;
    try {
      profile = buildConnectionProfile();
    } catch (error) {
      log.err(`[PlayerConnect] client patch recipes unavailable: ${error.message}`);
      res.status(503).json({ ok: false, error: "patch_recipes_unavailable" });
      return;
    }
    res.set("cache-control", "no-store");
    res.status(200).json(profile);
  });

  app.get("/playerconnect/ca.pem", (req, res) => {
    const caBuffer = readCaBuffer();
    if (!caBuffer) {
      res.status(404).json({ ok: false, error: "ca_not_found" });
      return;
    }

    res.setHeader("Content-Type", "application/x-pem-file");
    res.setHeader("x-evejs-ca-sha256", sha256Hex(caBuffer));
    res.setHeader(
      "Content-Disposition",
      'attachment; filename="evejs-ca-cert.pem"',
    );
    res.status(200).send(caBuffer);
  });
}

module.exports = {
  mountPlayerConnectEndpoints,
  __test__: {
    probeGameGreeting,
    probeGamePort: probeGameGreeting,
    resolveGameProbeHost,
    loadPatchRecipes,
    sha256Hex,
    CA_CERT_PATH,
    RECIPE_DIR,
    RECIPE_FILES,
    setGameGreetingProbe(fn) {
      gameGreetingProbe = typeof fn === "function" ? fn : probeGameGreeting;
      sharedProbe = null;
    },
    resetGameGreetingProbe() {
      gameGreetingProbe = probeGameGreeting;
      sharedProbe = null;
    },
  },
};
