"use strict";

const crypto = require("crypto");
const path = require("path");
const { simNow } = require(path.join(__dirname, "./livingSimClock"));
const employers = require(path.join(__dirname, "./factionProductionOwners"));
const returnCredits = require("../../../_secondary/capsuleerRecovery/returnCredits");
const { operationFingerprint, tokenCollision } = require("../../../_secondary/factionOperationFingerprint");
const custodyRollup = require("../../../_secondary/factionCustodyRollup");
const clone = value => value == null ? value : JSON.parse(JSON.stringify(value));
// LU JOB M5a: rows snapshotSteps copies between two pauses (the Monitor's sliced index rebuild).
const SNAPSHOT_PAUSE_ROWS = 200;
// W38/R39: one custody compaction transaction may stage at most this many
// custody-row deletes. A single 5,000-delete batch on livingCorporationStock
// held the persistence writer 16.7 s in a post-boot WAL checkpoint and fenced
// the game thread behind it; callers pass their chunk size, this is the cap.
const COMPACT_CUSTODY_MAX_DELETES = 500;
const key = value => crypto.createHash("sha256").update(String(value)).digest("hex");

function normalize(items) {
  if (!Array.isArray(items) || !items.length) throw new Error("FACTION_ITEMS_REQUIRED");
  const totals = new Map();
  for (const item of items) {
    const typeID = Number(item.typeID), quantity = Number(item.quantity);
    if (!Number.isSafeInteger(typeID) || typeID <= 0 || !Number.isSafeInteger(quantity) || quantity <= 0) {
      throw new Error("FACTION_ITEM_INVALID");
    }
    const total = (totals.get(typeID) || 0) + quantity;
    if (!Number.isSafeInteger(total)) throw new Error("FACTION_QUANTITY_OVERFLOW");
    totals.set(typeID, total);
  }
  return [...totals].sort((a, b) => a[0] - b[0]).map(([typeID, quantity]) => ({ typeID, quantity }));
}

// All changed balances and custody records share one table flush. The store's
// SQLite transaction commits that flush together. Rows are per item or token,
// so a departure never serializes the faction's entire history.
function createFactionResources({ read, write, remove, flush, authorize, authorizeTransport = authorize,
  // MARKETS LANE D: the sell-only station check for a FREIGHT DELIVERY destination (a pirate faction's sell point).
  // Set by the runtime after it has its state (setSellPointDestination); null = no sell point is ever a destination.
  sellPointDestination = null,
  beginScope = null,
  readCleanupMarketAdjustments = () => [],
  isMiningOre = typeID => Number(require("../../../services/inventory/itemTypeRegistry").resolveItemByTypeID(typeID)?.categoryID) === 25,
  migrationStation = factionID => employers.EMPIRES.find(empire => empire.factionID === factionID)?.registeredStationID,
  now = simNow }) {
  let pending = null;
  let needsFence = false;
  const lanePrefix = "/factionPlanetaryLanesByID/";
  let laneChanged = () => {};
  const readRow = id => pending?.has(id) ? pending.get(id) : read(id, null);
  function put(id, value) {
    pending.set(id, clone(value));
    if (id.startsWith(lanePrefix)) laneChanged(id.slice(lanePrefix.length), pending.get(id));
  }
  function cleanupRows(group) {
    const rows = clone(read(group, {}) || {}), prefix = group + "/";
    // Cleanup may be nested in a resources transaction. Its proof must include
    // every staged balance, custody transition and receipt in that transaction.
    for (const [id, value] of pending) {
      if (!id.startsWith(prefix)) continue;
      if (value === null) delete rows[id.slice(prefix.length)];
      else rows[id.slice(prefix.length)] = clone(value);
    }
    return Object.values(rows);
  }
  const usage = require("../../../_secondary/factionResourceUsage").createResourceUsage({ read: readRow, put });
  function fence(options) { flush(options); needsFence = false; }
  // gameStore's write scope records the keys it saw for at most this long
  // (index.js WRITE_SCOPE_TTL_MS = 10000); past it the recording is incomplete,
  // so the fence falls back to the whole dirty set instead of a partial key set.
  const SCOPE_SAFE_MS = 8000;
  function transaction(run, fenceOptions) {
    if (pending) return run();
    if (needsFence) fence(fenceOptions);
    pending = new Map();
    const previous = new Map();
    let scope = null;
    let scopeStartedAtMs = 0;
    try {
      const result = run();
      // go1q 76: record the row keys the transaction's own writes dirty, so its
      // fence carries them and not every other dirty row of the table. Opened
      // after run(), because staging costs reads and the run may be long: only
      // the apply loop below writes. The fence ends it (flushTableSync) or the
      // finally does.
      scope = typeof beginScope === "function" ? beginScope() : null;
      scopeStartedAtMs = scope ? Date.now() : 0;
      for (const [id, value] of pending) {
        previous.set(id, clone(read(id, null)));
        if (!(value === null ? remove(id) : write(id, value))) throw new Error("FACTION_RESOURCE_WRITE_FAILED");
      }
      pending = null;
      needsFence = previous.size > 0;
      if (needsFence) {
        // Only the rows this transaction wrote are fenced; anything another
        // writer left dirty stays dirty for the table's own debounce.
        const options = scope && scope.keys.size > 0 && !(fenceOptions && fenceOptions.onlyKeys) &&
          Date.now() - scopeStartedAtMs < SCOPE_SAFE_MS
          ? { ...(fenceOptions || {}), onlyKeys: new Set(scope.keys), writeScope: scope }
          : fenceOptions;
        fence(options);
      }
      return result;
    } catch (error) {
      if (pending) {
        for (const [id, value] of previous) {
          if (!(value == null ? remove(id) : write(id, value))) {
            throw new Error("FACTION_RESOURCE_ROLLBACK_FAILED", { cause: error });
          }
        }
      }
      throw error;
    } finally {
      // Reconcile derived lane membership with the actual after-image, including
      // a failed write's rollback or a flush that must be fenced again.
      const changed = pending || previous;
      pending = null;
      if (scope) scope.end();
      for (const id of changed.keys()) if (id.startsWith(lanePrefix)) laneChanged(id.slice(lanePrefix.length), readRow(id));
    }
  }
  function safeReturnFreight(details) {
    if (details.freight?.factionLogistics && details.freight.settled) {
      const freight = details.freight, debit = getOperation(freight.corporationID, freight.token);
      const portion = debit?.transferPortions?.[key(freight.portionID)];
      const terminal = ["delivered", "released-at-origin", "safe-returned"].includes(portion?.status) ||
        !debit?.transferPortions && ["delivered", "cancelled"].includes(debit?.status);
      if (!terminal || Number(debit.stationID) !== Number(freight.stationID) ||
          Number(debit.destinationStationID) !== Number(freight.destinationStationID) ||
          portion && JSON.stringify(normalize(portion.items)) !== JSON.stringify(normalize(freight.items)) ||
          JSON.stringify(normalize(debit.items)) !== JSON.stringify(normalize(freight.originalItems)))
        throw Error("SAFE_RETURN_FREIGHT_SETTLEMENT_REQUIRED");
    } else if (details.freight?.factionLogistics) {
      const freight = details.freight;
      const result = freightCustody.safeReturnTransferPortion({ ...freight, corporationID: freight.corporationID,
        portionID: freight.portionID, arrivedStationID: details.stationID, nowMs: details.nowMs });
      if (!result.success) return result;
    }
    return { success: true };
  }
  // MARKETS LANE D: a sell point is a FREIGHT DELIVERY destination for the faction's own surplus hauling (sell-only;
  // the runtime installs this check after it has its state, see setSellPointDestination). Every other custody rule -
  // pickup, buys, industry, procurement - keeps the ordinary station rule. Null: no sell point is ever a destination.
  let sellPointDestinationHook = typeof sellPointDestination === "function" ? sellPointDestination : null;
  function destinationAllowed(employer, stationID) {
    return authorizeTransport(employer, Number(stationID)) ||
      Boolean(sellPointDestinationHook && sellPointDestinationHook(employer.corporationID, Number(stationID)));
  }
  // MARKETS LANE D (FINAL review F-A): a pirate faction never owns its low-sec sell points, so the ordinary station
  // rule refuses the two station-trading custody moves a sale at a point needs: the reserve that holds the goods
  // (status "reserved") and the expiry ':return' credit that gives unsold units back (status "credited"). The same
  // sell-only station check that allows a freight DELIVERY at the point allows exactly those two; buys (`:receipt`),
  // import arrivals (`:arrival`), transfers and every other custody move keep the ordinary station rule.
  function sellPointCustody(employer, details, status) {
    if (!sellPointDestinationHook || details.authority !== "station-trading") return false;
    if (status !== "reserved" && !(status === "credited" && String(details.token || "").endsWith(":return"))) return false;
    return sellPointDestinationHook(employer.corporationID, Number(details.stationID));
  }
  function identity(details, access = true, status = "") {
    const employer = employers.getEmployer(details.corporationID);
    if (!employer || !String(details.token || "").trim()) throw new Error("FACTION_IDENTITY_REQUIRED");
    // A pilot boarding a fit it fetched from another station of its own faction is
    // authorized there by the faction, not by its employer: `factionStation` is set
    // only by that path, and the station must still be a base of some employer of
    // the same faction.
    if (access && !authorize(employer, Number(details.stationID)) &&
        !(details.factionStation === true && authorizeTransport(employer, Number(details.stationID))) &&
        !sellPointCustody(employer, details, status)) {
      throw new Error("FACTION_BASE_UNAUTHORIZED");
    }
    return employer;
  }
  const balancePath = (factionID, typeID, stationID) => `/factionBalancesByID/${factionID}:${stationID}:${typeID}`;
  const operationPath = (corporationID, token) => `/factionCustodyByID/${corporationID}:${key(token)}`;
  const dropoffPath = (corporationID, stationID, typeID) => `/factionMiningDropoffsByID/${corporationID}:${stationID}:${typeID}`;
  const hullPath = (corporationID, typeID) => `/factionHullCustodyByID/${corporationID}:${typeID}`;
  function available(factionID, typeID, stationID) {
    if (stationID !== undefined) return Number(readRow(balancePath(factionID, typeID, stationID))?.available || 0);
    return Number(readRow(`/factionBalancesByID/${factionID}:${typeID}`)?.available || 0);
  }
  function change(factionID, items, sign, stationID) {
    const station = Number(stationID);
    if (!Number.isSafeInteger(station) || station <= 0) throw new Error("FACTION_STATION_REQUIRED");
    // Preflight the complete manifest before changing the shared pending map.
    // A deployment operation may run inside a wider resources transaction and
    // convert an insufficient-stock exception into a refused result. Without
    // this pass, items preceding the shortage remained staged and the outer
    // transaction could commit a partial reservation.
    const changes = items.map(item => {
      const quantity = available(factionID, item.typeID, station) + sign * item.quantity;
      if (!Number.isSafeInteger(quantity) || quantity < 0) throw new Error("FACTION_STOCK_UNAVAILABLE");
      const totalPath = `/factionBalancesByID/${factionID}:${item.typeID}`;
      const total = available(factionID, item.typeID) + sign * item.quantity;
      if (!Number.isSafeInteger(total) || total < 0) throw new Error("FACTION_QUANTITY_OVERFLOW");
      return { item, quantity, total, totalPath };
    });
    for (const { item, quantity, total, totalPath } of changes) {
      put(balancePath(factionID, item.typeID, station), {
        factionID, stationID: station, typeID: item.typeID, available: quantity,
      });
      put(totalPath, { ...readRow(totalPath), factionID, typeID: item.typeID, available: total, localized: true });
    }
  }
  function getOperation(corporationID, token) {
    if (needsFence && !pending) fence();
    return clone(readRow(operationPath(corporationID, token)));
  }
  function receipt(op, kind, atMs) {
    const serialPath = `/factionReceiptSerial/${op.factionID}`;
    const serial = Number(readRow(serialPath) || 0) + 1;
    put(serialPath, serial);
    const row = {
      receiptID: `LFR-${op.factionID}-${serial}`, serial, atMs, kind,
      token: op.token, factionID: op.factionID, corporationID: op.corporationID,
      stationID: op.stationID, actorID: op.actorID || "", shipTypeID: op.shipTypeID || 0,
      destinationStationID: op.destinationStationID || 0,
      items: op.items, authority: op.authority || "living-universe", reason: op.reason || kind,
      ...(op.returnSettlement || op.lossSettlement || {}),
      ...(op.fitRecovery ? { fitRecovery: clone(op.fitRecovery) } : {}),
      ...(op.planetaryCollection ? { planetaryCollection: clone(op.planetaryCollection) } : {}),
    };
    put(`/factionReceiptsByID/${op.factionID}:${serial % 1000}`, row);
    return clone(row);
  }
  function move(details, status, sign) {
    const employer = identity(details, status !== "in-transit", status);
    const collection = status === "in-transit" && details.planetaryCollection
      ? { planetID: Number(details.planetaryCollection.planetID) } : null;
    const transport = status !== "in-transit" || authorizeTransport(employer, Number(details.stationID));
    if (!transport && !collection) throw new Error("FACTION_BASE_UNAUTHORIZED");
    const items = normalize(details.items);
    const fingerprint = operationFingerprint(status, details, items, collection);
    return transaction(() => {
      const id = operationPath(employer.corporationID, details.token);
      const old = readRow(id);
      if (old) {
        if (old.fingerprint !== fingerprint) throw tokenCollision(old, fingerprint);
        return { success: true, replayed: true, status: old.status, items: clone(old.items), receiptID: old.receiptID };
      }
      // Check live lane authority immediately before a new stock debit. A
      // matching committed receipt remains replayable after its lane retires.
      if (!transport) {
        const pickup = planetary.collectionSnapshot();
        if (!items.every(item => pickup.allows(employer.factionID, details.stationID, item.typeID, collection.planetID)))
          throw new Error("FACTION_BASE_UNAUTHORIZED");
      }
      change(employer.factionID, items, sign, Number(details.stationID));
      put(id, { ...clone(details), items, corporationID: employer.corporationID,
        factionID: employer.factionID, fingerprint, status, createdAtMs: details.nowMs || now() });
      const op = readRow(id);
      if (usage.record(op)) put(id, { ...op, usageRevision: 2 });
      const committed = receipt(readRow(id), status, details.nowMs || now());
      put(id, { ...readRow(id), receiptID: committed.receiptID });
      return { success: true, status, items: clone(items), receiptID: committed.receiptID };
    });
  }
  function settle(details, target) {
    // A return settles custody already issued to this corporation. Its old
    // operating station may since have lost base authorization, but that must
    // not strand the intact fit outside the corporation's stock ledger. Other
    // settlement transitions also retain their existing custody semantics.
    const employer = identity(details, false);
    return transaction(() => {
      const id = operationPath(employer.corporationID, details.token);
      const op = clone(readRow(id));
      if (!op) return { success: false, errorMsg: "FACTION_CUSTODY_NOT_FOUND" };
      if (op.status === target) {
        if (target === "returned" && op.returnSettlement) {
          const returnedItems = normalize(details.remainingItems || op.returnSettlement.items);
          const fingerprint = JSON.stringify([
            String(details.operationID || ""),
            Number(details.stationID),
            returnedItems,
          ]);
          if (fingerprint !== op.returnSettlement.fingerprint) {
            throw new Error("FACTION_RETURN_COLLISION");
          }
        }
        return { success: true, replayed: true, status: op.status, items: clone(op.items),
          receiptID: op.receiptID || op.returnSettlement?.receiptID || op.lossSettlement?.receiptID,
          ...(["returned", "lost"].includes(target) ? { receipt: clone(
            target === "returned" ? op.returnSettlement || null : op.lossSettlement || null) } : {}) };
      }
      const allowed = { issued: ["reserved"], cancelled: ["reserved"], returned: ["issued"],
        lost: ["issued", "in-transit"], delivered: ["in-transit"], consumed: ["reserved"] };
      if (op.transferPortions && ["lost", "delivered"].includes(target)) return { success: false, errorMsg: "FREIGHT_PORTION_RECEIPTS_OWN_CUSTODY" };
      if (!allowed[target]?.includes(op.status)) return { success: false, errorMsg: "FACTION_CUSTODY_ALREADY_SETTLED" };
      if (target === "delivered" && !destinationAllowed(employer, Number(op.destinationStationID))) {
        throw new Error("FACTION_BASE_UNAUTHORIZED");
      }
      if (["cancelled", "returned", "delivered"].includes(target)) {
        const stationID = target === "delivered" ? op.destinationStationID
          : target === "returned" ? details.stationID : op.stationID;
        let creditedItems = op.items;
        if (target === "returned") {
          const returnedItems = normalize(details.remainingItems || op.items);
          const issuedByType = new Map(op.items.map(item => [Number(item.typeID), Number(item.quantity)]));
          if (!returnedItems.every(item => issuedByType.has(item.typeID) &&
              item.quantity <= issuedByType.get(item.typeID))) {
            throw new Error("FACTION_RETURN_ITEMS_EXCEED_ISSUE");
          }
          if (!returnedItems.some(item =>
            item.typeID === Number(op.shipTypeID) && item.quantity === 1)) {
            throw new Error("FACTION_RETURNED_HULL_REQUIRED");
          }
          const missingItems = op.items.map(item => ({
            typeID: Number(item.typeID),
            quantity: Number(item.quantity) -
              Number(returnedItems.find(returned => returned.typeID === Number(item.typeID))?.quantity || 0),
          })).filter(item => item.quantity > 0);
          op.returnSettlement = {
            operationID: String(details.operationID || ""),
            allocationRevision: Number(details.allocationRevision) || 0,
            flightID: String(details.flightID || ""),
            actorID: String(details.actorID || op.actorID || ""),
            stationID: Number(stationID),
            items: returnedItems,
            missingItems,
            fingerprint: JSON.stringify([
              String(details.operationID || ""),
              Number(stationID),
              returnedItems,
            ]),
          };
          creditedItems = returnedItems;
        }
        change(employer.factionID, creditedItems, 1, Number(stationID));
      }
      if (Number(op.shipTypeID) > 0 && ["issued", "returned", "lost"].includes(target) && op.status !== "in-transit") {
        const counts = clone(readRow(hullPath(employer.corporationID, op.shipTypeID))) || {
          corporationID: employer.corporationID, factionID: employer.factionID, shipTypeID: Number(op.shipTypeID),
          issued: 0, lost: 0, returned: 0, skillTier: op.skillTier || "",
        };
        counts.issued += target === "issued" ? 1 : -1;
        if (counts.issued < 0) throw new Error("FACTION_HULL_CUSTODY_UNDERFLOW");
        if (target !== "issued") counts[target]++;
        put(hullPath(employer.corporationID, op.shipTypeID), counts);
        if (target === "lost") {
          op.lossSettlement = {
            operationID: String(details.operationID || ""),
            allocationRevision: Number(details.allocationRevision) || 0,
            flightID: String(details.flightID || ""),
            actorID: String(details.actorID || op.actorID || ""),
            stationID: Number(op.stationID),
            items: clone(op.items),
          };
          const id = `/factionBaseLossesByID/${employer.factionID}:${op.stationID}`;
          const hour = Math.floor((details.nowMs || now()) / 3600000);
          const buckets = { ...(readRow(id)?.buckets || {}) };
          for (const stamp of Object.keys(buckets)) if (Number(stamp) <= hour - 24) delete buckets[stamp];
          buckets[hour] = Number(buckets[hour] || 0) + 1;
          put(id, { factionID: employer.factionID, stationID: op.stationID, buckets });
        }
      }
      if (op.planetary && ["lost", "delivered"].includes(target)) planetary.settleCargo(op, details.nowMs || now());
      op.status = target; op.updatedAtMs = details.nowMs || now();
      // Consumption and its hourly sample commit with the same custody receipt.
      // Reserving and cancelling material never count as factory use.
      if (target === "consumed" && op.usageRevision !== 2 && usage.record(op)) op.usageRevision = 2;
      const settlementReceipt = receipt(op, target, op.updatedAtMs);
      op.receiptID = settlementReceipt.receiptID;
      if (target === "returned") op.returnSettlement.receiptID = settlementReceipt.receiptID;
      if (target === "lost" && op.lossSettlement) {
        op.lossSettlement.receiptID = settlementReceipt.receiptID;
      }
      put(id, op);
      return { success: true, status: target, items: clone(op.items), receiptID: settlementReceipt.receiptID,
        ...(["returned", "lost"].includes(target) ? { receipt: settlementReceipt } : {}) };
    });
  }
  function importDeployments() {
    return transaction(() => {
      for (const [key, original] of Object.entries(read("/factionBalancesByID", {}) || {})) {
        if (original.stationID || original.localized) continue;
        const stationID = Number(migrationStation(original.factionID));
        if (!(stationID > 0)) throw new Error("FACTION_MIGRATION_HEADQUARTERS_REQUIRED");
        const localPath = balancePath(original.factionID, original.typeID, stationID);
        if (readRow(localPath)) throw new Error("FACTION_MIGRATION_BALANCE_COLLISION");
        put(localPath, { ...original, stationID });
        put(`/factionBalancesByID/${key}`, { ...original, localized: true,
          migrationStationID: stationID, localizedAtMs: now() });
      }
      for (const employer of employers.EMPLOYERS) {
        const id = `/deploymentsByCorporationID/${employer.corporationID}`;
        const previous = clone(readRow(id));
        if (!previous || previous.factionMigratedTo) continue;
        for (const [stationID, base] of Object.entries(previous.bases || {})) {
          const items = Object.entries(base).filter(([, quantity]) => quantity > 0)
            .map(([typeID, quantity]) => ({ typeID: Number(typeID), quantity }));
          if (items.length) change(employer.factionID, normalize(items), 1, Number(stationID));
        }
        for (const [token, original] of Object.entries(previous.operations || {})) {
          const destination = operationPath(employer.corporationID, token);
          if (readRow(destination)) throw new Error("FACTION_MIGRATION_CUSTODY_COLLISION");
          const method = JSON.parse(original.fingerprint)[0];
          const initial = { credit: "credited", reserve: "reserved", transfer: "in-transit" }[method];
          if (!initial) throw new Error("FACTION_MIGRATION_OPERATION_UNKNOWN");
          const fingerprint = JSON.stringify([initial, Number(original.stationID), original.items,
            original.actorID || "", original.shipTypeID || 0, original.destinationStationID || 0]);
          put(destination, { ...original, token, corporationID: employer.corporationID,
            factionID: employer.factionID, fingerprint, migrated: true });
        }
        for (const [typeID, counts] of Object.entries(previous.hulls || {})) {
          put(hullPath(employer.corporationID, typeID), { ...counts, corporationID: employer.corporationID,
            factionID: employer.factionID, shipTypeID: Number(typeID) });
        }
        previous.bases = {}; previous.factionMigratedTo = employer.factionID;
        put(id, previous);
      }
    });
  }
  const freightCustody = require("../../../_secondary/capsuleerRecovery/freightCustody").createFreightCustody({
    identity: details => identity(details, false), address: operationPath, read: readRow, put,
    transaction, normalize, receipt, authorizeDestination: destinationAllowed,
    // #260: a returned planetary portion leaves lane custody here; its release
    // after the hold credits ordinary faction stock at the pickup station.
    onSettle(op, items, disposition, nowMs) {
      if (op.planetary) planetary.settleCargo(op, nowMs, items, disposition === "returned");
    },
    credit(op, items, stationID) {
      if (op.dropoffCorporationID && Number(stationID) === Number(op.stationID)) {
        for (const item of items) {
          const address = dropoffPath(op.dropoffCorporationID, stationID, item.typeID);
          const available = Number(readRow(address)?.available || 0) + item.quantity;
          if (!Number.isSafeInteger(available)) throw Error("FACTION_QUANTITY_OVERFLOW");
          put(address, { corporationID: op.dropoffCorporationID, factionID: op.factionID,
            stationID: Number(stationID), typeID: item.typeID, available });
        }
      } else change(op.factionID, items, 1, Number(stationID));
    },
  });
  // #260 planet lanes share this transaction, receipt serial and custody rows.
  const planetary = require("../../../_secondary/planetaryOperators/holdings").createPlanetaryHoldings({
    read, readRow, put, transaction, receipt, normalize, operationPath, identity, authorizeTransport, now,
    pendingRows: () => pending,
    observeLaneChanges: listener => { laneChanged = listener; },
    fence: () => { if (needsFence && !pending) fence(); } });
  // b31 id-reuse guard (G2, R21 OK): the highest mining cycle number any custody row already carries for one flight in one population
  // run. Token = 'LEM-<flightID>:mining:<run>:<NNNNNN>:ore:<typeID>...'; rows keep the plain token (the key is its hash), so this reads the
  // rows (staged ones included) - O(custody rows), called only after a collision, once per flight-run per boot.
  function highestMiningCycle(flightID, runID) {
    if (needsFence && !pending) fence();
    const head = `LEM-${flightID}:mining:${runID}:`;
    let highest = 0;
    // Outside a transaction `pending` is null (cleanupRows iterates it and throws), so read the persisted group directly and add staged rows when inside one.
    const group = "/factionCustodyByID", rows = Object.values(read(group, {}) || {});
    if (pending) for (const [id, value] of pending) if (value && id.startsWith(group + "/")) rows.push(value);
    for (const row of rows) {
      const token = String(row && row.token || "");
      if (!token.startsWith(head)) continue;
      const cycle = Number.parseInt(token.slice(head.length), 10);
      if (Number.isSafeInteger(cycle) && cycle > highest) highest = cycle;
    }
    return highest;
  }
  return { available, getOperation, highestMiningCycle, transaction, ...freightCustody,
    // The station check a credit passes (identity), for a caller that must not try one that would be refused.
    stationAuthorized: (corporationID, stationID) => {
      const employer = employers.getEmployer(corporationID);
      return Boolean(employer && authorize(employer, Number(stationID)));
    },
    // MARKETS LANE D: install/clear the sell-only freight delivery destination check (see sellPointDestination above).
    setSellPointDestination(hook) { sellPointDestinationHook = typeof hook === "function" ? hook : null; },
    planetary, listPlanetaryHoldings: planetary.listHoldings, haulPlanetary: planetary.haul,
    importDeployments,
    getStartingSalvage(factionID) {
      if (needsFence && !pending) fence();
      const plan = clone(readRow(`/factionStartingSalvageByID/${Number(factionID)}`));
      if (plan && plan.contract !== "faction-starting-salvage/1") throw Error("STARTING_SALVAGE_PLAN_INVALID");
      return plan;
    },
    startingSalvageOnce(plan) {
      const { CONTRACT, AUTHORITY, QUANTITY, GROUPS } = require("../../../_secondary/factionStartingSalvage");
      if (plan.contract !== CONTRACT || plan.authority !== AUTHORITY || plan.quantityPerType !== QUANTITY ||
          plan.types.length !== 60 || new Set(plan.types.map(type => type.typeID)).size !== 60 ||
          !Object.entries(GROUPS).every(([name, count]) => plan.types.filter(type => type.groupName === name).length === count) ||
          !plan.types.every(type => type.quantity === QUANTITY && type.itemName) ||
          !plan.bases.length || new Set(plan.bases.map(base => base.stationID)).size !== plan.bases.length ||
          !plan.bases.every(base => Number.isSafeInteger(base.quantity) && base.quantity > 0) ||
          plan.bases.reduce((sum, base) => sum + base.quantity, 0) !== QUANTITY) throw Error("STARTING_SALVAGE_PLAN_INVALID");
      return transaction(() => {
        const id = `/factionStartingSalvageByID/${plan.factionID}`;
        const old = readRow(id);
        if (old) {
          if (old.contract !== CONTRACT) throw Error("STARTING_SALVAGE_PLAN_INVALID");
          return { success: true, replayed: true };
        }
        // This is a faction opening source, not a Manufacturer's production.
        // Use the faction's registered custody owner, as shared cleanup does;
        // workplace employers still describe the destinations in the bill.
        const custodian = employers.EMPLOYERS.find(owner => owner.factionID === plan.factionID);
        if (!custodian) throw Error("STARTING_SALVAGE_FACTION_MISMATCH");
        for (const base of plan.bases) {
          if (employers.getEmployer(base.corporationID)?.factionID !== plan.factionID) throw Error("STARTING_SALVAGE_FACTION_MISMATCH");
          move({ corporationID: custodian.corporationID, stationID: base.stationID, factionStation: true,
            token: `faction-manufacturer-salvage:v1:${plan.factionID}:${base.stationID}`, nowMs: plan.atMs,
            authority: AUTHORITY, reason: "Owner's one-time Manufacturer salvage allowance, 8 October 2026",
            items: plan.types.map(type => ({ typeID: type.typeID, quantity: base.quantity })) }, "credited", 1);
        }
        // Permanent faction receipt, complete type/name/quantity/workplace bill;
        // the rolling activity receipts cannot reopen this allowance later.
        put(id, { ...plan, creditCorporationID: custodian.corporationID });
        return { success: true };
      });
    },
    getStartingDeepCore(factionID) {
      if (needsFence && !pending) fence();
      const plan = clone(readRow(`/factionStartingDeepCoreByID/${Number(factionID)}`));
      if (plan && !["faction-starting-deepcore/1", "faction-starting-deepcore/2"].includes(plan.contract)) {
        throw Error("STARTING_DEEPCORE_PLAN_INVALID");
      }
      return plan;
    },
    startingDeepCoreOnce(plan) {
      if (plan.contract !== "faction-starting-deepcore/2" || plan.quantity !== 5 || !(plan.typeID > 0) ||
          !(plan.stationID > 0)) throw Error("STARTING_DEEPCORE_PLAN_INVALID");
      return transaction(() => {
        const id = `/factionStartingDeepCoreByID/${plan.factionID}`;
        const old = readRow(id);
        if (old) {
          if (old.contract === plan.contract) return { success: true, replayed: true };
          if (old.contract !== "faction-starting-deepcore/1") throw Error("STARTING_DEEPCORE_PLAN_INVALID");
          // The one-module world of b30.4: top up the four it is missing at the station it was first
          // issued from, and rewrite the marker to /2 in the same transaction.
          const issued = Math.max(1, Number(old.quantity) || 1);
          const delta = plan.quantity - issued;
          if (!(delta > 0)) throw Error("STARTING_DEEPCORE_PLAN_INVALID");
          if (employers.getEmployer(old.corporationID)?.factionID !== plan.factionID) throw Error("STARTING_DEEPCORE_FACTION_MISMATCH");
          const marker = { ...plan, stationID: Number(old.stationID), corporationID: Number(old.corporationID) };
          put(id, marker);
          if (plan.mode === "creation") return { success: true, marked: true };
          move({ corporationID: marker.corporationID, stationID: marker.stationID, factionStation: true,
            token: `faction-starting-deepcore:v2:${plan.factionID}:${marker.stationID}`, nowMs: plan.atMs,
            authority: plan.authority, reason: "Deep-core strip miner top-up to five for the first re-issue of miner hulls",
            items: [{ typeID: plan.typeID, quantity: delta }] }, "credited", 1);
          return { success: true, toppedUp: delta };
        }
        if (employers.getEmployer(plan.corporationID)?.factionID !== plan.factionID) throw Error("STARTING_DEEPCORE_FACTION_MISMATCH");
        put(id, plan);
        // A fresh world's genesis stock is exact: the marker only, no credit (the grant is for existing worlds).
        if (plan.mode === "creation") return { success: true, marked: true };
        move({ corporationID: plan.corporationID, stationID: plan.stationID, factionStation: true,
          token: `faction-starting-deepcore:v2:${plan.factionID}:${plan.stationID}`, nowMs: plan.atMs,
          authority: plan.authority, reason: "Five deep-core strip miners for the first re-issue of miner hulls (b30.4, r2)",
          items: [{ typeID: plan.typeID, quantity: plan.quantity }] }, "credited", 1);
        return { success: true };
      });
    },
    getStartingDeepCoreBpo(factionID) {
      if (needsFence && !pending) fence();
      const plan = clone(readRow(`/factionStartingDeepCoreBpoByID/${Number(factionID)}`));
      if (plan && plan.contract !== "faction-starting-deepcore-bpo/2") throw Error("STARTING_DEEPCORE_BPO_PLAN_INVALID");
      return plan;
    },
    // The blueprint itself is granted by seedBlueprintsForOwner under its own receipt before this
    // marker is written; a replay of either half mints nothing.
    startingDeepCoreBpoOnce(plan) {
      if (plan.contract !== "faction-starting-deepcore-bpo/2" || plan.quantity !== 1 ||
          !(plan.blueprintTypeID > 0) || !(plan.stationID > 0)) throw Error("STARTING_DEEPCORE_BPO_PLAN_INVALID");
      return transaction(() => {
        const id = `/factionStartingDeepCoreBpoByID/${plan.factionID}`;
        const old = readRow(id);
        if (old) {
          if (old.contract !== plan.contract) throw Error("STARTING_DEEPCORE_BPO_PLAN_INVALID");
          return { success: true, replayed: true };
        }
        if (employers.getEmployer(plan.corporationID)?.factionID !== plan.factionID) throw Error("STARTING_DEEPCORE_BPO_FACTION_MISMATCH");
        put(id, plan);
        return { success: true, marked: plan.mode === "creation" };
      });
    },
    getStartingAmmo(factionID) {
      if (needsFence && !pending) fence();
      const plan = clone(readRow(`/factionStartingAmmoByID/${Number(factionID)}`));
      if (plan && plan.contract !== "faction-starting-ammo/1") throw new Error("STARTING_AMMO_PLAN_INVALID");
      return plan;
    },
    startingAmmoOnce(plan) {
      if (plan.contract !== "faction-starting-ammo/1") throw new Error("STARTING_AMMO_PLAN_INVALID");
      return transaction(() => {
        const id = `/factionStartingAmmoByID/${plan.factionID}`;
        const old = readRow(id);
        if (old) {
          if (old.contract !== plan.contract) throw new Error("STARTING_AMMO_PLAN_INVALID");
          return { success: true, replayed: true };
        }
        put(id, plan);
        const byStation = new Map();
        for (const line of plan.lines) for (const base of line.bases) {
          if (!base.quantity) continue;
          if (!byStation.has(base.stationID)) byStation.set(base.stationID, { ...base, items: [] });
          byStation.get(base.stationID).items.push({ typeID: line.typeID, quantity: base.quantity });
        }
        for (const base of byStation.values()) {
          if (employers.getEmployer(base.corporationID)?.factionID !== plan.factionID) throw new Error("STARTING_AMMO_FACTION_MISMATCH");
          move({ corporationID: base.corporationID, stationID: base.stationID, items: base.items,
            factionStation: true, nowMs: plan.atMs, token: `faction-starting-ammo:v1:${plan.factionID}:${base.stationID}`,
            authority: "faction-starting-ammo", reason: "One-time weapon ammo allowance including local spare fits" }, "credited", 1);
        }
        return { success: true };
      });
    },
    getMaterialCleanup(cleanupID) {
      if (needsFence && !pending) fence();
      return clone(readRow(`/factionMaterialCleanupByID/${cleanupID}`));
    },
    cleanupMaterialsOnce(manifest, { enabled = false } = {}) {
      const { CONTRACT, manifestDigest, buildCleanupManifest } = require("../../../_secondary/factionMaterialCleanup");
      if (enabled !== true) throw Error("FACTION_MATERIAL_CLEANUP_DISABLED");
      if (manifest.contract !== CONTRACT || manifest.cleanupID !== "free-materials-v1" ||
          manifest.digest !== manifestDigest(manifest) ||
          manifest.proposedDebit !== manifest.rows.reduce((sum, row) => sum + row.proposedDebit, 0)) throw Error("CLEANUP_MANIFEST_INVALID");
      return transaction(() => {
        const id = `/factionMaterialCleanupByID/${manifest.cleanupID}`;
        const old = readRow(id);
        if (old) {
          if (old.digest !== manifest.digest) throw Error("CLEANUP_REVIEW_COLLISION");
          return { success: true, replayed: true, debited: old.proposedDebit };
        }
        // Read the external receipt owner through a construction dependency,
        // then rebuild from authoritative ledger rows before staging any debit.
        // Caller-supplied current manifests cannot authorize a mutation.
        const marketAdjustments = readCleanupMarketAdjustments();
        const balances = cleanupRows("/factionBalancesByID");
        const current = buildCleanupManifest({ snapshot: {
          balances: balances.filter(row => Number(row.stationID) > 0),
          aggregateBalances: balances.filter(row => !(Number(row.stationID) > 0)),
          custody: cleanupRows("/factionCustodyByID"), receipts: cleanupRows("/factionReceiptsByID"),
          custodyRollup: cleanupRows(custodyRollup.ROLLUP_GROUP),
        }, marketAdjustments, goods: require("./factionProductionGoods.json"), atMs: manifest.atMs });
        if (current.digest !== manifest.digest) throw Error("CLEANUP_REVIEW_STALE");
        const seen = new Set();
        for (const row of manifest.rows) {
          if (!row.proposedDebit) continue;
          const key = balancePath(row.factionID, row.typeID, row.stationID);
          if (seen.has(key) || row.exclusions.length || row.proposedDebit !== row.available ||
              row.provenanceBound.lower !== row.available || row.provenanceBound.upper !== row.available ||
              available(row.factionID, row.typeID, row.stationID) !== row.available) throw Error("CLEANUP_ROW_UNSAFE");
          seen.add(key);
          const owner = employers.EMPLOYERS.find(employer => employer.factionID === row.factionID);
          if (!owner) throw Error("CLEANUP_FACTION_UNKNOWN");
          const token = `faction-material-cleanup:v1:${row.factionID}:${row.stationID}:${row.typeID}`;
          const operationID = operationPath(owner.corporationID, token);
          if (readRow(operationID)) throw Error("CLEANUP_TOKEN_COLLISION");
          const items = normalize([{ typeID: row.typeID, quantity: row.proposedDebit }]);
          change(row.factionID, items, -1, row.stationID);
          const operation = { corporationID: owner.corporationID, factionID: row.factionID, stationID: row.stationID,
            token, items, status: "consumed", createdAtMs: manifest.atMs, cleanupReviewDigest: manifest.digest,
            authority: "operator-reviewed-free-material-cleanup", reason: "Receipt-proven free leftovers",
            fingerprint: JSON.stringify(["reserved", row.stationID, items, "", 0, 0]) };
          put(operationID, operation);
          receipt(operation, "cleanup-consumed", manifest.atMs);
        }
        // Frozen review, every available-stock debit and every receipt share
        // one flush. This migration never settles or edits another token.
        put(id, manifest);
        return { success: true, debited: manifest.proposedDebit };
      });
    },
    advanceUsageClock: atMs => transaction(() => usage.advance(atMs)),
    // Exotic-material source clocks (#262). A write joins the caller's open
    // transaction, so a lane's clock and its lot credit commit together.
    readExoticSource: id => clone(readRow(`/factionExoticSourcesByID/${id}`)),
    // b22 C3 3b (Perf R1): the live row WITHOUT a JSON clone, for hot read-only checks (the datacore sale pile). Never mutate it.
    peekExoticSource: id => readRow(`/factionExoticSourcesByID/${id}`),
    writeExoticSource: (id, value) => transaction(() => put(`/factionExoticSourcesByID/${id}`, clone(value))),
    listExoticSources: () => Object.values(clone(read("/factionExoticSourcesByID", {}) || {})),
    usageSnapshot: () => ({ clock: clone(readRow("/factionUsageClock") || { onlineMs: 0 }),
      rows: clone(Object.values(read("/factionUsageByID", {}) || {})),
      bootstrap: clone(readRow("/factionUsageBootstrap") || { revision: 0 }) }),
    async bootstrapUsage(workBudget) {
      if (readRow("/factionUsageBootstrap")?.revision === 2) return { visited: 0 };
      transaction(() => usage.upgradeRows(Object.values(read("/factionUsageByID", {}) || {})));
      const operations = Object.values(read("/factionCustodyByID", {}) || {});
      let visited = 0, imported = 0;
      for (let start = 0; start < operations.length; start += 128) {
        transaction(() => {
          for (const op of operations.slice(start, start + 128)) {
            visited++;
            const reason = String(op.reason || "");
            if (op.usageRevision === 2 || (!reason.startsWith("NPC industry input reservation ") && !reason.startsWith("Reprocessing yield "))) continue;
            const current = readRow(operationPath(op.corporationID, op.token));
            if (!current || current.usageRevision === 2) continue;
            if (current.usageRevision === 1 && reason.startsWith("Reprocessing yield ")) {
              put(operationPath(current.corporationID, current.token), { ...current, usageRevision: 2 });
              continue;
            }
            if (!usage.record(current, true)) continue;
            put(operationPath(current.corporationID, current.token), { ...current, usageRevision: 2 });
            imported++;
          }
        });
        if (workBudget) await workBudget.checkpoint();
      }
      transaction(() => put("/factionUsageBootstrap", { revision: 2, imported, visited,
        confidence: "legacy-totals-online-rate-unavailable" }));
      return { visited, imported };
    },
    // One detached read model for LU Monitor and other operator projections.
    // Balance totals without a station are retained as migration/reporting
    // history, but they are deliberately separate from `balances`: consumers
    // must never add an aggregate row to the station rows that produced it.
    snapshot() {
      const balanceRows = Object.values(clone(read("/factionBalancesByID", {}) || {}));
      return {
        balances: balanceRows.filter(row => Number(row && row.stationID) > 0),
        aggregateBalances: balanceRows.filter(row => !(Number(row && row.stationID) > 0)),
        custody: Object.values(clone(read("/factionCustodyByID", {}) || {})),
        custodyRollup: Object.values(clone(read(custodyRollup.ROLLUP_GROUP, {}) || {})),
        hulls:Object.values(clone(read("/factionHullCustodyByID", {}) || {})),
        receipts: Object.values(clone(read("/factionReceiptsByID", {}) || {})),
        baseLosses: Object.values(clone(read("/factionBaseLossesByID", {}) || {})),
        marketIntakes: Object.values(clone(read("/factionMarketIntakesByID", {}) || {})),
        exoticSources: Object.values(clone(read("/factionExoticSourcesByID", {}) || {})),
        usage: { clock: clone(readRow("/factionUsageClock") || { onlineMs: 0 }),
          rows: clone(Object.values(read("/factionUsageByID", {}) || {})),
          bootstrap: clone(readRow("/factionUsageBootstrap") || { revision: 0 }) },
      };
    },
    // LU JOB M5a (21 Nov 2026): the same read model as a generator a time-sliced reader (the Monitor's industry index rebuild) runs
    // in parts: it pauses between collections and every SNAPSHOT_PAUSE_ROWS rows (10k: the one-piece copy was most of a 260-288 ms
    // block). Each row is copied whole in one turn, from the collection as it is at that moment: a row removed during a pause is
    // skipped, one added after its collection's ids were listed is not read. Rows of different collections (or of one, across a
    // pause) can be from different moments, as every other source the sliced index reads is. Drained with nothing written in
    // between it equals snapshot().
    *snapshotSteps(pauseEvery = SNAPSHOT_PAUSE_ROWS) {
      let sincePause = 0;
      function* copyRows(group, name) {
        let live = read(group, {}) || {};
        const ids = Object.keys(live);
        const copied = [];
        for (const id of ids) {
          if (++sincePause % pauseEvery === 0) {
            yield `projectionDeps:stock:${name}`;
            live = read(group, {}) || {};          // the collection as it is after the pause
          }
          const row = live[id];
          if (row === undefined || typeof row === "function" || typeof row === "symbol") continue;
          copied.push(clone(row));
        }
        yield `projectionDeps:stock:${name}`;
        return copied;
      }
      const balanceRows = yield* copyRows("/factionBalancesByID", "balances");
      const custody = yield* copyRows("/factionCustodyByID", "custody");
      const custodyRollupRows = yield* copyRows(custodyRollup.ROLLUP_GROUP, "custodyRollup");
      const hulls = yield* copyRows("/factionHullCustodyByID", "hulls");
      const receipts = yield* copyRows("/factionReceiptsByID", "receipts");
      const baseLosses = yield* copyRows("/factionBaseLossesByID", "baseLosses");
      const marketIntakes = yield* copyRows("/factionMarketIntakesByID", "marketIntakes");
      const exoticSources = yield* copyRows("/factionExoticSourcesByID", "exoticSources");
      const usageRows = yield* copyRows("/factionUsageByID", "usage");
      return {
        balances: balanceRows.filter(row => Number(row && row.stationID) > 0),
        aggregateBalances: balanceRows.filter(row => !(Number(row && row.stationID) > 0)),
        custody,
        custodyRollup: custodyRollupRows,
        hulls,
        receipts,
        baseLosses,
        marketIntakes,
        exoticSources,
        usage: { clock: clone(readRow("/factionUsageClock") || { onlineMs: 0 }),
          rows: usageRows,
          bootstrap: clone(readRow("/factionUsageBootstrap") || { revision: 0 }) },
      };
    },
    reprocessingRunNumberFloor: () => Math.max(require("../../../_secondary/refineryIdentity").receiptFloor(
      read("/factionCustodyByID", {}), read("/factionReceiptsByID", {})),
    Number(readRow(custodyRollup.META_PATH)?.nextRefineryRun) || 1),
    // Folds finished economy custody whose source record is gone into totals.
    // `sourceLive(collection, id)` answers from economy state; anything it does
    // not recognise is kept. Usage import reads raw custody, so it must be done.
    compactCustody({ sourceLive, nowMs = now(), minAgeMs, maxOperations }) {
      if (needsFence && !pending) fence();
      // One folded operation removes exactly one custody row, so the operation
      // bound is the delete bound: never stage more than the cap in one txn.
      const limit = Math.min(Number(maxOperations), COMPACT_CUSTODY_MAX_DELETES);
      if (!(minAgeMs > 0) || !(limit > 0)) throw Error("CUSTODY_ROLLUP_BOUNDS_REQUIRED");
      if (readRow("/factionUsageBootstrap")?.revision !== 2) return { folded: 0, skipped: "usage-bootstrap-pending" };
      const rows = read("/factionCustodyByID", {}) || {}, bounds = { nowMs, minAgeMs, sourceLive };
      const picked = [];
      let visited = 0;
      for (const id in rows) {
        visited++;
        if (custodyRollup.foldable(rows[id], bounds)) picked.push(id);
        if (picked.length >= limit) break;
      }
      if (!picked.length) return { folded: 0, visited };
      return transaction(() => {
        const meta = clone(readRow(custodyRollup.META_PATH)) || custodyRollup.emptyMeta();
        let folded = 0;
        for (const id of picked) {
          const op = readRow(`/factionCustodyByID/${id}`);
          if (!custodyRollup.foldable(op, bounds)) continue;
          custodyRollup.fold(op, { readRow, put });
          custodyRollup.noteFolded(meta, op, nowMs);
          put(`/factionCustodyByID/${id}`, null);
          folded++;
        }
        put(custodyRollup.META_PATH, meta);
        return { folded, visited };
      });
    },
    listCustody: () => Object.values(clone(read("/factionCustodyByID", {}) || {})),
    listBalances: () => Object.values(clone(read("/factionBalancesByID", {}) || {})).filter(row => row.stationID),
    recentLosses(factionID, stationID, atMs = now()) {
      const hour = Math.floor(atMs / 3600000);
      return Object.entries(readRow(`/factionBaseLossesByID/${factionID}:${stationID}`)?.buckets || {})
        .filter(([stamp]) => Number(stamp) > hour - 24 && Number(stamp) <= hour)
        .reduce((sum, [, count]) => sum + count, 0);
    },
    getHull: (corporationID, typeID) => clone(readRow(hullPath(corporationID, typeID))),
    listHulls: () => Object.values(clone(read("/factionHullCustodyByID", {}) || {})),
    listReceipts: () => Object.values(clone(read("/factionReceiptsByID", {}) || {})),
    inspectCorporation(corporationID) {
      const employer = employers.getEmployer(corporationID);
      const operations = Object.values(read("/factionCustodyByID", {}) || {}).filter(op => op.corporationID === Number(corporationID));
      return { operations: Object.fromEntries(operations.map(op => [op.token, clone(op)])),
        bases: Object.values(read("/factionBalancesByID", {}) || {})
          .filter(row => row.factionID === employer.factionID && row.stationID)
          .reduce((bases, row) => {
            (bases[row.stationID] ||= {})[row.typeID] = row.available;
            return bases;
          }, {}) };
    },
    pendingIntakes: () => clone(read("/factionMarketIntakesByID", {}) || {}),
    prepareIntake(details) {
      // #255 owner Q15: the legacy seed-to-faction intake takes no new work once
      // the faction treasury is on. Intents saved before still drain to custody.
      const gates = require("../../../config/subsystemGates");
      if (gates.isEnabled("livingEconomy.factionTreasury", require("../../../config"))) throw new Error("FACTION_MARKET_INTAKE_RETIRED");
      const employer = identity({ ...details, token: "prepare" });
      const items = normalize(details.items);
      return transaction(() => {
        const counterPath = `/factionIntakeSerial/${employer.factionID}`;
        const serial = Number(readRow(counterPath) || 0) + 1;
        // The serial alone is not unique across a restored store: the counter
        // rolls back with the rest of the world, the market daemon's receipts
        // do not, and the re-minted serial then collides forever against
        // content it cannot reconcile. The mint time is appended so a serial
        // issued twice still reaches the daemon as two tokens. Existing
        // records keep replaying the token they were persisted with.
        const mintedAtMs = Math.trunc(Number(details.nowMs) || now());
        const token = `faction-market:${employer.factionID}:${serial}:${mintedAtMs}`;
        const intent = { ...clone(details), items, token, mintedAtMs, factionID: employer.factionID };
        put(counterPath, serial);
        put(`/factionMarketIntakesByID/${token}`, intent);
        return clone(intent);
      });
    },
    // Persists collision bookkeeping an intake picked up from the daemon. The
    // record must already exist: this reschedules an intent, never revives one
    // that was credited and removed.
    saveIntake(intent) {
      const token = String(intent?.token || "").trim();
      if (!token) throw new Error("FACTION_INTAKE_TOKEN_REQUIRED");
      return transaction(() => {
        const id = `/factionMarketIntakesByID/${token}`;
        if (!readRow(id)) throw new Error("FACTION_INTAKE_NOT_FOUND");
        put(id, clone(intent));
        return clone(intent);
      });
    },
    creditIntake(intent) {
      return transaction(() => {
        const result = move(intent, "credited", 1);
        put(`/factionMarketIntakesByID/${intent.token}`, null);
        return result;
      });
    },
    grantOnce(details) {
      const employer = identity(details);
      return transaction(() => {
        const id = `/factionGrantsByID/${employer.factionID}:${details.token}`;
        if (readRow(id)) return {success:true,replayed:true};
        const result = move(details, "credited", 1);
        put(id, {corporationID:employer.corporationID,atMs:details.nowMs || now()});
        return result;
      });
    },
    accrue(details) {
      const employer = identity({ ...details, token: details.source });
      const interval = Number(details.intervalMs);
      if (!Number.isSafeInteger(interval) || interval <= 0 || !Number.isSafeInteger(details.nowMs)) throw Error("FACTION_ACCRUAL_INVALID");
      normalize(details.items);
      if (details.items.some(item => !Number.isSafeInteger(item.cap) || item.cap <= 0)) throw Error("FACTION_ACCRUAL_CAP_INVALID");
      return transaction(() => {
        const id = `/factionAccrualByID/${employer.factionID}:${details.source}`;
        const previous = readRow(id);
        const elapsed = previous ? Math.max(0, details.nowMs - previous.atMs) : 0;
        const periods = Math.min(1440, Math.floor(elapsed / interval));
        if (previous && periods === 0) return { success: true, units: 0 };
        const items = details.items.map(item => ({ typeID: item.typeID,
          quantity: Math.max(0, Math.min(item.cap - available(employer.factionID,item.typeID), item.quantity * periods))
        })).filter(item=>item.quantity > 0);
        if (items.length) {
          change(employer.factionID, normalize(items), 1, Number(details.stationID));
          receipt({ ...details, factionID:employer.factionID, items, token:details.source,
            authority:"automatic-planetary-production" }, "generated", details.nowMs);
        }
        put(id, {atMs: previous ? details.nowMs - elapsed % interval : details.nowMs});
        return { success:true, units:items.reduce((sum,item)=>sum+item.quantity,0) };
      });
    },
    // The retention planner uses the exact ordinary credit authorization, with
    // no transport/faction-station exception and no planning snapshot.
    canCreditAt(corporationID, stationID) {
      const employer = employers.getEmployer(corporationID);
      return Boolean(employer && authorize(employer, Number(stationID)));
    },
    // The starting ammo and salvage allowances move stock with `factionStation`, i.e. under the TRANSPORT rule.
    // A grant planner asks this first so one removed/unauthorized station is skipped, never thrown (101 FA-1).
    canTransportAt(corporationID, stationID) {
      const employer = employers.getEmployer(corporationID);
      return Boolean(employer && authorizeTransport(employer, Number(stationID)));
    },
    // Physical mining arrivals can hold ore at a berth without making that
    // berth a base. These quantities are absent from ordinary available stock.
    // Only the dedicated haul operation below can debit them.
    holdMiningOre(details) {
      const employer = identity(details, false), items = normalize(details.items);
      const stationID = Number(details.stationID);
      if (!employer.pirate || !Number.isSafeInteger(stationID) || stationID <= 0 ||
          stationID !== Number(details.arrivalStationID) || !String(details.depositID || "") ||
          details.token !== `pirate-ore:${details.depositID}` || !items.every(item => isMiningOre(item.typeID))) {
        throw new Error("MINING_DROPOFF_IDENTITY_INVALID");
      }
      const fingerprint = JSON.stringify(["held-for-haul", stationID, items, details.depositID]);
      return transaction(() => {
        const id = operationPath(employer.corporationID, details.token), old = readRow(id);
        if (old) {
          if (old.fingerprint !== fingerprint) throw tokenCollision(old, fingerprint);
          return { success: true, replayed: true, status: old.status };
        }
        const additions = items.map(item => {
          const address = dropoffPath(employer.corporationID, stationID, item.typeID);
          const available = Number(readRow(address)?.available || 0) + item.quantity;
          if (!Number.isSafeInteger(available)) throw new Error("FACTION_QUANTITY_OVERFLOW");
          return { item, address, available };
        });
        for (const { item, address, available } of additions) {
          put(address, { corporationID: employer.corporationID, factionID: employer.factionID,
            stationID, typeID: item.typeID, available });
        }
        put(id, { ...clone(details), items, factionID: employer.factionID, fingerprint,
          status: "held-for-haul", createdAtMs: details.nowMs || now() });
        receipt(readRow(id), "mining-dropoff", details.nowMs || now());
        return { success: true, status: "held-for-haul" };
      });
    },
    listMiningDropoffs() {
      if (needsFence && !pending) fence();
      return clone(Object.values(read("/factionMiningDropoffsByID", {}) || {}).filter(row => row.available > 0));
    },
    haulMiningOre(details) {
      const employer = identity(details, false), source = employers.getEmployer(details.dropoffCorporationID);
      const items = normalize(details.items);
      if (!source?.pirate || source.factionID !== employer.factionID ||
          !authorizeTransport(employer, Number(details.destinationStationID))) throw new Error("FACTION_BASE_UNAUTHORIZED");
      const fingerprint = JSON.stringify(["mining-haul", Number(details.stationID),
        Number(details.destinationStationID), source.corporationID, items]);
      return transaction(() => {
        const id = operationPath(employer.corporationID, details.token), old = readRow(id);
        if (old) {
          if (old.fingerprint !== fingerprint) throw tokenCollision(old, fingerprint);
          return { success: true, replayed: true, status: old.status };
        }
        const debits = items.map(item => {
          const address = dropoffPath(source.corporationID, Number(details.stationID), item.typeID);
          const row = readRow(address), available = Number(row?.available || 0) - item.quantity;
          if (!row || available < 0) throw new Error("FACTION_STOCK_UNAVAILABLE");
          return { address, row, available };
        });
        for (const { address, row, available } of debits) put(address, available ? { ...row, available } : null);
        put(id, { ...clone(details), items, factionID: employer.factionID, fingerprint,
          status: "in-transit", createdAtMs: details.nowMs || now() });
        receipt(readRow(id), "in-transit", details.nowMs || now());
        return { success: true, status: "in-transit" };
      });
    },
    safeReturnFreight: details => transaction(() => safeReturnFreight(details)),
    safeReturnIssuedFit(details) {
      const employer = identity({ ...details, token: details.issueToken });
      return transaction(() => {
        const address = operationPath(employer.corporationID, details.issueToken);
        const op = clone(readRow(address));
        if (!op || op.actorID !== details.actorID ||
            Number(op.shipTypeID) !== Number(details.shipTypeID)) throw Error("SAFE_RETURN_ISSUED_FIT_REQUIRED");
        const credit = returnCredits.proof(details);
        if (returnCredits.credited(op, details, credit)) {
          return { success: true, replayed: true };
        }
        // Later fit settlement cannot erase a committed return's proof, but
        // only still-issued custody may authorize any new cargo credit.
        if (op.status !== "issued") throw Error("SAFE_RETURN_ISSUED_FIT_REQUIRED");
        const freight = safeReturnFreight(details);
        if (!freight.success) return freight;
        const cargo = details.otherCargo || details.cargo || [];
        if (cargo.length) change(employer.factionID, normalize(cargo), 1, Number(details.stationID));
        returnCredits.remember(op, credit);
        op.heldStationID = Number(details.stationID);
        op.safeReturn = { operationID: details.operationID, fingerprint: credit.fingerprint, entityID: details.entityID,
          projectionID: details.projectionID || "", stationID: Number(details.stationID),
          atMs: details.nowMs, items: clone(details.cargo || []) };
        op.safeReturn.receipt = receipt({ ...op, stationID: Number(details.stationID), items: clone(details.cargo || []) },
          "safe-return", details.nowMs);
        put(address, op);
        return { success: true };
      });
    },
    credit: details => move(details, "credited", 1),
    reserve: details => move(details, "reserved", -1),
    transfer: details => {
      const employer = identity(details, false);
      // Lane D: the loaded leg's destination may be the faction's sell point (sell-only; source rule unchanged in move()).
      if (!destinationAllowed(employer, Number(details.destinationStationID))) throw new Error("FACTION_BASE_UNAUTHORIZED");
      return move(details, "in-transit", -1);
    },
    // One-station move (owner order 29 Nov 2026): faction stock leaves a non-main station and arrives at the system's main
    // station under ONE token. Debit (in-transit at the source) and credit (delivered at the destination) commit in one stock
    // transaction and flush. A replay of the same token changes nothing; a debit left without its credit by any older writer
    // is finished by the next call with that token.
    // True when moveStock may credit the destination (the faction can use that station); a read, nothing changes.
    canMove(details) {
      return Boolean(authorizeTransport(identity({ token: "can-move", ...details }, false), Number(details.destinationStationID)));
    },
    moveStock(details) {
      const employer = identity(details, false);
      if (!(Number(details.stationID) > 0) || !(Number(details.destinationStationID) > 0) ||
          Number(details.stationID) === Number(details.destinationStationID)) throw new Error("FACTION_MOVE_STATIONS_INVALID");
      if (!authorizeTransport(employer, Number(details.destinationStationID))) throw new Error("FACTION_BASE_UNAUTHORIZED");
      const trip = { ...details, authority: "one-station-move", reason: "One-station move" };
      return transaction(() => {
        const out = move(trip, "in-transit", -1);
        if (!out.success) return out;
        const done = settle({ ...trip, delivered: true }, "delivered");
        return { ...done, moved: !done.replayed };
      });
    },
    issue: details => settle(details, "issued"), cancel: details => settle(details, "cancelled"),
    consume: details => settle(details, "consumed"), returnFit: details => settle(details, "returned"),
    lose: details => settle(details, "lost"),
    settleTransfer: details => settle(details, details.delivered ? "delivered" : "lost"),
    cancelTransfer(details) {
      const employer = identity(details, false), items = normalize(details.items);
      return transaction(() => {
        const id = operationPath(employer.corporationID, details.token), op = clone(readRow(id));
        if (!op) return { success: false, errorMsg: "FACTION_CUSTODY_NOT_FOUND" };
        // Match the original debit, including both endpoints. Neither a stale
        // job quantity nor a caller-supplied refund destination can mint stock.
        if (Number(op.stationID) !== Number(details.stationID) ||
            Number(op.destinationStationID) !== Number(details.destinationStationID) ||
            JSON.stringify(normalize(op.items)) !== JSON.stringify(items) || op.actorID || op.shipTypeID) {
          throw Error("FACTION_TRANSFER_CANCELLATION_MISMATCH");
        }
        if (op.status === "cancelled" && op.transferCancellation) {
          return { success: true, replayed: true, receipt: clone(op.transferCancellation) };
        }
        if (op.status !== "in-transit" || op.transferPortions) return { success: false, errorMsg: "FACTION_CUSTODY_ALREADY_SETTLED" };
        // #260: undelivered planet goods become faction stock at the pickup station.
        if (op.planetary) planetary.settleCargo(op, details.nowMs || now(), op.items, true);
        if (op.dropoffCorporationID) {
          // Ore held at a non-base berth goes back to that holding, never into
          // spendable faction stock at an unauthorized refinery.
          for (const item of op.items) {
            const address = dropoffPath(op.dropoffCorporationID, op.stationID, item.typeID);
            const old = readRow(address);
            const available = Number(old?.available || 0) + item.quantity;
            if (!Number.isSafeInteger(available)) throw Error("FACTION_QUANTITY_OVERFLOW");
            put(address, { corporationID: op.dropoffCorporationID, factionID: employer.factionID,
              stationID: op.stationID, typeID: item.typeID, available });
          }
        } else change(employer.factionID, op.items, 1, Number(op.stationID));
        op.status = "cancelled";
        op.updatedAtMs = details.nowMs || now();
        op.cancellationReason = String(details.reason || "freight-cancelled");
        op.transferCancellation = receipt(op, "cancelled-transfer", op.updatedAtMs);
        put(id, op);
        return { success: true, receipt: clone(op.transferCancellation) };
      });
    },
  };
}

module.exports = { createFactionResources, normalize, SNAPSHOT_PAUSE_ROWS };
