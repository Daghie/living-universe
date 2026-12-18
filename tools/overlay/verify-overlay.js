'use strict';

// Prove that the shipped overlay actually reproduces this server on someone else's install.
//
// Takes a clean baseline checkout, runs the real `xeve-patch install` against it exactly as a
// community user would, then compares every file the overlay is responsible for against the
// source tree byte for byte. Anything that differs is a file the overlay cannot deliver, which is
// the only failure mode that matters for shipping.
//
//   node tools/overlay/verify-overlay.js              verify the configured refs
//   node tools/overlay/verify-overlay.js --ref dev    verify a branch instead of main
//   node tools/overlay/verify-overlay.js --keep       leave the installed tree for inspection
//   --lu-stamp <file>  verify the installed version stamp against the numbered LU release
//
// A pass means: stock EveJS + this overlay == the tree you play, for every path outside the
// exclude list in overlay.config.json.

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const L = require(path.join(__dirname, 'lib.js'));
const { STAMP_RELATIVE_PATH, readReleaseStamp } = require('./release-stamp');

const PACKAGING = path.join(L.REPO_ROOT, 'packaging');
const XEVE_PATCH = path.join(PACKAGING, 'dist', process.platform === 'win32' ? 'xeve-patch.exe' : 'xeve-patch');

function parseArgs(argv) {
  const args = { ref: null, baseline: null, keep: false };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--keep') args.keep = true;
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

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function main() {
  const args = parseArgs(process.argv);
  if (args.help) {
    console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(2, 18).join('\n').replace(/^\/\/ ?/gm, ''));
    return 0;
  }

  const cfg = L.loadConfig();
  const sourceRef = L.requireRef(args.ref || cfg.sourceRef);
  const baselineRef = args.baseline || cfg.baselineTag;
  L.requireRef(baselineRef);
  const stampBytes = args.luStamp ? readReleaseStamp(args.luStamp, sourceRef) : null;

  if (!fs.existsSync(XEVE_PATCH)) {
    const b = spawnSync('go', ['build', '-o', XEVE_PATCH, './cmd/xeve-patch'], { cwd: PACKAGING, encoding: 'utf8' });
    if (b.status !== 0) throw new Error(`building xeve-patch failed:\n${b.stderr || b.stdout}`);
  }

  const target = path.join(PACKAGING, 'tmp', 'verify-install');
  console.log(`baseline   ${baselineRef}`);
  console.log(`source     ${sourceRef}`);
  console.log(`installing into ${path.relative(L.REPO_ROOT, target)}`);
  L.materializeBaseline(baselineRef, target);

  let failures = [];
  let checked = 0;
  try {
    const install = spawnSync(XEVE_PATCH, ['install', target], { cwd: PACKAGING, encoding: 'utf8' });
    process.stdout.write(install.stdout || '');
    if (install.status !== 0) {
      console.error(install.stderr || '');
      console.error('');
      console.error('FAIL: the installer refused the clean baseline. Nothing was compared.');
      return 1;
    }

    // Everything the overlay is responsible for: every path in the source tree that is not
    // excluded. Unchanged files are included on purpose -- if the installer damaged one, that is
    // exactly as bad as failing to deliver a modified one.
    const isExcluded = L.makeExcluder(cfg.exclude);
    const source = L.treeIndex(sourceRef);
    const missing = [];
    const differing = [];

    for (const rel of source.keys()) {
      if (isExcluded(rel)) continue;
      checked++;
      const onDisk = path.join(target, rel.split('/').join(path.sep));
      if (!fs.existsSync(onDisk)) { missing.push(rel); continue; }
      const want = L.readBlob(sourceRef, rel);
      const got = fs.readFileSync(onDisk);
      if (want.length !== got.length || sha256(want) !== sha256(got)) {
        differing.push({ rel, want: want.length, got: got.length });
      }
    }

    const stampPath = path.join(target, STAMP_RELATIVE_PATH);
    if (stampBytes) {
      checked++;
      if (!fs.existsSync(stampPath)) {
        missing.push(STAMP_RELATIVE_PATH);
      } else {
        const got = fs.readFileSync(stampPath);
        if (!got.equals(stampBytes)) differing.push({ rel: STAMP_RELATIVE_PATH, want: stampBytes.length, got: got.length });
      }
    } else if (fs.existsSync(stampPath)) {
      throw new Error('The installed overlay has a version stamp. Pass the release stamp with --lu-stamp.');
    }

    console.log('');
    console.log(`compared ${checked} files the overlay is responsible for`);
    console.log(`  missing from the install: ${missing.length}`);
    console.log(`  present but different:    ${differing.length}`);

    for (const rel of missing.slice(0, 25)) console.log(`    MISSING  ${rel}`);
    if (missing.length > 25) console.log(`    ... and ${missing.length - 25} more`);
    for (const d of differing.slice(0, 25)) {
      console.log(`    DIFFERS  ${d.rel}  (expected ${d.want} bytes, installed ${d.got} bytes)`);
    }
    if (differing.length > 25) console.log(`    ... and ${differing.length - 25} more`);

    failures = [...missing, ...differing.map((d) => d.rel)];
  } finally {
    if (args.keep) console.log(`\nleft in place: ${target}`);
    else L.releaseBaseline(target);
  }

  console.log('');
  if (failures.length === 0) {
    console.log(`PASS: stock EveJS ${cfg.evejsVersion} + this overlay reproduces ${sourceRef} exactly (${checked} files).`);
    return 0;
  }
  console.log(`FAIL: ${L.humanCount(failures.length, 'file')} the overlay cannot deliver.`);
  return 1;
}

try {
  process.exit(main());
} catch (err) {
  console.error(`verify-overlay: ${err.message}`);
  process.exit(1);
}
