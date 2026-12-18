// Start-up checks (shown while the editor loads) and the first-run theme
// chooser.

import { h, sleep, plural, replace } from "./dom.js";
import { sound } from "./sound.js";
import { backdrop, resUrl, factionScene } from "./fx.js";

export const FACTIONS = [
  { id: "caldari", name: "Caldari State", logo: "res:/ui/texture/eveicon/faction_logos/caldari_logo_256px.png", ship: "res:/ui/texture/classes/characterselection/empireselection/ship_caldari.webm" },
  { id: "amarr", name: "Amarr Empire", logo: "res:/ui/texture/eveicon/faction_logos/amarr_logo_256px.png", ship: "res:/ui/texture/classes/characterselection/empireselection/ship_amarr.webm" },
  { id: "gallente", name: "Gallente Federation", logo: "res:/ui/texture/eveicon/faction_logos/gallente_logo_256px.png", ship: "res:/ui/texture/classes/characterselection/empireselection/ship_gallente.webm" },
  { id: "minmatar", name: "Minmatar Republic", logo: "res:/ui/texture/eveicon/faction_logos/minmatar_logo_256px.png", ship: "res:/ui/texture/classes/characterselection/empireselection/ship_minmatar.webm" },
];

const MODE_LABEL = {
  native: "Native install",
  docker: "Docker install",
  "docker-unreachable": "Docker is not running",
};

export function modeLabel(mode) {
  return MODE_LABEL[mode] || "Unknown install";
}

export function stateText(state) {
  return {
    online: "Online",
    starting: "Starting",
    unhealthy: "Unhealthy",
    offline: "Offline",
    unknown: "Unknown",
    ready: "Ready",
    missing: "Missing",
  }[state] || "Unknown";
}

// Runs the start-up checks while the real loads happen. `checks` is a list of
// { label, run } where run resolves to { text, tone }.
export async function runBoot(checks) {
  const host = document.querySelector(".boot");
  const list = h("div.boot-checks");
  const bar = h("div.boot-bar", h("i"));
  replace(host, h("div.boot-center",
    h("div.boot-word", h("b", "EVEJS"), h("span", "Config Editor")),
    bar,
    list));
  host.classList.add("on");
  sound.play("boot");

  for (let index = 0; index < checks.length; index++) {
    const check = checks[index];
    const state = h("span.state", "...");
    const line = h("div.boot-line", h("span.label", check.label), state);
    list.append(line);
    let outcome;
    try {
      outcome = await check.run();
    } catch (error) {
      outcome = { text: "Problem", tone: "bad" };
    }
    replace(state, outcome.text);
    state.className = `state ${outcome.tone || ""}`;
    bar.firstChild.style.width = `${((index + 1) / checks.length) * 100}%`;
  }
  await sleep(350);
}

export async function endBoot() {
  const host = document.querySelector(".boot");
  host.classList.add("leaving");
  await sleep(320);
  host.classList.remove("on", "leaving");
  replace(host);
}

export function bootChecks({ bootstrap, loadPilots }) {
  const status = bootstrap.status;
  return [
    {
      label: "Install",
      run: async () => ({ text: modeLabel(status.mode), tone: status.mode === "docker-unreachable" ? "warn" : "ok" }),
    },
    {
      label: "EVE client",
      run: async () => status.client.available
        ? { text: "Connected", tone: "ok" }
        : { text: status.client.configured ? "Not found" : "Not set", tone: "warn" },
    },
    {
      label: "Game database",
      run: async () => {
        if (status.database.state !== "ready") {
          return { text: status.database.state === "missing" ? "Not built yet" : "Unavailable", tone: "warn" };
        }
        const pilots = await loadPilots();
        return { text: plural(pilots.pilots.length, "pilot"), tone: "ok" };
      },
    },
    {
      label: "Game server",
      run: async () => ({ text: stateText(status.server.state), tone: status.server.state === "online" ? "ok" : "" }),
    },
    {
      label: "Market service",
      run: async () => ({ text: stateText(status.market.state), tone: status.market.state === "online" ? "ok" : "" }),
    },
  ];
}

// First-run theme chooser. Resolves with the chosen faction id.
export function chooseEmpire({ current = "caldari", clientAvailable = true } = {}) {
  return new Promise((resolve) => {
    const host = document.querySelector(".boot");
    const cards = h("div.empires");
    const confirmButton = h("button.btn.primary.xl", h("span", "Continue"));
    let chosen = current;

    const pick = (faction, card) => {
      chosen = faction.id;
      document.documentElement.dataset.faction = faction.id;
      backdrop.setScene(factionScene(faction.id));
      for (const other of cards.children) {
        other.classList.toggle("chosen", other === card);
        const video = other.querySelector("video");
        if (video && other !== card) video.pause();
      }
      sound.play("toggle", true);
    };

    for (const faction of FACTIONS) {
      const video = clientAvailable
        ? h("video", { muted: true, loop: true, playsInline: true, preload: "auto", src: `${resUrl(faction.ship)}#t=3` })
        : null;
      const card = h("button.empire", { type: "button", dataset: { faction: faction.id } },
        h("div.empire-art", video),
        h("div.empire-info",
          clientAvailable ? h("img.empire-logo", { src: resUrl(faction.logo), alt: "" }) : null,
          h("b", faction.name)));
      card.addEventListener("mouseenter", () => {
        if (video) video.play().catch(() => {});
      });
      card.addEventListener("mouseleave", () => {
        if (video && !card.classList.contains("chosen")) video.pause();
      });
      card.addEventListener("click", () => {
        pick(faction, card);
        if (video) video.play().catch(() => {});
      });
      if (faction.id === chosen) card.classList.add("chosen");
      cards.append(card);
    }

    confirmButton.addEventListener("click", async () => {
      sound.play("click");
      await endBoot();
      resolve(chosen);
    });

    replace(host, h("div.onboard",
      h("div.onboard-head",
        h("h1", "Choose a theme"),
        h("p", "Pick an empire for the editor's accent colour and artwork. It doesn't change anything in your game, and you can switch later in Preferences.")),
      cards,
      h("div.onboard-foot", confirmButton)));
    host.classList.add("on");
    const active = cards.querySelector(".chosen video");
    if (active) active.play().catch(() => {});
  });
}
