// ---------- The Killmails list: the week's six dearest kills, then every kill in a sortable table ----------
// Markup only. The reads, the paging and the clicks are player.js's; sorting and searching happen on
// the server, over every kept kill and not just the page shown.

const esc = (value) => String(value ?? "").replace(/[&<>"']/g,
  (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const n = (value) => Math.max(0, Math.trunc(Number(value) || 0));
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October",
  "November", "December"];

export function fullIsk(value) {
  return Number(value || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + " ISK";
}

/** EVE time (UTC): { time: "09:41", day: "25 Dec 26", long: "09:41 25 December 2026" }. */
export function eveTime(ms) {
  const date = new Date(Number(ms) || 0);
  if (!ms || Number.isNaN(date.getTime())) return { time: "", day: "", long: "" };
  const two = (number) => String(number).padStart(2, "0");
  const time = two(date.getUTCHours()) + ":" + two(date.getUTCMinutes());
  const month = MONTHS[date.getUTCMonth()];
  return { time, day: `${date.getUTCDate()} ${month.slice(0, 3)} ${two(date.getUTCFullYear() % 100)}`,
    long: `${time} ${date.getUTCDate()} ${month} ${date.getUTCFullYear()}` };
}

export function secSpan(security) {
  if (security === null || security === undefined || !Number.isFinite(Number(security))) return "";
  const shown = Math.round(Number(security) * 10) / 10;
  const band = shown >= 0.5 ? "sec-hi" : shown > 0 ? "sec-lo" : "sec-null";
  return `<span class="${band}">${shown.toFixed(1)}</span>`;
}

// Where a row opens: a grid kill by its ID, an off-grid battle by its opaque ref.
export function killHash(row) {
  return row.kind === "offgrid" || (!n(row.killID) && row.ref) ? "killref=" + encodeURIComponent(String(row.ref || "")) : "kill=" + n(row.killID);
}

/** VK: a virtual (off-grid) kill. LU: no player on either side. Hovering says which. */
export function badges(row) {
  const virtual = row.virtual === true || row.kind === "offgrid";
  return (virtual ? '<span class="kbadge vk" title="Virtual">VK</span>' : "") +
    (row.luOnly ? '<span class="kbadge lu" title="LU vs LU">LU</span>' : "");
}

function named(owner) {
  if (!owner) return "";
  if (!owner.name && owner.side) return esc(owner.side);
  const group = owner.kind === "npc" ? "NPC" : owner.corporationName || owner.allianceName || "";
  return esc(owner.name || "Unknown") + (group ? ` <span class="muted">(${esc(group)})</span>` : "");
}

/** The six cards. `picture` draws the ship (art.js thumb), so this file needs no client art of its own. */
export function topKillsHtml(rows, picture = () => "") {
  if (!rows || !rows.length) return '<div class="empty">No kill in the last 7 days.</div>';
  return rows.map((row) => {
    const hash = esc(killHash(row));
    const victim = row.victim || {};
    return `<a class="kcard" href="#${hash}" data-kill="${hash}">` +
      `<span class="kcard-ship">${esc(victim.shipName || "")}</span>` +
      `<span class="kcard-art">${picture(victim.shipTypeID)}<span class="kbadges">${badges(row)}</span></span>` +
      `<span class="kcard-isk">${row.iskEstimate ? "&asymp; " : ""}${esc(fullIsk(row.iskLost))}</span>` +
      `<span class="kcard-who">${named(victim)}</span></a>`;
  }).join("");
}

export const KILL_COLUMNS = [["time", "Time"], ["ship", "Ship"], ["value", "Value (Dropped)"], ["location", "Location"],
  ["victim", "Victim"], ["final", "Final blow"], ["luvlu", "LU vs LU"], ["virtual", "Virtual"]];

// The final blow and how many more fought on that side; an off-grid battle also names its campaign.
function finalBlow(row) {
  const final = row.finalBlow;
  const pilots = n(row.attackerCount);
  const others = pilots > 1 ? ` <span class="muted">+${pilots - 1} more</span>` : "";
  const campaign = row.kind === "offgrid" && row.campaignName ? ` <span class="muted">${esc(row.campaignName)}</span>` : "";
  if (!final) return (pilots ? `<span class="muted">${pilots} pilot${pilots === 1 ? "" : "s"}</span>` : "") + campaign;
  // The draft has no column for the killer's ship, which the list showed before, so it stays here.
  return named(final) + (final.shipName ? ` <span class="muted">${esc(final.shipName)}</span>` : "") + others + campaign;
}

const EMPTY = {
  all: "No kills between players and LU pilots, and no LU virtual kills, in the kept window.",
  grid: "No kills between players and LU pilots in the kept window.",
  offgrid: "No virtual kill recorded yet. Only kills since this server started recording them are listed.",
};

/**
 * @param {object[]} rows  one page, already sorted by the server
 * @param {object} [view]  { nowMs, kind, sort, dir, searching, regionOf(systemName) }
 */
export function killTableHtml(rows, view = {}) {
  const { nowMs = Date.now(), kind = "all", sort = "time", dir = "desc", searching = false, regionOf = () => "" } = view;
  if (!rows.length) {
    return `<div class="empty">${searching ? "No kill matches the search." : EMPTY[kind] || EMPTY.all}</div>`;
  }
  const head = KILL_COLUMNS.map(([key, label]) => `<th><button type="button" data-ksort="${key}">${label}` +
    (key === sort ? `<span class="karrow">${dir === "asc" ? "&#9650;" : "&#9660;"}</span>` : "") + "</button></th>").join("");
  const yesNo = (value) => (value ? "Yes" : "No");
  const body = rows.map((row) => {
    const hash = esc(killHash(row));
    const when = eveTime(row.atMs);
    const age = Math.max(0, Math.round((nowMs - n(row.atMs)) / 60_000));
    const ago = age < 90 ? `${age} min ago` : age < 2880 ? `${Math.round(age / 60)} h ago` : `${Math.round(age / 1440)} d ago`;
    const place = [row.systemName || "", row.moonName || "", regionOf(row.systemName) ? regionOf(row.systemName) + " Region" : ""]
      .filter(Boolean).map(esc).join(" - ");
    const virtual = row.virtual === true || row.kind === "offgrid";
    return `<tr class="pick" data-kill="${hash}" tabindex="0">` +
      `<td title="${ago}">${when.time} <span class="muted">${when.day}</span></td>` +
      `<td class="ship"><a href="#${hash}" data-kill="${hash}">${esc(row.victim && row.victim.shipName || "")}</a></td>` +
      `<td>${row.iskEstimate ? '<span title="About: the ship and its fit at base prices">&asymp; </span>' : ""}${esc(fullIsk(row.iskLost))}` +
        ` <span class="kdrop">(${esc(fullIsk(row.droppedISK))})</span></td>` +
      `<td>${place} ${secSpan(row.security)}</td>` +
      `<td>${named(row.victim)}</td>` +
      `<td>${finalBlow(row)}</td>` +
      `<td>${yesNo(row.luOnly)}</td>` +
      `<td title="${virtual ? "Virtual kill" : "On grid"}">${yesNo(virtual)}</td></tr>`;
  }).join("");
  return `<table class="ktable"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}
