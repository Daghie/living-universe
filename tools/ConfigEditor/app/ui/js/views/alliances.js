// Alliances: every alliance with its logo. Drop a PNG on one to replace it;
// the image server serves the new logo straight away.

import { h, clear, replace, fmt, debounce, highlight } from "../dom.js";
import { icon } from "../icons.js";
import { api } from "../api.js";
import { toast, confirm, showError, modal, searchInput, empty, stepper, field } from "../ui.js";

export function createView({ setTitle }) {
  let root;
  let data = null;
  let query = "";
  let grid;
  let summary;
  const stamp = new Map();

  const logoUrl = (id) => `/img/alliance/${id}?t=${stamp.get(String(id)) || 0}`;

  async function load() {
    try {
      data = await api.get("/api/alliances");
      render();
    } catch (error) {
      replace(grid, h("div.panel", empty("alert", "Alliances could not load", error.hint || error.message)));
    }
  }

  function render() {
    const alliances = data.alliances.filter((alliance) => {
      const hay = `${alliance.allianceName} ${alliance.shortName} ${alliance.allianceID}`.toLowerCase();
      return !query || hay.includes(query.toLowerCase());
    });
    const custom = data.alliances.filter((alliance) => alliance.hasLogo).length;
    replace(summary,
      h("span.chip", icon("alliance"), `${fmt(data.alliances.length)} alliances`),
      h("span.chip.accent", icon("image"), `${fmt(custom)} with a custom logo`));
    clear(grid);
    if (!alliances.length) {
      grid.append(h("div.panel", empty("alliance", data.alliances.length ? "No alliances match" : "No alliances yet",
        data.alliances.length ? "Try another name, ticker or ID." : "Alliances founded in game show up here. You can still upload a logo for any alliance ID with the button above.")));
      return;
    }
    for (const alliance of alliances) {
      const card = h("button.alliance-card.card-hover", { type: "button" },
        h("div.alliance-logo", h("img", { src: logoUrl(alliance.allianceID), alt: "", loading: "lazy" })),
        h("div.alliance-body",
          h("b.ellipsis", highlight(alliance.allianceName || "Unknown alliance", query)),
          h("span", alliance.shortName ? `[${alliance.shortName}] · ${alliance.allianceID}` : String(alliance.allianceID)),
          h(`span.chip${alliance.hasLogo ? ".ok" : ""}`, alliance.hasLogo ? `Custom logo · ${alliance.sizes.length} sizes` : "Default logo")));
      card.addEventListener("click", () => openAlliance(alliance));
      dropTarget(card, (file) => upload(alliance.allianceID, file));
      grid.append(card);
    }
  }

  function dropTarget(node, onfile) {
    node.addEventListener("dragover", (event) => {
      event.preventDefault();
      node.classList.add("over");
    });
    node.addEventListener("dragleave", () => node.classList.remove("over"));
    node.addEventListener("drop", (event) => {
      event.preventDefault();
      node.classList.remove("over");
      const file = event.dataTransfer.files && event.dataTransfer.files[0];
      if (file) onfile(file);
    });
  }

  function readPng(file) {
    return new Promise((resolve, reject) => {
      if (!/\.png$/i.test(file.name) && file.type !== "image/png") {
        reject(new Error("Alliance logos must be PNG images. Save your image as .png and try again."));
        return;
      }
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(",")[1]);
      reader.onerror = () => reject(new Error("That file could not be read."));
      reader.readAsDataURL(file);
    });
  }

  async function upload(allianceID, file) {
    try {
      const pngBase64 = await readPng(file);
      const result = await api.post(`/api/alliances/${allianceID}/logo`, { pngBase64 });
      stamp.set(String(allianceID), Date.now());
      toast("Logo updated", `Alliance ${allianceID} now uses your image${result.sizes ? ` at ${result.sizes.length} sizes` : ""}. Players see it next time it loads.`, "ok");
      await load();
      return true;
    } catch (error) {
      showError(error, "The logo was not uploaded");
      return false;
    }
  }

  function pickFile(onfile) {
    const input = h("input", { type: "file", accept: "image/png" });
    input.addEventListener("change", () => input.files[0] && onfile(input.files[0]));
    input.click();
  }

  function openAlliance(alliance) {
    const preview = h("img.alliance-preview", { src: logoUrl(alliance.allianceID), alt: "" });
    const zone = h("div.dropzone", icon("upload"), h("b", "Drop a PNG here"), h("span", "or click to choose a file. Square images work best (512 × 512 or larger)."));
    zone.addEventListener("click", () => pickFile(async (file) => {
      if (await upload(alliance.allianceID, file)) dialog.close();
    }));
    dropTarget(zone, async (file) => {
      if (await upload(alliance.allianceID, file)) dialog.close();
    });
    const dialog = modal({
      title: alliance.allianceName || `Alliance ${alliance.allianceID}`,
      size: "wide",
      text: alliance.shortName ? `[${alliance.shortName}] · ID ${alliance.allianceID}` : `ID ${alliance.allianceID}`,
      body: h("div.alliance-detail",
        h("div.alliance-stage", preview, h("span.chip", alliance.hasLogo ? `Custom · ${alliance.sizes.join(", ")} px` : "Default logo")),
        zone),
      actions: alliance.hasLogo
        ? [{ label: "Use the default logo", kind: "subtle-danger", icon: "trash", run: () => removeLogo(alliance) }, { label: "Done", kind: "primary" }]
        : [{ label: "Done", kind: "primary" }],
    });
  }

  async function removeLogo(alliance) {
    const ok = await confirm({ title: "Remove the custom logo?", text: "The alliance goes back to the default logo.", confirmLabel: "Remove logo", danger: true });
    if (!ok) return false;
    try {
      await api.del(`/api/alliances/${alliance.allianceID}/logo`);
      stamp.set(String(alliance.allianceID), Date.now());
      toast("Logo removed", "The default logo is back.", "ok");
      await load();
      return true;
    } catch (error) {
      showError(error, "The logo was not removed");
      return false;
    }
  }

  function uploadById() {
    let allianceID = 99000000;
    modal({
      title: "Upload a logo by ID",
      text: "For an alliance that isn't listed yet. Alliance IDs usually start at 99000000.",
      body: field("Alliance ID", stepper({ value: allianceID, min: 1, integer: true, onchange: (value) => { allianceID = value; } })),
      actions: [
        { label: "Cancel", kind: "ghost" },
        { label: "Choose PNG", kind: "primary", icon: "image", run: () => { pickFile((file) => upload(allianceID, file)); } },
      ],
    });
  }

  return {
    scene: "alliances",
    async mount(node) {
      root = node;
      setTitle("Alliances", "Logos");
      grid = h("div.alliance-grid.stagger");
      summary = h("div.row.wrap");
      root.append(h("div.alliances",
        h("div.panel.alliance-hero",
          h("div.grow",
            h("h2", "Alliance logos"),
            h("p.muted", "Drop a PNG onto an alliance to make it their logo. Players see it without a server restart."),
            summary),
          h("div.col", { style: { alignItems: "flex-end" } },
            h("button.btn.primary", { onclick: uploadById }, icon("upload"), h("span", "Upload by ID")),
            h("div", { style: { width: "300px" } }, searchInput({ placeholder: "Find an alliance", oninput: debounce((text) => { query = text; if (data) render(); }, 80) })))),
        grid));
      grid.append(...[1, 2, 3, 4].map(() => h("div.skeleton", { style: { height: "250px" } })));
      await load();
    },
    unmount() {},
  };
}
