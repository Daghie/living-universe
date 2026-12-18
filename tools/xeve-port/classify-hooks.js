const fs = require('fs'), cp = require('child_process'), path = require('path');
const P = require(path.join(__dirname, 'paths.js'));
const LU = P.PATCHES;
const B31 = P.B31;
const man = JSON.parse(fs.readFileSync(path.join(LU, 'manifest.json'), 'utf8'));
const mods = man.files.filter(e => e.kind !== 'added' && e.path.endsWith('.js'));

function srcOf(e) { return path.join(LU, e.source === 'docker-overlay' ? 'docker-overlay' : 'files', e.path); }

const CATS = {};
const perFile = {};
const inlineSites = [];

for (const e of mods) {
  const pOld = path.join(B31, e.path), pNew = srcOf(e);
  if (!fs.existsSync(pOld) || !fs.existsSync(pNew)) continue;
  let d = '';
  try { d = cp.execFileSync('diff', ['-U6', pOld, pNew], { encoding: 'utf8', maxBuffer: 1 << 29 }); }
  catch (err) { d = err.stdout || ''; }

  const oldLines = fs.readFileSync(pOld, 'utf8').split(/\r?\n/);
  const lines = d.split(/\r?\n/);
  let hunkOldStart = 0, ctx = [], added = [], removed = [], inHunk = false;

  function flush() {
    if (!inHunk || (!added.length && !removed.length)) return;
    const addTxt = added.join('\n');
    // Indentation of the added block tells us whether this is a top-level
    // definition or an insertion inside an existing function body.
    const firstReal = added.find(l => l.trim().length > 0) || '';
    const indent = firstReal.length - firstReal.replace(/^\s*/, '').length;

    let cat;
    if (/require\s*\(/.test(addTxt) && indent === 0) cat = 'import (top level)';
    else if (indent === 0 && /^(function|const|let|var|class|async function)\s/.test(firstReal.trim())) cat = 'new definition (top level)';
    else if (indent === 0 && /^module\.exports|^\s*exports\./.test(firstReal.trim())) cat = 'exports (top level)';
    else if (indent === 0) cat = 'other (top level)';
    else if (removed.length === 0) cat = 'INLINE insertion (in function body)';
    else cat = 'INLINE edit (rewrites existing lines)';

    CATS[cat] = (CATS[cat] || 0) + 1;
    perFile[e.path] = perFile[e.path] || {};
    perFile[e.path][cat] = (perFile[e.path][cat] || 0) + 1;

    if (cat.startsWith('INLINE')) {
      // Walk backwards through the pre-image to name the enclosing function.
      let fn = '(top)';
      for (let i = Math.min(hunkOldStart, oldLines.length - 1); i >= 0; i--) {
        const m = oldLines[i].match(/^\s*(?:async\s+)?function\s+([A-Za-z0-9_$]+)/)
          || oldLines[i].match(/^\s*(?:const|let|var)\s+([A-Za-z0-9_$]+)\s*=\s*(?:async\s*)?(?:function|\()/)
          || oldLines[i].match(/^\s{2}([A-Za-z0-9_$]+)\s*\([^)]*\)\s*\{/);
        if (m) { fn = m[1]; break; }
      }
      inlineSites.push({ file: e.path, fn, cat, lines: added.length });
    }
    added = []; removed = [];
  }

  for (const L of lines) {
    if (L.startsWith('@@')) {
      flush();
      const m = L.match(/@@ -(\d+)/);
      hunkOldStart = m ? parseInt(m[1], 10) : 0;
      inHunk = true; ctx = []; added = []; removed = [];
      continue;
    }
    if (!inHunk) continue;
    if (L.startsWith('+++') || L.startsWith('---')) continue;
    if (L.startsWith('+')) { added.push(L.slice(1)); continue; }
    if (L.startsWith('-')) { removed.push(L.slice(1)); continue; }
    if (L.startsWith(' ')) { if (added.length || removed.length) flush(); ctx.push(L.slice(1)); }
  }
  flush();
}

console.log('=== hook classification across the 66 modified files (.js only) ===');
const total = Object.values(CATS).reduce((a, b) => a + b, 0);
for (const [k, v] of Object.entries(CATS).sort((a, b) => b[1] - a[1])) {
  console.log(String(v).padStart(5), (100 * v / total).toFixed(1).padStart(5) + '%', k);
}
console.log(String(total).padStart(5), '      TOTAL');

const inlineCount = inlineSites.length;
console.log('\ninline hooks (need an extension point):', inlineCount, '/', total,
  '=', (100 * inlineCount / total).toFixed(1) + '%');

// How many DISTINCT functions do the inline hooks touch? That is the number of
// extension points a seam-based port would have to introduce.
const fnKey = s => s.file + '::' + s.fn;
const distinct = new Map();
for (const s of inlineSites) distinct.set(fnKey(s), (distinct.get(fnKey(s)) || 0) + 1);
console.log('distinct (file, function) sites:', distinct.size);

console.log('\n=== top 25 inline sites by hook count ===');
[...distinct.entries()].sort((a, b) => b[1] - a[1]).slice(0, 25)
  .forEach(([k, v]) => console.log(String(v).padStart(4), k));

fs.writeFileSync(path.join(__dirname, 'inline-sites.json'), JSON.stringify(inlineSites, null, 1));
