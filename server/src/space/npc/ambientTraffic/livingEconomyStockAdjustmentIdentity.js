"use strict";

// The seam where the Rust market daemon's prose meets Node's control flow.
//
// Every seed stock adjustment carries a token. If the daemon already committed
// that token against different content, it refuses — and the only signal it
// sends back is an English sentence. Four files used to match that sentence
// with their own copy of the regex, and their message extractors disagreed
// about which fields to look in, so one refusal counted as an identity
// collision in one file and as a generic failure in another.
//
// Everything about adjustment identity lives here now: how a token is built,
// how a refusal is recognised, and the three moves that can follow one —
// promote the record to the current namespace, salt its token for a bounded
// retry, or quarantine it. The daemon's wording is matched in exactly one
// place, so the next time it changes there is one line to change.

const IDENTITY_COLLISION_PATTERN =
  /seed stock adjustment id was already used (?:for|with) a different/i;

const CONFLICT_STATUS = "adjustment_conflict";

// Builds `namespace:part:part:…`. These tokens are persisted inside the market
// daemon, so the shape decides what a crash-replay recognises: append parts,
// never reorder them, and mint a new namespace when the meaning changes.
function makeAdjustmentID(namespace, ...parts) {
  return [namespace, ...parts].map((part) => String(part)).join(":");
}

// The refusal arrives as an Error, as `{ error }`, as `{ errorMsg }`, or as a
// bare string, depending on which layer caught it. Reading only some of those
// is how two files came to disagree about what a collision is.
function identityErrorMessage(result) {
  if (!result) return "";
  return String(
    result.error && result.error.message ||
    result.errorMsg ||
    result.message ||
    result ||
    "",
  );
}

function isIdentityCollision(result) {
  return IDENTITY_COLLISION_PATTERN.test(identityErrorMessage(result));
}

function countOnce(metrics, key) {
  if (!metrics || typeof metrics !== "object") return;
  const name = String(key || "").trim();
  if (!name) return;
  const current = Number(metrics[name]);
  metrics[name] = (Number.isFinite(current) ? Math.max(0, current) : 0) + 1;
}

// A record written before the current token shape existed gets stamped with
// the namespace it should have been written in, once. Whether the daemon's
// refusal justifies that is the caller's call — gate on isIdentityCollision,
// or on a persisted lastError that already recorded one.
//
// `field`/`to` name the version marker, because not every record counts
// versions: a salvage job carries the epoch it was minted against instead.
function promoteLegacyNamespace(record, nowMs, options = {}) {
  if (!record || typeof record !== "object") return false;
  const field = String(options.field || "adjustmentNamespaceVersion");
  const target = Number(options.to);
  if (!Number.isFinite(target)) return false;
  const current = Number(record[field]);
  if (Number.isFinite(current) && current >= target) return false;
  record[field] = target;
  record.adjustmentNamespaceMigratedAtMs = Number(nowMs) || 0;
  countOnce(options.metrics, options.metric);
  return true;
}

// A bounded retry: salt the token so the next attempt cannot collide with the
// committed one. Trades an observable, once-per-collision re-consume for a
// record that would otherwise wedge forever behind a token it cannot reuse.
function bumpCollisionEpoch(record, nowMs, options = {}) {
  if (!record || typeof record !== "object") return false;
  const field = String(options.field || "adjustmentCollisionEpoch");
  const current = Number(record[field]);
  record[field] = (Number.isFinite(current) && current > 0
    ? Math.trunc(current)
    : 0) + 1;
  record.adjustmentCollisionAtMs = Number(nowMs) || 0;
  countOnce(options.metrics, options.metric);
  return true;
}

// The end of the line: the token collided on content no retry can reconcile,
// so the record stops being retried and starts being visible. Returns true if
// the record is quarantined, including when it already was — callers use that
// to break out of a loop rather than to decide whether to clean up.
function quarantineConflict(record, nowMs, options = {}) {
  if (!record || typeof record !== "object") return false;
  if (String(record.status) === CONFLICT_STATUS) return true;
  record.status = CONFLICT_STATUS;
  record.adjustmentConflictAtMs = Number(nowMs) || 0;
  record.lastError = String(options.lastError || CONFLICT_STATUS);
  countOnce(options.metrics, options.metric);
  return true;
}

module.exports = {
  CONFLICT_STATUS,
  IDENTITY_COLLISION_PATTERN,
  bumpCollisionEpoch,
  identityErrorMessage,
  isIdentityCollision,
  makeAdjustmentID,
  promoteLegacyNamespace,
  quarantineConflict,
};
