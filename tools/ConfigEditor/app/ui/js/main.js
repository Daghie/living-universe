// App shell: boot, navigation, status, preferences and the command palette.

import { h, replace } from "./dom.js";
import { icon } from "./icons.js";
import { api, store, connectEvents } from "./api.js";
import { sound } from "./sound.js";
import { backdrop, factionScene, resUrl } from "./fx.js";
import { runBoot, endBoot, bootChecks, chooseEmpire, modeLabel, stateText, FACTIONS } from "./boot.js";
import { modal, toast, toggle, segmented, installTooltips, installUiSounds, showError } from "./ui.js";
import { startServer, stopServer, restartServer, startMarket, isOnline, openFolder } from "./control.js";
import { openPalette, registerCommands } from "./palette.js";

const NAV = [
  { id: "bridge", label: "Overview", icon: "bridge" },
  { id: "pilots", label: "Pilots", icon: "pilots" },
  { id: "settings", label: "Server settings", icon: "settings" },
  { id: "market", label: "Market", icon: "market" },
  { id: "alliances", label: "Alliances", icon: "alliance" },
];

const VIEWS = {
  bridge: () => import("./views/bridge.js"),
  pilots: () => import("./views/pilots.js"),
  settings: () => import("./views/settings.js"),
  market: () => import("./views/market.js"),
  alliances: () => import("./views/alliances.js"),
};

const shell = {
  current: null,
  currentId: null,
  rail: document.querySelector(".rail"),
  topbar: document.querySelector(".topbar"),
  host: document.querySelector(".view-host"),
  navButtons: new Map(),
};

// ---- Preferences --------------------------------------------------------------------

function applyPrefs(prefs) {
  const root = document.documentElement;
  root.dataset.faction = prefs.faction || "caldari";
  root.dataset.motion = prefs.reduceMotion ? "reduced" : "full";
  sound.enabled = prefs.sounds !== false;
  backdrop.setReduced(Boolean(prefs.reduceMotion));
  const mark = shell.rail.querySelector(".brand-mark");
  if (mark) replace(mark, brandArt());
  updateSoundButton();
}

function brandArt() {
  const faction = FACTIONS.find((entry) => entry.id === (store.prefs && store.prefs.faction)) || FACTIONS[0];
  if (store.status && store.status.client.available) {
    const img = h("img", { src: resUrl(faction.logo), alt: "" });
    img.addEventListener("error", () => img.replaceWith(icon("logo")));
    return img;
  }
  return icon("logo");
}

// ---- Sidebar ------------------------------------------------------------------------------

function buildRail() {
  const brand = h("button.brand", { type: "button", onclick: () => navigate("bridge") },
    h("span.brand-mark", brandArt()),
    h("span.brand-text", h("b", "EVEJS"), h("span", "Config Editor")));
  const nav = h("div.nav");
  for (const item of NAV) {
    const button = h("button.nav-item", { type: "button", onclick: () => navigate(item.id) },
      icon(item.icon), h("span", item.label), h("i.dot"));
    shell.navButtons.set(item.id, button);
    nav.append(button);
  }
  shell.serverLine = h("button.rail-status", { type: "button", onclick: (event) => serviceMenu("server", event.currentTarget) });
  shell.marketLine = h("button.rail-status", { type: "button", onclick: (event) => serviceMenu("market", event.currentTarget) });
  shell.modeLine = h("div.rail-mode");
  shell.rail.append(
    brand,
    nav,
    h("div.spacer"),
    h("div.rail-block", h("div.rail-label", "Services"), shell.serverLine, shell.marketLine, shell.modeLine),
    h("div.rail-foot",
      h("button.rail-tool.sound-toggle", { type: "button", onclick: toggleSound }),
      h("button.rail-tool", { type: "button", onclick: openPreferences, "data-tip": "Preferences" }, icon("settings"), h("span", "Preferences"))),
  );
  updateSoundButton();
}

function updateSoundButton() {
  const button = shell.rail.querySelector(".sound-toggle");
  if (!button) return;
  replace(button, icon(sound.enabled ? "volume" : "mute"));
  button.dataset.tip = sound.enabled ? "Sounds on" : "Sounds off";
}

async function toggleSound() {
  sound.enabled = !sound.enabled;
  updateSoundButton();
  if (sound.enabled) sound.play("toggle", true);
  await store.savePrefs({ sounds: sound.enabled });
}

function markActive(id) {
  for (const [key, nav] of shell.navButtons) nav.classList.toggle("active", key === id);
}

function flagNav(id, on) {
  const button = shell.navButtons.get(id);
  if (button) button.classList.toggle("flag", Boolean(on));
}

// ---- Top bar ----------------------------------------------------------------------------

function buildTopbar() {
  shell.titleText = h("h1");
  shell.linkPill = h("div.link-lost.hidden", icon("plug"), "Reconnecting to the editor service");
  replace(shell.topbar,
    shell.titleText,
    h("div.grow"),
    shell.linkPill,
    h("button.search-trigger", { type: "button", onclick: () => openPalette() },
      icon("search"), h("span.grow", "Search pilots, settings and actions"), h("span.kbd", "Ctrl K")),
  );
}

function setTitle(title) {
  shell.titleText.textContent = title;
  document.title = `${title} - EvEJS Config Editor`;
}

function renderStatus(status) {
  if (!status) return;
  paintLine(shell.serverLine, "Game server", status.server.state);
  paintLine(shell.marketLine, "Market", status.market.state);
  replace(shell.modeLine, icon(status.mode === "native" ? "server" : "container"), h("span", modeLabel(status.mode)));
  shell.modeLine.classList.toggle("warn", status.mode === "docker-unreachable");
  shell.serverLine.dataset.tip = escapeHtml(status.server.detail || "");
  shell.marketLine.dataset.tip = escapeHtml(status.market.detail || "");
}

function paintLine(line, label, state) {
  const tone = state === "online" ? "ok" : state === "starting" || state === "unhealthy" || state === "unknown" ? "warn" : "off";
  line.className = `rail-status ${tone}`;
  replace(line, h("i.led"), h("span.grow", label), h("b", stateText(state)));
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[char]);
}

function serviceMenu(service, anchor) {
  const status = store.status;
  const state = status[service].state;
  const docker = status.mode === "docker";
  const items = [];
  if (service === "server") {
    if (!isOnline(state)) items.push({ label: "Start server", icon: "play", run: startServer });
    if (isOnline(state)) {
      items.push({ label: docker ? "Restart server" : "How to restart", icon: "restart", run: restartServer });
      items.push({ label: docker ? "Stop server" : "How to stop", icon: "stop", run: stopServer });
    }
  } else {
    if (state !== "online") items.push({ label: "Start market", icon: "play", run: startMarket });
    items.push({ label: "Open market page", icon: "market", run: () => navigate("market") });
  }
  items.push({ label: "Check again", icon: "refresh", run: () => api.post("/api/status/redetect").then((next) => { store.status = next; store.emit("status", next); }) });

  const rect = anchor.getBoundingClientRect();
  const pop = h("div.popover", { style: { left: `${rect.right + 8}px`, top: `${Math.max(12, rect.bottom - 200)}px`, minWidth: "250px" } },
    h("div.menu-head",
      h("b", `${service === "server" ? "Game server" : "Market service"}: ${stateText(state)}`),
      h("span.faint", status[service].detail || "")),
    items.map((item) => {
      const row = h("div.option", icon(item.icon), h("span", item.label));
      row.addEventListener("click", () => {
        close();
        item.run();
      });
      return row;
    }));
  const close = () => {
    pop.remove();
    document.removeEventListener("mousedown", outside, true);
  };
  const outside = (event) => {
    if (!pop.contains(event.target)) close();
  };
  document.body.append(pop);
  const popRect = pop.getBoundingClientRect();
  if (popRect.bottom > window.innerHeight - 12) pop.style.top = `${window.innerHeight - popRect.height - 12}px`;
  sound.play("open");
  setTimeout(() => document.addEventListener("mousedown", outside, true));
}

// ---- Navigation ------------------------------------------------------------------------

function parseHash() {
  const parts = location.hash.replace(/^#\/?/, "").split("/").filter(Boolean).map(decodeURIComponent);
  const id = VIEWS[parts[0]] ? parts[0] : "bridge";
  return { id, params: parts.slice(1) };
}

function navigate(id, ...params) {
  const hash = `#/${[id, ...params].map(encodeURIComponent).join("/")}`;
  if (location.hash === hash) {
    if (shell.current && shell.current.update) shell.current.update(params);
    return;
  }
  location.hash = hash;
}

let navigating = Promise.resolve();
let suppressHash = false;

async function onHash() {
  if (suppressHash) {
    suppressHash = false;
    return;
  }
  const { id, params } = parseHash();
  navigating = navigating.then(() => show(id, params));
}

async function show(id, params) {
  if (shell.currentId === id && shell.current) {
    if (shell.current.update) shell.current.update(params);
    return;
  }
  if (shell.current && shell.current.canLeave && !(await shell.current.canLeave())) {
    suppressHash = true;
    history.back();
    return;
  }
  const module = await VIEWS[id]();
  const view = module.createView({ navigate, setTitle, flagNav, params });
  const old = shell.current;
  const oldNode = shell.host.querySelector(".view:not(.leaving)");
  if (old && old.unmount) old.unmount();
  if (oldNode) {
    oldNode.classList.add("leaving");
    setTimeout(() => oldNode.remove(), 280);
  }
  const node = h("section.view", { dataset: { view: id } });
  shell.host.append(node);
  shell.current = view;
  shell.currentId = id;
  markActive(id);
  backdrop.setScene(view.scene || (id === "bridge" ? factionScene(store.prefs.faction) : id));
  try {
    await view.mount(node, params);
  } catch (error) {
    showError(error, "This page could not load");
  }
}

// ---- Preferences dialog -----------------------------------------------------------------

function openPreferences() {
  const prefs = store.prefs;
  const status = store.status;
  const empireRow = h("div.pref-empires", FACTIONS.map((faction) => {
    const card = h("button.pref-empire", { type: "button", class: prefs.faction === faction.id ? "on" : "", dataset: { faction: faction.id } },
      status.client.available ? h("img", { src: resUrl(faction.logo), alt: "" }) : icon("shield"),
      h("span", faction.name.split(" ")[0]));
    card.addEventListener("click", async () => {
      for (const other of empireRow.children) other.classList.toggle("on", other === card);
      const next = await store.savePrefs({ faction: faction.id });
      applyPrefs(next);
      backdrop.refreshAccent();
      if (shell.currentId === "bridge") backdrop.setScene(factionScene(next.faction));
      sound.play("toggle", true);
    });
    return card;
  }));
  const modeControl = segmented(
    [{ value: "auto", label: "Detect" }, { value: "native", label: "Native" }, { value: "docker", label: "Docker" }],
    prefs.deploymentMode || "auto",
    async (value) => {
      const next = await store.savePrefs({ deploymentMode: value });
      applyPrefs(next);
      toast("Install type updated", value === "auto" ? "The editor will detect it by itself." : `The editor now treats this as a ${value} install.`, "ok");
    },
  );
  modal({
    title: "Preferences",
    size: "wide",
    body: h("div.prefs",
      h("div.pref-block", h("h3", "Theme"), h("p.faint", "Sets the accent colour and the artwork behind each page."), empireRow),
      h("div.pref-grid",
        h("div.pref-block",
          h("h3", "Comfort"),
          h("div.pref-row", h("div", h("b", "Interface sounds"), h("p.faint", "Soft clicks and chimes.")),
            toggle({ checked: prefs.sounds !== false, onchange: async (on) => { applyPrefs(await store.savePrefs({ sounds: on })); } })),
          h("div.pref-row", h("div", h("b", "Reduce motion"), h("p.faint", "Pauses the animated backdrop and shortens transitions.")),
            toggle({ checked: Boolean(prefs.reduceMotion), onchange: async (on) => { applyPrefs(await store.savePrefs({ reduceMotion: on })); } }))),
        h("div.pref-block",
          h("h3", "Install type"),
          h("p.faint", `Detected: ${modeLabel(status.mode)}. ${status.modeDetail || ""}`),
          modeControl)),
      h("div.pref-block",
        h("h3", "About"),
        h("div.about",
          aboutRow("Editor", `v${store.app.version} on Node.js ${store.app.node}`),
          aboutRow("EvEJS", `${store.evejs.evejsVersion || "unknown"} (config schema ${store.evejs.configSchemaVersion || "?"})`),
          aboutRow("Install folder", store.paths.repoRoot),
          aboutRow("EVE client", status.client.clientPath || "Not set (edit tools\\ClientSETUP\\scripts\\EvEJSConfig.bat)")),
        h("div.row.wrap", { style: { marginTop: "12px" } },
          h("button.btn.sm", { onclick: () => openFolder("config") }, icon("folder"), h("span", "Config folder")),
          status.mode === "native" ? h("button.btn.sm", { onclick: () => openFolder("database") }, icon("database"), h("span", "Database folder")) : null,
          h("button.btn.sm", { onclick: () => openFolder("logs") }, icon("terminal"), h("span", "Logs")),
          h("button.btn.sm.ghost", { onclick: replayIntro }, icon("sparkle"), h("span", "Replay the intro"))))),
    actions: [{ label: "Done", kind: "primary" }],
  });
}

function aboutRow(label, value) {
  return h("div.about-row", h("span.faint", label), h("span.selectable", value));
}

async function replayIntro() {
  document.querySelectorAll(".modal-layer").forEach((layer) => layer.remove());
  const faction = await chooseEmpire({ current: store.prefs.faction, clientAvailable: store.status.client.available, intro: false });
  applyPrefs(await store.savePrefs({ faction, onboarded: true }));
}

// ---- Boot ---------------------------------------------------------------------------------

async function boot() {
  installTooltips();
  installUiSounds();
  let bootstrap;
  try {
    bootstrap = await api.get("/api/bootstrap");
  } catch (error) {
    document.querySelector(".boot").classList.add("on");
    document.querySelector(".boot").append(h("div.boot-center", h("div.callout.bad", icon("alert"),
      h("div", h("b", "The editor could not start"), h("p", error.message)))));
    return;
  }
  Object.assign(store, {
    prefs: bootstrap.prefs,
    status: bootstrap.status,
    evejs: bootstrap.evejs,
    app: bootstrap.app,
    paths: bootstrap.paths,
  });
  backdrop.init({ clientAvailable: bootstrap.status.client.available, reduced: Boolean(bootstrap.prefs.reduceMotion) });
  applyPrefs(bootstrap.prefs);
  backdrop.setScene("boot");
  buildRail();
  buildTopbar();
  renderStatus(store.status);
  connectEvents();
  store.on("status", renderStatus);
  store.on("prefs", applyPrefs);
  store.on("link", ({ up }) => {
    shell.linkPill.classList.toggle("hidden", up);
    if (up) toast("Reconnected", "Live status is back.", "ok", 2500);
  });

  await runBoot(bootChecks({ bootstrap, loadPilots: () => store.loadPilots() }));
  if (!bootstrap.prefs.onboarded) {
    const faction = await chooseEmpire({ current: bootstrap.prefs.faction, clientAvailable: bootstrap.status.client.available });
    applyPrefs(await store.savePrefs({ faction, onboarded: true }));
  } else {
    await endBoot();
  }
  document.querySelector(".app").classList.add("ready");
  registerCommands({ navigate, startServer, stopServer, restartServer, openPreferences, openFolder });
  window.addEventListener("hashchange", onHash);
  window.addEventListener("keydown", (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
      event.preventDefault();
      openPalette();
    }
  });
  window.addEventListener("beforeunload", (event) => {
    if (shell.current && shell.current.isDirty && shell.current.isDirty()) {
      event.preventDefault();
      event.returnValue = "";
    }
  });
  await onHash();
}

boot();
