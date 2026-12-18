"use strict";

// The LU launcher's install receipt (V0nCleef/evejs-launcher-lu, src/core/lu_installation.py):
// `.evejs-lu-prototype-install.json`, schema evejs-lu-prototype-install.v1. The launcher refuses a
// folder whose receipt `commit` is not 40 hex or whose `setup_sha256` differs from the sha256 of
// tools/Setup/Setup-EvEJS.ps1 (its load_download). This module recognises the receipt (so the folder
// is an update target) and keeps it consistent with the files after an update. Update framework P8.

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const RECEIPT_REL = ".evejs-lu-prototype-install.json";
const SCHEMA = "evejs-lu-prototype-install.v1";
const SETUP_SCRIPT_REL = "tools/Setup/Setup-EvEJS.ps1";
// Explicit allow-list of official (repository, branch) pairs: the official (repo, branch) pairs: the
// legacy dev branch and the public main branch. Nothing looser: no wildcard, no fork names, no mixing.
const OFFICIAL_SOURCES = Object.freeze([
  Object.freeze({ repository: "Daghie/living-universe-legacy", branch: "dev" }),
  Object.freeze({ repository: "Daghie/living-universe", branch: "main" }),
]);
const isOfficialSource = (repository, branch) => OFFICIAL_SOURCES.some((o) => o.repository === repository && o.branch === branch);
const SOURCES = ["github", "package"];
const MAX_BYTES = 65536; // the launcher's own limit

/** The parsed receipt when the folder holds a valid launcher receipt, else null. Never throws. */
function readReceipt(root) {
  const file = path.join(path.resolve(root), RECEIPT_REL);
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size > MAX_BYTES) return null;
    const data = JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, ""));
    if (!data || typeof data !== "object" || Array.isArray(data)) return null;
    if (data.schema !== SCHEMA || typeof data.commit !== "string" || !/^[0-9a-f]{40}$/.test(data.commit)) return null;
    // The launcher's own acceptance (lu_installation.py read_download_receipt): an official (repository, branch) pair, a known source, and a receipt written for THIS folder (a copied folder names the
    // original). Anything else the launcher refuses, so the tool must not call it a launcher folder.
    if (!isOfficialSource(data.repository, data.branch) || !SOURCES.includes(data.source)) return null;
    if (typeof data.package_name !== "string" || typeof data.package_sha256_verified !== "boolean") return null;
    if (typeof data.target !== "string" || path.resolve(data.target) !== path.resolve(root)) return null;
    return data;
  } catch {
    return null;
  }
}

function hasLauncherReceipt(root) {
  return readReceipt(root) !== null;
}

/**
 * After an update: commit and setup_sha256 follow the files now in the folder; every other key
 * keeps its value and its place. Written the way the launcher writes it (indent 2, final newline).
 * Returns { rewritten: true, previous } or { rewritten: false, reason }. Writes nothing on a refusal.
 */
function rewriteReceipt({ installRoot, commit, release = null, now = new Date() }) {
  const root = path.resolve(installRoot);
  const data = readReceipt(root);
  if (!data) return { rewritten: false, reason: "no valid launcher receipt" };
  if (typeof commit !== "string" || !/^[0-9a-f]{40}$/.test(commit)) return { rewritten: false, reason: "the release has no 40-hex commit" };
  let setup;
  try {
    setup = fs.readFileSync(path.join(root, ...SETUP_SCRIPT_REL.split("/")));
  } catch {
    return { rewritten: false, reason: `${SETUP_SCRIPT_REL} is missing` };
  }
  const previous = { commit: data.commit, setup_sha256: data.setup_sha256 };
  const next = {
    ...data, commit, setup_sha256: crypto.createHash("sha256").update(setup).digest("hex"),
    lu_update: { previousCommit: previous.commit, previousSetupSha256: previous.setup_sha256 || null, release, updatedAt: now.toISOString() },
  };
  const file = path.join(root, RECEIPT_REL);
  const mode = fs.statSync(file).mode & 0o777;
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode });
  fs.renameSync(tmp, file);
  return { rewritten: true, previous };
}

module.exports = { RECEIPT_REL, SCHEMA, SETUP_SCRIPT_REL, readReceipt, hasLauncherReceipt, rewriteReceipt };
