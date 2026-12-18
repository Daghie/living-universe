"use strict";
const path = require("path");
const authority = require(path.join(__dirname, "empireTerritoryAuthority.json"));
const securityBands = require(path.join(__dirname, "../../securityBands"));
const reach = require(path.join(__dirname, "territoryReach"));
const authoredMap = require(path.join(__dirname, "authoredMap"));
const ownership = new Map(authority.systems.map(([id, factionID, regionID]) => [id, { factionID, regionID }]));
const cached = new WeakMap();

// ---- the hand-authored overlay ----
//
// `empireTerritoryAuthority.json` is an audit, not an opinion. It is derived from CCP's build
// 3396210 export, it carries SHA-256 hashes of its inputs, and its stated rule is that an unknown
// system is outside empire territory until its data is reviewed. Hand-authoring over it is what
// this module was built to prevent, so the overlay is a separate revisioned document sitting
// *beside* the generated file and is never an edit inside it -- `tools/build-empire-territory.js`
// would overwrite that on the next regeneration, and the audit would stop being one.
//
// Two rules keep the overlay honest, and both are enforced right here rather than downstream:
//
// **A claim covers highsec or it covers nothing.** `permits()` is `highsec && owner === faction`,
// so a lowsec claim would be accepted by this function and then do nothing three modules away --
// a hand-drawn table that reads as working and changes not one route. Whether authored claims may
// ever cover lowsec is a decision with route planning, mission travel, freight and manufacturer
// research standing behind it. Until somebody takes it, the overlay stops at the band.
//
// **The region has to match.** A row only counts when its recorded regionID is the system's, for
// the generated table and the authored one alike. An overlay that dropped the pairing would be
// silently inert, which is the same failure wearing different clothes.
//
// Loaded on first use rather than at require, for the reason authoredMap defers its own: this
// module is on lu-monitor's require path, and the Author tab is where a broken document gets
// fixed. A module that threw on require would take the editor down with the document.
// The overlay is module state because `owner()` is: it takes one system and answers from a table,
// and all four of its callers ask it that way. Naming a document here is how a case covers a claim
// without writing a file into the tree for the next case to find; called with nothing it re-reads
// the real one, which is also how a case puts the tree back.
// The revision travels with the claims rather than being read back off the file, because the two
// can differ -- a test names a document, the file on disk says something else -- and an audit
// reporting a revision the claims beside it did not come from is worse than reporting none.
let overlay = null;
function loadAuthoredOverlay(document = null) {
  const source = document || authoredMap.document;
  overlay = { revision: source?.revision || 0,
    claims: new Map(authoredMap.territoryClaims(source).map(row => [row.systemID, row])) };
  return overlay;
}
function loaded() {
  return overlay || loadAuthoredOverlay();
}
function claims() {
  return loaded().claims;
}
function owner(system) {
  const id = Number(system?.solarSystemID);
  const claim = claims().get(id);
  if (claim && claim.regionID === Number(system.regionID) && highsec(system)) return claim.factionID;
  const row = ownership.get(id);
  return row && row.regionID === Number(system.regionID) ? row.factionID : 0;
}
function highsec(system) {
  return system != null && securityBands.isHighsecSecurityStatus(system.security);
}

/**
 * Every authored claim this world admitted and every one it refused, with the reason.
 *
 * The completion check for the territory overlay is that it is auditable: a hand-drawn ownership
 * table whose rows half fail is a table that reads as working, exactly as the corridor layer's
 * does. So each admitted row also says what it *did* -- added a system the audit left ownerless,
 * confirmed one it already agreed about, or reassigned one it gave to somebody else. A reassigned
 * claim is the loud one, because that is the overlay overruling a reviewed derivation.
 *
 * Called with no document it audits **the overlay actually in force**, not the file. Those are
 * the same thing in the server and deliberately are not in a test, and an audit that could
 * describe a drawing other than the one `owner()` is applying would be worth less than none.
 */
function authoredAudit(world, document = null) {
  const systems = new Map(world.getSolarSystems().map(s => [Number(s.solarSystemID), s]));
  const admitted = [], rejected = [];
  const drawn = document ? authoredMap.territoryClaims(document) : [...claims().values()];
  for (const claim of drawn) {
    const system = systems.get(claim.systemID);
    const audited = ownership.get(claim.systemID);
    const row = { ...claim,
      worldRegionID: system ? Number(system.regionID) : null,
      security: system ? Number(system.security) : null,
      auditedFactionID: system && audited && audited.regionID === Number(system.regionID)
        ? audited.factionID : 0 };
    if (!system) { rejected.push({ ...row, reason: "unknown-system" }); continue; }
    if (Number(system.regionID) !== claim.regionID) { rejected.push({ ...row, reason: "region-mismatch" }); continue; }
    if (!highsec(system)) { rejected.push({ ...row, reason: "not-highsec" }); continue; }
    admitted.push({ ...row, effect: !row.auditedFactionID ? "added"
      : row.auditedFactionID === claim.factionID ? "confirmed" : "reassigned" });
  }
  return { schema: authoredMap.SCHEMA, revision: document ? document.revision || 0 : loaded().revision,
    drawnCount: admitted.length + rejected.length, admitted, rejected,
    admittedByEffect: admitted.reduce((acc, r) => ({ ...acc, [r.effect]: (acc[r.effect] || 0) + 1 }), {}),
    rejectedByReason: rejected.reduce((acc, r) => ({ ...acc, [r.reason]: (acc[r.reason] || 0) + 1 }), {}) };
}
function createAuthority(world) {
  const systems = new Map(world.getSolarSystems().map(s => [Number(s.solarSystemID), s]));
  const raw = new Map([...systems.keys()].map(id => [id,
    new Set(world.getStargatesForSystem(id).map(g => Number(g.destinationSolarSystemID)))]));
  const graph = new Map([...raw].map(([id, neighbors]) => [id, [...neighbors]
    .filter(n => systems.has(n) && raw.get(n)?.has(id)).sort((a, b) => a - b)]));
  const permits = (factionID, id) => highsec(systems.get(Number(id))) &&
    owner(systems.get(Number(id))) === Number(factionID) && Number(factionID) > 0;
  // Every system within `radius` jumps of `start` that the faction may traverse,
  // each mapped to the route out to it. The start is checked too: a faction does
  // not reach out of a system it has no claim on.
  function area(factionID, start, radius, allowed = null) {
    if (!permits(factionID, start) || (allowed && !allowed.has(start))) return new Map();
    return reach.paths(reach.reach(graph, [start],
      id => permits(factionID, id) && (!allowed || allowed.has(id)), radius));
  }
  function allows(factionID, route) {
    const ids = route?.systemIDs || [route?.systemID];
    const stationTransfer = require("./livingStationTransfer").isStationTransferSpec(route);
    return Boolean(Array.isArray(ids) && ids.length &&
      (route?.typedEdges == null || (Array.isArray(route.typedEdges) && route.typedEdges.every(e => e?.kind === "stargate"))) &&
      ids.every((id, i) => permits(factionID, id) &&
        (!i || stationTransfer || graph.get(Number(ids[i - 1]))?.includes(Number(id)))));
  }
  let authored = null;
  return { graph, permits, area, allows,
    // Computed on the first ask rather than per authority: a world build asks once, for the audit,
    // and every other consumer of this object never asks at all.
    authoredTerritory: () => (authored ||= authoredAudit(world)),
    systems: factionID => [...systems.keys()].filter(id => permits(factionID, id)),
    border: (factionID, id) => (graph.get(id) || []).some(n => !permits(factionID, n)) };
}
function forWorld(world) {
  if (!cached.has(world)) cached.set(world, createAuthority(world));
  return cached.get(world);
}
module.exports = { owner, highsec, createAuthority, forWorld, authoredAudit,
  // The generated table's own revision, unchanged. The overlay carries a second one rather than
  // moving this: `empireTerritoryRevision` is what saved policies are pinned to, and bumping it
  // because somebody saved a drawing would invalidate every plan on disk to say something the
  // audit beside it already says. Authored geography reaches a world through ResetNPCWorld.
  revision: authority.revision, loadAuthoredOverlay };
Object.defineProperty(module.exports, "authoredRevision",
  { enumerable: true, get: () => authoredMap.revision });
