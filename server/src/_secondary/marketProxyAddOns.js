"use strict";

// LU's own steps on stock's market service (services/market/marketProxyService.js): one save for a
// whole multi-sell, orders lost by a market reset, NPC (living economy) bids that are gone, and the
// purchases and sales of the empire factions. The fill sagas themselves (wallet, items, daemon,
// compensation) are stock's; the service hands over the functions of its module that these need.

const path = require("path");

// Owner rule 23 Dec 2026: only factions sell into a player's buy order. An LU corporation's sale
// takes the market's own and the factions' bids; a bid of a player, a player corporation or another
// LU corporation (daemon source "player") is not there for it. The corporation's trader and sale
// pilots mark the stand-in session of the one sale (new for each sale); no other seller is marked.
const isPlayerBid = (row) => String(row && row.source || "").trim().toLowerCase() === "player";
const npcBidsOnlySessions = new WeakSet();
function sellToNpcBidsOnly(session) {
  npcBidsOnlySessions.add(session);
  return session;
}
const skipsBidForSeller = (session, buyOrder) => npcBidsOnlySessions.has(session) && isPlayerBid(buyOrder);

function createMarketAddOns(market) {
  const {
    ITEM_FLAGS,
    JOURNAL_ENTRY_TYPE,
    MARKET_ESCROW_STATE_ACTIVE,
    MARKET_ESCROW_STATE_PLACING,
    allocateMarketSagaIDDurable,
    applyInitialOrderFees,
    applySignedCharacterWalletDelta,
    buildCharacterMarketContext,
    buildDict,
    buildPlayerSellFillSaga,
    buildSeedSellFillSaga,
    computeBrokerFeeInfo,
    computeOrderValue,
    computeSalesTaxAmount,
    computeSccSurchargeInfo,
    createInventoryMoveBatch,
    creditCharacterWallet,
    creditInitialOrderBrokerFeeOwner,
    creditStructureMarketBrokerFeeOwner,
    debitCharacterWallet,
    ensureCharacterHasFunds,
    ensureOpenOrderLimit,
    executePlayerBuyFillSaga,
    executePlayerSellFillSaga,
    executeSeedSellFillSaga,
    fetchCharacterOrders,
    fetchCorporationOrdersIssuedBy,
    fetchOrderById,
    fillRecoveryPendingLogLimit,
    flushCharacterWalletSagaBoundary,
    flushEscrowTableSync,
    flushMarketWalletSagaBoundary,
    getCharacterSessions,
    getEscrowRecord,
    getEscrowState,
    getEscrowType,
    getLivingEconomyRuntime,
    getMarketCounterpartyOwnerID,
    getMarketTypeLabel,
    getOwnerOrderResponseOrder,
    hasPendingMarketFillSagaForOrder,
    isDefinitiveMarketDaemonRejection,
    isMarketDaemonMissingOrderError,
    listContainerItems,
    listEscrowRecords,
    log,
    marketDaemonClient,
    marketItemCustody,
    normalizeBoolean,
    normalizeOrderId,
    normalizePositiveInteger,
    notifyBuyerDelivery,
    persistPlayerBuyFillSaga,
    persistPlayerSellFillSaga,
    persistSeedMarketFillSaga,
    putEscrowRecordDurable,
    queueDurableMarketFillRecovery,
    recordMarketTransactionForWalletOwner,
    recordTrade,
    refundInitialOrderFees,
    removeEscrowRecordDurable,
    removeEscrowRecordDurableState,
    removeEscrowRecordState,
    requireDurableMarketSagaWrite,
    resolveItemByTypeID,
    roundIsk,
    syncOpenBuyEscrowRecords,
    throwWrappedUserError,
    upsertSellEscrowRecord,
  } = market;

  // b23 L5: a multi-sell used to pay the whole single-sell cost once per line: a
  // GetCharOrders round trip that also re-sent every open order's expiry job, a
  // synchronous items-table save for the escrow move, a second synchronous escrow
  // save for the `active` promotion, and an awaited expiry scheduling. With a few
  // dozen lines that was 4-10 s inside one client call. A batch shares those:
  // the character's open orders are fetched once, the escrow moves join one
  // inventory move batch saved once at the end, and the `active` promotions and
  // expiry jobs follow after that one save. The `placing` record is still saved
  // before each move, so every crash point stays one reconciliation resolves:
  // items not yet saved into escrow roll the order back; items saved roll forward.
  function createSellPlacementBatch() {
    return {
      openOrders: null,
      corporationIssuedOrders: [],
      inventoryMoveBatch: createInventoryMoveBatch(),
      pendingPromotions: [],
      // order id -> the placement record its promotion replaces.
      placements: new Map(),
      expiryJobs: [],
      // b35: `placing` escrow records written without their own save; one save before the items save.
      placingUnsaved: false,
      timing: { lines: 0, matchMs: 0, walletMs: 0, daemonMs: 0, escrowMs: 0, flushMs: 0, moveMs: 0, commitMs: 0 },
    };
  }

  // One INFO line per multi-sell: where the milliseconds of the call went (owner log, b35).
  function logMultiSellTiming(sellBatch, requestedLines, startedAtMs) {
    const timing = sellBatch.timing;
    const ms = (value) => Math.round(value);
    log.info(
      `[MarketProxy] multi-sell timing lines=${requestedLines} placed=${sellBatch.pendingPromotions.length} ` +
      `matchMs=${ms(timing.matchMs)} walletMs=${ms(timing.walletMs)} daemonMs=${ms(timing.daemonMs)} ` +
      `escrowMs=${ms(timing.escrowMs)} flushMs=${ms(timing.flushMs)} moveMs=${ms(timing.moveMs)} ` +
      `commitMs=${ms(timing.commitMs)} totalMs=${Date.now() - startedAtMs}`,
    );
  }

  // Adds the time of an awaited or sync step to the batch's timing line (no batch: just runs it).
  async function timedStep(sellBatch, key, step) {
    if (!sellBatch) return step();
    const started = process.hrtime.bigint();
    try {
      return await step();
    } finally {
      sellBatch.timing[key] += Number(process.hrtime.bigint() - started) / 1e6;
    }
  }
  function timedStepSync(sellBatch, key, step) {
    if (!sellBatch) return step();
    const started = process.hrtime.bigint();
    try {
      return step();
    } finally {
      sellBatch.timing[key] += Number(process.hrtime.bigint() - started) / 1e6;
    }
  }

  // Stock 261115.2 also counts corporation orders the character placed
  // (fetchCorporationOrdersIssuedBy); a batch fetches those once with its own orders.
  async function loadSellPlacementOpenOrders(sellBatch, characterID, marketContext, session = null) {
    if (!sellBatch) {
      const openOrders = await fetchCharacterOrders(characterID);
      syncOpenBuyEscrowRecords(openOrders);
      ensureOpenOrderLimit(marketContext, [
        ...openOrders,
        ...await fetchCorporationOrdersIssuedBy(session, characterID),
      ]);
      return;
    }
    if (!sellBatch.openOrders) {
      sellBatch.openOrders = await fetchCharacterOrders(characterID);
      syncOpenBuyEscrowRecords(sellBatch.openOrders);
      sellBatch.corporationIssuedOrders = await fetchCorporationOrdersIssuedBy(session, characterID);
    }
    try {
      ensureOpenOrderLimit(marketContext, [...sellBatch.openOrders, ...sellBatch.corporationIssuedOrders]);
    } catch (error) {
      // The batch's own count only grows; an order that filled meanwhile frees a
      // slot only the daemon knows about. Ask again before refusing the line.
      sellBatch.openOrders = await fetchCharacterOrders(characterID);
      sellBatch.corporationIssuedOrders = await fetchCorporationOrdersIssuedBy(session, characterID);
      ensureOpenOrderLimit(marketContext, [...sellBatch.openOrders, ...sellBatch.corporationIssuedOrders]);
    }
  }

  // Returns null, or the error to raise when the batch's one inventory save
  // failed. Then the moved stacks are not known to be saved: their records stay
  // `placing`, which startup reconciliation resolves either way.
  async function finishSellPlacementBatch(sellBatch) {
    // b35 (owner multi-sell took 16.4 s: one durable escrow save per line, a game-thread wait on the
    // save worker each). The `placing` records of the list were written unsaved; they reach disk in ONE
    // save here, BEFORE the items save below, so 'a record on disk before its items move' still holds:
    // in a batch the escrow moves are saved only by that commit. If this save fails nothing is
    // committed: no item reaches disk in escrow, the lines' daemon orders are rolled back by
    // reconciliation like any placing record that never reached disk.
    if (sellBatch.placingUnsaved) {
      const placingFlush = timedStepSync(sellBatch, "flushMs", () => flushEscrowTableSync());
      if (!placingFlush || placingFlush.success !== true) {
        log.error(
          `[MarketProxy] Multi-sell escrow save failed before the item save; nothing was committed: ${placingFlush && placingFlush.errorMsg}`,
        );
        return new Error(`Saving the escrow records failed: ${placingFlush && placingFlush.errorMsg || "persistence error"}`);
      }
      sellBatch.placingUnsaved = false;
    }
    const commitResult = timedStepSync(sellBatch, "commitMs", () => sellBatch.inventoryMoveBatch.commit());
    if (!commitResult || commitResult.success !== true) {
      log.error(
        `[MarketProxy] Multi-sell inventory save failed; ${sellBatch.pendingPromotions.length} order(s) stay placing for startup reconciliation: ${commitResult && commitResult.errorMsg}`,
      );
      return new Error(`Saving the escrowed items failed: ${commitResult && commitResult.errorMsg || "persistence error"}`);
    }
    if (sellBatch.pendingPromotions.length > 0) {
      const updatedAt = new Date().toISOString();
      for (const orderID of sellBatch.pendingPromotions) {
        // Re-read: a fill may have changed or removed the record since the move.
        const record = getEscrowRecord(orderID);
        if (record && getEscrowState(record) === MARKET_ESCROW_STATE_PLACING) {
          upsertSellEscrowRecord({
            ...record,
            escrowState: MARKET_ESCROW_STATE_ACTIVE,
            updatedAt,
          });
        }
        // In the same save as the promotion.
        const placementID = sellBatch.placements.get(orderID);
        if (placementID) removeEscrowRecordState(placementID);
      }
      const flushResult = flushEscrowTableSync();
      if (!flushResult || flushResult.success !== true) {
        // The items are saved, so a `placing` record left on disk rolls forward.
        log.warn(
          `[MarketProxy] Multi-sell escrow promotion save deferred: ${flushResult && flushResult.errorMsg}`,
        );
      }
    }
    await Promise.all(sellBatch.expiryJobs);
    return null;
  }

  // b21 market reset: a reset daemon numbers orders from 1 again, so an escrow's
  // id can come back naming somebody else's order. The daemon never changes an
  // order's side, type, station or owner, so any known field that differs means
  // the escrowed order is gone. Unknown fields never count as a difference.
  function isMarketOrderForeignToEscrow(order, escrowRecord) {
    const row = getOwnerOrderResponseOrder(order);
    const known = (value) => normalizePositiveInteger(value, 0);
    const differs = (remote, local) => known(remote) > 0 && known(local) > 0 && known(remote) !== known(local);
    const remoteOwnerID = known(order && order.owner_id);
    return (row.bid !== undefined && normalizeBoolean(row.bid) !== (getEscrowType(escrowRecord) === "buy")) ||
      differs(row.type_id, escrowRecord.typeId) || differs(row.station_id, escrowRecord.stationId) ||
      (remoteOwnerID > 0 && known(escrowRecord.ownerId) > 0 &&
        ![known(escrowRecord.ownerId), known(escrowRecord.walletOwnerId)].includes(remoteOwnerID));
  }

  // The wallet's clear refusals: it answers these only when nothing was taken or paid.
  // Any other throw or refusal of a keyed wallet command is "not known": the money may have moved, so
  // the saga is never undone on it, only sent forward again with the same key.
  const CLEAR_WALLET_REFUSALS = new Set([
    "CHARACTER_NOT_FOUND",
    "CORPORATION_NOT_FOUND",
    "IDEMPOTENCY_KEY_INVALID",
    "INSUFFICIENT_FUNDS",
  ]);

  function markWalletOutcomeUnknown(error) {
    if (error && typeof error === "object") {
      error.walletOutcomeUnknown = true;
      error.pending = true;
    }
  }

  async function runMarketWalletCommand(characterID, idempotencyKey, description, command) {
    let result = null;
    try {
      result = await command();
      if (!result.success) {
        throwWrappedUserError("CustomInfo", {
          info: `${description} failed: ${result.errorMsg || "wallet write error"}.`,
        });
      }
      return result;
    } catch (error) {
      const refusal = result?.errorMsg;
      // A synthetic pilot (id above 2e9) can be "not found" after an earlier try did go through.
      const clear = CLEAR_WALLET_REFUSALS.has(refusal) && !(refusal === "CHARACTER_NOT_FOUND" && characterID > 2_000_000_000);
      if (idempotencyKey && !clear) {
        markWalletOutcomeUnknown(error);
      }
      throw error;
    }
  }

  // These run after a wallet step that succeeded: a failed save is never "not paid".
  function requireDurableWalletStep(result, context) {
    try {
      requireDurableMarketSagaWrite(result, context);
    } catch (error) {
      markWalletOutcomeUnknown(error);
      throw error;
    }
  }

  // A fill answer below the asked amount is the market's refusal: the deal is undone.
  function requireWholeFill(saga, quantity, response) {
    if (!saga.factionTradeID && !saga.factionBidTradeID && Number(response && response.filled_quantity) < quantity) {
      throw Object.assign(new Error(`Market order ${saga.orderID} is no longer open.`), {
        code: "MARKET_DAEMON_RPC_REJECTED",
        marketDaemonOutcomeUnknown: false,
      });
    }
    return response;
  }

  // An order with a deal still waiting is not cancelled or changed: the deal decides what is left of it.
  function requireNoWaitingDeal(orderID) {
    if (hasPendingMarketFillSagaForOrder(orderID)) {
      throwWrappedUserError("CustomInfo", {
        info: "This order is still being settled from an earlier deal. Try again shortly.",
      });
    }
  }

  // An undo that stops half way is finished by the same recovery job, not at the next restart.
  async function undoMarketFillOrQueue(record, saga, options, undo) {
    try {
      return await undo();
    } catch (error) {
      if (options.scheduleRecovery !== false) {
        await queueDurableMarketFillRecovery(record, saga, error);
      }
      throw error;
    }
  }

  // For a new order or a new price: the market saves it before it answers, so a refusal that comes from the
  // store itself (locked, disk, a failed task) may follow a change that was made. Only another one is clear.
  function isClearOrderRefusal(error) {
    return isDefinitiveMarketDaemonRejection(error) && !/is locked|disk|join failed|unable to open|writer fence|^constraint failed/i.test(String(error.message || ""));
  }

  // An order being placed, or its price being changed, is written down before its first payment: a
  // `seed-fill` anchor whose saga is marked orderSource "placement" (no `direction`, so an older version
  // leaves it alone). The record is removed in the same save that writes the order's own record. Found
  // still there, it is finished or undone under the same keys.
  const PLACEMENT_SOURCE = "placement";

  function isPlacementSaga(saga) {
    return Boolean(saga && saga.orderSource === PLACEMENT_SOURCE);
  }

  function placementLeg(name, amount, description, refundDescription, entryTypeID, ownerID1, ownerID2) {
    // amount: what the wallet loses (negative: gains).
    return { name, delta: roundIsk(-amount), description, refundDescription, entryTypeID, ownerID1, ownerID2 };
  }

  function openMarketPlacement(plan, fields = {}, options = {}) {
    const now = new Date().toISOString();
    const allocation = allocateMarketSagaIDDurable((sagaID, namespace) => {
      const anchorOrderID = `seed-fill-${sagaID}`;
      const operationKey = `market:placement:${namespace}:${sagaID}`;
      return {
        orderId: anchorOrderID,
        escrowType: "seed-fill",
        pendingFill: {
          schemaVersion: 1,
          orderSource: PLACEMENT_SOURCE,
          status: "forward",
          operationKey,
          sagaID,
          anchorOrderID,
          ...fields,
          initialOrderBrokerFee: {
            ...plan,
            legs: plan.legs.filter((leg) => Math.abs(leg.delta) > 0),
            ...(plan.placeOrder ? { placeOrder: { idempotency_key: `${operationKey}:place`, ...plan.placeOrder } } : {}),
          },
          createdAt: now,
          updatedAt: now,
        },
        updatedAt: now,
      };
    }, options);
    requireDurableMarketSagaWrite(allocation, "Recording the market order before payment");
    return allocation.record;
  }

  async function runPlacementLeg(saga, leg, undo) {
    const plan = saga.initialOrderBrokerFee;
    await applySignedCharacterWalletDelta(
      plan.walletID,
      undo ? -leg.delta : leg.delta,
      undo ? leg.refundDescription : leg.description,
      plan.stationID,
      {
        ...(plan.isCorp ? { isCorp: true, accountKey: plan.accountKey } : {}),
        entryTypeID: leg.entryTypeID,
        ownerID1: leg.ownerID1,
        ownerID2: leg.ownerID2,
        referenceID: plan.stationID,
        idempotencyKey: `${saga.operationKey}:wallet:${leg.name}${undo ? "-refund" : ""}`,
      },
    );
    if (leg.name === "tax") {
      flushMarketWalletSagaBoundary(plan.isCorp, `Persisting market security tax${undo ? " refund" : ""}`);
    }
  }

  // The record is saved (a multi-sell line's may not be yet), then the job takes the placement over.
  async function queueMarketPlacement(placement, error) {
    if (error && typeof error === "object") error.pending = true;
    flushEscrowTableSync();
    await queueDurableMarketFillRecovery(placement, placement.pendingFill, error);
  }

  // The payments of a placement, in order. A clear refusal gives the earlier ones back; an unclear
  // answer leaves the record for the recovery job.
  async function payMarketPlacement(placement) {
    const saga = placement.pendingFill;
    const plan = saga.initialOrderBrokerFee;
    let paid = 0;
    try {
      for (const leg of plan.legs) {
        if (leg.delta < 0) {
          ensureCharacterHasFunds(
            plan.walletID, -leg.delta, leg.description,
            plan.isCorp ? { isCorp: true, accountKey: plan.accountKey } : {},
          );
        }
        await runPlacementLeg(saga, leg, false);
        paid += 1;
      }
    } catch (error) {
      if (error && error.walletOutcomeUnknown === true) {
        await queueMarketPlacement(placement, error);
      } else {
        await abandonMarketPlacement(placement, { legCount: paid, asked: false });
      }
      throw error;
    }
  }

  // Writes the record again (its removal may be queued already) before anything is given back.
  function keepMarketPlacement(placement, changes = {}) {
    const saga = placement.pendingFill;
    Object.assign(saga.initialOrderBrokerFee, changes);
    saga.status = "compensating"; // an undo once begun is never turned forward again
    saga.updatedAt = new Date().toISOString();
    try {
      requireDurableMarketSagaWrite(
        putEscrowRecordDurable({ ...placement, updatedAt: saga.updatedAt }),
        `Persisting market order undo ${saga.operationKey}`,
      );
    } catch (error) {
      error.pending = true; // the save is waited for, never given up
      throw error;
    }
  }

  // Before the order's own record is taken away. If this save fails, the job takes over: nothing is given
  // back until the undo is on record.
  async function keepMarketPlacementOrQueue(placement, changes) {
    try {
      keepMarketPlacement(placement, changes);
    } catch (error) {
      await queueMarketPlacement(placement, error);
      throw error;
    }
  }

  async function abandonMarketPlacement(placement, changes = {}) {
    try {
      keepMarketPlacement(placement, changes);
      await undoMarketPlacement(placement);
    } catch (error) {
      await queueMarketPlacement(placement, error);
      throw error;
    }
  }

  // The structure owner's share is paid once the order stands: a share that is not confirmed is logged, and
  // the order stays.
  function logUnconfirmedStructureShare(error) {
    log.error(`[MarketProxy] Structure broker fee share not confirmed, the order stays: ${error && error.message}`);
  }

  // Asks the market about an order that may have been placed: the same request under the same key answers
  // with the order it made, or makes it now. Either way it is then withdrawn, unless its own record is
  // already written ("committed").
  async function withdrawPlacedOrder(plan) {
    let placed = null;
    try {
      placed = await marketDaemonClient.call("PlaceOrder", plan.placeOrder);
    } catch (error) {
      if (isClearOrderRefusal(error)) return "withdrawn";
      error.pending = true;
      throw error;
    }
    const orderID = normalizeOrderId(placed && placed.order_id);
    const record = getEscrowRecord(orderID);
    if (
      record && getEscrowType(record) === (plan.placeOrder.bid ? "buy" : "sell") &&
      normalizePositiveInteger(record.ownerId, 0) === plan.characterID
    ) {
      const reachedEscrow = getEscrowState(record) !== MARKET_ESCROW_STATE_PLACING || listContainerItems(
        normalizePositiveInteger(record.sourceOwnerId, 0) || plan.characterID,
        record.escrowLocationID, ITEM_FLAGS.HANGAR,
      ).length > 0;
      if (reachedEscrow) return "committed";
      requireDurableMarketSagaWrite(removeEscrowRecordDurable(orderID), `Removing unplaced market escrow ${orderID}`);
    }
    try {
      await marketDaemonClient.call("CancelOrder", { order_id: orderID });
    } catch (error) {
      if (!isMarketDaemonMissingOrderError(error, orderID)) {
        error.pending = true;
        throw error;
      }
    }
    return "withdrawn";
  }

  // The order first, then the money: each payment is sent again under its own key until the answer is
  // clear, and only what was paid is given back.
  async function undoMarketPlacement(placement) {
    const saga = placement.pendingFill;
    const plan = saga.initialOrderBrokerFee;
    let state = "compensated";
    if (plan.placeOrder && plan.asked !== false && await withdrawPlacedOrder(plan) === "committed") {
      state = "settled";
    } else {
      const legCount = Number.isInteger(plan.legCount) ? plan.legCount : plan.legs.length;
      for (const leg of plan.legs.slice(0, legCount)) {
        try {
          await runPlacementLeg(saga, leg, false);
        } catch (error) {
          if (error && error.walletOutcomeUnknown === true) throw error;
          continue; // clearly refused: not paid, nothing to give back
        }
        await runPlacementLeg(saga, leg, true);
      }
    }
    requireDurableMarketSagaWrite(
      removeEscrowRecordDurableState(placement.orderId),
      `Closing market order record ${saga.operationKey}`,
    );
    return state;
  }

  // A new or cancelled order that was left open is undone. A price change goes forward: the payments are
  // sent again under their keys and the market is asked for the new price again; only a clear refusal, or
  // an order that is no longer open, gives the money back.
  async function recoverMarketPlacement(placement) {
    const saga = placement.pendingFill;
    const plan = saga.initialOrderBrokerFee;
    if (plan.kind !== "change" || saga.status === "compensating") {
      // The save of this undo may have failed: nothing is given back until it is on record.
      if (saga.status === "compensating") keepMarketPlacement(placement);
      return undoMarketPlacement(placement);
    }
    let paid = 0;
    try {
      for (const leg of plan.legs) {
        await runPlacementLeg(saga, leg, false);
        paid += 1;
      }
    } catch (error) {
      if (error && error.walletOutcomeUnknown === true) throw error;
      keepMarketPlacement(placement, { legCount: paid });
      return undoMarketPlacement(placement);
    }
    let response = null;
    try {
      response = await marketDaemonClient.call("ModifyOrder", { order_id: saga.orderID, new_price: plan.newPrice });
    } catch (error) {
      if (!isClearOrderRefusal(error)) {
        error.pending = true;
        throw error;
      }
    }
    if (!response || String(response.state || "open") !== "open") {
      keepMarketPlacement(placement);
      return undoMarketPlacement(placement);
    }
    const record = plan.buy ? getEscrowRecord(saga.orderID) : null;
    // One save: the order's new record replaces the change's.
    removeEscrowRecordState(placement.orderId);
    if (record) {
      requireDurableMarketSagaWrite(
        putEscrowRecordDurable({
          ...record,
          price: plan.newPrice,
          escrowAmount: computeOrderValue(plan.newPrice, record.remainingQuantity),
          updatedAt: new Date().toISOString(),
        }),
        `Persisting the new price of order ${saga.orderID}`,
      );
    }
    await creditStructureMarketBrokerFeeOwner(
      plan.walletID,
      plan.stationID,
      plan.brokerFee,
      `Structure broker fee for modified order ${saga.orderID}`,
      { idempotencyKey: `${saga.operationKey}:wallet:broker-fee-owner` },
    );
    return "settled";
  }

  // The recovery job of a placement: one line in the log for each end, as for a fill.
  async function runMarketPlacementJob(anchorRecord, operationKey, job) {
    try {
      const state = await recoverMarketPlacement(anchorRecord);
      log.info(`[MarketProxy] Fill recovery settled operation=${operationKey} state=${state} attempt=${Number(job.attempt || 0)}`);
      fillRecoveryPendingLogLimit.forget(operationKey);
      return { operationKey, state };
    } catch (error) {
      const limit = error && error.pending === true ? fillRecoveryPendingLogLimit.check(operationKey) : null;
      if (!limit || limit.allow) {
        log[limit ? "warn" : "error"](`[MarketProxy] Fill recovery failed operation=${operationKey} direction=placement: ${error && error.message}`);
      }
      throw error;
    }
  }

  // An open order with no record of its own that matches an order still being placed belongs to that
  // placement: a list refresh must not write a record for it.
  function isOrderAwaitingPlacement(orderID, order, records = listEscrowRecords()) {
    const row = getOwnerOrderResponseOrder(order);
    const hasRecord = Boolean(getEscrowRecord(orderID));
    return records.some((record) => {
      const saga = record && record.pendingFill;
      if (!isPlacementSaga(saga)) return false;
      if (saga.orderID) return normalizeOrderId(saga.orderID) === orderID;
      const request = saga.initialOrderBrokerFee.placeOrder;
      return !hasRecord && Boolean(request) &&
        Number(request.owner_id) === Number(order && order.owner_id) &&
        Number(request.type_id) === Number(row && row.type_id) &&
        Number(request.station_id) === Number(row && row.station_id) &&
        Boolean(request.bid) === normalizeBoolean(row && row.bid) &&
        Number(request.quantity) === Number(row && row.vol_entered) &&
        Math.abs(Number(request.price) - Number(row && row.price)) < 0.0001;
    });
  }

  // #367: a seller saga resumed after a market-only reset can find its faction bid gone.
  // Before every irreversible step (daemon fill, item consume, seller credit) a living_economy
  // bid must still be tracked and funded. `requireOpen` is for the step before the daemon fill;
  // after it a cancelling bid is still settleable (its fill already ran).
  // Returns null when fine, else the refusal reason.
  async function seedBuyBidRefusal(saga, anchorRecord, requireOpen) {
    // Already paid (or settled) sagas must finish; refusing after the credit would strand the seller's ISK.
    if (saga.livingEconomySettled || saga.sellerCredited) return null;
    if (!saga.orderSource) {
      const remote = await fetchOrderById(saga.orderID);
      saga.orderSource = String(remote && remote.source || "");
      if (!saga.orderSource) throw new Error("MARKET_ORDER_SOURCE_MISSING");
      persistSeedMarketFillSaga(anchorRecord, saga);
    }
    if (saga.orderSource !== "living_economy") return null;
    const check = getLivingEconomyRuntime().recheckProcurementFill({
      orderID: saga.orderID,
      quantity: saga.fillableQuantity,
      price: saga.orderPrice,
      requireOpen,
    });
    if (!check || check.success !== true) {
      return String(check && check.errorMsg || "PROCUREMENT_FILL_UNTRACKED");
    }
    if (normalizePositiveInteger(check.quantity, 0) !== normalizePositiveInteger(saga.fillableQuantity, 0)) {
      return "PROCUREMENT_FILL_QUANTITY_CHANGED";
    }
    return null;
  }

  function creditSeedBuyProceeds(saga, typeLabel) {
    return creditCharacterWallet(
      saga.sellerWalletID,
      saga.grossAmount,
      `Market sale proceeds for ${typeLabel}`,
      saga.destinationStationID,
      {
        ...(saga.sellerIsCorp ? { isCorp: true, accountKey: saga.sellerAccountKey } : {}),
        entryTypeID: JOURNAL_ENTRY_TYPE.MARKET_TRANSACTION,
        ownerID1: saga.stationMarketOwnerID || saga.destinationStationID,
        ownerID2: saga.sellerCharacterID,
        referenceID: saga.destinationStationID,
        idempotencyKey: `${saga.operationKey}:wallet:seller-credit`,
      },
    );
  }

  // A resumed saga that is now refused: an unclear wallet answer is settled exactly once, under its own
  // key. True when the deal stays settled.
  async function settleSeedBuyBeforeRefusal(anchorRecord, saga, typeLabel) {
    const persist = () => { flushCharacterWalletSagaBoundary("Persisting a refused sale"); persistSeedMarketFillSaga(anchorRecord, saga); };
    const unlessClearlyRefused = (step) => step.then(() => true, (error) => {
      if (error.walletOutcomeUnknown) throw error;
      return false;
    });
    if (saga.initialOrderBrokerFee) await unlessClearlyRefused(applyInitialOrderFees(saga, typeLabel, persist));
    if (!saga.sellerCredited && saga.fillResponse && saga.itemLegs.every((leg) => leg.consumed && !leg.restored) &&
        await unlessClearlyRefused(creditSeedBuyProceeds(saga, typeLabel))) {
      saga.sellerCredited = true;
      persist();
    }
    if (!saga.sellerCredited) return false;
    if (!await unlessClearlyRefused(debitCharacterWallet(saga.sellerWalletID, saga.grossAmount,
      `Market sale proceeds rollback for ${typeLabel}`, saga.destinationStationID, {
        ...(saga.sellerIsCorp ? { isCorp: true, accountKey: saga.sellerAccountKey } : {}),
        entryTypeID: JOURNAL_ENTRY_TYPE.MARKET_TRANSACTION,
        idempotencyKey: `${saga.operationKey}:wallet:seller-compensate`,
      }))) return true;
    saga.sellerCredited = false;
    persist();
    return false;
  }

  // Terminal refusal: no seller credit and no tax, ever. Unconsumed items go back out of the
  // reservation, consumed ones are granted back at the original place. A daemon fill that already
  // committed stays (orphan bid; nothing pays for it). Idempotent: every step is flagged.
  async function refuseSeedBuyFillSaga(anchorRecord, saga, reason, typeLabel, options = {}) {
    if (saga.status !== "refused") {
      log.warn(
        `[MarketProxy] Seller saga ${saga.operationKey} refused (PROCUREMENT_FILL_UNTRACKED: ${reason}); ` +
        `order ${saga.orderID} pays nobody` +
        (saga.fillResponse ? "; its daemon fill already committed, the bid is an orphan" : ""),
      );
      saga.status = "refused";
      saga.refusalReason = "PROCUREMENT_FILL_UNTRACKED";
      saga.refusalDetail = reason;
      persistSeedMarketFillSaga(anchorRecord, saga);
    }
    // Only the recovery job resumes a saga (scheduleRecovery false); a first run has sent nothing unanswered.
    if (options.scheduleRecovery === false && await settleSeedBuyBeforeRefusal(anchorRecord, saga, typeLabel)) {
      return settleSeedBuyOrphanSaga(anchorRecord, saga, null, typeLabel);
    }
    for (let index = saga.itemLegs.length - 1; index >= 0; index -= 1) {
      const leg = saga.itemLegs[index];
      if (!leg.reserved || leg.released || leg.restored || !leg.destinationItem) continue;
      if (leg.consumed) {
        const source = leg.sourceItem || {};
        const typeRecord = resolveItemByTypeID(normalizePositiveInteger(source.typeID, 0));
        const grant = marketItemCustody.grantSeedItem({
          ownerID: source.ownerID,
          locationID: source.locationID,
          flagID: source.flagID,
          typeID: source.typeID,
          quantity: leg.quantity,
          options: Number(typeRecord && typeRecord.groupID) === 963
            ? { singleton: 0, individualItems: true }
            : {},
          actor: saga.sellerCharacterID,
          idempotencyKey: `${leg.consumeKey}:refusal-restore`,
        });
        if (!grant.success) {
          throwWrappedUserError("CustomInfo", {
            info: `Failed to return seeded market sale item ${source.itemID} after a refused fill.`,
          });
        }
        leg.restored = true;
      } else {
        const release = marketItemCustody.releaseSeedItem({
          item: leg.destinationItem,
          quantity: leg.quantity,
          sagaID: saga.sagaID,
          locationID: leg.sourceItem.locationID,
          flagID: leg.sourceItem.flagID,
          actor: saga.sellerCharacterID,
          idempotencyKey: leg.releaseKey,
        });
        if (!release.success) {
          throwWrappedUserError("CustomInfo", {
            info: `Failed to release seeded market reservation for item ${leg.destinationItem.itemID}.`,
          });
        }
        leg.released = true;
      }
      persistSeedMarketFillSaga(anchorRecord, saga);
    }
    // Stock 261126.2 charges the initial broker fee / security tax before the LU refusal checks run
    // (the bid can turn untracked in between): a refused sale gives them back, like the compensation
    // path does. Idempotency-keyed, so a resumed refused saga refunds once.
    if (saga.initialOrderBrokerFee) await refundInitialOrderFees(saga, typeLabel);
    requireDurableMarketSagaWrite(
      removeEscrowRecordDurable(saga.anchorOrderID),
      `Clearing refused seeded market fill saga ${saga.operationKey}`,
    );
    return { compensated: true, refused: true, reason: "PROCUREMENT_FILL_UNTRACKED", sellerInventoryChanges: [] };
  }

  // Paid seller, bid definitively untracked: terminal PROCUREMENT_SETTLED_ORPHAN. One warn line; the
  // journal record is cleared so a further resume is a no-op.
  async function settleSeedBuyOrphanSaga(anchorRecord, saga, sellerWalletResult = null, typeLabel) {
    if (saga.status !== "settled-orphan") {
      log.warn(
        `[MarketProxy] Seller saga ${saga.operationKey} ended PROCUREMENT_SETTLED_ORPHAN: order ${saga.orderID} ` +
        `is no longer tracked; seller ${saga.sellerCharacterID} was already paid ${saga.grossAmount}`,
      );
      saga.status = "settled-orphan";
      saga.terminalReason = "PROCUREMENT_SETTLED_ORPHAN";
      persistSeedMarketFillSaga(anchorRecord, saga);
    }
    // The trade happened and the player paid the initial broker fee, so a structure market's owner
    // gets its share on this exit too (idempotency-keyed: a resumed orphan credits once).
    if (saga.initialOrderBrokerFee) await creditInitialOrderBrokerFeeOwner(saga, typeLabel);
    requireDurableMarketSagaWrite(
      removeEscrowRecordDurable(saga.anchorOrderID),
      `Clearing orphan-settled seeded market fill saga ${saga.operationKey}`,
    );
    return {
      compensated: false,
      orphan: true,
      fillResponse: saga.fillResponse,
      crossingFillResponse: saga.crossingFillResponse,
      sellerWalletResult,
      sellerInventoryChanges: [],
    };
  }

  // #379: a sell into a faction bid the world refuses (untracked old bid, cancelling, escrow short)
  // used to `continue` silently. One info line per order per hour (client retries do not spam the log);
  // the seller gets ONE message, and only when the whole sell ended with nothing sold.
  const REFUSED_FACTION_BID_LOG_WINDOW_MS = 3_600_000;
  const refusedFactionBidLoggedAtMs = new Map();
  // LU b29 perf M5: never pruned; its size goes into runtime-performance.
  require(path.join(__dirname, "../utils/holderSizes"))
    .register("market.refusedFactionBidLoggedAtMs", () => refusedFactionBidLoggedAtMs.size);
  function logRefusedFactionBid(orderID, reason, sellerCharacterID, typeID, nowMs = Date.now()) {
    const last = refusedFactionBidLoggedAtMs.get(orderID);
    if (last !== undefined && nowMs - last < REFUSED_FACTION_BID_LOG_WINDOW_MS) {
      return;
    }
    refusedFactionBidLoggedAtMs.set(orderID, nowMs);
    log.info(
      `[MarketProxy] refused sell into untracked faction bid order=${orderID} reason=${reason} ` +
      `char=${sellerCharacterID} type=${typeID}`,
    );
  }

  function notifySellRefusedByFactionBid(
    session,
    sellerCharacterID,
    // LU b23 C2: the phantom price-follow guard passes its own text.
    text = "That NPC buy order is no longer active. Nothing was sold; your items were not moved.",
  ) {
    const sessions = session ? [session] : getCharacterSessions(sellerCharacterID);
    for (const target of sessions) {
      try {
        target.sendNotification("OnRemoteMessage", "clientID", [
          "CustomNotify",
          buildDict([["notify", { type: "wstring", value: text }]]),
        ]);
      } catch (error) {
        // The message is advisory; the refusal itself already held.
      }
    }
  }

  function factionSaleCosts(trade) {
    let context = buildCharacterMarketContext(null, trade.corporationID, trade.stationID);
    // #255 owner Q10: with faction surplus sales on, factions pay a fully
    // skilled trader's broker fee and sales tax.
    if (require(path.join(__dirname, "../config/subsystemGates"))
      .isEnabled("livingEconomy.factionSurplusSales", require(path.join(__dirname, "../config")))) {
      context = require(path.join(__dirname, "./factionMarkets/fees")).skilledContext(context);
    }
    const value = roundIsk(trade.price * trade.quantity);
    return {
      broker: roundIsk(computeBrokerFeeInfo(context, null, value).amount + computeSccSurchargeInfo(context, null, value).amount),
      tax: computeSalesTaxAmount(context, value),
    };
  }

  // #255 Phase 0: a faction purchase commits only at its quoted price. A daemon
  // that knows expected_price rejects a closed or repriced order before any
  // quantity moves, so the saga compensates. Whatever the daemon, the faction
  // settles the committed numbers, never the requested ones; a mismatch holds.
  function factionFillTerms(saga) {
    if (!saga || !saga.factionTradeID) return {};
    // Plan C (b24): a seed sell row keeps the players' quarter inside the daemon's own fill.
    const keep = normalizePositiveInteger(saga.keepRemaining, 0);
    if (keep > 0) warnSeedReserveFloorMissing();
    return keep > 0 ? { expected_price: saga.orderPrice, keep_remaining: keep } : { expected_price: saga.orderPrice };
  }

  const SEED_RESERVE_FLOOR_CAPABILITY = "seed-reserve-floor-v1";
  let seedReserveFloorWarned = false;
  // An older market program ignores keep_remaining: the faction's JS re-check is then the only guard,
  // as before b24. Say so once so the operator rebuilds the market program.
  function warnSeedReserveFloorMissing() {
    if (seedReserveFloorWarned || marketDaemonClient.hasCapability(SEED_RESERVE_FLOOR_CAPABILITY) !== false) return;
    seedReserveFloorWarned = true;
    log.warn(`[MarketProxy] market program lacks ${SEED_RESERVE_FLOOR_CAPABILITY}: faction purchases keep the ` +
      "players' quarter by a re-check only; rebuild the market program");
  }

  // The daemon's typed refusal for a fill that would cut into the players' quarter.
  function isSeedReserveFloorRejection(error) {
    return isDefinitiveMarketDaemonRejection(error) &&
      / reserve floor: /.test(String(error && error.message || ""));
  }

  function assertFactionFillCommitted(saga) {
    if (!saga.factionTradeID) return;
    const fill = saga.fillResponse;
    if (!fill || Number(fill.filled_quantity) !== saga.tradedQuantity ||
        roundIsk(fill.price) !== roundIsk(saga.orderPrice)) {
      throw new Error("TRADING_FILL_UNCOMMITTED");
    }
  }

  function committedFactionFill(saga) {
    const fill = saga && saga.fillResponse;
    return fill ? { quantity: Number(fill.filled_quantity), price: roundIsk(fill.price) } : null;
  }

  async function executeFactionPurchase(trade) {
    if (trade.marketSaga?.factionCompleted) {
      return committedFactionFill(trade.marketSaga) || { quantity: trade.quantity, price: trade.price };
    }
    let saga = trade.marketSaga;
    if (!saga) {
      const remote = await fetchOrderById(trade.orderID);
      const order = getOwnerOrderResponseOrder(remote);
      if (!remote || remote.state !== "open" || normalizeBoolean(order.bid) ||
          Number(order.station_id) !== trade.stationID || Number(order.type_id) !== trade.typeID ||
          roundIsk(order.price) !== trade.price || Number(order.vol_remaining) < trade.quantity) {
        throw new Error("TRADING_QUOTE_CHANGED");
      }
      const source = String(remote.source || order.source || "");
      const employers = require(path.join(__dirname, "../services/corporation/empireEmployers"));
      const buyerFaction = employers.getEmployer(trade.corporationID)?.factionID;
      if (!buyerFaction || Number(remote.owner_id) === trade.corporationID ||
          employers.getEmployer(Number(remote.owner_id))?.factionID === buyerFaction) {
        throw new Error("TRADING_SELF_TRADE");
      }
      const common = { sellOrder: { ...order, order_id: trade.orderID },
        buyerCharacterID: trade.corporationID, buyerWalletID: trade.corporationID,
        destinationStationID: trade.stationID, typeID: trade.typeID,
        tradedQuantity: trade.quantity, availableQuantity: Number(order.vol_remaining),
        orderPrice: trade.price, grossCost: roundIsk(trade.price * trade.quantity),
        stationMarketOwnerID: getMarketCounterpartyOwnerID(trade.stationID), chargeBuyerWallet: false };
      if (source === "seed" || source === "living_station") {
        saga = buildSeedSellFillSaga(common);
        saga.orderSource = source;
        saga.factionAnchor = { orderId: saga.anchorOrderID, escrowType: "seed-fill" };
        // Plan C (b24): persisted with the saga, so a retried fill asks for the same floor.
        if (source === "seed") {
          saga.keepRemaining = require(path.join(__dirname, "./factionMarkets/starterVendor")).seedReserve({
            source, station_id: trade.stationID, type_id: trade.typeID, vol_entered: order.vol_entered });
        }
      } else if (source === "player") {
        const record = getEscrowRecord(trade.orderID);
        if (!record || record.pendingFill || hasPendingMarketFillSagaForOrder(trade.orderID)) {
          throw new Error("TRADING_SELLER_BUSY");
        }
        const sellerCharacterID = Number(record.ownerId);
        saga = buildPlayerSellFillSaga({ ...common, escrowRecord: record, sellerCharacterID,
          sellerWalletID: record.isCorp ? record.walletOwnerId : sellerCharacterID,
          sellerIsCorp: Boolean(record.isCorp), sellerAccountKey: record.accountKey,
          salesTax: computeSalesTaxAmount(buildCharacterMarketContext(null, sellerCharacterID, trade.stationID), common.grossCost) });
        saga.factionAnchor = { ...record, pendingFill: null };
      } else throw new Error("TRADING_SOURCE_UNSUPPORTED");
      saga.factionTradeID = trade.tradeID;
      saga.buyerFactionID = buyerFaction;
      getLivingEconomyRuntime().getStationExchange().savePurchaseSaga(trade.tradeID, saga);
    }
    // W111: the escrow is the saga's durable journal (persistSeedMarketFillSaga writes it first), so a
    // resume takes the durable state from it when one exists - never the trade row's mirror, which may
    // be one pending checkpoint behind. Idempotent either way (the daemon replays by key), this just
    // stops a stale mirror from rewriting the journal back a step.
    const durableRecord = saga.anchorOrderID ? getEscrowRecord(saga.anchorOrderID) : null;
    if (durableRecord && durableRecord.pendingFill) saga = durableRecord.pendingFill;
    const anchor = saga.factionAnchor;
    const typeLabel = getMarketTypeLabel(trade.typeID);
    try {
      if (saga.direction === "buyer-consumes-seed-sell") {
        persistSeedMarketFillSaga(anchor, saga);
        const result = await executeSeedSellFillSaga(anchor, saga, typeLabel);
        if (result.compensated) throw new Error("TRADING_PURCHASE_REJECTED");
      } else {
        persistPlayerSellFillSaga(anchor, saga);
        const result = await executePlayerSellFillSaga(anchor, saga, typeLabel);
        if (result.compensated) throw new Error("TRADING_PURCHASE_REJECTED");
      }
    } catch (error) {
      // A definitive daemon refusal compensates in place and rethrows the daemon
      // error; the purchase never committed, so its faction escrow may return.
      if (saga.status === "compensating" && isSeedReserveFloorRejection(error)) {
        // Plan C (b24): a player bought first; refund like the re-check's own refusal.
        log.info(`[MarketProxy] Seed reserve floor refused faction purchase trade=${trade.tradeID} ` +
          `order=${trade.orderID} quantity=${trade.quantity} keep=${saga.keepRemaining}`);
        throw Object.assign(new Error("TRADING_QUOTE_CHANGED"), { seedReserveFloor: true });
      }
      if (saga.status === "compensating" && error.message !== "TRADING_PURCHASE_REJECTED") {
        throw new Error("TRADING_PURCHASE_REJECTED");
      }
      throw error;
    }
    const committed = committedFactionFill(saga);
    if (!committed) throw new Error("TRADING_FILL_UNCOMMITTED");
    return committed;
  }

  // Owner rule 7 Nov 2026: a faction sells into a player's standing buy order through the same
  // daemon fill saga a player seller uses. The player's escrow pays; the station exchange books the
  // faction's proceeds once the fill is committed (livingStationExchange.sellToBid).
  function buildFactionBidSaleSaga(trade, order, record) {
    return {
      schemaVersion: 1,
      direction: "seller-fills-player-buy",
      operationKey: `market:faction-bid-sale:${trade.tradeID}`,
      attempt: normalizePositiveInteger(record.fillAttemptSequence, 0) + 1,
      status: "forward",
      orderID: normalizeOrderId(trade.orderID),
      buyerCharacterID: Number(record.ownerId),
      // No seller character or wallet: the exchange pays the faction ledger, not a wallet.
      sellerCharacterID: 0,
      sellerWalletID: 0,
      destinationStationID: trade.stationID,
      typeID: trade.typeID,
      fillableQuantity: trade.quantity,
      availableQuantity: Number(order.vol_remaining),
      orderPrice: trade.price,
      grossAmount: roundIsk(trade.price * trade.quantity),
      salesTax: 0,
      stationMarketOwnerID: getMarketCounterpartyOwnerID(trade.stationID),
      sourceOrderID: null,
      crossingOrderID: null,
      crossingAvailableQuantity: 0,
      crossingDaemonAttempted: false,
      crossingFillResponse: null,
      itemLegs: [],
      sellerCredited: false,
      taxDebited: false,
      daemonAttempted: false,
      fillResponse: null,
      factionBidTradeID: trade.tradeID,
      delivered: false,
      deliveryChanges: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
  }

  async function executeFactionBidSale(trade) {
    if (trade.marketSaga?.factionCompleted) {
      return committedFactionFill(trade.marketSaga) || { quantity: trade.quantity, price: trade.price };
    }
    let saga = trade.marketSaga;
    const record = getEscrowRecord(trade.orderID);
    if (!saga) {
      const remote = await fetchOrderById(trade.orderID);
      const order = getOwnerOrderResponseOrder(remote);
      const open = Number(order && order.vol_remaining), minVolume = normalizePositiveInteger(order && order.min_volume, 1);
      if (!remote || remote.state !== "open" || !normalizeBoolean(order.bid) ||
          Number(order.station_id) !== trade.stationID || Number(order.type_id) !== trade.typeID ||
          roundIsk(order.price) !== trade.price || open < trade.quantity ||
          (trade.quantity < minVolume && !(open < minVolume && trade.quantity >= open))) {
        throw new Error("TRADING_QUOTE_CHANGED");
      }
      if (String(remote.source || order.source || "") !== "player" || !record ||
          getEscrowType(record) !== "buy" || !normalizePositiveInteger(record.ownerId, 0)) {
        throw new Error("TRADING_SOURCE_UNSUPPORTED");
      }
      if (record.pendingFill || hasPendingMarketFillSagaForOrder(trade.orderID)) throw new Error("TRADING_SELLER_BUSY");
      saga = buildFactionBidSaleSaga(trade, order, record);
    } else if (!record) {
      // The bid left the book after the fill committed: nothing is left to run.
      if (saga.fillResponse) return committedFactionFill(saga);
      throw new Error("TRADING_FILL_UNCOMMITTED");
    }
    try {
      persistPlayerBuyFillSaga(record, saga);
      const result = await executePlayerBuyFillSaga(record, saga, getMarketTypeLabel(trade.typeID));
      if (result.compensated) throw new Error("TRADING_PURCHASE_REJECTED");
      const committed = committedFactionFill(saga);
      if (!committed) throw new Error("TRADING_FILL_UNCOMMITTED");
      const buyerOwner = record.isCorp
        ? { isCorp: true, id: normalizePositiveInteger(record.walletOwnerId, 0), accountKey: record.accountKey }
        : { isCorp: false, id: Number(record.ownerId), accountKey: null };
      try {
        notifyBuyerDelivery(saga.buyerCharacterID, result.buyerChanges);
        await recordTrade(trade.typeID, committed.price, committed.quantity);
        await recordMarketTransactionForWalletOwner(buyerOwner, { typeID: trade.typeID, quantity: committed.quantity,
          price: committed.price, stationID: trade.stationID, buyerID: buyerOwner.id, sellerID: trade.corporationID,
          clientID: trade.corporationID, journalRefID: -1 });
      } catch (error) {
        log.warn(`[MarketProxy] Faction bid sale ${saga.operationKey} committed; buyer notice failed: ${error.message}`);
      }
      return committed;
    } catch (error) {
      // A definitive daemon refusal compensates in place; the sale never committed, so the
      // reserved goods may return.
      if (saga.status === "compensating" && error.message !== "TRADING_PURCHASE_REJECTED") {
        throw new Error("TRADING_PURCHASE_REJECTED");
      }
      throw error;
    }
  }

  return {
    skipsBidForSeller,
    createSellPlacementBatch,
    logMultiSellTiming,
    timedStep,
    timedStepSync,
    loadSellPlacementOpenOrders,
    finishSellPlacementBatch,
    isMarketOrderForeignToEscrow,
    seedBuyBidRefusal,
    creditSeedBuyProceeds,
    refuseSeedBuyFillSaga,
    settleSeedBuyOrphanSaga,
    logRefusedFactionBid,
    notifySellRefusedByFactionBid,
    factionSaleCosts,
    factionFillTerms,
    assertFactionFillCommitted,
    executeFactionPurchase,
    executeFactionBidSale,
    markWalletOutcomeUnknown,
    runMarketWalletCommand,
    requireDurableWalletStep,
    requireWholeFill,
    requireNoWaitingDeal,
    undoMarketFillOrQueue,
    abandonMarketPlacement,
    isClearOrderRefusal,
    isOrderAwaitingPlacement,
    isPlacementSaga,
    keepMarketPlacementOrQueue,
    logUnconfirmedStructureShare,
    openMarketPlacement,
    payMarketPlacement,
    placementLeg,
    queueMarketPlacement,
    runMarketPlacementJob,
  };
}

module.exports = { createMarketAddOns, isPlayerBid, sellToNpcBidsOnly };
