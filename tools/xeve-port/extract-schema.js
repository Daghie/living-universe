const fs = require('fs'), path = require('path');
const P = require(path.join(__dirname, 'paths.js'));
const LU = P.PATCHES + '/files/server/src/config/index.js';
const B31 = P.B31 + '/server/src/config/index.js';

// Split the CONFIG_ENTRY_DEFINITIONS array into top-level { ... } object literals,
// tracking string state so braces inside descriptions don't confuse the matcher.
function extractEntries(file) {
  const txt = fs.readFileSync(file, 'utf8');
  const start = txt.indexOf('const CONFIG_ENTRY_DEFINITIONS = [');
  if (start < 0) throw new Error('array not found in ' + file);
  const open = txt.indexOf('[', start);
  let i = open + 1, depth = 0, objStart = -1;
  let str = null, esc = false;
  const entries = [];
  for (; i < txt.length; i++) {
    const c = txt[i];
    if (str) {
      if (esc) { esc = false; continue; }
      if (c === '\\') { esc = true; continue; }
      if (c === str) str = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { str = c; continue; }
    if (c === '{') { if (depth === 0) objStart = i; depth++; continue; }
    if (c === '}') {
      depth--;
      if (depth === 0) { entries.push(txt.slice(objStart, i + 1)); objStart = -1; }
      continue;
    }
    if (c === ']' && depth === 0) break;
  }
  return entries;
}

function keyOf(src) {
  const m = src.match(/key:\s*["']([^"']+)["']/);
  return m ? m[1] : null;
}

const luEntries = extractEntries(LU);
const baseEntries = extractEntries(B31);
const luKeys = luEntries.map(keyOf);
const baseKeys = new Set(baseEntries.map(keyOf));

console.log('LU entries parsed   :', luEntries.length);
console.log('3.1 entries parsed  :', baseEntries.length);
const nullKeys = luKeys.filter(k => !k).length;
console.log('entries with no key :', nullKeys);

const newEntries = luEntries.filter(e => { const k = keyOf(e); return k && !baseKeys.has(k); });
console.log('NEW entries (in LU, not in 3.1):', newEntries.length);

// Cross-check against 0.12.6's existing schema so we never redefine a key it already has.
const S126 = path.resolve(__dirname, '..', '..').split(path.sep).join('/') + '/server/src/config/schema';
const existing126 = new Set();
for (const f of fs.readdirSync(S126)) {
  if (f === 'index.js' || !f.endsWith('.js')) continue;
  for (const e of require(path.join(S126, f))) existing126.add(e.key);
}
console.log('0.12.6 existing schema keys:', existing126.size);
const collide = newEntries.map(keyOf).filter(k => existing126.has(k));
console.log('COLLISIONS with 0.12.6 keys:', collide.length, collide.slice(0, 20));

const finalEntries = newEntries.filter(e => !existing126.has(keyOf(e)));
console.log('entries to emit into schema/xeve.js:', finalEntries.length);

fs.writeFileSync(path.join(__dirname, 'xeve-entries.json'), JSON.stringify(finalEntries, null, 1));
fs.writeFileSync(path.join(__dirname, 'xeve-keys.txt'), finalEntries.map(keyOf).join('\n'));

// Report the LU entries that modify a key 0.12.6 already defines (the 6 mining edits).
const modified = [];
for (const e of luEntries) {
  const k = keyOf(e);
  if (!k || !baseKeys.has(k)) continue;
  const b = baseEntries.find(x => keyOf(x) === k);
  if (b && b.replace(/\s+/g, ' ') !== e.replace(/\s+/g, ' ')) modified.push(k);
}
console.log('LU edits to pre-existing 3.1 entries:', modified.length);
console.log(modified.join('\n'));
fs.writeFileSync(path.join(__dirname, 'xeve-modified-keys.txt'), modified.join('\n'));
