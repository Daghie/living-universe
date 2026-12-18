// Measures the real cost of the function-replacement route.
//
// If the mod shipped its own copy of every stock function it currently edits,
// drift would be silent: EveJS changes the function, the mod keeps running its
// stale copy, and nothing reports it until play. The question is how often that
// would actually happen. One EveJS release is a sample of one, but it is the
// sample we have: 0.12.3.1 -> 0.12.6.
//
// For each function the mod edits, extract its body from both pristine
// baselines and compare.
const fs = require('fs'), path = require('path');

const P = require(path.join(__dirname, 'paths.js'));
const OLD = P.B31;
const NEW = P.FRESH;
const sites = JSON.parse(fs.readFileSync(path.join(__dirname, 'inline-shape.json'), 'utf8')).entangled;

// Names the backwards-walk got wrong: keywords, not functions.
const KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'try', 'else', 'do', 'return', '(top)']);

function stripLiterals(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '')
    .replace(/`(?:\\.|\$\{[^}]*\}|[^`\\])*`/g, '``')
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(/'(?:\\.|[^'\\])*'/g, "''");
}

// Finds a function/method by name and returns its source via brace matching.
function extract(file, name) {
  if (!fs.existsSync(file)) return null;
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split(/\r?\n/);
  const patterns = [
    new RegExp(`^\\s*(?:async\\s+)?function\\s+${name}\\s*\\(`),
    new RegExp(`^\\s*(?:const|let|var)\\s+${name}\\s*=\\s*(?:async\\s*)?(?:function|\\()`),
    new RegExp(`^\\s{2,}(?:async\\s+)?${name}\\s*\\(`),
  ];
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (patterns.some((re) => re.test(lines[i]))) { start = i; break; }
  }
  if (start === -1) return null;
  // Walk to the opening brace, then match to its close.
  let depth = 0, seen = false, out = [];
  for (let i = start; i < lines.length; i++) {
    const clean = stripLiterals(lines[i]);
    out.push(lines[i]);
    for (const ch of clean) {
      if (ch === '{') { depth += 1; seen = true; }
      else if (ch === '}') depth -= 1;
    }
    if (seen && depth <= 0) break;
    if (i - start > 4000) return null; // runaway; do not trust it
  }
  return out.join('\n');
}

// Comments and whitespace do not change behaviour, so they do not count as drift.
function normalize(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const seen = new Set();
const results = { changed: [], same: [], notFound: [], skipped: [] };

for (const s of sites) {
  const key = `${s.file}::${s.fn}`;
  if (seen.has(key)) continue;
  seen.add(key);
  if (KEYWORDS.has(s.fn)) { results.skipped.push(key); continue; }
  const a = extract(path.join(OLD, s.file), s.fn);
  const b = extract(path.join(NEW, s.file), s.fn);
  if (a === null || b === null) { results.notFound.push(key); continue; }
  if (normalize(a) === normalize(b)) results.same.push(key);
  else results.changed.push({ key, oldLines: a.split('\n').length, newLines: b.split('\n').length });
}

const resolved = results.changed.length + results.same.length;
console.log(`Distinct (file, function) pairs the mod edits: ${seen.size}`);
console.log(`  name was a keyword, not a function:  ${results.skipped.length}`);
console.log(`  could not locate in both baselines:  ${results.notFound.length}`);
console.log(`  resolved and compared:               ${resolved}\n`);
if (resolved > 0) {
  const pct = ((results.changed.length / resolved) * 100).toFixed(0);
  console.log(`EveJS CHANGED between 0.12.3.1 and 0.12.6: ${results.changed.length} of ${resolved}  (${pct}%)`);
  console.log(`EveJS left untouched:                      ${results.same.length} of ${resolved}`);
}
console.log('\nChanged functions (first 25):');
for (const c of results.changed.slice(0, 25)) {
  console.log(`  ${c.oldLines} -> ${c.newLines} lines   ${c.key}`);
}

fs.writeFileSync(path.join(__dirname, 'drift.json'), JSON.stringify(results, null, 2));
