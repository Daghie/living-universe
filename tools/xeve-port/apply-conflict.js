// Replace one diff3 conflict block with hand-written text.
//
// resolve-conflict.js covers the mechanical cases (both sides added; one side wins whole).
// Step 4's conflicts are the ones where neither side is right as written: 0.12.6 restructured
// the code the mod hooks into, so the hook has to be re-expressed against the new shape. This
// keeps those edits scriptable and reviewable rather than hand-editing a file full of markers.
//
//   node apply-conflict.js <file> <n> <replacement-file>
//   node apply-conflict.js <file> <n> -            read the replacement from stdin
//
// <n> is 1-based against the file AS IT STANDS NOW, so resolving one renumbers the rest.
// Work backwards, or re-list between calls. The replacement is written verbatim (minus a single
// trailing newline) in the file's own line-ending convention.
const fs = require('fs');

const [file, nRaw, source] = process.argv.slice(2);
if (!file || !nRaw || !source) {
  console.error('usage: apply-conflict.js <file> <n> <replacement-file>|-');
  process.exit(2);
}
const n = parseInt(nRaw, 10);
const raw = fs.readFileSync(file, 'utf8');
const crlf = /\r\n/.test(raw);
const lines = raw.replace(/\r\n/g, '\n').split('\n');

const blocks = [];
for (let i = 0; i < lines.length; i++) {
  if (!lines[i].startsWith('<<<<<<<')) continue;
  let sepBase = -1, sepTheirs = -1, end = -1;
  for (let j = i + 1; j < lines.length; j++) {
    if (lines[j].startsWith('|||||||')) sepBase = j;
    else if (lines[j].startsWith('=======') && sepBase >= 0 && sepTheirs < 0) sepTheirs = j;
    else if (lines[j].startsWith('>>>>>>>')) { end = j; break; }
  }
  if (sepBase < 0 || sepTheirs < 0 || end < 0) { console.error('malformed conflict at line ' + (i + 1)); process.exit(1); }
  blocks.push({ start: i, end });
  i = end;
}
if (n < 1 || n > blocks.length) {
  console.error('conflict ' + n + ' out of range; file has ' + blocks.length);
  process.exit(1);
}

const replRaw = fs.readFileSync(source === '-' ? 0 : source, 'utf8').replace(/\r\n/g, '\n');
const repl = replRaw.replace(/\n$/, '').split('\n');

const b = blocks[n - 1];
const out = lines.slice(0, b.start).concat(repl, lines.slice(b.end + 1));
fs.writeFileSync(file, crlf ? out.join('\n').replace(/\n/g, '\r\n') : out.join('\n'));
console.log('applied ' + repl.length + ' line(s) over conflict ' + n + '/' + blocks.length +
  ' in ' + file + '  ' + (blocks.length - 1) + ' left');
