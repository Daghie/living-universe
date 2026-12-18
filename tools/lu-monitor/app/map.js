// ---- Map ----
// New Eden at system level: 5,485 stars, the 6,989 gates between them, and who
// is standing in each one.
//
// The layout is CCP's. `map.json` is built from the SDE's `position2D`, the
// schematic layout the client's own 2D star map uses -- so no projection is
// invented here and none of the spreading that every community map had to do
// before that field existed. Measured on this SDE the stars sit on a near-
// regular lattice about 56 grid units apart (1st percentile 52, 90th 60), which
// is what lets the zoom thresholds below be constants rather than guesses.
//
// Two fetches with different lifetimes, which is the whole shape of this tab:
//
// - `/api/map` once per page load. The topology has no age and no live half; it
//   draws with the game server stopped, and it is the only thing on this panel
//   that never has to say where it came from.
// - `/api/map/traffic` every poll. That is the same up-to-25-second game store
//   snapshot the rest of the offline readers use, and the bar prints its age --
//   a nine-hour-old crowd drawn as if it were this second's is the one way this
//   tab could actively mislead.
//
// The stars are painted onto a canvas rather than built as SVG. 12,500 nodes is
// a DOM the browser will assemble once and then refuse to drag at 60 Hz; the
// painter below redraws the lot in a couple of milliseconds because it batches
// every dot of one colour into one fill.

// The topology and the crowd standing on it, both shared.
//
// The page draws them on one stage, the Atlas (app/atlas.js). The 340 KB of
// stars is fetched once and the traffic snapshot is polled while the Atlas is
// up. What is per-view is everything you can do to a map -- where it is
// looking, what is pinned on it, what is painted over it -- and that lives in
// createMapView.

import { el, esc, markGood, paint, secClass, securityBandIndex } from "./core.js";
import { pilotSystemID } from "./hiring.js";
import { relative } from "./systemTraffic.js";
let starmap = null;        // /api/map, fetched once and kept
let starmapError = null;
let mapTraffic = null;     // /api/map/traffic, repolled
// /api/conflicts, repolled. A third lifetime again: the topology never ages,
// the traffic snapshot ages in minutes, and a fight ages in seconds -- there is
// no persisted copy of one, so a bridge that is down means no fights rather
// than old fights.
let mapConflicts = null;
let mapConflictsBySystem = new Map();
let mapIndexByID = null;   // systemID -> index into starmap.systems
let regionIndexByID = null; // regionID -> index into starmap.regions

// Row layout of starmap.systems, from map.js's describeMap.
export const MS_ID = 0, MS_X = 1, MS_Y = 2, MS_SEC = 3, MS_REGION = 4, MS_NAME = 6;
// And of starmap.regions and starmap.constellations, from the same place. The
// last four region fields and the constellation's region are derived by
// describeMap from the systems and the gates; see map.js's clusterGeography.
export const MR_ID = 0, MR_X = 1, MR_Y = 2, MR_SYSTEMS = 3, MR_NAME = 4,
  MR_HI = 5, MR_LO = 6, MR_NULL = 7;
export const MC_X = 1, MC_Y = 2, MC_SYSTEMS = 3, MC_REGION = 4;

// Zoom ceiling. At 2.5 px per grid unit neighbours are 140 px apart, which is
// as far in as a system-level map has anything left to show.
const MAP_MAX_SCALE = 2.5;

// Zoom floor as a multiple of the fit scale (see view.minScale). Above 1, so the
// floor sits just inside the point where the whole cluster first fits: zooming
// out stops once every region is in view, with a little room to spare.
const MAP_MIN_SCALE_FACTOR = 1.02;

// How far the cluster may be pushed off the stage, as a fraction of the stage's
// size, before the pan stops (see view.clamp). Enough to nudge an edge out of
// view, not enough to lose the map.
const MAP_PAN_MARGIN = 0.1;

/* ================================================================
   The three tiers.

   The zoom used to swap the *labels* at one threshold. It now swaps the
   *subject* at three: furthest out this is a cluster of seventy regions and the
   gates between them, halfway in the regions dissolve into 799 constellations,
   closest in it is the star map it has always been. One camera, one canvas,
   three things drawn on it.

   Every handover is a cross-fade rather than a cut, which is why this is a table
   of *bands* rather than a list of thresholds. A band is the pair of scales to
   dissolve between and every layer names its own, so a fleet somebody is
   following is never lost at the moment the picture changes -- it is drawn at
   both resolutions at once through the middle of the band, each at part
   strength. Thresholds scattered through the painter cannot do that: a layer
   that appears the same frame another disappears is a cut however short it is.

   The numbers are in screen pixels per grid unit, and they are anchored on the
   two facts this file already records: stars sit ~56 grid units apart, and their
   names stop colliding at 0.55 -- which was the single threshold this table
   replaced, and is still the middle of the band the names arrive in.
   ================================================================ */
export const MAP_BANDS = {
  tiles: [0.105, 0.195],        // region tiles: solid below the band, gone above
  regionLinks: [0.115, 0.205],
  stars: [0.125, 0.225],        // the other way round: gone below, solid above
  gates: [0.160, 0.300],
  constellations: [0.130, 0.240],
  constellationLinks: [0.135, 0.245],
  // Constellations sink behind the stars rather than vanishing: once you are
  // reading individual systems the bubble is the ground they sit on, and ground
  // that disappears takes the sense of place with it.
  constellationsOut: [0.480, 0.820],
  watermark: [0.165, 0.265],
  systemNames: [0.500, 0.620],
  /* A view's own marks have a resolution of their own, and it steps down with
     the map under them rather than on a threshold of the view's choosing. The
     Territory tab's vocabulary is the case this exists for: a base badge is an
     octagon carrying an icon and a fleet badge is a disc with a hull count, and
     at 0.3 px per grid unit either of them is wider than the jump it is
     standing on. Below the band they become the coarse stand-ins the mockup's
     table names -- a dot per base, a chevron per fleet -- and through it both
     are drawn at part strength, which is the same dissolve the tiles and the
     stars hand over on.

     Anchored on the badge rather than on taste: a fleet badge is 21 px across,
     stars are 56 grid units apart, and 0.38 is where a jump stops being
     narrower than the badge sitting on it. */
  marks: [0.38, 0.58],
};

const clamp01 = (value) => (value < 0 ? 0 : value > 1 ? 1 : value);
// Zero below the band, one above. `fall` is its mirror, and between them they
// are every cross-fade on this canvas -- a layer either arrives with the zoom or
// leaves with it.
const ramp = (value, band) => clamp01((value - band[0]) / (band[1] - band[0]));
const fall = (value, band) => 1 - ramp(value, band);
const lerp = (from, to, at) => from + (to - from) * at;

/* The tiers as places you can ask to be taken to, rather than as a range you
   have to find by scrubbing. `scale` is where the detent sits; `note` is what is
   on the picture there, which is the honest way to name a zoom on a map with no
   scale bar. */
export const MAP_TIERS = [
  { key: "cluster", label: "Cluster", note: "70 regions", scale: 0.062 },
  { key: "region", label: "Region", note: "799 constellations", scale: 0.30 },
  { key: "system", label: "System", note: "5,485 stars", scale: 0.95 },
];

/**
 * Which tier a scale is *in*, for the readout, the detents and the key.
 *
 * The boundary is the middle of each cross-fade rather than either end of it, so
 * the word changes when the picture has already half-changed. Naming the tier at
 * the start of the band would have the label announce a view that has not
 * arrived; naming it at the end would have it lag a picture that already has.
 */
export function mapTierAt(scale) {
  if (scale < (MAP_BANDS.tiles[0] + MAP_BANDS.tiles[1]) / 2) return MAP_TIERS[0];
  if (scale < (MAP_BANDS.systemNames[0] + MAP_BANDS.systemNames[1]) / 2) return MAP_TIERS[1];
  return MAP_TIERS[2];
}

/**
 * Every layer's strength at one scale, worked out once a frame.
 *
 * Handed to the paint passes rather than recomputed by each of them, and handed
 * to a view's own `paintUnder` / `paintOver` too: an overlay that faded on a
 * different curve from the stars it sits on is an overlay that detaches from
 * them halfway through a zoom.
 */
export function mapAlphaAt(scale) {
  const stars = ramp(scale, MAP_BANDS.stars);
  const systemNames = ramp(scale, MAP_BANDS.systemNames);
  const marks = ramp(scale, MAP_BANDS.marks);
  return {
    tiles: fall(scale, MAP_BANDS.tiles),
    regionLinks: fall(scale, MAP_BANDS.regionLinks),
    stars,
    gates: ramp(scale, MAP_BANDS.gates),
    constellations: ramp(scale, MAP_BANDS.constellations) *
      (1 - 0.74 * ramp(scale, MAP_BANDS.constellationsOut)),
    constellationLinks: ramp(scale, MAP_BANDS.constellationLinks) *
      (1 - ramp(scale, MAP_BANDS.gates)),
    // The watermark backs off once the system names arrive. Two label sets at
    // full strength is exactly the smear the single threshold above existed to
    // avoid, and the fix is the same one said with a multiply instead of an if.
    watermark: ramp(scale, MAP_BANDS.watermark) * (1 - 0.6 * systemNames),
    systemNames,
    marks,
    /* The coarse half of the same handover, and it is tied to the stars rather
       than being the plain mirror of `marks`: a dot standing in for a base is
       still a mark *on a star*, so once the star map itself is dissolving into
       the tiles the stand-in has to go with it. Without the multiply, zooming
       out past the region tier would leave five hundred dots floating over
       seventy tiles with nothing underneath them. What carries the bases and
       fleets from there is `paintTiles`, one tier coarser again. */
    coarseMarks: (1 - marks) * stars,
  };
}
// A drag shorter than this is a click. Without it, pinning a star is impossible
// on a trackpad, where no press is perfectly still.
const MAP_CLICK_SLOP_PX = 4;

// Whether the topology is in hand. A view that draws claims over the stars has
// to tell "no corporation may work here" from "the star map has not arrived",
// and both of those draw as an empty map otherwise.
export const starmapReady = () => Boolean(starmap);
export const starmapProblem = () => starmapError;
// The star rows themselves, for a view that has to walk them. Empty rather than
// null before the topology lands, so a caller loops over nothing instead of
// guarding every use.
export const mapSystems = () => (starmap ? starmap.systems : []);

export function mapSystemAt(index) {
  return index === null || !starmap ? null : starmap.systems[index] || null;
}

// A system ID to an index into starmap.systems, or null. Every mark the fitting
// map draws arrives as an ID -- that is what the pilot rows carry -- and the
// painter works in indices, so this is the seam between the two.
export function mapIndexOf(systemID) {
  const numeric = Number(systemID) || 0;
  if (!numeric || !mapIndexByID) return null;
  const index = mapIndexByID.get(numeric);
  return index === undefined ? null : index;
}

/**
 * The region a system is in, as an index into `starmap.regions`, or null.
 *
 * A system row carries its region as an *ID* and every painter above the star
 * map works in row indices, so this is the same seam `mapIndexOf` is one tier
 * down. The Territory tab is what asks: rolling its bases and its fleets up to
 * the tiles is a per-row lookup, and a tab doing it by scanning the region
 * array would be doing it seventy times per base.
 */
export function mapRegionIndexOf(systemID) {
  const index = mapIndexOf(systemID);
  if (index === null || !regionIndexByID) return null;
  const at = regionIndexByID.get(starmap.systems[index][MS_REGION]);
  return at === undefined ? null : at;
}

// The gate graph as an adjacency list over row indices, built once on demand.
// `starmap.edges` is the painter's own list of jumps and is walked per frame as
// a flat array, which is the right shape for drawing and the wrong shape for
// asking "what is next to this star". Built lazily because only the Territory
// map's necks ask, and a tab nobody opened should not pay for it.
let mapAdjacency = null;

function adjacency() {
  if (mapAdjacency || !starmap) return mapAdjacency;
  mapAdjacency = starmap.systems.map(() => []);
  for (const [from, to] of starmap.edges || []) {
    if (mapAdjacency[from] && mapAdjacency[to]) {
      mapAdjacency[from].push(to);
      mapAdjacency[to].push(from);
    }
  }
  return mapAdjacency;
}

/**
 * The shortest gate route from any of `fromSystemIDs` to any of `toSystemIDs`,
 * as a list of system IDs including both ends, or null when no route exists.
 *
 * Breadth-first over the whole topology from every source at once, so a caller
 * joining a set of systems to another set pays one walk rather than one per
 * pair. The route is jumps, never a straight line: this SDE's position2D layout
 * is schematic, and two stars that look adjacent on it can be four jumps apart
 * through a third region.
 */
/**
 * The systems one jump from `systemID`, as IDs, or an empty list.
 *
 * The Author tab needs the gate graph twice and for two different questions: a camp is a
 * *directed gate*, so drawing one means offering the neighbours of a system and picking one of
 * them; and a flood fill spreads along gates rather than across the picture, because this SDE's
 * schematic layout puts stars that look adjacent four jumps apart through a third region.
 */
export function mapNeighbourIDs(systemID) {
  const graph = adjacency();
  const index = mapIndexOf(systemID);
  if (!graph || index === null) return [];
  return graph[index].map((next) => starmap.systems[next][MS_ID]);
}

export function mapGatePath(fromSystemIDs, toSystemIDs) {
  const graph = adjacency();
  if (!graph) return null;
  const targets = new Set();
  for (const systemID of toSystemIDs) {
    const index = mapIndexOf(systemID);
    if (index !== null) targets.add(index);
  }
  if (!targets.size) return null;
  const from = new Map();            // index -> the index it was reached from
  const queue = [];
  for (const systemID of fromSystemIDs) {
    const index = mapIndexOf(systemID);
    if (index === null || from.has(index)) continue;
    if (targets.has(index)) return [starmap.systems[index][MS_ID]];
    from.set(index, -1);
    queue.push(index);
  }
  for (let head = 0; head < queue.length; head += 1) {
    const index = queue[head];
    for (const next of graph[index]) {
      if (from.has(next)) continue;
      from.set(next, index);
      if (targets.has(next)) {
        const path = [];
        for (let step = next; step !== -1; step = from.get(step)) {
          path.push(starmap.systems[step][MS_ID]);
        }
        return path.reverse();
      }
      queue.push(next);
    }
  }
  return null;
}

function mapTrafficFor(systemID) {
  const entry = mapTraffic && mapTraffic.traffic ? mapTraffic.traffic[systemID] : null;
  return entry || null;
}

// The encounters in one system, newest deadline last. A system can hold more
// than one at a time, which is why this is a list and the bucket below sums the
// ships across it rather than reading one.
function mapFightsFor(systemID) {
  return mapConflictsBySystem.get(Number(systemID) || 0) || null;
}

// Seconds left on the fight that ends soonest, which is the number the hover
// prints. Not a countdown the page runs down itself: it is recomputed from the
// server's own clock every poll, and a locally-ticked one drifts against it.
function mapFightSeconds(fights) {
  return fights.reduce(
    (soonest, fight) => Math.min(soonest, Math.max(0, Number(fight.endsInSeconds) || 0)),
    Infinity);
}

// The pilot's own system, when the context bar has one. Drawn at every zoom,
// because "where am I" is the question a map is opened with.
function mapHomeIndex() {
  return mapIndexOf(pilotSystemID());
}

/* --- colour ---
   Every mode returns buckets rather than a colour per star, and the painter
   draws one bucket at a time. That is not a micro-optimisation: setting
   fillStyle is what costs, and 5,485 individual colours means 5,485 state
   changes a frame where six buckets means six.

   The security ramp is the panel's own --good/--warn/--bad, indexed by
   core.js's securityBandIndex(), so a star is the colour its security number
   is everywhere else and the threshold lives in one place. */
const MAP_SEC_COLOURS = ["#57b87a", "#e0b341", "#d4614e"];
// Dim to bright amber for a count, dim to red for a threat. Index 0 of each is
// "none", and it is deliberately close to the background: an empty system is
// the majority case and should recede rather than compete.
export const MAP_HEAT_COLOURS = ["#2b3743", "#6d6a45", "#9a8a45", "#c0a144", "#e0b341", "#f5cf6a"];
const MAP_THREAT_COLOURS = ["#2b3743", "#6b4a45", "#96544b", "#c05e4e", "#e86a55"];
// A fight is a different claim from a threat, so it gets its own ramp rather
// than reusing the red one: on a map where "hostiles" is already red, a fight
// drawn in the same red is a fight nobody can pick out of the pirates.
const MAP_FIGHT_COLOURS = ["#2b3743", "#7a4a6a", "#a2497e", "#c9508f", "#f1609f"];
// Camps get a fifth ramp for the same reason fights got a fourth: a gate camp
// is neither "pirates standing about" nor "shooting happening", and drawn in
// either of those reds it would be a band nobody could pick out of them. Burnt
// orange is the one warm hue left that is not the amber "your pilot" ring.
const MAP_CAMP_COLOURS = ["#2b3743", "#7a5a33", "#a56f2f", "#d1852c", "#ff9d35"];

/* The factions, in the colours the Territory tab draws their borders in.
   Shared from here rather than owned by that tab because the cluster tier washes
   a region tile in the same colour: two views of one claim that disagreed about
   what colour the Republic is would be two views nobody could read together, and
   the tab that draws the borders is not the natural home for a table the tab
   that draws the tiles also needs.

   Amarr gold and Serpentis dark gold are the two picked carefully, because amber
   is "your pilot" on this canvas: both are pulled well off --accent (#f0a848)
   toward the brass end, and neither is ever used for a pip or a ring. */
export const MAP_FACTION_COLOURS = {
  500001: "#4d86d6", // Caldari State -- blue
  500002: "#8f5a37", // Minmatar Republic -- brown
  500003: "#c9a227", // Amarr Empire -- gold
  500004: "#2c7a52", // Gallente Federation -- dark green
  500010: "#e07b2a", // Guristas Pirates -- orange
  500011: "#98a2ad", // Angel Cartel -- grey
  500012: "#c0392b", // Blood Raider Covenant -- red
  500019: "#7f9c88", // Sansha's Nation -- green-tinted grey
  500020: "#8c7524", // Serpentis -- dark gold
};

/* Marks: the colours the fitting map paints *over* the security ramp.

   Each is a different question about one pilot or one dropdown, and they can
   all be true at once -- a hauler homed in Jita, standing in Jita, on its way
   to Amarr, flying for a corporation registered in Jita, is four marks and two
   of them land on the same star. So they are drawn as rings of different radii
   rather than as a fill, which is the only arrangement where a star wearing
   three of them still reads as all three.

   Named here rather than inline because the key under the map is generated
   from this table: a legend written separately from the painter is a legend
   that goes stale the first time a colour is adjusted.

   None of the five is amber, and that is the constraint the hues are picked
   under rather than a coincidence: amber is already "your pilot", drawn by the
   same painter on the same stars, and a destination ring the colour of the
   where-am-I ring is the one confusion this legend cannot talk you out of. */
const MAP_MARKS = {
  here: { colour: "#6fc3ff", label: "in system", rank: 0 },
  destination: { colour: "#ef7fbf", label: "destination", rank: 1 },
  home: { colour: "#a48bf0", label: "home", rank: 2 },
  hq: { colour: "#f2d16b", label: "corp HQ", rank: 3 },
  match: { colour: "#4fd1c5", label: "matching ships", rank: 4 },
  // Whatever the inspector has open. White rather than a hue: it is a selection,
  // not a fact about the star, and white is what the pin ring already means.
  focus: { colour: "#ffffff", label: "open in the inspector", rank: 5 },
  // The operator's own crews. The one ring allowed near amber, because it is the
  // same claim the amber ring makes -- these are yours -- said about somebody else.
  crew: { colour: "#e8c07a", label: "your crews", rank: 6 },
};
// The run a pilot is flying, under the stars so it never hides one.
const MAP_ROUTE_COLOUR = "rgba(240, 168, 72, .55)";

function mapHeatBucket(value, edges) {
  if (!value) return 0;
  for (let i = 0; i < edges.length; i += 1) if (value <= edges[i]) return i + 1;
  return edges.length + 1;
}

export function mapPalette(mode) {
  if (mode === "pilots") {
    const edges = [2, 5, 15, 40];
    return {
      colours: MAP_HEAT_COLOURS,
      key: ["none", "1-2", "3-5", "6-15", "16-40", "41+"],
      bucketOf(row) {
        const entry = mapTrafficFor(row[MS_ID]);
        return mapHeatBucket(entry ? entry[0] : 0, edges);
      },
    };
  }
  if (mode === "hostiles") {
    const edges = [2, 5, 15];
    return {
      colours: MAP_THREAT_COLOURS,
      key: ["none", "1-2", "3-5", "6-15", "16+"],
      bucketOf(row) {
        const entry = mapTrafficFor(row[MS_ID]);
        return mapHeatBucket(entry ? entry[2] : 0, edges);
      },
    };
  }
  if (mode === "fights") {
    // Ships in an encounter, not pirates present -- which is what `hostiles`
    // counts and why this is a fourth mode rather than a rename of that one. A
    // system with forty pirates and no fight is bucket zero here.
    const edges = [4, 10, 24];
    return {
      colours: MAP_FIGHT_COLOURS,
      key: ["no fight", "1-4 ships", "5-10", "11-24", "25+"],
      bucketOf(row) {
        const fights = mapFightsFor(row[MS_ID]);
        if (!fights) return 0;
        return mapHeatBucket(
          fights.reduce((total, fight) => total + (Number(fight.shipCount) || 0), 0), edges);
      },
    };
  }
  if (mode === "camps") {
    // Camps, counted as gangs rather than as pilots -- one camp on the gate you
    // were about to take is the whole answer, and it is a different fact from
    // the forty pirates ratting in the same system that `hostiles` lights up.
    //
    // The bands are narrow because the numbers are: the cluster runs a handful
    // of camps at a time against a configured limit, so "1" and "2" are worth
    // their own colours where a pilots ramp would waste both on the same bucket.
    //
    // A server too old to send the fourth number simply has no camps anywhere
    // rather than a broken band: the entry is read as absent, which is what an
    // empty system reads as too.
    const edges = [1, 2, 4];
    return {
      colours: MAP_CAMP_COLOURS,
      key: ["no camp", "1 camp", "2 camps", "3-4 camps", "5+ camps"],
      bucketOf(row) {
        const entry = mapTrafficFor(row[MS_ID]);
        return mapHeatBucket(entry ? entry[3] : 0, edges);
      },
    };
  }
  if (mode === "materialized") {
    const edges = [1, 4, 10];
    return {
      colours: MAP_THREAT_COLOURS.slice(0, 5),
      key: ["none", "1", "2-4", "5-10", "11+"],
      bucketOf(row) {
        const entry = mapTrafficFor(row[MS_ID]);
        return mapHeatBucket(entry ? entry[1] : 0, edges);
      },
    };
  }
  return {
    colours: MAP_SEC_COLOURS,
    key: ["highsec", "lowsec", "nullsec"],
    bucketOf(row) {
      return securityBandIndex(row[MS_SEC]);
    },
  };
}

// Search is client-side because the names are already here: /api/map ships all
// 5,485 of them so hover can name a star with no round trip, and once they are
// in the page a search that asked the server would be slower and no better.
function mapSearch(text) {
  text = String(text || "").trim().toLowerCase();
  if (!text || !starmap) return null;
  const exact = [];
  const prefix = [];
  const contains = [];
  for (let i = 0; i < starmap.systems.length; i += 1) {
    const name = String(starmap.systems[i][MS_NAME] || "").toLowerCase();
    if (!name) continue;
    if (name === text) exact.push(i);
    else if (name.startsWith(text)) prefix.push(i);
    else if (name.includes(text)) contains.push(i);
    if (exact.length + prefix.length >= 14) break;
  }
  return exact.concat(prefix, contains).slice(0, 14);
}

export const MAP_SECURITY_COLOURS = MAP_SEC_COLOURS;

// A region's name from its row index, which is what every painter above the
// star map holds. `mapRegionName` below takes a *system* row and is the
// question one tier down; both exist because both are asked.
export function mapRegionNameAt(index) {
  const region = !starmap || index === null ? null : starmap.regions[index];
  return region && region[MR_NAME] ? region[MR_NAME] : "";
}

// A region row's SDE ID, which is what the server filters pilots by, and back.
export function mapRegionIDAt(index) {
  const region = !starmap || index === null || index === undefined ? null : starmap.regions[index];
  return region ? Number(region[MR_ID]) || 0 : 0;
}

export function mapRegionIndexByID(regionID) {
  if (!regionIndexByID || !regionID) return null;
  const at = regionIndexByID.get(Number(regionID));
  return at === undefined ? null : at;
}

export function mapRegionName(row) {
  if (!starmap || !row) return "";
  const region = starmap.regions.find((candidate) => candidate[0] === row[MS_REGION]);
  return region && region[4] ? region[4] : "";
}

export async function loadStarmap() {
  if (starmap || starmapError) return;
  try {
    const response = await fetch("api/map", { cache: "no-store" });
    const payload = await response.json();
    if (!response.ok) {
      starmapError = payload.message || "HTTP " + response.status;
      return;
    }
    starmap = payload;
    mapIndexByID = new Map(starmap.systems.map((row, index) => [row[MS_ID], index]));
    // A regionID to its row, for the cluster tier: a system knows its region as
    // an ID and every painter above system level works in row indices, so this
    // is the same seam `mapIndexByID` is one level down.
    regionIndexByID = new Map(starmap.regions.map((row, index) => [row[MR_ID], index]));
    // A map.json built before describeMap derived the cluster geography has no
    // constellations and no links. Defaulted to empty rather than guarded at
    // every use: the cluster and region tiers then draw nothing and the star map
    // is exactly what it was, which is the right way for an old cache to fail.
    if (!Array.isArray(starmap.constellations)) starmap.constellations = [];
    if (!Array.isArray(starmap.regionLinks)) starmap.regionLinks = [];
    if (!Array.isArray(starmap.constellationLinks)) starmap.constellationLinks = [];
    // Label priority, sorted once: biggest region first, so the collision test
    // in the painter gives the crowded middle of the cluster to whichever
    // region owns most of the stars under the text.
    starmap.regionLabels = starmap.regions.slice().sort((a, b) => b[3] - a[3]);
  } catch (error) {
    starmapError = "Could not read the star map: " + error.message;
  }
}

// The traffic snapshot, shared by both views and polled by whichever tab is up.
export async function loadMapTraffic() {
  try {
    const response = await fetch("api/map/traffic", { cache: "no-store" });
    if (!response.ok) throw new Error("HTTP " + response.status);
    mapTraffic = await response.json();
    markGood(mapTraffic.nowMs);
  } catch (error) {
    // The topology is the tab; losing the overlay costs the dots their counts
    // and nothing else, so a failed poll leaves the last good one in place.
    if (!mapTraffic) mapTraffic = { available: false, message: error.message, traffic: {} };
  }
}

// The live fights, polled beside the snapshot.
//
// The failure here is handled the other way round from the traffic one: a
// failed poll drops the overlay rather than keeping the last good answer,
// because a fight kept on screen after the read stopped working is a star
// inviting a jump into a battle that finished minutes ago. An empty overlay
// says "no fights", which is at worst a fight missed rather than one invented.
export async function loadMapConflicts() {
  try {
    const response = await fetch("api/conflicts", { cache: "no-store" });
    if (!response.ok) throw new Error("HTTP " + response.status);
    mapConflicts = await response.json();
  } catch (error) {
    mapConflicts = { available: false, reason: error.message, encounters: [] };
  }
  mapConflictsBySystem = new Map();
  for (const fight of (mapConflicts && mapConflicts.encounters) || []) {
    const systemID = Number(fight.systemID) || 0;
    if (!systemID) continue;
    const bucket = mapConflictsBySystem.get(systemID) || [];
    bucket.push(fight);
    mapConflictsBySystem.set(systemID, bucket);
  }
}

/* ---- who holds each region ----

   The cluster tier washes each region tile in its holder's colour, and the
   holder comes from the live territory payload rather than from the SDE. The
   SDE was the obvious source and is the wrong one twice over: `map.json`'s own
   `factionID` is set on 65 systems out of 5,485, and
   `empireTerritoryAuthority.json` knows only the four empires. Neither can say
   that the Guristas hold Venal, which is the kind of thing the tile exists to
   say.

   The live payload can, because it is the same set of operating areas the
   Territory tab draws its borders from -- so the two views cannot disagree, and
   a region whose holder changed in play changes colour here on the next poll.

   The cost is a live dependency the Map tab has never had, and it is paid
   honestly: a bridge that is down leaves every tile neutral and the key says
   "no territory read" rather than drawing seventy unclaimed regions as if that
   were the answer.

   A region goes to whichever faction operates the most systems in it. Not a
   share, not a blend: a tile is one colour, and the faction with a plurality of
   the ground is the one an operator means when they call it Amarr space. */
let mapHoldings = null;      // { available, regions: Map(regionIndex -> {factionID, factionName, systems}) }

export const mapHoldingsReady = () => Boolean(mapHoldings && mapHoldings.available);

// The faction holding a region, or null. Index into `starmap.regions`, which is
// what every painter here already has in hand.
export function mapRegionHolder(regionIndex) {
  if (!mapHoldings || !mapHoldings.available) return null;
  return mapHoldings.regions.get(regionIndex) || null;
}

export function mapRegionColour(regionIndex) {
  const holder = mapRegionHolder(regionIndex);
  return holder ? MAP_FACTION_COLOURS[holder.factionID] || null : null;
}

// Roll the payload's per-base operating areas up to regions. Exported for the
// tests, which is the only way to check a plurality rule without a canvas.
export function mapRollUpHoldings(payload, regionIndexOfSystem) {
  const perRegion = new Map();   // regionIndex -> Map(factionID -> systems)
  const names = new Map();
  const counted = new Set();     // regionIndex + factionID + systemID, so two
                                 // corporations of one faction sharing a system
                                 // do not count it twice for that faction
  for (const corp of (payload && payload.territories) || []) {
    const factionID = Number(corp.factionID) || 0;
    if (!factionID) continue;
    if (corp.factionName) names.set(factionID, corp.factionName);
    for (const base of Array.isArray(corp.bases) ? corp.bases : []) {
      for (const systemID of base.operatingSystemIDs || []) {
        const regionIndex = regionIndexOfSystem(Number(systemID) || 0);
        if (regionIndex === null) continue;
        const key = regionIndex + ":" + factionID + ":" + systemID;
        if (counted.has(key)) continue;
        counted.add(key);
        const tally = perRegion.get(regionIndex) || new Map();
        tally.set(factionID, (tally.get(factionID) || 0) + 1);
        perRegion.set(regionIndex, tally);
      }
    }
  }
  const regions = new Map();
  for (const [regionIndex, tally] of perRegion) {
    // Ties break on the lower faction ID rather than on Map insertion order, so
    // two factions evenly split across a region give the same colour on every
    // poll instead of flickering with whatever the payload listed first.
    let best = 0;
    let bestSystems = 0;
    for (const [factionID, systems] of tally) {
      if (systems > bestSystems || (systems === bestSystems && factionID < best)) {
        best = factionID;
        bestSystems = systems;
      }
    }
    if (!best) continue;
    regions.set(regionIndex, {
      factionID: best,
      factionName: names.get(best) || "Faction " + best,
      systems: bestSystems,
    });
  }
  return regions;
}

export function setMapHoldings(payload) {
  // The Atlas reads /api/territory once per poll and hands the same answer to
  // the claim layers and to this, so the tiles and the borders can never be two
  // reads apart. A read that failed arrives as null and is dropped rather than
  // kept, the way the fights are and unlike the traffic: a tile still washed in
  // the Republic's brown after the read stopped working is a claim asserted from
  // nothing. Neutral tiles are the honest picture.
  if (!starmap || !payload || payload.available === false || payload.online === false) {
    mapHoldings = { available: false, regions: new Map() };
    return;
  }
  mapHoldings = { available: true, regions: mapRollUpHoldings(payload, mapRegionIndexOf) };
}

/* ---- where the region tiles sit ----

   A Dotlan region node is a name and a colour, placed by hand. Ours has to be
   generated, and seventy labels dropped on seventy centroids overlap badly --
   Placid, Essence and Verge Vendor land almost on top of one another on this
   schematic layout. So each tile is pinned to its region's real centroid by a
   weak spring and pushed off its neighbours until nothing collides.

   Run once, in grid space, at the scale that fits the whole cluster -- which is
   the widest the tiles are ever drawn relative to the map, so every zoom above
   it is only ever roomier. The relaxed offsets are cached against the stage size
   they were computed for, so panning and zooming never re-run it and the picture
   never shuffles under you. Seventy boxes converge in well under a frame.

   The layout is shared by every view rather than held per view, because it is a
   property of the cluster and the stage size, not of where a camera is looking:
   two maps the same width would otherwise relax the same seventy boxes twice and
   get the same answer. */
const MAP_TILE_HEIGHT = 26;
const MAP_TILE_MIN_WIDTH = 66;
// Wider than the boxes look like they need because the fleet badge a view may
// hang off the top-right corner is not inside the box.
const MAP_TILE_GAP = 7;
const MAP_TILE_PASSES = 280;

let mapTileLayout = null;      // [{ w, h, gx, gy }] indexed like starmap.regions
let mapTileLayoutFor = 0;      // the fit scale it was relaxed at

export function resetMapTileLayout() { mapTileLayout = null; }

function mapTiles(ctx, fitScale) {
  if (mapTileLayout && Math.abs(mapTileLayoutFor - fitScale) < 1e-6) return mapTileLayout;
  if (!starmap || !fitScale) return null;

  ctx.font = "600 10.5px 'Segoe UI', system-ui, sans-serif";
  const boxes = starmap.regions.map((region) => {
    const width = Math.max(MAP_TILE_MIN_WIDTH,
      ctx.measureText(region[MR_NAME] || "").width + 18);
    // Relaxed in screen pixels at the fit scale, because a tile is a fixed size
    // in screen pixels and the overlaps being resolved are screen overlaps. The
    // result is stored back as a grid offset so the camera can carry it.
    return {
      w: width, h: MAP_TILE_HEIGHT,
      ax: region[MR_X] * fitScale, ay: region[MR_Y] * fitScale,
      x: region[MR_X] * fitScale, y: region[MR_Y] * fitScale,
    };
  });

  for (let pass = 0; pass < MAP_TILE_PASSES; pass += 1) {
    for (let a = 0; a < boxes.length; a += 1) {
      const left = boxes[a];
      for (let b = a + 1; b < boxes.length; b += 1) {
        const right = boxes[b];
        const dx = right.x - left.x;
        const dy = right.y - left.y;
        const overlapX = (left.w + right.w) / 2 + MAP_TILE_GAP - Math.abs(dx);
        const overlapY = (left.h + right.h) / 2 + MAP_TILE_GAP - Math.abs(dy);
        if (overlapX <= 0 || overlapY <= 0) continue;
        // Push apart along the shallower axis: a pair that is nearly clear
        // vertically should separate vertically rather than be flung sideways
        // across the map, which is what a straight centre-to-centre push does to
        // two wide boxes sitting almost level with each other.
        if (overlapX / (left.w + right.w) < overlapY / (left.h + right.h)) {
          const push = (overlapX / 2) * (dx >= 0 ? 1 : -1) * 0.5;
          left.x -= push; right.x += push;
        } else {
          const push = (overlapY / 2) * (dy >= 0 ? 1 : -1) * 0.5;
          left.y -= push; right.y += push;
        }
      }
    }
    // The spring home, weak and weakening as the passes run, so the layout
    // settles rather than oscillating between "apart" and "where it belongs".
    const pull = 0.06 * Math.max(0, 1 - pass / (MAP_TILE_PASSES + 20));
    for (const box of boxes) {
      box.x += (box.ax - box.x) * pull;
      box.y += (box.ay - box.y) * pull;
    }
  }

  mapTileLayout = boxes.map((box) => ({
    w: box.w, h: MAP_TILE_HEIGHT, gx: box.x / fitScale, gy: box.y / fitScale,
  }));
  mapTileLayoutFor = fitScale;
  return mapTileLayout;
}

// A colour as rgba, so a tile can be washed at one alpha and outlined at another
// without two hex constants per faction.
function mapRgba(hex, alpha) {
  const value = parseInt(hex.slice(1), 16);
  return "rgba(" + ((value >> 16) & 255) + "," + ((value >> 8) & 255) + "," +
    (value & 255) + "," + alpha + ")";
}

function mapRoundRect(ctx, x, y, width, height, radius) {
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + width, y, x + width, y + height, radius);
  ctx.arcTo(x + width, y + height, x, y + height, radius);
  ctx.arcTo(x, y + height, x, y, radius);
  ctx.arcTo(x, y, x + width, y, radius);
  ctx.closePath();
}

/**
 * Who is standing in a star, and whether anybody is shooting there: the two
 * tooltip lines the traffic and conflict reads buy.
 *
 * Exported because a view with a tooltip of its own -- the Atlas's claim hover --
 * appends these rather than growing a second copy of the observation caveat.
 */
export function mapTrafficTipMarkup(row) {
  const entry = mapTrafficFor(row[MS_ID]);
  const traffic = !mapTraffic || !mapTraffic.available
    ? '<span class="t muted">no snapshot</span>'
    : entry
      ? '<span class="t">' + entry[0] + " pilot" + (entry[0] === 1 ? "" : "s") +
        (entry[1] ? ", " + entry[1] + " real" : "") +
        (entry[2] ? ', <span class="sec-null">' + entry[2] + " hostile</span>" : "") +
        (entry[3] ? ', <span class="camp">' + entry[3] + " camp" +
          (entry[3] === 1 ? "" : "s") + "</span>" : "") +
        "</span>"
      : '<span class="t muted">empty</span>';

  // The fight line, when there is one. It says the observation caveat out
  // loud rather than leaving it to be worked out: an unwatched encounter is
  // being fought virtually, and arriving is what forces the server to render
  // it -- so the numbers on this line are changed by going to look at them.
  const fights = mapFightsFor(row[MS_ID]);
  const ships = fights
    ? fights.reduce((total, fight) => total + (Number(fight.shipCount) || 0), 0) : 0;
  const fight = !fights ? "" :
    '<span class="t fight">' +
    esc(fights.length === 1 ? fights[0].kind || "fight" : fights.length + " fights") +
    ", " + ships + " ship" + (ships === 1 ? "" : "s") +
    ", ends in " + mapFightSeconds(fights) + "s" +
    (fights.every((one) => one.observed)
      ? ", witnessed"
      : ", virtual until somebody arrives") +
    "</span>";
  return traffic + fight;
}

/**
 * Move a character to a system, and say how it went in the three tones every
 * world-changing control on this panel reports in.
 *
 * Exported because the inspector's action bar is the one teleport on the page,
 * and it aims at systems, fleets and belts alike. `anchorID` is optional
 * and names an in-system landing spot; without one the server lands you at the
 * system's first stargate. The two error shapes the
 * bridge can answer with -- unreachable, and reached-but-refused -- are the part
 * worth having in one place: a second copy that forgot `online` would report a
 * dead bridge as a successful jump.
 */
export async function requestTeleport(characterID, systemID, anchorID = 0, flightID = "") {
  try {
    const response = await fetch("api/teleport", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ characterID, systemID, anchorID, flightID }),
    });
    const answer = await response.json();
    if (answer.online !== true) {
      return { tone: "err", message: answer.error || "The bridge could not be reached.", command: "" };
    }
    return {
      tone: answer.success ? "ok" : "no",
      message: answer.message || (answer.success ? "Done." : "The server refused."),
      command: answer.command || "",
    };
  } catch (error) {
    return { tone: "err", message: "Request failed: " + error.message, command: "" };
  }
}

/* ================================================================
   One map view.

   Everything above is the cluster and is shared. Everything here is a *view* of
   it: a camera, a hover, a pin, a set of marks, and the DOM it draws into. The
   page makes exactly one, the Atlas's (app/atlasView.js), and a mode of that
   Atlas -- the claim layers or the authoring tools -- is a set of hooks copied
   onto it rather than a second stage.

   `elements` names the nodes rather than deriving them from a prefix, so the
   markup keeps readable ids.

   `active()` is how a view knows not to repaint while its tab is hidden: a
   hidden stage measures zero, and a map that fitted itself to a zero-sized box
   would come back from the other tab looking at nothing.
   ================================================================ */
export function createMapView(elements) {
  const view = {
    // What the operator has set on this view.
    colour: "security",
    jumps: true,
    // { cx, cy, scale }: the grid point at the centre of the stage, and how
    // many screen pixels one grid unit is worth.
    camera: null,
    hover: null,           // index into starmap.systems, or null
    pinned: null,
    hits: null,
    drag: null,
    /* The cluster tier's own state.

       `alpha` is every layer's strength at the scale the camera is at *now*,
       derived rather than stored: it is a pure function of one number, so a
       cached copy could only ever be a way for the key and the painter to
       disagree about a picture they are both looking at. A view that has never
       been measured has no camera and reads as the cluster tier, which is what
       it will be the moment it is fitted.

       `tileBoxes` is the one thing that does have to be remembered, because it
       is where the tiles *landed* -- the hit test has to aim at the boxes the
       painter drew, not at boxes it worked out again. */
    get alpha() {
      return mapAlphaAt(this.camera ? this.camera.scale : MAP_TIERS[0].scale);
    },
    tileBoxes: [],
    hoverTile: null,
    // A view's own marks on a region tile, at cluster resolution. Null on the
    // Map tab, where null costs one branch a frame.
    paintTiles: null,
    tipRegion: null,       // the hover body for a tile, when a view has one
    onRegionPick: null,    // what a click on a tile does beyond flying into it
    pointer: null,         // last cursor position in stage pixels
    frame: 0,
    stageSize: { width: 0, height: 0 },
    // What is painted over the cluster. Empty on the Map tab, and empty costs
    // exactly one `size` check per frame.
    marks: { systems: new Map(), route: [], rings: [] },
    /* The built-in name passes. A view that draws its own star names turns
       `labels` off rather than printing every name twice in two fonts.

       The region watermark is a separate flag because it is a separate
       question. A view with its own star labels still has no answer of its own
       for "which country am I standing in", and that is precisely what goes
       missing at the region tier -- the tiles carrying the region names have
       dissolved and the stars have no idea what they belong to. */
    labels: true,
    watermark: true,
    // The amber "your pilot" ring and its key row. On unless a layer panel turns
    // it off, because "where am I" is the question a map is opened with.
    ownPilot: true,
    /* What a view paints of its *own*, in the two places a map has room for it.
       Both take the context and the handful of numbers the painter worked out
       for this frame, and both are null on the Map tab -- null costs one branch.

       Two hooks rather than one because the z-order is the argument. The
       Territory map's claim has to sit *under* the stars, or the set of systems
       it is a rendering of stops being countable; its base glyphs and its ship
       pips have to sit *over* them, or a 3-pixel star hides a headquarters. One
       hook could only ever be one of those. */
    paintUnder: null,      // after the gates, beneath the stars
    paintOver: null,       // over the stars, beneath the hover and pin rings
    // The body of the hover tooltip, when a view has a different answer about a
    // star than "who is standing in it". Only the body: the flip-at-the-edge
    // placement below stays in one place, because a second copy of it is a
    // second tooltip that clips on a different edge.
    tipMarkup: null,
    /* A view's own markers, hit before the stars. `overlayAt(x, y)` answers a
       token for whatever of the view's own is under the cursor, or null; while
       one is, the star beneath it is not the answer -- a fleet badge drawn 17
       px above a star has to be clickable without pinning the star. The token
       is opaque to this file: `tipOverlay(token)` is the tooltip body for it
       and `onOverlayPick(token)` is the click. All three null on the Map tab,
       where null costs one branch per pointer event. */
    overlayAt: null,
    tipOverlay: null,
    onOverlayPick: null,
    overlayHover: null,
    // `keyMarkup(stageRows)` wraps the stage's own key rows in a view's key.
    keyMarkup: null,
    // The colour buckets, when a view has modes of its own. Returns the same
    // { colours, key, bucketOf } shape mapPalette does, and gets the same
    // batching for free -- a territory fill is still six fillStyle changes.
    paletteOf: null,
    // Filled in by the caller: what to do when a star is clicked, what the
    // pinned card's one action does, and what follows the pin itself.
    onPick: null,
    onGo: null,
    // Every way the pin changes, not just the click: the search box, the "my
    // pilot" button and the close cross all move it, and anything hanging off
    // the pinned system has to follow all four or it goes quietly stale.
    onPin: null,
    // Every frame, with the tier that frame was drawn at. For the chrome that
    // has to keep up with the camera rather than with the poll -- a detent that
    // lit up five seconds after the zoom arrived would be a control that looks
    // broken, and repainting the whole bar per frame would take the search box's
    // focus with it.
    onZoomed: null,
    /* A view that *paints* rather than reads needs the drag itself, and this is the one
       interaction the stage did not have. `dragMode()` is asked once at pointerdown and answers
       "pan" -- what every reading view wants and the default when the hook is null -- or "lasso",
       which collects the cursor's path in stage pixels instead of moving the camera and hands it
       to `onLasso` on release. The points are left on `view.lasso` while it is being drawn, so a
       view's `paintOver` can stroke it; nothing here draws it, because what a lasso should look
       like is the painting view's business and not the stage's. */
    dragMode: null,
    onLasso: null,
    lasso: null,
    active: () => true,
  };

  const node = (key) => el(elements[key]);

  /* --- the view ---
     Held as centre plus scale rather than as a translate matrix, because every
     interaction on this tab is expressed in those terms: fit sets both, a wheel
     changes scale about a fixed point, a drag changes only the centre, and
     "show me Jita" sets only the centre. */
  /* The scale at which the whole cluster fits, with room for the *tiles* rather
     than only for the stars. A region tile is a fixed size in screen pixels and
     hangs off its centroid, so a fit computed from the star bounds alone puts
     Stain and Branch half off the stage the moment the cluster tier draws. The
     margin is one tile wide and one tall, which is the most any of them can
     overhang by. */
  view.fitScale = () => {
    if (!starmap || !view.stageSize.width) return 0.01;
    return Math.min(
      (view.stageSize.width - MAP_TILE_MIN_WIDTH * 1.6) / starmap.width,
      (view.stageSize.height - MAP_TILE_HEIGHT * 2) / starmap.height,
    );
  };

  view.fit = () => {
    if (!starmap || !view.stageSize.width) return;
    view.camera = { cx: starmap.width / 2, cy: starmap.height / 2, scale: view.fitScale() };
  };

  // The floor is just past the scale at which the whole cluster fits: there is
  // nothing to see further out, and letting the map shrink into a corner of its
  // own stage is how a pan gets lost. The few percent of slack leave the
  // outermost regions with a sliver of margin rather than pinned to the edge.
  view.minScale = () => {
    if (!starmap || !view.stageSize.width) return 0.01;
    return view.fitScale() * MAP_MIN_SCALE_FACTOR;
  };

  view.toScreen = (gridX, gridY) => [
    (gridX - view.camera.cx) * view.camera.scale + view.stageSize.width / 2,
    (gridY - view.camera.cy) * view.camera.scale + view.stageSize.height / 2,
  ];

  view.toGrid = (screenX, screenY) => [
    (screenX - view.stageSize.width / 2) / view.camera.scale + view.camera.cx,
    (screenY - view.stageSize.height / 2) / view.camera.scale + view.camera.cy,
  ];

  // Keep the cluster on screen, give or take a little. Each axis allows the
  // cluster's near edge to sit at most MAP_PAN_MARGIN of the stage past the
  // stage's edge (and the far edge the same way). A cluster smaller than the
  // stage can slide only that far before one of its edges is out of view; a
  // cluster larger than the stage can be panned across itself, but never so far
  // that the stage is looking at empty space beyond it.
  // Hand panning (drag, wheel) uses this. Programmatic moves (flights, centreOn)
  // use clampFree below, because "centre on that fleet" must still land on a
  // system at the map's edge.
  view.clamp = () => {
    if (!starmap || !view.stageSize.width || !view.camera) return;
    const s = view.camera.scale;
    const axis = (stageSize, centre, gridSize) => {
      const margin = stageSize * MAP_PAN_MARGIN;
      const span = gridSize * s;                     // the cluster's on-screen extent
      // The cluster's left edge on screen is stageSize/2 - centre*s, so bound that.
      const lowEdge = Math.min(-margin, stageSize - span - margin);
      const highEdge = Math.max(margin, stageSize + margin - span);
      const edge = Math.max(lowEdge, Math.min(highEdge, stageSize / 2 - centre * s));
      return (stageSize / 2 - edge) / s;
    };
    view.camera.cx = axis(view.stageSize.width, view.camera.cx, starmap.width);
    view.camera.cy = axis(view.stageSize.height, view.camera.cy, starmap.height);
  };

  // The looser bound for moves the page makes itself: the centre may sit half a
  // stage past the cluster, enough to put an edge system in the middle.
  view.clampFree = () => {
    if (!starmap || !view.camera) return;
    const slackX = view.stageSize.width / 2 / view.camera.scale;
    const slackY = view.stageSize.height / 2 / view.camera.scale;
    view.camera.cx = Math.max(-slackX, Math.min(starmap.width + slackX, view.camera.cx));
    view.camera.cy = Math.max(-slackY, Math.min(starmap.height + slackY, view.camera.cy));
  };

  /* --- flying, rather than cutting ---

     A cut between two zooms is the one thing this whole tiering exists to avoid,
     and the tier buttons would be the worst offender: pressing "Cluster" from
     the star map would swap the entire subject of the picture between two
     frames. So everything that changes the zoom by more than a wheel notch
     eases, and the camera keeps moving while it does.

     Scale is interpolated in *log* space because that is the space the camera
     is in: halving and doubling have to feel like the same move, and a linear
     flight from the system tier to the cluster tier spends its whole first half
     barely moving and then falls off a cliff. */
  let flight = null;

  const flightStep = () => {
    if (!flight || !view.camera) { flight = null; return; }
    const at = Math.min(1, (performance.now() - flight.startedAt) / flight.ms);
    const eased = at < 0.5 ? 2 * at * at : 1 - Math.pow(-2 * at + 2, 2) / 2;
    view.camera.cx = lerp(flight.from.cx, flight.to.cx, eased);
    view.camera.cy = lerp(flight.from.cy, flight.to.cy, eased);
    view.camera.scale = Math.exp(
      lerp(Math.log(flight.from.scale), Math.log(flight.to.scale), eased));
    view.clampFree();
    view.draw();
    if (at < 1) requestAnimationFrame(flightStep); else flight = null;
  };

  view.flyTo = (cx, cy, scale) => {
    if (!view.camera || !view.stageSize.width) return;
    flight = {
      from: { cx: view.camera.cx, cy: view.camera.cy, scale: view.camera.scale },
      to: {
        cx, cy,
        scale: Math.max(view.minScale(), Math.min(MAP_MAX_SCALE, scale)),
      },
      startedAt: performance.now(),
      ms: 620,
    };
    flightStep();
  };

  // Cancel the flight. Anything the operator does by hand outranks it: a wheel
  // notch during a flight should take the camera, not fight it for control.
  view.cancelFlight = () => { flight = null; };

  /* Fly into a region by row index, and the one spelling of it.
     A tile is a door, and so is whatever a view hangs on the tile -- the
     Territory tab's corner badge counts the fleets standing in the region, and
     a badge that flew somewhere else from where the box under it flew would be
     two doors into one room. */
  view.toRegion = (index) => {
    const region = starmap && starmap.regions[index];
    if (!region) return;
    view.hoverTile = null;
    view.flyTo(region[MR_X], region[MR_Y], MAP_TIERS[1].scale);
    if (view.onRegionPick) view.onRegionPick(index);
  };

  /**
   * Take the camera to a named tier, keeping where it is looking.
   *
   * Cluster is the exception and goes to the middle of the map, because "show me
   * the cluster" means the whole of it -- a cluster view centred on wherever you
   * happened to be is a cluster view with a third of New Eden off the stage.
   */
  view.toTier = (key) => {
    const tier = MAP_TIERS.find((row) => row.key === key) || MAP_TIERS[0];
    if (!view.camera) return;
    if (tier.key === "cluster") {
      view.flyTo(starmap.width / 2, starmap.height / 2, view.fitScale());
      return;
    }
    view.flyTo(view.camera.cx, view.camera.cy, tier.scale);
  };

  // Which tier the camera is in, and which region it is over. Both are readouts
  // rather than state: the camera is one number and the tier is a reading of it,
  // so there is nothing here that can disagree with where the map actually is.
  view.tier = () => mapTierAt(view.camera ? view.camera.scale : 0);

  view.regionUnderCamera = () => {
    if (!starmap || !view.camera || !starmap.regions.length) return null;
    let nearest = null;
    let best = Infinity;
    for (const region of starmap.regions) {
      const distance = Math.hypot(region[MR_X] - view.camera.cx, region[MR_Y] - view.camera.cy);
      if (distance < best) { best = distance; nearest = region; }
    }
    return nearest;
  };

  /* A region tile under the cursor, or null. Tested before the stars and before
     a view's own overlay, because while the tiles are the picture whatever is
     under the cursor is a tile -- the star map beneath them is dissolving out
     and pinning a star you cannot see is a pin nobody meant.

     The threshold is the same 0.3 the fade uses rather than "any tiles at all":
     through the first third of the handover the tiles are ghosts over a star map
     that is still readable, and a ghost should not take the click. */
  view.tileAt = (screenX, screenY) => {
    if (!view.alpha || view.alpha.tiles <= 0.3) return null;
    for (const box of view.tileBoxes) {
      if (screenX >= box.x && screenX <= box.x + box.w &&
          screenY >= box.y && screenY <= box.y + box.h) return box.index;
    }
    return null;
  };

  // The one place the pin moves. Everything that pins a star goes through here
  // so `onPin` cannot be missed by a route that sets `view.pinned` itself.
  view.setPinned = (index) => {
    if (view.pinned === index) return;
    view.pinned = index;
    if (view.onPin) view.onPin(mapSystemAt(index));
  };

  view.centreOn = (index, { scale = null } = {}) => {
    const row = mapSystemAt(index);
    if (!row || !view.camera) return;
    if (scale !== null) {
      view.camera.scale = Math.min(MAP_MAX_SCALE, Math.max(view.minScale(), scale));
    }
    view.camera.cx = row[MS_X];
    view.camera.cy = row[MS_Y];
    view.clampFree();
    view.draw();
  };

  // The stage's size in CSS pixels. Read rather than assumed, because it is a
  // flexed box whose height depends on how tall the bar above it wrapped to.
  // Zero rather than whatever the node answered, because a stage with no layout
  // box -- hidden, or a test's stub -- answers `undefined`, and `undefined` here
  // does not fail: it makes `toScreen` return NaN, which draws nothing and hit
  // tests nothing while every guard that asks "has this been measured" passes.
  view.measure = () => {
    const stage = node("stage");
    if (!stage) return;
    view.stageSize = { width: stage.clientWidth || 0, height: stage.clientHeight || 0 };
  };

  /* --- the painter ---
     One pass, no retained scene, coalesced onto a frame. Everything expensive
     is done once per frame rather than once per star: the visible grid
     rectangle is computed up front and used to reject off-screen work, the
     jumps go into a single path and take one stroke, and the stars are batched
     by colour. */
  view.schedule = () => {
    if (view.frame) return;
    view.frame = requestAnimationFrame(() => { view.frame = 0; view.draw(); });
  };

  view.draw = () => {
    const canvas = node("canvas");
    if (!canvas || !starmap || !view.camera || !view.stageSize.width) return;

    const ratio = window.devicePixelRatio || 1;
    const pixelWidth = Math.round(view.stageSize.width * ratio);
    const pixelHeight = Math.round(view.stageSize.height * ratio);
    if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
      canvas.width = pixelWidth;
      canvas.height = pixelHeight;
    }
    const ctx = canvas.getContext("2d");
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, view.stageSize.width, view.stageSize.height);

    const systems = starmap.systems;
    const scale = view.camera.scale;
    // The visible grid rectangle, padded by one star's radius so a dot whose
    // centre is just off screen still draws its visible half.
    const padGrid = 8 / scale;
    const [left, top] = view.toGrid(-padGrid, -padGrid);
    const [right, bottom] = view.toGrid(
      view.stageSize.width + padGrid, view.stageSize.height + padGrid);
    const visible = (row) =>
      row[MS_X] >= left && row[MS_X] <= right && row[MS_Y] >= top && row[MS_Y] <= bottom;
    // Same rectangle, for the two arrays whose rows are not system rows.
    const nearby = (x, y) => x >= left && x <= right && y >= top && y <= bottom;

    // What every layer below is worth at this zoom, read once and passed down
    // rather than asked for again by each pass.
    const alpha = view.alpha;

    /* The links between constellations, innermost because they are the ground
       rather than anything standing on it. The bubbles that used to sit on
       them are gone: at the region tier they were one more wash over the claim
       blobs and the layer halos, and those are the fills the stage is read by. */
    if (alpha.constellationLinks > 0.01 && starmap.constellationLinks.length) {
      ctx.save();
      ctx.globalAlpha = alpha.constellationLinks;
      ctx.strokeStyle = "#31404f";
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (const [from, to] of starmap.constellationLinks) {
        const a = starmap.constellations[from];
        const b = starmap.constellations[to];
        if (!a || !b) continue;
        if (!nearby(a[MC_X], a[MC_Y]) && !nearby(b[MC_X], b[MC_Y])) continue;
        const [ax, ay] = view.toScreen(a[MC_X], a[MC_Y]);
        const [bx, by] = view.toScreen(b[MC_X], b[MC_Y]);
        ctx.moveTo(ax, ay);
        ctx.lineTo(bx, by);
      }
      ctx.stroke();
      ctx.restore();
    }

    /* Jumps next, so a star always sits on top of the lines into it. One path,
       one stroke: 6,989 separate strokes is the difference between a frame and a
       stutter. A leg with neither end near the stage is skipped outright, which
       is most of them once you are zoomed in.

       Split into two passes by length, which is new with the region tier. 381 of
       the 6,989 span more than five normal jumps' worth of this schematic layout
       -- the pipes between regions -- and at the zoom where two thousand gates
       are on the stage, drawn at their neighbours' weight they are the only
       thing you can see, because they are the only lines crossing the whole
       picture. They are still drawn at all zooms: a gate you cannot see is a
       route you will not plan. */
    if (view.jumps && alpha.gates > 0.01) {
      ctx.save();
      ctx.strokeStyle = "rgba(88, 116, 143, .42)";
      ctx.lineWidth = scale > 0.9 ? 1.2 : 0.7;
      for (const long of [false, true]) {
        ctx.globalAlpha = alpha.gates * (long ? 0.42 : 1);
        ctx.beginPath();
        for (const [from, to] of starmap.edges) {
          const a = systems[from];
          const b = systems[to];
          if (!visible(a) && !visible(b)) continue;
          const far = Math.hypot(a[MS_X] - b[MS_X], a[MS_Y] - b[MS_Y]) > 260;
          if (far !== long) continue;
          const [ax, ay] = view.toScreen(a[MS_X], a[MS_Y]);
          const [bx, by] = view.toScreen(b[MS_X], b[MS_Y]);
          ctx.moveTo(ax, ay);
          ctx.lineTo(bx, by);
        }
        ctx.stroke();
      }
      ctx.restore();
    }

    // The selected pilot's run, over the gates and under the stars: it is a
    // path *through* systems, so a star it passes has to stay readable. Drawn
    // whole rather than clipped to the stage -- it is at most a few dozen
    // segments, and clipping it would cost more than stroking it.
    if (view.marks.route.length > 1) {
      ctx.strokeStyle = MAP_ROUTE_COLOUR;
      ctx.lineWidth = Math.max(1.8, Math.min(4, scale * 3));
      ctx.lineJoin = "round";
      ctx.lineCap = "round";
      ctx.beginPath();
      let started = false;
      for (const systemID of view.marks.route) {
        const row = mapSystemAt(mapIndexOf(systemID));
        if (!row) continue;
        const [sx, sy] = view.toScreen(row[MS_X], row[MS_Y]);
        if (started) ctx.lineTo(sx, sy); else { ctx.moveTo(sx, sy); started = true; }
      }
      ctx.stroke();
      ctx.lineJoin = "miter";
      ctx.lineCap = "butt";
    }

    /* Region names as a watermark, and only where one fits without landing on a
       name already drawn. Canvas will happily overprint text, and the centre of
       the cluster is where the regions are smallest -- unavoided, "Molden Heath"
       and "Great Wildlands" arrive as one illegible smear. Biggest region wins
       the space, so what survives the crowding is the label most of the pixels
       underneath belong to.

       Big, dim, in the holder's colour and under the stars: at the region tier
       this is the name of the ground you are standing on, not a label competing
       with what is drawn on it. It grows with the zoom and then backs off as the
       system names arrive, rather than being cut at one threshold -- two label
       sets swapping in one frame is the handover this tiering exists to
       dissolve. */
    if (view.watermark && alpha.watermark > 0.02) {
      const size = Math.max(11, Math.min(30, 10 + scale * 26));
      ctx.save();
      ctx.font = "600 " + size.toFixed(1) + "px 'Segoe UI', system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      const placed = [];
      for (const region of starmap.regionLabels) {
        const name = region[MR_NAME];
        if (!name) continue;
        const [sx, sy] = view.toScreen(region[MR_X], region[MR_Y]);
        if (sx < -120 || sy < -40 || sx > view.stageSize.width + 120 ||
            sy > view.stageSize.height + 40) continue;
        const half = ctx.measureText(name).width / 2 + 4;
        const box = [sx - half, sy - size / 2, sx + half, sy + size / 2];
        if (placed.some((other) => box[0] < other[2] && box[2] > other[0] &&
            box[1] < other[3] && box[3] > other[1])) continue;
        placed.push(box);
        const colour = mapRegionColour(regionIndexByID.get(region[MR_ID]));
        ctx.globalAlpha = alpha.watermark * (colour ? 0.34 : 0.42);
        ctx.fillStyle = colour || "#d6dee7";
        ctx.fillText(name, sx, sy);
      }
      ctx.restore();
    }

    const palette = view.paletteOf ? view.paletteOf(view.colour) : mapPalette(view.colour);
    const radius = Math.max(1, Math.min(5.5, 56 * scale * 0.17));

    // Whatever this view draws beneath the stars. Given the frame's own numbers
    // rather than left to recompute them: the star radius, the visible rectangle
    // and the tier strengths are what an overlay has to agree with, and a second
    // copy of the arithmetic is a second copy that goes out of step.
    if (view.paintUnder) view.paintUnder(ctx, { radius, scale, visible, alpha });

    // Stars, batched by colour. A dot smaller than 2 px is drawn as a square:
    // at that size the shapes are indistinguishable and fillRect is markedly
    // cheaper than arc, which matters at the zoom where all 5,485 are on screen.
    if (alpha.stars > 0.01) {
      ctx.save();
      ctx.globalAlpha = alpha.stars;
      const square = radius < 2;
      const buckets = palette.colours.map(() => []);
      for (let i = 0; i < systems.length; i += 1) {
        const row = systems[i];
        if (!visible(row)) continue;
        const bucket = palette.bucketOf(row);
        if (buckets[bucket]) buckets[bucket].push(row);
      }
      for (let bucket = 0; bucket < buckets.length; bucket += 1) {
        const rows = buckets[bucket];
        if (!rows.length) continue;
        ctx.fillStyle = palette.colours[bucket];
        if (square) {
          const size = Math.max(1.4, radius * 2);
          const offset = size / 2;
          for (const row of rows) {
            const [sx, sy] = view.toScreen(row[MS_X], row[MS_Y]);
            ctx.fillRect(sx - offset, sy - offset, size, size);
          }
          continue;
        }
        ctx.beginPath();
        for (const row of rows) {
          const [sx, sy] = view.toScreen(row[MS_X], row[MS_Y]);
          ctx.moveTo(sx + radius, sy);
          ctx.arc(sx, sy, radius, 0, Math.PI * 2);
        }
        ctx.fill();
      }
      ctx.restore();
    }

    // Every system a dropdown matched, as a filled halo rather than a ring.
    // There can be hundreds of them, so this is the one mark that is batched --
    // and it is drawn *under* the named rings below, because a corporation's
    // headquarters is also one of its systems and the ring is the finer answer.
    if (view.marks.systems.size) {
      ctx.fillStyle = MAP_MARKS.match.colour;
      ctx.globalAlpha = 0.32;
      ctx.beginPath();
      for (const systemID of view.marks.systems.keys()) {
        const row = mapSystemAt(mapIndexOf(systemID));
        if (!row || !visible(row)) continue;
        const [sx, sy] = view.toScreen(row[MS_X], row[MS_Y]);
        const halo = Math.max(6, radius + 5);
        ctx.moveTo(sx + halo, sy);
        ctx.arc(sx, sy, halo, 0, Math.PI * 2);
      }
      ctx.fill();
      ctx.globalAlpha = 1;
    }

    if (view.paintOver) view.paintOver(ctx, { radius, scale, visible, alpha });

    /* ---- the cluster tier ----
       Over everything, because at the zoom where it is drawn it *is* the
       picture: seventy tiles and the pipes between them, with the star map
       dissolving away underneath. Below the rings, because "where is my pilot"
       outranks every other mark on this canvas at every zoom. */
    view.tileBoxes = [];
    if (alpha.tiles > 0.004) {
      const layout = mapTiles(ctx, view.fitScale());
      if (layout) {
        const boxAt = (index) => {
          const box = layout[index];
          const [sx, sy] = view.toScreen(box.gx, box.gy);
          return { x: sx - box.w / 2, y: sy - box.h / 2, w: box.w, h: box.h, cx: sx, cy: sy };
        };

        // The pipes, weighted by how many gates cross each boundary -- which is
        // the difference between a border two regions share and a border you can
        // actually get through.
        if (alpha.regionLinks > 0.01) {
          ctx.save();
          ctx.globalAlpha = alpha.regionLinks;
          ctx.strokeStyle = "rgba(122,143,166,.30)";
          ctx.lineCap = "round";
          for (const [from, to, gates] of starmap.regionLinks) {
            const a = boxAt(from);
            const b = boxAt(to);
            ctx.lineWidth = Math.min(2.6, 0.8 + gates * 0.17);
            ctx.beginPath();
            ctx.moveTo(a.cx, a.cy);
            ctx.lineTo(b.cx, b.cy);
            ctx.stroke();
          }
          ctx.restore();
        }

        ctx.save();
        ctx.globalAlpha = alpha.tiles;
        for (let index = 0; index < starmap.regions.length; index += 1) {
          const region = starmap.regions[index];
          const box = boxAt(index);
          view.tileBoxes.push({ index, ...box });
          if (box.x > view.stageSize.width || box.y > view.stageSize.height ||
              box.x + box.w < 0 || box.y + box.h < 0) continue;
          const colour = mapRegionColour(index);
          const hovered = view.hoverTile === index;

          mapRoundRect(ctx, box.x, box.y, box.w, box.h, 5);
          ctx.fillStyle = colour ? mapRgba(colour, hovered ? 0.26 : 0.15) : "#161d25";
          ctx.fill();
          ctx.lineWidth = hovered ? 1.6 : 1;
          ctx.strokeStyle = colour
            ? mapRgba(colour, hovered ? 0.95 : 0.6)
            : (hovered ? "#4a5c6e" : "#26313d");
          ctx.stroke();

          /* The security spine, flush with the bottom edge and inset by the
             corner radius so it reads as part of the frame rather than as an
             underline under the name. Muted on purpose: seventy of these are on
             screen at once, and at full strength the nullsec half of the cluster
             is a wall of red that outshouts the tiles it is describing. */
          const total = region[MR_HI] + region[MR_LO] + region[MR_NULL];
          if (total) {
            const spineWidth = box.w - 12;
            const spineY = box.y + box.h - 3.4;
            let at = box.x + 6;
            ctx.globalAlpha = alpha.tiles * (hovered ? 0.92 : 0.5);
            for (let band = 0; band < 3; band += 1) {
              const share = region[MR_HI + band];
              if (!share) continue;
              const width = (share / total) * spineWidth;
              ctx.fillStyle = MAP_SEC_COLOURS[band];
              ctx.fillRect(at, spineY, Math.max(width - 1.2, 1.4), 1.8);
              at += width;
            }
            ctx.globalAlpha = alpha.tiles;
          }

          ctx.fillStyle = colour ? "#dee5ec" : "#a8b6c4";
          ctx.font = "600 10.5px 'Segoe UI', system-ui, sans-serif";
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillText(region[MR_NAME] || "", box.cx, box.y + 11);
        }
        ctx.restore();

        // A view's own marks at cluster resolution -- a count on a tile, a flag
        // in its corner. Given the boxes the painter just drew rather than left
        // to relax its own, because two layouts of seventy sprung boxes are two
        // layouts that disagree.
        if (view.paintTiles) view.paintTiles(ctx, { alpha, boxes: view.tileBoxes });
      }
    }

    // The rings, drawn over everything and never batched because there are only
    // ever a handful: where the pilot is, what the cursor is on, what was
    // pinned, and whichever of the fitting map's marks are set. Each is a
    // different question and they can all be true at once, so they are stacked
    // outwards at one radius each rather than overprinted.
    const ring = (index, colour, width, step) => {
      const row = mapSystemAt(index);
      if (!row) return;
      const [sx, sy] = view.toScreen(row[MS_X], row[MS_Y]);
      ctx.strokeStyle = colour;
      ctx.lineWidth = width;
      ctx.beginPath();
      ctx.arc(sx, sy, Math.max(5, radius + 4) + (step || 0) * 3.5, 0, Math.PI * 2);
      ctx.stroke();
    };
    for (const mark of view.marks.rings) {
      const entry = MAP_MARKS[mark.kind];
      if (!entry) continue;
      ring(mapIndexOf(mark.systemID), entry.colour, 2, entry.rank);
    }
    if (view.ownPilot) ring(mapHomeIndex(), "#f0a848", 1.6);
    ring(view.pinned, "#d6dee7", 1.4);
    ring(view.hover, "rgba(214, 222, 231, .55)", 1);

    // System names, fading in as room opens up between the stars rather than
    // appearing all at once at one threshold.
    if (view.labels && alpha.systemNames > 0.02) {
      ctx.save();
      ctx.globalAlpha = alpha.systemNames;
      ctx.font = "11px 'Segoe UI', system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      ctx.fillStyle = "rgba(214, 222, 231, .72)";
      for (const row of systems) {
        if (!visible(row) || !row[MS_NAME]) continue;
        const [sx, sy] = view.toScreen(row[MS_X], row[MS_Y]);
        ctx.fillText(row[MS_NAME], sx, sy + radius + 2);
      }
      ctx.restore();
    }

    view.renderZoom();
  };

  /* --- hover and hit testing ---
     A linear scan over 5,485 stars, with the visible-rectangle rejection doing
     the work a spatial index would. Measured against the alternative it is not
     worth an index: the whole scan is a few hundredths of a millisecond, and a
     grid would have to be rebuilt on nothing, since the stars never move. */
  view.hitTest = (screenX, screenY) => {
    if (!starmap || !view.camera) return null;
    // Generous at low zoom, tight at high: the radius that feels right is "the
    // nearest star, if it is anywhere near", and at fit-scale the stars are 4
    // px apart so a fixed pixel radius would always find one.
    const reach = Math.max(6, Math.min(22, 56 * view.camera.scale * 0.45));
    let best = null;
    let bestDistance = reach * reach;
    for (let i = 0; i < starmap.systems.length; i += 1) {
      const row = starmap.systems[i];
      const [sx, sy] = view.toScreen(row[MS_X], row[MS_Y]);
      const dx = sx - screenX;
      const dy = sy - screenY;
      if (dx > reach || dx < -reach || dy > reach || dy < -reach) continue;
      const distance = dx * dx + dy * dy;
      if (distance < bestDistance) { bestDistance = distance; best = i; }
    }
    return best;
  };

  /* What a region tile says on hover.

     Four numbers and a spine, which is what the tile is opened for and what no
     label on it could carry. The spine in particular is the thing a name cannot
     say: "Domain is mostly highsec with a lowsec tail" is a route decision, and
     it should be one glance rather than a drill-down.

     The holder line says which of the two answers it is giving -- held by
     somebody, unclaimed, or not read at all -- because a bridge that is down
     draws exactly the same neutral tile an genuinely unclaimed region does, and
     those are very different facts. */
  view.tipRegionMarkup = (index) => {
    const region = starmap.regions[index];
    if (!region) return "";
    const holder = mapRegionHolder(index);
    const total = region[MR_HI] + region[MR_LO] + region[MR_NULL];
    const share = (count) => (total ? Math.round((count / total) * 100) : 0);
    const held = holder
      ? '<span style="color:' + (MAP_FACTION_COLOURS[holder.factionID] || "#7d8b9a") + '">' +
        esc(holder.factionName) + "</span>"
      : mapHoldings && mapHoldings.available ? "unclaimed" : "territory not read";
    const spine = total
      ? '<span class="spine">' +
        [MR_HI, MR_LO, MR_NULL].map((field, band) => (region[field]
          ? '<i style="flex:' + region[field] + ';background:' +
            MAP_SEC_COLOURS[band] + '"></i>' : "")).join("") + "</span>" +
        '<span class="t">' + share(region[MR_HI]) + "% high &middot; " +
        share(region[MR_LO]) + "% low &middot; " + share(region[MR_NULL]) + "% null</span>"
      : "";
    return "<b>" + esc(region[MR_NAME] || region[MR_ID]) + "</b>" +
      '<span class="r">' + held + " &middot; " + region[MR_SYSTEMS] + " systems</span>" +
      spine + (view.tipRegion ? view.tipRegion(index) : "");
  };

  view.renderTip = () => {
    const target = node("tip");
    // A tile outranks everything under it while it is the picture, for the same
    // reason it takes the click.
    if (target && view.pointer && view.hoverTile !== null) {
      target.innerHTML = view.tipRegionMarkup(view.hoverTile);
      target.hidden = false;
      const box = target.getBoundingClientRect();
      const flipX = view.pointer.x + 14 + box.width > view.stageSize.width;
      const flipY = view.pointer.y + 14 + box.height > view.stageSize.height;
      target.style.left = Math.max(4, view.pointer.x + (flipX ? -box.width - 14 : 14)) + "px";
      target.style.top = Math.max(4, view.pointer.y + (flipY ? -box.height - 14 : 14)) + "px";
      return;
    }
    if (target && view.pointer && view.overlayHover !== null && view.tipOverlay) {
      // The view's own marker under the cursor, placed by the same flip-at-the-
      // edge rule as a star's tooltip so there is one tooltip on this stage
      // rather than two that clip on different edges.
      target.innerHTML = view.tipOverlay(view.overlayHover);
      target.hidden = false;
      const box = target.getBoundingClientRect();
      const flipX = view.pointer.x + 14 + box.width > view.stageSize.width;
      const flipY = view.pointer.y + 14 + box.height > view.stageSize.height;
      target.style.left = Math.max(4, view.pointer.x + (flipX ? -box.width - 14 : 14)) + "px";
      target.style.top = Math.max(4, view.pointer.y + (flipY ? -box.height - 14 : 14)) + "px";
      return;
    }
    const row = mapSystemAt(view.hover);
    if (!target || !row || !view.pointer) { if (target) target.hidden = true; return; }

    target.innerHTML = view.tipMarkup
      ? view.tipMarkup(row)
      : "<b>" + esc(row[MS_NAME] || row[MS_ID]) + "</b> " +
        '<span class="' + secClass(row[MS_SEC]) + '">' + row[MS_SEC].toFixed(1) + "</span>" +
        '<span class="r">' + esc(mapRegionName(row) || "unknown region") + "</span>" +
        mapTrafficTipMarkup(row);
    target.hidden = false;

    // Flip to the other side of the cursor rather than clip. Measured after the
    // fill, because the box is as wide as the name in it.
    const box = target.getBoundingClientRect();
    const flipX = view.pointer.x + 14 + box.width > view.stageSize.width;
    const flipY = view.pointer.y + 14 + box.height > view.stageSize.height;
    target.style.left = Math.max(4, view.pointer.x + (flipX ? -box.width - 14 : 14)) + "px";
    target.style.top = Math.max(4, view.pointer.y + (flipY ? -box.height - 14 : 14)) + "px";
  };

  // The pinned star used to get a card here, with a teleport on it. Both are the
  // inspector's now: a click opens the system there, and its action bar is the
  // page's one teleport. A view that still wants a card sets its own.
  view.renderPin = () => {};

  // How much of the cluster is on screen, and which label set that buys you.
  // A zoom percentage on its own means nothing on a map with no scale bar; "12%
  // of the cluster" is the same number said in units somebody has.
  //
  // The larger of the two axis fractions, not the horizontal one: the cluster
  // is half again as tall as it is wide, so on any normal window it is height
  // that runs out first, and reporting width alone says "39%" about a view that
  // is showing everything there is.
  view.renderZoom = () => {
    const target = node("zoom");
    if (!target || !view.camera) return;
    const fraction = Math.max(
      view.stageSize.width / view.camera.scale / starmap.width,
      view.stageSize.height / view.camera.scale / starmap.height,
    );
    const shown = Math.min(100, Math.round(fraction * 100));
    // The tier rather than the label set, now that the zoom swaps the subject
    // and not just the names on it: "regions" says what you are reading, where
    // "region names" only said which font it came in.
    const tier = view.tier();
    paint(target, shown + "% of the cluster &middot; " +
      esc(tier.label.toLowerCase()) + " &middot; " + esc(tier.note));
    if (view.onZoomed) view.onZoomed(tier);
  };

  // The colour key, plus whichever marks are actually on the map. A legend
  // naming four rings when none of them is drawn is noise; naming them only
  // when they are there is what makes the ring colours learnable.
  /* The colour key, plus whichever marks are actually on the map -- and now
     whichever *tier* is. A legend listing the whole vocabulary at every zoom is
     a legend that has to be re-read every time, and at cluster scale four fifths
     of it would be about marks that are not being drawn. So the rows come and go
     with the layers they describe, and the row that is arriving is dimmed while
     it arrives: the key is a readout of what you are looking at rather than a
     glossary of what you might be. */
  view.renderKey = () => {
    const target = node("key");
    if (!target) return;
    const palette = view.paletteOf ? view.paletteOf(view.colour) : mapPalette(view.colour);
    const swatch = (colour, label, ring) =>
      '<span><i style="' + (ring
        ? "background:transparent;border:1.5px solid " + colour
        : "background:" + colour) + '"></i>' + esc(label) + "</span>";
    const shown = new Set(view.marks.rings.map((mark) => mark.kind));
    if (view.marks.systems.size) shown.add("match");
    const alpha = view.alpha;
    const rows = [];
    const row = (strength, body) => {
      if (strength < 0.03) return;
      rows.push('<span class="kr' + (strength < 0.35 ? " fade" : "") + '">' + body + "</span>");
    };

    row(alpha.tiles,
      swatch("#26313d", "region, unclaimed", true) +
      '<span><i class="spine" style="background:linear-gradient(90deg,' +
        MAP_SEC_COLOURS[0] + " 55%," + MAP_SEC_COLOURS[1] + " 55%," + MAP_SEC_COLOURS[1] +
        " 82%," + MAP_SEC_COLOURS[2] + ' 82%)"></i>security spine</span>' +
      // Said here rather than left to the tiles, because an unread territory and
      // a genuinely unclaimed cluster draw exactly the same seventy grey boxes.
      (mapHoldings && !mapHoldings.available
        ? '<span class="muted">no territory read</span>' : ""));
    row(alpha.stars,
      palette.key.map((label, bucket) => swatch(palette.colours[bucket], label)).join(""));
    // The pilot's own ring is drawn at every tier while it is on, because "where
    // am I" is the question a map is opened with.
    const marks = (view.ownPilot ? swatch("#f0a848", "your pilot", true) : "") +
      [...shown]
        .map((kind) => MAP_MARKS[kind])
        .filter(Boolean)
        .sort((left, right) => left.rank - right.rank)
        .map((mark) => swatch(mark.colour, mark.label, true))
        .join("");
    if (marks) rows.push('<span class="kr">' + marks + "</span>");

    const tier = view.tier();
    const stage = '<span class="kt">showing <b>' + esc(tier.label) + "</b> &middot; " +
      esc(tier.note) + "</span>" + rows.join("");
    // A view with a vocabulary of its own folds it into this panel rather than
    // standing a second key beside it: one key per stage.
    paint(target, view.keyMarkup ? view.keyMarkup(stage) : stage);
  };

  view.renderHits = () => {
    if (!view.hits) return "";
    if (!view.hits.length) {
      return '<span class="hits"><button disabled>No system by that name</button></span>';
    }
    return '<span class="hits">' + view.hits.map((index) => {
      const row = starmap.systems[index];
      return '<button data-mapjump="' + index + '">' + esc(row[MS_NAME]) +
        '<span class="bc"> ' + esc(mapRegionName(row)) + "</span></button>";
    }).join("") + "</span>";
  };

  // What the bar's buttons and boxes do, shared by both views because both bars
  // use the same `data-` names. Returns true when it handled the event, so a
  // bar with controls of its own can go on to look at the rest.
  view.handleBarClick = (event) => {
    const jump = event.target.closest("button[data-mapjump]");
    if (jump) {
      view.setPinned(Number(jump.dataset.mapjump));
      view.hits = null;
      const box = node("search");
      if (box) { box.value = ""; if (typeof box.blur === "function") box.blur(); }
      // The camera can still be null here: a stage that has never had a size --
      // a tab arrived at and left inside one frame, or a view whose box is
      // collapsed -- has never been fitted. Pinning still works, because the
      // pin is a system rather than a place on screen; only the move to it has
      // nothing to move.
      view.centreOn(view.pinned, {
        scale: view.camera ? Math.max(view.camera.scale, 1.1) : null,
      });
      return true;
    }
    if (event.target.closest("button[data-maphome]")) {
      const home = mapHomeIndex();
      if (home === null) return true;
      view.setPinned(home);
      view.centreOn(home, { scale: Math.max(view.camera.scale, 1.1) });
      return true;
    }
    return false;
  };

  view.handleBarInput = (event) => {
    if (event.target.id === elements.search) {
      view.hits = mapSearch(event.target.value);
      const target = node("hits");
      if (target) target.innerHTML = view.renderHits();
      return true;
    }
    if (event.target.id === elements.colourPicker) {
      view.colour = event.target.value;
      view.renderKey();
      view.draw();
      return true;
    }
    if (event.target.id === elements.jumpsToggle) {
      view.jumps = event.target.checked;
      view.draw();
      return true;
    }
    return false;
  };

  // Replace what is painted over the cluster. Takes IDs, because that is what
  // every caller has; the indices are resolved in the painter, so a mark on a
  // system this map build does not carry is simply not drawn rather than
  // throwing halfway through a frame.
  view.setMarks = ({ systems = null, route = [], rings = [] } = {}) => {
    view.marks = {
      systems: systems instanceof Map ? systems : new Map(systems || []),
      route: Array.isArray(route) ? route : [],
      rings: Array.isArray(rings) ? rings : [],
    };
    view.renderKey();
    view.schedule();
  };

  /* --- interaction --- */
  const canvas = node("canvas");

  const stagePoint = (event) => {
    const box = canvas.getBoundingClientRect();
    return { x: event.clientX - box.left, y: event.clientY - box.top };
  };

  canvas.addEventListener("pointerdown", (event) => {
    if (!starmap || !view.camera) return;
    canvas.setPointerCapture(event.pointerId);
    if (view.dragMode && view.dragMode() === "lasso") {
      canvas.classList.add("lassoing");
      view.lasso = [stagePoint(event)];
      view.schedule();
      return;
    }
    canvas.classList.add("dragging");
    view.cancelFlight();
    view.drag = {
      x: event.clientX, y: event.clientY,
      cx: view.camera.cx, cy: view.camera.cy, moved: 0,
    };
  });

  canvas.addEventListener("pointermove", (event) => {
    if (!starmap || !view.camera) return;
    view.pointer = stagePoint(event);

    if (view.lasso) {
      // Every sample, not one per few pixels: the polygon is closed and tested with a ray cast
      // on release, and a decimated outline is a different shape from the one that was drawn.
      view.lasso.push(view.pointer);
      if (view.hover !== null) { view.hover = null; view.renderTip(); }
      view.schedule();
      return;
    }

    if (view.drag) {
      const dx = event.clientX - view.drag.x;
      const dy = event.clientY - view.drag.y;
      view.drag.moved = Math.max(view.drag.moved, Math.abs(dx) + Math.abs(dy));
      view.camera.cx = view.drag.cx - dx / view.camera.scale;
      view.camera.cy = view.drag.cy - dy / view.camera.scale;
      view.clamp();
      // No hover while dragging: the tooltip would chase the cursor across
      // every star it passed over.
      if (view.hover !== null) { view.hover = null; view.renderTip(); }
      if (view.hoverTile !== null) { view.hoverTile = null; }
      view.schedule();
      return;
    }

    // Tiles, then the view's own markers, then the stars. The order is the
    // z-order: whatever is on top is what the cursor is pointing at, and each
    // one that answers stops the ones below being asked.
    const tile = view.tileAt(view.pointer.x, view.pointer.y);
    if (tile !== view.hoverTile) {
      view.hoverTile = tile;
      view.schedule();
    }
    const over = tile === null && view.overlayAt
      ? view.overlayAt(view.pointer.x, view.pointer.y) : null;
    if (over !== view.overlayHover) {
      view.overlayHover = over;
      view.schedule();
    }
    const hit = tile !== null || over !== null
      ? null : view.hitTest(view.pointer.x, view.pointer.y);
    if (hit !== view.hover) {
      view.hover = hit;
      view.schedule();
    }
    view.renderTip();
  });

  const endDrag = (event) => {
    if (view.lasso) {
      const points = view.lasso;
      view.lasso = null;
      canvas.classList.remove("lassoing");
      try { canvas.releasePointerCapture(event.pointerId); } catch (error) { /* gone */ }
      // A lasso that is really a click is a click. Without this, every pick on a painting view
      // would be a one-point polygon enclosing nothing and the tab would feel dead.
      if (points.length > 2 && view.onLasso) view.onLasso(points);
      else if (view.onPick) {
        const hit = view.hitTest(points[0].x, points[0].y);
        view.setPinned(hit);
        view.renderPin();
        view.onPick(mapSystemAt(hit));
      }
      view.draw();
      return;
    }
    if (!view.drag) return;
    const wasClick = view.drag.moved <= MAP_CLICK_SLOP_PX;
    view.drag = null;
    canvas.classList.remove("dragging");
    try { canvas.releasePointerCapture(event.pointerId); } catch (error) { /* gone */ }
    if (!wasClick) return;
    const box = canvas.getBoundingClientRect();
    /* A tile is a door. Clicking one flies the camera into the region rather
       than opening a card about it, because "show me inside" is what you clicked
       it for -- and a card would be the wrong answer twice, since the tooltip
       already carried everything a card could hold. */
    const tile = view.tileAt(event.clientX - box.left, event.clientY - box.top);
    if (tile !== null) { view.toRegion(tile); return; }
    // The view's own marker under the cursor takes the click whole: picking a
    // fleet is not also a pin on the star it happens to be drawn beside.
    const over = view.overlayAt
      ? view.overlayAt(event.clientX - box.left, event.clientY - box.top) : null;
    if (over !== null) {
      if (view.onOverlayPick) view.onOverlayPick(over);
      return;
    }
    const hit = view.hitTest(event.clientX - box.left, event.clientY - box.top);
    // Clicking empty space unpins, which is the only way to dismiss the card
    // without aiming at its close button.
    view.setPinned(hit);
    view.renderPin();
    view.draw();
    if (view.onPick) view.onPick(mapSystemAt(hit));
  };

  canvas.addEventListener("pointerup", endDrag);
  canvas.addEventListener("pointercancel", endDrag);

  canvas.addEventListener("pointerleave", () => {
    view.pointer = null;
    if (view.hover !== null) { view.hover = null; view.schedule(); }
    if (view.overlayHover !== null) { view.overlayHover = null; view.schedule(); }
    if (view.hoverTile !== null) { view.hoverTile = null; view.schedule(); }
    view.renderTip();
  });

  // Zoom about the cursor rather than about the centre: zooming towards what
  // you are looking at is the whole gesture, and a centre-anchored zoom means
  // chasing the thing you wanted with a drag after every notch.
  canvas.addEventListener("wheel", (event) => {
    if (!starmap || !view.camera) return;
    event.preventDefault();
    // A hand on the wheel outranks a flight in progress. Letting the two drive
    // the camera at once is how a zoom ends up somewhere neither asked for.
    view.cancelFlight();
    const box = canvas.getBoundingClientRect();
    const px = event.clientX - box.left;
    const py = event.clientY - box.top;
    const [gridX, gridY] = view.toGrid(px, py);
    const factor = Math.exp(-event.deltaY * 0.0016);
    const next = Math.min(MAP_MAX_SCALE, Math.max(view.minScale(), view.camera.scale * factor));
    if (next === view.camera.scale) return;
    view.camera.scale = next;
    // Put the grid point that was under the cursor back under the cursor.
    view.camera.cx = gridX - (px - view.stageSize.width / 2) / next;
    view.camera.cy = gridY - (py - view.stageSize.height / 2) / next;
    view.clamp();
    view.schedule();
    view.renderTip();
  }, { passive: false });

  // A resize changes the fit scale and the clamp, so the view has to be re-read
  // rather than merely repainted. ResizeObserver rather than window.resize
  // because the stage also changes height when the bar above it rewraps.
  if (typeof ResizeObserver === "function") {
    new ResizeObserver(() => {
      if (!view.active()) return;
      view.measure();
      // The tiles were relaxed against a fit scale this resize has changed, so
      // the layout is dropped rather than stretched. Dropping it is cheap --
      // seventy boxes converge in well under a frame -- and stretching it would
      // reintroduce exactly the overlaps it was run to remove.
      resetMapTileLayout();
      if (!view.camera) { view.fit(); } else {
        view.camera.scale = Math.max(view.minScale(), view.camera.scale);
        view.clamp();
      }
      view.schedule();
    }).observe(node("stage"));
  }

  // The stage has no size while its tab is hidden, so a view cannot measure
  // itself until it is on screen. Arriving is also where the first fit happens,
  // which is what makes the first look at either map the whole cluster.
  view.arrive = () => {
    view.measure();
    if (!view.camera) view.fit();
    view.schedule();
  };

  return view;
}

/* The two lines a bar says about the overlays this file polls: how old the
   traffic snapshot is, and how many systems are fighting. The fights count is
   live rather than snapshot-aged, so it carries no age -- and zero fights and no
   conflict read are worded apart, because one is a quiet cluster and the other is
   a panel that does not know. */
export function mapTrafficStatus({ fights = false } = {}) {
  const snapshot = !mapTraffic
    ? '<span class="snap">reading</span>'
    : mapTraffic.available
      ? '<span class="snap' + (mapTraffic.stale ? " old" : "") + '">snapshot ' +
        relative(-mapTraffic.ageMs) + " &middot; " + mapTraffic.systemsWithTraffic +
        " systems with pilots</span>"
      : '<span class="snap old">no population snapshot</span>';
  if (!fights || !mapConflicts) return snapshot;
  return snapshot + (mapConflicts.available
    ? '<span class="snap">' + mapConflictsBySystem.size + " system" +
      (mapConflictsBySystem.size === 1 ? "" : "s") + " fighting</span>"
    : '<span class="snap old">no conflict read</span>');
}

// Why the traffic overlay is empty, when the snapshot said. Null when it is not.
export function mapTrafficProblem() {
  return mapTraffic && !mapTraffic.available && mapTraffic.message ? mapTraffic.message : null;
}

// Whether names.json was loaded when map.json was built, for the alert.
export const starmapNamed = () => Boolean(starmap && starmap.namesLoaded);
