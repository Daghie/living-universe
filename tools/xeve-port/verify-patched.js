// Did every block the mod adds actually land?
//
// patch-modified.js places hunks by context and rejects what it cannot place; place-hunk.js puts
// the rejects in by hand. Both steps can silently lose content - a hunk applied at the wrong
// anchor, a hand placement that transcribed 20 of 24 lines, an escape mangled on the way through
// a shell. node --check catches none of that, and neither does an export-resolution check: the
// file still parses and the symbol still exists.
//
// This compares the mod's own diff against the 0.12.3.1 baseline with the merged file. Every
// contiguous run of ADDED lines three or longer is distinctive enough to require verbatim, so
// each one must appear in the result. Runs of one or two lines are reported as unverifiable
// rather than failed - they are things like `  }` or a single argument, and demanding them
// verbatim would be noise, not signal.
//
//   node verify-patched.js <path> [<path>...]
const fs = require('fs'), path = require('path'), cp = require('child_process'), os = require('os');

const PORT = path.resolve(__dirname, '../..');
const P = require(path.join(__dirname, 'paths.js'));
const B31 = P.B31;
const PATCHES = P.PATCHES;

const targets = process.argv.slice(2).filter((a) => !a.startsWith('--'));
if (!targets.length) { console.error('usage: verify-patched.js <path> [<path>...]'); process.exit(2); }

const man = JSON.parse(fs.readFileSync(path.join(PATCHES, 'manifest.json'), 'utf8'));
const byPath = new Map(man.files.filter((f) => f.kind !== 'added').map((f) => [f.path, f]));
const toLF = (t) => t.replace(/\r\n/g, '\n');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xeve-vp-'));

let failures = 0;
for (const raw of targets) {
  const rel = raw.split(path.sep).join('/');
  const entry = byPath.get(rel);
  if (!entry) { console.log('SKIP  ' + rel + '  (not a modified file in the manifest)'); continue; }

  const w = (n, p) => { const f = path.join(tmp, n); fs.writeFileSync(f, toLF(fs.readFileSync(p, 'utf8'))); return f; };
  const fBase = w('base', path.join(B31, entry.path));
  const fTheirs = w('theirs', path.join(PATCHES,
    entry.source === 'docker-overlay' ? 'docker-overlay' : 'files', entry.path));

  let diffText = '';
  try {
    diffText = cp.execFileSync('diff', ['-u', fBase, fTheirs], { encoding: 'utf8', maxBuffer: 1 << 29 });
  } catch (error) { diffText = String(error.stdout || ''); }

  // Collect contiguous runs of added lines.
  const runs = [];
  let current = [];
  for (const line of diffText.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) { current.push(line.slice(1)); continue; }
    if (current.length) { runs.push(current); current = []; }
  }
  if (current.length) runs.push(current);

  const merged = toLF(fs.readFileSync(path.join(PORT, entry.path), 'utf8'));
  const checkable = runs.filter((r) => r.length >= 3);
  const missing = checkable.filter((r) => !merged.includes(r.join('\n')));

  const short = runs.length - checkable.length;
  const verdict = missing.length ? 'FAIL  ' : 'ok    ';
  console.log(`${verdict}${rel}`);
  console.log(`        ${checkable.length} added block(s) of 3+ lines: ` +
    `${checkable.length - missing.length} present, ${missing.length} missing` +
    (short ? `; ${short} shorter run(s) not verifiable` : ''));
  for (const run of missing.slice(0, 8)) {
    console.log('        missing ' + run.length + ' line(s), starting: ' + JSON.stringify(run[0].trim().slice(0, 90)));
  }
  if (missing.length > 8) console.log(`        ... and ${missing.length - 8} more`);
  failures += missing.length ? 1 : 0;
}
process.exit(failures ? 1 : 0);
