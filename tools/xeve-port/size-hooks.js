const fs = require('fs'), cp = require('child_process'), path = require('path');
const P = require(path.join(__dirname, 'paths.js'));
const LU = P.PATCHES;
const B31 = P.B31;
const man = JSON.parse(fs.readFileSync(path.join(LU, 'manifest.json'), 'utf8'));
const mods = man.files.filter(e => e.kind !== 'added' && e.path.endsWith('.js'));
const srcOf = e => path.join(LU, e.source === 'docker-overlay' ? 'docker-overlay' : 'files', e.path);

const LU_FLAG = /config\.(livingUniverse|livingEconomy|livingConflict|livingHostility|industrial|familyEstate|liveEvents|xEve|ambientTraffic|miningNpcManaged|miningNpcJetcans|newCharacterStarter|factionStandingGain)/;
const LU_MODULE = /(industrialHirelings|livingEconomy|livingUniverse|livingConflict|familyEstate|liveEvents|xEve|estate|ambientTraffic)/i;

const hooks = [];
for (const e of mods) {
  const pOld = path.join(B31, e.path), pNew = srcOf(e);
  if (!fs.existsSync(pOld) || !fs.existsSync(pNew)) continue;
  let d = '';
  try { d = cp.execFileSync('diff', ['-U3', pOld, pNew], { encoding: 'utf8', maxBuffer: 1 << 29 }); }
  catch (err) { d = err.stdout || ''; }
  let added = [], removed = [], inHunk = false;
  const flush = () => {
    if (!inHunk || (!added.length && !removed.length)) return;
    const first = added.find(l => l.trim()) || '';
    const indent = first.length - first.replace(/^\s*/, '').length;
    const txt = added.join('\n');
    hooks.push({
      file: e.path, add: added.length, del: removed.length, indent,
      topLevel: indent === 0,
      gated: LU_FLAG.test(txt),
      refsLuModule: LU_MODULE.test(txt),
      lazy: /lazyRequire|require\(/.test(txt),
    });
    added = []; removed = [];
  };
  for (const L of d.split(/\r?\n/)) {
    if (L.startsWith('@@')) { flush(); inHunk = true; added = []; removed = []; continue; }
    if (!inHunk || L.startsWith('+++') || L.startsWith('---')) continue;
    if (L.startsWith('+')) { added.push(L.slice(1)); continue; }
    if (L.startsWith('-')) { removed.push(L.slice(1)); continue; }
    if (L.startsWith(' ')) { if (added.length || removed.length) flush(); }
  }
  flush();
}

const inline = hooks.filter(h => !h.topLevel);
const pure = inline.filter(h => h.del === 0);
const rewrite = inline.filter(h => h.del > 0);

function bucket(list, label) {
  const b = { '1-2 lines': 0, '3-5': 0, '6-15': 0, '16+': 0 };
  for (const h of list) {
    if (h.add <= 2) b['1-2 lines']++;
    else if (h.add <= 5) b['3-5']++;
    else if (h.add <= 15) b['6-15']++;
    else b['16+']++;
  }
  console.log('\n' + label + ' (' + list.length + ')');
  for (const [k, v] of Object.entries(b)) {
    console.log('  ' + k.padEnd(10), String(v).padStart(4), (100 * v / list.length).toFixed(0).padStart(4) + '%');
  }
}

console.log('=== inline hooks:', inline.length, '(pure insert', pure.length + ', rewrites', rewrite.length + ') ===');
bucket(pure, 'PURE INSERTIONS by size');
bucket(rewrite, 'REWRITES OF EXISTING LINES by size');

console.log('\n=== how "seam-shaped" are the inline hooks already? ===');
console.log('  config-gated by an LU flag      :', inline.filter(h => h.gated).length, '/', inline.length);
console.log('  reference an LU module by name  :', inline.filter(h => h.refsLuModule).length, '/', inline.length);
console.log('  gated OR module-referencing     :', inline.filter(h => h.gated || h.refsLuModule).length, '/', inline.length);

const dispatchLike = inline.filter(h => h.add <= 3 && h.del === 0);
console.log('\n  dispatch-like (<=3 added lines, no rewrite):', dispatchLike.length,
  '=', (100 * dispatchLike.length / inline.length).toFixed(1) + '% of inline hooks');

const heavy = inline.filter(h => h.add > 15);
console.log('  heavy inline logic (>15 added lines)      :', heavy.length);
const byFileHeavy = {};
for (const h of heavy) byFileHeavy[h.file] = (byFileHeavy[h.file] || 0) + 1;
console.log('\n  heavy inline hooks by file:');
Object.entries(byFileHeavy).sort((a, b) => b[1] - a[1]).slice(0, 12)
  .forEach(([f, c]) => console.log('   ', String(c).padStart(3), f));

const rewriteBig = rewrite.filter(h => h.del > 5);
console.log('\n  rewrites touching >5 existing lines:', rewriteBig.length);
const byFileRw = {};
for (const h of rewriteBig) byFileRw[h.file] = (byFileRw[h.file] || 0) + 1;
Object.entries(byFileRw).sort((a, b) => b[1] - a[1]).slice(0, 12)
  .forEach(([f, c]) => console.log('   ', String(c).padStart(3), f));
