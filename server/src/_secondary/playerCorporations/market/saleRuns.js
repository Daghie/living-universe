"use strict";

// Sale runs: sell where the bid is (regional sales S-4, plan 4.5; spike S-0).
// The corp rents no offices away from home (decision N1), so a member carries
// the corp's goods to another region and sells them as a pilot:
//
//   take     at the goods' office, invbroker Add moves each stack from the
//            corp division into the member's hangar there (flag 4); the goods
//            are the member's now. The outbox line is handed off
//            (surplusSales.handOff, keyed by the run).
//   trip     a work trip (lib/members/workTrips) to the sale station: the
//            closest station of the winning region (NPC bids have region
//            range). Trips carry nothing, so on landing each member stack is
//            moved to the sale station's hangar with itemStore's keyed move
//            (as couriers do), one receipt per line.
//   sell     a stand-in session docked there sells each stack as the pilot
//            (PlaceMultiSellOrder, useCorp false) at the highest floor the
//            line knows: its stop (lib/market/stance: the hold line when it
//            counts, a market price; or its unit cost at the stance's margin,
//            net, so grossed up by the pilot's own sales tax), 90% of the bid
//            it went for, or what it nets at home (net too); a line with none
//            is never carried.
//            What sold is the stack's drop; what it
//            brought is the member's wallet gain across the call (proceeds
//            less the pilot's sales tax), saved before the next step.
//   pay      exactly that gain moves from the member's wallet (the mod's
//            ledger wallet) to the corp master wallet, both sides keyed by
//            the run: wages and the pilot's own ISK are never touched.
//            Logged once in "Surplus sales".
//   return   once the trip is home, what did not sell is moved back to the
//            office's station and handed back into the division it came from
//            (invbroker Add bound to the office; no StackAll), paid or not:
//            a payment a wallet refused is tried again each pass (new keys
//            after a corp refusal, whose debit is undone), holding nobody.
//            A sale job's returned units wait to be sold again after a pause.
//   A take eve.js refuses pauses its line (RETRY_MS) before another run.
//   A member no longer in the corp (kicked, left) has no stand-in session:
//   its goods go back without one, keyed into the office division
//   (goods.dropBack, playerCorpHome.dropToHangar), so they never sit in the
//   ex-member's hangar. Such a line is lost only on a definite refusal (not
//   ambiguous) with nothing left at its itemID; an ambiguous one (the drop's
//   record could not be read, or the call threw) is tried again next pass.
//
// Producer "salerun" (one order per sale station, `salerun:<stationID>`,
// type "salerun", kind "travel"): the outbox lines a sale run should carry
// (surplusSales.runLines). Urgent when a line is a floor sale, else normal.
// Consumer "salerun": a free industrialist, the Trader sub first, then a
// Hauler, then any other; within a sub the one whose load brings most (what
// its ship carries at what it nets after its own sales tax, so of two equal
// ships the pilot with more Accounting), then the closest. Its cargo caps the
// load (loadFor): a floor sale's lines first as long as the load still makes
// the minimum gain (the run flies for its cash), then the lines that gain most
// a m3; when that order does not make it, gain a m3 alone decides, so a
// valuable line that gains little never crowds out the one that pays the trip.
//
// The pilot's tax. The lines are tagged at the corp's main trader's sales tax;
// the pilot who goes pays its own. It takes only the lines it can sell: the
// order's price at its tax (priceOf) is at or under the bid the run goes for,
// and after its tax and the haul a unit still nets its unit cost's stop and
// more than at home. And the load it would take must bring SALE_RUN_MIN_GAIN
// at its tax. A pilot with nothing to take is no fit, whatever its sub, so one
// who would bring the goods back never goes before one who would sell them;
// with no other free the order waits and says why. A line is tagged in the
// first place only when some industrialist of the corp who could fly a run,
// free or not, has such a load with the line among what it sells (flyable).
// A pilot whose tax cannot be read is taken to pay SALE_TAX_RATE.
//
// What left the corp for good, sold or lost on the way, is taken off its unit
// cost (sales.takeCost, not a floor sale's lines): asked each pass until it
// answers, under a key of the run and line that counts once, and the run's
// record stays until every line has been. A line's unsold rest that is gone on
// the way back counts as lost.
//
// Bid volume: a run carries no more of a type than the region's best bid
// takes (the price board's quantity, line.run.bidQuantity; 0: not known, no
// cap), less what runs to the same station not yet sold there carry. A sale
// that leaves units unsold tells the board (deps.onBidGone(regionID,
// typeID)), as does a sale that sold any (the bid's volume is smaller now),
// which drops its cached read so the region is read again instead of trusted
// for the rest of the day.
//
// Pressure (corp selling v2, V-6): the route cuts a line's units to what
// sells before the curve reaches its stop (line.run.bidQuantity), and every
// unit a run sells is recorded with the anchor the route saw
// (deps.onSold), so the next pass sees the region's bid pushed down.
//
// Minimum gain: no order for a station whose load would bring less than
// SALE_RUN_MIN_GAIN ISK (deps.minGain) more than selling at home
// (sum of units x (net - homeNet)); a member is held for the whole trip.
//
// Saved at /saleRuns/<corpID>/<runID> before each call: the run's stage
// (taking, taken, moved, sold, paid, returning) and each line's (planned,
// taking, taken, moved, selling, sold, carrying, handing, returned; failed,
// lost). A restart reads a cut-off call back from the stacks and the
// receipts: a take from the corp stack's drop, a sale from the member stack's
// drop (its proceeds from the wallet gain, never more than the bid it went
// for would pay), a payment by its keys. Nothing is taken or paid twice.
// Goods that are gone when the run reaches them (the ship lost) are the
// corp's loss, logged once.

const { attemptCommandID } = require("../playerCorpPrograms");
const { WALLET_KEY_PREFIX } = require("../standin/standIn");
const model = require("./pressureModel");
const { professionsOf } = require("../jobs/workQueue");
const { SALE_TAX_RATE } = require("./saleRoute");
const { clears, lowestBid, orderPrice, passStop } = require("./stance");

const SALE_RUN_PRODUCER = "salerun";
const SALE_RUN_TYPE = "salerun";
const SALE_RUN_ACTION = "salerun";
// A run must bring at least this much more than selling at home (ISK a run).
const SALE_RUN_MIN_GAIN = 5_000_000;
const CORP_WALLET_KEY = 1000;
const PLAYER_DONATION_ENTRY_TYPE = 10;
const PLANNING_TABLE = "playerCorpPlanning";
// The cost of a member who is not the run's first choice: Trader, Hauler, others.
const SALE_RUN_TIER_COST = 1_000_000;
// A share of the load left behind costs more than any number of jumps.
const SALE_RUN_SHARE_COST = 100;
// What flyable knows of a corp's pilots is read again after this long, and a
// pilot's sales tax after ten minutes (a fit and a start read it as it is).
const PILOTS_MS = 60 * 1000;
const PILOT_TAX_MS = 10 * 60 * 1000;
// A load counts as at most this many times the order's own gain when members are compared.
const MAX_GAIN_SHARE = 2;
const ROLES = Object.freeze(["trader", "hauler", "industrialist"]);
// The run's stages before its goods are sold and paid for.
// A payment the member's wallet refuses (its ISK spent) is tried again each
// pass this many times, then ended; a payment the corp definitely refuses is
// tried under this many keys (attempts, each a debit and an undo), then ended.
// An ended payment closes the run with its ISK left with the member (one
// warning, run.unpaidIsk), never a loop and never a journal flood.
const DEBIT_REFUSAL_LIMIT = 10;
const PAY_ATTEMPT_LIMIT = 5;
const OPEN_STAGES = new Set(["taking", "taken", "moved", "sold"]);

const toId = (value) => Math.trunc(Number(value)) || 0;
const roundIsk = (value) => Math.round((Number(value) || 0) * 100) / 100;
const numberWords = (value) => Number(value).toLocaleString("en-US");

function createSaleRuns(deps = {}) {
  const { sales, goods, wallets, corpWallet, workTrips } = deps;
  if (!sales || typeof sales.runLines !== "function" || typeof sales.handOff !== "function") throw new TypeError("createSaleRuns requires sales");
  for (const name of ["take", "memberStacks", "quantityOf", "ownerOf", "move", "sell", "handBack"]) {
    if (!goods || typeof goods[name] !== "function") throw new TypeError(`createSaleRuns requires goods.${name}`);
  }
  if (!wallets || typeof wallets.getBalance !== "function" || typeof wallets.post !== "function") throw new TypeError("createSaleRuns requires wallets");
  if (!corpWallet || typeof corpWallet.adjust !== "function") throw new TypeError("createSaleRuns requires corpWallet");
  if (!workTrips || typeof workTrips.start !== "function" || typeof workTrips.has !== "function") throw new TypeError("createSaleRuns requires workTrips");
  if (!deps.repo) throw new TypeError("createSaleRuns requires repo");
  const repo = deps.repo;
  const table = deps.table || PLANNING_TABLE;
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const log = deps.log || null;
  const cargoOf = typeof deps.cargoOf === "function" ? deps.cargoOf : () => 0;
  const jumpsBetween = typeof deps.jumpsBetween === "function" ? deps.jumpsBetween : () => null;
  const baseStationOf = typeof deps.baseStationOf === "function" ? deps.baseStationOf : null;
  const hqStationOf = typeof deps.hqStationOf === "function" ? deps.hqStationOf : () => 0;
  const onBidGone = typeof deps.onBidGone === "function" ? deps.onBidGone : null;
  // V-6, optional: onSold({ typeID, stationID, regionID, quantity, anchor | value }), each unit a run sold.
  const onSold = typeof deps.onSold === "function" ? deps.onSold : null;
  // LU, optional: topBid(typeID, stationID, quantity) -> (Promise of) the
  // best bid the sale station has now that takes quantity units (its minimum
  // volume no more than that), or null. Read just before a sale: no fill can
  // pay more a unit, so it caps the corp's share when the call does not report it.
  const topBid = typeof deps.topBid === "function" ? deps.topBid : null;
  // b3 (14 Dec), optional: ready() -> false while the server is still starting. A sale at the sale station is the market's
  // (PlaceMultiSellOrder reads the book from the daemon): a cold-boot freeze of 30-45 s made that read time out and
  // log an ERROR with nothing sold. Until start-up has settled the trip's arrival answers "retry" (asked again next
  // pass, the goods stay with the member); it touches no market and changes no state.
  const ready = typeof deps.ready === "function" ? () => { try { return deps.ready() !== false; } catch (_) { return true; } } : () => true;
  const minGain = deps.minGain !== undefined && Number(deps.minGain) >= 0 ? Number(deps.minGain) : SALE_RUN_MIN_GAIN;
  // isMember(corpID, memberID): the member is active in that corp (default:
  // always; then goods always go back through the member's session).
  const isMember = typeof deps.isMember === "function" ? (corpID, memberID) => {
    try {
      return Boolean(deps.isMember(corpID, memberID));
    } catch (_) {
      return true;
    }
  } : () => true;
  const named = (fn, fallback) => (...args) => {
    try {
      return String((typeof fn === "function" && fn(...args)) || fallback(...args));
    } catch (_) {
      return fallback(...args);
    }
  };
  const typeName = named(deps.typeName, (typeID) => `type ${typeID}`);
  const stationName = named(deps.stationName, (stationID) => `station ${stationID}`);
  const regionName = named(deps.regionName, (regionID) => `region ${regionID}`);
  // The pilot's sales tax there, null when it cannot be read (no reader at
  // all: no tax). A null one prices as SALE_TAX_RATE, and caps the proceeds as
  // none: what the corp is paid is never cut by a guess.
  const knownTax = (memberID, stationID) => {
    if (typeof deps.taxRate !== "function") return 0;
    try {
      const read = deps.taxRate(memberID, stationID);
      const rate = read === null || read === undefined ? NaN : Number(read);
      return Number.isFinite(rate) ? Math.max(0, Math.min(0.99, rate)) : null;
    } catch (_) {
      return null;
    }
  };
  const taxRate = (memberID, stationID) => knownTax(memberID, stationID) ?? SALE_TAX_RATE;
  // "<corpID>:<runID>" while a step of that run runs in this process.
  const busy = new Set();

  const warn = (message) => {
    if (log) log.warn(`[salerun] ${message}`);
  };
  const info = (message) => {
    if (log && typeof log.info === "function") log.info(`[salerun] ${message}`);
  };

  // ---- the records ----

  const runPath = (corpID, runID) => `/saleRuns/${corpID}/${runID}`;

  function readRun(corpID, runID) {
    try {
      const result = repo.read(table, runPath(corpID, runID));
      return result && result.success && result.data && Array.isArray(result.data.lines) ? result.data : null;
    } catch (error) {
      warn(`corp=${corpID} run ${runID} unreadable: ${error.message}`);
      return null;
    }
  }

  // The corp's runs; throws when the store cannot be read (listRuns answers
  // [] then, claimedItemIDs must not).
  function readRuns(corpID) {
    const result = repo.read(table, `/saleRuns/${corpID}`);
    const data = result && result.success && result.data && typeof result.data === "object" ? result.data : {};
    return Object.values(data).filter((run) => run && typeof run === "object" && run.runID && Array.isArray(run.lines))
      .sort((a, b) => String(a.runID).localeCompare(String(b.runID)));
  }

  function listRuns(corpID) {
    try {
      return readRuns(corpID);
    } catch (error) {
      warn(`corp=${corpID} runs unreadable: ${error.message}`);
      return [];
    }
  }

  // The office stacks open runs still name, for a drop's Stack All
  // (playerCorpHome.dropToHangar through wiring's claimedItemIDs) to leave be:
  // a line's corp stack while it is planned or being taken, and the stack
  // being handed back. A "carrying" line's stack is the member's own, in its
  // hangar, never in an office division: left out. Throws when the runs
  // cannot be read, so the drop stacks nothing rather than merge a run's stack.
  function claimedItemIDs(corporationID) {
    const ids = new Set();
    for (const run of readRuns(toId(corporationID))) {
      for (const line of run.lines || []) {
        const id = line.stage === "planned" || line.stage === "taking" ? toId(line.sourceItemID)
          : line.stage === "handing" ? toId(line.itemID) : 0;
        if (id > 0) ids.add(id);
      }
    }
    return ids;
  }

  function save(run) {
    try {
      const result = repo.write(table, runPath(run.corporationID, run.runID), run);
      return !(result && result.success === false);
    } catch (error) {
      warn(`corp=${run.corporationID} run ${run.runID} not saved: ${error.message}`);
      return false;
    }
  }

  function drop(run) {
    try {
      repo.remove(table, runPath(run.corporationID, run.runID));
    } catch (error) {
      warn(`corp=${run.corporationID} run ${run.runID} not removed: ${error.message}`);
    }
  }

  // Saves the line (by index) into the run, then the run.
  function saveLine(run, index, line) {
    run.lines = run.lines.map((entry, at) => (at === index ? line : entry));
    return save(run);
  }

  const quantityOf = (itemID) => {
    try {
      return Math.max(0, toId(goods.quantityOf(toId(itemID))));
    } catch (_) {
      return 0;
    }
  };
  const ownerOf = (itemID) => {
    try {
      return toId(goods.ownerOf(toId(itemID)));
    } catch (_) {
      return 0;
    }
  };
  const balanceOf = (memberID) => {
    const balance = Number(wallets.getBalance(memberID));
    return Number.isFinite(balance) ? balance : null;
  };
  // ISK that landed in the member's ledger wallet since `sinceMs` and is not a
  // stand-in (market) credit: wages and the like, never the sale's own.
  const otherCreditsSince = (memberID, sinceMs) => {
    if (!(Number(sinceMs) > 0) || typeof wallets.getWallet !== "function") return 0;
    try {
      const journal = (wallets.getWallet(memberID) || {}).journal || [];
      // A wage that repaid a debt raised the balance by amount - repaid only.
      return roundIsk(journal.reduce((sum, entry) => (entry && Number(entry.amount) > 0 && Number(entry.atMs) >= Number(sinceMs) &&
        !String(entry.key || "").startsWith(WALLET_KEY_PREFIX) && !String(entry.key || "").startsWith("playerCorp:salerun:")
        ? sum + Math.max(0, Number(entry.amount) - (Number(entry.repaid) || 0)) : sum), 0));
    } catch (_) {
      return 0;
    }
  };
  const debitRefusals = new Map(); // `${corp}:${run}` -> passes in a row the member's debit was refused
  const refOf = (orderID) => `travel:${orderID}`;
  const keyOf = (run, what) => `playerCorp:salerun:${run.corporationID}:${run.runID}:${what}`;

  // ---- the producer ----

  // The tagged lines for a sale station (0: for every one), not cut to its bids.
  function taggedFor(corpID, stationID = 0) {
    let lines = [];
    try {
      lines = sales.runLines(corpID) || [];
    } catch (error) {
      warn(`corp=${corpID} run lines unreadable: ${error.message}`);
      return [];
    }
    return lines.filter((line) => line && line.run && toId(line.run.stationID) && (!stationID || toId(line.run.stationID) === stationID) &&
      hasFloor(line.run));
  }

  // The stop's two parts of a run tag or a run's line (lib/market/stance
  // stopParts). One saved before they were kept apart has only holdBelow,
  // net of the main trader's tax.
  const stopOf = (line) => (line.holdGross === undefined && line.costNet === undefined
    ? { gross: 0, net: Math.max(0, Number(line.holdBelow) || 0) }
    : { gross: Math.max(0, Number(line.holdGross) || 0), net: Math.max(0, Number(line.costNet) || 0) });
  // A run tag the sale's floor price can be known from (priceOf): the bid it
  // goes for, its stop or what the goods net at home.
  const hasFloor = (tag) => Number(tag.bid) > 0 || lowestBid(stopOf(tag)) > 0 || Number(tag.homeNet) > 0;
  const unitGain = (line) => (Number(line.run.net) || 0) - (Number(line.run.homeNet) || 0);
  const gainOf = (lines) => lines.reduce((sum, line) => sum + toId(line.quantity) * unitGain(line), 0);

  // The line as a pilot with this sales tax would take it: at what a unit
  // nets it and, for a good of known unit cost with the region's curve, only
  // as many units as sell before the next one is under the stop at its tax
  // (V-6; the hold line is the same at any tax, and the tag has its cut). null when the pilot would
  // not sell it where the run goes (see the header, "The pilot's tax").
  function pilotLine(line, rate) {
    const tag = line.run;
    const price = priceOf(tag, rate);
    if (price === null || (Number(tag.bid) > 0 && price > Number(tag.bid))) return null;
    // A tag saved without its terms says only what it nets: the price decides.
    if (tag.taxRate === undefined || !(Number(tag.gross) > 0)) return line;
    const stop = stopOf(tag);
    const haul = Math.max(0, Number(tag.haul) || 0);
    const net = Number(tag.gross) * (1 - rate) - haul;
    if (!clears(stop, { bid: Number(tag.gross), tax: rate, haul }) || !(net > (Number(tag.homeNet) || 0))) return null;
    let { bidQuantity } = tag;
    if (stop.net > 0 && Number(tag.anchor) > 0 && tag.pressure !== undefined) {
      const stopPrice = passStop(stop, lowestBid(stop, { tax: rate, haul }), Number(tag.anchor));
      const units = model.maxQuantityToPrice({ anchor: Number(tag.anchor), pressure: Number(tag.pressure), stopPrice });
      if (!(units > 0)) return null;
      if (Number.isFinite(units)) bidQuantity = toId(bidQuantity) > 0 ? Math.min(toId(bidQuantity), units) : units;
    }
    return { ...line, run: { ...tag, net, bidQuantity } };
  }

  // The lines for one sale station such a pilot would take, of `tagged`.
  const linesFor = (corpID, stationID, rate, tagged = taggedFor(corpID, stationID), runs = undefined) =>
    capByBid(corpID, stationID, tagged.map((line) => pilotLine(line, rate)).filter(Boolean), runs);

  // The pilots of the corp who could fly a run, free or not: { memberID,
  // cargo, base }; null when they cannot be read. An industrialist whose own
  // work a run is, with a cargo hold (the dispatcher's rule for trips).
  const pilotsCache = new Map(); // corpID -> { atMs, pilots }
  function pilotsOf(corpID) {
    if (typeof deps.members !== "function") return null;
    const cached = pilotsCache.get(corpID);
    if (cached && now() - cached.atMs < PILOTS_MS) return cached.pilots;
    let pilots = null;
    try {
      pilots = (deps.members(corpID) || [])
        .filter((member) => member && member.career === "industrialist" && professionsOf(member).own.some((role) => ROLES.includes(role)))
        .map((member) => ({ memberID: toId(member.memberID), cargo: holdOf(corpID, member), base: baseOf(corpID, member) }))
        .filter((pilot) => pilot.memberID && pilot.cargo > 0 && pilot.base);
    } catch (error) {
      warn(`corp=${corpID} pilots unreadable: ${error.message}`);
    }
    if (pilotsCache.size > 200) pilotsCache.clear();
    pilotsCache.set(corpID, { atMs: now(), pilots });
    return pilots;
  }

  const taxCache = new Map(); // `${memberID}:${stationID}` -> { atMs, rate }
  function keptTax(memberID, stationID) {
    const key = `${memberID}:${stationID}`;
    const cached = taxCache.get(key);
    if (cached && now() - cached.atMs < PILOT_TAX_MS) return cached.rate;
    const rate = taxRate(memberID, stationID);
    if (taxCache.size > 5_000) taxCache.clear();
    taxCache.set(key, { atMs: now(), rate });
    return rate;
  }

  // The pilots worth asking for a station: those who can get there, less any
  // with no lower tax and no bigger hold than another.
  function bestPilots(corpID, stationID, pilots) {
    const reach = new Map(); // base -> whether there is a route
    const able = [];
    for (const pilot of pilots) {
      if (!reach.has(pilot.base)) reach.set(pilot.base, jumpsTo(pilot.base, stationID) !== null);
      if (reach.get(pilot.base)) able.push({ cargo: pilot.cargo, rate: keptTax(pilot.memberID, stationID) });
    }
    able.sort((a, b) => a.rate - b.rate || b.cargo - a.cargo);
    const best = [];
    for (const pilot of able) if (!best.length || pilot.cargo > best[best.length - 1].cargo) best.push(pilot);
    return best;
  }

  // Which of `lines` (as sales.runLines lists them, not tagged yet or tagged)
  // a run could carry: those that some pilot who could fly one (pilotsOf)
  // would sell, and whose load of them makes the minimum gain. A Set of the
  // lines' indexes; null when the pilots cannot be read.
  function flyable(corporationID, lines) {
    const corpID = toId(corporationID);
    const pilots = pilotsOf(corpID);
    if (!pilots) return null;
    const out = new Set();
    const byStation = new Map();
    (lines || []).forEach((line, index) => {
      const stationID = toId(line && line.run && line.run.stationID);
      if (!stationID || !hasFloor(line.run)) return;
      if (!byStation.has(stationID)) byStation.set(stationID, []);
      byStation.get(stationID).push({ ...line, index });
    });
    const runs = byStation.size && pilots.length ? listRuns(corpID) : [];
    for (const [stationID, tagged] of byStation) {
      for (const pilot of bestPilots(corpID, stationID, pilots)) {
        const own = linesFor(corpID, stationID, pilot.rate, tagged, runs);
        const load = loadFor(own, pilot.cargo);
        if (load.length && gainOf(load) >= minGain) for (const line of own) out.add(line.index);
      }
    }
    return out;
  }

  // Units of each type the runs to `stationID` carry and have not sold yet:
  // Map typeID -> quantity.
  function inFlight(corpID, stationID, runs = listRuns(corpID)) {
    const units = new Map();
    for (const run of runs) {
      if (toId(run.stationID) !== stationID || !OPEN_STAGES.has(run.stage) || run.stage === "sold") continue;
      for (const line of run.lines) {
        if (!["planned", "taking", "taken", "moved", "selling"].includes(line.stage)) continue;
        units.set(toId(line.typeID), (units.get(toId(line.typeID)) || 0) + toId(line.quantity));
      }
    }
    return units;
  }

  // The lines for one sale station, cut to what the region's best bid takes
  // (less what runs there carry already), the best gain a unit first. A type
  // whose bid volume is not known is not cut.
  function capByBid(corpID, stationID, lines, runs) {
    const carried = inFlight(corpID, stationID, runs);
    const left = new Map(); // typeID -> units the bid still takes
    for (const line of lines) {
      const bidQuantity = toId(line.run.bidQuantity);
      if (bidQuantity > 0) left.set(line.typeID, Math.max(left.get(line.typeID) || 0, bidQuantity));
    }
    for (const [typeID, quantity] of left) left.set(typeID, Math.max(0, quantity - (carried.get(typeID) || 0)));
    const out = [];
    for (const line of [...lines].sort((a, b) => unitGain(b) - unitGain(a) || a.itemID - b.itemID)) {
      const room = left.has(line.typeID) ? left.get(line.typeID) : Infinity;
      const quantity = Math.min(toId(line.quantity), room);
      if (!(quantity > 0)) continue;
      out.push(quantity === toId(line.quantity) ? line : { ...line, quantity });
      if (left.has(line.typeID)) left.set(line.typeID, room - quantity);
    }
    return out;
  }

  // The orders the producer wants open: one per sale station.
  function orders(corporationID) {
    const corpID = toId(corporationID);
    if (!corpID) return [];
    const byStation = new Map();
    for (const line of taggedFor(corpID)) {
      const stationID = toId(line.run.stationID);
      if (!byStation.has(stationID)) byStation.set(stationID, []);
      byStation.get(stationID).push(line);
    }
    const out = [];
    const runs = byStation.size ? listRuns(corpID) : []; // read once for every station
    for (const [stationID, all] of [...byStation].sort((a, b) => a[0] - b[0])) {
      const lines = capByBid(corpID, stationID, all, runs);
      // Nothing the bid still takes, or too little gained for a member's trip.
      if (!lines.length || gainOf(lines) < minGain) continue;
      const units = new Map();
      for (const line of lines) units.set(line.typeID, (units.get(line.typeID) || 0) + toId(line.quantity));
      const names = [...units].map(([typeID, quantity]) => `${numberWords(quantity)} ${typeName(typeID)}`);
      const regionID = toId(lines[0].run.regionID);
      const more = gainOf(lines);
      const where = `${stationName(stationID)} (${regionName(regionID, stationID)})`;
      out.push({
        orderID: `${SALE_RUN_TYPE}:${stationID}`,
        type: SALE_RUN_TYPE,
        label: `Sale run to ${stationName(stationID)}`.slice(0, 120),
        priority: lines.some((line) => line.urgent) ? "urgent" : "normal",
        reason: `carry ${names.length} line${names.length === 1 ? "" : "s"} to ${where}: ${names.join(", ")}; about ${numberWords(Math.round(more))} ISK more than at home after hauling`.slice(0, 240),
        payload: { stationID, regionID },
      });
    }
    return out;
  }

  // ---- the consumer ----

  function baseOf(corpID, member) {
    let base = 0;
    if (baseStationOf) {
      try {
        base = toId(baseStationOf(corpID, member));
      } catch (_) {
        base = 0;
      }
    }
    return base || toId(member && member.homeStationID) || toId(hqStationOf(corpID));
  }

  function holdOf(corpID, member) {
    try {
      return Math.max(0, Number(cargoOf(corpID, member)) || 0);
    } catch (_) {
      return 0;
    }
  }

  // Jumps from a base to a sale station, null when there is no route.
  function jumpsTo(base, stationID) {
    let jumps = null;
    try {
      jumps = base ? jumpsBetween(base, stationID) : null;
    } catch (_) {
      jumps = null;
    }
    return jumps === null || !Number.isFinite(Number(jumps)) ? null : Number(jumps);
  }

  const tierOf = (member) => (member && member.sub === "trader" ? 0 : member && member.sub === "hauler" ? 1 : 2);

  function fit(corporationID, order, member) {
    const corpID = toId(corporationID);
    const stationID = toId(order && order.payload && order.payload.stationID);
    if (!corpID || !stationID || !toId(member && member.memberID)) return null;
    if (!member || member.career !== "industrialist") return null;
    const tagged = taggedFor(corpID, stationID);
    const lines = capByBid(corpID, stationID, tagged);
    if (!lines.length || gainOf(lines) < minGain) return null;
    const cargo = holdOf(corpID, member);
    if (!(cargo > 0)) return { blocked: "no free industrialist has a ship with a cargo hold", closeness: 0 };
    const jumps = jumpsTo(baseOf(corpID, member), stationID);
    if (jumps === null) return { blocked: `no route to ${stationName(stationID)}`, closeness: 1 };
    const rate = taxRate(toId(member.memberID), stationID);
    const own = linesFor(corpID, stationID, rate, tagged);
    const percent = `${Math.round(rate * 1000) / 10}%`;
    if (!own.length) {
      return { blocked: `a free pilot's ${percent} sales tax leaves no profit: one with more Accounting must sell at ${stationName(stationID)}`, closeness: 2 };
    }
    const gain = gainOf(loadFor(own, cargo));
    if (gain < minGain) {
      return { blocked: `a free pilot's load (its hold, ${percent} sales tax) gains under ${numberWords(minGain)} ISK at ${stationName(stationID)}`, closeness: 3 };
    }
    const whole = gainOf(lines);
    const share = whole > 0 ? Math.min(MAX_GAIN_SHARE, gain / whole) : 1;
    const cost = tierOf(member) * SALE_RUN_TIER_COST + Math.round((1 - share) * 1000) * SALE_RUN_SHARE_COST + Math.min(99, Math.max(0, jumps));
    return { cost, data: { travel: stationID, cargoM3: cargo } };
  }

  const hold = (corporationID, order) => ({
    kind: "travel", ref: refOf(order.orderID), label: `Work trip: ${order.label || order.orderID}`.slice(0, 120),
  });

  // Lines in the order given into a cargo of `cargoM3`, each cut to what still fits.
  function fill(lines, cargoM3) {
    let left = Number(cargoM3) > 0 ? Number(cargoM3) : Infinity;
    const out = [];
    for (const line of lines) {
      const unit = Math.max(0, Number(line.run.unitVolume) || 0);
      const fits = unit > 0 ? Math.floor((left + 1e-9) / unit) : toId(line.quantity);
      const quantity = Math.min(toId(line.quantity), fits);
      if (!(quantity > 0)) continue;
      out.push({ ...line, quantity });
      left -= quantity * unit;
    }
    return out;
  }

  // The load a cargo of `cargoM3` carries (see the header): a floor sale's
  // lines first, else by gain a m3 alone, else the one line that gains most
  // (a big unit may beat several dense small ones); the first that makes the
  // minimum gain, or the one that gains most when none does.
  function loadFor(lines, cargoM3) {
    const total = (line) => toId(line.quantity) * unitGain(line);
    const perM3 = (line) => {
      const unit = Math.max(0, Number(line.run.unitVolume) || 0);
      return unit > 0 ? unitGain(line) / unit : Infinity;
    };
    const dense = [...lines].sort((a, b) => (perM3(a) === perM3(b) ? 0 : perM3(b) - perM3(a)) || total(b) - total(a) || a.itemID - b.itemID);
    const urgent = dense.filter((line) => line.urgent);
    const fillOrders = [
      ...(urgent.length && urgent.length < dense.length ? [[...urgent, ...dense.filter((line) => !line.urgent)]] : []),
      dense,
      ...(dense.length > 1 ? dense.map((line) => [line]) : []),
    ];
    let best = [];
    for (const order of fillOrders) {
      const load = fill(order, cargoM3);
      if (load.length && gainOf(load) >= minGain) return load;
      if (gainOf(load) > gainOf(best)) best = load;
    }
    return best;
  }

  async function start(corporationID, order, member, data = null) {
    const corpID = toId(corporationID);
    const memberID = toId(member && member.memberID);
    const stationID = toId(order && order.payload && order.payload.stationID);
    if (!corpID || !memberID || !stationID) return { success: false, errorMsg: "SALE_RUN_ORDER_INVALID" };
    const load = loadFor(linesFor(corpID, stationID, taxRate(memberID, stationID)), data && data.cargoM3);
    if (!load.length || gainOf(load) < minGain) return { success: false, errorMsg: "SALE_RUN_NOTHING_TO_CARRY" };
    const run = {
      corporationID: corpID,
      runID: `${stationID}-${memberID}-${now()}`,
      orderID: order.orderID,
      ref: refOf(order.orderID),
      label: String(order.label || order.orderID).slice(0, 120),
      memberID,
      stationID,
      regionID: toId(load[0].run.regionID),
      stage: "taking",
      startedAtMs: now(),
      lines: load.map((line) => ({
        saleKey: line.saleKey, sourceItemID: line.itemID, typeID: line.typeID, quantity: toId(line.quantity),
        fromStationID: toId(line.fromStationID), flagID: toId(line.flagID), urgent: Boolean(line.urgent),
        bid: Number(line.run.bid) || 0, net: roundIsk(line.run.net), homeNet: Number(line.run.homeNet) || 0,
        holdGross: stopOf(line.run).gross, costNet: stopOf(line.run).net,
        unitVolume: Number(line.run.unitVolume) || 0, ...(Number(line.run.anchor) > 0 ? { anchor: Number(line.run.anchor) } : {}), stage: "planned",
      })),
    };
    if (!save(run)) return { success: false, errorMsg: "SALE_RUN_NOT_SAVED" };
    const key = `${corpID}:${run.runID}`;
    busy.add(key);
    try {
      await takeAll(run);
      if (!run.lines.some((line) => line.stage === "taken")) {
        drop(run);
        return { success: false, errorMsg: "SALE_RUN_NOTHING_TAKEN" };
      }
      run.stage = "taken";
      save(run);
      return setOff(run, member);
    } finally {
      busy.delete(key);
    }
  }

  // The trip to the sale station. Refused: the goods go back at once.
  async function setOff(run, member) {
    const started = workTrips.start(run.corporationID, member || { memberID: run.memberID }, {
      toStationID: run.stationID,
      ref: run.ref,
      label: run.label,
      then: { action: SALE_RUN_ACTION, payload: { runID: run.runID } },
    });
    if (started && started.success) {
      info(`corp=${run.corporationID} member=${run.memberID} run ${run.runID}: carrying ${run.lines.filter((line) => line.stage === "taken").length} line(s) to ${stationName(run.stationID)}`);
      return { success: true, ref: started.ref };
    }
    warn(`corp=${run.corporationID} member=${run.memberID} run ${run.runID}: no trip (${(started && started.errorMsg) || "refused"}); the goods go back`);
    run.stage = "returning";
    run.noTrip = true;
    save(run);
    await returnGoods(run);
    return { success: false, errorMsg: (started && started.errorMsg) || "WORK_TRIP_NOT_STARTED" };
  }

  // Done once the trip is over and the run is past its take: a payment
  // still due or goods still to hand back are the producer's, each pass,
  // and hold nobody.
  function finished(corporationID, order) {
    const corpID = toId(corporationID);
    const memberID = toId(order && order.memberID);
    if (workTrips.has(corpID, memberID, order && order.hold ? order.hold.ref : refOf(order && order.orderID))) return false;
    return !listRuns(corpID).some((run) => run.orderID === (order && order.orderID) && toId(run.memberID) === memberID &&
      (run.stage === "taking" || run.stage === "taken"));
  }

  // ---- take ----

  // Member stacks of a type at a station that no other line of the run holds.
  function freeMemberStacks(run, typeID, stationID) {
    const held = new Set(run.lines.map((line) => toId(line.itemID)).filter(Boolean));
    let stacks = [];
    try {
      stacks = goods.memberStacks(run.memberID, stationID) || [];
    } catch (_) {
      stacks = [];
    }
    return stacks.filter((item) => toId(item.typeID) === typeID && !held.has(toId(item.itemID)))
      .sort((a, b) => toId(b.itemID) - toId(a.itemID));
  }

  // A take a restart cut off: what left the corp stack is the member's now
  // (a whole stack moves as it is: the same item, the member's).
  function readTakeBack(run, index) {
    const line = run.lines[index];
    if (ownerOf(line.sourceItemID) === run.memberID) {
      return { ...line, stage: "taken", itemID: toId(line.sourceItemID), quantity: quantityOf(line.sourceItemID) };
    }
    const left = Math.max(0, Math.min(line.quantity, toId(line.before) - quantityOf(line.sourceItemID)));
    const stack = left > 0 ? freeMemberStacks(run, line.typeID, line.fromStationID)[0] : null;
    if (!stack) return { ...line, stage: "failed", error: left > 0 ? "TAKEN_NOT_FOUND" : "NOT_TAKEN" };
    return { ...line, stage: "taken", itemID: toId(stack.itemID), quantity: Math.min(left, toId(stack.quantity) || left) };
  }

  async function takeAll(run) {
    for (let index = 0; index < run.lines.length; index += 1) {
      let line = run.lines[index];
      if (line.stage === "taking") {
        line = readTakeBack(run, index);
        saveLine(run, index, line);
      }
      if (line.stage === "planned") {
        const before = quantityOf(line.sourceItemID);
        const quantity = Math.min(line.quantity, before);
        if (!(quantity > 0)) {
          saveLine(run, index, { ...line, stage: "failed", error: "STACK_GONE" });
          continue;
        }
        if (!saveLine(run, index, { ...line, quantity, stage: "taking", before })) {
          // LU: not saved, so nothing is taken. Left "taking" it would never
          // settle: the run would stay open and its stack be kept from the trader.
          run.lines = run.lines.map((entry, at) => (at === index ? { ...line, stage: "failed", error: "NOT_SAVED" } : entry));
          continue;
        }
        let taken = null;
        try {
          taken = await goods.take({
            corporationID: run.corporationID, memberID: run.memberID, itemID: line.sourceItemID, quantity,
            stationID: line.fromStationID, flagID: line.flagID,
          });
        } catch (error) {
          taken = { success: false, errorMsg: error.message };
        }
        if (taken && taken.success && toId(taken.itemID)) {
          line = { ...line, quantity, stage: "taken", itemID: toId(taken.itemID), before };
        } else {
          // Refused, or thrown: read back from the stacks all the same (a
          // throw may come after the move), else failed.
          const readBack = readTakeBack(run, index);
          line = readBack.stage === "taken" ? readBack : { ...readBack, error: (taken && taken.errorMsg) || readBack.error };
        }
        if (line.stage === "failed") {
          warn(`corp=${run.corporationID} run ${run.runID}: ${quantity} x ${typeName(line.typeID)} not taken: ${line.error}`);
          // No run is offered for it again before a pause (no retry storm).
          if (typeof sales.pauseLine === "function") {
            try {
              sales.pauseLine(run.corporationID, line.saleKey, line.sourceItemID);
            } catch (error) {
              warn(`corp=${run.corporationID} run ${run.runID}: ${typeName(line.typeID)} not paused: ${error.message}`);
            }
          }
        }
        saveLine(run, index, line);
      }
      if (line.stage === "taken") handOne(run, index);
    }
  }

  // Takes a taken line's units out of the outbox (keyed by the run). Not
  // handed yet (a refused write): tried again each pass, else the line stays
  // tagged at its old quantity and a later run takes those units again.
  function handOne(run, index) {
    const line = run.lines[index];
    if (line.handed || !toId(line.itemID) || ["planned", "taking", "failed"].includes(line.stage)) return;
    if (sales.handOff(run.corporationID, line.saleKey, line.sourceItemID, line.quantity, run.runID)) saveLine(run, index, { ...line, handed: true });
  }

  // ---- at the sale station ----

  // A line whose goods are gone (the ship lost): the corp's loss, logged once.
  function lose(run, index, why) {
    const line = run.lines[index];
    warn(`corp=${run.corporationID} member=${run.memberID} run ${run.runID}: ${numberWords(line.quantity)} x ${typeName(line.typeID)} lost (${why})`);
    saveLine(run, index, { ...line, stage: "lost", lostAtMs: now() });
  }

  function moveOut(run, index) {
    const line = run.lines[index];
    if (!(quantityOf(line.itemID) > 0) || ownerOf(line.itemID) !== run.memberID) {
      lose(run, index, "not found on arrival");
      return;
    }
    let moved = null;
    try {
      moved = goods.move({ itemID: line.itemID, stationID: run.stationID, key: keyOf(run, `${index}:out`) });
    } catch (error) {
      moved = { success: false, errorMsg: error.message };
    }
    if (!moved || moved.success !== true) {
      warn(`corp=${run.corporationID} run ${run.runID}: ${typeName(line.typeID)} not moved to ${stationName(run.stationID)}: ${(moved && moved.errorMsg) || "refused"}`);
      return;
    }
    saveLine(run, index, { ...line, stage: "moved" });
  }

  // The sell order's price (lib/market/stance orderPrice). null when no floor
  // is known: the line is not sold (it comes home).
  const priceOf = (line, rate) => orderPrice(stopOf(line), { bid: line.bid, homeNet: line.homeNet, tax: rate });

  // A sale a restart cut off: the stack's drop sold; its proceeds the wallet
  // gain since, never more than the bid it went for pays after tax.
  function readSaleBack(run, index) {
    const line = run.lines[index];
    // A whole stack a player bought keeps its itemID, at the buyer: the pilot has none of it left.
    const left = ownerOf(line.itemID) === run.memberID ? quantityOf(line.itemID) : 0;
    const sold = Math.max(0, Math.min(toId(line.before), toId(line.before) - left));
    const balance = balanceOf(run.memberID);
    // A wage landed since the sale began (A3.3) is the member's, not the sale's.
    const gain = balance === null ? 0 : Math.max(0, balance - (Number(line.walletBefore) || 0) - otherCreditsSince(run.memberID, line.sellAtMs));
    const ceiling = ceilingOf(sold, line, line.price, Number(line.taxRate) || 0);
    return { ...line, stage: "sold", sold, left, proceeds: sold ? roundIsk(Math.min(gain, ceiling)) : 0, readBack: true };
  }

  // The most `sold` units can have brought the member, less the pilot's tax:
  // at the station's best bid read just before the sale (topBid), else at the
  // bid the run went for or the order's own price when that is higher.
  function ceilingOf(sold, line, price, rate) {
    const top = Number(line.topBid) || 0;
    const unit = top > 0 ? Math.max(top, Number(price) || 0) : Math.max(Number(line.bid) || 0, Number(price) || 0);
    return sold * unit * (1 - (Number(rate) || 0));
  }

  // V-6: what a run sold pushes that region's bid down (the corp's own
  // pressure, lib/market/pressureBook), against the anchor the route saw.
  function pressed(run, line, sold) {
    if (!onSold || !(sold > 0)) return;
    try {
      onSold({
        typeID: toId(line.typeID), stationID: toId(run.stationID), regionID: toId(run.regionID), quantity: sold, corporationID: toId(run.corporationID),
        ...(Number(line.anchor) > 0 ? { anchor: Number(line.anchor) } : { value: sold * (Number(line.bid) || 0) }),
      });
    } catch (error) {
      warn(`corp=${run.corporationID} run ${run.runID}: ${typeName(line.typeID)}'s sale not recorded as pressure: ${error.message}`);
    }
  }

  // Saves a sold line and records what it sold as pressure, at most once:
  // the line carries pressed: true in the save that records it. A save the
  // store refused leaves it pressed: false in memory, so the save that does
  // land owes the record, and settle pays it (LU).
  function soldPressure(run, index, settled, line) {
    const sold = toId(settled.sold);
    // The type's wait for a run to sell some of it is over at the goods' hub.
    if (sold > 0 && typeof sales.runSold === "function") {
      try {
        sales.runSold(run.corporationID, { typeID: toId(line.typeID), fromStationID: toId(line.fromStationID) });
      } catch (error) {
        warn(`corp=${run.corporationID} run ${run.runID}: ${typeName(line.typeID)}'s wait not ended: ${error.message}`);
      }
    }
    if (!(sold > 0) || !onSold) {
      saveLine(run, index, settled);
      return;
    }
    if (saveLine(run, index, { ...settled, pressed: true })) pressed(run, line, sold);
    else run.lines = run.lines.map((entry, at) => (at === index ? { ...settled, pressed: false } : entry));
  }

  // Sold lines whose record a refused save left owed (pressed: false): each
  // is recorded once its pressed: true save lands.
  function owedPressure(run) {
    for (let index = 0; index < run.lines.length; index += 1) {
      const owed = run.lines[index];
      if (owed.pressed !== false) continue;
      if (saveLine(run, index, { ...owed, pressed: true })) pressed(run, owed, toId(owed.sold));
      else run.lines = run.lines.map((entry, at) => (at === index ? owed : entry));
    }
  }

  // What a line's goods that left the corp for good (see the header) come to,
  // and the keys each part is taken off the unit cost with.
  function costParts(run, line, index) {
    if (line.urgent || !toId(line.quantity) || ["planned", "taking", "failed"].includes(line.stage)) return [];
    const sold = toId(line.sold);
    const parts = sold > 0 && !line.soldCosted ? [{ flag: "soldCosted", key: `${run.runID}:${index}:sold`, quantity: sold }] : [];
    if (line.stage === "lost" || line.stage === "returned") {
      const gone = Math.max(0, toId(line.quantity) - sold - (line.stage === "returned" ? toId(line.back) : 0));
      if (gone > 0 && !line.goneCosted) parts.push({ flag: "goneCosted", key: `${run.runID}:${index}:gone`, quantity: gone });
    }
    return parts;
  }

  // Takes what is owed off the unit costs. true when nothing is owed any more.
  function settleCosts(run) {
    if (typeof sales.takeCost !== "function") return true;
    let owed = false;
    let changed = false;
    run.lines.forEach((line, index) => {
      for (const part of costParts(run, line, index)) {
        let taken = false;
        try {
          taken = sales.takeCost(run.corporationID, { key: part.key, typeID: toId(line.typeID), quantity: part.quantity }) === true;
        } catch (error) {
          warn(`corp=${run.corporationID} run ${run.runID}: ${typeName(line.typeID)} not taken off its unit cost: ${error.message}`);
        }
        if (!taken) {
          owed = true;
          continue;
        }
        run.lines = run.lines.map((entry, at) => (at === index ? { ...entry, [part.flag]: true } : entry));
        changed = true;
      }
    });
    if (changed) save(run);
    return !owed;
  }

  async function sellLine(run, index) {
    const line = run.lines[index];
    const before = quantityOf(line.itemID);
    if (!(before > 0)) {
      lose(run, index, "not found at the sale station");
      return;
    }
    const known = knownTax(run.memberID, run.stationID);
    const rate = known ?? 0; // what the proceeds are capped with
    const price = priceOf(line, known ?? SALE_TAX_RATE);
    if (price === null) {
      // No floor known (a run saved before floors were): not sold at any bid; it comes home.
      warn(`corp=${run.corporationID} run ${run.runID}: ${typeName(line.typeID)} not sold: no floor price known`);
      saveLine(run, index, { ...line, stage: "sold", sold: 0, left: before, proceeds: 0 });
      return;
    }
    let top = null;
    if (topBid) {
      try {
        const read = Number(await topBid(line.typeID, run.stationID, before));
        top = read > 0 ? read : null;
      } catch (_) {
        top = null;
      }
    }
    // The wallet is read after the market round trip, right before the sale:
    // ISK landing during the top bid's read (a wage) is never the sale's gain.
    const walletBefore = balanceOf(run.memberID);
    if (walletBefore === null) return;
    if (!saveLine(run, index, { ...line, stage: "selling", before, walletBefore, sellAtMs: now(), taxRate: rate, price, ...(top ? { topBid: top } : {}) })) return;
    let result = null;
    try {
      result = await goods.sell({ memberID: run.memberID, itemID: line.itemID, typeID: line.typeID, quantity: before, price, stationID: run.stationID });
    } catch (error) {
      result = { success: false, errorMsg: error.message };
    }
    const left = quantityOf(line.itemID);
    // A whole stack a player bought keeps its itemID, at the buyer: the pilot has none of it left.
    const kept = ownerOf(line.itemID) === run.memberID ? left : 0;
    const sold = Math.max(0, before - kept);
    const after = balanceOf(run.memberID);
    const answered = Boolean(result && result.success && !(result.data && result.data.answered === false));
    const gain = after === null ? 0 : Math.max(0, after - walletBefore);
    // The stack dropped: those units sold, whatever the call answered (it may
    // have thrown after the fill). The proceeds are the fill's own ISK where
    // the call answers with it (result.data.proceeds), else the wallet gain
    // capped at what the units can have brought, sold x price x (1 - tax), on
    // every path (LU): a wage or other ISK landing in the member's wallet
    // during the call stays the member's.
    const reported = answered && result.data && result.data.proceeds !== undefined && Number.isFinite(Number(result.data.proceeds))
      ? Math.max(0, Number(result.data.proceeds)) : null;
    const proceeds = !sold ? 0 : roundIsk(Math.min(gain, reported !== null ? reported : ceilingOf(sold, { ...line, topBid: top }, price, rate)));
    if (!result || !result.success) warn(`corp=${run.corporationID} run ${run.runID}: ${typeName(line.typeID)} ${sold ? `sold ${numberWords(sold)}, but the sale answered` : "not sold"}: ${(result && result.errorMsg) || "refused"}`);
    soldPressure(run, index, { ...run.lines[index], stage: "sold", sold, left: kept, proceeds }, line);
    // The bid the run came for took units (its volume is smaller now) or
    // left some unsold (gone, smaller than the board read, or the sale was
    // refused): its cached read is dropped so the region is read again (one
    // daemon call) rather than trusted for the day; a later run is not sent
    // for a bid this one already took.
    if (sold > 0 || kept > 0) bidGone(run, line.typeID);
  }

  function bidGone(run, typeID) {
    if (!onBidGone) return;
    try {
      onBidGone(toId(run.regionID), toId(typeID));
    } catch (error) {
      warn(`corp=${run.corporationID} run ${run.runID}: ${typeName(typeID)}'s bid not dropped from the board: ${error.message}`);
    }
  }

  // The proceeds: member wallet -> corp master wallet, keyed by the run (a
  // refusal on the corp side gives the member its ISK back and the next try
  // uses new keys). true when paid (or nothing to pay).
  async function pay(run) {
    // Given up already (endPayment saved it): a restart after that save must never pay the corp
    // under a new key while the journal entry says unpaid.
    if (run.unpaidIsk > 0) return true;
    const amount = roundIsk(run.lines.reduce((sum, line) => sum + (Number(line.proceeds) || 0), 0));
    run.proceeds = amount;
    if (!(amount > 0)) return true;
    const attempt = toId(run.attempt);
    // Attempt 0 pays under <run>:to-corp, attempt n under <run>:to-corp:<n>
    // (playerCorpPrograms attemptCommandID): a credit the corp refused, its
    // receipt kept, is never replayed under the key it refused.
    const key = attemptCommandID(keyOf(run, "to-corp"), attempt);
    const where = regionName(run.regionID, run.stationID);
    const taken = wallets.post({ characterID: run.memberID, key, amount: -amount, reason: `Sale of corp goods in ${where}, paid to the corp` });
    const runKey = `${run.corporationID}:${run.runID}`;
    if (!taken || !taken.success) {
      const refusals = (debitRefusals.get(runKey) || 0) + 1;
      debitRefusals.set(runKey, refusals);
      if (refusals === 1) warn(`corp=${run.corporationID} run ${run.runID}: ${numberWords(amount)} ISK not taken from the member: ${(taken && taken.errorMsg) || "refused"}`);
      if (refusals >= DEBIT_REFUSAL_LIMIT) return endPayment(run, amount, `the member's wallet refused it ${refusals} passes in a row`);
      return false;
    }
    debitRefusals.delete(runKey);
    let credited;
    try {
      credited = await corpWallet.adjust(run.corporationID, CORP_WALLET_KEY, amount, {
        description: `Sale of corp goods in ${where}`,
        entryTypeID: PLAYER_DONATION_ENTRY_TYPE,
        ownerID1: run.memberID,
        ownerID2: run.corporationID,
        referenceID: run.memberID,
        idempotencyKey: key,
      }, { commandID: key, source: "player-corp-sale-run" });
    } catch (error) {
      // Unknown whether it landed: tried again under the same keys (both sides dedupe). The fixed 'unsure' text is what the
      // boot pin 'wallet/scheduler non-ok outcome handled' looks for; the amount prints whole (display only).
      warn(`corp=${run.corporationID} run ${run.runID}: fund move of ${Math.round(amount)} ISK unsure: ${error.message} (corp credit, retried under ${key})`);
      return false;
    }
    if (!credited || !credited.success) {
      // Only a definite refusal moved no ISK under this key (also when
      // replayed). An uncertain answer, or a receipt for another payload
      // (fingerprintMismatch, IDEMPOTENCY_KEY_REUSED), may have landed: tried
      // again under the same keys, never undone and re-keyed, or the corp
      // would be paid twice.
      const definite = Boolean(credited && !credited.uncertain && credited.fingerprintMismatch !== true &&
        credited.errorMsg !== "IDEMPOTENCY_KEY_REUSED");
      if (!definite) {
        warn(`corp=${run.corporationID} run ${run.runID}: fund move of ${Math.round(amount)} ISK unsure: ${(credited && credited.errorMsg) || "no answer"} (corp credit, retried under ${key})`);
        return false;
      }
      warn(`corp=${run.corporationID} run ${run.runID}: the corp refused ${numberWords(amount)} ISK: ${(credited && credited.errorMsg) || "refused"}`);
      const undone = wallets.post({ characterID: run.memberID, key: `${key}:undo`, amount, reason: `Sale of corp goods in ${where}: payment to the corp undone` });
      // The member's ISK not given back yet: the next pass repeats these keys
      // (the debit a duplicate, the corp's refusal replayed, the undo tried
      // again); only once it is back does the next try get new keys.
      if (!undone || !undone.success) {
        warn(`corp=${run.corporationID} run ${run.runID}: ${numberWords(amount)} ISK not given back to the member yet: ${(undone && undone.errorMsg) || "refused"}`);
        return false;
      }
      run.attempt = attempt + 1;
      if (run.attempt >= PAY_ATTEMPT_LIMIT) return endPayment(run, amount, `the corp refused it ${run.attempt} times`);
      save(run);
      return false;
    }
    return true;
  }

  // A payment that cannot land ends here, once: the run closes unpaid (its ISK
  // stays where it is: with the member, whose debit was undone or refused), so
  // no pass tries it again and no further journal entries are written.
  function endPayment(run, amount, why) {
    debitRefusals.delete(`${run.corporationID}:${run.runID}`);
    run.unpaidIsk = amount;
    run.proceeds = 0;
    warn(`corp=${run.corporationID} run ${run.runID}: ${numberWords(amount)} ISK not paid to the corp, given up: ${why}`);
    save(run);
    return true;
  }

  function logIt(run) {
    const sold = run.lines.filter((line) => toId(line.sold) > 0);
    if (!sold.length || typeof sales.logSale !== "function") return;
    const unpaid = run.unpaidIsk > 0;
    try {
      sales.logSale(run.corporationID, {
        key: `salerun:${run.runID}`,
        atMs: Number(run.startedAtMs) || now(),
        value: unpaid ? 0 : roundIsk(run.proceeds),
        // The player sees a given-up payment in Surplus sales: no ISK moved to the corp.
        ...(unpaid ? { unpaid: true, note: "unpaid - payment refused" } : {}),
        where: regionName(run.regionID, run.stationID),
        lines: sold.map((line) => ({ typeID: line.typeID, name: typeName(line.typeID), quantity: toId(line.sold) })),
      });
    } catch (error) {
      warn(`corp=${run.corporationID} run ${run.runID} not logged: ${error.message}`);
    }
  }

  // Sold lines settled, then the payment and the log. atStop: the member is
  // at the sale station, so goods still there are moved and sold first.
  async function settle(run, atStop) {
    owedPressure(run);
    for (let index = 0; index < run.lines.length; index += 1) {
      const line = run.lines[index];
      if (line.stage === "selling") {
        const back = readSaleBack(run, index);
        soldPressure(run, index, back, back);
        if (back.sold > 0 || back.left > 0) bidGone(run, back.typeID);
      }
      if (!atStop) continue;
      if (run.lines[index].stage === "taken") moveOut(run, index);
      if (run.lines[index].stage === "moved") await sellLine(run, index);
    }
    owedPressure(run);
    settleCosts(run);
    if (run.lines.some((line) => line.stage === "taken" || line.stage === "moved") && atStop) return false;
    if (run.stage !== "sold") {
      run.stage = "sold";
      save(run);
    }
    if (!(await pay(run))) return false;
    run.stage = "paid";
    run.paidAtMs = now();
    save(run);
    logIt(run);
    if (run.proceeds > 0) info(`corp=${run.corporationID} run ${run.runID}: ${numberWords(run.proceeds)} ISK to the corp from ${regionName(run.regionID, run.stationID)}`);
    return true;
  }

  // The trip's action at the sale station.
  async function arrive(corporationID, member, payload) {
    const corpID = toId(corporationID);
    const run = readRun(corpID, String(payload && payload.runID));
    if (!run) return { success: true };
    const key = `${corpID}:${run.runID}`;
    if (busy.has(key)) return { success: false, retry: true, errorMsg: "SALE_RUN_BUSY" };
    if (OPEN_STAGES.has(run.stage) && !ready()) return { success: false, retry: true, errorMsg: "SALE_RUN_STARTUP_SETTLING" };
    busy.add(key);
    try {
      if (!OPEN_STAGES.has(run.stage)) return { success: true };
      if (run.stage === "taken") {
        run.stage = "moved";
        run.arrivedAtMs = now();
        save(run);
      }
      const done = await settle(run, true);
      // Not paid yet (a wallet answered no): tried again by each pass after the trip.
      if (!done) warn(`corp=${corpID} run ${run.runID}: not settled at the sale station; tried again later`);
      return { success: true };
    } catch (error) {
      return { success: false, errorMsg: error.message };
    } finally {
      busy.delete(key);
    }
  }

  // ---- back home ----

  // A line's goods are the corp's again. A sale job's units wait to be sold
  // again (surplusSales.wantAgain, keyed by the run and line, so a restart
  // here asks once); a floor sale plans its lines from the stock anyway.
  function returned(run, index, line, itemID) {
    if (!line.urgent && toId(line.back) > 0 && typeof sales.wantAgain === "function") {
      try {
        sales.wantAgain(run.corporationID, `dcrun:${run.corporationID}:${run.runID}:${index}`, {
          itemID, typeID: line.typeID, quantity: toId(line.back), stationID: line.fromStationID, flagID: toId(line.flagID),
        });
      } catch (error) {
        warn(`corp=${run.corporationID} run ${run.runID}: ${typeName(line.typeID)} not offered for sale again: ${error.message}`);
      }
    }
    saveLine(run, index, { ...line, stage: "returned", itemID });
  }

  // Every line with goods left goes back to its office's division. Lines whose goods are gone are lost.
  // A departed member's drop refused for sure: nothing landed under the key,
  // so a pin the stack has since fallen below is moved to the stack as it is
  // now, in the same save, and the next try sends that. A pin the stack still covers stays, with no write (a
  // refusal that persists, the office closed, writes nothing each pass). A
  // receipt mismatch is no such refusal: something landed under the key (its
  // own payload), so its pin always stays.
  function unpinRefused(run, index, line, back) {
    if (back && (back.ambiguous === true || back.errorMsg === "IDEMPOTENCY_RECEIPT_MISMATCH")) return;
    const pinned = toId(line.dropQuantity);
    const left = quantityOf(line.itemID);
    // Re-pinned at once at what is there (one save, not an unpin now and a
    // pin next pass); nothing left: no pin, and the next pass pins the count.
    if (pinned > 0 && left < pinned) saveLine(run, index, { ...line, dropQuantity: left > 0 ? left : 0 });
  }

  // The line's stack is still the trader's: its item owned by the member and
  // in the member's hangar at the line's office station. A hangar that cannot
  // be listed counts as still there (the line waits rather than close).
  function atTrader(run, line) {
    if (!(quantityOf(line.itemID) > 0) || ownerOf(line.itemID) !== run.memberID) return false;
    try {
      return (goods.memberStacks(run.memberID, line.fromStationID) || []).some((stack) => toId(stack && stack.itemID) === toId(line.itemID));
    } catch (_) {
      return true;
    }
  }

  async function returnGoods(run) {
    for (let index = 0; index < run.lines.length; index += 1) {
      let line = run.lines[index];
      if (["taken", "moved", "sold"].includes(line.stage)) {
        const left = quantityOf(line.itemID);
        if (!(left > 0) || ownerOf(line.itemID) !== run.memberID) {
          if (line.stage === "sold") {
            saveLine(run, index, { ...line, stage: "returned", back: 0 });
          } else {
            lose(run, index, "not found on the way back");
          }
          continue;
        }
        line = { ...line, stage: "carrying", back: left };
        saveLine(run, index, line);
      }
      if (line.stage === "carrying") {
        let moved = null;
        try {
          moved = goods.move({ itemID: line.itemID, stationID: line.fromStationID, key: keyOf(run, `${index}:back`) });
        } catch (error) {
          moved = { success: false, errorMsg: error.message };
        }
        if (!moved || moved.success !== true) {
          warn(`corp=${run.corporationID} run ${run.runID}: ${typeName(line.typeID)} not carried back: ${(moved && moved.errorMsg) || "refused"}`);
          continue;
        }
        line = { ...line, stage: "handing" };
        saveLine(run, index, line);
      }
      if (line.stage === "handing") {
        // Handed back already (a restart after the call): the corp owns it.
        if (ownerOf(line.itemID) === run.corporationID) {
          returned(run, index, line, line.itemID);
          continue;
        }
        // A member who left the corp has no session: keyed into the division
        // without one. The keyed drop is asked before the stack is looked at: a
        // drop that landed before a restart may have been stacked into another
        // row since (Stack All), so the line's itemID is gone, and only the
        // drop's record (which answers a retry of its key) says where it went.
        const departed = typeof goods.dropBack === "function" && !isMember(run.corporationID, run.memberID);
        if (!departed && !(quantityOf(line.itemID) > 0)) {
          lose(run, index, "gone before it was handed back");
          continue;
        }
        // The drop's quantity is pinned on the line before its first try: a
        // retry under the same key sends the same payload, so eve.js's receipt
        // never answers a mismatch for goods that landed (and merged since).
        // Nothing to pin (no stack, no count) pins nothing.
        if (departed && !(toId(line.dropQuantity) > 0)) {
          const quantity = quantityOf(line.itemID) || toId(line.back);
          if (quantity > 0) {
            line = { ...line, dropQuantity: quantity };
            if (!saveLine(run, index, line)) continue;
          }
        }
        let back = null;
        try {
          back = departed
            ? await goods.dropBack({
              corporationID: run.corporationID, itemID: line.itemID, quantity: toId(line.dropQuantity),
              stationID: line.fromStationID, flagID: line.flagID, key: keyOf(run, `${index}:drop`),
            })
            : await goods.handBack({
              corporationID: run.corporationID, memberID: run.memberID, itemID: line.itemID, quantity: quantityOf(line.itemID),
              stationID: line.fromStationID, flagID: line.flagID,
            });
        } catch (error) {
          // A call that threw: its outcome is not known.
          back = { success: false, ambiguous: true, errorMsg: error.message };
        }
        // Refused for sure (not ambiguous) and nothing left to drop: gone,
        // whatever the refusal (the item not found, the office closed, ...).
        // An ambiguous answer (the drop's record could not be read, or the
        // call threw) is tried again next pass under the same key: the goods
        // may be in the division already, in a row a merge renumbered. Goods
        // still there are tried again too, whatever the refusal.
        // A receipt mismatch with goods still there is not a sure refusal
        // either: something landed under the key (its own payload), so the
        // rest is tried again as well.
        const mismatch = Boolean(back && back.errorMsg === "IDEMPOTENCY_RECEIPT_MISMATCH");
        // A receipt mismatch with the stack no longer at the trader: a drop
        // under the key landed already (sent before pins were, with another
        // quantity), so the goods are in the division, whether merged away
        // (nothing at the itemID) or moved whole (the itemID kept, the corp
        // its owner). It answers the same on every retry, so waiting would
        // hold the run open for good.
        if (departed && mismatch && !atTrader(run, line) &&
          (!(quantityOf(line.itemID) > 0) || ownerOf(line.itemID) === run.corporationID)) {
          returned(run, index, line, line.itemID);
          info(`corp=${run.corporationID} run ${run.runID}: ${typeName(line.typeID)} unsold, in the division under an earlier drop`);
          continue;
        }
        const unsure = Boolean(back && (back.ambiguous === true || mismatch));
        if (departed && !(back && back.success) && !unsure && !(quantityOf(line.itemID) > 0)) {
          lose(run, index, "gone before it was handed back");
          continue;
        }
        if (back && back.success) {
          returned(run, index, line, toId(back.itemID) || line.itemID);
          info(`corp=${run.corporationID} run ${run.runID}: ${numberWords(line.back)} x ${typeName(line.typeID)} unsold, back in the division`);
        } else {
          warn(`corp=${run.corporationID} run ${run.runID}: ${typeName(line.typeID)} not handed back: ${(back && back.errorMsg) || "refused"}`);
          if (departed) unpinRefused(run, index, line, back);
        }
      }
    }
    const costed = settleCosts(run);
    if (!run.lines.every((line) => ["returned", "lost", "failed"].includes(line.stage))) return false;
    // Its unit costs are still owed (a write the store refused): asked again next pass.
    if (!costed) return false;
    // Not paid yet: the record stays until the payment lands.
    if (run.stage === "returning") drop(run);
    return true;
  }

  // One run, once a pass: a restart's cut-off steps read back, then on.
  async function advance(run) {
    const corpID = run.corporationID;
    const tripOn = workTrips.has(corpID, run.memberID, run.ref);
    // A sold line a refused save left owed, whatever the run's stage now.
    owedPressure(run);
    if (run.stage === "taking") {
      await takeAll(run);
      if (!run.lines.some((line) => line.stage === "taken")) {
        drop(run);
        return;
      }
      run.stage = "taken";
      save(run);
    }
    for (let index = 0; index < run.lines.length; index += 1) handOne(run, index);
    if (tripOn) return; // the trip's action does the rest at the sale station
    if (run.stage === "taken") {
      // The trip never set off (a restart between the two): once more (a
      // refusal sends the goods back), then the goods go back.
      if (!run.retried) {
        run.retried = true;
        save(run);
        await setOff(run, null);
        return;
      }
      run.stage = "returning";
      save(run);
    }
    if (run.stage === "moved" || run.stage === "sold") {
      // Not paid (a wallet said no): the unsold goods go home all the same;
      // the payment is tried again each pass.
      if (!(await settle(run, false))) {
        await returnGoods(run);
        return;
      }
    }
    if (run.stage === "paid") {
      run.stage = "returning";
      save(run);
    }
    if (run.stage === "returning") await returnGoods(run);
  }

  async function tick(corporationID) {
    const corpID = toId(corporationID);
    if (!corpID) return [];
    for (const run of listRuns(corpID)) {
      const record = { ...run, corporationID: corpID };
      const key = `${corpID}:${record.runID}`;
      if (busy.has(key)) continue;
      busy.add(key);
      try {
        await advance(record);
      } catch (error) {
        warn(`corp=${corpID} run ${record.runID} step failed: ${error.message}`);
      } finally {
        busy.delete(key);
      }
    }
    return orders(corpID);
  }

  // What the runs not yet paid should bring to a floor sale (ISK).
  function pendingValue(corporationID) {
    const corpID = toId(corporationID);
    let value = 0;
    for (const run of listRuns(corpID)) {
      if (!OPEN_STAGES.has(run.stage)) continue;
      for (const line of run.lines) {
        if (!line.urgent) continue;
        if (line.proceeds !== undefined) value += Number(line.proceeds) || 0;
        else if (["planned", "taking", "taken", "moved", "selling"].includes(line.stage)) value += toId(line.quantity) * (Number(line.net) || 0);
      }
    }
    return roundIsk(value);
  }

  // The units of a type the corp's runs have out of the corp's division and its
  // unit cost still counts (not a floor sale's): what they carry, and what they
  // sold or lost and have not taken off it yet. Throws when the runs cannot be read.
  function carriedUnits(corporationID, typeID) {
    const type = toId(typeID);
    let units = 0;
    for (const run of readRuns(toId(corporationID))) {
      for (const line of run.lines) {
        if (line.urgent || toId(line.typeID) !== type || ["planned", "taking", "failed"].includes(line.stage)) continue;
        const gone = Math.max(0, toId(line.quantity) - toId(line.sold) - toId(line.back));
        const off = (line.soldCosted ? toId(line.sold) : 0) + (line.goneCosted ? (line.stage === "returned" ? gone : toId(line.quantity) - toId(line.sold)) : 0) +
          (line.stage === "returned" ? toId(line.back) : 0);
        units += Math.max(0, toId(line.quantity) - off);
      }
    }
    return units;
  }

  // The office stacks the corp's runs are taking from now: a line not taken
  // yet, or taken and not off the outbox (handOff). Throws when unreadable.
  function taking(corporationID) {
    const ids = new Set();
    for (const run of readRuns(toId(corporationID))) {
      for (const line of run.lines) if (!line.handed && line.stage !== "failed" && toId(line.sourceItemID)) ids.add(toId(line.sourceItemID));
    }
    return ids;
  }

  workTrips.handle(SALE_RUN_ACTION, arrive);

  return Object.freeze({
    arrive, finished, fit, hold, inFlight: (corporationID, stationID) => inFlight(toId(corporationID), toId(stationID)),
    carriedUnits, claimedItemIDs, flyable, listRuns, loadFor, orders, pendingValue, start, taking, tick,
  });
}

// Registers the `salerun` consumer (industrialists, kind travel) and returns
// the producer for the corp pass ({ tick(corpID) }: advances the runs, then
// publishes one order per sale station).
// The best bid in bids ([{ price, minVolume }], best first or not) that a
// sale of quantity units can fill: one whose minimum volume is over the
// quantity takes none of them. null when none can.
function bestBidFor(bids, quantity) {
  const units = Math.max(0, Math.floor(Number(quantity) || 0));
  let best = null;
  for (const bid of Array.isArray(bids) ? bids : []) {
    const price = Number(bid && bid.price) || 0;
    if (!(price > 0) || (Number(bid.minVolume) || 1) > units) continue;
    if (best === null || price > best) best = price;
  }
  return best;
}

function registerSaleRuns(queue, runs) {
  queue.consumer({
    type: SALE_RUN_TYPE,
    roles: [...ROLES],
    kind: "travel",
    fit: (corporationID, order, member) => runs.fit(corporationID, order, member),
    hold: (corporationID, order, member, data) => runs.hold(corporationID, order, member, data),
    start: (corporationID, order, member, data) => runs.start(corporationID, order, member, data),
    finished: (corporationID, order) => runs.finished(corporationID, order),
  });
  return Object.freeze({
    tick: async (corporationID) => queue.publish(corporationID, SALE_RUN_PRODUCER, await runs.tick(corporationID)),
  });
}

module.exports = {
  DEBIT_REFUSAL_LIMIT, PAY_ATTEMPT_LIMIT, SALE_RUN_ACTION, SALE_RUN_MIN_GAIN, SALE_RUN_PRODUCER, SALE_RUN_SHARE_COST, SALE_RUN_TIER_COST, SALE_RUN_TYPE,
  bestBidFor, createSaleRuns, registerSaleRuns,
};
