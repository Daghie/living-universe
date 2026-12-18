// Three-way merge of Living Universe's hooks into the 0.12.6 tree.
//
// patches/files/ holds the mod's FINAL BYTES against a 0.12.3.1 baseline, not diffs, so a file
// cannot simply be copied - that would revert every 0.12.6 change in it. Each one is a real
// 3-way merge:
//
//     base   = EveJs/v0.12.3.1/<path>          what the mod was written against
//     ours   = this tree/<path>                0.12.6, plus any earlier port step
//     theirs = patches/files/<path>            the mod's result
//
// Line endings are normalized to LF for the merge and the target file's own convention is
// restored on write. Without that, a CRLF/LF mismatch between the three inputs makes every
// line look changed and the merge is meaningless. 14 of the 66 modified files have such a
// mismatch.
//
// Usage:
//   node merge-modified.js --dry            report what would merge, write nothing
//   node merge-modified.js                  merge every zero-loss file
//   node merge-modified.js --all            merge all 66 (steps 3+4; expect conflicts)
//   node merge-modified.js path [path...]   merge just these
const fs = require('fs'), path = require('path'), cp = require('child_process'), os = require('os');

const PORT = path.resolve(__dirname, '..', '..').split(path.sep).join('/');
const P = require(path.join(__dirname, 'paths.js'));
const B31 = P.B31;
const PATCHES = P.PATCHES;

const argv = process.argv.slice(2);
const dry = argv.includes('--dry');
const all = argv.includes('--all');
const explicit = argv.filter((a) => !a.startsWith('--'));

const man = JSON.parse(fs.readFileSync(path.join(PATCHES, 'manifest.json'), 'utf8'));
const modified = man.files.filter((f) => f.kind !== 'added');
const byPath = new Map(modified.map((f) => [f.path, f]));

let targets;
if (explicit.length) {
  targets = explicit.map((p) => p.replace(/\\/g, '/'));
} else {
  const anchors = JSON.parse(fs.readFileSync(path.join(__dirname, 'anchors.json'), 'utf8'));
  targets = anchors.filter((r) => all || r.lost === 0).map((r) => r.path);
}

const luSource = (entry) =>
  path.join(PATCHES, entry.source === 'docker-overlay' ? 'docker-overlay' : 'files', entry.path);

// Dominant line ending, NOT unanimous. Many 0.12.6 files are overwhelmingly CRLF with a handful
// of stray LF lines - server/src/space/runtime.js is 55,100 CRLF out of 55,133. An "all or
// nothing" rule calls those files LF and silently rewrites every line ending in them.
function eolOf(text) {
  const lf = (text.match(/\n/g) || []).length;
  if (lf === 0) return 'LF';
  const crlf = (text.match(/\r\n/g) || []).length;
  return crlf * 2 > lf ? 'CRLF' : 'LF';
}
const toLF = (t) => t.replace(/\r\n/g, '\n');
const applyEol = (t, eol) => (eol === 'CRLF' ? t.replace(/\n/g, '\r\n') : t);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xeve-merge-'));
const results = [];

for (const rel of targets) {
  const entry = byPath.get(rel);
  if (!entry) { results.push({ rel, status: 'NOT-MODIFIED', note: 'not a modified file in the manifest' }); continue; }

  const pBase = path.join(B31, rel);
  const pOurs = path.join(PORT, rel);
  const pTheirs = luSource(entry);
  if (!fs.existsSync(pBase) || !fs.existsSync(pOurs) || !fs.existsSync(pTheirs)) {
    results.push({ rel, status: 'MISSING' });
    continue;
  }

  const baseRaw = fs.readFileSync(pBase, 'utf8');
  const oursRaw = fs.readFileSync(pOurs, 'utf8');
  const theirsRaw = fs.readFileSync(pTheirs, 'utf8');
  const targetEol = eolOf(oursRaw);

  // Nothing to merge when the mod made no change, or when 0.12.6 never diverged from 3.1.
  if (toLF(baseRaw) === toLF(theirsRaw)) { results.push({ rel, status: 'NO-OP', note: 'mod does not change this file' }); continue; }
  const identical = toLF(baseRaw) === toLF(oursRaw);

  const f = (n, t) => { const p = path.join(tmp, n); fs.writeFileSync(p, toLF(t)); return p; };
  const key = rel.replace(/[\\/]/g, '_');
  const fBase = f(key + '.base', baseRaw);
  const fOurs = f(key + '.ours', oursRaw);
  const fTheirs = f(key + '.theirs', theirsRaw);

  let merged, conflicts = 0, failed = false;
  try {
    merged = cp.execFileSync('git', ['merge-file', '-p', '--diff3',
      '-L', 'evejs-0.12.6', '-L', 'evejs-0.12.3.1-baseline', '-L', 'living-universe-0.3.0',
      fOurs, fBase, fTheirs], { encoding: 'utf8', maxBuffer: 1 << 29 });
  } catch (e) {
    // git merge-file exits with the conflict count; 255 (or -1) means it genuinely failed.
    merged = e.stdout;
    conflicts = e.status;
    if (typeof merged !== 'string' || conflicts === 255 || conflicts < 0) failed = true;
  }
  if (failed) { results.push({ rel, status: 'ERROR', note: 'git merge-file failed' }); continue; }

  const out = applyEol(merged, targetEol);
  const status = conflicts > 0 ? 'CONFLICT' : (identical ? 'ADOPTED' : 'MERGED');
  results.push({ rel, status, conflicts, identical, eol: targetEol,
    lines: merged.split('\n').length, module: entry.module });
  // Conflicted output goes straight into the tree with its markers, in the target EOL - the same
  // path a clean merge takes. Writing it to scratch and copying it in by hand invites a second
  // EOL conversion (CRLF becomes CR CR LF), which is silent and corrupts the whole file.
  // Resolve in place with resolve-conflict.js; git checkout -- <path> reverts.
  if (!dry) fs.writeFileSync(pOurs, out);
}

fs.writeFileSync(path.join(__dirname, 'merge-report.json'), JSON.stringify(results, null, 1));

const by = (s) => results.filter((r) => r.status === s);
console.log((dry ? 'DRY RUN - nothing written' : 'merged into ' + PORT) + '\n');
for (const s of ['MERGED', 'ADOPTED', 'NO-OP', 'CONFLICT', 'MISSING', 'ERROR', 'NOT-MODIFIED']) {
  const g = by(s);
  if (!g.length) continue;
  console.log(s + ': ' + g.length);
  if (s === 'CONFLICT' || s === 'MISSING' || s === 'ERROR' || s === 'NOT-MODIFIED') {
    g.forEach((r) => console.log('   ' + (r.conflicts ? r.conflicts + ' conflict(s)  ' : '') + r.rel + (r.note ? '  - ' + r.note : '')));
  }
}
console.log('\ntotal: ' + results.length +
  (dry ? '' : '   (conflicted files carry markers in-tree; resolve with resolve-conflict.js)'));
process.exit(by('CONFLICT').length || by('ERROR').length || by('MISSING').length ? 1 : 0);
