"use strict";

const path = require("path");
const { WEB_CALL_POLICIES } = require(path.join(__dirname, "webCallPolicies"));

const policies = new Map();
for (const policy of WEB_CALL_POLICIES) {
  const key = `${policy.service} ${policy.method}`;
  if (policies.has(key)) throw new Error(`Duplicate web-call policy: ${key}`);
  policies.set(key, policy);
}

function positiveID(value) {
  return Number.isSafeInteger(Number(value)) && Number(value) > 0;
}

function plainObject(value) {
  return value !== null && typeof value === "object" &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

function refuse(code, reason, policy = null) {
  return Object.freeze({ allowed: false, code, reason, policy });
}

// Context is assembled by the gateway AFTER resolving the account-owned session
// and handle. Never pass caller-supplied session fields as a live session here.
function authorizeWebCall(call, context = {}) {
  if (!plainObject(call) || typeof call.service !== "string" ||
      typeof call.method !== "string" || !Array.isArray(call.args) ||
      (call.kwargs != null && !plainObject(call.kwargs)) ||
      (call.confirm !== undefined && typeof call.confirm !== "boolean")) {
    return refuse("CALL_INVALID", "Malformed web call.");
  }
  const policy = policies.get(`${call.service} ${call.method}`);
  if (!policy) return refuse("CALL_NOT_ALLOWED", "No declared web-call policy.");
  if (policy.blocked) return refuse("CALL_NOT_ALLOWED", policy.blocked, policy);
  if (!policy.paths.includes(context.path)) {
    return refuse("CALL_NOT_ALLOWED", "Call is not permitted on this dispatch path.", policy);
  }
  const session = context.session;
  if (!session || !positiveID(session.userid)) {
    return refuse("CALL_INVALID", "An authenticated account is required.", policy);
  }
  if (policy.scope === "character" &&
      (!context.persistent || !positiveID(session.characterID || session.charid))) {
    return refuse("CALL_NOT_ALLOWED", "A live selected-character session is required.", policy);
  }
  if (context.path === "bound" && (!context.bound ||
      context.bound.serviceName !== call.service)) {
    return refuse("CALL_NOT_ALLOWED", "An owned service handle is required.", policy);
  }
  if (policy.confirmation && call.confirm !== true) {
    return refuse("CALL_CONFIRMATION_REQUIRED", "This call requires confirm: true.", policy);
  }
  if (policy.argumentScope) {
    const { index, field } = policy.argumentScope;
    const expected = Number(session[field] || (field === "characterID" ? session.charid : 0));
    const supplied = call.args[index];
    // Scoped handlers consume positional arguments. Reject kwargs too, so a
    // future handler cannot accidentally revive a second identity selector.
    if (!positiveID(expected) || (supplied != null && Number(supplied) !== 0 &&
        Number(supplied) !== expected) || (call.kwargs && Object.keys(call.kwargs).length)) {
      return refuse("CALL_NOT_ALLOWED", `Argument must refer to the session's ${field}.`, policy);
    }
  }
  // Fleet ownership used to be keyed on the literal service name "fleetObjectHandler"
  // here, which is the one per-service rule that lived outside the per-service table.
  // It is declared now -- `fleetScope: true` on all 24 of that service's entries --
  // so a second fleet-bound service opts in by writing a policy rather than by
  // somebody remembering to widen a string comparison in this file.
  //
  // `MachoBindObject` below stays a method-name test on purpose: it is the bind
  // envelope every service shares, not a rule about this service.
  if (policy.fleetScope) {
    const fleetID = Number(session.fleetid);
    if (!positiveID(fleetID) || (context.bound && context.bound.fleetID !== fleetID)) {
      return refuse("CALL_NOT_ALLOWED", "Fleet handle no longer belongs to the session's fleet.", policy);
    }
    if (call.method === "MachoBindObject") {
      const params = call.args[0];
      if (params != null && (!Array.isArray(params) || params.length > 1 ||
          (params.length && Number(params[0]) !== fleetID))) {
        return refuse("CALL_NOT_ALLOWED", "Only the session's own fleet may be bound.", policy);
      }
    }
  }
  if (policy.kind === "bind") {
    if (call.kwargs && Object.keys(call.kwargs).length) {
      return refuse("CALL_INVALID", "Bind kwargs are not supported.", policy);
    }
    if (call.method === "MachoBindObject") {
      if (call.args.length > 2) return refuse("CALL_INVALID", "Malformed bind arguments.", policy);
      const nested = call.args[1];
      if (nested != null) {
        if (!Array.isArray(nested) || nested.length < 1 || nested.length > 3 ||
            typeof nested[0] !== "string" ||
            (nested[1] !== undefined && !Array.isArray(nested[1]))) {
          return refuse("CALL_INVALID", "Malformed nested bind call.", policy);
        }
        // No recursive binding. Each nested method gets the SAME verdict as a
        // later bound dispatch, including confirmation and argument ownership.
        const nestedPolicy = policies.get(`${call.service} ${nested[0]}`);
        if (!nestedPolicy || nested[0] === "MachoBindObject") {
          return refuse("CALL_NOT_ALLOWED", "Nested method is not permitted.", policy);
        }
        const verdict = authorizeWebCall({ service: call.service, method: nested[0],
          args: nested[1] || [], kwargs: nested[2] ?? null, confirm: call.confirm }, {
          ...context, path: nestedPolicy.kind === "bind" ? "bind" : "bound", bound: { serviceName: call.service,
            fleetID: Number(session.fleetid) },
        });
        if (!verdict.allowed) return verdict;
      }
    }
  }
  return Object.freeze({ allowed: true, code: null, reason: null, policy });
}

function assertAuthorizedWebCall(call, context) {
  const verdict = authorizeWebCall(call, context);
  if (!verdict.allowed) {
    const error = new Error(verdict.reason);
    error.name = "WebGatewayCallError";
    error.code = verdict.code;
    error.statusCode = verdict.code === "CALL_INVALID" ? 400 : 403;
    throw error;
  }
  return verdict;
}

module.exports = { authorizeWebCall, assertAuthorizedWebCall };
