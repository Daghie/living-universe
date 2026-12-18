// ---- the Atlas's claim layers ----
// The shape of a claim, and who is moving across it.
//
// WHAT THIS ADDS THAT A TABLE CANNOT, and why the tables it replaced are gone.
// A row of a territories table prints `operatingSystemIDs` as its `.length`, a
// single number, because a list of ninety system IDs is not a table cell. The
// number says a corporation may work ninety systems. It cannot say that five of
// them are on the far side of a low-security pipe in another region, which is
// the fact a fleet commander opened the tab for.
//
// Three rules the drawing keeps, each of them load-bearing:
//
//   Faction selections draw one combined territory boundary. Corporation
//   selections draw their individual bases' operating areas.
//
//   The outline is a rendering of a set of systems, not a border. Stars inside
//   stay at full brightness so the set stays countable; stars outside dim
//   rather than disappear, because the claim only has a shape against them.
//
//   A faction's border runs around the whole country -- smoothed, and carried
//   along the routes between parts that do not touch -- and the ground inside it
//   that nobody claims is filled a shade lighter than the ground that is. The
//   claim is still the set of systems; the lighter shade is what says so.
//
//   A filled pip is a materialized hull and a hollow one is a virtual position.
//   Only the filled one is on a grid, and only the filled one can be found or
//   shot. Merging them is the single most misleading thing this overlay could
//   do, which is why the panel asked the server to stop merging them.
//
//   The population moves in fleets, and the map draws one marker per fleet
//   with the gate route it is on -- a job for the icon, the owner for the
//   colour, an arrow for motion -- rather than one pip per hull. The pips stay
//   available for the hulls that are in no fleet. The route is the real gate
//   path the runtime is flying, never a straight line between the ends, and
//   the arrow points at the next system on it rather than at the destination.
//
// The stage is the Atlas's one `createMapView`. What is territory-specific is
// here: the colour buckets, the paint passes, the tooltip bodies, the key, and
// the switches the Atlas's layer panel turns. Each layer asks for its own read,
// and only while it is on.

import { duration, el, esc, iskShort, noteRead, paint, secClass,
  securityBandIndex } from "./core.js";
import { BLOB_MERGE_DISTANCE, BLOB_SIGMA, blobPartition, blobRings, fillHoles, neckPoints,
  tracePath } from "./blob.js";
import {
  loadStarmap, mapGatePath, mapIndexOf, mapRegionIndexOf, mapRegionName,
  mapRegionNameAt, mapSystemAt, mapSystems, starmapReady,
  MAP_BANDS, MAP_FACTION_COLOURS, MAP_HEAT_COLOURS, MAP_SECURITY_COLOURS,
  MS_ID, MS_NAME, MS_SEC, MS_X, MS_Y,
} from "./map.js";
import { art, artBitmap, artURL, thumb } from "./art.js";
import { baseID } from "./links.js";
import { atlas } from "./atlasView.js";

/* Exported for the same reason `territoryView` is: a test needs to read what
   the map is showing without scraping it back out of a canvas, which cannot be
   scraped at all. */
export let territoryMapPick = "none";
export let territoryMapFill = "territory";
export let territoryMapColour = "sec";
export let territoryMapShips = false;
// Which system names are drawn. Three states rather than two: a base is named at
// every zoom because a headquarters you have to hunt for is one the map failed to
// show you -- but a stage being read for the shape of a border is a stage where
// even the base names are in the way, so "none" turns off the labels the other
// two modes treat as never optional.
export let territoryMapNameMode = "bases";
const NAME_MODES = [
  ["bases", "Bases only"],
  ["all", "Every system"],
  ["none", "None"],
];
export let territoryMapPinned = 0;
// The fleet overlay: one marker per flight and the route it is on, or in flow
// mode one weight per gate instead. Fleets and routes are on by default and
// the per-hull pips are off, because a badge per fleet is the answer the pips
// were approximating one dot at a time; the pips are still there for the hulls
// in no fleet.
export let territoryMapFleets = true;
export let territoryMapRoutes = true;
export let territoryMapFlow = false;
export let territoryMapPinnedFleet = "";
// What the number in the corner of a fleet badge counts. Ships by default,
// because "how many hulls" is the question a marker on a map is first asked;
// the tier is the other one -- which of the four rungs the fleet flies on, from
// Ventures to Orca-boosted exhumers -- and the badge has room for one of the two.
export let territoryMapFleetTier = false;
// Whether the ore and moon geology overlay is on. Off by default: it answers a mining
// question on a tab whose first question is a claim's shape, and an overlay
// covering six hundred stars is one you ask for rather than one you arrive in.
export let territoryMapOre = false;
// Whether the key inside the stage is unfolded. Open on arrival, because a
// vocabulary nobody knows is there is a vocabulary nobody reads.
export let territoryMapKeyOpen = true;
// The four layers the Atlas's panel adds, each a switch on a pass that used to
// be tied to the fill. The claim was drawn only under the territory fill, which
// made "whose ground is the busy lowsec in" a question with no picture; now the
// claim is a layer and the fill is only the colour of the stars.
export let territoryMapClaims = true;
// Pirate hunting grounds, the dashed contour inside the claim pass.
export let territoryMapHunts = true;
// Base badges, supply routes, the registered-HQ marker, base names and the crest
// on a region tile: everything that says where a corporation is seated.
export let territoryMapBases = true;
// A halo per system in proportion to its recorded activity weight.
export let territoryMapHeat = false;

// The last /api/territory answer, handed in rather than imported: the Atlas
// reads the route once per poll and gives the same answer to this module and to
// the cluster tier's tiles, so the borders and the tile wash are one read.
let payload = null;
// Whether the Atlas is showing the claim layers. Every loader below asks this
// first, which is what makes a layer nobody can see cost no request.
let visible = false;

// The Atlas's own render, handed in when it first draws. Everything this module
// changes -- a toggle, the scope, a walk landing -- also changes the layer panel
// and the bar beside the stage, and those are painted by atlas.js. So this asks
// for the whole Atlas to repaint rather than growing a second writer of them.
let repaintTab = null;
export function onTerritoryMapChange(fn) { repaintTab = fn; }
function repaint() {
  if (repaintTab) repaintTab(); else renderTerritoryMap();
}

/* --- corporation colours ---
   Assigned by position in the payload's own corporation order, which the audit
   sorts by corporationID -- so a corporation keeps its colour between polls and
   between selections rather than changing hue when a neighbour is placed.

   None of them is amber. That is the same constraint the Map tab's marks are
   picked under and for the same reason: amber is "your pilot" on this very
   canvas, drawn by this very painter, and a claim the colour of the where-am-I
   ring is the one confusion a legend cannot talk you out of. */
const TERR_ACCENTS = [
  "#6fc3ff", "#ef7fbf", "#a48bf0", "#4fd1c5",
  "#8fce5a", "#e8845a", "#7f9ff0", "#d178c8",
];

/* --- faction colours ---
   An empire is not told apart on this stage by where it sits in a list. It is
   told apart by being the empire it is, and every operator reading this panel
   already knows what colour that is -- so the border is drawn in the colour the
   game itself dresses the faction in rather than in the next hue off a ramp.
   The ramp above stays for a faction this table has never heard of.

   The table itself now lives in map.js, because the Map tab's cluster tier
   washes a region tile in the same colour this view outlines a border in: two
   drawings of one claim that disagreed about what colour the Republic is would
   be two drawings nobody could read together. */
const FACTION_COLOURS = MAP_FACTION_COLOURS;

// A corporation is its faction's colour, stepped. The empire has to stay
// recognisable when one of its corporations is selected on its own, and two
// corporations of one empire still have to be told apart on a stage showing
// both -- so the hue is the faction's and the step is the corporation's
// position in it. The first member gets the faction colour untouched, which is
// what makes a single-corporation selection read as that empire.
const CORP_STEPS = [0, 0.3, -0.26, 0.55, -0.45, 0.72, -0.6];

const hexOf = (value) => {
  const clamped = Math.max(0, Math.min(255, Math.round(value)));
  return clamped.toString(16).padStart(2, "0");
};

// Toward white for a positive step, toward the stage's own background for a
// negative one. Darkening toward black instead would take a brown corporation
// to something indistinguishable from the space behind it.
function step(colour, amount) {
  if (!amount) return colour;
  const channels = [1, 3, 5].map((at) => parseInt(colour.slice(at, at + 2), 16));
  const target = amount > 0 ? [255, 255, 255] : [16, 22, 29];
  const weight = Math.abs(amount);
  return "#" + channels.map((value, index) =>
    hexOf(value + (target[index] - value) * weight)).join("");
}
// The registered-headquarters marker, and the only amber on this view: it is a
// disagreement between two tables rather than a claim, which is what every
// other warning on this panel is drawn in.
const TERR_REGISTERED = "#e0b341";
// The neutral ramp claim depth is stacked in. One hue, eight steps of alpha:
// four corporations drawn as four tinted fills is a mush, and the thing worth
// reading off a faction is how many of them may work each system.
const TERR_DEPTH = "#6f86a0";

// A pirate's hunting ground: the lowsec it works, which is not the space it
// holds. One colour for every pirate faction rather than a shade of each one's
// own, because the thing being said is "this is the other kind of ground" and a
// dark-gold hunting ground under a dark-gold border says the opposite. Drawn
// only while that faction or one of its corporations is selected -- on the
// all-factions view it would be nine more outlines over the borders the view
// exists to show.
const TERR_HUNT = "#c05c84";

// The security ramp again, dimmed to what a star outside the claim is worth.
// Not a fifth colour: the same three, at the brightness of context.
const TERR_OUTSIDE = ["#2e5c42", "#6f5c2a", "#6a352c"];

const FILLS = [
  ["territory", "Territory"],
  ["activity", "Recent activity"],
  ["ships", "Undocked density"],
];
const SYSTEM_COLOURS = [
  ["sec", "Sec"], ["pilots", "Pilots in space"], ["hauler", "Haulers in space"],
  ["miner", "Miners in space"], ["shuttle", "Shuttles in space"],
  ["police", "Security pilots in space"], ["mining_support", "Mining support in space"],
];
// Label, colour, and icon, in that order -- and the icon is the load-bearing
// one. Colour alone puts the whole vocabulary on hue: it dies at a glance on a
// stage already carrying a security ramp and a claim tint, it dies outright for
// a red-green colourblind operator, and six dots of six colours is a legend you
// have to keep re-reading. A picture of the job survives all three, and it is
// the only one of the three that can be read without the legend at all.
const BASE_TYPES = {
  headquarters: ["Headquarters", "#ffffff", "flag"],
  mining: ["Mining outposts", "#8fce5a", "ore"],
  industry: ["Industrial outposts", "#e8845a", "gear"],
  defence: ["Defence outposts", "#ef7fbf", "shield"],
  escort: ["Escort outposts", "#a48bf0", "escort"],
  patrol: ["Patrol outposts", "#4fd1c5", "watch"],
  other: ["Other outposts", "#6fc3ff", "dot"],
};

// The icons, as drawing instructions in a unit box with y pointing down. One
// table for both surfaces: the canvas traces these and the legend emits the
// same instructions as SVG, because a key whose gear has different teeth from
// the map's gear is a key that has to be distrusted.
//
// Four primitives, and no more, because every one of them has to exist twice --
// once against a 2D context and once as path data:
//
//   ["line", [[x, y], ...]]   an open stroked polyline
//   ["shape", [[x, y], ...]]  a closed filled polygon
//   ["arc", cx, cy, r, from, to]  a stroked arc, angles in degrees, clockwise
//   ["dot", cx, cy, r]        a filled disc
const radians = (degrees) => (degrees * Math.PI) / 180;

const GLYPH_ICONS = {
  // A flag on a pole. The headquarters, and the one marker that has to read as
  // "the seat of something" rather than as a trade.
  flag: [
    ["line", [[-0.52, -0.95], [-0.52, 0.95]]],
    ["shape", [[-0.52, -0.88], [0.74, -0.5], [-0.52, -0.12]]],
  ],
  // ORE's own mark: a rounded plate with a core in the middle of it. Three
  // lumps of rock were drawn here first and were honest about the cargo but said
  // nothing about who was carrying it -- and every player who has flown a
  // Retriever knows this outline already, which is a legend you do not have to
  // print. One table, so the mining outpost and the mining fleet change
  // together: they were never two different jobs.
  ore: [
    ["line", [[-0.86, -0.42], [-0.58, -0.74], [0.58, -0.74], [0.86, -0.42],
      [0.86, 0.42], [0.58, 0.74], [-0.58, 0.74], [-0.86, 0.42], [-0.86, -0.42]]],
    ["dot", 0, 0, 0.27],
  ],
  // A gear: a hub and four teeth on the diagonals. Six teeth were tried and
  // came out a snowflake -- at this size the teeth have to be further apart
  // than they are wide or the whole icon fills in.
  gear: [
    ["arc", 0, 0, 0.64, 0, 360],
    ...[45, 135, 225, 315].map((degrees) => {
      const cos = Math.cos(radians(degrees));
      const sin = Math.sin(radians(degrees));
      return ["line", [[cos * 0.76, sin * 0.76], [cos * 1.12, sin * 1.12]]];
    }),
  ],
  // A shield. The only icon here whose meaning a player knows before the legend.
  shield: [["line", [[-0.72, -0.78], [0.72, -0.78], [0.72, 0.1], [0, 0.88],
    [-0.72, 0.1], [-0.72, -0.78]]]],
  // Two chevrons in formation: an escort is a thing that flies beside another
  // thing, and a convoy marking is how that is drawn everywhere else.
  escort: [
    ["line", [[-0.78, -0.1], [0, -0.82], [0.78, -0.1]]],
    ["line", [[-0.78, 0.72], [0, 0], [0.78, 0.72]]],
  ],
  // An open eye. A patrol is the empire's watch, and a ring with a ship in it
  // reads as an orbit -- which is a route, and routes are already drawn.
  watch: [
    ["arc", 0, 0.72, 1.15, 218, 322],
    ["arc", 0, -0.72, 1.15, 38, 142],
    ["dot", 0, 0, 0.3],
  ],
  dot: [["dot", 0, 0, 0.52]],
  // The fleet jobs with no base to borrow an icon from. A crate for a freight
  // convoy: the gear is already the industrial outpost, and a convoy is the
  // thing the outpost sends. Two crossed blades for a pirate deployment, the
  // one icon here that means "here to fight you". A tent on a ground line for
  // a gate camp, which is sitting still by definition.
  crate: [
    ["line", [[-0.8, -0.55], [0.8, -0.55], [0.8, 0.8], [-0.8, 0.8], [-0.8, -0.55]]],
    ["line", [[-0.8, -0.1], [0.8, -0.1]]],
    ["line", [[0, -0.55], [0, 0.8]]],
  ],
  blades: [
    ["line", [[-0.8, -0.8], [0.8, 0.8]]],
    ["line", [[0.8, -0.8], [-0.8, 0.8]]],
    ["dot", -0.8, -0.8, 0.22],
    ["dot", 0.8, -0.8, 0.22],
  ],
  camp: [
    ["line", [[-0.9, 0.7], [0.9, 0.7]]],
    ["line", [[-0.7, 0.7], [0, -0.75], [0.7, 0.7]]],
    ["line", [[-0.22, 0.7], [0, 0.25], [0.22, 0.7]]],
  ],
  // A horseshoe magnet for a salvage wing: the tractor beam is the salvager's
  // tool, and a wreck is too many shapes to draw at this size.
  salvage: [
    ["arc", 0, 0.05, 0.62, 0, 180],
    ["line", [[-0.62, 0.05], [-0.62, -0.85]]],
    ["line", [[0.62, 0.05], [0.62, -0.85]]],
    ["line", [[-0.9, -0.5], [-0.34, -0.5]]],
    ["line", [[0.34, -0.5], [0.9, -0.5]]],
  ],

  // ---- the crests ----------------------------------------------------------
  //
  // A headquarters wears its faction's mark rather than the generic flag. The
  // flag says "the seat of something" and nothing more, which is the right
  // answer only while you do not know whose seat it is -- and on this stage you
  // always do, because the claim around it is drawn in that faction's colour.
  // The crest says both at once, and it survives being read at the size a
  // marker is actually drawn at, which is the whole constraint.
  //
  // These are schematic, not traced: four primitives in a 16 px box cannot carry
  // CCP's artwork, and a faithful outline at this size fills in and becomes a
  // blob. Each one keeps the silhouette a player recognises -- the crown, the
  // ring-and-S, the crested shield, the broken ring, the horned head -- and
  // drops everything inside it. The flag is still the fallback for a faction
  // this table has not heard of.

  // Amarr: the crown over the central stone.
  amarr: [
    ["line", [[-0.95, -0.12], [-0.52, -0.72], [0, -0.22], [0.52, -0.72], [0.95, -0.12]]],
    ["shape", [[0, -0.05], [0.44, 0.42], [0, 0.95], [-0.44, 0.42]]],
  ],
  // Caldari: the interlock inside the ring.
  caldari: [
    ["arc", 0, 0, 0.94, 0, 360],
    ["arc", 0, -0.44, 0.46, 170, 355],
    ["arc", 0, 0.44, 0.46, 5, 190],
  ],
  // Gallente: the crested shield. The plain shield is the defence outpost, so
  // this one carries the crest inside it and is never drawn without it.
  gallente: [
    ["line", [[-0.78, -0.82], [0.78, -0.82], [0.78, 0.06], [0, 0.94], [-0.78, 0.06], [-0.78, -0.82]]],
    ["line", [[0, -0.52], [0, 0.52]]],
    ["line", [[-0.44, -0.26], [0, 0.1], [0.44, -0.26]]],
  ],
  // Minmatar: the broken ring closed by two inward prongs.
  minmatar: [
    ["arc", 0, 0, 0.9, 132, 408],
    ["line", [[-0.6, -0.67], [0, -0.06], [0.6, -0.67]]],
    ["dot", 0, 0.34, 0.24],
  ],
  // Guristas: the horned head, eyes open.
  guristas: [
    ["line", [[-0.62, -0.2], [-0.3, -0.76], [0.3, -0.76], [0.62, -0.2], [0.4, 0.54],
      [0, 0.92], [-0.4, 0.54], [-0.62, -0.2]]],
    ["line", [[-0.52, -0.62], [-0.92, -0.98]]],
    ["line", [[0.52, -0.62], [0.92, -0.98]]],
    ["dot", -0.25, 0, 0.17],
    ["dot", 0.25, 0, 0.17],
  ],
  // Angel Cartel: the horns.
  angels: [
    ["line", [[0, 0.92], [-0.55, 0.12], [-0.88, -0.92]]],
    ["line", [[0, 0.92], [0.55, 0.12], [0.88, -0.92]]],
    ["line", [[-0.55, 0.12], [0.55, 0.12]]],
  ],
  // Blood Raiders: the skull.
  blood: [
    ["line", [[-0.7, -0.24], [-0.44, -0.82], [0.44, -0.82], [0.7, -0.24], [0.54, 0.34],
      [0.26, 0.44], [0.26, 0.9], [-0.26, 0.9], [-0.26, 0.44], [-0.54, 0.34], [-0.7, -0.24]]],
    ["dot", -0.3, -0.2, 0.18],
    ["dot", 0.3, -0.2, 0.18],
  ],
  // Sansha: the slatted sphere.
  sansha: [
    ["arc", 0, 0, 0.92, 0, 360],
    ["line", [[-0.66, -0.32], [0.66, -0.32]]],
    ["line", [[-0.82, 0.04], [0.82, 0.04]]],
    ["line", [[-0.6, 0.4], [0.6, 0.4]]],
  ],
  // Serpentis: the folded plate.
  serpentis: [
    ["line", [[-0.9, -0.7], [0.4, -0.7], [0.9, -0.06], [0.9, 0.7], [-0.4, 0.7],
      [-0.9, 0.06], [-0.9, -0.7]]],
    ["line", [[-0.34, -0.34], [0.34, 0.34]]],
  ],
};

// Which crest a faction wears. Keyed by the faction ID rather than by its name,
// because the name is whatever the corporation table happens to say and the ID
// is what the placement decided with.
const FACTION_ICONS = {
  500001: "caldari", 500002: "minmatar", 500003: "amarr", 500004: "gallente",
  500010: "guristas", 500011: "angels", 500012: "blood", 500019: "sansha",
  500020: "serpentis",
};

// The badge every icon sits in: an octagon, dark-filled and edged in the type's
// colour. A backing plate rather than a bare pictogram, because the icon has to
// survive being drawn over a claim tint, a gate line and a star at once -- and
// because a uniform plate is what makes six different pictures scan as one
// vocabulary instead of six pieces of clip art.
const GLYPH_BADGE = [[-0.62, -1], [0.62, -1], [1, -0.62], [1, 0.62],
  [0.62, 1], [-0.62, 1], [-1, 0.62], [-1, -0.62]];
// Badge radius on the canvas, in screen pixels, and how much of it the icon
// gets. Nearly twice the 5 px square this replaces: a marker the size of a star
// is a marker that reads as a star, which was half the complaint.
const GLYPH_RADIUS = 9.4;
const ICON_SCALE = 0.58;

// ---- marker styles ---------------------------------------------------------
//
// The glyphs above are drawn, and drawn on purpose: four primitives in a 16 px
// box, one table feeding both the canvas and the legend, every picture chosen
// to survive being read at the size a marker is actually drawn at. That is the
// default and it stays the default -- on a stage of a thousand markers, legible
// beats recognisable.
//
// The other two styles spend some of that legibility on recognition. The
// client's own art is already on this machine for the fitting ring, and a
// player who has flown a Retriever knows the Retriever's icon faster than they
// learn that a rounded plate with a core in it means mining. Which trade is
// worth making depends on the stage: a cluster-wide view is scanned and wants
// the glyphs, a constellation is read and can afford the art.
//
//   glyph  the traced vocabulary, for both
//   hull   fleets wear their own lead hull's icon; bases wear window icons
//   eveui  both wear the client's window icons
//
// Three styles and not four because a base has no hull to wear. A base is a
// place, and the only art in the client that means a place is the icon it puts
// on a window title bar.
export let territoryMapIcons = "glyph";
const ICON_STYLES = [
  ["glyph", "Drawn glyphs"],
  ["hull", "Ship art"],
  ["eveui", "EVE UI icons"],
];

// The client's window icons, keyed the way BASE_TYPES and FLEET_KINDS are keyed
// so the three tables stay readable against each other. Anything missing from
// the cache falls back to the drawn glyph rather than to a wrong picture --
// `other` is the client's own word for "none of the above" and is only ever
// reached by a kind that means it.
const BASE_WINDOW_ICONS = {
  headquarters: "corporation", mining: "miningledger", industry: "industry",
  defence: "concord", escort: "fleet", patrol: "securitystatus", other: "other",
};
// The wing, not the outpost that sent it: a mining fleet carries ore and the
// outpost keeps the ledger, so the two stay two marks instead of one drawn
// twice in the same system.
const FLEET_WINDOW_ICONS = {
  mining: "orehold", freight: "cargo", patrol: "securitystatus", escort: "fleet",
  defence: "concord", raid: "criminal", camp: "stop", other: "other",
};
const windowIcon = (name) => "windowicons/" + name;

// How much of a badge an inset bitmap gets. Less than the glyph's share of it
// looks like, because CCP's icons carry their own transparent margin and the
// drawn glyphs do not -- matching the two by their box would draw the art
// visibly smaller than the glyph it replaced.
const ART_SCALE = 0.82;

// Badge radius per style. The art styles are bigger because a 64 px icon shrunk
// into the 11 px square a glyph lives in is a smudge: the glyphs were drawn for
// that square and CCP's icons were not. Ship art gets the most room, because a
// hull silhouette is the one picture here whose entire content is its shape.
const BASE_RADII = { glyph: GLYPH_RADIUS, hull: 11.5, eveui: 11.5 };

/* How much bigger every marker is drawn at the top of the zoom.

   Furthest in there are a dozen stars on the whole stage and all the room in the
   world, and a badge that is 21 px across there is a badge that has stopped
   using the zoom for anything. It is one multiplier on the two radii rather than
   a second set of sizes, because everything else the markers draw -- the state
   rings, the heading arrow, the ring they stand on, the hit target -- is already
   expressed off those radii, so the whole marker grows together. */
const MARK_ZOOM = [1.8, 2.5];
const MARK_GROWTH = 0.4;
function markGrow() {
  const scale = view && view.camera ? view.camera.scale : 0;
  const ramp = (scale - MARK_ZOOM[0]) / (MARK_ZOOM[1] - MARK_ZOOM[0]);
  return 1 + MARK_GROWTH * Math.max(0, Math.min(1, ramp));
}
const baseRadius = () => (BASE_RADII[territoryMapIcons] || GLYPH_RADIUS) * markGrow();

/* ================================================================
   The ring a star's markers stand on.

   One ring, shared. An outpost takes a slot exactly as a fleet does, which is
   the only arrangement in which the two cannot be drawn on top of each other --
   two passes each placing its own markers round the same star will always
   collide, whatever either one does about it. The ring never closes over the
   star itself, and its radius grows with the number of slots, so the markers on
   it never touch however many a system is holding.

   There are two rings, and the zoom chooses between them. Open -- zoomed in,
   with room to spare -- every marker has its own slot. Closed, the slots are one
   per *kind*: one for each type of outpost, one for the mining fleets, one for
   the patrols, and the fleets within a kind stack, offset by a sliver each.
   Stacking them all into one pile was worse than the fan it replaced: eight
   badges in one line is a smear that says nothing about what is in it, where
   three stacks of two or three still say mining, freight, escort at a glance.

   The two rings are interpolated rather than switched between, on the rule every
   cross-fade on this canvas follows: a marker that jumps position mid-zoom is a
   marker you lose track of.
   ================================================================ */

// Stars sit ~56 grid units apart, so at scale s the shortest thing on the stage
// is a 56s px jump -- and that jump is all the room a star's markers have.
const MAP_JUMP_GRID = 56;
const MARK_GAP = 2.6;
const MARK_STAR_RADIUS = 5.5;
// The stack, cascading up and to the left, so what each badge underneath keeps
// showing is its lower-right corner -- which is where its ship count is, and the
// one part of a covered badge worth keeping. Capped, because a pile of eight
// offset eight times is the smear again, said more slowly.
const MARK_STACK_STEP = [-3.4, -3];
const MARK_STACK_DEEP = 4;

/* How far open the ring is: 0 at the closed one, 1 at the open one.

   `width` is the open ring's width across, so it stays shut until that ring
   would fit inside a jump and is fully open at half a jump again -- and a system
   holding more markers, or a marker style drawing bigger ones, is one that needs
   more zoom before it opens, rather than a threshold that has to be tuned again
   behind every such change. */
function fanOpen(width) {
  const jump = MAP_JUMP_GRID * (view.camera ? view.camera.scale : 0);
  return Math.max(0, Math.min(1, (jump - width) / (width * 0.5)));
}

// Wide enough that neighbouring slots clear each other, and never so tight that
// the ring sits on the star it belongs to.
function ringRadius(n, r) {
  const clear = MARK_STAR_RADIUS + r + MARK_GAP;
  if (n <= 1) return clear;
  return Math.max(clear, (r + MARK_GAP) / Math.sin(Math.PI / n));
}

const ringSlot = (index, n, radius) => {
  const angle = -Math.PI / 2 + (index / n) * Math.PI * 2;
  return [Math.cos(angle) * radius, Math.sin(angle) * radius];
};

/* Every marker on one star placed, as `token -> [dx, dy]` from the star.

   `items` is `{ token, group }` in ring order, already sorted so a kind's
   members are consecutive: the closed ring puts a kind in one slot and the open
   one fans that kind's members out from around where that slot was, so opening
   is markers spreading rather than markers changing places. */
function placeMarks(items) {
  const r = Math.max(fleetRadius(), baseRadius());
  const groupAt = new Map();
  const groups = [];
  for (const item of items) {
    if (!groupAt.has(item.group)) { groupAt.set(item.group, groups.length); groups.push([]); }
    groups[groupAt.get(item.group)].push(item.token);
  }
  const openRadius = ringRadius(items.length, r);
  const shutRadius = ringRadius(groups.length, r);
  const open = fanOpen((openRadius + r) * 2);
  const out = new Map();
  items.forEach((item, index) => {
    const g = groupAt.get(item.group);
    const deep = Math.min(groups[g].indexOf(item.token), MARK_STACK_DEEP);
    const step = deep - (Math.min(groups[g].length, MARK_STACK_DEEP + 1) - 1) / 2;
    const [ox, oy] = ringSlot(index, items.length, openRadius);
    const [sx, sy] = ringSlot(g, groups.length, shutRadius);
    const shut = [sx + step * MARK_STACK_STEP[0], sy + step * MARK_STACK_STEP[1]];
    out.set(item.token, [shut[0] + (ox - shut[0]) * open, shut[1] + (oy - shut[1]) * open]);
  });
  return out;
}

// Where every marker went this frame, by system. Built once by `paintOver`
// before anything is drawn, because the base pass and the fleet pass have to be
// placing markers out of one arrangement rather than two.
let markSlots = new Map();
const markSlotAt = (systemID, token) =>
  ((markSlots.get(Number(systemID)) || new Map()).get(token)) || [0, 0];

/* The markers one frame's stars are wearing, in ring order.

   Outposts first and fleets after, each sorted by kind, so the ring is stable
   frame to frame: markers that reshuffle because a fleet's row arrived in a
   different order are markers that flicker. An outpost is its own kind -- there
   is one per type in a system by construction, so outposts never stack. */
function buildMarkSlots(bases, rows) {
  const items = new Map();
  const add = (systemID, token, group) => {
    const id = Number(systemID) || 0;
    if (!items.has(id)) items.set(id, []);
    items.get(id).push({ token, group });
  };
  for (const [systemID, types] of bases) {
    for (const type of [...types.keys()].sort()) add(systemID, "base:" + type, "base:" + type);
  }
  for (const row of [...rows].sort((a, b) => String(a.kind).localeCompare(String(b.kind)))) {
    if (fleetCrossing(row)) continue;
    add(row.systemID, "fleet:" + row.flightID, "fleet:" + row.kind);
  }
  markSlots = new Map([...items].map(([id, list]) => [id, placeMarks(list)]));
}

// A decode landing is a frame, not a render: nothing in the payload changed and
// repainting the tab would rebuild the bar and the column to draw one icon.
const scheduleFrame = () => { if (view) view.schedule(); };

// A bitmap and how it sits in its badge, or null for "draw the glyph".
//
// The two art families want opposite treatment, and finding that out is what
// the `fill` flag records. A window icon is line art on transparency: inset it
// the way a glyph is inset and the plate around it is the frame, exactly as
// before. A ship icon is not an icon at all -- it is a 64 px render on its own
// opaque square -- so inset, it is a photograph pasted onto a plate, with the
// render's background making a visible box inside the badge. Filled to the rim
// and clipped to the badge it is the plate instead, and the marker reads as a
// porthole onto the hull.
const inset = (image) => (image ? { image, fill: false } : null);

// Both art styles answer the same thing for a base, which is the whole reason
// `hull` is not a fourth style: a base is a place, and a place has no hull.
function baseArt(type) {
  if (territoryMapIcons === "glyph") return null;
  return inset(artBitmap("chrome",
    windowIcon(BASE_WINDOW_ICONS[type] || BASE_WINDOW_ICONS.other), scheduleFrame));
}

// The same for a fleet. In `hull` style that is the fleet's own lead hull --
// the first entry of `hullGroups`, which is catalogue order, so the Orca a
// mining division is built around wins over the exhumers it is boosting.
function fleetArt(row) {
  if (territoryMapIcons === "glyph") return null;
  if (territoryMapIcons === "hull") {
    const typeID = (hullGroups(row && row.members)[0] || {}).typeID || 0;
    if (typeID) {
      // Answered straight through, including the null while the decode is in
      // flight. Falling back to the window icon for those two frames would
      // flash every newly seen fleet through a mark it does not settle on, and
      // a marker that changes picture on its own is one you stop trusting.
      const image = artBitmap("icon", typeID, scheduleFrame);
      return image ? { image, fill: true } : null;
    }
  }
  return inset(artBitmap("chrome",
    windowIcon(FLEET_WINDOW_ICONS[(row && row.kind)] || FLEET_WINDOW_ICONS.other),
    scheduleFrame));
}

// A bitmap in a badge, inset or filling it.
//
// The filled case clips to a disc rather than to the badge's own outline
// because only fleets ever fill one and a fleet badge is round. Inset by the
// stroke width, so the rim the owner's colour is carried on stays a rim rather
// than being painted over by the art it is supposed to frame.
function paintBitmap(ctx, art, x, y, radius) {
  if (!art.fill) {
    const size = radius * ART_SCALE * 2;
    ctx.drawImage(art.image, x - size / 2, y - size / 2, size, size);
    return;
  }
  const r = radius - 1;
  ctx.save();
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.clip();
  ctx.drawImage(art.image, x - r, y - r, r * 2, r * 2);
  ctx.restore();
}

// The URL of a window icon for the SVG mirrors, or "". The legend and the
// column beside the stage have to move with the stage -- a key whose mining
// outpost is a drawn plate while the map's is CCP's ledger is a key that has to
// be distrusted, which is the same rule `iconMarkup` exists to keep.
function windowIconURL(name) {
  const key = windowIcon(name);
  if (!art || !art.available || art.chrome.indexOf(key) < 0) return "";
  return artURL("chrome", key);
}

// Dashed means "standing in a station outside this corporation's own empire".
// It used to mean "not in a station we own", which inside an empire is almost
// every base -- most stations there belong to a sister NPC corporation, so the
// dash marked everything and therefore said nothing. A server too old to draw
// the distinction falls back to the old flag rather than calling a foreign
// station home.
const foreignHost = (base) => base.hostedOutsideFaction === undefined
  ? Boolean(base.hosted || (base.permission && base.permission !== "owned"))
  : Boolean(base.hostedOutsideFaction);
// Not our own station, of either kind. The card still says which.
const anyHost = (base) => Boolean(base.hosted || (base.permission && base.permission !== "owned"));
const hiddenBaseTypes = new Set();
const baseType = (corp, base) => base.kind === "headquarters" ? "headquarters" :
  (BASE_TYPES[base.specialty || corp.specialty] ? base.specialty || corp.specialty : "other");
const visibleBases = corp => basesOf(corp).filter(base => !hiddenBaseTypes.has(baseType(corp, base)));
// The picture on a base's badge, which is the one place the two vocabularies
// meet: a headquarters wears its faction's crest and says whose seat it is, an
// outpost wears its trade and says what it does. A faction with no crest in the
// table falls back to the flag, so nothing is ever drawn unmarked.
const baseIcon = (corp, type) => (type === "headquarters" &&
  FACTION_ICONS[Number(corp && corp.factionID) || 0]) ||
  (BASE_TYPES[type] || BASE_TYPES.other)[2];

// ---- reading the payload ---------------------------------------------------

function corporations() {
  return payload && Array.isArray(payload.territories) ? payload.territories : [];
}

function accentOf(corporationID) {
  const rows = corporations();
  const index = rows.findIndex((row) => row.corporationID === corporationID);
  const corp = index < 0 ? null : rows[index];
  const faction = corp ? FACTION_COLOURS[Number(corp.factionID) || 0] : null;
  if (!faction) return TERR_ACCENTS[(index < 0 ? 0 : index) % TERR_ACCENTS.length];
  const seat = rows.filter((row) => Number(row.factionID) === Number(corp.factionID))
    .findIndex((row) => row.corporationID === corporationID);
  return step(faction, CORP_STEPS[(seat < 0 ? 0 : seat) % CORP_STEPS.length]);
}

function basesOf(corp) {
  return Array.isArray(corp.bases) ? corp.bases : [];
}

// The factions present, as the union of whoever was placed. Derived rather than
// listed, because a faction with no placed corporation is not a claim anybody
// can be shown -- it would be an empty entry in a picker promising a map.
function factions() {
  const rows = [];
  for (const corp of corporations()) {
    const id = Number(corp.factionID) || 0;
    if (!id) continue;
    let row = rows.find((candidate) => candidate.factionID === id);
    if (!row) {
      row = { factionID: id, factionName: corp.factionName || ("Faction " + id), corps: [] };
      rows.push(row);
    }
    row.corps.push(corp);
  }
  return rows;
}

// A faction's own colour, by its position in the derived list rather than by any
// corporation in it: on the all-factions view the thing being told apart is the
// empire, and borrowing the first member's corporation colour would give two
// empires the same hue as soon as their first members sat next to each other in
// the payload.
function factionAccent(factionID) {
  const known = FACTION_COLOURS[Number(factionID) || 0];
  if (known) return known;
  const index = factions().findIndex((row) => row.factionID === factionID);
  return TERR_ACCENTS[(index < 0 ? 0 : index) % TERR_ACCENTS.length];
}

// Both faction-level views: one empire, or every empire at once. Neither draws
// per-base operating areas, per-corporation colours or supply routes, because at
// this level the answer is a border and everything else is noise inside it.
const isFactionView = (kind) => kind === "faction" || kind === "factions";

/**
 * What the picker is pointing at: a corporation, a faction, every faction, or
 * nobody.
 *
 * A faction is the *union* of its corporations' footprints and nothing more.
 * There is no faction placement in the runtime -- each corporation was placed on
 * its own -- so the union is drawn only because a fleet commander asks about the
 * Republic and not about Six Kin Development, and the view says so on the card
 * rather than letting the picture imply a decision nobody made.
 */
function selection() {
  const key = String(territoryMapPick || "none");
  if (key === "factions:all") {
    const groups = factions();
    if (groups.length) {
      return {
        kind: "factions",
        label: "All factions",
        groups,
        corps: groups.flatMap((row) => row.corps),
      };
    }
  }
  if (key.startsWith("corp:")) {
    const id = Number(key.slice(5)) || 0;
    const corp = corporations().find((row) => row.corporationID === id);
    if (corp) return { kind: "corporation", label: corp.corporationName, corps: [corp] };
  }
  if (key.startsWith("faction:")) {
    const id = Number(key.slice(8)) || 0;
    const row = factions().find((candidate) => candidate.factionID === id);
    if (row) return { kind: "faction", label: row.factionName, corps: row.corps };
  }
  return { kind: "none", label: "Nobody", corps: [] };
}

/* --- what a pirate holds, and where it merely hunts ---
   Two different facts, and the placement keeps them apart: `pirateTerritory`
   carries the nullsec home region the faction actually holds and, separately,
   the lowsec it deploys into. Everything else on this view treats a base's
   operating area as the claim, which for an empire it is -- an empire works the
   space it owns. A pirate does not: it owns a pocket of nullsec and it works
   somebody else's lowsec, and one set drawn as the other is how the Cartel came
   out holding a third of the map.

   A server too old to draw the distinction sends no `pirateTerritory` at all,
   and then a pirate is drawn the way it always was rather than as a faction
   with no territory. */
const pirateClaim = (corp) => {
  const held = corp && corp.pirateTerritory && corp.pirateTerritory.claimedSystemIDs;
  return Array.isArray(held) && held.length ? held : null;
};

const plural = (count, word) => count + " " + word + (count === 1 ? "" : "s");

// The lowsec a selection raids: everything its bases may work that its claim
// does not cover. Only pirates have any, because only a pirate operates outside
// the space it holds.
function huntingGrounds(corps) {
  const grounds = new Set();
  for (const corp of corps) {
    const held = pirateClaim(corp);
    if (!held) continue;
    const claimed = new Set(held.map(Number));
    const worked = [
      ...(corp.pirateTerritory.huntingSystemIDs || []),
      ...basesOf(corp).flatMap((base) => base.operatingSystemIDs || []),
    ];
    for (const id of worked) {
      const systemID = Number(id) || 0;
      if (systemID && !claimed.has(systemID)) grounds.add(systemID);
    }
  }
  return grounds;
}

// How many of a selection's corporations may legally work each system.
//
// Counted per corporation rather than per base: a corporation with two bases
// whose areas overlap claims the overlap once, because it is one corporation
// with one permission. Depth is about how many *claims* cross, not how many
// balls do.
// `factionLevel` is passed in by the all-factions view, which asks this about one
// empire at a time while the picker is pointing at all of them.
function footprint(corps, factionLevel = isFactionView(selection().kind)) {
  const depth = new Map();
  for (const corp of corps) {
    const own = new Set();
    // A pirate holds its nullsec home and nothing else. Its bases' operating
    // areas run half the cluster -- the lowsec corridors it raids, a staging
    // run at a time -- and drawing those as a claim gave the Cartel a country
    // the size of the Republic's out of ground it only passes through. Those
    // systems are still drawn, as hunting grounds, by the pass below.
    const raider = pirateClaim(corp);
    if (raider) {
      for (const id of raider) own.add(Number(id) || 0);
      for (const systemID of own) if (systemID) depth.set(systemID, (depth.get(systemID) || 0) + 1);
      continue;
    }
    if (factionLevel && corp.geography && corp.geography.claimedSystemIDs) {
      for (const id of corp.geography.claimedSystemIDs) own.add(Number(id));
    }
    for (const base of basesOf(corp)) {
      for (const systemID of base.operatingSystemIDs || []) own.add(Number(systemID) || 0);
    }
    for (const systemID of own) {
      if (systemID) depth.set(systemID, (depth.get(systemID) || 0) + 1);
    }
  }
  return depth;
}

function gridPoints(systemIDs) {
  const points = [];
  for (const systemID of systemIDs) {
    const row = mapSystemAt(mapIndexOf(systemID));
    if (row) points.push([row[MS_X], row[MS_Y]]);
  }
  return points;
}

// The same, keeping the system ID beside the position. The necks below have
// to get from a point back to the star it is, because a link is routed through
// gates and gates are a fact about systems rather than about coordinates.
function memberPoints(systemIDs) {
  const members = [];
  for (const systemID of systemIDs) {
    const row = mapSystemAt(mapIndexOf(systemID));
    if (row) members.push({ systemID: row[MS_ID], x: row[MS_X], y: row[MS_Y] });
  }
  return members;
}

// ---- filling a claim out into a territory -----------------------------------
//
// A faction's claim arrives as a set of systems scattered over half the cluster,
// and the contour draws it as what it is: worms one star wide, bays open to the
// outside, and a bubble wherever the empire reaches through a pipe. That is
// honest and it reads as an ant nest rather than as an empire, which is the
// question the view is open for.
//
// So the region is drawn as the ground the empire *covers* -- the way a country
// is drawn -- and it is kept honest by colour rather than by being left out.
// Four things make the difference, and none of them adds a system to the claim:
//
//   The border is drawn with a much wider kernel than the claim
//   (`TERRITORY_SIGMA`). That is what closes the fjords, the speckle and the
//   crinkle at every edge star, because all three are the shape of a *set of
//   points* rather than the shape of a territory.
//
//   The gate route between two parts that do not touch is added to the field.
//   The real route, never a straight line across the schematic layout, because
//   the straight line crosses space the empire has no way through, and sampled
//   along its length so the band holds together across a gate the layout draws
//   long.
//
//   A hole left inside the border is filled rather than punched out. Ground an
//   empire surrounds is ground it is on, and an unpainted island in the middle
//   of a country says the opposite of what surrounding it means.
//
//   Where two empires would both reach the same ground, it goes to whichever
//   field is stronger there and the two borders meet along that line --
//   `blobPartition`. No empire is drawn over another, and the shared edge is
//   one line rather than two crossing ones.
//
// The ground that gains is shaded lighter than claimed ground, its stars stay at
// the dimmed brightness of everything outside the claim, and the faction card
// says what the lighter shade means. Most of it is low-security space: the pipes
// between an empire's own constellations are exactly what a claim does not
// include.
//
// These are not the runtime's corridors. `lowsecCorridorPolicy.json` membership
// is a real security tier that oreAnomalySecurityAuthority.js reads; this is a
// drawing device, and the panel never displays the runtime corridors at all.

// The two kernels one empire is drawn with, against `BLOB_SIGMA` -- the width
// tuned so that two systems a gate apart merge and a system on its own stays a
// bubble. That width answers "which stars are these", and the whole trouble is
// that a territory is not a question about stars:
//
//   Drawn at the claim's own width a whole empire comes out an amoeba -- a fjord
//   wherever the border runs between two arms of stars, a speckle hole wherever
//   three stars fail to close a triangle, and a crinkle at every star on the
//   edge. All of it true, none of it what anybody means by territory.
//
//   The border is a statement about ground, and ground is smooth. At three and a
//   half times the width a gap of several jumps closes, every fjord fills, and
//   the edge stands a couple of jumps off the outermost star -- a coastline
//   rather than a tide line. Nothing narrower reads as a country: 1.6 was the
//   first attempt and it still drew corridors one constellation wide.
//
//   The claim inside it is *not* smoothed, and that was tried. Widening it even
//   to 1.6 fills in a pocket the claim surrounds -- four claimed neighbours a
//   gate away clear the cut over an unclaimed star between them -- and merges
//   two detached pieces of an empire into one. Both paint ground nobody claims
//   in the colour that means claimed, which is the one distinction the pair of
//   fills exists to make. The country look comes from the border; the claim's
//   job is to stay true, and it is drawn at the width tuned for exactly that.
const TERRITORY_SIGMA = BLOB_SIGMA * 3.5;
// The claim's own fill, inside the border above: the tuned width, named rather
// than written as `BLOB_SIGMA` at the call site so the two layers read as the
// two decisions they are.
const CLAIM_SIGMA = BLOB_SIGMA;
// And the step the pair is sampled at. Twice the default, because these kernels
// are three and a half times the default: the contour is smooth at a fraction of
// the sampling the claim width needs, and the partition below costs one pass per
// empire over every other empire's grid -- 260 ms rather than a full second for
// nine empires, once per selection rather than per frame.
const TERRITORY_CELL = 16;
// And the distance the border therefore merges at, which is the one the lobes
// have to be grouped by. Grouping by the claim's own merge distance would route
// a corridor between two lobes the wider border had already joined -- a straight
// arm drawn across ground that is already inside the territory, which is exactly
// the kind of stray limb that makes a map look drawn by a machine.
const TERRITORY_MERGE = BLOB_MERGE_DISTANCE * (TERRITORY_SIGMA / BLOB_SIGMA);

// The lobes a claim will actually be *drawn* as: members grouped by whether the
// contour is going to merge them, which is a question about distance and the
// kernel width rather than about gates. Union-find over a grid of merge-distance
// cells, so a 500-system faction costs its own size rather than its square.
//
// The distance is an argument because the caller knows which kernel the shape it
// is grouping for will be drawn at, and a lobe list that disagrees with the
// drawing is worse than no lobe list: it joins pairs that already touched and
// leaves pairs that did not.
function claimLobes(members, merge = BLOB_MERGE_DISTANCE) {
  const parent = members.map((_, index) => index);
  const find = (index) => {
    let root = index;
    while (parent[root] !== root) root = parent[root] = parent[parent[root]];
    return root;
  };
  const cell = merge;
  const grid = new Map();
  members.forEach((member, index) => {
    const key = Math.floor(member.x / cell) + ":" + Math.floor(member.y / cell);
    const bucket = grid.get(key);
    if (bucket) bucket.push(index); else grid.set(key, [index]);
  });
  members.forEach((member, index) => {
    const cx = Math.floor(member.x / cell);
    const cy = Math.floor(member.y / cell);
    for (let ix = cx - 1; ix <= cx + 1; ix += 1) {
      for (let iy = cy - 1; iy <= cy + 1; iy += 1) {
        for (const other of grid.get(ix + ":" + iy) || []) {
          if (other <= index) continue;
          const away = Math.hypot(members[other].x - member.x, members[other].y - member.y);
          if (away > cell) continue;
          const a = find(index);
          const b = find(other);
          if (a !== b) parent[a] = b;
        }
      }
    }
  });
  const lobes = new Map();
  members.forEach((member, index) => {
    const root = find(index);
    const lobe = lobes.get(root);
    if (lobe) lobe.push(member); else lobes.set(root, [member]);
  });
  return [...lobes.values()];
}

// What joins every lobe of a claim into one region: the systems along the gate
// routes between them, and -- only where there is no gate route at all -- narrow
// points along the straight line instead.
//
// Prim's algorithm with the gate graph as the metric: start from the largest
// lobe and repeatedly take the shortest gate route out of everything joined so
// far to anything not joined yet, which is one breadth-first walk per lobe. A
// claim already in one piece returns nothing and pays one grouping pass for the
// answer.
function claimJoins(members) {
  const lobes = claimLobes(members, TERRITORY_MERGE).sort((a, b) => b.length - a.length);
  const systemIDs = [];
  const points = [];
  if (lobes.length < 2) return { systemIDs, points };
  let joined = lobes.shift();
  while (lobes.length) {
    const waiting = [];
    for (const lobe of lobes) for (const member of lobe) waiting.push(member.systemID);
    const route = mapGatePath(joined.map((member) => member.systemID), waiting);
    let reached = -1;
    if (route && route.length) {
      const arrival = route[route.length - 1];
      reached = lobes.findIndex((lobe) => lobe.some((member) => member.systemID === arrival));
      // The systems the route runs through, which are real systems the empire
      // has to fly. The two ends are already members and are filtered out by
      // the caller against the claim it holds.
      for (const systemID of route) systemIDs.push(systemID);
      // And the route itself as a continuous band at a member's own width.
      // A kernel at each system is not enough: two systems one gate apart can
      // be a long way apart on this schematic layout -- which is what the long
      // straight gate lines across the map are -- and a pair of kernels with
      // more than their reach between them leaves the join with a hole in the
      // middle of it. Sampling along the polyline is what makes the band
      // continuous however the layout spaces the stars on it.
      points.push(...neckPoints(gridPoints(route), BLOB_SIGMA));
    }
    if (reached < 0) {
      // No gate route at all -- wormhole space, or a topology that did not come
      // back whole. The nearest pair on the layout is the only link left, and it
      // is drawn exactly like a routed one rather than dropped: a faction split
      // in two by a missing edge is a worse lie than a drawn join. There are no
      // systems to name under it, so this one stays a narrow neck: a band as
      // wide as a member across space with no stars in it would be a shape the
      // topology never offered.
      let best = null;
      lobes.forEach((lobe, index) => {
        for (const member of lobe) {
          for (const anchor of joined) {
            const away = Math.hypot(member.x - anchor.x, member.y - anchor.y);
            if (!best || away < best.away) {
              best = { away, index, from: [anchor.x, anchor.y], to: [member.x, member.y] };
            }
          }
        }
      });
      if (!best) break;
      reached = best.index;
      points.push(...neckPoints([best.from, best.to]));
    }
    joined = joined.concat(lobes.splice(reached, 1)[0]);
  }
  return { systemIDs, points };
}

// ---- the contours ----------------------------------------------------------
//
// Recomputed when the selection changes and never on a poll, which is what the
// signature is for. Territory placement is decided once when the population is
// stood up, so the same claim arrives in every payload and rebuilding its
// outline five times a minute would be work with no possible new answer.

let shapes = null;
let shapeKey = "";

function signature(corps) {
  return territoryMapPick + "|" + (starmapReady() ? "map" : "nomap") + "|" +
    corps.map((corp) => corp.corporationID + ":" +
      ((corp.geography && corp.geography.claimedSystemIDs) || []).join(",") + ":" +
      (pirateClaim(corp) || []).join(",") + ":" +
      ((corp.pirateTerritory && corp.pirateTerritory.huntingSystemIDs) || []).join(",") + ":" +
      basesOf(corp).map((base) => base.stationID + "." +
        (base.operatingSystemIDs || []).join(",")).join("/")).join(";");
}

// The two fields one empire is drawn from: the ground it covers, and the claim
// inside that. Points only -- the contour is not taken here, because an empire's
// border depends on its neighbours' fields as well as its own and none of them
// exists yet.
function factionField(claimedIDs, accent) {
  const claimed = new Set(claimedIDs);
  const members = memberPoints([...claimed]);
  const joins = claimJoins(members);
  const spanned = new Set(joins.systemIDs.filter((systemID) => !claimed.has(systemID)));
  // The border at the wide width, the claim inside it at the narrower one. The
  // route bands keep the claim's own width rather than the border's: a corridor
  // is the one part of a territory that is meant to read as narrower than the
  // ground at either end of it.
  const field = members.concat(memberPoints([...spanned]))
    .map((member) => [member.x, member.y, TERRITORY_SIGMA])
    .concat(joins.points);
  const claim = members.map((member) => [member.x, member.y, CLAIM_SIGMA]);
  return { accent, field, claim, spanned: spanned.size };
}

// Those fields contoured against each other, so no empire is drawn over another
// and every shared edge is one line. `core` is the claimed half, which the
// painter fills over the rest so claimed ground comes out darker than ground the
// empire merely spans.
//
// Only the border's holes are filled, and the claim keeps every one of its own.
// That is the whole arrangement in one line: a pocket an empire surrounds but
// does not hold is a hole in the claim over a filled border, so it is painted
// the lighter shade rather than left black or coloured as held. Filling the
// claim's holes too would paint it as claimed, which is the one thing the two
// fills exist to tell apart.
//
// The claim is partitioned as well rather than contoured alone. It is a subset
// of the border it sits in, and a subset drawn by a different rule can cross the
// border it is supposed to sit in -- a faction's claimed ground poking out into
// the country next door, which is the exact confusion the partition is for.
//
// An empire the partition leaves with nothing is drawn unpartitioned instead.
// It happens when one claim sits wholly inside a much larger one -- a pirate
// corridor two stars long in the middle of an empire's operating area, where
// both claim the same star and the empire's field is stronger on every inch of
// it. Giving the ground to the empire is the right answer; dropping the pirate
// off a view that has just told the reader it draws nine borders is not.
function partitionOutlines(entries) {
  const borders = blobPartition(entries.map((entry) => entry.field), TERRITORY_CELL);
  const claims = blobPartition(entries.map((entry) => entry.claim), TERRITORY_CELL);
  return entries.map((entry, index) => {
    const outvoted = !borders[index].length;
    return {
      accent: entry.accent,
      rings: fillHoles(outvoted ? blobRings(entry.field, TERRITORY_CELL) : borders[index]),
      core: outvoted ? blobRings(entry.claim, TERRITORY_CELL) : claims[index],
      spanned: entry.spanned,
    };
  });
}

// The lowsec a pirate selection raids, as one contour. Never on the
// all-factions view: that stage is one border per empire, and a second shape
// per pirate laid over the top of nine of them is the clutter the view exists
// to avoid.
function huntShapes(corps, kind) {
  if (kind === "factions" || kind === "none") return [];
  const grounds = [...huntingGrounds(corps)];
  return grounds.length ? blobRings(gridPoints(grounds)) : [];
}

function buildShapes(corps, depth) {
  const kind = selection().kind;
  const hunts = huntShapes(corps, kind);
  if (kind === "factions") {
    // One border per empire, each in the faction's own colour. No depth fill
    // under them: depth counts corporations, and a stage showing eight empires is
    // not asking how many of one empire's corporations may work a star.
    const entries = [];
    for (const row of factions()) {
      const claimed = footprint(row.corps, true);
      if (!claimed.size) continue;
      entries.push(factionField([...claimed.keys()], factionAccent(row.factionID)));
    }
    return { outlines: partitionOutlines(entries).filter((outline) => outline.rings.length),
      levels: [], hunts };
  }
  if (kind === "faction") {
    // One empire against nobody, which is the partition of a single set and so
    // the same call: the border is where its own field falls off, and there is
    // no rival to give ground to.
    return { outlines: partitionOutlines([factionField([...depth.keys()],
      accentOf(corps[0].corporationID))]), levels: [], hunts };
  }
  // One ring set per base, in its corporation's colour. Several bases of one
  // corporation overlapping is normal and draws as overlapping outlines, which
  // is the truth: they are two permissions that happen to cover the same star.
  const outlines = [];
  for (const corp of corps) {
    const accent = accentOf(corp.corporationID);
    // A pirate's bases do not each hold an area; the corporation holds one
    // pocket of nullsec and raids out of it, so its claim is drawn once rather
    // than once per staging station.
    const held = pirateClaim(corp);
    if (held) {
      const rings = blobRings(gridPoints(held.map(Number)));
      if (rings.length) outlines.push({ accent, rings });
      continue;
    }
    for (const base of basesOf(corp)) {
      const rings = blobRings(gridPoints(base.operatingSystemIDs || []));
      if (rings.length) outlines.push({ accent, rings });
    }
  }
  // The depth fill, only when more than one corporation is on screen. Level n
  // is the contour of every system at least n corporations may work, and they
  // are drawn stacked at a low alpha so the shared core comes out darkest
  // without any level needing a colour of its own.
  const levels = [];
  if (corps.length > 1) {
    const deepest = Math.max(0, ...depth.values());
    for (let level = 1; level <= deepest; level += 1) {
      const members = [...depth].filter(([, count]) => count >= level).map(([id]) => id);
      const rings = blobRings(gridPoints(members));
      if (rings.length) levels.push(rings);
    }
  }
  return { outlines, levels, hunts };
}

function currentShapes() {
  const sel = selection();
  const depth = footprint(sel.corps);
  const key = signature(sel.corps);
  if (shapeKey !== key || !shapes) {
    shapeKey = key;
    shapes = buildShapes(sel.corps, depth);
  }
  return { sel, depth, shapes };
}

// ---- the fleet overlay -----------------------------------------------------
//
// `/api/pilots/systems` rather than `/api/pilots`, and the difference is the
// whole reason the pips are trustworthy: that route is capped at a screenful,
// and a map painted from a capped list lights up eighty of a corporation's four
// hundred ships and looks complete doing it. This one walks the whole matched
// set on the server and brings back the systems.
//
// It costs one population walk per corporation, which is why it is only asked
// for while this view is showing and the pips or the density fill are actually
// on -- and why the picker prints how many corporations a faction is.

let fleet = null;          // { corps: [...], atMs } for the current selection
let fleetError = "";
let colourSystems = new Map();
let colourError = "";
let colourRequest = 0;

async function loadSystemColours() {
  const request = ++colourRequest;
  const mode = territoryMapColour;
  colourSystems = new Map();
  colourError = "";
  if (!visible || mode === "sec") return;
  const params = new URLSearchParams();
  if (mode !== "pilots") params.set("role", mode);
  else params.set("all", "1");
  try {
    const response = await fetch("api/pilots/systems?" + params, { cache: "no-store" });
    if (!response.ok) throw Error("HTTP " + response.status);
    const answer = await response.json();
    if (answer.available === false) throw Error(answer.reason || "Population unavailable");
    if (request !== colourRequest) return;
    colourSystems = new Map((answer.systems || []).map(row => [Number(row.systemID), Number(row.inSpace) || 0]));
  } catch (error) {
    if (request === colourRequest) colourError = error.message;
  }
}

// ---- ore and moon geology overlay -----------------------------------------
// Band eligibility comes from the shared policy. The map never surveys a belt
// or presents the potential supply as a presently mineable deposit.
const TERR_ORE = "#e8b74a";
const TERR_ORE_THIN = "#6f7f8c";
const TERR_ORE_HIGH = "#8bbfa1", TERR_ORE_NULL = "#b998d7";

let oreBands = null;
let oreError = "";
let oreRequest = null;
let oreCorridor = new Set();
let oreLowsec = new Set();
let oreHighsec = new Set(), oreNullsec = new Set();

// Fetched once for the life of the page and then never again: the answer is a
// property of map.json, the corridor policy and the authored document, none of
// which changes while the panel is open. A failure is not cached, though -- it
// clears the in-flight promise so the next press of the button tries again,
// because the one thing that does change is whether the route was slow.
function loadOreBands() {
  if (oreRequest) return oreRequest;
  oreRequest = (async () => {
    try {
      const response = await fetch("api/territory/resources", { cache: "no-store" });
      if (!response.ok) throw Error("HTTP " + response.status);
      const answer = await response.json();
      if (answer.available === false) throw Error(answer.message || "Resource policy unavailable");
      oreBands = answer;
      oreCorridor = new Set((answer.systemIDs.corridor || []).map(Number));
      oreLowsec = new Set((answer.systemIDs.lowsec || []).map(Number));
      oreHighsec = new Set((answer.systemIDs.highsec || []).map(Number));
      oreNullsec = new Set((answer.systemIDs.nullsec || []).map(Number));
      oreError = "";
    } catch (error) {
      oreError = error.message;
      oreRequest = null;
    }
  })();
  return oreRequest;
}

// A halo around the star rather than a fill of it: the star's own colour is the
// security band or the cluster activity, and an overlay that repainted it would
// cost the reader a fact to buy one. Sized off the frame's star radius so the
// ring stays a ring at every zoom instead of swallowing the dot it is marking.
function paintOreBands(ctx, frame) {
  if (!territoryMapOre || frame.alpha.stars <= 0.01) return;
  const radius = Math.max(4.4, frame.radius + 3.4);
  const ring = (systemIDs, stroke, fill, width) => {
    for (const systemID of systemIDs) {
      const star = mapSystemAt(mapIndexOf(systemID));
      if (!star || !frame.visible(star)) continue;
      const [x, y] = view.toScreen(star[MS_X], star[MS_Y]);
      ctx.beginPath();
      ctx.arc(x, y, radius, 0, Math.PI * 2);
      if (fill) {
        ctx.fillStyle = fill;
        ctx.fill();
      }
      ctx.strokeStyle = stroke;
      ctx.lineWidth = width;
      ctx.stroke();
    }
  };
  // The ordinary lowsec first and dimmer, so the corridor rings are drawn over
  // the ground they are being contrasted against rather than under it.
  ctx.globalAlpha = frame.alpha.stars * 0.45;
  ring(oreLowsec, TERR_ORE_THIN, null, 1);
  ring(oreHighsec, TERR_ORE_HIGH, null, 1);
  ring(oreNullsec, TERR_ORE_NULL, null, 1);
  ctx.globalAlpha = frame.alpha.stars;
  ring(oreCorridor, TERR_ORE, "rgba(232, 183, 74, 0.18)", 1.7);
  ctx.globalAlpha = 1;
}

// The eligible band, or an empty answer for excluded special space.
function oreBandOf(systemID) {
  if (oreCorridor.has(systemID)) return "corridor";
  if (oreLowsec.has(systemID)) return "lowsec";
  if (oreHighsec.has(systemID)) return "highsec";
  return oreNullsec.has(systemID) ? "nullsec" : "";
}

// The tooltip explains ordinary ore and the finite moon deposit policy. The
// high-end names are printed for a corridor system and the whole pool for an
// ordinary one, because on the rich band the four advanced families are the
// answer and the nine basic ones under them are noise.
function oreTipMarkup(systemID) {
  const band = territoryMapOre ? oreBandOf(systemID) : "";
  const supply = band && oreBands ? oreBands.supplies[band] : null;
  if (!supply) return "";
  const names = supply.highEnd.length ? supply.highEnd : supply.families;
  const title = { highsec: "Highsec ore", lowsec: "Lowsec ore", corridor: "Advanced lowsec ore", nullsec: "Nullsec ore" }[band];
  const deposit = supply.moonDeposit;
  return '<span class="t"><b>' + title + "</b></span>" +
    '<span class="t muted">' + esc(names.join(", ")) + "</span>" +
    '<span class="t muted">' + esc(supply.moonTiers.join("/")) + " moon ore: " +
    Math.round(deposit.beltChance * 100) + "% of eligible belts, up to " + deposit.maxRocks +
    " rocks / " + deposit.capM3.toLocaleString() + " m³ per belt</span>" +
    '<span class="t muted">Renewal: ' + deposit.renewalHours + " hours of real time after depletion, server off or on; current deposits are not surveyed</span>";
}

function oreLegend() {
  if (!territoryMapOre) return "";
  if (oreError) return '<div class="lh">Ore and moon geology</div><div class="warnv">Unavailable: ' + esc(oreError) + "</div>";
  if (!oreBands) return '<div class="lh">Ore and moon geology</div>' + legendRow("", "reading the policy&hellip;");
  return '<div class="lh">Ore and moon geology</div>' +
    [["highsec", TERR_ORE_HIGH, "Highsec"], ["lowsec", TERR_ORE_THIN, "Lowsec"],
      ["corridor", TERR_ORE, "Advanced lowsec"], ["nullsec", TERR_ORE_NULL, "Nullsec"]]
      .map(([band, colour, label]) => legendRow('<i class="g-ore" style="--g:' + colour + '"></i>',
        label + " &mdash; " + esc(oreBands.supplies[band].moonTiers.join("/")) + " moon ore")).join("") +
    '<span class="lgn">Potential belt deposits; current ore is not surveyed</span>';
}

// The pip layer is not read for the all-factions view, and the reason is the
// cost note above: it walks the server's population once per corporation, and
// "every faction" is every placed corporation in the world. A view meant to be
// opened for the shape of the borders would charge a dozen walks for an overlay
// of pips too dense to read off it. The fleet layer has a whole-cluster route
// and so is drawn here -- see `flightsWanted()`.
const overview = () => selection().kind === "factions";

function fleetWanted() {
  return visible && !overview() && (territoryMapShips || territoryMapFill === "ships");
}

async function loadFleetFor(corp) {
  const accent = accentOf(corp.corporationID);
  const empty = {
    corporationID: corp.corporationID, corporationName: corp.corporationName, accent,
    bySystem: new Map(), matched: 0, inSpace: 0, materialized: 0, docked: 0, read: false,
  };
  try {
    const response = await fetch(
      "api/pilots/systems?corp=" + encodeURIComponent(corp.corporationName || ""),
      { cache: "no-store" });
    if (!response.ok) throw new Error("HTTP " + response.status);
    const answer = await response.json();
    if (answer.available === false) return { ...empty, reason: answer.reason || "" };
    const bySystem = new Map();
    for (const row of answer.systems || []) {
      bySystem.set(Number(row.systemID) || 0, {
        pilots: Number(row.pilots) || 0,
        inSpace: Number(row.inSpace) || 0,
        // A server too old to split the two reports every undocked ship as a
        // position. That is the cautious way round: it draws hollow pips for
        // hulls that are real, which understates what is out there, where the
        // other way round would invent hulls that are not on any grid.
        materialized: Number(row.materialized) || 0,
        docked: Number(row.docked) || 0,
      });
    }
    return {
      ...empty, bySystem, read: true,
      matched: Number(answer.matched) || 0,
      inSpace: Number(answer.matchedInSpace) || 0,
      materialized: Number(answer.matchedMaterialized) || 0,
      docked: Number(answer.matchedDocked) || 0,
    };
  } catch (error) {
    return { ...empty, reason: error.message };
  }
}

export async function loadTerritoryFleet() {
  const sel = selection();
  if (!fleetWanted() || !sel.corps.length) {
    fleet = null;
    fleetError = "";
    return;
  }
  const wanted = sel.corps.map((corp) => corp.corporationID).join(",");
  const answers = await Promise.all(sel.corps.map(loadFleetFor));
  // The picker moved while the requests were in the air. Painting Republic
  // pips under a card that now says Angel Cartel is worse than no pips, and a
  // five-second poll makes that race routine rather than rare.
  if (selection().corps.map((corp) => corp.corporationID).join(",") !== wanted) return;
  fleet = { corps: answers, atMs: Date.now() };
  const unread = answers.filter((row) => !row.read);
  fleetError = unread.length
    ? unread.length + " of " + answers.length + " corporations could not be read"
    : "";
}

function fleetSystem(systemID) {
  if (!fleet) return [];
  const out = [];
  for (const corp of fleet.corps) {
    const row = corp.bySystem.get(systemID);
    if (row && row.inSpace > 0) out.push({ accent: corp.accent, ...row });
  }
  return out;
}

function fleetTotals() {
  const totals = { matched: 0, inSpace: 0, materialized: 0, docked: 0, systems: 0 };
  if (!fleet) return totals;
  const systems = new Set();
  for (const corp of fleet.corps) {
    totals.matched += corp.matched;
    totals.inSpace += corp.inSpace;
    totals.materialized += corp.materialized;
    totals.docked += corp.docked;
    for (const [systemID, row] of corp.bySystem) if (row.inSpace > 0) systems.add(systemID);
  }
  totals.systems = systems.size;
  return totals;
}

// ---- the fleet overlay -----------------------------------------------------
//
// `/api/fleets` rather than `/api/pilots/systems`: the same population walk,
// grouped by flight instead of by system. The pips can say four hulls are in
// Saminer; only this can say that they fly together, that they came from Shesha
// by way of Paye and Sagain, and that they are going home next.
//
// The rows arrive in the runtime's own vocabulary -- family, phase, activity --
// and the mapping from those to a badge and a state word lives here, in one
// table each, so a phase this file has never heard of draws as a plain fleet
// under way rather than as nothing. The runtime's word is "flight"; the tab's
// word is "fleet", because that is what a player calls four ships flying
// together. `fleetSystem()` above already means this corporation's hull counts,
// so the flight layer does not borrow the name.

let flights = null;        // { rows, byID, atMs } for the current selection
let flightsError = "";
let flightsRequest = 0;

// Job -> label and icon, in the order the fleet-type filter lists them. Owner is
// the colour, so no colour lives here.
const FLEET_KINDS = {
  mining: ["Mining", "ore"],
  freight: ["Freight", "crate"],
  patrol: ["Patrol", "watch"],
  escort: ["Escort", "escort"],
  defence: ["Defence", "shield"],
  raid: ["Pirate raid", "blades"],
  camp: ["Gate camp", "camp"],
  salvage: ["Salvage", "salvage"],
  other: ["Other", "dot"],
};
// The runtime's families, by the job a player would call them. A convoy is
// the escort half of frontier freight; the haulers it flies with are haulers.
const FLEET_FAMILY_KIND = {
  miner: "mining", hauler: "freight", shuttle: "freight", convoy: "escort",
  police: "patrol", escort: "escort", defence: "defence", pirate: "raid",
  salvage: "salvage",
};

// ---- remembered settings ---------------------------------------------------
//
// The badge marker and corner, the fleet types shown and the key's fold are how
// an operator likes the stage to look, not what a view shows, so they survive a
// restart and no preset sets them. One key beside the panel's other
// `luMonitor.*` entries.
const SETTINGS_STORE = "luMonitor.atlas.settings";
// The fleet kinds the filter has switched off. Empty means every kind is drawn.
const hiddenKinds = new Set();

function settingsStorage() {
  try { return globalThis.localStorage || null; } catch (error) { return null; }
}

function saveTerritorySettings() {
  const store = settingsStorage();
  if (!store) return;
  try {
    store.setItem(SETTINGS_STORE, JSON.stringify({
      icons: territoryMapIcons,
      corner: territoryMapFleetTier ? "tier" : "count",
      hiddenKinds: [...hiddenKinds],
      keyOpen: territoryMapKeyOpen,
    }));
  } catch (error) {
    // A full or refused store keeps the settings for this page only.
  }
}

function restoreTerritorySettings() {
  const store = settingsStorage();
  let saved = null;
  try { saved = store ? JSON.parse(store.getItem(SETTINGS_STORE) || "null") : null; } catch (error) { saved = null; }
  if (!saved || typeof saved !== "object") return;
  if (ICON_STYLES.some(([key]) => key === saved.icons)) territoryMapIcons = saved.icons;
  territoryMapFleetTier = saved.corner === "tier";
  if (typeof saved.keyOpen === "boolean") territoryMapKeyOpen = saved.keyOpen;
  hiddenKinds.clear();
  for (const kind of Array.isArray(saved.hiddenKinds) ? saved.hiddenKinds : []) {
    if (FLEET_KINDS[kind]) hiddenKinds.add(kind);
  }
}
restoreTerritorySettings();
// State -> badge class and the word the row prints.
export const FLEET_STATES = {
  transit: ["b-move", "under way"],
  working: ["b-work", "at work"],
  holding: ["b-hold", "holding"],
  engaged: ["b-fight", "engaged"],
  threatened: ["b-threat", "threatened"],
  returning: ["b-return", "returning"],
  camping: ["b-camp", "camped"],
  forming: ["b-hold", "forming"],
};
// The list's order: what is fighting first, what is moving next, what is
// parked last.
const FLEET_STATE_ORDER = ["engaged", "threatened", "transit", "returning", "working", "camping", "forming", "holding"];
// What the runtime's activity words mean in a sentence.
const FLEET_ACTIVITY_TEXT = {
  freight: "hauling", hauler: "hauling", courier: "on a courier run", mining: "mining",
  patrol: "on its beat", counter_roam: "hunting pirates", raiding: "raiding", roaming: "roaming",
  gate_camp: "camping", combat: "fighting", escort: "escorting", defence_reserve: "on standby",
  escort_reserve: "on standby", mission_outbound: "answering a call", mission_arrived: "on station",
  mission_returning: "heading home", mission_holding: "holding", available: "docked", idle: "idle",
};

// The four rungs a fleet can fly on, weakest first, as the runtime deals them:
// for a mining wing, Ventures, then barges, then exhumers, then exhumers under
// an Orca. `rung` arrives as 1 to 4 and indexes into these one-based.
//
// This is the fleet's own band and not its crew's. The badge used to roll up to
// the best pilot aboard, which drew a Venture wing carrying one veteran as a
// top-rung fleet -- the opposite of what an operator scanning for the dangerous
// fleets on a stage of a thousand markers is asking.
//
// Roman rather than arabic because the other thing a badge can carry is the
// ship count, and 4 meaning "four hulls" one moment and "fourth rung" the next
// is a badge that reads wrong rather than one that reads as unknown.
const FLEET_RUNG_MARKS = ["I", "II", "III", "IV"];

// The hulls in a fleet, folded to one entry per type in the order they first
// appear -- which is the order the catalogue authored the crew in, so the
// support hull a mining company is built around stays at the head of its own
// list instead of being sorted in under the barges it is boosting.
//
// A fleet comes off one catalogue entry, so four of the same hull is the normal
// case and "Venture, Venture, Venture, Venture" was what a tooltip had to print
// to say so. An icon and a count says it in less space, and says it as a
// composition rather than as a list.
function hullGroups(members) {
  const groups = new Map();
  for (const member of members || []) {
    const hull = (member && member.hull) || (member && member.role) || "?";
    const typeID = Number(member && member.shipTypeID) || 0;
    const key = typeID ? "t" + typeID : "n" + hull;
    const entry = groups.get(key) || { hull, typeID, count: 0 };
    entry.count += 1;
    groups.set(key, entry);
  }
  return [...groups.values()];
}

// How many distinct hulls a hover names before it gives up and counts the rest.
// A tooltip is read in the second the pointer rests on it, and a Rorqual
// division is eleven hulls over five types -- the fifth type is not the thing
// the hover is being asked.
const HULL_CHIP_LIMIT = 4;

// The composition as icon-and-count chips, for the hover and the pinned card's
// header. With no client art cache `thumb()` answers "" and each chip is the
// hull name it always was, which is why the count and the name stay in the
// markup rather than being left to the picture.
function hullChips(members) {
  const groups = hullGroups(members);
  const shown = groups.slice(0, HULL_CHIP_LIMIT);
  const rest = groups.length - shown.length;
  return '<span class="hulls">' + shown.map((group) =>
    '<span class="hull">' + thumb("ico sm", "icon", group.typeID) +
    (group.count > 1 ? "<b>" + group.count + "&times;</b>" : "") +
    esc(group.hull) + "</span>").join("") +
    (rest ? '<span class="hull muted">+' + rest + " more</span>" : "") + "</span>";
}

// What is in the hold, for the two kinds of fleet that carry anything worth
// naming: a mining wing's ore and a convoy's manifest. Everything else flies
// empty or flies with a boolean, and a chip saying "loaded" is not cargo.
//
// The two fields come from different places and mean different things, which is
// why they are not one list: ore is read out of the mining hold as it fills,
// and a manifest is the freight job the convoy accepted before it undocked.
function fleetCargoItems(row) {
  if (row.kind === "mining") return row.ore;
  if (row.kind === "freight") return row.cargo;
  return [];
}

// The hold as icon-and-count chips, in the composition chips' own shape --
// 1,340 &times; Tritanium behind the Tritanium icon. Same limit as the hulls,
// for the same reason: a hover is read in the second the pointer rests on it.
// `counts` off is for the ore a wing is cutting rather than holding: the
// quantity there is what is left in the belt, and printing it beside a name in
// a row that otherwise reads as a manifest would say the wing has it aboard.
function cargoChips(items, counts = true) {
  const shown = items.slice(0, HULL_CHIP_LIMIT);
  const rest = items.length - shown.length;
  return '<span class="hulls cargo">' + shown.map((entry) =>
    '<span class="hull">' + thumb("ico sm", "icon", entry.typeID) +
    (counts ? "<b>" + Number(entry.quantity || 0).toLocaleString() + "&times;</b>" : "") +
    esc(entry.typeName || "cargo") + "</span>").join("") +
    (rest ? '<span class="hull muted">+' + rest + " more</span>" : "") + "</span>";
}

// The hold, or -- while a mining wing is at work and there is no hold yet --
// the duty that will become one.
//
// A wing's ore does not accumulate as you watch it. The runtime resolves a
// whole duty as one transaction when the dwell expires, credits the hold in a
// single step and turns the wing for home, so "at work" is precisely the phase
// where there is nothing in the ledger to draw. Drawing nothing there reads as
// a broken hover on the fleet you are most likely watching; drawing a running
// total would be inventing one. So the line says what the wing is doing and
// when the hold lands, and becomes the hold the moment there is one.
export function fleetHoldMarkup(row) {
  const items = fleetCargoItems(row);
  if (items.length) return '<span class="t">' + cargoChips(items) + "</span>";
  if (row.kind !== "mining" || row.state !== "working") return "";
  if (row.gas) return '<span class="t muted">harvesting ' + esc(row.gas.typeName || "gas") +
    (row.gas.siteName ? " at " + esc(row.gas.siteName) : "") + " &middot; waiting for a completed cycle</span>";
  const dueMs = row.nextTransitionAtMs - Date.now();
  // The ore by name and icon where the belt could be read, the resource family
  // where it could not -- a belt nobody has visited is not seeded by an
  // observer looking at it, so "ore" is the honest fallback rather than a gap.
  const cutting = row.dutyOre.length
    ? cargoChips(row.dutyOre, false)
    : esc(row.dutyResourceFamily || "ore");
  return '<span class="t muted">cutting ' + cutting +
    (row.dutyAnchorName ? " at " + esc(row.dutyAnchorName) : "") +
    (dueMs > 0 ? " &middot; hold due in <b>" + duration(dueMs) + "</b>" : "") + "</span>";
}

// 1 to 4, or 0 for a fleet the server cannot place -- one minted before the
// rung was written down, which is legal and reads as no mark rather than as a
// first-rung fleet.
function fleetRung(row) {
  const rung = Math.trunc(Number(row && row.rung)) || 0;
  return rung >= 1 && rung <= FLEET_RUNG_MARKS.length ? rung : 0;
}

// What goes in the corner of the badge, or "" for nothing. A lone ship gets no
// count -- one is what a badge with no number already means -- but it does get
// a rung, because a lone Charon is a fact about it the badge cannot otherwise
// carry.
function fleetBadgeNumber(row) {
  if (territoryMapFleetTier) {
    const rung = fleetRung(row);
    return rung ? FLEET_RUNG_MARKS[rung - 1] : "";
  }
  return row.pilotCount > 1 ? String(row.pilotCount) : "";
}

const fleetTierName = (row) => {
  const rung = fleetRung(row);
  return rung ? "Tier " + FLEET_RUNG_MARKS[rung - 1] : "";
};

function fleetKindOf(row) {
  if (row.activity === "gate_camp" || (row.roaming && row.roaming.phase === "camping")) return "camp";
  return FLEET_FAMILY_KIND[row.family] || "other";
}

// The state, from what the runtime says rather than from what the map would
// like it to be. Combat first, because both fleets in a contact get the red
// ring whoever is selected; then the phases that mean stopped; then moving,
// which is what anything this table has not heard of is drawn as.
//
// A fight that is scheduled but not begun has nothing in space yet: its defender is
// threatened and carries on with its work, and its attackers are drawn as whatever
// they are doing until it starts. A row with an encounter the server could not
// describe is taken as a fight under way, as it always was.
function fleetStateOf(row, kind) {
  const staging = Boolean(row.encounter && row.encounter.phase === "staging");
  if (staging && row.encounter.side === "defender") return "threatened";
  if (!staging && (row.encounterID || row.activity === "combat")) return "engaged";
  if (kind === "camp") return "camping";
  const phase = row.phase || "";
  if (row.gas) {
    if (row.gas.holdUntilMs > Date.now()) return "holding";
    if (["delivering", "settling", "returning", "recovery"].includes(row.gas.status) ||
        row.journey && row.journey.status === "returning") return "returning";
    if (row.gas.working) return "working";
    if (row.gas.crewRecoveryPhase || row.journey && row.journey.status === "arrived") return "holding";
    if (phase === "docked" || phase === "mission_waiting") return "forming";
    return "transit";
  }
  if (phase === "docked" || phase === "mission_waiting") return "forming";
  if (row.journey && row.journey.status === "returning") return "returning";
  if (phase === "virtual_duty_return" || phase === "returning_to_station") return "returning";
  if (phase === "duty" || phase === "duty_live" || phase === "warping_to_duty") return "working";
  if (phase === "gate_dwell" || phase === "station_dwell" || phase === "mission_holding") return "holding";
  if (row.journey && row.journey.status === "arrived") return "working";
  return "transit";
}

// On the gate line rather than at the star: the runtime times one leg at a
// time, and while the leg is a crossing the fleet is between two systems.
const fleetCrossing = (row) => Boolean(row.virtualTravel && row.nextSystemID &&
  (row.phase === "virtual_crossing" || row.phase === "mission_transit"));
// Drawn with an arrow: moving, and there is a next system to point at.
const fleetMoving = (row) => (row.state === "transit" || row.state === "returning") && row.nextSystemID > 0;

const systemNameOf = (systemID) => {
  const star = mapSystemAt(mapIndexOf(systemID));
  if (star && star[MS_NAME]) return star[MS_NAME];
  return systemID ? "system " + systemID : "?";
};
const fleetDestination = (row) => (row.routeSystemIDs.length
  ? row.routeSystemIDs[row.routeSystemIDs.length - 1] : row.systemID);

const fleetOnExpedition = (row) => Boolean(
  (row.journey && row.journey.kind === "mining_expedition") ||
  (row.expedition && !["complete", "lost"].includes(String(row.expedition.status || ""))));

// What the row is called. Built here from the job and the far end of the
// route, because the runtime has no name for a flight and a flight ID is not
// something an operator reads.
function fleetLabelOf(row, kind) {
  const dest = fleetDestination(row);
  const owner = row.homeCorporationName || "Fleet";
  switch (kind) {
    case "mining":
      if (row.gas) {
        if (row.gas.crewRecoveryPhase) return "Gas crew recovery in " + systemNameOf(row.systemID);
        return (row.state === "returning" ? "Gas return from " : row.state === "working" ? "Gas harvesting in " :
          row.state === "holding" ? "Gas task paused in " : "Gas trip to ") +
          systemNameOf(row.gas.siteSystemID || row.systemID);
      }
      // An expedition only when it is one: a wing threatened or fighting at its own
      // belt is still mining there.
      if (fleetOnExpedition(row)) {
        return "Expedition to " + systemNameOf((row.expedition && row.expedition.siteSystemID) || dest);
      }
      if (row.state === "returning") return "Return to " + systemNameOf(dest);
      return "Mining" + (row.dutyAnomaly ? " (Anomaly)" : "") + " in " +
        systemNameOf(row.state === "transit" ? dest : row.systemID);
    case "freight":
      return (row.state === "returning" ? "Return to " : "Supply run to ") + systemNameOf(dest);
    case "patrol": return systemNameOf(row.homeSystemID || row.systemID) + " patrol";
    case "escort": return "Escort to " + systemNameOf(dest);
    case "defence": return "Response to " + systemNameOf(dest);
    case "raid": return owner + " raid";
    case "camp": return owner + " camp";
    default: return owner + " fleet";
  }
}

// One row of the answer, keyed once into what the drawing reads.
export function normalizeFleet(raw, accent) {
  const members = Array.isArray(raw.members) ? raw.members : [];
  const row = {
    flightID: String(raw.flightID || ""),
    family: raw.family || null,
    phase: raw.phase || null,
    activity: raw.activity || null,
    corporationID: Number(raw.homeCorporationID) || 0,
    homeCorporationName: raw.homeCorporationName || null,
    homeSystemID: Number(raw.homeSystemID) || 0,
    systemID: Number(raw.currentSystemID) || 0,
    nextSystemID: Number(raw.nextSystemID) || 0,
    routeSystemIDs: (Array.isArray(raw.routeSystemIDs) ? raw.routeSystemIDs : [])
      .map(Number).filter(Boolean),
    routeIndex: Number.isInteger(raw.routeIndex) ? raw.routeIndex : -1,
    materialized: raw.materialized === true,
    // Where in the system a miner is working, when the server knows. Only a
    // mining wing has one, and only while it has a trip planned.
    dutyAnchorID: Number(raw.duty && raw.duty.anchorID) || 0,
    dutyAnchorName: (raw.duty && raw.duty.anchorName) || null,
    // Working an ore anomaly, not a belt: the label says so.
    dutyAnomaly: Boolean(raw.duty && raw.duty.anomaly),
    // What it is cutting, for the phase where the hold is still empty. "ore"
    // unless the manifest named something else.
    dutyResourceFamily: (raw.duty && raw.duty.resourceFamily) || null,
    // What is in the rocks this trip chose. Belt composition, not a hold: it
    // says what the wing is cutting, never how much it has cut.
    dutyOre: Array.isArray(raw.duty && raw.duty.ore) ? raw.duty.ore : [],
    members,
    // Which of the four rungs the runtime dealt this fleet. 0 for a fleet
    // minted before the rung was recorded, which draws no mark at all.
    rung: Number(raw.rung) || 0,
    pilotCount: Number(raw.pilotCount) || members.length,
    nextTransitionAtMs: Number(raw.nextTransitionAtMs) || 0,
    virtualTravel: raw.virtualTravel || null,
    journey: raw.journey || null,
    expedition: raw.expedition || null,
    gas: raw.gas || null,
    ore: Array.isArray(raw.ore) ? raw.ore : [],
    // What a convoy is holding, and what the job says the shipment is worth.
    // Only a hauler mid-job has either; an escort flying beside one has neither,
    // because the manifest is in the hold it is guarding and not in its own.
    cargo: Array.isArray(raw.cargo && raw.cargo.items) ? raw.cargo.items : [],
    cargoValueISK: Number(raw.cargo && raw.cargo.valueISK) || 0,
    roaming: raw.roaming || null,
    encounterID: raw.encounterID || null,
    // The fight's phase, this fleet's side in it and when it begins; null outside one.
    encounter: raw.encounter || null,
    contactFlightIDs: Array.isArray(raw.contactFlightIDs) ? raw.contactFlightIDs.map(String) : [],
    guardFlightIDs: Array.isArray(raw.guardFlightIDs) ? raw.guardFlightIDs.map(String) : [],
    escortsFlightID: raw.escortsFlightID ? String(raw.escortsFlightID) : null,
    lastTransitionReason: raw.lastTransitionReason || null,
    accent,
  };
  if (row.routeIndex < 0 || row.routeSystemIDs[row.routeIndex] !== row.systemID) {
    row.routeIndex = row.routeSystemIDs.indexOf(row.systemID);
  }
  row.kind = fleetKindOf(row);
  row.state = fleetStateOf(row, row.kind);
  row.label = fleetLabelOf(row, row.kind);
  return row;
}

// The fleet layer is read on the all-factions view too, where the pips are not,
// and the difference is one route's shape rather than a change of mind about
// the cost: `/api/fleets` groups the same population walk by flight, so every
// empire's fleets at once is `all=1` and a single walk, where the pips are one
// walk per corporation however they are asked for.
function flightsWanted() {
  return visible && (territoryMapFleets || territoryMapFlow);
}

// On the all-factions view the only thing naming a border is its faction's
// colour, so the badges standing on it wear the same colour rather than their
// corporation's shade -- a second palette over a picture whose whole key is the
// first one is two legends arguing.
function overviewAccentOf(corporationID) {
  const corp = corporations().find((row) => row.corporationID === corporationID);
  return corp ? factionAccent(Number(corp.factionID) || 0) : accentOf(corporationID);
}

async function loadFlights(query, accentFor) {
  try {
    const response = await fetch("api/fleets?" + query, { cache: "no-store" });
    if (!response.ok) throw new Error("HTTP " + response.status);
    const answer = await response.json();
    if (answer.online === false) throw new Error(answer.error || "the server is not running");
    if (answer.available === false) return { read: false, reason: answer.reason || "", rows: [] };
    noteRead("api/fleets?" + query, answer);
    return {
      read: true,
      rows: (answer.fleets || []).map((raw) =>
        normalizeFleet(raw, accentFor(Number(raw.homeCorporationID) || 0))),
    };
  } catch (error) {
    return { read: false, reason: error.message, rows: [] };
  }
}

function loadFlightsFor(corp) {
  const accent = accentOf(corp.corporationID);
  return loadFlights(
    "corp=" + encodeURIComponent(corp.corporationName || corp.corporationID),
    () => accent);
}

export async function loadTerritoryFlights() {
  const sel = selection();
  if (!flightsWanted() || !sel.corps.length) {
    flights = null;
    flightsError = "";
    return;
  }
  const request = ++flightsRequest;
  const answers = overview()
    ? [await loadFlights("all=1", overviewAccentOf)]
    : await Promise.all(sel.corps.map(loadFlightsFor));
  // The picker moved while the requests were in the air, or a later poll has
  // already landed. Same rule as the pips: a stale answer is not painted.
  if (request !== flightsRequest) return;
  const rows = [];
  for (const answer of answers) rows.push(...answer.rows);
  rows.sort((a, b) =>
    FLEET_STATE_ORDER.indexOf(a.state) - FLEET_STATE_ORDER.indexOf(b.state) ||
    a.label.localeCompare(b.label) || a.flightID.localeCompare(b.flightID));
  flights = {
    all: rows, rows: shownFlights(rows), byID: new Map(rows.map((row) => [row.flightID, row])), atMs: Date.now(),
  };
  const unread = answers.filter((answer) => !answer.read);
  const reason = unread.length && unread[0].reason ? ": " + unread[0].reason : "";
  flightsError = !unread.length ? ""
    : overview() ? "The cluster's fleets could not be read" + reason
      : unread.length + " of " + answers.length + " corporations could not be read" + reason;
  // No unpinning here any more: the pinned fleet is whatever the inspector has
  // open, and a fleet outside this selection's walk is still open there.
}

// The fleet-type filter. Everything the stage derives from fleets -- badges,
// routes, crossings, gate flow, tiles, hovers and the strip -- reads
// `flightRows()`, the shown ones. A lookup by ID still finds a hidden fleet,
// because the inspector can have one open.
const shownFlights = (rows) => (hiddenKinds.size ? rows.filter((row) => !hiddenKinds.has(row.kind)) : rows);
const flightRows = () => (flights ? flights.rows : []);
const allFlightRows = () => (flights ? flights.all : []);
const flightByID = (flightID) => (flights && flights.byID.get(String(flightID))) || null;

export const territoryFleetKindShown = (kind) => !hiddenKinds.has(kind);

// One row per kind for the filter under the Fleets layer, which is also the
// fleet key: the glyph each kind's badge wears under the current marker, and how
// many of the walk's fleets are that kind whether shown or not.
export function territoryFleetKinds() {
  const counts = new Map();
  for (const row of allFlightRows()) counts.set(row.kind, (counts.get(row.kind) || 0) + 1);
  return Object.entries(FLEET_KINDS).map(([kind, [label]]) => ({
    kind, label, shown: !hiddenKinds.has(kind), count: counts.get(kind) || 0,
    glyph: fleetBadgeMarkup({ kind, state: "", members: [], accent: "#c9d3dd" }, 16),
  }));
}

// No fetch: the walk already holds every kind, so the filter is a repaint.
export function setTerritoryFleetKind(kind, shown) {
  if (!FLEET_KINDS[kind]) return;
  if (shown) hiddenKinds.delete(kind); else hiddenKinds.add(kind);
  if (flights) flights.rows = shownFlights(flights.all);
  saveTerritorySettings();
  repaint();
}
// The fleets whose position is this star, crossing or not.
const flightsAt = (systemID) => flightRows().filter((row) => row.systemID === systemID);
// The fleets that will pass through this star on the rest of their route.
const flightsThrough = (systemID) => flightRows().filter((row) =>
  row.systemID !== systemID && row.routeIndex >= 0 &&
  row.routeSystemIDs.slice(row.routeIndex + 1).includes(systemID));

// Hulls this corporation has in a fleet in this system, so the pip layer can
// draw only the hulls that are in no fleet -- a shuttle, a lone courier --
// rather than marking a four-ship convoy twice. A forming fleet is docked and
// is not among the pips to begin with.
function fleetHullsAt(systemID, corporationID) {
  let total = 0;
  let real = 0;
  // Every fleet, shown or not: a hidden fleet's hulls are not pips either.
  for (const row of allFlightRows()) {
    if (row.systemID !== systemID || row.corporationID !== corporationID) continue;
    if (row.state === "forming") continue;
    total += row.pilotCount;
    if (row.materialized) real += row.pilotCount;
  }
  return { total, real };
}

function flightTotals() {
  const totals = { fleets: 0, hulls: 0, systems: new Set(), bands: [0, 0, 0], engaged: 0, materialized: 0 };
  for (const row of flightRows()) {
    totals.fleets += 1;
    totals.hulls += row.pilotCount;
    totals.systems.add(row.systemID);
    if (row.state === "engaged") totals.engaged += 1;
    if (row.materialized) totals.materialized += 1;
    const star = mapSystemAt(mapIndexOf(row.systemID));
    if (star) totals.bands[securityBandIndex(star[MS_SEC])] += 1;
  }
  return totals;
}

const fleetActivityText = (row) => {
  if (row.kind === "mining" && row.state === "working" && row.ore.length) {
    return "mining " + (row.ore[0].typeName || "ore") + (row.dutyAnomaly ? " (Anomaly)" : "");
  }
  return FLEET_ACTIVITY_TEXT[row.activity] || String(row.activity || "under way").replace(/_/g, " ");
};

// The sentence under the name: where it is and what it is doing there, or
// where it is going and how many jumps that is. Never an ETA to the
// destination, because the runtime times one leg at a time and the honest
// number is when the next gate is due.
// How long until the attackers reach a threatened fleet, off the fight's start time.
export function fleetThreatText(row, nowMs = Date.now()) {
  const startsAtMs = Number(row && row.encounter && row.encounter.startsAtMs) || 0;
  const leftMs = startsAtMs - nowMs;
  if (!startsAtMs) return "attackers on their way";
  return leftMs > 1000 ? "attackers arrive in " + duration(leftMs) : "attackers arriving";
}

function fleetStateText(row) {
  const here = esc(systemNameOf(row.systemID));
  const next = row.nextSystemID ? esc(systemNameOf(row.nextSystemID)) : "";
  const dest = esc(systemNameOf(fleetDestination(row)));
  const left = row.routeIndex >= 0 ? Math.max(0, row.routeSystemIDs.length - 1 - row.routeIndex) : 0;
  const jumps = left + " jump" + (left === 1 ? "" : "s");
  const contact = row.contactFlightIDs.map(flightByID).find(Boolean);
  switch (row.state) {
    case "working": return "<b>" + esc(fleetActivityText(row)) + "</b> in " + here;
    case "camping": return "<b>camped</b> in " + here;
    case "engaged":
      return '<b class="badv">engaged</b> in ' + here + (contact ? " with " + esc(contact.label) : "");
    case "threatened":
      return '<b class="b-threat">threatened</b> in ' + here + " &middot; " + esc(fleetThreatText(row)) +
        (contact ? " (" + esc(contact.label) + ")" : "");
    case "holding":
      return "<b>holding</b> in " + here + " &middot; " + esc(String(row.phase || "").replace(/_/g, " "));
    case "forming":
      return "<b>forming</b> at " + here + " &middot; " +
        (row.journey ? "docked, waiting to depart" : "docked");
    case "returning":
      return "<b>returning</b> to " + dest + " &middot; " + jumps + " left" +
        (fleetCrossing(row) && next ? ", crossing to " + next : "");
    default:
      return "<b>" + (fleetCrossing(row) && next ? "crossing to " + next : esc(fleetActivityText(row))) +
        "</b> &middot; " + jumps + " to " + dest;
  }
}


// ---- colour ----------------------------------------------------------------
//
// Buckets, not a colour per star, because that is the contract the painter is
// fast under: it draws one bucket at a time and setting fillStyle is what costs.
// "Inside the claim" and "outside it" are three buckets each rather than one
// colour and an alpha, which keeps the whole view inside that contract.

const areaIndex = () => {
  const index = new Map();
  for (const area of (payload && payload.areas) || []) {
    index.set(Number(area.systemID) || 0, area);
  }
  return index;
};

function heatBucket(value, edges) {
  if (!value) return 0;
  for (let i = 0; i < edges.length; i += 1) if (value <= edges[i]) return i + 1;
  return edges.length + 1;
}

const securityBand = securityBandIndex;

export function territoryPalette(mode = territoryMapFill) {
  if (territoryMapColour !== "sec") return {
    colours: MAP_HEAT_COLOURS,
    key: ["none", "1", "2-3", "4-8", "9-20", "21+"],
    bucketOf: row => heatBucket(colourSystems.get(row[MS_ID]) || 0, [1, 3, 8, 20]),
  };
  if (mode === "activity") {
    const index = areaIndex();
    const edges = [2, 6, 14, 30];
    return {
      colours: MAP_HEAT_COLOURS,
      key: ["nothing recorded", "0-2", "2-6", "6-14", "14-30", "30+"],
      bucketOf(row) {
        const area = index.get(row[MS_ID]);
        return heatBucket(area ? area.weight : 0, edges);
      },
    };
  }
  if (mode === "ships") {
    const edges = [1, 3, 8, 20];
    return {
      colours: MAP_HEAT_COLOURS,
      key: ["nobody out", "1", "2-3", "4-8", "9-20", "21+"],
      bucketOf(row) {
        let total = 0;
        for (const entry of fleetSystem(row[MS_ID])) total += entry.inSpace;
        return heatBucket(total, edges);
      },
    };
  }
  // Dimmed outside the claim only while the claim is drawn. With the layer off
  // the outline that gives the dimming its meaning is gone, and stars dimmed
  // around nothing read as a fault in the stars.
  const depth = territoryMapClaims ? footprint(selection().corps) : new Map();
  const claimed = depth.size > 0;
  return {
    colours: MAP_SECURITY_COLOURS.concat(TERR_OUTSIDE),
    key: claimed
      ? ["highsec", "lowsec", "nullsec", "", "", "outside the claim"]
      : ["highsec", "lowsec", "nullsec", "", "", ""],
    bucketOf(row) {
      const band = securityBand(row[MS_SEC]);
      // Nothing selected means nothing is outside anything, so every star is
      // at full brightness -- which is the plain security map, and the right
      // thing for a view whose picker has not been touched yet.
      return !claimed || depth.has(row[MS_ID]) ? band : band + 3;
    },
  };
}

// ---- the two paint passes --------------------------------------------------

/* The stage is the Atlas's, and this module never owns it. What it owns is a set
   of hooks -- the palette, the three paint passes, the tooltips and the overlay
   hit test -- that atlas.js copies onto the stage while the claim layers are the
   mode, and takes off again for Author mode. Assigned here and read there, so
   neither file has to know when the other finished evaluating. */
const view = atlas;
export const territoryHooks = {};

territoryHooks.paletteOf = territoryPalette;
// The stock name passes are off because this view labels differently: a base is
// named at every zoom, and everything else only when asked for. A headquarters
// you have to zoom in to find is a headquarters the map failed to show you.
//
// The region watermark stays on, because it is the one label this view has no
// answer of its own for. Falling out of the cluster tier into the region tier
// takes the tiles and their names with it, and a claim drawn over unnamed stars
// is a claim nobody can say the location of.
territoryHooks.labels = false;

territoryHooks.paintUnder = (ctx, frame) => {
  lineMarks = [];
  if (territoryMapClaims || territoryMapHunts) paintClaim(ctx);
  // Activity heat under the ore rings and over the claim: it is a fact about the
  // ground like both of them, and the ring a halo is drawn inside is the star's.
  paintHeat(ctx, frame);
  /* The ore bands over the claim and under everything else: they are a fact
     about the ground, like the claim is, and the two are meant to be read
     against each other -- whose territory the rich lowsec falls inside is the
     question an operator opens both overlays to ask. */
  paintOreBands(ctx, frame);
  /* The fleets' routes, under the stars: a route is a path *through* systems,
     so a star it passes has to stay readable over it. Flow replaces the
     individual routes rather than joining them -- one weight per gate is the
     whole point of it, and the routes it is summing would only clutter it.

     Faded with the stars, because a gate route is drawn on the gates: once the
     star map is dissolving into the tiles there is nothing left for it to run
     along, and the crossings it was describing come back as lines between the
     tiles instead. */
  if (flightsWanted() && flights && frame.alpha.stars > 0.01) {
    const everyRoute = !territoryMapFlow && territoryMapRoutes && territoryMapFleets;
    if (territoryMapFlow) paintFlow(ctx, frame.alpha.stars);
    if (everyRoute) paintRoutes(ctx, frame.alpha.stars);
    /* One route on a stage that is drawing none. Routes off and flow on are
       both deliberate reductions -- of clutter, and of individual paths into
       one weight per gate -- and a hover is neither: it is a question about one
       fleet, asked and withdrawn in the time the pointer rests. Answering it
       costs a single line that leaves when the pointer does, so the toggle
       keeps meaning what it means for the stage as a whole. */
    else if (territoryMapFleets && hoveredFleetID()) {
      paintRoutes(ctx, frame.alpha.stars, hoveredFleetID());
    }
  }
  if (flights) {
    for (const flightID of new Set([territoryMapPinnedFleet, hoveredFleetID()])) {
      if (flightID) paintFlown(ctx, flightID);
    }
  }
  ctx.setLineDash([]);
  ctx.globalAlpha = 1;
};

function paintClaim(ctx) {
  const { shapes: current } = currentShapes();
  const project = (x, y) => view.toScreen(x, y);

  // Hunting ground first, under everything, and dashed: it is the one shape on
  // this stage that is not a claim, and a dashed edge is how a map says
  // "somebody works here" rather than "somebody holds this".
  if (territoryMapHunts && current.hunts && current.hunts.length) {
    tracePath(ctx, current.hunts, project);
    ctx.fillStyle = TERR_HUNT;
    ctx.globalAlpha = 0.09;
    ctx.fill("evenodd");
    ctx.globalAlpha = 0.6;
    ctx.strokeStyle = TERR_HUNT;
    ctx.lineWidth = 1.2;
    ctx.setLineDash([5, 4]);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;
  }
  if (!territoryMapClaims) return;

  // Claim depth, stacked. Each level is the same colour at the same low alpha,
  // so a system three corporations may work comes out three times as solid
  // without any level needing a hue of its own.
  if (current.levels.length) ctx.fillStyle = TERR_DEPTH;
  ctx.globalAlpha = 0.085;
  for (const rings of current.levels) {
    tracePath(ctx, rings, project);
    ctx.fill("evenodd");
  }
  ctx.globalAlpha = 1;

  for (const { accent, rings, core } of current.outlines) {
    tracePath(ctx, rings, project);
    // The tint is dropped when several corporations are on screen: four fills
    // is a mush, and depth above is the honest aggregate. The outline stays,
    // because four outlines are legible where four fills are not.
    if (!current.levels.length) {
      ctx.fillStyle = accent;
      // A faction's region covers ground it does not claim, so it is filled at
      // the lighter of two alphas and the claimed part is filled again on top.
      // Two fills of one colour rather than two colours: the pair has to read
      // as one territory at two depths, and a second hue would read as a second
      // owner on a stage that already gives every corporation its own.
      ctx.globalAlpha = core ? 0.13 : 0.15;
      ctx.fill("evenodd");
    }
    ctx.globalAlpha = current.levels.length ? 0.72 : 0.62;
    ctx.strokeStyle = accent;
    ctx.lineWidth = 1.4;
    ctx.stroke();
    if (core && !current.levels.length) {
      // Claimed ground, over the region that spans it. No outline of its own:
      // the border is the territory's, and a second ring inside it would be a
      // second border nobody drew.
      tracePath(ctx, core, project);
      ctx.fillStyle = accent;
      ctx.globalAlpha = 0.24;
      ctx.fill("evenodd");
    }
    ctx.globalAlpha = 1;
  }
}

/* Activity heat: a halo round every system the activity window recorded
   anything in, sized and tinted by its bucket of the payload's own weight.

   A halo rather than a fill for the ore bands' reason: the star's own colour is
   the fill the panel chose, and an overlay that repainted it would cost a fact to
   buy one. Batched per bucket, so a busy cluster is five fills a frame. */
const HEAT_EDGES = [2, 6, 14, 30];

function paintHeat(ctx, frame) {
  if (!territoryMapHeat || frame.alpha.stars <= 0.01) return;
  const buckets = MAP_HEAT_COLOURS.map(() => []);
  for (const area of heatOverride || (payload && payload.areas) || []) {
    const bucket = heatBucket(Number(area.weight) || 0, HEAT_EDGES);
    if (!bucket) continue;
    const star = mapSystemAt(mapIndexOf(area.systemID));
    if (star && frame.visible(star)) buckets[bucket].push(star);
  }
  buckets.forEach((stars, bucket) => {
    if (!stars.length) return;
    const radius = Math.max(6, frame.radius + 3) + bucket * 2.2;
    ctx.fillStyle = MAP_HEAT_COLOURS[bucket];
    ctx.globalAlpha = frame.alpha.stars * (0.14 + bucket * 0.05);
    ctx.beginPath();
    for (const star of stars) {
      const [x, y] = view.toScreen(star[MS_X], star[MS_Y]);
      ctx.moveTo(x + radius, y);
      ctx.arc(x, y, radius, 0, Math.PI * 2);
    }
    ctx.fill();
  });
  ctx.globalAlpha = 1;
}

// A polygon from the shared table, laid into the current path at a position.
function tracePolygon(ctx, polygon, x, y, radius) {
  polygon.forEach(([px, py], index) => {
    const vx = x + px * radius;
    const vy = y + py * radius;
    if (index === 0) ctx.moveTo(vx, vy); else ctx.lineTo(vx, vy);
  });
}

// One icon, drawn at a position and a size, in one colour.
function paintIcon(ctx, icon, x, y, scale, colour, width) {
  ctx.strokeStyle = colour;
  ctx.fillStyle = colour;
  ctx.lineWidth = width;
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  for (const part of icon) {
    ctx.beginPath();
    if (part[0] === "dot") {
      ctx.arc(x + part[1] * scale, y + part[2] * scale, part[3] * scale, 0, Math.PI * 2);
      ctx.fill();
    } else if (part[0] === "arc") {
      ctx.arc(x + part[1] * scale, y + part[2] * scale, part[3] * scale,
        radians(part[4]), radians(part[5]));
      ctx.stroke();
    } else {
      tracePolygon(ctx, part[1], x, y, scale);
      if (part[0] === "shape") {
        ctx.closePath();
        ctx.fill();
      } else {
        ctx.stroke();
      }
    }
  }
  ctx.lineCap = "butt";
}

// The same icon as inline SVG, for the legend and for the base rows in the
// column beside the stage. It replays the same instruction table the painter
// above traces rather than approximating the pictures in CSS, because a key
// whose gear has different teeth from the map's gear has to be distrusted.
function iconMarkup(icon, colour, scale, width) {
  const at = (x, y) => (x * scale).toFixed(2) + "," + (y * scale).toFixed(2);
  const arcPoint = (cx, cy, r, degrees) =>
    at(cx + Math.cos(radians(degrees)) * r, cy + Math.sin(radians(degrees)) * r);
  return icon.map((part) => {
    if (part[0] === "dot") {
      return '<circle cx="' + (part[1] * scale).toFixed(2) + '" cy="' +
        (part[2] * scale).toFixed(2) + '" r="' + (part[3] * scale).toFixed(2) +
        '" fill="' + colour + '"/>';
    }
    if (part[0] === "arc") {
      const [, cx, cy, r, from, to] = part;
      // A full turn has no two distinct ends, so it is the one arc that has to
      // come back as a circle rather than as path data.
      if (Math.abs(to - from) >= 360) {
        return '<circle cx="' + (cx * scale).toFixed(2) + '" cy="' + (cy * scale).toFixed(2) +
          '" r="' + (r * scale).toFixed(2) + '" fill="none" stroke="' + colour +
          '" stroke-width="' + width + '"/>';
      }
      return '<path d="M' + arcPoint(cx, cy, r, from) + " A" + (r * scale).toFixed(2) + "," +
        (r * scale).toFixed(2) + " 0 " + (Math.abs(to - from) > 180 ? 1 : 0) + ",1 " +
        arcPoint(cx, cy, r, to) + '" fill="none" stroke="' + colour + '" stroke-width="' +
        width + '" stroke-linecap="round"/>';
    }
    const d = "M" + part[1].map(([x, y]) => at(x, y)).join(" L") +
      (part[0] === "shape" ? " Z" : "");
    return '<path d="' + d + '" fill="' + (part[0] === "shape" ? colour : "none") +
      '" stroke="' + colour + '" stroke-width="' + width +
      '" stroke-linejoin="round" stroke-linecap="round"/>';
  }).join("");
}

// A base as its badge and its icon: an octagonal plate edged in the type's
// colour, carrying a picture of what the base is for. A headquarters gets the
// plate filled instead of outlined and a ring around it, so it reads as the
// seat of the corporation from further out than any label survives. A base in a
// station outside its own empire is dashed -- that, and not ownership, is the
// exception worth marking.
function glyphMarkup(type, hosted, icon = null) {
  const [, colour, fallback] = BASE_TYPES[type] || BASE_TYPES.other;
  const iconKey = icon || fallback;
  const filled = type === "headquarters";
  const badge = "M" + GLYPH_BADGE.map(([x, y]) =>
    (x * 8.2).toFixed(2) + "," + (y * 8.2).toFixed(2)).join(" L") + " Z";
  const href = territoryMapIcons === "glyph" ? "" :
    windowIconURL(BASE_WINDOW_ICONS[type] || BASE_WINDOW_ICONS.other);
  const side = 8.2 * ART_SCALE * 2;
  return '<svg class="gsym" viewBox="-10 -10 20 20" width="16" height="16" ' +
    'aria-hidden="true"><path d="' + badge + '" fill="' +
    (filled && !href ? colour : "#070a0d") +
    '" stroke="' + colour + '" stroke-width="1.8"' +
    (hosted ? ' stroke-dasharray="3 2.4"' : "") + "/>" +
    (href
      ? '<image href="' + href + '" x="' + (-side / 2).toFixed(2) + '" y="' +
        (-side / 2).toFixed(2) + '" width="' + side.toFixed(2) + '" height="' +
        side.toFixed(2) + '"/>'
      : iconMarkup(GLYPH_ICONS[iconKey] || GLYPH_ICONS.dot, filled ? "#070a0d" : colour,
        8.2 * ICON_SCALE, 1.7)) +
    "</svg>";
}

/* A base at region resolution: one dot, and all there is room for. The octagon
   and its icon are 17 px across and say what the base is *for*; at the zoom
   where a jump is 20 px that sentence is unreadable and the dot answers the
   question actually being asked, which is where the bases are.

   In the badge's own colour rather than its owner's, which is the one place
   this departs from the design it was drawn from. The badge it dissolves out of
   is edged in its type's colour, and a mark that changed hue halfway through a
   cross-fade would be a cut in colour inside a dissolve in shape -- while the
   faction is already the wash it is standing on.

   A headquarters keeps its ring, because that is the one distinction that still
   survives at this size and the one an operator is scanning for. */
function paintBaseDot(ctx, x, y, base, accent) {
  const headquarters = base.kind === "headquarters";
  ctx.setLineDash([]);
  ctx.fillStyle = accent;
  ctx.beginPath();
  ctx.arc(x, y, headquarters ? 3.6 : 2.6, 0, Math.PI * 2);
  ctx.fill();
  if (!headquarters) return;
  ctx.strokeStyle = accent;
  ctx.lineWidth = 1.1;
  ctx.beginPath();
  ctx.arc(x, y, 6.4, 0, Math.PI * 2);
  ctx.stroke();
}

/* The full badge, at `strength` of its colour. The fade is threaded through
   rather than set by the caller and left alone, because this function sets the
   alpha itself for the ring and the dash -- a caller that wrapped it would have
   its fade overwritten by the first thing drawn. */
function paintBase(ctx, x, y, base, accent, type, icon = null, strength = 1) {
  const iconKey = icon || (BASE_TYPES[type] || BASE_TYPES.other)[2];
  const headquarters = base.kind === "headquarters";
  const r = baseRadius();
  const image = baseArt(type);
  // The ring, and the only part of the marker drawn before the plate: it is
  // context for the badge rather than part of it.
  if (headquarters) {
    ctx.globalAlpha = 0.55 * strength;
    ctx.lineWidth = 1.3;
    ctx.strokeStyle = accent;
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.arc(x, y, r + 4.5, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.globalAlpha = strength;
  // The plate is filled in the stage's own background before it is stroked, so
  // an icon over a claim tint, a gate line and a star all at once still reads.
  //
  // A headquarters fills that plate in the corporation's colour and inverts the
  // glyph against it. A bitmap cannot be inverted -- CCP's icons are one fixed
  // colour each, and it is not this one -- so under the art styles the seat
  // keeps its dark plate and is told by its ring, which was already the part of
  // the distinction that carried furthest.
  ctx.setLineDash(foreignHost(base) ? [3, 2.5] : []);
  ctx.fillStyle = headquarters && !image ? accent : "#070a0d";
  ctx.strokeStyle = accent;
  ctx.lineWidth = 1.9;
  ctx.beginPath();
  tracePolygon(ctx, GLYPH_BADGE, x, y, r);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  ctx.setLineDash([]);
  if (image) paintBitmap(ctx, image, x, y, r);
  else {
    paintIcon(ctx, GLYPH_ICONS[iconKey] || GLYPH_ICONS.dot, x, y,
      r * ICON_SCALE, headquarters ? "#070a0d" : accent, 1.8);
  }
}

function paintSupplyRoutes(ctx, corps, strength = 1) {
  ctx.lineWidth = 1.8;
  ctx.setLineDash([7, 5]);
  for (const corp of corps) {
    ctx.strokeStyle = accentOf(corp.corporationID);
    for (const base of basesOf(corp)) {
      const path = base.supportPath || [];
      if (path.length < 2) continue;
      // The real gate path, never a straight line between the two ends. The
      // SDE's position2D layout is schematic: two stars that look adjacent can
      // be four jumps apart through a third region, and a straight line would
      // claim a freight connection that does not exist.
      ctx.globalAlpha = (base.supplyStatus === "planned-connection" ? 0.45 : 0.85) * strength;
      ctx.beginPath();
      let started = false;
      for (const systemID of path) {
        const row = mapSystemAt(mapIndexOf(systemID));
        if (!row) continue;
        const [x, y] = view.toScreen(row[MS_X], row[MS_Y]);
        if (started) ctx.lineTo(x, y); else { ctx.moveTo(x, y); started = true; }
      }
      ctx.stroke();
    }
  }
  ctx.setLineDash([]);
  ctx.globalAlpha = 1;
}

// The registered headquarters, when the placement did not choose it. Drawn
// because every other tab will tell an operator the corporation is registered
// in Rens, and a map that silently disagreed would read as a bug in the map.
function paintRegisteredHQ(ctx, corp, strength = 1) {
  if (!corp.headquartersDisagree) return;
  const registered = mapSystemAt(mapIndexOf(corp.registeredHQSystemID));
  const chosen = mapSystemAt(mapIndexOf((basesOf(corp)[0] || {}).systemID));
  if (!registered) return;
  const [x, y] = view.toScreen(registered[MS_X], registered[MS_Y]);
  ctx.strokeStyle = TERR_REGISTERED;
  ctx.globalAlpha = 0.7 * strength;
  if (chosen) {
    const [cx, cy] = view.toScreen(chosen[MS_X], chosen[MS_Y]);
    ctx.lineWidth = 1.3;
    ctx.setLineDash([2.5, 4]);
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(cx, cy);
    ctx.stroke();
    ctx.setLineDash([]);
  }
  ctx.globalAlpha = strength;
  ctx.lineWidth = 1.8;
  ctx.beginPath();
  ctx.moveTo(x, y - 7.9);
  ctx.lineTo(x + 7.9, y);
  ctx.lineTo(x, y + 7.9);
  ctx.lineTo(x - 7.9, y);
  ctx.closePath();
  ctx.stroke();
  ctx.fillStyle = TERR_REGISTERED;
  ctx.font = "10.5px 'Segoe UI', system-ui, sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "alphabetic";
  ctx.fillText("registered HQ", x, y - 16);
}

// How many pips fit round one star before the ring stops being countable.
const TERR_PIP_LIMIT = 7;

function paintPips(ctx, visibleAt) {
  if (!fleet) return;
  const drawn = new Map();
  for (const corp of fleet.corps) {
    for (const [systemID, row] of corp.bySystem) {
      if (row.inSpace <= 0) continue;
      const list = drawn.get(systemID) || [];
      list.push({ accent: corp.accent, corporationID: corp.corporationID, ...row });
      drawn.set(systemID, list);
    }
  }
  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";
  for (const [systemID, entries] of drawn) {
    const star = mapSystemAt(mapIndexOf(systemID));
    if (!star || !visibleAt(star)) continue;
    const [cx, cy] = view.toScreen(star[MS_X], star[MS_Y]);
    // One pip per ship, filled or hollow, in the order the corporations were
    // placed -- so a system holding two corporations' ships shows both colours
    // rather than whichever answered first.
    const pips = [];
    for (const entry of entries) {
      // Only the hulls that are in no fleet, while the fleet layer is drawing
      // the ones that are: a four-ship convoy is one badge, not one badge and
      // four dots.
      const inFleets = territoryMapFleets && flights
        ? fleetHullsAt(systemID, entry.corporationID) : { total: 0, real: 0 };
      const inSpace = Math.max(0, entry.inSpace - inFleets.total);
      const real = Math.max(0, Math.min(Math.min(entry.materialized, entry.inSpace) - inFleets.real, inSpace));
      for (let i = 0; i < real; i += 1) pips.push({ accent: entry.accent, real: true });
      for (let i = 0; i < inSpace - real; i += 1) pips.push({ accent: entry.accent, real: false });
    }
    if (!pips.length) continue;
    const shown = pips.slice(0, TERR_PIP_LIMIT);
    const radius = 10 + (shown.length > 4 ? 2.5 : 0);
    shown.forEach((pip, index) => {
      const angle = (-Math.PI / 2) + (index / shown.length) * Math.PI * 2;
      const x = cx + Math.cos(angle) * radius;
      const y = cy + Math.sin(angle) * radius;
      ctx.beginPath();
      ctx.arc(x, y, pip.real ? 2.9 : 2.7, 0, Math.PI * 2);
      if (pip.real) {
        ctx.fillStyle = pip.accent;
        ctx.fill();
      } else {
        ctx.fillStyle = "#070a0d";
        ctx.fill();
        ctx.strokeStyle = pip.accent;
        ctx.lineWidth = 1.2;
        ctx.stroke();
      }
    });
    if (pips.length > shown.length) {
      ctx.fillStyle = "#d6dee7";
      ctx.font = "10px 'Segoe UI', system-ui, sans-serif";
      ctx.fillText("+" + (pips.length - shown.length), cx + radius + 5, cy + 4);
    }
  }
}

// ---- fleet badges ----------------------------------------------------------
//
// Round where a base badge is an octagon, so a fleet parked in its home system
// does not read as a second base. The disc is filled in the stage's own
// background and edged in the owner's colour, carrying the job's icon; a
// heading arrow sits on the rim while the fleet is moving; a ring says at work,
// camped or engaged; and one number sits at the lower right -- how many ships
// are in it, or what the best pilot in it has earned, whichever the bar is
// asking for. Six jobs, each a picture rather than a hue, on the rule the base
// glyphs follow: colour is spent on the owner.
const FLEET_RADIUS = 10.5;
// The art styles need a bigger disc than the glyphs do, and ship art needs the
// biggest: a hull icon is read by its silhouette, and a silhouette is the first
// thing a downscale destroys. Everything else on the badge -- the state rings,
// the heading arrow, the count in the corner, the hit target -- is expressed off
// this radius already, so the whole marker grows together.
const FLEET_RADII = { glyph: FLEET_RADIUS, hull: 16, eveui: 12.5 };
const fleetRadius = () => (FLEET_RADII[territoryMapIcons] || FLEET_RADIUS) * markGrow();
// Where a badge is solid rather than dissolving into its chevron -- the top of
// the shared marks band, so "zoom to where the badges are" and "zoom to where
// the badges arrive" are one number rather than two that drift apart.
export const FLEET_BADGE_SCALE = MAP_BANDS.marks[1];

/* A fleet at region resolution: one chevron, in its owner's colour, pointed
   the way it is flying.

   One per fleet and never a blob, which is the mockup's one explicit refusal:
   305 fleets over 5,485 stars is 305 chevrons, and that is readable because it
   is what this canvas already eats without noticing. Averaging them into a heat
   field would lose the only thing an operator is chasing -- *that* fleet, the
   one about to arrive somewhere it should not.

   A standing fleet points up, because a chevron with no heading still has to be
   the same shape as one with a heading; drawn as a dot it would read as a base. */
const FLEET_CHEVRON = 5.4;

// The panel's --warn amber, as the ring round a threatened fleet.
const FLEET_THREAT_COLOUR = "#e0b341";

function paintFleetChevron(ctx, x, y, row, heading) {
  const angle = heading === null ? -Math.PI / 2 : heading;
  const r = FLEET_CHEVRON;
  const at = (rr, da) => [x + Math.cos(angle + da) * rr, y + Math.sin(angle + da) * rr];
  ctx.setLineDash([]);
  ctx.beginPath();
  ctx.moveTo(...at(r * 1.5, 0));
  ctx.lineTo(...at(r, Math.PI * 0.72));
  ctx.lineTo(...at(r * 0.45, Math.PI));
  ctx.lineTo(...at(r, -Math.PI * 0.72));
  ctx.closePath();
  ctx.fillStyle = row.accent;
  ctx.fill();
  // Engaged is the one state that survives this far out, and it is drawn as an
  // edge rather than as a colour: the fill is spent on the owner at every tier.
  if (row.state !== "engaged") return;
  ctx.strokeStyle = "#d4614e";
  ctx.lineWidth = 1.4;
  ctx.stroke();
}

function paintFleetBadge(ctx, x, y, row, { heading = null, count = true, hot = false, strength = 1 } = {}) {
  const colour = row.accent;
  const [, iconKey] = FLEET_KINDS[row.kind] || FLEET_KINDS.other;
  const r = fleetRadius();
  // Every alpha in here is a share of the badge's own strength, so a badge
  // halfway through the marks band fades as one picture rather than as a disc
  // that dims while its state ring stays solid.
  const at = (share) => { ctx.globalAlpha = share * strength; };
  ctx.setLineDash([]);
  at(1);
  if (hot) {
    // White, not amber: amber is "your pilot" on this canvas.
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 1.5;
    at(0.9);
    ctx.beginPath();
    ctx.arc(x, y, r + 7.5, 0, Math.PI * 2);
    ctx.stroke();
    at(1);
  }
  if (row.state === "engaged") {
    ctx.strokeStyle = "#d4614e";
    ctx.lineWidth = 1.2;
    at(0.8);
    ctx.beginPath();
    ctx.arc(x, y, r + 4, 0, Math.PI * 2);
    ctx.stroke();
    ctx.lineWidth = 1.6;
    at(0.45);
    ctx.beginPath();
    ctx.arc(x, y, r + 9, 0, Math.PI * 2);
    ctx.stroke();
    at(1);
  } else if (row.state === "threatened") {
    // Amber and broken: attackers are on their way, and nothing is fighting yet.
    ctx.strokeStyle = FLEET_THREAT_COLOUR;
    ctx.lineWidth = 1.4;
    at(0.9);
    ctx.setLineDash([3.2, 2.6]);
    ctx.beginPath();
    ctx.arc(x, y, r + 4, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);
    at(1);
  } else if (row.state === "working" || row.state === "camping") {
    ctx.strokeStyle = colour;
    ctx.lineWidth = 1.1;
    at(0.8);
    ctx.setLineDash([2.4, 3]);
    ctx.beginPath();
    ctx.arc(x, y, r + 4, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);
    at(1);
  }
  if (heading !== null) {
    // The arrow: a triangle on the rim, pointed the way the fleet is flying.
    const tip = r + 8;
    const base = r + 1.5;
    const half = 4.2;
    const ang = Math.atan2(half, base);
    const hyp = Math.hypot(base, half);
    const at = (rr, da) => [x + Math.cos(heading + da) * rr, y + Math.sin(heading + da) * rr];
    ctx.beginPath();
    ctx.moveTo(...at(tip, 0));
    ctx.lineTo(...at(hyp, ang));
    ctx.lineTo(...at(hyp, -ang));
    ctx.closePath();
    ctx.fillStyle = colour;
    ctx.fill();
    ctx.strokeStyle = "#070a0d";
    ctx.lineWidth = 1;
    ctx.stroke();
  }
  // One edge, whether the hulls are on a grid or are a position only. The
  // dashed rim used to say "virtual", and on a stage where most of the
  // population is virtual most of the time it said it about nearly every badge
  // -- a distinction drawn everywhere is not a distinction. The pinned card and
  // the tooltip still print it in a word, for the one fleet being asked about.
  ctx.fillStyle = "#070a0d";
  ctx.strokeStyle = colour;
  ctx.lineWidth = 2.1;
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
  const image = fleetArt(row);
  if (image) paintBitmap(ctx, image, x, y, r);
  else paintIcon(ctx, GLYPH_ICONS[iconKey] || GLYPH_ICONS.dot, x, y, r * 0.6, colour, 1.7);
  const badge = count ? fleetBadgeNumber(row) : "";
  if (badge) {
    const bx = x + r * 0.78;
    const by = y + r * 0.78;
    ctx.fillStyle = colour;
    ctx.beginPath();
    ctx.arc(bx, by, 5.6, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#070a0d";
    // A rung mark is up to three glyphs where a ship count is one, and "III" at
    // the count's size is wider than the 11-pixel disc holding it.
    ctx.font = "700 " + (badge.length > 2 ? 6.4 : badge.length > 1 ? 7.4 : 8.5) +
      "px 'Segoe UI', system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(badge, bx, by + 0.5);
    ctx.textBaseline = "alphabetic";
  }
}

// The same badge as inline SVG for the column and the legend, from the same
// table, for the same reason the base glyphs are: a key that drifts from the
// map is worse than no key.
function fleetBadgeMarkup(row, size = 20, { heading = null, colour = null } = {}) {
  const c = colour || row.accent;
  const [, iconKey] = FLEET_KINDS[row.kind] || FLEET_KINDS.other;
  const r = 9.5;
  /* The box is cut to what this badge actually draws. A heading arrow reaches
     r + 8 and a state ring r + 4, and a box drawn for the arrow around a badge
     with no arrow is a third of its width spent on nothing -- which inline,
     where the size is the line it sits on, is a picture that cannot be made
     bigger without moving the text apart. */
  const box = heading !== null ? r + 8.5 : r + 5;
  let out = '<svg class="gsym fsym" viewBox="' + [-box, -box, box * 2, box * 2].join(" ") +
    '" width="' + size + '" height="' + size + '" aria-hidden="true">';
  if (row.state === "engaged") {
    out += '<circle r="' + (r + 4) + '" fill="none" stroke="#d4614e" stroke-width="1.2" opacity=".8"/>';
  } else if (row.state === "threatened") {
    out += '<circle r="' + (r + 4) + '" fill="none" stroke="' + FLEET_THREAT_COLOUR +
      '" stroke-width="1.4" stroke-dasharray="3.2 2.6" opacity=".9"/>';
  } else if (row.state === "working" || row.state === "camping") {
    out += '<circle r="' + (r + 4) + '" fill="none" stroke="' + c +
      '" stroke-width="1.1" stroke-dasharray="2.4 3" opacity=".8"/>';
  }
  if (heading !== null) {
    const tip = r + 8;
    const base = r + 1.5;
    const half = 4.2;
    const ang = Math.atan2(half, base);
    const hyp = Math.hypot(base, half);
    const p = (rr, da) => (Math.cos(heading + da) * rr).toFixed(2) + "," +
      (Math.sin(heading + da) * rr).toFixed(2);
    out += '<path d="M' + p(tip, 0) + " L" + p(hyp, ang) + " L" + p(hyp, -ang) + ' Z" fill="' + c +
      '" stroke="#070a0d" stroke-width="1"/>';
  }
  out += '<circle r="' + r + '" fill="#070a0d" stroke="' + c + '" stroke-width="2.1"/>';
  // The hull in `hull` style, the window icon otherwise, the glyph when neither
  // is there -- and filled-and-clipped or inset on the same rule the painter
  // uses, so a row in the column beside the stage carries the picture its
  // marker on the stage is carrying rather than a second drawing of it.
  const hullTypeID = (hullGroups(row.members)[0] || {}).typeID || 0;
  const hull = territoryMapIcons === "hull" && hullTypeID && art && art.available;
  const href = territoryMapIcons === "glyph" ? ""
    : hull ? artURL("icon", hullTypeID)
      : windowIconURL(FLEET_WINDOW_ICONS[row.kind] || FLEET_WINDOW_ICONS.other);
  const side = (hull ? r - 1 : r * ART_SCALE) * 2;
  out += (href
    ? '<image href="' + href + '" x="' + (-side / 2).toFixed(2) + '" y="' +
      (-side / 2).toFixed(2) + '" width="' + side.toFixed(2) + '" height="' +
      side.toFixed(2) + '"' +
      // One shared clip for every badge on the page: the viewBox is fixed, so
      // the disc is the same disc whatever size the caller asks the svg to be.
      (hull ? ' clip-path="url(#fbclip)"' : "") + "/>"
    : iconMarkup(GLYPH_ICONS[iconKey] || GLYPH_ICONS.dot, c, r * 0.6, 1.7)) + "</svg>";
  return out;
}

// The badge's picture alone, for the inspector's header and breadcrumb, which
// draw their own frame: the kind's glyph, its lead hull or its window icon, on
// the current marker setting and the badge's own fallbacks. `currentColor`, so
// the frame's CSS colours the glyph.
export function fleetIconMarkup(row, size = 20) {
  const kind = (row && row.kind) || "other";
  const [, iconKey] = FLEET_KINDS[kind] || FLEET_KINDS.other;
  const hullTypeID = (hullGroups(row && row.members)[0] || {}).typeID || 0;
  const hull = territoryMapIcons === "hull" && hullTypeID && art && art.available;
  const href = territoryMapIcons === "glyph" ? ""
    : hull ? artURL("icon", hullTypeID)
      : windowIconURL(FLEET_WINDOW_ICONS[kind] || FLEET_WINDOW_ICONS.other);
  const side = hull ? 20 : 16;
  return '<svg class="gsym eico" viewBox="-10 -10 20 20" width="' + size + '" height="' + size +
    '" aria-hidden="true">' + (href
    ? '<image href="' + href + '" x="' + -side / 2 + '" y="' + -side / 2 + '" width="' + side +
      '" height="' + side + '"/>'
    : iconMarkup(GLYPH_ICONS[iconKey] || GLYPH_ICONS.dot, "currentColor", 7.4, 1.7)) + "</svg>";
}

// The inspector's other entities, drawn in the glyphs' four primitives so the
// header and the breadcrumb speak the stage's vocabulary. A base is the generic
// station here: its trade is on the stage, and the header is about the entity.
const ENTITY_ICONS = {
  // A sun with one planet on its orbit.
  system: [["dot", 0, 0, 0.3], ["arc", 0, 0, 0.8, 0, 360], ["dot", 0.57, -0.57, 0.2]],
  // Head and shoulders.
  pilot: [["arc", 0, -0.42, 0.36, 0, 360], ["arc", 0, 0.95, 0.8, 180, 360]],
  // Two of them, for a crew.
  crew: [
    ["arc", -0.4, -0.3, 0.26, 0, 360], ["arc", 0.4, -0.3, 0.26, 0, 360],
    ["arc", -0.4, 0.9, 0.55, 180, 360], ["arc", 0.4, 0.9, 0.55, 180, 360],
  ],
  // A pediment on two walls and a door: the seat of a company.
  corp: [
    ["line", [[-0.85, 0.85], [0.85, 0.85]]],
    ["line", [[-0.6, 0.85], [-0.6, -0.3], [0, -0.85], [0.6, -0.3], [0.6, 0.85]]],
    ["line", [[-0.2, 0.85], [-0.2, 0.2], [0.2, 0.2], [0.2, 0.85]]],
  ],
  // A hub with two docking arms.
  base: [
    ["arc", 0, 0, 0.42, 0, 360],
    ["line", [[-0.95, 0], [-0.42, 0]]], ["line", [[0.42, 0], [0.95, 0]]],
    ["line", [[-0.95, -0.35], [-0.95, 0.35]]], ["line", [[0.95, -0.35], [0.95, 0.35]]],
  ],
  // Crosshairs.
  hunt: [
    ["arc", 0, 0, 0.6, 0, 360], ["dot", 0, 0, 0.14],
    ["line", [[0, -0.98], [0, -0.32]]], ["line", [[0, 0.32], [0, 0.98]]],
    ["line", [[-0.98, 0], [-0.32, 0]]], ["line", [[0.32, 0], [0.98, 0]]],
  ],
  // A swallowtail banner on its rod.
  faction: [
    ["line", [[-0.85, -0.85], [0.85, -0.85]]],
    ["line", [[-0.6, -0.85], [-0.6, 0.85], [0, 0.42], [0.6, 0.85], [0.6, -0.85]]],
  ],
  // Two crossed blades with their guards.
  battle: [
    ["line", [[-0.85, -0.85], [0.6, 0.6]]], ["line", [[0.85, -0.85], [-0.6, 0.6]]],
    ["line", [[0.3, 0.85], [0.85, 0.3]]], ["line", [[-0.3, 0.85], [-0.85, 0.3]]],
  ],
};

export function entityIconMarkup(type, size = 20) {
  const icon = ENTITY_ICONS[type];
  if (!icon) return fleetIconMarkup(null, size);
  return '<svg class="gsym eico" viewBox="-10 -10 20 20" width="' + size + '" height="' + size +
    '" aria-hidden="true">' + iconMarkup(icon, "currentColor", 7.4, 1.7) + "</svg>";
}

// The clip the badges above name. Emitted once, into the stage's own markup,
// because a def repeated in every badge is the same def resolved by its first
// copy anyway.
const FLEET_BADGE_CLIP =
  '<svg width="0" height="0" aria-hidden="true" style="position:absolute">' +
  '<defs><clipPath id="fbclip"><circle r="8.5"/></clipPath></defs></svg>';

// Where each badge was drawn this frame, in stage pixels, for the hit test.
// Rebuilt every frame the fleet layer paints, so a pan moves the hits with it.
let fleetMarks = [];
// Where each weighted line was drawn this frame, gate flow and region crossings
// both, for the hover that carries its count. Cleared by `paintUnder`, the first
// pass of every frame.
let lineMarks = [];

// The fleet under the pointer, or "". The hit test already tracks it for the
// tooltip and already schedules a frame when it changes, so the badges and the
// routes get the pinned fleet's emphasis off a hover for free -- which is what
// makes "where is that one going" a pointer movement rather than a click and a
// click back. "" rather than null so a comparison against a flight ID cannot
// match nothing.
function hoveredFleetID() {
  const token = view.overlayHover;
  return typeof token === "string" && token.startsWith("fleet:") ? token.slice(6) : "";
}

// What a fleet is standing on: its star, or the gate line at how far across it
// is. The coarse chevron is drawn here, on the star, because the ring of slots
// is finer than the tier that draws it.
function fleetAnchor(row, nowMs) {
  const here = mapSystemAt(mapIndexOf(row.systemID));
  if (!here) return null;
  const [hx, hy] = view.toScreen(here[MS_X], here[MS_Y]);
  if (fleetCrossing(row)) {
    const next = mapSystemAt(mapIndexOf(row.nextSystemID));
    if (next) {
      const [nx, ny] = view.toScreen(next[MS_X], next[MS_Y]);
      const travel = row.virtualTravel;
      const progress = travel.durationMs > 0
        ? Math.max(0, Math.min(1, (nowMs - travel.startedAtMs) / travel.durationMs)) : 0.5;
      const t = 0.35 + 0.3 * progress;
      return { x: hx + (nx - hx) * t, y: hy + (ny - hy) * t, crossing: true };
    }
  }
  return { x: hx, y: hy, crossing: false };
}

// The badge itself: the anchor, plus the slot the star handed this fleet.
function fleetPosition(row, nowMs) {
  const at = fleetAnchor(row, nowMs);
  if (!at || at.crossing) return at;
  const [dx, dy] = markSlotAt(row.systemID, "fleet:" + row.flightID);
  return { x: at.x + dx, y: at.y + dy, crossing: false };
}

// Toward the next system on the route, not the destination: the schematic
// layout can put the destination on the far side of a jump that does not
// exist, and the gate route is what the fleet is actually flying.
function fleetHeading(row, at) {
  if (!fleetMoving(row)) return null;
  const next = mapSystemAt(mapIndexOf(row.nextSystemID));
  if (!next) return null;
  const [nx, ny] = view.toScreen(next[MS_X], next[MS_Y]);
  return Math.atan2(ny - at.y, nx - at.x);
}

// Lay a run of systems into the current path. False when none of them is on
// this map build, so the caller strokes nothing rather than a stray point.
function traceSystems(ctx, systemIDs) {
  let started = false;
  ctx.beginPath();
  for (const systemID of systemIDs) {
    const star = mapSystemAt(mapIndexOf(systemID));
    if (!star) continue;
    const [x, y] = view.toScreen(star[MS_X], star[MS_Y]);
    if (started) ctx.lineTo(x, y); else { ctx.moveTo(x, y); started = true; }
  }
  return started;
}

// Routes: the remaining part dashed in the owner's colour and the destination
// as a hollow ring. Every polyline is the real gate path the runtime is flying,
// never a straight line between the ends. The flown part is `paintFlown`'s.
function paintRoutes(ctx, strength = 1, onlyFlightID = "") {
  const pinned = territoryMapPinnedFleet;
  const hovered = hoveredFleetID();
  const at = (share) => { ctx.globalAlpha = share * strength; };
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  for (const row of flightRows()) {
    if (onlyFlightID && row.flightID !== onlyFlightID) continue;
    if (row.routeIndex < 0 || row.routeSystemIDs.length < 2) continue;
    const hot = pinned === row.flightID || hovered === row.flightID;
    const remaining = row.routeSystemIDs.slice(row.routeIndex);
    if (remaining.length > 1) {
      ctx.strokeStyle = row.accent;
      ctx.lineWidth = hot ? 2.2 : 1.5;
      at(hot ? 0.95 : 0.6);
      ctx.setLineDash([6, 5]);
      if (traceSystems(ctx, remaining)) ctx.stroke();
      ctx.setLineDash([]);
      const end = mapSystemAt(mapIndexOf(remaining[remaining.length - 1]));
      if (end) {
        const [x, y] = view.toScreen(end[MS_X], end[MS_Y]);
        ctx.lineWidth = hot ? 1.8 : 1.3;
        at(hot ? 1 : 0.75);
        ctx.beginPath();
        ctx.arc(x, y, 7.5, 0, Math.PI * 2);
        ctx.stroke();
      }
      at(1);
    }
  }
  ctx.lineCap = "butt";
  ctx.lineJoin = "miter";
}

/* The flown part of one fleet's route: a solid line in the owner's colour with a
   breadcrumb per system passed, brighter toward where it is now. Drawn only for
   the fleet under the pointer and the fleet open in the inspector, at every zoom
   and whatever the route switches say -- a trail on every fleet at once was the
   layer's clutter, and the one fleet being asked about is the one worth it. */
function paintFlown(ctx, flightID) {
  const row = flightByID(flightID);
  if (!row || row.routeIndex < 1) return;
  const flown = row.routeSystemIDs.slice(0, row.routeIndex + 1);
  if (flown.length < 2) return;
  ctx.save();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.setLineDash([]);
  ctx.strokeStyle = row.accent;
  ctx.fillStyle = row.accent;
  ctx.lineWidth = 3;
  ctx.globalAlpha = 0.45;
  if (traceSystems(ctx, flown)) ctx.stroke();
  flown.slice(0, -1).forEach((systemID, i) => {
    const star = mapSystemAt(mapIndexOf(systemID));
    if (!star) return;
    const [x, y] = view.toScreen(star[MS_X], star[MS_Y]);
    ctx.globalAlpha = 0.25 + (0.6 * (i + 1)) / flown.length;
    ctx.beginPath();
    ctx.arc(x, y, 2.2, 0, Math.PI * 2);
    ctx.fill();
  });
  ctx.restore();
}

/* A weighted movement line: gate flow at the star tiers, a region crossing at the
   cluster tier. Thin, wider with volume, one arrowhead at the middle pointing the
   way most of the fleets went and none when the two ways balance. No number on
   it: a count printed on every line was the clutter, so it moved to the hover,
   which is why each line is registered in `lineMarks` as it is drawn. */
function paintWeightedLine(ctx, from, to, entry, strength, { inset, token, yieldToStars = false }) {
  const forward = entry.dir >= 0;
  const [p, q] = forward ? [from, to] : [to, from];
  const len = Math.hypot(q.x - p.x, q.y - p.y) || 1;
  const ux = (q.x - p.x) / len;
  const uy = (q.y - p.y) / len;
  const x1 = p.x + ux * inset;
  const y1 = p.y + uy * inset;
  const x2 = q.x - ux * inset;
  const y2 = q.y - uy * inset;
  const width = weightedLineWidth(entry.n);
  ctx.save();
  ctx.lineCap = "round";
  ctx.setLineDash([]);
  ctx.strokeStyle = FLOW_COLOUR;
  ctx.lineWidth = width;
  ctx.globalAlpha = strength * (0.45 + Math.min(entry.n, 6) * 0.06);
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.stroke();
  if (entry.dir !== 0 && len > inset * 2 + 14) {
    const mx = (x1 + x2) / 2 + ux * 3;
    const my = (y1 + y2) / 2 + uy * 3;
    const head = 3 + width;
    ctx.fillStyle = FLOW_COLOUR;
    ctx.beginPath();
    ctx.moveTo(mx + ux * head, my + uy * head);
    ctx.lineTo(mx - ux * head * 0.6 - uy * head * 0.75, my - uy * head * 0.6 + ux * head * 0.75);
    ctx.lineTo(mx - ux * head * 0.6 + uy * head * 0.75, my - uy * head * 0.6 - ux * head * 0.75);
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();
  if (strength > 0.3) {
    const along = (entry.n + Math.abs(entry.dir)) / 2;
    lineMarks.push({ x1, y1, x2, y2, r: Math.max(5, width / 2 + 3), token, yieldToStars,
      n: entry.n, along, against: entry.n - along, forward });
  }
}

const FLOW_COLOUR = "#9fb3c8";
const weightedLineWidth = (n) => 0.9 + Math.sqrt(Math.min(n, 16)) * 0.55;

// Flow: every gate weighted by how many of the selected fleets have flown or
// will fly it. The picture that survives zooming out, and the one that says
// *this* is the pipe.
function paintFlow(ctx, strength = 1) {
  const weight = new Map();
  for (const row of flightRows()) {
    const ids = row.routeSystemIDs;
    for (let i = 1; i < ids.length; i += 1) {
      const a = ids[i - 1];
      const b = ids[i];
      if (mapIndexOf(a) === null || mapIndexOf(b) === null) continue;
      const key = Math.min(a, b) + ":" + Math.max(a, b);
      const entry = weight.get(key) || { a: Math.min(a, b), b: Math.max(a, b), n: 0, dir: 0 };
      entry.n += 1;
      entry.dir += a < b ? 1 : -1;
      weight.set(key, entry);
    }
  }
  for (const entry of weight.values()) {
    const A = mapSystemAt(mapIndexOf(entry.a));
    const B = mapSystemAt(mapIndexOf(entry.b));
    if (!A || !B) continue;
    const [ax, ay] = view.toScreen(A[MS_X], A[MS_Y]);
    const [bx, by] = view.toScreen(B[MS_X], B[MS_Y]);
    paintWeightedLine(ctx, { x: ax, y: ay }, { x: bx, y: by }, entry, strength,
      { inset: 8, token: "flow:" + entry.a + ":" + entry.b, yieldToStars: true });
  }
}

/* The markers, at whichever of the two star-tier resolutions the zoom is in --
   or both at part strength through the handover between them.

   A badge is a disc with a job icon, a state ring and a hull count, and it is
   21 px across however far out you are; a chevron is the same fleet said in
   five pixels, which is what fits once a jump is twenty. Neither is a fallback
   for the other and neither ever stands alone: the rule this whole tiering
   exists for is that nothing disappears at a boundary, it only gets coarser.

   The hit test goes on the badges only. A chevron is smaller than the slop on a
   trackpad, and a five-pixel target is a target nobody can hit on purpose --
   clicking through to the star underneath is the better answer at that zoom. */
function paintFleets(ctx, frame) {
  const rows = flightRows();
  if (!rows.length) return;
  const { marks, coarseMarks } = frame.alpha;
  const nowMs = Date.now();
  ctx.textAlign = "center";
  const offstage = (at) => at.x < -30 || at.y < -30 ||
    at.x > view.stageSize.width + 30 || at.y > view.stageSize.height + 30;

  /* The chevrons sit on the star rather than in the slots off it. The slots
     exist so two badges in one system stay two badges, and at this size they
     already do -- a ring wide enough to hold badges would throw a system's
     chevrons further from it than the next system is. */
  if (coarseMarks > 0.01) {
    ctx.globalAlpha = coarseMarks;
    for (const row of rows) {
      const at = fleetAnchor(row, nowMs);
      if (!at || offstage(at)) continue;
      paintFleetChevron(ctx, at.x, at.y, row, fleetHeading(row, at));
    }
    ctx.globalAlpha = 1;
  }

  if (marks > 0.01) {
    const isHot = (row) =>
      territoryMapPinnedFleet === row.flightID || hoveredFleetID() === row.flightID;
    // The fleet being asked about paints last, so it is the top of whatever
    // stack it is in: a hover ring drawn under the badge beside it is a ring
    // around nothing, which is the one thing a stack could have cost.
    const order = rows.filter((row) => !isHot(row)).concat(rows.filter(isHot));
    for (const row of order) {
      const at = fleetPosition(row, nowMs);
      if (!at || offstage(at)) continue;
      paintFleetBadge(ctx, at.x, at.y, row, {
        heading: fleetHeading(row, at),
        hot: isHot(row),
        strength: marks,
      });
      // Off the badge's own radius rather than the 16 px this used to be: a
      // style that draws a bigger marker has to be a style with a bigger hit
      // target, or the art you can see is art you cannot hover the edge of.
      fleetMarks.push({ x: at.x, y: at.y, r: fleetRadius() + 5.5,
        token: "fleet:" + row.flightID });
    }
    ctx.globalAlpha = 1;
  }
  ctx.textBaseline = "alphabetic";
}

function paintLabels(ctx, corps, visibleAt) {
  if (territoryMapNameMode === "none") return;
  const baseSystems = new Set();
  for (const corp of territoryMapBases ? corps : []) {
    for (const base of visibleBases(corp)) baseSystems.add(Number(base.systemID) || 0);
  }
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  ctx.lineJoin = "round";
  for (const star of mapSystems()) {
    if (!visibleAt(star) || !star[MS_NAME]) continue;
    const isBase = baseSystems.has(star[MS_ID]);
    if (!isBase && territoryMapNameMode !== "all") continue;
    const [x, y] = view.toScreen(star[MS_X], star[MS_Y]);
    ctx.font = (isBase ? "600 11.5px" : "10px") + " 'Segoe UI', system-ui, sans-serif";
    // Outlined rather than boxed. A name over a claim tint on top of a gate
    // line has nothing constant behind it, and a halo is the only thing that
    // stays legible over all three.
    ctx.strokeStyle = "#070a0d";
    ctx.lineWidth = 2.6;
    // A name under a star has to clear whatever the star is wearing: the ring of
    // markers when it has one, the ring of pips when the hulls are showing. Both
    // are measured rather than assumed, so a name is never held off by room the
    // markers at this zoom are not using.
    let reach = 0;
    for (const [, dy] of (markSlots.get(star[MS_ID]) || new Map()).values()) {
      reach = Math.max(reach, dy + Math.max(fleetRadius(), baseRadius()) + 4);
    }
    const dy = Math.max(reach, territoryMapShips && fleetSystem(star[MS_ID]).length ? 14 : 7);
    ctx.strokeText(star[MS_NAME], x, y + dy);
    ctx.fillStyle = isBase ? "#d6dee7" : "#8f9dac";
    ctx.fillText(star[MS_NAME], x, y + dy);
  }
}

territoryHooks.paintOver = (ctx, frame) => {
  const { marks, coarseMarks, stars } = frame.alpha;
  const sel = selection();
  const markers = new Map();
  // Every hit target this frame draws -- bases here, fleets below, the tiles'
  // corner badges after -- rebuilt from nothing, so a pan moves them all together.
  fleetMarks = [];
  if (sel.corps.length && territoryMapBases) {
    for (const corp of sel.corps) {
      // The corporation travels with the base, because the badge's picture is a
      // fact about its owner as well as about its trade: a headquarters wears
      // its faction's crest.
      for (const base of visibleBases(corp)) {
        if (!markers.has(base.systemID)) markers.set(base.systemID, new Map());
        markers.get(base.systemID).set(baseType(corp, base), { base, corp });
      }
    }
  }
  /* Both passes place their markers out of this one arrangement, which is what
     keeps a fleet off the outpost standing in the same star. Below the marks
     band there is no arrangement at all: what is drawn out there is a dot and a
     chevron on the star itself, and a name held off by a ring nothing is
     standing on would be a gap with no cause. */
  if (marks > 0.01) buildMarkSlots(markers, territoryMapFleets && flights ? flightRows() : []);
  else markSlots = new Map();
  if (sel.corps.length && territoryMapBases) {
    if (!isFactionView(sel.kind) && marks > 0.01) {
      paintSupplyRoutes(ctx, sel.corps.map(corp => ({ ...corp, bases: visibleBases(corp) })), marks);
    }
    for (const corp of sel.corps) {
      if (!isFactionView(sel.kind) && !hiddenBaseTypes.has("headquarters") && marks > 0.01) {
        paintRegisteredHQ(ctx, corp, marks);
      }
    }
    ctx.globalAlpha = 1;
    for (const [systemID, types] of markers) {
      const star = mapSystemAt(mapIndexOf(systemID));
      if (!star) continue;
      const [x, y] = view.toScreen(star[MS_X], star[MS_Y]);
      const entries = [...types].sort(([a], [b]) => a.localeCompare(b));
      entries.forEach(([type, { base, corp }], index) => {
        const accent = BASE_TYPES[type][1];
        // The dot keeps a fixed nudge of its own rather than the slot: out where
        // the dots are drawn a slot is wider than the jump, and two bases that
        // became one dot would be a base lost rather than a base tidied.
        if (coarseMarks > 0.01) {
          const angle = -Math.PI / 2 + index * Math.PI * 2 / entries.length;
          const spread = entries.length > 1 ? 6 : 0;
          ctx.globalAlpha = coarseMarks;
          paintBaseDot(ctx, x + Math.cos(angle) * spread, y + Math.sin(angle) * spread,
            base, accent);
        }
        if (marks > 0.01) {
          const [dx, dy] = markSlotAt(systemID, "base:" + type);
          paintBase(ctx, x + dx, y + dy, base, accent, type, baseIcon(corp, type), marks);
          // A badge is a door, like a fleet's: the base's own ID is the token, so a
          // click opens that office rather than the star it stands beside.
          const id = baseID(base.stationID, corp.corporationID);
          if (id) fleetMarks.push({ x: x + dx, y: y + dy, r: baseRadius() + 3, token: "base:" + id });
        }
      });
    }
    ctx.globalAlpha = 1;
  }
  // The pips are hulls, one dot each, and they have no coarser form: a hull
  // that is in no fleet is the finest thing this map draws, so it leaves with
  // the badges rather than standing in for anything.
  if (territoryMapShips && marks > 0.01) {
    ctx.globalAlpha = marks;
    paintPips(ctx, frame.visible);
    ctx.globalAlpha = 1;
  }
  // Fleets over the pips and under the names: a badge has to win against a
  // star and a pip, and a name has to win against everything.
  if (territoryMapFleets && flights) paintFleets(ctx, frame);
  // The names go with the stars they are under. A base name is drawn at every
  // zoom the star map is the picture -- that is this view's own rule and the
  // reason it turns the stock label passes off -- but "every zoom" stops where
  // the stars themselves dissolve into the tiles, and the tile carries the
  // region name from there.
  if (stars > 0.01) {
    ctx.globalAlpha = stars;
    paintLabels(ctx, sel.corps, frame.visible);
  }
  ctx.setLineDash([]);
  ctx.globalAlpha = 1;
};

// ---- the cluster tier ------------------------------------------------------
//
// Seventy tiles instead of 5,485 stars, and the same three facts said on them.
// The shared painter draws the tiles, their wash and their names; what belongs
// to this tab is what is standing in each region and what is crossing between
// them, which is the point of the whole exercise:
//
//   Bases    a crest on the tile when a headquarters is in there, and the count
//            on hover. Seventy crests is a picture; five hundred octagons over
//            seventy boxes is not.
//   Standing one badge per tile with the fleets in it counted, red when any of
//            them is engaged.
//   Moving   lines between the tiles, wider with how many fleets cross that
//            boundary -- so watching a war start looks like watching the lines
//            thicken on one side of the map.
//
// What this deliberately does not do is average fleets into a heat field. The
// count is a count, the hover lists the owners, and the fleet an operator is
// chasing is still findable by falling one tier back into its chevron.

// The selection rolled up to regions. One walk of the bases and one of the
// fleets, per frame the tiles are drawn on -- which is cheap against the
// seventy boxes the shared painter has just relaxed, and always current, where
// a cache would have to be invalidated by the picker, the poll and the toggles.
function regionRollUp() {
  const tiles = new Map();
  const tile = (index) => {
    let entry = tiles.get(index);
    if (!entry) {
      entry = { bases: 0, crest: null, crestColour: null, fleets: 0, hulls: 0,
        engaged: false, owners: new Map(), accents: new Set() };
      tiles.set(index, entry);
    }
    return entry;
  };
  // The bases are left out of the all-factions roll-up: at that scale the
  // picture is the borders, and a crest per region out of every empire's seats
  // at once is a mark about whoever happened to be first in the payload. The
  // fleets below are rolled up on every view, because a count of what is moving
  // is the same fact whoever is selected.
  for (const corp of overview() || !territoryMapBases ? [] : selection().corps) {
    for (const base of visibleBases(corp)) {
      const index = mapRegionIndexOf(base.systemID);
      if (index === null) continue;
      const entry = tile(index);
      entry.bases += 1;
      // The first headquarters in the region wins the crest. A region holding
      // two empires' seats is a region whose *tile* is already washed in one of
      // them, and a second crest beside the first would be an argument between
      // two marks rather than a second fact.
      if (baseType(corp, base) === "headquarters" && !entry.crest) {
        entry.crest = baseIcon(corp, "headquarters");
        entry.crestColour = MAP_FACTION_COLOURS[Number(corp.factionID) || 0] || "#ffffff";
      }
    }
  }
  for (const row of flightRows()) {
    const index = mapRegionIndexOf(row.systemID);
    if (index === null) continue;
    const entry = tile(index);
    entry.fleets += 1;
    entry.hulls += row.pilotCount;
    if (row.state === "engaged") entry.engaged = true;
    entry.accents.add(row.accent);
    const owner = row.homeCorporationName || "Fleet";
    entry.owners.set(owner, (entry.owners.get(owner) || 0) + 1);
  }
  return tiles;
}

/* Every boundary a fleet's route crosses, counted. A leg whose two ends are in
   different regions is one crossing of the boundary between them, which is the
   same arithmetic `paintFlow` does per gate said one tier coarser -- and it is
   the whole route rather than the remaining part, so a pipe stays thick while
   the fleets using it are still on it.
   Keyed on the lower index first with the direction summed separately, so two
   fleets crossing the same border opposite ways cancel into a plain line rather
   than fighting over which way the arrowhead points. */
function regionCrossings() {
  const weight = new Map();
  for (const row of flightRows()) {
    const ids = row.routeSystemIDs;
    for (let i = 1; i < ids.length; i += 1) {
      const from = mapRegionIndexOf(ids[i - 1]);
      const to = mapRegionIndexOf(ids[i]);
      if (from === null || to === null || from === to) continue;
      const key = Math.min(from, to) + ":" + Math.max(from, to);
      const entry = weight.get(key) ||
        { a: Math.min(from, to), b: Math.max(from, to), n: 0, dir: 0 };
      entry.n += 1;
      entry.dir += from < to ? 1 : -1;
      weight.set(key, entry);
    }
  }
  return weight;
}

// The lines, over the shared painter's own region links and under the tiles'
// marks. Drawn by the flow layer's painter rather than a new one, because it is
// the same picture: this is where the gate weights go when the gates themselves
// have dissolved.
function paintCrossings(ctx, boxes, strength) {
  const weight = regionCrossings();
  for (const entry of weight.values()) {
    const A = boxes[entry.a];
    const B = boxes[entry.b];
    if (!A || !B) continue;
    paintWeightedLine(ctx, { x: A.cx, y: A.cy }, { x: B.cx, y: B.cy }, entry, strength,
      { inset: 12, token: "cross:" + entry.a + ":" + entry.b });
  }
}

territoryHooks.paintTiles = (ctx, { alpha, boxes }) => {
  if (!visible) return;
  const strength = alpha.tiles;
  const byIndex = [];
  for (const box of boxes) byIndex[box.index] = box;

  /* The crossings are the coarse form of the two path layers and not a third
     one, so they answer to the same toggles: flow on draws them as the weights
     the dissolved gates were carrying, routes on draws them as what is left of
     the individual paths, and with both off the stage is meant to be badges on
     tiles with nothing drawn between them. They used to follow the Fleets
     toggle alone, which put weighted arrows on a stage whose Flow switch was
     off -- and a weighted arrow between two tiles is exactly what Flow means. */
  const crossings = territoryMapFlow || (territoryMapFleets && territoryMapRoutes);
  if (crossings && flights) paintCrossings(ctx, byIndex, strength);

  const tiles = regionRollUp();
  ctx.save();
  ctx.globalAlpha = strength;
  for (const [index, entry] of tiles) {
    const box = byIndex[index];
    if (!box) continue;
    // The crest sits at the left of the name row rather than in a corner: the
    // name is centred and short, the spine owns the bottom edge, and the badge
    // owns the top-right. This is the one space left that is inside the tile.
    if (entry.crest) {
      paintIcon(ctx, GLYPH_ICONS[entry.crest] || GLYPH_ICONS.flag,
        box.x + 8.5, box.y + 11, 5.6, entry.crestColour, 1.5);
    }
    if (!entry.fleets || !territoryMapFleets) continue;
    /* The fleet badge, hanging off the top-right corner rather than sitting
       inside it -- the relaxation leaves a gap wide enough for exactly this,
       and a badge printed inside a 66-pixel box would be printed over the
       region's name. Registered as an overlay mark so the half of it outside
       the box still answers the pointer; the half inside is the tile's, which
       takes the hover ahead of every overlay while it is the picture. */
    const colour = entry.engaged ? "#d4614e"
      : entry.accents.size === 1 ? [...entry.accents][0] : "#d6dee7";
    const bx = box.x + box.w;
    const by = box.y;
    ctx.setLineDash([]);
    ctx.fillStyle = "#070a0d";
    ctx.strokeStyle = colour;
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.arc(bx, by, 8.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = colour;
    ctx.font = "600 9.5px 'Segoe UI', system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(String(entry.fleets), bx, by + 0.5);
    ctx.textBaseline = "alphabetic";
    if (strength > 0.3) fleetMarks.push({ x: bx, y: by, r: 9, token: "region:" + index });
  }
  ctx.restore();
};

/* What the tile's tooltip says on top of the shared painter's four numbers and
   its spine. The bases are a count rather than a list because a region can hold
   thirty; the fleets are listed by owner, because "eleven fleets" and "eleven
   fleets, nine of them one corporation's" are different situations and the
   second one is why anybody zoomed out this far. */
territoryHooks.tipRegion = (index) => {
  if (!visible) return "";
  const entry = regionRollUp().get(index);
  if (!entry) return "";
  const lines = [];
  if (entry.bases) {
    lines.push('<span class="t">' + entry.bases + " base" + (entry.bases === 1 ? "" : "s") +
      (entry.crest ? " &middot; a headquarters is in here" : "") + "</span>");
  }
  if (entry.fleets) {
    const owners = [...entry.owners].sort((a, b) => b[1] - a[1]);
    lines.push('<span class="t">' + entry.fleets + " fleet" + (entry.fleets === 1 ? "" : "s") +
      " &middot; " + entry.hulls + " hull" + (entry.hulls === 1 ? "" : "s") +
      (entry.engaged ? ', <span class="sec-null">engaged</span>' : "") + "</span>" +
      '<span class="t muted">' + owners.slice(0, TIP_ROWS).map(([owner, count]) =>
        esc(owner) + (count > 1 ? " &times;" + count : "")).join(", ") +
      (owners.length > TIP_ROWS ? " and " + (owners.length - TIP_ROWS) + " more" : "") +
      "</span>");
  }
  return lines.join("");
};

// ---- picking a fleet -------------------------------------------------------
//
// The badges are the view's own markers, hit before the stars: a badge standing
// above a star has to be clickable without pinning the star. At cluster
// zoom the tiles' corner badges stand in for them, and clicking one flies into
// the region -- one tier back, where the fleets it was counting are chevrons
// you can see, and two back, where they are badges you can pick.

territoryHooks.overlayAt = (x, y) => {
  if (!visible) return null;
  let best = null;
  let bestDistance = Infinity;
  for (const mark of fleetMarks) {
    const distance = Math.hypot(mark.x - x, mark.y - y);
    if (distance <= mark.r && distance < bestDistance) {
      bestDistance = distance;
      best = mark;
    }
  }
  if (best) return best.token;
  const line = lineAt(x, y);
  // A gate line runs into its stars, and a star under the pointer is the thing
  // being pointed at: the line takes the hover only between them.
  if (line && line.yieldToStars && view.hitTest(x, y) !== null) return null;
  return line ? line.token : null;
};

function lineAt(x, y) {
  let best = null;
  let bestDistance = Infinity;
  for (const mark of lineMarks) {
    const dx = mark.x2 - mark.x1;
    const dy = mark.y2 - mark.y1;
    const span = dx * dx + dy * dy || 1;
    const t = Math.max(0, Math.min(1, ((x - mark.x1) * dx + (y - mark.y1) * dy) / span));
    const distance = Math.hypot(mark.x1 + dx * t - x, mark.y1 + dy * t - y);
    if (distance <= mark.r && distance < bestDistance) {
      bestDistance = distance;
      best = mark;
    }
  }
  return best;
}

// A movement line's hover: the two ends, how many fleets use it, and how they
// split between the two directions.
function lineTipMarkup(token) {
  const mark = lineMarks.find((entry) => entry.token === token);
  if (!mark) return "";
  const [kind, a, b] = token.split(":");
  const name = kind === "cross"
    ? (index) => mapRegionNameAt(Number(index)) || "Region"
    : (systemID) => systemNameOf(Number(systemID));
  const [first, second] = mark.forward ? [a, b] : [b, a];
  const split = mark.against
    ? mark.along + " toward " + esc(name(second)) + ", " + mark.against + " the other way"
    : "all toward " + esc(name(second));
  return "<b>" + esc(name(first)) + " &harr; " + esc(name(second)) + "</b>" +
    '<span class="t">' + plural(mark.n, "fleet") + " " +
    (kind === "cross" ? "crossing here" : "through this gate") + "</span>" +
    '<span class="t muted">' + split + "</span>";
}

territoryHooks.tipOverlay = (token) => {
  if (token.startsWith("region:")) {
    const index = Number(token.slice(7));
    return "<b>" + esc(mapRegionNameAt(index) || "Region") + "</b>" + territoryHooks.tipRegion(index) +
      '<span class="t muted">click to zoom in</span>';
  }
  if (token.startsWith("base:")) return baseTipMarkup(token.slice(5));
  if (token.startsWith("flow:") || token.startsWith("cross:")) return lineTipMarkup(token);
  const row = flightByID(token.slice(6));
  if (!row) return "";
  const origin = row.routeSystemIDs.length ? row.routeSystemIDs[0] : 0;
  const dest = fleetDestination(row);
  const escort = row.expedition && row.expedition.escortFlightID &&
    row.expedition.escortFlightID !== row.flightID ? flightByID(row.expedition.escortFlightID) : null;
  // The same badge the fleet column and the pinned card print, in the header
  // beside the name. The sentence below it says the same thing at length, but a
  // sentence is read and a badge is seen, and the hover is a glance.
  const [stateClass, stateWord] = FLEET_STATES[row.state] || FLEET_STATES.transit;
  return "<b>" + esc(row.label) + '</b> <span class="badge ' + stateClass + '">' + stateWord +
    '</span> <span class="muted">&middot; ' + row.pilotCount + " ship" +
    (row.pilotCount === 1 ? "" : "s") + "</span>" +
    '<span class="r" style="color:' + row.accent + '">' + esc(row.homeCorporationName || "") + "</span>" +
    '<span class="t">' + fleetStateText(row) + "</span>" +
    '<span class="t">' + hullChips(row.members) + "</span>" +
    fleetHoldMarkup(row) +
    // The job's own estimate of what the shipment is worth -- the number the
    // runtime already sizes the escort from -- so a convoy worth stopping reads
    // as one. A mining wing has no such number: ore in the hold has not been
    // priced by anybody yet.
    (row.kind === "freight" && row.cargoValueISK > 0
      ? '<span class="t muted">worth <b>' + esc(iskShort(row.cargoValueISK)) + "</b> ISK</span>" : "") +
    (escort ? '<span class="t muted">escorted by ' + esc(escort.label) + "</span>" : "") +
    '<span class="t muted">' + (origin && dest && origin !== dest
      ? esc(systemNameOf(origin)) + " &rarr; " + esc(systemNameOf(dest)) + " &middot; " : "") +
    (row.materialized ? "on grid" : "virtual") + "</span>" +
    // The route strip the fleet column draws: one cell per jump in that
    // system's security colour, filled behind the fleet and outlined under it.
    // Fixed height whatever the route's length, which is what keeps a hover on
    // a thirty-jump convoy from covering the stage it is describing.
    fleetRouteStrip(row) +
    '<span class="t muted">click to open it in the inspector</span>';
};

// A base badge's hover: whose office it is, what it is for, and on whose
// permission it stands -- the three facts the badge's plate, picture and dash
// say in shapes, said once in words for the badge being asked about.
function baseTipMarkup(id) {
  const [stationID, corporationID] = String(id).split("-").map(Number);
  const corp = corporations().find((row) => row.corporationID === corporationID);
  const base = corp && basesOf(corp).find((row) => Number(row.stationID) === stationID);
  if (!base) return "";
  return "<b>" + esc(base.stationName || "station " + base.stationID) + "</b>" +
    '<span class="r" style="color:' + accentOf(corp.corporationID) + '">' +
    esc(corp.corporationName || "") + "</span>" +
    '<span class="t">' + (base.kind === "headquarters" ? "headquarters"
      : esc(base.specialty || corp.specialty || "") + " outpost") + " &middot; " +
    (foreignHost(base) ? "hosted" : anyHost(base) ? "faction station" : "owned") + "</span>" +
    '<span class="t muted">click to open it in the inspector</span>';
}

territoryHooks.onOverlayPick = (token) => {
  if (token.startsWith("region:")) {
    // Into the region rather than onto a star: the badge counts a whole tile,
    // and picking one of the fleets under it out of the middle of it would be
    // picking for the operator. The tile's own click does the same thing, which
    // is the point -- the badge is part of the tile however far it overhangs.
    view.toRegion(Number(token.slice(7)));
    return;
  }
  // A fleet or a base is the inspector's to open; atlas.js takes those tokens
  // before they reach here, and anything else on the stage is not a door.
};

// ---- hover -----------------------------------------------------------------

// Every base standing in a star and who owns it, for the hover and the pinned
// card both. One walk of the selection rather than two spellings of it.
function basesAt(systemID) {
  const found = [];
  for (const corp of corporations()) {
    for (const base of basesOf(corp)) {
      if (Number(base.systemID) === systemID) found.push({ corp, base });
    }
  }
  return found;
}

// At most this many rows of either list before the tip prints a count instead.
// A tooltip is read in the second the pointer rests, and a system holding nine
// fleets would otherwise cover the space it is describing.
const TIP_ROWS = 4;

// What is *in* the star, not who may work in it. The hover used to answer "five
// corporations may work here", which is the operating-area footprint -- and the
// footprint is already the shape under the pointer, drawn and tinted by depth.
// Reading the same fact back as a number said nothing the picture had not, and
// it said it in the one place there was room for the fact the picture cannot
// carry: which bases are standing in the system and which fleets are in it now.
territoryHooks.tipMarkup = (row) => {
  const systemID = row[MS_ID];
  const bases = basesAt(systemID);
  const fleetsHere = flightsAt(systemID);
  const area = areaIndex().get(systemID);
  const occupancy = fleetSystem(systemID);
  const undocked = occupancy.reduce((total, entry) => total + entry.inSpace, 0);
  const real = occupancy.reduce((total, entry) => total + entry.materialized, 0);
  const more = (list) => (list.length > TIP_ROWS
    ? '<span class="t muted">and ' + (list.length - TIP_ROWS) + " more</span>" : "");
  return "<b>" + esc(row[MS_NAME] || systemID) + "</b> " +
    '<span class="' + secClass(row[MS_SEC]) + '">' + row[MS_SEC].toFixed(1) + "</span>" +
    '<span class="r">' + esc(mapRegionName(row) || "unknown region") + "</span>" +
    (bases.length
      ? bases.slice(0, TIP_ROWS).map(({ corp, base }) =>
        '<span class="t"><b style="color:' + accentOf(corp.corporationID) + '">' +
        esc(corp.corporationName) + "</b> &middot; " +
        (base.kind === "headquarters" ? "headquarters" : esc(base.specialty || corp.specialty || "") +
          " outpost") + "</span>").join("") + more(bases)
      : "") +
    (fleetsHere.length
      ? fleetsHere.slice(0, TIP_ROWS).map((fleet) => '<span class="t">' +
        fleetBadgeMarkup(fleet, 14) + " " + esc(fleet.label) + " &middot; " +
        (territoryMapFleetTier && fleetTierName(fleet)
          ? esc(fleetTierName(fleet))
          : fleet.pilotCount + " ship" + (fleet.pilotCount === 1 ? "" : "s")) +
        "</span>").join("") + more(fleetsHere)
      : "") +
    (!bases.length && !fleetsHere.length
      ? '<span class="t muted">No base and no fleet in here.</span>' : "") +
    (area
      ? '<span class="t">weight ' + area.weight.toFixed(1) + " &middot; " + area.losses +
        " destroyed &middot; " + area.sightings + " seen</span>"
      : "") +
    (undocked
      ? '<span class="t">' + undocked + " out of station, " + real + " as real hulls</span>"
      : "") +
    oreTipMarkup(systemID);
};

// ---- what used to be beside the stage --------------------------------------
//
// The pinned-system card, the claim cards, the fleet list and the pinned fleet's
// card with its teleport were this view's own column. Each is the inspector's
// now: a star, a badge or a base opens there, a corporation's claim facts are
// its Territory tab, and its action bar is the page's one teleport. What stays
// here is what only the stage can say -- the key to its vocabulary, and the
// caveat that goes with any exact position it draws.

territoryHooks.onPin = (row) => {
  territoryMapPinned = row ? row[MS_ID] : 0;
};

// The route strip the fleet hover draws: one cell per jump in that system's
// security colour, filled behind the fleet and outlined under it.
function fleetRouteStrip(row) {
  if (row.routeSystemIDs.length < 2) return "";
  return '<div class="strip">' + row.routeSystemIDs.map((systemID, i) => {
    const star = mapSystemAt(mapIndexOf(systemID));
    const colour = MAP_SECURITY_COLOURS[securityBand(star ? star[MS_SEC] : 0)];
    const cls = i < row.routeIndex ? "done" : i === row.routeIndex ? "here" : "";
    return '<i class="' + cls + '" style="background:' + colour + '"></i>';
  }).join("") + "</div>";
}

// ---- the legend ------------------------------------------------------------

function legendRow(glyph, text) {
  return '<div class="lg">' + glyph + "<span>" + text + "</span></div>";
}

// The pips' own counts, which used to be a card beside the stage: how many of
// the selection's ships are out of a station, and the split the whole overlay
// turns on -- a materialized hull is on a grid, a virtual one is a position.
function pipLegend(g) {
  if (!territoryMapShips) return "";
  const head = '<div class="lh">Ships out of station' + (territoryMapFleets ? ", in no fleet" : "") + "</div>" +
    legendRow(g("g-pip"), "<b>Materialized</b> &mdash; a real hull") +
    legendRow(g("g-pip g-open"), "<b>Virtual</b> &mdash; a position only");
  if (overview()) {
    return head + '<div class="lgn">Not drawn for every faction at once: the pips cost the server ' +
      "one walk of the population per corporation, and this is all of them.</div>";
  }
  if (!fleet) return head + '<div class="lgn">Reading&hellip;</div>';
  const totals = fleetTotals();
  const virtual = Math.max(0, totals.inSpace - totals.materialized);
  return head + '<dl class="kv lgkv">' +
    "<dt>Materialized hulls</dt><dd>" + totals.materialized + "</dd>" +
    "<dt>Virtual positions</dt><dd>" + virtual + "</dd>" +
    '<dt>Docked</dt><dd class="muted">' + totals.docked + "</dd>" +
    "<dt>Systems occupied</dt><dd>" + totals.systems + "</dd>" +
    "</dl>" + (fleetError ? '<div class="warnv">' + esc(fleetError) + "</div>" : "");
}

// The key, and the handle that folds it away. One panel for the whole stage:
// the stage's own rows -- the tier, the tiles and the fill -- and under them
// whatever this module draws. A vocabulary is read once and then in the way, so
// it folds to its own title bar until it is asked for.
function legendShell(body) {
  return '<button type="button" class="lgt" data-terrmapkeyopen="1" aria-expanded="' +
    territoryMapKeyOpen + '"><span class="lgc"></span>Key</button>' +
    (territoryMapKeyOpen ? body : "");
}

// This module's rows of the key, built by `renderTerritoryLegend` and read by
// the stage's key hook, which paints them.
let legendBody = "";

territoryHooks.keyMarkup = (stageRows) => legendShell(stageRows +
  (legendBody ? '<div class="lgbody">' + legendBody + "</div>" : "")) + FLEET_BADGE_CLIP;

/* The claim layers' rows of the Atlas's one key. No colour ramp: the stage's
   own rows above name the fill, whichever of the Atlas's fills that is. What
   stays is what only this module draws and a glance cannot read -- the base
   types and their switches, the heat, the pips and the ore -- each only while
   its layer is on. The factions, the claim outlines, the dashed shapes and the
   fleet vocabulary are left to the hovers, which say them about the thing under
   the pointer rather than about everything at once. */
export function renderTerritoryLegend() {
  if (!visible) { legendBody = ""; view.renderKey(); return; }
  const sel = selection();
  const accent = !sel.corps.length ? "#c9d3dd"
    : sel.kind === "factions" ? factionAccent(sel.groups[0].factionID) : accentOf(sel.corps[0].corporationID);
  const g = (cls) => '<i class="' + cls + '" style="--g:' + accent + '"></i>';

  const baseKey = territoryMapBases
    ? '<div class="lh">Show bases</div>' + Object.entries(BASE_TYPES).map(([key, [label]]) =>
      '<button type="button" class="lg" data-terrmapbase="' + key + '" aria-pressed="' +
      !hiddenBaseTypes.has(key) + '">' + glyphMarkup(key, false) + esc(label) + "</button>").join("") +
      '<div class="lh">Place</div>' +
      legendRow(glyphMarkup("headquarters", false), "HQ: all functions") +
      (isFactionView(sel.kind) || !sel.corps.length ? "" : legendRow(g("g-route"), "Outpost supply route"))
    : "";

  const heatKey = territoryMapHeat
    ? '<div class="lh">Activity heat</div>' +
      legendRow('<i style="background:' + MAP_HEAT_COLOURS[4] + '"></i>',
        "Halo: recorded losses, sightings, threats and hunts, weighted" +
        (payload && payload.halfLifeMs ? " &middot; half-life " + esc(duration(payload.halfLifeMs)) : ""))
    : "";

  const colourKey = territoryMapColour !== "sec" && colourError
    ? '<div class="warnv">Star colours unavailable: ' + esc(colourError) + "</div>" : "";
  // Not a row of vocabulary: the reason the fleets on the stage may be short.
  const fleetsKey = flightsWanted() && flightsError
    ? '<div class="warnv">' + esc(flightsError) + "</div>" : "";

  legendBody = baseKey + heatKey + colourKey + pipLegend(g) + fleetsKey + oreLegend();
  view.renderKey();
}

// ---- what the Atlas's panel and bar read -----------------------------------

// The scope picker's options: every faction at once, one faction, one
// corporation, or nobody. The count beside a faction is also its cost, because
// the pips walk the population once per corporation.
export function territoryScopeOptions() {
  const rows = factions();
  const option = (value, label) => '<option value="' + esc(value) + '"' +
    (territoryMapPick === value ? " selected" : "") + ">" + esc(label) + "</option>";
  return '<optgroup label="Factions">' +
      (rows.length ? option("factions:all",
        "All factions (" + rows.length + " empire" + (rows.length === 1 ? "" : "s") + ")") : "") +
      rows.map((row) => option("faction:" + row.factionID,
        row.factionName + " (" + plural(row.corps.length, "corporation") + ")")).join("") +
    "</optgroup>" +
    '<optgroup label="Corporations">' +
      corporations().map((corp) => option("corp:" + corp.corporationID,
        corp.corporationName)).join("") +
    "</optgroup>" +
    '<optgroup label="Nobody">' + option("none", "No selection (security bands only)") +
    "</optgroup>";
}

// The entity the scope picker is pointing at, for the link under it: one
// faction or one corporation. "All factions" and nobody are not an entity.
export function territoryScopeEntity() {
  const sel = selection();
  const key = String(territoryMapPick || "");
  if (sel.kind === "faction") return { type: "faction", id: key.slice(8), label: sel.label };
  if (sel.kind === "corporation") return { type: "corp", id: key.slice(5), label: sel.label };
  return null;
}

// The line the bar prints about the claim layers: the fleets when they are on,
// the pips when only they are, and "no population walk" when neither is asked
// for -- the one figure the removed tiles carried that nothing else printed.
export function territoryStatusLine() {
  if (!visible) return "";
  const sel = selection();
  if (!sel.corps.length) {
    return corporations().length
      ? '<span class="snap">Pick a scope to draw a claim.</span>'
      : '<span class="snap">Pick a corporation to draw its claim.</span>';
  }
  const parts = [];
  let old = false;
  if (flightsWanted()) {
    if (flights) {
      const totals = flightTotals();
      old = Boolean(flightsError);
      // Banded by where each fleet is now, on the panel's one security rule.
      const [high, low, nul] = totals.bands;
      parts.push("<b>" + totals.fleets + "</b> fleet" + (totals.fleets === 1 ? "" : "s") +
        " &middot; <b>" + high + "</b> high &middot; <b>" + low + "</b> low &middot; <b>" + nul +
        "</b> null &middot; " + (totals.engaged
        ? '<b class="badv">' + totals.engaged + " engaged</b>" : "none engaged"));
    } else {
      parts.push("reading the population&hellip;");
    }
  } else if (fleetWanted()) {
    if (fleet) {
      const totals = fleetTotals();
      old = Boolean(fleetError);
      parts.push(totals.inSpace + " out of station &middot; " + totals.systems + " systems occupied");
    } else {
      parts.push("reading the population&hellip;");
    }
  } else if (territoryMapColour === "sec") {
    parts.push(sel.kind === "factions" ? "no population read here" : "Fleets and pips off &middot; no population walk");
  }
  return '<span class="snap' + (old ? " old" : "") + '">' + parts.join(" &middot; ") + "</span>";
}

// How many of each thing the layer panel's rows would draw, for the count at
// the end of the row.
export function territoryLayerCounts() {
  let bases = 0;
  for (const corp of selection().corps) bases += visibleBases(corp).length;
  return { bases, fleets: flightRows().length };
}

// ---- the switches ----------------------------------------------------------
//
// The Atlas's layer panel calls these rather than setting the lets, because an
// ES module's exported `let` is read-only from outside -- and because a switch
// here is more than a flag: turning on the pips or the fleets is what buys the
// population walk, so it is asked for at once rather than at the next poll. A
// toggle that did nothing for five seconds would read as a broken toggle.

const LAYERS = {
  claims: () => { territoryMapClaims = !territoryMapClaims; },
  hunts: () => { territoryMapHunts = !territoryMapHunts; },
  bases: () => { territoryMapBases = !territoryMapBases; },
  heat: () => { territoryMapHeat = !territoryMapHeat; },
  routes: () => { territoryMapRoutes = !territoryMapRoutes; },
  // No fetch. Every fleet came down with its rung on the walk already paid for,
  // so this is a relabelling of markers already on the stage.
  tier: () => { territoryMapFleetTier = !territoryMapFleetTier; saveTerritorySettings(); },
  ships: () => { territoryMapShips = !territoryMapShips; return loadTerritoryFleet(); },
  // Either of these is what buys the fleet walk; turning the last one off is
  // what drops the answer.
  fleets: () => { territoryMapFleets = !territoryMapFleets; return loadTerritoryFlights(); },
  flow: () => { territoryMapFlow = !territoryMapFlow; return loadTerritoryFlights(); },
  // Asked for once: the bands are static, so the first press pays for the read.
  ore: () => { territoryMapOre = !territoryMapOre; return territoryMapOre ? loadOreBands() : null; },
};

export function territoryLayerOn(key) {
  return {
    claims: territoryMapClaims, hunts: territoryMapHunts, bases: territoryMapBases,
    heat: territoryMapHeat, routes: territoryMapRoutes,
    tier: territoryMapFleetTier, ships: territoryMapShips, fleets: territoryMapFleets,
    flow: territoryMapFlow, ore: territoryMapOre,
  }[key] === true;
}

export function toggleTerritoryLayer(key) {
  const flip = LAYERS[key];
  if (!flip) return Promise.resolve();
  const load = flip();
  repaint();
  return Promise.resolve(load).then(() => { if (load) repaint(); });
}

// The picker-shaped options: scope, fill, star colour, names and icon style.
export function setTerritoryMapOption(id, value) {
  const text = String(value === undefined || value === null ? "" : value);
  if (id === "pick") {
    territoryMapPick = text || "none";
    view.setPinned(null);
    territoryMapPinnedFleet = "";
    fleet = null;
    flights = null;
    repaint();
    return Promise.all([loadTerritoryFleet(), loadTerritoryFlights()]).then(repaint);
  }
  if (id === "fill") {
    territoryMapFill = FILLS.some(([key]) => key === text) ? text : "territory";
    repaint();
    return territoryMapFill === "ships" && !fleet ? loadTerritoryFleet().then(repaint) : Promise.resolve();
  }
  if (id === "colour") {
    territoryMapColour = SYSTEM_COLOURS.some(([key]) => key === text) ? text : "sec";
    repaint();
    return loadSystemColours().then(repaint);
  }
  if (id === "names") {
    territoryMapNameMode = NAME_MODES.some(([key]) => key === text) ? text : "bases";
    repaint();
    return Promise.resolve();
  }
  if (id === "icons") {
    // No fetch. The art is already on this machine and the first frame in a new
    // style is the one that starts the decodes; each lands as a scheduled frame
    // of its own, so the stage fills in rather than blocking on a hundred images.
    territoryMapIcons = ICON_STYLES.some(([key]) => key === text) ? text : "glyph";
    saveTerritorySettings();
    repaint();
  }
  return Promise.resolve();
}

// Whether a named icon style would draw anything but glyphs here: offered only
// when there is art to switch to, because a picker whose every choice draws the
// glyphs anyway is a control that lies about what it does.
export const territoryIconStyles = () => (art && art.available ? ICON_STYLES : []);

// Every switch at once, for a preset. `null` leaves a switch where it is. The
// badge marker and corner are not among them: they are remembered settings, and
// a preset that changed them would undo the operator's choice on every click.
const STATE_KEYS = ["pick", "fill", "colour", "names", "claims", "hunts", "bases",
  "heat", "fleets", "routes", "flow", "ore", "ships"];

export function territoryMapState() {
  return {
    pick: territoryMapPick, fill: territoryMapFill, colour: territoryMapColour,
    names: territoryMapNameMode,
    claims: territoryMapClaims, hunts: territoryMapHunts, bases: territoryMapBases,
    heat: territoryMapHeat, fleets: territoryMapFleets, routes: territoryMapRoutes,
    flow: territoryMapFlow, ore: territoryMapOre,
    ships: territoryMapShips,
  };
}

// The badge settings the layer panel's pickers show.
export function territoryBadgeSettings() {
  return { icons: territoryMapIcons, corner: territoryMapFleetTier ? "tier" : "count" };
}

export function applyTerritoryMapState(state) {
  const next = { ...territoryMapState() };
  for (const key of STATE_KEYS) {
    if (state && state[key] !== undefined && state[key] !== null) next[key] = state[key];
  }
  const picked = next.pick !== territoryMapPick;
  const coloured = next.colour !== territoryMapColour;
  territoryMapPick = String(next.pick || "none");
  territoryMapFill = FILLS.some(([key]) => key === next.fill) ? next.fill : "territory";
  territoryMapColour = SYSTEM_COLOURS.some(([key]) => key === next.colour) ? next.colour : "sec";
  territoryMapNameMode = NAME_MODES.some(([key]) => key === next.names) ? next.names : "bases";
  territoryMapClaims = Boolean(next.claims);
  territoryMapHunts = Boolean(next.hunts);
  territoryMapBases = Boolean(next.bases);
  territoryMapHeat = Boolean(next.heat);
  territoryMapFleets = Boolean(next.fleets);
  territoryMapRoutes = Boolean(next.routes);
  territoryMapFlow = Boolean(next.flow);
  territoryMapOre = Boolean(next.ore);
  territoryMapShips = Boolean(next.ships);
  if (picked) {
    view.setPinned(null);
    territoryMapPinnedFleet = "";
    fleet = null;
    flights = null;
  }
  repaint();
  return Promise.all([
    loadTerritoryFleet(),
    loadTerritoryFlights(),
    coloured ? loadSystemColours() : null,
    territoryMapOre ? loadOreBands() : null,
  ]).then(repaint);
}

// The fleet the inspector has open, lit on the stage. "" for none.
export function setTerritoryPinnedFleet(flightID) {
  const next = String(flightID || "");
  if (next === territoryMapPinnedFleet) return;
  territoryMapPinnedFleet = next;
  view.schedule();
}

// ---- the view --------------------------------------------------------------

// The payload, handed over before anything reads it.
export function setTerritoryData(next) {
  payload = next;
}

// The activity window the server ages its heat over, as it published it -- the
// time bar plots across it and the replay decays with it. Null before the
// first territory read.
export function territoryActivitySettings() {
  if (!payload || !payload.windowMs) return null;
  return {
    windowMs: Number(payload.windowMs) || 0,
    halfLifeMs: Number(payload.halfLifeMs) || 0,
    eventWeights: payload.eventWeights || {},
  };
}

// While the Atlas replays, the heat halos are drawn from the replay's areas
// rather than the server's; null puts the live ones back.
let heatOverride = null;
export function setTerritoryHeatOverride(areas) {
  heatOverride = Array.isArray(areas) ? areas : null;
  if (visible) view.schedule();
}

export function renderTerritoryMap() {
  // The first selection is made rather than left empty while a claim is drawn: a
  // map that opens showing nothing is a map whose point has to be discovered.
  if (visible && territoryMapClaims && territoryMapPick === "none" && corporations().length) {
    territoryMapPick = "corp:" + corporations()[0].corporationID;
  }
  renderTerritoryLegend();
  if (visible) view.schedule();
}

// Called by the Atlas when the claim layers become the stage's mode or stop
// being it. Arriving is itself a read: waiting for the next poll would make the
// first look an empty stage that fills in five seconds later, which is
// indistinguishable from a claim nobody holds.
// `read: false` is for a caller about to poll anyway, which is the Atlas on a
// tab switch: the arrival read and the poll would otherwise be two of each walk.
export function showTerritoryMap(on, { read = true } = {}) {
  const arriving = on && !visible;
  visible = Boolean(on);
  if (!visible) {
    fleetMarks = [];
    lineMarks = [];
    markSlots = new Map();
    renderTerritoryLegend();
    return Promise.resolve();
  }
  if (!arriving || !read) return Promise.resolve();
  return loadStarmap()
    .then(() => Promise.all([loadTerritoryFleet(), loadSystemColours(), loadTerritoryFlights(),
      territoryMapOre ? loadOreBands() : null]))
    .then(repaint);
}

// The claim layers' own reads, each gated by the layer that needs it. The star
// map, the art and the territory payload are the Atlas's, read before this.
export async function pollTerritoryMap() {
  if (!visible) return;
  await loadTerritoryFleet();
  await loadSystemColours();
  await loadTerritoryFlights();
  renderTerritoryMap();
}

// ---- interaction -----------------------------------------------------------
//
// Bound once at import to the legend's container, never to the buttons inside
// it: the legend is repainted whole, so a handler on a button is a handler on a
// node that stopped existing between two polls.

el("atlaskey").addEventListener("click", (event) => {
  if (event.target.closest("button[data-terrmapkeyopen]")) {
    territoryMapKeyOpen = !territoryMapKeyOpen;
    saveTerritorySettings();
    view.renderKey();
    return;
  }
  const button = event.target.closest("button[data-terrmapbase]");
  if (!button) return;
  const key = button.dataset.terrmapbase;
  if (hiddenBaseTypes.has(key)) hiddenBaseTypes.delete(key); else hiddenBaseTypes.add(key);
  repaint();
});
