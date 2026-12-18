// ---- A ship, drawn the way the game draws it ----
// The fitting ring and the holds, for the inspector's Fit and Cargo tabs.
//
// This was the Fitting tab: a picker, this ring, the holds and a card about the
// pilot. The picker is Population's Pilots view now, the pilot card is the
// inspector's Pilot tab and its teleport is the inspector's action bar, so what
// is left is the drawing. The widened inspector draws the ring; narrow, it draws
// the slot list beside the same numbers.
//
// The art is CCP's own, served by panel.js out of the client shared cache, and
// entirely optional. `art.available` decides between icons and names.

import { esc } from "./core.js";
import { HOLD_ICONS, art, artURL, chrome, fitM3, thumb } from "./art.js";

// The ring, laid out the way the fitting window lays it out.
//
// These numbers are measured, not chosen. They come off eve-kill's fitting
// editor, which is the same arrangement the client uses, read out of its own
// DOM: every family is a group of slots *centred* on a fixed anchor, not a run
// that starts where the last one ended. Highs sit on twelve o'clock, mids on
// three, lows on six, and rigs on the arc at about ten. So a Rifter's four highs
// and a Machariel's eight are centred on the same point and grow outwards from
// it, which is what keeps a hull recognisable as its own shape rather than as a
// queue of boxes whose start happens to be shared.
//
// Everything is on one circle. There is no inner ring -- putting rigs on their
// own smaller circle was what made this read as a diagram of a ship rather than
// as the ship's own window.
//
// A slot is also *rotated to the circle*: the box tilts to sit tangentially, and
// the icon inside it counter-rotates so it stays upright. That is the single
// thing that makes a row of boxes read as a ring rather than as beads threaded
// on one, and it is what the reference does too -- there, by rotating a
// full-diameter wrapper and pinning the slot to its top edge.
const RING_SLOT_STEP_DEG = 10.2;   // measured across all four of the groups
const RING_MAX_FAMILY_SPAN = 80;   // a family wider than this tightens its own step
const RING_RADIUS = 0.42;          // 251 of a 598 px ring

// Anchors in degrees clockwise from twelve o'clock.
//
// Subsystems and services share the anchor the reference leaves free between
// lows and rigs. Nothing that has one has the other -- subsystems are strategic
// cruisers, services are structures -- so the collision cannot happen, and
// giving each its own anchor would mean inventing two positions the reference
// does not have.
//
// The counts are not written on the ring. There is no radius that is outside
// the slots and still inside the box, and the gap between the ring and the hull
// render is about forty pixels -- a label in either place lands on something.
// They go in the legend under the header instead, colour-keyed to the slot
// borders, which also gives the rarer families a name they would otherwise only
// have in a tooltip.
export const RING_FAMILIES = [
  { family: "high", label: "High", centre: 0 },
  { family: "med", label: "Mid", centre: 90 },
  { family: "low", label: "Low", centre: 180 },
  { family: "subsystem", label: "Subsystem", centre: 250 },
  { family: "service", label: "Service", centre: 250 },
  { family: "rig", label: "Rig", centre: 296.5 },
];

// ---- the ring ----

// Every slot on the hull, each with the angle it sits at.
//
// A family is centred on its anchor, so it grows both ways from it as the hull
// carries more. A family wide enough to reach its neighbour tightens its own
// step instead, and reports the factor so the boxes can shrink with it --
// tightening one without the other is how a ring of overlapping modules
// happens. Eight slots is the widest anything that flies has, at 71 degrees, so
// this is the path nothing takes.
function ringPlacements(ship) {
  const placements = [];
  for (const entry of RING_FAMILIES) {
    const filled = (ship.slots && ship.slots[entry.family]) || [];
    const total = filled.length +
      (Number(ship.emptySlots && ship.emptySlots[entry.family]) || 0);
    if (total <= 0) continue;

    const span = (total - 1) * RING_SLOT_STEP_DEG;
    const scale = span > RING_MAX_FAMILY_SPAN ? RING_MAX_FAMILY_SPAN / span : 1;
    const step = RING_SLOT_STEP_DEG * scale;
    const start = entry.centre - (((total - 1) * step) / 2);
    for (let index = 0; index < total; index += 1) {
      placements.push({
        family: entry.family,
        slot: filled[index] || null,
        degrees: start + (step * index),
        scale,
      });
    }
  }
  return placements;
}

function slotMarkup(placement) {
  const radians = (placement.degrees - 90) * Math.PI / 180;
  const left = 50 + (Math.cos(radians) * RING_RADIUS * 100);
  const top = 50 + (Math.sin(radians) * RING_RADIUS * 100);
  // `--deg` both places the box on the circle and tilts it to sit on the
  // tangent; the art inside undoes the tilt so the icon stays upright.
  const position = "left:" + left.toFixed(3) + "%;top:" + top.toFixed(3) +
    "%;--deg:" + placement.degrees.toFixed(2) + "deg" +
    (placement.scale < 1 ? ";--slotscale:" + placement.scale.toFixed(3) : "");
  const classes = placement.family;
  const slot = placement.slot;

  if (!slot) {
    // An empty slot is a box the same size as a filled one, faintly drawn --
    // that is what the reference does, and it is what makes a half-fitted hull
    // read as a hull with room left rather than as a hoop with holes in it.
    // CCP's own `slotleft` texture is not used here: it is a circle, and it
    // cannot sit in a box that is rotated to the ring without reading as a
    // second, wrong ring.
    return '<div class="slot ' + classes + ' empty" style="' + position + '" title="Empty ' +
      placement.family + ' slot"></div>';
  }

  const name = slot.typeName || ("Type " + slot.typeID);
  const charge = slot.chargeName
    ? " [" + slot.chargeName + (slot.chargeQuantity > 1 ? " x" + slot.chargeQuantity : "") + "]"
    : "";
  const damage = Number(slot.damage) || 0;
  const body = art && art.available
    ? thumb("art", "icon", slot.typeID)
    : '<span class="name">' + esc(name) + "</span>";
  return '<div class="slot ' + classes + (slot.online ? "" : " off") +
    '" style="' + position + '" title="' + esc(name + charge +
      (slot.online ? "" : " (offline)") +
      (damage > 0 ? " — " + Math.round(damage * 100) + "% damaged" : "")) + '">' +
    chrome("frame", "fitting/moduleframe") +
    body +
    (slot.chargeTypeID
      ? '<span class="charge" title="' + esc(slot.chargeName || "") + '">' +
        (slot.chargeQuantity > 1 ? slot.chargeQuantity : "●") + "</span>"
      : "") +
    (damage > 0 ? '<span class="dmg" style="right:auto;width:' +
      Math.round(Math.min(1, damage) * 50) + 'px"></span>' : "") +
    "</div>";
}

export function ringMarkup(ship) {
  const pieces = [];

  // CCP's own base circle behind everything. It is the single texture that
  // makes this read as the fitting window rather than as a web page with
  // circles on it.
  const backdrop = chrome("chrome", "fitting/fittingbase_basecircle");
  if (backdrop) pieces.push(backdrop);

  const hullArt = art && art.available
    ? ' style="background-image:url(' + artURL("render", ship.typeID) + ")," +
      "url(" + artURL("icon", ship.typeID) + ')"'
    : "";
  pieces.push('<div class="hull"' + hullArt + ">" +
    (art && art.available ? "" :
      '<span class="hullname">' + esc(ship.typeName || ("Type " + ship.typeID)) + "</span>") +
    "</div>");

  for (const placement of ringPlacements(ship)) pieces.push(slotMarkup(placement));

  // The wrapper is what the ring measures itself against: it is the box left
  // over after the header, so the ring can take the smaller of its two axes and
  // fit without the pane ever scrolling.
  return '<div class="ringwrap"><div class="ring">' + pieces.join("") + "</div></div>";
}

// ---- cargo ----

function holdMarkup(hold) {
  const capacity = Number(hold.capacityM3) || 0;
  const used = Number(hold.usedM3) || 0;
  const fraction = capacity > 0 ? Math.min(1, used / capacity) : 0;
  const items = hold.items || [];
  const badge = HOLD_ICONS[hold.key];
  return '<div class="hold"><div class="hh">' +
    (badge && art && art.available
      ? '<span class="thumb" style="width:16px;height:16px;flex:0 0 16px;border:0;' +
        "background:center/contain no-repeat url(" + artURL("chrome", badge) + ')"></span>'
      : "") +
    "<b>" + esc(hold.label) + "</b>" +
    '<span class="m3">' + fitM3(used) +
    (capacity > 0 ? " / " + fitM3(capacity) : "") + "</span></div>" +
    '<div class="bar"><i class="' + (fraction > 0.9 ? "full" : "") +
    '" style="width:' + (fraction * 100).toFixed(1) + '%"></i></div>' +
    (items.length
      ? "<ul>" + items.map((item) =>
        "<li>" + thumb("thumb", "icon", item.typeID) +
        '<span class="nm">' + esc(item.typeName || ("Type " + item.typeID)) + "</span>" +
        '<span class="qty">' + Number(item.quantity || 0).toLocaleString() +
        (item.volumeM3 ? " · " + fitM3(item.volumeM3) : "") + "</span></li>").join("") +
        "</ul>"
      : '<div class="empty">Empty.</div>') +
    "</div>";
}

export function cargoMarkup(cargo) {
  if (!cargo) return '<p class="fitnote">No holds to read.</p>';
  if (cargo.available === false) {
    return '<p class="fitnote">Cargo: ' + esc(cargo.reason || "not readable.") + "</p>";
  }
  const holds = (cargo.holds || []).filter((hold) =>
    (hold.items || []).length > 0 || Number(hold.capacityM3) > 0);
  return (holds.length ? '<div class="holds">' + holds.map(holdMarkup).join("") + "</div>" : "") +
    (cargo.reason ? '<p class="fitnote">' + esc(cargo.reason) + "</p>" : "") +
    (cargo.capacitySource === "hull"
      ? '<p class="fitnote warn">Hold sizes are the hull’s catalogue figures. ' +
        "Cargo expanders and rigs are not counted, because this hull has no " +
        "inventory to build a fitted state from.</p>"
      : "");
}
