"use strict";

const crypto = require("node:crypto");
const engine = require("../modApi");
const CONTRACT = "faction-material-cleanup/1";
const MATERIAL_CATEGORIES = new Set(["low_mineral", "high_mineral", "salvage", "planetary"]);
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}
const digest = value => crypto.createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");
const sorted = rows => [...(rows || [])].sort((a, b) => JSON.stringify(canonical(a)).localeCompare(JSON.stringify(canonical(b))));
const address = (factionID, stationID, typeID) => `${factionID}:${stationID}:${typeID}`;
const positive = value => Number.isSafeInteger(value) && value > 0;
const FREE = 1, OTHER = 2, UNKNOWN = 4;

function manifestDigest(manifest) {
  return digest({ contract: manifest.contract, evidenceDigest: manifest.evidenceDigest, rows: manifest.rows });
}

function buildCleanupManifest({ snapshot, marketAdjustments = [], goods, atMs = Date.now() }) {
  const { getEmployer } = engine.factionProductionOwners;
  const byType = new Map(goods.filter(good => MATERIAL_CATEGORIES.has(good.category)).map(good => [Number(good.typeID), good]));
  const nodes = new Map(), market = new Map(marketAdjustments.map(row => [row.adjustment_id, row]));
  const nodeFor = (factionID, stationID, typeID) => {
    if (![factionID, stationID, typeID].every(positive)) throw Error("CLEANUP_ADDRESS_INVALID");
    const key = address(factionID, stationID, typeID);
    if (!nodes.has(key)) nodes.set(key, { factionID, stationID, typeID, available: 0, net: 0,
      credits: [], incoming: [], downstream: [], debits: 0, flags: 0, sources: [] });
    return nodes.get(key);
  };
  const localBalances = snapshot.balances.filter(row => positive(Number(row.stationID)));
  const totals = new Map();
  for (const row of localBalances) {
    if (!byType.has(Number(row.typeID))) continue;
    if (!Number.isSafeInteger(row.available) || row.available < 0) throw Error("CLEANUP_BALANCE_INVALID");
    const node = nodeFor(Number(row.factionID), Number(row.stationID), Number(row.typeID));
    if (node.balanceSeen) throw Error("CLEANUP_DUPLICATE_BALANCE");
    node.balanceSeen = true; node.available = row.available;
    const key = `${node.factionID}:${node.typeID}`;
    totals.set(key, (totals.get(key) || 0) + node.available);
  }
  const aggregate = new Map((snapshot.aggregateBalances || []).map(row => [`${row.factionID}:${row.typeID}`, row.available]));
  function source(op, item, extra = {}) {
    return { token: op.token, corporationID: op.corporationID, stationID: op.stationID,
      status: op.status || op.kind, authority: op.authority || "", typeID: item.typeID, quantity: item.quantity, ...extra };
  }
  function seedProof(op, item) {
    if (op.factionID !== 500003 || op.authority !== "market-custody-transfer" || !/^faction-market:500003:/.test(op.token)) return null;
    const withdrawal = market.get(op.token);
    const seed = market.get(`living-economy:auto-regional-stock:v1:${op.stationID}:${item.typeID}`);
    if (!withdrawal || !seed || withdrawal.station_id !== op.stationID || seed.station_id !== op.stationID ||
        withdrawal.type_id !== item.typeID || seed.type_id !== item.typeID ||
        withdrawal.delta_quantity !== -item.quantity || withdrawal.quantity_after !== 0 ||
        seed.delta_quantity !== item.quantity || seed.quantity_after !== item.quantity ||
        !Number.isFinite(Date.parse(seed.applied_at)) || !Number.isFinite(Date.parse(withdrawal.applied_at)) ||
        Date.parse(seed.applied_at) > Date.parse(withdrawal.applied_at)) return null;
    return [seed, withdrawal];
  }
  function credit(node, item, flags, evidence) {
    node.net += item.quantity; node.flags |= flags;
    node.credits.push({ quantity: item.quantity, flags }); node.sources.push(evidence);
  }
  const excludedCustody = [];
  for (const op of snapshot.custody) {
    const owner = getEmployer(op.corporationID);
    if (!owner || owner.factionID !== op.factionID) throw Error("CLEANUP_CUSTODY_FACTION_INVALID");
    if (!["credited", "reserved", "issued", "consumed", "lost", "in-transit", "delivered", "returned", "cancelled", "held-for-haul"].includes(op.status)) {
      throw Error("CLEANUP_CUSTODY_STATUS_UNKNOWN");
    }
    for (const item of op.items || []) {
      if (!byType.has(Number(item.typeID))) continue;
      if (!positive(item.quantity)) throw Error("CLEANUP_CUSTODY_QUANTITY_INVALID");
      if (["reserved", "issued", "in-transit", "held-for-haul"].includes(op.status)) excludedCustody.push(source(op, item));
      if (op.status === "held-for-haul" || op.status === "cancelled") continue;
      const node = nodeFor(op.factionID, Number(op.stationID), Number(item.typeID));
      const evidence = source(op, item);
      if (op.status === "credited") {
        const opening = byType.get(item.typeID).category === "salvage" &&
          op.authority === "faction-starting-salvage" && op.token === `faction-salvage-start:v1:${op.factionID}`;
        const proof = byType.get(item.typeID).category.endsWith("mineral") ? seedProof(op, item) : null;
        credit(node, item, opening || proof ? FREE : OTHER, { ...evidence, ...(proof ? { marketReceipts: proof } : {}) });
      } else {
        if (!op.dropoffCorporationID) { node.net -= item.quantity; node.debits += item.quantity; node.sources.push(evidence); }
        if (op.status === "delivered") {
          const destination = nodeFor(op.factionID, Number(op.destinationStationID), Number(item.typeID));
          destination.net += item.quantity;
          destination.incoming.push({ source: node, quantity: item.quantity });
          destination.sources.push({ ...evidence, destinationStationID: op.destinationStationID });
          node.downstream.push(destination);
          if (op.dropoffCorporationID) node.flags |= UNKNOWN;
        }
        if (op.status === "returned") {
          const returned = (op.returnSettlement?.items || op.items).find(row => row.typeID === item.typeID);
          if (returned) credit(nodeFor(op.factionID, Number(op.returnSettlement?.stationID || op.stationID), Number(item.typeID)),
            returned, UNKNOWN, { ...evidence, returnedQuantity: returned.quantity });
        }
      }
    }
  }
  // Folded economy custody (factionCustodyRollup): refinery, industry and
  // mining-deposit credits are never a proven free source, and their
  // consumption is an ordinary local debit, exactly as the rows were.
  for (const row of snapshot.custodyRollup || []) {
    if (!byType.has(Number(row.typeID))) continue;
    if (!Number.isSafeInteger(row.credited) || row.credited < 0 ||
        !Number.isSafeInteger(row.consumed) || row.consumed < 0) throw Error("CLEANUP_CUSTODY_ROLLUP_INVALID");
    const node = nodeFor(Number(row.factionID), Number(row.stationID), Number(row.typeID));
    const evidence = { rollup: true, factionID: row.factionID, stationID: row.stationID, typeID: row.typeID,
      credited: row.credited, consumed: row.consumed, operations: row.operations };
    if (row.credited) credit(node, { quantity: row.credited }, OTHER, evidence);
    if (row.consumed) {
      node.net -= row.consumed; node.debits += row.consumed;
      if (!row.credited) node.sources.push(evidence);
    }
  }
  const generatedIDs = new Set();
  for (const receipt of snapshot.receipts || []) {
    if (receipt.kind !== "generated") continue;
    if (!receipt.receiptID || generatedIDs.has(receipt.receiptID)) throw Error("CLEANUP_GENERATED_RECEIPT_INVALID");
    generatedIDs.add(receipt.receiptID);
    for (const item of receipt.items || []) {
      if (!byType.has(Number(item.typeID))) continue;
      if (!positive(item.quantity)) throw Error("CLEANUP_GENERATED_QUANTITY_INVALID");
      const free = byType.get(item.typeID).category === "planetary" &&
        receipt.authority === "automatic-planetary-production" && receipt.token === "planetary:v1";
      credit(nodeFor(receipt.factionID, Number(receipt.stationID), Number(item.typeID)), item, free ? FREE : UNKNOWN,
        { ...source(receipt, item), receiptID: receipt.receiptID });
    }
  }
  // One graph per synchronous audit, with at most three flag propagations per
  // edge. A transfer from any mixed/unknown source cannot prove free cargo.
  const queue = [];
  for (const node of nodes.values()) {
    node.closed = node.net === node.available && aggregate.get(`${node.factionID}:${node.typeID}`) === totals.get(`${node.factionID}:${node.typeID}`);
    if (!node.closed) node.flags |= UNKNOWN;
    if (node.flags) queue.push(node);
  }
  for (let index = 0; index < queue.length; index++) {
    const node = queue[index];
    for (const destination of node.downstream) {
      const flags = destination.flags | node.flags;
      if (flags !== destination.flags) { destination.flags = flags; queue.push(destination); }
    }
  }
  const rows = [];
  for (const node of nodes.values()) {
    if (!node.available) continue;
    let certain = 0, possible = 0;
    for (const line of [...node.credits, ...node.incoming.map(line => ({ quantity: line.quantity, flags: line.source.flags || UNKNOWN }))]) {
      if (line.flags === FREE) certain += line.quantity;
      if (line.flags & (FREE | UNKNOWN)) possible += line.quantity;
    }
    const bound = { lower: node.closed ? Math.min(node.available, Math.max(0, certain - node.debits)) : 0,
      upper: node.closed ? Math.min(node.available, possible) : node.available };
    const pure = node.closed && node.flags === FREE && bound.lower === node.available && bound.upper === node.available;
    const exclusions = [];
    if (!node.closed) exclusions.push("receipt-history-does-not-reconcile");
    if (node.flags & OTHER) exclusions.push(node.flags & FREE ? "mixed-free-and-other-supply" : "no-proven-free-source");
    if (node.flags & UNKNOWN || !node.flags) exclusions.push("ambiguous-or-missing-provenance");
    const good = byType.get(node.typeID);
    rows.push({ factionID: node.factionID, stationID: node.stationID, typeID: node.typeID,
      itemName: good.name || good.typeName, category: good.category, available: node.available,
      sourceReceipts: sorted(node.sources), provenanceBound: bound, retainedNet: node.net,
      proposedDebit: pure ? node.available : 0, exclusions });
  }
  rows.sort((a, b) => a.factionID - b.factionID || a.stationID - b.stationID || a.typeID - b.typeID);
  // Retain the exact evidence identity, including custody that never belongs to
  // availability. A reviewed plan cannot silently become a new cleanup plan.
  const evidenceDigest = digest({ balances: sorted(snapshot.balances), aggregateBalances: sorted(snapshot.aggregateBalances),
    custody: sorted(snapshot.custody), receipts: sorted(snapshot.receipts), marketAdjustments: sorted(marketAdjustments),
    // Absent until something has been folded, so earlier reviews keep their digest.
    ...(snapshot.custodyRollup?.length ? { custodyRollup: sorted(snapshot.custodyRollup) } : {}) });
  const manifest = { contract: CONTRACT, cleanupID: "free-materials-v1", atMs, evidenceDigest, rows,
    excludedCustody, exclusions: ["player-market-orders", "issued-fits", "reserved-inputs", "cargo-in-transit", "mining-dropoffs"],
    proposedDebit: rows.reduce((sum, row) => sum + row.proposedDebit, 0) };
  manifest.digest = manifestDigest(manifest);
  return manifest;
}

function applyReviewedCleanup({ resources, reviewed, enabled = false }) {
  if (enabled !== true) throw Error("FACTION_MATERIAL_CLEANUP_DISABLED");
  // The mutation boundary obtains its own evidence and acknowledges completed
  // reviews inside the same transaction. A caller's manifest proves no freshness.
  return resources.cleanupMaterialsOnce(reviewed, { enabled: true });
}

module.exports = { buildCleanupManifest, applyReviewedCleanup, manifestDigest, CONTRACT, MATERIAL_CATEGORIES };
