"use strict";

// Corporation Projects (raw eve.js corpGoalsState) as planner goals.
//
// Each goal row keeps the client's contribution settings as
// `contributionConfig`: base64 of the bytes the client sent in
// CreateRequest.contribution_configuration. They are the client's
// eve_public.goal.ContributionConfiguration (eve_public/goal/goal.proto, read
// from the client's compiled goal_pb2 on 2026-11-09; the server has no schema
// for it and stores the bytes opaque). Its oneof branches this reads:
//
//   2  deliver_item: DeliverItemContributionConfiguration {
//        1 repeated contribution_methods: { 1 delivered_item_type: Id,
//            oneof { 2 free_office: bool, 3 office: Id } } }
//   14 install_manufacturing_job: InstallManufacturingJob {
//        3 repeated contribution_methods: { 1 manufactured_type: Id (unset by the client),
//            2 job_owner_type { 1 match_any_character | 2 match_any_corporation },
//            3 job_location { 1 any | 2 station: Id | 3 structure: Id },
//            4 item_type { 1 any: bool | 2 item_type: Id } } }
//   37 delivered_item / 38 manufactured_item (newer): { 1 items: { 1 all: bool |
//        2 sets: { 3 repeated Cardinality { 1 item_type: Id | 2 item_group: Id } } }, ... }
//
// Every Id is its own message with one field, uint64 sequential = 1.
// Checked live on gridcheck: the client's New Project form sent branch 2 for
// "Deliver item" (hex 120b0a090a0208221a03088802 = 34 Tritanium, office 264)
// and branch 14 for "Manufacture item" (hex 72111a0f120208011a0208012205120308cb04
// = 587 Rifter, any character, any location). 37/38 are read too; a group or
// "all items" there, like any other branch, is listed as unsupported with its
// reason, so the window still shows the project.

const BRANCH_DELIVER = 2;
const BRANCH_MANUFACTURE = 14;
const BRANCH_DELIVERED_ITEM = 37;
const BRANCH_MANUFACTURED_ITEM = 38;
const BRANCH_NAMES = Object.freeze({
  1: "manual", 3: "kill_npc", 4: "damage_ship", 5: "mine_ore", 6: "destroy_player_ship", 7: "fw_capture",
  8: "fw_defend", 9: "remote_armor_repair", 10: "remote_shield_repair", 11: "manufacturing", 12: "scan_signature",
  13: "complete_manufacturing_job", 15: "complete_goal", 16: "salvage_wreck", 17: "earn_loyalty_points",
  18: "ship_lost_pvp", 19: "earn_ever_marks", 20: "ship_lost_pve", 21: "hack_container", 22: "harvest_gas",
  23: "warp_scramble", 24: "damage_structure", 25: "mined_ore", 26: "damaged_ship", 27: "pvp_destroyed_ship",
  28: "scanned_signature", 29: "earned_loyaltypoints", 30: "ship_insurance", 31: "killed_npc", 32: "repaired_armor",
  33: "repaired_shield", 34: "captured_complex", 35: "defended_complex", 36: "salvaged_wreck",
  [BRANCH_DELIVER]: "deliver_item", [BRANCH_MANUFACTURE]: "install_manufacturing_job",
  [BRANCH_DELIVERED_ITEM]: "delivered_item", [BRANCH_MANUFACTURED_ITEM]: "manufactured_item",
});

function list(value) {
  return Array.isArray(value) ? value : [];
}

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

// ---- the wire decoder ----

function createReader(bytes) {
  let offset = 0;
  function varint() {
    let result = 0;
    let multiplier = 1;
    for (let index = 0; index < 10; index += 1) {
      if (offset >= bytes.length) throw new Error("truncated varint");
      const byte = bytes[offset++];
      result += (byte & 0x7f) * multiplier;
      if ((byte & 0x80) === 0) return result;
      multiplier *= 128;
    }
    throw new Error("varint too long");
  }
  function take(length) {
    if (offset + length > bytes.length) throw new Error("truncated field");
    const slice = bytes.subarray(offset, offset + length);
    offset += length;
    return slice;
  }
  // [fieldNumber, wireType, value]: a number for varints, a byte slice for
  // length-delimited fields; fixed-width fields are skipped.
  function* fields() {
    while (offset < bytes.length) {
      const tag = varint();
      const fieldNumber = Math.floor(tag / 8);
      const wireType = tag & 7;
      if (wireType === 0) yield [fieldNumber, 0, varint()];
      else if (wireType === 2) yield [fieldNumber, 2, take(varint())];
      else if (wireType === 1) take(8);
      else if (wireType === 5) take(4);
      else throw new Error(`unsupported wire type ${wireType}`);
    }
  }
  return { fields };
}

// A message as { fieldNumber: [values...] } (varints as numbers, nested as byte slices).
function readFields(bytes) {
  const out = {};
  for (const [fieldNumber, , value] of createReader(bytes).fields()) (out[fieldNumber] = out[fieldNumber] || []).push(value);
  return out;
}
const firstMessage = (fields, number) => {
  const value = (fields[number] || []).find((entry) => entry instanceof Uint8Array);
  return value ? readFields(value) : null;
};
const allMessages = (fields, number) => (fields[number] || []).filter((entry) => entry instanceof Uint8Array).map(readFields);
const truthy = (fields, number) => (fields[number] || []).some((entry) => typeof entry === "number" && entry !== 0);
// An X.Identifier message -> its sequential id, or 0.
const identifier = (fields) => (fields ? toPositiveInt((fields[1] || []).find((entry) => typeof entry === "number"), 0) : 0);

function toBytes(encoded) {
  if (encoded instanceof Uint8Array) return encoded;
  if (typeof encoded === "string" && encoded.trim()) return Buffer.from(encoded.trim(), "base64");
  return null;
}

// -> { ok: true, config: { branch, name, fields } } | { ok: false, error }
function decodeContributionConfig(encoded) {
  const bytes = toBytes(encoded);
  if (!bytes || bytes.length === 0) return { ok: false, error: "no contribution configuration" };
  try {
    const top = readFields(bytes);
    const branch = Object.keys(top).map(Number).find((number) => (top[number] || []).some((v) => v instanceof Uint8Array));
    if (!branch) return { ok: false, error: "the contribution configuration names no contribution type" };
    return { ok: true, config: { branch, name: BRANCH_NAMES[branch] || `field ${branch}`, fields: firstMessage(top, branch) } };
  } catch (error) {
    return { ok: false, error: `contribution configuration did not decode (${error.message})` };
  }
}

function unsupported(method, reason) {
  return { kind: "unsupported", method: method || null, typeID: null, reason };
}

// One plannable item type from a list of candidate type ids.
function pickOne(method, typeIDs, what) {
  const unique = [...new Set(typeIDs.filter(Boolean))];
  if (unique.length === 1) return { typeID: unique[0] };
  return unsupported(method, unique.length
    ? `the ${what} accepts ${unique.length} item types; plans need exactly one`
    : `the ${what} names no item type`);
}

// The newer branches' Items { 1 all | 2 sets { 3 repeated { 1 item_type | 2 item_group } } }.
function readItems(method, items, what) {
  if (!items) return unsupported(method, `the ${what} names no item`);
  if (truthy(items, 1)) return unsupported(method, `the ${what} accepts any item; plans need one item type`);
  const cards = allMessages(firstMessage(items, 2) || {}, 3);
  if (cards.some((card) => firstMessage(card, 2))) return unsupported(method, `the ${what} accepts any item of a group; plans need one item type`);
  return pickOne(method, cards.map((card) => identifier(firstMessage(card, 1))), what);
}

// -> { kind: "deliver"|"manufacture", method, typeID, reason: null } | { kind: "unsupported", method, typeID: null, reason }
function interpretConfiguration(config) {
  const { branch, name, fields } = config;
  const body = fields || {};
  let picked;
  let kind;
  if (branch === BRANCH_DELIVER) {
    kind = "deliver";
    picked = pickOne(name, allMessages(body, 1).map((m) => identifier(firstMessage(m, 1))), "delivery");
  } else if (branch === BRANCH_MANUFACTURE) {
    kind = "manufacture";
    const typeIDs = [];
    for (const m of allMessages(body, 3)) {
      const matcher = firstMessage(m, 4);
      if (matcher && truthy(matcher, 1)) return unsupported(name, "the project counts any manufactured item; plans need one item type");
      typeIDs.push(identifier(matcher && firstMessage(matcher, 2)) || identifier(firstMessage(m, 1)));
    }
    picked = pickOne(name, typeIDs, "manufacture target");
  } else if (branch === BRANCH_DELIVERED_ITEM) {
    kind = "deliver";
    picked = readItems(name, firstMessage(body, 1), "delivery");
  } else if (branch === BRANCH_MANUFACTURED_ITEM) {
    kind = "manufacture";
    picked = readItems(name, firstMessage(body, 1), "manufacture target");
  } else {
    return unsupported(name, `a "${name}" project is not something the corp can plan`);
  }
  if (!picked.typeID) return picked;
  return { kind, method: name, typeID: picked.typeID, reason: null };
}

// ---- goal rows ----
//
// corpGoalsState.getGoalsForCorporation(corpID) rows: { goalID (uuid string),
// name, description, corporationID, createdByCharacterID, desiredProgress,
// currentProgress (capped at desired), state, dueAtMs, finishedAtMs,
// contributionConfig (base64) }. GOAL_STATE: 0 UNSPECIFIED, 1 ACTIVE,
// 2 CLOSED, 3 COMPLETED, 4 EXPIRED.
const GOAL_STATE_ACTIVE = 1;

// Open: ACTIVE and not past its due time (the game's cached index can still
// say ACTIVE after the goal expired).
function goalOpen(row, nowMs) {
  if (Number(row.state) !== GOAL_STATE_ACTIVE) return false;
  const due = Number(row.dueAtMs) || 0;
  return !(due && due < nowMs);
}

function goalQuantity(row) {
  return Math.max(0, Math.trunc((Number(row.desiredProgress) || 0) - (Number(row.currentProgress) || 0)));
}

// One goal row -> { goalID, name, corporationID, active, kind, method, typeID, quantity, reason }
function readGoal(row, nowMs = Date.now()) {
  const base = {
    goalID: row.goalID == null ? null : String(row.goalID),
    name: String(row.name || (row.goalID == null ? "Project" : `Project ${row.goalID}`)),
    corporationID: toPositiveInt(row.corporationID, 0),
    active: goalOpen(row, nowMs),
    quantity: goalQuantity(row),
  };
  const decoded = decodeContributionConfig(row.contributionConfig);
  if (!decoded.ok) return { ...base, ...unsupported(null, decoded.error) };
  let read;
  try {
    read = interpretConfiguration(decoded.config);
  } catch (error) {
    read = unsupported(null, `contribution configuration unreadable (${error.message})`);
  }
  if (read.kind !== "unsupported" && base.quantity <= 0) {
    return { ...base, ...unsupported(read.method, "the project has no quantity left to deliver"), typeID: read.typeID };
  }
  return { ...base, ...read };
}

// The corp's open projects, in the listing's order. Closed, completed,
// expired (or overdue) goals and other corps' rows are left out.
function listProjectGoals({ listGoals, corporationID, now = Date.now }) {
  const rows = listGoals(corporationID);
  const corp = toPositiveInt(corporationID, 0);
  const nowMs = now();
  return list(rows)
    .filter((row) => row && typeof row === "object")
    .filter((row) => toPositiveInt(row.corporationID, 0) === corp && goalOpen(row, nowMs))
    .map((row) => readGoal(row, nowMs));
}

module.exports = {
  BRANCH_NAMES,
  GOAL_STATE_ACTIVE,
  decodeContributionConfig,
  interpretConfiguration,
  listProjectGoals,
  readGoal,
};
