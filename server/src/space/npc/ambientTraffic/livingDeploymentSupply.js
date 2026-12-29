"use strict";

const path = require("path");
const { simNow } = require(path.join(__dirname, "./livingSimClock"));
const { createDeploymentFitResolver } = require(path.join(__dirname, "./livingDeploymentFits"));
const { normalizeItems } = require(path.join(__dirname, "./livingDeploymentStock"));
const condition = require(path.join(__dirname, "./livingDeploymentCondition"));
const optionalDrones = require("../../../_secondary/deploymentDroneShortage");
const legacyMining = require("../../../_secondary/deploymentLegacyMiningFit").createLegacyMiningFit();

const { isPending } = require("../../../_secondary/persistencePending");
function createDeploymentSupply({ getLedger, npcData, getReserveDepth, markActorDirty, getSkillTier, requestSupply,
  skipAtGenesis = () => false, resolveFit: providedFitResolver, haulerMix, trace = null,
  replacementRequests = () => [], getActor = () => null, onReplacementIssue = () => {}, startingDeepCore = null }) {
  trace ||= require("../../../_secondary/logisticsTrace").createLogisticsTrace({
    write: line => require("../../../utils/logger").info(line),
    itemName: typeID => require("../../../services/inventory/itemTypeRegistry").resolveItemByTypeID(typeID)?.name || typeID,
  });
  const resolveFit = providedFitResolver || createDeploymentFitResolver(npcData);
  const handout = require("../../../_secondary/replacementHandout");
  const employer = require("./factionProductionOwners").getEmployer;
  let requestRows, requestIndex;
  let initializing = false;
  function inTurn(actor, details) {
    const requests = replacementRequests();
    if (requests !== requestRows) {
      requestRows = requests;
      requestIndex = handout.indexRequests(requests, employer);
    }
    return handout.mayDraw(requestIndex, actor, details, { actor: getActor, ledger: getLedger(), employer });
  }
  const fitRecovery = require("../../../_secondary/pilotFitRecovery").createPilotFitRecovery({ getLedger, resolveFit, markActorDirty, getReserveDepth });
  function normalizeSurvivors(items) {
    const totals = new Map();
    for (const item of Array.isArray(items) ? items : []) {
      const typeID = Number(item && item.typeID);
      const quantity = Number(item && item.quantity);
      if (!Number.isSafeInteger(typeID) || typeID <= 0 ||
          !Number.isSafeInteger(quantity) || quantity <= 0) continue;
      totals.set(typeID, (totals.get(typeID) || 0) + quantity);
    }
    return [...totals].sort((left, right) => left[0] - right[0])
      .map(([typeID, quantity]) => ({ typeID, quantity }));
  }
  function describeReturn(actor) {
    const token = String(actor && actor.stockReservationID || "");
    const corporationID = Number(actor && actor.corporationID);
    if (!token || !(corporationID > 0)) {
      return { success: false, errorMsg: "DEPLOYMENT_RETURN_IDENTITY_REQUIRED" };
    }
    const issue = getLedger().deployments.getIssue(corporationID, token);
    if (!issue || !["issued", "returned", "lost"].includes(String(issue.status || ""))) {
      return { success: false, errorMsg: "DEPLOYMENT_ISSUED_FIT_REQUIRED" };
    }
    if (String(issue.actorID || "") !== String(actor.actorID || "") ||
        Number(issue.shipTypeID) !== Number(actor.shipTypeID)) {
      return { success: false, errorMsg: "DEPLOYMENT_RETURN_CUSTODY_MISMATCH" };
    }
    const issuedItems = normalizeSurvivors(issue.items);
    // The ledger already settled this issue as lost: an in-space loss wrote the
    // ledger and the process stopped before the retirement record or the actor was
    // saved. The loss is confirmed by the fenced ledger row, so it is reported as
    // one, and nothing is left to return.
    if (issue.status === "lost") {
      return {
        success: true,
        corporationID,
        token,
        actorID: String(actor.actorID || ""),
        shipTypeID: Number(issue.shipTypeID),
        stationID: Number(issue.stationID),
        issuedItems,
        survivingItems: [],
        missingItems: issuedItems,
        status: "confirmed_lost",
        receipt: issue.lossSettlement || null,
      };
    }
    const survivingItems = issue.status === "returned" && issue.returnSettlement
      ? normalizeSurvivors(issue.returnSettlement.items)
      : actor.shipEquipment
        ? normalizeSurvivors(condition.remainingItems(actor))
        : issuedItems;
    const issuedByType = new Map(issuedItems.map(item => [item.typeID, item.quantity]));
    if (!survivingItems.every(item => issuedByType.has(item.typeID) &&
        item.quantity <= issuedByType.get(item.typeID))) {
      return { success: false, errorMsg: "DEPLOYMENT_RETURN_ITEMS_EXCEED_ISSUE" };
    }
    if (!survivingItems.some(item =>
      item.typeID === Number(issue.shipTypeID) && item.quantity === 1)) {
      return { success: false, errorMsg: "DEPLOYMENT_RETURNED_HULL_REQUIRED" };
    }
    const missingItems = issuedItems.map(item => ({
      typeID: item.typeID,
      quantity: item.quantity -
        Number(survivingItems.find(survivor => survivor.typeID === item.typeID)?.quantity || 0),
    })).filter(item => item.quantity > 0);
    return {
      success: true,
      corporationID,
      token,
      actorID: String(actor.actorID || ""),
      shipTypeID: Number(issue.shipTypeID),
      stationID: Number(issue.stationID),
      issuedItems,
      survivingItems,
      missingItems,
      status: String(issue.status),
      receipt: issue.returnSettlement || null,
    };
  }
  function returnHeldFit(actor, retirement, nowMs = simNow()) {
    const held = describeReturn(actor);
    if (!held.success || held.status === "returned" || held.status === "confirmed_lost") return held;
    let result;
    try {
      result = getLedger().deployments.returnFit({
        corporationID: held.corporationID,
        token: held.token,
        actorID: held.actorID,
        stationID: held.stationID,
        remainingItems: held.survivingItems,
        operationID: String(retirement && retirement.operationID || ""),
        allocationRevision: Number(retirement && retirement.allocationRevision) || 0,
        flightID: String(retirement && retirement.outgoingFlightID || actor.flightID || ""),
        nowMs,
      });
    } catch (error) {
      // b31 P3b F6 (R18): keep the pending flag. A pending fence is committed-in-cache (or refused before staging), not a
      // failed return; callers that rebuild an Error from errorMsg used to turn it into a counted failure + WARN.
      result = { success: false, pending: isPending(error), errorMsg: error && error.message || "DEPLOYMENT_RETURN_FAILED" };
    }
    return result && result.success
      ? { ...held, status: "returned", receipt: result.receipt || null }
      : { ...held, success: false, pending: result?.pending === true,
        errorMsg: result && result.errorMsg || "DEPLOYMENT_RETURN_FAILED" };
  }
  function selectedActor(actor, shipTypeID) {
    if (Number(actor.shipTypeID) === Number(shipTypeID)) return actor;
    if (Number(actor.primaryShipTypeID) !== Number(shipTypeID)) return null;
    return {
      ...actor, shipTypeID, profileID: actor.primaryProfileID,
      doctrineID: actor.primaryDoctrineID, equipmentBand: actor.primaryEquipmentBand,
      droneBay: actor.primaryDroneBay,
    };
  }
  // The operation a draw would issue: the fit, where, under which token. Shared by
  // the ordinary draw and by a fetch trip, which reserves now and issues on boarding.
  function prepareDraw(actor, shipTypeID, options = {}) {
    const candidate = selectedActor(actor, shipTypeID);
    const fit = candidate && resolveFit(candidate);
    const stationID = Number(options.stationID || actor.stockLocationStationID || actor.homeStationID);
    if (!fit || stationID <= 0) return null;
    const skillTier = getSkillTier(candidate.doctrineID);
    const taxonomy = require(path.join(__dirname, "../governance/roleTaxonomy"));
    if (taxonomy.skillTierRank(actor.skillTier) < taxonomy.skillTierRank(skillTier)) return null;
    let token = `${actor.actorID}:${Number(actor.stockGeneration || 0)}:${candidate.doctrineID}`;
    // A world rebuilt beside an old ledger reuses actor numbers, so a pilot can meet
    // the `lost` record of a ship that an earlier pilot with its number lost. That
    // record can never be issued again, and the pilot would wait for ever however
    // much stock arrived. It starts the next generation, as a loss does; the fit
    // still has to be reserved from stock, so nothing is granted by this.
    let previous = getLedger().deployments.getIssue(Number(actor.corporationID), token);
    // The same holds for a record that was settled any other way without the pilot
    // flying it: returned to the pool (an orphaned fit) or cancelled (a fetch trip
    // that did not happen). A settled token cannot be reserved again.
    let advanced = false;
    while (previous && ["lost", "returned", "cancelled"].includes(previous.status) && actor.stockReservationID !== token) {
      actor.stockGeneration = Number(actor.stockGeneration || 0) + 1;
      token = `${actor.actorID}:${Number(actor.stockGeneration)}:${candidate.doctrineID}`;
      advanced = true;
      previous = getLedger().deployments.getIssue(Number(actor.corporationID), token);
    }
    if (advanced) markActorDirty(actor);
    const droneBay = candidate.droneBay || [];
    const items = ["reserved", "issued"].includes(previous?.status) &&
      previous.actorID === actor.actorID && Number(previous.shipTypeID) === Number(shipTypeID) &&
      optionalDrones.matches(droneBay, fit.items, previous.items) ? previous.items : fit.items;
    return { token, stationID, droneBay, details: {
      corporationID: Number(actor.corporationID), stationID, token,
      actorID: actor.actorID, shipTypeID: Number(shipTypeID), items,
      nowMs: options.nowMs, skillTier,
      // A pilot fetching a fit from another station of its faction: the faction
      // authorizes that station, not the pilot's employer.
      ...(options.factionStation === true ? { factionStation: true } : {}),
    } };
  }
  function draw(actor, shipTypeID, options = {}) {
    const prepared = prepareDraw(actor, shipTypeID, options);
    if (!prepared) return "refused";
    const { token, stationID, details } = prepared;
    const stock = getLedger().deployments;
    if (!inTurn(actor, details)) return "refused";
    const reserved = optionalDrones.reserve(stock, prepared);
    if (!reserved.success || !stock.issue(details).success) {
      // A reserved primary whose issue write was refused belongs to replay.
      // Do not strand that reservation by issuing a second lore fit instead.
      if (reserved.success && actor.loreFleetRevision === 1) return "refused";
      // A wing tackler whose scram fit is not in stock flies its rung's fit
      // rather than holding the wing at home (livingTacklerStock.js).
      if (options.tacklerDegraded === true) return "refused";
      const tackler = require("./livingTacklerStock");
      const before = tackler.degrade(actor);
      if (!before) return "refused";
      let result = "refused";
      try {
        result = draw(actor, actor.loreFleetRevision === 1 ? actor.shipTypeID : shipTypeID,
          { ...options, tacklerDegraded: true });
      } finally {
        if (result === "drawn") markActorDirty(actor);
        else tackler.restore(actor, before);
      }
      return result;
    }
    const newIssue = actor.stockDrawn !== true || actor.stockReservationID !== token;
    if (actor.stockReservationID !== token) {
      actor.shipCondition = null;
      actor.shipEquipment = null;
      actor.remainingDroneBay = optionalDrones.remainingBay(prepared.droneBay, details.items);
      actor.launchedDroneTypes = {};
    }
    actor.stockReservationID = token;
    actor.stockBaseStationID = stationID;
    actor.stockDrawn = true;
    actor.awaitingStockShipTypeID = 0;
    markActorDirty(actor);
    if (newIssue && actor.role === "hauler" && actor.haulerMixVersion === 1)
      trace.hull(actor, stationID, token, shipTypeID, haulerMix?.smallDoctrine(actor)?.shipTypeID);
    // Genesis/recovery batches and fetch waves commit after this call returns.
    // Their demand settlement is recovered from committed custody by the economy.
    if (!initializing && options.factionStation !== true) onReplacementIssue(actor, details);
    return "drawn";
  }
  // A trip's first half: hold the complete fit at the station the pilot is going to,
  // so nobody else can claim it. Nothing is issued and the pilot is unchanged. A
  // replay of the same reservation answers the same.
  function reserveFit(actor, shipTypeID, options = {}) {
    const prepared = prepareDraw(actor, shipTypeID, options);
    if (!prepared) return { status: "refused" };
    if (!inTurn(actor, prepared.details)) return { status: "refused" };
    const result = optionalDrones.reserve(getLedger().deployments, prepared);
    return result && result.success ? { status: "reserved", token: prepared.token } : { status: "refused" };
  }
  // The reservation an earlier run left for this pilot's next ship, if any.
  function reservedFit(actor, shipTypeID) {
    const prepared = prepareDraw(actor, shipTypeID, {});
    if (!prepared) return null;
    const operation = getLedger().deployments.getIssue(Number(actor.corporationID), prepared.token);
    return operation && operation.status === "reserved"
      ? { corporationID: Number(actor.corporationID), token: prepared.token, stationID: Number(operation.stationID) }
      : null;
  }
  // A trip that will not happen gives the fit back where it was held.
  function cancelFit(actor, held, nowMs) {
    const result = getLedger().deployments.cancel({ corporationID: Number(held.corporationID), token: held.token,
      stationID: Number(held.stationID), actorID: actor.actorID, nowMs });
    return Boolean(result && result.success);
  }
  // The world grant and the first draw for every pilot, under one fence. Both
  // loops below are per-actor, and each of their operations used to flush the
  // whole stock table on its own -- 14,330 flushes and 223 seconds of blocked
  // main thread on a 5,000 pilot world. Nothing here hands a token to another
  // subsystem before it returns, which is the condition batch() is sound under.
  function initialize(state, nowMs) {
    const ledger = getLedger();
    ledger.factionAccess?.configure(state);
    ledger.factionResources?.importDeployments();
    const actorFields = ["stockReservationID", "stockBaseStationID", "stockDrawn", "awaitingStockShipTypeID",
      "shipCondition", "shipEquipment", "remainingDroneBay", "launchedDroneTypes", "stockGeneration",
      "stockLocationStationID", "stockFitRecovery",
      ...require("../governance/actorLoadout").DOCTRINE_FIELDS,
      ...require("../governance/actorLoadout").PRIMARY_SHADOW_FIELDS.map(([field]) => field), "logisticsProfile"];
    const before = Object.values(state.actors || {}).map(actor => [actor,
      Object.fromEntries(actorFields.map(field => [field, { present: Object.hasOwn(actor, field), value: actor[field] }]))]);
    const run = () => ledger.deployments.batch(() => {
      initializing = true;
      try { return grantAndDraw(state, nowMs); } finally { initializing = false; }
    });
    let result;
    try {
      result = ledger.factionResources ? ledger.factionResources.transaction(run) : run();
    } catch (error) {
      // A failed ledger commit cannot leave a pilot's in-memory departure flag
      // pointing at a custody token that never became durable.
      for (const [actor, fields] of before) {
        for (const [field, prior] of Object.entries(fields)) {
          if (prior.present) actor[field] = prior.value;
          else delete actor[field];
        }
        markActorDirty(actor);
      }
      throw error;
    }
    // Only once the hulls it granted are committed. Marked inside the batch, a
    // failed commit would leave a world that believes it has already been
    // supplied and never grants again.
    getLedger().markGenesisComplete(nowMs);
    return result;
  }
  // Every actor number the ledger has ever credited a genesis grant for, under any
  // corporation: the frozen world plan plus the recorded genesis custody.
  function grantedActorIDs(frozenPlan, history) {
    const ids = new Set();
    const note = token => {
      const match = /^(?:pilot-)?genesis:(.+)$/.exec(String(token || ""));
      if (match) ids.add(match[1]);
    };
    for (const grant of (frozenPlan && frozenPlan.grants) || []) note(grant.token);
    for (const [actorID, record] of history) {
      if (record.grants.length) ids.add(actorID);
      for (const operation of record.operations) {
        if (operation.authority === "living-universe-fit-recovery") ids.add(actorID);
        if (operation.authority === "living-universe-genesis") {
          note(operation.token);
          if (operation.actorID) ids.add(String(operation.actorID));
        }
      }
    }
    return ids;
  }
  function grantAndDraw(state, nowMs) {
    const ledger = getLedger();
    const actors = Object.values(state.actors || {}).filter(actor => Number(actor.corporationID) > 0 &&
      !actor.haulerMoveupIntent && !skipAtGenesis(actor));
    const migrating = ledger.isGenesisComplete();
    // A frozen historical plan still replays its original token after a crash.
    // Worlds without one already have their own station-local inventory; neither
    // today's shared balance nor an old actor's held ship proves an unspent grant.
    const frozenPlan = ledger.deployments.genesis(() => []);
    // A world built after the ledger's genesis is a new population on a ledger
    // that has already granted goods. `migrating` alone would skip every one of
    // its pilots, including a pilot no grant was ever made for. Entitlement stays
    // "once per actor number": a pilot any corporation was ever granted for is
    // not granted again, whichever corporation employs it now, and neither is a
    // pilot that already holds an issued ship or a reshape's replacement (flagged
    // ineligible). This can move a skipped pilot to granted but can never grant twice.
    const worldIsNewerThanLedger = migrating &&
      Number(state.createdAtMs) > Number(frozenPlan && frozenPlan.atMs || 0);
    const recoveryHistory = migrating ? fitRecovery.readHistory(state, frozenPlan) : null;
    // A retained growth flag is not another entitlement after an employer move.
    const everGranted = migrating ? grantedActorIDs(frozenPlan, recoveryHistory) : null;
    // The first population has never drawn from this ledger. Each validated
    // pilot owns a durable grant token and complete manifest; the first draw
    // spends one copy, leaving the configured number of spare fits at home.
    // Existing pilots keep the stock already at their stations. A later
    // replacement minted by redistribution does not add goods; only capacity
    // growth marked at population reconciliation receives this one-time grant.
    let granted = 0;
    const genesisActors = new Set();
    for (const actor of actors) {
      // A destruction receipt owns this identity until replay releases its
      // fence. Defer entitlement replay as well as new stock draws; a saved
      // growth flag must not introduce goods while loss custody is pending.
      if (actor.pendingIceDestruction) continue;
      if (!migrating || (actor.stockGrantEligible === true && !everGranted.has(String(actor.actorID))) ||
          (everGranted && actor.stockGrantEligible === undefined && !actor.stockReservationID &&
           worldIsNewerThanLedger && !everGranted.has(String(actor.actorID)))) {
        const initialEntitlement = migrating ? fitRecovery.classifyPilot(
          { ...actor, stockGrantEligible: true }, recoveryHistory.get(String(actor.actorID)),
        ) : null;
        if (migrating && (actor.stockFitRecovery || initialEntitlement.classification !== "our-error-genesis")) continue;
        const token = `pilot-genesis:${actor.actorID}`;
        // A grant records what was issued at that time, not what the pilot
        // happens to fly (or the reserve setting) on a later initialization.
        // Fence the historical operation before trusting it after a retry.
        const prior = ledger.deployments.getIssue(actor.corporationID, token, { fence: true });
        if (prior) {
          if (prior.status !== "credited" || prior.actorID !== actor.actorID ||
              prior.authority !== "living-universe-genesis") throw new Error("PILOT_GENESIS_GRANT_COLLISION");
          if (!migrating) granted++;
          genesisActors.add(actor.actorID);
          continue;
        }
        // #287 keeps the existing small starter entitlement. A larger hauler
        // must be drawn from finite stock; selection is never another grant.
        const starter = haulerMix ? haulerMix.genesisActor(actor) : actor;
        const fit = resolveFit(starter);
        if (!fit || !(Number(actor.homeStationID) > 0)) continue;
        // 101 FA-1: a home removed from world data, or no longer an authorized base of the faction, must not
        // roll back the whole genesis. Skip this one pilot, name it once; the others are still granted.
        if (employer(actor.corporationID) && ledger.factionResources?.canCreditAt &&
            !ledger.factionResources.canCreditAt(actor.corporationID, actor.homeStationID)) {
          require("../../../utils/logger").warn(`[LivingEconomy] Starting hull grant: pilot ${actor.actorID} ` +
            `skipped, its home station ${actor.homeStationID} is not an authorized base of the faction ` +
            `(removed from world data?); the other pilots are still granted.`);
          continue;
        }
        const heldItems = initialEntitlement?.heldItems || [];
        if (heldItems.length && JSON.stringify(normalizeItems(heldItems)) !== JSON.stringify(fit.items)) continue;
        const held = new Map(heldItems.map(item => [item.typeID, item.quantity]));
        const quantity = require("../../../_secondary/pilotFitRecovery").copiesPerPilot(getReserveDepth());
        // At reserve depth 0 a pilot that already holds its complete ship is owed nothing;
        // an empty grant would be refused and roll back the whole step (skipped, as in recovery).
        const items = fit.items.map(item => ({ ...item, quantity: item.quantity * quantity - Number(held.get(item.typeID) || 0) }))
          .filter(item => item.quantity > 0);
        if (!items.length) continue;
        const grantResult = ledger.deployments.credit({
          corporationID: Number(actor.corporationID), stationID: Number(actor.homeStationID),
          token, actorID: actor.actorID,
          shipTypeID: Number(starter.shipTypeID), nowMs, kind: "genesis",
          authority: "living-universe-genesis", reason: "pilot initial issue and complete spare fits",
          items,
          ...(initialEntitlement ? { fitRecovery: {
            revision: 1, worldCreatedAtMs: Number(state.createdAtMs),
            classification: initialEntitlement.classification, doctrineID: actor.doctrineID, copies: quantity,
            entitlementItems: fit.items.map(item => ({ ...item, quantity: item.quantity * quantity })),
            heldItems, evidence: initialEntitlement.evidence,
          } } : {}),
        });
        if (!grantResult.success) throw new Error(grantResult.errorMsg || "PILOT_GENESIS_GRANT_FAILED");
        if (initialEntitlement && actor.stockDrawn !== true) {
          actor.stockLocationStationID = Number(actor.homeStationID);
          markActorDirty(actor);
        }
        if (!grantResult.replayed) granted++;
        genesisActors.add(actor.actorID);
      }
    }
    const kits = require("../../../_secondary/multiRoleMiningKits").grantMiningKits({
      state, actors, ledger, resolveFit, nowMs, genesisActors });
    // #252 owner, 4 October: one free tier barge per existing above-entry pilot
    // in the wrong hull, receipted like the sets above. Hulks are kept until loss.
    // A new world's pilots
    // already fly their barge, so this is a no-op there.
    const barges = require("../../../_secondary/multiRoleMiningBarges").grantMiningBarges({
      state, actors, ledger, resolveFit, nowMs, genesisActors,
      retainedShipTypeIDs: actors.some(actor => actor.role === "miner" && actor.miningFits?.ore)
        ? require("../governance/multiRoleMiningDoctrineCatalog").retainedMiningHullTypeIDs() : [],
      entryShipTypeID: actors.some(actor => actor.role === "miner" && actor.miningFits?.ore)
        ? require("../governance/multiRoleMiningDoctrineCatalog").getMiningFits("entry")?.ore?.shipTypeID : 0 });
    const recovery = migrating ? fitRecovery.reconcile(state, nowMs, frozenPlan, recoveryHistory) : { recovered: 0, itemsGranted: 0 };
    let issued = 0;
    // A pilot can claim a drawn hull (stockDrawn, a reservation token) that the ledger has no record of, e.g. after
    // a save conversion dropped the issued rows. Nothing else notices: the pilot is skipped below as already supplied,
    // and the departure check (checkDeparture) then refuses it for ever, so the pilot never leaves its station. Such a
    // claim is cleared once here so the ordinary draw below issues the fit again from station stock under the same token.
    // Only while the ledger holds custody rows at all: an empty or unreadable ledger must never clear every pilot.
    const custodyRows = actors.length ? ledger.factionResources?.listCustody?.() || [] : [];
    let ghostClaimsCleared = 0;
    for (const actor of actors) {
      if (actor.retirementOperationID || actor.pendingIceDestruction || actor.capsuleerRecovery) continue;
      if (!(custodyRows.length > 0) || actor.stockDrawn !== true || !actor.stockReservationID || actor.fetch) continue;
      if (ledger.deployments.getIssue(Number(actor.corporationID), actor.stockReservationID)) continue;
      actor.stockDrawn = false;
      actor.stockReservationID = null;
      actor.shipCondition = null;
      actor.shipEquipment = null;
      ghostClaimsCleared++;
    }
    if (ghostClaimsCleared > 0) {
      require("../../../utils/logger").warn(`[LivingEconomy] ${ghostClaimsCleared} pilot(s) claimed a hull the corporation ` +
        `ledger has no record of; their claim is cleared and the fit is issued again from station stock.`);
    }
    const collided = [];
    for (const actor of actors) {
      // Retirement owns this actor's deployment custody until the outgoing
      // identity is released. In particular, do not replace a confirmed-lost
      // retiring hull on restart; only the later replacement identity may draw.
      if (actor.retirementOperationID) continue;
      if (actor.pendingIceDestruction || actor.capsuleerRecovery) continue;
      // On its way to a ship at another station, or home with it: the trip ends that itself (livingShipFetch).
      if (actor.fetch) continue;
      if (actor.stockReservationID && (actor.stockFitRecovery?.status !== "corrected" || actor.stockDrawn === true)) continue;
      actor.stockDrawn = false;
      let supplied = false;
      try {
        supplied = draw(actor, actor.shipTypeID, { nowMs }) === "drawn" ||
          Boolean(haulerMix?.drawFallback(actor, draw, { nowMs }));
      } catch (error) {
        // A ship an earlier run set aside for this pilot has the token of this draw, but lies at another station or has
        // another item list. The ledger refuses that before it changes anything, and one such pilot stopped the whole
        // start. It waits: the first fetch wave gives the old ship back (livingShipFetch recover). The others start.
        if (error?.message !== "FACTION_TOKEN_COLLISION") throw error;
        collided.push(actor.actorID);
      }
      if (supplied) issued++;
      else actor.awaitingStockShipTypeID = actor.shipTypeID;
      markActorDirty(actor);
    }
    if (collided.length) {
      require("../../../utils/logger").warn(`[LivingEconomy] ${collided.length} pilot(s) wait: the ship an earlier run set aside ` +
        `for them is not the one they would get now, and goes back first (${collided.slice(0, 5).join(", ")}).`);
    }
    const waiting = actors.filter(actor => actor.awaitingStockShipTypeID);
    const firstHullDeficits = waiting.filter(actor => awaitingKind(actor) === "firstHull").length;
    const ammo = ledger.factionResources?.startingAmmoOnce
      ? require("../../../_secondary/factionStartingAmmo").createFactionStartingAmmo({
        resources: ledger.factionResources, resolveFit,
      }).initialize(actors, Number(getReserveDepth()), nowMs)
      : {};
    // b30.4 M2: one deep-core strip miner per faction (marker row); wired from the runtime, never imported here.
    const deepCore = startingDeepCore && ledger.factionResources?.startingDeepCoreOnce
      ? startingDeepCore({ resources: ledger.factionResources, resolveFit, actors, nowMs, migrating })
      : {};
    if (deepCore.deepCoreGranted > 0) {
      require("../../../utils/logger").info(`[LivingEconomy] Deep-core strip miner grant: ` +
        `${deepCore.deepCoreQuantity || 5} modules for each of ${deepCore.deepCoreGranted} factions (one time)`);
    }
    if (deepCore.deepCoreBpoGranted > 0) {
      require("../../../utils/logger").info(`[LivingEconomy] Deep Core Mining Laser I blueprint grant: ` +
        `1 original for each of ${deepCore.deepCoreBpoGranted} factions (one time)`);
    }
    // MINING-REACH r2: a failed 12109 original leaves the faction without its invention start.
    // One summary line per grant run so a boot log names the loss without one line per faction.
    if (deepCore.deepCoreBpoFailures > 0) {
      require("../../../utils/logger").warn(`[LivingEconomy] Deep Core Mining Laser I blueprint grant failed for ` +
        `${deepCore.deepCoreBpoFailures} factions (retried at the next boot)`);
    }
    const salvagePolicy = require("../../../_secondary/factionStartingSalvage");
    const salvage = ledger.factionResources?.startingSalvageOnce
      ? salvagePolicy.createFactionStartingSalvage({ resources: ledger.factionResources,
        listTypes: () => require("../../../services/inventory/itemTypeRegistry").listItemTypes(),
        workplaces: pilots => salvagePolicy.manufacturerWorkplaces(pilots, {
          owners: require("./factionProductionOwners"), world: require("../../worldData"),
          selectedFactories: () => require("./livingPirateIndustryStations")
            .createPirateIndustryStations({ world: require("../../worldData") }).list(),
        }),
      }).initialize(actors, nowMs, migrating ? "existing-world" : "creation") : {};
    return { granted, ...kits, ...barges, ...recovery, ...ammo, ...deepCore, ...salvage, issued, deficits: waiting.length, firstHullDeficits,
      replacementDeficits: waiting.length - firstHullDeficits, rows: actors.length };
  }
  // Why a pilot is waiting: it never lost a ship, or it lost one. A lost ship is
  // counted in losses; `stockGeneration` also advances past returned or
  // cancelled records (101 IND-W2), so it is not evidence of a loss.
  function awaitingKind(actor) {
    return Number(actor && actor.losses || 0) > 0 ||
      Number(actor && actor.replacementCount || 0) > 0 ? "replacement" : "firstHull";
  }
  function lose(actor, nowMs, settlement = {}) {
    let receipt = null;
    if (actor.stockReservationID) {
      const result = getLedger().deployments.lose({
        corporationID: Number(actor.corporationID), token: actor.stockReservationID,
        actorID: actor.actorID,
        operationID: settlement.operationID,
        allocationRevision: settlement.allocationRevision,
        flightID: settlement.flightID || actor.flightID,
        nowMs,
      });
      if (!result.success) throw new Error(result.errorMsg);
      receipt = result.receipt || null;
    }
    actor.stockDrawn = false;
    actor.stockReservationID = null;
    actor.stockGeneration = Number(actor.stockGeneration || 0) + 1;
    actor.shipCondition = null;
    actor.stockLocationStationID = actor.homeStationID;
    markActorDirty(actor);
    return receipt;
  }
  function checkDeparture(actors, fitResolver) {
    return actors.every(actor => {
      if (actor.stockDrawn !== true || !actor.stockReservationID) return false;
      const issued = getLedger().deployments.getIssue(actor.corporationID, actor.stockReservationID);
      const fit = fitResolver(actor);
      return issued?.status === "issued" && issued.actorID === actor.actorID &&
        Number(issued.shipTypeID) === Number(actor.shipTypeID) && fit &&
        (optionalDrones.matches(actor.droneBay, fit.items, issued.items) ||
          // b30.4 grace: a hull issued with the pre-deep-core mining modules may still depart.
          legacyMining(fit.items, issued.items,
            (full, held) => optionalDrones.matches(actor.droneBay, full, held)));
    });
  }
  // b31 P3b F8 (R19): the departure check is a DECIDING reader of the issue rows. While the stock ledger owes a fence, an
  // un-saved issue must not decide a spawn, and a pending must never read as 'no hull' (that grounds pilots).
  //  - canDepart (boolean, the unmigrated callers): while owed it takes class S - one synchronous fence, then the same read as
  //    before; a fence that itself stays pending falls back to reading the cache (today's behaviour), never to false.
  //  - departureState: 'wait' when the ledger refuses the read (owed, nothing read); the spawn gate maps it to a transient refusal.
  function settleOwed() {
    try { getLedger().stockOwedSettle?.("stock.deployment"); }
    catch (error) { if (!isPending(error)) throw error; }
  }
  // H-1: the gate every tri-state reader uses - bounded (never a full fence): see ledger.stockDepartureGate.
  function departureGate() {
    const ledger = getLedger();
    (ledger.stockDepartureGate || ledger.stockOwedGate)?.call(ledger, "stock.deployment");
  }
  function departureState(actors, fits = resolveFit) {
    try { departureGate(); }
    catch (error) { if (isPending(error)) { getLedger().noteCustody?.("departureWaits"); return "wait"; } throw error; }
    return checkDeparture(actors, fits) ? "yes" : "no";
  }
  // H-1 (R32): the migrated deciders. 'wait' = a staged stock mark is owed (retry next pass; never 'no hull', never 'yes').
  // EVEJS_STOCK_DEPARTURE_WAIT=0 -> today's canDepart everywhere (yes/no only).
  function departureWaitEnabled() { return process.env.EVEJS_STOCK_DEPARTURE_WAIT !== "0"; }
  function departureNow(actors) {
    if (!departureWaitEnabled()) return canDepart(actors) ? "yes" : "no";
    return departureState(actors);
  }
  // H-1 readers (Monitor / census / status text): the cache read only, no gate and no settle (the 'passive half').
  function departureCached(actors) { return checkDeparture(actors, resolveFit); }
  function canDepart(actors) { settleOwed(); return checkDeparture(actors, resolveFit); }
  function recover(actor, stationID, nowMs) {
    if (!actor.shipEquipment || !actor.stockReservationID) return true;
    if (!(stationID > 0)) return false;
    const needsRepair = condition.damaged(actor);
    const repairBase = Number(actor.homeStationCorporationID) > 0 &&
      Number(actor.homeStationID) === Number(stationID);
    if (needsRepair && repairBase) {
      // A supported home base provides repair service, including an explicitly
      // hosted base. Visiting a route endpoint does not make it a repair base.
      actor.repairReadyAtMs ||= nowMs + 300_000;
      if (nowMs < actor.repairReadyAtMs) return false;
    }
    const stock = getLedger().deployments;
    const remainingItems = normalizeSurvivors(condition.remainingItems(actor));
    const issued = stock.getIssue(actor.corporationID, actor.stockReservationID);
    const rearmToken = `rearm:${actor.stockReservationID}:${actor.shipEquipment.snapshotID}`;
    const replayedRearm = issued?.recoveries?.[actor.shipEquipment.snapshotID] ||
      stock.getIssue(actor.corporationID, rearmToken)?.status === "consumed";
    const drawsStock = issued?.items?.some(item => item.quantity >
      Number(remainingItems.find(held => held.typeID === item.typeID)?.quantity || 0));
    if (!actor.shipEquipment.rearmed && drawsStock && !replayedRearm &&
        !inTurn(actor, { token: rearmToken, stationID, shipTypeID: actor.shipTypeID })) return false;
    const result = actor.shipEquipment.rearmed ? { success: true } : stock.rearm({
      corporationID: Number(actor.corporationID), token: actor.stockReservationID,
      stationID, snapshotID: actor.shipEquipment.snapshotID,
      remainingItems, nowMs,
    });
    if (!result.success) {
      requestSupply(actor, actor.shipEquipment.snapshotID, stationID, nowMs);
      return false;
    }
    if (needsRepair && !repairBase) {
      // A rearmed survivor may travel home, carrying its damage. Keeping it
      // docked at a station without repair support would strand it there.
      const fit = resolveFit(actor);
      if (!fit) return false;
      actor.shipEquipment.charges = (fit.chargeBindings || []).map(binding => ({
        flagID: binding.moduleFlagID, typeID: binding.chargeTypeID,
        quantity: binding.quantityPerModule,
      }));
      actor.shipEquipment.rearmed = true;
      actor.remainingDroneBay = optionalDrones.remainingBay(actor.droneBay, issued?.items);
      markActorDirty(actor);
      return true;
    }
    actor.shipCondition = null;
    actor.shipEquipment = null;
    actor.remainingDroneBay = optionalDrones.remainingBay(actor.droneBay, issued?.items);
    actor.repairReadyAtMs = 0;
    markActorDirty(actor);
    return true;
  }
  function createDeparturePass() {
    const fits = resolveFit.createPass?.() || resolveFit;
    // R19 P3c-A: settle on EVERY check, not once per pass - an issue staged earlier in the same pass (once issue ops use
    // boundedStage) must not be read un-durable by a later check. Nothing owed = one null test, so a pass of thousands of
    // checks pays at most one synchronous fence (the first check clears the mark).
    return actors => { settleOwed(); return checkDeparture(actors, fits); };
  }
  // H-1: the tri-state pass. Once one check waits, the rest of the pass waits too (the mark cannot clear mid-pass).
  function createDepartureStatePass() {
    if (!departureWaitEnabled()) { const pass = createDeparturePass(); return actors => (pass(actors) ? "yes" : "no"); }
    const fits = resolveFit.createPass?.() || resolveFit;
    let waiting = false;
    return actors => {
      if (waiting) return "wait";
      const state = departureState(actors, fits);
      if (state === "wait") waiting = true;
      return state;
    };
  }
  function holdRecovery(actors, stationID, nowMs) {
    if (!(stationID > 0)) return false;
    let held = false;
    for (const actor of actors) if (!recover(actor, stationID, nowMs)) held = true;
    return held;
  }
  return {
    draw, reserveFit, reservedFit, cancelFit, initialize, lose, resolveFit, canDepart, departureState, departureNow, departureCached, createDepartureStatePass, recover, holdRecovery, awaitingKind,
    describeReturn, returnHeldFit, createDeparturePass,
  };
}

module.exports = { createDeploymentSupply };
