"use strict";
// Serve the crew and local-space panel on loopback.
//
//   node panel.js                       # this tree's own game store
//   node panel.js --db ..\..\..\<other-tree>\_local\gameStore\gamestore.sqlite
//   node panel.js --port 26050 --interval 5
//
// The default database is resolved from the location of this file, so the
// panel reads the tree it is installed in wherever that tree is copied to.
// Nothing here knows the name of any particular tree; point --db somewhere
// else to watch one.
//
// Crews reads your hireling contracts; local space reads the Living Universe
// ambient population and says who is in a given system and what each of them is
// doing; fitting draws one ship the way the game draws it; map draws the cluster
// those systems sit in.
//
// Two of them want something this tree does not have in git, and neither is
// fatal. The fitting tab wants the EVE client's shared cache, for the module
// icons, the ship renders and the slot frames -- without it the ring draws
// names, which is what the fit readout has always shown. `--client` names the
// cache; icons.js also reads EVEJS_CLIENT_PATH, which the launcher already sets.
// The map tab wants `map.json`, built from the SDE by build_map.js; without it
// that tab says so and nothing else changes.
//
// The database is read-only throughout: every database access goes through
// reader.js or bots.js, both of which open SQLite read-only, and the server
// being watched does not need to be stopped.
//
// This process writes exactly one file, and only when the Author tab's Save is pressed: the
// hand-authored starting map, at the constant path authoredMapStore.js names. Nothing about that
// path comes from a request, the document is run through the server's own validator before any
// of it reaches the disk, and the route is same-origin like every other POST here. That is the
// whole of the exception to "the panel writes no files" -- README.md § The Author tab and
// docs/MAP-AUTHORING-PLAN.md say so in the places somebody would look.
//
// Commands are the one thing that leaves this process, and they do not touch
// the database either -- bridge.js posts to the running server, which hires
// through the same code /hireling uses and spawns rats through the same code
// /npc uses. No server, no buttons; everything else still works, local space
// included.
//
// Binds to 127.0.0.1 by design, like everything else in this workspace.

const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { spawn } = require("node:child_process");

const authoredMapStore = require("./authoredMapStore.js");
const authoringContext = require("./authoringContext.js");
const resourceContext = require("./resourceContext.js");
const bots = require("./bots.js");
const reader = require("./reader.js");
const starMap = require("./map.js");
const universe = require("./universe.js");
const industryOffline = require("./industryOffline.js");
const { Bridge, defaultHandshakePath } = require("./bridge.js");
const { IconBook } = require("./icons.js");
const { NameBook } = require("./names.js");
const { MarketTree } = require("./marketTree.js");
const { createRegionItemView } = require("./marketRegionView.js");

const HERE = __dirname;
// This file lives at <tree>/tools/lu-monitor/, so two levels up is the tree
// that owns this panel. Deriving it rather than naming a tree is what lets the
// same checkout read the dev worktree, the prod one, or a copy of either, with
// no edit.
const TREE_ROOT = path.resolve(HERE, "..", "..");
const DEFAULT_DB = path.join(TREE_ROOT, "_local", "gameStore", "gamestore.sqlite");
const PAGE_PATH = path.join(HERE, "panel.html");
const PLAYER_PAGE_PATH = path.join(HERE, "player.html");

// Clear of every port RUNNING.md lists: 26000-26003 game/image/microservices/
// CDN, 40110-40111 market, 5222 XMPP.
const DEFAULT_PORT = 26050;
// Character portraits come from the emulator's own image server (config imageServerUrl), as the Market Searcher does.
const IMAGE_SERVER_URL = (process.env.EVEJS_IMAGE_SERVER_URL || "http://127.0.0.1:26001/").replace(/\/?$/, "/");
const DEFAULT_INTERVAL_SECONDS = 5;

function sendBytes(response, status, contentType, body, { cache = true } = {}) {
  const headers = {
    "Content-Type": contentType,
    "Content-Length": Buffer.byteLength(body),
  };
  if (!cache) headers["Cache-Control"] = "no-store";
  response.writeHead(status, headers);
  response.end(body);
}

function sendJson(response, status, payload) {
  sendBytes(
    response, status, "application/json; charset=utf-8",
    Buffer.from(JSON.stringify(payload), "utf8"), { cache: false }
  );
}

// 8 KB is right for every command route here -- they carry a character ID and a handful of
// numbers -- and far too small for the one document route, where a corridor's hunting grounds is
// a few hundred nine-digit system IDs and four layers of them is tens of kilobytes. So the limit
// is per route rather than global: raising it for all of them would widen the commands too.
const DEFAULT_BODY_LIMIT = 8192;
const DOCUMENT_BODY_LIMIT = 2 * 1024 * 1024;

function readJsonBody(request, limit = DEFAULT_BODY_LIMIT) {
  return new Promise((resolve) => {
    const length = parseInt(request.headers["content-length"] || "0", 10);
    if (!length || length < 0 || length > limit) {
      request.resume();
      resolve(null);
      return;
    }
    const chunks = [];
    let received = 0;
    request.on("data", (chunk) => {
      received += chunk.length;
      if (received <= limit) chunks.push(chunk);
    });
    request.on("error", () => resolve(null));
    request.on("end", () => {
      let parsed;
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        resolve(null);
        return;
      }
      resolve(
        parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
          ? parsed
          : null
      );
    });
  });
}

// Build the panel's HTTP server. Not listening yet: the caller (main or a
// test) chooses the host and port at listen time.
function buildServer({
  dbPath = DEFAULT_DB,
  pollMs = DEFAULT_INTERVAL_SECONDS * 1000,
  quiet = true,
  handshakePath = null,
  nameBook = null,
  // #531 M1: a MarketTree to use instead of marketTree.json (tests).
  marketTree: marketTreeOption = null,
  iconBook = null,
  clientRoot = null,
  mapPath = undefined,
  // b23 O6: the Monitor opens as the player Monitor. "debug" is today's full operator Monitor,
  // reached from the page's corner button (POST /api/mode) or started with `--debug`.
  startMode = "player",
} = {}) {
  let mode = startMode === "debug" ? "debug" : "player";
  const bridge = new Bridge(handshakePath || defaultHandshakePath(dbPath));
  // Loaded once: the cache is ~1 MB and only changes when the client build
  // does.
  const book = nameBook || NameBook.load();
  // The same discipline for the art: one load, and an absent cache is a page
  // that draws text rather than a page that fails.
  const art = iconBook || IconBook.load(undefined, { clientRoot });
  // And the same for the star map, which is stronger still: the topology is
  // static, so it is named, serialized once here and handed out unchanged for
  // the life of the process. Re-stringifying 340 KB on every page load to send
  // bytes that cannot have changed is work for nothing.
  // `mapPath: null` is how a test asks for the no-cache case; undefined takes
  // the default beside this file.
  const mapPayload = starMap.loadMap(mapPath);
  const mapBody = mapPayload
    ? Buffer.from(JSON.stringify(starMap.describeMap(mapPayload, book)), "utf8")
    : null;

  function sendPage(response) {
    let markup;
    try {
      markup = fs.readFileSync(PAGE_PATH, "utf8");
    } catch (error) {
      sendBytes(
        response, 500, "text/plain; charset=utf-8",
        Buffer.from(`panel.html could not be read: ${error.message}`, "utf8")
      );
      return;
    }
    markup = markup.replace("__POLL_MS__", String(pollMs));
    sendBytes(response, 200, "text/html; charset=utf-8", Buffer.from(markup, "utf8"));
  }

  // The page's stylesheet and its ES modules, out of app/.
  //
  // Served rather than inlined because a 7,600-line HTML file was one file to
  // hold the whole panel in, and the split is what this route exists for. The
  // name is matched against a whitelist pattern rather than joined blind: this
  // server binds to 127.0.0.1, but a path route that takes `..` from the URL is
  // a directory traversal whatever it binds to.
  const APP_DIR = path.join(HERE, "app");
  const APP_TYPES = {
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    // The player landing page's background and icons (app/playerHome.css).
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
  };

  function sendAppFile(response, name) {
    const extension = path.extname(name);
    if (!/^[\w.-]+$/.test(name) || name.includes("..") || !APP_TYPES[extension]) {
      sendBytes(response, 404, "text/plain; charset=utf-8", Buffer.from("Not found", "utf8"));
      return;
    }
    let body;
    try {
      body = fs.readFileSync(path.join(APP_DIR, name));
    } catch (error) {
      sendBytes(
        response, 404, "text/plain; charset=utf-8",
        Buffer.from(`app/${name} could not be read: ${error.message}`, "utf8")
      );
      return;
    }
    // No caching: this is a local tool, and an editor's save should be one
    // reload away from being on screen.
    sendBytes(response, 200, APP_TYPES[extension], body, { cache: false });
  }

  // The ambient population in one system.
  //
  // The system comes from the page rather than from the bridge on purpose.
  // The page already knows where its chosen character is, from /api/hiring, so
  // this route stays a pure database read -- which is what lets the local
  // space tab keep working with the game server down.
  function sendBots(response, query) {
    const systemID = parseInt(query.get("system") || "0", 10) || 0;
    sendJson(response, 200, bots.readSystem(dbPath, systemID, { book }));
  }

  // The whole world at once, live where possible.
  //
  // Both halves are asked for every time and merged: the bridge for the live
  // counts and everything the runtime holds only in memory, the game store for
  // the activity breakdown and as the entire answer when the server is down.
  // The database read happens either way, so a bridge that has gone away
  // between polls costs freshness rather than a blank tab.
  async function universeView() {
    const live = await bridge.universe();
    return universe.mergeUniverse(live, universe.readOffline(dbPath));
  }

  // The gather-to-build chain, live where possible and off the rows otherwise.
  //
  // The second adapter onto the same projection the server runs: both halves
  // call livingEconomyInspector.getIndustryProjection, one filling its
  // arguments from `runtimeState` and one from the persisted rows, so the tab
  // cannot say two different things about the same world.
  //
  // Persisted faction balances are available offline; the public market
  // snapshot is not. The merged payload reports those sources separately so
  // absence of the second cannot turn the first into zero.
  async function industryView(query) {
    const factionID = query.get("factionID") || 0;
    const corporationID = query.get("corporationID") || 0;
    const readiness = query.get("readiness") === "1";
    const live = await bridge.industry({ factionID, corporationID, readiness, stationRows: query.get("stationRows") === "1",
      detail: query.get("detail") || "", offset: query.get("offset") || 0, limit: query.get("limit") || 0 });
    if (readiness) {
      if (live && live.readiness) return live;
      // No receipt came back: the server is stopped, or its runtime predates readiness=1
      // and answered with the whole projection. Return receipt fields only, never that
      // payload, and let `running` say whether the live runtime actually reported running.
      const answered = Boolean(live) && live.online !== false;
      const running = answered && live.running === true;
      return {
        ok: false,
        online: answered,
        running,
        source: "none",
        serverTime: Date.now(),
        reason: (live && (live.error || live.reason)) ||
          (running ? "the runtime returned no readiness receipt" : "the live runtime is not running"),
        readiness: null,
      };
    }
    if (live && live.running === true) return industryOffline.mergeIndustry(live, null);
    const { catalog, stationOwner, names } = industryOffline.loadCatalog();
    return industryOffline.mergeIndustry(live, industryOffline.readOfflineIndustry(dbPath, {
      catalog,
      stationOwner,
      names,
      factionID,
      corporationID,
    }));
  }

  // ---- the star map ----
  //
  // The topology, once. It has no age and no live half: `map.json` is built from
  // the SDE's own schematic layout, so this route answers identically with the
  // game server stopped, and the Map tab draws whether or not anything else on
  // the panel can.
  //
  // Its absence is a 503 carrying the command that fixes it, not a 404 and not
  // an empty map. A blank canvas and "no such route" both read as a broken tab;
  // the honest answer is that a regenerable cache has not been generated.
  // ---- the Author tab ----
  //
  // What may legally be drawn, derived by the server's own corridor authority over a world built
  // from the same `map.json` this panel already serves. Memoised: it is a handful of breadth-first
  // searches over 5,485 systems, the inputs are two files that do not change while the process
  // runs, and the tab asks for it once when it opens.
  let authoringContextBody = null;
  function sendAuthoringContext(response) {
    if (!authoringContextBody) {
      authoringContextBody = Buffer.from(
        JSON.stringify(authoringContext.buildContext(mapPayload)), "utf8");
    }
    sendBytes(response, 200, "application/json; charset=utf-8", authoringContextBody,
      { cache: false });
  }

  // ---- the Territory map's ore overlay ----
  //
  // Which lowsec systems the resource policy makes worth mining, off the same world and the same
  // corridor authority. Memoised for the authoring context's reasons and one more: the answer is
  // a property of two files and a policy module, so it cannot change while this process runs, and
  // the overlay would otherwise re-derive it every time somebody toggled the button.
  let resourceContextBody = null;
  function sendResourceContext(response) {
    if (!resourceContextBody) {
      resourceContextBody = Buffer.from(
        JSON.stringify(resourceContext.buildResourceContext(mapPayload)), "utf8");
    }
    sendBytes(response, 200, "application/json; charset=utf-8", resourceContextBody,
      { cache: false });
  }

  function sendMap(response) {
    if (!mapBody) {
      sendJson(response, 503, {
        available: false,
        message: "map.json is missing. Build it with: node build_map.js map.json",
      });
      return;
    }
    sendBytes(response, 200, "application/json; charset=utf-8", mapBody, { cache: false });
  }

  // #531 M1: the market-group tree, read once on first use. Built by build_market_tree.js; a tree
  // without it answers `available: false` and the browser says how to build it.
  let marketTree = null;
  function marketTreeBook() {
    if (!marketTree) marketTree = marketTreeOption || MarketTree.load();
    return marketTree;
  }
  function marketTreeLevel(groupID) {
    const tree = marketTreeBook();
    if (!tree.available) return { available: false, reason: "The market tree is not available on this server." };
    const level = tree.group(groupID);
    return level ? { available: true, ...level } : { available: true, missing: true, id: Number(groupID) || 0, groups: [], types: [], path: [] };
  }
  // Monitor UI v1: the traded items of a region and the tree pruned to them (marketRegionView.js).
  const regionItemView = createRegionItemView({ bridge, tree: marketTreeBook });
  function marketTreeSearch(text) {
    const tree = marketTreeBook();
    if (!tree.available) return { available: false, query: text, types: [] };
    return { available: true, query: text, types: tree.findTypes(text, 25).map((found) => ({ ...found, path: (tree.type(found.id) || {}).path || [] })) };
  }

  // Name or ID to solar system, for the tab's own system box.
  //
  // names.json is here and not in the game server, so this is the only side
  // that can answer it, and it answers whether or not the server is up.
  function systemSearch(query) {
    const text = query.get("q") || "";
    return { query: text, systems: book.findSystems(text) };
  }

  // The bridge's context, with station IDs named from the local cache.
  //
  // The server knows the ID it would use as a home station; only this side has
  // names.json. Resolving here keeps that cache in one place instead of
  // loading a second copy inside the game server.
  async function hiringContext() {
    const context = await bridge.context();
    for (const pilot of context.pilots || []) {
      const station = book.station(pilot.dockedLocationID);
      pilot.dockedLocationName = station ? station.name : null;
    }
    return context;
  }

  // ---- the client's own art ----
  //
  // Three routes, one behaviour: resolve a name to a file inside the client's
  // ResFiles, and send the bytes. Nothing is generated, nothing is resized and
  // nothing is fetched -- these are CCP's textures, read off the shared cache
  // this machine already has, which is why the whole feature is off rather than
  // degraded when that cache is not there.
  //
  // A resfile is content-addressed: its name contains the hash of its contents,
  // so a given URL can never return different bytes and the cache header can be
  // immutable. That matters more than it sounds -- a fitting ring is fifty
  // images, and without it every poll would re-request all of them.
  const ART_CACHE_HEADER = "public, max-age=31536000, immutable";

  function sendArt(response, absolutePath) {
    const found = absolutePath ? art.read(absolutePath) : null;
    if (!found) {
      // A 404 here is normal: not every type has an icon, and not every hull
      // has a render. The page treats it as "draw the name instead".
      sendBytes(response, 404, "text/plain; charset=utf-8", Buffer.from("No such art"));
      return;
    }
    response.writeHead(200, {
      "Content-Type": found.contentType,
      "Content-Length": found.bytes.length,
      "Cache-Control": ART_CACHE_HEADER,
    });
    response.end(found.bytes);
  }

  // ---- player mode (b23 O6) ----
  // In player mode this process answers ONLY the player page and its reads. Every other route --
  // the operator page's reads, its commands, the stock check, the ore/ice/gas overlay -- is refused
  // with 403 PLAYER_MODE, whatever its query says, so the player page cannot show debug data by
  // accident or by an edited URL. The bridge's /player/* routes strip debug data on their own as
  // well. This is not a lock against the person at the keyboard: by owner decision the corner
  // button switches to debug with a confirmation and no password.
  const PLAYER_GET_ROUTES = new Set([
    "/", "/api/mode", "/api/map", "/api/systems",
    "/api/player/killmails", "/api/player/settings", "/api/player/features",
    "/api/player/market/station", "/api/stations", "/api/player/market/type", "/api/player/market/tree", "/api/player/market/types", "/api/player/market/items",
    "/api/player/market/type/regions", "/api/player/market/history", "/api/player/location",
    "/api/player/market/pulse", "/api/player/killmail", "/api/art", "/api/player/character", "/api/player/orders",
    "/api/player/tools/fit", "/api/player/tools/sell", "/api/player/tools/route",
  ]);
  const PLAYER_POST_ROUTES = new Set(["/api/mode", "/api/player/settings", "/api/player/features", "/api/player/character"]);
  // Which logged-in character the header, My Orders, the Pricer and the Station View follow when more than
  // one is logged in. Set from the header's picker; 0 means the first. Kept here, so every read follows it.
  let chosenCharacterID = 0;
  const PLAYER_APP_FILE = /^player[\w-]*\.(js|css|webp|svg)$/;
  // b26 #532 (coordinator 17 Nov): the killmail page draws the fitting ring, so player mode also
  // serves the three modules that draw it and the client-art images. They read no game data.
  const PLAYER_SHARED_APP_FILES = new Set(["fitting.js", "core.js", "art.js"]);
  const PLAYER_ART_PREFIXES = ["/icon/", "/groupicon/", "/render/", "/chrome/"];

  // Stock the Living Universe delivered is not NPC seed stock, so the player Market does not tag it. Needs
  // market.sqlite (marketTools.js throws without it): then the rows go out as the daemon sent them.
  function unmarkLuMade(answer) {
    try { return require("./marketTools.js").unmarkLuMade(answer); } catch (_error) { return answer; }
  }

  function playerModeAllows(method, route) {
    if (method === "GET") {
      const appFile = route.startsWith("/app/") ? route.slice("/app/".length) : "";
      return PLAYER_GET_ROUTES.has(route) ||
        (appFile !== "" && (PLAYER_APP_FILE.test(appFile) || PLAYER_SHARED_APP_FILES.has(appFile))) ||
        PLAYER_ART_PREFIXES.some((prefix) => route.startsWith(prefix));
    }
    return method === "POST" && PLAYER_POST_ROUTES.has(route);
  }

  function sendPlayerPage(response) {
    let markup;
    try {
      markup = fs.readFileSync(PLAYER_PAGE_PATH, "utf8");
    } catch (error) {
      sendBytes(response, 500, "text/plain; charset=utf-8",
        Buffer.from(`player.html could not be read: ${error.message}`, "utf8"));
      return;
    }
    sendBytes(response, 200, "text/html; charset=utf-8", Buffer.from(markup, "utf8"), { cache: false });
  }

  async function handle(request, response) {
    const parsed = new URL(request.url, "http://localhost");
    const route = parsed.pathname.replace(/\/+$/, "") || "/";
    const query = parsed.searchParams;

    if (mode === "player" && !playerModeAllows(request.method, route)) {
      request.resume();
      sendJson(response, 403, { online: false, error: "PLAYER_MODE",
        message: "This is the player Monitor. Switch to Debug from the page to use this." });
      return;
    }

    if (request.method === "GET") {
      if (route === "/api/mode") {
        sendJson(response, 200, { mode });
        return;
      }
      if (route === "/api/player/market/pulse") {
        // #531 polish item 5: no owner data, so both pages use this route.
        sendJson(response, 200, await bridge.marketPulse(query.get("regionID") || 0));
        return;
      }
      if (route === "/api/player/location") {
        // #531 polish item 3: where the logged-in characters are, systems only (no names or IDs of
        // characters), so the item browser can count jumps from there.
        const context = await bridge.context();
        const seen = new Set();
        const systems = [];
        for (const pilot of (context && context.pilots) || []) {
          const systemID = Number(pilot && pilot.systemID) || 0;
          if (!systemID || seen.has(systemID)) continue;
          seen.add(systemID);
          systems.push({ systemID, systemName: pilot.systemName || null });
        }
        // The station the Station View opens on: the first docked pilot's, when names.json knows it as a
        // station (a player structure is not one, so it is left out).
        let station = null;
        // The chosen character's dock first, then the others' (the list is only reordered, never trimmed).
        const pilots = ((context && context.pilots) || []).slice()
          .sort((a, b) => Number(Number(b && b.characterID) === chosenCharacterID) - Number(Number(a && a.characterID) === chosenCharacterID));
        for (const pilot of pilots) {
          const found = book.station(pilot && pilot.dockedLocationID);
          if (found) { station = { id: Number(pilot.dockedLocationID), name: found.name }; break; }
        }
        sendJson(response, 200, { online: context && context.online !== false, systems, station });
        return;
      }
      if (route.startsWith("/api/player/tools/")) {
        // Fit Finder and Inventory Pricer: read-only, loaded on first use (marketTools.js).
        try {
          const tools = require("./marketTools.js");
          const name = route.slice("/api/player/tools/".length);
          const params = new URLSearchParams(query);
          if (name === "sell") {
            // The pricer reads the character the header shows; the page does not choose one.
            const answer = await bridge.playerCharacter(chosenCharacterID);
            if (!answer || !answer.character) {
              sendJson(response, 200, { error: "Log a character in to price its items." });
              return;
            }
            params.set("characterID", String(answer.character.characterID));
          }
          sendJson(response, 200, await tools[name](params));
        } catch (error) {
          sendJson(response, 200, { error: error.message });
        }
        return;
      }
      if (route === "/api/player/orders") {
        sendJson(response, 200, await bridge.playerOrders(chosenCharacterID));
        return;
      }
      if (route === "/api/player/character") {
        // The player page's header. The portrait is the image server's own, loaded by the browser from loopback.
        const answer = await bridge.playerCharacter(chosenCharacterID);
        const character = answer && answer.character ? answer.character : null;
        const portrait = (id) => `${IMAGE_SERVER_URL}characters/${id}/portrait?size=128`;
        sendJson(response, 200, character
          ? { online: true, character: { ...character, portraitUrl: portrait(character.characterID) },
              // Everyone logged in, for the picker; an older game server sends no list.
              characters: (Array.isArray(answer.characters) ? answer.characters : [character]).map((c) => ({
                characterID: c.characterID, characterName: c.characterName, portraitUrl: portrait(c.characterID) })) }
          : { online: answer ? answer.online !== false : false, character: null, error: answer && answer.error });
        return;
      }
      if (route === "/api/player/market/history") {
        // #531 M4: answers "off" until luMonitorMarketHistoryEnabled is on.
        sendJson(response, 200, await bridge.marketHistory(query.get("typeID") || 0));
        return;
      }
      if (route === "/api/player/market/type/regions") {
        // #531 M3: no owner data on it, so both pages use this one route.
        sendJson(response, 200, await bridge.marketTypeRegions(query.get("typeID") || 0, { player: true }));
        return;
      }
      if (route === "/api/player/market/type") {
        sendJson(response, 200, unmarkLuMade(await bridge.marketType(query.get("typeID") || 0, query.get("regionID") || 0, { player: true })));
        return;
      }
      if (route === "/api/player/market/station") {
        sendJson(response, 200, unmarkLuMade(await bridge.playerMarketStation(query.get("stationID") || 0,
          { afterTypeID: query.get("afterTypeID") || 0, typeIDs: query.get("typeIDs") || "" })));
        return;
      }
      if (route === "/api/player/killmail") {
        // The page asks the image server itself for portraits, logos (loopback, as the header portrait does).
        sendJson(response, 200, { ...await bridge.playerKillmail(query.get("id") || 0, { ref: query.get("ref") || "" }),
          imageBase: IMAGE_SERVER_URL });
        return;
      }
      if (route === "/api/player/killmails") {
        sendJson(response, 200, await bridge.playerKillmails({ page: query.get("page") || 0, kind: query.get("kind") || "all",
          sort: query.get("sort") || "time", dir: query.get("dir") || "desc", q: query.get("q") || "" }));
        return;
      }
      if (route === "/api/player/market/items") {
        sendJson(response, 200, await regionItemView.items(Object.fromEntries(query.entries())));
        return;
      }
      if (route === "/api/player/settings") {
        sendJson(response, 200, await bridge.playerSettings());
        return;
      }
      if (route === "/api/player/features") {
        sendJson(response, 200, await bridge.featureSettings({ player: true }));
        return;
      }
      if (route === "/api/features") {
        // b26 #530: every whitelisted feature setting with its source (debug mode only).
        sendJson(response, 200, await bridge.featureSettings({ player: false }));
        return;
      }
      if (route === "/") {
        if (mode === "player") sendPlayerPage(response);
        else sendPage(response);
      } else if (route.startsWith("/app/")) {
        sendAppFile(response, route.slice("/app/".length));
      } else if (route === "/api/contracts") {
        // readPanel never raises on bad or missing data; it reports instead.
        sendJson(response, 200, reader.readPanel(dbPath, { book }));
      } else if (route === "/api/hiring") {
        sendJson(response, 200, await hiringContext());
      } else if (route === "/api/bots") {
        sendBots(response, query);
      } else if (route === "/api/traffic") {
        sendJson(response, 200, bots.readOverview(dbPath, { book }));
      } else if (route === "/api/universe") {
        sendJson(response, 200, await universeView());
      } else if (route === "/api/industry") {
        sendJson(response, 200, await industryView(query));
      } else if (route === "/api/market") {
        sendJson(response, 200, await bridge.market({
          factionID: query.get("factionID") || 0,
          stationID: query.get("stationID") || 0,
        }));
      } else if (route === "/api/market/orders") {
        // b23 C1: live only. A stopped server has no order book on disk the panel may read.
        sendJson(response, 200, await bridge.marketOrders(Object.fromEntries(query.entries())));
      } else if (route === "/api/killmail") {
        // b26 #532: one killmail with its owner IDs (debug mode only).
        sendJson(response, 200, await bridge.killmail(query.get("id") || 0, { ref: query.get("ref") || "" }));
      } else if (route === "/api/market/station") {
        // b26 L5: live only, one station on request.
        sendJson(response, 200, await bridge.marketStation(query.get("stationID") || 0, { debug: query.get("debug") === "1",
          afterTypeID: query.get("afterTypeID") || 0, typeIDs: query.get("typeIDs") || "" }));
      } else if (route === "/api/market/stock-check") {
        sendJson(response, 200, await bridge.marketStockCheck(query.get("stationID") || 0));
      } else if (route === "/api/universe/settings") {
        sendJson(response, 200, await bridge.universeSettings());
      } else if (route === "/api/alliance") {
        sendJson(response, 200, await bridge.alliance());
      } else if (route === "/api/fit") {
        sendJson(response, 200, await bridge.fit(query.get("characterID") || 0));
      } else if (route === "/api/fitdetail") {
        sendJson(response, 200, await bridge.fitDetail({
          actorID: query.get("actorID") || "",
          characterID: query.get("characterID") || 0,
          entityID: query.get("entityID") || 0,
        }));
      } else if (route === "/api/pilots") {
        sendJson(response, 200, await bridge.pilots({
          q: query.get("q") || "",
          systemID: query.get("system") || 0,
          limit: query.get("limit") || 100,
          page: query.get("page") || 0,
          role: query.get("role") || "",
          corp: query.get("corp") || "",
          hull: query.get("hull") || "",
          presence: query.get("presence") || "",
          cargo: query.get("cargo") || "",
          regionID: query.get("region") || 0,
          uncovered: query.get("uncovered") === "1",
          sort: query.get("sort") || "",
          dir: query.get("dir") || "",
          activity: query.get("activity") || "",
          module: query.get("module") || "",
        }));
      } else if (route === "/api/pilots/systems") {
        // Deliberately not part of /api/pilots: that route is a screenful of
        // rows and this one is every system the whole matched set is standing
        // in. Folding them together would either cap this or uncap that.
        sendJson(response, 200, await bridge.pilotSystems({
          all: query.get("all") === "1",
          role: query.get("role") || "",
          corp: query.get("corp") || "",
          hull: query.get("hull") || "",
          cargo: query.get("cargo") || "",
          module: query.get("module") || "",
        }));
      } else if (route === "/api/resource-sites") {
        sendJson(response, 200, await bridge.resourceSites());
      } else if (route === "/api/gas-sites") {
        sendJson(response, 200, await bridge.gasSites(query.get("system") || 0));
      } else if (route === "/api/fleets") {
        // The population by flight rather than by system, for the Territory
        // map's fleet markers. Live-only: a flight's route and phase are the
        // running runtime's, and a stale copy would draw a fleet somewhere it
        // left twenty-five seconds ago.
        sendJson(response, 200, await bridge.fleets({
          all: query.get("all") === "1",
          corp: query.get("corp") || "",
        }));
      } else if (route === "/api/fleet") {
        // One fleet by flight ID, for a link to a fleet that /api/fleets does not
        // list: docked in its berth, lost, or no longer in the population.
        sendJson(response, 200, await bridge.fleet(query.get("id") || ""));
      } else if (route === "/api/conflicts") {
        // Deliberately not folded into /api/map/traffic: that one is read from
        // the game store and a fight is never written there. This is a live
        // read and answers "nothing" rather than "stale" when the server is
        // down, which is the honest answer about a fight.
        sendJson(response, 200, await bridge.conflicts());
      } else if (route === "/api/losses") {
        // Live-only: the loss ring is the runtime's memory, and the meta row it
        // persists in is not one the offline reader mirrors.
        sendJson(response, 200, await bridge.losses({ limit: query.get("limit") || 0 }));
      } else if (route === "/api/battles") {
        // Live-only: the killmails are in the game store, but naming a Living
        // Universe pilot or an NPC corporation needs the running server.
        sendJson(response, 200, await bridge.battles({
          limit: query.get("limit") || 0,
          minLosses: query.get("minLosses") || 0,
          kind: query.get("kind") || "",
        }));
      } else if (route === "/api/battle") {
        sendJson(response, 200, await bridge.battle(query.get("id") || ""));
      } else if (route === "/api/events") {
        // Live-only, like the losses it merges: every source is the runtime's
        // memory. A stopped server has no feed rather than an old one.
        sendJson(response, 200, await bridge.events({
          since: query.get("since") || 0,
          kinds: query.get("kinds") || "",
          limit: query.get("limit") || 0,
        }));
      } else if (route === "/api/doctrines") {
        sendJson(response, 200, await bridge.doctrines());
      } else if (route === "/api/calls") {
        sendJson(response, 200, await bridge.calls({ all: query.get("all") === "1" }));
      } else if (route === "/api/territory") {
        sendJson(response, 200, await bridge.territory({
          windowMs: query.get("window") || 0,
          corporationID: query.get("corp") || 0,
          limit: query.get("limit") || 0,
        }));
      } else if (route === "/api/art") {
        // Asked once, when the fitting tab first opens: whether there is art to
        // draw, and if not, which of the two halves is missing. The page needs
        // the answer before it decides between a ring of icons and a ring of
        // names.
        sendJson(response, 200, {
          available: art.available,
          problem: art.problem,
          clientBuild: art.clientBuild,
          generatedAtMs: art.generatedAtMs,
          chrome: art.chromeNames(),
        });
      } else if (route.startsWith("/icon/")) {
        sendArt(response, art.iconFileForType(route.slice("/icon/".length)));
      } else if (route.startsWith("/groupicon/")) {
        sendArt(response, art.iconFileForGroupIcon(route.slice("/groupicon/".length)));
      } else if (route.startsWith("/render/")) {
        sendArt(response, art.renderFileForType(route.slice("/render/".length)));
      } else if (route.startsWith("/chrome/")) {
        sendArt(response, art.chromeFile(decodeURIComponent(route.slice("/chrome/".length))));
      } else if (route === "/api/systems") {
        sendJson(response, 200, systemSearch(query));
      } else if (route === "/api/player/market/tree") {
        // #531 M1: one level of the market-group tree from marketTree.json; static, so both pages
        // use it, and it answers with the game server down.
        sendJson(response, 200, query.get("regionID") && query.get("full") === "1"
          ? await regionItemView.prunedTree(Object.fromEntries(query.entries()))
          : marketTreeLevel(query.get("group") || 0));
      } else if (route === "/api/player/market/types") {
        sendJson(response, 200, marketTreeSearch(query.get("q") || ""));
      } else if (route === "/api/market/type") {
        sendJson(response, 200, await bridge.marketType(query.get("typeID") || 0, query.get("regionID") || 0,
          { debug: query.get("debug") === "1" }));
      } else if (route === "/api/stations") {
        // b26 L5: the Market tab's station box; names.json only, so it answers with the server down.
        sendJson(response, 200, { query: query.get("q") || "", stations: book.findStations(query.get("q") || "", 15) });
      } else if (route === "/api/map") {
        sendMap(response);
      } else if (route === "/api/authored/map") {
        sendJson(response, 200, authoredMapStore.read());
      } else if (route === "/api/authored/context") {
        sendAuthoringContext(response);
      } else if (route === "/api/territory/resources") {
        // Deliberately not folded into /api/territory: that one is the live population read and
        // this one is static policy off map.json. Joining them would make an overlay the operator
        // turned on once ride along on a poll five times a minute, and would make it unavailable
        // whenever the game server is down -- which is exactly when the map is being read.
        sendResourceContext(response);
      } else if (route === "/api/map/traffic") {
        // Deliberately not part of /api/map: the topology is fetched once and
        // the pilots on it are polled. One route doing both would re-send 340 KB
        // of stars every five seconds to update a few hundred dots.
        sendJson(response, 200, starMap.readTraffic(dbPath));
      } else {
        sendBytes(response, 404, "text/plain; charset=utf-8", Buffer.from("Not found"));
      }
      return;
    }

    if (request.method === "POST") {
      if (![
        "/api/hire", "/api/order", "/api/dismiss", "/api/rats", "/api/ratclear",
        "/api/wreckclear", "/api/teleport",
        "/api/allianceskirmish", "/api/fcduel", "/api/mixedduel",
        "/api/universe/settings", "/api/authored/map", "/api/mode", "/api/player/settings",
        "/api/player/features", "/api/features", "/api/player/character",
      ].includes(route)) {
        request.resume();
        sendBytes(response, 404, "text/plain; charset=utf-8", Buffer.from("Not found"));
        return;
      }
      // This process is on loopback, but a page in any other tab is too. A
      // cross-site POST here would hire a crew on the player's behalf, so
      // refuse anything the browser did not mark same-origin.
      const fetchSite = request.headers["sec-fetch-site"];
      if (fetchSite !== undefined && fetchSite !== "same-origin") {
        request.resume();
        sendJson(response, 403, { online: false, error: "cross-site request refused" });
        return;
      }
      // b23 O6: the two player-reachable writes take a JSON body only (O6 ruling condition 1), so a
      // form post from another page cannot reach them even without a Sec-Fetch-Site header.
      if ((route === "/api/mode" || route === "/api/player/settings" || route === "/api/player/features" ||
        route === "/api/player/character" || route === "/api/features") &&
        !/^application\/json\b/i.test(String(request.headers["content-type"] || ""))) {
        request.resume();
        sendJson(response, 415, { online: false, error: "JSON body required" });
        return;
      }
      const payload = await readJsonBody(
        request, route === "/api/authored/map" ? DOCUMENT_BODY_LIMIT : DEFAULT_BODY_LIMIT);
      if (payload === null) {
        sendJson(response, 400, { online: false, error: "body is not JSON" });
        return;
      }
      if (route === "/api/player/character") {
        // Pick which logged-in character the player page follows. No confirmation; 0 goes back to the first.
        chosenCharacterID = Math.max(0, Math.trunc(Number(payload.characterID) || 0));
        sendJson(response, 200, { ok: true, characterID: chosenCharacterID });
        return;
      }
      if (route === "/api/mode") {
        if (payload.mode !== "player" && payload.mode !== "debug") {
          sendJson(response, 400, { error: "mode is player or debug" });
          return;
        }
        mode = payload.mode;
        sendJson(response, 200, { mode });
        return;
      }
      if (route === "/api/player/settings") {
        sendJson(response, 200, await bridge.savePlayerSettings({
          expectedRevision: payload.expectedRevision,
          changes: payload.changes && typeof payload.changes === "object" ? payload.changes : {},
        }));
        return;
      }
      if (route === "/api/player/features" || route === "/api/features") {
        sendJson(response, 200, await bridge.saveFeatureSettings({
          expectedRevision: payload.expectedRevision,
          changes: payload.changes && typeof payload.changes === "object" ? payload.changes : {},
          player: route === "/api/player/features",
        }));
        return;
      }
      if (route === "/api/authored/map") {
        // The one route on this server that writes a file. It names no path and takes none: the
        // document is validated, and it lands where authoredMapStore says or nowhere.
        const saved = authoredMapStore.write(payload.document);
        sendJson(response, saved.saved ? 200 : 400, saved);
        return;
      }
      if (route === "/api/universe/settings") {
        // The settings write is the one POST here that names no character: it
        // changes the world, not something a pilot owns. The bridge's own token
        // is the whole of the authorization, as it is for every other route.
        sendJson(response, 200, await bridge.saveUniverseSettings({
          expectedRevision: payload.expectedRevision,
          changes: payload.changes && typeof payload.changes === "object"
            ? payload.changes
            : {},
        }));
        return;
      }
      if (route === "/api/order") {
        sendJson(response, 200, await bridge.order(payload.characterID || 0, {
          contract: payload.contract,
          order: payload.order,
        }));
        return;
      }
      if (route === "/api/dismiss") {
        sendJson(response, 200, await bridge.dismiss(payload.characterID || 0, {
          contract: payload.contract,
        }));
        return;
      }
      if (route === "/api/rats") {
        sendJson(response, 200, await bridge.rats(payload.characterID || 0, {
          poolID: payload.poolID,
          amount: payload.amount,
          delivery: payload.delivery,
        }));
        return;
      }
      if (route === "/api/ratclear") {
        sendJson(response, 200, await bridge.ratClear(payload.characterID || 0, {
          scope: payload.scope,
        }));
        return;
      }
      if (route === "/api/wreckclear") {
        sendJson(response, 200, await bridge.wreckClear(payload.characterID || 0, {
          scope: payload.scope,
        }));
        return;
      }
      if (route === "/api/teleport") {
        sendJson(response, 200, await bridge.teleport(payload.characterID || 0, {
          systemID: payload.systemID,
          anchorID: payload.anchorID,
          flightID: payload.flightID,
        }));
        return;
      }
      if (route === "/api/allianceskirmish") {
        sendJson(response, 200, await bridge.allianceSkirmish(payload.characterID || 0, {
          hullsPerSide: payload.hullsPerSide,
          shipClass: payload.shipClass,
          separationMeters: payload.separationMeters,
        }));
        return;
      }
      if (route === "/api/fcduel") {
        sendJson(response, 200, await bridge.fcDuel(payload.characterID || 0, {
          hullsPerSide: payload.hullsPerSide,
          shipClass: payload.shipClass,
          separationMeters: payload.separationMeters,
          stationStepMeters:
            payload.stationStepMeters === undefined || payload.stationStepMeters === null
              ? -1
              : payload.stationStepMeters,
        }));
        return;
      }
      if (route === "/api/mixedduel") {
        sendJson(response, 200, await bridge.mixedDuel(payload.characterID || 0, {
          sides: Array.isArray(payload.sides) ? payload.sides : null,
          hullsPerSide: payload.hullsPerSide,
          shipClass: payload.shipClass,
          separationMeters: payload.separationMeters,
        }));
        return;
      }
      sendJson(response, 200, await bridge.hire(payload.characterID || 0, {
        crewTypeID: payload.crewTypeID,
        role: payload.role,
      }));
      return;
    }

    request.resume();
    sendBytes(response, 404, "text/plain; charset=utf-8", Buffer.from("Not found"));
  }

  const server = http.createServer((request, response) => {
    handle(request, response).catch((error) => {
      if (!quiet) console.error(`${request.method} ${request.url} failed:`, error);
      if (!response.headersSent) {
        // A player answer never carries the raw error text (paths, library messages); the operator panel keeps it.
        sendJson(response, 500, { error: String(request.url || "").startsWith("/api/player/") ? "The panel could not answer this read." : String(error.message || error) });
      } else {
        response.end();
      }
    });
    if (!quiet) {
      response.on("finish", () => {
        console.log(`${request.method} ${request.url} -> ${response.statusCode}`);
      });
    }
  });
  return server;
}

function parseArguments(argv) {
  const options = {
    db: DEFAULT_DB,
    host: "127.0.0.1",
    port: DEFAULT_PORT,
    interval: DEFAULT_INTERVAL_SECONDS,
    bridge: null,
    client: null,
    open: false,
    verbose: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--db") options.db = argv[++index];
    else if (argument === "--host") options.host = argv[++index];
    else if (argument === "--port") options.port = parseInt(argv[++index], 10);
    else if (argument === "--interval") options.interval = parseFloat(argv[++index]);
    else if (argument === "--bridge") options.bridge = argv[++index];
    else if (argument === "--client") options.client = argv[++index];
    else if (argument === "--open") options.open = true;
    else if (argument === "--verbose") options.verbose = true;
    else if (argument === "--debug") options.debug = true;
    else if (argument === "--help" || argument === "-h") {
      console.log(
        "usage: node panel.js [--db path] [--host addr] [--port n] " +
        "[--interval seconds] [--bridge handshake.json] [--client sharedcache] " +
        "[--open] [--verbose] [--debug]"
      );
      process.exit(0);
    } else {
      console.error(`unknown argument: ${argument}`);
      process.exit(2);
    }
  }
  return options;
}

function openBrowser(url) {
  // Windows host; "start" needs a shell. Fire and forget -- a browser that
  // fails to open costs nothing but the click it saved.
  const command = process.platform === "win32"
    ? ["cmd", ["/c", "start", "", url]]
    : process.platform === "darwin"
      ? ["open", [url]]
      : ["xdg-open", [url]];
  try {
    spawn(command[0], command[1], { detached: true, stdio: "ignore" }).unref();
  } catch {
    // Cosmetic.
  }
}

async function main(argv = process.argv.slice(2)) {
  const options = parseArguments(argv);

  const dbPath = path.resolve(options.db);
  if (!fs.existsSync(dbPath)) {
    // Not fatal: the panel says so in the page, and the file may appear once
    // the server is started.
    console.log(`warning: no game store at ${dbPath} (yet)`);
  }

  const book = NameBook.load();
  if (!book.loaded) {
    console.log("warning: names.json missing; systems and stations will show as IDs.");
    console.log("         build it with: node build_names.js names.json");
  } else if (!book.hasHulls) {
    console.log("warning: names.json predates hulls, belts and gates. The local space");
    console.log("         tab needs them. Rebuild it: node build_names.js names.json");
  }

  if (!starMap.loadMap()) {
    console.log("warning: map.json missing; the Map tab will have no stars to draw.");
    console.log("         build it with: node build_map.js map.json");
  }

  const handshakePath = options.bridge
    ? path.resolve(options.bridge)
    : defaultHandshakePath(dbPath);

  const art = IconBook.load(undefined, { clientRoot: options.client });
  if (!art.available) {
    console.log(`warning: ${art.describe()}`);
    console.log("         The fitting tab still works; it draws names instead of art.");
  }

  const server = buildServer({
    dbPath,
    pollMs: Math.trunc(options.interval * 1000),
    quiet: !options.verbose,
    handshakePath,
    nameBook: book,
    iconBook: art,
    startMode: options.debug ? "debug" : "player",
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, resolve);
  });

  const url = `http://${options.host}:${options.port}/`;
  console.log(`panel:      ${url}`);
  console.log(`mode:       ${options.debug ? "debug (operator Monitor)" : "player (Debug from the page's corner button)"}`);
  console.log(`reading:    ${dbPath}`);
  // Bridge.describe tells a stopped server apart from a running one whose
  // handshake has gone missing. Both leave the file absent and both turn the
  // hire buttons off, but only one of them is fixed by starting the server.
  console.log(`hiring:     ${await new Bridge(handshakePath).describe()}`);
  console.log(`art:        ${art.describe()}`);
  // Said before anybody presses Save rather than after: this is the one path this process
  // writes, and an operator watching a played tree should know which tree that is.
  console.log(`authoring:  ${authoredMapStore.describe()}`);
  console.log(`refresh:    every ${options.interval}s   (Ctrl+C to stop)`);
  if (options.open) openBrowser(url);

  const stop = () => {
    console.log("\nstopped");
    server.close(() => process.exit(0));
    // A lingering keep-alive socket must not hold the process open.
    setTimeout(() => process.exit(0), 250).unref();
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

module.exports = { buildServer, DEFAULT_DB, DEFAULT_PORT, PAGE_PATH, PLAYER_PAGE_PATH };

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message || error);
    process.exit(1);
  });
}
