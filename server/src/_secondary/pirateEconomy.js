"use strict";

const money = value => Math.round(value * 100) / 100;

// These two refusals mean "this deposit cannot be settled until the catalog
// changes". The runtime parks the deposit (status "held") instead of retrying it
// every pulse; the flag is what tells it apart from a transient fault.
const holdError = (reason, typeID, unitPrice) => Object.assign(new Error(`${reason}:${typeID}`),
  { depositHold: reason, typeID: Number(typeID), unitPrice: Number(unitPrice) || 0 });

// b31 token diagnostic (coord decision A, 23 Nov): a FACTION_TOKEN_COLLISION says nothing about WHICH identity check
// fired. The collision stays the same throw (same message, no skip/quarantine: money path); the runtime's
// reportCollision turns the named check + both payloads into one WARN per deposit per boot.
const clip = (value, max) => { const text = JSON.stringify(value) ?? "null"; return text.length > max ? `${text.slice(0, max - 3)}...` : text; };
function describeCollision({ check, depositID, plan, receipt }) {
  const brief = row => row && ({ status: row.status, corporationID: row.corporationID, stationID: row.stationID,
    token: row.token, custodyMode: row.custodyMode, keptItems: row.keptItems, retainedSurplusItems: row.retainedSurplusItems, items: row.items });
  return `FACTION_TOKEN_COLLISION check=${check} deposit=${depositID} token=${plan?.token} plan=${clip(brief(plan), 280)} receipt=${clip(brief(receipt), 280)}`;
}
function collision(d, check, deposit, plan, receipt) {
  try { d.reportCollision?.({ check, depositID: deposit.depositID, plan: structuredClone(plan), receipt: structuredClone(receipt ?? null) }); }
  catch { /* a diagnostic never changes the outcome */ }
  return new Error("FACTION_TOKEN_COLLISION");
}
const stored = (d, plan) => { try { return d.receipt?.(plan); } catch { return null; } };
// A collision thrown by the custody write itself is reported with the receipt that is stored, then rethrown unchanged.
function custodyWrite(d, check, deposit, plan, write) {
  let result;
  try { result = write(); }
  catch (error) {
    if (error?.message === "FACTION_TOKEN_COLLISION") throw collision(d, check, deposit, plan, stored(d, plan));
    throw error;
  }
  if (result?.errorMsg === "FACTION_TOKEN_COLLISION") throw collision(d, check, deposit, plan, stored(d, plan));
  return result;
}

// Freeze the finite ore split before handing custody to the faction ledger.
// Money and the delivered receipt share a checkpoint; kept ore earns no ISK.
function settleDeposit(deposit, corporationID, nowMs, d) {
  if (!d.employer(corporationID)?.pirate) return false;
  if (deposit.status !== "pending") return true;
  if (deposit.creditedTypeIDs?.length) {
    throw new Error("pirate-ore-already-partially-refined");
  }
  const account = d.account(corporationID);
  if (!account) throw new Error("PIRATE_ACCOUNT_UNAVAILABLE");
  const authorized = d.canRetain(corporationID, Number(deposit.destinationStationID));
  const previousPlan = deposit.pirateOreSettlement;
  // M3.2 (coord decision A): with NO frozen plan, a committed receipt under this deposit's token is what actually
  // moved (the deposit row came back without its plan while the stock table kept the receipt). Look it up by token
  // BEFORE building the plan from deposit.ore, or credit/hold collides on every pass. With a plan, nothing changes.
  const orphan = previousPlan ? null : d.receipt?.({ corporationID, token: `pirate-ore:${deposit.depositID}` });
  const custody = previousPlan?.keptItems.length ? d.receipt?.(previousPlan) : orphan || null;
  const items = rows => JSON.stringify(rows.map(row => [Number(row.typeID), Number(row.quantity)])
    .sort((a, b) => a[0] - b[0]));
  if (orphan) {
    if (!["credited", "held-for-haul"].includes(orphan.status) || Number(orphan.corporationID) !== Number(corporationID) ||
        Number(orphan.stationID) !== Number(deposit.destinationStationID)) {
      throw collision(d, "orphan", deposit, { token: `pirate-ore:${deposit.depositID}`, corporationID, stationID: deposit.destinationStationID }, orphan);
    }
    deposit.pirateOreSettlement = { corporationID, stationID: deposit.destinationStationID,
      token: `pirate-ore:${deposit.depositID}`, policyRevision: 1, amount: 0, soldItems: [],
      keptItems: orphan.items.map(row => ({ typeID: row.typeID, quantity: row.quantity })),
      custodyMode: orphan.status === "held-for-haul" ? "hold-and-haul" : "base" };
  } else if (custody) {
    if (!["credited", "held-for-haul"].includes(custody.status) || Number(custody.corporationID) !== Number(previousPlan.corporationID) ||
        Number(custody.stationID) !== Number(previousPlan.stationID) || items(custody.items) !== items(previousPlan.keptItems)) {
      throw collision(d, "custody", deposit, previousPlan, custody);
    }
  }
  // A non-base berth holds its ore until a real hauler can take it to a base.
  // An existing frozen split and any committed receipt retain their identity.
  if (!previousPlan && !orphan) {
    for (const row of deposit.ore || []) {
      const good = d.good(row.typeID);
      if (!good || good.saleBlocker) throw holdError("UNCATALOGUED_MINING_DELIVERY", row.typeID);
    }
    // New arrivals never cash out raw ore at an invented buyer. All ore is
    // retained for refining; real mineral sell orders alone earn future income.
    // Frozen old custody receipts keep their identity below.
    const keptItems = (deposit.ore || []).map(row => ({ typeID: row.typeID, quantity: row.quantity }));
    const kept = new Map(keptItems.map(row => [Number(row.typeID), row.quantity]));
    const soldItems = (deposit.ore || []).map(row => ({ typeID: row.typeID,
      quantity: row.quantity - (kept.get(Number(row.typeID)) || 0),
      unitPrice: Number(d.good(row.typeID)?.priceAnchor || 0) })).filter(row => row.quantity > 0);
    if (!(deposit.ore || []).length || soldItems.some(row => !Number.isFinite(row.unitPrice * row.quantity) || !(row.unitPrice > 0))) {
      throw new Error("pirate-ore-price-unavailable");
    }
    deposit.pirateOreSettlement = { corporationID, stationID: deposit.destinationStationID,
      token: `pirate-ore:${deposit.depositID}`, keptItems, soldItems,
      policyRevision: 1,
      custodyMode: authorized ? "base" : "hold-and-haul",
      amount: money(soldItems.reduce((sum, row) => sum + row.unitPrice * row.quantity, 0)) };
  }
  if (!custody && previousPlan && !authorized) previousPlan.custodyMode = "hold-and-haul";
  // Pending legacy cash-out intent is not a real buyer. Preserve its original
  // kept-ore receipt and fence the unsold mined remainder under a second token.
  // Delivered cash receipts returned above are never revisited or clawed back.
  const frozen = deposit.pirateOreSettlement;
  if (frozen.soldItems.length && !frozen.refineOnlyRevision) {
    frozen.retainedSurplusItems = frozen.soldItems.map(row => ({ typeID: row.typeID, quantity: row.quantity }));
    frozen.retainedSurplusToken = `${frozen.token}:refine-surplus:v1`;
    frozen.refineOnlyRevision = 1;
  }
  for (const row of frozen.soldItems) {
    const good = d.good(row.typeID);
    if (!good || good.saleBlocker) throw holdError("UNCATALOGUED_MINING_DELIVERY", row.typeID);
  }
  // Re-fence in-memory retries too: a failed save is not durable evidence.
  d.checkpoint([{ collection: "miningDeposits", id: deposit.depositID }]);
  const plan = deposit.pirateOreSettlement;
  if (plan.keptItems.length && !custody) {
    const hold = !authorized;
    if (hold && Number(deposit.arrivalStationID) !== Number(plan.stationID)) {
      throw new Error("MINING_DROPOFF_BERTH_UNVERIFIED");
    }
    const result = custodyWrite(d, hold ? "hold" : "credit", deposit, plan, () => (hold ? d.hold : d.credit)({
      corporationID: plan.corporationID, stationID: plan.stationID,
      token: plan.token, items: plan.keptItems, depositID: deposit.depositID,
      arrivalStationID: deposit.arrivalStationID, nowMs,
      authority: "living-economy", reason: "pirate-factory-ore" }));
    if (!result?.success) {
      throw new Error(result?.errorMsg || "pirate-factory-ore-credit-failed");
    }
  }
  if (plan.retainedSurplusItems?.length) {
    const receipt = d.receipt?.({ ...plan, token: plan.retainedSurplusToken });
    if (receipt && (!["credited", "held-for-haul"].includes(receipt.status) ||
        Number(receipt.corporationID) !== Number(plan.corporationID) || Number(receipt.stationID) !== Number(plan.stationID) ||
        items(receipt.items) !== items(plan.retainedSurplusItems))) {
      throw collision(d, "surplus", deposit, { ...plan, token: plan.retainedSurplusToken }, receipt);
    }
    if (!receipt) {
      const hold = !authorized;
      if (hold && Number(deposit.arrivalStationID) !== Number(plan.stationID)) throw new Error("MINING_DROPOFF_BERTH_UNVERIFIED");
      const surplusPlan = { ...plan, token: plan.retainedSurplusToken };
      const result = custodyWrite(d, hold ? "hold" : "credit", deposit, surplusPlan, () => (hold ? d.hold : d.credit)({
        corporationID: plan.corporationID, stationID: plan.stationID,
        token: plan.retainedSurplusToken, items: plan.retainedSurplusItems, depositID: deposit.depositID,
        arrivalStationID: deposit.arrivalStationID, nowMs, authority: "living-economy", reason: "pirate-refine-surplus" }));
      if (!result?.success) throw new Error(result?.errorMsg || "pirate-surplus-credit-failed");
    }
  }
  // Owner rule 7 Nov 2026: every faction trade is a real market order. Mined ore never
  // becomes ISK here, whatever a frozen legacy plan's `amount` says; pirates sell
  // refined output on the market like everyone else.
  const previousAccount = structuredClone(account), previousDeposit = { ...deposit };
  account.updatedAtMs = nowMs;
  Object.assign(deposit, { status: "delivered", deliveredAtMs: nowMs,
    settlement: custody?.status === "held-for-haul" || plan.custodyMode === "hold-and-haul"
      ? "pirate-ore-held-for-haul" : plan.policyRevision || plan.refineOnlyRevision ? "pirate-ore-for-refining" : plan.keptItems.length ? "pirate-factory-ore-and-sale" : "pirate-ore-sale",
    grossMarketValue: 0, lastError: null, outputs: [], outputValuations: [] });
  try {
    d.checkpoint([{ collection: "miningDeposits", id: deposit.depositID }]);
  } catch (error) {
    for (const key of Object.keys(account)) delete account[key];
    Object.assign(account, previousAccount);
    for (const key of Object.keys(deposit)) delete deposit[key];
    Object.assign(deposit, previousDeposit);
    throw error;
  }
  return true;
}

// Older worlds may have a debit fenced before the supplier's matching stock
// credit. Settle that recorded obligation, but create no new purchases from
// the former unlimited supplier. New goods must come from physical custody.
function purchase(_targets, _nowMs, d) {
  function deliver(account) {
    const pending = account.piratePurchase;
    if (!pending) return;
    // Also fence retries after a checkpoint failure in this process: a receipt
    // in memory is not evidence that its debit reached durable storage.
    d.checkpoint([]);
    const result = d.credit(pending);
    if (!result?.success) throw new Error("PIRATE_PURCHASE_CREDIT_FAILED");
    delete account.piratePurchase;
    try { d.checkpoint([]); }
    catch (error) { account.piratePurchase = pending; throw error; }
  }
  for (const account of d.pendingAccounts?.() || []) {
    try { deliver(account); }
    catch (error) {
      require("./economyFailureIsolation").failItem(d.state || {}, "piratePurchases", account, error,
        _nowMs, d.reportFailure);
    }
  }
}

module.exports = { settleDeposit, purchase, describeCollision };
