const fs = require('fs'), path = require('path');
const P = require(path.join(__dirname, 'paths.js'));
const LU = P.PATCHES;
const STOCK = P.FRESH;
const man = JSON.parse(fs.readFileSync(path.join(LU, 'manifest.json'), 'utf8'));
const added = man.files.filter(e => e.kind === 'added');
const allSet = new Set(man.files.map(e => e.path));

const jsAdded = added.filter(e => e.path.endsWith('.js'));
let total = 0, resolved = 0;
const missing = [];
for (const e of jsAdded) {
  const src = path.join(LU, 'files', e.path);
  if (!fs.existsSync(src)) continue;
  const txt = fs.readFileSync(src, 'utf8');
  const dir = path.posix.dirname(e.path);
  const targets = [];
  const re = /require\(\s*["'](\.[^"']+)["']\s*\)/g;
  let m;
  while ((m = re.exec(txt))) targets.push(m[1]);
  const re2 = /require\(\s*path\.join\(\s*__dirname\s*,\s*([^)]+)\)\s*\)/g;
  while ((m = re2.exec(txt))) {
    const parts = m[1].split(',').map(s => s.trim()).filter(Boolean);
    if (parts.every(p => /^["'][^"']*["']$/.test(p))) {
      targets.push('./' + parts.map(p => p.slice(1, -1)).join('/'));
    }
  }
  for (const t of targets) {
    total++;
    const rel = path.posix.normalize(path.posix.join(dir, t));
    const cands = [rel, rel + '.js', rel + '/index.js', rel + '.json'];
    const ok = cands.some(c => allSet.has(c) || fs.existsSync(path.join(STOCK, c)) || fs.existsSync(path.join(LU, 'files', c)));
    if (ok) resolved++; else missing.push({ from: e.path, target: t, rel });
  }
}
console.log('added .js files:', jsAdded.length);
console.log('relative requires:', total, '| resolved:', resolved, '| UNRESOLVED:', missing.length);
const byTarget = {};
for (const x of missing) byTarget[x.rel] = (byTarget[x.rel] || 0) + 1;
const ent = Object.entries(byTarget).sort((a, b) => b[1] - a[1]);
console.log('--- unresolved targets ---');
for (const [t, c] of ent.slice(0, 40)) console.log(String(c).padStart(4), t);
