// Overview: the server's state with the one button that matters, the pilot
// roster, install health with fixes, and shortcuts to common jobs.

import { h, replace, compact } from "../dom.js";
import { icon } from "../icons.js";
import { api, store } from "../api.js";
import { portrait, modal, runTaskDialog, showError, typeArt } from "../ui.js";
import { startServer, stopServer, restartServer, startMarket, isOnline, openFolder } from "../control.js";
import { modeLabel, stateText, FACTIONS } from "../boot.js";
import { resUrl, factionScene } from "../fx.js";

export function createView({ navigate, setTitle }) {
  let root;
  const offs = [];

  // ---- Launch banner ------------------------------------------------------------------

  function bannerBody(status) {
    const state = status.server.state;
    const docker = status.mode === "docker";
    const actions = h("div.launch-actions");
    if (status.mode === "docker-unreachable") {
      actions.append(h("button.btn.primary.xl", { onclick: startDocker }, h("span", "Start Docker")));
    } else if (!isOnline(state)) {
      actions.append(h("button.btn.primary.xl", { onclick: startServer }, h("span", "Start server")));
    } else {
      actions.append(
        h("button.btn.xl", { onclick: restartServer }, h("span", docker ? "Restart" : "Restart help")),
        h("button.btn.xl.subtle-danger", { onclick: stopServer }, h("span", docker ? "Stop" : "Stop help")));
    }
    return h("div.launch-body",
      h("div.launch-state",
        h("span.launch-label", "Game server"),
        h("h2", h("i.led"), stateText(state)),
        h("p", status.server.detail || "")),
      actions);
  }

  function bannerFacts(status) {
    const evejs = store.evejs || {};
    const pilots = store.pilots;
    return h("dl.launch-facts",
      h("div", h("dt", "Version"), h("dd", evejs.evejsVersion || "Unknown")),
      h("div", h("dt", "Install"), h("dd", modeLabel(status.mode).replace(" install", ""))),
      h("div", h("dt", "Pilots"), h("dd", pilots ? String(pilots.pilots.length) : "-")),
      h("div", h("dt", "Accounts"), h("dd", pilots ? String(pilots.accounts.length) : "-")));
  }

  // The art (scene plus the empire's ship turning in its hangar light) is
  // built once; live status only swaps the text and buttons over it.
  function banner(status) {
    const faction = FACTIONS.find((entry) => entry.id === store.prefs.faction) || FACTIONS[0];
    const art = status.client.available
      ? h("div.launch-art", { style: { backgroundImage: `url("${resUrl(factionScene(faction.id))}")` } },
        h("video.launch-ship", { muted: true, loop: true, autoplay: true, playsInline: true, src: resUrl(faction.ship) }))
      : h("div.launch-art.plain");
    return h(`section.launch.${status.server.state}`, art, bannerBody(status), bannerFacts(status));
  }

  // ---- Status list -----------------------------------------------------------------------

  // Fixed columns (dot, name, state, action) so every row lines up whether or
  // not it has a button.
  function statusRow({ label, state, tone, text, action }) {
    return h(`div.status-row.${tone}`,
      h("i.led"),
      h("div.status-main", h("b", label), h("p", text)),
      h("span.status-value", state),
      h("div.status-action", action || null));
  }

  function statusList(status) {
    const rows = [];
    const db = status.database;
    if (status.mode === "docker-unreachable") {
      rows.push(statusRow({ label: "Game database", state: "Unreachable", tone: "warn",
        text: "Docker is unavailable, so the editor cannot verify which database to use.",
        action: h("button.btn.sm", { onclick: startDocker }, "Start Docker") }));
    } else if (db.state === "ready") {
      rows.push(statusRow({ label: "Game database", state: "Ready", tone: "ok",
        text: status.mode === "docker" ? "Stored in the evejs-data Docker volume." : "Stored in _local\\gameStore.",
        action: status.mode === "native" ? h("button.btn.sm", { onclick: () => openFolder("database") }, "Open folder") : null }));
    } else if (db.state === "missing") {
      rows.push(statusRow({ label: "Game database", state: "Not built", tone: "warn",
        text: status.mode === "docker" ? "Docker creates it the first time the server starts." : "Build it once before the server can run. The first build takes several minutes.",
        action: status.mode === "docker"
          ? h("button.btn.sm.primary", { onclick: startServer }, "Start server")
          : h("button.btn.sm.primary", { onclick: buildDatabase }, "Build database") }));
    } else {
      rows.push(statusRow({ label: "Game database", state: "Error", tone: "bad", text: db.detail || "The database could not be read." }));
    }
    const market = status.market.state;
    rows.push(statusRow({ label: "Market service", state: stateText(market), tone: market === "online" ? "ok" : "warn",
      text: market === "online" ? `Running at ${status.market.detail}.` : "Markets in game are closed until it runs.",
      action: market === "online"
        ? h("button.btn.sm", { onclick: () => navigate("market") }, "Open market")
        : h("button.btn.sm", { onclick: startMarket }, "Start market") }));
    rows.push(statusRow({ label: "EVE client", state: status.client.available ? "Connected" : "Not found", tone: status.client.available ? "ok" : "warn",
      text: status.client.available
        ? "Icons, ship renders and fonts are read from your client."
        : "Set EVEJS_CLIENT_PATH in tools\\ClientSETUP\\scripts\\EvEJSConfig.bat to show real artwork." }));
    rows.push(statusRow({ label: "Install type", state: modeLabel(status.mode).replace(" install", ""), tone: status.mode === "docker-unreachable" ? "warn" : "ok",
      text: status.modeDetail || "Detected automatically.",
      action: h("button.btn.sm", { onclick: () => openFolder("config") }, "Config folder") }));
    return h("div.status-list", rows);
  }

  // ---- Pilots ----------------------------------------------------------------------------

  function pilotCards() {
    const pilots = store.pilots ? store.pilots.pilots : [];
    if (!pilots.length) {
      return h("p.faint.empty-line", "No characters yet. They appear here once someone creates one in the game client.");
    }
    return h("div.pilot-cards", pilots.slice(0, 8).map((pilot) =>
      h("button.pilot-card", { type: "button", onclick: () => navigate("pilots", pilot.characterId) },
        h("div.pilot-card-art", pilot.shipTypeID ? typeArt(pilot.shipTypeID, 512, "pilot-card-img") : null),
        h("div.pilot-card-face", portrait(pilot.characterId, pilot.characterName, 44)),
        h("div.pilot-card-text",
          h("b.ellipsis", pilot.characterName),
          h("span.ellipsis", `${pilot.accountName} · ${compact(pilot.balance)} ISK`),
          h("span.tags",
            pilot.isGM ? h("span.tag.accent", "GM") : null,
            pilot.banned ? h("span.tag.bad", "Banned") : null)))));
  }

  function shortcuts() {
    const jobs = [
      { title: "Give a pilot ISK", run: () => pickPilot((id) => navigate("pilots", id, "overview")) },
      { title: "Train skills", run: () => pickPilot((id) => navigate("pilots", id, "skills")) },
      { title: "Give a pilot a ship", run: () => pickPilot((id) => navigate("pilots", id, "hangar")) },
      { title: "Create an account", run: () => navigate("pilots", "new-account") },
      { title: "Change server settings", run: () => navigate("settings") },
      { title: "Upload an alliance logo", run: () => navigate("alliances") },
    ];
    return h("div.link-list", jobs.map((job) =>
      h("button.link-row", { type: "button", onclick: job.run }, h("span", job.title), icon("chevronRight"))));
  }

  function pickPilot(then) {
    const pilots = store.pilots ? store.pilots.pilots : [];
    if (!pilots.length) {
      modal({ title: "No pilots yet", text: "Create a character in the game client first. It appears here straight away.", actions: [{ label: "OK", kind: "primary" }] });
      return;
    }
    if (pilots.length === 1) {
      then(pilots[0].characterId);
      return;
    }
    const dialog = modal({
      title: "Choose a pilot",
      size: "wide",
      body: h("div.pick-grid", pilots.map((pilot) => h("button.pick-pilot", {
        type: "button",
        onclick: () => {
          dialog.close();
          then(pilot.characterId);
        },
      }, portrait(pilot.characterId, pilot.characterName, 44), h("div", h("b", pilot.characterName), h("span.faint", pilot.accountName))))),
    });
  }

  async function startDocker() {
    try {
      await api.post("/api/docker/start");
      modal({ title: "Docker is starting", text: "Docker Desktop takes a minute to start. The editor reconnects on its own when it's ready.", actions: [{ label: "OK", kind: "primary" }] });
    } catch (error) {
      showError(error, "Could not start Docker");
    }
  }

  async function buildDatabase() {
    try {
      const task = await api.post("/api/database/build");
      const final = await runTaskDialog(task, {
        title: "Building the game database",
        text: "EvEJS is generating the database from EVE's static data. The first build takes several minutes.",
        successTitle: "Database ready",
      });
      if (final.state === "done") {
        await store.loadPilots(true);
        render();
      }
    } catch (error) {
      showError(error, "Could not build the database");
    }
  }

  function render() {
    if (!root) return;
    const status = store.status;
    const pilots = store.pilots ? store.pilots.pilots.length : 0;
    replace(root, h("div.overview",
      banner(status),
      h("div.overview-cols",
        h("section.block",
          h("header.block-head", h("h2", "Pilots"), pilots ? h("span.count", String(pilots)) : null, h("div.grow"),
            h("button.btn.sm.ghost", { onclick: () => navigate("pilots") }, "View all")),
          pilotCards()),
        h("div.side-blocks",
          h("section.block", h("header.block-head", h("h2", "Status")), statusList(status)),
          h("section.block", h("header.block-head", h("h2", "Shortcuts")), shortcuts())))));
  }

  return {
    async mount(node) {
      root = node;
      setTitle("Overview");
      render();
      // Live status swaps only the parts that depend on it.
      offs.push(store.on("status", (status) => {
        const launch = root.querySelector(".launch");
        if (launch) {
          launch.className = `launch ${status.server.state}`;
          launch.querySelector(".launch-body").replaceWith(bannerBody(status));
          launch.querySelector(".launch-facts").replaceWith(bannerFacts(status));
        }
        const list = root.querySelector(".status-list");
        if (list) list.replaceWith(statusList(status));
      }));
      offs.push(store.on("pilots", render));
      if (store.status.database.state === "ready" && !store.pilots) {
        store.loadPilots().catch(() => {});
      }
    },
    unmount() {
      offs.forEach((off) => off());
    },
  };
}
