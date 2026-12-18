// Step 2 verification: the 136 files Living Universe adds are present, byte-exact, parseable,
// and every path they require resolves inside this tree.
//
// This step deliberately does NOT prove the added files RUN. Most of them reach into symbols
// that only exist once the 66 modified files are hooked up (steps 3-5), and nothing in a stock
// 0.12.6 boot requires them yet. What it proves is that the drop-in is faithful and self-consistent.
const fs = require('fs'), path = require('path'), cp = require('child_process'), crypto = require('crypto');
const PORT = path.resolve(__dirname, '..', '..').split(path.sep).join('/');
const P = require(path.join(__dirname, 'paths.js'));
const PATCHES = P.PATCHES;
const FRESH = P.FRESH;

let pass = 0, fail = 0;
function check(label, cond, detail) {
  if (cond) { pass++; console.log('  PASS  ' + label); }
  else { fail++; console.log('  FAIL  ' + label + (detail ? '\n        ' + detail : '')); }
}

const man = JSON.parse(fs.readFileSync(path.join(PATCHES, 'manifest.json'), 'utf8'));
const added = man.files.filter((f) => f.kind === 'added');

console.log('\nA. presence and byte fidelity');
// The count used to be asserted at 136, which was right while the manifest was a fixed 0.3.0
// artefact. tools/overlay/build-overlay.js regenerates it from the tree now, so a hard number
// here would just have to be bumped every time a file is added -- friction with no signal. What
// still means something is that the manifest is not empty and every file it names is real.
check('manifest declares added files at all', added.length > 0, 'got ' + added.length);
const absent = added.filter((f) => !fs.existsSync(path.join(PORT, f.path)));
check('all added files exist in the port tree', absent.length === 0,
  absent.slice(0, 5).map((f) => f.path).join('; '));
const wrong = [];
let bytes = 0;
for (const f of added) {
  const p = path.join(PORT, f.path);
  if (!fs.existsSync(p)) continue;
  const b = fs.readFileSync(p);
  bytes += b.length;
  const h = crypto.createHash('sha256').update(b).digest('hex').toUpperCase();
  if (h !== f.installed.sha256 || b.length !== f.installed.size) wrong.push(f.path);
}
// There used to be a list of nine intended deviations here: added files the port deliberately
// edited away from the shipped 0.3.0 manifest, each recorded so that any OTHER drift still
// failed loudly instead of hiding among them.
//
// That list is gone because the thing it worked around is gone. The manifest was a fixed
// artefact written against 0.12.3.1, so the tree could disagree with it and someone had to say
// which disagreements were on purpose. tools/overlay/build-overlay.js regenerates the manifest
// from the tree, so a deviation cannot exist -- every entry would have read "stale", which is
// noise, not a finding. WHAT those nine edits were and why is still recorded in PORT-NOTES.md.
//
// The check that remains is stronger than the one it replaces: the manifest must describe the
// tree exactly. A mismatch now means the overlay was hand-edited or the generator was not re-run
// after a change, which is precisely the drift that let the overlay rot in the first place.
check('every added file matches its manifest byte for byte', wrong.length === 0,
  wrong.slice(0, 8).join('; ') + (wrong.length ? '  -- re-run tools/overlay/build-overlay.js' : ''));
console.log('        ' + (bytes / 1048576).toFixed(2) + ' MB across ' + added.length + ' files');

console.log('\nB. the drop-in overwrote nothing');
// Manifest "added" means the path must not exist in a clean 0.12.6. If any did, the copy
// silently destroyed stock content and the byte check above would still have passed.
const collided = added.filter((f) => fs.existsSync(path.join(FRESH, f.path)));
check('no added path exists in clean stock-' + P.CURRENT_STOCK, collided.length === 0,
  collided.slice(0, 5).map((f) => f.path).join('; '));

console.log('\nC. every added .js parses');
const js = added.filter((f) => f.path.endsWith('.js'));
const unparseable = [];
for (const f of js) {
  try { cp.execFileSync(process.execPath, ['--check', path.join(PORT, f.path)], { stdio: 'pipe' }); }
  catch (e) { unparseable.push(f.path); }
}
check('all ' + js.length + ' added .js files pass node --check', unparseable.length === 0,
  unparseable.slice(0, 5).join('; '));

console.log('\nD. require targets resolve inside the tree');
const exts = ['', '.js', '.json', '/index.js', '/index.json'];
const resolves = (rel) => exts.some((e) => fs.existsSync(path.join(PORT, rel + e)));
let total = 0, ok = 0;
const missing = [];
// EveJS uses two require styles: a literal relative string, and path.join(__dirname, ...).
const reLiteral = /require\(\s*["'](\.[^"']+)["']\s*\)/g;
const reJoined = /require\(\s*path\.(?:join|resolve)\(\s*__dirname\s*,\s*([^)]*?)\)\s*\)/g;
for (const f of js) {
  // Same guard as the byte check above, which this loop was missing: a manifest entry with no
  // file in the tree is already reported by "all added files exist", and reading it here threw
  // ENOENT before any check printed, so one absent file cost the whole script's signal rather
  // than one red line. crewPanel/server.js has been in that state since the 0.12.6 overlay.
  if (!fs.existsSync(path.join(PORT, f.path))) continue;
  const txt = fs.readFileSync(path.join(PORT, f.path), 'utf8');
  const dir = path.posix.dirname(f.path);
  let m;
  reLiteral.lastIndex = 0;
  while ((m = reLiteral.exec(txt))) {
    total++;
    const rel = path.posix.normalize(path.posix.join(dir, m[1]));
    if (resolves(rel)) ok++; else missing.push(f.path + ' -> ' + m[1]);
  }
  reJoined.lastIndex = 0;
  while ((m = reJoined.exec(txt))) {
    const parts = [...m[1].matchAll(/["']([^"']+)["']/g)].map((x) => x[1]);
    if (!parts.length) continue;
    total++;
    const rel = path.posix.normalize(path.posix.join(dir, ...parts));
    if (resolves(rel)) ok++; else missing.push(f.path + ' -> path.join(__dirname, ' + m[1].trim() + ')');
  }
}
// The one known miss is an npm package reached by relative path; this tree is uninstalled.
const realMissing = missing.filter((x) => !x.includes('node_modules'));
check('all ' + total + ' require targets resolve (excluding node_modules)',
  realMissing.length === 0, realMissing.slice(0, 5).join('; '));
console.log('        ' + ok + '/' + total + ' resolve on disk; ' +
  (missing.length - realMissing.length) + ' point into an uninstalled node_modules');

console.log('\nE. stock ' + P.CURRENT_STOCK + ' files were not touched');
const gitOut = cp.execFileSync('git', ['status', '--porcelain', '-uall'], { cwd: PORT, encoding: 'utf8' });
// -uall matters: plain --porcelain collapses a wholly-untracked directory to one "dir/" entry,
// which would hide a stray file sitting beside the manifest ones.
const addedSet = new Set(added.map((f) => f.path));
// The 66 files the manifest marks "modified" belong to steps 3-5; once those start, they are
// expected to be dirty. This check is about step 2 specifically: dropping in the added files
// must not disturb anything else.
const modifiedSet = new Set(man.files.filter((f) => f.kind !== 'added').map((f) => f.path));
const dirty = gitOut.split(/\r?\n/).filter(Boolean)
  .map((l) => ({ code: l.slice(0, 2).trim(), p: l.slice(3).replace(/^"|"$/g, '') }))
  .filter((e) => !addedSet.has(e.p))
  .filter((e) => !e.p.startsWith('tools/xeve-port/'))   // the port's own analysis scripts
  .filter((e) => e.p !== 'PORT-NOTES.md')                // the port's own notes
  .filter((e) => e.p !== 'config/xeve.json')             // regenerated by verify-config.js
  .filter((e) => e.p !== '.gitignore')                    // asserted precisely below instead
  .filter((e) => !modifiedSet.has(e.p));                 // steps 3-5 own the 66 modified files
const modifiedStock = dirty.filter((e) => e.code !== '??');
check('no tracked ' + P.CURRENT_STOCK + ' file was modified by step 2', modifiedStock.length === 0,
  modifiedStock.map((e) => e.code + ' ' + e.p).join('; '));
const strayNew = dirty.filter((e) => e.code === '??');
check('no untracked files beyond the manifest', strayNew.length === 0,
  strayNew.map((e) => e.p).join('; '));

console.log('\nF. .gitignore still admits what the mod ships as source');
// This used to assert that .gitignore differed from stock by exactly one negation rule, which
// held while the tree was only a port of the mod. It is now the whole repository's ignore file
// and carries rules for docs/, packaging/ and the worktree layout, so "exactly one addition" is
// no longer true and asserting it says nothing.
//
// The rule that still matters is the one the original check existed to protect. Stock treats
// gameStore/data/*/data.json as generated, but Living Universe ships
// liveEventDefinitions/data.json as source: without the negation it stays untracked, invisible
// to git diff and deletable by git clean, while every other check here still passes.
const freshIgnore = fs.readFileSync(path.join(FRESH, '.gitignore'), 'utf8').split(/\r?\n/);
const portIgnore = fs.readFileSync(path.join(PORT, '.gitignore'), 'utf8').split(/\r?\n/);
// A stock rule may be narrowed rather than dropped, which reads as a removal to a plain string
// compare. Each narrowing is recorded so any OTHER loss still fails loudly.
const NARROWED = {
  '.claude': ['.claude/*', '!.claude/settings.json'],  // settings.json wires the EOL guard
};
const removed = freshIgnore
  .filter((l) => l.trim() && !portIgnore.includes(l))
  .filter((l) => !(NARROWED[l] && NARROWED[l].every((r) => portIgnore.includes(r))));
check('.gitignore removes no rule from the ' + P.CURRENT_STOCK + ' original', removed.length === 0,
  JSON.stringify(removed.slice(0, 5)));
check('.gitignore still negates liveEventDefinitions/data.json',
  portIgnore.includes('!/server/src/gameStore/data/liveEventDefinitions/data.json'));

console.log('\nG. git actually tracks all of them');
// Present on disk is not enough. Stock .gitignore treats gameStore/data/*/data.json as generated,
// but LU ships liveEventDefinitions/data.json as source - it stayed untracked, invisible to
// git diff and deletable by git clean, while every check above still passed.
const tracked = new Set(cp.execFileSync('git', ['ls-files'], { cwd: PORT, encoding: 'utf8' })
  .split(/\r?\n/).filter(Boolean));
const untracked = added.filter((f) => !tracked.has(f.path));
check('all ' + added.length + ' added files are tracked by git', untracked.length === 0,
  untracked.map((f) => f.path).join('; '));

console.log('\n===== ' + pass + ' passed, ' + fail + ' failed =====');
process.exit(fail ? 1 : 0);
