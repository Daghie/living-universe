'use strict';

// Rebuild the shippable Living Universe overlay from this repository.
//
// The overlay used to be hand-maintained against EveJS 0.12.3.1 while the playable server was a
// hand-merged 0.12.6 tree, so the two drifted: every feature added after the port existed only in
// the tree and never reached anyone else's install. This makes the tree the single source of truth
// and the overlay a derived artifact -- `diff(stock tag, main)`, packaged.
//
//   node tools/overlay/build-overlay.js                 rebuild from the configured refs
//   node tools/overlay/build-overlay.js --ref dev       package a branch instead of main
//   node tools/overlay/build-overlay.js --dry-run       report what would change, write nothing
//   --lu-stamp <file>  include the canonical version stamp for this numbered LU release
//
// What it does NOT do is invent module classifications. `xeve-patch modules generate` assigns
// every overlay file to a subsystem from the curated prefix table in
// packaging/internal/modules/classify.go, and refuses to guess. A new file with no rule fails the
// build -- which is the correct failure, not a nuisance. The message names the path, which modules
// already own its neighbours, the eight modules and their gates, and the table to add a prefix to,
// so it is a copy-paste rather than a detour into Go.

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const L = require(path.join(__dirname, 'lib.js'));
const { STAMP_RELATIVE_PATH, readReleaseStamp } = require('./release-stamp');

const PACKAGING = path.join(L.REPO_ROOT, 'packaging');
const OVERLAY_FILES = path.join(PACKAGING, 'patches', 'files');
const XEVE_PATCH = path.join(PACKAGING, 'dist', process.platform === 'win32' ? 'xeve-patch.exe' : 'xeve-patch');

function parseArgs(argv) {
  const args = { dryRun: false, ref: null, baseline: null };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') args.dryRun = true;
    else if (a === '--ref') args.ref = argv[++i];
    else if (a === '--baseline') args.baseline = argv[++i];
    else if (a === '--lu-stamp') {
      const file = argv[++i];
      if (!file || file.startsWith('--')) throw new Error('--lu-stamp needs a file');
      args.luStamp = file;
    }
    else if (a === '--help' || a === '-h') args.help = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  return args;
}

function ensureXevePatch() {
  const r = spawnSync('go', ['build', '-o', XEVE_PATCH, './cmd/xeve-patch'], {
    cwd: PACKAGING,
    encoding: 'utf8',
  });
  if (r.status !== 0) {
    throw new Error(`building xeve-patch failed:\n${r.stderr || r.stdout}`);
  }
  return XEVE_PATCH;
}

function runXevePatch(args, cwd = PACKAGING) {
  const r = spawnSync(XEVE_PATCH, args, { cwd, encoding: 'utf8' });
  process.stdout.write(r.stdout || '');
  if (r.status !== 0) {
    throw new Error(`xeve-patch ${args.join(' ')} failed:\n${r.stderr || r.stdout}`);
  }
  return r.stdout || '';
}

/**
 * The manifest's release block records which upstream tree the baseline hashes came from.
 * There is no official 0.12.6 archive on this machine to hash, so the identity recorded is the
 * SHA-256 of a deterministic zip of the baseline git tag, and the note says exactly that rather
 * than passing it off as the upstream download's hash.
 */
function baselineIdentity(cfg, baselineRef) {
  const zipPath = path.join(PACKAGING, 'dist', `EveJS-v${cfg.evejsVersion}-from-${baselineRef}.zip`);
  fs.mkdirSync(path.dirname(zipPath), { recursive: true });
  L.git(['archive', '--format=zip', '-o', zipPath, baselineRef]);
  const sha = crypto.createHash('sha256').update(fs.readFileSync(zipPath)).digest('hex').toUpperCase();
  return {
    archiveName: `EveJS-v${cfg.evejsVersion}.zip`,
    archiveSha256: sha,
    note:
      `Baseline hashes come from the ${baselineRef} git tag in the server repository. `
      + `archiveSha256 is the SHA-256 of \`git archive --format=zip ${baselineRef}\`, not of an `
      + `upstream download -- replace it with the official archive hash when you have it.`,
    zipPath,
  };
}

function main() {
  const args = parseArgs(process.argv);
  if (args.help) {
    console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(2, 17).join('\n').replace(/^\/\/ ?/gm, ''));
    return 0;
  }

  const cfg = L.loadConfig();
  const sourceRef = L.requireRef(args.ref || cfg.sourceRef);
  const baselineRef = args.baseline || cfg.baselineTag;
  L.requireRef(baselineRef);
  const stampBytes = args.luStamp ? readReleaseStamp(args.luStamp, sourceRef) : null;

  console.log(`overlay source   ${sourceRef}`);
  console.log(`overlay baseline ${baselineRef}`);
  console.log('');

  const { added, modified, unchanged, removed, baseline } = L.classify(sourceRef, baselineRef, cfg.exclude);
  const dockerOverlay = path.join(PACKAGING, 'patches', 'docker-overlay');
  const dockerPaths = L.listFilesRecursive(dockerOverlay);
  if (dockerPaths.includes(STAMP_RELATIVE_PATH)) {
    throw new Error('The LU version stamp belongs in the main overlay, not the Docker overlay');
  }
  if (stampBytes) {
    if (baseline.has(STAMP_RELATIVE_PATH)) throw new Error('The EveJS baseline already has an LU version stamp');
    if (dockerPaths.includes('config/version.json') && !modified.includes('config/version.json')) {
      throw new Error('A Docker override would replace the EveJS version used for the stamp');
    }
    added.push(STAMP_RELATIVE_PATH);
  }
  const shipped = [...added, ...modified].sort();

  console.log(`  ${String(added.length).padStart(5)} added`);
  console.log(`  ${String(modified.length).padStart(5)} modified`);
  console.log(`  ${String(unchanged.length).padStart(5)} identical to baseline (not packaged)`);
  console.log(`  ${String(shipped.length).padStart(5)} files in the overlay`);

  if (removed.length) {
    console.log('');
    console.log(`WARNING: ${L.humanCount(removed.length, 'file')} present in the baseline and absent from`);
    console.log('         the source tree. The overlay format only adds and replaces, so an install');
    console.log('         built from it will still carry these:');
    for (const rel of removed.slice(0, 20)) console.log(`           ${rel}`);
    if (removed.length > 20) console.log(`           ... and ${removed.length - 20} more`);
  }

  const existing = L.listFilesRecursive(OVERLAY_FILES);
  const wanted = new Set(shipped);
  const stale = existing.filter((rel) => !wanted.has(rel));

  if (args.dryRun) {
    console.log('');
    console.log(`--dry-run: would write ${L.humanCount(shipped.length, 'file')} and prune ${stale.length}`);
    const brandNew = shipped.filter((rel) => !existing.includes(rel));
    for (const rel of brandNew.slice(0, 25)) console.log(`  + ${rel}`);
    if (brandNew.length > 25) console.log(`  ... and ${brandNew.length - 25} more additions`);
    for (const rel of stale.slice(0, 25)) console.log(`  - ${rel}`);
    return 0;
  }

  // Write the supplied stamp and the stored git bytes without converting line endings.
  for (const rel of stale) {
    fs.rmSync(path.join(OVERLAY_FILES, rel.split('/').join(path.sep)), { force: true });
  }
  for (const rel of shipped) {
    const bytes = rel === STAMP_RELATIVE_PATH ? stampBytes : L.readBlob(sourceRef, rel);
    L.writeFileBytes(path.join(OVERLAY_FILES, rel), bytes);
  }
  console.log('');
  console.log(`wrote ${L.humanCount(shipped.length, 'file')} into packaging/patches/files, pruned ${stale.length}`);

  // The docker overlay wins for any path it also holds -- manifest generation marks those files
  // `source: docker-overlay` and the installer applies them last, on every install, not just
  // container ones. Its copies were built against 0.12.3.1, so leaving them alone means a fresh
  // install of a 0.12.6 tree gets a three-releases-old sqliteStore.js written over a working one.
  //
  // There is no 0.12.6 container variant of these files anywhere in this repository: the tree has
  // exactly one copy of each and that is the copy that runs. So refresh the docker overlay from
  // the same bytes rather than inventing a variant. If a genuinely container-only difference is
  // ever needed, it has to be authored here deliberately and this step taught to leave it alone.
  const refreshed = [];
  const orphaned = [];
  for (const rel of dockerPaths) {
    if (wanted.has(rel)) {
      L.writeFileBytes(path.join(dockerOverlay, rel.split('/').join(path.sep)), L.readBlob(sourceRef, rel));
      refreshed.push(rel);
    } else {
      orphaned.push(rel);
    }
  }
  if (refreshed.length) {
    console.log(`refreshed ${L.humanCount(refreshed.length, 'file')} in patches/docker-overlay to match:`);
    for (const rel of refreshed) console.log(`    ${rel}`);
  }
  if (orphaned.length) {
    console.log('');
    console.log(`WARNING: ${L.humanCount(orphaned.length, 'docker-overlay file')} no longer differs from the`);
    console.log('         baseline, or is excluded. It will still be installed, over a file the main');
    console.log('         overlay does not touch:');
    for (const rel of orphaned) console.log(`           ${rel}`);
  }

  // Regenerate the manifest and the module index against a real baseline checkout.
  ensureXevePatch();
  const baselineTree = path.join(PACKAGING, 'tmp', `EveJS-v${cfg.evejsVersion}`);
  L.materializeBaseline(baselineRef, baselineTree);
  try {
    const id = baselineIdentity(cfg, baselineRef);
    console.log('');
    // From the overlay content, not the manifest: the manifest still describes the previous
    // file set and cannot be rewritten until the index covers the new one.
    runXevePatch(['modules', 'generate', '--from-overlay']);
    runXevePatch([
      'manifest', 'generate',
      '--baseline', baselineTree,
      '--evejs', cfg.evejsVersion,
      '--archive-name', id.archiveName,
      '--archive-sha256', id.archiveSha256,
    ]);
    runXevePatch(['audit']);
  } finally {
    L.releaseBaseline(baselineTree);
  }

  console.log('');
  console.log('Next: node tools/overlay/verify-overlay.js  -- proves a stock tree + this overlay');
  console.log('      reproduces the source tree byte for byte.');
  return 0;
}

try {
  process.exit(main());
} catch (err) {
  console.error(`build-overlay: ${err.message}`);
  process.exit(1);
}
