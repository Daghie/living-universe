"use strict";

// EvEJS Config Editor app server. Serves the editor UI on loopback, answers its
// API, streams live status over Server-Sent Events, and serves EVE client
// artwork (fonts, renders, icons, video) straight from the user's client.
//
//   node tools/ConfigEditor/app/server.js [--port 47811] [--no-exit]
//
// Writes _local/config-editor/instance.json once listening so the launcher can
// find (and reuse) a running instance. Exits shortly after its last window
// closes.

const { silenceConsole } = require("../core/stdio");

silenceConsole();

const fs = require("fs");
const http = require("http");
const path = require("path");
const crypto = require("crypto");
const { spawn } = require("child_process");
const { URL } = require("url");

const { Backend } = require("./backend");
const { ClientResources } = require("./clientResources");
const { Environment } = require("./environment");

const APP_ID = "evejs-config-editor";
const APP_VERSION = "2.0.0";
const repoRoot = path.resolve(__dirname, "..", "..", "..");
const uiRoot = path.join(__dirname, "ui");
const stateDir = path.join(repoRoot, "_local", "config-editor");
const prefsPath = path.join(stateDir, "prefs.json");
const instancePath = path.join(stateDir, "instance.json");
const typeIconCachePath = path.join(stateDir, "type-icons.json");
const token = crypto.randomBytes(24).toString("hex");

// Images and client resources are loaded by <img> tags and CSS, which cannot
// send the token header. The page instead gets the token as a SameSite=Strict
// cookie, which a browser never sends when another site embeds one of these
// addresses, so other web pages cannot make the editor read the game store.
// Cookies ignore the port, so the name carries it.
const sessionCookieName = () => `evejs_editor_${activePort}`;

function hasSessionCookie(req) {
  const name = sessionCookieName();
  for (const part of String(req.headers.cookie || "").split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() === name && part.slice(separator + 1).trim() === token) {
      return true;
    }
  }
  return false;
}

const argv = process.argv.slice(2);
const argValue = (name, fallback) => {
  const index = argv.indexOf(name);
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
};
const requestedPort = Number(argValue("--port", process.env.EVEJS_CONFIG_EDITOR_PORT || 47811));
const keepAlive = argv.includes("--no-exit");

fs.mkdirSync(stateDir, { recursive: true });

// ---- Preferences --------------------------------------------------------------

const DEFAULT_PREFS = {
  faction: "caldari",
  sounds: true,
  reduceMotion: false,
  deploymentMode: "auto",
  onboarded: false,
};

function readPrefs() {
  try {
    return { ...DEFAULT_PREFS, ...JSON.parse(fs.readFileSync(prefsPath, "utf8")) };
  } catch (error) {
    return { ...DEFAULT_PREFS };
  }
}

function writePrefs(prefs) {
  const next = { ...readPrefs(), ...prefs };
  fs.writeFileSync(prefsPath, `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

// ---- Services -------------------------------------------------------------------

const localDatabasePath = path.join(repoRoot, "_local", "gameStore", "gamestore.sqlite");
const environment = new Environment({
  repoRoot,
  preferredMode: readPrefs().deploymentMode,
});
const backend = new Backend({ repoRoot, environment });
const client = new ClientResources(process.env.EVEJS_CLIENT_PATH || null);

function serverPort() {
  try {
    const settings = JSON.parse(fs.readFileSync(path.join(repoRoot, "config", "server.json"), "utf8"));
    const port = Number(settings && settings.network && settings.network.serverPort);
    if (Number.isInteger(port) && port > 0) return port;
  } catch (error) {
    // fall through to the default
  }
  return Number(process.env.EVEJS_SERVER_PORT) || 26000;
}

function readVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(repoRoot, "config", "version.json"), "utf8"));
  } catch (error) {
    return {};
  }
}

// Type icons come from the game database's itemIcons table, which lives in the
// container on Docker installs; cache them so artwork shows from the first frame.
async function loadTypeIcons() {
  try {
    client.setTypeData(JSON.parse(fs.readFileSync(typeIconCachePath, "utf8")));
  } catch (error) {
    // no cache yet
  }
  try {
    const fresh = await backend.call("type-icons");
    client.setTypeData(fresh);
    fs.writeFileSync(typeIconCachePath, JSON.stringify({ savedAt: new Date().toISOString(), ...fresh }));
  } catch (error) {
    // icons stay as cached (or as generic glyphs); nothing else depends on them
  }
}

// ---- Live status ------------------------------------------------------------------

let status = {
  checkedAt: null,
  mode: null,
  modeDetail: "",
  server: { state: "unknown", detail: "" },
  market: { state: "unknown", detail: "" },
  database: { state: "unknown", detail: "" },
  client: client.describe(),
  containers: {},
};
let statusTimer = null;
let refreshing = null;

async function refreshStatus({ redetect = false } = {}) {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    if (redetect || !environment.mode) {
      await environment.detect();
      backend.useMode(environment.mode);
    }
    const [server, market, database] = await Promise.all([
      environment.serverState(serverPort()).catch((error) => ({ state: "unknown", detail: error.message })),
      backend.call("market-status").then(
        (result) => result.reachable
          ? { state: "online", detail: `${result.host}:${result.port}` }
          : { state: "offline", detail: `${result.host}:${result.port} is not answering` },
        (error) => ({ state: "unknown", detail: error.message }),
      ),
      databaseState(),
    ]);
    const next = {
      checkedAt: new Date().toISOString(),
      mode: environment.mode,
      modeDetail: environment.detail,
      dockerAvailable: environment.dockerAvailable,
      server,
      market,
      database,
      client: client.describe(),
      containers: environment.containers,
      worker: backend.describe(),
    };
    const changed = JSON.stringify({ ...next, checkedAt: null }) !== JSON.stringify({ ...status, checkedAt: null });
    status = next;
    if (changed) broadcast("status", status);
    return status;
  })().finally(() => { refreshing = null; });
  return refreshing;
}

async function databaseState() {
  if (environment.mode === "docker-unreachable") {
    return { state: "unknown", detail: "Docker is not running" };
  }
  if (environment.mode === "docker") {
    return environment.containers.init && environment.containers.init.state === "exited"
      ? { state: "ready", detail: "In the evejs-data Docker volume" }
      : { state: environment.containers.server ? "ready" : "missing", detail: "In the evejs-data Docker volume" };
  }
  try {
    const result = await backend.call("database-status");
    return result.exists
      ? { state: "ready", detail: result.databasePath }
      : { state: "missing", detail: result.databasePath };
  } catch (error) {
    return { state: "error", detail: error.message };
  }
}

function scheduleStatus() {
  clearTimeout(statusTimer);
  statusTimer = setTimeout(async () => {
    if (clients.size > 0) await refreshStatus().catch(() => {});
    scheduleStatus();
  }, 4000);
}

// ---- Server-Sent Events -------------------------------------------------------------

const clients = new Set();
let idleTimer = null;
let everConnected = false;

function broadcast(event, data) {
  const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) res.write(frame);
}

// The service exits once no window has been open for a while, but never while
// a task runs: closing the window mid-save would otherwise leave a Docker game
// server stopped, or orphan the database builder. A task that finishes with no
// window open starts the countdown again.
function scheduleIdleExit() {
  if (keepAlive) return;
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    if (clients.size !== 0) return;
    if (hasRunningTask()) {
      scheduleIdleExit();
      return;
    }
    shutdown();
  }, everConnected ? 20000 : 300000);
}

// ---- Tasks (multi-step operations with live progress) ---------------------------------

const tasks = new Map();

function hasRunningTask() {
  for (const task of tasks.values()) {
    if (task.state === "running") return true;
  }
  return false;
}

function startTask(title, steps, run) {
  const id = crypto.randomBytes(6).toString("hex");
  const task = { id, title, steps: steps.map((label) => ({ label, state: "pending" })), state: "running", log: [], result: null, error: null };
  tasks.set(id, task);
  const publish = () => broadcast("task", task);
  const api = {
    step(index, state = "running") {
      task.steps.forEach((step, stepIndex) => {
        if (stepIndex < index && step.state !== "skipped") step.state = "done";
      });
      if (task.steps[index]) task.steps[index].state = state;
      publish();
    },
    skip(index) {
      if (task.steps[index]) task.steps[index].state = "skipped";
      publish();
    },
    log(text) {
      for (const line of String(text).split(/\r?\n/)) {
        if (line.trim()) task.log.push(line);
      }
      if (task.log.length > 400) task.log.splice(0, task.log.length - 400);
      publish();
    },
  };
  publish();
  Promise.resolve()
    .then(() => run(api))
    .then((result) => {
      task.steps.forEach((step) => { if (step.state === "running" || step.state === "pending") step.state = "done"; });
      task.state = "done";
      task.result = result ?? null;
    })
    .catch((error) => {
      task.steps.forEach((step) => { if (step.state === "running") step.state = "failed"; });
      task.state = "failed";
      task.error = friendlyError(error);
    })
    .finally(() => {
      publish();
      refreshStatus().catch(() => {});
      setTimeout(() => tasks.delete(id), 600000);
      if (clients.size === 0) scheduleIdleExit();
    });
  return task;
}

async function waitForServerState(wanted, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const current = await environment.serverState(serverPort());
    if (wanted.includes(current.state)) return current;
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  throw new Error(`The server did not become ${wanted.join(" or ")} in time.`);
}

// Saving a pilot or creating an account needs GameStore's maintenance lease,
// which only exists while the game server is stopped. On Docker the editor can
// stop it, write, and start it again by itself.
function runWithServerStopped(title, command, payload) {
  return startTask(title, ["Stop the game server", "Write the change", "Start the game server"], async (task) => {
    task.step(0);
    await environment.stopServer((text) => task.log(text));
    await waitForServerState(["offline"], 120000);
    backend.resetData();
    task.step(1);
    const result = await backend.call(command, [], payload);
    task.step(2);
    backend.resetData();
    await environment.startServer((text) => task.log(text));
    return result;
  });
}

// ---- Errors ---------------------------------------------------------------------------

const LEASE_ERROR = /maintenance|owner lease|PERSISTENCE_OWNER|lease/i;

function friendlyError(error) {
  const message = String(error && error.message ? error.message : error);
  if (error && error.code === "DOCKER_UNREACHABLE") {
    return { code: "DOCKER_UNREACHABLE", message, hint: "Start Docker Desktop. The editor reconnects by itself." };
  }
  if (LEASE_ERROR.test(message)) {
    return { code: "SERVER_RUNNING", message, hint: "The game server is using the database. Stop the server, then try again." };
  }
  if (/ECONNREFUSED|not answering|market daemon/i.test(message)) {
    return { code: "MARKET_OFFLINE", message, hint: "The market service is not running. Start it from the Market page." };
  }
  if (/was not found: .*gamestore\.sqlite|authoritative player database was not found/i.test(message)) {
    return { code: "DATABASE_MISSING", message, hint: "The game database has not been created yet. Build it from the Bridge." };
  }
  return { code: "ERROR", message };
}

// ---- HTTP plumbing --------------------------------------------------------------------

function sendJson(res, statusCode, body) {
  const text = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(text);
}

function readBody(req, limit = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error("Request is too large."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch (error) {
        reject(new Error("Request body is not valid JSON."));
      }
    });
    req.on("error", reject);
  });
}

function sendFile(req, res, filePath, contentType, cacheSeconds) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (error) {
    res.writeHead(404).end();
    return;
  }
  const headers = {
    "Content-Type": contentType,
    "Cache-Control": cacheSeconds ? `public, max-age=${cacheSeconds}, immutable` : "no-cache",
    "Accept-Ranges": "bytes",
  };
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || "");
  if (range) {
    const start = range[1] === "" ? Math.max(0, stat.size - Number(range[2])) : Number(range[1]);
    const end = range[1] !== "" && range[2] !== "" ? Math.min(Number(range[2]), stat.size - 1) : stat.size - 1;
    if (start >= stat.size || start > end) {
      res.writeHead(416, { "Content-Range": `bytes */${stat.size}` }).end();
      return;
    }
    res.writeHead(206, { ...headers, "Content-Range": `bytes ${start}-${end}/${stat.size}`, "Content-Length": end - start + 1 });
    fs.createReadStream(filePath, { start, end }).on("error", () => res.destroy()).pipe(res);
    return;
  }
  res.writeHead(200, { ...headers, "Content-Length": stat.size });
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  // A file that vanishes between the stat and the read ends the response
  // instead of leaving it open.
  fs.createReadStream(filePath).on("error", () => res.destroy()).pipe(res);
}

function sendBase64Image(res, base64, contentType) {
  const bytes = Buffer.from(base64, "base64");
  res.writeHead(200, { "Content-Type": contentType, "Cache-Control": "no-cache", "Content-Length": bytes.length });
  res.end(bytes);
}

const UI_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json",
};

function serveUi(req, res, pathname) {
  const relative = pathname === "/" ? "index.html" : decodeURIComponent(pathname.replace(/^\/ui\//, ""));
  const filePath = path.resolve(uiRoot, relative);
  if (!filePath.startsWith(uiRoot + path.sep) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    res.writeHead(404).end();
    return;
  }
  const type = UI_TYPES[path.extname(filePath).toLowerCase()] || "application/octet-stream";
  if (relative === "index.html") {
    const html = fs.readFileSync(filePath, "utf8").replace("__EVEJS_TOKEN__", token);
    res.writeHead(200, {
      "Content-Type": type,
      "Cache-Control": "no-store",
      "Set-Cookie": `${sessionCookieName()}=${token}; Path=/; HttpOnly; SameSite=Strict`,
    });
    res.end(html);
    return;
  }
  sendFile(req, res, filePath, type, 0);
}

// Fallback art when the client is not available.
const PLACEHOLDER_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#1b2a3a"/><stop offset="1" stop-color="#0b121b"/></linearGradient></defs><rect width="64" height="64" rx="10" fill="url(#g)"/><path d="M32 14 46 22v20L32 50 18 42V22z" fill="none" stroke="#5f8fb4" stroke-width="2.5" opacity=".7"/><circle cx="32" cy="32" r="5" fill="#5f8fb4" opacity=".7"/></svg>`;

function sendPlaceholder(res) {
  res.writeHead(200, { "Content-Type": "image/svg+xml", "Cache-Control": "no-cache" });
  res.end(PLACEHOLDER_SVG);
}

// ---- Routes -----------------------------------------------------------------------------

const routes = [];
function route(method, pattern, handler) {
  routes.push({ method, pattern, handler });
}

route("GET", /^\/api\/ping$/, () => ({ app: APP_ID, version: APP_VERSION, pid: process.pid }));

route("GET", /^\/api\/bootstrap$/, async () => {
  const current = await refreshStatus({ redetect: !environment.mode });
  return {
    app: { id: APP_ID, version: APP_VERSION, node: process.version },
    evejs: readVersion(),
    prefs: readPrefs(),
    status: current,
    paths: {
      repoRoot,
      configDir: path.join(repoRoot, "config"),
      localDatabase: localDatabasePath,
    },
  };
});

route("GET", /^\/api\/status$/, () => refreshStatus());
route("POST", /^\/api\/status\/redetect$/, () => refreshStatus({ redetect: true }));

route("GET", /^\/api\/prefs$/, () => readPrefs());
route("PUT", /^\/api\/prefs$/, async ({ body }) => {
  const allowed = {};
  for (const key of Object.keys(DEFAULT_PREFS)) {
    if (Object.prototype.hasOwnProperty.call(body, key)) allowed[key] = body[key];
  }
  const prefs = writePrefs(allowed);
  if (Object.prototype.hasOwnProperty.call(allowed, "deploymentMode")) {
    environment.preferredMode = prefs.deploymentMode;
    await refreshStatus({ redetect: true });
  }
  return prefs;
});

route("POST", /^\/api\/server\/(start|stop|restart)$/, ({ match }) => {
  const action = match[1];
  const labels = { start: "Starting the game server", stop: "Stopping the game server", restart: "Restarting the game server" };
  return startTask(labels[action], [labels[action]], async (task) => {
    task.step(0);
    const onOutput = (text) => task.log(text);
    if (action === "start") await environment.startServer(onOutput);
    if (action === "stop") await environment.stopServer(onOutput);
    if (action === "restart") await environment.restartServer(onOutput);
    backend.resetData();
  });
});

route("POST", /^\/api\/market\/start$/, () =>
  startTask("Starting the market service", ["Start the market service"], async (task) => {
    task.step(0);
    await environment.startMarket((text) => task.log(text));
  }));

route("POST", /^\/api\/docker\/start$/, async () => {
  await environment.startDocker();
  return { ok: true };
});

route("POST", /^\/api\/database\/build$/, () => {
  const script = path.join(repoRoot, "tools", "DatabaseCreator", "CreateDatabase.bat");
  if (!fs.existsSync(script)) throw new Error("tools\\DatabaseCreator\\CreateDatabase.bat was not found.");
  return startTask("Building the game database", ["Build the game database"], (task) => new Promise((resolve, reject) => {
    task.step(0);
    const child = spawn("cmd.exe", ["/d", "/c", script], {
      cwd: path.dirname(script),
      env: process.env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.setEncoding("utf8").on("data", (chunk) => task.log(chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk) => task.log(chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      backend.resetData();
      if (code === 0) resolve({ ok: true });
      else reject(new Error(`The database builder stopped with code ${code}. Its log shows why.`));
    });
  }));
});

route("POST", /^\/api\/open$/, ({ body }) => {
  const targets = {
    config: path.join(repoRoot, "config"),
    database: path.dirname(localDatabasePath),
    logs: path.join(repoRoot, "_local", "logs"),
    repo: repoRoot,
  };
  environment.openFolder(targets[body.target]);
  return { ok: true };
});

route("GET", /^\/api\/tasks\/([a-f0-9]+)$/, ({ match }) => {
  const task = tasks.get(match[1]);
  if (!task) throw Object.assign(new Error("That task is no longer tracked."), { statusCode: 404 });
  return task;
});

// Settings
route("GET", /^\/api\/settings$/, () => backend.call("settings-export"));
route("PUT", /^\/api\/settings$/, async ({ body }) => {
  const result = await backend.call("settings-save", [], { values: body.values || {} });
  const current = await refreshStatus();
  return { ...result, restartRecommended: current.server.state === "online" || current.server.state === "starting" };
});

// Pilots
route("GET", /^\/api\/pilots$/, () => backend.call("pilots"));
route("GET", /^\/api\/pilots\/catalog$/, () => backend.call("pilot-catalog"));
route("GET", /^\/api\/pilots\/(\d+)$/, ({ match }) => backend.call("pilot", [match[1]]));

async function guardedWrite(command, payload, { autoRestart }) {
  const current = await refreshStatus();
  const running = ["online", "starting", "unhealthy"].includes(current.server.state);
  if (running) {
    if (current.mode === "docker" && autoRestart) {
      return { task: runWithServerStopped(command === "pilot-save" ? "Saving pilot" : "Creating account", command, payload) };
    }
    throw Object.assign(new Error("The game server is running."), {
      statusCode: 409,
      code: "SERVER_RUNNING",
      canAutoRestart: current.mode === "docker",
    });
  }
  return backend.call(command, [], payload);
}

route("PUT", /^\/api\/pilots\/(\d+)$/, ({ body }) =>
  guardedWrite("pilot-save", body.pilot, { autoRestart: Boolean(body.autoRestart) }));
route("POST", /^\/api\/accounts$/, ({ body }) =>
  guardedWrite("account-create", body.account, { autoRestart: Boolean(body.autoRestart) }));

route("GET", /^\/api\/types\/search$/, ({ query }) =>
  backend.call("type-search", [query.get("kind") || "item", query.get("q") || ""]));

// Market
route("GET", /^\/api\/market\/status$/, () => backend.call("market-status"));
route("GET", /^\/api\/market\/regions$/, () => backend.call("market-regions"));
route("GET", /^\/api\/market\/orders$/, ({ query }) =>
  backend.call("market-orders", [query.get("owner") || "", query.get("scope") || "char"]));
route("GET", /^\/api\/market\/book$/, ({ query }) =>
  backend.call("market-book", [query.get("region") || "", query.get("type") || ""]));
route("POST", /^\/api\/market\/orders$/, ({ body }) => backend.call("market-place", [], body));
route("PUT", /^\/api\/market\/orders$/, ({ body }) => backend.call("market-modify", [], body));
route("DELETE", /^\/api\/market\/orders\/(\d+)$/, ({ match }) => backend.call("market-cancel", [match[1]]));
route("POST", /^\/api\/market\/seed$/, ({ body }) => backend.call("market-adjust-seed", [], body));

// Alliances
route("GET", /^\/api\/alliances$/, () => backend.call("alliances"));
route("POST", /^\/api\/alliances\/(\d+)\/logo$/, ({ match, body }) =>
  backend.call("alliance-logo-import", [], { allianceID: Number(match[1]), pngBase64: body.pngBase64 }));
route("DELETE", /^\/api\/alliances\/(\d+)\/logo$/, ({ match }) =>
  backend.call("alliance-logo-delete", [], { allianceID: Number(match[1]) }));

// ---- Request handling ------------------------------------------------------------------

async function handleImage(req, res, pathname, query) {
  let match = /^\/img\/type\/(\d+)$/.exec(pathname);
  if (match) {
    const size = Number(query.get("size")) || 64;
    const resPath = client.available ? client.typeImage(Number(match[1]), size) : null;
    const filePath = resPath ? client.resolve(resPath) : null;
    if (filePath) return sendFile(req, res, filePath, ClientResources.contentType(resPath), 86400);
    return sendPlaceholder(res);
  }
  match = /^\/img\/portrait\/(\d+)$/.exec(pathname);
  if (match) {
    try {
      const portrait = await backend.call("pilot-portrait", [match[1], query.get("size") || "256"]);
      if (portrait.found) return sendBase64Image(res, portrait.base64, portrait.contentType);
    } catch (error) {
      // fall through to the initials
    }
    // No portrait yet (the character has never been rendered in game): the UI
    // keeps its initials. 204 rather than 404 keeps the console clean.
    res.writeHead(204, { "Cache-Control": "no-cache" }).end();
    return undefined;
  }
  match = /^\/img\/alliance\/(\d+)$/.exec(pathname);
  if (match) {
    try {
      const logo = await backend.call("alliance-logo", [match[1]]);
      if (logo.pngBase64) return sendBase64Image(res, logo.pngBase64, "image/png");
    } catch (error) {
      // fall through
    }
    return sendPlaceholder(res);
  }
  res.writeHead(404).end();
  return undefined;
}

function hostAllowed(req) {
  const host = String(req.headers.host || "").toLowerCase();
  return host === `127.0.0.1:${activePort}` || host === `localhost:${activePort}`;
}

async function handle(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || "127.0.0.1"}`);
  const { pathname, searchParams: query } = url;

  // DNS-rebinding guard: only answer requests addressed to this loopback port.
  if (!hostAllowed(req)) {
    res.writeHead(421).end();
    return;
  }

  if (pathname === "/" || pathname.startsWith("/ui/")) return serveUi(req, res, pathname);
  if (pathname === "/favicon.ico") return serveUi(req, res, "/ui/favicon.svg");

  if ((pathname.startsWith("/res/") || pathname.startsWith("/img/")) && !hasSessionCookie(req)) {
    res.writeHead(403).end();
    return undefined;
  }
  if (pathname.startsWith("/res/")) {
    const resPath = `res:/${decodeURIComponent(pathname.slice(5))}`;
    const filePath = client.available ? client.resolve(resPath) : null;
    if (!filePath) {
      res.writeHead(404).end();
      return undefined;
    }
    return sendFile(req, res, filePath, ClientResources.contentType(resPath), 86400);
  }
  if (pathname.startsWith("/img/")) return handleImage(req, res, pathname, query);

  if (pathname === "/api/events") {
    if (query.get("token") !== token) {
      res.writeHead(403).end();
      return undefined;
    }
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
    });
    res.write(`event: status\ndata: ${JSON.stringify(status)}\n\n`);
    clients.add(res);
    everConnected = true;
    clearTimeout(idleTimer);
    const heartbeat = setInterval(() => res.write(": beat\n\n"), 15000);
    req.on("close", () => {
      clearInterval(heartbeat);
      clients.delete(res);
      if (clients.size === 0) scheduleIdleExit();
    });
    refreshStatus().catch(() => {});
    return undefined;
  }

  if (pathname.startsWith("/api/")) {
    if (pathname !== "/api/ping" && req.headers["x-evejs-token"] !== token) {
      sendJson(res, 403, { error: { code: "FORBIDDEN", message: "Missing editor session token." } });
      return undefined;
    }
    const entry = routes.find((candidate) => candidate.method === req.method && candidate.pattern.test(pathname));
    if (!entry) {
      sendJson(res, 404, { error: { code: "NOT_FOUND", message: `No route for ${req.method} ${pathname}` } });
      return undefined;
    }
    try {
      const body = ["POST", "PUT", "DELETE"].includes(req.method) ? await readBody(req) : {};
      const result = await entry.handler({ match: entry.pattern.exec(pathname), query, body });
      sendJson(res, 200, result ?? { ok: true });
    } catch (error) {
      const detail = friendlyError(error);
      sendJson(res, error.statusCode || (detail.code === "SERVER_RUNNING" ? 409 : 500), {
        error: { ...detail, code: error.code || detail.code, canAutoRestart: error.canAutoRestart },
      });
    }
    return undefined;
  }

  res.writeHead(404).end();
  return undefined;
}

// ---- Lifecycle ----------------------------------------------------------------------------

let activePort = requestedPort;
const httpServer = http.createServer((req, res) => {
  handle(req, res).catch((error) => {
    if (!res.headersSent) sendJson(res, 500, { error: friendlyError(error) });
    else res.end();
  });
});

function listen(port, attemptsLeft) {
  httpServer.once("error", (error) => {
    if (error.code === "EADDRINUSE" && attemptsLeft > 0) {
      listen(port + 1, attemptsLeft - 1);
      return;
    }
    process.stderr.write(`[eve.js] Could not start the Config Editor: ${error.message}\n`);
    process.exit(1);
  });
  httpServer.listen(port, "127.0.0.1", () => {
    activePort = httpServer.address().port;
    const url = `http://127.0.0.1:${activePort}/`;
    fs.writeFileSync(instancePath, JSON.stringify({ app: APP_ID, port: activePort, url, pid: process.pid, startedAt: new Date().toISOString() }, null, 2));
    process.stdout.write(`EVEJS_CONFIG_EDITOR_READY ${url}\n`);
    scheduleIdleExit();
    scheduleStatus();
    client.load();
    refreshStatus({ redetect: true }).then(loadTypeIcons).catch(() => {});
  });
}

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    const instance = JSON.parse(fs.readFileSync(instancePath, "utf8"));
    if (instance.pid === process.pid) fs.unlinkSync(instancePath);
  } catch (error) {
    // already gone
  }
  backend.shutdown();
  for (const res of clients) res.end();
  httpServer.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.on("uncaughtException", (error) => {
  process.stderr.write(`[eve.js] ${error && error.stack ? error.stack : error}\n`);
});

listen(requestedPort, 20);
