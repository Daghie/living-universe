"use strict";

// Incursion state is checked by hashing it (canonical JSON, then SHA-256), and
// operations are copied before each change. A site policy is large and never
// changes once an operation is created, yet it was hashed and copied many times
// a second for every live site. Values frozen here are shared instead of copied,
// and their canonical form and hash are worked out once.
const { createHash } = require("node:crypto");

const deepFrozen = new WeakSet();
const canonicalForms = new WeakMap();
const hashes = new WeakMap();

function freezeDeep(value) {
  if (!value || typeof value !== "object" || deepFrozen.has(value)) return value;
  for (const key of Object.keys(value)) freezeDeep(value[key]);
  Object.freeze(value);
  deepFrozen.add(value);
  return value;
}
// Also recognises trees frozen elsewhere, such as the dungeon's interned
// populationHints: a tree checked once as frozen all the way down never changes.
function isDeepFrozen(value) {
  if (!value || typeof value !== "object") return false;
  if (deepFrozen.has(value)) return true;
  if (!Object.isFrozen(value)) return false;
  for (const key of Object.keys(value)) {
    const child = value[key];
    if (child && typeof child === "object" && !isDeepFrozen(child)) return false;
  }
  deepFrozen.add(value);
  return true;
}

function canonical(value) {
  if (!value || typeof value !== "object") return value;
  const frozen = isDeepFrozen(value);
  if (frozen && canonicalForms.has(value)) return canonicalForms.get(value);
  const result = Array.isArray(value) ? value.map(canonical)
    : Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  if (frozen) canonicalForms.set(value, result);
  return result;
}
function fingerprint(value) {
  const frozen = isDeepFrozen(value);
  if (frozen && hashes.has(value)) return hashes.get(value);
  const hash = createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");
  if (frozen) hashes.set(value, hash);
  return hash;
}

// fingerprint(a) === fingerprint(b) for two operation-like records. When both
// share one frozen policy, only the rest of each record is hashed.
function sameFingerprint(a, b) {
  if (a && b && typeof a === "object" && typeof b === "object" && a.policy && a.policy === b.policy && isDeepFrozen(a.policy)) {
    return fingerprint({ ...a, policy: null }) === fingerprint({ ...b, policy: null });
  }
  return fingerprint(a) === fingerprint(b);
}

// True only when a and b have the same canonical JSON, decided by walking both
// (no sorting or hashing). A false answer may be a JSON-only difference such as
// an undefined property, so callers fall back to fingerprints; see sameJsonAs.
function sameCanonical(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    for (let index = 0; index < a.length; index += 1) if (!sameCanonical(a[index], b[index])) return false;
    return true;
  }
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  for (const key of keys) if (!Object.hasOwn(b, key) || !sameCanonical(a[key], b[key])) return false;
  return true;
}
// fingerprint(a) === fingerprint(b), without hashing when the values match.
function sameJsonAs(a, b) {
  return sameCanonical(a, b) || fingerprint(a) === fingerprint(b);
}

// A private copy of an operation-like record that shares its frozen policy.
function copySharingPolicy(state) {
  if (!state || typeof state !== "object" || !state.policy || typeof state.policy !== "object") return structuredClone(state);
  const policy = freezeDeep(state.policy);
  const copy = structuredClone({ ...state, policy: null });
  copy.policy = policy;
  return copy;
}

module.exports = { freezeDeep, isDeepFrozen, canonical, fingerprint, sameFingerprint, sameJsonAs, copySharingPolicy };
