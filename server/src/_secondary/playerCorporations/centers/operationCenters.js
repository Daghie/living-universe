"use strict";

// Operation centers (step 1; 2026-11-12): the stations a corp works
// from. The HQ is always a center; the CEO may add any station where the corp
// has an office, give it roles (mining base, combat staging, ...), a radius in
// jumps, a number of guards, and may decommission it. Combat and mining hull
// classes also get a security floor the CEO can move. Stored per corp in the
// planning table at /centers/<corpID>. Nothing reads centers yet: later steps
// send members and jobs to them.

const { usable: placeUsable, offersRole, structureLoss: placeLoss, isReinforced } = require("../places");

const ROLES = Object.freeze(["mining", "combat", "manufacturing", "research", "refining", "trade", "miningLogistics", "combatLogistics"]);
const HQ_KEY = "hq";
const DEFAULT_RADIUS = 1;
const MAX_RADIUS = 5;
const MAX_GUARDS = 20;
const HULL_CLASSES = Object.freeze({
  combat: Object.freeze(["frigate", "destroyer", "cruiser", "battlecruiser", "battleship"]),
  mining: Object.freeze(["mining_frigate", "barge", "exhumer", "industrial_command"]),
});
// The lowest shown security a hull class rats or mines in by default.
const DEFAULT_FLOORS = Object.freeze({
  combat: Object.freeze({ frigate: 0.5, destroyer: 0.3, cruiser: 0.1, battlecruiser: -0.3, battleship: -1.0 }),
  mining: Object.freeze({ mining_frigate: 0.7, barge: 0.0, exhumer: -0.3, industrial_command: 0.0 }),
});
// Player structures S2: the roles that need a service online in a structure,
// and the word the CEO notice and the window use for each. typeID of the
// notice is the structure ID times ten plus the role's number.
const SERVICE_ROLES = Object.freeze(["manufacturing", "research", "refining"]);
const SERVICE_WORDS = Object.freeze({ manufacturing: "manufacturing", research: "research", refining: "reprocessing" });
const MIN_FLOOR = -1.0;
const MAX_FLOOR = 1.0;
// Pilot distribution (owner Q1-Q8, 5 Dec): mode "auto" (today) or "even"; a
// per-center per-role minimum, kept in both modes.
const DISTRIBUTION_MODES = Object.freeze(["auto", "even"]);
const MAX_CENTER_MINIMUM = 999;
// The card's field word per role (Q6: a minimum field for every role a center
// has), and the owner's short descriptions (the window draws them as sent).
const FIELD_WORDS = Object.freeze({
  mining: "Miners", combat: "Combat", manufacturing: "Manufacturing", research: "Research", refining: "Refining", trade: "Trade",
  miningLogistics: "Mining Logistics", combatLogistics: "Combat Supply Hauler",
});
const DISTRIBUTION_HINTS = Object.freeze({
  auto: "Off: each pilot takes the lowest-security base its hull survives in (today). Default: off.",
  even: "Each base with the role gets the same number of miners and combat pilots.",
  minimum: "At least this many stay here; the rest follow the split. 0 = no minimum.",
});
// Owner Q-CEN6=A (5 Dec) + C1c wording (7 Dec) + item 87 A2 (coord final 87-B):
// placement moves miners and combat pilots, the Mining/Combat Logistics minimum
// says how many logistics pilots a center keeps (placement.js LOGISTICS_TRACKS),
// and the manufacturing/research minima move builders. The other two roles
// (refining, trade) keep their field and a hint saying their number is not used.
const PLACING_ROLES = Object.freeze(["mining", "combat", "miningLogistics", "combatLogistics"]);
const BUILDER_ROLES = Object.freeze(["manufacturing", "research"]);
const NOT_PLACING_HINT = "not used for placement yet.";
const BUILDER_HINT = "Builders move here to meet this minimum.";

const ROLE_WORDS = Object.freeze({
  mining: "Mining base",
  combat: "Combat staging",
  manufacturing: "Manufacturing",
  research: "Research",
  refining: "Refining",
  trade: "Trade hub",
  miningLogistics: "Mining Logistics center",
  combatLogistics: "Combat Supply Hauler center",
});

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

// A number, or a string of one; anything else (blank, true, false) is NaN so
// it is refused rather than read as 0 or 1.
function wholeNumber(value) {
  if (typeof value === "number") return value;
  if (typeof value === "string" && value.trim() !== "") return Number(value);
  return NaN;
}

// The security the client shows. This is the client's display rounding: a
// system under 0.05 but above 0 shows as 0.1, everything else rounds to one
// decimal, halves away from zero (0.45 -> 0.5, -0.05 -> -0.1). Every floor
// test uses this, never the raw value. NaN stays NaN.
function shownSecurity(raw) {
  const value = Number(raw);
  if (Number.isNaN(value)) return NaN;
  if (value > 0 && value < 0.05) return 0.1;
  const scaled = Math.abs(value) * 10;
  // The epsilon keeps 0.45 (stored as 0.4499999...) rounding up.
  const rounded = Math.floor(scaled + 0.5 + 1e-9) / 10;
  const shown = value < 0 ? -rounded : rounded;
  return shown === 0 ? 0 : shown;
}

function uniqueRoles(list) {
  if (!Array.isArray(list)) return [];
  return ROLES.filter((role) => list.includes(role));
}

// A floor is one decimal between -1.0 and 1.0; null when it is not.
function cleanFloor(value) {
  const numeric = typeof value === "number" ? value : NaN;
  if (!Number.isFinite(numeric) || numeric < MIN_FLOOR || numeric > MAX_FLOOR) return null;
  const tenths = Math.round(numeric * 10);
  return Math.abs(numeric * 10 - tenths) < 1e-9 ? tenths / 10 : null;
}

function defaultFloors() {
  return {
    combat: { ...DEFAULT_FLOORS.combat },
    mining: { ...DEFAULT_FLOORS.mining },
  };
}

function serviceRoles(list) {
  return Array.isArray(list) ? SERVICE_ROLES.filter((role) => list.includes(role)) : [];
}

function clampEntry(entry) {
  const radius = entry && entry.radius !== null && entry.radius !== undefined ? Number(entry.radius) : NaN;
  const guards = entry && entry.guards !== null && entry.guards !== undefined ? Number(entry.guards) : NaN;
  const offered = serviceRoles(entry && entry.offered);
  const offline = serviceRoles(entry && entry.offline);
  return {
    roles: uniqueRoles(entry && entry.roles),
    radius: Number.isInteger(radius) && radius >= 0 && radius <= MAX_RADIUS ? radius : DEFAULT_RADIUS,
    guards: Number.isInteger(guards) && guards >= 0 && guards <= MAX_GUARDS ? guards : 0,
    decommissioned: Boolean(entry && entry.decommissioned === true),
    // Player structures S2, kept only when set: the industry roles the
    // structure was last seen offering, and those it stopped offering (the CEO
    // notice stays while a role is in `offline`).
    ...(offered.length ? { offered } : {}),
    ...(offline.length ? { offline } : {}),
  };
}

function defaultHq() {
  return { roles: [...ROLES], radius: DEFAULT_RADIUS, guards: 0, decommissioned: false };
}

function clampFloors(stored) {
  const floors = defaultFloors();
  for (const kind of Object.keys(HULL_CLASSES)) {
    const row = stored && stored[kind] && typeof stored[kind] === "object" ? stored[kind] : {};
    for (const hullClass of HULL_CLASSES[kind]) {
      const clean = cleanFloor(row[hullClass]);
      if (clean !== null) floors[kind][hullClass] = clean;
    }
  }
  return floors;
}

// The stored distribution, clamped: mode auto|even, overrides keyed by center
// key, whole minima 0..999 (0 is dropped). A row without the field reads auto
// with no minimums, as every row did before the field existed.
function clampDistribution(record) {
  const mode = record && record.mode === "even" ? "even" : "auto";
  const overrides = {};
  const stored = record && record.overrides && typeof record.overrides === "object" ? record.overrides : {};
  for (const key of Object.keys(stored)) {
    const centerKey = key === HQ_KEY ? key : (toPositiveInt(key, 0) ? String(toPositiveInt(key, 0)) : "");
    const row = stored[key];
    if (!centerKey || !row || typeof row !== "object") continue;
    const clean = {};
    for (const role of ROLES) {
      const value = wholeNumber(row[role]);
      if (Number.isInteger(value) && value > 0 && value <= MAX_CENTER_MINIMUM) clean[role] = value;
    }
    if (Object.keys(clean).length) overrides[centerKey] = clean;
  }
  return { mode, overrides };
}

function copyDistribution(distribution) {
  const clean = clampDistribution(distribution);
  const overrides = {};
  for (const key of Object.keys(clean.overrides)) overrides[key] = { ...clean.overrides[key] };
  return { mode: clean.mode, overrides };
}

// What is stored (or nothing) as the working record: { centers, floors, distribution }.
function clamp(record) {
  if (!record || typeof record !== "object") {
    return { centers: { [HQ_KEY]: defaultHq() }, floors: defaultFloors(), distribution: clampDistribution(null) };
  }
  const centers = {};
  const stored = record.centers && typeof record.centers === "object" ? record.centers : {};
  for (const key of Object.keys(stored)) {
    if (key !== HQ_KEY && !toPositiveInt(key, 0)) continue;
    centers[key === HQ_KEY ? key : String(toPositiveInt(key, 0))] = clampEntry(stored[key]);
  }
  if (!centers[HQ_KEY]) centers[HQ_KEY] = defaultHq();
  return { centers, floors: clampFloors(record.floors), distribution: clampDistribution(record.distribution) };
}

function copyCenters(centers) {
  const out = {};
  for (const key of Object.keys(centers)) {
    const entry = centers[key];
    out[key] = { ...entry, roles: [...entry.roles], ...(entry.offered ? { offered: [...entry.offered] } : {}), ...(entry.offline ? { offline: [...entry.offline] } : {}) };
  }
  return out;
}

// "Mining base and combat staging": the first word capitalised, the rest not.
function roleList(roles) {
  const words = roles.map((role, index) => (index === 0 ? ROLE_WORDS[role] : ROLE_WORDS[role].toLowerCase()));
  if (words.length <= 1) return words.join("");
  return `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}

function createOperationCenters(deps = {}) {
  const { getCorporationRecord, getCorporationOffices, getStationByID, getSolarSystem } = deps;
  if (typeof getCorporationRecord !== "function") throw new TypeError("createOperationCenters requires getCorporationRecord");
  if (typeof getCorporationOffices !== "function") throw new TypeError("createOperationCenters requires getCorporationOffices");
  if (typeof getStationByID !== "function") throw new TypeError("createOperationCenters requires getStationByID");
  if (typeof getSolarSystem !== "function") throw new TypeError("createOperationCenters requires getSolarSystem");
  const jumps = typeof deps.jumps === "function" ? deps.jumps : () => NaN;
  const repo = deps.repo || null;
  const table = deps.table || "playerCorpPlanning";
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const log = deps.log || null;
  const cache = new Map();

  function corporationOf(corpID) {
    try {
      return corpID ? getCorporationRecord(corpID) || null : null;
    } catch (_) {
      return null;
    }
  }

  function officesOf(corpID) {
    try {
      return (getCorporationOffices(corpID) || []).filter((office) => office && toPositiveInt(office.stationID, 0));
    } catch (_) {
      return [];
    }
  }

  // The same test as playerCorpHome.activeOfficeAt: an impounded office counts
  // as none.
  function activeOfficeAt(corpID, stationID) {
    if (!corpID || !stationID) return null;
    return officesOf(corpID).find((office) => toPositiveInt(office.stationID, 0) === stationID && office.impounded !== true) || null;
  }

  function stationOf(stationID) {
    try {
      return stationID ? getStationByID(stationID) || null : null;
    } catch (_) {
      return null;
    }
  }

  function systemOf(systemID) {
    try {
      return systemID ? getSolarSystem(systemID) || null : null;
    } catch (_) {
      return null;
    }
  }

  // A structure that is not a usable place (destroyed, anchoring, offices
  // offline, ...). A station, or a place we cannot tell, is never unusable.
  function unusableStructure(station) {
    return Boolean(station && station.isStructure === true && !placeUsable(station));
  }

  function stationNameOf(station, stationID) {
    return String((station && (station.stationName || station.itemName)) || (stationID ? `station ${stationID}` : "HQ"));
  }

  // { value, readable }: an unreadable row is not cached, so the next call
  // reads it again, and set() refuses to write over it.
  function load(corpID) {
    if (cache.has(corpID)) return { value: cache.get(corpID), readable: true };
    let value = clamp(null);
    if (repo && corpID) {
      try {
        const result = repo.read(table, `/centers/${corpID}`);
        if (result && result.success && result.data) value = clamp(result.data);
      } catch (error) {
        if (log) log.warn(`[centers] record unreadable corp=${corpID}: ${error.message}`);
        return { value, readable: false };
      }
    }
    cache.set(corpID, value);
    return { value, readable: true };
  }

  // A copy of the record with an entry at the current HQ station folded into
  // "hq" (the HQ moved onto a center): roles joined, the larger radius and
  // guards kept.
  function working(corpID, hqStationID) {
    const loaded = load(corpID);
    const centers = copyCenters(loaded.value.centers);
    const distribution = copyDistribution(loaded.value.distribution);
    const key = hqStationID ? String(hqStationID) : "";
    if (key && centers[key]) {
      const hq = centers[HQ_KEY];
      const other = centers[key];
      hq.roles = ROLES.filter((role) => hq.roles.includes(role) || other.roles.includes(role));
      hq.radius = Math.max(hq.radius, other.radius);
      hq.guards = Math.max(hq.guards, other.guards);
      delete centers[key];
      // The center moved onto the HQ keeps its minimums: the larger of the
      // two per role, under the HQ key.
      const moved = distribution.overrides[key];
      if (moved) {
        const hqRow = { ...(distribution.overrides[HQ_KEY] || {}) };
        for (const role of Object.keys(moved)) hqRow[role] = Math.max(Number(hqRow[role]) || 0, moved[role]);
        distribution.overrides[HQ_KEY] = hqRow;
        delete distribution.overrides[key];
      }
    }
    return { readable: loaded.readable, centers, floors: clampFloors(loaded.value.floors), distribution };
  }

  // The card's pilot-distribution block for one center: the stored minimum
  // per role, a field for every role the center has on (Q6), the server-sent
  // hint that goes beside each field (the minimum rule, the builder wording
  // for manufacturing/research, or "not used for placement yet" for the two
  // roles placement does not move), and the stored minima the center ignores
  // (Q5: the role is off or the center is not usable, but the number is kept).
  function centerDistribution(key, entry, distribution, unusable) {
    const stored = (distribution && distribution.overrides && distribution.overrides[key]) || {};
    const minimums = {};
    const fields = [];
    const ignored = [];
    for (const role of ROLES) {
      const value = Math.trunc(Number(stored[role]) || 0);
      if (value > 0) minimums[role] = value;
      const on = entry.roles.includes(role);
      if (on) {
        const hint = PLACING_ROLES.includes(role) ? DISTRIBUTION_HINTS.minimum
          : BUILDER_ROLES.includes(role) ? BUILDER_HINT : NOT_PLACING_HINT;
        fields.push([role, `${FIELD_WORDS[role]} here`, hint]);
      }
      if (value > 0 && (!on || unusable)) {
        ignored.push(`${ROLE_WORDS[role]}: ${value} kept; ${on ? "the center is not usable" : "the role is off"}, so it is ignored.`);
      }
    }
    return { minimums, fields, ignored, hint: DISTRIBUTION_HINTS.minimum };
  }

  function buildCenter(corpID, key, entry, stationID, distribution) {
    const { solarSystemID, stationName, systemName, security, isStructure } = placeOf(stationID);
    const office = activeOfficeAt(corpID, stationID);
    const place = stationOf(stationID);
    const unusable = unusableStructure(place);
    // Player structures S2: which industry roles the structure's services
    // offer, so industryHubs can leave out a structure that does not.
    const structure = Boolean(place && place.isStructure === true);
    const offers = structure ? Object.fromEntries(SERVICE_ROLES.map((role) => [role, offersRole(place, role)])) : null;
    const lost = !office || unusable;
    // Player structures S3: destroyed or unanchored ("Destroyed" / "Unanchored"
    // on the card), and under attack (an unsafe base while it lasts).
    const loss = structure ? placeLoss(place) : null;
    const reinforced = structure && !lost && isReinforced(place);
    const serviceOffline = structure && !lost && !entry.decommissioned ? SERVICE_ROLES.filter((role) => entry.roles.includes(role) && !offers[role]) : [];
    return {
      key,
      stationID,
      isHQ: key === HQ_KEY,
      stationName,
      isStructure,
      solarSystemID,
      systemName,
      security,
      roles: [...entry.roles],
      radius: entry.radius,
      guards: entry.guards,
      decommissioned: entry.decommissioned,
      officeID: office ? toPositiveInt(office.officeID, 0) || null : null,
      // An office in a structure that is not usable counts as lost, the same
      // path as a lost office (full loss handling is S3).
      lost,
      distribution: centerDistribution(key, entry, distribution, lost || entry.decommissioned || Boolean(reinforced)),
      ...(unusable ? { unusable: true } : {}),
      ...(loss ? { structureLoss: loss } : {}),
      ...(reinforced ? { reinforced: true } : {}),
      ...(structure ? { services: { ...(place.services || {}) }, offers } : {}),
      ...(serviceOffline.length ? { serviceOffline } : {}),
    };
  }

  function listCenters(corpID, corporation, centers, distribution) {
    const hqStationID = toPositiveInt(corporation && corporation.stationID, 0);
    const list = [];
    if (hqStationID) list.push(buildCenter(corpID, HQ_KEY, centers[HQ_KEY], hqStationID, distribution));
    for (const key of Object.keys(centers)) {
      if (key === HQ_KEY) continue;
      list.push(buildCenter(corpID, key, centers[key], toPositiveInt(key, 0), distribution));
    }
    return list.sort((a, b) => (a.isHQ === b.isHQ ? a.stationName.localeCompare(b.stationName) : a.isHQ ? -1 : 1));
  }

  // { hqStationID, centers: [Center], floors }: copies, never the cache. The
  // HQ entry is resolved to the corp's current HQ station every call.
  function of(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    const corporation = corporationOf(corpID);
    const hqStationID = toPositiveInt(corporation && corporation.stationID, 0);
    const view = working(corpID, hqStationID);
    const distribution = copyDistribution(view.distribution);
    // The window draws what the server sends (the client file is capped; see
    // corpWindow.py's size tripwire): the switch state and its description.
    distribution.even = distribution.mode === "even";
    distribution.hint = DISTRIBUTION_HINTS[distribution.mode];
    return { hqStationID, centers: listCenters(corpID, corporation, view.centers, view.distribution), floors: view.floors, distribution };
  }

  // Centers with the role, an active office, not decommissioned. When none
  // qualify this is [] and the caller falls back to the HQ itself.
  function centersFor(corporationID, role) {
    return of(corporationID).centers.filter((center) => center.roles.includes(role) && !center.lost && !center.decommissioned);
  }

  // The HQ center, or null when the corp has no HQ station.
  function hq(corporationID) {
    return of(corporationID).centers.find((center) => center.isHQ) || null;
  }

  // The corp's active office nearest to a system, in jumps. Looks at every
  // active office, not only centers, but skips decommissioned centers. Ties go
  // to the HQ, then the lower station ID. Not cached: offices change.
  function closestOffice(corporationID, systemID) {
    const corpID = toPositiveInt(corporationID, 0);
    const fromSystemID = toPositiveInt(systemID, 0);
    const corporation = corporationOf(corpID);
    const hqStationID = toPositiveInt(corporation && corporation.stationID, 0);
    const view = working(corpID, hqStationID);
    const seen = new Set();
    const candidates = [];
    for (const office of officesOf(corpID)) {
      const stationID = toPositiveInt(office.stationID, 0);
      if (office.impounded === true || seen.has(stationID)) continue;
      if (stationID !== hqStationID && view.centers[String(stationID)] && view.centers[String(stationID)].decommissioned) continue;
      const station = stationOf(stationID);
      const solarSystemID = toPositiveInt(station && station.solarSystemID, 0);
      if (!solarSystemID || unusableStructure(station)) continue;
      seen.add(stationID);
      let distance = NaN;
      try {
        distance = Number(jumps(fromSystemID, solarSystemID));
      } catch (_) {
        distance = NaN;
      }
      candidates.push({
        stationID,
        officeID: toPositiveInt(office.officeID, 0),
        solarSystemID,
        jumps: distance,
        isHQ: stationID === hqStationID,
      });
    }
    const reachable = candidates.filter((entry) => Number.isFinite(entry.jumps));
    const pick = (entry) => (entry ? { ...entry, jumps: Number.isFinite(entry.jumps) ? entry.jumps : null } : null);
    if (!reachable.length) return pick(candidates.find((entry) => entry.isHQ) || null);
    reachable.sort((a, b) => a.jumps - b.jumps || (a.isHQ === b.isHQ ? 0 : a.isHQ ? -1 : 1) || a.stationID - b.stationID);
    return pick(reachable[0]);
  }

  // One entry per station where the corp has an active office, for the
  // window's pickers. HQ first, then by name.
  function options(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    const corporation = corporationOf(corpID);
    const hqStationID = toPositiveInt(corporation && corporation.stationID, 0);
    const seen = new Set();
    const out = [];
    for (const office of officesOf(corpID)) {
      const stationID = toPositiveInt(office.stationID, 0);
      if (office.impounded === true || seen.has(stationID)) continue;
      seen.add(stationID);
      const station = stationOf(stationID);
      if (unusableStructure(station)) continue;
      const system = systemOf(toPositiveInt(station && station.solarSystemID, 0));
      const security = system ? shownSecurity(system.security) : NaN;
      const name = stationNameOf(station, stationID);
      const shown = Number.isFinite(security) ? ` (${security.toFixed(1)})` : "";
      out.push({ stationID, isHQ: stationID === hqStationID, name, label: stationID === hqStationID ? `HQ - ${name}${shown}` : `${name}${shown}` });
    }
    out.sort((a, b) => (a.isHQ === b.isHQ ? a.name.localeCompare(b.name) : a.isHQ ? -1 : 1));
    return out.map((entry) => ({ stationID: entry.stationID, label: entry.label }));
  }

  // The corp's active office at a station (not impounded):
  // { stationID, solarSystemID, stationName } or null.
  function officeAt(corporationID, stationID) {
    const id = toPositiveInt(stationID, 0);
    if (!activeOfficeAt(toPositiveInt(corporationID, 0), id)) return null;
    const station = stationOf(id);
    if (unusableStructure(station)) return null;
    return {
      stationID: id,
      solarSystemID: toPositiveInt(station && station.solarSystemID, 0),
      stationName: stationNameOf(station, id),
      isStructure: Boolean(station && station.isStructure),
    };
  }

  // Step 8c: { solarSystemID, stationName, systemName, security, isStructure } of any
  // station (also what buildCenter shows of a center's station).
  function placeOf(stationID) {
    const id = toPositiveInt(stationID, 0);
    const station = stationOf(id);
    const solarSystemID = toPositiveInt(station && station.solarSystemID, 0);
    const system = systemOf(solarSystemID);
    const security = system ? shownSecurity(system.security) : NaN;
    return {
      solarSystemID,
      stationName: stationNameOf(station, id),
      systemName: system ? String(system.solarSystemName || system.itemName || solarSystemID) : "",
      security: Number.isFinite(security) ? security : null,
      isStructure: Boolean(station && station.isStructure),
    };
  }

  // One entry per non-HQ center that has roles, is not decommissioned and has
  // lost its office.
  function blockers(corporationID) {
    return of(corporationID).centers
      // A destroyed or unanchored structure has its own notice (structureBlockers).
      .filter((center) => !center.isHQ && center.roles.length && !center.decommissioned && center.lost && !center.structureLoss)
      .map((center) => ({
        code: "CENTER_NO_OFFICE",
        stationID: center.stationID,
        name: center.stationName,
        reason: center.unusable
          ? `${roleList(center.roles)} center ${center.stationName} is not usable (destroyed, not set up, or its docking or office service is offline); it is skipped until it is back.`
          : `${roleList(center.roles)} center ${center.stationName} has no corp office; it is skipped until the office is rented again.`,
      }));
  }

  // Player structures S3: the CEO notices for a structure center that is
  // under attack (CENTER_STRUCTURE_REINFORCED, while it is in 111-114) or
  // lost (CENTER_STRUCTURE_LOST, destroyed or unanchored). typeID is the
  // structure ID, so each is mailed once per episode; the list holds only what
  // holds now, so a notice clears when the structure is back. `sentence`
  // blockers read as "<name> <reason>" in the mail. The station named for the
  // reinforced one is the nearest other usable, standing center (the HQ on a
  // tie): where the placement rules look first for its pilots.
  function structureBlockers(corporationID) {
    const all = of(corporationID).centers.filter((center) => !center.decommissioned);
    const out = [];
    for (const center of all.filter((entry) => entry.isStructure)) {
      const name = center.stationName;
      const base = { stationID: center.stationID, typeID: center.stationID, name, sentence: true };
      if (center.structureLoss === "destroyed") {
        out.push({ ...base, code: "CENTER_STRUCTURE_LOST", reason: "was destroyed. Its goods are in asset safety (you can deliver them after 5 days; eve.js moves them after 20)." });
      } else if (center.structureLoss === "unanchored") {
        out.push({ ...base, code: "CENTER_STRUCTURE_LOST", reason: "was unanchored." });
      } else if (center.reinforced) {
        const distance = (other) => {
          let value = NaN;
          try {
            value = Number(jumps(center.solarSystemID, other.solarSystemID));
          } catch (_) {
            value = NaN;
          }
          return Number.isFinite(value) ? value : Infinity;
        };
        const others = all.filter((other) => other.stationID !== center.stationID && !other.lost && !other.reinforced)
          .sort((a, b) => distance(a) - distance(b) || (a.isHQ === b.isHQ ? a.stationID - b.stationID : a.isHQ ? -1 : 1));
        out.push({ ...base, code: "CENTER_STRUCTURE_REINFORCED", reason: `is under attack (reinforced). Its pilots dock at ${others.length ? others[0].stationName : "the HQ"} until it is safe.` });
      }
    }
    return out;
  }

  // Player structures S2: one notice per (structure, role) when a structure
  // center stops offering a role it offered on the previous refresh, kept
  // while it stays offline and gone when it is back. The state (`offered`,
  // `offline` on the center's record) is updated here, once per refresh, not
  // by readers. A lost or decommissioned center is left as it was.
  function serviceBlockers(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    const loaded = load(corpID);
    if (!loaded.readable) return [];
    const list = of(corpID).centers;
    const stored = copyCenters(loaded.value.centers);
    const out = [];
    let changed = false;
    for (const center of list) {
      const entry = stored[center.key];
      if (!entry || !center.isStructure || !center.offers || center.lost || center.decommissioned) continue;
      const offered = new Set(entry.offered || []);
      const offline = new Set(entry.offline || []);
      for (const role of SERVICE_ROLES) {
        if (!center.roles.includes(role)) {
          offered.delete(role);
          offline.delete(role);
        } else if (center.offers[role]) {
          offered.add(role);
          offline.delete(role);
        } else if (offered.has(role)) {
          offered.delete(role);
          offline.add(role);
        }
      }
      const next = { offered: serviceRoles([...offered]), offline: serviceRoles([...offline]) };
      if (next.offered.join() !== serviceRoles(entry.offered).join() || next.offline.join() !== serviceRoles(entry.offline).join()) {
        delete entry.offered;
        delete entry.offline;
        if (next.offered.length) entry.offered = next.offered;
        if (next.offline.length) entry.offline = next.offline;
        changed = true;
      }
      for (const role of next.offline) {
        const others = list.filter((other) => other.key !== center.key && other.roles.includes(role) && !other.lost && !other.decommissioned &&
          !(other.isStructure && other.offers && other.offers[role] === false))
          .sort((a, b) => (a.isHQ === b.isHQ ? a.stationID - b.stationID : a.isHQ ? -1 : 1));
        const hq = list.find((other) => other.isHQ && other.key !== center.key);
        const hub = others[0] || null;
        const target = hub ? (hub.isHQ ? "the HQ" : hub.stationName) : hq ? "the HQ" : null;
        out.push({
          code: "CENTER_SERVICE_OFFLINE",
          stationID: center.stationID,
          role,
          typeID: center.stationID * 10 + SERVICE_ROLES.indexOf(role) + 1,
          name: center.stationName,
          reason: `the ${SERVICE_WORDS[role]} service is offline. ${target ? `Its jobs move to ${target} until it is back.` : "Its jobs wait there until it is back."}`,
        });
      }
    }
    // A refused write keeps the state in memory (as the batch stations do), so
    // the notice is still given once and not lost until the next restart.
    if (changed && !save(corpID, stored, loaded.value.floors, loaded.value.distribution)) {
      cache.set(corpID, { centers: copyCenters(stored), floors: clampFloors(loaded.value.floors), distribution: copyDistribution(loaded.value.distribution) });
      if (log) log.warn(`[centers] service state not saved corp=${corpID}`);
    }
    return out;
  }

  function save(corpID, centers, floors, distribution) {
    const kept = clampDistribution(distribution);
    if (repo) {
      try {
        const written = repo.write(table, `/centers/${corpID}`, { centers, floors, distribution: kept, updatedAtMs: now() });
        if (written && written.success === false) return false;
      } catch (_) {
        return false;
      }
    }
    cache.set(corpID, { centers: copyCenters(centers), floors: clampFloors(floors), distribution: kept });
    return true;
  }

  // Corp found and the caller is its CEO, and the row is readable (writing
  // over a row we could not read would reset what is not being changed).
  function authorise(request) {
    const corpID = toPositiveInt(request.corporationID, 0);
    const corporation = corporationOf(corpID);
    if (!corporation) return { error: "PLAYER_CORP_NOT_FOUND" };
    if (toPositiveInt(request.characterID, 0) !== toPositiveInt(corporation.ceoID, 0)) return { error: "PLAYER_CORP_NOT_CEO" };
    const hqStationID = toPositiveInt(corporation.stationID, 0);
    const view = working(corpID, hqStationID);
    if (!view.readable) return { error: "PLAYER_CORP_CENTER_NOT_SAVED" };
    return { corpID, corporation, hqStationID, view };
  }

  // Which record key a request's stationID means: 0 or the current HQ station
  // is the HQ entry.
  function keyFor(stationID, hqStationID) {
    return stationID === 0 || (hqStationID && stationID === hqStationID) ? HQ_KEY : String(stationID);
  }

  // CEO only. request: { corporationID, characterID, stationID (0 = HQ),
  // roles?, radius?, guards?, decommissioned? }; a field left out keeps its value.
  function set(request = {}) {
    const auth = authorise(request);
    if (auth.error) return { success: false, errorMsg: auth.error };
    const { corpID, hqStationID, view } = auth;
    const stationID = toPositiveInt(request.stationID, 0);
    const key = keyFor(stationID, hqStationID);
    // A new center needs an office. A center already on record that lost its
    // office can still be changed, so the CEO can decommission it or clear
    // its roles to quiet its blocker.
    const place = key === HQ_KEY ? null : stationOf(stationID);
    if (key !== HQ_KEY && !view.centers[key] && (!activeOfficeAt(corpID, stationID) || unusableStructure(place))) return { success: false, errorMsg: "PLAYER_CORP_CENTER_NO_OFFICE" };
    if (key === HQ_KEY && request.decommissioned === true) return { success: false, errorMsg: "PLAYER_CORP_CENTER_HQ_STAYS" };
    const next = view.centers[key] ? { ...view.centers[key], roles: [...view.centers[key].roles] } : { roles: [], radius: DEFAULT_RADIUS, guards: 0, decommissioned: false };
    if (request.roles !== undefined && request.roles !== null) {
      if (!Array.isArray(request.roles) || request.roles.some((role) => !ROLES.includes(role))) return { success: false, errorMsg: "PLAYER_CORP_CENTER_ROLE_INVALID" };
      const roles = uniqueRoles(request.roles);
      // Trade stays at NPC stations for now: a structure cannot newly take it.
      const structure = key === HQ_KEY ? stationOf(hqStationID) : place;
      if (structure && structure.isStructure === true && roles.includes("trade") && !next.roles.includes("trade")) {
        return { success: false, errorMsg: "PLAYER_CORP_CENTER_TRADE_NPC_ONLY" };
      }
      next.roles = roles;
    }
    if (request.radius !== undefined && request.radius !== null) {
      const radius = wholeNumber(request.radius);
      if (!Number.isInteger(radius) || radius < 0 || radius > MAX_RADIUS) return { success: false, errorMsg: "PLAYER_CORP_CENTER_RADIUS_INVALID" };
      next.radius = radius;
    }
    if (request.guards !== undefined && request.guards !== null) {
      const guards = wholeNumber(request.guards);
      if (!Number.isInteger(guards) || guards < 0 || guards > MAX_GUARDS) return { success: false, errorMsg: "PLAYER_CORP_CENTER_GUARDS_INVALID" };
      next.guards = guards;
    }
    if (request.decommissioned !== undefined && request.decommissioned !== null) next.decommissioned = request.decommissioned === true;
    const centers = { ...view.centers, [key]: next };
    if (!save(corpID, centers, view.floors, view.distribution)) return { success: false, errorMsg: "PLAYER_CORP_CENTER_NOT_SAVED" };
    return { success: true, data: buildCenter(corpID, key, next, key === HQ_KEY ? hqStationID : stationID, view.distribution) };
  }

  // CEO only. request: { corporationID, characterID, kind: "combat" | "mining",
  // hullClass, floor }.
  function setFloor(request = {}) {
    const auth = authorise(request);
    if (auth.error) return { success: false, errorMsg: auth.error };
    const { corpID, view } = auth;
    const kind = String(request.kind || "");
    const hullClass = String(request.hullClass || "");
    if (!Object.prototype.hasOwnProperty.call(HULL_CLASSES, kind) || !HULL_CLASSES[kind].includes(hullClass)) {
      return { success: false, errorMsg: "PLAYER_CORP_FLOOR_CLASS_INVALID" };
    }
    const clean = cleanFloor(wholeNumber(request.floor));
    if (clean === null) return { success: false, errorMsg: "PLAYER_CORP_FLOOR_INVALID" };
    const floors = { combat: { ...view.floors.combat }, mining: { ...view.floors.mining } };
    floors[kind][hullClass] = clean;
    if (!save(corpID, view.centers, floors, view.distribution)) return { success: false, errorMsg: "PLAYER_CORP_CENTER_NOT_SAVED" };
    return { success: true, data: { kind, hullClass, floor: clean } };
  }

  // CEO only. Drops a non-HQ center. It needs no office: a center whose office
  // was lost must still be removable.
  function removeCenter(request = {}) {
    const auth = authorise(request);
    if (auth.error) return { success: false, errorMsg: auth.error };
    const { corpID, hqStationID, view } = auth;
    const stationID = toPositiveInt(request.stationID, 0);
    const key = keyFor(stationID, hqStationID);
    if (key === HQ_KEY) return { success: false, errorMsg: "PLAYER_CORP_CENTER_HQ_STAYS" };
    const centers = { ...view.centers };
    delete centers[key];
    // Q5: removing a center deletes its minimums with it.
    const distribution = copyDistribution(view.distribution);
    delete distribution.overrides[key];
    if (!save(corpID, centers, view.floors, distribution)) return { success: false, errorMsg: "PLAYER_CORP_CENTER_NOT_SAVED" };
    return { success: true, data: { stationID } };
  }

  // CEO only. The pilot distribution (Q1-Q8): request.mode ("auto"|"even")
  // and/or one center minimum { stationID (0 = HQ), role, minimum }. A center
  // whose role is off, or that is lost or decommissioned, keeps its stored
  // number and ignores it (Q5); removeCenter deletes it.
  function setDistribution(request = {}) {
    const auth = authorise(request);
    if (auth.error) return { success: false, errorMsg: auth.error };
    const { corpID, hqStationID, view } = auth;
    const next = copyDistribution(view.distribution);
    const hasMode = request.mode !== undefined && request.mode !== null;
    const hasField = request.stationID !== undefined && request.stationID !== null;
    if (!hasMode && !hasField) return { success: false, errorMsg: "PLAYER_CORP_CENTER_DISTRIBUTION_INVALID" };
    if (hasMode) {
      const mode = String(request.mode);
      if (!DISTRIBUTION_MODES.includes(mode)) return { success: false, errorMsg: "PLAYER_CORP_CENTER_DISTRIBUTION_INVALID" };
      next.mode = mode;
    }
    let field = null;
    if (hasField) {
      const stationID = toPositiveInt(request.stationID, 0);
      const key = keyFor(stationID, hqStationID);
      if (key !== HQ_KEY && !view.centers[key]) return { success: false, errorMsg: "PLAYER_CORP_CENTER_UNKNOWN" };
      const role = String(request.role || "");
      if (!ROLES.includes(role)) return { success: false, errorMsg: "PLAYER_CORP_CENTER_ROLE_INVALID" };
      const minimum = wholeNumber(request.minimum);
      if (!Number.isInteger(minimum) || minimum < 0 || minimum > MAX_CENTER_MINIMUM) {
        return { success: false, errorMsg: "PLAYER_CORP_CENTER_MINIMUM_INVALID" };
      }
      const row = { ...(next.overrides[key] || {}) };
      if (minimum === 0) delete row[role]; else row[role] = minimum;
      if (Object.keys(row).length) next.overrides[key] = row; else delete next.overrides[key];
      field = {
        stationID: key === HQ_KEY ? hqStationID : stationID,
        stationName: buildCenter(corpID, key, view.centers[key], key === HQ_KEY ? hqStationID : stationID, view.distribution).stationName,
        role, minimum,
      };
    }
    if (!save(corpID, view.centers, view.floors, next)) return { success: false, errorMsg: "PLAYER_CORP_CENTER_NOT_SAVED" };
    return { success: true, data: { mode: next.mode, overrides: next.overrides, ...(field ? { field } : {}) } };
  }

  return Object.freeze({ of, centersFor, hq, closestOffice, options, officeAt, placeOf, set, setFloor, removeCenter, setDistribution, blockers, serviceBlockers, structureBlockers });
}

module.exports = {
  createOperationCenters,
  shownSecurity,
  ROLES,
  HQ_KEY,
  DEFAULT_RADIUS,
  MAX_RADIUS,
  MAX_GUARDS,
  HULL_CLASSES,
  DEFAULT_FLOORS,
  DISTRIBUTION_MODES,
  MAX_CENTER_MINIMUM,
};
