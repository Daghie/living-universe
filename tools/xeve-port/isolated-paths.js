"use strict";

const fs = require("node:fs");
const path = require("node:path");

function inside(root, target) {
  const relative = path.relative(root, target);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

// Resolve existing ancestors too: realpath(target) alone cannot check a new output directory.
function resolved(target) {
  const absolute = path.resolve(target);
  if (fs.existsSync(absolute)) return fs.realpathSync(absolute);
  try { fs.lstatSync(absolute); throw new Error(`Dangling link: ${absolute}`); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  const parent = path.dirname(absolute);
  if (parent === absolute) throw new Error(`Cannot resolve ${absolute}`);
  return path.join(resolved(parent), path.basename(absolute));
}

function assertOwned(root, target) {
  if (!inside(fs.realpathSync(root), resolved(target))) {
    throw new Error(`Refusing path outside the owned test area: ${target}`);
  }
  return target;
}

function assertNoLinks(root) {
  const stat = fs.lstatSync(root);
  if (stat.isSymbolicLink()) throw new Error(`Refusing linked input/output: ${root}`);
  if (stat.isDirectory()) for (const name of fs.readdirSync(root)) assertNoLinks(path.join(root, name));
}

function assertInstall(root, source) {
  if (!root) throw new Error("Use verify-isolated.js to create a disposable installation");
  const marker = path.join(root, ".evejs-port-install.json");
  if (fs.lstatSync(root).isSymbolicLink() || fs.lstatSync(marker).isSymbolicLink() ||
      JSON.parse(fs.readFileSync(marker, "utf8")).kind !== "evejs-port-run-v1" ||
      fs.realpathSync(source) !== path.join(fs.realpathSync(root), "install")) {
    throw new Error("Refusing a source tree outside its marked disposable installation");
  }
  assertOwned(root, source);
}

// Never hand a recursive remover a link, including links left by interrupted tests.
function removeTree(root, target) {
  if (!inside(path.resolve(root), path.resolve(target)) || path.resolve(root) === path.resolve(target)) {
    throw new Error(`Refusing cleanup target: ${target}`);
  }
  assertOwned(root, path.dirname(target));
  const stat = fs.lstatSync(target);
  if (stat.isSymbolicLink()) {
    try { fs.unlinkSync(target); } catch (error) {
      if (process.platform !== "win32") throw error;
      fs.rmdirSync(target);
    }
    return;
  }
  assertOwned(root, target);
  if (stat.isDirectory()) {
    for (const name of fs.readdirSync(target)) removeTree(root, path.join(target, name));
    fs.rmdirSync(target);
  } else fs.unlinkSync(target);
}

function cleanEnvironment(source, temporaryRoot) {
  const env = {};
  // Toolchains need PATH, SystemRoot and user profiles. Application overrides, module
  // injection and external runtime paths must not cross into the test installation.
  for (const [key, value] of Object.entries(source)) {
    if (!/^(EVEJS_|XEVE_|NODE_|GIT_|NPM_CONFIG_|CARGO_TARGET_DIR$|RUSTFLAGS$|RUSTC_WRAPPER$|SQLITE_TMPDIR$|TMP$|TEMP$|TMPDIR$)/i.test(key)) env[key] = value;
  }
  return { ...env, TMP: temporaryRoot, TEMP: temporaryRoot, TMPDIR: temporaryRoot, SQLITE_TMPDIR: temporaryRoot };
}

module.exports = { inside, resolved, assertOwned, assertNoLinks, assertInstall, removeTree, cleanEnvironment };
