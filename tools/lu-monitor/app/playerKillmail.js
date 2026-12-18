// ---- One killmail, killboard style (b26 #532 K3) ----
// Opened from a row of the Killmails list (`#kill=<id>` in the address, so Back returns to the
// list). Left: the fit as square slots round the ship, then the victim and everyone involved. Right:
// the value split and the items by slot and hold, red where destroyed and green where they dropped.
// Nothing polls: one read when a killmail opens.

import { chrome, loadArt, thumb } from "./art.js";
import { badges, eveTime, fullIsk, secSpan } from "./playerKills.js";

const esc = (value) => String(value ?? "").replace(/[&<>"']/g,
  (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const n = (value) => Math.max(0, Math.trunc(Number(value) || 0));

// The racks round the ship: fitting key, the client's slot icon, what an empty square says.
const RACKS = [["high", "fitting/filtericonhighslot", "high slot"], ["med", "fitting/filtericonmediumslot", "mid slot"],
  ["low", "fitting/filtericonlowslot", "low slot"], ["rig", "fitting/filtericonrigslot", "rig slot"],
  ["subsystem", "", "subsystem slot"]];
const GROUP_LABEL = { high: "High slots", med: "Mid slots", low: "Low slots", rig: "Rigs" };

/** One square per slot the hull has: the module's icon over the slot's own, its name on hover. */
export function fitSlotsHtml(fitting) {
  if (!fitting) return "";
  return RACKS.map(([key, icon, empty]) => {
    const fitted = (fitting.slots || {})[key] || [];
    const spare = n((fitting.emptySlots || {})[key]);
    if (!fitted.length && !spare) return "";
    const back = icon ? chrome("kslot-back", icon) : "";
    const squares = fitted.map((module) => {
      const name = module.typeName + (module.chargeName ? " (" + module.chargeName + ")" : "");
      return `<span class="kslot ${module.dropped && !module.lost ? "dropped" : "destroyed"}" title="${esc(name)}">` +
        back + (thumb("kslot-item", "icon", module.typeID) || `<span class="kslot-text">${esc(module.typeName)}</span>`) + "</span>";
    }).join("") + Array.from({ length: spare }, () => `<span class="kslot vacant" title="Empty ${empty}">${back}</span>`).join("");
    return `<div class="krack ${key}" aria-label="${empty}s">${squares}</div>`;
  }).join("");
}

// The game's own placeholder, for anyone or anything with no picture.
const NO_PICTURE = "app/playerGuest.webp";

function picture(base, kind, id, size, className) {
  if (!base || !n(id)) return `<img class="${className}" src="${NO_PICTURE}" alt="">`;
  const path = kind === "characters" ? "portrait" : "logo";
  return `<img class="${className}" src="${esc(base)}${kind}/${n(id)}/${path}?size=${size}" alt="" loading="lazy" data-nopicture="${NO_PICTURE}">`;
}

const KIND_LABEL = { player: "", lu: "LU pilot", npc: "NPC" };

/** One person on the kill: portrait, name, corporation, alliance, ship; `side` is the damage column. */
function pilotHtml(owner, imageBase, side = "") {
  // A rat's portrait and logos are the placeholder.
  const base = owner.kind === "npc" ? "" : imageBase;
  const kind = KIND_LABEL[owner.kind] ? ` <span class="muted">(${KIND_LABEL[owner.kind]})</span>` : "";
  const groups = [["corporations", owner.corporationID, owner.corporationName],
    ["alliances", owner.allianceID, owner.allianceName]].filter((entry) => entry[2])
    .map(([type, id, name]) => `<div>${picture(base, type, id, 32, "klogo")}${esc(name)}</div>`).join("");
  const faction = owner.kind === "npc" && owner.factionName ? `<div>${esc(owner.factionName)}</div>` : "";
  const face = picture(base, "characters", owner.characterID, 64, "kface");
  return `<div class="kpilot">${face}<div class="kpilot-name"><b>${esc(owner.name || "Unknown")}</b>${kind}` +
    groups + faction + (owner.shipName ? `<div class="muted">${esc(owner.shipName)}</div>` : "") + "</div>" +
    (side ? `<div class="kdamage">${side}</div>` : "") + "</div>";
}

// `noDamage`: an off-grid battle has no weapon or damage record, so those are left out.
function involvedHtml(rows, base, noDamage) {
  if (!rows || !rows.length) return '<p class="notes">No attackers on record.</p>';
  return rows.map((row) => pilotHtml(row, base,
    (noDamage ? "" : `<span>Damage</span><span class="kdestroy">${n(row.damageDone).toLocaleString("en-US")} ` +
      `(${(Number(row.damagePercent) || 0).toFixed(1)}%)</span>`) +
    (row.finalBlow ? '<b class="kdestroy">Final blow</b>' : "") +
    (row.topDamage ? "<b>Top damage</b>" : "") +
    (!noDamage && row.weaponName ? `<span class="muted">${thumb("kmicon", "icon", row.weaponTypeID)}${esc(row.weaponName)}</span>` : ""))).join("");
}

function itemRows(items, nested = false) {
  return items.map((item) => {
    const line = (quantity, className) => (quantity ? `<tr class="${className}${nested ? " nested" : ""}">` +
      `<td>${thumb("kmicon", "icon", item.typeID)}${esc(item.typeName || ("Type " + item.typeID))}</td>` +
      `<td class="num">${n(quantity).toLocaleString("en-US")}</td>` +
      `<td>${esc(fullIsk(item.unitValue * quantity))}</td></tr>` : "");
    return line(item.qtyDestroyed, "kmdestroyed") + line(item.qtyDropped, "kmdropped") + itemRows(item.contents || [], true);
  }).join("");
}

function groupHtml(group) {
  return `<section class="kgroup"><h4>${esc(GROUP_LABEL[group.key] || group.label)}</h4><table>` +
    '<thead><tr><th>Item Name</th><th class="num">Quantity</th><th>Value</th></tr></thead>' +
    `<tbody>${itemRows(group.items || [])}</tbody></table></section>`;
}

/** The whole killmail page for one answer of api/player/killmail. */
export function killmailHtml(answer) {
  if (!answer) return '<p class="notes">Reading the killmail...</p>';
  if (answer.online === false || answer.error) {
    return `<p class="bad">${esc(answer.message || answer.error || "The server is not running.")}</p>`;
  }
  if (answer.available !== true) return `<p class="bad">${esc(answer.reason || "This killmail is not available.")}</p>`;
  const victim = answer.victim || {};
  const values = answer.values || {};
  const base = String(answer.imageBase || "");
  // An off-grid battle is drawn like any killmail and says what differs: no damage record, nothing
  // dropped, values about.
  const offgrid = answer.source === "offgrid";
  const noDamage = answer.noDamageRecord === true || offgrid;
  const about = values.estimate ? "&asymp; " : "";
  const value = (amount) => about + esc(fullIsk(amount));
  const share = (amount) => (Number(values.total) > 0 ? (Number(amount) || 0) / Number(values.total) * 100 : 0).toFixed(1) + "%";
  const groups = [...(answer.slots || []), ...(answer.holds || [])];
  const owner = esc(victim.name || "Unknown");
  return '<div class="killmail">' +
    '<p><a href="#" data-killback="1" class="btn small">&larr; Back to the list</a></p>' +
    `<h2 class="kmtitle">${owner}'s ${esc(victim.shipName || "ship")}</h2>` +
    `<div class="kmwhen">Destroyed on: ${esc(eveTime(answer.atMs).long)} &middot; ${esc(answer.systemName || "")} ${secSpan(answer.security)}` +
      (answer.campaignName ? ` &middot; ${esc(answer.campaignName)}` : "") +
      ` &middot; ${offgrid ? "Virtual kill" : "On grid"}</div>` +
    (offgrid ? '<p class="callout">Virtual kill between LU pilots, settled away from any player. ' +
      "Damage and drops are not simulated for virtual kills: the whole fit was lost, and values are base prices." +
      (answer.trimmed ? " This fit was shortened when it was recorded." : "") + "</p>" : "") +
    '<div class="kmcols"><div class="kmleft">' +
      '<h3>Fittings</h3><div class="kbox kfit">' + fitSlotsHtml(answer.fitting) +
        `<div class="kfit-ship">${thumb("kship", "render", victim.shipTypeID)}<span class="kbadges">` +
        badges({ kind: answer.source, luOnly: [victim, ...(answer.attackers || [])].every((row) => row.kind !== "player") }) +
        "</span></div></div>" +
      '<h3>Stats</h3><div class="kbox"><h4>Victim</h4>' +
        pilotHtml(victim, base, noDamage ? "" : `<span>Damage taken</span><span class="kdestroy">${n(victim.damageTaken).toLocaleString("en-US")}</span>`) +
        `<h4>Involved (${n(answer.attackerCount)})</h4>` +
        (n(answer.attackersShown) && n(answer.attackersShown) < n(answer.attackerCount)
          ? `<p class="notes">Showing ${n(answer.attackersShown)} of ${n(answer.attackerCount)} pilots.</p>` : "") +
        involvedHtml(answer.attackers, base, noDamage) +
      "</div></div>" +
    '<div class="kmright"><h3>Item(s)</h3><div class="kbox">' +
      `<div class="ktotals"><span>Total Value: ${value(values.total)}</span>` +
        `<span class="kdestroy">Destroyed: ${value(values.destroyed)} (${share(values.destroyed)})</span>` +
        `<span class="kdrop">Dropped: ${value(values.dropped)} (${share(values.dropped)})</span></div>` +
      `<div class="notes">Ship: ${value(values.hull)}. Values are base prices.</div>` +
      groups.map(groupHtml).join("") +
    "</div></div></div></div>";
}

/** The killmail an address names: "kill=123" (grid), "killref=<ref>" (off-grid battle), or "". */
export function killKeyFromHash(hash) {
  const text = String(hash || "");
  const ref = /(?:^#|&)killref=([^&]+)/.exec(text);
  if (ref) return "killref=" + ref[1];
  const id = killIDFromHash(text);
  return id ? "kill=" + id : "";
}

/** The kill an address names (`#kill=123`), or 0. */
export function killIDFromHash(hash) {
  const match = /(?:^#|&)kill=(\d+)/.exec(String(hash || ""));
  return match ? n(match[1]) : 0;
}

let artLoading = null;

/** Reads and draws one killmail into `node`; art first, so the ring can use icons. */
export async function showKillmail(node, key, { readJson }) {
  if (!node) return;
  node.innerHTML = killmailHtml(null);
  if (!artLoading) artLoading = loadArt().catch(() => null);
  let answer;
  try {
    // "killref=<ref>" opens an off-grid battle (the ref stays URL-encoded); "kill=<id>" or a number a grid kill.
    const text = String(key ?? "");
    const ref = /^killref=(.+)$/.exec(text);
    let refText = null;
    // A hand-edited address can hold a broken ref; say so rather than blaming the server (b29 review).
    if (ref) { try { refText = decodeURIComponent(ref[1]); } catch (_error) { refText = null; } }
    if (ref && refText === null) {
      node.innerHTML = killmailHtml({ ok: true, available: false, reason: "This killmail link is not valid." });
      return;
    }
    const url = ref ? "api/player/killmail?ref=" + encodeURIComponent(refText)
      : "api/player/killmail?id=" + n(text.replace(/^kill=/, ""));
    const [{ body }] = await Promise.all([readJson(url), artLoading]);
    answer = body;
  } catch (error) {
    answer = { online: false, error: "Cannot reach the panel server: " + error.message };
  }
  node.innerHTML = killmailHtml(answer);
}

