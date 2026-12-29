// Score every modified .js file for how much of its diff could move behind an
// extension point, instead of staying as a hand-merged edit to stock code.
//
// classify-hooks.js answers "where does the mod hook in?" - it counts anchors.
// The seam pilot showed that is the wrong question. space/runtime.js ranks first
// on anchors and is almost entirely un-seamable, because most of its hunks
// rewrite stock behaviour unconditionally: there is no off state to hide behind
// an extension point. What matters is whether a hunk is OPTIONAL.
//
//   Group A  a config gate or a lazyRequire, adding lines only. Seam-able:
//            the mod already decides at runtime whether to act, so the decision
//            can move to a listener and stock code keeps one notify().
//   Group B  a top-level declaration, adding lines only. A pure API addition -
//            cheap to port as-is, optional to seam.
//   Group C  everything else, and ANYTHING that removes lines. An edit that
//            deletes a stock line has no off state and cannot be expressed as
//            an emission point.
//
// The hunk-walking loop is classify-hooks.js's, unchanged; only the classifier
// below it differs.
//
//   node seam-census.js        print the ranking and write seam-census.json

const fs = require('fs'), cp = require('child_process'), path = require('path');
const P = require(path.join(__dirname, 'paths.js'));
const LU = P.PATCHES;
const B31 = P.B31;
const man = JSON.parse(fs.readFileSync(path.join(LU, 'manifest.json'), 'utf8'));
const mods = man.files.filter(e => e.kind !== 'added' && e.path.endsWith('.js'));

function srcOf(e) { return path.join(LU, e.source === 'docker-overlay' ? 'docker-overlay' : 'files', e.path); }

// The mod's own feature flags. A hunk guarded by one of these is a hunk the mod
// already knows how to not run.
const CONFIG_GATE = /config\.(livingUniverse|livingEconomy|livingConflict|industrial|familyEstate|liveEvents|xEve|ambientTraffic)/;

const rows = [];

for (const e of mods) {
  const pOld = path.join(B31, e.path), pNew = srcOf(e);
  if (!fs.existsSync(pOld) || !fs.existsSync(pNew)) continue;
  let d = '';
  try { d = cp.execFileSync('diff', ['-U6', '--strip-trailing-cr', pOld, pNew], { encoding: 'utf8', maxBuffer: 1 << 29 }); }
  catch (err) { d = err.stdout || ''; }

  const lines = d.split(/\r?\n/);
  let added = [], removed = [], inHunk = false;
  const counts = { A: 0, B: 0, C: 0 };

  function flush() {
    if (!inHunk || (!added.length && !removed.length)) return;
    const addTxt = added.join('\n');
    const firstReal = added.find(l => l.trim().length > 0) || '';
    const indent = firstReal.length - firstReal.replace(/^\s*/, '').length;
    const pureAddition = removed.length === 0;

    let group;
    if (pureAddition && (CONFIG_GATE.test(addTxt) || addTxt.includes('lazyRequire('))) {
      group = 'A';
    } else if (
      pureAddition && indent === 0 &&
      /^(function|const|let|var|class|async function)\s/.test(firstReal.trim())
    ) {
      group = 'B';
    } else {
      group = 'C';
    }

    counts[group] += 1;
    added = []; removed = [];
  }

  for (const L of lines) {
    if (L.startsWith('@@')) { flush(); inHunk = true; added = []; removed = []; continue; }
    if (!inHunk) continue;
    if (L.startsWith('+++') || L.startsWith('---')) continue;
    if (L.startsWith('+')) { added.push(L.slice(1)); continue; }
    if (L.startsWith('-')) { removed.push(L.slice(1)); continue; }
    if (L.startsWith(' ')) { if (added.length || removed.length) flush(); }
  }
  flush();

  const totalHunks = counts.A + counts.B + counts.C;
  if (!totalHunks) continue;
  rows.push({
    file: e.path,
    groupA: counts.A,
    groupB: counts.B,
    groupC: counts.C,
    totalHunks,
    seamShare: Number((counts.A / totalHunks).toFixed(3)),
  });
}

rows.sort((a, b) => b.groupA - a.groupA || b.seamShare - a.seamShare);
fs.writeFileSync(path.join(__dirname, 'seam-census.json'), JSON.stringify(rows, null, 1) + '\n');

const sum = k => rows.reduce((a, r) => a + r[k], 0);
console.log('=== seam-ability of the ' + rows.length + ' modified .js files ===');
console.log('   A    B    C  total  share  file');
for (const r of rows) {
  console.log(
    String(r.groupA).padStart(4), String(r.groupB).padStart(4), String(r.groupC).padStart(4),
    String(r.totalHunks).padStart(6), (100 * r.seamShare).toFixed(0).padStart(5) + '%', ' ' + r.file,
  );
}
console.log('\ntotals: A=' + sum('groupA'), 'B=' + sum('groupB'), 'C=' + sum('groupC'),
  'hunks=' + sum('totalHunks'));
console.log('seam-able share of all hunks: ' + (100 * sum('groupA') / sum('totalHunks')).toFixed(1) + '%');
