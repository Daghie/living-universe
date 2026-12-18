// ---- the Atlas's Author mode ----
//
// Everything else on the page reads. This draws, and what it draws is a document: where the
// pirates hunt and which gates they camp, painted onto the same Atlas stage the claim layers are
// drawn on, saved into the tree and reviewed as a diff.
//
// THREE THINGS SHAPE EVERY LINE BELOW
//
// **The editor refuses an illegal pick rather than drawing it and marking it.** That is a settled
// decision and it has one obvious failure mode -- this file reimplementing the security band, the
// exclusions and two breadth-first searches, and drifting from the server module that owns them.
// So none of that is here. `/api/authored/context` is the server's own corridor authority, run
// over the same star map this tab draws, and every refusal printed below is that code's own
// string. This file knows two things about legality: whether a system ID is in the corridor's
// admitted list, and what reason was recorded against it if it is not.
//
// **Nothing authored reaches a world that already exists.** The territory plan is computed at
// population build and persisted; authored geography takes effect through ResetNPCWorld. The bar
// says so, because an editor that looked live would be an editor somebody expected to be.
//
// **Three of the four layers are drawable, and the fourth is not for a reason.** Hunting grounds,
// camp gates and faction territory each have an authority that can refuse a pick. Bases do not:
// the check that decides a base is "which faction owns this station", answered by the affiliation
// registry out of the game database, which this panel does not read. A bases brush here could
// refuse nothing, and a layer that refuses nothing is exactly what the rule above rules out. So
// the bases layer round-trips through this tab untouched and is checked where its check lives --
// the empire planner names every authored placement it refused, and why, in the corporate
// territory audit. The tab says so rather than leaving it to be discovered.

import { el, esc, paint, secClass } from "./core.js";
import {
  MS_ID, MS_NAME, MS_REGION, MS_SEC,
  loadStarmap, mapIndexOf, mapNeighbourIDs, mapRegionName, mapSystemAt, mapSystems,
  starmapProblem, starmapReady,
} from "./map.js";
import { atlas } from "./atlasView.js";

// What may be drawn, and what each layer calls the thing being drawn. `bases` is deliberately
// absent: see the third note in the header.
const LAYERS = [
  { key: "territory", label: "Faction territory", noun: "system" },
  { key: "huntingGrounds", label: "Pirate hunting grounds", noun: "system" },
  { key: "camps", label: "Gate camps", noun: "camp gate" },
];

// The two layers a star click paints. Camps are a directed gate and are drawn from the side panel.
const PAINTABLE = ["territory", "huntingGrounds"];

const TOOLS = [
  { key: "brush", label: "Brush", hint: "click a star to add or remove it" },
  { key: "lasso", label: "Lasso", hint: "drag a loop; every legal star inside it is added" },
  { key: "fill", label: "Fill", hint: "click a star to spread along gates" },
];

// Not admissible, admissible and undrawn, drawn. Three buckets and three fillStyle changes a
// frame, which is the whole reason the painter takes buckets rather than a colour per star.
const AUTHOR_COLOURS = ["#3a4652", "#5f7f96", "#f5cf6a"];
const AUTHOR_KEY = ["cannot be drawn", "legal here", "drawn"];
const CAMP_COLOUR = "#e86a55";

let context = null;        // /api/authored/context -- what the server will accept
let document_ = null;      // the document being edited
let onDisk = null;         // the document as last read or saved, for the dirty check
let contextError = null;
let documentErrors = [];
let layer = "huntingGrounds";
let corridorID = "";
let factionID = 0;         // the territory layer's target, as the corridor is the other two's
let tool = "brush";
let fillJumps = 3;
let note = null;           // { tone, text } -- the last thing that happened
let saving = false;

// One snapshot per change, bounded. An authoring pass is a long sequence of small mistakes, and
// the undo that matters is the one for the lasso that caught forty systems it should not have.
const UNDO_LIMIT = 50;
const undoStack = [];

// The admitted set for the chosen corridor, and the reason lookup for everything else. Rebuilt
// when the corridor changes rather than searched per star: the painter asks once per visible
// system per frame, which at fit-scale is five and a half thousand questions.
let admitted = new Set();
let refusals = new Map();

function corridorContext() {
  return (context?.corridors || []).find((entry) => entry.corridorID === corridorID) || null;
}

// Which faction the audited table gives each system to, for the territory layer. Not a legality
// answer -- an authored claim is allowed to overrule it, and the world build reports that as a
// reassignment -- but an author reassigning Amarr space to Gallente should know they are doing it.
let auditedOwner = new Map();

function indexAudited() {
  auditedOwner = new Map();
  for (const [id, systemIDs] of Object.entries(context?.territory?.auditedBy || {})) {
    for (const systemID of systemIDs) auditedOwner.set(systemID, Number(id));
  }
}

// What may be drawn for the chosen target, and why each of the rest may not. Both layers' contexts
// answer in the same two shapes -- an `admitted` list and refusals grouped by the authority's own
// reason -- so this reads one or the other and everything downstream stops caring which.
function indexTarget() {
  const source = layer === "territory" ? context?.territory : corridorContext();
  admitted = new Set(source ? source.admitted : []);
  refusals = new Map();
  for (const [reason, systemIDs] of Object.entries(source?.refusedBy || {})) {
    for (const systemID of systemIDs) refusals.set(systemID, reason);
  }
}

// Whether a target has been chosen at all, which is the same question in both vocabularies.
function targetChosen() {
  return layer === "territory" ? factionID > 0 : Boolean(corridorID);
}

function targetName() {
  if (layer !== "territory") return corridorID;
  const faction = (context?.territory?.factions || []).find((entry) => entry.factionID === factionID);
  return faction ? faction.factionName : String(factionID || "");
}

// The refusal reasons come back as the authority's own keys. Said in words here, and only here:
// a tab that invented its own vocabulary for them would be a tab whose explanation and the
// world build's audit disagreed about the same system.
const REFUSAL_TEXT = {
  "excluded-space": "excluded space -- wormhole, special region or a faction the policy excludes",
  "not-lowsec:highsec": "highsec: a camp cannot be painted into empire space",
  "not-lowsec:nullsec": "nullsec: the corridors work lowsec only",
  "unknown-security": "no security status, so it cannot be classified",
  "pirate-home-unreachable": "no route from the pirate home within the corridor's jump budget",
  "empire-highsec-unreachable": "no route from the owning empire's own highsec within budget",
  "unknown-system": "not a system this star map carries",
  // The territory layer's only refusal, and the decision behind it: an authored claim covers
  // highsec or it covers nothing, because `permits()` is `highsec && owner === faction` and a
  // lowsec claim would change not one route while looking exactly like a claim that had.
  "not-highsec": "not highsec: an authored claim covers highsec or it changes nothing",
};

function refusalText(systemID) {
  const reason = refusals.get(systemID);
  if (!reason) return null;
  return REFUSAL_TEXT[reason] || reason;
}

/* --- the document --- */

function blankDocument() {
  return {
    schema: context?.schema || "x-eve.living-universe.authored-map.v1",
    revision: 1,
    build: context?.policyBuild || 0,
    note: [],
    territory: [],
    bases: [],
    huntingGrounds: [],
    camps: [],
  };
}

// Exported so the tab's cases can assert on the document it produces rather than on pixels,
// which is what step 2 of the plan asks its completion check to be about.
export function authoredDocument() {
  return document_;
}

export function authorDirty() {
  return JSON.stringify(document_) !== JSON.stringify(onDisk);
}

function remember() {
  undoStack.push(JSON.stringify(document_));
  if (undoStack.length > UNDO_LIMIT) undoStack.shift();
}

export function authorUndo() {
  const previous = undoStack.pop();
  if (previous === undefined) return false;
  document_ = JSON.parse(previous);
  note = { tone: "ok", text: "Undone." };
  renderAuthor();
  return true;
}

function groundIDs() {
  const row = (document_?.huntingGrounds || []).find((entry) => entry.corridorID === corridorID);
  return new Set(row ? row.systemIDs : []);
}

// Written back sorted, and an emptied corridor drops its entry rather than leaving an empty
// list: the document is reviewed as a diff, and both of those keep the diff about what changed.
function setGroundIDs(ids) {
  const kept = [...ids].sort((left, right) => left - right);
  const others = (document_.huntingGrounds || [])
    .filter((entry) => entry.corridorID !== corridorID);
  document_.huntingGrounds = kept.length
    ? [...others, { corridorID, systemIDs: kept }]
        .sort((left, right) => left.corridorID.localeCompare(right.corridorID))
    : others;
}

/* --- the territory layer ---
   A claim is a systemID *and* a regionID, because `livingEmpireTerritory.owner()` checks the
   pairing: a row whose recorded region is not the system's counts for nothing, silently. The
   region is taken from the star map rather than typed, so the pairing cannot be got wrong here. */

function claimIDs(forFaction = factionID) {
  const row = (document_?.territory || []).find((entry) => entry.factionID === forFaction);
  return new Set(row ? row.systems.map((system) => system.systemID) : []);
}

// Which other faction, if any, has already been given this system in the document being edited.
// The validator refuses a system claimed twice, so this refusal arrives on the click.
function claimedElsewhere(systemID) {
  for (const row of document_?.territory || []) {
    if (row.factionID === factionID) continue;
    if (row.systems.some((system) => system.systemID === systemID)) return row.factionID;
  }
  return 0;
}

function regionIDOf(systemID) {
  const row = mapSystemAt(mapIndexOf(systemID));
  return row ? row[MS_REGION] : 0;
}

function setClaimIDs(ids) {
  const kept = [...ids].sort((left, right) => left - right)
    .map((systemID) => ({ systemID, regionID: regionIDOf(systemID) }));
  const others = (document_.territory || []).filter((entry) => entry.factionID !== factionID);
  document_.territory = kept.length
    ? [...others, { factionID, systems: kept }].sort((left, right) => left.factionID - right.factionID)
    : others;
}

// The two layers a star click paints, behind one pair of accessors. Everything below draws into
// "the painted set" and never asks which layer it is.
function paintedIDs() {
  return layer === "territory" ? claimIDs() : groundIDs();
}

function setPaintedIDs(ids) {
  if (layer === "territory") setClaimIDs(ids); else setGroundIDs(ids);
}

function campsHere() {
  return (document_?.camps || []).filter((entry) => entry.corridorID === corridorID);
}

function setCamps(rows) {
  const others = (document_.camps || []).filter((entry) => entry.corridorID !== corridorID);
  document_.camps = [...others, ...rows].sort((left, right) =>
    left.corridorID.localeCompare(right.corridorID) ||
    left.systemID - right.systemID ||
    left.gateToSystemID - right.gateToSystemID);
}

/* --- drawing into the document ---
   Every one of these refuses rather than marks, and says which system and why. A silent refusal
   would be worse than either: the star simply would not change colour and the author would click
   it again. */

const PICK_FIRST = { territory: "Pick a faction first.", huntingGrounds: "Pick a corridor first.",
  camps: "Pick a corridor first." };

export function authorPaintSystem(systemID) {
  if (!targetChosen()) { note = { tone: "bad", text: PICK_FIRST[layer] }; return false; }
  const id = Number(systemID) || 0;
  const ids = paintedIDs();
  if (ids.has(id)) {
    remember();
    ids.delete(id);
    setPaintedIDs(ids);
    note = { tone: "ok", text: `${systemName(id)} removed from ${targetName()}.` };
    return true;
  }
  const refused = refusalText(id);
  if (refused || !admitted.has(id)) {
    note = { tone: "bad", text: `${systemName(id)} cannot be drawn: ${refused || "not admitted"}.` };
    return false;
  }
  // One system, one faction. The document's own validator refuses a system claimed twice and
  // would refuse it at save; refusing it here means the author finds out on the click that made
  // it, rather than on a save forty clicks later with nothing saying which one it was.
  const rival = layer === "territory" ? claimedElsewhere(id) : 0;
  if (rival) {
    note = { tone: "bad",
      text: `${systemName(id)} is already claimed for faction ${rival}. Remove it there first.` };
    return false;
  }
  remember();
  ids.add(id);
  setPaintedIDs(ids);
  note = { tone: "ok", text: `${systemName(id)} added to ${targetName()}.` };
  return true;
}

// What the last bulk paint did, for a caller that wants to say it in its own words -- the seed
// button does. Kept here rather than returned, because `authorPaintMany` returns the count added
// and `authorFill` passes that straight back out.
let lastPaint = { added: 0, refused: 0 };

// The refused ones are counted rather than listed. A lasso over half of Placid that catches
// eleven highsec systems should say eleven, not print eleven lines.
export function authorPaintMany(systemIDs) {
  lastPaint = { added: 0, refused: 0 };
  if (!targetChosen()) { note = { tone: "bad", text: PICK_FIRST[layer] }; return 0; }
  const ids = paintedIDs();
  let added = 0;
  let refused = 0;
  for (const raw of systemIDs) {
    const id = Number(raw) || 0;
    if (ids.has(id)) continue;
    if (!admitted.has(id)) { refused += 1; continue; }
    if (layer === "territory" && claimedElsewhere(id)) { refused += 1; continue; }
    ids.add(id);
    added += 1;
  }
  if (added) { remember(); setPaintedIDs(ids); }
  lastPaint = { added, refused };
  note = added || refused
    ? {
      tone: added ? "ok" : "bad",
      text: `${added} system${added === 1 ? "" : "s"} added` +
        (refused ? `, ${refused} refused by the filters` : "") + ".",
    }
    : { tone: "bad", text: "Nothing legal inside that." };
  return added;
}

/**
 * Spread from one system along gates, never across the picture.
 *
 * This SDE's layout is schematic: two stars that look adjacent on it can be four jumps apart
 * through a third region, so a fill that grew by distance would produce a shape no route agrees
 * with. Breadth-first over the gate graph, and only through systems the chosen target may legally
 * cover -- the frontier stops at the first refusal rather than jumping over it. That is what makes
 * it useful on both paintable layers: a fill from a highsec system spreads through the empire's
 * own contiguous highsec, and one from a lowsec system spreads along the corridor.
 */
export function authorFill(systemID, jumps = fillJumps) {
  const start = Number(systemID) || 0;
  if (!admitted.has(start)) {
    note = {
      tone: "bad",
      text: `${systemName(start)} cannot be drawn: ${refusalText(start) || "not admitted"}.`,
    };
    return 0;
  }
  const seen = new Set([start]);
  let frontier = [start];
  for (let step = 0; step < Math.max(0, jumps); step += 1) {
    const next = [];
    for (const id of frontier) {
      for (const neighbour of mapNeighbourIDs(id)) {
        if (seen.has(neighbour) || !admitted.has(neighbour)) continue;
        seen.add(neighbour);
        next.push(neighbour);
      }
    }
    frontier = next;
    if (!frontier.length) break;
  }
  return authorPaintMany(seen);
}

export function authorToggleCamp(systemID, gateToSystemID) {
  if (!corridorID) { note = { tone: "bad", text: "Pick a corridor first." }; return false; }
  const from = Number(systemID) || 0;
  const to = Number(gateToSystemID) || 0;
  const rows = campsHere();
  const at = rows.findIndex((row) => row.systemID === from && row.gateToSystemID === to);
  if (at >= 0) {
    remember();
    rows.splice(at, 1);
    setCamps(rows);
    note = { tone: "ok", text: `Camp on ${systemName(from)} -> ${systemName(to)} removed.` };
    return true;
  }
  if (!admitted.has(from)) {
    note = {
      tone: "bad",
      text: `A camp sits in ${systemName(from)}, which cannot be drawn: ` +
        `${refusalText(from) || "not admitted"}.`,
    };
    return false;
  }
  // The cross-layer rule the server's validator enforces, enforced here too so the refusal
  // arrives on the click rather than on the save.
  const ids = groundIDs();
  if (ids.size && !ids.has(from)) {
    note = {
      tone: "bad",
      text: `${systemName(from)} is not in this corridor's authored hunting grounds. ` +
        "Draw it there first, or clear the ground list.",
    };
    return false;
  }
  if (!mapNeighbourIDs(from).includes(to)) {
    note = { tone: "bad", text: "There is no gate between those two systems." };
    return false;
  }
  remember();
  rows.push({ corridorID, systemID: from, gateToSystemID: to });
  setCamps(rows);
  note = { tone: "ok", text: `Camp on the ${systemName(from)} -> ${systemName(to)} gate.` };
  return true;
}

/* --- seeding from the universe as it stands ---
   A blank canvas is the wrong place to start an edit from. Every layer here is *additive* -- an
   authored hunting ground widens a candidate set, an authored camp marks a gate the derivation
   already produced, an authored claim overrules the audit one system at a time -- so a document
   that mirrors the derivation changes nothing by itself. What it does is put the current geography
   in front of the author as chips they can take away from and add to, which is the difference
   between editing the world and describing it again from memory.

   Scoped to the chosen layer and target, never the whole document. Seeding all of it would write
   about two thousand rows, and this file is reviewed as a diff. */

// What the world produces for the chosen target with nothing hand-drawn. Territory's is the
// reviewed audit; the corridors' is the second authority run `derivedPlan` does server-side.
function derivedForTarget() {
  if (layer === "territory") return context?.territory?.auditedBy?.[String(factionID)] || [];
  const corridor = corridorContext();
  if (!corridor) return [];
  return layer === "camps" ? (corridor.derived?.camps || []) : (corridor.derived?.systemIDs || []);
}

// Camps, in bulk, against the same three refusals `authorToggleCamp` applies one at a time. Not
// routed through it: that function toggles, so seeding a gate somebody had already drawn would
// quietly delete it.
function seedCamps(rows) {
  const keyOf = (camp) => camp.systemID + ":" + camp.gateToSystemID;
  const kept = campsHere();
  const held = new Set(kept.map(keyOf));
  const grounds = groundIDs();
  let added = 0;
  let refused = 0;
  for (const camp of rows) {
    if (held.has(keyOf(camp))) continue;
    if (!admitted.has(camp.systemID) ||
      (grounds.size && !grounds.has(camp.systemID)) ||
      !mapNeighbourIDs(camp.systemID).includes(camp.gateToSystemID)) {
      refused += 1;
      continue;
    }
    // The document's own shape and no more: `boundary` is the derivation's word for which side of
    // the corridor a gate leads out of, and it is not a field the validator knows.
    kept.push({ corridorID, systemID: camp.systemID, gateToSystemID: camp.gateToSystemID });
    held.add(keyOf(camp));
    added += 1;
  }
  if (added) { remember(); setCamps(kept); }
  return { added, refused };
}

export function authorSeedTarget() {
  if (!targetChosen()) { note = { tone: "bad", text: PICK_FIRST[layer] }; return 0; }
  const derived = derivedForTarget();
  if (!derived.length) {
    note = { tone: "bad",
      text: `The universe gives ${targetName()} nothing on this layer, so there is nothing to seed.` };
    return 0;
  }
  const before = layer === "camps" ? campsHere().length : paintedIDs().size;
  // The two paintable layers reuse `authorPaintMany`, which already refuses what the authority
  // refuses and counts what it dropped, rather than growing a second copy of that loop.
  if (layer !== "camps") authorPaintMany(derived);
  const { added, refused } = layer === "camps" ? seedCamps(derived) : lastPaint;
  const noun = LAYERS.find((entry) => entry.key === layer).noun;
  const some = (count) => count + " " + noun + (count === 1 ? "" : "s");
  if (added) {
    note = { tone: "ok",
      text: `Seeded ${some(added)} from the current universe` +
        (before ? `, on top of the ${before} already drawn` : "") +
        (refused ? `; ${refused} refused by the filters` : "") +
        ". Edit from here -- nothing is saved until you press Save." };
  } else if (refused) {
    // Nothing seeded and a reason for it. The cross-layer rule is much the commonest one -- camps
    // seeded against a corridor whose drawn grounds are somewhere else -- so it is named, rather
    // than leaving "0 added" to be read as a button that did nothing.
    note = { tone: "bad",
      text: `Nothing seeded: all ${some(refused)} were refused by the filters. ` +
        (layer === "camps"
          ? "Seed this corridor's hunting grounds first, or clear the ones drawn there."
          : "Check the layer's refusals on the map.") };
  } else {
    note = { tone: "ok",
      text: `${targetName()} is already drawn exactly as the universe has it. Nothing changed.` };
  }
  return added;
}

// Clears what the chosen target owns and nothing else: on the territory layer that is one
// faction's claim, on the other two it is a corridor's grounds *and* its camps together, because
// a camp outside its own corridor's grounds is a document the validator refuses.
export function authorClearTarget() {
  if (!targetChosen()) { note = { tone: "bad", text: PICK_FIRST[layer] }; return; }
  remember();
  if (layer === "territory") setClaimIDs(new Set());
  else { setGroundIDs(new Set()); setCamps([]); }
  note = { tone: "ok", text: `Everything drawn for ${targetName()} cleared.` };
  renderAuthor();
}

function systemName(systemID) {
  const row = mapSystemAt(mapIndexOf(systemID));
  return row ? (row[MS_NAME] || String(row[MS_ID])) : String(systemID);
}

/* --- the map --- */

/* Author is a mode of the Atlas rather than a stage of its own. These hooks are copied onto the
   Atlas's one view while the mode is on and taken off when it is left, so the camera the author
   was using to read the claim layers is the camera they paint with. */
const view = atlas;
export const authorHooks = {};
// Whether these hooks are the ones on the stage. A render outside Author mode keeps its hands off
// the camera and the canvas, which belong to whichever mode is showing.
const onStage = () => view.paletteOf === authorHooks.paletteOf;

// The mode draws its own labels for nothing; it wants the built-in ones, so this stays on.
authorHooks.labels = true;

authorHooks.paletteOf = () => {
  const drawn = PAINTABLE.includes(layer) ? paintedIDs() : new Set(campsHere().map((c) => c.systemID));
  return {
    colours: AUTHOR_COLOURS,
    key: AUTHOR_KEY,
    bucketOf: (row) => {
      const id = row[MS_ID];
      if (drawn.has(id)) return 2;
      return admitted.has(id) ? 1 : 0;
    },
  };
};

authorHooks.dragMode = () => (tool === "lasso" && PAINTABLE.includes(layer) ? "lasso" : "pan");

// A ray cast across the polygon: odd crossings is inside. The points are stage pixels and so are
// the stars' screen positions, so the test is in the space the loop was actually drawn in --
// converting either to grid coordinates first would test a shape nobody drew.
function insidePolygon(points, x, y) {
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i, i += 1) {
    const a = points[i];
    const b = points[j];
    if ((a.y > y) === (b.y > y)) continue;
    if (x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

authorHooks.onLasso = (points) => {
  const caught = [];
  for (const row of mapSystems()) {
    const [sx, sy] = view.toScreen(row[1], row[2]);
    if (insidePolygon(points, sx, sy)) caught.push(row[MS_ID]);
  }
  authorPaintMany(caught);
  renderAuthor();
};

authorHooks.onPick = (row) => {
  if (!row) { renderAuthor(); return; }
  const id = row[MS_ID];
  if (layer === "camps") {
    // A camp is a directed gate rather than a star, so a click here selects the system and the
    // side panel offers its gates. There is no way to express a direction with one click.
    renderAuthor();
    return;
  }
  if (tool === "fill") authorFill(id); else authorPaintSystem(id);
  renderAuthor();
};

authorHooks.onGo = (systemID) => {
  if (PAINTABLE.includes(layer)) authorPaintSystem(systemID);
  renderAuthor();
};

authorHooks.tipMarkup = (row) => {
  const id = row[MS_ID];
  const drawn = PAINTABLE.includes(layer)
    ? paintedIDs().has(id)
    : campsHere().some((camp) => camp.systemID === id);
  const refused = refusalText(id);
  const target = targetName();
  const verdict = drawn
    ? '<span class="t ok">drawn for ' + esc(target) + "</span>"
    : refused
      ? '<span class="t bad">' + esc(refused) + "</span>"
      : admitted.has(id)
        ? '<span class="t ok">legal for ' + esc(target) + "</span>"
        : '<span class="t muted">' + (layer === "territory" ? "pick a faction" : "pick a corridor") + "</span>";
  // What the reviewed derivation says about this system, on the layer that overrules it. Not a
  // verdict -- an authored claim may reassign it and the world build reports that it did -- but
  // an author reassigning audited space should be able to see that is what they are doing.
  const audited = layer === "territory" ? auditedOwner.get(id) : 0;
  const auditLine = layer === "territory"
    ? '<span class="r">' + (audited
      ? (audited === factionID ? "audited to this faction" : "audited to faction " + audited)
      : "outside audited empire territory") + "</span>"
    : "";
  return "<b>" + esc(row[MS_NAME] || id) + "</b> " +
    '<span class="' + secClass(row[MS_SEC]) + '">' + row[MS_SEC].toFixed(1) + "</span>" +
    '<span class="r">' + esc(mapRegionName(row) || "unknown region") + "</span>" + auditLine + verdict;
};

// Camps and the lasso, over the stars. Both are this view's own and neither belongs in the
// painter: a camp is drawn as a stub from its system towards the gate it holds, because the
// direction is the whole of what makes it a camp rather than a system.
authorHooks.paintOver = (ctx, { radius }) => {
  ctx.strokeStyle = CAMP_COLOUR;
  ctx.lineWidth = 2;
  ctx.beginPath();
  for (const camp of campsHere()) {
    const from = mapSystemAt(mapIndexOf(camp.systemID));
    const to = mapSystemAt(mapIndexOf(camp.gateToSystemID));
    if (!from || !to) continue;
    const [ax, ay] = view.toScreen(from[1], from[2]);
    const [bx, by] = view.toScreen(to[1], to[2]);
    const dx = bx - ax;
    const dy = by - ay;
    const length = Math.hypot(dx, dy) || 1;
    const start = Math.min(radius + 2, length);
    const end = Math.min(start + 14, length);
    ctx.moveTo(ax + (dx / length) * start, ay + (dy / length) * start);
    ctx.lineTo(ax + (dx / length) * end, ay + (dy / length) * end);
  }
  ctx.stroke();

  if (view.lasso && view.lasso.length > 1) {
    ctx.strokeStyle = "#f5cf6a";
    ctx.lineWidth = 1.4;
    ctx.setLineDash([4, 3]);
    ctx.beginPath();
    ctx.moveTo(view.lasso[0].x, view.lasso[0].y);
    for (const point of view.lasso.slice(1)) ctx.lineTo(point.x, point.y);
    ctx.closePath();
    ctx.stroke();
    ctx.setLineDash([]);
  }
};

/* --- the bar and the side --- */

// The target picker, in whichever of the two vocabularies the chosen layer speaks.
function renderTarget() {
  if (layer === "territory") {
    return '<label><span class="k">Faction</span><select id="authfaction">' +
      '<option value="0">Pick one</option>' +
      (context?.territory?.factions || []).map((entry) => '<option value="' + entry.factionID + '"' +
        (entry.factionID === factionID ? " selected" : "") + ">" +
        esc(entry.factionName) + "</option>").join("") +
      "</select></label>";
  }
  return '<label><span class="k">Corridor</span><select id="authcorridor">' +
    '<option value="">Pick one</option>' +
    (context?.corridors || []).map((entry) => '<option value="' + esc(entry.corridorID) + '"' +
      (entry.corridorID === corridorID ? " selected" : "") + ">" +
      esc(entry.corridorID) + "</option>").join("") +
    "</select></label>";
}

function legalCount() {
  const source = layer === "territory" ? context?.territory : corridorContext();
  return source ? source.admitted.length : 0;
}

function renderBar() {
  const drawnCount = PAINTABLE.includes(layer) ? paintedIDs().size : campsHere().length;
  const noun = LAYERS.find((entry) => entry.key === layer).noun;
  const seedSize = targetChosen() ? derivedForTarget().length : 0;

  // The controls stack down the Atlas's left-hand panel, in the order an edit is made: which
  // layer, whose, with what, and then the three that change the document in bulk. Search and
  // the gates switch are the stage's and sit on its bar; Save sits on the
  // unsaved-edits bar across the top of the stage, beside the way out.
  paint(el("authbar"),
    '<div class="grp"><div class="h authh">Authoring startingMap.json</div>' +
      '<div class="muted authwhy">Edits apply at the next <code>ResetNPCWorld</code>, ' +
      "not to the running world.</div></div>" +
    '<div class="grp">' +
      '<label><span class="k">Layer</span><select id="authlayer">' +
        LAYERS.map((entry) => '<option value="' + entry.key + '"' +
          (entry.key === layer ? " selected" : "") + ">" + esc(entry.label) + "</option>").join("") +
      "</select></label>" +
      renderTarget() +
    "</div>" +
    '<div class="grp"><div class="h">Tool</div>' +
    (PAINTABLE.includes(layer)
      ? '<span class="authtools">' + TOOLS.map((entry) =>
        '<button data-authtool="' + entry.key + '"' + (entry.key === tool ? ' class="on"' : "") +
        ' title="' + esc(entry.hint) + '">' + esc(entry.label) + "</button>").join("") + "</span>" +
        '<label><span class="k">Fill jumps</span>' +
        '<input type="number" id="authfill" min="0" max="20" value="' + fillJumps + '"></label>'
      : '<span class="authtools"><span class="muted">Pick a star, then a gate off it.</span></span>') +
    "</div>" +
    '<div class="grp">' +
      '<span class="authcount">' + drawnCount + " " + esc(noun) + (drawnCount === 1 ? "" : "s") +
        (targetChosen() ? " of " + legalCount() + " legal" : "") + "</span>" +
      '<div class="authacts">' +
      // The count is on the label rather than discovered afterwards. A corridor seeds two to
      // eighteen systems and a faction seeds several hundred, and those are very different diffs
      // to sign for something the author is one click from writing.
      '<button data-authseed="1"' + (targetChosen() && seedSize ? "" : " disabled") +
        ' title="' + esc("Draw what the universe gives " + (targetName() || "this target") +
          " today, then edit it from there") + '">Seed from universe' +
        (seedSize ? " (" + seedSize + ")" : "") + "</button>" +
      '<button data-authundo="1"' + (undoStack.length ? "" : " disabled") + ">Undo</button>" +
      '<button data-authclear="1"' + (targetChosen() ? "" : " disabled") + ">Clear " +
        (layer === "territory" ? "faction" : "corridor") + "</button>" +
      "</div>" +
    "</div>",
    renderBar);
}

function renderAlerts() {
  const lines = [];
  if (contextError) lines.push(contextError);
  if (!starmapReady() && starmapProblem()) lines.push(starmapProblem());
  for (const error of documentErrors) lines.push("The document on disk is invalid: " + error);
  if (context && context.factionIDs === "absent") {
    lines.push("This map.json predates the faction column, so one of the four exclusion rules " +
      "cannot be checked here and a handful of systems may be offered that the world build " +
      "will refuse. Rebuild it: node build_map.js map.json");
  }
  paint(el("authalerts"), lines.length
    ? '<div class="errbox">' + lines.map(esc).join("<br>") + "</div>"
    : "");
}

// What the pinned star offers, which is the whole of the camp layer's interaction: a gate, and
// a direction along it. Both directions are listed, because a border needs an explicit location
// in each and the one you want is not always the one you are standing in.
function renderGates(row) {
  const from = row[MS_ID];
  const drawn = campsHere();
  const held = (a, b) => drawn.some((camp) => camp.systemID === a && camp.gateToSystemID === b);
  const gates = mapNeighbourIDs(from);
  if (!gates.length) return '<div class="empty">No gates out of this system.</div>';
  return '<div class="authgates"><h3>Gates out of ' + esc(systemName(from)) + "</h3>" +
    gates.map((to) =>
      '<div class="authgate"><span class="n">' + esc(systemName(to)) + "</span>" +
      '<button data-authcamp="' + from + ":" + to + '"' +
        (held(from, to) ? ' class="on"' : "") + ">" +
        (held(from, to) ? "Camped this side" : "Camp this side") + "</button>" +
      '<button data-authcamp="' + to + ":" + from + '"' +
        (held(to, from) ? ' class="on"' : "") +
        (admitted.has(to) ? "" : " disabled") + ">" +
        (held(to, from) ? "Camped far side" : "Camp far side") + "</button></div>").join("") +
    "</div>";
}

// What the chosen target has, in its own terms. The territory layer counts a claim against the
// audit it overlays -- how much of it merely agrees, and how much takes a system off somebody the
// reviewed derivation gave it to -- because those are two very different diffs to sign.
function renderSummary() {
  if (layer === "territory") {
    if (!factionID) return '<div class="empty">Pick a faction.</div>';
    const drawn = [...claimIDs()];
    const audited = context?.territory?.factions.find((entry) => entry.factionID === factionID);
    const reassigned = drawn.filter((id) => auditedOwner.has(id) && auditedOwner.get(id) !== factionID);
    const added = drawn.filter((id) => !auditedOwner.has(id));
    return "<dl><dt>Claimed systems</dt><dd>" + drawn.length + "</dd>" +
      "<dt>New to this faction</dt><dd>" + added.length + "</dd>" +
      "<dt>Taken from another</dt><dd>" + reassigned.length + "</dd>" +
      "<dt>Audited to it already</dt><dd>" + (audited ? audited.auditedSystemCount : 0) + "</dd></dl>";
  }
  const corridor = corridorContext();
  if (!corridor) return '<div class="empty">Pick a corridor.</div>';
  return "<dl><dt>Hunting grounds</dt><dd>" + groundIDs().size + "</dd>" +
    "<dt>Camp gates</dt><dd>" + campsHere().length + "</dd>" +
    "<dt>Legal systems</dt><dd>" + corridor.admitted.length + "</dd>" +
    "<dt>Pirate faction</dt><dd>" + esc(corridor.pirateFactionKey) + "</dd></dl>";
}

function renderSide() {
  const row = mapSystemAt(view.pinned);
  const drawnStars = PAINTABLE.includes(layer) ? [...paintedIDs()].sort((a, b) => a - b) : [];
  const drawnCamps = layer === "territory" ? [] : campsHere();

  paint(el("authside"),
    (note ? '<div class="authnote ' + note.tone + '">' + esc(note.text) + "</div>" : "") +
    (layer === "camps" && row ? renderGates(row) : "") +
    // The one layer with no brush, said where somebody looking for it would look.
    (context?.bases && !context.bases.paintable
      ? '<div class="authlist"><h3>Bases</h3><div class="empty">' +
        esc(context.bases.message) + "</div></div>"
      : "") +
    '<div class="authlist"><h3>Drawn for ' + esc(targetName() || "nothing") + "</h3>" +
      renderSummary() +
      (drawnStars.length
        ? '<div class="authchips">' + drawnStars.map((id) =>
          '<button data-authdrop="' + id + '">' + esc(systemName(id)) + " &times;</button>").join("") +
          "</div>"
        : "") +
      (drawnCamps.length
        ? '<div class="authchips">' + drawnCamps.map((camp) =>
          '<button data-authcamp="' + camp.systemID + ":" + camp.gateToSystemID + '">' +
          esc(systemName(camp.systemID)) + " &rarr; " + esc(systemName(camp.gateToSystemID)) +
          " &times;</button>").join("") + "</div>"
        : "") +
    "</div>" +
    '<div class="authfoot">Revision ' + (document_?.revision || 0) +
      (document_?.build ? " &middot; build " + document_.build : "") +
      '<br><span class="muted">Saved into the tree and reviewed as a diff. Nothing here ' +
      "reaches a world that already exists -- authored geography takes effect through " +
      "ResetNPCWorld.</span></div>",
    renderSide);
}

export function renderAuthor() {
  renderAlerts();
  renderBar();
  renderSide();
  renderSaveBar();
  if (!onStage()) return;
  view.renderKey();
  // Measured and fitted here, not only on arrival. Arriving happens before the first poll, so the
  // star map has not landed yet and `fit()` -- which needs `starmap.width` -- bails there. What
  // would rescue it is the ResizeObserver firing once the stage gains a size, and that is a race
  // the fetch of a 345 KB map.json can win: nothing fits the camera afterwards, because the stage
  // never changes size a second time, so `draw()` returns on a null camera and the stage stays
  // blank until a resize. Fitting here is the same thing without the race.
  view.measure();
  if (!view.camera) view.fit();
  view.draw();
}

// The unsaved-edits bar across the top of the stage: what is being written, and the only two ways
// out of the mode that write anything or throw anything away.
function renderSaveBar() {
  const target = el("atlassave");
  if (!target) return;
  const dirty = authorDirty();
  const label = (LAYERS.find((entry) => entry.key === layer) || LAYERS[0]).label;
  paint(target,
    "<b>" + (dirty ? "Unsaved edits" : "No unsaved edits") + "</b>" +
    '<span class="muted">' + esc(label) + (targetName() ? " &middot; " + esc(targetName()) : "") +
      " &middot; startingMap.json</span>" +
    '<button class="prim" data-authsave="1"' + (saving || !dirty ? " disabled" : "") + ">" +
      (saving ? "Saving..." : dirty ? "Save" : "Saved") + "</button>" +
    '<button data-atlasexit="1">Exit authoring</button>',
    renderSaveBar);
}

// Put the document back to the copy on disk. What leaving the mode with unsaved edits does once
// the operator has agreed to lose them; the undo stack goes with them, because an undo past a
// discard would resurrect edits the operator just said to throw away.
export function authorDiscard() {
  if (!onDisk) return;
  document_ = JSON.parse(JSON.stringify(onDisk));
  undoStack.length = 0;
  note = { tone: "ok", text: "Unsaved edits discarded. The document is as it is on disk." };
  renderAuthor();
}

/* --- saving --- */

export async function saveAuthored() {
  if (saving) return false;
  saving = true;
  renderBar();
  // The revision is bumped here rather than typed: this document is pinned to a revision the
  // world build checks, and a save that left it alone would be a change nothing downstream
  // could tell from the one before it.
  if (authorDirty()) document_.revision = (onDisk?.revision || 0) + 1;
  try {
    const response = await fetch("api/authored/map", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ document: document_ }),
    });
    const result = await response.json();
    if (result.saved) {
      onDisk = JSON.parse(JSON.stringify(document_));
      documentErrors = [];
      note = { tone: "ok", text: "Saved to " + result.path + " as revision " + result.revision + "." };
    } else {
      // Put the revision back: nothing was written, so claiming a new one would make the next
      // save skip a number for no reason anybody could reconstruct.
      document_.revision = onDisk?.revision || document_.revision;
      note = { tone: "bad", text: "Refused: " + (result.errors || ["unknown"]).join("; ") };
    }
    return Boolean(result.saved);
  } catch (error) {
    document_.revision = onDisk?.revision || document_.revision;
    note = { tone: "bad", text: "Could not reach the panel server: " + error.message };
    return false;
  } finally {
    saving = false;
    renderAuthor();
  }
}

/* --- wiring --- */

el("authbar").addEventListener("click", (event) => {
  const tools = event.target.closest("button[data-authtool]");
  if (tools) { tool = tools.dataset.authtool; renderAuthor(); return; }
  if (event.target.closest("button[data-authseed]")) { authorSeedTarget(); renderAuthor(); return; }
  if (event.target.closest("button[data-authundo]")) { authorUndo(); return; }
  if (event.target.closest("button[data-authclear]")) { authorClearTarget(); return; }
});

el("atlassave").addEventListener("click", (event) => {
  if (event.target.closest("button[data-authsave]")) saveAuthored();
});

el("authbar").addEventListener("input", (event) => {
  if (event.target.id === "authlayer") {
    layer = event.target.value;
    // The lasso only means anything where a star click paints, and a tool that silently did
    // nothing would be worse than one that reset.
    if (!PAINTABLE.includes(layer) && tool === "lasso") tool = "brush";
    // The two layers answer legality from different halves of the context, so the admitted set
    // and the refusal reasons are rebuilt for the one now chosen rather than left as they were.
    indexTarget();
    renderAuthor();
    return;
  }
  if (event.target.id === "authcorridor") {
    corridorID = event.target.value;
    indexTarget();
    renderAuthor();
    return;
  }
  if (event.target.id === "authfaction") {
    factionID = Number(event.target.value) || 0;
    // The admitted set is every highsec system and does not depend on which faction is chosen, so
    // this only redraws -- but it is indexed anyway, so the two selects cannot drift apart.
    indexTarget();
    renderAuthor();
    return;
  }
  if (event.target.id === "authfill") {
    fillJumps = Math.max(0, Math.min(20, Number(event.target.value) || 0));
  }
});

el("authside").addEventListener("click", (event) => {
  const camp = event.target.closest("button[data-authcamp]");
  if (camp) {
    const [from, to] = String(camp.dataset.authcamp).split(":").map(Number);
    authorToggleCamp(from, to);
    renderAuthor();
    return;
  }
  const drop = event.target.closest("button[data-authdrop]");
  if (drop) { authorPaintSystem(Number(drop.dataset.authdrop)); renderAuthor(); }
});

authorHooks.onPin = () => renderSide();

/* --- polling ---
   An editor is not a reader, so this is deliberately not a poll in the sense the other tabs mean
   it. The star map, the legality context and the document are each fetched once; the shell calls
   this every five seconds and every call after the first does nothing. Re-reading the document
   would eat the edits, which is the one thing this tab must never do. */

let loading = null;

export async function pollAuthor() {
  if (loading) return loading;
  loading = (async () => {
    await loadStarmap();
    if (!context) {
      try {
        const response = await fetch("api/authored/context", { cache: "no-store" });
        const payload = await response.json();
        context = payload.available ? payload : null;
        contextError = payload.available ? null : payload.message;
      } catch (error) {
        contextError = "Could not read the authoring context: " + error.message;
      }
    }
    if (!document_) {
      try {
        const response = await fetch("api/authored/map", { cache: "no-store" });
        const payload = await response.json();
        document_ = payload.document && payload.document.schema
          ? JSON.parse(JSON.stringify(payload.document))
          : blankDocument();
        onDisk = JSON.parse(JSON.stringify(document_));
        documentErrors = payload.errors || [];
      } catch (error) {
        document_ = blankDocument();
        onDisk = JSON.parse(JSON.stringify(document_));
        documentErrors = ["could not be read: " + error.message];
      }
    }
    if (!corridorID && context?.corridors?.length) {
      corridorID = context.corridors[0].corridorID;
    }
    indexAudited();
    indexTarget();
    renderAuthor();
  })();
  try {
    await loading;
  } finally {
    // Cleared rather than kept: a failed first load has to be retryable on the next poll, and a
    // resolved promise held here forever would make that the one thing the tab could not do.
    loading = null;
  }
  return undefined;
}
