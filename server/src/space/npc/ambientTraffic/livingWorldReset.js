"use strict";

// Retiring the NPC world without taking a player's property with it.
//
// The territorial rework changed what a corporation's home means, where its
// pilots live and which hulls it holds, and none of that reaches a world whose
// population was minted under the old rules. The decision was to retire the NPC
// population rather than relocate it. That is a deletion, and a deletion in a
// played world is the one operation that cannot be reviewed after the fact --
// so this module is built to refuse rather than to proceed.
//
// The shape is three phases, and each one can only run when the one before it
// came back clean:
//
//   inventory()   reads every row the reset would touch and classifies it as
//                 NPC-owned, player-protected, or AMBIGUOUS. Ambiguous is not a
//                 warning; it is a blocker, because the whole failure mode this
//                 guards against is a row nobody could name being swept up with
//                 the ones they could.
//   settle()      ends every player-hired crew contract through an audited
//                 settlement that returns cargo, releases held ships and pays
//                 back what is owed. A contract that cannot be settled in full
//                 blocks the reset; it is never dropped.
//   execute()     clears the NPC state, and only then. It requires a stopped
//                 server and an activation phrase the operator types in full.
//                 A backup newer than the database, with a tested restore, is
//                 the default gate -- `skipBackup` turns that one into a warning,
//                 because refusing to run without a backup is advice a tool can
//                 give and not a decision it gets to make for its operator.
//
// Nothing here opens a database. Every backend arrives through `deps` so the
// whole workflow runs in the fast lane against fakes, and so the one caller
// that does touch a real world -- tools/living-universe/reset-npc-world.js --
// is the only place that has to be careful about which file it opened.
//
// What the reset deliberately does NOT clear is the itemStore receipt ledger
// behind the blueprint genesis grant. Genesis is exactly-once against those
// receipts (livingEconomyBlueprintGenesis.js), so preserving them is what keeps
// a post-reset boot from minting a second set of 1,445 blueprint originals. The
// hull stock ledger is the opposite case: its genesis plan is cleared with it,
// so deployment genesis re-runs once against the new population and no more.

// ── Identity ranges ────────────────────────────────────────────────────────
//
// A synthetic pilot is not a `characters` row; it is an identity derived from
// an actor number inside a fixed range that the V24 client accepts as a
// generation-3 character owner (livingUniversePilotDirectory.js). Player
// characters this server creates sit four orders of magnitude below it. The
// classifier does not assume that gap holds: an identifier in neither range is
// reported ambiguous and stops the reset, which is what turns "the ranges are
// disjoint" from an assumption into something the run proves every time.
const SYNTHETIC_PILOT_ID_MIN = 2_120_000_000;
const SYNTHETIC_PILOT_ID_MAX = 2_129_999_999;
const LEGACY_SYNTHETIC_PILOT_ID_MIN = 2_140_000_001;
const LEGACY_SYNTHETIC_PILOT_ID_MAX = 2_140_005_000;
const PLAYER_CHARACTER_ID_MAX = 2_000_000_000;

const OWNERSHIP = Object.freeze({
  NPC: "npc",
  PLAYER: "player",
  AMBIGUOUS: "ambiguous",
});

// ── What a reset touches ───────────────────────────────────────────────────
//
// Curated, not derived. tableOwnership.js says which subsystem writes a table;
// it does not say whether that table's contents belong to a player, and the
// distinction is the entire point here. Two scopes: `population` retires the
// NPC pilots and the hulls issued to them, `economy` additionally discards the
// living economy's own runtime record. The second is opt-in because an economy
// wipe throws away NPC production history a player has been trading against.
const CLEARED_TABLES = Object.freeze([
  Object.freeze({
    table: "npcRuntimeState",
    scope: "population",
    // Documents are addressed by a root key; row groups append a separator and
    // an entity ID. Matching on the root key alone would take the whole table,
    // which is where the living economy also lives.
    keyPrefixes: Object.freeze(["livingUniverse"]),
    why: "The NPC pilots themselves, plus their flights and encounters.",
  }),
  Object.freeze({
    table: "livingCorporationStock",
    scope: "population",
    keyPrefixes: null,
    why: "How many ships each NPC corporation has been given, still has, and has lost.",
  }),
  Object.freeze({
    table: "npcEntities",
    scope: "population",
    keyPrefixes: null,
    why: "NPC ships currently sitting out in space.",
  }),
  Object.freeze({
    table: "npcModules",
    scope: "population",
    keyPrefixes: null,
    why: "The modules fitted to those NPC ships.",
  }),
  Object.freeze({
    table: "npcRuntimeControllers",
    scope: "population",
    keyPrefixes: null,
    why: "The flying logic for those NPC ships.",
  }),
  Object.freeze({
    table: "npcCargo",
    scope: "population",
    keyPrefixes: null,
    why: "Cargo inside NPC ships. Your own cargo is somewhere else and is not touched.",
  }),
  Object.freeze({
    table: "npcWrecks",
    scope: "population",
    keyPrefixes: null,
    why: "Wrecks left behind by NPC ships.",
  }),
  Object.freeze({
    table: "npcWreckItems",
    scope: "population",
    keyPrefixes: null,
    why: "The loot inside those wrecks.",
  }),
  Object.freeze({
    table: "npcRuntimeState",
    scope: "economy",
    keyPrefixes: Object.freeze(["livingEconomy"]),
    why: "The NPC economy: their jobs, mining deposits, orders and industry pilots.",
  }),
  Object.freeze({
    table: "livingEconomyEventJournal",
    scope: "economy",
    keyPrefixes: null,
    why: "The NPC economy's history log, which means nothing once the economy is cleared.",
  }),
]);

// Named so a reader can see they were considered and spared, rather than
// discover the omission by finding their contents gone.
const PRESERVED_TABLES = Object.freeze([
  Object.freeze({ table: "characters", why: "Your characters. None of them are deleted." }),
  Object.freeze({ table: "items", why: "Everything in your hangars, including blueprints." }),
  Object.freeze({ table: "corporations", why: "Corporations, yours and the game's. Only who is in them gets rebuilt." }),
  Object.freeze({ table: "alliances", why: "Alliances." }),
  Object.freeze({ table: "marketRuntime", why: "Market orders, yours and the game's." }),
  Object.freeze({ table: "marketEscrow", why: "ISK held against your open market orders." }),
  Object.freeze({ table: "walletAuthorityState", why: "Wallet balances and their transaction history." }),
  Object.freeze({ table: "industryBlueprintState", why: "Blueprint research progress." }),
  Object.freeze({ table: "industryJobs", why: "Industry jobs. Yours keep running." }),
  Object.freeze({ table: "killmails", why: "Killmails. Old fights stay on record." }),
  Object.freeze({ table: "bookmarks", why: "Your bookmarks, including ones a hired crew made." }),
  Object.freeze({ table: "industrialHirelingContracts", why: "Hired crew contracts. They are paid off and filed, not deleted." }),
]);

// ── Blocker codes ──────────────────────────────────────────────────────────
//
// Every refusal is one of these, and each one names a thing the operator can go
// and fix. A blocker with no remedy is a bug in this list.
const BLOCKER = Object.freeze({
  SERVER_RUNNING: "SERVER_RUNNING",
  BACKUP_MISSING: "BACKUP_MISSING",
  BACKUP_STALE: "BACKUP_STALE",
  RESTORE_UNTESTED: "RESTORE_UNTESTED",
  ACTIVATION_MISSING: "ACTIVATION_MISSING",
  OWNERSHIP_AMBIGUOUS: "OWNERSHIP_AMBIGUOUS",
  SETTLEMENT_INCOMPLETE: "SETTLEMENT_INCOMPLETE",
  SETTLEMENT_NOT_RUN: "SETTLEMENT_NOT_RUN",
  GENESIS_RECEIPTS_MISSING: "GENESIS_RECEIPTS_MISSING",
  SUPPLY_UNPROVEN: "SUPPLY_UNPROVEN",
});

// Typed in full, by a person, at the moment of the reset. A flag that could be
// left in a shell history is not an activation.
const ACTIVATION_PHRASE = "retire the npc world";

function toInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value));
  return Number.isSafeInteger(numeric) ? numeric : fallback;
}

function isSyntheticPilotID(characterID) {
  const id = toInt(characterID, 0);
  return (id >= SYNTHETIC_PILOT_ID_MIN && id <= SYNTHETIC_PILOT_ID_MAX) ||
    (id >= LEGACY_SYNTHETIC_PILOT_ID_MIN && id <= LEGACY_SYNTHETIC_PILOT_ID_MAX);
}

function isPlayerCharacterID(characterID) {
  const id = toInt(characterID, 0);
  return id > 0 && id <= PLAYER_CHARACTER_ID_MAX;
}

// The classifier the whole workflow turns on. Three answers, and the third one
// stops the run rather than picking the safer-looking of the other two.
function classifyCharacterID(characterID) {
  if (isSyntheticPilotID(characterID)) return OWNERSHIP.NPC;
  if (isPlayerCharacterID(characterID)) return OWNERSHIP.PLAYER;
  return OWNERSHIP.AMBIGUOUS;
}

function scopesFor(scope) {
  return scope === "economy"
    ? new Set(["population", "economy"])
    : new Set(["population"]);
}

// A row group key is `<document><entityID>`; a plain document is just the
// document. Both start with the document name, which is what the scope match
// keys on.
const ROW_KEY_SEPARATOR = "\u001f";

function documentOf(key) {
  const text = String(key || "");
  const index = text.indexOf(ROW_KEY_SEPARATOR);
  return index === -1 ? text : text.slice(0, index);
}

function matchesPrefixes(key, prefixes) {
  if (!prefixes) return true;
  const document = documentOf(key);
  return prefixes.some((prefix) => document.startsWith(prefix));
}

/**
 * @param {object} deps
 * @param {object} deps.catalog     row-level access to the stopped world's store
 * @param {object} [deps.crews]     hireling settlement backend
 * @param {object} [deps.backups]   backup/restore evidence
 * @param {function} [deps.now]
 */
function createWorldReset(deps = {}) {
  const catalog = deps.catalog;
  if (!catalog) throw new TypeError("createWorldReset requires a catalog");
  const crews = deps.crews || null;
  const backups = deps.backups || null;
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();

  // ── Phase 1: inventory ───────────────────────────────────────────────────

  // Which tables this scope would clear, how many rows each holds, and why.
  // Reads only; a run that stops here has changed nothing.
  function inventory(options = {}) {
    const scopes = scopesFor(options.scope);
    const tables = [];
    let rowsToClear = 0;

    for (const spec of CLEARED_TABLES) {
      if (!scopes.has(spec.scope)) continue;
      if (!catalog.tableExists(spec.table)) {
        tables.push({ ...spec, present: false, rows: 0, sampleKeys: [] });
        continue;
      }
      const keys = catalog.listTableKeys(spec.table)
        .filter((key) => matchesPrefixes(key, spec.keyPrefixes));
      rowsToClear += keys.length;
      tables.push({
        table: spec.table,
        scope: spec.scope,
        why: spec.why,
        present: true,
        rows: keys.length,
        sampleKeys: keys.slice(0, 5),
      });
    }

    const identities = classifyIdentities();
    const crewSummary = summarizeCrews();

    return {
      scope: scopes.has("economy") ? "economy" : "population",
      rowsToClear,
      tables,
      preserved: PRESERVED_TABLES.map((row) => ({ ...row })),
      identities,
      crews: crewSummary,
      ambiguous: [...identities.ambiguous, ...crewSummary.ambiguous],
      takenAtMs: now(),
    };
  }

  // Every identifier the reset has an opinion about, run through the
  // classifier. `characters` rows are read because a synthetic pilot appearing
  // as a real character row would mean the identity layer changed under this
  // module, and that is worth stopping for.
  function classifyIdentities() {
    const npc = [];
    const player = [];
    const ambiguous = [];

    if (catalog.tableExists("characters")) {
      for (const key of catalog.listTableKeys("characters")) {
        const characterID = toInt(key, 0);
        const verdict = classifyCharacterID(characterID);
        const row = { source: "characters", characterID, key };
        if (verdict === OWNERSHIP.NPC) {
          npc.push({ ...row, reason: "A synthetic pilot identifier persisted as a real character row." });
        } else if (verdict === OWNERSHIP.PLAYER) {
          player.push(row);
        } else {
          ambiguous.push({
            ...row,
            reason: `Character ${characterID} is in neither the player range ` +
              `(1..${PLAYER_CHARACTER_ID_MAX}) nor the synthetic pilot ranges.`,
          });
        }
      }
    }

    return { npc, player, ambiguous };
  }

  // ── Phase 2: settlement ──────────────────────────────────────────────────

  // What a crew still holds that belongs to the player who hired it. A crew is
  // settleable when every one of these can be handed back; anything that cannot
  // be is a blocker naming the contract.
  function planSettlement() {
    if (!crews) {
      return { contracts: [], totalISK: 0, blockers: [], ambiguous: [], available: false };
    }
    const contracts = [];
    const blockers = [];
    const ambiguous = [];
    let totalISK = 0;

    for (const contract of crews.listContracts()) {
      const contractID = String(contract && contract.contractID || "");
      const ownerCharacterID = toInt(contract && contract.ownerCharacterID, 0);
      const verdict = classifyCharacterID(ownerCharacterID);
      if (verdict !== OWNERSHIP.PLAYER) {
        ambiguous.push({
          source: "industrialHirelingContracts",
          contractID,
          characterID: ownerCharacterID,
          reason: ownerCharacterID === 0
            ? `Contract ${contractID} names no owner, so nothing can be returned to one.`
            : `Contract ${contractID} is owned by ${ownerCharacterID}, which is not a player identifier.`,
        });
        continue;
      }

      const manifests = crews.listManifests({ contractID });
      // Cargo mid-flight has no settled location: the items are neither in the
      // player's hangar nor in a container the reset could point at. Dismissal
      // already refuses this case, and so does the reset.
      const inTransit = manifests.filter((manifest) => (
        ["reserved", "collecting", "in_transit", "recovery_required"]
          .includes(String(manifest && manifest.status || ""))
      ));
      const returnableCargo = manifests.filter((manifest) => (
        String(manifest && manifest.status || "") === "delivered" &&
        toInt(manifest.settlementVersion, 0) !== 1
      ));

      // What the crew is holding of the player's money: the escrow it has not
      // consumed, plus whatever the contract balance says is unspent. Losses
      // already taken against the escrow are the crew's, not the player's.
      const escrowISK = Math.max(0, toInt(contract.refundableLossEscrowISK, 0));
      const lossesCharged = Math.max(0, toInt(
        contract.statistics && contract.statistics.hullLosses, 0,
      )) > 0 && toInt(contract.escrowConsumedISK, 0) > 0
        ? Math.max(0, toInt(contract.escrowConsumedISK, 0))
        : 0;
      const balanceISK = Math.max(0, toInt(contract.contractBalanceISK, 0));
      const owedISK = Math.max(0, escrowISK - lossesCharged) + balanceISK;

      // Ships the crew flies are the crew's own hulls, minted against synthetic
      // identities. A ship item the player actually owns only reaches a crew
      // through `runtimeShipItemID`, so that is the one that has to come back.
      const heldShips = [];
      const runtimeShipItemID = toInt(contract.runtimeShipItemID, 0);
      if (runtimeShipItemID > 0) {
        heldShips.push({ itemID: runtimeShipItemID, reason: "Player-owned hull bound to the crew's runtime." });
      }

      const row = {
        contractID,
        ownerCharacterID,
        crewName: String(contract.crewName || ""),
        state: String(contract.state || ""),
        owedISK,
        escrowISK,
        balanceISK,
        heldShips,
        returnableCargo: returnableCargo.map((manifest) => String(manifest.manifestID)),
        blockingCargo: inTransit.map((manifest) => ({
          manifestID: String(manifest.manifestID),
          status: String(manifest.status || ""),
        })),
      };
      if (row.blockingCargo.length) {
        blockers.push({
          code: BLOCKER.SETTLEMENT_INCOMPLETE,
          contractID,
          detail: `Contract ${contractID} has ${row.blockingCargo.length} cargo manifest(s) ` +
            `still in flight. Recall the crew and let the haul finish, or cancel the ` +
            `reservation, before the reset.`,
        });
      }
      totalISK += owedISK;
      contracts.push(row);
    }

    return { contracts, totalISK, blockers, ambiguous, available: true };
  }

  function summarizeCrews() {
    const plan = planSettlement();
    return {
      available: plan.available,
      contracts: plan.contracts.length,
      totalISK: plan.totalISK,
      unsettleable: plan.blockers.length,
      ambiguous: plan.ambiguous,
    };
  }

  // Ends every crew contract, returning what it holds first. Idempotent per
  // contract: the audit record is keyed on the contract ID, and a contract that
  // already carries one is skipped rather than paid twice.
  function settle(options = {}) {
    if (!crews) {
      return { success: false, errorMsg: "WORLD_RESET_NO_CREW_BACKEND" };
    }
    const plan = planSettlement();
    if (plan.blockers.length || plan.ambiguous.length) {
      return {
        success: false,
        errorMsg: BLOCKER.SETTLEMENT_INCOMPLETE,
        blockers: plan.blockers,
        ambiguous: plan.ambiguous,
      };
    }

    const dryRun = options.dryRun === true;
    const settledAtMs = now();
    const settlements = [];
    const failures = [];

    for (const row of plan.contracts) {
      const record = {
        contractID: row.contractID,
        ownerCharacterID: row.ownerCharacterID,
        crewName: row.crewName,
        returnedISK: row.owedISK,
        returnedCargo: row.returnableCargo,
        returnedShips: row.heldShips.map((ship) => ship.itemID),
        settledAtMs,
        reason: "npc-world-reset",
      };

      if (dryRun) {
        settlements.push({ ...record, applied: false });
        continue;
      }

      // Cargo first, then ships, then money, then the contract itself. The
      // order matters on a failure: a contract still open with its cargo
      // returned is recoverable by hand; a closed contract whose cargo is
      // still in escrow is a support ticket.
      const cargoResult = returnCargo(row);
      if (!cargoResult.success) {
        failures.push({ contractID: row.contractID, step: "cargo", errorMsg: cargoResult.errorMsg });
        continue;
      }
      const shipResult = returnShips(row);
      if (!shipResult.success) {
        failures.push({ contractID: row.contractID, step: "ships", errorMsg: shipResult.errorMsg });
        continue;
      }
      const payResult = payOwed(row, settledAtMs);
      if (!payResult.success) {
        failures.push({ contractID: row.contractID, step: "funds", errorMsg: payResult.errorMsg });
        continue;
      }
      const retireResult = crews.retireContract(row.contractID, record);
      if (!retireResult || retireResult.success !== true) {
        failures.push({
          contractID: row.contractID,
          step: "retire",
          errorMsg: (retireResult && retireResult.errorMsg) || "RETIRE_FAILED",
        });
        continue;
      }
      settlements.push({ ...record, applied: true });
    }

    return {
      success: failures.length === 0,
      errorMsg: failures.length ? BLOCKER.SETTLEMENT_INCOMPLETE : undefined,
      dryRun,
      settlements,
      failures,
      totalISK: settlements.reduce((sum, row) => sum + toInt(row.returnedISK, 0), 0),
    };
  }

  function returnCargo(row) {
    if (!row.returnableCargo.length) return { success: true };
    for (const manifestID of row.returnableCargo) {
      const result = crews.returnManifest(manifestID, row.ownerCharacterID);
      if (!result || result.success !== true) {
        return { success: false, errorMsg: (result && result.errorMsg) || "CARGO_RETURN_FAILED" };
      }
    }
    return { success: true };
  }

  function returnShips(row) {
    if (!row.heldShips.length) return { success: true };
    for (const ship of row.heldShips) {
      const result = crews.releaseShip(ship.itemID, row.ownerCharacterID);
      if (!result || result.success !== true) {
        return { success: false, errorMsg: (result && result.errorMsg) || "SHIP_RELEASE_FAILED" };
      }
    }
    return { success: true };
  }

  function payOwed(row, settledAtMs) {
    if (row.owedISK <= 0) return { success: true };
    const result = crews.creditOwner(row.ownerCharacterID, row.owedISK, {
      // Keyed on the contract, not the moment, so a retried settlement pays
      // once. This is the only place the reset moves a player's money.
      idempotencyKey: `npc-world-reset:settle:${row.contractID}`,
      reason: `Crew contract ${row.contractID} settled for the NPC world reset`,
      settledAtMs,
    });
    return result && result.success === true
      ? { success: true }
      : { success: false, errorMsg: (result && result.errorMsg) || "FUNDS_RETURN_FAILED" };
  }

  // ── Phase 3: preflight and execution ─────────────────────────────────────

  // No row with a live lease means no process is holding the world. A row that
  // is `active` but expired is a crash, not a running server, and says so.
  function checkServerStopped() {
    const owners = typeof catalog.listPersistenceOwners === "function"
      ? catalog.listPersistenceOwners()
      : [];
    const nowMs = now();
    const live = owners.filter((row) => (
      toInt(row && row.active, 0) === 1 && toInt(row && row.lease_expires_at, 0) > nowMs
    ));
    const stale = owners.filter((row) => (
      toInt(row && row.active, 0) === 1 && toInt(row && row.lease_expires_at, 0) <= nowMs
    ));
    if (!live.length) {
      return { ok: true, stale: stale.map((row) => String(row.owner_role)) };
    }
    const roles = live.map((row) => String(row.owner_role));
    // A `maintenance` claim is not the game server -- it is this toolchain's own
    // previous step, and telling someone to stop a server they already stopped is
    // how a correct refusal reads as a broken tool. Found exactly that way, from
    // the settlement step leaving a 30-second claim behind.
    const onlyMaintenance = roles.every((role) => role === "maintenance");
    const detail = onlyMaintenance
      ? "Something else is using the game database right now. If you just ran " +
        "another step of this tool, wait about a minute and try again."
      : "The game is still running. Close the server window, then try again.";
    return {
      ok: false,
      blocker: { code: BLOCKER.SERVER_RUNNING, detail, owners: roles },
    };
  }

  // A backup taken before the last write is not a backup of this world.
  function checkBackup(backupPath) {
    if (!backups) {
      return { ok: false, blocker: { code: BLOCKER.BACKUP_MISSING, detail: "No backup inspector was supplied." } };
    }
    if (!backupPath) {
      return {
        ok: false,
        blocker: {
          code: BLOCKER.BACKUP_MISSING,
          detail: "No backup file was given, and nothing else can undo this.",
        },
      };
    }
    const backup = backups.statBackup(backupPath);
    if (!backup || !backup.exists) {
      return {
        ok: false,
        blocker: {
          code: BLOCKER.BACKUP_MISSING,
          detail: `There is no backup file at ${backupPath}. That has to be the ` +
            "full path to a backup file, not the folder it sits in.",
        },
      };
    }
    const database = backups.statDatabase();
    const backupMs = toInt(backup.modifiedAtMs, 0);
    const databaseMs = toInt(database && database.modifiedAtMs, 0);
    if (backupMs < databaseMs) {
      return {
        ok: false,
        blocker: {
          code: BLOCKER.BACKUP_STALE,
          detail: `The backup at ${backupPath} is older than the game database ` +
            `(backup ${new Date(backupMs).toISOString()}, game ` +
            `${new Date(databaseMs).toISOString()}). Make a new backup.`,
        },
      };
    }
    if (toInt(backup.sizeBytes, 0) <= 0) {
      return {
        ok: false,
        blocker: { code: BLOCKER.BACKUP_MISSING, detail: `The backup at ${backupPath} is empty.` },
      };
    }
    return { ok: true, backup: { path: backupPath, modifiedAtMs: backupMs, sizeBytes: toInt(backup.sizeBytes, 0) } };
  }

  // A backup nobody has restored is a file, not a recovery plan. The rehearsal
  // opens the backup as a database and reads back the tables the reset is about
  // to clear, so "the restore works" is a measurement rather than a hope.
  function rehearseRestore(backupPath) {
    if (!backups || typeof backups.rehearseRestore !== "function") {
      return { ok: false, blocker: { code: BLOCKER.RESTORE_UNTESTED, detail: "No restore rehearsal is available." } };
    }
    const result = backups.rehearseRestore(backupPath, {
      tables: [...new Set(CLEARED_TABLES.map((spec) => spec.table))],
    });
    if (!result || result.ok !== true) {
      return {
        ok: false,
        blocker: {
          code: BLOCKER.RESTORE_UNTESTED,
          detail: (result && result.errorMsg) ||
            `The backup at ${backupPath} could not be opened, so it would not restore.`,
        },
      };
    }
    return { ok: true, rehearsal: result };
  }

  // Genesis re-runs on every boot, so a reset is safe only while the ledger it
  // is exactly-once against still agrees with the world.
  //
  // The blueprint grant is the dangerous half. It is keyed on itemStore receipts
  // and the reset does not touch them, so the usual case is that it finds its
  // receipts and mints nothing. The failure is asymmetric, and both directions
  // are worth stopping for:
  //
  //   originals, no receipts  the next boot grants a *second* library on top of
  //                           the one already in those hangars.
  //   receipts, no originals  genesis is convinced it has run and never restores
  //                           the library the world is missing.
  //
  // The hull stock ledger is the opposite design and needs no check: its genesis
  // plan is a row inside the ledger the reset clears, so it re-runs exactly once
  // against the new population.
  function checkGrantReplaySafety() {
    if (typeof catalog.countBlueprintGenesisReceipts !== "function" ||
      typeof catalog.countGrantedBlueprintOriginals !== "function") {
      return { ok: true, receipts: null, originals: null };
    }
    const receipts = toInt(catalog.countBlueprintGenesisReceipts(), 0);
    const originals = toInt(catalog.countGrantedBlueprintOriginals(), 0);

    if (receipts <= 0 && originals <= 0) {
      return {
        ok: true,
        receipts,
        originals,
        note: "No blueprint library and no receipts: the first grant is still ahead of this world.",
      };
    }
    if (receipts <= 0 && originals > 0) {
      return {
        ok: false,
        blocker: {
          code: BLOCKER.GENESIS_RECEIPTS_MISSING,
          detail: `${originals} blueprint original(s) are held by the library corporations, and ` +
            "no genesis receipt accounts for them. The next boot would grant a second " +
            "library. Repair the receipt ledger before resetting.",
        },
      };
    }
    if (receipts > 0 && originals <= 0) {
      return {
        ok: false,
        blocker: {
          code: BLOCKER.GENESIS_RECEIPTS_MISSING,
          detail: `${receipts} genesis receipt(s) exist but the originals they account for do ` +
            "not. A reset now would leave genesis convinced it had already run.",
        },
      };
    }
    return { ok: true, receipts, originals };
  }

  // The unsupplied-hull problem (#13) is not this reset's to fix, and bumping a
  // population into a world that cannot supply it is how it gets hidden. The
  // operator either proves the fallback is configured or says in so many words
  // that grounded pilots are acceptable.
  function checkSupplyPolicy(options) {
    if (options.allowUnsupplied === true) {
      return { ok: true, note: "Operator accepted grounded pilots where no supported fit is available." };
    }
    const fallback = typeof catalog.readFallbackSupplyPolicy === "function"
      ? catalog.readFallbackSupplyPolicy()
      : null;
    if (fallback && (fallback.fallbackFitsEnabled === true || fallback.groundUnsuppliedPilots === true)) {
      return { ok: true, policy: fallback };
    }
    return {
      ok: false,
      blocker: {
        code: BLOCKER.SUPPLY_UNPROVEN,
        detail: "New NPC pilots with no ship to fly would still be sent out. Either turn " +
          "on fallback fits or pilot grounding in the settings, or pass " +
          "--allow-unsupplied to accept that some pilots will sit on the ground.",
      },
    };
  }

  function checkActivation(activation) {
    const typed = String(activation || "").trim().toLowerCase();
    if (typed === ACTIVATION_PHRASE) return { ok: true };
    return {
      ok: false,
      blocker: {
        code: BLOCKER.ACTIVATION_MISSING,
        detail: `You have to type "${ACTIVATION_PHRASE}" to confirm.`,
      },
    };
  }

  // Runs every gate and reports all of them, rather than the first. An operator
  // who has to discover six blockers one run at a time stops reading them.
  //
  // `skipBackup` is the one gate an operator can wave through. It is still run --
  // a named backup that turns out to be unreadable is worth knowing about -- but
  // its failures come back as warnings, so the choice to go without a safety net
  // stays the operator's rather than the tool's.
  function preflight(options = {}) {
    const blockers = [];
    const warnings = [];
    const checks = {};
    const backupOptional = options.skipBackup === true;

    checks.serverStopped = checkServerStopped();
    if (!checks.serverStopped.ok) blockers.push(checks.serverStopped.blocker);

    if (backupOptional && !options.backupPath) {
      checks.backup = { ok: true, skipped: true };
      checks.restore = { ok: true, skipped: true };
      warnings.push({
        code: BLOCKER.BACKUP_MISSING,
        detail: "No backup was named. If this goes wrong there is nothing to restore from.",
      });
    } else {
      checks.backup = checkBackup(options.backupPath);
      if (!checks.backup.ok) (backupOptional ? warnings : blockers).push(checks.backup.blocker);

      if (checks.backup.ok) {
        checks.restore = rehearseRestore(options.backupPath);
        if (!checks.restore.ok) (backupOptional ? warnings : blockers).push(checks.restore.blocker);
      } else {
        checks.restore = { ok: false, skipped: true };
      }
    }

    const stocktake = inventory(options);
    checks.inventory = stocktake;
    if (stocktake.ambiguous.length) {
      blockers.push({
        code: BLOCKER.OWNERSHIP_AMBIGUOUS,
        detail: `${stocktake.ambiguous.length} record(s) could not be told apart as ` +
          `yours or the game's, so nothing is deleted: ` +
          `${stocktake.ambiguous.slice(0, 3).map((row) => row.reason).join(" ")}`,
        rows: stocktake.ambiguous,
      });
    }

    const settlement = planSettlement();
    checks.settlement = settlement;
    for (const blocker of settlement.blockers) blockers.push(blocker);
    if (settlement.available && settlement.contracts.length && options.settled !== true) {
      blockers.push({
        code: BLOCKER.SETTLEMENT_NOT_RUN,
        detail: `${settlement.contracts.length} hired crew(s) are still on contract and owed ` +
          `${settlement.totalISK} ISK. Pay them off first (option 2 in the menu).`,
      });
    }

    checks.grants = checkGrantReplaySafety();
    if (!checks.grants.ok) blockers.push(checks.grants.blocker);

    checks.supply = checkSupplyPolicy(options);
    if (!checks.supply.ok) blockers.push(checks.supply.blocker);

    checks.activation = checkActivation(options.activation);
    if (!checks.activation.ok) blockers.push(checks.activation.blocker);

    return { ok: blockers.length === 0, blockers, warnings, checks, checkedAtMs: now() };
  }

  // Clears the NPC world. Refuses on any blocker, and refuses again if a caller
  // hands it a preflight it did not run itself.
  function execute(options = {}) {
    const gate = preflight(options);
    if (!gate.ok) {
      return {
        success: false,
        errorMsg: "WORLD_RESET_BLOCKED",
        blockers: gate.blockers,
        warnings: gate.warnings,
        checks: gate.checks,
      };
    }

    const scopes = scopesFor(options.scope);
    const cleared = [];
    let rowsRemoved = 0;

    for (const spec of CLEARED_TABLES) {
      if (!scopes.has(spec.scope)) continue;
      if (!catalog.tableExists(spec.table)) continue;
      const keys = catalog.listTableKeys(spec.table)
        .filter((key) => matchesPrefixes(key, spec.keyPrefixes));
      if (!keys.length) {
        cleared.push({ table: spec.table, scope: spec.scope, rows: 0 });
        continue;
      }
      const result = catalog.deleteRows(spec.table, keys);
      const removed = toInt(result && result.removed, keys.length);
      rowsRemoved += removed;
      cleared.push({ table: spec.table, scope: spec.scope, rows: removed });
    }

    const record = {
      success: true,
      scope: scopes.has("economy") ? "economy" : "population",
      rowsRemoved,
      cleared,
      backupPath: String(options.backupPath || ""),
      // Recorded so the audit says whether this run had a safety net, not just
      // that it passed.
      backupSkipped: gate.checks.backup && gate.checks.backup.skipped === true,
      warnings: gate.warnings,
      settlementTotalISK: toInt(gate.checks.settlement && gate.checks.settlement.totalISK, 0),
      executedAtMs: now(),
    };
    if (typeof catalog.recordResetAudit === "function") {
      catalog.recordResetAudit(record);
    }
    return record;
  }

  return Object.freeze({
    ACTIVATION_PHRASE,
    BLOCKER,
    CLEARED_TABLES,
    PRESERVED_TABLES,
    classifyCharacterID,
    execute,
    inventory,
    planSettlement,
    preflight,
    settle,
  });
}

module.exports = {
  ACTIVATION_PHRASE,
  BLOCKER,
  CLEARED_TABLES,
  LEGACY_SYNTHETIC_PILOT_ID_MAX,
  LEGACY_SYNTHETIC_PILOT_ID_MIN,
  OWNERSHIP,
  PLAYER_CHARACTER_ID_MAX,
  PRESERVED_TABLES,
  ROW_KEY_SEPARATOR,
  SYNTHETIC_PILOT_ID_MAX,
  SYNTHETIC_PILOT_ID_MIN,
  classifyCharacterID,
  createWorldReset,
  isPlayerCharacterID,
  isSyntheticPilotID,
};
