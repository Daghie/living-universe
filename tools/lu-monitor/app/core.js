// The helpers every tab draws with, and the clock all of them read.
//
// Nothing here knows which tab it is on. A function that names a section's DOM
// node belongs in that section's module, not in this one.

// panel.js substitutes __POLL_MS__ into <html data-poll-ms>; an unsubstituted
// token is NaN and falls back to the same default the server uses. It is read
// off the document rather than off the script tag because `currentScript` is
// null inside a module.
export const POLL_MS = Number(document.documentElement.dataset.pollMs) || 5000;

// Offset between this browser's clock and the server's, so countdowns tick
// smoothly between polls instead of jumping.
//
// These three are `export let`, which every other module sees as a live binding
// -- a read always gets the current value. Only this module may assign them, so
// the three writers below are the whole surface: a tab that tried to set the
// clock directly is a SyntaxError rather than a second source of truth.
export let clockSkewMs = 0;
export let lastGoodAtMs = 0;
export let latest = null;

// A poll that came back. `serverNowMs` is the server's own clock reading from
// the same answer, where the answer carried one.
export function markGood(serverNowMs) {
  if (serverNowMs && Number.isFinite(serverNowMs)) {
    clockSkewMs = serverNowMs - Date.now();
  }
  lastGoodAtMs = Date.now();
}

export function setLatest(panel) {
  latest = panel;
}

export const el = (id) => document.getElementById(id);

// The last good answer per URL, and when it landed. The watchlist and the palette
// read what the open workspace already fetched rather than asking again, which is
// what holds them to at most one request per route per poll. A read that could
// not be drawn -- the bridge down, the server with nothing -- is never noted.
const recentReads = new Map();

export function noteRead(url, answer) {
  if (!answer || typeof answer !== "object" || answer.online === false || answer.available === false) return;
  recentReads.set(String(url), { answer, atMs: Date.now() });
}

// `maxAgeMs` of Infinity is "the last one, however old" -- for a search box,
// never for a chip that says what is happening now.
export function recentRead(url, maxAgeMs) {
  const read = recentReads.get(String(url));
  return read && Date.now() - read.atMs <= maxAgeMs ? read.answer : null;
}

// Repaint a section without punishing whoever is typing in it.
//
// The polls redraw these sections whole every few seconds, and innerHTML
// replaces every node inside them -- including the field holding focus, which
// is how a clicked-in box deselects itself moments later and a half-typed
// search goes blank. A repaint whose markup did not change is skipped outright.
//
// One that did change and would destroy a *text* field the caret is in does not
// happen at all: it is held off until the field is left. Saving the value and
// re-focusing a fresh node afterwards -- which this used to do -- is not enough,
// because `<input type="number">` refuses selectionStart, so the caret could
// only ever be put back at the end of the box. Typing "150" into the middle of a
// number every five seconds was the bug that survived.
//
// A held-off section is *re-rendered* when the field is left, never replayed:
// the markup that was refused is already stale by then, because the typing that
// refused it is what changed the state it was built from. Replaying it puts the
// old number back in the box.
//
// A `<select>` has no caret to lose, so it is still carried across rather than
// held: picking a pilot has to redraw the section it belongs to at once.
//
// A repaint must not replace a button between press and release either, or the
// click never happens: after using a slider or a number box, pressing Apply
// takes focus off the field, which used to repaint the section right there.
// Only a button holds: a dropdown closed by Escape or the keyboard sends no
// release, so holding for it would freeze its section until the next click.
const heldPaints = new Set();
let pressed = null;

function paintHolds(node) {
  if (pressed && node.contains(pressed)) return true;
  const active = document.activeElement;
  return !!(active && node.contains(active) &&
    (active.tagName === "INPUT" || active.tagName === "TEXTAREA"));
}

// While a section is held its buttons still follow the model, so an Apply that
// the edit in the field just enabled can be pressed the first time. Only buttons
// that are otherwise identical are touched.
function syncHeldButtons(node, html) {
  const template = document.createElement("template");
  template.innerHTML = html;
  if (!template.content || !node.querySelectorAll) return;
  const live = node.querySelectorAll("button");
  const fresh = template.content.querySelectorAll("button");
  if (live.length !== fresh.length) return;
  const bare = (button) => {
    const copy = button.cloneNode(true);
    copy.removeAttribute("disabled");
    return copy.outerHTML;
  };
  live.forEach((button, i) => {
    if (bare(button) === bare(fresh[i])) button.disabled = fresh[i].disabled;
  });
}

// `rerender` is the section's own render function, called when the caret leaves.
// Without one the section simply catches up on the next poll.
export function paint(node, html, rerender) {
  if (rerender) node.__rerender = rerender;
  if (node.__painted === html) {
    // Back to what is on screen: a button enabled while held goes off again.
    if (heldPaints.has(node)) syncHeldButtons(node, html);
    return;
  }
  if (paintHolds(node)) {
    heldPaints.add(node);
    syncHeldButtons(node, html);
    return;
  }
  heldPaints.delete(node);
  node.__painted = html;
  const active = document.activeElement;
  const held = active && node.contains(active) && active.id && active.tagName === "SELECT";
  const value = held ? active.value : null;
  node.innerHTML = html;
  if (!held) return;
  const again = el(active.id);
  if (!again) return;
  again.value = value;
  again.focus();
}

// Leaving a field lets its section catch up. The blur fires before focus lands
// on whatever is next, so this waits a turn: tabbing from one box straight into
// another must not repaint between the two.
export function flushHeldPaints() {
  for (const node of Array.from(heldPaints)) {
    if (paintHolds(node)) continue;
    heldPaints.delete(node);
    if (typeof node.__rerender === "function") node.__rerender();
  }
}

document.addEventListener("focusout", () => setTimeout(flushHeldPaints, 0));
document.addEventListener("pointerdown", (event) => {
  const at = event.target;
  pressed = at && at.closest ? at.closest("button") : at;
}, true);
// The click is dispatched in the same turn as the release, so the flush waits one.
for (const type of ["pointerup", "pointercancel", "contextmenu"]) {
  document.addEventListener(type, () => { pressed = null; setTimeout(flushHeldPaints, 0); }, true);
}

export function iskShort(value) {
  const n = Number(value) || 0;
  const abs = Math.abs(n);
  if (abs >= 1e12) return (n / 1e12).toFixed(2) + "T";
  if (abs >= 1e9) return (n / 1e9).toFixed(2) + "B";
  if (abs >= 1e6) return (n / 1e6).toFixed(1) + "M";
  if (abs >= 1e3) return (n / 1e3).toFixed(0) + "K";
  return n.toFixed(0);
}

export function m3(value) {
  const n = Number(value) || 0;
  return n.toLocaleString(undefined, { maximumFractionDigits: 0 }) + " m3";
}

export function duration(ms) {
  if (ms === null || ms === undefined) return "--";
  const negative = ms < 0;
  let seconds = Math.floor(Math.abs(ms) / 1000);
  const days = Math.floor(seconds / 86400); seconds -= days * 86400;
  const hours = Math.floor(seconds / 3600); seconds -= hours * 3600;
  const minutes = Math.floor(seconds / 60); seconds -= minutes * 60;
  const pad = (n) => String(n).padStart(2, "0");
  const text = days > 0
    ? days + "d " + pad(hours) + ":" + pad(minutes) + ":" + pad(seconds)
    : pad(hours) + ":" + pad(minutes) + ":" + pad(seconds);
  return negative ? "-" + text : text;
}

// The panel's one security-band derivation. The server's is
// server/src/space/securityBands.js; this is its client mirror, and 0.45 is now stated once on
// each side rather than in five places on this one. The panel loads its own starmap, so it
// still derives; the day /api/map ships a resolved band, this is the only place to change.
export const HIGHSEC_MINIMUM_SECURITY = 0.45;

// 0 highsec, 1 lowsec, 2 nullsec -- the index the map palettes are ordered by.
export function securityBandIndex(security) {
  if (security >= HIGHSEC_MINIMUM_SECURITY) return 0;
  return security > 0 ? 1 : 2;
}

export function isLowsecSecurity(security) {
  return securityBandIndex(security) === 1;
}

export function secClass(security) {
  if (security === null || security === undefined) return "";
  return ["sec-hi", "sec-lo", "sec-null"][securityBandIndex(security)];
}

export function esc(value) {
  return String(value === null || value === undefined ? "" : value)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function systemText(system) {
  if (!system) return '<span class="muted">unknown</span>';
  const sec = system.security === null || system.security === undefined
    ? ""
    : ' <span class="' + secClass(system.security) + '">' + system.security.toFixed(1) + "</span>";
  const region = system.region ? ' <span class="muted">- ' + esc(system.region) + "</span>" : "";
  return esc(system.name) + sec + region;
}

// One totals tile. The Universe tab defined this and the Industry tab reached
// across for it; it belongs to neither, so it lives here.
export function tile(key, value, note, tone) {
  return '<div class="tot"><div class="k">' + esc(key) + '</div><div class="v' +
    (tone ? " " + tone : "") + '">' + value + '</div><div class="n">' +
    (note || "") + "</div></div>";
}

