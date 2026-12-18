'use strict';

// seam-inventory: the checked-in list of stock files Living Universe has edited.
//
// The seam pilot (docs/SEAM-PILOT.md) established that converting hooks to extension
// points does not reduce merge work: every stock edit still needs a decision at the
// next release. What answers "how much of the next port is ours?" is a census of the
// stock files the tree currently modifies, pinned so it cannot grow unnoticed.
//
//   node tools/xeve-port/seam-inventory.js --check                  (# current baseline)
//   node tools/xeve-port/seam-inventory.js --check stock-261130.2   (# a release not yet ported)
//   node tools/xeve-port/seam-inventory.js --write                  (bootstrap/regenerate)
//
// --check fails when a modified stock file is missing from the inventory or an
// inventory entry is no longer modified (stale). Against a tag the tree does not
// descend from, it reports that tag's drift instead: files the new release deletes
// that the inventory owns are hard failures, files it changes are the re-merge list.
//
// Exit codes: 0 clean; 1 inventory violation (or a deleted owned file); 2 usage/ref
// error; 3 the tag is newer than the tree's baseline (a port merge is still required;
// the drift report above is informational until then).

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const REPO_ROOT = process.env.XEVE_PORT_REPO
  ? path.resolve(process.env.XEVE_PORT_REPO)
  : path.resolve(__dirname, '..', '..');
const DEFAULT_INVENTORY = path.join(__dirname, 'seam-inventory.json');
const SELF = 'tools/xeve-port/seam-inventory.js';

function die(message, code = 2) {
  const err = new Error(message);
  err.exitCode = code;
  throw err;
}

function git(args, opts = {}) {
  const r = spawnSync('git', args, {
    cwd: REPO_ROOT,
    encoding: opts.encoding || 'utf8',
    maxBuffer: 1024 * 1024 * 1024,
    input: opts.input,
  });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${(r.stderr || '').toString().slice(0, 1000)}`);
  return r.stdout;
}

function revParse(ref) {
  const r = spawnSync('git', ['rev-parse', '--verify', `${ref}^{commit}`], { cwd: REPO_ROOT, encoding: 'utf8' });
  if (r.status !== 0) die(`no such ref: ${ref}`, 2);
  return r.stdout.trim();
}

function isAncestor(a, b) {
  return spawnSync('git', ['merge-base', '--is-ancestor', a, b], { cwd: REPO_ROOT }).status === 0;
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { args._.push(a); continue; }
    const key = a.slice(2);
    if (['check', 'write', 'json', 'help', 'force'].includes(key)) args[key] = true;
    else if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) die(`--${key} needs a value`, 2);
    else args[key] = argv[++i];
  }
  return args;
}

function usage() {
  console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(2, 24).join('\n').replace(/^\/\/ ?/gm, ''));
}

// Which skill arms the review of a stock file LU has edited. This routes humans, it
// does not gate anything; the inventory gate is membership alone.
const OWNER_RULES = [
  [/^server\/src\/space\/npc\//, 'lu-pilot-logic'],
  [/^server\/src\/space\/runtime|^server\/src\/space\//, 'lu-combat'],
  [/^server\/src\/services\/mining\//, 'lu-mining'],
  [/^server\/src\/services\/market\//, 'lu-market'],
  [/^server\/src\/services\/corporation\//, 'lu-corp'],
  [/^server\/src\/services\/(missions|dungeon)\//, 'lu-missions'],
  [/^server\/src\/services\/faction\//, 'lu-factions'],
  [/^server\/src\/services\/industry\//, 'lu-industry'],
  [/^server\/src\/services\/freight|^server\/src\/services\/hauler/, 'lu-freight'],
  [/^server\/src\/services\/hireling/, 'lu-hirelings'],
  [/^server\/src\/gameStore\//, 'lu-perf-saves'],
  [/^server\/src\/services\/(economy|livingEconomy)/, 'lu-economy-pulse'],
  [/^server\/src\/liveEvents\//, 'lu-world-events'],
  [/^server\/src\/xEve\//, 'lu-xeve-ledger'],
  [/^server\/scripts\//, 'lu-dev-tools'],
  [/^tools\//, 'lu-dev-tools'],
  [/^server\/tests\//, 'lu-tests'],
  [/^config\//, 'lu-config-gates'],
];

function ownerFor(p) {
  for (const [re, owner] of OWNER_RULES) if (re.test(p)) return owner;
  return 'lu-stock-seams';
}

function areaFor(p) {
  const parts = p.split('/');
  if (parts[0] === 'server' && parts[1] === 'src' && parts.length > 3) return `server/src/${parts[2]}`;
  if (parts.length > 1) return `${parts[0]}/${parts[1]}`;
  return parts[0];
}

function newestStockTag(ref) {
  const r = spawnSync('git', ['describe', '--tags', '--abbrev=0', '--match', 'stock-*', ref], {
    cwd: REPO_ROOT, encoding: 'utf8',
  });
  if (r.status !== 0) die(`cannot find a stock-* tag reachable from ${ref}`);
  return r.stdout.trim();
}

function modifiedStockFiles(anchor, ref) {
  const out = git(['diff', '--name-only', '--diff-filter=M', '--ignore-cr-at-eol', anchor, ref]);
  return out.split('\n').map((l) => l.trim()).filter(Boolean).sort();
}

function changedStatuses(from, to) {
  const out = git(['diff', '--name-status', '--no-renames', '-z', from, to]);
  const fields = out.split('\0');
  const map = new Map();
  for (let i = 0; i + 1 < fields.length; i += 2) {
    if (!fields[i]) continue;
    map.set(fields[i + 1], fields[i][0]);
  }
  return map;
}

function loadInventory(file) {
  if (!fs.existsSync(file)) die(`no inventory at ${file}; run --write first`, 2);
  let inv;
  try { inv = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { die(`inventory is not valid JSON: ${e.message}`); }
  if (!Array.isArray(inv.entries)) die('inventory has no entries array');
  return inv;
}

function buildInventory(anchor, ref) {
  const commit = revParse(ref);
  const files = modifiedStockFiles(anchor, ref);
  return {
    schemaVersion: 1,
    generatedFrom: {
      ref,
      commit,
      baselineTag: anchor,
      baselineCommit: revParse(anchor),
      command: 'node tools/xeve-port/seam-inventory.js --write',
    },
    count: files.length,
    entries: files.map((p) => ({
      path: p,
      area: areaFor(p),
      owner: ownerFor(p),
      reason: 'LU edits inside a stock file; this is a merge decision at the next release',
    })),
  };
}

function compare(inventory, modified) {
  const listed = new Map(inventory.entries.map((e) => [e.path, e]));
  const now = new Set(modified);
  const missing = modified.filter((p) => !listed.has(p));
  const stale = inventory.entries.filter((e) => !now.has(e.path)).map((e) => e.path).sort();
  return { missing, stale, listed };
}

function reportDrift(anchor, tag) {
  const statuses = changedStatuses(anchor, tag);
  const statusCounts = {};
  for (const s of statuses.values()) statusCounts[s] = (statusCounts[s] || 0) + 1;
  return { statuses, statusCounts };
}

function check(args) {
  const ref = args.ref || 'HEAD';
  const commit = revParse(ref);
  const tag = args._[0] || newestStockTag(ref);
  revParse(tag);
  const ancestor = isAncestor(tag, commit);
  const anchor = ancestor ? tag : newestStockTag(ref);
  const invFile = args.inventory ? path.resolve(args.inventory) : DEFAULT_INVENTORY;
  const inventory = loadInventory(invFile);
  const modified = modifiedStockFiles(anchor, ref);
  const { missing, stale } = compare(inventory, modified);

  const result = {
    command: 'check', repo: REPO_ROOT, ref, commit, tag,
    ancestor, anchor, baselineTag: inventory.generatedFrom ? inventory.generatedFrom.baselineTag : null,
    modified: modified.length, inventoryEntries: inventory.entries.length,
    missing, stale, drift: null,
  };
  let exitCode = 0;

  if (!ancestor) {
    const { statuses, statusCounts } = reportDrift(anchor, tag);
    const owned = new Set(inventory.entries.map((e) => e.path));
    const deletedOwned = [...statuses].filter(([p, s]) => s === 'D' && owned.has(p)).map(([p]) => p).sort();
    const remerge = [...statuses].filter(([p, s]) => s === 'M' && owned.has(p)).map(([p]) => p).sort();
    const addedStock = [...statuses].filter(([, s]) => s === 'A').length;
    result.drift = { from: anchor, to: tag, statusCounts, deletedOwned, remerge, addedStock };
    if (deletedOwned.length) exitCode = 1;
    else exitCode = 3;
  } else if (missing.length || stale.length) {
    exitCode = 1;
  }

  if (args.json) console.log(JSON.stringify(result, null, 2));
  else {
    console.log(`ref       ${ref} ${commit}`);
    console.log(`tag       ${tag} (${ancestor ? 'baseline' : 'newer release; port not merged yet'})`);
    console.log(`anchor    ${anchor}`);
    console.log(`modified  ${modified.length} stock files (${anchor}..${ref}, EOL-only ignored)`);
    console.log(`inventory ${inventory.entries.length} entries (${invFile})`);
    if (missing.length) {
      console.log(`MISSING   ${missing.length} modified stock file(s) not in the inventory:`);
      for (const p of missing.slice(0, 30)) console.log(`  + ${p}`);
      if (missing.length > 30) console.log(`  ... and ${missing.length - 30} more`);
    }
    if (stale.length) {
      console.log(`STALE     ${stale.length} inventory entr${stale.length === 1 ? 'y is' : 'ies are'} no longer modified:`);
      for (const p of stale.slice(0, 30)) console.log(`  - ${p}`);
      if (stale.length > 30) console.log(`  ... and ${stale.length - 30} more`);
    }
    if (result.drift) {
      const d = result.drift;
      console.log(`drift     ${d.from}..${d.to}: ${Object.entries(d.statusCounts).map(([k, n]) => `${k}:${n}`).join(' ')}`);
      console.log(`          ${d.remerge.length} inventory file(s) also changed by the new release (re-merge list)`);
      console.log(`          ${d.addedStock} new stock file(s)`);
      if (d.deletedOwned.length) {
        console.log(`BROKEN    ${d.deletedOwned.length} inventory file(s) deleted by the new release:`);
        for (const p of d.deletedOwned.slice(0, 30)) console.log(`  ! ${p}`);
      } else {
        console.log('          no inventory file deleted by the new release');
      }
      if (exitCode === 3) console.log('result    port merge still required before this tag can be checked as a baseline');
    }
    console.log(exitCode === 0 ? 'result    PASS' : 'result    FAIL');
  }
  return exitCode;
}

function write(args) {
  const ref = args.ref || 'HEAD';
  const tag = args._[0];
  const anchor = tag || newestStockTag(ref);
  if (tag && !isAncestor(tag, revParse(ref))) die(`${tag} is not an ancestor of ${ref}; a new baseline needs the port merge first`);
  const invFile = args.inventory ? path.resolve(args.inventory) : DEFAULT_INVENTORY;
  if (fs.existsSync(invFile) && !args.force) die(`${invFile} exists; pass --force to regenerate it`);
  const inventory = buildInventory(anchor, ref);
  fs.mkdirSync(path.dirname(invFile), { recursive: true });
  fs.writeFileSync(invFile, JSON.stringify(inventory, null, 2) + '\n');
  console.log(`wrote ${invFile}: ${inventory.count} modified stock files against ${anchor} (${inventory.generatedFrom.commit.slice(0, 9)})`);
  return 0;
}

function main(argv) {
  const args = parseArgs(argv);
  if (args.help) { usage(); return 0; }
  if (args.write) return write(args);
  return check(args);
}

try {
  process.exitCode = main(process.argv);
} catch (e) {
  console.error(`seam-inventory: ${e.message}`);
  process.exitCode = e.exitCode || 2;
}
