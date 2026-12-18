"use strict";

// b29 #580 (B-lite): the trade-war trigger. Design: internal-docs/reviewers/market/DESIGN-b29-580-border-tension-20261120.md.
//
// FIND-580: the real producer of an empire-vs-empire war (pirate-attacker campaign engagements) can never give two
// EMPIRE sides, and none occurred in 27 logs, so no real world ever opened a trade war. This gives the war detection a
// real input without touching combat: a SIGNAL, not a fight. OWNER RULE: LOW-SEC ONLY (no tension in high-sec, EVE lore).
// At the stage's hourly check, a low-sec border gate between two non-friendly empires is "in tension" when both have an
// armed flight at it (in either of its two end systems; see buildBorders). A pair seen in tension at the same gate at two
// checks within 24 hours produces two engagements (at those two times) for detectWars, which then applies today's
// rules unchanged (2 in 24 h = a war, one campaign per faction, 48 h quiet ends it).
//
// The rows are handed to detectWars only (like the test-only proof hook): never written to the conflict state or the
// economy state. The only state is `tension` = { "<a>:<b>:<x>-<y>": lastTensionAtMs } in the trade-war state, at most
// MAX_TENSION_ENTRIES (64) entries (about 12 gates today); entries older than 24 h are dropped.

const ENGAGEMENT = "regional_campaign_engagement";
const WINDOW_MS = 24 * 3_600_000;
const ARMED_ROLES = new Set(["police", "escort", "combat"]);
// Hard bound on the stored tension map (entries are dropped after 24 h; this caps a busy low-sec zone).
const MAX_TENSION_ENTRIES = 64;
// R6 MUST 2: steady presence would open a new war the moment the 7-day campaign ends. After a campaign of a pair closes,
// that pair books no tension rows for this long (the tension itself is still noted), so a pair that never stops
// meeting has a war about every 10 days, not back to back.
const COOLDOWN_MS = 3 * 86_400_000;
// TEST ONLY (source checkout only, _secondary/testOnlyEnv.js): EVEJS_TEST_TRADE_WAR_COOLDOWN_HOURS=1-72 shortens the rest so
// a proof night can see a second war; read once per process.
const COOLDOWN_ENV = "EVEJS_TEST_TRADE_WAR_COOLDOWN_HOURS";
let decidedCooldown = null;
function cooldownMs(options = {}) {
  if (decidedCooldown === null || options.env) {
    const { readTestOnlyEnv, integerIn } = require("../testOnlyEnv");
    const hours = readTestOnlyEnv(COOLDOWN_ENV, { parse: integerIn(1, 72), describe: "a whole number of hours 1-72", ...options }) || 0;
    const value = hours ? hours * 3_600_000 : COOLDOWN_MS;
    if (options.env) return value;
    decidedCooldown = value;
  }
  return decidedCooldown;
}

// OWNER RULE (Q-G4): no border tension in HIGH-SEC (EVE lore). Only low-sec gates count (coordinator ruling 20 Nov):
//   - A "low-sec border gate" is a gate whose BOTH ends are low-sec (0 < security < 0.45, client rounding) and owned by two
//     different, non-friendly empires. Ownership of low-sec systems comes from the territory table (`ownerOf`, static map
//     data; no Faction Warfare data).
//   - Only if a pair has NO such gate, its mixed gates (one end high-sec, one low-sec) count, on the LOW-sec end only.
//   - High-sec to high-sec gates never count; they are listed in `highsecEdges` only so the diag line can say how often
//     both empires were armed at one (skippedHighsec).
// `systems`: [{ solarSystemID, regionID }]; `ownerOf(system)`: the owning faction or 0; `neighbours(id)`: gate neighbours;
// `isLowsec(systemID)`. Result: Map "a:b" (a < b, hostile pairs with at least one gate) -> { a, b, systems: Map systemID ->
// regionID (the low-sec ends), edges: [[x, y]] (the gates that count; fallback gates are [low, low]), bothEnds, fallback,
// highsecEdges: [[x, y]] (skipped) }. Static for a process, built once.
function buildBorders({ systems, ownerOf, neighbours, friendly, isEmpire, isLowsec = () => false }) {
  const owner = new Map(), region = new Map();
  for (const system of systems) {
    region.set(Number(system.solarSystemID), Number(system.regionID));
    const faction = Number(ownerOf(system)) || 0;
    if (faction > 0 && isEmpire(faction)) owner.set(Number(system.solarSystemID), faction);
  }
  const pairs = new Map();
  const pairOf = (x, y) => {
    const key = `${Math.min(x, y)}:${Math.max(x, y)}`;
    if (!pairs.has(key)) pairs.set(key, { a: Math.min(x, y), b: Math.max(x, y), systems: new Map(), edges: [], mixed: [], highsecEdges: [], bothEnds: 0, fallback: false });
    return pairs.get(key);
  };
  const seen = new Set();
  for (const [id, faction] of [...owner].sort((x, y) => x[0] - y[0])) {
    for (const next of neighbours(id) || []) {
      const other = owner.get(Number(next));
      if (!other || other === faction || friendly(faction, other)) continue;
      const x = Math.min(id, Number(next)), y = Math.max(id, Number(next));
      if (seen.has(`${x}-${y}`)) continue;
      seen.add(`${x}-${y}`);
      const pair = pairOf(faction, other);
      const lowX = isLowsec(x), lowY = isLowsec(y);
      if (lowX && lowY) pair.edges.push([x, y]);
      else if (lowX || lowY) pair.mixed.push(lowX ? x : y);
      else pair.highsecEdges.push([x, y]);
    }
  }
  for (const [key, pair] of pairs) {
    pair.bothEnds = pair.edges.length;
    if (pair.edges.length === 0 && pair.mixed.length > 0) {
      pair.fallback = true;
      for (const low of [...new Set(pair.mixed)].sort((x, y) => x - y)) pair.edges.push([low, low]);
    }
    delete pair.mixed;
    for (const [x, y] of pair.edges) { pair.systems.set(x, region.get(x) || 0); pair.systems.set(y, region.get(y) || 0); }
    pair.edges.sort((p, q) => p[0] - q[0] || p[1] - q[1]);
    pair.highsecEdges.sort((p, q) => p[0] - q[0] || p[1] - q[1]);
    if (pair.edges.length === 0 && pair.highsecEdges.length === 0) pairs.delete(key);
  }
  return pairs;
}

// One hourly check. Returns { encounters, flights, stats } to merge into what detectWars reads (copies; the caller's
// objects are not changed). stats = { presence: contested gates now, rows: engagements booked, contested: { "<a>:<b>": contested gates } for every
//   hostile pair }.
//   flights/actors: the living state; factionOf(flight) -> employer faction (coordinator ruling: a border gate is contested
//   when armed flights of BOTH empires are in the same system or in its two ends, one signal per pair and gate per check);
//   corpOf(factionID) -> employer corporation id (names the synthetic sides); tension: the persisted map (mutated).
//   cooling: Set of "<a>:<b>" (a < b) pairs whose campaign closed less than COOLDOWN_MS ago: noted, but no rows.
function book({ borders, flights, actors, factionOf, corpOf, tension, nowMs, cooling = new Set(), markDirty = () => {} }) {
  const stats = { presence: 0, rows: 0, contested: {}, skippedHighsec: 0 };
  const out = { encounters: {}, flights: {}, stats };
  if (!borders || borders.size === 0) return out;
  const wanted = new Map();                                  // faction -> Set(systemID) that matter
  for (const pair of borders.values()) {
    for (const faction of [pair.a, pair.b]) {
      if (!wanted.has(faction)) wanted.set(faction, new Set());
      for (const systemID of pair.systems.keys()) wanted.get(faction).add(systemID);
      for (const [x, y] of pair.highsecEdges) { wanted.get(faction).add(x); wanted.get(faction).add(y); }
    }
  }
  // Armed presence per faction and system: one pass over the flights.
  const present = new Map();                                 // `${faction}:${system}` -> true
  for (const flight of Object.values(flights || {})) {
    if (!flight) continue;
    const armed = flight.family === "police" || ARMED_ROLES.has(actors?.[flight.actorIDs?.[0]]?.role);
    if (!armed) continue;
    const faction = Number(factionOf(flight)) || 0;
    const systemsOfFaction = wanted.get(faction);
    const systemID = Number(flight.currentSystemID) || 0;
    if (systemsOfFaction && systemsOfFaction.has(systemID)) present.set(`${faction}:${systemID}`, true);
  }
  let changed = false;
  for (const [key, at] of Object.entries(tension)) {
    if (!(Number(at) <= nowMs) || nowMs - Number(at) >= WINDOW_MS) { delete tension[key]; changed = true; }
  }
  for (const pair of [...borders.values()].sort((x, y) => x.a - y.a || x.b - y.b)) {
    stats.contested[`${pair.a}:${pair.b}`] = 0;
    // The owner rule: both empires armed at a HIGH-SEC gate is counted, never a signal.
    for (const [x, y] of pair.highsecEdges) {
      if ((present.get(`${pair.a}:${x}`) || present.get(`${pair.a}:${y}`)) && (present.get(`${pair.b}:${x}`) || present.get(`${pair.b}:${y}`))) stats.skippedHighsec += 1;
    }
    for (const [x, y] of pair.edges) {
      const near = [x, y];
      if (!near.some(id => present.get(`${pair.a}:${id}`)) || !near.some(id => present.get(`${pair.b}:${id}`))) continue;
      const systemID = x;
      stats.presence += 1;
      stats.contested[`${pair.a}:${pair.b}`] += 1;
      const key = `${pair.a}:${pair.b}:${x}-${y}`;
      const before = Number(tension[key]);
      if (before > 0 && before < nowMs && !cooling.has(`${pair.a}:${pair.b}`)) {
        // Seen in tension at an earlier check within 24 h and again now: two engagements, at those two times.
        const sides = { attacker: `bt-${pair.a}`, defender: `bt-${pair.b}` };
        out.flights[sides.attacker] = { homeCorporationID: corpOf(pair.a), borderTension: true };
        out.flights[sides.defender] = { homeCorporationID: corpOf(pair.b), borderTension: true };
        [before, nowMs].forEach((atMs, index) => {
          out.encounters[`bt:${key}:${index}`] = { kind: ENGAGEMENT, attackerFlightIDs: [sides.attacker],
            defenderFlightIDs: [sides.defender], targetSystemID: systemID, startsAtMs: atMs - 60_000,
            resolvedAtMs: atMs, borderTension: true };
          stats.rows += 1;
        });
      }
      tension[key] = nowMs;
      changed = true;
    }
  }
  const keys = Object.keys(tension);
  if (keys.length > MAX_TENSION_ENTRIES) {
    for (const key of keys.sort((x, y) => Number(tension[x]) - Number(tension[y])).slice(0, keys.length - MAX_TENSION_ENTRIES)) delete tension[key];
    changed = true;
  }
  if (changed) markDirty();
  return out;
}

// The pairs ("<a>:<b>", a < b) with a trade-war campaign closed in the last COOLDOWN_MS, from the trade-war state.
function coolingPairs(state, nowMs) {
  const out = new Set();
  for (const campaign of Object.values(state?.campaigns || {})) {
    // An open campaign that ends by time or budget at THIS check is closed by the check that runs right after the booking
    // (tradeWars.check closes first, then opens): its pair rests from now, or the same check would open the next war.
    const closingNow = campaign?.status === "open" &&
      (nowMs >= Number(campaign.endsAtMs) || Number(campaign.spentCents) >= Number(campaign.budgetCents));
    if (closingNow) { out.add(`${Math.min(campaign.factionID, campaign.enemyFactionID)}:${Math.max(campaign.factionID, campaign.enemyFactionID)}`); continue; }
    if (campaign?.status !== "closed" || !(Number(campaign.closedAtMs) > 0) || nowMs - Number(campaign.closedAtMs) >= cooldownMs()) continue;
    out.add(`${Math.min(campaign.factionID, campaign.enemyFactionID)}:${Math.max(campaign.factionID, campaign.enemyFactionID)}`);
  }
  return out;
}

module.exports = { buildBorders, book, coolingPairs, cooldownMs, MAX_TENSION_ENTRIES, WINDOW_MS, COOLDOWN_MS, COOLDOWN_ENV, ARMED_ROLES,
  _resetForTest: () => { decidedCooldown = null; } };
