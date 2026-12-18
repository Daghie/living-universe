'use strict';

// Shared plumbing for build-overlay.js and verify-overlay.js.
//
// Everything here reads the repository through git rather than the working tree. That is
// deliberate: `git cat-file` hands back the stored bytes with no checkout filters in the way,
// so a file with mixed CRLF/LF endings round-trips exactly. Reading the same file off disk
// would be correct today and wrong the first time someone sets core.autocrlf.

const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const CONFIG_PATH = path.join(__dirname, 'overlay.config.json');

function loadConfig() {
  const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  for (const key of ['baselineTag', 'sourceRef', 'evejsVersion', 'exclude']) {
    if (!cfg[key]) throw new Error(`overlay.config.json is missing "${key}"`);
  }
  return cfg;
}

function git(args, opts = {}) {
  return execFileSync('git', args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 512 * 1024 * 1024,
    ...opts,
  });
}

function gitRaw(args) {
  return execFileSync('git', args, {
    cwd: REPO_ROOT,
    encoding: 'buffer',
    maxBuffer: 512 * 1024 * 1024,
  });
}

/** Resolve a ref, throwing a readable error rather than a git usage dump. */
function requireRef(ref) {
  const r = spawnSync('git', ['rev-parse', '--verify', `${ref}^{commit}`], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  if (r.status !== 0) throw new Error(`no such ref: ${ref}`);
  return r.stdout.trim();
}

/**
 * path -> blob OID for every file in a ref. Git content-addresses blobs, so two paths with
 * the same OID are byte-identical and need no comparison at all. This is what makes the
 * diff cheap: one ls-tree per side instead of reading thousands of files.
 */
function treeIndex(ref) {
  const out = git(['ls-tree', '-r', '-z', '--format=%(objectmode) %(objectname) %(path)', ref]);
  const index = new Map();
  for (const entry of out.split('\0')) {
    if (!entry) continue;
    const mode = entry.slice(0, entry.indexOf(' '));
    const rest = entry.slice(entry.indexOf(' ') + 1);
    const oid = rest.slice(0, 40);
    const p = rest.slice(41);
    index.set(p, { oid, mode });
  }
  return index;
}

/** True when `rel` is covered by one of the config's exclude patterns. */
function makeExcluder(patterns) {
  const prefixes = patterns.filter((p) => p.endsWith('/'));
  const exact = new Set(patterns.filter((p) => !p.endsWith('/')));
  return (rel) => exact.has(rel) || prefixes.some((p) => rel.startsWith(p));
}

/**
 * Classify a source ref against a baseline ref.
 *
 * added    - in source, absent from baseline
 * modified - in both, different bytes
 * removed  - in baseline, absent from source. The overlay format has no way to express a
 *            deletion, so these are reported rather than packaged; a non-empty list means
 *            the installed tree cannot be reproduced from the overlay alone.
 */
function classify(sourceRef, baselineRef, exclude) {
  const isExcluded = makeExcluder(exclude);
  const source = treeIndex(sourceRef);
  const baseline = treeIndex(baselineRef);
  const added = [];
  const modified = [];
  const unchanged = [];
  const removed = [];

  for (const [rel, entry] of source) {
    if (isExcluded(rel)) continue;
    const base = baseline.get(rel);
    if (!base) added.push(rel);
    else if (base.oid !== entry.oid) modified.push(rel);
    else unchanged.push(rel);
  }
  for (const rel of baseline.keys()) {
    if (isExcluded(rel)) continue;
    if (!source.has(rel)) removed.push(rel);
  }

  added.sort();
  modified.sort();
  removed.sort();
  return { added, modified, unchanged, removed, source, baseline };
}

/** Stored bytes of one path at one ref, with no checkout filter applied. */
function readBlob(ref, rel) {
  return gitRaw(['cat-file', 'blob', `${ref}:${rel}`]);
}

function writeFileBytes(dest, buf) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, buf);
}

function listFilesRecursive(root) {
  const out = [];
  if (!fs.existsSync(root)) return out;
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) out.push(path.relative(root, full).split(path.sep).join('/'));
    }
  };
  walk(root);
  out.sort();
  return out;
}

/**
 * Check out a ref into `dest` as a detached worktree, replacing whatever was there.
 * Used to materialize a clean baseline for the installer to patch.
 */
function materializeBaseline(ref, dest) {
  if (fs.existsSync(dest)) {
    spawnSync('git', ['worktree', 'remove', '--force', dest], { cwd: REPO_ROOT });
    if (fs.existsSync(dest)) fs.rmSync(dest, { recursive: true, force: true });
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  git(['worktree', 'add', '--detach', '--quiet', dest, ref]);
  return dest;
}

function releaseBaseline(dest) {
  spawnSync('git', ['worktree', 'remove', '--force', dest], { cwd: REPO_ROOT });
  if (fs.existsSync(dest)) fs.rmSync(dest, { recursive: true, force: true });
}

function humanCount(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

module.exports = {
  REPO_ROOT,
  loadConfig,
  git,
  gitRaw,
  requireRef,
  treeIndex,
  makeExcluder,
  classify,
  readBlob,
  writeFileBytes,
  listFilesRecursive,
  materializeBaseline,
  releaseBaseline,
  humanCount,
};
