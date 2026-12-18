"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { WORLD_REL } = require("./inventory.js");
const { validateStamp } = require("./stamp.js");
const { readWorldLevelFrom } = require("./worldLevel.js");

const REQUEST_REL = "_local/lu-update/startup-request.json";
const READY_REL = "_local/lu-update/startup-ready.json";
const BIRTH_REL = "_local/gameStore/lu-world-birth.json";
const FORMAT = 1;
const STAMP_FIELDS = ["format", "luRelease", "bundle", "commit", "evejsVersion", "worldDataLevel"];
const STEP_ID = /^\d{4}-[A-Za-z0-9][A-Za-z0-9_-]*$/;
const NONCE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function sameStamp(left, right) {
  return Boolean(left && right && STAMP_FIELDS.every((field) => left[field] === right[field]));
}

// Never follow a junction, symlink or other special file named by a readiness receipt.
function localFileStat(root, relative, options) {
  let target = path.resolve(root);
  const parts = relative.split("/");
  for (const [index, part] of parts.entries()) {
    target = path.join(target, part);
    let stat;
    try {
      stat = fs.lstatSync(target, options);
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
    if (index === parts.length - 1 ? !stat.isFile() : !stat.isDirectory()) {
      throw new Error(`The LU startup path is not a local regular file: ${relative}.`);
    }
    if (index === parts.length - 1) return stat;
  }
}

function readWorldIdentity(root) {
  const stat = localFileStat(root, WORLD_REL, { bigint: true });
  if (stat && stat.ino === 0n) throw new Error("The Game database has no verifiable file identity.");
  return stat ? { dev: String(stat.dev), ino: String(stat.ino) } : null;
}

function validIdentity(identity) {
  return Boolean(identity && typeof identity.dev === "string" && /^-?\d+$/.test(identity.dev) &&
    typeof identity.ino === "string" && /^[1-9]\d*$/.test(identity.ino));
}

function sameWorldIdentity(left, right) {
  return left === null && right === null ||
    Boolean(left && right && left.dev === right.dev && left.ino === right.ino);
}

function readLocalJson(root, relative) {
  const stat = localFileStat(root, relative);
  if (!stat) return null;
  if (stat.size > 64 * 1024) throw new Error(`The LU startup record is too large: ${relative}.`);
  const data = JSON.parse(fs.readFileSync(path.join(root, ...relative.split("/")), "utf8"));
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error(`The LU startup record is malformed: ${relative}.`);
  }
  return data;
}

function validateStartupRequest(request) {
  if (!(request && request.format === FORMAT && typeof request.nonce === "string" && NONCE.test(request.nonce) &&
      validateStamp(request.stamp).length === 0 && request.worldPath === WORLD_REL &&
      request.worldLevel === request.stamp.worldDataLevel && Array.isArray(request.worldSteps) &&
      request.worldSteps.every((id, i, all) => typeof id === "string" && STEP_ID.test(id) && (!i || all[i - 1] < id)) &&
      typeof request.hadSavedPopulation === "boolean" &&
      (request.worldIdentity === null ? !request.hadSavedPopulation : validIdentity(request.worldIdentity)))) {
    throw new Error("The LU startup request is malformed.");
  }
  return request;
}

function readStartupRequest(root) {
  const request = readLocalJson(root, REQUEST_REL);
  return request === null ? null : validateStartupRequest(request);
}

function sameSteps(left, right) {
  return left.length === right.length && left.every((id, i) => id === right[i]);
}

function matchingRequests(left, right) {
  return left.nonce === right.nonce && sameStamp(left.stamp, right.stamp) &&
    left.worldPath === right.worldPath && left.worldLevel === right.worldLevel &&
    sameSteps(left.worldSteps, right.worldSteps) && left.hadSavedPopulation === right.hadSavedPopulation &&
    sameWorldIdentity(left.worldIdentity, right.worldIdentity);
}

function matchesWorldLevel(world, request) {
  return world.level === request.worldLevel && sameSteps(world.appliedSteps, request.worldSteps);
}

function verifyWorldLevel(db, root, request) {
  const world = readWorldLevelFrom(db);
  if (matchesWorldLevel(world, request)) return true;
  // A world born on the destination release deliberately never runs its historical steps.
  const birth = request.worldIdentity === null && readLocalJson(root, BIRTH_REL);
  return Boolean(birth && birth.format === 1 && birth.nonce === request.nonce &&
    birth.level === request.worldLevel && birth.luRelease === request.stamp.luRelease &&
    world.level === 0 && world.appliedSteps.length === 0);
}

function checkStartupReadiness(root, program, installed, recordConfirmation) {
  const pending = (code, message) => ({ ready: false, phase: "applied_pending_startup", code, message });
  let db;
  try {
    if (!program?.startupRequest) {
      return pending("STARTUP_REQUEST_MISSING", "The pending backup predates this readiness protocol. Undo it and reapply with a release that records startup readiness.");
    }
    const expected = validateStartupRequest(program.startupRequest);
    const request = readStartupRequest(root);
    if (!request || !matchingRequests(request, expected) ||
        !sameStamp(request.stamp, program.stampWritten) || !sameStamp(request.stamp, installed.stamp) ||
        request.stamp.evejsVersion !== installed.liveEvejsVersion) {
      return pending("STARTUP_REQUEST_MISMATCH", "The startup request does not match this applied release and backup.");
    }
    const receipt = readLocalJson(root, READY_REL);
    if (!receipt || typeof receipt.nonce === "string" && NONCE.test(receipt.nonce) && receipt.nonce !== request.nonce) {
      return pending("STARTUP_NOT_READY", "The Game process has not recorded readiness for this update.");
    }
    if (receipt.format !== FORMAT || receipt.nonce !== request.nonce || !sameStamp(receipt.stamp, request.stamp) ||
        receipt.worldPath !== request.worldPath || !validIdentity(receipt.worldIdentity) ||
        !Number.isFinite(Date.parse(receipt.readyAt)) ||
        !Number.isSafeInteger(receipt.owner?.epoch) || receipt.owner.epoch < 1 ||
        typeof receipt.owner.instanceId !== "string" || !receipt.owner.instanceId) {
      return pending("STARTUP_RECEIPT_INVALID", "The Game startup receipt is malformed or belongs to another release.");
    }
    const identity = readWorldIdentity(root);
    if (!sameWorldIdentity(identity, receipt.worldIdentity) ||
        request.worldIdentity && !sameWorldIdentity(identity, request.worldIdentity)) {
      return pending("STARTUP_WORLD_MISMATCH", "The Game database does not match the saved world requested by this update.");
    }
    const { DatabaseSync } = require("node:sqlite");
    const world = path.join(root, ...request.worldPath.split("/"));
    const confirming = typeof recordConfirmation === "function";
    // While confirming, exclude a new Game owner until the acceptance is on
    // disk. Status still takes a read transaction. mode=rw never creates a
    // missing database. Neither branch writes to SQLite.
    db = confirming
      ? new DatabaseSync(`${pathToFileURL(world).href}?mode=rw`, { timeout: 0 })
      : new DatabaseSync(world, { readOnly: true });
    db.exec(confirming ? "BEGIN IMMEDIATE" : "BEGIN");
    const owner = db.prepare("SELECT epoch, instance_id FROM _persistence_owners WHERE owner_role = 'world'").get();
    if (owner?.epoch !== receipt.owner.epoch || owner?.instance_id !== receipt.owner.instanceId) {
      return pending("STARTUP_GENERATION_MISMATCH", "The latest Game startup has not recorded readiness.");
    }
    if (!verifyWorldLevel(db, root, request) || !sameWorldIdentity(identity, readWorldIdentity(root))) {
      return pending("STARTUP_WORLD_MISMATCH", "The Game database does not match the requested world or migration steps.");
    }
    if (confirming && recordConfirmation(receipt) !== true) {
      return pending("STARTUP_REQUEST_MISMATCH", "Could not record confirmation in the pre-update backup.");
    }
    return { ready: true, phase: "runtime_ready", receipt };
  } catch (error) {
    if (typeof recordConfirmation === "function" && [5, 6].includes(error.errcode & 0xff)) {
      return pending("STARTUP_CONFIRM_BUSY", "Game or another SQLite writer is busy. Retry confirmation after it releases the Game save.");
    }
    return pending("STARTUP_EVIDENCE_UNREADABLE", `Could not verify Game startup readiness: ${error.message}`);
  } finally {
    db?.close();
  }
}

module.exports = {
  REQUEST_REL, READY_REL, BIRTH_REL, readStartupRequest, validateStartupRequest, readWorldIdentity,
  localFileStat, sameStamp, sameWorldIdentity, matchesWorldLevel, checkStartupReadiness,
};
