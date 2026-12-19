"use strict";
/**
 * b23 O6: the panel process's player mode, over a real socket.
 *
 *   node --test tools/lu-monitor/panelPlayerMode.test.js
 *
 * The Monitor starts as the player Monitor. Only the player page and its reads answer; every other
 * route is 403 PLAYER_MODE whatever its query says. The corner button's switch is a same-origin
 * JSON POST, and a restart (a new server) is the player Monitor again.
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { describe, it, before, after, beforeEach, afterEach } = require("node:test");

const panel = require("./panel.js");

const TOKEN = "player-mode-token";
const bridgeCalls = [];
let bridgeServer;
let bridgePort;
let workdir;
let handshakePath;

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

// A stand-in for the in-game bridge: records what it is asked and answers each player route.
function bridgeHandler(request, response) {
  const chunks = [];
  request.on("data", (chunk) => chunks.push(chunk));
  request.on("end", () => {
    const send = (payload) => {
      const body = Buffer.from(JSON.stringify(payload));
      response.writeHead(200, { "Content-Type": "application/json", "Content-Length": body.length });
      response.end(body);
    };
    if (request.url === "/health") { send({ ok: true, service: "luMonitorBridge" }); return; }
    if (request.headers.authorization !== `Bearer ${TOKEN}`) { send({ ok: false }); return; }
    bridgeCalls.push([request.method, request.url, Buffer.concat(chunks).toString("utf8")]);
    if (request.url.startsWith("/player/market/orders")) send({ ok: true, debug: false, orders: { running: true, rows: [] } });
    else if (request.url.startsWith("/player/killmails")) send({ ok: true, available: true, rows: [] });
    else if (request.url === "/player/settings") send({ ok: true, revision: "r", settings: [] });
    else if (request.url === "/player/character") send({ ok: true, character: { characterID: 90000001, characterName: "Pilot", balance: 5 } });
    else send({ ok: true, operator: true });
  });
}

function call(port, method, route, { body = null, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === null ? null : (typeof body === "string" ? body : JSON.stringify(body));
    const request = http.request({ host: "127.0.0.1", port, method, path: route,
      headers: { ...(data !== null ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) } : {}),
        ...headers } }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = JSON.parse(text); } catch { json = null; }
        resolve({ status: response.statusCode, text, json });
      });
    });
    request.on("error", reject);
    if (data !== null) request.write(data);
    request.end();
  });
}

const stubIconBook = { available: false, problem: "none", clientBuild: null, generatedAtMs: 0,
  chromeNames: () => [], iconFileForType: () => null, renderFileForType: () => null, chromeFile: () => null, read: () => null };

describe("b23 O6 player mode", () => {
  let server;
  let port;

  before(async () => {
    bridgeServer = http.createServer(bridgeHandler);
    bridgePort = await listen(bridgeServer);
    workdir = fs.mkdtempSync(path.join(os.tmpdir(), "lu-monitor-player-"));
    handshakePath = path.join(workdir, "bridge.json");
    fs.writeFileSync(handshakePath, JSON.stringify({ host: "127.0.0.1", port: bridgePort, token: TOKEN, pid: 1, startedAtMs: 0 }));
  });

  after(() => {
    bridgeServer.close();
    fs.rmSync(workdir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    bridgeCalls.length = 0;
    // The default: no startMode given is the player Monitor, as every real start is.
    server = panel.buildServer({ dbPath: path.join(workdir, "gamestore.sqlite"), handshakePath, iconBook: stubIconBook,
      mapPath: null });
    port = await listen(server);
  });

  afterEach(() => server.close());

  it("opens as the player Monitor: / is the player page with the four views and the Debug button", async () => {
    const mode = await call(port, "GET", "/api/mode");
    assert.equal(mode.json.mode, "player");
    const page = await call(port, "GET", "/");
    assert.equal(page.status, 200);
    for (const label of ["Market", "Killmails", "Atlas", "Sandbox options"]) assert.match(page.text, new RegExp(`>${label}<`));
    // #533 then #561 Layout A: a labelled "Debug mode" button in the header, and the box it opens to ask first.
    assert.match(page.text, /id="debugbtn"[^>]*>Debug mode<\/button>/, "a Debug button with a visible label");
    assert.match(page.text, /id="debugask"[^>]*role="dialog"/);
    assert.match(page.text, /app\/player\.js/);
    assert.doesNotMatch(page.text, /app\/main\.js/);
    assert.equal((await call(port, "GET", "/app/player.js")).status, 200);
    assert.equal((await call(port, "GET", "/app/player.css")).status, 200);
    // #558 #561: the shared style sheet and the Market module are player files too.
    for (const route of ["/app/playerTheme.css", "/app/playerMarket.js", "/app/playerMarketBrowser.js"]) {
      assert.equal((await call(port, "GET", route)).status, 200, route);
    }
    // b26 #532: the killmail page and the fitting ring it draws.
    for (const route of ["/app/playerKillmail.js", "/app/playerKillmail.css", "/app/fitting.js", "/app/core.js", "/app/art.js", "/api/art"]) {
      assert.equal((await call(port, "GET", route)).status, 200, route);
    }
    for (const route of ["/icon/587", "/render/587", "/chrome/fitting%2Fmoduleframe"]) {
      assert.notEqual((await call(port, "GET", route)).status, 403, `${route}: client art is served in player mode`);
    }
  });

  it("refuses every operator route with 403 PLAYER_MODE, whatever the query says", async () => {
    const refused = [
      "/api/map/traffic", "/api/market/orders?debug=1&owner=faction",
      // The player Order list is gone (Monitor UI v1): its old route is refused like any operator route.
      "/api/player/market/orders?regionID=10000002&debug=1",
      "/api/market/station?stationID=60003760&debug=1", "/api/features", "/api/market/stock-check?stationID=60003760",
      "/api/territory", "/api/territory/resources", "/api/resource-sites", "/api/gas-sites?system=30000142",
      "/api/universe/settings", "/api/universe", "/api/events", "/api/fleets?all=1", "/api/fleet?id=x", "/api/pilots",
      "/api/pilots/systems?all=1", "/api/conflicts", "/api/losses", "/api/battles", "/api/battle?id=g1", "/api/hiring",
      "/api/contracts", "/api/bots", "/api/traffic", "/api/industry", "/api/market", "/api/alliance", "/api/fit",
      "/api/fitdetail", "/api/calls", "/api/doctrines", "/api/authored/map", "/api/authored/context", "/api/killmail?id=1",
      "/app/main.js", "/app/market.js", "/app/panel.css", "/app/inspector.js", "/app/economy.js",
    ];
    // Review 19 Nov: a comment pasted mid-line once silently dropped these three from the list above. They stay listed.
    for (const route of ["/api/market/station?stationID=60003760&debug=1", "/api/features",
      "/api/market/stock-check?stationID=60003760"]) {
      assert.ok(refused.includes(route), `${route} is checked for 403 in player mode`);
    }
    for (const route of refused) {
      const answer = await call(port, "GET", route);
      assert.equal(answer.status, 403, `${route} must be closed in player mode`);
      assert.equal(answer.json && answer.json.error, "PLAYER_MODE", route);
    }
    for (const route of ["/api/hire", "/api/rats", "/api/teleport", "/api/universe/settings", "/api/authored/map", "/api/features"]) {
      const answer = await call(port, "POST", route, { body: { characterID: 1 }, headers: { "Sec-Fetch-Site": "same-origin" } });
      assert.equal(answer.status, 403, `POST ${route} must be closed in player mode`);
    }
    assert.equal(bridgeCalls.length, 0, "nothing refused reached the bridge");
  });

  it("answers the player reads through the bridge's /player routes only", async () => {
    await call(port, "GET", "/api/player/killmails?page=2");
    await call(port, "GET", "/api/player/settings");
    await call(port, "GET", "/api/player/market/station?stationID=60003760&debug=1");
    await call(port, "GET", "/api/player/killmail?id=501&debug=1");
    assert.equal((await call(port, "GET", "/api/stations?q=jita")).status, 200, "b26 L5: the station box answers in player mode");
    await call(port, "GET", "/api/player/features");
    assert.deepEqual(bridgeCalls.map(([method, url]) => [method, url]), [
      ["GET", "/player/killmails?page=2&kind=all"],
      ["GET", "/player/settings"],
      ["GET", "/player/market/station?stationID=60003760"],
      ["GET", "/player/killmail?id=501"],
      ["GET", "/player/features"],
    ], "debug, owner and faction are not even forwarded");
  });

  it("the header character comes through the bridge with the image server's portrait, and is a player route", async () => {
    const answer = await call(port, "GET", "/api/player/character");
    assert.equal(answer.status, 200);
    assert.deepEqual(bridgeCalls.map(([method, url]) => [method, url]), [["GET", "/player/character"]]);
    assert.deepEqual(answer.json.character, { characterID: 90000001, characterName: "Pilot", balance: 5,
      portraitUrl: "http://127.0.0.1:26001/characters/90000001/portrait?size=128" });
    assert.equal((await call(port, "GET", "/api/player/character", { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 200, "a read, like the others");
  });

  it("settings and mode writes need same-origin and a JSON body; a cross-site write changes nothing", async () => {
    const crossSite = await call(port, "POST", "/api/player/settings",
      { body: { expectedRevision: "r", changes: { sandboxRatLootChanceMultiplier: 5 } }, headers: { "Sec-Fetch-Site": "cross-site" } });
    assert.equal(crossSite.status, 403);
    const crossMode = await call(port, "POST", "/api/mode", { body: { mode: "debug" }, headers: { "Sec-Fetch-Site": "cross-site" } });
    assert.equal(crossMode.status, 403);
    const form = await call(port, "POST", "/api/mode", { body: "mode=debug",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "Sec-Fetch-Site": "same-origin" } });
    assert.equal(form.status, 415);
    assert.equal(bridgeCalls.length, 0, "no refused write reached the bridge");
    assert.equal((await call(port, "GET", "/api/mode")).json.mode, "player");

    const saved = await call(port, "POST", "/api/player/settings",
      { body: { expectedRevision: "r", changes: { sandboxRatLootChanceMultiplier: 5 } }, headers: { "Sec-Fetch-Site": "same-origin" } });
    assert.equal(saved.status, 200);
    assert.deepEqual(bridgeCalls.map(([method, url]) => [method, url]), [["POST", "/player/settings"]]);
    assert.deepEqual(JSON.parse(bridgeCalls[0][2]), { expectedRevision: "r", changes: { sandboxRatLootChanceMultiplier: 5 } });
  });

  it("the corner switch opens the operator Monitor; Player view and a restart close it again", async () => {
    const bad = await call(port, "POST", "/api/mode", { body: { mode: "admin" }, headers: { "Sec-Fetch-Site": "same-origin" } });
    assert.equal(bad.status, 400);
    const toDebug = await call(port, "POST", "/api/mode", { body: { mode: "debug" }, headers: { "Sec-Fetch-Site": "same-origin" } });
    assert.equal(toDebug.json.mode, "debug");
    const page = await call(port, "GET", "/");
    assert.match(page.text, /app\/main\.js/);
    assert.match(page.text, /id="playerview"/);
    const operator = await call(port, "GET", "/api/universe/settings");
    assert.equal(operator.status, 200, "debug mode serves today's routes");
    const back = await call(port, "POST", "/api/mode", { body: { mode: "player" }, headers: { "Sec-Fetch-Site": "same-origin" } });
    assert.equal(back.json.mode, "player");
    assert.equal((await call(port, "GET", "/api/universe/settings")).status, 403);

    await call(port, "POST", "/api/mode", { body: { mode: "debug" }, headers: { "Sec-Fetch-Site": "same-origin" } });
    const restarted = panel.buildServer({ dbPath: path.join(workdir, "gamestore.sqlite"), handshakePath, iconBook: stubIconBook,
      mapPath: null });
    const restartedPort = await listen(restarted);
    try {
      assert.equal((await call(restartedPort, "GET", "/api/mode")).json.mode, "player", "a restart is the player Monitor");
    } finally {
      restarted.close();
    }
  });

  it("PR 805: the character pick is a same-origin, JSON-body-only write that never reaches the bridge", async () => {
    const before = bridgeCalls.length;
    const form = await call(port, "POST", "/api/player/character", { body: "characterID=2",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "Sec-Fetch-Site": "same-origin" } });
    assert.equal(form.status, 415);
    assert.equal(form.json.error, "JSON body required");
    const plain = await call(port, "POST", "/api/player/character", { body: "{\"characterID\":2}",
      headers: { "Content-Type": "text/plain", "Sec-Fetch-Site": "same-origin" } });
    assert.equal(plain.status, 415, "a text/plain body is refused too");
    const cross = await call(port, "POST", "/api/player/character", { body: { characterID: 2 }, headers: { "Sec-Fetch-Site": "cross-site" } });
    assert.equal(cross.status, 403);
    assert.equal(bridgeCalls.length, before, "no refused pick reached the bridge");
    const ok = await call(port, "POST", "/api/player/character", { body: { characterID: 90000002 }, headers: { "Sec-Fetch-Site": "same-origin" } });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.json, { ok: true, characterID: 90000002 });
    await call(port, "POST", "/api/player/character", { body: { characterID: 0 }, headers: { "Sec-Fetch-Site": "same-origin" } });
  });

  it("b26 #530: the player Sandbox's LU features save through /player/features with a JSON body only", async () => {
    const form = await call(port, "POST", "/api/player/features", { body: "x=1",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "Sec-Fetch-Site": "same-origin" } });
    assert.equal(form.status, 415);
    const cross = await call(port, "POST", "/api/player/features", { body: { expectedRevision: "r", changes: {} },
      headers: { "Sec-Fetch-Site": "cross-site" } });
    assert.equal(cross.status, 403);
    const saved = await call(port, "POST", "/api/player/features", { body: { expectedRevision: "r",
      changes: { livingUniverseNoobMinersEnabled: true } }, headers: { "Sec-Fetch-Site": "same-origin" } });
    assert.equal(saved.status, 200);
    assert.deepEqual(bridgeCalls.map(([method, url]) => [method, url]), [["POST", "/player/features"]]);
    assert.deepEqual(JSON.parse(bridgeCalls[0][2]), { expectedRevision: "r", changes: { livingUniverseNoobMinersEnabled: true } });
  });
});
