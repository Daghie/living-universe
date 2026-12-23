"use strict";

// b27 L7 (D21): trade wars, smallest version. While two EMPIRE factions fight each other in a region, one may run a
// short market campaign there: it undercuts the enemy's faction sell orders on a small basket and pays a premium on
// its own buy orders for goods the enemy is bidding for. Budget <= 2% of spendable cash (fixed at opening), 7 sim
// days, at most 1 open campaign per faction; it ends on budget, time, war end or the emergency reserve.
// Behind livingEconomyTradeWarsEnabled. Design + review:
// internal-docs/reviewers/market/DESIGN-b27-L7-trade-wars-20261117.md (section 7 = the review must-fix).
//
// Market lane B (7 Dec 2026, owner item 3): the same engine, widened:
//   * a campaign records the `modes` it was opened with (spend on sold units, separate war order lanes, basket
//     growth, two campaigns per faction, the phantom bid floor). A mode stored on the campaign keeps its rules
//     stable for the war's life even if the switch behind it moves; legacy campaigns carry no modes and behave
//     exactly like b27 (count at listing, 1 per faction, 3+2 goods, no growth).
//   * economic casus belli: `applyEconomicTension` turns two hourly checks of price pressure between two empires
//     in one region into the same war rows detectWars produces (>=8 goods undercut >=3%, or >=8 procurement lines
//     won). A cold start (stage side) can open the first war of a young world once, so wars are not starved.
//   * baskets grow with war age toward `maxGoods` (120), two campaigns per faction against different enemies.
//   * spend is counted when an undercut line SELLS, not when it is listed: a campaign budget pays for what the
//     market actually bought, and a player buying the cheap stock moves the war's spend.
//   * the undercut floor is max(50% reference, best regional bid incl. phantom x 1.02), so a war ask can never be
//     bought and resold into a standing bid (the phantom loop would print ISK).
//
// Market lane B root fix (coord, 8 Dec 2026): ONE war-budget LEDGER PER FACTION. The owner's 2% of spendable is
// one faction war chest, shared by every war it runs at once, and it pays for EVERY war cost:
//   * the value given up on a war ask -- reserved when the ask is listed, released when the ask closes, converted
//     to spend as its units sell (spend-on-sold; a legacy campaign counts it at listing);
//   * the premium paid on a war bid -- (premium price - base price) x quantity is reserved when the bid is placed,
//     converted to spend as units fill, released when the bid closes or its campaign ends.
// `state.ledgers = { [factionID]: { limitCents, openedAtMs } }` holds the chest: limitCents = 2% of the faction's
// spendable when its first campaign of the era opened. A campaign's `budgetCents` is its equal share of the chest
// (limit / campaigns per faction: 2% with the legacy/b27 single campaign, 1% each with two campaigns), and every
// spend path asks the ledger before acting: no quote and no placement when the campaign share or the faction
// chest has no room. The ledger row lives in `livingEconomyTradeWarMetaV1` with the rest of the trade-war state;
// it is dropped when the faction has no campaign row left. Owner rule 8 Dec 19:13: a closed campaign's exposure
// stops counting 48 h after its close (CHEST_RELEASE_AFTER_CLOSE_MS), so a faction that spent its 2% may start a
// new war two days after its last war ended; an OPEN war never refreshes the chest. The closed row itself is
// kept KEEP_CLOSED_MS (7 days) for the Monitor and the audit trail.
//
// State: runtimeState.factionMarkets.tradeWars = { checkedAtMs, tension?, economic?, coldStart?, campaigns: { [id]: campaign } }
// (split rows since 7 Dec: the stamp/tension map in livingEconomyTradeWarMetaV1, one row per campaign in
// livingEconomyTradeWarCampaignsV1).
// campaign = { id, factionID, enemyFactionID, regionID, basket: [{ typeID, mode: "undercut"|"premium", enemyAsk?, addedAtMs? }],
//   budgetCents, spentCents, counted: { [spendID]: cents }, sold?: { [tradeID]: units }, modes?: {...}, maxGoods?,
//   nextGrowAtMs?, openedAtMs, endsAtMs, lastWarAtMs, status: "open"|"closed", closeReason?, closedAtMs? }
// Spend is counted ONCE per id (must-fix 1): a premium fill by its procurement receipt id; an undercut line by its
// trade id (legacy: at listing; spend-on-sold: the sold quantity, deltas against `sold[tradeID]`). A replay or a
// restart finds the id in the map and adds nothing.

const TRADE_WAR = Object.freeze({
  BUDGET_SHARE: 0.02,               // of spendable cash at opening (owner number)
  LENGTH_MS: 7 * 86_400_000,        // 7 sim days
  WAR_WINDOW_MS: 24 * 3_600_000,    // engagements counted over the last 24 h
  WAR_MIN_ENGAGEMENTS: 2,           // ... at least this many between the two factions in the region
  WAR_QUIET_MS: 48 * 3_600_000,     // the war ends after 48 h with no such engagement
  CHECK_MS: 3_600_000,              // the stage runs its open/close check once per sim hour (globally)
  UNDERCUT: 0.03,                   // 3% below the enemy's lowest faction ask
  UNDERCUT_FLOOR: 0.5,              // never below 50% of the un-marked-down reference
  PREMIUM: 0.15,                    // +15% on the faction's bids for a premium type
  UNDERCUT_TYPES: 3,                // legacy (b27) basket: 3 undercut + 2 premium
  PREMIUM_TYPES: 2,
  // Market lane B (all only used by campaigns whose `modes` say so):
  INITIAL_GOODS: 20,                // a lane-B campaign opens on 20 goods (12 undercut / 8 premium)
  INITIAL_UNDERCUT: 12,
  INITIAL_PREMIUM: 8,
  GROWTH_GOODS: 20,                 // +20 goods ...
  GROWTH_MS: 86_400_000,            // ... per sim day of war
  MAX_GOODS: 120,                   // toward 3 digits per campaign (owner item 3)
  MAX_CAMPAIGNS_PER_FACTION: 2,     // owner: 2 campaigns per faction (one per enemy)
  WAR_ASK_CAP: 120,                 // war asks allowed BESIDE the normal SELL_ORDER_CAP
  WAR_BID_CAP: 120,                 // premium bids allowed BESIDE the normal procurement order cap
  BID_FLOOR_MULTIPLIER: 1.02,       // war ask >= best regional bid (phantom included) x 1.02
  ECONOMIC_GOODS: 8,                // economic casus belli: >= 8 goods undercut by 3%, or >= 8 procurement lines
  ECONOMIC_CHECKS: 2,               // two hourly checks within the window
  ECONOMIC_WINDOW_MS: 24 * 3_600_000,
  COLD_START_AFTER_MS: 12 * 3_600_000, // the first war of a young world opens within ~1 game day (owner Q2)
  COLD_START_MAX_ATTEMPTS: 48,      // hourly tries after that, then stop (no basket would open anyway)
  ECONOMIC_ENTRIES: 32,             // bound on the stored economic-tension map
  KEEP_CLOSED_MS: 7 * 86_400_000,
  CLOSE_CANCELS_PER_RUN: 8,
  MAX_COUNTED_IDS: 512,             // legacy campaigns only: bound on the counted map (see lookup)
  PREMIUM_HOLD_STALE_MS: 10 * 60_000, // a placement hold older than this with no order row is a crash leftover
  // Owner 8 Dec 19:13 (via MA): a faction that spent its 2% may start a new trade war 48 h after its LAST war
  // ended. A closed campaign's exposure stops counting in ledgerLeft this long after its close; the row itself
  // is still kept KEEP_CLOSED_MS (7 days) for the Monitor and the audit trail. An OPEN war never refreshes the
  // chest (the b27 "2% again every hour" hole stays closed).
  CHEST_RELEASE_AFTER_CLOSE_MS: 48 * 3_600_000,
});
// Ask statuses that still hold a budget reservation (R2b); any other status is closed and releases it.
// Mirrors the SELL_ACTIVE lifecycle index.js uses for an open war ask.
const SELL_LIVE_STATUSES = new Set(["reserving", "placing", "open", "cancelling"]);
// Market lane B pool order (owner Q4): ammo, modules, drones, gas, ice, minerals first; then PI and salvage.
// Ships are last and only under their own switch. A category not named here sorts after salvage, before ships.
const CATEGORY_RANK = Object.freeze({
  ammo: 0, combat_module: 1, freight_module: 1, mining_module: 1, exploration: 1, repair: 1,
  drone: 2, raw_gas: 3, ice_product: 4, low_mineral: 5, high_mineral: 5,
  planetary: 6, salvage: 7, ship: 9,
});
const categoryRank = category => CATEGORY_RANK[String(category || "")] ?? 8;
const ENGAGEMENT = "regional_campaign_engagement";
const cents = value => Math.round(Number(value) * 100);
const positive = value => Math.max(0, Math.trunc(Number(value) || 0));

function stateOf(root) {
  const markets = root.factionMarkets ||= {};
  const state = markets.tradeWars ||= {};
  state.campaigns ||= {};
  state.checkedAtMs = Number(state.checkedAtMs) || 0;
  return state;
}
// Switch OFF (1.0.2 MK-3): the running wars are PARKED, not deleted. The state stays (campaigns, war chests, spend),
// the hooks see nothing (forState answers null) and the Monitor shows no war; switch ON resumes them, so a toggle
// never hands a faction a fresh 2 % chest. True when the state went from running to parked (write it once).
function pause(root) {
  const state = root?.factionMarkets?.tradeWars;
  if (!state || state.paused === true) return false;
  state.paused = true;
  return true;
}
// Switch ON: lift the park. True when something was parked.
function resume(root) {
  const state = root?.factionMarkets?.tradeWars;
  if (!state || state.paused !== true) return false;
  delete state.paused;
  return true;
}
// Delete the state (kept for callers/tests that really want a reset; the stage no longer uses it).
function drop(root) {
  if (!root?.factionMarkets?.tradeWars) return false;
  delete root.factionMarkets.tradeWars;
  return true;
}

// Wars from the conflict encounters: pair "A:B:regionID" -> { count (in window), lastAtMs }. A side counts only when
// all its flights belong to one faction (mixed sides are skipped); both factions must be empire and not friendly.
// `tally` (optional, counts only, filled by the same loop): engagements read, theaters (distinct campaign ids among
// them), flights on their sides, and empirePairs = engagements between two non-friendly single-faction empires. The
// stage logs it once per sim hour so a run's log says whether the real trigger is starved. Booked proof rows are not counted.
function detectWars({ encounters, flights, factionOf, friendly, isEmpire, regionOfSystem, nowMs, tally = null }) {
  const theaters = tally ? new Set() : null, tagged = tally ? new Set() : null;
  if (tally) Object.assign(tally, { engagements: 0, theaters: 0, taggedFlights: 0, empirePairs: 0 });
  const wars = new Map();
  for (const encounter of Object.values(encounters || {})) {
    if (encounter?.kind !== ENGAGEMENT) continue;
    const atMs = Number(encounter.resolvedAtMs || encounter.startsAtMs || encounter.scheduledAtMs) || 0;
    if (!(atMs > 0) || nowMs - atMs > TRADE_WAR.WAR_QUIET_MS || atMs > nowMs) continue;
    const counted = tally && !encounter.tradeWarProof && !encounter.borderTension;
    if (counted) {
      tally.engagements++;
      if (encounter.campaignID) theaters.add(String(encounter.campaignID));
    }
    const side = name => {
      const ids = [...new Set([encounter[`${name}FlightID`], ...(encounter[`${name}FlightIDs`] || [])].filter(Boolean))];
      if (counted) for (const id of ids) tagged.add(String(id));
      const factions = new Set(ids.map(id => positive(factionOf(flights?.[id]))).filter(Boolean));
      return factions.size === 1 ? [...factions][0] : 0;
    };
    const a = side("attacker"), b = side("defender");
    if (!a || !b || a === b || !isEmpire(a) || !isEmpire(b) || friendly(a, b)) continue;
    if (counted) tally.empirePairs++;
    const regionID = positive(regionOfSystem(encounter.targetSystemID));
    if (!regionID) continue;
    for (const [x, y] of [[a, b], [b, a]]) {
      const key = `${x}:${y}:${regionID}`;
      const row = wars.get(key) || { factionID: x, enemyFactionID: y, regionID, count: 0, lastAtMs: 0 };
      if (nowMs - atMs <= TRADE_WAR.WAR_WINDOW_MS) row.count += 1;
      row.lastAtMs = Math.max(row.lastAtMs, atMs);
      wars.set(key, row);
    }
  }
  if (tally) { tally.theaters = theaters.size; tally.taggedFlights = tagged.size; }
  return wars;
}

// Economic casus belli (market lane B): `signals` = [{ factionID, enemyFactionID, regionID, goods, procurementWins }]
// from the stage's market read. A directed pair/region that reached ECONOMIC_GOODS on either count at two checks
// within ECONOMIC_WINDOW_MS is a war row shaped like detectWars' (count = checks, lastAtMs = newest check). The
// tension map is bounded: entries older than the window are dropped, and only the ECONOMIC_ENTRIES newest stay.
// Returns the war rows found on THIS check (not the accumulated history), so check() opens at most once per pair.
function applyEconomicTension({ state, signals, nowMs, cooling = null, markDirty = () => {} }) {
  const tension = state.economic ||= {};
  let changed = false;
  const fired = new Map();
  for (const signal of signals || []) {
    const factionID = positive(signal.factionID), enemyFactionID = positive(signal.enemyFactionID);
    const regionID = positive(signal.regionID);
    if (!factionID || !enemyFactionID || factionID === enemyFactionID || !regionID) continue;
    // A pair that just fought a campaign rests exactly like the border-tension trigger (borderTension.coolingPairs).
    if (cooling && cooling.has(`${Math.min(factionID, enemyFactionID)}:${Math.max(factionID, enemyFactionID)}`)) continue;
    const goods = positive(signal.goods), procurementWins = positive(signal.procurementWins);
    if (goods < TRADE_WAR.ECONOMIC_GOODS && procurementWins < TRADE_WAR.ECONOMIC_GOODS) continue;
    const key = `${factionID}:${enemyFactionID}:${regionID}`;
    const entry = tension[key] || { checks: [], lastAtMs: 0, goods: 0, procurementWins: 0 };
    entry.checks = (Array.isArray(entry.checks) ? entry.checks : [])
      .filter(atMs => nowMs - Number(atMs) <= TRADE_WAR.ECONOMIC_WINDOW_MS);
    entry.checks.push(nowMs);
    entry.lastAtMs = nowMs;
    entry.goods = goods;
    entry.procurementWins = procurementWins;
    tension[key] = entry;
    changed = true;
    if (entry.checks.length >= TRADE_WAR.ECONOMIC_CHECKS) {
      fired.set(key, { factionID, enemyFactionID, regionID, count: entry.checks.length, lastAtMs: nowMs, economic: true });
    }
  }
  for (const [key, entry] of Object.entries(tension)) {
    if (nowMs - Number(entry?.lastAtMs || 0) > TRADE_WAR.ECONOMIC_WINDOW_MS) { delete tension[key]; changed = true; }
  }
  const entries = Object.entries(tension);
  if (entries.length > TRADE_WAR.ECONOMIC_ENTRIES) {
    for (const [key] of entries.sort((a, b) => (Number(a[1]?.lastAtMs) || 0) - (Number(b[1]?.lastAtMs) || 0))
      .slice(0, entries.length - TRADE_WAR.ECONOMIC_ENTRIES)) {
      delete tension[key];
      changed = true;
    }
  }
  if (changed) markDirty();
  return fired;
}

// Economic pressure between empire pairs in each region (market lane B): a pure read of the market rows the stage
// already holds (no DB). Returns directed pairs
// [{ factionID, enemyFactionID, regionID, goods, procurementWins }] where
//   goods = types in the region where the enemy's faction ask undercuts this faction's ask by >= UNDERCUT, and
//   procurementWins = types the enemy is bidding for there while this faction is not.
// `stations` ({ factionID|corporationID, stationID }) adds factions that have a station in the region even before
// they list an ask there, so the cold start can name a side that has stock but no rows yet.
function economicSignals({ trades, orders, factionOf, regionOfStation, isEmpire, friendly, stations = [] }) {
  const byRegion = new Map();
  const regionOf = regionID => {
    if (!byRegion.has(regionID)) byRegion.set(regionID, { asks: new Map(), bids: new Map(), owners: new Set(), bidders: new Set() });
    return byRegion.get(regionID);
  };
  for (const row of trades || []) {
    if (row?.kind !== "sell" || row.status !== "open") continue;
    const factionID = factionOf(row.corporationID);
    const regionID = regionOfStation(row.stationID);
    if (!isEmpire(factionID) || !regionID) continue;
    const asks = regionOf(regionID).asks;
    if (!asks.has(factionID)) asks.set(factionID, new Map());
    const mine = asks.get(factionID);
    mine.set(row.typeID, Math.min(mine.get(row.typeID) ?? Infinity, Number(row.price)));
  }
  for (const order of orders || []) {
    if (order?.state !== "open") continue;
    const factionID = factionOf(order.corporationID);
    const regionID = regionOfStation(order.stationID);
    if (!isEmpire(factionID) || !regionID) continue;
    const data = regionOf(regionID);
    data.bids.set(`${factionID}:${order.typeID}`, true);
    data.bidders.add(factionID);
  }
  for (const station of stations || []) {
    const owner = Number(station.factionID) || factionOf(station.corporationID);
    const regionID = regionOfStation(station.stationID);
    if (isEmpire(owner) && regionID) regionOf(regionID).owners.add(owner);
  }
  const pairs = [];
  for (const [regionID, data] of byRegion) {
    const factions = [...new Set([...data.asks.keys(), ...data.owners, ...data.bidders])].filter(id => isEmpire(id));
    for (const a of factions) {
      for (const b of factions) {
        if (a === b || friendly(a, b)) continue;
        const own = data.asks.get(a) || new Map(), enemy = data.asks.get(b) || new Map();
        let goods = 0;
        for (const [typeID, enemyAsk] of enemy) {
          const ownAsk = own.get(typeID);
          // 1e-9: an exact 3% (100 -> 97) must count; 100 * 0.97 is 96.99999999999999 in binary.
          if (ownAsk > 0 && enemyAsk > 0 && enemyAsk <= ownAsk * (1 - TRADE_WAR.UNDERCUT) + 1e-9) goods += 1;
        }
        let procurementWins = 0;
        for (const key of data.bids.keys()) {
          const [factionID, typeID] = key.split(":").map(Number);
          if (factionID !== b) continue;
          if (!data.bids.has(`${a}:${typeID}`)) procurementWins += 1;
        }
        pairs.push({ factionID: a, enemyFactionID: b, regionID, goods, procurementWins });
      }
    }
  }
  return pairs;
}

function createTradeWars({ root, nowMs, markDirty = () => {} }) {
  const state = stateOf(root);
  const open = () => Object.values(state.campaigns).filter(c => c.status === "open");
  const openFor = factionID => open().filter(c => c.factionID === Number(factionID));
  const modesOf = campaign => campaign?.modes || {};
  const maxGoodsOf = campaign => Math.max(1, positive(campaign?.maxGoods) || TRADE_WAR.MAX_GOODS);

  // The open campaign of `factionID` covering region:type in `mode`, else null. O(open campaigns) <= factions.
  function lookup(factionID, regionID, typeID, mode) {
    for (const campaign of openFor(factionID)) {
      if (campaign.regionID !== Number(regionID)) continue;
      if (modesOf(campaign).unboundedCounted !== true &&
          Object.keys(campaign.counted || {}).length >= TRADE_WAR.MAX_COUNTED_IDS) continue;
      const line = (campaign.basket || []).find(row => row.typeID === Number(typeID) && row.mode === mode);
      if (line) return { campaign, line };
    }
    return null;
  }
  // Market lane B (R2): the 2% budget is a CAP on outstanding war-ask exposure, not just on sold units. A
  // spend-on-sold ask reserves its maximum given-up value at listing (`campaign.reserved`), so N concurrent asks
  // cannot each be sized against the same untouched room; noteSold releases the reservation as units sell.
  const reservedCents = campaign => Object.values(campaign.reserved || {})
    .reduce((sum, value) => sum + positive(value), 0);
  // Root fix (8 Dec): premium bids hold their premium exposure (`campaign.premiumReserved`, keyed `order:<id>`)
  // from placement until the filled units settle it or the bid closes, so a pile of premium bids cannot promise
  // more than the chest. A `pending:<nowMs>:<n>` key is a placement in flight (confirm moves it to its order id).
  const premiumReservedCents = campaign => Object.values(campaign.premiumReserved || {})
    .reduce((sum, value) => sum + positive(value), 0);
  // Everything a campaign has promised the war chest: already given up, plus holds not yet settled.
  const exposureCents = campaign => positive(campaign.spentCents) + reservedCents(campaign) + premiumReservedCents(campaign);
  // This campaign's own share of the chest.
  const leftCents = campaign => Math.max(0, positive(campaign.budgetCents) - exposureCents(campaign));
  const ledgerOf = factionID => (state.ledgers || {})[String(Number(factionID))] || null;
  const campaignsFor = factionID => Object.values(state.campaigns).filter(c => Number(c.factionID) === Number(factionID));
  // The faction's LAST war close (the latest closedAtMs among its campaigns): the release clock starts there,
  // not at each war's own close (coord ruling 9 Dec, H3).
  const latestCloseMs = factionID => campaignsFor(factionID)
    .reduce((latest, campaign) => Math.max(latest, Number(campaign.closedAtMs) || 0), 0);
  // Owner 8 Dec 19:13: a closed campaign's exposure counts in the chest until CHEST_RELEASE_AFTER_CLOSE_MS after
  // the faction's LAST war closed; an open campaign always counts (an open war never refreshes the chest). A
  // legacy row with no closedAtMs counts (conservative). Coord ruling 9 Dec (H2): a closed war whose asks are NOT
  // cleared keeps counting regardless of the timer -- those live asks can still sell, so their spend stays in
  // the chest.
  // Option A (owner 9 Dec, FINAL4 V2): EVERY live war order counts -- asks (`reserved`) AND premium bids
  // (`premiumReserved`) -- until it is cleared, filled or cancelled, open or closed war, whatever the timer says.
  // `ordersCleared` only tracks asks, so a closed war's bid hold must keep the row in the chest by itself.
  const hasHolds = campaign => reservedCents(campaign) > 0 || premiumReservedCents(campaign) > 0;
  const countsInChest = campaign => campaign.status === "open" ||
    !campaign.ordersCleared ||
    hasHolds(campaign) ||
    !(Number(campaign.closedAtMs) > 0) ||
    nowMs < latestCloseMs(campaign.factionID) + TRADE_WAR.CHEST_RELEASE_AFTER_CLOSE_MS;
  // The faction's room across every war it runs. No ledger yet (a save written before this fix): the per-campaign
  // share alone until the next hourly check adopts a ledger for the faction (ensureLedger below).
  // Option A (owner 9 Dec, FINAL4 V1/V3): the chest is 2% of the faction's spendable NOW (`nowLimitCents`, refreshed
  // at every hourly check), never above the limit fixed at the war start (`limitCents`). A ledger written before
  // this change has no `nowLimitCents` yet and keeps its war-start limit until the next hourly check.
  const chestLimitCents = ledger => ledger.nowLimitCents === undefined
    ? positive(ledger.limitCents)
    : Math.min(positive(ledger.limitCents), positive(ledger.nowLimitCents));
  function ledgerLeft(factionID) {
    const ledger = ledgerOf(factionID);
    if (!ledger) return Infinity;
    const used = campaignsFor(factionID)
      .filter(campaign => countsInChest(campaign))
      .reduce((sum, campaign) => sum + exposureCents(campaign), 0);
    return Math.max(0, chestLimitCents(ledger) - used);
  }
  // The hourly re-check of the chest against today's cash. Only `nowLimitCents` moves here; the war-start limit
  // (`limitCents`) is re-based only when a faction with no open war starts a new war (ensureLedger).
  function refreshChestNow(factionID, spendableCents) {
    const ledger = ledgerOf(factionID);
    if (!ledger) return;
    const nowLimitCents = Math.floor(positive(spendableCents) * TRADE_WAR.BUDGET_SHARE);
    if (ledger.nowLimitCents !== nowLimitCents) { ledger.nowLimitCents = nowLimitCents; markDirty(); }
  }
  // Both caps at once: a war action needs room in its campaign's share AND in the faction chest.
  const roomOf = campaign => Math.min(leftCents(campaign), ledgerLeft(campaign.factionID));
  // One chest per faction per war era: limit = 2% of spendable at the faction's first campaign. The campaign's
  // share (budgetCents) is split from this in check(); the ledger is what every spend path reads.
  // Coord ruling 9 Dec (H1): a faction with NO open war that starts a war is starting a NEW era, so its chest is
  // re-based on 2% of its CURRENT spendable. Closed rows still count their exposure (countsInChest); only the
  // limit moves. The 48 h release makes an old era's chest reachable again, and re-using it would let a faction
  // that fights every ~49 h spend 20% of a shrunken spendable.
  function ensureLedger(factionID, spendableCents, nowMs) {
    const key = String(Number(factionID));
    state.ledgers ||= {};
    const existing = state.ledgers[key];
    if (existing) {
      if (openFor(factionID).length === 0) {
        const rebasedCents = Math.floor(positive(spendableCents) * TRADE_WAR.BUDGET_SHARE);
        if (rebasedCents > 0 && existing.limitCents !== rebasedCents) {
          existing.limitCents = rebasedCents;
          existing.nowLimitCents = rebasedCents;
          existing.openedAtMs = nowMs;
          markDirty();
        }
      }
      return existing;
    }
    const limitCents = Math.floor(positive(spendableCents) * TRADE_WAR.BUDGET_SHARE);
    if (!(limitCents > 0)) return null;
    state.ledgers[key] = { limitCents, nowLimitCents: limitCents, openedAtMs: nowMs };
    markDirty();
    return state.ledgers[key];
  }

  // Count spend once per id; returns the cents actually counted (0 on a replay).
  function count(campaign, spendID, amountCents) {
    const id = String(spendID || "");
    if (!id || campaign.counted[id] !== undefined) return 0;
    const value = Math.max(0, Math.round(Number(amountCents) || 0));
    campaign.counted[id] = value;
    campaign.spentCents += value;
    markDirty();
    return value;
  }

  // Undercut (index.js reference hook): the campaign reference, or null when no campaign line applies.
  // The listing sizes itself with `maxUnits` so the given-up value stays within the budget.
  // Market lane B: when the campaign carries the bid floor, the price is also >= bestBid x 1.02, where `bestBid`
  // is the best regional buy order INCLUDING phantom bids -- buying the cheap war ask and selling it to a phantom
  // bid would create ISK from nowhere, so a war ask must never sit under a standing bid.
  // Root fix F3: `ownTradeID` is the trade id of an EXISTING ask being reviewed. Its own reservation is added back
  // to the room, or a live ask that reserved almost the whole chest would quote null, the daily reprice would fall
  // back to the normal price and cancel it. The listing path passes no id (nothing reserved yet).
  function undercut({ factionID, regionID, typeID, baseReference, enemyAsk, bestBid, ownTradeID = null }) {
    const hit = lookup(factionID, regionID, typeID, "undercut");
    if (!hit || !(baseReference > 0)) return null;
    const ask = Number(enemyAsk ?? hit.line.enemyAsk);
    if (!(ask > 0)) return null;
    let price = Math.max(baseReference * TRADE_WAR.UNDERCUT_FLOOR, Math.round(ask * (1 - TRADE_WAR.UNDERCUT) * 100) / 100);
    if (modesOf(hit.campaign).bidFloor === true && Number(bestBid) > 0) {
      price = Math.max(price, Math.ceil(Number(bestBid) * TRADE_WAR.BID_FLOOR_MULTIPLIER * 100 - 1e-6) / 100);
    }
    if (!(price < baseReference)) return null; // nothing given up: no campaign effect
    const perUnitCents = cents(baseReference) - cents(price);
    const own = ownTradeID ? positive((hit.campaign.reserved || {})[ownTradeID]) : 0;
    const maxUnits = perUnitCents > 0 ? Math.floor((roomOf(hit.campaign) + own) / perUnitCents) : Infinity;
    if (!(maxUnits > 0)) return null;
    return { campaignID: hit.campaign.id, reference: price, perUnitCents, maxUnits };
  }
  // The listing was created (exchange onCreated). Legacy campaigns count the given-up value once, keyed by its
  // tradeID; spend-on-sold campaigns count nothing here (still zero spend at listing) but RESERVE the ask's
  // maximum given-up value in the campaign and the faction ledger; noteSold releases the reservation per sold
  // unit and adopt() prunes it with the row (a cancel).
  function noteListing(campaignID, tradeID, perUnitCents, quantity) {
    const campaign = state.campaigns[campaignID];
    if (!campaign || !tradeID) return 0;
    if (modesOf(campaign).spendOnSold === true) {
      const value = positive(perUnitCents) * positive(quantity);
      if (!(value > 0)) return 0;
      campaign.reserved ||= {};
      campaign.reserved[tradeID] = value;
      markDirty();
      return 0;
    }
    return count(campaign, `ask:${tradeID}`, perUnitCents * positive(quantity));
  }

  // Spend on SOLD units (market lane B): the cumulative sold quantity of a war ask is quantity - remaining, on the
  // durable station-trade row. The campaign keeps the units it already counted per trade id, so a replay, a
  // restart or a repeated scan adds only the delta. Returns the units newly counted. A sale is counted whatever
  // the campaign's status (an ask that settles after the campaign closed still spends its budget); the
  // reservation it releases was taken at listing, so spentCents never passes budgetCents.
  function noteSold(trade) {
    if (!trade?.tradeWarCampaignID || !trade?.tradeID) return 0;
    const campaign = state.campaigns[trade.tradeWarCampaignID];
    if (!campaign || modesOf(campaign).spendOnSold !== true) return 0;
    const perUnitCents = positive(trade.tradeWarPerUnitCents);
    if (!(perUnitCents > 0)) return 0;
    const quantity = Math.max(0, Number(trade.quantity) || 0);
    const remaining = Math.max(0, Number(trade.vol_remaining ?? trade.remainingQuantity ?? 0));
    const sold = Math.min(quantity, Math.max(0, quantity - remaining));
    const already = Math.min(sold, positive(campaign.sold?.[trade.tradeID]));
    const delta = sold - already;
    if (!(delta > 0)) return 0;
    campaign.sold ||= {};
    campaign.sold[trade.tradeID] = sold;
    const release = perUnitCents * delta;
    campaign.reserved ||= {};
    const held = positive(campaign.reserved[trade.tradeID]);
    if (held > 0) {
      const left = held - release;
      if (left > 0) campaign.reserved[trade.tradeID] = left;
      else delete campaign.reserved[trade.tradeID];
    }
    // The released hold becomes spend: exposure stays the same, the war chest is charged. No budget clamp here:
    // the hold was sized from the room, so the sum cannot pass it, and a hidden clamp would mask an overrun.
    campaign.spentCents = positive(campaign.spentCents) + release;
    markDirty();
    return delta;
  }
  // Scan every war sell row (stage, once per run): returns the units settled this run.
  function settleSales(trades) {
    let units = 0;
    for (const trade of trades || []) units += noteSold(trade);
    return units;
  }

  // Premium (procurement hook): the premium price and the tag the order keeps, or null.
  // `openBids` (market lane B, optional function campaignID -> open tagged bids): a war-lane campaign stops adding
  // premium bids at WAR_BID_CAP, which sits beside (not inside) the normal procurement order cap.
  // Root fix: a quote needs room in the campaign share and the faction chest; the premium itself is reserved at
  // placement (reservePremiumBid), where the bid's quantity is known.
  function premium({ factionID, regionID, typeID, price, bestAsk, openBids = null }) {
    const hit = lookup(factionID, regionID, typeID, "premium");
    if (!hit || !(price > 0) || !(roomOf(hit.campaign) > 0)) return null;
    if (modesOf(hit.campaign).warLanes === true && typeof openBids === "function" &&
        positive(openBids(hit.campaign.id)) >= TRADE_WAR.WAR_BID_CAP) return null;
    let premiumPrice = Math.round(price * (1 + TRADE_WAR.PREMIUM) * 100) / 100;
    // The existing faucet guard: never at or above the best ask (bestAsk x 0.98).
    if (Number(bestAsk) > 0) premiumPrice = Math.min(premiumPrice, Math.floor(Number(bestAsk) * 0.98 * 100) / 100);
    if (!(premiumPrice > price)) return null;
    return { price: premiumPrice, tag: { campaignID: hit.campaign.id, basePrice: price } };
  }
  // Root fix: reserve a premium bid's exposure before the order is placed. `paidPrice` is the premium price the
  // bid will carry and `basePrice` the price it would have had without the war; quantity is the placed lot.
  // Returns a hold { token, campaignID } (token null when there is no premium to hold), or null when the war
  // chest has no room for it -- the caller then places no premium bid at all.
  let premiumHoldSeq = 0;
  function reservePremiumBid(campaignID, paidPrice, basePrice, quantity) {
    const campaign = state.campaigns[campaignID];
    if (!campaign) return null;
    const extraPerUnitCents = Math.max(0, cents(paidPrice) - cents(basePrice));
    const value = extraPerUnitCents * positive(quantity);
    if (!(value > 0)) return { token: null, campaignID };
    if (!(value <= roomOf(campaign))) return null;
    premiumHoldSeq += 1;
    const token = `pending:${nowMs}:${premiumHoldSeq}`;
    campaign.premiumReserved ||= {};
    campaign.premiumReserved[token] = value;
    markDirty();
    return { token, campaignID };
  }
  // The order row exists: move the placement hold onto the order id it will settle and cancel under.
  function confirmPremiumBid(hold, orderID) {
    if (!hold?.token) return false;
    const campaign = state.campaigns[hold.campaignID];
    if (!campaign?.premiumReserved || campaign.premiumReserved[hold.token] === undefined) return false;
    if (!orderID) return releasePremiumBid(hold);
    const value = positive(campaign.premiumReserved[hold.token]);
    delete campaign.premiumReserved[hold.token];
    const key = `order:${orderID}`;
    campaign.premiumReserved[key] = positive(campaign.premiumReserved[key]) + value;
    markDirty();
    return true;
  }
  // The placement failed: the hold goes back to the chest.
  function releasePremiumBid(hold) {
    if (!hold?.token) return false;
    const campaign = state.campaigns[hold.campaignID];
    if (!campaign?.premiumReserved || campaign.premiumReserved[hold.token] === undefined) return false;
    delete campaign.premiumReserved[hold.token];
    markDirty();
    return true;
  }
  // A premium bid closed (cancelled/expired/filled): its remaining hold goes back to the chest.
  function releasePremiumOrder(order) {
    const campaign = order?.tradeWar && state.campaigns[order.tradeWar.campaignID];
    const key = order?.orderID ? `order:${order.orderID}` : "";
    if (!campaign?.premiumReserved || !key || campaign.premiumReserved[key] === undefined) return false;
    delete campaign.premiumReserved[key];
    markDirty();
    return true;
  }
  // (Re)reserve an open tagged bid's remaining exposure (an existing bid newly tagged for the war, a bid placed
  // before the hold landed, or a restart that lost the hold). Idempotent: it tops the hold up to what the order
  // row still owes, releases it when the row shrank, and returns the cents newly held (0 when nothing moved).
  function reservePremiumOrder(order) {
    const tag = order?.tradeWar;
    const campaign = tag && state.campaigns[tag.campaignID];
    if (!campaign || !order.orderID) return 0;
    const remaining = positive(order.remainingQuantity);
    if (!["open", "cancelling"].includes(String(order.state || "open")) || !(remaining > 0)) return 0;
    const extra = Math.max(0, cents(order.price) - cents(tag.basePrice));
    const want = extra * remaining;
    const key = `order:${order.orderID}`;
    campaign.premiumReserved ||= {};
    const held = positive(campaign.premiumReserved[key]);
    if (want === held) return 0;
    if (want < held) {
      if (want > 0) campaign.premiumReserved[key] = want; else delete campaign.premiumReserved[key];
      markDirty();
      return 0;
    }
    const room = roomOf(campaign);
    const take = Math.min(want - held, room);
    if (take > 0) {
      campaign.premiumReserved[key] = held + take;
      markDirty();
    }
    return take;
  }
  // A premium bid filled (procurement settlement): count (paid - basePrice) x quantity once, by receipt id.
  // The filled units settle their own hold first; a fill beyond the hold (a bid placed before the fix) only
  // spends what the chest has room for -- the rest is recorded as overrun, never silently hidden.
  function noteFill(order, receiptID, quantity, paidPrice) {
    const tag = order?.tradeWar;
    const campaign = tag && state.campaigns[tag.campaignID];
    if (!campaign) return 0;
    const id = `fill:${order.orderID || ""}:${receiptID}`;
    if (campaign.counted?.[id] !== undefined) return 0;
    const extra = Math.max(0, cents(paidPrice) - cents(tag.basePrice)) * positive(quantity);
    // The room that exists BEFORE the hold is released; the release itself only changes hold into spend.
    const room = Math.max(0, roomOf(campaign));
    let release = 0;
    if (order.orderID && campaign.premiumReserved) {
      const key = `order:${order.orderID}`;
      const held = positive(campaign.premiumReserved[key]);
      release = Math.min(held, extra);
      if (release > 0) {
        if (held > release) campaign.premiumReserved[key] = held - release;
        else delete campaign.premiumReserved[key];
      }
    }
    const counted = Math.min(extra, release + room);
    const overrun = Math.max(0, extra - counted);
    campaign.counted ||= {};
    campaign.counted[id] = counted;
    campaign.spentCents = positive(campaign.spentCents) + counted;
    if (overrun > 0) campaign.overrunCents = positive(campaign.overrunCents) + overrun;
    markDirty();
    return counted;
  }

  // The hourly open/close check (stage, globally once per CHECK_MS: the stamp is one value in the state, not per
  // shard). `wars` (detectWars + economic tension wars), spendableCents(factionID), pickBasket(factionID,
  // enemyFactionID, regionID) -> basket or null (async), growBasket(campaign) -> new basket rows or null (async),
  // cancelCampaignOrders(campaign, limit), modes (the switches this world runs with), coldStartCandidates
  // ([{ factionID, enemyFactionID, regionID }], strongest first) and worldAgeMs for the cold start.
  async function check({ wars, spendableCents, pickBasket, growBasket = null, cancelCampaignOrders = async () => 0,
    modes = null, coldStartCandidates = null, worldAgeMs = 0 }) {
    if (!due()) return { skipped: true };
    state.checkedAtMs = nowMs;
    markDirty();
    const laneModes = modes ? {
      spendOnSold: modes.spendOnSold === true, warLanes: modes.warLanes === true, growth: modes.growth === true,
      twoCampaigns: modes.twoCampaigns === true, ships: modes.ships === true, bidFloor: modes.bidFloor === true,
      wideBasket: modes.wideBasket === true, unboundedCounted: modes.warLanes === true,
    } : null;
    const result = { opened: [], closed: [], grown: [], coldStarted: null };
    // Root fix: every faction already at war gets its chest row (a save written before the ledger has none); the
    // limit is 2% of its spendable at this first adoption, and the war hooks read it from the next action on.
    for (const campaign of open()) ensureLedger(campaign.factionID, spendableCents(campaign.factionID), nowMs);
    // Option A: every faction that has a chest re-reads today's cash, open war or not (closed rows still count).
    for (const key of Object.keys(state.ledgers || {})) refreshChestNow(Number(key), spendableCents(Number(key)));
    // Close first (D21 exits); a closed campaign's own orders go back to normal / are cancelled for free.
    for (const campaign of open()) {
      const war = wars.get(`${campaign.factionID}:${campaign.enemyFactionID}:${campaign.regionID}`);
      if (war) campaign.lastWarAtMs = Math.max(Number(campaign.lastWarAtMs) || 0, war.lastAtMs);
      const reason = campaign.spentCents >= campaign.budgetCents ? "BUDGET"
        : nowMs >= campaign.endsAtMs ? "TIME"
          : nowMs - (Number(campaign.lastWarAtMs) || campaign.openedAtMs) > TRADE_WAR.WAR_QUIET_MS ? "WAR_ENDED"
            : spendableCents(campaign.factionID) <= 0 ? "RESERVE" : null;
      if (!reason) continue;
      campaign.status = "closed"; campaign.closeReason = reason; campaign.closedAtMs = nowMs;
      result.closed.push(campaign);
      markDirty();
    }
    for (const campaign of Object.values(state.campaigns)) {
      if (campaign.status === "closed" && !campaign.ordersCleared) {
        const left = await cancelCampaignOrders(campaign, TRADE_WAR.CLOSE_CANCELS_PER_RUN);
        if (!(left > 0)) { campaign.ordersCleared = true; markDirty(); }
      }
      // A closed row that still holds a live order stays (FINAL4 V2b): dropping it would drop the ledger and the
      // fill would be counted nowhere.
      if (campaign.status === "closed" && campaign.ordersCleared && !hasHolds(campaign) &&
          nowMs - campaign.closedAtMs > TRADE_WAR.KEEP_CLOSED_MS) {
        delete state.campaigns[campaign.id];
        markDirty();
      }
    }
    // Basket growth (market lane B): +GROWTH_GOODS per sim day of war, toward maxGoods. A campaign opened without
    // the growth mode never grows.
    if (typeof growBasket === "function") {
      for (const campaign of open()) {
        if (modesOf(campaign).growth !== true) continue;
        const cap = maxGoodsOf(campaign);
        if ((campaign.basket || []).length >= cap) continue;
        const nextGrowAtMs = Number(campaign.nextGrowAtMs) || (Number(campaign.openedAtMs) + TRADE_WAR.GROWTH_MS);
        if (nowMs < nextGrowAtMs) continue;
        const added = await growBasket(campaign);
        if (Array.isArray(added) && added.length) {
          for (const row of added.slice(0, Math.max(0, cap - campaign.basket.length))) {
            campaign.basket.push({ ...row, addedAtMs: nowMs });
          }
          result.grown.push(campaign);
        }
        campaign.nextGrowAtMs = nextGrowAtMs + TRADE_WAR.GROWTH_MS;
        markDirty();
      }
    }
    // Open: the strongest wars of each faction without a campaign. Legacy/b27: one per faction. Market lane B:
    // MAX_CAMPAIGNS_PER_FACTION against different enemies/regions, one campaign per war pair and region.
    const campaignLimit = laneModes?.twoCampaigns === true ? TRADE_WAR.MAX_CAMPAIGNS_PER_FACTION : 1;
    const best = new Map();
    for (const war of wars.values()) {
      if (war.count < TRADE_WAR.WAR_MIN_ENGAGEMENTS || nowMs - war.lastAtMs > TRADE_WAR.WAR_WINDOW_MS) continue;
      const list = best.get(war.factionID) || [];
      list.push(war);
      best.set(war.factionID, list);
    }
    const openCampaign = async war => {
      if (openFor(war.factionID).length >= campaignLimit) return null;
      if (open().some(c => c.factionID === war.factionID && c.enemyFactionID === war.enemyFactionID &&
        c.regionID === war.regionID)) return null;
      if (open().some(c => c.factionID === war.enemyFactionID && c.enemyFactionID === war.factionID && c.regionID === war.regionID)) return null;
      const spendable = spendableCents(war.factionID);
      if (!(spendable > 0)) return null; // spendable already excludes the emergency budget (D21: reserves stay)
      // Root fix: one chest per faction (the first war of an era fixes it at 2% of spendable), split evenly
      // between the campaigns the faction may run at once; a campaign only opens when the chest still has room.
      const ledger = ensureLedger(war.factionID, spendable, nowMs);
      if (!ledger) return null;
      if (!(ledgerLeft(war.factionID) > 0)) return null;
      const budgetCents = Math.floor(chestLimitCents(ledger) / campaignLimit);
      if (!(budgetCents > 0)) return null;
      const basket = await pickBasket(war.factionID, war.enemyFactionID, war.regionID, laneModes || undefined);
      if (!basket || !basket.length) return null;
      const id = `tw:${war.factionID}:${war.enemyFactionID}:${war.regionID}:${nowMs}`;
      state.campaigns[id] = { id, factionID: war.factionID, enemyFactionID: war.enemyFactionID, regionID: war.regionID,
        basket, budgetCents, spentCents: 0, counted: {}, ...(laneModes?.spendOnSold ? { sold: {} } : {}),
        ...(laneModes ? { modes: { ...laneModes }, maxGoods: TRADE_WAR.MAX_GOODS,
          nextGrowAtMs: nowMs + TRADE_WAR.GROWTH_MS } : {}),
        openedAtMs: nowMs, endsAtMs: nowMs + TRADE_WAR.LENGTH_MS,
        lastWarAtMs: war.lastAtMs, status: "open" };
      state.firstCampaignAtMs ||= nowMs;
      result.opened.push(state.campaigns[id]);
      markDirty();
      return state.campaigns[id];
    };
    for (const factionID of [...best.keys()].sort((a, b) => a - b)) {
      const list = best.get(factionID)
        .sort((a, b) => b.count - a.count || a.regionID - b.regionID || a.enemyFactionID - b.enemyFactionID);
      for (const war of list) {
        if (openFor(factionID).length >= campaignLimit) break;
        await openCampaign(war);
      }
    }
    // Cold start (market lane B): a young world whose real triggers stay quiet gets its first war from the
    // strongest economic pair/region the stage could name. Tried at most once per hour, at most
    // COLD_START_MAX_ATTEMPTS times, and never again once one opened.
    if (laneModes && Array.isArray(coldStartCandidates) && coldStartCandidates.length && open().length === 0 &&
        worldAgeMs >= TRADE_WAR.COLD_START_AFTER_MS && !state.coldStart?.openedCampaignID && !state.firstCampaignAtMs) {
      const cold = state.coldStart ||= { firstAtMs: nowMs, attempts: 0, lastAttemptAtMs: 0 };
      if (positive(cold.attempts) < TRADE_WAR.COLD_START_MAX_ATTEMPTS && nowMs - (Number(cold.lastAttemptAtMs) || 0) >= TRADE_WAR.CHECK_MS) {
        cold.attempts = positive(cold.attempts) + 1;
        cold.lastAttemptAtMs = nowMs;
        markDirty();
        for (const candidate of coldStartCandidates) {
          const campaign = await openCampaign({ ...candidate, count: TRADE_WAR.WAR_MIN_ENGAGEMENTS, lastAtMs: nowMs, coldStart: true });
          if (campaign) { cold.openedCampaignID = campaign.id; result.coldStarted = campaign; break; }
        }
      }
    }
    // Root fix: a chest with no campaign row left belongs to no war era; the next war starts a fresh 2%.
    for (const key of Object.keys(state.ledgers || {})) {
      if (!Object.values(state.campaigns).some(c => String(c.factionID) === key)) {
        delete state.ledgers[key];
        markDirty();
      }
    }
    return result;
  }

  const isOpen = campaignID => state.campaigns[campaignID]?.status === "open";
  // The global once-per-sim-hour stamp (advisory): one value in the state, shared by every shard's stage run.
  const due = () => !(state.checkedAtMs && nowMs >= state.checkedAtMs && nowMs - state.checkedAtMs < TRADE_WAR.CHECK_MS);
  // Restart adoption (must-fix 1): spend recorded on durable rows but missing from the campaign is counted now,
  // under the same ids. Undercut: legacy rows carry tradeWarCampaignID + tradeWarPerUnitCents and counted at
  // listing; spend-on-sold rows count the SOLD quantity. Premium: tagged procurement orders keep their settled
  // fill receipts. `maintain` also drops counted ids (and the freed reservations of gone asks) whose trade/order
  // row is gone, so the maps stay bounded without the legacy MAX_COUNTED_IDS refusal.
  function adopt({ trades = [], orders = [] }) {
    let adopted = 0;
    const liveTrades = new Set(), liveOrders = new Set(), openTrades = new Set();
    for (const row of trades) {
      if (row?.kind !== "sell" || !row.tradeWarCampaignID || !row.tradeID) continue;
      liveTrades.add(String(row.tradeID));
      // R2b: only an ask still in its listing lifecycle holds budget. A cancelled/expired/repriced-out ask keeps
      // its durable row (7-day retention), so the reservation is released on the STATUS, not on the row vanishing.
      if (SELL_LIVE_STATUSES.has(String(row.status || "open"))) openTrades.add(String(row.tradeID));
      const campaign = state.campaigns[row.tradeWarCampaignID];
      if (!campaign) continue;
      if (modesOf(campaign).spendOnSold === true) adopted += noteSold(row) > 0 ? 1 : 0;
      else adopted += count(campaign, `ask:${row.tradeID}`, positive(row.tradeWarPerUnitCents) * positive(row.quantity)) > 0 ? 1 : 0;
    }
    for (const order of orders) {
      if (order?.orderID) liveOrders.add(String(order.orderID));
      if (!order?.tradeWar) continue;
      for (const [receiptID, receipt] of Object.entries(order.fillReceipts || {})) {
        if (receipt?.state === "settled") adopted += noteFill(order, receiptID, receipt.quantity, receipt.price) > 0 ? 1 : 0;
      }
    }
    let pruned = 0;
    // Root fix: premium bid holds self-heal from the order rows. A hold whose order is gone (cancelled, filled,
    // expired, or a placement that crashed before the order landed and is older than the stale window) goes back
    // to the chest; a live tagged bid with no hold (placed before the fix, newly tagged, or a lost restart write)
    // gets what the chest can still cover.
    const livePremium = new Map();
    for (const order of orders) {
      if (!order?.tradeWar || !order.orderID) continue;
      if (!["open", "cancelling"].includes(String(order.state || "open")) || !(positive(order.remainingQuantity) > 0)) continue;
      livePremium.set(`order:${order.orderID}`, order);
    }
    for (const campaign of Object.values(state.campaigns)) {
      for (const key of Object.keys(campaign.premiumReserved || {})) {
        if (key.startsWith("pending:")) {
          const atMs = Number(key.split(":")[1]) || 0;
          if (nowMs - atMs <= TRADE_WAR.PREMIUM_HOLD_STALE_MS) continue; // a placement is (or was just) in flight
          delete campaign.premiumReserved[key]; pruned++;
          continue;
        }
        if (!livePremium.has(key)) { delete campaign.premiumReserved[key]; pruned++; }
      }
    }
    for (const order of livePremium.values()) pruned += reservePremiumOrder(order) > 0 ? 1 : 0;
    for (const campaign of Object.values(state.campaigns)) {
      if (campaign.status !== "open") continue;
      for (const id of Object.keys(campaign.counted || {})) {
        if (id.startsWith("ask:") && !liveTrades.has(id.slice(4))) { delete campaign.counted[id]; pruned++; }
        if (id.startsWith("fill:")) {
          // R1: the receipt id itself carries ':' (market:seed-fill:<ns>:<saga>:npc-settlement), so parsing the
          // order id with lastIndexOf recovers a key that is never live and prunes the id every hour, recounting
          // the same settled fill. Match the live order by the id's "fill:<orderID>:" prefix instead.
          const rest = id.slice(5);
          if (![...liveOrders].some(orderID => rest.startsWith(`${orderID}:`))) { delete campaign.counted[id]; pruned++; }
        }
      }
      for (const tradeID of Object.keys(campaign.sold || {})) {
        if (!liveTrades.has(String(tradeID))) { delete campaign.sold[tradeID]; pruned++; }
      }
      // R2b: a closed ask (cancelled/expired/repriced-out) releases the budget it reserved even while its durable
      // row is retained; a sold part was already released by noteSold, the rest goes back here.
      for (const tradeID of Object.keys(campaign.reserved || {})) {
        if (!openTrades.has(String(tradeID))) { delete campaign.reserved[tradeID]; pruned++; }
      }
    }
    // Option A: a CLOSED war's ask hold now keeps its row in the chest (hasHolds), so it must be released the
    // same way as an open war's: when the ask is no longer in its listing lifecycle (cancelled on close, expired,
    // sold out -- noteSold already released the sold part) or its row is gone.
    for (const campaign of Object.values(state.campaigns)) {
      if (campaign.status === "open") continue;
      for (const tradeID of Object.keys(campaign.reserved || {})) {
        if (!openTrades.has(String(tradeID))) { delete campaign.reserved[tradeID]; pruned++; }
      }
    }
    if (pruned) markDirty();
    return adopted;
  }
  return { lookup, undercut, noteListing, noteSold, settleSales, premium, noteFill, reservePremiumBid,
    confirmPremiumBid, releasePremiumBid, releasePremiumOrder, reservePremiumOrder, adopt, check, due, openFor,
    isOpen, ledgerLeft, state };
}

// Goods of the open UNDERCUT lines of this faction's wars in this region (the industry market line builds them first).
// Parked wars (switch OFF) steer nothing.
function warGoodsOf(root, factionID, regionID) {
  const state = root?.factionMarkets?.tradeWars;
  const goods = new Set();
  if (!state || state.paused === true) return goods;
  for (const campaign of Object.values(state.campaigns || {})) {
    if (campaign?.status !== "open" || Number(campaign.factionID) !== Number(factionID) ||
        Number(campaign.regionID) !== Number(regionID)) continue;
    for (const line of campaign.basket || []) if (line?.mode === "undercut") goods.add(Number(line.typeID));
  }
  return goods;
}

// Monitor rows: open campaigns and those closed in the last 7 days.
function listCampaigns(root) {
  if (root?.factionMarkets?.tradeWars?.paused === true) return []; // parked (switch OFF): no war is shown
  return Object.values(root?.factionMarkets?.tradeWars?.campaigns || {}).map(c => ({ id: c.id, factionID: c.factionID,
    enemyFactionID: c.enemyFactionID, regionID: c.regionID, basket: (c.basket || []).map(row => ({ ...row })),
    budgetISK: c.budgetCents / 100, spentISK: c.spentCents / 100, openedAtMs: c.openedAtMs, endsAtMs: c.endsAtMs,
    status: c.status, closeReason: c.closeReason || null })).sort((a, b) => a.factionID - b.factionID);
}

// The hooks' entry point: the trade-war object only while the stage keeps state (switch on); null otherwise, so every
// hook is a no-op with the switch off or no campaign yet.
function forState(root, nowMs, markDirty) {
  return root?.factionMarkets?.tradeWars && root.factionMarkets.tradeWars.paused !== true ? createTradeWars({ root, nowMs, ...(markDirty ? { markDirty } : {}) }) : null;
}

// The enemy's lowest faction sell order in a book (faction asks are source "living_station" rows owned by a faction
// employer corporation).
function lowestEnemyAsk(book, enemyFactionID, employerOf) {
  let best = Infinity;
  for (const row of book?.sells || []) {
    const price = Number(row.price);
    if (!(price > 0) || !(Number(row.vol_remaining) > 0)) continue;
    if (employerOf(Number(row.owner_id))?.factionID !== Number(enemyFactionID)) continue;
    best = Math.min(best, price);
  }
  return Number.isFinite(best) ? best : 0;
}

// Market lane B: the best regional buy order in a book INCLUDING phantom bids (volume > 0). The war ask floor
// multiplies it by 1.02, so a war ask can never be bought and resold into an existing bid.
function bestRegionalBid(book) {
  let best = 0;
  for (const row of book?.buys || []) {
    const price = Number(row.price), volume = Number(row.vol_remaining);
    if (price > best && volume > 0) best = price;
  }
  return best;
}

module.exports = { TRADE_WAR, CATEGORY_RANK, categoryRank, createTradeWars, detectWars,
  applyEconomicTension, economicSignals, drop, pause, resume, warGoodsOf, listCampaigns, stateOf, forState, lowestEnemyAsk, bestRegionalBid };
