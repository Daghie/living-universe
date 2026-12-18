// ---- Battles ----
// Every fight the server has a record of, and what each side lost in it. The
// Conflict workspace lists them; a battle opens in the inspector as a report,
// two sides of pilots, the way a killboard draws one.
//
// Two sources, one list. A battle on grid is the killmails one system wrote with
// no gap longer than ten minutes between them: the killmail table is kept, so
// these outlive a restart, and each carries fit value and damage. A battle off
// grid is one encounter the scheduler resolved without hulls, from the loss
// log: hull value only, no damage, and kept 500 losses for 30 days.
//
// Sides are the bridge's reading of who shot whom. A group can be moved to the
// other side here; every total is recomputed from the groups the report
// carries, so a move costs no request and is not saved.

import { clockSkewMs, duration, el, esc, iskShort, paint } from "./core.js";
import { entLink } from "./links.js";
import { itemCell, secCell } from "./economy.js";

export let battlesData = null;     // the last good /api/battles
export const battleFilter = { kind: "all", min: 2, text: "" };
let battleProblem = "";
// battleID -> Map(groupKey -> side), the operator's moves. Page memory only.
const moves = new Map();

const num = (value) => Number(value || 0).toLocaleString();
const nowServerMs = () => Date.now() + clockSkewMs;
const pct = (part, whole) => (whole > 0 ? (part * 100 / whole).toFixed(1) + "%" : "--");
const SIDE_NAMES = ["Side A", "Side B"];

function emptyRow(columns, text) {
  return '<tr class="empty"><td colspan="' + columns + '">' + esc(text) + "</td></tr>";
}

function groupLink(group) {
  if (group.corporationID) return entLink("corp", group.corporationID, group.name);
  if (group.factionID) return entLink("faction", group.factionID, group.name);
  return esc(group.name);
}

function kindBadge(battle) {
  return battle.kind === "grid"
    ? '<span class="badge b-hostile" title="Killmails from a real grid">on grid</span>'
    : '<span class="badge b-hold" title="An encounter the scheduler resolved without hulls">off grid</span>';
}

function whatLabel(battle) {
  return battle.campaignName || [battle.battleClass, String(battle.encounterKind || "").replace(/_/g, " ")]
    .filter(Boolean).join(" · ");
}

// ---- the list ----

export function filterBattles(rows) {
  const text = battleFilter.text.trim().toLowerCase();
  return rows.filter((battle) => (
    (battleFilter.kind === "all" || battle.kind === battleFilter.kind) &&
    battle.shipsLost >= battleFilter.min &&
    (!text || [battle.systemName, whatLabel(battle), ...battle.sides.flatMap((side) => side.names)]
      .some((field) => String(field || "").toLowerCase().includes(text)))
  ));
}

function sideCell(side) {
  return '<div class="bside"><span class="nm">' + esc(side.names.join(", ") || "nobody named") +
    (side.groups.length > side.names.length
      ? ' <span class="muted">+' + (side.groups.length - side.names.length) + "</span>" : "") +
    '</span><span class="sub">' + num(side.shipsLost) + " lost &middot; " +
    (side.iskLost ? iskShort(side.iskLost) : "0") + "</span></div>";
}

function battleRow(battle) {
  const now = nowServerMs();
  const where = battle.systemName
    ? entLink("system", battle.systemID, battle.systemName)
    : battle.systemID ? "system " + battle.systemID : '<span class="muted">unknown</span>';
  const what = whatLabel(battle);
  return "<tr>" +
    '<td class="when" title="' + new Date(battle.startMs).toISOString() + '">' +
      esc(duration(now - battle.endMs)) + " ago" +
      '<div class="sub muted">lasted ' + esc(duration(Math.max(0, battle.endMs - battle.startMs))) + "</div></td>" +
    "<td>" + where + "</td>" +
    '<td class="num">' + secCell(battle.security) + "</td>" +
    "<td>" + kindBadge(battle) + (what ? ' <span class="indwho">' + esc(what) + "</span>" : "") + "</td>" +
    "<td>" + sideCell(battle.sides[0]) + "</td>" +
    "<td>" + sideCell(battle.sides[1]) + "</td>" +
    '<td class="num">' + num(battle.shipsLost) + "</td>" +
    '<td class="num">' + (battle.iskLost ? iskShort(battle.iskLost) : "0") +
      (battle.valueBasis === "hull" ? ' <span class="muted" title="Hull base price: nothing else about these ships exists">hull</span>' : "") +
      "</td>" +
    "<td>" + entLink("battle", battle.battleID, "Report") + "</td>" +
    "</tr>";
}

function battlesBar(answer) {
  const select = (id, label, options, value) =>
    '<select id="' + id + '" class="sel" aria-label="' + esc(label) + '">' +
    options.map((option) => '<option value="' + esc(option.value) + '"' +
      (String(option.value) === String(value) ? " selected" : "") + ">" + esc(option.label) + "</option>").join("") +
    "</select>";
  return '<span class="gear" title="Filters apply to the list below">&#9881;</span>' +
    select("battlekind", "Kind", [
      { value: "all", label: "Every battle (" + num(answer.total) + ")" },
      { value: "grid", label: "On grid" },
      { value: "offgrid", label: "Off grid" },
    ], battleFilter.kind) +
    select("battlemin", "Size", [1, 2, 5, 10, 25, 100].map((value) => ({
      value, label: value === 1 ? "Any size" : value + "+ ships lost",
    })), battleFilter.min) +
    '<span class="filter"><input type="search" id="battleq" value="' + esc(battleFilter.text) +
    '" placeholder="Filter" autocomplete="off" spellcheck="false" aria-label="Filter the battles"></span>';
}

function sourcesNote(answer) {
  const sources = answer.sources || {};
  const grid = sources.grid || {};
  const offgrid = sources.offgrid || {};
  const parts = [];
  parts.push(grid.available
    ? "On grid: " + num(grid.kept) + " killmails from the last " +
      Math.round((grid.retentionMs || 0) / 86400000) + " days, a battle per system with no gap over " +
      duration(grid.gapMs || 0) + "."
    : "On grid: " + (grid.reason || "not read."));
  parts.push(offgrid.available
    ? "Off grid: the loss log's encounters, valued at hull price."
    : "Off grid: " + (offgrid.reason || "not read."));
  return '<div class="note">' + esc(parts.join(" ")) + "</div>";
}

export function renderBattles() {
  const message = el("battlemessage");
  if (!battlesData) {
    paint(el("battlebar"), "");
    paint(el("battletable"), "");
    paint(message, battleProblem ? '<div class="errbox">' + esc(battleProblem) + "</div>"
      : '<div class="empty">Reading the battles…</div>');
    return;
  }
  const answer = battlesData;
  if (answer.available === false) {
    paint(el("battlebar"), "");
    paint(el("battletable"), "");
    paint(message, '<div class="empty">' + esc((answer.sources && answer.sources.grid && answer.sources.grid.reason) ||
      answer.reason || "The server has no battles to report.") + "</div>");
    return;
  }
  const rows = filterBattles(answer.battles || []);
  paint(message, battleProblem ? '<div class="errbox">' + esc(battleProblem) + " Showing the last read.</div>" : "");
  paint(el("battlebar"), battlesBar(answer), renderBattles);
  paint(el("battletable"),
    '<table class="rtable dense"><thead><tr><th>When</th><th>Where</th><th class="num">Sec</th>' +
    "<th>What</th><th>Side A</th><th>Side B</th><th class=\"num\">Ships lost</th>" +
    '<th class="num">ISK lost</th><th></th></tr></thead><tbody>' +
    (rows.length
      ? rows.map(battleRow).join("")
      : emptyRow(9, (answer.battles || []).length ? "No battle matches that." : "No battle on record yet.")) +
    "</tbody></table>" +
    ((answer.battles || []).length < answer.total
      ? '<div class="note">' + num((answer.battles || []).length) + " newest of " + num(answer.total) + "</div>"
      : "") + sourcesNote(answer), renderBattles);
}

// Answers whether it read, for the workspace's source line.
export async function pollBattles() {
  try {
    // The filter's size is applied here too, so a list of five hundred one-kill
    // skirmishes does not crowd out the fights worth reading.
    const response = await fetch("api/battles?limit=200&minLosses=" + Math.max(1, battleFilter.min),
      { cache: "no-store" });
    if (!response.ok) throw new Error("HTTP " + response.status);
    const answer = await response.json();
    if (answer && answer.online === false) {
      battleProblem = "The bridge is down: " + (answer.error || "the server is not running") + ".";
      renderBattles();
      return false;
    }
    battlesData = answer;
    battleProblem = "";
  } catch (error) {
    battleProblem = "Cannot reach the panel server: " + error.message + ".";
    renderBattles();
    return false;
  }
  renderBattles();
  return true;
}

const FILTER_FIELDS = { battleq: "text", battlekind: "kind", battlemin: "min" };

// "read" when the change needs a new answer, "render" when the one held will do.
export function battleFilterChanged(id, value) {
  const field = FILTER_FIELDS[id];
  if (!field) return "";
  battleFilter[field] = field === "min" ? Math.max(1, Number(value) || 1) : value;
  renderBattles();
  return field === "min" ? "read" : "render";
}

// ---- the report ----

export function sideOf(battleID, group) {
  const moved = moves.get(battleID);
  return moved && moved.has(group.key) ? moved.get(group.key) : group.side;
}

export function moveBattleGroup(battleID, groupKey, groups) {
  const group = (groups || []).find((entry) => entry.key === groupKey);
  if (!group) return;
  if (!moves.has(battleID)) moves.set(battleID, new Map());
  const next = 1 - sideOf(battleID, group);
  if (next === group.side) moves.get(battleID).delete(groupKey);
  else moves.get(battleID).set(groupKey, next);
}

export function resetBattleSides(battleID) {
  moves.delete(battleID);
}

export function battleMoved(battleID) {
  const moved = moves.get(battleID);
  return Boolean(moved && moved.size);
}

/** Both sides' totals from the groups, with the operator's moves applied. */
export function battleSides(battle) {
  const sides = [0, 1].map((side) => ({ side, groups: [], pilots: [], shipsLost: 0, iskLost: 0,
    damageDone: 0, damageKnown: true }));
  const bySide = new Map();
  for (const group of battle.groups || []) {
    const side = sides[sideOf(battle.battleID, group)];
    side.groups.push(group);
    side.shipsLost += group.shipsLost;
    side.iskLost += group.iskLost;
    if (group.damageDone === null || group.damageDone === undefined) side.damageKnown = false;
    else side.damageDone += group.damageDone;
    bySide.set(group.key, side);
  }
  for (const pilot of battle.pilots || []) {
    const side = bySide.get(pilot.group);
    if (side) side.pilots.push(pilot);
  }
  const total = sides[0].iskLost + sides[1].iskLost;
  for (const side of sides) {
    side.efficiency = total > 0 ? sides[1 - side.side].iskLost / total : null;
    side.groups.sort((left, right) => right.pilots - left.pilots || right.shipsLost - left.shipsLost);
    // Losses first, the biggest first, then whoever did the most damage: the
    // order a killboard reads in.
    side.pilots.sort((left, right) => (right.iskLost - left.iskLost) ||
      ((right.damageDone || 0) - (left.damageDone || 0)));
  }
  return sides;
}

function totalsMarkup(side) {
  const rows = [
    ["ISK lost", side.iskLost ? iskShort(side.iskLost) : "0"],
    ["Efficiency", side.efficiency === null ? "--" : (side.efficiency * 100).toFixed(1) + "%"],
    ["Ships lost", num(side.shipsLost)],
    ["Damage inflicted", side.damageKnown ? num(Math.round(side.damageDone)) : "unknown"],
  ];
  return '<dl class="brtot">' + rows.map(([key, value]) => "<dt>" + esc(key) + "</dt><dd>" + value + "</dd>").join("") +
    "</dl>";
}

function groupChips(side, battle) {
  return '<div class="brgroups">' + side.groups.map((group) =>
    '<span class="brgroup' + (sideOf(battle.battleID, group) !== group.side ? " moved" : "") + '">' +
    groupLink(group) + ' <span class="muted">' + num(group.pilots) + "</span>" +
    '<button type="button" class="golink" data-battle-move="' + esc(group.key) + '" title="Move to ' +
    esc(SIDE_NAMES[1 - side.side]) + '">' + (side.side === 0 ? "&rarr;" : "&larr;") + "</button></span>").join("") +
    "</div>";
}

function pilotRow(pilot, side, battle) {
  const name = pilot.name
    ? (pilot.actorID ? entLink("pilot", pilot.actorID, pilot.name, { tab: "fit" }) : esc(pilot.name))
    : pilot.anonymous
      ? '<span class="muted">' + (pilot.lost ? "no pilot on record" : "unnamed hulls") + "</span>"
      : '<span class="muted">Character ' + esc(pilot.characterID) + "</span>";
  const damage = pilot.damageDone === null || pilot.damageDone === undefined
    ? '<span class="muted">--</span>'
    : num(Math.round(pilot.damageDone)) + ' <span class="muted">(' +
      pct(pilot.damageDone, side.damageDone) + ")</span>";
  return '<tr class="' + (pilot.lost ? "lost" : "") + '">' +
    "<td>" + name + "</td>" +
    "<td>" + itemCell(pilot.shipTypeID, pilot.shipName) + "</td>" +
    '<td class="num">' + (pilot.lost
      ? (pilot.iskLost ? iskShort(pilot.iskLost) : "0") + (pilot.lost > 1 ? " &times;" + num(pilot.lost) : "")
      : '<span class="muted">--</span>') + "</td>" +
    '<td class="num">' + (battle.damageKnown && pilot.lost ? num(Math.round(pilot.damageTaken || 0)) : '<span class="muted">--</span>') + "</td>" +
    '<td class="num">' + damage + (pilot.kills ? ' <span class="muted">[' + num(pilot.kills) + "]</span>" : "") + "</td>" +
    "</tr>";
}

function sideMarkup(side, battle) {
  return '<div class="brside"><div class="rhead"><b>' + esc(SIDE_NAMES[side.side]) + "</b>" +
    '<span class="n">' + num(side.pilots.length) + " pilot" + (side.pilots.length === 1 ? "" : "s") + "</span></div>" +
    totalsMarkup(side) + groupChips(side, battle) +
    '<table class="rtable dense brpilots"><thead><tr><th>Pilot</th><th>Ship</th><th class="num">Lost</th>' +
    '<th class="num">Tanked</th><th class="num">Damage [kills]</th></tr></thead><tbody>' +
    (side.pilots.length ? side.pilots.map((pilot) => pilotRow(pilot, side, battle)).join("")
      : emptyRow(5, "Nobody on this side.")) +
    "</tbody></table></div>";
}

export function battleTitle(battle) {
  return battle
    ? (battle.systemName || "System " + battle.systemID) + ", " + new Date(battle.startMs).toISOString().slice(0, 16).replace("T", " ")
    : null;
}

export function battleSubtitle(battle) {
  if (!battle) return "";
  return kindBadge(battle) + " " + esc([whatLabel(battle),
    num(battle.shipsLost) + " ships lost", battle.iskLost ? iskShort(battle.iskLost) + " ISK" : ""]
    .filter(Boolean).join(" · "));
}

/** The inspector's body for one battle: `tab` is "report" or "groups". */
export function battleReportMarkup(battle, tab) {
  const sides = battleSides(battle);
  const notes = [];
  if (battle.valueBasis === "hull") {
    notes.push("Off grid: nobody was on grid to see it, so there is no damage and no fit. Values are each " +
      "hull's base price, and only losses are listed; the other side is known by name only.");
  }
  if (battle.unsplitKills) {
    notes.push(num(battle.unsplitKills) + " of " + num(battle.shipsLost) + " kills were inside one group " +
      "(friendly fire, or hulls with no owner, such as a Sandbox duel's), so they say nothing about sides.");
  }
  const moved = battleMoved(battle.battleID);
  const head = '<div class="iline">' + entLink("system", battle.systemID, battle.systemName || "System " + battle.systemID) +
    " " + secCell(battle.security) + ' <span class="muted">' +
    esc(new Date(battle.startMs).toISOString().replace("T", " ").slice(0, 19)) + " UTC, lasted " +
    esc(duration(Math.max(0, battle.endMs - battle.startMs))) + "</span>" +
    (moved ? ' <button type="button" class="golink" data-battle-reset="1">Put the sides back</button>' : "") +
    "</div>";
  const noteHtml = notes.map((text) => '<div class="icallout">' + esc(text) + "</div>").join("");
  if (tab === "groups") {
    return head + '<table class="rtable dense"><thead><tr><th>Group</th><th>Side</th><th class="num">Pilots</th>' +
      '<th class="num">Lost</th><th class="num">ISK lost</th><th class="num">Damage</th><th></th></tr></thead><tbody>' +
      (battle.groups || []).map((group) => {
        const side = sideOf(battle.battleID, group);
        return "<tr><td>" + groupLink(group) + "</td><td>" + esc(SIDE_NAMES[side]) +
          (side !== group.side ? ' <span class="muted">moved</span>' : "") + "</td>" +
          '<td class="num">' + num(group.pilots) + '</td><td class="num">' + num(group.shipsLost) + "</td>" +
          '<td class="num">' + (group.iskLost ? iskShort(group.iskLost) : "0") + "</td>" +
          '<td class="num">' + (group.damageDone === null ? '<span class="muted">--</span>' : num(Math.round(group.damageDone))) + "</td>" +
          '<td><button type="button" class="golink" data-battle-move="' + esc(group.key) + '">Move to ' +
          esc(SIDE_NAMES[1 - side]) + "</button></td></tr>";
      }).join("") + "</tbody></table>" + noteHtml +
      '<div class="note">Sides are read off who shot whom. Moving a group is this page&rsquo;s only; ' +
      "the server keeps no sides.</div>";
  }
  return head + noteHtml + '<div class="brsides">' + sides.map((side) => sideMarkup(side, battle)).join("") + "</div>";
}
