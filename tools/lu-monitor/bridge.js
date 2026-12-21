"use strict";
// Talk to the in-server LU-Monitor bridge.
//
// Reading a contract needs nothing but the game store. Hiring one needs a live
// session, because the server takes the crew's home station from wherever that
// character is docked -- so the hire buttons cannot act from out here. They
// post to server/src/_secondary/luMonitor/server.js instead, which resolves
// the character to its session and runs the same /hireling code chat runs.
//
// Discovery and auth are the same file: the bridge writes host, port and a
// fresh token to _local/luMonitor/bridge.json when it starts, and deletes it
// on shutdown. Its absence is the normal state of a stopped server, and is
// reported as "offline" rather than as an error.
//
// reader.js stays read-only. Every write in this tool goes through here.

const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const CONNECT_TIMEOUT_MS = 4_000;

// Long enough for a tier 6 hire: performHire materializes crew presence
// synchronously, and a Rorqual division is twelve hulls.
const HIRE_TIMEOUT_MS = 20_000;

// The Market view's world build walks every economy station x good once; the
// first call after a boot has taken about 2 s on the real catalog.
const MARKET_TIMEOUT_MS = 15_000;

// DEFAULT_PORT in _secondary/luMonitor/server.js. Only used to tell "no
// server" apart from "server up, handshake missing"; the real port always
// comes from the handshake, so an EVEJS_LU_MONITOR_BRIDGE_PORT override just
// means this probe finds nothing and the message stays generic.
const PROBE_PORT = 26051;
const PROBE_TIMEOUT_MS = 600;

// Where the bridge for the tree owning `dbPath` writes its handshake.
//
// The game store lives at <tree>/_local/gameStore/gamestore.sqlite and the
// handshake at <tree>/_local/luMonitor/bridge.json, so the shared _local is
// two directories up. A db path that is not laid out that way still yields a
// path; it simply will not exist, which reads as "offline".
function defaultHandshakePath(dbPath) {
  const input = String(dbPath);
  const foreignWindowsAbsolute = path.win32.isAbsolute(input) && !path.isAbsolute(input);
  const pathApi = foreignWindowsAbsolute && input.includes("\\") ? path.win32 : path;
  const absolute = foreignWindowsAbsolute ? input : path.resolve(input);
  const localDir = pathApi.dirname(pathApi.dirname(absolute));
  return pathApi.join(localDir, "luMonitor", "bridge.json");
}

// One side of a mixed duel, as integers the bridge route will recognise.
// Anything else the caller put in the object is dropped here rather than sent.
//
// These two lists have to keep up with the spawner's own. Effort 2's role AI
// added frigates, logistics and tackle to `MIXED_SIDES` in
// server/src/_secondary/allianceAi/allianceFcFleet.js and to `MIXED_DUEL_ROLES`
// on the server route, but not here -- and because this filter is silent, a logi
// count sent through the panel was deleted on the way out with nothing said. The
// 2026-08-27 live duel was flown with no logi and no tackle for that reason.
// Unknown classes and roles are KEPT, not filtered: the spawner (allianceFcFleet.spawnMixedDuel)
// owns the list of what it has doctrine for and refuses anything else by name. Filtering here
// meant a drifted list deleted an order silently (the 2026-08-27 duel flew without logi/tackle).
function normalizeMixedSide(side) {
  // Null-prototype maps: a "__proto__" key from a JSON body is an own key and must stay one.
  const order = Object.create(null);
  for (const [shipClass, counts] of Object.entries(side || {})) {
    if (!counts || typeof counts !== "object") continue;
    for (const [role, raw] of Object.entries(counts)) {
      const amount = Math.max(0, Math.trunc(Number(raw) || 0));
      if (amount <= 0) continue;
      order[shipClass] = order[shipClass] || Object.create(null);
      order[shipClass][role] = amount;
    }
  }
  return order;
}

// One JSON HTTP request with a timeout, resolved (never rejected) as
// {status, payload} or {failed: <reason>}.
function requestJson({ host, port, route, method, headers, body, timeoutMs }) {
  return new Promise((resolve) => {
    const request = http.request(
      { host, port, path: route, method, headers, timeout: timeoutMs },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let payload = null;
          try {
            payload = JSON.parse(text);
          } catch {
            // The body may be anything at all; a bad one reads as null.
          }
          resolve({ status: response.statusCode, payload });
        });
      }
    );
    request.on("timeout", () => {
      request.destroy(new Error("timed out"));
    });
    request.on("error", (error) => {
      resolve({ failed: error.code || error.message });
    });
    request.end(body || null);
  });
}

// A client for one tree's bridge. Re-reads the handshake on every call.
//
// Deliberately stateless: the server can restart under a running panel, and
// the token changes when it does. Caching it would mean the first click after
// every restart failed with a 401.
// b27: a station's next page (types above afterTypeID) or an item search (up to 100 type IDs).
function stationPage({ afterTypeID = 0, typeIDs = "" } = {}) {
  const types = (Array.isArray(typeIDs) ? typeIDs : String(typeIDs || "").split(","))
    .map((value) => Math.trunc(Number(value) || 0)).filter((value) => value > 0).slice(0, 100);
  if (types.length) return `&typeIDs=${types.join(",")}`;
  const after = Math.max(0, Math.trunc(Number(afterTypeID) || 0));
  return after ? `&afterTypeID=${after}` : "";
}

class Bridge {
  constructor(handshakePath, { probePort = PROBE_PORT } = {}) {
    this.handshakePath = handshakePath;
    // null skips the liveness probe. Tests set it so their answer does not
    // depend on whether a real server happens to be up on this machine.
    this.probePort = probePort;
  }

  // Whether something answers /health on the default bridge port.
  //
  // /health needs no token, which is the point: it distinguishes a stopped
  // server from a running one whose handshake has gone missing. Those look
  // identical from the file alone and want opposite advice.
  async _bridgeIsListening() {
    if (!this.probePort) return false;
    const answer = await requestJson({
      host: "127.0.0.1",
      port: this.probePort,
      route: "/health",
      method: "GET",
      timeoutMs: PROBE_TIMEOUT_MS,
    });
    return Boolean(answer.payload && answer.payload.service === "luMonitorBridge");
  }

  async _handshake() {
    let raw;
    try {
      raw = fs.readFileSync(this.handshakePath, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") {
        if (await this._bridgeIsListening()) {
          return [null,
            `The bridge is running on port ${this.probePort} but its ` +
            "handshake file is gone, and the token in it was the only copy. " +
            "Restart the server to get hire buttons back. Everything else " +
            "on this panel reads the database and is unaffected."];
        }
        return [null,
          "The server is not running, or its LU-Monitor bridge is off. " +
          "Hire buttons need it; the rest of the panel does not."];
      }
      return [null, `Bridge handshake unreadable: ${error.message}`];
    }

    let data;
    try {
      data = JSON.parse(raw);
    } catch (error) {
      return [null, `Bridge handshake unreadable: ${error.message}`];
    }

    const host = data.host || "127.0.0.1";
    const port = data.port;
    const token = data.token;
    if (!port || !token) {
      return [null, "Bridge handshake is missing its port or token."];
    }
    return [{ host, port: Number(port), token: String(token) }, null];
  }

  async _request(method, route, payload = null, timeoutMs = CONNECT_TIMEOUT_MS) {
    const [handshake, problem] = await this._handshake();
    if (handshake === null) return { online: false, error: problem };

    const body = payload === null ? null : JSON.stringify(payload);
    const headers = { Authorization: `Bearer ${handshake.token}` };
    if (body !== null) headers["Content-Type"] = "application/json";

    const answer = await requestJson({
      host: handshake.host,
      port: handshake.port,
      route,
      method,
      headers,
      body,
      timeoutMs,
    });

    if (answer.failed !== undefined) {
      if (answer.failed === "ECONNRESET") {
        // Something answered, then dropped the connection: not the same as a dead port.
        return {
          online: false,
          error: "Bridge dropped the connection mid-request (ECONNRESET). " +
            "The server is up but closed this call; try again.",
        };
      }
      if (["ECONNREFUSED", "EHOSTUNREACH", "ETIMEDOUT"]
        .includes(answer.failed) || String(answer.failed).includes("timed out")) {
        return {
          online: false,
          error:
            `Bridge handshake exists but nothing is listening (${answer.failed}). ` +
            "The server may have stopped without cleaning up.",
        };
      }
      return { online: false, error: `Bridge call failed: ${answer.failed}` };
    }

    if (answer.status < 200 || answer.status >= 300) {
      // Write routes refuse with 400/409 and { success: false, message }. That
      // is the server saying no, not the bridge failing, so it goes back as a
      // refusal the views show in the server's own words.
      const payload = answer.payload;
      if (answer.status < 500 && payload && typeof payload === "object"
        && payload.success === false && typeof payload.message === "string") {
        return { ...payload, online: true };
      }
      const detail = (payload && (payload.error || payload.message)) || "";
      return {
        online: false,
        error: `Bridge returned HTTP ${answer.status}${detail ? `: ${detail}` : ""}`,
      };
    }

    if (answer.payload === null || typeof answer.payload !== "object") {
      return { online: false, error: "Bridge call failed: body is not JSON" };
    }
    return { ...answer.payload, online: true };
  }

  // One line for the startup banner. Never raises, never blocks for long.
  async describe() {
    const [handshake, problem] = await this._handshake();
    if (handshake !== null) {
      return `${this.handshakePath} (ready, bridge on port ${handshake.port})`;
    }
    return `${this.handshakePath} -- ${problem}`;
  }

  // Catalog, feature switches and logged-in pilots. Never raises.
  context() {
    return this._request("GET", "/context");
  }

  // What the two AI alliances are doing. Unlike everything else the panel
  // shows, this cannot come from the game store: the alliance AI holds its
  // fleets and its ledger in memory, so a stopped server means no view rather
  // than a stale one.
  alliance() {
    return this._request("GET", "/alliance");
  }

  // Your ship and everything you have locked, fitted slot by slot.
  //
  // Live-only, like /alliance: a fit exists on an entity in a scene, not in the
  // game store, so a stopped server means no card rather than a stale one.
  fit(characterID) {
    const id = Math.trunc(Number(characterID) || 0);
    return this._request("GET", `/fit?characterID=${id}`);
  }

  // One ship in full, for the fitting view: slots, hardpoints and every hold
  // with what is in it.
  //
  // Addressed either by `actorID` -- any ambient pilot in the cluster, whose
  // fit is its doctrine's unless it happens to be materialized -- or by
  // `entityID` alongside the character who has it locked. Separate from fit()
  // because this one builds a dogma resource state to get cargo capacities
  // right, and so is asked for one ship -- the selected one -- rather than for
  // every locked target the way fit() is.
  fitDetail({ actorID = "", characterID = 0, entityID = 0 } = {}) {
    const parameters = new URLSearchParams();
    if (actorID) parameters.set("actorID", String(actorID));
    if (characterID) parameters.set("characterID", String(Math.trunc(Number(characterID) || 0)));
    if (entityID) parameters.set("entityID", String(Math.trunc(Number(entityID) || 0)));
    return this._request("GET", `/fitdetail?${parameters.toString()}`);
  }

  // Every ambient pilot in the cluster, filtered and capped.
  //
  // Live-only for the same reason fit() is: the list could come off the game
  // store, but the fit behind each row could not, and two sources would let the
  // list and the fit disagree about which generation of the population they are
  // describing.
  //
  // The four named filters go to the server rather than being applied to what
  // comes back, because `limit` is a cap on the *filtered* set: filtering a
  // returned hundred would report "no miners" whenever the first hundred pilots
  // happened to be haulers.
  pilots({
    q = "", systemID = 0, limit = 100, page = 0,
    role = "", corp = "", hull = "", presence = "", cargo = "",
    regionID = 0, uncovered = false,
    sort = "", dir = "", activity = "", module = "",
  } = {}) {
    const parameters = new URLSearchParams();
    if (q) parameters.set("q", String(q));
    if (systemID) parameters.set("system", String(Math.trunc(Number(systemID) || 0)));
    if (Number(regionID) > 0) parameters.set("region", String(Math.trunc(Number(regionID))));
    if (uncovered) parameters.set("uncovered", "1");
    parameters.set("limit", String(Math.max(1, Math.trunc(Number(limit) || 100))));
    // Only when it is not the first page, so the picker's own calls keep the
    // query string they have always had and their tests keep matching it.
    if (Number(page) > 0) parameters.set("page", String(Math.trunc(Number(page))));
    if (role) parameters.set("role", String(role));
    if (corp) parameters.set("corp", String(corp));
    if (hull) parameters.set("hull", String(hull));
    if (presence) parameters.set("presence", String(presence));
    if (cargo) parameters.set("cargo", String(cargo));
    // Ordering and the activity filter are the runtime's, applied before the page
    // is cut, so a page boundary continues the sort instead of re-sorting a page.
    if (sort) parameters.set("sort", String(sort));
    if (dir) parameters.set("dir", String(dir));
    if (activity) parameters.set("activity", String(activity));
    if (module) parameters.set("module", String(module));
    return this._request("GET", `/pilots?${parameters.toString()}`);
  }

  // Which systems hold ships matching a corporation, a hull group or a role,
  // and where that corporation is registered.
  //
  // Not a shape pilots() can return: that one is capped at a screenful, and a
  // map painted from a capped list would light up eighty of a corporation's
  // four hundred pilots and look complete doing it. This walks the whole
  // matched set on the server and brings back the systems rather than the
  // rows, which is a few hundred numbers instead of a few thousand records.
  //
  // With no filter at all the server returns nothing rather than the entire
  // cluster, so the caller may ask unconditionally.
  pilotSystems({ role = "", corp = "", hull = "", cargo = "", module = "", all = false } = {}) {
    const parameters = new URLSearchParams();
    if (all) parameters.set("all", "1");
    if (role) parameters.set("role", String(role));
    if (corp) parameters.set("corp", String(corp));
    if (hull) parameters.set("hull", String(hull));
    if (cargo) parameters.set("cargo", String(cargo));
    if (module) parameters.set("module", String(module));
    return this._request("GET", `/pilots/systems?${parameters.toString()}`);
  }

  resourceSites() {
    return this._request("GET", "/resource-sites");
  }

  gasSites(systemID) {
    return this._request("GET", `/gas-sites?system=${encodeURIComponent(systemID)}`);
  }

  // Every fleet a corporation has out, with the route each one is on.
  //
  // The same population walk as pilotSystems(), grouped by flight instead of
  // by system: that one says how many hulls are in Saminer, this one says which
  // of them fly together and where they are going. Same rule about an empty
  // filter -- the server answers nothing rather than the whole cluster unless
  // `all` is asked for by name.
  fleets({ corp = "", all = false } = {}) {
    const parameters = new URLSearchParams();
    if (all) parameters.set("all", "1");
    if (corp) parameters.set("corp", String(corp));
    return this._request("GET", `/fleets?${parameters.toString()}`);
  }

  // One fleet by flight ID, in any state -- docked, lost or gone included, which
  // /fleets leaves out. What a fleet link resolves through.
  fleet(flightID = "") {
    return this._request("GET", `/fleet?${new URLSearchParams({ id: String(flightID) }).toString()}`);
  }

  // The fights happening right now, one record per encounter.
  //
  // Live-only on purpose. The map's traffic overlay comes off the persisted
  // population and has no encounters in it; its `hostiles` band is pirates
  // present, which lights up a quiet system full of pirates and misses a fight
  // between two empire flights. A fight exists only in the running conflict
  // state, so a stopped server has no fights rather than stale ones.
  conflicts() {
    return this._request("GET", "/conflicts");
  }

  // Every corporation's losses, newest first: the loss ring the industry
  // badges already count from, listed. Live-only, like the ring itself.
  losses({ limit = 0 } = {}) {
    const numeric = Math.max(0, Math.trunc(Number(limit) || 0));
    return this._request("GET", numeric > 0 ? `/losses?limit=${numeric}` : "/losses");
  }

  // Every battle on record, newest first: killmails on grid, the loss log's
  // encounters off grid.
  battles({ limit = 0, minLosses = 0, kind = "" } = {}) {
    const parameters = new URLSearchParams();
    if (Number(limit) > 0) parameters.set("limit", String(Math.trunc(Number(limit))));
    if (Number(minLosses) > 0) parameters.set("minLosses", String(Math.trunc(Number(minLosses))));
    if (kind === "grid" || kind === "offgrid") parameters.set("kind", kind);
    const query = parameters.toString();
    return this._request("GET", query ? `/battles?${query}` : "/battles");
  }

  // One battle's report: both sides, every group and every pilot.
  battle(battleID = "") {
    return this._request("GET", `/battle?${new URLSearchParams({ id: String(battleID) }).toString()}`);
  }

  // The activity feed. `since` is the last answer's cursor, so a feed that
  // polls asks only for what is new.
  events({ since = 0, kinds = "", limit = 0 } = {}) {
    const parameters = new URLSearchParams();
    if (Number(since) > 0) parameters.set("since", String(Math.trunc(Number(since))));
    const wanted = String(kinds || "").split(",").map((kind) => kind.trim()).filter((kind) => /^[a-z]+$/.test(kind));
    if (wanted.length) parameters.set("kinds", wanted.join(","));
    if (Number(limit) > 0) parameters.set("limit", String(Math.trunc(Number(limit))));
    const query = parameters.toString();
    return this._request("GET", query ? `/events?${query}` : "/events");
  }

  // Every doctrine, with its hull, class and lint. Walked once per server run.
  doctrines() {
    return this._request("GET", "/doctrines");
  }

  // Where the cluster has been dangerous, who is hunting, and who asked for
  // cover and did not get it.
  //
  // Live-only, and the reason is worth stating because most of what it reports
  // *is* persisted: hunts, sightings and threat reports all live on flight rows
  // in the game store. What the panel's own reader cannot do is walk five
  // thousand of those rows and age every event on them inside a five-second
  // poll, and a second implementation of the ageing would be the third copy of
  // a read model this tool has already been burned by twice. One projection,
  // asked of the process that holds the population.
  //
  // `window` is how far back the areas count, in milliseconds; `corp` narrows
  // every list to one corporation.
  territory({ windowMs = 0, corporationID = 0, limit = 0 } = {}) {
    const parameters = new URLSearchParams();
    if (Number(windowMs) > 0) parameters.set("window", String(Math.trunc(Number(windowMs))));
    if (Number(corporationID) > 0) parameters.set("corp", String(Math.trunc(Number(corporationID))));
    if (Number(limit) > 0) parameters.set("limit", String(Math.trunc(Number(limit))));
    const query = parameters.toString();
    return this._request("GET", query ? `/territory?${query}` : "/territory");
  }

  calls({ all = false } = {}) {
    return this._request("GET", all ? "/calls?all=1" : "/calls");
  }

  // The whole ambient population at once, live.
  //
  // Unlike /alliance this one does have an offline answer -- universe.js reads
  // the same population out of the game store -- so a stopped server costs the
  // tab its freshness and its memory cards, not the tab. The bridge caches
  // getStatus() for five seconds at its end, so polling this faster than that
  // returns the same walk rather than repeating it on the tick thread.
  universe(options = {}) {
    return this._request("GET", options && options.verify ? "/universe?verify=1" : "/universe");
  }

  // The gather-to-build chain, faction by faction with an optional legal-owner
  // corporation drill-down.
  //
  // The live half of the tab. When this cannot answer, panel.js falls back to
  // industryOffline.js, which fills the same projection's arguments from the
  // persisted rows -- so a stopped server ages the tab rather than costing it.
  // Faction station balances are persisted in livingCorporationStock and the
  // offline half reads them. Public market stock remains live-only and is a
  // separate source; its absence must not turn faction stock into zero.
  //
  industry({ factionID = 0, corporationID = 0, readiness = false, stationRows = false, detail = "", offset = 0, limit = 0 } = {}) {
    const parameters = new URLSearchParams();
    const faction = Math.max(0, Math.trunc(Number(factionID) || 0));
    const corporation = Math.max(0, Math.trunc(Number(corporationID) || 0));
    if (faction > 0) parameters.set("factionID", String(faction));
    if (corporation > 0) parameters.set("corporationID", String(corporation));
    if (readiness === true) parameters.set("readiness", "1");
    if (stationRows === true) parameters.set("stationRows", "1");
    if (["custody", "receipts", "stockBalances"].includes(detail)) {
      parameters.set("detail", detail);
      if (Number(offset) > 0) parameters.set("offset", String(Math.trunc(Number(offset))));
      if (Number(limit) > 0) parameters.set("limit", String(Math.trunc(Number(limit))));
    }
    const query = parameters.toString();
    return this._request("GET", query ? `/industry?${query}` : "/industry");
  }

  // The Economy tab's Market view: world summary plus one faction's station
  // headers, or one station's item rows. Read-only; the server retains it a minute.
  market({ factionID = 0, stationID = 0 } = {}) {
    const parameters = new URLSearchParams();
    const faction = Math.max(0, Math.trunc(Number(factionID) || 0));
    const station = Math.max(0, Math.trunc(Number(stationID) || 0));
    if (faction > 0) parameters.set("factionID", String(faction));
    if (station > 0) parameters.set("stationID", String(station));
    const query = parameters.toString();
    return this._request("GET", query ? `/market?${query}` : "/market", null, MARKET_TIMEOUT_MS);
  }

  // b23 C1: the Market workspace's order book (faction orders, phantom bids for one region or
  // station). Only the known filters are forwarded. Read-only; the server keeps each answer a minute.
  marketOrders(filters = {}) {
    const parameters = new URLSearchParams();
    for (const name of ["owner", "side", "factionID", "regionID", "systemID", "stationID", "sort", "dir",
      "page", "pageSize", "afterStationID", "afterTypeID"]) {
      const value = filters[name];
      if (value !== undefined && value !== null && value !== "" && value !== 0 && value !== "0") {
        parameters.set(name, String(value));
      }
    }
    const typeIDs = Array.isArray(filters.typeIDs) ? filters.typeIDs : String(filters.typeIDs || "").split(",");
    const types = typeIDs.map((value) => Math.trunc(Number(value) || 0)).filter((value) => value > 0).slice(0, 50);
    if (types.length) parameters.set("typeIDs", types.join(","));
    if (filters.debug === true || filters.debug === "1") parameters.set("debug", "1");
    const query = parameters.toString();
    return this._request("GET", query ? `/market/orders?${query}` : "/market/orders", null, MARKET_TIMEOUT_MS);
  }

  // b23 C3: one shop's cached stock against the market daemon's answer, at most 25 goods.
  marketStockCheck(stationID) {
    const station = Math.max(0, Math.trunc(Number(stationID) || 0));
    return this._request("GET", `/market/stock-check?stationID=${station}`, null, MARKET_TIMEOUT_MS);
  }

  // b26 L5: one station's market ("Load station"). Read-only; the server keeps it a minute.
  marketStation(stationID, { debug = false, afterTypeID = 0, typeIDs = "" } = {}) {
    const station = Math.max(0, Math.trunc(Number(stationID) || 0));
    return this._request("GET", `/market/station?stationID=${station}${stationPage({ afterTypeID, typeIDs })}` +
      `${debug === true || debug === "1" ? "&debug=1" : ""}`, null, MARKET_TIMEOUT_MS);
  }

  // #531 M2: one item's order book in one region.
  marketType(typeID, regionID, { debug = false, player = false } = {}) {
    const type = Math.max(0, Math.trunc(Number(typeID) || 0));
    const region = Math.max(0, Math.trunc(Number(regionID) || 0));
    const base = player ? "/player/market/type" : "/market/type";
    return this._request("GET", `${base}?typeID=${type}&regionID=${region}${!player && (debug === true || debug === "1") ? "&debug=1" : ""}`,
      null, MARKET_TIMEOUT_MS);
  }

  // #531 M3: one item's best sell and buy in every region (no owner data on either route).
  marketTypeRegions(typeID, { player = false } = {}) {
    const type = Math.max(0, Math.trunc(Number(typeID) || 0));
    return this._request("GET", `${player ? "/player" : ""}/market/type/regions?typeID=${type}`, null, MARKET_TIMEOUT_MS);
  }

  // #531 polish item 5: one region's market pulse (no owner data).
  marketPulse(regionID) {
    const region = Math.max(0, Math.trunc(Number(regionID) || 0));
    return this._request("GET", `/player/market/pulse?regionID=${region}`, null, MARKET_TIMEOUT_MS);
  }

  // Monitor UI v1: every item with an order in one region, compact rows (no owner data).
  marketItems(regionID) {
    const region = Math.max(0, Math.trunc(Number(regionID) || 0));
    return this._request("GET", `/player/market/items?regionID=${region}`, null, MARKET_TIMEOUT_MS);
  }

  // #531 M4: one item's daily price history (no owner data).
  marketHistory(typeID) {
    const type = Math.max(0, Math.trunc(Number(typeID) || 0));
    return this._request("GET", `/player/market/history?typeID=${type}`, null, MARKET_TIMEOUT_MS);
  }

  playerMarketStation(stationID, { afterTypeID = 0, typeIDs = "" } = {}) {
    const station = Math.max(0, Math.trunc(Number(stationID) || 0));
    return this._request("GET", `/player/market/station?stationID=${station}${stationPage({ afterTypeID, typeIDs })}`,
      null, MARKET_TIMEOUT_MS);
  }

  // (The player Monitor's order list, playerMarketOrders / GET /player/market/orders, was dropped with the Order list in
  // the Monitor UI v1 redesign: the Market tab lists traded items and opens an item's book. The game server's
  // /player/market/orders route stays, with its own tests.)

  // b26 #532: one killmail. The player route opens only player/LU kills and sends no owner IDs.
  killmail(killID, { ref = "" } = {}) {
    const offgrid = String(ref || "").slice(0, 120);
    if (offgrid) return this._request("GET", `/killmail?ref=${encodeURIComponent(offgrid)}`);
    const id = Math.max(0, Math.trunc(Number(killID) || 0));
    return this._request("GET", `/killmail?id=${id}`);
  }

  // Monitor UI v1: a grid kill by ID, or an off-grid one by its opaque `ref` (killmailViewRoutes.js).
  playerKillmail(killID, { ref = "" } = {}) {
    const offgrid = String(ref || "").slice(0, 120);
    if (offgrid) return this._request("GET", `/player/killmail?ref=${encodeURIComponent(offgrid)}`);
    const id = Math.max(0, Math.trunc(Number(killID) || 0));
    return this._request("GET", `/player/killmail?id=${id}`);
  }

  // `kind`: all (default) | grid | offgrid.
  playerKillmails({ page = 0, kind = "all", sort = "time", dir = "desc", q = "" } = {}) {
    const number = Math.max(0, Math.trunc(Number(page) || 0));
    const which = ["grid", "offgrid"].includes(kind) ? kind : "all";
    const extra = new URLSearchParams();
    if (sort && sort !== "time") extra.set("sort", String(sort));
    if (dir === "asc") extra.set("dir", "asc");
    if (q) extra.set("q", String(q).slice(0, 80));
    const more = String(extra);
    return this._request("GET", `/player/killmails?page=${number}&kind=${which}${more ? "&" + more : ""}`);
  }

  playerSettings() {
    return this._request("GET", "/player/settings");
  }

  // The player Monitor's header: the first logged-in character's name and wallet.
  // What one logged-in character could sell: source is cargo, hangar or all.
  playerInventory(characterID, source = "cargo") {
    const id = Math.trunc(Number(characterID) || 0);
    const kind = ["cargo", "hangar", "all"].includes(source) ? source : "cargo";
    return this._request("GET", `/players/inventory?characterID=${id}&source=${kind}`, null,
      MARKET_TIMEOUT_MS);
  }

  playerOrders(characterID = 0) {
    const id = Math.trunc(Number(characterID) || 0);
    return this._request("GET", id > 0 ? `/player/orders?characterID=${id}` : "/player/orders");
  }

  // `characterID` picks one of several logged-in characters; 0 is the first.
  playerCharacter(characterID = 0) {
    const id = Math.trunc(Number(characterID) || 0);
    return this._request("GET", id > 0 ? `/player/character?characterID=${id}` : "/player/character");
  }

  // b26 #530: the outside-PR features' settings. `player` reads and writes the player subset only.
  featureSettings({ player = false } = {}) {
    return this._request("GET", player ? "/player/features" : "/features");
  }

  saveFeatureSettings({ expectedRevision = "", changes = {}, player = false } = {}) {
    return this._request("POST", player ? "/player/features" : "/features",
      { expectedRevision: String(expectedRevision || ""), changes }, HIRE_TIMEOUT_MS);
  }

  savePlayerSettings({ expectedRevision = "", changes = {} } = {}) {
    return this._request("POST", "/player/settings",
      { expectedRevision: String(expectedRevision || ""), changes }, HIRE_TIMEOUT_MS);
  }

  // The three writable settings, with the revision a save has to quote back.
  universeSettings() {
    return this._request("GET", "/universe/settings");
  }

  // Write settings. `changes` is keyed by setting id; anything absent is left
  // alone. A population resize rebuilds 5,000 actors synchronously, so this
  // gets the hire timeout rather than the connect one.
  saveUniverseSettings({ expectedRevision = "", changes = {} } = {}) {
    return this._request(
      "POST",
      "/universe/settings",
      { expectedRevision: String(expectedRevision || ""), changes },
      HIRE_TIMEOUT_MS,
    );
  }

  // Run one hire. `success` is the game's answer, `online` is ours.
  hire(characterID, { crewTypeID = null, role = null } = {}) {
    const payload = { characterID: Math.trunc(Number(characterID) || 0) };
    if (crewTypeID) payload.crewTypeID = String(crewTypeID);
    else if (role) payload.role = String(role);
    return this._request("POST", "/hire", payload, HIRE_TIMEOUT_MS);
  }

  // Issue one order to one contract. Orders can materialize a whole crew
  // synchronously, so they get the hire timeout rather than the connect one.
  order(characterID, { contract = null, order = null } = {}) {
    const payload = {
      characterID: Math.trunc(Number(characterID) || 0),
      contract: String(contract || ""),
      order: String(order || ""),
    };
    return this._request("POST", "/order", payload, HIRE_TIMEOUT_MS);
  }

  // Dismiss one contract, freeing its slot. Stands the crew down first, so it
  // is as slow as a hire in the worst case and gets the same timeout.
  dismiss(characterID, { contract = null } = {}) {
    const payload = {
      characterID: Math.trunc(Number(characterID) || 0),
      contract: String(contract || ""),
    };
    return this._request("POST", "/dismiss", payload, HIRE_TIMEOUT_MS);
  }

  // Spawn hostile NPCs on the character's grid. Fifty hulls is fifty authored
  // fittings resolved and fitted synchronously, so this is the slowest button
  // on the panel and gets the same timeout a tier 6 hire does.
  rats(characterID, { poolID = null, amount = 0, delivery = null } = {}) {
    const payload = {
      characterID: Math.trunc(Number(characterID) || 0),
      poolID: String(poolID || ""),
      amount: Math.trunc(Number(amount) || 0),
      delivery: String(delivery || ""),
    };
    return this._request("POST", "/rats", payload, HIRE_TIMEOUT_MS);
  }

  // Clear NPCs around the character ("grid") or across the system.
  ratClear(characterID, { scope = null } = {}) {
    const payload = {
      characterID: Math.trunc(Number(characterID) || 0),
      scope: String(scope || ""),
    };
    return this._request("POST", "/ratclear", payload, HIRE_TIMEOUT_MS);
  }

  // Clear wrecks and containers around the character ("grid") or across the
  // system. Independent of the rat catalog -- /testclear and /sysjunkclear
  // need no NPC data.
  wreckClear(characterID, { scope = null } = {}) {
    const payload = {
      characterID: Math.trunc(Number(characterID) || 0),
      scope: String(scope || ""),
    };
    return this._request("POST", "/wreckclear", payload, HIRE_TIMEOUT_MS);
  }

  // Move the character to a solar system, by ID. The bridge passes it to
  // /solar, which takes a name or an ID and owns every refusal; an ID is the
  // half of that with no ambiguous match in it.
  // `anchorID` is optional and names where in the system to land -- a mining
  // wing's belt. Omitted, /solar picks the system's first stargate as it always
  // has, which is a long way from anywhere a miner works.
  teleport(characterID, { systemID = 0, anchorID = 0, flightID = "" } = {}) {
    const payload = {
      characterID: Math.trunc(Number(characterID) || 0),
      systemID: Math.trunc(Number(systemID) || 0),
      anchorID: Math.trunc(Number(anchorID) || 0),
      flightID: String(flightID || ""),
    };
    return this._request("POST", "/teleport", payload, HIRE_TIMEOUT_MS);
  }

  // Stage an alliance raid wing against a defence wing on the character's grid.
  // Ten battleships with authored fits, so it costs what a large rat spawn does
  // and gets the same timeout.
  allianceSkirmish(
    characterID,
    { hullsPerSide = 0, shipClass = "", separationMeters = 0 } = {},
  ) {
    const payload = {
      characterID: Math.trunc(Number(characterID) || 0),
      hullsPerSide: Math.trunc(Number(hullsPerSide) || 0),
      shipClass: String(shipClass || ""),
      separationMeters: Math.trunc(Number(separationMeters) || 0),
    };
    return this._request("POST", "/allianceskirmish", payload, HIRE_TIMEOUT_MS);
  }

  // Stage both alliances' FC fleets on the character's grid: one max-tank
  // commander a side with an anchored line of identical hulls. A dozen or so
  // battleships fitted synchronously, so it costs what a skirmish does.
  // `stationStepMeters` is the gap between one line hull's station off the
  // commander and the next one's; zero is a real answer and puts the whole line
  // on one station, so it defaults to -1 for "the server's own default".
  fcDuel(
    characterID,
    { hullsPerSide = 0, shipClass = "", separationMeters = 0, stationStepMeters = -1 } = {},
  ) {
    const requestedStep = Math.trunc(Number(stationStepMeters));
    const payload = {
      characterID: Math.trunc(Number(characterID) || 0),
      hullsPerSide: Math.trunc(Number(hullsPerSide) || 0),
      shipClass: String(shipClass || ""),
      separationMeters: Math.trunc(Number(separationMeters) || 0),
      ...(Number.isFinite(requestedStep) && requestedStep >= 0
        ? { stationStepMeters: requestedStep }
        : {}),
    };
    return this._request("POST", "/fcduel", payload, HIRE_TIMEOUT_MS);
  }

  // Stage Amarr against Caldari on the character's grid, each side a commander
  // plus the mix of roles asked for. `sides` is the order of battle, Amarr
  // first: two entries of `{ <class>: { <role>: count } }`. Battleships snipe
  // and brawl, cruisers add logi, frigates tackle -- an unauthored pair is
  // refused by the spawner, not filtered out here. Without `sides`, the older
  // hullsPerSide/shipClass form still gets the symmetric half-and-half split.
  mixedDuel(
    characterID,
    { sides = null, hullsPerSide = 0, shipClass = "", separationMeters = 0 } = {},
  ) {
    const payload = {
      characterID: Math.trunc(Number(characterID) || 0),
      hullsPerSide: Math.trunc(Number(hullsPerSide) || 0),
      shipClass: String(shipClass || ""),
      separationMeters: Math.trunc(Number(separationMeters) || 0),
      ...(Array.isArray(sides) ? { sides: sides.map(normalizeMixedSide) } : {}),
    };
    return this._request("POST", "/mixedduel", payload, HIRE_TIMEOUT_MS);
  }
}

module.exports = {
  Bridge,
  defaultHandshakePath,
  PROBE_PORT,
  CONNECT_TIMEOUT_MS,
  HIRE_TIMEOUT_MS,
};
