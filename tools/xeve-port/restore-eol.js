// Put back the ORIGINAL per-line ending on every line a merge did not actually change.
//
// merge-modified.js and place-hunk.js rewrite a file in its DOMINANT line ending. That is right
// for a file that is consistently CRLF with a few stray LF lines (space/runtime.js: 55,100 of
// 55,133). It is wrong for a genuinely MIXED file, and it flattens the minority everywhere else:
// gameStore/sqliteStore.js is 559 CRLF of 1,630 lines, so "dominant" is LF and the merge silently
// flipped all 559, turning a 38-line change into a 1,135-line diff.
//
// Note that `git diff` does NOT make this visible as churn if you compare line contents - a
// CRLF line carries its CR into the diff text, so an EOL-only change reads as a normal
// removal plus addition, not as an identical pair. Count minority-convention lines instead;
// verify-merged.js check C does.
//
// Alignment comes from Git's portable diff at zero context: everything outside a hunk maps one-to-one, in
// order, so each surviving line's original ending is known exactly. (An LCS did this before and
// was both ambiguous on repeated lines and quadratic - it could not size space/runtime.js at all.)
//
//   node restore-eol.js <file> [<original-file>] [--dry]   original defaults to git HEAD:<file>
const fs = require('fs'), cp = require('child_process'), path = require('path'), os = require('os');

const argv = process.argv.slice(2);
const dry = argv.includes('--dry');
const [file, originalPath] = argv.filter((a) => !a.startsWith('--'));
if (!file) { console.error('usage: restore-eol.js <file> [<original-file>] [--dry]'); process.exit(2); }

const absolute = path.resolve(file);
const git = (args, cwd) => cp.execFileSync('git', args, {
  cwd, encoding: 'utf8', maxBuffer: 1 << 29, stdio: ['ignore', 'pipe', 'pipe'],
});
const top = originalPath ? null : git(['rev-parse', '--show-toplevel'], path.dirname(absolute)).trim();
const repoRel = top ? path.relative(top, absolute).split(path.sep).join('/') : file;
const originalRaw = originalPath
  ? fs.readFileSync(originalPath, 'utf8')
  : git(['show', `HEAD:${repoRel}`], top);
const mergedRaw = fs.readFileSync(file, 'utf8');

// Split into lines, remembering each line's own terminator.
function split(text) {
  const lines = [], eols = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '\n') continue;
    const crlf = i > start && text[i - 1] === '\r';
    lines.push(text.slice(start, crlf ? i - 1 : i));
    eols.push(crlf ? '\r\n' : '\n');
    start = i + 1;
  }
  if (start < text.length) { lines.push(text.slice(start)); eols.push(''); }
  return { lines, eols };
}

const before = split(originalRaw);
const after = split(mergedRaw);
const dominant = (() => {
  const crlf = before.eols.filter((e) => e === '\r\n').length;
  return crlf * 2 > before.eols.length ? '\r\n' : '\n';
})();

// originIndex[k] = index in `before` of the line after[k] came from, or -1 when it is new.
const originIndex = new Array(after.lines.length).fill(-1);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xeve-eol-'));
const fBefore = path.join(tmp, 'before'), fAfter = path.join(tmp, 'after');
fs.writeFileSync(fBefore, before.lines.join('\n') + '\n');
fs.writeFileSync(fAfter, after.lines.join('\n') + '\n');
let diffText = '';
try {
  diffText = git(['-c', 'core.autocrlf=false', 'diff', '--no-index', '--no-ext-diff', '--no-textconv', '--text', '--unified=0', '--', fBefore, fAfter], tmp);
} catch (error) {
  if (typeof error.stdout !== 'string' || error.status > 1) {
    throw new Error('diff failed: ' + error.message);
  }
  diffText = error.stdout;
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

// Between hunks the two files run in lockstep; inside a hunk the added lines have no origin.
let bi = 0, ai = 0;
const advanceGap = (untilBefore, untilAfter) => {
  while (bi < untilBefore && ai < untilAfter) originIndex[ai++] = bi++;
  bi = untilBefore; ai = untilAfter;
};
for (const line of diffText.split('\n')) {
  const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
  if (!m) continue;
  const bCount = m[2] === undefined ? 1 : Number(m[2]);
  const aCount = m[4] === undefined ? 1 : Number(m[4]);
  // A pure insertion reports the line BEFORE the insertion point; a deletion/change is 1-based.
  const bStart = bCount === 0 ? Number(m[1]) : Number(m[1]) - 1;
  const aStart = aCount === 0 ? Number(m[3]) : Number(m[3]) - 1;
  advanceGap(bStart, aStart);
  // A rename changes the text of each line but not the line layout. Keep the
  // individual endings in equal-sized replacement blocks, including mixed ones.
  if (bCount === aCount) {
    for (let k = 0; k < aCount; k++) originIndex[ai + k] = bi + k;
  }
  bi += bCount;
  ai += aCount;
}
advanceGap(before.lines.length, after.lines.length);

let restored = 0, out = '';
for (let k = 0; k < after.lines.length; k++) {
  let eol = after.eols[k];
  if (eol !== '') {
    const origin = originIndex[k];
    const want = origin >= 0 && before.eols[origin] !== '' ? before.eols[origin] : dominant;
    if (want !== eol) restored += 1;
    eol = want;
  }
  out += after.lines[k] + eol;
  if (k === after.lines.length - 1 && after.eols[k] === '' && originalRaw.endsWith('\n')) out += dominant;
}

if (!dry) fs.writeFileSync(file, out);
const crlfNow = (out.match(/\r\n/g) || []).length;
console.log(`${dry ? '[dry] ' : ''}${file}: restored ${restored} line ending(s); ` +
  `${crlfNow} CRLF of ${after.lines.length} lines ` +
  `(was ${before.eols.filter((e) => e === '\r\n').length} of ${before.lines.length})`);
