"use strict";

// LU: guard replay mutations, including rollback, with the table owner.
const { createTableRepository } = require("../../gameStore/tableRepository");
const database = createTableRepository("service:observatoryFlashpoint", { strict: true });
const policy = require("./flashpointRewardPolicy.json");
const { createRng } = require("../../common/random");
const taxRules = require("../corporation/corporationTax");
const TABLE = "observatoryFlashpointReplay";
const OWNER_ID = policy.rewardingNpcCorporationID;
const CACHE_TYPE_ID = 53294;
const DIAGRAM_TYPE_ID = 53291;
const VAULT_TYPE_ID = 53299;
const LOOT_LIFETIME_MS = 2 * 60 * 60 * 1000;
const positive = value => Number.isSafeInteger(Number(value)) && Number(value) > 0;
const clone = value => value === undefined ? undefined : structuredClone(value);
const inventory = () => require("../inventory/itemStore");
const runtime = () => require("../../space/runtime");
const fail = code => { const error = new Error(code); error.code = code; throw error; };
let deliveryInFlight = null;
// LU port 261115.2: a failed delivery pass is retried from settleRewards at most
// this often (see settleRewards).
const DELIVERY_RETRY_MS = 30_000;
let deliveryRetryAtMs = 0;

function read(path) {
  const result = database.read(TABLE, path);
  if (result.success) return clone(result.data);
  if (["ENTRY_NOT_FOUND", "TABLE_NOT_FOUND"].includes(result.errorMsg)) return undefined;
  fail(`FLASHPOINT_READ_FAILED: ${result.errorMsg}`);
}

// One set of writes stages economic intentions before any wallet IPC.
// Restore the in-process cache on failure: a partly written intention
// must not become payable merely because some of its rows were written.
function transaction(changes) {
  database.ensureTable(TABLE);
  const previous = changes.map(([path]) => [path, read(path)]);
  try {
    for (const [path, value] of changes) {
      const result = value === undefined ? database.remove(TABLE, path) : database.write(TABLE, path, clone(value));
      if (!result.success && !(value === undefined && result.errorMsg === "ENTRY_NOT_FOUND")) fail(`FLASHPOINT_WRITE_FAILED: ${result.errorMsg}`);
    }
    const result = database.flushTableSync(TABLE);
    if (!result?.success) fail(`FLASHPOINT_FLUSH_FAILED: ${result?.errorMsg}`);
  } catch (error) {
    for (const [path, value] of previous) {
      if (value === undefined) database.remove(TABLE, path);
      else database.write(TABLE, path, value);
    }
    throw error;
  }
}

function rewardAmount(playerCount) {
  if (!Number.isSafeInteger(playerCount) || playerCount < 0) fail("FLASHPOINT_PLAYER_COUNT_INVALID");
  return policy.iskByPlayerCount[Math.min(playerCount, policy.iskByPlayerCount.length - 1)];
}

function prepareRewards(instance, characterIDs, nowMs) {
  if (!positive(instance?.instanceID) || !positive(instance?.solarSystemID)) fail("FLASHPOINT_REWARD_IDENTITY_INVALID");
  const id = `flashpoint-v1:${instance.instanceID}`;
  const existing = read(`/receipts/${id}`);
  if (existing) return existing;
  const state = instance.spawnState?.observatoryFlashpoint;
  if (state?.phase !== "completed" || !positive(state.completedAtMs || nowMs)) fail("FLASHPOINT_COMPLETION_REQUIRED");
  const recipients = [...new Set((characterIDs || []).map(Number).filter(positive))].sort((a, b) => a - b);
  const gross = rewardAmount(recipients.length);
  const receipt = { id, instanceID: instance.instanceID, solarSystemID: instance.solarSystemID,
    completedAtMs: state.completedAtMs || nowMs, policyVersion: policy.version,
    eligibleCount: recipients.length, participants: [] };
  const pending = {};
  for (const characterID of recipients) {
    if (!require("../character/characterState").peekCharacterRecord(characterID)) fail("FLASHPOINT_CHARACTER_NOT_FOUND");
    const taxProfile = taxRules.resolveCorporationTaxProfile(characterID);
    const tax = taxRules.computeCorporationTax(taxProfile, taxRules.CORPORATION_TAX_CURRENCY.ISK, gross);
    const description = tax.tax > 0
      ? taxRules.buildCorporationTaxDescription(103, tax.corporationID, tax.tax, { into: "DESC: Observatory Flashpoint" })
      : "DESC: Observatory Flashpoint";
    const legs = [{ id: `${id}:${characterID}:pilot`, kind: "characterISK", ownerID: characterID, amount: tax.net,
      state: tax.net > 0 ? "pending" : "paid", options: { entryTypeID: 99, ownerID1: OWNER_ID,
        ownerID2: characterID, referenceID: instance.solarSystemID, description, requireExactCredit: true } }];
    if (tax.credit) legs.push({ id: `${id}:${characterID}:tax`, kind: "corporationISK", ownerID: tax.corporationID,
      amount: tax.tax, state: "pending", options: { entryTypeID: 103, ownerID1: characterID,
        ownerID2: tax.corporationID, referenceID: instance.solarSystemID,
        description: "Observatory Flashpoint corporation tax", requireExactCredit: true } });
    if (recipients.length <= 30) legs.push({ id: `${id}:${characterID}:standings`, kind: "standing", ownerID: characterID,
      amount: policy.corporationStandingPercent / 100, state: "pending" });
    receipt.participants.push({ characterID, gross, taxProfile, legs });
    const outbox = pending[characterID] = read(`/pending/${characterID}`) || {};
    for (const leg of legs) if (leg.state === "pending") outbox[leg.id] = { receiptID: id };
  }
  transaction([[`/receipts/${id}`, receipt], ...Object.entries(pending).map(([id, row]) => [`/pending/${id}`, row])]);
  return receipt;
}

async function deliver(leg) {
  if (leg.kind === "standing") {
    const result = require("../character/standingRuntime").applyStandingChanges(leg.ownerID, [{ ownerID: OWNER_ID,
      rawChange: leg.amount, applySocial: false, propagate: false, eventTypeID: 485,
      msg: "Observatory Flashpoint" }], { idempotencyKey: leg.id, disableDerived: true, preservePrecision: true });
    if (!result.success) fail(result.errorMsg || "FLASHPOINT_STANDING_FAILED");
    // #491: the caller flushes "characters" once for every standings leg of the pass, after the
    // leg loop and before the legs are marked paid; a per-leg flush made a 30-recipient
    // flashpoint run up to 30 synchronous fences on the game thread.
    return result;
  }
  if (leg.kind === "corporationISK" && !require("../corporation/corporationState").getCorporationRecord(leg.ownerID))
    return { success: true, taxSink: true };
  const options = { ...leg.options, idempotencyKey: leg.id };
  const envelope = { commandID: `${leg.id}:${leg.attempt || 0}`, source: "observatory-flashpoint" };
  const result = leg.kind === "characterISK"
    ? await require("../account/walletState").adjustCharacterBalanceAsync(leg.ownerID, leg.amount, options, envelope)
    : await require("../corporation/corpWalletState").adjustCorporationWalletDivisionBalanceAsync(leg.ownerID, 1000, leg.amount, options, envelope);
  if (!result?.success) {
    const error = new Error(result?.errorMsg || "FLASHPOINT_PAYMENT_FAILED");
    error.definitiveCapacityRefusal = ["WALLET_LIMIT", "CORPORATION_WALLET_LIMIT"].includes(result?.errorMsg);
    throw error;
  }
  const actual = leg.kind === "characterISK" ? result.delta : result.data?.delta;
  if (actual !== leg.amount || result.fingerprintMismatch) fail("FLASHPOINT_PAYMENT_AMOUNT_MISMATCH");
  return result;
}

function pendingEntries() {
  return Object.entries(read("/pending") || {}).flatMap(([characterID, rows]) =>
    Object.entries(rows).map(([legID, entry]) => ({ characterID: Number(characterID), legID, ...entry })));
}
function getLeg(receipt, legID) {
  for (const participant of receipt?.participants || []) {
    const leg = participant.legs.find(row => row.id === legID);
    if (leg) return leg;
  }
  fail("FLASHPOINT_REWARD_OUTBOX_INVALID");
}
function recoverPending() {
  if (deliveryInFlight) return deliveryInFlight;
  deliveryInFlight = Promise.resolve().then(async () => {
    recoverCompletedIntents();
    for (const characterID of Object.keys(read("/trades") || {})) recoverPendingTrade(Number(characterID));
    const attempted = new Set(), failures = [];
    // #491: a standings leg is applied with every other leg of the pass, but the whole pass
    // takes ONE "characters" flush after the leg loop and marks those legs paid in ONE
    // transaction. A leg still counts as paid only after its standings are durable.
    const standing = [];
    for (;;) {
      const entry = pendingEntries().find(row => !attempted.has(row.legID));
      if (!entry) break;
      attempted.add(entry.legID);
      try {
        const receipt = read(`/receipts/${entry.receiptID}`), leg = getLeg(receipt, entry.legID);
        if (leg.state !== "pending") fail("FLASHPOINT_REWARD_STATE_INVALID");
        let result;
        try { result = await deliver(clone(leg)); }
        catch (error) {
          // A definitive capacity refusal has a durable wallet command receipt.
          // An ambiguous transport failure must retain the original command ID.
          if (error.definitiveCapacityRefusal) {
            const latest = read(`/receipts/${entry.receiptID}`);
            getLeg(latest, entry.legID).attempt = Number(leg.attempt || 0) + 1;
            transaction([[`/receipts/${entry.receiptID}`, latest]]);
          }
          throw error;
        }
        if (leg.kind === "standing") { standing.push({ entry, result }); continue; }
        const latest = read(`/receipts/${entry.receiptID}`);
        Object.assign(getLeg(latest, entry.legID), { state: result.taxSink ? "tax-sink" : "paid" });
        const outbox = read(`/pending/${entry.characterID}`) || {};
        delete outbox[entry.legID];
        transaction([[`/receipts/${entry.receiptID}`, latest],
          [`/pending/${entry.characterID}`, Object.keys(outbox).length ? outbox : undefined]]);
      } catch (error) { failures.push(error); }
    }
    if (standing.length) {
      try {
        const flushed = database.flushTableSync("characters");
        if (!flushed?.success) fail(flushed?.errorMsg || "FLASHPOINT_STANDING_FLUSH_FAILED");
        // One transaction for every standings leg this pass applied: group by row so two
        // legs of the same receipt and two legs of the same outbox land in one write each.
        const receipts = new Map(), outboxes = new Map();
        for (const { entry, result } of standing) {
          const receiptPath = `/receipts/${entry.receiptID}`;
          let receipt = receipts.get(receiptPath);
          if (!receipt) receipts.set(receiptPath, receipt = read(receiptPath));
          Object.assign(getLeg(receipt, entry.legID), { state: result.taxSink ? "tax-sink" : "paid" });
          const pendingPath = `/pending/${entry.characterID}`;
          let outbox = outboxes.get(pendingPath);
          if (!outbox) outboxes.set(pendingPath, outbox = read(pendingPath) || {});
          delete outbox[entry.legID];
        }
        transaction([...receipts, ...[...outboxes].map(([path, outbox]) =>
          [path, Object.keys(outbox).length ? outbox : undefined])]);
      } catch (error) { failures.push(error); }
    }
    if (failures.length) throw failures[0];
    return { success: true, delivered: attempted.size };
  }).then((result) => {
    deliveryRetryAtMs = 0;
    return result;
  }, (error) => {
    // Any failed pass, including one that threw before the leg loop
    // (recoverCompletedIntents, recoverPendingTrade), waits DELIVERY_RETRY_MS.
    deliveryRetryAtMs = Date.now() + DELIVERY_RETRY_MS;
    throw error;
  }).finally(() => { deliveryInFlight = null; });
  return deliveryInFlight;
}
function recoverCompletedIntents() {
  const dungeon = require("../dungeon/dungeonRuntime");
  for (const instance of dungeon.listInstancesByFamily("observatory_flashpoint", { full: true })) {
    const state = instance.spawnState?.observatoryFlashpoint;
    if (state?.phase === "completed") prepareRewards(instance, state.rewardParticipants || [], state.completedAtMs);
  }
}
function beforePurge(instance, nowMs = Date.now()) {
  const state = instance?.spawnState?.observatoryFlashpoint;
  if (state?.phase !== "completed") return true;
  prepareRewards(instance, state.rewardParticipants || [], state.completedAtMs);
  if (positive(state.completedAtMs) && Number(state.completedAtMs) + LOOT_LIFETIME_MS <= nowMs) return true;
  for (const key of ["dread", "observatory", "cache"]) {
    const hull = inventory().getIdempotentGrantReceipt(`flashpoint-loot:${instance.instanceID}:${key}:hull`, { requireDurable: true });
    if (!hull.success || !hull.found || !hull.durable) fail("FLASHPOINT_LOOT_MATERIALIZATION_PENDING");
    const itemID = hull.data?.resultData?.itemIDs?.[0];
    const item = positive(itemID) ? inventory().findItemById(itemID) : null;
    if (key !== "cache" && item) {
      const contents = inventory().getIdempotentGrantReceipt(`flashpoint-loot:${instance.instanceID}:${key}:contents`, { requireDurable: true });
      if (!contents.success || !contents.found || !contents.durable) fail("FLASHPOINT_LOOT_MATERIALIZATION_PENDING");
    }
    // Keep the encounter authority while its native trader is still present.
    // Paid economic receipts survive independently after the cache expires.
    if (key === "cache" && item && Number(item.expiresAtMs || Infinity) > nowMs)
      fail("FLASHPOINT_CACHE_RETENTION_PENDING");
  }
  return true;
}
// LU port 261115.2: flashpointRuntime commitTerminal calls this on every scene
// tick of a completed site, and each delivery pass may run sync fences
// (transaction(), deliver()'s characters flush). A sealed receipt with no leg
// pending needs no pass, and after a failed pass (a wallet at its limit, a
// locked disk) the next one waits DELIVERY_RETRY_MS, so those fences fire once
// per reward and per leg, never per tick. Startup recovery (recoverPending) is
// unchanged.
function settleRewards(instance, characterIDs, nowMs) {
  const sealed = positive(instance?.instanceID) && read(`/receipts/flashpoint-v1:${instance.instanceID}`) !== undefined;
  const receipt = prepareRewards(instance, characterIDs, nowMs);
  if (sealed && (Date.now() < deliveryRetryAtMs ||
      !pendingEntries().some(entry => entry.receiptID === receipt.id))) {
    return Promise.resolve(read(`/receipts/${receipt.id}`));
  }
  return recoverPending().then(() => read(`/receipts/${receipt.id}`));
}

// CCP publishes the reward families, but server-side probabilities and BPC
// runs are not present in client crates.byType. These weights/runs are explicit
// emulator tuning. Each physical crate unit has a stable draw across preview,
// single-open, multi-open and restart.
const VAULT_POOL = Object.freeze([
  { typeID: 52997, weight: 12 }, { typeID: 52998, weight: 12 }, { typeID: 92541, weight: 5 },
  { typeID: 53029, weight: 8, licensedRuns: 1 }, { typeID: 53030, weight: 12, licensedRuns: 1 },
  { typeID: 53031, weight: 9, licensedRuns: 100 }, { typeID: 53303, weight: 9, licensedRuns: 100 },
  { typeID: 53304, weight: 9, licensedRuns: 100 }, { typeID: 21038, weight: 8, licensedRuns: 10 },
  { typeID: 21040, weight: 8, licensedRuns: 10 }, { typeID: 21018, weight: 8, licensedRuns: 10 },
]);
function vaultLoot(item, offset = 0) {
  if (Number(item?.typeID) !== VAULT_TYPE_ID) return null;
  const unit = Math.max(1, Number(item.stacksize ?? item.quantity) - offset);
  let draw = createRng(`flashpoint-vault:v1:${item.itemID}:${unit}`)() * VAULT_POOL.reduce((sum, row) => sum + row.weight, 0);
  const selected = VAULT_POOL.find(row => (draw -= row.weight) < 0) || VAULT_POOL.at(-1);
  return [{ typeID: selected.typeID, quantity: 1,
    ...(selected.licensedRuns ? { licensedRuns: selected.licensedRuns, materialEfficiency: 0, timeEfficiency: 0 } : {}) }];
}

function lootPlans(scene, instance, state) {
  const root = scene.getEntityByID(instance.metadata?.siteID);
  if (!root) return [];
  const service = require("../dungeon/dungeonUniverseSiteService");
  const config = state.policy || require("./flashpointCatalog").CONFIG;
  const anchor = state.policy?.roomOffset ? {
    x: root.position.x + Number(state.policy.roomOffset.x || 0),
    y: root.position.y + Number(state.policy.roomOffset.y || 0),
    z: root.position.z + Number(state.policy.roomOffset.z || 0),
  } : service.flashpointPorts.roomAnchor(root.position,
    require("../dungeon/dungeonAuthority").getTemplateByID(instance.templateID), "room:observatory");
  const offset = position => ({ x: anchor.x + Number(position?.x || 0),
    y: anchor.y + Number(position?.y || 0), z: anchor.z + Number(position?.z || 0) });
  const observatoryPosition = state.slots?.observatory?.position || offset(config.structures.observatory.positionOffset);
  const dread = state.slots?.["enemy-dread"];
  const empireWreck = require("./flashpointCatalog").EMPIRES[state.empire]?.dreadWreck || 53261;
  const plans = [];
  if (dread?.status === "dead") plans.push({ key: "dread", typeID: empireWreck,
    name: "Empire Dreadnought Wreck", role: "dreadWreck", position: dread.position || anchor,
    createdAtMs: dread.killedAtMs || state.completedAtMs || null,
    loot: [{ itemType: DIAGRAM_TYPE_ID, quantity: 1 }] });
  if (state.phase === "completed") {
    plans.push({ key: "observatory", typeID: 53320, name: "CONCORD Stellar Observatory Wreck", role: "observatoryWreck",
      position: observatoryPosition, createdAtMs: state.completedAtMs, loot: [{ itemType: 86216, quantity: 250 }] });
    plans.push({ key: "cache", typeID: CACHE_TYPE_ID, name: "Triglavian Biocombinative Schematic Cache", role: "cache",
      position: offset(config.structures.cache.positionOffset), createdAtMs: state.completedAtMs, loot: [] });
  }
  return plans;
}
function materializeLoot(scene, instance, state, nowMs) {
  const result = {}, rowPath = `/loot/${instance.instanceID}`;
  let saved = read(rowPath) || { instanceID: instance.instanceID, entries: {} };
  for (const proposed of lootPlans(scene, instance, state)) {
    let entry = saved.entries[proposed.key];
    if (!entry) {
      saved.entries[proposed.key] = entry = { ...clone(proposed), createdAtMs: proposed.createdAtMs || nowMs };
      transaction([[rowPath, saved]]);
    }
    if (entry.createdAtMs + LOOT_LIFETIME_MS <= nowMs) continue;
    const creationKey = `flashpoint-loot:${instance.instanceID}:${entry.key}:hull`;
    const metadata = { observatoryFlashpointRole: entry.role, observatoryFlashpointKey: `loot:${entry.key}`,
      flashpointRole: entry.role, flashpointKey: `loot:${entry.key}`, flashpointInstanceID: instance.instanceID,
      dungeonMaterializedSiteContent: true, dungeonSiteInstanceID: instance.instanceID,
      dungeonSiteID: instance.metadata?.siteID, dungeonSiteContentKey: `flashpoint:loot:${entry.key}`,
      dungeonRoomKey: "room:observatory", dungeonSiteContentRole: "container" };
    const type = require("../inventory/itemTypeRegistry").resolveItemByTypeID(entry.typeID);
    if (!type) fail(`FLASHPOINT_LOOT_TYPE_MISSING:${entry.typeID}`);
    const created = inventory().createSpaceItemForOwnerIdempotent(OWNER_ID, scene.systemID, type, {
      receiptKey: creationKey, fingerprint: { instanceID: instance.instanceID, key: entry.key, typeID: entry.typeID,
        position: entry.position }, createdAtMs: entry.createdAtMs, position: entry.position,
      expiresAtMs: entry.createdAtMs + LOOT_LIFETIME_MS,
      itemName: entry.name, customInfo: JSON.stringify({ evejsObservatoryFlashpointLoot: { instanceID: instance.instanceID,
        key: entry.key } }), spaceRadius: type.radius, ...metadata,
    });
    if (!created.success || !created.durable) fail(created.errorMsg || "FLASHPOINT_LOOT_CREATE_FAILED");
    const itemID = created.data?.itemIDs?.[0] || created.data?.items?.[0]?.itemID;
    if (!positive(itemID)) fail("FLASHPOINT_LOOT_ID_MISSING");
    // Permanent creation receipts retain an ID after salvage/destruction.
    // An absent item is spent loot, never permission to mint another copy.
    if (!inventory().findItemById(itemID)) continue;
    if (entry.loot.length) {
      const granted = inventory().grantItemsToOwnerLocationIdempotent(OWNER_ID, itemID, inventory().ITEM_FLAGS.CARGO_HOLD,
        entry.loot, { receiptKey: `flashpoint-loot:${instance.instanceID}:${entry.key}:contents` });
      if (!granted.success || !granted.durable) fail(granted.errorMsg || "FLASHPOINT_LOOT_GRANT_FAILED");
    }
    let entity = scene.getEntityByID(itemID);
    if (!entity) {
      const spawned = runtime().spawnDynamicInventoryEntity(scene.systemID, itemID,
        { broadcast: true, entityScopeMetadata: metadata });
      if (!spawned?.success) fail(spawned?.errorMsg || "FLASHPOINT_LOOT_SPAWN_FAILED");
      entity = scene.getEntityByID(itemID) || spawned.data?.entity;
    }
    Object.assign(entity, metadata, { structureHP: entry.role === "cache" ? 100000 : 30000,
      shieldCapacity: 0, armorHP: 0, canBeTractored: false });
    restoreLootEntity(scene, entity, nowMs);
    result[`${entry.key === "cache" ? "cache" : `${entry.key}Wreck`}ID`] = itemID;
  }
  return result;
}

function restoreLootEntity(scene, entity, nowMs = Date.now()) {
  if (!positive(entity?.itemID)) return false;
  const item = inventory().findItemById(entity.itemID);
  if (!item) return false;
  const raw = String(item.customInfo || "");
  if (!raw.includes("evejsObservatoryFlashpointLoot")) return false;
  let marker;
  try { marker = JSON.parse(raw).evejsObservatoryFlashpointLoot; }
  catch (_) { return false; }
  if (!positive(marker?.instanceID) || !["dread", "observatory", "cache"].includes(marker?.key)) return false;
  const loot = read(`/loot/${marker.instanceID}`), entry = loot?.entries?.[marker.key];
  if (!entry || Number(item?.typeID || entity.typeID) !== entry.typeID) return false;
  if (entry.createdAtMs + LOOT_LIFETIME_MS <= nowMs) {
    scene?.getInterdictionVolumes?.().removeVolume(entity.itemID);
    return false;
  }
  const proof = inventory().getIdempotentGrantReceipt(`flashpoint-loot:${marker.instanceID}:${marker.key}:hull`,
    { requireDurable: false });
  if (!proof.success || !proof.found || !proof.data?.resultData?.itemIDs?.includes(Number(entity.itemID))) return false;
  Object.assign(entity, { flashpointRole: entry.role, flashpointKey: `loot:${entry.key}`,
    flashpointInstanceID: Number(marker.instanceID), observatoryFlashpointRole: entry.role,
    observatoryFlashpointKey: `loot:${entry.key}`, canBeTractored: false,
    structureHP: entry.role === "cache" ? 100000 : 30000, shieldCapacity: 0, armorHP: 0 });
  // Ordinary site visibility suppresses completed instances. Their earned
  // physical wrecks/trader must remain visible after the encounter beacon is
  // removed, without inventing another private interaction scope.
  if (loot.entries.observatory || require("../dungeon/dungeonRuntime").getInstance(Number(marker.instanceID))?.spawnState?.observatoryFlashpoint?.phase === "completed") {
    // Inventory simulation projections are immutable shared records. Scope
    // detachment belongs to this scene entity, never to its source projection.
    if (entity.spaceState && typeof entity.spaceState === "object") entity.spaceState = { ...entity.spaceState };
    const fields = ["dungeonSiteInstanceID", "dungeonSiteID", "dungeonRoomKey", "dungeonEncounterKey",
      "dungeonMaterializedSiteContent", "dungeonMaterializedContainer", "dungeonSiteContentKey", "dungeonSiteContentRole",
      "dungeonSiteContentAnalyzer", "dungeonSiteContentTrigger", "dungeonSiteContentLootProfile",
      "dungeonSiteContentHackingDifficulty", "dungeonSiteContentBonus", "dungeonSiteContentFailureExplodes",
      "dungeonSiteContentPersistsAfterResponse"];
    for (const field of fields) {
      delete entity[field];
      if (entity.spaceState) delete entity.spaceState[field];
    }
  }
  if (entry.role !== "cache" && scene?.getInterdictionVolumes && entity.position) {
    scene.getInterdictionVolumes().addVolume(entity.position, { rangeMeters: 15000,
      volumeID: entity.itemID, scopeSource: entity, typeID: entity.typeID,
      source: "observatory-flashpoint-wreck" });
  }
  return true;
}
function removeLootEntity(scene, entity) {
  if (!["dreadWreck", "observatoryWreck"].includes(entity?.flashpointRole)) return false;
  scene?.getInterdictionVolumes?.().removeVolume(entity.itemID);
  return true;
}

function cacheContext(session, itemID) {
  const scene = runtime().getSceneForSession(session), target = scene?.getEntityByID(Number(itemID));
  if (target?.typeID !== CACHE_TYPE_ID || target.observatoryFlashpointRole !== "cache") return { handled: false };
  const characterID = Number(session?.characterID || session?.charid);
  const actor = scene.getEntityByID(Number(session?.shipID || session?.shipid));
  const instance = require("../dungeon/dungeonRuntime").getInstance(target.flashpointInstanceID || target.dungeonSiteInstanceID);
  const state = instance?.spawnState?.observatoryFlashpoint;
  if (!positive(characterID) || actor?.ownerID !== characterID || state?.phase !== "completed" || target.destroyed)
    return { handled: true, success: false, errorMsg: "FLASHPOINT_CACHE_UNAVAILABLE" };
  if (!require("../../space/destiny/identity/interactionScope").canEntitiesInteractLocally(actor, target) ||
      require("../../space/runtime/shipCloak").isEntityCloaked(actor) || /WARP/i.test(String(actor.mode)))
    return { handled: true, success: false, errorMsg: "FLASHPOINT_CACHE_SHIP_UNAVAILABLE" };
  const distance = scene.getEntitySurfaceDistance(actor, target);
  if (!Number.isFinite(distance) || distance > 2500) return { handled: true, success: false, errorMsg: "FLASHPOINT_CACHE_OUT_OF_RANGE" };
  return { handled: true, success: true, scene, target, actor, characterID, instance };
}
function openCache(session, container) {
  return cacheContext(session, container?.itemID || container);
}
function isSupportedCache(session, itemID) {
  const target = runtime().getSceneForSession(session)?.getEntityByID(Number(itemID));
  return target?.typeID === CACHE_TYPE_ID && target.flashpointRole === "cache";
}
function recoverPendingTrade(characterID, session = null) {
  const path = `/trades/${characterID}`, history = read(path), intent = history?.pending;
  if (!intent) return { success: true, settled: false };
  const result = inventory().exchangeInventoryItemStacksIdempotent(intent.requests, intent.outputs,
    { receiptKey: intent.id, fingerprint: { characterID, instanceID: intent.instanceID,
      shipID: intent.shipID, targetID: intent.targetID, multiplier: intent.multiplier } });
  if (!result.success || !result.durable) {
    // No input/output is committed on a definitive custody refusal. Release
    // the intent so changed cargo does not permanently lock future exchanges.
    if (!result.ambiguous) transaction([[path, { sequence: history.sequence, pending: null }]]);
    return result;
  }
  // "Deliver item(s) to an Item Trader": the committed exchange delivered the diagrams to the cache. A refused write
  // keeps the pending intent so the next attempt reports it again (the intent id makes it count once); a fault in
  // the achievement code itself never blocks the exchange.
  try {
    const credit = require("../achievement/achievementRuntime").recordItemTraderDelivery(characterID, {
      receiptID: intent.id, traderTypeID: CACHE_TYPE_ID, items: [{ typeID: DIAGRAM_TYPE_ID, quantity: intent.multiplier }],
    });
    if (!credit?.success) return { success: false, errorMsg: "FLASHPOINT_CACHE_ACHIEVEMENT_PENDING" };
  } catch (error) {
    require("../../utils/logger").warn(`[Flashpoint] Delivery not recorded for achievements: ${error.message}`);
  }
  transaction([[path, { sequence: history.sequence, pending: null, lastReceiptID: intent.id }]]);
  if (session) for (const change of result.data?.changes || []) require("../character/characterState").syncInventoryItemForSession(
    session, change.item || inventory().buildRemovedItemNotificationState(change.previousData), change.previousData || {});
  return { success: true, settled: true, outputs: [[VAULT_TYPE_ID, intent.multiplier]] };
}
function processTrade(session, itemID, args) {
  const context = cacheContext(session, itemID);
  if (!context.handled || !context.success) return context;
  const multiplier = Number(args?.multiplier ?? 1);
  if (Number(args?.recipeID) !== 22 || Number(args?.inputISK ?? 0) !== 0 ||
      !Number.isSafeInteger(multiplier) || multiplier < 1 || multiplier > 1000)
    return { handled: true, success: false, errorMsg: "FLASHPOINT_CACHE_RECIPE_INVALID" };
  const { characterID, actor, instance } = context;
  const path = `/trades/${characterID}`;
  const history = read(path) || { sequence: 0, pending: null };
  let intent = history.pending;
  if (!intent) {
    const cargo = inventory().listContainerItems(characterID, actor.itemID, inventory().ITEM_FLAGS.CARGO_HOLD);
    const requests = [], inputs = cargo.filter(row => row.typeID === DIAGRAM_TYPE_ID && !row.custodyReservation)
      .sort((a, b) => a.itemID - b.itemID);
    let remaining = multiplier;
    for (const item of inputs) {
      const quantity = Math.min(remaining, Number(item.stacksize ?? item.quantity));
      if (quantity <= 0) continue;
      requests.push({ itemID: item.itemID, quantity, expectedTypeID: DIAGRAM_TYPE_ID,
        expectedOwnerID: characterID, expectedLocationID: actor.itemID, expectedFlagID: inventory().ITEM_FLAGS.CARGO_HOLD });
      remaining -= quantity;
    }
    if (remaining > 0) return { handled: true, success: false, errorMsg: "FLASHPOINT_CACHE_DIAGRAM_REQUIRED" };
    // Both commodities have volume 0.1m3. The trade cannot increase cargo use.
    intent = { id: `flashpoint-trade:${characterID}:${history.sequence + 1}`, characterID,
      instanceID: instance.instanceID, shipID: actor.itemID, targetID: Number(itemID), multiplier, requests,
      outputs: [{ typeID: VAULT_TYPE_ID, quantity: multiplier, ownerID: characterID,
        locationID: actor.itemID, flagID: inventory().ITEM_FLAGS.CARGO_HOLD }] };
    history.sequence += 1; history.pending = intent;
    transaction([[path, history]]);
  }
  if (intent.targetID !== Number(itemID) || intent.shipID !== actor.itemID || intent.multiplier !== multiplier)
    return { handled: true, success: false, errorMsg: "FLASHPOINT_CACHE_TRADE_PENDING" };
  return { ...recoverPendingTrade(characterID, session), handled: true };
}

module.exports = { settleRewards, recoverPending, reconcileProgress: recoverPending,
  recoverCompletedIntents, beforePurge, recoverPendingTrade, isSupportedCache,
  materializeLoot, restoreLootEntity, removeLootEntity, openCache, processTrade, vaultLoot, rewardAmount,
  _testing: { read, transaction, prepareRewards, policy, VAULT_POOL, cacheContext } };
