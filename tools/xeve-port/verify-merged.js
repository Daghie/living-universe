// Step 3 verification: the 55 zero-loss modified files carry Living Universe's hooks, the tree
// still parses, and nothing references a symbol that does not exist.
//
// This tree has no node_modules, so nothing can actually be require()d yet - the real oracle is
// server/scripts/verify*.js after an npm install. What is checkable statically is the thing a
// three-way merge most often gets wrong: a hook that landed but calls into a function the other
// side renamed or removed.
const fs = require('fs'), path = require('path'), cp = require('child_process');
const PORT = path.resolve(__dirname, '..', '..').split(path.sep).join('/');
const P = require(path.join(__dirname, 'paths.js'));
const PATCHES = P.PATCHES;
// The stock copy the merged files' line endings are counted against. Not a stock-* tag: tags
// hold the release's raw endings, and the port merges the normalised tree, so the right
// baseline is that release's upstream-eol-normalised commit. 303d71d3 = EveJS 261115.2 with
// the 261108.1 endings (port 261115.2); it was the 0.12.6 copy 17a6c99 until then.
const BASELINE_REV = '303d71d3';

let pass = 0, fail = 0;
function check(label, cond, detail) {
  if (cond) { pass++; console.log('  PASS  ' + label); }
  else { fail++; console.log('  FAIL  ' + label + (detail ? '\n        ' + detail : '')); }
}

const man = JSON.parse(fs.readFileSync(path.join(PATCHES, 'manifest.json'), 'utf8'));
// Steps 3 and 4 together cover every modified file, so this no longer reads merge-report.json
// (which only ever describes the LAST merge run). The manifest is the authority: 66 modified
// files, of which 62 are text the JS checks below can reason about and 4 are Rust.
const merged = man.files
  .filter((f) => f.kind !== 'added')
  .map((f) => ({ rel: f.path }))
  .filter((r) => fs.existsSync(path.join(PORT, r.rel)));

console.log('\nA. the merge is finished');
// Asserted at 66 while the manifest was a fixed 0.3.0 artefact. build-overlay.js regenerates it
// from the tree, so the number moves whenever a stock file starts or stops being touched -- it
// is 68 today. A hard count would be bumped on sight and never read.
check('the manifest names modified files at all', merged.length > 0, 'got ' + merged.length);
const markers = [];
for (const r of merged) {
  const t = fs.readFileSync(path.join(PORT, r.rel), 'utf8');
  if (/^<{7}|^\|{7}|^={7}$|^>{7}/m.test(t)) markers.push(r.rel);
}
check('no conflict markers remain', markers.length === 0, markers.join('; '));

console.log('\nB. everything still parses');
const js = man.files.filter((f) => f.path.endsWith('.js') && fs.existsSync(path.join(PORT, f.path)));
const unparseable = [];
for (const f of js) {
  try { cp.execFileSync(process.execPath, ['--check', path.join(PORT, f.path)], { stdio: 'pipe' }); }
  catch (e) { unparseable.push(f.path); }
}
check('all ' + js.length + ' patch .js files pass node --check', unparseable.length === 0,
  unparseable.slice(0, 5).join('; '));

console.log('\nC. no file had its minority line endings flattened');
// Comparing DOMINANT conventions - what this check used to do - misses the failure that actually
// happened twice in this port. A genuinely mixed file (gameStore/sqliteStore.js was 559 CRLF of
// 1,630 lines) is LF-dominant on both sides, so a rewrite that flattened all 559 CRLF lines to LF
// passed cleanly and turned a 38-line change into a 1,135-line diff.
//
// Count minority-convention lines against the PRISTINE 0.12.6 baseline instead. Merging only ever
// adds lines, so the count may rise; a fall means untouched lines were rewritten.
const CR = String.fromCharCode(13), LF = String.fromCharCode(10);
const crlfLines = (s) => s.split(CR + LF).length - 1;
const lfOnlyLines = (s) => (s.split(LF).length - 1) - crlfLines(s);
const flattened = [], shrunk = [];
for (const r of merged) {
  const now = fs.readFileSync(path.join(PORT, r.rel), 'utf8');
  let orig;
  try {
    orig = cp.execFileSync('git', ['show', BASELINE_REV + ':' + r.rel],
      { cwd: PORT, encoding: 'utf8', maxBuffer: 1 << 29 });
  } catch (error) { continue; }
  const minorityNow = crlfLines(orig) * 2 > (orig.split(LF).length - 1)
    ? lfOnlyLines(now) : crlfLines(now);
  const minorityWas = crlfLines(orig) * 2 > (orig.split(LF).length - 1)
    ? lfOnlyLines(orig) : crlfLines(orig);
  // A merge legitimately REPLACES lines, and some of them carry the minority ending, so a small
  // fall is expected - marketDaemonClient.js loses 14 of 155 to step 3's connect/retry rework.
  // Flattening is categorically different: it takes the count to zero, or near it, on a file the
  // merge barely touched. Flag that, and print every loss so a reviewer sees the real numbers.
  if (minorityWas > 0 && (minorityNow === 0 || minorityNow < minorityWas * 0.85)) {
    flattened.push(`${r.rel} ${minorityWas} -> ${minorityNow}`);
  } else if (minorityNow < minorityWas) {
    shrunk.push(`${r.rel} ${minorityWas} -> ${minorityNow}`);
  }
}
check('no file had its minority line endings flattened',
  flattened.length === 0, flattened.slice(0, 8).join('; '));
if (shrunk.length) {
  console.log('        replaced lines account for a small fall in: ' + shrunk.join('; '));
}

console.log('\nD. destructured requires resolve to real exports');
// const { a, b } = require("./x")  ->  does ./x export a and b?
// Only modules whose module.exports is a plain object literal are judged; anything assembled
// dynamically is skipped rather than guessed at.
function exportedNames(file) {
  let src;
  try { src = fs.readFileSync(file, 'utf8'); } catch (e) { return null; }
  const at = src.lastIndexOf('module.exports');
  if (at < 0) return null;
  const after = src.slice(at).replace(/^module\.exports\s*=\s*/, '');
  if (!after.startsWith('{')) return null;
  // walk to the matching brace
  let depth = 0, end = -1;
  for (let i = 0; i < after.length; i++) {
    if (after[i] === '{') depth++;
    else if (after[i] === '}') { depth--; if (depth === 0) { end = i; break; } }
  }
  if (end < 0) return null;
  const body = after.slice(1, end);
  if (/\.\.\./.test(body)) return null;              // spread: contents unknown
  const names = new Set();
  for (const m of body.matchAll(/(?:^|,)\s*([A-Za-z_$][\w$]*)\s*(?=[,:}]|$)/g)) names.add(m[1]);
  for (const m of body.matchAll(/([A-Za-z_$][\w$]*)\s*:/g)) names.add(m[1]);
  return names;
}
const resolveTarget = (fromRel, spec) => {
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), spec));
  for (const ext of ['', '.js', '/index.js']) {
    const p = path.join(PORT, base + ext);
    if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
  }
  return null;
};
const missingExports = [];
let pairsChecked = 0, modulesJudged = 0;
const reLiteral = /(?:const|let|var)\s*\{([^}]*)\}\s*=\s*require\(\s*["'](\.[^"']+)["']\s*\)/g;
const reJoined = /(?:const|let|var)\s*\{([^}]*)\}\s*=\s*require\(\s*path\.(?:join|resolve)\(\s*__dirname\s*,\s*([^)]*?)\)\s*\)/g;
for (const r of merged) {
  if (!r.rel.endsWith('.js')) continue;
  const src = fs.readFileSync(path.join(PORT, r.rel), 'utf8');
  const uses = [];
  for (const m of src.matchAll(reLiteral)) uses.push([m[1], m[2]]);
  for (const m of src.matchAll(reJoined)) {
    const parts = [...m[2].matchAll(/["']([^"']+)["']/g)].map((x) => x[1]);
    if (parts.length) uses.push([m[1], path.posix.join(...parts)]);
  }
  for (const [namesRaw, spec] of uses) {
    const target = resolveTarget(r.rel, spec);
    if (!target) continue;
    const exp = exportedNames(target);
    if (!exp) continue;
    modulesJudged++;
    for (const raw of namesRaw.split(',')) {
      const name = raw.split(':')[0].trim();
      if (!name || !/^[A-Za-z_$][\w$]*$/.test(name)) continue;
      pairsChecked++;
      if (!exp.has(name)) {
        missingExports.push(r.rel + ' imports {' + name + '} from ' + spec);
      }
    }
  }
}
check(pairsChecked + ' destructured imports across ' + modulesJudged +
  ' judged modules all resolve', missingExports.length === 0,
  missingExports.slice(0, 10).join('\n        '));

console.log('\nE. Living Universe hooks actually landed');
// Every merged file should now differ from pristine 0.12.6 in the direction of the mod. Compare
// against Fresh v0.12.6: an ADOPTED/MERGED file that is byte-identical to stock means the hooks
// silently did not apply.
const FRESH = P.FRESH;
const unchanged = [];
for (const r of merged) {
  const a = path.join(PORT, r.rel), b = path.join(FRESH, r.rel);
  if (!fs.existsSync(b)) continue;
  if (fs.readFileSync(a).equals(fs.readFileSync(b))) unchanged.push(r.rel);
}
const KNOWN_NOOP = new Set([
  // 0.12.6 independently made the mod's one-line fix here
  // (entitycapacitatordrain -> entityenergyneutralizerfalloff), so the merge is a true no-op.
  'server/src/space/npc/npcEntityEwarCatalog.js',
  // The config monolith the mod patched no longer exists in 0.12.6: index.js is a 10-line shim
  // over config/manager.js. Step 1 carried the mod's 145 settings into a new schema module
  // (config/schema/xeve.js) instead, so this file is correctly untouched.
  'server/src/config/index.js',
  // The mod's ENTIRE change to this file is one line - `moonID` added to
  // normalizeStructureRecord - and 0.12.6 independently added the same field through its own
  // helper (`normalizePersistedMoonID`, which is normalizePositiveInteger(value) || null: the
  // same rule). Step 3 resolved that as "both" and produced a duplicate object key where the
  // mod's cruder copy silently won; removing it left the file identical to stock, which is the
  // correct result. Found by check-dupe-keys.js.
  'server/src/services/structure/structureState.js',
  // The mod's whole change here was buildList -> buildDict on the two bounty reads, and the
  // 3396210 client cannot parse a dict: bountySvc.py runs
  // `[bounty for targetID, bounty in bounties]` over the result, which unpacks a dict's int
  // keys and throws "'int' object is not iterable" on every ball-add, so bounties and kill
  // rights never cache. Reverted to stock bytes; the mod's own assertion in
  // verifyLivingUniversePilots.js moved with it. See PORT-NOTES.md.
  'server/src/services/bounty/bountyProxyService.js',
]);
const unexpected = unchanged.filter((p) => !KNOWN_NOOP.has(p));
check((merged.length - unchanged.length) + ' of ' + merged.length +
  ' files changed; the rest are known no-ops', unexpected.length === 0,
  unexpected.join('; '));

console.log('\n===== ' + pass + ' passed, ' + fail + ' failed =====');
process.exit(fail ? 1 : 0);
