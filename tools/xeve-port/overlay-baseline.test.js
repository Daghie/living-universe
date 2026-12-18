'use strict';

// Rows for overlay-baseline.js: the public xeve-patch overlay's baseline pin.
// The checked-in config and manifest pin the PUBLIC release (stock-0.12.6 with files
// from origin/main), not the 261126.2 tree they sit in: the overlay files were not
// rebuilt for a release, so a newer baseline tag must be refused. Rows 1 and 6 move
// together with the pin in a public release commit; --dry-run must write nothing;
// write mode is refused; --archive must be the release zip, not an outer bundle.
//
//   node --test tools/xeve-port/overlay-baseline.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const TOOL = path.join(__dirname, 'overlay-baseline.js');
const CONFIG = path.join(__dirname, '..', 'overlay', 'overlay.config.json');
const MANIFEST = path.join(REPO_ROOT, 'packaging', 'patches', 'manifest.json');
const TMP_ROOT = path.join(REPO_ROOT, '.tmp', 'portease-tests');
const NEWER_TAG = 'stock-261126.2';

function scratch(name) {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  return fs.mkdtempSync(path.join(TMP_ROOT, `${name}-${process.pid}-`));
}

function run(args, env = {}) {
  return spawnSync(process.execPath, [TOOL, ...args], {
    cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, ...env },
  });
}

function git(cwd, args, opts = {}) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 1024 * 1024 * 1024, ...opts });
  assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout;
}

function gitBlob(ref, p) {
  const r = spawnSync('git', ['cat-file', 'blob', `${ref}:${p}`], { cwd: REPO_ROOT, maxBuffer: 1024 * 1024 * 1024 });
  return r.status === 0 ? r.stdout : null;
}

function sha256Upper(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex').toUpperCase();
}

test('the overlay pin verifies against the public release (stock-0.12.6 + origin/main)', () => {
  const r = run(['--check', 'stock-0.12.6', '--source', 'origin/main']);
  assert.equal(r.status, 0, r.stderr || r.stdout);
  assert.match(r.stdout, /231 installed entries verified/);
  assert.match(r.stdout, /result\s+PASS/);
});

test('one corrupted baseline hash fails and names the path', () => {
  const out = scratch('badhash');
  try {
    const man = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
    const entry = man.files.find((e) => e.kind === 'modified');
    assert.ok(entry, 'manifest must have a modified entry');
    const hex = entry.baseline.sha256;
    entry.baseline.sha256 = (hex[0] === 'A' ? 'B' : 'A') + hex.slice(1);
    const file = path.join(out, 'manifest.json');
    fs.writeFileSync(file, JSON.stringify(man, null, 2));
    const r = run(['--check', 'stock-0.12.6', '--manifest', file]);
    assert.equal(r.status, 1);
    assert.equal((r.stdout.match(/MISMATCH/g) || []).length, 1, `exactly the corrupted entry must fail:\n${r.stdout}`);
    assert.ok(r.stdout.includes(entry.path), r.stdout);
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test('a config pinned to another release fails the identity check', () => {
  const out = scratch('badcfg');
  try {
    const cfg = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
    cfg.baselineTag = NEWER_TAG;
    const file = path.join(out, 'overlay.config.json');
    fs.writeFileSync(file, JSON.stringify(cfg, null, 2));
    const r = run(['--check', 'stock-0.12.6', '--config', file]);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /IDENTITY .*baselineTag/);
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test('bump --dry-run reports changes but writes nothing', () => {
  const out = scratch('dryrun');
  try {
    const cfgFile = path.join(out, 'overlay.config.json');
    const manFile = path.join(out, 'manifest.json');
    fs.copyFileSync(CONFIG, cfgFile);
    fs.copyFileSync(MANIFEST, manFile);
    const beforeCfg = fs.readFileSync(cfgFile);
    const beforeMan = fs.readFileSync(manFile);
    const r = run(['--bump', 'stock-0.12.6', '--dry-run', '--config', cfgFile, '--manifest', manFile]);
    assert.equal(r.status, 0, r.stderr || r.stdout);
    assert.match(r.stdout, /DRY RUN/);
    assert.ok(fs.readFileSync(cfgFile).equals(beforeCfg), 'dry run must not rewrite the config');
    assert.ok(fs.readFileSync(manFile).equals(beforeMan), 'dry run must not rewrite the manifest');
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test('bump without --dry-run is refused and names build-overlay.js', () => {
  const out = scratch('write');
  try {
    const cfgFile = path.join(out, 'overlay.config.json');
    const manFile = path.join(out, 'manifest.json');
    fs.copyFileSync(CONFIG, cfgFile);
    fs.copyFileSync(MANIFEST, manFile);
    const beforeCfg = fs.readFileSync(cfgFile);
    const beforeMan = fs.readFileSync(manFile);
    const r = run(['--bump', 'stock-0.12.6', '--config', cfgFile, '--manifest', manFile]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /build-overlay\.js/);
    assert.ok(fs.readFileSync(cfgFile).equals(beforeCfg), 'refused bump must not rewrite the config');
    assert.ok(fs.readFileSync(manFile).equals(beforeMan), 'refused bump must not rewrite the manifest');
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});

// Mirror what a bump does to the manifest (baselines and release block from the newer
// tag; installed hashes, i.e. the shipped files, untouched).
function bumpedManifest() {
  const man = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
  const version = JSON.parse(gitBlob(NEWER_TAG, 'config/version.json').toString('utf8')).evejsVersion;
  for (const entry of man.files) {
    const blob = gitBlob(NEWER_TAG, entry.path);
    if (entry.kind === 'modified') {
      if (blob) entry.baseline = { sha256: sha256Upper(blob), size: blob.length };
      else { entry.kind = 'added'; entry.baseline = { sha256: '', size: 0 }; }
    } else if (entry.kind === 'added' && blob) {
      entry.kind = 'modified';
      entry.baseline = { sha256: sha256Upper(blob), size: blob.length };
    }
  }
  man.release.evejs = version;
  man.release.archiveName = `EveJS-${version}.zip`;
  return { man, version };
}

test('a newer-tag baseline with the shipped file set fails the check', () => {
  const out = scratch('bumped');
  try {
    // The manifest bump alone, with the config identity left at the shipped pin: if
    // the shipped pin is bumped to a newer tag this row goes red - move it in the
    // release commit together with row 1.
    const cfgFile = path.join(out, 'overlay.config.json');
    const manFile = path.join(out, 'manifest.json');
    fs.copyFileSync(CONFIG, cfgFile);
    const { man } = bumpedManifest();
    fs.writeFileSync(manFile, JSON.stringify(man, null, 2));
    const r = run(['--check', NEWER_TAG, '--source', 'origin/main', '--config', cfgFile, '--manifest', manFile]);
    assert.equal(r.status, 1, `a ${NEWER_TAG} baseline with the stock-0.12.6 file set must be refused:\n${r.stdout}`);
    assert.match(r.stdout, /IDENTITY .*baselineTag/);
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test('a fully bumped pin still fails against the ported tree (B1)', () => {
  const out = scratch('b1');
  try {
    // The 50971c062 B1 state: config + manifest moved to stock-261126.2, the shipped
    // files untouched. The ported tree does not carry those installed hashes, so the
    // post-build assert must fail instead of blessing the old file set (45 of 231
    // entries happen to be identical; the rest are not this tree).
    const cfg = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
    const { man, version } = bumpedManifest();
    cfg.baselineTag = NEWER_TAG;
    cfg.evejsVersion = version;
    const cfgFile = path.join(out, 'overlay.config.json');
    const manFile = path.join(out, 'manifest.json');
    fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2));
    fs.writeFileSync(manFile, JSON.stringify(man, null, 2));
    const r = run(['--check', NEWER_TAG, '--source', '50971c062', '--config', cfgFile, '--manifest', manFile]);
    assert.equal(r.status, 1, `the bumped pin must not pass against the ported tree:\n${r.stdout}`);
    assert.match(r.stdout, /45 installed entries verified/);
    assert.match(r.stdout, /installed hash\/size does not match source 50971c062/);
    assert.match(r.stdout, /result\s+FAIL/);
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});

function scratchReleaseRepo(out) {
  // A tag that tagVersion() accepts, with the bundle-shaped subtree the outer download
  // has: EveJS-9.9.9/EveJS-9.9.9.zip beside a SHA256SUMS that lists the inner file.
  const repo = path.join(out, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-q']);
  git(repo, ['config', 'user.email', 'portease@example.invalid']);
  git(repo, ['config', 'user.name', 'portease test']);
  const bundle = path.join(repo, 'EveJS-9.9.9');
  fs.mkdirSync(path.join(repo, 'config'), { recursive: true });
  fs.mkdirSync(bundle, { recursive: true });
  fs.writeFileSync(path.join(repo, 'config', 'version.json'), '{"evejsVersion":"9.9.9"}\n');
  fs.writeFileSync(path.join(bundle, 'EveJS-9.9.9.zip'), 'inner release bytes\n');
  fs.writeFileSync(path.join(bundle, 'SHA256SUMS.txt'), `${'0'.repeat(64)}  EveJS-9.9.9.zip\n`);
  fs.writeFileSync(path.join(bundle, 'EvEJS-Updater.zip'), 'updater bytes\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-qm', 'release 9.9.9']);
  git(repo, ['tag', 'stock-9.9.9']);
  return repo;
}

function writePinnedJson(out) {
  const cfgFile = path.join(out, 'overlay.config.json');
  const manFile = path.join(out, 'manifest.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ baselineTag: 'stock-0.12.6', sourceRef: 'main', evejsVersion: '0.12.6' }, null, 2));
  fs.writeFileSync(manFile, JSON.stringify({
    schemaVersion: 3,
    release: { evejs: '0.12.6', archiveName: 'EveJS-v0.12.6.zip', archiveSha256: 'A'.repeat(64) },
    files: [],
  }, null, 2));
  return { cfgFile, manFile };
}

test('bump --archive refuses a zip that is not the release', () => {
  const out = scratch('archive');
  try {
    const repo = scratchReleaseRepo(out);
    const { cfgFile, manFile } = writePinnedJson(out);
    const env = { XEVE_PORT_REPO: repo };
    // Outer bundle: its own bytes are not what its embedded SHA256SUMS lists for the
    // name it shares with the inner release zip.
    const outer = path.join(out, 'EveJS-9.9.9.zip');
    git(repo, ['archive', '--format=zip', '-o', outer, 'stock-9.9.9:EveJS-9.9.9']);
    const sumsRun = run(['--bump', 'stock-9.9.9', '--dry-run', '--archive', outer, '--config', cfgFile, '--manifest', manFile], env);
    assert.equal(sumsRun.status, 1, `the outer bundle must be refused:\n${sumsRun.stdout}${sumsRun.stderr}`);
    assert.match(sumsRun.stderr, /SHA256SUMS/);
    // A zip with no config/version.json and no SHA256SUMS at all is not a release.
    fs.writeFileSync(path.join(repo, 'EveJS-9.9.9', 'inner-note.txt'), 'no sums for this one\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-qm', 'note only']);
    const bare = path.join(out, 'bare.zip');
    git(repo, ['archive', '--format=zip', '-o', bare, 'HEAD:EveJS-9.9.9']);
    const bareRun = run(['--bump', 'stock-9.9.9', '--dry-run', '--archive', bare, '--config', cfgFile, '--manifest', manFile], env);
    assert.equal(bareRun.status, 1, `a zip without config/version.json must be refused:\n${bareRun.stdout}${bareRun.stderr}`);
    assert.match(bareRun.stderr, /config\/version\.json/);
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test('bump --archive accepts the release zip that carries config/version.json', () => {
  const out = scratch('archive-ok');
  try {
    const repo = scratchReleaseRepo(out);
    const { cfgFile, manFile } = writePinnedJson(out);
    const release = path.join(out, 'EveJS-9.9.9.zip');
    git(repo, ['archive', '--format=zip', '-o', release, 'stock-9.9.9']);
    const r = run(['--bump', 'stock-9.9.9', '--dry-run', '--archive', release, '--config', cfgFile, '--manifest', manFile], { XEVE_PORT_REPO: repo });
    assert.equal(r.status, 0, `a release zip must be accepted:\n${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /DRY RUN/);
    assert.match(r.stdout, /archiveSha256 from EveJS-9\.9\.9\.zip/);
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});
