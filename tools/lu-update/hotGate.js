"use strict";

// Hot-apply eligibility (framework P4). An ALLOW-list, never a deny-list: a file class not named here is refused and
// the owner uses the full update. Pure functions, no I/O, so every refusal has a bite row.
//
// A hot-apply writes program files only. It may run only when nothing in the package can need a world/market step,
// a converter, a dependency install or a new writer baseline, and when the world contract, level and pins are equal.

// Gameplay/network code directories. NOT allowed: server/src/gameStore, server/src/_secondary, server/src/config,
// server/src/contentPacks, server/src/extensions, tools, package files, launcher/Start scripts, market sources.
const ALLOW = Object.freeze([
  "server/src/services/",
  "server/src/space/",
  "server/src/network/",
  "server/src/common/",
  "server/src/utils/",
  "docs/",
]);
const ALLOW_FILES = Object.freeze(["CHANGELOG.md"]);

// Belt, not the safety case: files that rewrite saved data at boot (found by grep, RV 15 Dec) or define the save
// format. The safety case is the world byte copy plus the contract equality below.
const REFUSE_FILES = Object.freeze([
  "server/src/space/npc/ambientTraffic/livingUniverseStorage.js",
  "server/src/space/npc/ambientTraffic/livingCapsuleerRecovery.js",
  "server/src/services/capsuleerRecovery/state.js",
]);

// Name rule inside the allowed directories: files whose NAME says migration, storage, sqlite, store, world reset or legacy
// (found 15 Dec by `find` over the five allowed dirs: 53 of 2023 .js files, list in the design note; deliberately
// over-broad - a wrongly refused file only means "use the full update"). Runtime *State.js files that define save rows are
// NOT name-excluded (that would refuse nearly everything); contract/level/pins equality and the world byte copy cover them.
const REFUSE_NAME = /(migrat|storage|sqlite|store|worldreset|legacy)/i;

// Content rule (FINAL review R-A): a file whose OLD or NEW text calls migrat*(, upgrade*( or convertLegacy*( may rewrite saved
// data at boot (treasury, gas site, belt geometry ...). A name rule cannot see a migrator added inside a fix; this can.
// Deliberately over-broad: a refusal only means "use the full update". Docs and markdown are not code.
const MIGRATOR_TEXT = /(migrat\w*|upgrade\w*|convertLegacy\w*)\s*\(/i;
function touchesMigrator(oldText, newText) {
  return [oldText, newText].some(text => typeof text === "string" && MIGRATOR_TEXT.test(text));
}

// Written by every apply; not a program change the owner chose.
const TOOL_WRITTEN = Object.freeze([".evejs-installed-files.json", "config/lu-version.json"]);

const MAX_FILES = 200;
const MAX_BYTES = 50 * 1024 * 1024;

function norm(rel) { return String(rel).replace(/\\/g, "/"); }
function allowed(rel) {
  const p = norm(rel);
  if (p.split("/").includes("..") || p.startsWith("/")) return false;
  if (REFUSE_FILES.includes(p) || REFUSE_NAME.test(p.slice(p.lastIndexOf("/") + 1))) return false;
  return ALLOW_FILES.includes(p) || ALLOW.some(prefix => p.startsWith(prefix));
}

function sameJson(a, b) { return JSON.stringify(a) === JSON.stringify(b); }

// pre = the update precheck result; installedContract = the installed code's contract (readCodeContract of the install).
// carryChanged = settings files whose carried-over result would differ from the installed text (computed by the caller).
// Returns { ok: true } or { ok: false, reasons: [text] } - every reason is shown to the owner.
function checkEligible(pre, { installedContract, carryChanged = [], migratorFiles = [], maxFiles = MAX_FILES, maxBytes = MAX_BYTES } = {}) {
  const reasons = [];
  const plan = pre.plan || {};
  const files = (plan.files || []).filter(f => f.action !== "keep-player" && !String(f.action).startsWith("carry-")).map(f => norm(f.path)).filter(p => !TOOL_WRITTEN.includes(p));
  const removed = (plan.removed || []).map(norm).filter(p => !TOOL_WRITTEN.includes(p));
  for (const p of [...files, ...removed]) if (!allowed(p)) reasons.push(`${p} is not in the hot-apply allow-list`);
  if (!files.length && !removed.length) reasons.push("nothing to apply");
  for (const p of migratorFiles) reasons.push(`${norm(p)} calls a migration or upgrade function (it may rewrite saved data at boot)`);
  for (const p of carryChanged) reasons.push(`${norm(p)}: this release would change the settings file`);
  if (files.length + removed.length > maxFiles) reasons.push(`more than ${maxFiles} files change`);
  const bytes = Number(plan.writeBytes) || 0;
  if (bytes > maxBytes) reasons.push(`more than ${Math.round(maxBytes / 1048576)} MB changes`);
  if ((pre.pendingSteps || []).length) reasons.push("a world step is pending");
  if ((pre.pendingMarket || []).length) reasons.push("a market step is pending");
  if (pre.sharedConversion || pre.freshShared) reasons.push("the save needs a schema conversion");
  if (pre.writerBaselineAdoption) reasons.push("the writer baseline must be adopted");
  if (plan.dependencyChanged) reasons.push("server packages change");
  if (plan.marketSourcesChanged) reasons.push("the market program must be rebuilt");
  if ((pre.blockers || []).length) reasons.push("the update has blockers");
  if (pre.installed && pre.pkgStamp && pre.installed.liveEvejsVersion !== pre.pkgStamp.evejsVersion) reasons.push("the EveJS version changes");
  if (!pre.world || !pre.world.exists) reasons.push("there is no existing world");
  else if (pre.world.level !== pre.target) reasons.push(`the world data level changes (${pre.world.level} -> ${pre.target})`);
  if (!installedContract || !pre.contract) reasons.push("the saved-world contract could not be read");
  else if (!sameJson(installedContract, pre.contract)) reasons.push("the saved-world contract differs");
  return reasons.length ? { ok: false, reasons } : { ok: true };
}

module.exports = { MIGRATOR_TEXT, touchesMigrator, REFUSE_NAME, ALLOW, ALLOW_FILES, REFUSE_FILES, TOOL_WRITTEN, MAX_FILES, MAX_BYTES, allowed, checkEligible };
