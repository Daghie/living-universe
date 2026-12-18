// Command palette (Ctrl+K): jump to any page, pilot or setting, or run an
// action, by typing a few letters.

import { h, clear, highlight } from "./dom.js";
import { icon } from "./icons.js";
import { api, store } from "./api.js";
import { sound } from "./sound.js";

let commands = null;
let open = false;

export function registerCommands(actions) {
  commands = actions;
}

function staticEntries() {
  const { navigate, startServer, stopServer, restartServer, openPreferences, openFolder } = commands;
  return [
    { group: "Pages", title: "Bridge", sub: "Overview of your install", icon: "bridge", run: () => navigate("bridge") },
    { group: "Pages", title: "Pilots", sub: "Characters, skills, ships and items", icon: "pilots", run: () => navigate("pilots") },
    { group: "Pages", title: "Server settings", sub: "Every option your server has", icon: "settings", run: () => navigate("settings") },
    { group: "Pages", title: "Market", sub: "Orders and the order book", icon: "market", run: () => navigate("market") },
    { group: "Pages", title: "Alliances", sub: "Alliance logos", icon: "alliance", run: () => navigate("alliances") },
    { group: "Actions", title: "Start the game server", sub: "Bring the server online", icon: "play", run: startServer, keywords: "boot launch run up" },
    { group: "Actions", title: "Stop the game server", sub: "Take the server offline", icon: "stop", run: stopServer, keywords: "shutdown halt down" },
    { group: "Actions", title: "Restart the game server", sub: "Apply changed settings", icon: "restart", run: restartServer, keywords: "reboot apply" },
    { group: "Actions", title: "Create an account", sub: "A new login for the game", icon: "key", run: () => navigate("pilots", "new-account"), keywords: "user login register" },
    { group: "Actions", title: "Open the config folder", sub: "The JSON files behind Server settings", icon: "folder", run: () => openFolder("config") },
    { group: "Actions", title: "Preferences", sub: "Theme, sounds, motion and install type", icon: "palette", run: openPreferences, keywords: "theme empire colour color sound motion" },
  ];
}

async function dynamicEntries() {
  const entries = [];
  const pilots = store.pilots ? store.pilots.pilots : [];
  for (const pilot of pilots) {
    entries.push({
      group: "Pilots",
      title: pilot.characterName,
      sub: `${pilot.accountName} - ${pilot.shipName} - ${pilot.solarSystemName}`,
      image: `/img/portrait/${pilot.characterId}?size=64`,
      fallbackIcon: "user",
      keywords: pilot.searchText,
      run: () => commands.navigate("pilots", pilot.characterId),
    });
  }
  if (!store.settings) {
    try {
      store.settings = await api.get("/api/settings");
    } catch (error) {
      store.settings = null;
    }
  }
  for (const entry of store.settings ? store.settings.entries : []) {
    entries.push({
      group: "Settings",
      title: entry.label,
      sub: `${entry.group} - ${(entry.description || []).join(" ").slice(0, 110)}`,
      icon: "settings",
      keywords: `${entry.key} ${entry.subGroup} ${(entry.description || []).join(" ")}`,
      run: () => commands.navigate("settings", entry.group.toLowerCase(), entry.key),
    });
  }
  return entries;
}

function score(entry, tokens) {
  if (!tokens.length) return entry.group === "Pages" || entry.group === "Actions" ? 1 : 0;
  const title = entry.title.toLowerCase();
  const hay = `${title} ${entry.sub || ""} ${entry.keywords || ""}`.toLowerCase();
  let total = 0;
  for (const token of tokens) {
    if (!hay.includes(token)) return 0;
    total += title.startsWith(token) ? 6 : title.includes(token) ? 3 : 1;
  }
  return total + (entry.group === "Actions" ? 0.5 : 0);
}

export async function openPalette() {
  if (open || !commands) return;
  open = true;
  sound.play("open");
  const input = h("input", { placeholder: "Search pilots, settings, pages and actions...", spellcheck: false });
  const results = h("div.results");
  const layer = h("div.palette-layer",
    h("div.scrim", { onclick: () => close() }),
    h("div.palette",
      h("div.search", icon("search"), input, h("span.kbd", "Esc")),
      results,
      h("div.foot", h("span", h("span.kbd", "Up"), " ", h("span.kbd", "Down"), " to move"), h("span", h("span.kbd", "Enter"), " to open"))));
  document.body.append(layer);
  input.focus();

  let entries = staticEntries();
  let shown = [];
  let highlighted = 0;
  dynamicEntries().then((more) => {
    entries = [...staticEntries(), ...more];
    render();
  });

  const close = () => {
    if (!open) return;
    open = false;
    layer.remove();
    document.removeEventListener("keydown", onKey, true);
  };

  const run = (entry) => {
    close();
    sound.play("click");
    entry.run();
  };

  const mark = (index) => {
    highlighted = Math.max(0, Math.min(shown.length - 1, index));
    results.querySelectorAll(".item").forEach((row, rowIndex) => row.classList.toggle("hl", rowIndex === highlighted));
    const row = results.querySelectorAll(".item")[highlighted];
    if (row) row.scrollIntoView({ block: "nearest" });
  };

  function render() {
    const query = input.value.trim().toLowerCase();
    const tokens = query.split(/\s+/).filter(Boolean);
    shown = entries
      .map((entry) => ({ entry, value: score(entry, tokens) }))
      .filter((item) => item.value > 0)
      .sort((a, b) => b.value - a.value)
      .slice(0, 40)
      .map((item) => item.entry);
    const groups = ["Pages", "Actions", "Pilots", "Settings"];
    shown.sort((a, b) => groups.indexOf(a.group) - groups.indexOf(b.group));
    clear(results);
    if (!shown.length) {
      results.append(h("div.empty", { style: { padding: "34px" } }, h("p", `Nothing matches "${input.value}".`)));
      return;
    }
    let lastGroup = null;
    shown.forEach((entry, index) => {
      if (entry.group !== lastGroup) {
        results.append(h("div.group.eyebrow", entry.group));
        lastGroup = entry.group;
      }
      const glyph = h("div.ico");
      if (entry.image) {
        const img = h("img", { src: entry.image, alt: "" });
        img.addEventListener("error", () => img.replaceWith(icon(entry.fallbackIcon || "dots")));
        glyph.append(img);
      } else {
        glyph.append(icon(entry.icon));
      }
      const row = h("div.item", glyph,
        h("div.grow", h("b", highlight(entry.title, tokens[0] || "")), entry.sub ? h("small.ellipsis", entry.sub) : null),
        icon("chevronRight"));
      row.addEventListener("mouseenter", () => mark(index));
      row.addEventListener("click", () => run(entry));
      results.append(row);
    });
    mark(0);
  }

  const onKey = (event) => {
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); }
    else if (event.key === "ArrowDown") { event.preventDefault(); mark(highlighted + 1); }
    else if (event.key === "ArrowUp") { event.preventDefault(); mark(highlighted - 1); }
    else if (event.key === "Enter" && shown[highlighted]) { event.preventDefault(); run(shown[highlighted]); }
  };
  document.addEventListener("keydown", onKey, true);
  input.addEventListener("input", render);
  render();
}
