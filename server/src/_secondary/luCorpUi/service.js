"use strict";

// The luCorpUi RPC service: LU Corp UI v2's client (client/corpUi.py) calls only this, never Tokeiito's
// luCommand RPCs. JSON text in and out, requests bounded, like the other LU client services.
// docs/CLIENT-UI-DELIVERY.md

const MODULE_ID = "luCorpUi";
const SERVICE_NAME = "luCorpUi";
const VERSION = "0.1.0";
const MAX_REQUEST_BYTES = 4096;
const READY_KEYS = new Set(["token", "version", "stage"]);

const toPositiveInt = (value, fallback = 0) => {
  const number = Math.trunc(Number(value));
  return Number.isFinite(number) && number > 0 ? number : fallback;
};

function textValue(value) {
  let raw = value;
  if (raw && ["wstring", "token", "rawstr"].includes(raw.type)) raw = raw.value;
  if (Buffer.isBuffer(raw)) raw = raw.toString("utf8");
  if (typeof raw !== "string" || Buffer.byteLength(raw, "utf8") > MAX_REQUEST_BYTES) {
    throw new Error("LU Corp requests are bounded JSON text");
  }
  return raw;
}

function decodeRequest(args, allowed) {
  const raw = args && args.length > 0 && args[0] != null ? textValue(args[0]) : "{}";
  const parsed = JSON.parse(raw);
  if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") throw new Error("LU Corp request must be an object");
  const unexpected = Object.keys(parsed).find((key) => !allowed.has(key));
  if (unexpected) throw new Error(`Unexpected field: ${unexpected}`);
  return parsed;
}

function characterIDOf(session) {
  const id = toPositiveInt(session && (session.characterID || session.charid), 0);
  if (!id) throw new Error("Select a character first.");
  return id;
}

const corporationIDOf = (session) => toPositiveInt(session && (session.corporationID || session.corpid), 0);

// The CEO's current system, as Tokeiito's CreateOp reads it (luCommandService.js sessionSystemID).
function sessionSystemID(session) {
  return toPositiveInt(
    session && session._space && session._space.systemID,
    toPositiveInt(session && (session.solarsystemid2 || session.solarsystemid), 0),
  );
}

// A layout in a Settings request: a plain object, never a list or text.
function objectOf(value) {
  if (!value || Array.isArray(value) || typeof value !== "object") throw new Error("The layout is a set of numbers.");
  return value;
}

// One key per login: the connection's client id (stable across the ClientReady stages of one login, new at the next
// login). The delivery token is per server PROCESS and would summarise only the first login after a restart.
// No client id on the session: an empty key, so the back end summarises on each ClientReady (never silently never).
function loginKeyOf(session) {
  const clientID = toPositiveInt(session && (session.clientID || session.clientId || session.sid || session.sessionID), 0);
  return clientID ? `${characterIDOf(session)}:${clientID}` : "";
}

const OFF_MESSAGE = "LU Corp v2 is off on this server (LU Monitor Sandbox: Corp window players get).";

function reply(action) {
  try {
    return JSON.stringify({ success: true, ...action() });
  } catch (error) {
    return JSON.stringify({ success: false, message: String(error && error.message || error).slice(0, 500) });
  }
}

/**
 * @param {{ BaseService: Function, delivery: object, adapter: object, getMode: () => string }} deps
 */
function createLuCorpUiService({ BaseService, delivery, adapter, getMode }) {
  // Mode tokeiito: players get nothing of ours, and the service answers nothing but the bootstrap's call.
  const requireOn = () => {
    if (getMode() === "tokeiito") throw new Error(OFF_MESSAGE);
  };

  class LuCorpUiService extends BaseService {
    constructor() {
      super(SERVICE_NAME);
    }

    // The bootstrap's readiness call and source fetch (clientLoginDelivery acknowledge).
    Handle_ClientReady(args, session) {
      try {
        characterIDOf(session);
        const request = decodeRequest(args, READY_KEYS);
        const result = delivery.acknowledge(MODULE_ID, request);
        if (!result.success) throw new Error(result.code);
        // The CEO's blocked-job summary rides the login in every mode (it is back-end mail, not our window).
        try {
          if (typeof adapter.loginNotice === "function") {
            adapter.loginNotice({ characterID: characterIDOf(session), corporationID: corporationIDOf(session), sessionKey: loginKeyOf(session) });
          }
        } catch (_) {
          // a summary that cannot be made never fails the login handshake
        }
        return JSON.stringify(result);
      } catch (error) {
        return JSON.stringify({ success: false, message: String(error && error.message || error).slice(0, 200) });
      }
    }

    // The whole window in one read: corp, members, open ops with who would come, reports, the last call.
    Handle_GetCorp(args, session) {
      return reply(() => {
        const characterID = characterIDOf(session);
        requireOn();
        decodeRequest(args, new Set());
        return { mode: getMode(), ...adapter.describe({ characterID, corporationID: corporationIDOf(session) }) };
      });
    }

    // Settings page (CEO edits, the back end refuses anyone else): hangar divisions, wallets, blueprint fund, blocked-job mail.
    Handle_SetDivisions(args, session) {
      return reply(() => {
        const characterID = characterIDOf(session);
        requireOn();
        const request = decodeRequest(args, new Set(["layout"]));
        return adapter.setDivisions({ characterID, corporationID: corporationIDOf(session), layout: objectOf(request.layout) });
      });
    }

    Handle_SetWallets(args, session) {
      return reply(() => {
        const characterID = characterIDOf(session);
        requireOn();
        const request = decodeRequest(args, new Set(["layout"]));
        return adapter.setWallets({ characterID, corporationID: corporationIDOf(session), layout: objectOf(request.layout) });
      });
    }

    Handle_SetFundDivision(args, session) {
      return reply(() => {
        const characterID = characterIDOf(session);
        requireOn();
        const request = decodeRequest(args, new Set(["division"]));
        const division = Number(request.division);
        if (!Number.isInteger(division)) throw new Error("The fund division is a number.");
        return adapter.setFundDivision({ characterID, corporationID: corporationIDOf(session), division });
      });
    }

    Handle_SetBlockedNotices(args, session) {
      return reply(() => {
        const characterID = characterIDOf(session);
        requireOn();
        const request = decodeRequest(args, new Set(["on"]));
        return adapter.setBlockedNotices({ characterID, corporationID: corporationIDOf(session), on: request.on !== false });
      });
    }

    Handle_CreateOp(args, session) {
      return reply(() => {
        const characterID = characterIDOf(session);
        requireOn();
        const request = decodeRequest(args, new Set(["type", "name", "stagingSystemID", "stagingBeltID", "slots", "target", "roamLength"]));
        const corporationID = corporationIDOf(session);
        return adapter.createOp({
          characterID, corporationID, request, homeSystemID: adapter.homeSystemOf(corporationID), sessionSystemID: sessionSystemID(session),
        });
      });
    }

    // Option C-lite: picked members -> a drafted op with slots for them (adapter.quickOp).
    Handle_QuickOp(args, session) {
      return reply(() => {
        const characterID = characterIDOf(session);
        requireOn();
        const request = decodeRequest(args, new Set(["type", "name", "characterIDs", "stagingSystemID"]));
        const corporationID = corporationIDOf(session);
        return adapter.quickOp({
          characterID, corporationID, request, homeSystemID: adapter.homeSystemOf(corporationID), sessionSystemID: sessionSystemID(session),
        });
      });
    }

    Handle_CallOp(args, session) {
      return reply(() => {
        const characterID = characterIDOf(session);
        requireOn();
        const request = decodeRequest(args, new Set(["opID"]));
        return adapter.callOp({ characterID, corporationID: corporationIDOf(session), opID: request.opID });
      });
    }

    Handle_RecallOp(args, session) {
      return reply(() => {
        const characterID = characterIDOf(session);
        requireOn();
        const request = decodeRequest(args, new Set(["opID"]));
        return adapter.recallOp({ characterID, corporationID: corporationIDOf(session), opID: request.opID });
      });
    }

    Handle_CloseOp(args, session) {
      return reply(() => {
        const characterID = characterIDOf(session);
        requireOn();
        const request = decodeRequest(args, new Set(["opID"]));
        return adapter.closeOp({ characterID, corporationID: corporationIDOf(session), opID: request.opID });
      });
    }
  }
  return new LuCorpUiService();
}

module.exports = { MAX_REQUEST_BYTES, MODULE_ID, OFF_MESSAGE, SERVICE_NAME, VERSION, createLuCorpUiService, _testing: { decodeRequest } };
