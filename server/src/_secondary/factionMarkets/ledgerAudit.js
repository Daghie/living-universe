"use strict";

// Owner rule, 7 Nov 2026 (03:08): every faction trade is a real market order. This is the
// acceptance check for it. Given the faction ledgers, the station-trade rows, the procurement
// orders and a READ-ONLY daemon lookup (`getOrder`, the GetOrder RPC), it requires every ledger
// cash change to be explained by a daemon order, matched by order id, quantity and price:
//
//   proceeds   = faction asks sold (daemon order filled by exactly the units the ledger sold)
//              + player bids the faction sold into (the daemon fill is at least the units sold)
//   payments   = faction purchases of a listed ask + procurement bid fills
//   broker fee = a real placed ask
//   sources    = only the declared non-trade grants; never an ore sale
//
// Any ledger total the matched orders do not explain, any order the daemon does not know or that
// disagrees on side, price or quantity, a ledger whose cash does not balance, and any
// "pirateOreSale" source is returned as `unmatched`. Retention prunes old rows, so run it on a
// world younger than the retention window. It reads state only and writes nothing.

const treasury = require("./treasury");

const NON_TRADE_SOURCES = new Set(["opening", "allowance", "startingGrant", "warSubsidy", "transfer"]);
const PAID = new Set(["settled", "awaiting_collection", "lost"]);
const cents = value => Math.round(Number(value || 0) * 100);

async function auditFactionLedgers({ accounts = [], trades = [], procurementOrders = [], getOrder, factionOf }) {
  const unmatched = [], expected = new Map();
  let checked = 0;
  const total = factionID => {
    if (!expected.has(factionID)) expected.set(factionID, { proceeds: 0, payments: 0, broker: 0 });
    return expected.get(factionID);
  };
  const miss = (reason, detail) => unmatched.push({ reason, ...detail });
  const read = async orderID => {
    const answer = await getOrder(String(orderID));
    const row = answer?.row || answer?.order?.row || null;
    return row ? { ...row, owner_id: row.owner_id ?? answer.owner_id } : null;
  };
  // One order check: it exists, on the right side, at the row's price, filled by enough units.
  async function matchOrder(label, row, { bid, filled, exact = false }) {
    checked++;
    const order = row.orderID ? await read(row.orderID) : null;
    const base = { label, tradeID: row.tradeID || row.orderID, orderID: row.orderID, quantity: filled, price: row.price };
    if (!order) return miss("NO_DAEMON_ORDER", base), false;
    const done = Number(order.vol_entered) - Number(order.vol_remaining);
    if (Boolean(order.bid) !== bid) return miss("WRONG_SIDE", base), false;
    if (cents(order.price) !== cents(row.price)) return miss("PRICE_MISMATCH", { ...base, daemonPrice: order.price }), false;
    if (exact ? done !== filled : done < filled) return miss("QUANTITY_MISMATCH", { ...base, daemonFilled: done }), false;
    return true;
  }
  for (const trade of trades) {
    const factionID = factionOf(trade.corporationID);
    if (!factionID) continue;
    const sums = total(factionID), unit = cents(trade.price);
    if (trade.kind === "sell" && trade.orderID) {
      const sold = trade.quantity - (trade.remainingQuantity ?? trade.quantity);
      if (await matchOrder("faction ask", trade, { bid: false, filled: sold, exact: true })) {
        sums.proceeds += sold * unit; sums.broker += cents(trade.brokerFeeISK);
      }
    } else if (trade.kind === "bidfill" && trade.status === "filled") {
      if (await matchOrder("faction sale into a player bid", trade, { bid: true, filled: trade.quantity })) {
        sums.proceeds += trade.quantity * unit;
      }
    } else if (trade.kind === "buy" && PAID.has(trade.status)) {
      if (await matchOrder("faction purchase of a listed ask", trade, { bid: false, filled: trade.quantity })) {
        sums.payments += trade.quantity * unit;
      }
    } else if (trade.kind === "sell" && trade.brokerFeeISK) {
      // Charged but not placed yet: only a row still being placed may owe an order.
      if (["reserving", "placing"].includes(trade.status)) sums.broker += cents(trade.brokerFeeISK);
      else miss("LISTING_WITHOUT_ORDER", { tradeID: trade.tradeID });
    }
  }
  for (const order of procurementOrders) {
    const factionID = factionOf(order.corporationID);
    if (!factionID || !(order.filledQuantity > 0)) continue;
    if (await matchOrder("procurement bid", { orderID: order.orderID, price: order.price, tradeID: order.orderID },
      { bid: true, filled: order.filledQuantity })) {
      total(factionID).payments += cents(order.spentISK);
    }
  }
  for (const account of accounts) {
    const ledger = account.ledger;
    if (!ledger) continue;
    checked++;
    const sums = total(account.factionID);
    for (const [field, mine, theirs] of [["proceedsCents", sums.proceeds, ledger.proceedsCents],
      ["paymentsCents", sums.payments, ledger.paymentsCents], ["broker", sums.broker, ledger.sinks.broker]]) {
      if (mine !== theirs) miss("LEDGER_TOTAL_UNMATCHED", { factionID: account.factionID, field, ledger: theirs, matchedOrders: mine });
    }
    for (const [kind, value] of Object.entries(ledger.sources)) {
      if (value > 0 && !NON_TRADE_SOURCES.has(kind)) miss("SOURCE_NOT_A_TRADE_OR_GRANT", { factionID: account.factionID, kind, value });
    }
    const balance = treasury.balance(account);
    if (balance && !balance.balanced) miss("CASH_OUTSIDE_LEDGER", { factionID: account.factionID,
      differenceCents: balance.actualCents - balance.expectedCents });
  }
  return { checked, unmatched };
}

module.exports = { auditFactionLedgers, NON_TRADE_SOURCES };
