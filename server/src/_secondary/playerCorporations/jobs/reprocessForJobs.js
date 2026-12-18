"use strict";

// Reprocessing for a batch that can start (step 2 build plan, phase 3):
// corp ore is reprocessed only when that makes a waiting batch ready, never
// to stock minerals ahead of need (as decided: "don't reprocess ore until a
// project, or part of it, has all requirements to start a job").
//
// A batch qualifies when its blueprint is free and the only inputs it lacks
// are minerals. Raw's own reprocessing quote (buildReprocessingQuotesForItems,
// with the member's skills and the station's yield and tax) says what each
// loose ore stack in the Industry division gives. The fewest stacks that
// cover the whole shortfall are reprocessed, as whole stacks (raw keeps each
// stack's leftover below a portion); if all the ore there cannot cover it,
// nothing is touched. Minerals land where the ore was: the Industry division.
// Step 11b: it runs at a refining hub (the worker picks the hub whose ore
// covers the batch, the HQ first), so the ore is that hub office's.
//
// Raw's reprocessItems is not keyed, so the intent (member, stack itemIDs)
// is saved first at /reprocessing/<corpID>. On resume only the stacks still
// there are sent again; once none are left, the intent is cleared.
//
// The corp pays the tax (reprocessing plan R-3). eve.js debits it from the
// reprocessing member's wallet, so just before reprocessItems the corp master
// wallet pays the member the quoted total (lib/jobs/reprocessTax, keyed by
// the intent). The amount and key are saved on the intent, so a resume funds
// the same way and never twice. A corp that cannot pay reprocesses nothing
// and the next pass retries; if the intent is dropped with nothing
// reprocessed, the funding is taken back from the member.
//
// The member wallet cap (playerCorpWalletCap, 2026-12-07): the funding is a
// corp payment, so start() asks the pay gate (deps.payGate) once and saves the
// answer on the intent it creates (walletCap), before any debit: the decision
// is as durable as the tax key it rides with. A member at or over its cap is
// not funded: the intent is saved taxSelf and eve.js takes the tax from the
// member's own wallet; a resume never funds it, and abandon() has nothing to
// take back. A member at its cap whose wallet cannot pay the tax does not start
// (REPROCESSING_TAX_AT_CAP); refinerRefusal() lets the industry worker pass it
// over beforehand, so a member under its cap (funded) does the run. An intent
// saved before the gate pays as before.
//
// On the work queue (reprocessing plan R-2) the industry worker asks, for
// one refining station, every waiting batch reprocessing there would make
// ready (candidates), and per member what that member would reprocess for
// them (plan): the stacks that cover as many of the batches as the ore does,
// in order, and the ISK the member's quote wastes (lib/jobs/reprocessYield
// wasteOf: what is left unrecovered, at adjusted prices, plus the tax). The
// member who wastes least does it, on a work trip to the station or in place
// when it is based there. An intent then also keeps tripRef (the work trip's
// ref) or holdRef (the ledger hold of a member reprocessing in place, which
// active() reports while the intent is saved).
//
// Moon ore for sale (regional sales S-5): with deps.forSale(corporationID,
// stacks) -> [itemID] (lib/jobs/surplusSales reprocessForSale: surplus moon
// ore no seen region buys, whose minerals a seen region does), plan() adds
// those stacks to the run, for batches or alone. The minerals then sell as any
// surplus; the same intent, member choice, tax funding and restart rules apply.

const { wasteOf } = require("./reprocessYield");
const { attemptCommandID } = require("../playerCorpPrograms");

const ASTEROID_CATEGORY_ID = 25;

// A tax reversal that keeps answering "may have landed, retry under this key"
// is retried under the same key so no ISK is moved twice. Only the answers that
// say the key itself is unusable (IDEMPOTENCY_KEY_REUSED, a fingerprint
// mismatch) count: a passing outage (busy, timed out, uncertain, no answer)
// is retried as long as it lasts. A poisoned key would retry forever: after
// this many poisoned answers the intent is parked (kept on disk) for the owner
// to settle by hand, and no further reverse attempt is made.
const MAX_REVERSE_ATTEMPTS = 5;

// A tax funding that keeps answering under a key the authority cannot execute
// (a receipt collision, a fingerprint mismatch) is retried under the same key
// so no ISK is moved twice. Only those poisoned answers count: a passing
// outage (busy, timed out, uncertain, no answer) is retried as long as it
// lasts. A poisoned key would retry forever: after this many poisoned answers
// the intent is parked (kept on disk) for the owner to settle by hand, and no
// further fund attempt is made.
const MAX_FUND_ATTEMPTS = 5;

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

// need: { [mineralTypeID]: quantity }. quotes: [{ itemID, recoverables: [{ typeID, client }] }].
// Few stacks (greedy on what each still adds) that cover every need,
// or null when all of them together do not.
function pickOreStacks(need, quotes) {
  const left = new Map(Object.entries(need).map(([typeID, quantity]) => [Number(typeID), Number(quantity) || 0])
    .filter(([, quantity]) => quantity > 0));
  if (!left.size) return [];
  const pool = quotes.map((quote) => {
    const yields = new Map((quote.recoverables || []).map((entry) => [toPositiveInt(entry.typeID, 0), Math.max(0, Number(entry.client) || 0)]));
    return { itemID: quote.itemID, yields, total: [...yields.values()].reduce((sum, value) => sum + value, 0) };
  });
  // Equal help: the stack that yields less in all (less ore used), then the lower itemID.
  const better = (stack, gain, best, bestGain) => gain > bestGain ||
    (gain === bestGain && gain > 0 && (stack.total < best.total || (stack.total === best.total && stack.itemID < best.itemID)));
  const picked = [];
  while (left.size) {
    let best = null;
    let bestGain = 0;
    for (const stack of pool) {
      if (picked.includes(stack.itemID)) continue;
      let gain = 0;
      for (const [typeID, quantity] of left) gain += Math.min(quantity, stack.yields.get(typeID) || 0);
      if (better(stack, gain, best, bestGain)) {
        best = stack;
        bestGain = gain;
      }
    }
    if (!best) return null;
    picked.push(best.itemID);
    for (const [typeID, quantity] of [...left]) {
      const after = quantity - (best.yields.get(typeID) || 0);
      if (after > 0) left.set(typeID, after);
      else left.delete(typeID);
    }
  }
  return picked.sort((a, b) => a - b);
}

function createReprocessForJobs(deps = {}) {
  const { reprocessing, listItems, findItem, isMineral } = deps;
  // Optional (S-5): which of the office's ore stacks are for sale.
  const forSale = typeof deps.forSale === "function" ? deps.forSale : null;
  // Optional: a cheap check that forSale could answer anything for the corp.
  const saleActive = typeof deps.saleActive === "function" ? deps.saleActive : () => true;
  for (const [name, value] of Object.entries({ reprocessing, listItems, findItem, isMineral })) {
    if (typeof value !== "function") throw new TypeError(`createReprocessForJobs requires ${name}`);
  }
  const repo = deps.repo || null;
  const table = deps.table || "playerCorpPlanning";
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const log = deps.log || null;
  const memory = new Map();
  // Optional: { fund, reverse } (lib/jobs/reprocessTax) and the member's
  // wallet balance, to compare eve.js's debit with the quote.
  const tax = deps.tax || null;
  const balanceOf = typeof deps.balanceOf === "function" ? deps.balanceOf : null;
  // Optional: playerCorpWalletCap's pay gate (see the top). Without it the corp always funds.
  const payGate = deps.payGate && typeof deps.payGate.check === "function" ? deps.payGate : null;
  // eve.js's adjusted average price per unit (the waste score's prices).
  const adjustedPrice = typeof deps.adjustedPrice === "function" ? deps.adjustedPrice : () => 0;
  const warn = (message) => { if (log) log.warn(`[jobs] ${message}`); };
  const info = (message) => { if (log && typeof log.info === "function") log.info(`[jobs] ${message}`); };

  function readIntent(corporationID) {
    if (memory.has(corporationID)) return memory.get(corporationID);
    let intent = null;
    if (repo) {
      try {
        const result = repo.read(table, `/reprocessing/${corporationID}`);
        intent = result && result.success && result.data && Array.isArray(result.data.itemIDs) ? result.data : null;
      } catch (error) {
        if (log) log.warn(`[jobs] reprocessing intent unreadable corp=${corporationID}: ${error.message}`);
      }
    }
    memory.set(corporationID, intent);
    return intent;
  }

  function writeIntent(corporationID, intent) {
    if (repo) {
      try {
        const result = intent ? repo.write(table, `/reprocessing/${corporationID}`, intent) : repo.remove(table, `/reprocessing/${corporationID}`);
        if (result && result.success === false) return false;
      } catch (error) {
        if (log) log.warn(`[jobs] reprocessing intent not saved corp=${corporationID}: ${error.message}`);
        return false;
      }
    }
    memory.set(corporationID, intent);
    return true;
  }

  // Where a parked intent's settle record lives: one row per park, under its
  // corp and its tax key, so a second park in the same corp never overwrites
  // the first. An intent saved by an older build (no tax key) keeps the old
  // per-corp path, and a record an older build left there stays readable.
  function settlePathOf(corporationID, intent) {
    const key = String((intent && intent.taxKey) || "").trim();
    return key ? `/reprocessingSettle/${corporationID}/${key}` : `/reprocessingSettle/${corporationID}`;
  }

  // A parked intent (its tax reverse or fund key is poisoned) leaves the one
  // active slot to a new run, but stays saved for the owner to settle by hand:
  // moved to /reprocessingSettle/<corpID>/<taxKey> before the new intent
  // overwrites it.
  function archiveParkedIntent(corporationID) {
    const previous = readIntent(corporationID);
    if (!previous || (previous.taxReverseParked !== true && previous.taxFundParked !== true)) return true;
    if (repo) {
      try {
        const result = repo.write(table, settlePathOf(corporationID, previous), previous);
        if (result && result.success === false) return false;
      } catch (error) {
        warn(`corp=${corporationID} parked reprocessing intent not moved aside: ${error.message}`);
        return false;
      }
    }
    return true;
  }

  // Summed tax of these quotes (eve.js's totalISKCost), to the cent.
  function sumTax(quotes) {
    let total = 0;
    for (const quote of quotes) total += Number(quote && quote.totalISKCost) || 0;
    return Math.round(total * 100) / 100;
  }

  // The quoted tax for these stacks, from eve.js's own quote. Resolves
  // { amount } or { errorMsg } (eve.js's own refusal, e.g. REPROCESSING_OFFLINE).
  function quotedTax(session, itemIDs) {
    let quoted;
    try {
      quoted = reprocessing().buildReprocessingQuotesForItems(session, itemIDs);
    } catch (error) {
      warn(`reprocessing tax not quoted: ${error.message}`);
      return { errorMsg: "REPROCESSING_TAX_NOT_QUOTED" };
    }
    if (!quoted || quoted.success !== true || !quoted.data || !quoted.data.quotesByItemID) {
      return { errorMsg: (quoted && quoted.errorMsg) || "REPROCESSING_TAX_NOT_QUOTED" };
    }
    return { amount: sumTax(quoted.data.quotesByItemID.values()) };
  }

  // Keys must differ between two starts in one millisecond (an offline hub
  // abandoned, then the next hub started): a reused key would dedupe the new
  // funding away.
  let lastStartedAtMs = 0;
  function nextStartedAtMs() {
    lastStartedAtMs = Math.max(now(), lastStartedAtMs + 1);
    return lastStartedAtMs;
  }

  // Counts one poisoned fund answer (a receipt the authority cannot execute
  // again) and parks the intent at the cap: kept on disk for the owner, with a
  // line that says what the stored receipt holds and that a same-key replay is
  // the only safe move. A transient answer is never counted.
  function countFundPoison(corporationID, intent, attempt, answer) {
    const attempts = toPositiveInt(intent.taxFundAttempts, 0) + 1;
    if (attempts < MAX_FUND_ATTEMPTS) {
      writeIntent(corporationID, { ...intent, taxFundAttempts: attempts });
      return attempts;
    }
    const fundKey = attemptCommandID(`${intent.taxKey}:fund`, attempt);
    const stored = answer && answer.receipt && answer.receipt.result ? answer.receipt.result : null;
    const credit = stored && stored.success === true
      ? `the fund under ${fundKey} is recorded as landed by its stored receipt (result ${JSON.stringify(stored)})`
      : `the fund under ${fundKey} is not known to have landed (${stored ? `its stored receipt result is ${JSON.stringify(stored)}` : "no stored receipt result is available"})`;
    warn(`corp=${corporationID} reprocessing tax ${intent.taxISK} ISK for ${intent.forJob} under key ${intent.taxKey} FUND PARKED after ${attempts} poisoned fund answers (${(answer && (answer.message || answer.errorMsg)) || "no answer"}): ${credit}; settle by hand: check the member credit under ${intent.taxKey}:fund and replay the fund under ${fundKey} only if it did not land (both sides dedupe); never fund it under a new key`);
    writeIntent(corporationID, { ...intent, taxFundAttempts: attempts, taxFundParked: true });
    return attempts;
  }

  // Makes sure the member holds the tax before eve.js debits it. Resolves
  // { success, intent } (the intent as saved) or a refusal.
  async function ensureFunded(corporationID, session, intent, remaining) {
    // A tax the member pays itself (the wallet cap, see the top) is never funded.
    if (!tax || intent.taxFunded || intent.taxSelf) return { success: true, intent };
    // Parked for the owner: no further fund attempt is made (the key is
    // poisoned), so a pass that resumes it waits instead of retrying.
    if (intent.taxFundParked === true) return { success: false, errorMsg: "REPROCESSING_TAX_NOT_CREDITED" };
    let current = intent;
    if (current.taxISK === undefined) {
      // An intent saved before the corp funded the tax: quote it now.
      const quote = quotedTax(session, remaining);
      if (quote.errorMsg) return { success: false, errorMsg: quote.errorMsg };
      current = { ...current, taxISK: quote.amount, taxKey: `reprocess-tax:${corporationID}:${current.startedAtMs || now()}`, taxTriedAttempt: -1 };
      if (!writeIntent(corporationID, current)) return { success: false, errorMsg: "REPROCESSING_INTENT_NOT_SAVED" };
    }
    // Zero tax (high standings): nothing to fund, nothing to save.
    if (!(current.taxISK > 0)) return { success: true, intent: current };
    // The try's own command ID (jobs/reprocessTax): a kept intent the corp
    // could not fund is retried under the next attempt, never the refused one.
    const attempt = toPositiveInt(current.taxAttempt, 0);
    // Saved before the debit: this attempt may move ISK from here on, so
    // abandon() completes and takes back only an attempt that was tried.
    if (!(Number(current.taxTriedAttempt) >= attempt)) {
      current = { ...current, taxTriedAttempt: attempt };
      if (!writeIntent(corporationID, current)) return { success: false, errorMsg: "REPROCESSING_INTENT_NOT_SAVED" };
    }
    const funded = await tax.fund({
      corporationID, memberID: current.memberID, key: current.taxKey, amount: current.taxISK, what: `for ${current.forJob}`, attempt, sale: current.sale === true,
    });
    if (!funded.success) {
      warn(`corp=${corporationID} cannot pay the reprocessing tax ${current.taxISK} ISK for ${current.forJob}: ${funded.message || funded.errorMsg}; waiting`);
      // Refused for want of ISK: the next try takes the next attempt. Unsaved,
      // the next try repeats this one and is refused again from the receipt.
      if (funded.noFunds) writeIntent(corporationID, { ...current, taxAttempt: attempt + 1 });
      // A poisoned fund key would retry forever: count it, and park at the cap.
      if (funded.corpMayBeDebited && funded.poisoned) countFundPoison(corporationID, current, attempt, funded);
      // The corp may already have paid (the member credit failed, or the
      // debit's outcome is unknown): keep the intent so a retry under the
      // same key completes it instead of paying again under a new one.
      return { success: false, errorMsg: funded.corpMayBeDebited ? "REPROCESSING_TAX_NOT_CREDITED" : "REPROCESSING_TAX_UNFUNDED" };
    }
    current = { ...current, taxFunded: true };
    writeIntent(corporationID, current);
    info(`corp=${corporationID} funded the reprocessing tax ${current.taxISK} ISK to member ${current.memberID}`);
    return { success: true, intent: current };
  }

  function stackQuantity(item) {
    return toPositiveInt(item.stacksize !== undefined ? item.stacksize : item.quantity, 0);
  }

  // The stacks' quantities as the tax was quoted (saved with a taxed intent).
  function quantitiesOf(itemIDs) {
    const quantities = {};
    for (const itemID of itemIDs) {
      const item = findItem(itemID);
      if (item) quantities[itemID] = stackQuantity(item);
    }
    return quantities;
  }

  // A stack still waiting to be reprocessed: the corp's, and, when the intent
  // saved its quantity, at that quantity. eve.js consumes whole portions and
  // leaves the rest of a stack under its itemID, so a reprocessed stack can
  // still be there with fewer units.
  function stackWaiting(intent, corporationID, itemID) {
    const item = findItem(itemID);
    if (!item || toPositiveInt(item.ownerID, 0) !== corporationID) return false;
    const saved = intent.taxQuantities && intent.taxQuantities[itemID];
    return saved === undefined || stackQuantity(item) === saved;
  }

  // Runs (or resumes) a saved intent with the member's session. Resolves
  // { success, processed: [itemID] } and clears the intent when done.
  async function run(corporationID, session, savedIntent) {
    let intent = savedIntent;
    const remaining = intent.itemIDs.filter((itemID) => stackWaiting(intent, corporationID, itemID));
    if (remaining.length) {
      const funding = await ensureFunded(corporationID, session, intent, remaining);
      if (!funding.success) return funding;
      intent = funding.intent;
      const before = tax && balanceOf && intent.taxISK > 0 ? balanceOf(intent.memberID) : null;
      const result = await reprocessing().reprocessItems(session, { itemIDs: remaining, fromLocationID: intent.locationID });
      if (!result || result.success !== true) {
        return { success: false, errorMsg: (result && result.errorMsg) || "REPROCESSING_FAILED" };
      }
      const processed = (result.data && result.data.processedItemIDs) || [];
      if (!processed.length) return { success: false, errorMsg: "REPROCESSING_NOTHING_PROCESSED" };
      // The quote covers the whole intent: compare only when all of it was
      // sent and processed in this pass (a resume sends fewer stacks).
      if (before !== null && remaining.length === intent.itemIDs.length && processed.length === remaining.length) {
        const debited = Math.round((Number(before) - Number(balanceOf(intent.memberID))) * 100) / 100;
        if (Math.abs(debited - intent.taxISK) > 0.01) {
          warn(`corp=${corporationID} eve.js debited ${debited} ISK for reprocessing but the quote was ${intent.taxISK}`);
        }
      }
    }
    writeIntent(corporationID, null);
    return { success: true, processed: remaining };
  }

  function pending(corporationID) {
    return readIntent(toPositiveInt(corporationID, 0));
  }

  // jobs: the board's jobs in order. location: { inventoryLocationID, flagID }
  // of the Industry division. Plans the first batch reprocessing would make
  // ready: { job, itemIDs } or null.
  // The board's batches reprocessing would make ready: waiting, blueprint
  // there, short of minerals (or ice products) only. In board order.
  function candidates(jobs) {
    return (jobs || []).filter((job) => job && job.status === "waiting" && job.blueprint && job.reason === "inputs short" &&
      Array.isArray(job.waitingFor) && job.waitingFor.length && job.waitingFor.every((line) => isMineral(line.typeID)));
  }

  // The corp's loose ore stacks in the Industry division at location.
  function oreAt(corporationID, location) {
    if (!location) return [];
    return (listItems(corporationID, location.inventoryLocationID, location.flagID) || [])
      .filter((item) => toPositiveInt(item.categoryID, 0) === ASTEROID_CATEGORY_ID && Number(item.singleton) !== 1 &&
        toPositiveInt(item.ownerID, 0) === corporationID);
  }

  // Whether stacks could be for sale at all (nothing to look for otherwise).
  function saleOpen(corporationID) {
    try {
      return Boolean(forSale && saleActive(corporationID));
    } catch (_) {
      return false;
    }
  }

  // The ore stacks at location reprocessing would turn into minerals to sell
  // (S-5): [item]. With a session, only the stacks eve.js's quote says give
  // something (a stack under one portion gives nothing), so no order is made
  // for ore that cannot be reprocessed.
  function saleOre(corporationID, location, session = null) {
    if (!saleOpen(corporationID)) return [];
    const ore = oreAt(corporationID, location);
    if (!ore.length) return [];
    let wanted = [];
    try {
      wanted = forSale(corporationID, ore) || [];
    } catch (error) {
      warn(`moon ore for sale unreadable corp=${corporationID}: ${error.message}`);
    }
    const ids = new Set(wanted.map((itemID) => toPositiveInt(itemID, 0)));
    const named = ore.filter((item) => ids.has(toPositiveInt(item.itemID, 0)));
    if (!session || !named.length) return named;
    const { quotes } = quoteStacks(session, named);
    if (!quotes) return [];
    const gives = new Set(quotes.map((quote) => quote.itemID));
    return named.filter((item) => gives.has(item.itemID));
  }

  // eve.js's quotes of these stacks with the session's member, the ones that
  // give anything. null when eve.js refuses ({ errorMsg } given back).
  function quoteStacks(session, ore) {
    let quoted;
    try {
      quoted = reprocessing().buildReprocessingQuotesForItems(session, ore.map((item) => item.itemID));
    } catch (error) {
      warn(`reprocessing not quoted: ${error.message}`);
      return { quotes: null, errorMsg: "REPROCESSING_NOT_QUOTED" };
    }
    if (!quoted || quoted.success !== true || !quoted.data || !quoted.data.quotesByItemID) {
      return { quotes: null, errorMsg: (quoted && quoted.errorMsg) || "REPROCESSING_NOT_QUOTED" };
    }
    return { quotes: [...quoted.data.quotesByItemID.values()].filter((quote) => quote && quote.portions > 0), errorMsg: null };
  }

  // What the session's member would reprocess at location for these batches
  // (candidates()), as many of them as the ore covers, in order: a batch the
  // ore cannot cover on top of the ones before it is left for later.
  //   { jobs: [batch], itemIDs, saleItemIDs, taxISK, wasteISK } (wasteISK:
  //   reprocessYield wasteOf of the picked stacks; saleItemIDs: the moon ore
  //   stacks added for sale, also in itemIDs; jobs may be empty then), null
  //   when it covers no batch and no sale stack, or
  //   { errorMsg } when eve.js refuses to quote (REPROCESSING_OFFLINE).
  function plan({ corporationID, session, jobs, location }) {
    const wanted = candidates(jobs);
    const sale = saleOre(corporationID, location);
    if (!wanted.length && !sale.length) return null;
    const ore = oreAt(corporationID, location);
    if (!ore.length) return null;
    // Quoted as reprocessItems quotes (no recoverables for randomized-output
    // types): a randomized stack's recoverables are only an average of random
    // draws, so counting them could call a batch covered that the run leaves
    // short, ore and tax spent for nothing. Such a stack is never picked, so
    // the waste of the picked ones is the same either way.
    const { quotes, errorMsg } = quoteStacks(session, ore);
    if (!quotes) return { errorMsg };
    const need = {};
    const covered = [];
    let itemIDs = [];
    for (const job of wanted) {
      const next = { ...need };
      for (const line of job.waitingFor) next[line.typeID] = (next[line.typeID] || 0) + (Number(line.short) || 0);
      const picked = pickOreStacks(next, quotes);
      if (!picked || !picked.length) continue;
      Object.assign(need, next);
      covered.push(job);
      itemIDs = picked;
    }
    // Stacks for sale go along (those the quote says give something).
    const saleItemIDs = sale.map((item) => item.itemID).filter((itemID) => quotes.some((quote) => quote.itemID === itemID) && !itemIDs.includes(itemID));
    if (!covered.length && !saleItemIDs.length) return null;
    itemIDs = [...itemIDs, ...saleItemIDs].sort((a, b) => a - b);
    const used = quotes.filter((quote) => itemIDs.includes(quote.itemID));
    return {
      jobs: covered,
      itemIDs,
      saleItemIDs,
      taxISK: sumTax(used),
      wasteISK: Math.round(wasteOf(used, adjustedPrice) * 100) / 100,
    };
  }

  function choose({ corporationID, session, jobs, location }) {
    const wanted = candidates(jobs);
    if (!wanted.length) return null;
    const ore = oreAt(corporationID, location);
    if (!ore.length) return null;
    const { quotes } = quoteStacks(session, ore);
    if (!quotes) return null;
    for (const job of wanted) {
      const need = Object.fromEntries(job.waitingFor.map((line) => [line.typeID, line.short]));
      const itemIDs = pickOreStacks(need, quotes);
      // The tax of the picked stacks, from this same quote (start funds it).
      if (itemIDs && itemIDs.length) return { job, itemIDs, taxISK: sumTax(quotes.filter((quote) => itemIDs.includes(quote.itemID))) };
    }
    return null;
  }

  // Saves the intent, then reprocesses.
  // stationID (step 11b): the refining hub the ore is at, kept so a resume
  // docks the stand-in there; left out for the HQ. taxISK: choose()'s quote
  // of these stacks, quoted again when left out. jobs: the batches (plan()),
  // in place of job. tripRef / holdRef: kept on the intent (R-2, above).
  // sale (V-9): the run is the sale pipeline's (lib/market/costLedger tags its tax so).
  async function start({ corporationID, memberID, session, job, jobs, itemIDs, location, stationID = 0, taxISK: chosenTax, tripRef, holdRef, forSale: forSaleStacks = false, sale = false }) {
    const startedAtMs = nextStartedAtMs();
    let taxISK;
    if (tax) {
      if (Number.isFinite(chosenTax)) {
        taxISK = chosenTax;
      } else {
        const quote = quotedTax(session, itemIDs);
        if (quote.errorMsg) return { success: false, errorMsg: quote.errorMsg };
        taxISK = quote.amount;
      }
    }
    // The wallet cap (see the top): asked once, saved on the intent below.
    const decision = tax && taxISK > 0 && payGate ? payGate.check(memberID, corporationID) : null;
    const taxSelf = Boolean(decision && decision.pay === false);
    if (taxSelf && refinerRefusal(corporationID, memberID, taxISK, decision)) return { success: false, errorMsg: "REPROCESSING_TAX_AT_CAP" };
    const keys = Array.isArray(jobs) && jobs.length ? jobs.map((entry) => entry.key) : (job ? [job.key] : []);
    if (forSaleStacks) keys.push("moon ore for sale");
    const forJob = keys.join(", ");
    // The active slot is one per corp: a parked intent waiting for its owner
    // is moved aside first, so a new run never destroys its settlement record.
    if (!archiveParkedIntent(corporationID)) return { success: false, errorMsg: "REPROCESSING_INTENT_NOT_SAVED" };
    const intent = {
      forJob, memberID, itemIDs, locationID: location.inventoryLocationID, startedAtMs,
      ...(toPositiveInt(stationID, 0) ? { stationID: toPositiveInt(stationID, 0) } : {}),
      ...(tripRef ? { tripRef: String(tripRef) } : {}),
      ...(holdRef ? { holdRef: String(holdRef) } : {}),
      ...(sale ? { sale: true } : {}),
      ...(tax ? { taxISK, taxKey: `reprocess-tax:${corporationID}:${startedAtMs}`, taxQuantities: quantitiesOf(itemIDs), taxTriedAttempt: -1 } : {}),
      ...(decision ? { walletCap: decision } : {}),
      ...(taxSelf ? { taxSelf: true } : {}),
    };
    if (!writeIntent(corporationID, intent)) return { success: false, errorMsg: "REPROCESSING_INTENT_NOT_SAVED" };
    const done = await run(corporationID, session, intent);
    // A corp that cannot fund the tax gets no saved intent: nothing was paid.
    if (!done.success && done.errorMsg === "REPROCESSING_TAX_UNFUNDED") writeIntent(corporationID, null);
    return done;
  }

  // Drops the intent because nothing will be reprocessed (the structure's
  // service is off, the member cannot dock): the funding is taken back from
  // the member, unless some stacks were already reprocessed. Resolves false,
  // keeping the intent, while the funding's outcome is unknown (a wallet call
  // threw): the next pass retries under the same key.
  async function abandon(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    const intent = readIntent(corpID);
    // A tax the member paid itself (the wallet cap) was never funded: nothing to take back.
    if (intent && tax && intent.taxKey && intent.taxISK > 0 && !intent.taxSelf) {
      // Parked: the reverse (or fund) under this key answered poisoned answers
      // up to its cap, so it is never retried again. The intent stays saved
      // (with the key and amount) for the owner to settle by hand.
      if (intent.taxReverseParked === true || intent.taxFundParked === true) return false;
      const untouched = intent.itemIDs.every((itemID) => {
        if (!stackWaiting(intent, corpID, itemID)) return false;
        const item = findItem(itemID);
        return !intent.locationID || toPositiveInt(item.locationID, 0) === 0 || toPositiveInt(item.locationID, 0) === intent.locationID;
      });
      if (untouched) {
        const args = {
          corporationID: corpID, memberID: intent.memberID, key: intent.taxKey, amount: intent.taxISK, what: `for ${intent.forJob}`,
          attempt: toPositiveInt(intent.taxAttempt, 0), sale: intent.sale === true,
        };
        let funded = intent.taxFunded === true;
        // An attempt never tried moved nothing: there is nothing to complete
        // or take back. An intent saved before tries were recorded may have
        // tried attempt 0.
        const tried = intent.taxTriedAttempt === undefined ? args.attempt === 0 : Number(intent.taxTriedAttempt) >= args.attempt;
        if (!funded && tried) {
          // A funding that may have half-landed (corp debited, member not
          // credited): complete it under its key, then take it all back. A
          // clean refusal means the corp never paid under this key.
          const completed = await tax.fund(args);
          if (completed.corpMayBeDebited) {
            // A poisoned fund key would retry forever: count it, park at the cap.
            if (completed.poisoned) countFundPoison(corpID, intent, args.attempt, completed);
            warn(`corp=${corpID} reprocessing tax ${intent.taxISK} ISK for ${intent.forJob} not settled: ${completed.message || completed.errorMsg}; kept`);
            return false;
          }
          funded = completed.success === true;
        }
        if (funded) {
          const back = await tax.reverse(args);
          if (!back.success) {
            warn(`corp=${corpID} reprocessing tax ${intent.taxISK} ISK not taken back from member ${intent.memberID}: ${back.message || back.errorMsg}`);
            if (back.retry) {
              // A passing outage (busy, timed out, uncertain, no answer) is not
              // a poisoned key: it is retried next pass and never counted.
              if (back.poisoned) {
                const attempts = toPositiveInt(intent.taxReverseAttempts, 0) + 1;
                if (attempts >= MAX_REVERSE_ATTEMPTS) {
                  const reverseKey = `${intent.taxKey}:reverse`;
                  // Both park-counting answers mean a receipt is already stored
                  // under this key, and it may hold a success: say what it holds
                  // instead of asserting the credit did not land, and never
                  // invite a re-credit under a new key (a same-key replay is the
                  // only safe move; both sides dedupe).
                  const stored = back.receipt && back.receipt.result ? back.receipt.result : null;
                  const credit = stored && stored.success === true
                    ? `the corp credit under ${reverseKey} is recorded as landed by its stored receipt (result ${JSON.stringify(stored)})`
                    : `the corp credit under ${reverseKey} is not known to have landed (${stored ? `its stored receipt result is ${JSON.stringify(stored)}` : "no stored receipt result is available"})`;
                  // Say the legs as they are: the member debit above landed, the
                  // corp credit is the leg that did not, and how to settle it.
                  const moved = back.memberMoved
                    ? `the member leg moved (member ${intent.memberID} debited ${back.memberMoved} ISK under ${reverseKey}); ${credit}`
                    : `no ISK is known to have moved on either leg; ${credit}`;
                  warn(`corp=${corpID} reprocessing tax ${intent.taxISK} ISK for ${intent.forJob} under key ${intent.taxKey} PARKED after ${attempts} poisoned reverse answers (${back.errorMsg}): ${moved}; settle by hand: replay the reverse under ${reverseKey} (both sides dedupe), never credit it under a new key`);
                  writeIntent(corpID, { ...intent, taxReverseAttempts: attempts, taxReverseParked: true });
                } else {
                  writeIntent(corpID, { ...intent, taxReverseAttempts: attempts });
                }
              }
              return false;
            }
          }
        }
      }
    }
    return writeIntent(corpID, null);
  }

  // Why this member is passed over for a run whose tax is taxISK (the wallet
  // cap, see the top): at or over its cap the corp does not fund the tax, and
  // its own wallet cannot pay it. null: it may do the run (an unreadable
  // wallet or gate fails open: the run starts, and eve.js refuses it if the
  // wallet really is short).
  function refinerRefusal(corporationID, memberID, taxISK, decided = null) {
    if (!tax || !payGate || !(Number(taxISK) > 0)) return null;
    try {
      const decision = decided || payGate.check(memberID, corporationID);
      if (!decision || decision.pay !== false) return null;
      const balance = balanceOf ? Number(balanceOf(memberID)) : NaN;
      if (!Number.isFinite(balance) || balance >= Number(taxISK)) return null;
      return "its wallet is at the cap, so the corp does not pay its reprocessing tax, and it cannot pay it";
    } catch (error) {
      warn(`wallet cap of member ${memberID} unreadable: ${error.message}`);
      return null;
    }
  }

  function clear(corporationID) {
    return writeIntent(toPositiveInt(corporationID, 0), null);
  }

  // Ledger source (kind "reprocess"): the member reprocessing in place while
  // its intent is saved. A trip's member is reported by the work trip. A
  // parked intent (reverse or fund) is waiting for the owner, not running: the
  // worker lets its member go, so it must not be reported (else the ledger's
  // reconcile claims the member back every pass and the queue never hands it
  // new work).
  function active(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    const intent = corpID ? readIntent(corpID) : null;
    if (!intent || intent.taxReverseParked === true || intent.taxFundParked === true || !intent.holdRef || intent.tripRef || !toPositiveInt(intent.memberID, 0)) return [];
    return [{ memberID: toPositiveInt(intent.memberID, 0), kind: "reprocess", ref: intent.holdRef, label: `Reprocessing for ${intent.forJob}` }];
  }

  return Object.freeze({ abandon, active, candidates, choose, clear, oreAt, pending, plan, refinerRefusal, run, saleOpen, saleOre, start });
}

module.exports = { ASTEROID_CATEGORY_ID, createReprocessForJobs, pickOreStacks };
