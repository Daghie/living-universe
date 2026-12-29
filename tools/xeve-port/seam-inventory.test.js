'use strict';

// Rows for seam-inventory.js: the checked-in census of stock files LU modifies.
// Head must pass against its own baseline (stock-261223.2); a missing or stale
// inventory entry must fail and name the file; an older baseline must expose the
// entries that are not modified relative to it.
//
//   node --test tools/xeve-port/seam-inventory.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const TOOL = path.join(__dirname, 'seam-inventory.js');
const INVENTORY = path.join(__dirname, 'seam-inventory.json');
const TMP_ROOT = path.join(REPO_ROOT, '.tmp', 'portease-tests');

function scratch(name) {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  return fs.mkdtempSync(path.join(TMP_ROOT, `${name}-${process.pid}-`));
}

function run(args) {
  return spawnSync(process.execPath, [TOOL, ...args], {
    cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  });
}

test('the inventory covers every stock file the tree modifies', () => {
  const r = run(['--check', 'stock-261223.2']);
  assert.equal(r.status, 0, r.stderr || r.stdout);
  // 499 (worklist-3, 9 Dec 2026): union of 77b (+ playerMiningCargo.js) and the pull request 696 rebuild (+ 17 files), 498 -> 499.
  // 500 (N1 r2, 15 Dec 2026): + server/src/_secondary/healthMonitor/server.js, 499 -> 500.
  // 500 (fw5 combined, 15 Dec 2026): + tools/Updater/update-policy.json (piece F's prebuilt policy line), 499 -> 500.
  // 501 (combined-261216, 16 Dec 2026): union of N1 (+ healthMonitor/server.js) and fw5 (+ tools/Updater/update-policy.json), 500 -> 501.
  // 500 (pull request 772 rebuild, 16 Dec 2026: + dogmaService.js ammo swap); 499 (worklist-3, 9 Dec 2026): union of 77b (+ playerMiningCargo.js) and the pull request 696 rebuild (+ 17 files), 498 -> 499.
  // 502 (combined-261216 late-add, 16 Dec 2026): union of the 501 line above and the pull request 772 rebuild (+ server/src/services/dogma/dogmaService.js), 501 -> 502.
  // 508 (bot portraits, 20 Dec 2026): + image/server.js, imageEdgeProcess.worker.js, imageEdgeRuntime.js (map via the mod API), 505 -> 508.
  // 510 (1.0.1 combine-d, 20 Dec 2026): union of the 508 line above and the 1.0.1 skill plan limit (+ skillPlanGatewayService.js, corpSkillPlanGatewayService.js), 508 -> 510.
  // 509 (101 retry loops, 21 Dec 2026): + killmailPostCommitPipeline.js (C-S1 give-up rule), 508 -> 509.
  // 511 (1.0.1 combine-e, 21 Dec 2026): union of the 510 and 509 lines above, 510 -> 511.
  // 490 (port 261223.2): counted against stock-261223.2. Stock moved, so many former LU edits are stock's
  // again or live in _secondary add-ons; last added: nodeGraphRuntime.js (dungeon save fence). Then 488:
  // importPlayers.js and migrateJsonToSqlite.js are stock again (A2a round 3).
  // 489 (ore part): + oreAnomalySecurityAuthority.js and dungeonSiteSpawnPolicy.js (LU's ore mix); empireSecurityNpcCatalog.js
  // is stock again (B2a round 5).
  // 486 (A2b r4): bookmarkRuntimeState.js, calendarStore.js, characterSettingsState.js are stock again (dead purge commands out).
  // 487 (gas share): + tools/ConfigEditor/core/settingsGuide.js (the two EveJS gas settings).
  // 488 (docs): + doc/SETUP.md (one line: LU worlds are moved with move-world, never copied by hand).
  // 489 (server packages): + tools/Setup/Setup-EvEJS.ps1 (the sentence of the step "Server packages").
  // 490 (docs, PR 824): + doc/TROUBLESHOOTING.md (one entry: Windows blocks a file, or the market does not start).
  assert.match(r.stdout, /modified {2}490 stock files/);
  assert.match(r.stdout, /result\s+PASS/);
});

test('a modified stock file missing from the inventory is a failure that names it', () => {
  const out = scratch('missing');
  try {
    const inv = JSON.parse(fs.readFileSync(INVENTORY, 'utf8'));
    const removed = inv.entries.splice(0, 1)[0];
    inv.count = inv.entries.length;
    const file = path.join(out, 'inventory.json');
    fs.writeFileSync(file, JSON.stringify(inv, null, 2));
    const r = run(['--check', 'stock-261223.2', '--inventory', file]);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /MISSING/);
    assert.ok(r.stdout.includes(removed.path), r.stdout);
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test('a stale inventory entry is a failure that names it', () => {
  const out = scratch('stale');
  try {
    const inv = JSON.parse(fs.readFileSync(INVENTORY, 'utf8'));
    inv.entries.push({ path: 'server/src/never-modified-by-lu.js', area: 'server/src', owner: 'lu-stock-seams', reason: 'test' });
    inv.count = inv.entries.length;
    const file = path.join(out, 'inventory.json');
    fs.writeFileSync(file, JSON.stringify(inv, null, 2));
    const r = run(['--check', 'stock-261223.2', '--inventory', file]);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /STALE/);
    assert.match(r.stdout, /server\/src\/never-modified-by-lu\.js/);
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test('checking an older baseline exposes files not modified against it', () => {
  const r = run(['--check', 'stock-261115.2']);
  assert.equal(r.status, 1, 'the 261126.2 inventory must not pass as a 261115.2 inventory');
  assert.match(r.stdout, /MISSING/);
});
