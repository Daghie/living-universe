// Context-based alternative to merge-modified.js, for files where diff3 misaligns.
//
// merge-modified.js aligns three files line by line. That is right when the mod edits in place.
// It falls apart when the mod INSERTS heavily or MOVES code: Living Universe grows
// services/mining/miningNpcOperations.js from 3,121 lines to 9,531, and diff3 then matches
// fragments of the mod's brand-new functions against 0.12.6's edits to unrelated ones. On that
// file diff3 produced 15 conflicts, most of them false alignments - including one where the mod
// had simply moved buildFleetMineableClaimCounts and 0.12.6 had edited it in place, so neither
// "ours" nor "theirs" was a correct resolution.
//
// GNU patch places each hunk by CONTEXT instead, which survives both moves and insertion drift.
// Same file, zero fuzz: 31 of 39 hunks land, 8 reject. The rejects are the real work.
//
//   node patch-modified.js <path> [--fuzz N] [--dry]
//
// Rejected hunks are left in <path>.rej for hand placement; nothing is written on --dry.
// Line endings are normalized for the patch and restored per line afterwards, so an untouched
// line keeps its own ending even in a mixed-EOL file (see restore-eol.js).
const fs = require('fs'), path = require('path'), cp = require('child_process'), os = require('os');

const PORT = path.resolve(__dirname, '..', '..').split(path.sep).join('/');
const P = require(path.join(__dirname, 'paths.js'));
const B31 = P.B31;
const PATCHES = P.PATCHES;

const argv = process.argv.slice(2);
const dry = argv.includes('--dry');
const fuzzArg = argv.indexOf('--fuzz');
const fuzz = fuzzArg >= 0 ? String(Number(argv[fuzzArg + 1]) || 0) : '0';
const rel = argv.filter((a, i) => !a.startsWith('--') && (fuzzArg < 0 || i !== fuzzArg + 1))[0];
if (!rel) { console.error('usage: patch-modified.js <path> [--fuzz N] [--dry]'); process.exit(2); }

const man = JSON.parse(fs.readFileSync(path.join(PATCHES, 'manifest.json'), 'utf8'));
const entry = man.files.filter((f) => f.kind !== 'added').find((f) => f.path === rel.split(path.sep).join('/'));
if (!entry) { console.error('not a modified file in the manifest: ' + rel); process.exit(2); }

const luSource = path.join(PATCHES, entry.source === 'docker-overlay' ? 'docker-overlay' : 'files', entry.path);
const oursPath = path.join(PORT, entry.path);
const toLF = (t) => t.replace(/\r\n/g, '\n');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xeve-patch-'));
const w = (n, p) => { const f = path.join(tmp, n); fs.writeFileSync(f, toLF(fs.readFileSync(p, 'utf8'))); return f; };
const fBase = w('base', path.join(B31, entry.path));
const fTheirs = w('theirs', luSource);
const fMerged = w('merged', oursPath);
const fPatch = path.join(tmp, 'lu.patch');

// diff exits 1 when the files differ, which is the normal case here.
let patchText = '';
try {
  patchText = cp.execFileSync('diff', ['-u', fBase, fTheirs], { encoding: 'utf8', maxBuffer: 1 << 29 });
} catch (error) {
  if (typeof error.stdout !== 'string' || error.status > 1) {
    console.error('diff failed: ' + error.message);
    process.exit(1);
  }
  patchText = error.stdout;
}
fs.writeFileSync(fPatch, patchText);
const hunks = (patchText.match(/^@@/gm) || []).length;

const rejPath = path.join(tmp, 'merged.rej');
let out = '';
try {
  out = cp.execFileSync('patch', ['--no-backup-if-mismatch', '-F', fuzz,
    '-r', rejPath, fMerged, fPatch], { encoding: 'utf8' });
} catch (error) {
  out = String(error.stdout || '') + String(error.stderr || '');
}
const failed = (out.match(/^Hunk #\d+ FAILED/gm) || []).map((l) => l.match(/#(\d+)/)[1]);
const fuzzed = (out.match(/^Hunk #\d+ succeeded .* with fuzz \d+/gm) || []);

if (!dry) {
  fs.writeFileSync(oursPath, fs.readFileSync(fMerged, 'utf8'));
  cp.execFileSync(process.execPath, [path.join(__dirname, 'restore-eol.js'), entry.path], {
    cwd: PORT, encoding: 'utf8', stdio: 'inherit',
  });
  if (fs.existsSync(rejPath)) {
    fs.copyFileSync(rejPath, oursPath + '.rej');
  }
}

console.log(`\n${entry.path}`);
console.log(`  ${hunks} hunk(s), fuzz ${fuzz}: ${hunks - failed.length} applied, ${failed.length} rejected` +
  (fuzzed.length ? `, ${fuzzed.length} placed with fuzz` : ''));
if (failed.length) {
  console.log('  rejected: #' + failed.join(', #'));
  console.log(dry ? '  (dry run - no .rej written)' : '  hand-place them from ' + entry.path + '.rej');
}
process.exit(failed.length ? 1 : 0);
