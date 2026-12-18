"use strict";

// Curse (region 10000012) has no asteroid belts. Owner decision, 8 Oct 2026: give every
// Curse system between 3 and 12 ordinary ore anomalies so Angel Cartel can mine at home.
// The sites are real, public, finite anomalies (same store for players and off-grid
// miners). This factory owns only the policy and the slot ledger in LU metadata; every
// engine call is an explicit dependency, supplied by curseMiningSiteRuntime.js.
//
// Lifecycle (owner, 13 Oct 2026): real (wall-clock) time. Every site that has been mined is replaced by a
// fresh full site in its slot 24 real hours after it was FIRST mined (stamped once, never reset). A site
// mined out earlier leaves its slot empty until then; one that still has ore is closed and replaced at once;
// an untouched site never expires. Due slots refill in bounded slices (MAX_REFILLS_PER_PASS per pass).
const CURSE_REGION_ID = 10000012;
const PREFIX = "living-universe:curse-ore:";
// Scanner/overlay name; swap this client localization ID to rename every Curse site.
// Build 3396210: "Ore Deposit" (the client has no "Mixed Ore Deposit" message).
const DUNGEON_NAME_ID = 1019737;
const REVISION = 1;
const PER_SYSTEM_M3 = 65_334_961; // pooled peer average per home system (design report, finding 8)
const MIN_SITES = 3, MAX_SITES = 12;
const ROCKS_PER_SITE = 64; // the native non-exact rock cap, so a site costs what a large native anomaly costs
const VELDSPAR_SHARE = 0.05;
const EXPIRY_MS = 24 * 60 * 60_000; // every mined site is replaced this long after it was FIRST mined
const RENEWAL_MS = EXPIRY_MS; // kept as an alias for older callers
// THE CLOCK. The one 24-hour rule reads time here. Owner, 13 Oct 2026: real (wall-clock) time, so time the
// server was off counts. To use server online time instead, return `state.onlineMs`.
const clockOf = (_state, nowMs) => nowMs;
const SITE_ID_BASE = 9_800_000_000, SITE_ID_STRIDE = 16;
// Small slices keep the longest pass near 100 ms; all 375 sites exist after about 24 passes.
const MAX_WORK_PER_PASS = 16;
// Due refills (close, rotate, new instance, 64 rocks seeded, survey) per pass, inside MAX_WORK_PER_PASS.
// A refill costs far more than a look: about 75 ms each on an aged 10k world (b29 10k run: 16 in one pass held
// a tick 1.2 s; the owner's target is no tick over 100 ms), while a first creation on a fresh world is cheap
// (fresh 5k legs: a pass of 16 creates stays under ~90 ms). After a long stop the due slots therefore catch up
// one a pass, in ledger order, a pass every 5 s while any is still due (CATCHUP_PASS_MS, driven by the 1 s
// pirate-mining slice host through catchUpDue; the rolling look stays once a minute): 375 due take ~31 min.
// A due slot waiting its turn keeps its open site and its ore, a mined-out one stays empty; the end state is
// the same as replacing them all at once. A slot whose refill fails is skipped, logged and retried after a
// backoff (1 min, doubling, at most 1 h), so it never holds up the slots behind it.
const MAX_REFILLS_PER_PASS = 1;
const PASS_MS = 60_000, CATCHUP_PASS_MS = 5_000;
const REFILL_RETRY_MS = 60_000, REFILL_RETRY_MAX_MS = 60 * 60_000;
// Each generation gets its own site id, so its rocks never share ids with a leftover grid that a player may
// still be standing in after an expiry. Ids stay far below 2^53 once multiplied into rock ids.
const GENERATION_STRIDE = 1_000_000;
const siteIDFor = row => row.siteID + (Number(row.generation) - 1) * GENERATION_STRIDE;
// Share of generated m3 per ordinary-ore family, pooled over base/II/III grades, for the 358
// peer systems above -0.5 security (design report, finding 7). Sums to exactly 100.
const FAMILY_SHARES = Object.freeze([
  ["Pyroxeres", 26.4455], ["Kernite", 5.4759], ["Gneiss", 13.7961], ["Dark Ochre", 13.8054],
  ["Crokite", 15.5627], ["Bistot", 16.3678], ["Arkonor", 4.2274], ["Mercoxit", 4.3192],
]);
// Native grade weighting (asteroidService): base 1.35, II-Grade 1, III-Grade 0.7.
const GRADE_WEIGHTS = Object.freeze([1.35, 1, 0.7]);

const n = (value, fallback = 0) => Number.isFinite(Number(value)) ? Math.trunc(Number(value)) : fallback;

// FNV-1a with a Murmur3 finalizer, so neighbouring counters are not correlated.
function hash32(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return h >>> 0;
}
function avalanche(value) {
  let m = value >>> 0;
  m = Math.imul(m ^ (m >>> 16), 0x85ebca6b) >>> 0;
  m = Math.imul(m ^ (m >>> 13), 0xc2b2ae35) >>> 0;
  return (m ^ (m >>> 16)) >>> 0;
}
function shuffle(values, ...seedParts) {
  const seed = hash32(seedParts.join("|")), out = [...values];
  let counter = 0;
  const draw = () => avalanche(seed ^ Math.imul(counter++, 0x01000193)) / 4294967296;
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(draw() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

// Exactly five systems of each count 3..12 when there are 50 systems (375 sites), drawn
// by a seeded shuffle of the sorted system list: stable per saved seed + policy revision.
function assignCounts(systemIDs, seed, revision = REVISION) {
  const sorted = [...systemIDs].map(Number).sort((a, b) => a - b);
  const span = MAX_SITES - MIN_SITES + 1;
  return new Map(shuffle(sorted, "curse-ore-counts", seed, revision)
    .map((systemID, index) => [systemID, MIN_SITES + (index % span)]));
}

// Ore cells: every family by name (base, II-Grade, III-Grade), plus 5% base Veldspar; the other
// shares are scaled to 95% so the total volume is unchanged. `family(name)` returns
// { typeIDs: [base, II, III] , volumes: [m3 each] } from the existing item catalogue.
function oreCells(family) {
  const cells = [];
  const weightSum = GRADE_WEIGHTS.reduce((a, b) => a + b, 0);
  const total = FAMILY_SHARES.reduce((sum, [, share]) => sum + share, 0);
  for (const [name, share] of FAMILY_SHARES) {
    const row = family(name);
    GRADE_WEIGHTS.forEach((weight, grade) => cells.push({ name, grade, typeID: row.typeIDs[grade],
      volume: row.volumes[grade], fraction: (1 - VELDSPAR_SHARE) * (share / total) * (weight / weightSum) }));
  }
  const veld = family("Veldspar");
  cells.push({ name: "Veldspar", grade: 0, typeID: veld.typeIDs[0], volume: veld.volumes[0], fraction: VELDSPAR_SHARE });
  return cells;
}

// Allocate the site's 64 rocks across the cells (>= 1 each), largest remainder.
function allocateRocks(cells, rocks = ROCKS_PER_SITE) {
  const ideal = cells.map(cell => cell.fraction * rocks);
  const alloc = ideal.map(value => Math.max(1, Math.floor(value)));
  const sum = () => alloc.reduce((a, b) => a + b, 0);
  while (sum() < rocks) {
    let best = 0;
    ideal.forEach((value, i) => { if (value - alloc[i] > ideal[best] - alloc[best]) best = i; });
    alloc[best]++;
  }
  while (sum() > rocks) {
    let best = -1;
    alloc.forEach((value, i) => { if (value > 1 && (best < 0 || alloc[i] - ideal[i] > alloc[best] - ideal[best])) best = i; });
    if (best < 0) break;
    alloc[best]--;
  }
  return alloc;
}

// The rock list for a system that holds `count` sites: per-site volume = system volume / count.
function siteRocks(count, family) {
  const cells = oreCells(family), alloc = allocateRocks(cells);
  const siteM3 = PER_SYSTEM_M3 / count;
  return cells.map((cell, i) => ({ cell, count: alloc[i],
    quantity: Math.max(1, Math.floor(cell.fraction * siteM3 / alloc[i] / cell.volume)) }));
}

function templateID(count) { return `${PREFIX}${count}`; }
function countOf(id) {
  const value = String(id).startsWith(PREFIX) ? Number(String(id).slice(PREFIX.length)) : NaN;
  return Number.isInteger(value) && value >= MIN_SITES && value <= MAX_SITES ? value : 0;
}

function template(id, family) {
  const count = countOf(id);
  if (!count) return null;
  const rocks = siteRocks(count, family).map(({ cell, count: amount, quantity }) => ({
    key: `${id}:${cell.typeID}`, typeID: cell.typeID, oreTypeID: cell.typeID, kind: "ore",
    label: cell.name, count: amount, quantity }));
  const typeIDs = rocks.map(rock => rock.oreTypeID);
  const resources = { oreTypeIDs: typeIDs, iceTypeIDs: [], gasTypeIDs: [], hasAnyResources: true };
  return { templateID: id, source: "living-universe", sourcePriority: 100,
    resolvedName: "Mixed Ore Deposit", title: "Mixed Ore Deposit", dungeonNameID: DUNGEON_NAME_ID,
    siteFamily: "ore", siteKind: "anomaly", siteOrigin: "living_universe_authored",
    archetypeID: 27, entryObjectTypeID: 28356, difficulty: 1,
    rooms: [{ roomId: "entry", title: "Mixed Ore Deposit", groups: [], spawnEntries: [] }],
    entryRoomKey: "room:entry", connections: [], gates: [],
    resourceComposition: resources, resourceFamily: "ore", resourceYieldKind: "ore",
    // No safeFromNpc: these are ordinary anomalies in normal local conditions.
    populationHints: { siteFamily: "ore", siteKind: "anomaly", encounter: null, encounters: [],
      containers: [], hazards: [], environmentProps: [], lootProfiles: [],
      completion: { mode: "resource_depletion", fallback: "extract_available_resources" },
      exactClientContent: false, resources, resourceFamily: "ore", resourceYieldKind: "ore",
      miningRocks: rocks, dangerousWarpIn: false },
  };
}

// Totals a template really holds (what the saved rocks will sum to).
function siteTotals(tpl) {
  const rocks = tpl.populationHints.miningRocks;
  return { rocks: rocks.reduce((sum, r) => sum + r.count, 0), units: rocks.reduce((sum, r) => sum + r.count * r.quantity, 0) };
}

// rock ids are contiguous per site id; `rocks` is the saved range, or an explicit list.
function rockIDs(row) {
  if (Array.isArray(row.entityIDs)) return row.entityIDs;
  return row.rocks ? Array.from({ length: row.rocks.count }, (_, i) => row.rocks.first + i) : null;
}
function saveRockIDs(row, ids) {
  const sorted = [...ids].map(Number);
  const contiguous = sorted.every((id, i) => id === sorted[0] + i);
  if (contiguous && sorted.length) { row.rocks = { first: sorted[0], count: sorted.length }; delete row.entityIDs; }
  else { row.entityIDs = sorted; delete row.rocks; }
}

function createCurseMiningSites(d) {
  let previousAtMs = null, nextAtMs = 0, lookAtMs = 0, cursor = 0, catchingUp = false;
  const counters = { passes: 0, creates: 0, checks: 0, systemReads: 0, expired: 0, refillFailures: 0 };
  const warn = typeof d.log === "function" ? d.log : () => {};
  const slotID = (systemID, index) => `${systemID}:${index}`;
  // Tests compare against the uncapped catch-up (d.maxRefillsPerPass); the server never sets it.
  const maxRefills = Number.isInteger(d.maxRefillsPerPass) && d.maxRefillsPerPass > 0 ? d.maxRefillsPerPass : MAX_REFILLS_PER_PASS;
  // Measure only: the tick profile names each engine call of a pass (pirateMining.curseSites.<part>), so a
  // slow pass shows whether the close, the saves, the creation, the seeding or the survey costs it.
  if (typeof d.profile === "function") {
    const timed = (part, fn) => typeof fn === "function"
      ? (...args) => d.profile(`pirateMining.curseSites.${part}`, () => fn(...args)) : fn;
    d = { ...d, checkpoint: timed("checkpoint", d.checkpoint), complete: timed("close", d.complete),
      create: timed("create", d.create), seed: timed("seed", d.seed), site: timed("survey", d.site),
      find: timed("find", d.find), remaining: timed("systemRead", d.remaining) };
  }

  function initialize(state) {
    if (state.initialized) return false;
    const systemIDs = d.systems();
    if (!systemIDs.length) return false;
    state.seed ??= d.newSeed();
    const counts = assignCounts(systemIDs, state.seed, REVISION);
    const sorted = [...counts.keys()].sort((a, b) => a - b);
    state.slots = {};
    sorted.forEach((systemID, ordinal) => {
      for (let index = 0; index < counts.get(systemID); index++) {
        const id = slotID(systemID, index);
        state.slots[id] = { slotID: id, systemID, index, count: counts.get(systemID),
          siteID: SITE_ID_BASE + ordinal * SITE_ID_STRIDE + index, siteKey: `lu:curse-ore:${id}`,
          templateID: templateID(counts.get(systemID)), generation: 1, instanceID: null,
          rocks: null, originalQuantity: 0, remainingQuantity: 0, depletedAtOnlineMs: null, firstMinedAt: null };
      }
    });
    state.order = Object.keys(state.slots);
    state.initialized = true;
    return true;
  }

  function update(nowMs) {
    if (nowMs < nextAtMs) return;
    nextAtMs = nowMs + PASS_MS;
    const root = d.state();
    if (!root) return;
    counters.passes++;
    const state = root.curseMiningSites ||= { revision: 1, policyRevision: REVISION, onlineMs: 0, slots: {}, order: [] };
    state.onlineMs += previousAtMs === null ? 0 : Math.min(60_000, Math.max(0, nowMs - previousAtMs));
    previousAtMs = nowMs;
    const finish = () => { state.recordedAtMs = nowMs; state.revision++; d.markMeta?.(); };
    // #430 (R14 MUST 3): pending is store-wide. After the first pending save of a pass, no other save is tried
    // in it; the rows that need one keep checkpointPending and the next pass tries again.
    let busy = null;
    const checkpoint = row => {
      row.checkpointPending = true;
      if (busy) throw busy;
      let result;
      try { result = d.checkpoint(nowMs); }
      catch (error) { if (error.pending === true) busy = error; throw error; }
      if (result === false || result?.success === false) throw Error("CURSE_ORE_SITE_CHECKPOINT_FAILED");
      delete row.checkpointPending;
    };
    // Persist the seed, counts and slot ledger before any site is created.
    try {
      if (!state.initialized) {
        // The first pass only decides and saves the ledger (seed, counts, slots); sites follow in slices.
        if (initialize(state)) { checkpoint(state); state.lastError = null; finish(); }
        else finish();
        return;
      }
      if (state.checkpointPending) checkpoint(state);
      state.lastError = null;
    } catch (error) {
      // #430: a pending checkpoint (bounded save wait ran out) is a wait, not an error; the next pass retries it.
      if (error.pending !== true) state.lastError = String(error.code || error.message || error);
      finish(); return;
    }
    const remainders = new Map();
    const remainingFor = row => {
      if (!remainders.has(row.systemID)) { counters.systemReads++; remainders.set(row.systemID, d.remaining(row.systemID)); }
      return remainders.get(row.systemID);
    };
    const clock = () => clockOf(state, nowMs);
    const depleted = (row, instance) => {
      row.remainingQuantity = 0; row.depletedAtOnlineMs = clock(); row.lastError = null;
      row.firstMinedAt ??= clock(); // mined out between two looks: the slot's 24 hours start at this first sight
      row.renewInMs = Math.max(0, row.firstMinedAt + EXPIRY_MS - clock());
      row.closePending = true;
      checkpoint(row); // the deadline is durable before the site is closed; recovery repeats the close only
      if (instance?.lifecycleState === "active") d.complete(instance.instanceID, nowMs);
      delete row.closePending;
    };
    // A partly mined site is closed 24 hours after it was first mined and its slot gets a fresh full
    // site straight away. Intent is saved first, so a restart repeats the close and the rotation only.
    const rotate = row => {
      row.generation++; row.depletedAtOnlineMs = null; row.instanceID = null; row.firstMinedAt = null;
      row.rocks = null; delete row.entityIDs; row.remainingQuantity = row.originalQuantity; row.renewInMs = 0;
    };
    // #616: ONE checkpoint per refill. The rotated slot and the close still owed for the old generation
    // (row.expiring = { generation }) are saved together, then the old site is closed. A restart after that
    // checkpoint closes the old generation's site first and refills the slot once (the generation already moved).
    const closeExpired = row => {
      const instance = d.find(row.siteKey);
      if (instance?.lifecycleState === "active" && instance.metadata?.generation === row.expiring.generation)
        d.complete(instance.instanceID, nowMs, "expired"); // the existing mined-out path: wings and players see a closed site
      delete row.expiring;
      counters.expired++; // here, so a close resumed after a restart or a failed close is counted too (R14)
    };
    const expire = row => {
      if (row.expiring && typeof row.expiring === "object") { // a saved one-checkpoint expiry: only its close is owed
        if (row.checkpointPending) checkpoint(row);
        closeExpired(row);
        return;
      }
      const instance = d.find(row.siteKey);
      const open = instance?.lifecycleState === "active" && instance.metadata?.generation === row.generation;
      if (row.expiring === true) {
        // A ledger saved by the two-checkpoint code (before #616): finish it the way it was started.
        if (open) { checkpoint(row); d.complete(instance.instanceID, nowMs, "expired"); }
        rotate(row);
        delete row.expiring;
        checkpoint(row);
        counters.expired++;
        return;
      }
      const generation = row.generation;
      rotate(row);
      // #430: owed until its save lands, also for a mined-out slot whose site is already closed (closeExpired
      // then closes nothing): the slot stays due, so a busy store never rotates a second slot meanwhile.
      row.expiring = { generation };
      checkpoint(row); // intent and rotation in one save: a restart repeats the close and the refill only
      closeExpired(row);
    };
    const order = state.order, total = order.length;
    const processRow = row => {
      try {
        if (row.checkpointPending) checkpoint(row);
        // #616: an owed close (a saved one-checkpoint expiry) belongs to the due loop, which keeps its backoff,
        // counts its failures and clears them; the rolling look only waits for it.
        if (row.expiring && typeof row.expiring === "object") return;
        if (row.expiring) expire(row);
        let instance = d.find(row.siteKey);
        if (row.depletedAtOnlineMs !== null) {
          // Mined out: close the site if the close was interrupted, then wait for the slot's due time (24 h after
          // it was first mined); the due pass above refills it. A ledger from the online-clock code has no stamp:
          // its slot is due at once and refills in the ordinary bounded slices.
          if (instance?.lifecycleState === "active" && instance.metadata?.generation === row.generation)
            d.complete(instance.instanceID, nowMs);
          delete row.closePending;
          row.firstMinedAt ??= 0;
          row.renewInMs = Math.max(0, row.firstMinedAt + EXPIRY_MS - clock());
          row.lastError = null;
          return;
        }
        const currentGeneration = instance?.metadata?.generation === row.generation;
        if (row.instanceID && (!currentGeneration || instance.lifecycleState !== "active")) {
          // An independently completed or pruned native site cannot authorize free replacement ore:
          // its saved rocks must prove depletion first.
          const saved = remainingFor(row), ids = rockIDs(row);
          if (ids?.length && ids.every(rock => saved[rock]?.siteInstanceID === row.instanceID && saved[rock]?.remainingQuantity === 0)) depleted(row, instance);
          else row.lastError = "NATIVE_SITE_UNAVAILABLE";
          return;
        }
        if (!currentGeneration) {
          if (instance?.lifecycleState === "active") d.complete(instance.instanceID, nowMs);
          instance = d.create(row, nowMs);
          row.instanceID = instance.instanceID;
          // No per-site save: the slot ledger and generation intent are already durable, and a
          // restart recovers an unsaved instance by its stable site key (never a second site).
          counters.creates++;
        } else row.instanceID = instance.instanceID;
        if (instance.lifecycleState !== "active") { depleted(row, instance); return; }
        let freshlySeeded = null;
        if (!rockIDs(row)?.length) {
          const site = d.site(row.systemID, row.instanceID);
          if (!site) throw Error(`CURSE_ORE_SITE_UNAVAILABLE:${row.slotID}`);
          d.seed(row.systemID, site);
          saveRockIDs(row, site.rocks.map(rock => rock.itemID));
          freshlySeeded = new Map(site.rocks.map(rock => [rock.itemID, rock.miningRemainingQuantity]));
          if (!row.originalQuantity) row.originalQuantity = site.rocks.reduce((sum, rock) => sum + (Number(rock.miningRemainingQuantity) || 0), 0);
        }
        const saved = remainingFor(row), ids = rockIDs(row);
        if (ids.some(rock => saved[rock]?.siteInstanceID !== row.instanceID && !freshlySeeded?.has(rock))) {
          row.lastError = "NATIVE_SITE_UNAVAILABLE";
          return; // Missing custody never authorizes replenishment.
        }
        row.lastError = null;
        row.remainingQuantity = ids.reduce((sum, rock) => sum + Math.max(0, Number(
          saved[rock]?.siteInstanceID === row.instanceID ? saved[rock].remainingQuantity : freshlySeeded.get(rock)) || 0), 0);
        if (!row.remainingQuantity) { depleted(row, instance); return; }
        // First mined: stamped once, never reset by later mining (seen at the ledger's next look).
        if (row.firstMinedAt == null && row.remainingQuantity < row.originalQuantity) row.firstMinedAt = clock();
      } catch (error) {
        if (error.pending !== true) row.lastError = String(error.code || error.message || error); // #430: a wait
      }
    };
    const refillFailed = (row, error) => {
      row.lastError = String(error.code || error.message || error);
      row.refillFailures = (Number(row.refillFailures) || 0) + 1;
      const waitMs = Math.min(REFILL_RETRY_MAX_MS, REFILL_RETRY_MS * 2 ** Math.min(16, row.refillFailures - 1));
      row.refillRetryAtMs = nowMs + waitMs;
      counters.refillFailures++;
      warn(`[CurseSites] refill of ${row.slotID} failed (${row.lastError}); retry in ${Math.round(waitMs / 1000)} s, failure ${row.refillFailures}`);
    };
    let work = 0, visited = 0, refills = 0, moreDue = false;
    // Expiry is due-checked on ledger fields only (no engine call, no survey): O(slots) comparisons.
    // At most MAX_REFILLS_PER_PASS due slots per pass; the rest stay due for the next passes, in order.
    // #430 (R14 note on #616): a slot that owes its save goes first, so while that save is pending no other due
    // slot is started (a pending save breaks this loop).
    const owedID = order.find(id => { const r = state.slots[id]; return r && typeof r === "object" && r.expiring && typeof r.expiring === "object"; });
    for (const id of owedID === undefined ? order : [owedID, ...order.filter(other => other !== owedID)]) {
      const row = state.slots[id];
      const owedClose = row && typeof row === "object" && row.expiring && typeof row.expiring === "object"; // #616
      if (!owedClose && !(row && typeof row === "object" && (row.firstMinedAt != null || row.depletedAtOnlineMs !== null) &&
          (row.firstMinedAt ?? 0) + EXPIRY_MS <= clock())) continue;
      if (row.refillRetryAtMs > nowMs) continue; // a failed refill waits out its backoff; the others go on
      if (refills >= maxRefills || work >= MAX_WORK_PER_PASS) { moreDue = refills >= maxRefills; break; }
      work++; // one slot per unit: close (if still open), refill, all in this pass
      // A refill is counted once its close and rotation are done: a failing slot is skipped with a backoff
      // and the next due slot is still refilled in this pass.
      // #430: a pending checkpoint is a wait (no count, WARN, backoff or lastError). It also ends the due work of
      // this pass (the store is busy for every slot) and keeps the 5 s catch-up on, so the slot is retried soon.
      try { expire(row); } catch (error) {
        if (error.pending === true) { moreDue = true; break; }
        refillFailed(row, error); continue;
      }
      delete row.refillFailures; delete row.refillRetryAtMs;
      refills++;
      processRow(row);
    }
    // While slots are still due, the next pass comes sooner (one more refill, no rolling look): catchUpDue.
    catchingUp = moreDue;
    if (moreDue) nextAtMs = Math.min(nextAtMs, nowMs + CATCHUP_PASS_MS);
    // Bounded work: a rolling window of slots, once a minute. A depleted slot that is still waiting for its
    // deadline costs nothing (no engine call); everything else counts against the budget.
    if (nowMs < lookAtMs) visited = total;
    else lookAtMs = nowMs + PASS_MS;
    for (; visited < total && work < MAX_WORK_PER_PASS; visited++) {
      const id = order[(cursor + visited) % total];
      const row = state.slots[id];
      if (!row || typeof row !== "object" || Array.isArray(row)) { (state.slotErrors ||= {})[id] = "INVALID_SLOT_ROW"; continue; }
      if (row.depletedAtOnlineMs !== null && !row.closePending && !row.checkpointPending) continue; // waits for its due time
      if (row.expiring && row.refillRetryAtMs > nowMs) continue; // its interrupted refill waits out the backoff
      work++;
      processRow(row);
    }
    cursor = total ? (cursor + visited) % total : 0;
    counters.checks += work;
    finish();
  }

  // Positive, committed sources only: an intended volume never advertises a source.
  function systems(typeID) {
    const state = d.state()?.curseMiningSites;
    if (!state || state.checkpointPending) return [];
    return [...new Set(Object.values(state.slots || {})
      .filter(row => row && row.instanceID && !row.checkpointPending && !row.lastError && row.remainingQuantity > 0 &&
        row.depletedAtOnlineMs === null && (!typeID || d.hasType(row, typeID)))
      .map(row => row.systemID))];
  }
  // The 1 s slice host asks this every second: true when a catch-up pass is due (slots still due, gap over).
  const catchUpDue = nowMs => catchingUp && nowMs >= nextAtMs;
  return { update, systems, counters, catchUpDue };
}

module.exports = { CURSE_REGION_ID, PREFIX, REVISION, PER_SYSTEM_M3, MIN_SITES, MAX_SITES, ROCKS_PER_SITE,
  VELDSPAR_SHARE, RENEWAL_MS, EXPIRY_MS, FAMILY_SHARES, GRADE_WEIGHTS, SITE_ID_BASE, MAX_WORK_PER_PASS, MAX_REFILLS_PER_PASS, CATCHUP_PASS_MS,
  REFILL_RETRY_MS, REFILL_RETRY_MAX_MS,
  siteIDFor, GENERATION_STRIDE, assignCounts, oreCells, allocateRocks, siteRocks, template, templateID, countOf, siteTotals, rockIDs,
  createCurseMiningSites };
