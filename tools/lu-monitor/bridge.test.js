"use strict";
// Tests for the panel's half of hiring.
//
//   node --test bridge.test.js
//
// Covers bridge.js against a stub HTTP server standing in for the in-server
// bridge, and the two panel.js routes that carry a hire. The game server is
// never started; what is proved here is that the panel discovers the bridge,
// sends the right thing, and stays useful when the bridge is not there.
//
// The service's own half is tested by bridge_service.test.js, beside this file.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { describe, it, before, after, beforeEach, afterEach } = require("node:test");

const { Bridge, defaultHandshakePath } = require("./bridge.js");
const panel = require("./panel.js");

// Stands in for _secondary/luMonitor/server.js. Records what it is sent.
const stub = {
  token: "test-token",
  identifyAsBridge: true,
  received: [],
  contextPayload: { ok: true, catalog: [], pilots: [] },
  hirePayload: {
    success: true,
    message: "#1 commissioned.",
    command: "/hireling hire crew venture_crew",
  },
  hireStatus: 200,
  fitPayload: {
    ok: true,
    available: true,
    inSpace: true,
    ship: { entityID: 1, typeID: 587, typeName: "Rifter", slots: {}, emptySlots: {} },
    targets: [],
  },
  fitDetailPayload: {
    ok: true,
    available: true,
    ship: {
      entityID: 0, typeID: 587, typeName: "Rifter", virtual: true,
      slots: {}, emptySlots: {}, cargo: { available: true, holds: [] },
    },
  },
  pilotsPayload: {
    ok: true, available: true, scanned: 4998, matched: 3,
    pilots: [{ actorID: "actor-1", name: "Aidonis Kaminen", shipTypeID: 587 }],
  },
  conflictsPayload: {
    ok: true, available: true,
    encounters: [{
      encounterID: "e-1", systemID: 30002659, systemName: "Perold",
      kind: "ambush", shipCount: 6, observed: false, endsInSeconds: 45,
    }],
  },
  universePayload: { ok: true, running: true, population: { actors: 4998 } },
  industryPayload: {
    ok: true, running: true,
    corporations: [{ corporationID: 1000127, corporationName: "Guristas Production" }],
    detail: null,
  },
  universeSettingsPayload: { ok: true, revision: "abc123", settings: [] },
  server: null,
  port: 0,
};

function stubHandler(request, response) {
  const send = (status, payload) => {
    const body = Buffer.from(JSON.stringify(payload), "utf8");
    response.writeHead(status, {
      "Content-Type": "application/json",
      "Content-Length": body.length,
    });
    response.end(body);
  };
  const authorized = () =>
    request.headers.authorization === `Bearer ${stub.token}`;

  if (request.method === "GET") {
    // /health is unauthenticated in the real service, which is what makes it
    // usable as a liveness probe when the token has gone missing.
    if (request.url === "/health") {
      send(200, stub.identifyAsBridge
        ? { ok: true, service: "luMonitorBridge" }
        : { ok: true });
      return;
    }
    if (!authorized()) {
      send(401, { ok: false, error: "bad or missing bridge token" });
      return;
    }
    if (request.url === "/context") {
      send(200, stub.contextPayload);
    } else if (request.url === "/universe") {
      stub.received.push([request.url, null]);
      send(200, stub.universePayload);
    } else if (request.url === "/universe/settings") {
      stub.received.push([request.url, null]);
      send(200, stub.universeSettingsPayload);
    } else if (request.url.startsWith("/fitdetail")) {
      // Before /fit, which it would otherwise be swallowed by.
      stub.received.push([request.url, null]);
      send(200, stub.fitDetailPayload);
    } else if (request.url.startsWith("/industry")) {
      stub.received.push([request.url, null]);
      send(200, stub.industryPayload);
    } else if (request.url.startsWith("/pilots")) {
      stub.received.push([request.url, null]);
      send(200, stub.pilotsPayload);
    } else if (request.url.startsWith("/fleets")) {
      stub.received.push([request.url, null]);
      send(200, { ok: true, available: true, matched: 0, fleets: [] });
    } else if (request.url.startsWith("/fleet?")) {
      stub.received.push([request.url, null]);
      send(200, { ok: true, available: true, status: "docked", fleet: null, systemID: 30000142 });
    } else if (request.url.startsWith("/conflicts")) {
      stub.received.push([request.url, null]);
      send(200, stub.conflictsPayload);
    } else if (request.url.startsWith("/losses")) {
      stub.received.push([request.url, null]);
      send(200, { ok: true, available: true, total: 1, rows: [{ actorID: "a-1", systemName: "Perold" }] });
    } else if (request.url.startsWith("/events")) {
      stub.received.push([request.url, null]);
      send(200, { ok: true, available: true, cursor: 5, events: [{ atMs: 5, kind: "loss", text: "{0}", refs: [] }] });
    } else if (request.url.startsWith("/doctrines")) {
      stub.received.push([request.url, null]);
      send(200, { ok: true, available: true, doctrines: [{ doctrineID: "d-1", pilotCount: null, lint: [] }] });
    } else if (request.url.startsWith("/fit")) {
      // The one route that carries a parameter, so the whole URL is recorded.
      stub.received.push([request.url, null]);
      send(200, stub.fitPayload);
    } else {
      send(404, { ok: false, error: "no such route" });
    }
    return;
  }

  if (request.method === "POST") {
    if (!authorized()) {
      send(401, { ok: false, error: "bad or missing bridge token" });
      return;
    }
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? JSON.parse(raw) : {};
      stub.received.push([request.url, body]);
      send(stub.hireStatus, stub.hirePayload);
    });
  }
}

// Stands in for icons.js. Only the six members panel.js touches, so an icon
// route can be exercised without an EVE client on the machine running the test.
const STUB_ICON_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("png"),
]);
const stubIconBook = {
  available: true,
  problem: null,
  clientBuild: "3396210",
  generatedAtMs: 1_700_000_000_000,
  chromeNames: () => ["fitting/moduleframe"],
  iconFileForType: (typeID) => (Number(typeID) === 587 ? "icon:587" : null),
  renderFileForType: (typeID) => (Number(typeID) === 587 ? "render:587" : null),
  chromeFile: (name) => (name === "fitting/moduleframe" ? "chrome:frame" : null),
  read: (handle) => (handle
    ? { bytes: STUB_ICON_BYTES, contentType: "image/png" }
    : null),
};

function listen(server, host = "127.0.0.1", port = 0) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve(server.address().port));
  });
}

function makeWorkdir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "lu-monitor-test-"));
}

function writeHandshake(handshakePath, overrides = {}) {
  const payload = {
    host: "127.0.0.1",
    port: stub.port,
    token: stub.token,
    pid: 1234,
    startedAtMs: 0,
    ...overrides,
  };
  fs.writeFileSync(handshakePath, JSON.stringify(payload));
  return payload;
}

describe("handshake discovery", () => {
  it("handshake sits in _local beside the game store", () => {
    const db = path.join("G:", path.sep, "tree", "_local", "gameStore", "gamestore.sqlite");
    const expected = path.join("G:", path.sep, "tree", "_local", "luMonitor", "bridge.json");
    assert.equal(defaultHandshakePath(db), expected);
  });

  it("Windows handshake discovery is stable on a non-Windows monitor host", () => {
    const db = "G:\\tree\\_local\\gameStore\\gamestore.sqlite";
    const expected = "G:\\tree\\_local\\luMonitor\\bridge.json";
    assert.equal(defaultHandshakePath(db), expected);
  });

  it("an unusual db path still yields a path", () => {
    // It will not exist, which the panel reports as "offline" -- much better
    // than raising while the read-only half of the panel is working fine.
    assert.ok(defaultHandshakePath("scratch.sqlite").endsWith("bridge.json"));
  });
});

describe("bridge client", () => {
  let workdir;
  let handshakePath;

  before(async () => {
    stub.server = http.createServer(stubHandler);
    stub.port = await listen(stub.server);
  });

  after(() => {
    stub.server.close();
  });

  beforeEach(() => {
    stub.received = [];
    stub.hireStatus = 200;
    stub.identifyAsBridge = true;
    stub.hirePayload = {
      success: true,
      message: "#1 commissioned.",
      command: "/hireling hire crew venture_crew",
    };
    workdir = makeWorkdir();
    handshakePath = path.join(workdir, "bridge.json");
  });

  afterEach(() => {
    fs.rmSync(workdir, { recursive: true, force: true });
  });

  describe("offline", () => {
    it("a missing handshake reads as offline, not as an error", async () => {
      // probePort null because this machine may well have a real bridge up on
      // the default port, and that would send the answer down the other branch.
      const answer = await new Bridge(handshakePath, { probePort: null }).context();
      assert.equal(answer.online, false);
      assert.match(answer.error, /not running/);
    });

    it("a live bridge with no handshake asks for a restart", async () => {
      // The third case, and the one that reads as the second if you guess.
      //
      // A stopped server and a running server whose handshake was deleted look
      // identical from the file alone, and want opposite advice. The token is
      // only ever written once, at listen, so nothing short of a restart will
      // put it back -- saying "the server is not running" would send someone
      // looking in the wrong place.
      const answer = await new Bridge(handshakePath, { probePort: stub.port }).context();
      assert.equal(answer.online, false);
      assert.match(answer.error, /handshake file is/);
      assert.match(answer.error, /Restart the server/);
      assert.doesNotMatch(answer.error, /not running/);
    });

    it("something else on the probe port is not mistaken for the bridge", async () => {
      // /health has to identify itself; any old listener will not do.
      stub.identifyAsBridge = false;
      try {
        const answer = await new Bridge(handshakePath, { probePort: stub.port }).context();
        assert.match(answer.error, /not running/);
      } finally {
        stub.identifyAsBridge = true;
      }
    });

    it("a corrupt handshake is reported", async () => {
      fs.writeFileSync(handshakePath, "{ not json");
      const answer = await new Bridge(handshakePath).context();
      assert.equal(answer.online, false);
      assert.match(answer.error, /unreadable/);
    });

    it("a handshake missing its token is refused before any request", async () => {
      writeHandshake(handshakePath, { token: null });
      const answer = await new Bridge(handshakePath).context();
      assert.equal(answer.online, false);
      assert.match(answer.error, /port or token/);
    });

    it("a stale handshake says so rather than hanging up silently", async () => {
      // The server was killed without running its shutdown hook, so the file
      // outlives the listener.
      writeHandshake(handshakePath, { port: 9 });
      const answer = await new Bridge(handshakePath).context();
      assert.equal(answer.online, false);
      assert.match(answer.error, /nothing is listening/);
    });

    it("a wrong token surfaces the status code", async () => {
      writeHandshake(handshakePath, { token: "wrong" });
      const answer = await new Bridge(handshakePath).context();
      assert.equal(answer.online, false);
      assert.match(answer.error, /401/);
    });
  });

  describe("requests", () => {
    it("context is returned and marked online", async () => {
      writeHandshake(handshakePath);
      stub.contextPayload = {
        ok: true,
        crewModeEnabled: true,
        catalog: [{ crewTypeID: "venture_crew" }],
        pilots: [{ characterID: 90000001 }],
      };
      const answer = await new Bridge(handshakePath).context();
      assert.equal(answer.online, true);
      assert.equal(answer.crewModeEnabled, true);
      assert.equal(answer.catalog[0].crewTypeID, "venture_crew");
    });

    it("a crew hire posts the crew type", async () => {
      writeHandshake(handshakePath);
      const answer = await new Bridge(handshakePath).hire(90000001, {
        crewTypeID: "venture_crew",
      });
      assert.equal(answer.online, true);
      assert.equal(answer.success, true);
      assert.deepEqual(stub.received, [
        ["/hire", { characterID: 90000001, crewTypeID: "venture_crew" }],
      ]);
    });

    it("a legacy hire posts the role instead", async () => {
      writeHandshake(handshakePath);
      await new Bridge(handshakePath).hire(90000001, { role: "miner" });
      assert.deepEqual(stub.received, [
        ["/hire", { characterID: 90000001, role: "miner" }],
      ]);
    });

    it("a rat spawn posts the pool, the amount and the delivery", async () => {
      writeHandshake(handshakePath);
      const answer = await new Bridge(handshakePath).rats(90000001, {
        poolID: "guristas", amount: 5, delivery: "warp",
      });
      assert.equal(answer.online, true);
      assert.deepEqual(stub.received, [
        ["/rats", {
          characterID: 90000001, poolID: "guristas", amount: 5, delivery: "warp",
        }],
      ]);
    });

    it("a clear posts only its scope", async () => {
      writeHandshake(handshakePath);
      await new Bridge(handshakePath).ratClear(90000001, { scope: "grid" });
      assert.deepEqual(stub.received, [
        ["/ratclear", { characterID: 90000001, scope: "grid" }],
      ]);
    });

    it("a wreck clear posts only its scope", async () => {
      writeHandshake(handshakePath);
      await new Bridge(handshakePath).wreckClear(90000001, { scope: "system" });
      assert.deepEqual(stub.received, [
        ["/wreckclear", { characterID: 90000001, scope: "system" }],
      ]);
    });

    it("a teleport posts the character and the system it is jumping to", async () => {
      writeHandshake(handshakePath);
      await new Bridge(handshakePath).teleport(90000001, { systemID: 30002659 });
      assert.deepEqual(stub.received, [
        // The anchor and the flight are optional and default to "no opinion":
        // the system alone still means the system's own spawn point.
        ["/teleport", {
          characterID: 90000001, systemID: 30002659, anchorID: 0, flightID: "",
        }],
      ]);
    });

    it("a 409 teleport comes back as a refusal in the server's words", async () => {
      // performTeleport refuses an offline character with 409 and a message.
      // Keeping only `error` used to lose that reason entirely.
      writeHandshake(handshakePath);
      stub.hireStatus = 409;
      stub.hirePayload = {
        success: false,
        message: "That character is not logged in. A jump moves the ship that " +
          "character is flying, so the character has to be online.",
      };
      const answer = await new Bridge(handshakePath).teleport(90000001, { systemID: 30002659 });
      assert.equal(answer.online, true);
      assert.equal(answer.success, false);
      assert.match(answer.message, /not logged in/);
    });

    it("a non-2xx answer without a refusal still reads as a fault, with its message", async () => {
      writeHandshake(handshakePath);
      stub.hireStatus = 500;
      stub.hirePayload = { success: false, message: "The teleport threw." };
      const answer = await new Bridge(handshakePath).teleport(90000001, { systemID: 30002659 });
      assert.equal(answer.online, false);
      assert.match(answer.error, /HTTP 500: The teleport threw\./);
    });

    it("a skirmish posts the character and nothing it was not given", async () => {
      writeHandshake(handshakePath);
      await new Bridge(handshakePath).allianceSkirmish(90000001);
      assert.deepEqual(stub.received, [
        ["/allianceskirmish", {
          characterID: 90000001, hullsPerSide: 0, shipClass: "", separationMeters: 0,
        }],
      ]);
    });

    it("an FC duel posts the character, the hull count and the class", async () => {
      writeHandshake(handshakePath);
      await new Bridge(handshakePath).fcDuel(90000001);
      assert.deepEqual(stub.received, [
        ["/fcduel", {
          characterID: 90000001, hullsPerSide: 0, shipClass: "", separationMeters: 0,
        }],
      ], "no station step asked for is no station step posted -- zero would mean one station");
    });

    it("an FC duel posts a station step of zero when that is what was asked for", async () => {
      writeHandshake(handshakePath);
      await new Bridge(handshakePath).fcDuel(90000001, {
        separationMeters: 25000,
        stationStepMeters: 0,
      });
      assert.deepEqual(stub.received, [
        ["/fcduel", {
          characterID: 90000001,
          hullsPerSide: 0,
          shipClass: "",
          separationMeters: 25000,
          stationStepMeters: 0,
        }],
      ]);
    });

    it("a mixed duel posts the character, the hull count and the fixed class", async () => {
      writeHandshake(handshakePath);
      await new Bridge(handshakePath).mixedDuel(90000001, { shipClass: "battleship" });
      assert.deepEqual(stub.received, [
        ["/mixedduel", {
          characterID: 90000001, hullsPerSide: 0, shipClass: "battleship", separationMeters: 0,
        }],
      ]);
    });

    it("a __proto__ class is sent as an own key and does not pollute Object.prototype", async () => {
      writeHandshake(handshakePath);
      const sides = JSON.parse('[{"__proto__":{"sniper":5},"battleship":{"sniper":2}},{"battleship":{"sniper":2}}]');
      await new Bridge(handshakePath).mixedDuel(90000001, { sides });
      assert.equal(({}).sniper, undefined);
      assert.ok(Object.keys(stub.received[0][1].sides[0]).includes("__proto__"));
    });

    it("a mixed duel posts each side's order of battle as integers", async () => {
      writeHandshake(handshakePath);
      await new Bridge(handshakePath).mixedDuel(90000001, {
        separationMeters: 30000,
        sides: [
          { battleship: { sniper: "5", brawler: 10 }, cruiser: { sniper: 5, brawler: 0 } },
          { battleship: { sniper: 5 }, cruiser: { brawler: 15 }, dreadnought: { brawler: 99 } },
        ],
      });
      assert.deepEqual(stub.received, [
        ["/mixedduel", {
          characterID: 90000001,
          hullsPerSide: 0,
          shipClass: "",
          separationMeters: 30000,
          sides: [
            // Zeroes are dropped; a class the doctrine does not author is KEPT and
            // sent, so the spawner refuses it by name instead of the panel
            // deleting it silently (issue 639).
            { battleship: { sniper: 5, brawler: 10 }, cruiser: { sniper: 5 } },
            { battleship: { sniper: 5 }, cruiser: { brawler: 15 }, dreadnought: { brawler: 99 } },
          ],
        }],
      ]);
    });

    // The reason effort 2's role AI shipped and was never flown: these two keys
    // were not on the bridge's lists, and the filter is silent, so a panel that
    // asked for logi and tackle sent a duel with neither and said nothing.
    it("a mixed duel forwards logi, tackle and frigates", async () => {
      writeHandshake(handshakePath);
      await new Bridge(handshakePath).mixedDuel(90000001, {
        sides: [
          { cruiser: { logi: 2 }, frigate: { tackle: 3 } },
          { cruiser: { logi: 2 }, frigate: { tackle: 3 } },
        ],
      });
      assert.deepEqual(stub.received[0][1].sides, [
        { cruiser: { logi: 2 }, frigate: { tackle: 3 } },
        { cruiser: { logi: 2 }, frigate: { tackle: 3 } },
      ]);
    });

    // A class/role pair with no authored fit is forwarded, not dropped: the
    // spawner refuses it with a message naming what it could not build, and a
    // refusal you can read beats a count that quietly went missing.
    it("a class and role the doctrine does not pair is forwarded for the spawner to refuse", async () => {
      writeHandshake(handshakePath);
      await new Bridge(handshakePath).mixedDuel(90000001, {
        sides: [{ frigate: { sniper: 4 } }, {}],
      });
      assert.deepEqual(stub.received[0][1].sides, [{ frigate: { sniper: 4 } }, {}]);
    });

    it("an order posts the contract selector and the verb", async () => {
      writeHandshake(handshakePath);
      const answer = await new Bridge(handshakePath).order(90000001, {
        contract: "#1",
        order: "follow",
      });
      assert.equal(answer.online, true);
      assert.deepEqual(stub.received, [
        ["/order", { characterID: 90000001, contract: "#1", order: "follow" }],
      ]);
    });

    it("a fit read carries the character in the query string", async () => {
      writeHandshake(handshakePath);
      const answer = await new Bridge(handshakePath).fit(90000001);
      assert.equal(answer.online, true);
      assert.equal(answer.ship.typeName, "Rifter");
      assert.deepEqual(stub.received, [["/fit?characterID=90000001", null]]);
    });

    it("a refusal is online and unsuccessful, which are different things", async () => {
      writeHandshake(handshakePath);
      stub.hirePayload = {
        success: false,
        message: "Dock before commissioning a mining crew.",
        command: "/hireling hire crew venture_crew",
      };
      const answer = await new Bridge(handshakePath).hire(90000001, {
        crewTypeID: "venture_crew",
      });
      assert.equal(answer.online, true);
      assert.equal(answer.success, false);
      assert.match(answer.message, /Dock before/);
    });

    it("the token is re-read each call, so a restart needs no panel restart", async () => {
      writeHandshake(handshakePath, { token: "stale" });
      const first = await new Bridge(handshakePath).context();
      assert.equal(first.online, false);
      writeHandshake(handshakePath);
      const second = await new Bridge(handshakePath).context();
      assert.equal(second.online, true);
    });
  });

  describe("panel routes", () => {
    // The panel's own HTTP surface, exercised over a real socket.
    let panelServer;
    let panelPort;

    beforeEach(async () => {
      writeHandshake(handshakePath);
      stub.contextPayload = {
        ok: true,
        crewModeEnabled: true,
        catalog: [],
        pilots: [{ characterID: 90000001, dockedLocationID: 60003760 }],
      };
      panelServer = panel.buildServer({ startMode: "debug",
        dbPath: path.join(workdir, "gamestore.sqlite"),
        pollMs: 5000,
        quiet: true,
        handshakePath,
        // Injected rather than loaded, so these cases pass identically on a
        // machine with an EVE client and on one without. icons.test.js covers
        // the loader itself.
        iconBook: stubIconBook,
      });
      panelPort = await listen(panelServer);
    });

    afterEach(() => {
      panelServer.close();
    });

    function call(route, payload = null, headers = {}) {
      return new Promise((resolve, reject) => {
        const body = payload === null ? null : JSON.stringify(payload);
        const request = http.request(
          {
            host: "127.0.0.1",
            port: panelPort,
            path: route,
            method: body ? "POST" : "GET",
            headers,
            timeout: 5000,
          },
          (response) => {
            const chunks = [];
            response.on("data", (chunk) => chunks.push(chunk));
            response.on("end", () => {
              const text = Buffer.concat(chunks).toString("utf8");
              resolve([response.statusCode, text ? JSON.parse(text) : null]);
            });
          }
        );
        request.on("error", reject);
        if (body) request.setHeader("Content-Type", "application/json");
        request.end(body);
      });
    }

    it("hiring context names the station the server only gave an ID for", async () => {
      const [status, answer] = await call("/api/hiring");
      assert.equal(status, 200);
      assert.equal(answer.online, true);
      // names.json may or may not be built; either way the key is present and
      // the panel has something to print.
      assert.ok("dockedLocationName" in answer.pilots[0]);
      assert.ok(answer.pilots[0].dockedLocationName);
    });

    it("a fit read reaches the bridge with the character it was asked for", async () => {
      const [status, answer] = await call("/api/fit?characterID=90000001");
      assert.equal(status, 200);
      assert.equal(answer.online, true);
      assert.equal(answer.inSpace, true);
      assert.deepEqual(stub.received, [["/fit?characterID=90000001", null]]);
    });

    // ---- the fitting view ----

    it("a fitting detail read carries the actor it was asked for", async () => {
      const [status, answer] = await call("/api/fitdetail?actorID=actor-1");
      assert.equal(status, 200);
      assert.equal(answer.online, true);
      assert.equal(answer.ship.virtual, true);
      assert.deepEqual(stub.received, [["/fitdetail?actorID=actor-1", null]]);
    });

    it("a fitting detail read by entity carries both halves of the address", async () => {
      await call("/api/fitdetail?characterID=90000001&entityID=2002");
      assert.deepEqual(stub.received, [
        ["/fitdetail?characterID=90000001&entityID=2002", null],
      ]);
    });

    it("an empty search asks for the whole list rather than for nothing", async () => {
      // `q` is dropped when blank, so the picker's first paint is the unfiltered
      // list. Sending `q=` would be a search for the empty string.
      const [status, answer] = await call("/api/pilots");
      assert.equal(status, 200);
      assert.equal(answer.matched, 3);
      assert.deepEqual(stub.received, [["/pilots?limit=100", null]]);
    });

    it("a pilot search passes its text and its cap through", async () => {
      await call("/api/pilots?q=hauler&limit=60");
      assert.deepEqual(stub.received, [["/pilots?q=hauler&limit=60", null]]);
    });

    it("the module search is passed on beside the other filters, on both routes, and left off when unset", async () => {
      await call("/api/pilots?module=warp%20scrambler&role=highsec_pirate&hull=Frigate&activity=idle_ready&limit=60");
      assert.deepEqual(stub.received, [[
        "/pilots?limit=60&role=highsec_pirate&hull=Frigate&activity=idle_ready&module=warp+scrambler", null]]);
      stub.received.length = 0;
      await call("/api/pilots/systems?module=probe&hull=Frigate");
      assert.deepEqual(stub.received, [["/pilots/systems?hull=Frigate&module=probe", null]]);
      stub.received.length = 0;
      await call("/api/pilots?limit=60");
      assert.deepEqual(stub.received, [["/pilots?limit=60", null]]);
    });

    it("the activity sort and filter are passed on, and left off when unset", async () => {
      // Ordering and the activity filter are the runtime's, applied before the
      // page is cut, so they have to reach it; and an unset one must not appear,
      // or the picker's request would become a second URL meaning the same thing.
      await call("/api/pilots?limit=50&sort=activity&dir=desc&activity=blocked");
      assert.deepEqual(stub.received, [["/pilots?limit=50&sort=activity&dir=desc&activity=blocked", null]]);

      stub.received.length = 0;
      await call("/api/pilots?limit=50");
      assert.deepEqual(stub.received, [["/pilots?limit=50", null]]);
    });

    it("a page is passed on, and the first page is left off the query", async () => {
      // The picker never pages, so leaving `page=0` off keeps its request the
      // one it has always sent rather than a second URL meaning the same thing.
      await call("/api/pilots?limit=50&page=2");
      assert.deepEqual(stub.received, [["/pilots?limit=50&page=2", null]]);

      stub.received.length = 0;
      await call("/api/pilots?limit=50&page=0");
      assert.deepEqual(stub.received, [["/pilots?limit=50", null]]);
    });

    it("the cargo filter reaches the server, and is left off when it is not set", async () => {
      await call("/api/pilots?limit=50&cargo=carrying");
      assert.deepEqual(stub.received, [["/pilots?limit=50&cargo=carrying", null]]);

      // Dropped rather than sent empty, the same rule `q` follows: a server that
      // did receive `cargo=` would have to decide what an empty filter meant.
      stub.received.length = 0;
      await call("/api/pilots?limit=50&cargo=");
      assert.deepEqual(stub.received, [["/pilots?limit=50", null]]);
    });

    it("the region and uncovered filters reach the server, and are left off when unset", async () => {
      await call("/api/pilots?limit=50&region=10000002&uncovered=1");
      assert.deepEqual(stub.received, [["/pilots?region=10000002&uncovered=1&limit=50", null]]);

      stub.received.length = 0;
      await call("/api/pilots?limit=50&region=0&uncovered=0");
      assert.deepEqual(stub.received, [["/pilots?limit=50", null]]);
    });

    // ---- the industry tab ----

    it("the industry summary asks for no corporation at all", async () => {
      // Not `?corporationID=0`: the detail is every station's stock for one
      // owner, and a poll that always sent a parameter would either always
      // build it or need the server to know that zero means "don't".
      const [status, answer] = await call("/api/industry");
      assert.equal(status, 200);
      assert.equal(answer.online, true);
      assert.equal(answer.corporations[0].corporationName, "Guristas Production");
      assert.deepEqual(stub.received, [["/industry", null]]);
    });

    it("#578: stationRows=1 is carried to the bridge only when it is exactly 1", async () => {
      await call("/api/industry?factionID=500001&stationRows=1");
      assert.deepEqual(stub.received, [["/industry?factionID=500001&stationRows=1", null]]);
      stub.received.length = 0;
      await call("/api/industry?factionID=500001&stationRows=yes");
      assert.deepEqual(stub.received, [["/industry?factionID=500001", null]], "anything else is the default: no station rows");
    });

    it("#578 L4: detail=custody|receipts|stockBalances is carried with its page, anything else is not", async () => {
      await call("/api/industry?factionID=500001&detail=custody&offset=200&limit=100");
      assert.deepEqual(stub.received, [["/industry?factionID=500001&detail=custody&offset=200&limit=100", null]]);
      stub.received.length = 0;
      await call("/api/industry?factionID=500001&detail=hulls&offset=200");
      assert.deepEqual(stub.received, [["/industry?factionID=500001", null]], "not one of the three sections: the default read");
    });

    it("picking a corporation carries its ID, and a bad one is not carried at all", async () => {
      await call("/api/industry?corporationID=1000127");
      assert.deepEqual(stub.received, [["/industry?corporationID=1000127", null]]);

      // A URL somebody typed. Coerced to nothing rather than passed on as text,
      // so the server never has to parse a corporation ID that is not a number.
      stub.received.length = 0;
      await call("/api/industry?corporationID=not-a-corporation");
      assert.deepEqual(stub.received, [["/industry", null]]);
    });

    it("the bounded industry readiness receipt reaches the live bridge", async () => {
      const [status, answer] = await call(
        "/api/industry?factionID=500001&readiness=1",
      );
      assert.equal(status, 200);
      assert.equal(answer.online, true);
      assert.deepEqual(stub.received, [
        ["/industry?factionID=500001&readiness=1", null],
      ]);
    });

    it("a runtime that ignores readiness=1 still gets a receipt, not its whole projection", async () => {
      // The default stub answers with the full payload and running: true, as an older
      // runtime would. The panel must not forward that, and must not call a running
      // server stopped.
      const [, answer] = await call("/api/industry?factionID=500001&readiness=1");
      assert.equal(answer.running, true);
      assert.equal(answer.ok, false);
      assert.equal(answer.source, "none");
      assert.equal(answer.readiness, null);
      assert.equal(answer.corporations, undefined, "the projection is not forwarded");
      assert.equal(answer.detail, undefined);
      assert.deepEqual(Object.keys(answer).sort(),
        ["ok", "online", "reason", "readiness", "running", "serverTime", "source"].sort());
    });

    it("a stopped runtime reads as not running in the readiness receipt", async () => {
      const saved = stub.industryPayload;
      stub.industryPayload = { ok: false, running: false, reason: "living universe is stopped", corporations: [] };
      try {
        const [, answer] = await call("/api/industry?factionID=500001&readiness=1");
        assert.equal(answer.running, false);
        assert.equal(answer.reason, "living universe is stopped");
        assert.equal(answer.corporations, undefined);
      } finally {
        stub.industryPayload = saved;
      }
    });

    it("the map's highlight walk carries every filter it was given", async () => {
      await call("/api/pilots/systems?corp=Ytiri&hull=Hauler&cargo=carrying");
      assert.deepEqual(stub.received,
        [["/pilots/systems?corp=Ytiri&hull=Hauler&cargo=carrying", null]]);

      // With nothing set it still asks, because the server answers "nothing"
      // cheaply and the page would otherwise need its own copy of that rule.
      stub.received.length = 0;
      await call("/api/pilots/systems");
      assert.deepEqual(stub.received, [["/pilots/systems?", null]]);
      stub.received.length = 0;
      await call("/api/pilots/systems?all=1");
      assert.deepEqual(stub.received, [["/pilots/systems?all=1", null]]);
    });

    it("the fleet overlay asks by corporation, and only for everybody when told to", async () => {
      // Same rule as the highlight walk: the server answers nothing to an
      // empty filter, so the page never needs its own copy of that rule.
      const [status, answer] = await call("/api/fleets?corp=Ytiri");
      assert.equal(status, 200);
      assert.equal(answer.available, true);
      assert.deepEqual(stub.received, [["/fleets?corp=Ytiri", null]]);

      stub.received.length = 0;
      await call("/api/fleets?all=1");
      assert.deepEqual(stub.received, [["/fleets?all=1", null]]);
      stub.received.length = 0;
      await call("/api/fleets");
      assert.deepEqual(stub.received, [["/fleets?", null]]);
    });

    it("one fleet is looked up by its flight ID", async () => {
      const [status, answer] = await call("/api/fleet?id=living_flight_1451");
      assert.equal(status, 200);
      assert.equal(answer.status, "docked");
      assert.deepEqual(stub.received, [["/fleet?id=living_flight_1451", null]]);
    });

    it("the fights overlay is a live read of its own, not part of the traffic snapshot", async () => {
      // /api/map/traffic is read from the game store and has no encounters in
      // it. This one goes to the bridge, so a stopped server answers "no
      // fights" rather than handing back a fight that ended hours ago.
      const [status, answer] = await call("/api/conflicts");
      assert.equal(status, 200);
      assert.equal(answer.online, true);
      assert.equal(answer.encounters[0].systemName, "Perold");
      assert.deepEqual(stub.received, [["/conflicts", null]]);
    });

    it("the cluster loss list goes to the bridge, with its limit passed through", async () => {
      const [status, answer] = await call("/api/losses?limit=50");
      assert.equal(status, 200);
      assert.equal(answer.online, true);
      assert.equal(answer.rows[0].systemName, "Perold");
      assert.deepEqual(stub.received, [["/losses?limit=50", null]]);
      stub.received.length = 0;
      await call("/api/losses");
      assert.deepEqual(stub.received, [["/losses", null]]);
    });

    it("the feed passes its cursor, kinds and limit, and drops a kind that is not a word", async () => {
      const [status, answer] = await call("/api/events?since=1700&kinds=loss,hunt,../x&limit=40");
      assert.equal(status, 200);
      assert.equal(answer.online, true);
      assert.equal(answer.events[0].kind, "loss");
      assert.deepEqual(stub.received, [["/events?since=1700&kinds=loss%2Chunt&limit=40", null]]);
      stub.received.length = 0;
      await call("/api/events");
      assert.deepEqual(stub.received, [["/events", null]]);
    });

    it("the doctrine list goes to the bridge unchanged, pilot counts and all", async () => {
      const [status, answer] = await call("/api/doctrines");
      assert.equal(status, 200);
      assert.equal(answer.doctrines[0].pilotCount, null);
      assert.deepEqual(stub.received, [["/doctrines", null]]);
    });

    // ---- the client's art ----
    // These are the only routes on this server that answer with bytes rather
    // than JSON, and the only ones that turn a URL into a filesystem path.

    function fetchRaw(route) {
      return new Promise((resolve, reject) => {
        const request = http.request(
          { host: "127.0.0.1", port: panelPort, path: route, method: "GET", timeout: 5000 },
          (response) => {
            const chunks = [];
            response.on("data", (chunk) => chunks.push(chunk));
            response.on("end", () => resolve({
              status: response.statusCode,
              headers: response.headers,
              bytes: Buffer.concat(chunks),
            }));
          });
        request.on("error", reject);
        request.end();
      });
    }

    it("an icon is served as its own bytes, with its own content type", async () => {
      const answer = await fetchRaw("/icon/587");
      assert.equal(answer.status, 200);
      assert.equal(answer.headers["content-type"], "image/png");
      assert.deepEqual(answer.bytes, STUB_ICON_BYTES);
    });

    it("art is cached immutably, because a resfile's name is its hash", async () => {
      // A fitting ring is fifty images and the page repolls every few seconds.
      // Without this header, every poll refetches all of them.
      const answer = await fetchRaw("/icon/587");
      assert.match(answer.headers["cache-control"], /immutable/);
    });

    it("a type with no art is a 404, which the page draws as a name", async () => {
      assert.equal((await fetchRaw("/icon/999999")).status, 404);
      assert.equal((await fetchRaw("/render/999999")).status, 404);
      assert.equal((await fetchRaw("/chrome/fitting%2Fnotinthisbuild")).status, 404);
    });

    it("a ship render and a chrome texture have their own routes", async () => {
      assert.equal((await fetchRaw("/render/587")).status, 200);
      assert.equal((await fetchRaw("/chrome/fitting%2Fmoduleframe")).status, 200);
    });

    it("the page can ask whether there is art before it decides how to draw", async () => {
      const [status, answer] = await call("/api/art");
      assert.equal(status, 200);
      assert.equal(answer.available, true);
      assert.equal(answer.clientBuild, "3396210");
      assert.deepEqual(answer.chrome, ["fitting/moduleframe"]);
    });

    it("a hire reaches the bridge", async () => {
      const [status, answer] = await call("/api/hire", {
        characterID: 90000001,
        crewTypeID: "venture_crew",
      });
      assert.equal(status, 200);
      assert.equal(answer.success, true);
      assert.deepEqual(stub.received, [
        ["/hire", { characterID: 90000001, crewTypeID: "venture_crew" }],
      ]);
    });

    it("an order reaches the bridge", async () => {
      const [status, answer] = await call("/api/order", {
        characterID: 90000001,
        contract: "#1",
        order: "follow",
      });
      assert.equal(status, 200);
      assert.equal(answer.success, true);
      assert.deepEqual(stub.received, [
        ["/order", { characterID: 90000001, contract: "#1", order: "follow" }],
      ]);
    });

    it("a rat spawn reaches the bridge", async () => {
      const [status, answer] = await call("/api/rats", {
        characterID: 90000001,
        poolID: "guristas",
        amount: 5,
        delivery: "beside",
      });
      assert.equal(status, 200);
      assert.equal(answer.success, true);
      assert.deepEqual(stub.received, [
        ["/rats", {
          characterID: 90000001, poolID: "guristas", amount: 5, delivery: "beside",
        }],
      ]);
    });

    it("a rat clear reaches the bridge", async () => {
      const [status] = await call("/api/ratclear", {
        characterID: 90000001,
        scope: "system",
      });
      assert.equal(status, 200);
      assert.deepEqual(stub.received, [
        ["/ratclear", { characterID: 90000001, scope: "system" }],
      ]);
    });

    it("a wreck clear reaches the bridge", async () => {
      const [status] = await call("/api/wreckclear", {
        characterID: 90000001,
        scope: "grid",
      });
      assert.equal(status, 200);
      assert.deepEqual(stub.received, [
        ["/wreckclear", { characterID: 90000001, scope: "grid" }],
      ]);
    });

    it("a teleport reaches the bridge", async () => {
      const [status] = await call("/api/teleport", {
        characterID: 90000001,
        systemID: 30002659,
      });
      assert.equal(status, 200);
      assert.deepEqual(stub.received, [
        ["/teleport", {
          characterID: 90000001, systemID: 30002659, anchorID: 0, flightID: "",
        }],
      ]);
    });

    it("a teleport carries the belt and the fleet when the panel sends them", async () => {
      const [status] = await call("/api/teleport", {
        characterID: 90000001,
        systemID: 30002659,
        anchorID: 40178440,
        flightID: "f-miner",
      });
      assert.equal(status, 200);
      assert.deepEqual(stub.received, [
        ["/teleport", {
          characterID: 90000001,
          systemID: 30002659,
          anchorID: 40178440,
          flightID: "f-miner",
        }],
      ]);
    });

    it("a skirmish reaches the bridge", async () => {
      const [status] = await call("/api/allianceskirmish", { characterID: 90000001 });
      assert.equal(status, 200);
      assert.deepEqual(stub.received, [
        ["/allianceskirmish", {
          characterID: 90000001, hullsPerSide: 0, shipClass: "", separationMeters: 0,
        }],
      ]);
    });

    it("an FC duel reaches the bridge", async () => {
      const [status] = await call("/api/fcduel", { characterID: 90000001 });
      assert.equal(status, 200);
      assert.deepEqual(stub.received, [
        ["/fcduel", {
          characterID: 90000001, hullsPerSide: 0, shipClass: "", separationMeters: 0,
        }],
      ]);
    });

    it("the panel's separation and ship spacing reach the bridge", async () => {
      const [status] = await call("/api/fcduel", {
        characterID: 90000001,
        hullsPerSide: 8,
        shipClass: "cruiser",
        separationMeters: 25000,
        stationStepMeters: 50,
      });
      assert.equal(status, 200);
      assert.deepEqual(stub.received, [
        ["/fcduel", {
          characterID: 90000001,
          hullsPerSide: 8,
          shipClass: "cruiser",
          separationMeters: 25000,
          stationStepMeters: 50,
        }],
      ]);
    });

    it("a cross-site POST is refused before the bridge is touched", async () => {
      // Any page in any other tab can reach loopback. Hiring on someone's
      // behalf from one would be a real, if small, theft of agency.
      const [status, answer] = await call(
        "/api/hire",
        { characterID: 90000001, crewTypeID: "venture_crew" },
        { "Sec-Fetch-Site": "cross-site" }
      );
      assert.equal(status, 403);
      assert.match(answer.error, /cross-site/);
      assert.deepEqual(stub.received, []);
    });

    it("a body that is not JSON is refused", async () => {
      const [status] = await new Promise((resolve, reject) => {
        const request = http.request(
          {
            host: "127.0.0.1",
            port: panelPort,
            path: "/api/hire",
            method: "POST",
            timeout: 5000,
          },
          (response) => {
            response.resume();
            response.on("end", () => resolve([response.statusCode]));
          }
        );
        request.on("error", reject);
        request.end("not json at all");
      });
      assert.equal(status, 400);
      assert.deepEqual(stub.received, []);
    });

    it("the read-only half still answers with no game store", async () => {
      // The point of the split: a missing database costs you the contract
      // cards, not the whole page.
      const [status, answer] = await call("/api/contracts");
      assert.equal(status, 200);
      assert.equal(answer.available, false);
      assert.match(answer.message, /No game store/);
    });
  });
});

describe("universe routes", () => {
  let workdir;
  let handshakePath;
  let server;

  before(async () => {
    server = http.createServer(stubHandler);
    stub.port = await listen(server);
  });

  after(() => {
    server.close();
  });

  beforeEach(() => {
    stub.received = [];
    stub.identifyAsBridge = true;
    stub.hireStatus = 200;
    stub.hirePayload = { ok: true, applied: [], refused: [] };
    workdir = makeWorkdir();
    handshakePath = path.join(workdir, "bridge.json");
    writeHandshake(handshakePath);
  });

  afterEach(() => {
    fs.rmSync(workdir, { recursive: true, force: true });
  });

  it("reads the live population", async () => {
    const answer = await new Bridge(handshakePath).universe();
    assert.equal(answer.online, true);
    assert.equal(answer.running, true);
    assert.equal(answer.population.actors, 4998);
    assert.deepEqual(stub.received, [["/universe", null]]);
  });

  it("reads the settings and their revision", async () => {
    const answer = await new Bridge(handshakePath).universeSettings();
    assert.equal(answer.revision, "abc123");
    assert.deepEqual(stub.received, [["/universe/settings", null]]);
  });

  it("sends the revision and the changes as given", async () => {
    // The client shapes nothing here on purpose. The mixed-duel route filters
    // its payload silently and deleted a logi count on the way out; a settings
    // write that quietly dropped a key would be the same bug with the world's
    // population on the end of it.
    await new Bridge(handshakePath).saveUniverseSettings({
      expectedRevision: "abc123",
      changes: { populationTarget: 800, gateCampsEnabled: false },
    });
    assert.deepEqual(stub.received, [["/universe/settings", {
      expectedRevision: "abc123",
      changes: { populationTarget: 800, gateCampsEnabled: false },
    }]]);
  });

  it("a missing revision is sent as empty rather than as undefined", async () => {
    // JSON.stringify drops an undefined value, so the service would see no
    // expectedRevision at all and could not tell "stale" from "never asked".
    await new Bridge(handshakePath).saveUniverseSettings({ changes: {} });
    assert.equal(stub.received[0][1].expectedRevision, "");
  });

  it("a stopped server costs the tab its live half, not the tab", async () => {
    fs.rmSync(handshakePath);
    const answer = await new Bridge(handshakePath, { probePort: null }).universe();
    assert.equal(answer.online, false);
    assert.match(answer.error, /not running/);
  });
});

describe("MON-F5 reset is not 'nothing is listening'", () => {
  it("a connection reset mid-answer is reported as a reset, a closed port keeps its own text", async () => {
    const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "bridge-reset-"));
    const resetter = http.createServer((request) => { request.socket.destroy(); });
    await new Promise((resolve) => resetter.listen(0, "127.0.0.1", resolve));
    try {
      const file = path.join(dir, "handshake.json");
      writeHandshake(file, { port: resetter.address().port });
      const answer = await new Bridge(file).context();
      assert.equal(answer.online, false);
      assert.doesNotMatch(answer.error, /nothing is listening/);
      assert.match(answer.error, /reset|dropped the connection/i);
    } finally {
      resetter.closeAllConnections();
      await new Promise((resolve) => resetter.close(resolve));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
