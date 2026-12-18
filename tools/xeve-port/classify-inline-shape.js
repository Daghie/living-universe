// Re-classifies the 419 "INLINE" sites from classify-hooks.js by SHAPE.
//
// classify-hooks.js keys on indentation: any added block indented > 0 counts as
// an insertion inside a function body. That is wrong for runtime.js, where
// SolarSystemScene and SpaceRuntime span tens of thousands of lines, so a whole
// new class method is indented by 2 and looks identical to a statement spliced
// into existing control flow.
//
// A self-contained definition (braces balance to zero, first line is a
// signature) is additive: it needs no extension point and no function
// replacement. Only unbalanced statement insertions are genuine entanglement.
const fs = require('fs'), cp = require('child_process'), path = require('path');

const P = require(path.join(__dirname, 'paths.js'));
const LU = P.PATCHES;
const B31 = P.B31;
const man = JSON.parse(fs.readFileSync(path.join(LU, 'manifest.json'), 'utf8'));
const mods = man.files.filter((e) => e.kind !== 'added' && e.path.endsWith('.js'));

function srcOf(e) {
  return path.join(LU, e.source === 'docker-overlay' ? 'docker-overlay' : 'files', e.path);
}

// Strips strings, template literals, regexes and comments so brace counting is
// not thrown off by braces in text.
function stripLiterals(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '')
    .replace(/`(?:\\.|\$\{[^}]*\}|[^`\\])*`/g, '``')
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(/'(?:\\.|[^'\\])*'/g, "''");
}

function braceBalance(text) {
  const clean = stripLiterals(text);
  let n = 0;
  for (const ch of clean) {
    if (ch === '{' || ch === '(' || ch === '[') n += 1;
    else if (ch === '}' || ch === ')' || ch === ']') n -= 1;
  }
  return n;
}

const DEFINITION = [
  /^(?:async\s+)?function\s+[A-Za-z0-9_$]+\s*\(/, // nested function declaration
  /^(?:async\s+)?[A-Za-z0-9_$]+\s*\([^;]*$/, // class method signature
  /^(?:get|set)\s+[A-Za-z0-9_$]+\s*\(/, // accessor
  /^(?:const|let|var)\s+[A-Za-z0-9_$]+\s*=\s*(?:async\s*)?(?:function|\([^)]*\)\s*=>)/,
  /^[A-Za-z0-9_$]+:\s*(?:async\s*)?(?:function|\()/, // object-literal method
];

const shapes = {};
const additive = [];
const entangled = [];

for (const e of mods) {
  const pOld = path.join(B31, e.path), pNew = srcOf(e);
  if (!fs.existsSync(pOld) || !fs.existsSync(pNew)) continue;
  let d = '';
  try {
    d = cp.execFileSync('diff', ['-U6', pOld, pNew], { encoding: 'utf8', maxBuffer: 1 << 29 });
  } catch (err) {
    d = err.stdout || '';
  }
  const oldLines = fs.readFileSync(pOld, 'utf8').split(/\r?\n/);
  let hunkOldStart = 0, added = [], removed = [], inHunk = false;

  function enclosing() {
    for (let i = Math.min(hunkOldStart, oldLines.length - 1); i >= 0; i--) {
      const m = oldLines[i].match(/^\s*(?:async\s+)?function\s+([A-Za-z0-9_$]+)/)
        || oldLines[i].match(/^\s*(?:const|let|var)\s+([A-Za-z0-9_$]+)\s*=\s*(?:async\s*)?(?:function|\()/)
        || oldLines[i].match(/^\s{2}([A-Za-z0-9_$]+)\s*\([^)]*\)\s*\{/);
      if (m) return m[1];
    }
    return '(top)';
  }

  function flush() {
    if (!inHunk || (!added.length && !removed.length)) return;
    const firstReal = added.find((l) => l.trim().length > 0) || '';
    const indent = firstReal.length - firstReal.replace(/^\s*/, '').length;
    const isInline = indent > 0;
    if (isInline) {
      const addTxt = added.join('\n');
      const trimmed = firstReal.trim();
      const balanced = braceBalance(addTxt) === 0;
      const looksDefinition = DEFINITION.some((re) => re.test(trimmed));
      let shape;
      if (removed.length > 0) shape = 'rewrites existing lines';
      else if (balanced && looksDefinition) shape = 'self-contained new definition';
      else if (balanced) shape = 'balanced statement block';
      else shape = 'unbalanced (splices into control flow)';
      shapes[shape] = (shapes[shape] || 0) + 1;
      const site = { file: e.path, fn: enclosing(), lines: added.length, shape };
      if (shape === 'self-contained new definition') additive.push(site);
      else entangled.push(site);
    }
    added = [];
    removed = [];
  }

  for (const L of d.split(/\r?\n/)) {
    if (L.startsWith('@@')) {
      flush();
      const m = L.match(/^@@ -(\d+)/);
      hunkOldStart = m ? parseInt(m[1], 10) : 0;
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (L.startsWith('+')) added.push(L.slice(1));
    else if (L.startsWith('-')) removed.push(L.slice(1));
    else {
      flush();
    }
  }
  flush();
}

const total = additive.length + entangled.length;
console.log(`INLINE sites re-classified: ${total}\n`);
for (const [k, v] of Object.entries(shapes).sort((a, b) => b[1] - a[1])) {
  console.log(`  ${String(v).padStart(4)}  ${k}`);
}
console.log(`\nAdditive (no seam needed):        ${additive.length}`);
console.log(`Genuinely entangled:              ${entangled.length}`);

const fns = new Set(entangled.map((s) => `${s.file}::${s.fn}`));
console.log(`Distinct enclosing functions (entangled only): ${fns.size}`);

const byFile = {};
for (const s of entangled) byFile[s.file] = (byFile[s.file] || 0) + 1;
console.log('\nEntangled sites by file (top 12):');
for (const [f, n] of Object.entries(byFile).sort((a, b) => b[1] - a[1]).slice(0, 12)) {
  console.log(`  ${String(n).padStart(4)}  ${f}`);
}

fs.writeFileSync(
  path.join(__dirname, 'inline-shape.json'),
  JSON.stringify({ shapes, additive, entangled }, null, 2),
);
