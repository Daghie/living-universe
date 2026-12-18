// Every entity mention on the page, and the one listener that opens them.
//
// A mention is markup carrying `data-ent="<type>:<id>"`; a view switch is
// markup carrying `data-go="<tab>"`. One document-level click listener reads
// both, so no view registers a handler for its links, and a mention painted by
// a five-second repaint works the moment it lands. The listener takes the
// innermost match, which is what lets a pilot row that opens the pilot hold a
// system cell that opens the system.

import { esc, secClass } from "./core.js";
import { formatRef, parseRef } from "./entityRouter.js";

// `label` is text and is escaped here. A caller with markup of its own passes
// `{ html }` instead. With no ID the mention is drawn as plain text: a link to
// an entity the server did not name is a link to nothing.
export function entLink(type, id, label, options = {}) {
  const inner = options.html !== undefined ? options.html : esc(label === undefined ? id : label);
  if (id === null || id === undefined || id === "" || id === 0) return inner;
  return '<span class="ent' + (options.className ? " " + options.className : "") +
    '" data-ent="' + esc(formatRef(type, id)) + '"' +
    (options.tab ? ' data-ent-tab="' + esc(options.tab) + '"' : "") +
    ' role="link" tabindex="0">' + inner + "</span>";
}

// A base has no ID of its own on the wire; it is one corporation's office at
// one station, so the pair is the ID.
export function baseID(stationID, corporationID) {
  const station = Number(stationID) || 0;
  const corp = Number(corporationID) || 0;
  return station && corp ? station + "-" + corp : "";
}

// core.js's systemText, with the name as a link. `{ id, name, security, region }`
// is the names.js shape every local read sends.
export function systemRef(system) {
  if (!system) return '<span class="muted">unknown</span>';
  const sec = system.security === null || system.security === undefined
    ? ""
    : ' <span class="' + secClass(system.security) + '">' + Number(system.security).toFixed(1) + "</span>";
  const region = system.region ? ' <span class="muted">- ' + esc(system.region) + "</span>" : "";
  return entLink("system", system.id, system.name || system.id) + sec + region;
}

export function goLink(tab, label) {
  return '<button type="button" class="golink" data-go="' + esc(tab) + '">' + esc(label) + "</button>";
}

function closestOf(target, selector) {
  return target && typeof target.closest === "function" ? target.closest(selector) : null;
}

// `open(type, id, tab)` and `go(tab)` are the inspector's and the shell's, and
// `sandbox(from)` opens the Sandbox slide-over from a `data-sandbox` action.
// Handed in rather than imported, so this module stays a leaf.
export function installLinks({ open, go, sandbox }) {
  const activate = (event) => {
    const mention = closestOf(event.target, "[data-ent]");
    if (mention) {
      const ref = parseRef(mention.dataset.ent);
      if (!ref.ok) return;
      if (typeof event.preventDefault === "function") event.preventDefault();
      // The mention's own text names the entity until its first read lands.
      open(ref.type, ref.id, mention.dataset.entTab || "", mention.textContent || "");
      return;
    }
    const action = closestOf(event.target, "[data-sandbox]");
    if (action && sandbox) {
      sandbox({
        via: action.dataset.sandbox,
        systemID: Number(action.dataset.sandboxSystem) || 0,
        place: action.dataset.sandboxPlace || "",
      });
      return;
    }
    const view = closestOf(event.target, "[data-go]");
    if (view) go(view.dataset.go);
  };
  document.addEventListener("click", activate);
  // A mention is focusable, so Enter on one has to do what a click does.
  document.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && closestOf(event.target, "[data-ent]")) activate(event);
  });
}
