// Catch the failure mode of resolving a diff3 conflict as "both".
//
// Most step-3 conflicts really were both sides adding independent things at the same spot. But
// when 0.12.6 and Living Universe each added their OWN version of the SAME thing, "both" produces
// a duplicate that JavaScript accepts silently:
//
//   - a duplicate key in an object literal (later wins; ES6 made this legal even in strict mode)
//   - a duplicate function declaration in one scope (later wins)
//   - a duplicate key in a `module.exports` literal (later wins)
//
// node --check does not flag any of these, and verify-merged.js's import/export resolution does
// not either - the symbol exists, it is just the wrong one of the two. This is the check that
// catches it. Found: structureState.js normalizeStructureRecord carrying both 0.12.6's
// `moonID: normalizePersistedMoonID(...)` and the mod's `moonID: toPositiveInt(...)`.
//
//   node check-dupe-keys.js [file...]     default: every .js the port has touched
const fs = require('fs'), path = require('path'), cp = require('child_process');
const P = require(path.join(__dirname, 'paths.js'));
const parser = require(path.join(__dirname, '../../node_modules/@babel/parser'));

const PORT = path.resolve(__dirname, '../..');

let files = process.argv.slice(2).filter((a) => !a.startsWith('--'));
if (!files.length) {
  const man = JSON.parse(fs.readFileSync(
    path.join(P.PATCHES, 'manifest.json'), 'utf8'));
  files = man.files.map((f) => f.path).filter((p) => p.endsWith('.js'));
}

// Walk the AST without @babel/traverse (not installed) - plain recursive descent over nodes.
function walk(node, visit, parent = null) {
  if (!node || typeof node.type !== 'string') return;
  visit(node, parent);
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'leadingComments' || key === 'trailingComments') continue;
    const value = node[key];
    if (Array.isArray(value)) value.forEach((child) => walk(child, visit, node));
    else if (value && typeof value.type === 'string') walk(value, visit, node);
  }
}

const keyName = (prop) => {
  if (prop.computed) return null;
  const k = prop.key;
  if (!k) return null;
  if (k.type === 'Identifier') return k.name;
  if (k.type === 'StringLiteral') return k.value;
  if (k.type === 'NumericLiteral') return String(k.value);
  return null;
};

const findings = [];
let scanned = 0;

for (const rel of files) {
  const abs = path.join(PORT, rel);
  if (!fs.existsSync(abs)) continue;
  scanned += 1;
  let ast;
  try {
    ast = parser.parse(fs.readFileSync(abs, 'utf8'), {
      sourceType: 'script', allowReturnOutsideFunction: true,
    });
  } catch (error) {
    findings.push({ rel, kind: 'PARSE', name: error.message.split('\n')[0], lines: [] });
    continue;
  }

  walk(ast, (node) => {
    if (node.type === 'ObjectExpression') {
      const seen = new Map();
      for (const prop of node.properties) {
        if (prop.type !== 'ObjectProperty' && prop.type !== 'ObjectMethod') continue;
        const name = keyName(prop);
        if (name === null) continue;
        if (seen.has(name)) {
          findings.push({ rel, kind: 'object key', name,
            lines: [seen.get(name), prop.loc.start.line] });
        }
        seen.set(name, prop.loc.start.line);
      }
    }
    // Duplicate function declarations sharing one body scope.
    if (node.type === 'Program' || node.type === 'BlockStatement') {
      const seen = new Map();
      for (const stmt of node.body || []) {
        if (stmt.type !== 'FunctionDeclaration' || !stmt.id) continue;
        if (seen.has(stmt.id.name)) {
          findings.push({ rel, kind: 'function', name: stmt.id.name,
            lines: [seen.get(stmt.id.name), stmt.loc.start.line] });
        }
        seen.set(stmt.id.name, stmt.loc.start.line);
      }
    }
  });
}

for (const f of findings) {
  console.log(`${f.kind === 'PARSE' ? 'PARSE  ' : 'DUP    '} ${f.rel}` +
    (f.lines.length ? `:${f.lines.join(' and :')}` : '') + `   ${f.kind}  ${f.name}`);
}
console.log(`\n${scanned} file(s) scanned, ${findings.length} finding(s)`);
process.exit(findings.length ? 1 : 0);
