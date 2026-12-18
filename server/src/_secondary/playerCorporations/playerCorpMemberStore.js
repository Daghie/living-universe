"use strict";

// The member table: one row per synthetic member of a player corporation, keyed
// by character ID, plus the allocator for the members' actor-number block.
// Every write names one row, so nothing here rewrites or scans the table on a
// mutation; listing reads the in-memory cache.

const TABLE_NAME = "playerCorpMembers";
const SCHEMA_VERSION = 1;
const OWNER_DOMAIN = "service:playerCorporations";

// Character ID is 2,120,000,000 + actor number, and the client accepts
// character owners up to 2,129,999,999. Ambient pilots use low numbers and
// hirelings 5,000,000-8,999,999, so members take the top million.
const MEMBER_ACTOR_NUMBER_BASE = 9_000_000;
const MEMBER_ACTOR_NUMBER_MAX = 9_999_999;

function cloneValue(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function getDefaultRepo() {
  const engine = require("../../modApi");
  return engine.tableRepository.createTableRepository(OWNER_DOMAIN, { strict: true });
}

function createPlayerCorpMemberStore(options = {}) {
  const repo = options.repo || getDefaultRepo();

  function readPath(pathArg, fallback = null) {
    const result = repo.read(TABLE_NAME, pathArg);
    if (!result || result.success !== true || result.data == null) {
      return cloneValue(fallback);
    }
    return cloneValue(result.data);
  }

  function readMeta() {
    const meta = readPath("/meta", null) || {};
    return {
      schemaVersion: SCHEMA_VERSION,
      // Numbers are never reused: a kicked member's number stays retired so a
      // character ID always names the same pilot.
      nextActorNumber: Math.max(
        MEMBER_ACTOR_NUMBER_BASE + 1,
        toPositiveInt(meta.nextActorNumber, 0),
      ),
    };
  }

  function allocateActorNumber() {
    const meta = readMeta();
    const actorNumber = meta.nextActorNumber;
    if (actorNumber > MEMBER_ACTOR_NUMBER_MAX) {
      return { success: false, errorMsg: "PLAYER_CORP_MEMBER_RANGE_EXHAUSTED" };
    }
    const written = repo.write(TABLE_NAME, "/meta", {
      ...meta,
      nextActorNumber: actorNumber + 1,
    });
    if (!written || written.success !== true) {
      return written || { success: false, errorMsg: "PLAYER_CORP_MEMBER_META_WRITE_FAILED" };
    }
    return { success: true, data: { actorNumber } };
  }

  function getMember(characterID) {
    const id = toPositiveInt(characterID, 0);
    return id ? readPath(`/members/${id}`, null) : null;
  }

  // READ-ONLY, no copy: a member row and a wallet row read in place, for the
  // member wallet cap's pay gate (walletCapGate), which every corp payment asks
  // and which must not copy a wallet's journal for one balance. null only when
  // the row is not there; a read that fails otherwise throws, so the gate can
  // tell "no member row" (not paid) from "could not read it" (paid, fail open).
  function viewRow(pathArg) {
    const result = repo.read(TABLE_NAME, pathArg);
    if (!result || result.success !== true) {
      const code = result && result.errorMsg;
      if (code === "ENTRY_NOT_FOUND" || code === "NOT_FOUND") return null;
      throw new Error(`${pathArg} unreadable: ${code || "no answer"}`);
    }
    const row = result.data;
    return row && typeof row === "object" ? row : null;
  }
  function viewMember(characterID) {
    const id = toPositiveInt(characterID, 0);
    return id ? viewRow(`/members/${id}`) : null;
  }
  function viewWallet(characterID) {
    const id = toPositiveInt(characterID, 0);
    return id ? viewRow(`/wallets/${id}`) : null;
  }

  // Item 26b: the ONE observer of a member's base. saveMember is the single writer of the member row, so every
  // path that moves a base (relocation arrival, centre change, haul delivery, trip legs, pod landing) passes
  // here; fn(characterID) runs after a write that changed the home station or system. A failing observer never
  // fails a member save. Returns a remover.
  const baseObservers = [];
  function observeBase(fn) {
    if (typeof fn !== "function") return () => {};
    baseObservers.push(fn);
    return () => { const at = baseObservers.indexOf(fn); if (at >= 0) baseObservers.splice(at, 1); };
  }

  function saveMember(member) {
    const id = toPositiveInt(member && member.characterID, 0);
    if (!id) {
      return { success: false, errorMsg: "PLAYER_CORP_MEMBER_ID_REQUIRED" };
    }
    let priorStation = 0, priorSystem = 0;
    if (baseObservers.length) {
      try {
        const prior = viewMember(id);
        priorStation = toPositiveInt(prior && prior.homeStationID, 0);
        priorSystem = toPositiveInt(prior && prior.homeSystemID, 0);
      } catch (_error) { /* unreadable prior: no event */ priorStation = -1; }
    }
    const written = repo.write(TABLE_NAME, `/members/${id}`, cloneValue(member));
    if (baseObservers.length && priorStation >= 0 && written && written.success !== false &&
        (toPositiveInt(member.homeStationID, 0) !== priorStation || toPositiveInt(member.homeSystemID, 0) !== priorSystem)) {
      for (const fn of [...baseObservers]) {
        try { fn(id); } catch (_error) { /* a flight failure never fails a member save */ }
      }
    }
    return written;
  }

  // One owning-table fence after a synchronous training-speed cutover batch.
  // The caller tag names this fence in the slow-fence WARN (gameStore/index.js
  // flushTableSync -> persistenceWorker warnSlowWait: 'caller=<name>'), so a
  // game-thread block says which path asked for it (play 7 Dec: untagged).
  function flushTrainingRows(caller = "corp.members.trainingCutover") {
    return repo.flushTableSync(TABLE_NAME, { caller });
  }

  // The members' wallets on disk now, before another table records that a
  // charge was made (a PI fee or tax, #485 review 25). Callers pass their own
  // name: corp.ops.payout, corp.pi.charge, corp.recruit.accept.
  function flushWallets(caller = "corp.members.wallets") {
    return repo.flushTableSync(TABLE_NAME, { caller });
  }

  // The members' wallets handed to the save journal without waiting
  // (adapters/tableRepo handoffFence): { success, durable } or { success,
  // pending } while the save worker holds an earlier batch. Never blocks the
  // game thread (a supply buy, corp economy step 3c, N9 review).
  function handoffWallets() {
    if (typeof repo.handoffFence !== "function") return { success: true, durable: true };
    return repo.handoffFence(TABLE_NAME);
  }

  function removeMember(characterID) {
    const id = toPositiveInt(characterID, 0);
    if (!id) {
      return { success: false, errorMsg: "PLAYER_CORP_MEMBER_ID_REQUIRED" };
    }
    return repo.remove(TABLE_NAME, `/members/${id}`);
  }

  // A member's personal wallet: { characterID, balance, journal }.
  function getWallet(characterID) {
    const id = toPositiveInt(characterID, 0);
    return id ? readPath(`/wallets/${id}`, null) : null;
  }

  function saveWallet(wallet) {
    const id = toPositiveInt(wallet && wallet.characterID, 0);
    if (!id) {
      return { success: false, errorMsg: "PLAYER_CORP_MEMBER_ID_REQUIRED" };
    }
    return repo.write(TABLE_NAME, `/wallets/${id}`, cloneValue(wallet));
  }

  // A corporation's recruitment: its open applications, campaigns, join
  // bonuses and starter program, and how far its pulse has run.
  function getRecruitment(corporationID) {
    const id = toPositiveInt(corporationID, 0);
    return id ? readPath(`/recruitment/${id}`, null) : null;
  }

  function saveRecruitment(recruitment) {
    const id = toPositiveInt(recruitment && recruitment.corporationID, 0);
    if (!id) {
      return { success: false, errorMsg: "PLAYER_CORP_REQUIRED" };
    }
    return repo.write(TABLE_NAME, `/recruitment/${id}`, cloneValue(recruitment));
  }

  // Every corporation's recruitment row: read once at start to find the
  // corps with a paid campaign running.
  function listRecruitment() {
    const result = repo.read(TABLE_NAME, "/recruitment");
    const rows = result && result.success === true && result.data && typeof result.data === "object"
      ? Object.values(result.data)
      : [];
    return rows.filter((row) => row && typeof row === "object").map(cloneValue);
  }

  // A member's background simulation: its window serial, how far it has
  // settled, and the window in progress. Kept off the member row so the
  // simulation and the member service never overwrite each other's fields.

  // Fixed owner paths only; read errors never become positive absence.
  // A kick is not a selected-row acknowledgement. Never fall back to sync.
  function queueCareerRows() {
    if (typeof repo.flushTableAsync !== "function" || repo.isDurableFenceQueueEnabled?.() !== true) {
      return { success: false, durable: false, pending: true, errorMsg: "CAREER_QUEUE_UNSUPPORTED" };
    }
    try {
      const result = repo.flushTableAsync(TABLE_NAME, { queue: true, syncFallback: false, budgeted: true });
      return { ...result, success: result?.success === true,
        durable: result?.success === true && result.blocked !== true && result.pendingDirty !== true };
    } catch (error) { return { success: false, durable: false, pending: true, errorMsg: error.message }; }
  }
  function captureCareerPersistence() {
    if (typeof repo.getTableJournalMark !== "function" || typeof repo.getTableJournalEpoch !== "function") {
      return { success: false, errorMsg: "CAREER_ACK_MARK_UNSUPPORTED" };
    }
    try {
      const mark = repo.getTableJournalMark(TABLE_NAME);
      if (!Number.isSafeInteger(mark) || mark < 0) return { success: false, errorMsg: "CAREER_ACK_MARK_INVALID" };
      return { success: true, isDurable: () => {
        try { return repo.getTableJournalEpoch(TABLE_NAME) > mark; } catch (_) { return false; }
      } };
    } catch (error) { return { success: false, errorMsg: error.message }; }
  }
  function waitForCareerPersistence() {
    if (typeof repo.waitForTableFlush !== "function") return null;
    const queued = queueCareerRows();
    if (!queued.success || (!queued.pendingDirty && !queued.blocked && !queued.handedOff)) return null;
    return repo.waitForTableFlush(TABLE_NAME);
  }
  function careerPoint(pathArg, persisted, project) {
    if (typeof repo.getTableMutationRevision !== "function") return { success: false, errorMsg: "CAREER_POINT_STAMP_UNSUPPORTED" };
    let revision;
    try { revision = repo.getTableMutationRevision(TABLE_NAME); }
    catch (error) { return { success: false, errorMsg: error.message }; }
    const current = () => { try { return repo.getTableMutationRevision(TABLE_NAME) === revision; } catch (_) { return false; } };
    let result;
    try { result = persisted ? repo.readPersisted(TABLE_NAME, pathArg) : repo.read(TABLE_NAME, pathArg); }
    catch (error) { return { success: false, errorMsg: error.message }; }
    if (!current()) return { success: false, errorMsg: "CAREER_POINT_CHANGED" };
    if (result?.success !== true) return result?.errorMsg === "ENTRY_NOT_FOUND"
      ? { success: true, found: false, data: null, isCurrent: current }
      : { success: false, errorMsg: result?.errorMsg || "CAREER_POINT_READ_FAILED" };
    try { return { success: true, found: true, data: cloneValue(project ? project(result.data) : result.data), isCurrent: current }; }
    catch (error) { return { success: false, errorMsg: error.message }; }
  }
  function readCareerSimulationPoint(characterID, { persisted = false } = {}) {
    if (!Number.isSafeInteger(characterID) || characterID <= 0) return { success: false, errorMsg: "CAREER_CHARACTER_INVALID" };
    return careerPoint('/simulation/' + characterID, persisted, value => {
      if (!value || Array.isArray(value) || value.characterID !== characterID) throw Error("CAREER_SIMULATION_MALFORMED");
      return value;
    });
  }
  function readCareerOpPoint(corporationID, opID, { persisted = false } = {}) {
    if (!Number.isSafeInteger(corporationID) || corporationID <= 0 || typeof opID !== "string" ||
        !new RegExp('^' + corporationID + '-[0-9]+$').test(opID)) return { success: false, errorMsg: "CAREER_OP_IDENTITY_INVALID" };
    return careerPoint('/ops/' + corporationID + '/ops/' + opID, persisted, value => {
      if (!value || Array.isArray(value) || value.opID !== opID || value.corporationID !== corporationID ||
          !value.attendees || typeof value.attendees !== "object" || Array.isArray(value.attendees)) throw Error("CAREER_OP_MALFORMED");
      return value;
    });
  }
  function readCareerHomePoint(corporationID, opID, characterID, { persisted = false } = {}) {
    if (!Number.isSafeInteger(corporationID) || corporationID <= 0 || !Number.isSafeInteger(characterID) || characterID <= 0 ||
        typeof opID !== "string" || !new RegExp('^' + corporationID + '-[0-9]+$').test(opID)) return { success: false, errorMsg: "CAREER_HOME_IDENTITY_INVALID" };
    const normalizeHome = (attendee, savedOpID) => {
      if (!attendee || attendee.state !== "home") return null;
      if (savedOpID !== opID || attendee.characterID !== characterID ||
          !Number.isSafeInteger(attendee.joinedAtMs) || attendee.joinedAtMs <= 0 || typeof attendee.hullID !== "string" || !attendee.hullID ||
          !Number.isSafeInteger(attendee.homeAtMs) || attendee.homeAtMs < attendee.joinedAtMs ||
          attendee.careerResumeAtMs != null && (!Number.isSafeInteger(attendee.careerResumeAtMs) || attendee.careerResumeAtMs < attendee.homeAtMs)) throw Error("CAREER_HOME_MALFORMED");
      return { schema: 1, corporationID, characterID, opID, joinedAtMs: attendee.joinedAtMs, hullID: attendee.hullID,
        homeAtMs: attendee.homeAtMs, careerResumeAtMs: attendee.careerResumeAtMs ?? null,
        releasedAtMs: attendee.careerResumeAtMs ?? attendee.homeAtMs };
    };
    let admissionCutAtMs = null;
    const point = careerPoint('/ops/' + corporationID + '/ops/' + opID, persisted, value => {
      if (!value || value.opID !== opID || value.corporationID !== corporationID) throw Error("CAREER_OP_MALFORMED");
      const attendee = value.attendees?.[characterID], ack = attendee?.careerHoldAck;
      if (ack != null) {
        if (ack.opID !== opID || ack.joinedAtMs !== attendee.joinedAtMs || ack.hullID !== attendee.hullID ||
            !Number.isSafeInteger(ack.cutAtMs) || ack.cutAtMs < attendee.joinedAtMs) throw Error("CAREER_ADMISSION_MALFORMED");
        admissionCutAtMs = ack.cutAtMs;
      }
      return normalizeHome(attendee, value.opID);
    });
    if (!point.success) return point;
    if (point.found) return { ...point, state: point.data ? "home" : "not-home", origin: "owned-op", admissionCutAtMs };
    const reports = careerPoint('/ops/' + corporationID + '/reports', persisted, rows => {
      if (!Array.isArray(rows)) throw Error("CAREER_REPORTS_MALFORMED");
      const report = rows.find(row => row?.opID === opID);
      const marker = report?.attendance?.find(row => row.characterID === characterID)?.careerRelease;
      if (marker?.schema !== 1 || marker.acknowledged !== true) return null; // Missing/legacy report is not release evidence.
      return normalizeHome({ ...marker, state: "home" }, marker.opID);
    });
    return { ...reports, state: reports.data ? "home" : "unproven", origin: "report", admissionCutAtMs: null, isCurrent: () => point.isCurrent?.() === true && reports.isCurrent?.() === true };
  }

  function getSimulation(characterID) {
    const id = toPositiveInt(characterID, 0);
    return id ? readPath(`/simulation/${id}`, null) : null;
  }

  function saveSimulation(row) {
    const id = toPositiveInt(row && row.characterID, 0);
    if (!id) {
      return { success: false, errorMsg: "PLAYER_CORP_MEMBER_ID_REQUIRED" };
    }
    return repo.write(TABLE_NAME, `/simulation/${id}`, cloneValue(row));
  }

  // A corporation's treasury: tax income by member and activity, and the
  // kills and losses its reputation reads.
  function getTreasury(corporationID) {
    const id = toPositiveInt(corporationID, 0);
    return id ? readPath(`/treasury/${id}`, null) : null;
  }

  function saveTreasury(row) {
    const id = toPositiveInt(row && row.corporationID, 0);
    if (!id) {
      return { success: false, errorMsg: "PLAYER_CORP_REQUIRED" };
    }
    return repo.write(TABLE_NAME, `/treasury/${id}`, cloneValue(row));
  }

  // A corporation's member programs: the ore buyback and SRP policies, its SRP
  // claims and the record its reputation reads.
  function getPrograms(corporationID) {
    const id = toPositiveInt(corporationID, 0);
    return id ? readPath(`/programs/${id}`, null) : null;
  }

  function savePrograms(row) {
    const id = toPositiveInt(row && row.corporationID, 0);
    if (!id) {
      return { success: false, errorMsg: "PLAYER_CORP_REQUIRED" };
    }
    return repo.write(TABLE_NAME, `/programs/${id}`, cloneValue(row));
  }

  // Every corporation's programs row: read once at start to resume payouts.
  function listPrograms() {
    const result = repo.read(TABLE_NAME, "/programs");
    const rows = result && result.success === true && result.data && typeof result.data === "object"
      ? Object.values(result.data)
      : [];
    return rows.filter((row) => row && typeof row === "object").map(cloneValue);
  }

  // A corporation's operations: its open ops and the last after-action reports.
  function getOps(corporationID) {
    const id = toPositiveInt(corporationID, 0);
    return id ? readPath(`/ops/${id}`, null) : null;
  }

  function saveOps(row) {
    const id = toPositiveInt(row && row.corporationID, 0);
    if (!id) {
      return { success: false, errorMsg: "PLAYER_CORP_REQUIRED" };
    }
    return repo.write(TABLE_NAME, `/ops/${id}`, cloneValue(row));
  }

  // Every corporation's ops row: read once at start to resume open ops.
  function listOps() {
    const result = repo.read(TABLE_NAME, "/ops");
    const rows = result && result.success === true && result.data && typeof result.data === "object"
      ? Object.values(result.data)
      : [];
    return rows.filter((row) => row && typeof row === "object").map(cloneValue);
  }

  // Operator settings of the background simulation (the money-flow switch).
  function getSimulationSettings() {
    return readPath("/simulationSettings", null) || {};
  }

  function saveSimulationSettings(settings) {
    return repo.write(TABLE_NAME, "/simulationSettings", cloneValue(settings || {}));
  }

  function listMembers(optionsArg = {}) {
    const corporationID = toPositiveInt(optionsArg.corporationID, 0);
    const result = repo.read(TABLE_NAME, "/members");
    const rows = result && result.success === true && result.data &&
      typeof result.data === "object"
      ? Object.values(result.data)
      : [];
    return rows
      .filter((row) => row && typeof row === "object")
      .filter((row) => !corporationID || toPositiveInt(row.corporationID, 0) === corporationID)
      .map(cloneValue)
      .sort((left, right) => left.characterID - right.characterID);
  }

  return Object.freeze({
    TABLE_NAME,
    allocateActorNumber,
    flushTrainingRows,
    flushWallets,
    handoffWallets,
    getMember,
    // Rare dismissal lifecycle proof: existing compatibility read can parse
    // the full member table. This is not a per-pilot steady-state point API.
    supportsDismissalReturns: () => typeof repo.readPersisted === "function" && typeof repo.waitForTableFlush === "function",
    readDismissalMember: id => typeof repo.readPersisted === "function"
      ? repo.readPersisted(TABLE_NAME, "/members/" + id)
      : { success: false, errorMsg: "READ_PERSISTED_UNSUPPORTED" },
    waitForDismissalSave: () => typeof repo.waitForTableFlush === "function"
      ? repo.waitForTableFlush(TABLE_NAME) : Promise.reject(new Error("TABLE_FLUSH_WAITER_UNSUPPORTED")),
    getOps,
    getPrograms,
    getRecruitment,
    getSimulation,
    queueCareerRows,
    promptCareerPersistence: queueCareerRows,
    waitForCareerPersistence,
    captureCareerPersistence,
    readCareerOpPoint,
    readCareerSimulationPoint,
    readCareerHomePoint,
    getSimulationSettings,
    getTreasury,
    getWallet,
    listMembers,
    listOps,
    listPrograms,
    listRecruitment,
    removeMember,
    saveMember,
    observeBase,
    saveOps,
    savePrograms,
    saveRecruitment,
    saveSimulation,
    saveSimulationSettings,
    saveTreasury,
    saveWallet,
    viewMember,
    viewWallet,
  });
}

module.exports = {
  MEMBER_ACTOR_NUMBER_BASE,
  MEMBER_ACTOR_NUMBER_MAX,
  OWNER_DOMAIN,
  SCHEMA_VERSION,
  TABLE_NAME,
  createPlayerCorpMemberStore,
};
