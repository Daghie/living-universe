"use strict";

const {
  cloneValue,
} = require("../../common/clone");

const crypto = require("node:crypto");
const path = require("path");

const gameStore = require(path.join(__dirname, "../../gameStore"));
const log = require(path.join(__dirname, "../../utils/logger"));
const {
  sendTaleDataAfterSessionChange,
} = require(path.join(__dirname, "../../services/tale/taleSessionNotices"));
const sessionRegistry = require(path.join(
  __dirname,
  "../../services/chat/sessionRegistry",
));
const skillQueueRuntime = require(path.join(
  __dirname,
  "../../services/skills/training/skillQueueRuntime",
));
// R28: the SP curve and the server's own clock. Only read from — the level
// thresholds a skill sheet needs are a game mechanic, and the browser gets them
// by having this module evaluated for it rather than by re-deriving them.
const skillTrainingMath = require(path.join(
  __dirname,
  "../../services/skills/training/skillTrainingMath",
));
const planetRuntime = require(path.join(
  __dirname,
  "../../services/planet/planetRuntimeStore",
));
const onlineRuntime = require(path.join(
  __dirname,
  "../../services/online/onlineStatusRuntime",
));
const characterControlRuntime = require(path.join(
  __dirname,
  "../../services/online/characterControlRuntime",
));
const {
  AUTHORIZATION_POLICIES,
  createCharacterCommandRuntime,
} = require(path.join(
  __dirname,
  "../../services/online/characterCommandRuntime",
));
const {
  createCharacterEventRuntime,
} = require(path.join(
  __dirname,
  "../../services/online/characterEventRuntime",
));
const { marketDaemonClient } = require(path.join(
  __dirname,
  "../../services/market/marketDaemonClient",
));
const { isDeferredCallResponse } = require(path.join(
  __dirname,
  "../../network/callResponseControl",
));
// Bridge-session push stream (goal R10 / roadmap G6): the epoch/sequence
// replay-or-snapshot event stream keyed by bridgeSessionID that carries session
// notifications to a connected browser. Purely additive — the notification
// response drain below is unchanged.
const {
  createSessionEventRuntime,
} = require(path.join(__dirname, "sessionEventStream"));
// TEMPORARY DIAGNOSTIC (web-companion starvation investigation). No-op unless
// EVEJS_COMPANION_DIAG=1. See companionDiag.js.
const companionDiag = require(path.join(__dirname, "companionDiag"));
const { buildOnMultiEventPayloadFromPairs } = require(path.join(
  __dirname,
  "../../services/_shared/godmaMultiEvent",
));
// Web account auto-create (web-client goal R2): the browser login path creates
// unknown accounts through the SAME single-owner account module, id allocator,
// and role-record builder the TCP handshake's devAutoCreateAccounts path uses,
// and it is gated on the SAME config flag — an account made from the web login
// is indistinguishable from one the retail client's first login would have
// made.
const config = require(path.join(__dirname, "../../config"));
const accountStore = require(path.join(
  __dirname,
  "../../services/login/accountStore",
));
const {
  DEFAULT_CHAT_ROLE,
  buildPersistedAccountRoleRecord,
  roleToString,
} = require(path.join(
  __dirname,
  "../../services/account/accountRoleProfiles",
));
const {
  reserveAccountID,
} = require(path.join(__dirname, "../../services/_shared/identityAllocator"));

const GROUP_SCAN_PROBE_LAUNCHER = 481;
const GROUP_SCANNER_PROBE = 479;

const SNAPSHOT_ITEM_LIMIT = 20000;
const { WEB_CALL_POLICIES } = require(path.join(__dirname, "webCallPolicies"));
const { assertAuthorizedWebCall } = require(path.join(__dirname, "webCallAuthorization"));
// Compatibility export for callers inspecting the admitted pair catalogue.
const WEB_CALL_ALLOWLIST = Object.freeze(WEB_CALL_POLICIES.filter((policy) => !policy.blocked)
  .map(({ service, method }) => Object.freeze({ service, method })));
const WEB_CALL_ERROR_STATUS_CODES = Object.freeze({
  CALL_INVALID: 400,
  CALL_NOT_ALLOWED: 403,
  CALL_CONFIRMATION_REQUIRED: 403,
  CALL_SERVICE_UNAVAILABLE: 503,
  CALL_FAILED: 502,
  CALL_REFUSED: 409,
  SESSION_NOT_FOUND: 404,
  SESSION_SELECT_FAILED: 502,
  // R3 bound-object bridge.
  BOUND_HANDLE_NOT_FOUND: 404,
  BOUND_NO_OBJECT: 502,
  // R4 deferred call responses: a handler that returns
  // buildDeferredCallResponse whose completion genuinely needs a client
  // round-trip the synchronous bridge cannot service (e.g. a still-pending
  // OnAgentProvisionalResponse confirmation). Refused as a typed error rather
  // than emitting the broken deferred wrapper as a result. 501 Not Implemented:
  // the bridge does not implement the client round-trip this flow requires.
  CALL_DEFERRED_UNSUPPORTED: 501,
});
const WEB_CALL_FAILURE_DETAIL_LIMIT = 300;
// Persistent browser-backed sessions (web-client goal R2): the select call
// pins this pair, an idle TTL reaps abandoned sessions (generous — this is a
// dev emulator), and minted bridgeSessionIDs are opaque tokens that live only
// between the gateway and the BFF (never in browser JS).
const WEB_SELECT_CHARACTER_CALL = Object.freeze({
  service: "charUnboundMgr",
  method: "SelectCharacterID",
});
// Candidate F: the one server->browser notification the web client provably
// never consumes (it polls space/snapshot instead). Suppressed from browser
// session capture to drop a per-tick, per-session deep clone. Named here to
// avoid importing the delivery module just for a string constant.
const DESTINY_NOTIFICATION_NAME_FOR_SUPPRESSION = "DoDestinyUpdate";

const DEFAULT_BROWSER_SESSION_IDLE_TTL_MS = 30 * 60_000;
const DEFAULT_BROWSER_SESSION_SWEEP_INTERVAL_MS = 60_000;
// clientIDs for persistent browser sessions: unique per process, numerically
// far from the retail clientID space used by tests/fixtures.
const BROWSER_SESSION_CLIENT_ID_BASE = 2_000_000_000;
const CHARACTER_COMMAND_TYPES = Object.freeze({
  SAVE_SKILL_QUEUE: "offline.skill_queue.save",
  RESTART_PI_EXTRACTORS: "offline.pi.extractors.restart",
});
const PUBLIC_SKILL_QUEUE_ERROR_CODES = new Set([
  "QueueTooManySkills",
  "QueueTooLong",
  "QueueSkillNotUploaded",
  "QueueCannotTrainPastMaximumLevel",
  "QueueCannotTrainOmegaRestrictedSkill",
  "QueueCannotTrainPreviouslyTrainedSkills",
  "QueueCannotPlaceSkillLevelsOutOfOrder",
  "QueueCannotPlaceSkillBeforeRequirements",
  "UserAlreadyHasSkillInTraining",
  "SkillInQueueRequiresOmegaCloneState",
  "SkillInQueueOverAlphaSpTrainingSize",
]);
const PUBLIC_PI_RESTART_ERROR_CODES = new Set([
  "CannotManagePlanetWithoutCommandCenter",
  "PinDoesNotExist",
  "PinDoesNotHaveHeads",
  "CannotPlaceHeadTooFarAway",
]);

let defaultCharacterRuntimes = null;

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasExactKeys(value, expectedKeys) {
  return isPlainObject(value) &&
    Object.keys(value).sort().join("\u0000") === [...expectedKeys].sort().join("\u0000");
}

function normalizeSkillQueueCommandPayload(payload) {
  if (
    !hasExactKeys(payload, ["entries", "activate"]) ||
    !Array.isArray(payload.entries) ||
    typeof payload.activate !== "boolean" ||
    payload.entries.length > skillQueueRuntime.SKILLQUEUE_MAX_NUM_SKILLS
  ) {
    throw new TypeError("invalid skill queue command payload");
  }
  const entries = payload.entries.map((entry) => {
    if (!hasExactKeys(entry, ["typeID", "toLevel"])) {
      throw new TypeError("invalid skill queue command entry");
    }
    const typeID = entry.typeID;
    const toLevel = entry.toLevel;
    if (
      typeof typeID !== "number" ||
      !Number.isSafeInteger(typeID) ||
      typeID <= 0 ||
      typeof toLevel !== "number" ||
      !Number.isSafeInteger(toLevel) ||
      toLevel < 1 ||
      toLevel > 5
    ) {
      throw new TypeError("invalid skill queue command entry");
    }
    return { typeID, toLevel };
  });
  return { entries, activate: payload.activate };
}

function webCallError(code, message) {
  const error = new Error(message);
  error.name = "WebGatewayCallError";
  error.code = code;
  error.statusCode = WEB_CALL_ERROR_STATUS_CODES[code] || 502;
  return error;
}

// The BFF sends session state as plain JSON scalars (`userid`, and later
// `characterID`/`charid`, `stationid`, ...). The gateway materializes the
// duck-typed browser-backed session object around them server-side; a live
// session object never crosses HTTP.
function normalizeWebCallSessionFields(sessionFields) {
  if (!isPlainObject(sessionFields)) {
    throw webCallError(
      "CALL_INVALID",
      "Call session must be a JSON object of session fields.",
    );
  }
  const normalized = {};
  for (const [key, value] of Object.entries(sessionFields)) {
    const valueType = typeof value;
    if (
      value !== null &&
      valueType !== "number" &&
      valueType !== "string" &&
      valueType !== "boolean"
    ) {
      throw webCallError(
        "CALL_INVALID",
        `Call session field "${key}" must be a JSON scalar.`,
      );
    }
    normalized[key] = value;
  }
  const userid = Number(normalized.userid);
  if (!Number.isSafeInteger(userid) || userid <= 0) {
    throw webCallError(
      "CALL_INVALID",
      "Call session requires a positive integer userid.",
    );
  }
  normalized.userid = userid;
  return normalized;
}

function normalizeWebCallRequest(request) {
  const call = isPlainObject(request) ? request : {};
  const service = typeof call.service === "string" ? call.service.trim() : "";
  const method = typeof call.method === "string" ? call.method.trim() : "";
  if (!service || !method) {
    throw webCallError(
      "CALL_INVALID",
      "Call requires non-empty service and method names.",
    );
  }
  if (call.args !== undefined && !Array.isArray(call.args)) {
    throw webCallError("CALL_INVALID", "Call args must be an array.");
  }
  if (
    call.kwargs !== undefined &&
    call.kwargs !== null &&
    !isPlainObject(call.kwargs)
  ) {
    throw webCallError(
      "CALL_INVALID",
      "Call kwargs must be a JSON object or null.",
    );
  }
  return {
    service,
    method,
    args: call.args === undefined ? [] : call.args,
    kwargs: call.kwargs === undefined || call.kwargs === null ? null : call.kwargs,
    confirm: call.confirm,
    sessionFields: normalizeWebCallSessionFields(
      call.session === undefined ? {} : call.session,
    ),
  };
}

// Retail-shaped handler results may carry BigInt longs (e.g. cached-call
// version FILETIMEs) that plain JSON cannot represent without precision loss.
// The bridge wire encoding is: BigInt -> decimal string; Buffers use Node's
// default {type:"Buffer",data:[...]} JSON form. Documented in the web repo's
// docs/bridge-wire-contract.md.
function encodeJsonSafeCallValue(value) {
  if (value === undefined || value === null) {
    return value;
  }
  return JSON.parse(JSON.stringify(value, (key, fieldValue) => (
    typeof fieldValue === "bigint" ? fieldValue.toString() : fieldValue
  )));
}

// Extract the bound-object OID strings ("N=<node>:<id>") a Handle_ returned.
// Mirrors network/packetDispatcher._scanAndRegisterOIDs: a bound object is a
// { type:"substruct", value:{ type:"substream", value:[oidString, filetime] } }
// carried directly, or nested inside a MachoBindObject 2-tuple
// [oidSubstruct, callResult]. The first OID discovered depth-first is the
// primary handle the browser (via the BFF) will address; any additional OIDs
// (e.g. a nested GetInventory bound object) are registered too so a stale
// second-level reference still resolves. Order-preserving and de-duplicated.
function extractBoundObjectOIDs(value, output = [], seen = new Set(), depth = 0) {
  if (depth > 8 || value === null || typeof value !== "object") {
    return output;
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      extractBoundObjectOIDs(entry, output, seen, depth + 1);
    }
    return output;
  }
  if (value.type === "substruct" && value.value) {
    const substream =
      value.value.type === "substream" ? value.value.value : value.value;
    if (
      Array.isArray(substream) &&
      typeof substream[0] === "string" &&
      substream[0].startsWith("N=") &&
      !seen.has(substream[0])
    ) {
      seen.add(substream[0]);
      output.push(substream[0]);
    }
  }
  for (const entryValue of Object.values(value)) {
    if (entryValue && typeof entryValue === "object") {
      extractBoundObjectOIDs(entryValue, output, seen, depth + 1);
    }
  }
  return output;
}

// Duck-typed browser-backed session: the same plain-object shape the parity
// tests under server/tests/ hand to Handle_* directly, with a capture hook
// mirroring ClientSession.sendServiceNotification(serviceName, methodName,
// payloadTuple, kwargs). Captured notifications are returned in the call
// response; event-channel forwarding is a later goal.
function materializeBrowserBackedSession(sessionFields, notifications) {
  return {
    ...sessionFields,
    sendServiceNotification(serviceName, methodName, payloadTuple = [], kwargs = null) {
      notifications.push({
        service: serviceName === undefined ? null : serviceName,
        method: methodName === undefined ? null : methodName,
        args: Array.isArray(payloadTuple) ? payloadTuple : [payloadTuple],
        kwargs: kwargs === undefined ? null : kwargs,
      });
    },
  };
}

// Persistent browser-backed session (web-client goal R2): the same duck-typed
// plain-object session shape the parity tests hand to Handle_SelectCharacterID
// (see server/tests/characterControlLifecycle.test.js buildSession), with all
// three ClientSession notification surfaces captured into the session's
// accumulating backlog. The session is registered in the live session
// registry, so EveJS's own duplicate-login and character-control rules treat
// it exactly like a retail client session.
// A late-bound push sink for the notification capture stubs. The session object
// must exist before SelectCharacterID runs, but the bridgeSessionID that keys
// the push stream is only minted after it succeeds — so the stubs write through
// this indirection, which is a no-op until the stream is bound. Notifications
// captured before binding are still on `notifications` and still drain onto the
// select response, so nothing is lost.
function createNotificationSink() {
  let publish = null;
  return {
    bind(fn) {
      publish = typeof fn === "function" ? fn : null;
    },
    emit(notification) {
      if (!publish) {
        return;
      }
      try {
        publish(notification);
      } catch {
        // ignored: push delivery is best effort and must never affect the authoritative
        // handler call or the response drain.
      }
    },
  };
}

function materializePersistentBrowserSession(
  sessionFields,
  notifications,
  clientID,
  notificationSink = null,
) {
  const sink = notificationSink || { emit() {} };
  return {
    ...sessionFields,
    userName:
      (typeof sessionFields.userName === "string" && sessionFields.userName) ||
      `web:${sessionFields.userid}`,
    clientID,
    characterID: 0,
    charid: null,
    characterName: "",
    stationid: null,
    stationID: null,
    structureid: null,
    structureID: null,
    connectTime: Date.now(),
    lastActivity: Date.now(),
    // Duck socket: marks the session live for the session registry; retail
    // takeover (evictPriorSession) destroys it like a real socket.
    socket: {
      destroyed: false,
      destroy() {
        this.destroyed = true;
      },
    },
    // ClientSession.sendServiceNotification(serviceName, methodName, payloadTuple, kwargs)
    sendServiceNotification(serviceName, methodName, payloadTuple = [], kwargs = null) {
      const notification = {
        kind: "service",
        service: serviceName === undefined ? null : serviceName,
        method: methodName === undefined ? null : methodName,
        args: Array.isArray(payloadTuple) ? payloadTuple : [payloadTuple],
        kwargs: kwargs === undefined ? null : kwargs,
      };
      notifications.push(notification);
      sink.emit(notification);
    },
    // ClientSession.sendNotification(notifyType, idType, payloadTuple)
    sendNotification(notifyType, idType, payloadTuple = []) {
      // Candidate F (web-companion starvation fix): the browser client has NO
      // DoDestinyUpdate behavior — it polls space/snapshot for its overview and
      // ignores Destiny frames on both the drain backlog and the push stream
      // (web/src/app/flow.ts applyPushedNotification acts only on fleet/scanner/
      // OnGodmaShipEffect/OnItemsChanged/OnDamageMessage, never DoDestinyUpdate).
      // Capturing it anyway cost one full-payload object + one deep JSON clone
      // (encodeJsonSafeCallValue) into the 256-frame ring at 10 Hz per session.
      // Acknowledge delivery (return, which michelleContract treats as accepted)
      // WITHOUT backlog/ring capture. Visibility membership and every commit
      // gated on successful delivery are upstream of here and unchanged.
      if (notifyType === DESTINY_NOTIFICATION_NAME_FOR_SUPPRESSION) {
        // A character batch's third element is the session's Dogma events
        // (OnTarget, OnDamageMessage, OnGodmaShipEffect: destiny/dispatch/
        // batchDelivery.js). Pass them on as the OnMultiEvent the server sends
        // when there is no batch, or a kill's OnTarget "Exploding" never arrives.
        const dogma = Array.isArray(payloadTuple) ? payloadTuple[2] : null;
        if (Array.isArray(dogma) && dogma.length > 0) {
          this.sendNotification("OnMultiEvent", idType, buildOnMultiEventPayloadFromPairs(dogma));
        }
        return;
      }
      const notification = {
        kind: "client",
        service: null,
        method: notifyType === undefined ? null : String(notifyType),
        idType: idType === undefined ? null : idType,
        args: Array.isArray(payloadTuple) ? payloadTuple : [payloadTuple],
        kwargs: null,
      };
      notifications.push(notification);
      sink.emit(notification);
    },
    // ClientSession.sendSessionChange(changes, options)
    sendSessionChange(changes) {
      const notification = {
        kind: "sessionchange",
        service: null,
        method: "OnSessionChanged",
        args: [changes === undefined ? null : changes],
        kwargs: null,
      };
      notifications.push(notification);
      sink.emit(notification);
      // As ClientSession does: the tales of the system the session has come to.
      sendTaleDataAfterSessionChange(this, changes || {});
    },
  };
}

// A handler refusal thrown as a macho-wrapped eveexceptions.UserError (the
// retail refusal shape, e.g. "<name> is already online." from
// Handle_SelectCharacterID). Returns the user-facing text, or "" when the
// error is not a wrapped user error.
function readWrappedUserErrorRefusal(error) {
  const payload = error && error.machoErrorResponse &&
    error.machoErrorResponse.payload;
  const header = payload && Array.isArray(payload.header)
    ? payload.header
    : [];
  const className = String(header[0] && header[0].value || "");
  if (className !== "eveexceptions.UserError") {
    return "";
  }
  const args = Array.isArray(header[1]) ? header[1] : [];
  const code = typeof args[0] === "string" ? args[0] : "";
  const dict = args[1];
  const entries = dict && Array.isArray(dict.entries) ? dict.entries : [];
  // The prose the handler refused with. `info` is the classic UserError key;
  // `notify` is the CustomNotify shape —
  // throwWrappedUserError("CustomNotify", { notify: "<sentence>" }) — which
  // over 130 handlers across the services use, industry's deliver and cancel
  // among them ("That industry job is not ready yet.", "You do not have access
  // to that industry job."). Reading only `info` threw all of that away and
  // surfaced the bare code "CustomNotify" to the player, which is both jargon
  // and useless; the whole point of CALL_REFUSED is to carry the handler's OWN
  // words, so both keys are read here.
  const proseEntry = entries.find(
    (entry) =>
      Array.isArray(entry) && (entry[0] === "info" || entry[0] === "notify") && entry[1],
  );
  if (proseEntry) {
    return String(proseEntry[1]);
  }
  // A STRUCTURED refusal: some handlers refuse with a machine-readable list of
  // reasons instead of a prose `info` string. industry's
  // throwIndustryValidationError is the case that matters here — it raises a
  // UserError whose code is a bare "IndustryValidationError" and whose real
  // content is an `errors` list of (KeyVal{value,name}, args) tuples. Without
  // this branch the caller receives that bare code and knows only THAT the
  // install was refused, not WHY — so a client would have to invent a cause or
  // say nothing useful.
  //
  // The names appended here are the SERVER'S OWN (MISSING_MATERIAL,
  // ACCOUNT_FUNDS, SLOTS_FULL, ...). Nothing is interpreted or reworded: the
  // refusal reads "IndustryValidationError: MISSING_MATERIAL, ACCOUNT_FUNDS",
  // and turning those names into a player-facing sentence is the client's
  // presentation job.
  const reasons = readStructuredRefusalReasons(entries);
  return reasons.length > 0 ? `${code}: ${reasons.join(", ")}` : code;
}

/**
 * Pull the `name` out of each entry of a UserError's `errors` list. Each entry
 * is a tuple whose first element is a util.KeyVal carrying {value, name}; a
 * malformed or unnamed entry is skipped rather than guessed at. Capped so a
 * pathological error list can never blow up the refusal message.
 */
const STRUCTURED_REFUSAL_REASON_LIMIT = 8;

function readStructuredRefusalReasons(entries) {
  const errorsEntry = entries.find(
    (entry) => Array.isArray(entry) && entry[0] === "errors" && entry[1],
  );
  const errorList = errorsEntry && errorsEntry[1];
  const items =
    errorList && Array.isArray(errorList.items) ? errorList.items : [];
  const names = [];
  for (const item of items) {
    if (names.length >= STRUCTURED_REFUSAL_REASON_LIMIT) {
      break;
    }
    const tupleItems = item && Array.isArray(item.items) ? item.items : [];
    const keyVal = tupleItems[0];
    const keyValEntries =
      keyVal && keyVal.args && Array.isArray(keyVal.args.entries)
        ? keyVal.args.entries
        : [];
    const nameEntry = keyValEntries.find(
      (entry) => Array.isArray(entry) && entry[0] === "name" && entry[1],
    );
    if (nameEntry && !names.includes(String(nameEntry[1]))) {
      names.push(String(nameEntry[1]));
    }
  }
  return names;
}

// Map a handler dispatch failure to a typed wire error: retail user-facing
// refusals surface as CALL_REFUSED with the handler's own message (never
// pre-empted or reimplemented — the handler already ran and refused);
// everything else is CALL_FAILED with a truncated detail.
function toWebCallDispatchError(error, service, method) {
  const refusal = readWrappedUserErrorRefusal(error);
  if (refusal) {
    return webCallError("CALL_REFUSED", refusal);
  }
  const detail = String(error && error.message ? error.message : error)
    .slice(0, WEB_CALL_FAILURE_DETAIL_LIMIT);
  return webCallError("CALL_FAILED", `${service}.${method} failed: ${detail}`);
}

// --- R11 space snapshot projection ----------------------------------------
// Pure read-side helpers for the overview + ship HUD. They only READ space
// entities the runtime handed us and copy scalars into a flat JSON row; they
// never mutate game state and nothing here is a game mechanic. The gateway
// calls space/runtime.js + space/combat/damage.js; it must never modify them.

/** A finite number, or `fallback`. */
function spaceNumber(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

/** A finite 0-1 ratio, or null when the entity does not carry one. */
function spaceRatio(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) {
    return null;
  }
  return Math.min(1, Math.max(0, numeric));
}

/** A {x,y,z} vector projected as plain finite numbers. */
function spaceVector(value) {
  const source = value && typeof value === "object" ? value : {};
  return {
    x: spaceNumber(source.x, 0),
    y: spaceNumber(source.y, 0),
    z: spaceNumber(source.z, 0),
  };
}

/**
 * The three health layers as REMAINING fractions (0-1), the same convention
 * retail's ballpark `damageState` uses: shield is the stored charge fraction,
 * armor and hull are 1 - their damage fractions. Entities with no condition
 * state (a stargate, a planet) get nulls, and the UI simply shows no bars.
 */
function spaceHealthRatios(entity) {
  const condition =
    entity && entity.conditionState && typeof entity.conditionState === "object"
      ? entity.conditionState
      : null;
  if (!condition) {
    return { shield: null, armor: null, hull: null };
  }
  const armorDamage = spaceRatio(condition.armorDamage);
  const hullDamage = spaceRatio(condition.damage);
  return {
    shield: spaceRatio(condition.shieldCharge),
    armor: armorDamage === null ? null : 1 - armorDamage,
    hull: hullDamage === null ? null : 1 - hullDamage,
  };
}

/**
 * Refresh presentation fields before projecting, exactly as the runtime's own
 * ensureInitialBallpark does before it builds a slim payload. The runtime
 * exposes these helpers only through its `_testing` bag; since the gateway may
 * CALL the space runtime but never modify it, we use the handles that exist and
 * treat their absence as "project what we already have".
 */
function refreshSpacePresentationFields(spaceRuntime, egoEntity, entities) {
  const testing =
    spaceRuntime && spaceRuntime._testing && typeof spaceRuntime._testing === "object"
      ? spaceRuntime._testing
      : null;
  if (!testing) {
    return;
  }
  try {
    if (egoEntity && typeof testing.refreshShipPresentationFieldsForTesting === "function") {
      testing.refreshShipPresentationFieldsForTesting(egoEntity);
    }
    if (
      Array.isArray(entities) &&
      typeof testing.refreshEntitiesForSlimPayloadForTesting === "function"
    ) {
      testing.refreshEntitiesForSlimPayloadForTesting(entities);
    }
  } catch {
    // ignored: a refresh failure must not fail the read — the projection below still
    // reports the last integrated position/identity for every ball.
  }
}

/**
 * R25 slice A: what a drone in space is DOING, as a word rather than a number.
 *
 * The activity numbers (0 idle, 1 combat, 2 mining, …) belong to the drone
 * runtime, so they are read FROM IT — `droneRuntime` exports every STATE_*
 * constant, and this map is keyed off those exports rather than off literals
 * copied out of it. If the runtime is not loadable in this process the drone
 * still projects; it simply reports a null activity ("unknown"), never "idle",
 * because telling a player their drones are idle when we could not look is
 * exactly the lie that gets a ship killed.
 */
function droneActivityWord(entity) {
  let states = null;
  try {
    states = require(path.join(__dirname, "../../services/drone/droneRuntime"));
  } catch {
    // ignored: the drone runtime is not loaded in this process; null reports the activity as unknown, never idle
    return null;
  }
  if (!states) {
    return null;
  }
  const raw = Number(entity && entity.activityState);
  if (!Number.isFinite(raw)) {
    return null;
  }
  const byState = new Map([
    [Number(states.STATE_IDLE), "idle"],
    [Number(states.STATE_COMBAT), "fighting"],
    [Number(states.STATE_MINING), "mining"],
    [Number(states.STATE_APPROACHING), "approaching"],
    [Number(states.STATE_DEPARTING), "returning"],
    [Number(states.STATE_PURSUIT), "chasing"],
    [Number(states.STATE_SALVAGING), "salvaging"],
  ]);
  return byState.has(raw) ? byState.get(raw) : null;
}

/**
 * One overview row: the identity/position fields retail pairs a ball with its
 * slimItem for, plus the ship-ish fields when the ball is a ship. Distance,
 * sorting and filtering are deliberately NOT computed here — the browser does
 * that from `position`, exactly as the retail client does.
 */
function projectSpaceEntity(entity, egoItemID = 0, mineableStateFor = null) {
  if (!entity || typeof entity !== "object") {
    return null;
  }
  const itemID = spaceNumber(entity.itemID, 0);
  if (itemID <= 0) {
    return null;
  }
  const health = spaceHealthRatios(entity);
  const row = {
    kind: typeof entity.kind === "string" ? entity.kind : null,
    itemID,
    typeID: spaceNumber(entity.slimTypeID, spaceNumber(entity.typeID, 0)) || null,
    groupID: spaceNumber(entity.slimGroupID, spaceNumber(entity.groupID, 0)) || null,
    categoryID:
      spaceNumber(entity.slimCategoryID, spaceNumber(entity.categoryID, 0)) || null,
    // The runtime's own display name for the ball (a celestial's itemName, a
    // ship's slimName). The browser still resolves TYPE/GROUP names through the
    // name cache; this is the per-object name where one exists.
    name: String(entity.slimName || entity.itemName || "") || null,
    ownerID: spaceNumber(entity.ownerID, 0) || null,
    radius: spaceNumber(entity.radius, 0),
    position: spaceVector(entity.position),
    velocity: spaceVector(entity.velocity),
    // True for the player's own ship, so the overview can mark/skip itself.
    isSelf: egoItemID > 0 && itemID === egoItemID,
    shieldRatio: health.shield,
    armorRatio: health.armor,
    hullRatio: health.hull,
  };
  if (entity.kind === "ship" || entity.kind === "structure") {
    row.characterID = spaceNumber(entity.characterID, 0) || null;
    row.corporationID = spaceNumber(entity.corporationID, 0) || null;
    row.allianceID = spaceNumber(entity.allianceID, 0) || null;
    row.securityStatus = Number.isFinite(Number(entity.securityStatus))
      ? Number(entity.securityStatus)
      : null;
    row.maxVelocity = spaceNumber(entity.maxVelocity, 0) || null;
    row.mode = typeof entity.mode === "string" ? entity.mode : null;
    row.targetEntityID = spaceNumber(entity.targetEntityID, 0) || null;
    row.capacitorRatio = spaceRatio(entity.capacitorChargeRatio);
    // R25 slice B: IS THIS A PERSON OR A PIRATE?
    //
    // ⚠ A belt rat is `kind: "ship"`. Not "npc", not "rat" — the SAME kind as
    // the player parked next to you, built through the same buildShipEntity*
    // path, carrying the same position/health/velocity fields. Nothing already
    // in this row separates them, which is why these two are the only new
    // projected fields in R25 and why they are projected at all.
    //
    // `nativeNpc` is the flag the NPC service stamps on every entity it
    // materializes (nativeNpcService.applyNativeRuntimeNpcPresentation), and it
    // is the honest, whole answer to "is a person flying this?".
    //
    // ⚠ characterID === 0 would ALMOST work and is the trap: a structure and a
    // corp-owned ball also carry characterID 0, so a page built on it labels
    // harmless things as threats and eventually gets ignored.
    row.isNpc = entity.nativeNpc === true;
    // WHICH KIND of NPC, because "not a player" is not the same as "hostile".
    // The runtime's own enum: "npc" (pirates and the like — the thing that
    // shoots a miner), "concord" (law enforcement, which does not), "drifter".
    // Passed through verbatim; the browser owns the player-facing wording, so
    // the word "Pirate" is decided once, where a player can read it, rather
    // than being invented here and again downstream.
    row.npcEntityType =
      typeof entity.npcEntityType === "string" && entity.npcEntityType.length > 0
        ? entity.npcEntityType
        : null;
    // IS THIS SHIP AN ORE-COMPRESSION FACILITY RIGHT NOW?
    //
    // ⚠ THIS IS PARITY, NOT A NEW IDEA. The retail client is already told: the
    // ship's slim item carries `compression_facility_typelists`
    // (space/destiny/index.js) whenever the hull is running an Industrial Core
    // plus a compression module, which is exactly what makes it a facility for
    // `inSpaceCompressionMgr.CompressItemInSpace`. Without it here, a web client
    // could only find a facility by TRYING the call against every ship on grid
    // and reading the silence — and the server answers a refusal and a
    // not-compressible item identically (both null), so it could never say why.
    //
    // `rangeMeters` is the widest range across the live typelists, which is the
    // number the server's own range check uses; the typelist ids ride along so a
    // caller can tell WHICH families a facility handles. Null (field absent) means
    // "not a facility", never "range unknown" — a caller must not read a missing
    // reading as an open door.
    const compressionTypelists = Array.isArray(entity.compressionFacilityTypelists)
      ? entity.compressionFacilityTypelists
      : null;
    if (compressionTypelists && compressionTypelists.length > 0) {
      const ranges = compressionTypelists.map((entry) => spaceNumber(entry && entry[1], 0));
      row.compressionFacility = {
        rangeMeters: Math.max(0, ...ranges) || null,
        typeListIDs: compressionTypelists
          .map((entry) => spaceNumber(entry && entry[0], 0))
          .filter((id) => id > 0),
      };
    } else {
      row.compressionFacility = null;
    }
  }
  // R25 slice A: a drone in space. The generic row above already carries the
  // drone's NAME and its `ownerID` (the character it belongs to); what is
  // missing is which SHIP is flying it and what it is doing right now.
  //
  // `controllerID` is the authority on "is this mine": ownerID says who owns
  // the drone, controllerID says which hull is commanding it, and after a
  // ship swap those are not the same question. Both are projected so the
  // caller can ask either.
  if (entity.kind === "drone") {
    row.controllerID = spaceNumber(entity.controllerID, 0) || null;
    row.controllerOwnerID = spaceNumber(entity.controllerOwnerID, 0) || null;
    // What it is doing, as a word (see droneActivityWord). NULL means "we could
    // not tell", never "idle".
    row.droneActivity = droneActivityWord(entity);
    // The ball it is acting ON, so the page can name the rock or the rat a
    // drone is busy with instead of reporting a bare "mining".
    row.targetEntityID = spaceNumber(entity.targetID, 0) || null;
  }
  // R23 slice B: a rock is a mining target, so the overview needs three fields
  // the generic row above does not carry. `name`/`typeID` already resolve to the
  // ORE (slimName is "Veldspar", slimTypeID is the ore typeID) because the
  // asteroid entity stamps them that way; what is missing is which ore the laser
  // actually yields, which belt the rock belongs to, and HOW MUCH IS LEFT.
  //
  // remainingQuantity lives in the scene's mining runtime state, not on the
  // ball, so it arrives through a lookup the caller supplies. When that lookup
  // is absent, or has no record for this rock, the field stays NULL and the page
  // renders "unknown". A zero here would be a LIE — it reads as a mined-out
  // rock, and would send a player past a full belt.
  if (entity.kind === "asteroid") {
    row.miningYieldTypeID = spaceNumber(entity.miningYieldTypeID, 0) || null;
    row.beltID = spaceNumber(entity.beltID, 0) || null;
    let remaining = null;
    if (typeof mineableStateFor === "function") {
      const state = mineableStateFor(itemID);
      if (state && Number.isFinite(Number(state.remainingQuantity))) {
        remaining = Math.max(0, Math.trunc(Number(state.remainingQuantity)));
      }
    }
    row.remainingQuantity = remaining;
  }
  return row;
}

/**
 * A read-only `itemID -> mineable state` lookup for the scene being projected.
 *
 * This CALLS the mining runtime's own state reader — the same one the survey
 * scanner (`miningScanMgr.perform_scan`) uses — and never reimplements or
 * mutates any of it. If the mining runtime is not present in this process, or
 * the read throws, the lookup answers null for every rock and the projection
 * reports `remainingQuantity: null` (unknown) rather than a made-up number.
 */
function buildMineableStateLookup(scene) {
  if (!scene) {
    return null;
  }
  let miningRuntimeState = null;
  try {
    miningRuntimeState = require(
      path.join(__dirname, "../../services/mining/miningRuntimeState"),
    );
  } catch {
    // ignored: the mining state is not loaded in this process; null means no mineable reader
    return null;
  }
  if (!miningRuntimeState || typeof miningRuntimeState.getMineableState !== "function") {
    return null;
  }
  return (itemID) => {
    try {
      return miningRuntimeState.getMineableState(scene, itemID);
    } catch {
      // ignored: null means the mineable state is unknown
      return null;
    }
  };
}

/**
 * The active ship's HUD numbers: max shield/armor/hull capacities from the
 * combat helper (`getEntityMaxHealthLayers`, the dogma-backed capacities) paired
 * with the live remaining fractions on the ship's condition state, plus the
 * capacitor charge ratio. This is the retail split — the HUD reads the ship
 * item, not the ballpark.
 */
/**
 * How damaged each fitted module is, as `{itemID: 0..1}` — 1 being burnt out.
 *
 * ⚠ WITHOUT THIS, OVERLOADING IS BLIND. Heat is what damages a module, and the
 * only other route this number takes to a client is an `OnModuleAttributeChanges`
 * push carrying dogma attribute 3 — a lossy channel the browser cannot rebuild
 * a full picture from, and one that says nothing at all about damage a module
 * already had when the session started.
 *
 * `null` (not `{}`) when the fitted items cannot be read: an empty map means
 * "nothing is damaged", and reporting that for a reading we did not get would
 * tell a player their guns are fine when we simply could not look.
 */
function projectModuleDamage(entity) {
  let fittedItems = null;
  if (Array.isArray(entity.fittedItems)) {
    fittedItems = entity.fittedItems;
  } else {
    try {
      const fitting = require(path.join(__dirname, "../../services/fitting/liveFittingState"));
      if (fitting && typeof fitting.getFittedModuleItems === "function") {
        const characterID = spaceNumber(entity.ownerID, 0) || spaceNumber(entity.characterID, 0);
        const shipID = spaceNumber(entity.itemID, 0);
        if (characterID > 0 && shipID > 0) {
          fittedItems = fitting.getFittedModuleItems(characterID, shipID);
        }
      }
    } catch {
      // ignored: fall through to null — "we could not look".
    }
  }
  if (!Array.isArray(fittedItems)) {
    return null;
  }
  const damage = {};
  for (const item of fittedItems) {
    const itemID = spaceNumber(item && item.itemID, 0);
    if (itemID <= 0) {
      continue;
    }
    const state = item && item.moduleState;
    const ratio = spaceNumber(state && state.damage, 0);
    // Burnt out is the same thing the runtime calls incapacitated; report it as
    // a full 1 so a client never has to know both spellings.
    const incapacitated = Boolean(state && state.incapacitated === true);
    const clamped = incapacitated ? 1 : Math.max(0, Math.min(1, ratio));
    if (clamped > 0) {
      damage[String(itemID)] = clamped;
    }
  }
  return damage;
}

/**
 * The ship's WEAPON BANKS as `{masterID: [slaveID, …]}`.
 *
 * ⚠ WITHOUT THIS THE RACK SHOWS THE WRONG THING. dogmaService's Handle_Activate
 * silently redirects a banked weapon to its bank MASTER, and the snapshot's
 * activeModuleIDs then names only the master — so on a banked fit, clicking a
 * slave tile fires the whole group while that tile never lights, and the player
 * sees a click that appears to have done nothing.
 *
 * `null` when the banks cannot be read, which is NOT `{}`: an empty object is
 * "no weapons are banked", and a rack that assumed that would go back to
 * mis-reporting every banked fit.
 */
function projectWeaponBanks(entity) {
  const shipID = spaceNumber(entity.itemID, 0);
  if (shipID <= 0) {
    return null;
  }
  try {
    const grouping = require(path.join(
      __dirname,
      "../../services/moduleGrouping/moduleGroupingState",
    ));
    if (!grouping || typeof grouping.getShipWeaponBanks !== "function") {
      return null;
    }
    const banks = grouping.getShipWeaponBanks(shipID);
    if (!banks || typeof banks !== "object") {
      return null;
    }
    const projected = {};
    for (const [masterID, slaves] of Object.entries(banks)) {
      const master = spaceNumber(masterID, 0);
      if (master <= 0 || !Array.isArray(slaves)) {
        continue;
      }
      const members = slaves
        .map((slaveID) => spaceNumber(slaveID, 0))
        .filter((slaveID) => slaveID > 0 && slaveID !== master)
        .sort((left, right) => left - right);
      projected[String(master)] = members;
    }
    return projected;
  } catch {
    // ignored: null means the weapon banks are unknown; the projection still reports the rest
    return null;
  }
}

function projectActiveShipStatus(entity) {
  if (!entity || typeof entity !== "object") {
    return null;
  }
  let maxLayers = null;
  try {
    const damage = require(path.join(__dirname, "../../space/combat/damage"));
    if (damage && typeof damage.getEntityMaxHealthLayers === "function") {
      maxLayers = damage.getEntityMaxHealthLayers(entity);
    }
  } catch {
    // ignored: no capacities available: the ratios below are still the real HUD bars.
  }
  const health = spaceHealthRatios(entity);
  return {
    itemID: spaceNumber(entity.itemID, 0) || null,
    typeID: spaceNumber(entity.slimTypeID, spaceNumber(entity.typeID, 0)) || null,
    name: String(entity.slimName || entity.itemName || "") || null,
    mode: typeof entity.mode === "string" ? entity.mode : null,
    maxVelocity: spaceNumber(entity.maxVelocity, 0) || null,
    // R13: the ship's own hull radius, so the browser can compute the SURFACE
    // distance the server measures with — max(0, centre-to-centre - rA - rB),
    // the same formula as services/drone/droneRuntime.js. Without the ego
    // radius the browser can only measure centre-to-centre and would decide
    // jump/dock/approach at slightly the wrong ranges.
    radius: spaceNumber(entity.radius, 0),
    position: spaceVector(entity.position),
    velocity: spaceVector(entity.velocity),
    shieldRatio: health.shield,
    armorRatio: health.armor,
    hullRatio: health.hull,
    capacitorRatio: spaceRatio(entity.capacitorChargeRatio),
    shieldCapacity: maxLayers ? spaceNumber(maxLayers.shield, 0) : null,
    armorCapacity: maxLayers ? spaceNumber(maxLayers.armor, 0) : null,
    hullCapacity: maxLayers ? spaceNumber(maxLayers.structure, 0) : null,
    // R23: which fitted modules are CYCLING right now, straight off the ship
    // entity's own active-effect map. This is the server's truth, not the
    // browser's memory of what it clicked — without it the page could only show
    // "you pressed the button", which would keep claiming a laser is running
    // after the server short-cycled it (target lost, hold full, out of range).
    // Empty list = nothing running; the field is never absent while in space.
    activeModuleIDs:
      entity.activeModuleEffects instanceof Map
        ? [...entity.activeModuleEffects.keys()]
            .map((moduleID) => spaceNumber(moduleID, 0))
            .filter((moduleID) => moduleID > 0)
            .sort((left, right) => left - right)
        : [],
    // Which fitted modules are OVERLOADED right now — the same shape and the
    // same reasoning as activeModuleIDs above, off the ship entity's own
    // overload-effect map (runtime.js ensureEntityOverloadModuleEffects).
    //
    // Overloading is a state the browser cannot otherwise see at all: it
    // survives across calls, the server ends it on its own when a module burns
    // out, and a client that only remembered what it clicked would keep showing
    // heat on a module the server had already stopped. Empty list = nothing
    // overloaded; the field is never absent while in space, so [] is a real
    // answer rather than "unknown".
    overloadedModuleIDs:
      entity.overloadModuleEffects instanceof Map
        ? [...entity.overloadModuleEffects.keys()]
            .map((moduleID) => spaceNumber(moduleID, 0))
            .filter((moduleID) => moduleID > 0)
            .sort((left, right) => left - right)
        : [],
    // How damaged each module is, {itemID: 0..1}. Only damaged modules appear,
    // so an empty object means "everything is intact" and null means the fitted
    // items could not be read — see projectModuleDamage.
    moduleDamage: projectModuleDamage(entity),
    // {masterID: [slaveID, …]} — see projectWeaponBanks. {} means nothing is
    // banked; null means the banks could not be read.
    weaponBanks: projectWeaponBanks(entity),
  };
}

// R4 deferred call responses. Some handlers (agentMgr.Handle_DoAction on a
// decline) do not return a value; they return buildDeferredCallResponse(startFn)
// and let the packet dispatcher drive completion by calling startFn with the
// live dispatcher + packet, so the handler can send its own call/error
// response(s) — often only after a client round-trip (the
// OnAgentProvisionalResponse YesNo confirmation). The synchronous browser
// bridge has no packet or dispatcher, so it supplies an ADAPTER dispatcher that
// captures whatever response(s) the handler emits and drives the deferred to
// completion in-process. The browser-backed session has no
// sendClientCallRequest, so a decline degrades to the handler's own
// no-client-available fallback (a direct decline) and completes synchronously.
// If a deferred flow emits only an interim provisional placeholder and no final
// response (it is genuinely still waiting on a client round-trip the bridge
// cannot service), the caller refuses it with CALL_DEFERRED_UNSUPPORTED rather
// than returning the broken deferred wrapper as a result.
async function driveDeferredCallResponse(deferred, context) {
  const captured = [];
  const adapterDispatcher = {
    serviceManager: context.serviceManager,
    _sendCallResponse(
      _packet,
      result,
      _session,
      _responseServiceName,
      _responsePerfMeta,
      responseOptions = {},
    ) {
      captured.push({
        kind: "call",
        result,
        responseOptions: isPlainObject(responseOptions) ? responseOptions : {},
      });
    },
    _sendErrorResponse(_packet, machoError) {
      captured.push({ kind: "error", machoError });
    },
  };
  const adapterPacket = {
    source: { callID: 0 },
    dest: {},
    oob: null,
    userID: (context.session && context.session.userid) || null,
  };
  if (typeof deferred.start === "function") {
    await Promise.resolve(
      deferred.start({
        dispatcher: adapterDispatcher,
        packet: adapterPacket,
        session: context.session,
        service: context.serviceInstance,
        call: context.call,
        responseServiceName: context.serviceName,
        responsePerfMeta: null,
      }),
    );
  }
  return captured;
}

// An emitted response carrying a "provisional" named-payload entry is the
// interim OnAgentProvisionalResponse placeholder retail sends before the client
// round-trip resolves — not the final result.
function isProvisionalDeferredResponse(entry) {
  const namedPayloadEntries =
    entry &&
    entry.responseOptions &&
    Array.isArray(entry.responseOptions.namedPayloadEntries)
      ? entry.responseOptions.namedPayloadEntries
      : [];
  return namedPayloadEntries.some(
    (pair) => Array.isArray(pair) && String(pair[0]) === "provisional",
  );
}

// The real result of a driven deferred call is the LAST non-provisional call
// response the handler emitted. If it emitted only a provisional (or nothing),
// the flow is still waiting on a client round-trip the synchronous bridge
// cannot service -> typed CALL_DEFERRED_UNSUPPORTED refusal (never a broken
// deferred wrapper).
function resolveDeferredCallResult(captured, serviceName, method) {
  const finalResponses = captured.filter(
    (entry) => entry.kind === "call" && !isProvisionalDeferredResponse(entry),
  );
  if (finalResponses.length > 0) {
    return finalResponses[finalResponses.length - 1].result;
  }
  throw webCallError(
    "CALL_DEFERRED_UNSUPPORTED",
    `${serviceName}.${method} returned a deferred response that requires a ` +
      "client round-trip the browser bridge cannot service.",
  );
}

// Faithful retail afterCallResponse (network/packetDispatcher.js): after a
// successful, NON-deferred dispatch the dispatcher invokes
// service.afterCallResponse so a service can run post-response side effects
// (invbroker's docked-fitting bootstrap + deferred session-change flush, ship's
// safe-logoff completion). The browser bridge previously skipped this; mirror
// it here in a try/catch so a post-response side effect can never turn a good
// call into a failure. Ordering matches retail's "after the response is
// composed": any notifications afterCallResponse queues on a persistent session
// land in the next drain, not this response.
async function invokeAfterCallResponse(serviceInstance, call, session, result) {
  if (
    !serviceInstance ||
    typeof serviceInstance.afterCallResponse !== "function"
  ) {
    return;
  }
  try {
    await Promise.resolve(
      serviceInstance.afterCallResponse(call.method, session, {
        args: call.args,
        kwargs: call.kwargs,
        result,
      }),
    );
  } catch (error) {
    log.warn(
      `[EvejsWebGateway] afterCallResponse failed for ` +
        `${call.service}.${call.method}: ${error && error.message}`,
    );
  }
}

function normalizePiRestartCommandPayload(payload) {
  if (!hasExactKeys(payload, ["planetID"])) {
    throw new TypeError("invalid PI restart command payload");
  }
  const planetID = payload.planetID;
  if (
    typeof planetID !== "number" ||
    !Number.isSafeInteger(planetID) ||
    planetID < 0
  ) {
    throw new TypeError("invalid PI restart command payload");
  }
  return { planetID };
}

function readWrappedUserErrorCode(error) {
  const payload = error && error.machoErrorResponse &&
    error.machoErrorResponse.payload;
  const header = payload && Array.isArray(payload.header)
    ? payload.header
    : [];
  const className = String(header[0] && header[0].value || "");
  const args = Array.isArray(header[1]) ? header[1] : [];
  const code = typeof args[0] === "string" ? args[0] : "";
  return className === "eveexceptions.UserError" &&
    PUBLIC_SKILL_QUEUE_ERROR_CODES.has(code)
    ? code
    : "";
}

function mapSkillQueuePublicError(error) {
  const code = readWrappedUserErrorCode(error);
  return code
    ? {
        code,
        message: `Skill queue command was rejected: ${code}.`,
        statusCode: 400,
      }
    : null;
}

function mapPiRestartPublicError(error) {
  const code = String(error && (error.code || error.message) || "");
  return PUBLIC_PI_RESTART_ERROR_CODES.has(code)
    ? {
        code,
        message: `PI extractor restart command was rejected: ${code}.`,
        statusCode: 400,
      }
    : null;
}

function requireSuccessfulFlush(result, label) {
  if (!result || result.success !== true) {
    log.error(`[EvejsWebGateway] ${label} durable flush failed`);
    throw new Error(`${label} durable flush failed`);
  }
}

function readRootTable(table) {
  const result = gameStore.read(table, "/");
  return result.success && result.data && typeof result.data === "object"
    ? result.data
    : {};
}

function readTableEntry(table, key) {
  const result = gameStore.read(table, `/${key}`);
  return result.success ? result.data : null;
}

function normalizeAccountRecord(username, record) {
  if (!record || typeof record !== "object") {
    return null;
  }
  const accountID = Number(record.id || record.accountID || 0);
  if (accountID <= 0) {
    return null;
  }
  return {
    username: String(username || record.username || ""),
    accountID,
    role: String(record.role || "0"),
    chatRole: String(record.chatRole || record.role || "0"),
    banned: record.banned === true,
  };
}

function listAccounts() {
  return Object.entries(readRootTable("accounts"))
    .map(([username, record]) => normalizeAccountRecord(username, record))
    .filter(Boolean)
    .sort((left, right) => left.username.localeCompare(right.username));
}

function getAccountByUsername(username) {
  const normalizedUsername = String(username || "").trim();
  return normalizedUsername
    ? normalizeAccountRecord(
      normalizedUsername,
      readTableEntry("accounts", normalizedUsername),
    )
    : null;
}

function getAccountByID(accountID) {
  const numericAccountID = Number(accountID);
  return numericAccountID > 0
    ? listAccounts().find((account) => account.accountID === numericAccountID) || null
    : null;
}

// The accounts table is keyed by username and each record lives at the JSON
// pointer `/<username>`, so the charset here exists only to keep a username
// from carrying pointer metacharacters ("/", "~"), spaces, or control
// characters into the store path — no positional rules beyond that.
// Everything the dev server's existing accounts use (letters, digits, "_",
// ".", "-", "@") passes.
const WEB_ACCOUNT_USERNAME_PATTERN = /^[A-Za-z0-9_.@-]{1,64}$/;

function accountCreateError(code, message) {
  const error = new Error(message);
  error.name = "WebGatewayAccountCreateError";
  error.code = code;
  return error;
}

// Web account auto-create (web-client goal R2). Mirrors the handshake's
// devAutoCreateAccounts branch: same reserved id, same GM/admin-by-default
// role record, same owner-module write + synchronous flush. Idempotent on
// purpose — a username that already exists answers the existing account with
// `created: false`, so two racing logins cannot double-create.
//
// The stored passwordhash is empty: the web login never sees a password hash,
// and the emulator's login path does not check one while
// devSkipPasswordValidation is on. (If password validation is ever turned on,
// a web-created account needs its hash set via the retail path or the
// ConfigEditor before the retail client can log into it.)
function createAccount(username) {
  const normalizedUsername = String(username || "").trim();
  if (!WEB_ACCOUNT_USERNAME_PATTERN.test(normalizedUsername)) {
    throw accountCreateError(
      "ACCOUNT_INVALID",
      "Account username must be 1-64 characters of letters, digits, _ . @ or -, with no spaces.",
    );
  }
  const existing = getAccountByUsername(normalizedUsername);
  if (existing) {
    return { account: existing, created: false };
  }
  if (config.devAutoCreateAccounts !== true) {
    throw accountCreateError(
      "ACCOUNT_CREATE_DISABLED",
      "Account auto-create is disabled (devAutoCreateAccounts is off).",
    );
  }
  const record = buildPersistedAccountRoleRecord({
    passwordhash: "",
    id: reserveAccountID(),
    // Parity with the handshake's auto-create: new dev-server accounts are
    // GM/admin by default; demote via the ConfigEditor Server Database tab.
    isGM: true,
    chatRole: roleToString(DEFAULT_CHAT_ROLE),
    banned: false,
  });
  const written = accountStore.writeAccountRecord(normalizedUsername, record);
  if (written && written.success === false) {
    throw accountCreateError(
      "ACCOUNT_CREATE_FAILED",
      "Account record write failed.",
    );
  }
  requireSuccessfulFlush(accountStore.flushAccounts(), "web account create");
  log.info(
    `[EvejsWebGateway] Account "${normalizedUsername}" auto-created for the web login (id ${record.id})`,
  );
  return {
    account: normalizeAccountRecord(normalizedUsername, record),
    created: true,
  };
}

function normalizeCharacterRecord(characterID, record) {
  if (!record || typeof record !== "object") {
    return null;
  }
  const numericCharacterID = Number(
    characterID || record.characterID || record.charID || 0,
  );
  const accountID = Number(record.accountId || record.accountID || record.userid || 0);
  if (numericCharacterID <= 0 || accountID <= 0) {
    return null;
  }
  return {
    key: String(numericCharacterID),
    value: {
      ...cloneValue(record),
      characterID: numericCharacterID,
    },
    accountID,
    characterID: numericCharacterID,
    characterName: String(
      record.characterName || `Character ${numericCharacterID}`,
    ),
  };
}

function getCharacter(characterID) {
  const numericCharacterID = Number(characterID);
  return numericCharacterID > 0
    ? normalizeCharacterRecord(
      numericCharacterID,
      readTableEntry("characters", numericCharacterID),
    )
    : null;
}

function listCharacters(accountID) {
  const numericAccountID = Number(accountID);
  if (numericAccountID <= 0) {
    return [];
  }
  return Object.entries(readRootTable("characters"))
    .map(([characterID, record]) => normalizeCharacterRecord(characterID, record))
    .filter((entry) => entry && entry.accountID === numericAccountID)
    .sort((left, right) => left.characterName.localeCompare(right.characterName))
    .map((entry) => entry.value);
}

function getNumericID(record, keys) {
  for (const key of keys) {
    const value = Number(record && record[key]);
    if (value > 0) {
      return value;
    }
  }
  return 0;
}

function listItemsForCharacter(characterID) {
  const allItems = Object.values(readRootTable("items"))
    .filter((record) => record && typeof record === "object");
  const byItemID = new Map();
  for (const item of allItems) {
    const itemID = getNumericID(item, ["itemID", "shipID"]);
    if (itemID > 0) {
      byItemID.set(itemID, item);
    }
  }
  const selected = new Map();
  for (const item of allItems) {
    if (getNumericID(item, ["ownerID", "ownerid"]) === characterID) {
      const itemID = getNumericID(item, ["itemID", "shipID"]);
      if (itemID > 0) {
        selected.set(itemID, item);
      }
    }
  }
  const queue = [...selected.values()];
  for (let index = 0; index < queue.length && selected.size < SNAPSHOT_ITEM_LIMIT; index += 1) {
    const parent = byItemID.get(
      getNumericID(queue[index], ["locationID", "locationid"]),
    );
    const parentID = getNumericID(parent, ["itemID", "shipID"]);
    if (parentID > 0 && !selected.has(parentID)) {
      selected.set(parentID, parent);
      queue.push(parent);
    }
  }
  return Object.fromEntries(
    [...selected.entries()].map(([itemID, item]) => [String(itemID), cloneValue(item)]),
  );
}

function buildIndustryJobsForCharacter(characterID) {
  const state = readRootTable("industryJobs");
  const jobs = state.jobs && typeof state.jobs === "object" ? state.jobs : state;
  return {
    jobs: Object.fromEntries(
      Object.entries(jobs || {})
        .filter(([, job]) => (
          Number(job && job.ownerID) === characterID ||
          Number(job && job.installerID) === characterID
        ))
        .map(([jobID, job]) => [jobID, cloneValue(job)]),
    ),
  };
}

function buildPlanetRuntimeForCharacter(characterID) {
  const state = readRootTable("planetRuntimeState");
  const coloniesByKey = {};
  const launchesByID = {};
  const resourcesByPlanetID = {};
  for (const [key, colony] of Object.entries(state.coloniesByKey || {})) {
    if (Number(colony && colony.ownerID) !== characterID) {
      continue;
    }
    coloniesByKey[key] = cloneValue(colony);
    const planetID = Number(colony && colony.planetID) || 0;
    if (planetID > 0 && state.resourcesByPlanetID && state.resourcesByPlanetID[String(planetID)]) {
      resourcesByPlanetID[String(planetID)] = cloneValue(
        state.resourcesByPlanetID[String(planetID)],
      );
    }
  }
  for (const [launchID, launch] of Object.entries(state.launchesByID || {})) {
    if (Number(launch && launch.ownerID) === characterID) {
      launchesByID[launchID] = cloneValue(launch);
    }
  }
  return {
    schemaVersion: Number(state.schemaVersion || 1),
    resourcesByPlanetID,
    coloniesByKey,
    launchesByID,
    acceptedNetworkEditsByKey: {},
    nextIDs: cloneValue(state.nextIDs || {}),
  };
}

function sanitizeQueueEntry(entry) {
  return {
    queuePosition: Number(entry && entry.queuePosition) || 0,
    trainingTypeID: Number(entry && entry.trainingTypeID) || 0,
    trainingToLevel: Number(entry && entry.trainingToLevel) || 0,
    trainingStartSP: Number(entry && entry.trainingStartSP) || 0,
    trainingDestinationSP: Number(entry && entry.trainingDestinationSP) || 0,
    trainingStartTime: entry && entry.trainingStartTime
      ? String(entry.trainingStartTime)
      : null,
    trainingEndTime: entry && entry.trainingEndTime
      ? String(entry.trainingEndTime)
      : null,
    skillPointsPerMinute: Number(entry && entry.skillPointsPerMinute) || 0,
  };
}

function sanitizeQueueSnapshot(snapshot) {
  return {
    characterID: Number(snapshot && snapshot.characterID) || 0,
    accountID: Number(snapshot && snapshot.accountID) || 0,
    active: Boolean(snapshot && snapshot.active),
    queueEntries: Array.isArray(snapshot && snapshot.queueEntries)
      ? snapshot.queueEntries.map(sanitizeQueueEntry)
      : [],
    queueEndTime: snapshot && snapshot.queueEndTime
      ? String(snapshot.queueEndTime)
      : null,
    currentEntry: snapshot && snapshot.currentEntry
      ? sanitizeQueueEntry(snapshot.currentEntry)
      : null,
    freeSkillPoints: Math.max(0, Number(snapshot && snapshot.freeSkillPoints) || 0),
  };
}

// --- R28: the skill sheet ---------------------------------------------------
//
// A purpose-built read for the browser's Skills panel, in the same spirit as
// /space/snapshot and /market/station-asks: the authority the client needs,
// already resolved, so the browser is never handed a marshaled Rowset to decode
// or — far worse — a formula to re-implement.
//
// EVERY NUMBER HERE IS THE SERVER'S. Level thresholds come from
// skillTrainingMath.getSkillPointsForLevel (CALLED, never copied: the classic
// round(rank * 250 * sqrt(32)^(level-1)) curve lives in exactly one place and
// this is not it). Current SP comes from getQueueSnapshot's `projectedSkills`,
// which already overlays the live progress of whatever is training, so the
// skill in training reports the SP it has THIS INSTANT rather than the SP it
// had when training began. Queue times come from the queue itself.
//
// TIME IS CONVERTED, NOT INVENTED. Every instant leaves here as epoch
// milliseconds converted from the server's own Win32 FILETIME, and `serverNowMs`
// is that same clock sampled in the same read. A client can therefore measure
// its own offset from the server once per read and interpolate a countdown
// between reads without ever guessing what "now" means on this machine.
const FILETIME_EPOCH_TICKS = 116444736000000000n;
const SKILL_SHEET_MAX_LEVEL = 5;

function fileTimeToEpochMs(value) {
  if (value === null || value === undefined || value === "") {
    return null;
  }
  let ticks;
  try {
    ticks = typeof value === "bigint" ? value : BigInt(String(value));
  } catch {
    // ignored: not a FILETIME value; null means no time
    return null;
  }
  if (ticks <= 0n) {
    return null;
  }
  return Number((ticks - FILETIME_EPOCH_TICKS) / 10000n);
}

function skillSheetQueueEntry(entry, rate) {
  return {
    queuePosition: Number(entry && entry.queuePosition) || 0,
    typeID: Number(entry && entry.trainingTypeID) || 0,
    toLevel: Number(entry && entry.trainingToLevel) || 0,
    startSP: Number(entry && entry.trainingStartSP) || 0,
    destinationSP: Number(entry && entry.trainingDestinationSP) || 0,
    startTimeMs: fileTimeToEpochMs(entry && entry.trainingStartTime),
    endTimeMs: fileTimeToEpochMs(entry && entry.trainingEndTime),
    // Only the CURRENT entry carries a rate on the runtime snapshot; a later
    // entry reports 0 rather than a rate borrowed from the head of the queue,
    // because its attributes-at-the-time are not knowable now.
    skillPointsPerMinute: Number(rate) || 0,
  };
}

function buildSkillSheet(accountID, characterID) {
  const account = getAccountByID(accountID);
  const character = getCharacter(characterID);
  if (!account || !character || character.accountID !== account.accountID) {
    return null;
  }
  const numericCharacterID = character.characterID;
  const skillsTable = readTableEntry("skills", numericCharacterID) || {};

  let queue = null;
  let queueWarning = null;
  let projectedByTypeID = new Map();
  try {
    const snapshot = skillQueueRuntime.getQueueSnapshot(numericCharacterID);
    const currentRate = snapshot && snapshot.currentEntry
      ? Number(snapshot.currentEntry.skillPointsPerMinute) || 0
      : 0;
    const entries = Array.isArray(snapshot && snapshot.queueEntries)
      ? snapshot.queueEntries
      : [];
    queue = {
      active: Boolean(snapshot && snapshot.active),
      entries: entries.map((entry, index) =>
        skillSheetQueueEntry(entry, index === 0 ? currentRate : 0),
      ),
      endTimeMs: fileTimeToEpochMs(snapshot && snapshot.queueEndTime),
      maxEntries: Number(skillQueueRuntime.SKILLQUEUE_MAX_NUM_SKILLS) || 0,
    };
    projectedByTypeID = new Map(
      (Array.isArray(snapshot && snapshot.projectedSkills) ? snapshot.projectedSkills : [])
        .map((record) => [Number(record && record.typeID) || 0, record]),
    );
  } catch (error) {
    queueWarning = error && error.message ? error.message : "skill queue unavailable";
  }

  const skills = [];
  for (const [key, record] of Object.entries(skillsTable)) {
    const typeID = Number(record && record.typeID) || Number(key) || 0;
    if (typeID <= 0) {
      continue;
    }
    const projected = projectedByTypeID.get(typeID) || null;
    const rank = skillTrainingMath.normalizeSkillRank(
      record && record.skillRank,
    );
    const levelSkillPoints = [];
    for (let level = 1; level <= SKILL_SHEET_MAX_LEVEL; level += 1) {
      levelSkillPoints.push(
        Number(skillTrainingMath.getSkillPointsForLevel(rank, level)) || 0,
      );
    }
    skills.push({
      typeID,
      name: String((record && record.itemName) || ""),
      groupName: String((record && record.groupName) || ""),
      // The TRAINED level is what the player has; a partially-trained level is
      // reported by skillPoints sitting between two thresholds, never by
      // rounding the level up.
      level: Number(
        (projected && projected.trainedSkillLevel) ?? (record && record.trainedSkillLevel) ?? 0,
      ) || 0,
      rank,
      skillPoints: Number(
        (projected && projected.skillPoints) ?? (record && record.skillPoints) ?? 0,
      ) || 0,
      levelSkillPoints,
      inTraining: Boolean(projected && projected.inTraining),
    });
  }
  skills.sort((left, right) => left.name.localeCompare(right.name));

  return {
    characterID: numericCharacterID,
    characterName: String(character.value.characterName || ""),
    totalSkillPoints: Math.max(0, Number(character.value.skillPoints) || 0),
    freeSkillPoints: Math.max(0, Number(character.value.freeSkillPoints) || 0),
    serverNowMs: fileTimeToEpochMs(skillTrainingMath.getNowFileTime()),
    skills,
    queue,
    queueWarning,
  };
}

function sanitizeCharacterControlSnapshot(snapshot, characterID = 0, stateVersion = "") {
  const normalizedState = String(snapshot && snapshot.controlState || "");
  const normalizedStateVersion = typeof stateVersion === "string"
    ? stateVersion
    : "";
  if (
    !["offline", "retail_client", "browser_pilot"].includes(normalizedState) ||
    !normalizedStateVersion ||
    normalizedStateVersion.length > 512
  ) {
    const error = new Error("Authoritative character control is unavailable.");
    error.name = "CharacterControlError";
    error.code = "CHARACTER_CONTROL_UNAVAILABLE";
    error.statusCode = 503;
    throw error;
  }
  const controlState = normalizedState;
  const transport = controlState === "retail_client"
    ? "tcp"
    : controlState === "browser_pilot"
      ? "web"
      : null;
  return {
    characterID: Number(snapshot && snapshot.characterID) || Number(characterID) || 0,
    online: controlState !== "offline",
    controlState,
    transport,
    leaseExpiresAt:
      controlState === "browser_pilot" && snapshot && snapshot.leaseExpiresAt
        ? String(snapshot.leaseExpiresAt)
        : null,
    stateVersion: normalizedStateVersion,
  };
}

function buildSnapshot(accountID, characterID, stateVersion) {
  const account = getAccountByID(accountID);
  const character = getCharacter(characterID);
  if (!account || !character || character.accountID !== account.accountID) {
    return null;
  }
  let queueSnapshot = null;
  let queueSnapshotWarning = null;
  try {
    queueSnapshot = sanitizeQueueSnapshot(
      skillQueueRuntime.getQueueSnapshot(character.characterID),
    );
  } catch (error) {
    queueSnapshotWarning = error && error.message
      ? error.message
      : "skill queue unavailable";
  }
  return {
    source: "evejs-web-gateway",
    apiVersion: 1,
    stateVersion,
    account,
    accounts: { [account.username]: account },
    characters: { [String(character.characterID)]: cloneValue(character.value) },
    skills: {
      [String(character.characterID)]: cloneValue(
        readTableEntry("skills", character.characterID) || {},
      ),
    },
    skillQueues: {
      [String(character.characterID)]: cloneValue(
        readTableEntry("skillQueues", character.characterID) || {},
      ),
    },
    queueSnapshot,
    queueSnapshotWarning,
    items: listItemsForCharacter(character.characterID),
    industryJobs: buildIndustryJobsForCharacter(character.characterID),
    planetRuntimeState: buildPlanetRuntimeForCharacter(character.characterID),
  };
}

function getDefaultCharacterRuntimes() {
  if (defaultCharacterRuntimes) {
    return defaultCharacterRuntimes;
  }
  let characterEvents = null;
  const characterCommands = createCharacterCommandRuntime({
    controlRuntime: characterControlRuntime,
    isCommandIDRetained(characterID, commandID) {
      return Boolean(
        characterEvents &&
        characterEvents.hasRetainedCommandID(characterID, commandID)
      );
    },
    onReceiptCached(settlement) {
      if (characterEvents) {
        characterEvents.publishCommandSettlement(settlement);
      }
    },
    commandDefinitions: {
      [CHARACTER_COMMAND_TYPES.SAVE_SKILL_QUEUE]: {
        authorizationPolicy: AUTHORIZATION_POLICIES.OFFLINE_COMPANION,
        normalizePayload: normalizeSkillQueueCommandPayload,
        mapPublicError: mapSkillQueuePublicError,
        handler({ characterID, payload }) {
          const snapshot = skillQueueRuntime.saveQueue(
            characterID,
            payload.entries,
            {
              activate: payload.activate,
              emitNotifications: true,
            },
          );
          requireSuccessfulFlush(
            gameStore.flushTablesSync(["skillQueues", "skills", "characters"]),
            "skill queue",
          );
          const sanitized = sanitizeQueueSnapshot(snapshot);
          log.info(
            `[EvejsWebGateway] skill queue saved characterID=${characterID} ` +
              `entries=${payload.entries.length} active=${sanitized.active}`,
          );
          return sanitized;
        },
      },
      [CHARACTER_COMMAND_TYPES.RESTART_PI_EXTRACTORS]: {
        authorizationPolicy: AUTHORIZATION_POLICIES.OFFLINE_COMPANION,
        normalizePayload: normalizePiRestartCommandPayload,
        mapPublicError: mapPiRestartPublicError,
        handler({ characterID, payload }) {
          const summary = planetRuntime.restartExtractorsForCharacter(characterID, {
            planetID: payload.planetID,
          });
          requireSuccessfulFlush(
            gameStore.flushTablesSync(["planetRuntimeState"]),
            "PI extractor restart",
          );
          log.info(
            `[EvejsWebGateway] PI extractors restarted characterID=${characterID} ` +
              `colonies=${summary.colonyCount} restarted=${summary.restartedCount}`,
          );
          return summary;
        },
      },
    },
  });
  characterEvents = createCharacterEventRuntime({
    controlRuntime: characterControlRuntime,
    getStateVersion: characterCommands.getStateVersion,
  });
  defaultCharacterRuntimes = Object.freeze({
    characterCommands,
    characterEvents,
  });
  return defaultCharacterRuntimes;
}

function createEvejsWebGatewayRuntime({
  serviceManager,
  characterCommandRuntime,
  characterEventRuntime,
  browserSessionIdleTtlMs,
  browserSessionSweepIntervalMs,
  sessionEventRuntime,
  now,
} = {}) {
  if (Boolean(characterCommandRuntime) !== Boolean(characterEventRuntime)) {
    throw new TypeError(
      "custom gateway command and event runtimes must be supplied together",
    );
  }
  const defaults = characterCommandRuntime
    ? null
    : getDefaultCharacterRuntimes();
  const usesDefaultRuntimes = Boolean(defaults);
  const characterCommands = characterCommandRuntime || defaults.characterCommands;
  const characterEvents = characterEventRuntime || defaults.characterEvents;
  const dependencies = Object.freeze({
    serviceManager: Boolean(serviceManager && typeof serviceManager.lookup === "function"),
    gameStore: Boolean(
      gameStore &&
      typeof gameStore.read === "function"
    ),
    skillQueue: Boolean(
      typeof skillQueueRuntime.getQueueSnapshot === "function" &&
      typeof skillQueueRuntime.normalizeQueueInput === "function" &&
      typeof skillQueueRuntime.saveQueue === "function"
    ),
    // R28: the skill SHEET needs the SP curve and the server clock on top of
    // the queue runtime. Reported separately so a client can tell "no queue
    // runtime" from "no training maths" instead of guessing.
    skillSheet: Boolean(
      typeof skillTrainingMath.getSkillPointsForLevel === "function" &&
      typeof skillTrainingMath.normalizeSkillRank === "function" &&
      typeof skillTrainingMath.getNowFileTime === "function"
    ),
    planetaryInteraction: typeof planetRuntime.restartExtractorsForCharacter === "function",
    onlinePresence: typeof onlineRuntime.isCharacterOnline === "function",
    characterControl: Boolean(
      characterControlRuntime &&
      typeof characterControlRuntime.getCharacterControlSnapshot === "function" &&
      typeof characterControlRuntime.claimBrowserControl === "function" &&
      typeof characterControlRuntime.renewBrowserControl === "function" &&
      typeof characterControlRuntime.releaseBrowserControl === "function" &&
      characterCommands &&
      typeof characterCommands.getStateVersion === "function" &&
      typeof characterCommands.submitCommand === "function" &&
      typeof characterCommands.shutdown === "function"
    ),
    characterEvents: Boolean(
      characterEvents &&
      typeof characterEvents.subscribe === "function" &&
      typeof characterEvents.hasRetainedCommandID === "function" &&
      typeof characterEvents.getDiagnostics === "function" &&
      typeof characterEvents.shutdown === "function"
    ),
    market: Boolean(
      marketDaemonClient &&
      typeof marketDaemonClient.startupCheck === "function" &&
      typeof marketDaemonClient.call === "function"
    ),
  });
  if (!Object.values(dependencies).every(Boolean)) {
    throw new TypeError("gateway runtime requires all authoritative dependencies");
  }

  let stopped = false;

  // --- Persistent browser-backed session store (web-client goal R2) --------
  // Keyed by an opaque gateway-minted bridgeSessionID; each entry maps to a
  // live registered session object plus its accumulating notification
  // backlog. The store lives only in this runtime's process memory.
  const browserSessions = new Map();
  const idleTtlMs =
    Number.isSafeInteger(browserSessionIdleTtlMs) && browserSessionIdleTtlMs > 0
      ? browserSessionIdleTtlMs
      : DEFAULT_BROWSER_SESSION_IDLE_TTL_MS;
  const sweepIntervalMs =
    Number.isSafeInteger(browserSessionSweepIntervalMs) &&
    browserSessionSweepIntervalMs > 0
      ? browserSessionSweepIntervalMs
      : DEFAULT_BROWSER_SESSION_SWEEP_INTERVAL_MS;
  const nowMs = typeof now === "function" ? now : Date.now;
  let browserSessionClientIDCounter = 0;
  let sweepHandle = null;

  // --- Bridge-session push stream (goal R10 / roadmap G6) ------------------
  // One epoch/sequence stream per bridgeSessionID carrying the notifications
  // the capture stubs record and the chat messages the chat emitters publish.
  // ADDITIVE ONLY: every `notifications.splice(0)` drain below is untouched, so
  // a browser with no push connection behaves exactly as before and a reconnect
  // gap can never lose data the next response would have carried.
  const sessionEvents = sessionEventRuntime || createSessionEventRuntime();

  // TEMPORARY DIAGNOSTIC wiring (web-companion starvation investigation).
  // Lets the 1 Hz sampler read live per-session backlog + push-ring depth
  // without importing the runtime. No-op unless EVEJS_COMPANION_DIAG=1.
  if (companionDiag.ENABLED) {
    companionDiag.registerSessionStateProvider(() => {
      let maxBacklog = 0;
      let sumBacklog = 0;
      let maxBoundHandles = 0;
      for (const entry of browserSessions.values()) {
        const n = Array.isArray(entry.notifications)
          ? entry.notifications.length
          : 0;
        sumBacklog += n;
        if (n > maxBacklog) maxBacklog = n;
        const h = entry.boundHandles ? entry.boundHandles.size : 0;
        if (h > maxBoundHandles) maxBoundHandles = h;
      }
      return (
        `sessions=${browserSessions.size} backlog(max/sum)=` +
        `${maxBacklog}/${sumBacklog} maxBoundHandles=${maxBoundHandles}`
      );
    });
    companionDiag.registerWsStateProvider(() => {
      let d = {};
      try {
        d = sessionEvents.getDiagnostics() || {};
      } catch {
        d = {};
      }
      return (
        `push streams=${d.streamCount || 0} subs=${d.subscriberCount || 0} ` +
        `maxHistory=${d.maxHistory || 0} maxPending=${d.maxPending || 0}`
      );
    });
  }

  function stopBrowserSessionSweep() {
    if (sweepHandle !== null) {
      clearInterval(sweepHandle);
      sweepHandle = null;
    }
  }

  function startBrowserSessionSweep() {
    if (sweepHandle !== null || stopped || browserSessions.size === 0) {
      return;
    }
    // b23 L3: a slow run is named in the [TickGap] line (utils/mainThreadBlockLedger.wrapTimer).
    sweepHandle = setInterval(
      require("../../utils/mainThreadBlockLedger").wrapTimer("webGateway.sessionSweep", expireIdleBrowserSessions), sweepIntervalMs);
    if (sweepHandle && typeof sweepHandle.unref === "function") {
      sweepHandle.unref();
    }
  }

  // A session evicted by EveJS's own mechanics (retail login takeover runs
  // evictPriorSession -> disconnectCharacterSession on it) is already offline;
  // the store entry just needs to be dropped.
  function isDefunctBrowserSession(entry) {
    return (
      entry.session._characterControlDisconnected === true ||
      Boolean(entry.session.socket && entry.session.socket.destroyed === true)
    );
  }

  // End a persistent session the same way a retail socket close ends one:
  // services/_shared/sessionDisconnect runs the canonical logoff persistence,
  // guest-list departure, space/trade/chat cleanup, and character-control
  // release. Calling the existing mechanic is bridge glue; nothing here
  // reimplements it.
  function teardownBrowserSession(entry, lifecycleReason) {
    browserSessions.delete(entry.bridgeSessionID);
    // Close the push stream with the session: a subscriber still attached is
    // told the session ended rather than being left on a stream that can never
    // produce another frame.
    try {
      sessionEvents.dropStream(entry.bridgeSessionID, lifecycleReason);
    } catch {
      // ignored: stream teardown must never block the authoritative disconnect path.
    }
    const session = entry.session;
    const characterID = Number(session.characterID || session.charid || 0) || 0;
    try {
      if (characterID > 0 && session._characterControlDisconnected !== true) {
        // Lazy require mirrors charService's evictPriorSession pattern and
        // keeps this module's load graph unchanged for proxy-only processes.
        const { disconnectCharacterSession } = require(path.join(
          __dirname,
          "../../services/_shared/sessionDisconnect",
        ));
        disconnectCharacterSession(session, {
          broadcast: true,
          clearSession: true,
          lifecycleReason,
        });
        log.info(
          `[EvejsWebGateway] Browser session ended characterID=${characterID} ` +
            `reason=${lifecycleReason}`,
        );
      }
    } finally {
      // Release the bound-object OIDs this session held from the shared
      // service-manager registry (retail does this via the client's
      // ClientHasReleasedTheseObjects on disconnect). Nothing else references
      // them once the session is gone.
      if (entry.boundHandles instanceof Map) {
        for (const handleEntry of entry.boundHandles.values()) {
          const oids = Array.isArray(handleEntry.oids)
            ? handleEntry.oids
            : [handleEntry.oid];
          for (const oid of oids) {
            try {
              if (typeof serviceManager.unregisterBoundObject === "function") {
                serviceManager.unregisterBoundObject(oid, { session });
              }
            } catch {
              // ignored: best-effort release; teardown must complete for every handle.
            }
          }
        }
        entry.boundHandles.clear();
      }
      sessionRegistry.unregister(session);
      if (session.socket && typeof session.socket.destroy === "function") {
        session.socket.destroy();
      } else if (session.socket) {
        session.socket.destroyed = true;
      }
      if (browserSessions.size === 0) {
        stopBrowserSessionSweep();
      }
    }
    return characterID;
  }

  // A session with a live push subscriber is in use even when it has issued no
  // calls — a docked browser can legitimately receive events for hours without
  // calling anything. Refreshing (rather than skipping) means the idle window
  // restarts from the moment the last subscriber detaches.
  function refreshIfSubscribed(entry) {
    if (!sessionEvents.hasSubscribers(entry.bridgeSessionID)) {
      return false;
    }
    entry.lastUsedAtMs = nowMs();
    return true;
  }

  function expireIdleBrowserSessions() {
    const cutoffMs = nowMs() - idleTtlMs;
    let reaped = 0;
    for (const entry of [...browserSessions.values()]) {
      if (isDefunctBrowserSession(entry)) {
        teardownBrowserSession(entry, "browser_session_defunct");
        reaped += 1;
      } else if (entry.lastUsedAtMs <= cutoffMs && !refreshIfSubscribed(entry)) {
        teardownBrowserSession(entry, "browser_session_expired");
        reaped += 1;
      }
    }
    return reaped;
  }

  // Resolve a bridgeSessionID to its live entry. Expired or externally-evicted
  // entries are torn down on access and reported as SESSION_NOT_FOUND, as is a
  // userid that does not match the entry (opaque on purpose).
  function getBrowserSessionEntry(bridgeSessionID, userid) {
    const entry = browserSessions.get(bridgeSessionID);
    if (!entry) {
      throw webCallError(
        "SESSION_NOT_FOUND",
        "Unknown, expired, or released bridge session.",
      );
    }
    if (isDefunctBrowserSession(entry)) {
      teardownBrowserSession(entry, "browser_session_defunct");
      throw webCallError(
        "SESSION_NOT_FOUND",
        "Unknown, expired, or released bridge session.",
      );
    }
    if (nowMs() - entry.lastUsedAtMs > idleTtlMs && !refreshIfSubscribed(entry)) {
      teardownBrowserSession(entry, "browser_session_expired");
      throw webCallError(
        "SESSION_NOT_FOUND",
        "Unknown, expired, or released bridge session.",
      );
    }
    if (userid !== undefined && Number(userid) !== entry.userid) {
      throw webCallError(
        "SESSION_NOT_FOUND",
        "Unknown, expired, or released bridge session.",
      );
    }
    return entry;
  }

  function normalizeBridgeSessionID(value) {
    if (typeof value !== "string" || !value.trim()) {
      throw webCallError(
        "CALL_INVALID",
        "bridgeSessionID must be a non-empty string.",
      );
    }
    return value.trim();
  }

  function normalizeBoundHandle(value) {
    if (typeof value !== "string" || !value.trim()) {
      throw webCallError(
        "CALL_INVALID",
        "boundHandle must be a non-empty string.",
      );
    }
    return value.trim();
  }

  function discardMintedSession(session) {
    sessionRegistry.unregister(session);
    if (session.socket) {
      session.socket.destroyed = true;
    }
  }

  return Object.freeze({
    dependencies,
    getStatus() {
      const accounts = listAccounts();
      return {
        hasAccounts: true,
        hasCharacters: true,
        hasSkills: true,
        accountCount: accounts.length,
        characterCount: Object.keys(readRootTable("characters")).length,
      };
    },
    listAccounts,
    getAccountByUsername,
    getAccountByID,
    createAccount,
    listCharacters,
    getCharacter,
    buildSnapshot(accountID, characterID) {
      return buildSnapshot(
        accountID,
        characterID,
        characterCommands.getStateVersion(characterID),
      );
    },
    // R28: the skill sheet + queue as plain JSON, with the SP thresholds and
    // the server's clock resolved. Ownership is the caller's to check (the
    // route does it, exactly like /snapshot); a mismatch answers null.
    buildSkillSheet(accountID, characterID) {
      return buildSkillSheet(accountID, characterID);
    },
    isCharacterOnline(characterID) {
      return Boolean(onlineRuntime.isCharacterOnline(characterID));
    },
    getCharacterControlStatus(characterID) {
      return sanitizeCharacterControlSnapshot(
        characterControlRuntime.getCharacterControlSnapshot(characterID),
        characterID,
        characterCommands.getStateVersion(characterID),
      );
    },
    claimBrowserControl(characterID, controllerID) {
      const result = characterControlRuntime.claimBrowserControl(
        characterID,
        controllerID,
      );
      return {
        control: sanitizeCharacterControlSnapshot(
          result.control,
          characterID,
          characterCommands.getStateVersion(characterID),
        ),
        credentials: {
          leaseID: result.credentials.leaseID,
          leaseSecret: result.credentials.leaseSecret,
        },
      };
    },
    renewBrowserControl(characterID, controllerID, leaseID, leaseSecret) {
      const result = characterControlRuntime.renewBrowserControl(
        characterID,
        controllerID,
        leaseID,
        leaseSecret,
      );
      return {
        control: sanitizeCharacterControlSnapshot(
          result.control,
          characterID,
          characterCommands.getStateVersion(characterID),
        ),
      };
    },
    releaseBrowserControl(characterID, controllerID, leaseID, leaseSecret) {
      const result = characterControlRuntime.releaseBrowserControl(
        characterID,
        controllerID,
        leaseID,
        leaseSecret,
      );
      return {
        control: sanitizeCharacterControlSnapshot(
          result.control,
          characterID,
          characterCommands.getStateVersion(characterID),
        ),
      };
    },
    async submitSkillQueueSaveCommand(characterID, envelope) {
      const outcome = await characterCommands.submitCommand(characterID, envelope, {
        requiredType: CHARACTER_COMMAND_TYPES.SAVE_SKILL_QUEUE,
      });
      return {
        snapshot: sanitizeQueueSnapshot(outcome.result),
        stateVersion: outcome.stateVersion,
      };
    },
    async submitPiRestartExtractorsCommand(characterID, envelope) {
      const outcome = await characterCommands.submitCommand(characterID, envelope, {
        requiredType: CHARACTER_COMMAND_TYPES.RESTART_PI_EXTRACTORS,
      });
      return {
        summary: cloneValue(outcome.result),
        stateVersion: outcome.stateVersion,
      };
    },
    subscribeCharacterEvents(characterID, cursor, handlers) {
      if (stopped) {
        throw new Error("Character event stream is unavailable.");
      }
      return characterEvents.subscribe(characterID, cursor, handlers);
    },
    getCharacterEventDiagnostics() {
      return characterEvents.getDiagnostics();
    },
    // --- Bridge-session push stream (goal R10) -----------------------------
    /**
     * Subscribe to a held bridge session's push stream. Authorization is the
     * same rule every other bridge route uses: the bridgeSessionID must resolve
     * to a live entry owned by `userid`, and a foreign or unknown handle is
     * opaquely SESSION_NOT_FOUND. `cursor` ({epoch, sequence}) resumes a prior
     * connection; without a replayable cursor the subscriber gets a snapshot
     * frame telling it to resynchronize by reading.
     */
    /**
     * Resolve + ownership-check a bridge session without subscribing, so the
     * gateway can refuse an unauthorized upgrade with a readable HTTP status
     * before the WebSocket handshake completes. Throws the same opaque
     * SESSION_NOT_FOUND the bridge routes throw.
     */
    authorizeSessionEvents(bridgeSessionID, userid) {
      if (stopped) {
        throw new Error("Bridge session event stream is unavailable.");
      }
      getBrowserSessionEntry(normalizeBridgeSessionID(bridgeSessionID), userid);
      return true;
    },
    subscribeSessionEvents(bridgeSessionID, userid, cursor, handlers) {
      if (stopped) {
        throw new Error("Bridge session event stream is unavailable.");
      }
      const entry = getBrowserSessionEntry(
        normalizeBridgeSessionID(bridgeSessionID),
        userid,
      );
      entry.lastUsedAtMs = nowMs();
      return sessionEvents.subscribe(entry.bridgeSessionID, cursor, handlers);
    },
    getSessionEventDiagnostics() {
      return sessionEvents.getDiagnostics();
    },
    // The thin-bridge invocation path: (service, method, args, kwargs) plus
    // JSON session fields -> the same dispatch seam the retail client hits,
    // `serviceManager.lookup(service).callMethod(method, args, session, kwargs)`,
    // against a gateway-materialized browser-backed session. Deny by default:
    // only explicit WEB_CALL_ALLOWLIST pairs dispatch, and refusal happens
    // before any service lookup.
    async callServiceMethod(request) {
      const call = normalizeWebCallRequest(request);
      // With a bridgeSessionID the call runs on the stored persistent live
      // session (goal R2); without one it runs on a per-call materialized
      // session exactly as in R1.
      const rawBridgeSessionID =
        request && typeof request === "object" ? request.bridgeSessionID : undefined;
      let entry = null;
      let session;
      let notifications;
      if (rawBridgeSessionID !== undefined && rawBridgeSessionID !== null) {
        entry = getBrowserSessionEntry(
          normalizeBridgeSessionID(rawBridgeSessionID),
          call.sessionFields.userid,
        );
        session = entry.session;
        notifications = entry.notifications;
        entry.lastUsedAtMs = nowMs();
        session.lastActivity = Date.now();
      } else {
        notifications = [];
        session = materializeBrowserBackedSession(call.sessionFields, notifications);
      }
      assertAuthorizedWebCall(call, { path: "call", session, persistent: Boolean(entry) });
      const serviceInstance = serviceManager.lookup(call.service);
      if (!serviceInstance || typeof serviceInstance.callMethod !== "function") {
        throw webCallError(
          "CALL_SERVICE_UNAVAILABLE",
          `${call.service} is not available in this process.`,
        );
      }

      let result;
      // A deferred result carries the captured emissions from driving it (an
      // array, possibly empty); null means the dispatch was synchronous.
      let deferredCaptured = null;
      try {
        // TEMPORARY DIAGNOSTIC: time the owner dispatch (no-op unless enabled).
        result = await companionDiag.instrumentCall(
          `${call.service}.${call.method}`,
          entry && Array.isArray(entry.notifications)
            ? entry.notifications.length
            : null,
          () =>
            Promise.resolve(
              serviceInstance.callMethod(
                call.method,
                call.args,
                session,
                call.kwargs,
              ),
            ),
        );
        if (isDeferredCallResponse(result)) {
          deferredCaptured = await driveDeferredCallResponse(result, {
            serviceManager,
            session,
            serviceInstance,
            call,
            serviceName: call.service,
          });
        }
      } catch (error) {
        throw toWebCallDispatchError(error, call.service, call.method);
      }
      // Resolving a driven deferred can raise CALL_DEFERRED_UNSUPPORTED; do it
      // outside the dispatch try so that typed refusal is not remapped to
      // CALL_FAILED.
      if (deferredCaptured) {
        result = resolveDeferredCallResult(
          deferredCaptured,
          call.service,
          call.method,
        );
      }
      let response;
      try {
        response = {
          service: call.service,
          method: call.method,
          result: encodeJsonSafeCallValue(result),
          // Persistent sessions accumulate notifications between calls;
          // returning them drains the backlog (drain-on-read).
          notifications: encodeJsonSafeCallValue(
            entry ? notifications.splice(0) : notifications,
          ),
        };
      } catch {
        throw webCallError(
          "CALL_FAILED",
          `${call.service}.${call.method} returned a result that is not JSON-serializable.`,
        );
      }
      // Retail runs afterCallResponse only for non-deferred dispatches (the
      // packet dispatcher returns before it on a deferred). Mirror that.
      if (!deferredCaptured) {
        await invokeAfterCallResponse(serviceInstance, call, session, result);
      }
      return response;
    },
    // Mint a persistent browser-backed session and bring a character online on
    // it by dispatching the retail tuple charUnboundMgr.SelectCharacterID
    // through the same allowlisted callMethod seam. On success the session
    // stays live in the store under an opaque bridgeSessionID; on refusal or
    // failure the minted session is discarded and nothing leaks.
    async selectCharacter(request) {
      const call = normalizeWebCallRequest({
        service: WEB_SELECT_CHARACTER_CALL.service,
        method: WEB_SELECT_CHARACTER_CALL.method,
        args: request && request.args,
        kwargs: request && request.kwargs,
        confirm: request && request.confirm,
        session: request && request.session,
      });
      assertAuthorizedWebCall(call, { path: "select", session: call.sessionFields });
      const serviceInstance = serviceManager.lookup(call.service);
      if (!serviceInstance || typeof serviceInstance.callMethod !== "function") {
        throw webCallError(
          "CALL_SERVICE_UNAVAILABLE",
          `${call.service} is not available in this process.`,
        );
      }
      const notifications = [];
      const notificationSink = createNotificationSink();
      browserSessionClientIDCounter += 1;
      const session = materializePersistentBrowserSession(
        call.sessionFields,
        notifications,
        BROWSER_SESSION_CLIENT_ID_BASE + browserSessionClientIDCounter,
        notificationSink,
      );
      // Registering makes this a live client session: the duplicate-login
      // guard and the character-control runtime now arbitrate it exactly like
      // a retail session.
      sessionRegistry.register(session);
      let result;
      try {
        result = await Promise.resolve(
          serviceInstance.callMethod(call.method, call.args, session, call.kwargs),
        );
      } catch (error) {
        discardMintedSession(session);
        throw toWebCallDispatchError(error, call.service, call.method);
      }
      const characterID = Number(session.characterID || session.charid || 0) || 0;
      if (!(characterID > 0)) {
        // Handle_SelectCharacterID returns null on both success and
        // apply-failure; the truthful success signal is the character bound to
        // the session (applyCharacterToSession sets it).
        discardMintedSession(session);
        throw webCallError(
          "SESSION_SELECT_FAILED",
          `${call.service}.${call.method} completed without bringing a character online.`,
        );
      }
      // Browser-backed sessions still participate in ordinary online, station,
      // and space authority, but the companion no longer participates in Local
      // or Corp chat. Character selection initializes this false, so set it
      // only after the retail selection handler has completed.
      session._localChatDeparted = true;
      const bridgeSessionID = crypto.randomBytes(24).toString("base64url");
      const entry = {
        bridgeSessionID,
        session,
        notifications,
        userid: call.sessionFields.userid,
        createdAtMs: nowMs(),
        lastUsedAtMs: nowMs(),
        // R3 bound-object handles held on this persistent session only:
        // opaque handle token -> { oid, serviceName, oids }. Like the
        // bridgeSessionID these are BFF<->gateway only and never reach the
        // browser; a handle minted here is not visible to any other session.
        boundHandles: new Map(),
      };
      browserSessions.set(bridgeSessionID, entry);
      // The stream key exists now, so every later notification the capture
      // stubs record is ALSO pushed. They keep accumulating on `notifications`
      // for the response drain — this is a tee, not a redirect.
      notificationSink.bind((notification) => {
        sessionEvents.publish(bridgeSessionID, {
          kind: "notification",
          notification: encodeJsonSafeCallValue(notification),
        });
      });
      startBrowserSessionSweep();
      log.info(
        `[EvejsWebGateway] Browser session started characterID=${characterID} ` +
          `userid=${entry.userid}`,
      );
      try {
        return {
          bridgeSessionID,
          service: call.service,
          method: call.method,
          result: encodeJsonSafeCallValue(result === undefined ? null : result),
          notifications: encodeJsonSafeCallValue(notifications.splice(0)),
          session: {
            userid: entry.userid,
            characterID,
            characterName: String(session.characterName || ""),
            stationID: Number(session.stationid || session.stationID || 0) || null,
            structureID: Number(session.structureid || session.structureID || 0) || null,
            solarSystemID:
              Number(session.solarsystemid2 || session.solarsystemid || 0) || null,
            corporationID: Number(session.corporationID || 0) || null,
            corpRole: String(session.corprole ?? 0n),
            corpAccountKey: Number(session.corpAccountKey || 0) || null,
            // Active ship the docked entry put on the session (R3): the browser
            // (via the BFF) binds its cargo with invbroker.GetInventoryFromId.
            shipID: Number(session.shipid || session.shipID || 0) || null,
          },
        };
      } catch {
        teardownBrowserSession(entry, "browser_session_select_encode_failed");
        throw webCallError(
          "CALL_FAILED",
          `${call.service}.${call.method} returned a result that is not JSON-serializable.`,
        );
      }
    },
    // Explicit release: runs the same disconnect path a retail socket close
    // runs, so the character goes offline and control releases cleanly.
    releaseBrowserSession(request) {
      const bridgeSessionID = normalizeBridgeSessionID(
        request && typeof request === "object" ? request.bridgeSessionID : request,
      );
      const sessionFields =
        request && typeof request === "object" && isPlainObject(request.session)
          ? request.session
          : null;
      const entry = getBrowserSessionEntry(
        bridgeSessionID,
        sessionFields && sessionFields.userid !== undefined
          ? Number(sessionFields.userid)
          : undefined,
      );
      const characterID = teardownBrowserSession(entry, "browser_session_released");
      return {
        released: true,
        characterID: characterID > 0 ? characterID : null,
      };
    },
    // R5a flight status. A read-only snapshot of the held persistent session's
    // current location and (when in space) ship movement state, plus the
    // drained notification backlog. Reads the live session scalars the gateway
    // already holds — the same fields undock/jump/dock mutate — so the browser
    // can poll flight status manually between movement steps without full push
    // streaming (G6). The ship movement mode is a best-effort read of the scene
    // entity via the space runtime (lazy require keeps the module load graph
    // unchanged for proxy-only processes, mirroring teardownBrowserSession).
    readFlightStatus(request) {
      const bridgeSessionID = normalizeBridgeSessionID(
        request && typeof request === "object" ? request.bridgeSessionID : request,
      );
      const sessionFields =
        request && typeof request === "object" && isPlainObject(request.session)
          ? request.session
          : null;
      const entry = getBrowserSessionEntry(
        bridgeSessionID,
        sessionFields && sessionFields.userid !== undefined
          ? Number(sessionFields.userid)
          : undefined,
      );
      const session = entry.session;
      entry.lastUsedAtMs = nowMs();
      session.lastActivity = Date.now();
      const space =
        session._space && typeof session._space === "object" ? session._space : null;
      const inSpace = Boolean(space);
      const stationID = Number(session.stationid || session.stationID || 0) || null;
      const structureID = Number(session.structureid || session.structureID || 0) || null;
      const solarSystemID =
        Number(
          (space && space.systemID) ||
            session.solarsystemid2 ||
            session.solarsystemid ||
            0,
        ) || null;
      const shipID =
        Number((space && space.shipID) || session.shipid || session.shipID || 0) ||
        null;
      let shipTypeID = null;
      let shipIsCapsule = null;
      if (shipID) {
        try {
          const characterState = require(path.join(
            __dirname,
            "../../services/character/characterState",
          ));
          const itemStore = require(path.join(
            __dirname,
            "../../services/inventory/itemStore",
          ));
          const activeShip = characterState.getActiveShipRecord(
            Number(session.characterID || session.charid || 0),
          );
          // A disagreement means the session is still being adopted. Report an
          // unknown type rather than blessing a stale inventory record.
          if (activeShip && Number(activeShip.itemID) === shipID) {
            shipTypeID = Number(activeShip.typeID) || null;
            shipIsCapsule = shipTypeID
              ? itemStore.isCapsuleTypeID(shipTypeID)
              : null;
          }
        } catch {
          // ignored: location remains useful in proxy-only processes. Capsule state is
          // deliberately unknown so callers cannot assume a safe clone jump.
        }
      }
      let shipMode = null;
      let shipSpeedFraction = null;
      if (inSpace && shipID) {
        try {
          const spaceRuntime = require(path.join(__dirname, "../../space/runtime"));
          const entity =
            typeof spaceRuntime.getEntity === "function"
              ? spaceRuntime.getEntity(session, shipID)
              : null;
          if (entity) {
            shipMode =
              (typeof entity.mode === "string" && entity.mode) ||
              (entity.spaceState &&
                typeof entity.spaceState.mode === "string" &&
                entity.spaceState.mode) ||
              null;
            const fraction = Number(
              entity.speedFraction !== undefined
                ? entity.speedFraction
                : entity.spaceState && entity.spaceState.speedFraction,
            );
            shipSpeedFraction = Number.isFinite(fraction) ? fraction : null;
          }
        } catch {
          // ignored: best-effort: a proxy-only process (or a scene already gone) simply
          // yields no movement mode; the location scalars above still hold.
        }
      }
      const flight = {
        inSpace,
        docked: !inSpace && Boolean(stationID || structureID),
        solarSystemID,
        stationID,
        structureID,
        shipID,
        shipTypeID,
        shipIsCapsule,
        shipMode,
        shipSpeedFraction,
      };
      return {
        flight,
        notifications: encodeJsonSafeCallValue(entry.notifications.splice(0)),
      };
    },
    // Product-level scanner authority for the browser companion. Unlike the
    // low-level retail call bridge, this projection chooses the current ship's
    // launcher and current-system probes on the server. Browser code therefore
    // never has to supply trusted module IDs, probe IDs, or scan geometry.
    readScannerState(request) {
      const bridgeSessionID = normalizeBridgeSessionID(
        request && typeof request === "object" ? request.bridgeSessionID : request,
      );
      const sessionFields =
        request && typeof request === "object" && isPlainObject(request.session)
          ? request.session
          : null;
      const entry = getBrowserSessionEntry(
        bridgeSessionID,
        sessionFields && sessionFields.userid !== undefined
          ? Number(sessionFields.userid)
          : undefined,
      );
      const session = entry.session;
      entry.lastUsedAtMs = nowMs();
      session.lastActivity = Date.now();

      const space =
        session._space && typeof session._space === "object" ? session._space : null;
      const characterID = Number(session.characterID || session.charid || 0) || null;
      const solarSystemID =
        Number(
          (space && space.systemID) ||
            session.solarsystemid2 ||
            session.solarsystemid ||
            0,
        ) || null;
      const shipID =
        Number((space && space.shipID) || session.shipid || session.shipID || 0) ||
        null;
      const scanner = {
        inSpace: Boolean(space),
        solarSystemID,
        shipID,
        maxActiveProbes: 0,
        launcher: null,
        probes: [],
      };

      if (space && characterID && solarSystemID && shipID) {
        try {
          const probeRuntimeState = require(path.join(
            __dirname,
            "../../services/exploration/probes/probeRuntimeState",
          ));
          const {
            getFittedModuleItems,
            getLoadedChargeByFlag,
            isEffectivelyOnlineModule,
          } = require(path.join(
            __dirname,
            "../../services/fitting/liveFittingState",
          ));
          scanner.maxActiveProbes =
            Math.max(1, Number(probeRuntimeState.MAX_ACTIVE_PROBES) || 8);
          const probes = probeRuntimeState
            .getCharacterSystemProbes(characterID, solarSystemID)
            .filter((probe) => probeRuntimeState.isValidPersistedProbeRecord(probe))
            .filter((probe) => !probeRuntimeState.isProbeExpired(probe))
            .filter((probe) => Number(probe && probe.state) > 0)
            .slice(0, scanner.maxActiveProbes);
          scanner.probes = probes.map((probe) => ({
            probeID: Number(probe.probeID),
            typeID: Number(probe.typeID),
            pos: Array.isArray(probe.pos) ? probe.pos.slice(0, 3).map(Number) : [0, 0, 0],
            destination: Array.isArray(probe.destination)
              ? probe.destination.slice(0, 3).map(Number)
              : [0, 0, 0],
            scanRange: Number(probe.scanRange) || 0,
            rangeStep: Number(probe.rangeStep) || 0,
            state: Number(probe.state) || 0,
            expiry: String(probe.expiry || "0"),
          }));

          const onlineLaunchers = getFittedModuleItems(characterID, shipID)
            .filter((item) => Number(item && item.groupID) === GROUP_SCAN_PROBE_LAUNCHER)
            .filter((item) => isEffectivelyOnlineModule(item));
          const withCharges = onlineLaunchers.map((moduleItem) => ({
            moduleItem,
            charge: getLoadedChargeByFlag(characterID, shipID, moduleItem.flagID),
          }));
          const selected =
            withCharges.find(
              ({ charge }) => Number(charge && charge.groupID) === GROUP_SCANNER_PROBE,
            ) || withCharges[0] || null;
          if (selected) {
            const charge =
              selected.charge && Number(selected.charge.groupID) === GROUP_SCANNER_PROBE
                ? selected.charge
                : null;
            const loadedCount = Math.max(
              0,
              Number(charge && (charge.stacksize ?? charge.quantity)) || 0,
            );
            scanner.launcher = {
              moduleID: Number(selected.moduleItem.itemID) || null,
              typeID: Number(selected.moduleItem.typeID) || null,
              online: true,
              chargeTypeID: Number(charge && charge.typeID) || null,
              loadedCount,
              launchCount: Math.min(
                loadedCount,
                Math.max(0, scanner.maxActiveProbes - scanner.probes.length),
              ),
            };
          }
        } catch {
          // ignored: the session location is still useful if scanner dependencies are
          // unavailable in a proxy-only process. Empty authority disables all
          // product writes instead of guessing at IDs in the browser.
        }
      }

      return {
        scanner: encodeJsonSafeCallValue(scanner),
        notifications: encodeJsonSafeCallValue(entry.notifications.splice(0)),
      };
    },
    // R11 space snapshot. A read-only projection of what the held session can
    // actually SEE right now: the scene's visible entities (statics + dynamics,
    // already cloak-filtered by the runtime) plus the active ship's health and
    // capacitor. Mirrors readFlightStatus exactly — hold the session, reach into
    // the space runtime, return JSON, drain the notification backlog.
    //
    // This is the same structure retail reads: the client's overview enumerates
    // the destiny Ballpark balls and computes distance/sorting/filtering
    // CLIENT-side from the positions, re-rendering every 0.5-1.0s. So the
    // browser polling this ~1s is faithful to retail's own cadence, not a
    // compromise — and distance math stays in the browser, exactly as it does in
    // the real client. The HUD is a DIFFERENT source: shield/armor/hull/cap for
    // the ACTIVE ship come from the ship item's dogma-backed condition state
    // (godma.GetItem(shipID) in retail), not from the ballpark; other entities
    // carry only their damageState fractions, which is what we project per row.
    //
    // Read-only: this calls the space runtime, it never mutates it. Positions
    // are integrated server-side every tick (RUNTIME_TICK_INTERVAL_MS = 100), so
    // each poll sees a freshly integrated scene without the gateway stepping it.
    readSpaceSnapshot(request) {
      const bridgeSessionID = normalizeBridgeSessionID(
        request && typeof request === "object" ? request.bridgeSessionID : request,
      );
      const sessionFields =
        request && typeof request === "object" && isPlainObject(request.session)
          ? request.session
          : null;
      const entry = getBrowserSessionEntry(
        bridgeSessionID,
        sessionFields && sessionFields.userid !== undefined
          ? Number(sessionFields.userid)
          : undefined,
      );
      const session = entry.session;
      entry.lastUsedAtMs = nowMs();
      session.lastActivity = Date.now();
      // TEMPORARY DIAGNOSTIC: snapshot projection timing (no-op unless enabled).
      const diagSnapStartNs = companionDiag.ENABLED
        ? process.hrtime.bigint()
        : 0n;
      const diagBacklogBefore = Array.isArray(entry.notifications)
        ? entry.notifications.length
        : 0;
      const space =
        session._space && typeof session._space === "object" ? session._space : null;
      const inSpace = Boolean(space);
      const solarSystemID =
        Number(
          (space && space.systemID) ||
            session.solarsystemid2 ||
            session.solarsystemid ||
            0,
        ) || null;
      const shipID =
        Number((space && space.shipID) || session.shipid || session.shipID || 0) ||
        null;
      const snapshot = {
        inSpace,
        solarSystemID,
        shipID,
        // Server sim time the projection was taken at, so the browser can tell
        // two polls apart (and, later, dead-reckon between them like retail).
        sampledAtMs: Date.now(),
        entities: [],
        ship: null,
      };
      if (inSpace) {
        try {
          const spaceRuntime = require(path.join(__dirname, "../../space/runtime"));
          const scene =
            typeof spaceRuntime.getSceneForSession === "function"
              ? spaceRuntime.getSceneForSession(session)
              : null;
          if (scene) {
            const egoEntity =
              typeof scene.getShipEntityForSession === "function"
                ? scene.getShipEntityForSession(session)
                : null;
            const visible =
              typeof scene.getVisibleEntitiesForSession === "function"
                ? scene.getVisibleEntitiesForSession(session)
                : [];
            // Refresh presentation fields before projecting, exactly as
            // ensureInitialBallpark does before it builds a slim payload —
            // otherwise condition/capacitor/name fields can be a tick stale.
            // The runtime exposes these two helpers only through its `_testing`
            // bag; the gateway must CALL the space runtime and never modify it,
            // so we use the handles that exist and tolerate their absence.
            refreshSpacePresentationFields(spaceRuntime, egoEntity, visible);
            snapshot.sampledAtMs =
              typeof scene.getCurrentSimTimeMs === "function"
                ? Number(scene.getCurrentSimTimeMs()) || snapshot.sampledAtMs
                : snapshot.sampledAtMs;
            const egoItemID = Number(egoEntity && egoEntity.itemID) || 0;
            // R23: rocks carry how much ore is left, which lives in the scene's
            // mining state rather than on the ball. Built once per snapshot.
            const mineableStateFor = buildMineableStateLookup(scene);
            snapshot.entities = (Array.isArray(visible) ? visible : [])
              .map((entity) => projectSpaceEntity(entity, egoItemID, mineableStateFor))
              .filter((row) => row !== null);
            snapshot.ship = projectActiveShipStatus(egoEntity);
            if (egoItemID > 0) {
              snapshot.shipID = egoItemID;
            }
          }
        } catch {
          // ignored: best-effort, like readFlightStatus: a proxy-only process (or a scene
          // already gone) simply yields an empty overview; the location scalars
          // above still hold and the page shows "nothing in range" rather than
          // failing the read.
        }
      }
      const diagResult = {
        space: encodeJsonSafeCallValue(snapshot),
        notifications: encodeJsonSafeCallValue(entry.notifications.splice(0)),
      };
      if (companionDiag.ENABLED) {
        // TEMPORARY DIAGNOSTIC: snapshot projection cost + visible entity count.
        const ms = Number(process.hrtime.bigint() - diagSnapStartNs) / 1e6;
        if (ms >= 25) {
          companionDiag.write(
            `SNAPSHOT ${ms.toFixed(1)}ms inSpace=${inSpace} ` +
              `entities=${Array.isArray(snapshot.entities) ? snapshot.entities.length : 0} ` +
              `backlogDrained=${diagBacklogBefore}`,
          );
        }
      }
      return diagResult;
    },
    // R3 bound-object bridge — step 1 of the retail two-step. Dispatch an
    // allowlisted bind method (e.g. invbroker.GetInventory / GetInventoryFromId
    // / MachoBindObject, ship.MachoBindObject) on the persistent live session;
    // the handler returns a bound-object substruct carrying an OID. The OID is
    // registered on the shared service manager (as network/packetDispatcher
    // does after a real MachoBindObject) so later calls resolve back to the
    // creating service, and an opaque boundHandle is stored on this session and
    // returned to the BFF. The OID itself never leaves the gateway. Deny by
    // default: the (service, method) bind pair is refused before any service
    // lookup exactly like a top-level call.
    async bindBoundObject(request) {
      const call = normalizeWebCallRequest(request);
      const rawBridgeSessionID =
        request && typeof request === "object" ? request.bridgeSessionID : undefined;
      if (rawBridgeSessionID === undefined || rawBridgeSessionID === null) {
        throw webCallError(
          "CALL_INVALID",
          "A bound-object bind requires a bridgeSessionID.",
        );
      }
      const entry = getBrowserSessionEntry(
        normalizeBridgeSessionID(rawBridgeSessionID),
        call.sessionFields.userid,
      );
      assertAuthorizedWebCall(call, { path: "bind", session: entry.session, persistent: true });
      const boundFleetID = call.service === "fleetObjectHandler" ? Number(entry.session.fleetid) : null;
      const serviceInstance = serviceManager.lookup(call.service);
      if (!serviceInstance || typeof serviceInstance.callMethod !== "function") {
        throw webCallError(
          "CALL_SERVICE_UNAVAILABLE",
          `${call.service} is not available in this process.`,
        );
      }
      const session = entry.session;
      const notifications = entry.notifications;
      entry.lastUsedAtMs = nowMs();
      session.lastActivity = Date.now();
      // A bind is a fresh top-level bind, not nested inside another bound
      // object, so currentBoundObjectID is cleared for the dispatch (matching
      // the packet dispatcher, which only sets it for OID-addressed calls).
      const previousBoundObjectID = session.currentBoundObjectID || null;
      session.currentBoundObjectID = null;
      let result;
      try {
        result = await Promise.resolve(
          serviceInstance.callMethod(call.method, call.args, session, call.kwargs),
        );
      } catch (error) {
        throw toWebCallDispatchError(error, call.service, call.method);
      } finally {
        session.currentBoundObjectID = previousBoundObjectID;
      }
      const oids = extractBoundObjectOIDs(result);
      if (oids.length === 0) {
        throw webCallError(
          "BOUND_NO_OBJECT",
          `${call.service}.${call.method} did not return a bound object.`,
        );
      }
      for (const oid of oids) {
        serviceManager.registerBoundObject(oid, serviceInstance, null, session);
      }
      const boundHandle = crypto.randomBytes(24).toString("base64url");
      entry.boundHandles.set(boundHandle, {
        oid: oids[0],
        oids,
        serviceName: call.service,
        fleetID: boundFleetID,
      });
      try {
        return {
          boundHandle,
          service: call.service,
          method: call.method,
          notifications: encodeJsonSafeCallValue(notifications.splice(0)),
        };
      } catch {
        entry.boundHandles.delete(boundHandle);
        for (const oid of oids) {
          try {
            serviceManager.unregisterBoundObject(oid, { session });
          } catch {
            // ignored: best-effort rollback of the registrations for a failed bind.
          }
        }
        throw webCallError(
          "CALL_FAILED",
          `${call.service}.${call.method} bind returned an unserializable notification.`,
        );
      }
    },
    // R3 bound-object bridge — step 2. Dispatch a bound method on a handle held
    // by this persistent session. The handle is resolved to its OID and
    // creating service on THIS session only (handles are confined: a handle
    // from another session is unknown here), then deny-by-default is enforced
    // on the (service, method) pair BEFORE the OID is resolved through the
    // service manager — a non-allowlisted bound method is refused before any
    // dispatch. currentBoundObjectID is set to the OID so the handler resolves
    // its bound context exactly as it does on a real socket.
    async callBoundMethod(request) {
      const call = normalizeWebCallRequest(request);
      const rawBridgeSessionID =
        request && typeof request === "object" ? request.bridgeSessionID : undefined;
      if (rawBridgeSessionID === undefined || rawBridgeSessionID === null) {
        throw webCallError(
          "CALL_INVALID",
          "A bound-object call requires a bridgeSessionID.",
        );
      }
      const boundHandle = normalizeBoundHandle(
        request && typeof request === "object" ? request.boundHandle : undefined,
      );
      const entry = getBrowserSessionEntry(
        normalizeBridgeSessionID(rawBridgeSessionID),
        call.sessionFields.userid,
      );
      const handleEntry = entry.boundHandles.get(boundHandle);
      if (!handleEntry) {
        throw webCallError(
          "BOUND_HANDLE_NOT_FOUND",
          "Unknown bound-object handle for this session.",
        );
      }
      // The BFF must address the handle with its own service; a mismatch is a
      // programming error and is treated as an unknown handle (opaque).
      if (call.service !== handleEntry.serviceName) {
        throw webCallError(
          "BOUND_HANDLE_NOT_FOUND",
          "Bound-object handle does not belong to the requested service.",
        );
      }
      // Deny by default on the bound method, before any service lookup.
      assertAuthorizedWebCall(call, { path: "bound", session: entry.session,
        persistent: true, bound: handleEntry });
      const session = entry.session;
      const serviceInstance = serviceManager.lookup(handleEntry.oid, session);
      if (!serviceInstance || typeof serviceInstance.callMethod !== "function") {
        // The OID was released or evicted out from under the handle.
        entry.boundHandles.delete(boundHandle);
        throw webCallError(
          "BOUND_HANDLE_NOT_FOUND",
          "Bound-object handle is no longer resolvable.",
        );
      }
      const notifications = entry.notifications;
      entry.lastUsedAtMs = nowMs();
      session.lastActivity = Date.now();
      const previousBoundObjectID = session.currentBoundObjectID || null;
      session.currentBoundObjectID = handleEntry.oid;
      let result;
      let deferredCaptured = null;
      try {
        // TEMPORARY DIAGNOSTIC: time bound-object dispatch (no-op unless enabled).
        result = await companionDiag.instrumentCall(
          `${handleEntry.serviceName}.${call.method}`,
          Array.isArray(notifications) ? notifications.length : null,
          () =>
            Promise.resolve(
              serviceInstance.callMethod(
                call.method,
                call.args,
                session,
                call.kwargs,
              ),
            ),
        );
        // A bound DoAction(decline) returns a deferred; drive it to completion
        // while the bound context (currentBoundObjectID) is still set so the
        // handler resolves its agent exactly as on a socket.
        if (isDeferredCallResponse(result)) {
          deferredCaptured = await driveDeferredCallResponse(result, {
            serviceManager,
            session,
            serviceInstance,
            call,
            serviceName: handleEntry.serviceName,
          });
        }
      } catch (error) {
        throw toWebCallDispatchError(error, handleEntry.serviceName, call.method);
      } finally {
        session.currentBoundObjectID = previousBoundObjectID;
      }
      // CALL_DEFERRED_UNSUPPORTED must propagate untouched (not remap to
      // CALL_FAILED), so resolve the driven deferred outside the dispatch try.
      if (deferredCaptured) {
        result = resolveDeferredCallResult(
          deferredCaptured,
          handleEntry.serviceName,
          call.method,
        );
      }
      let response;
      try {
        response = {
          service: handleEntry.serviceName,
          method: call.method,
          result: encodeJsonSafeCallValue(result),
          notifications: encodeJsonSafeCallValue(notifications.splice(0)),
        };
      } catch {
        throw webCallError(
          "CALL_FAILED",
          `${handleEntry.serviceName}.${call.method} returned a result that is not JSON-serializable.`,
        );
      }
      if (!deferredCaptured) {
        await invokeAfterCallResponse(
          serviceInstance,
          { ...call, service: handleEntry.serviceName },
          session,
          result,
        );
      }
      return response;
    },
    // TTL sweep entry point: the interval calls this, and tests/operators can
    // invoke it directly for deterministic expiry.
    expireIdleBrowserSessions,
    async getStationAsks(stationID) {
      await marketDaemonClient.startupCheck();
      const rows = await marketDaemonClient.call("GetStationAsks", {
        station_id: stationID,
      });
      return Array.isArray(rows) ? rows : [];
    },
    shutdown() {
      if (stopped) {
        return;
      }
      stopped = true;
      stopBrowserSessionSweep();
      for (const entry of [...browserSessions.values()]) {
        try {
          teardownBrowserSession(entry, "gateway_shutdown");
        } catch {
          // ignored: shutdown must tear down every remaining browser session.
        }
      }
      sessionEvents.shutdown();
      characterEvents.shutdown();
      characterCommands.shutdown();
      if (usesDefaultRuntimes && defaultCharacterRuntimes === defaults) {
        defaultCharacterRuntimes = null;
      }
    },
  });
}

module.exports = {
  createEvejsWebGatewayRuntime,
  sanitizeCharacterControlSnapshot,
  sanitizeQueueSnapshot,
  WEB_CALL_ALLOWLIST,
  // Exported for focused unit tests of the R4 deferred-call-response handling.
  driveDeferredCallResponse,
  resolveDeferredCallResult,
  // Exported so the per-field projection can be tested against a plain entity,
  // without standing up a scene: the full snapshot path is covered by the
  // in-process gateway tests, but a field that is only ever set on a hull running
  // two specific modules is far cheaper to pin here than to stage in a fixture.
  projectSpaceEntity,
  // Exported so that what a browser-backed session keeps of what it is sent can
  // be tested without standing up the gateway.
  materializePersistentBrowserSession,
  // Exported for the isolated account auto-create test (web-client goal R2):
  // the real store write path, without standing up the whole gateway runtime.
  createAccount,
};
