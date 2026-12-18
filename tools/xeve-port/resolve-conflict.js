// Resolve one diff3 conflict block by a named strategy.
//
// Most step-3 conflicts are not disagreements: 0.12.6 and Living Universe each ADDED something
// at the same spot, and diff3 cannot know they are independent. Those resolve as "both". This
// keeps that mechanical, and keeps the hand-written merges to the ones that genuinely need
// judgement.
//
//   node resolve-conflict.js <file> <n> both      ours, then theirs
//   node resolve-conflict.js <file> <n> theirs-first
//   node resolve-conflict.js <file> <n> ours      drop the mod's side (justify it)
//   node resolve-conflict.js <file> <n> theirs    drop 0.12.6's side (justify it)
//
// <n> is the 1-based index of the conflict AS THE FILE STANDS NOW, so resolving conflict 1
// renumbers the rest. Work backwards, or re-list between calls.
const fs = require('fs');

const [file, nRaw, strategy] = process.argv.slice(2);
if (!file || !nRaw || !strategy) {
  console.error('usage: resolve-conflict.js <file> <n> both|theirs-first|ours|theirs');
  process.exit(2);
}
const n = parseInt(nRaw, 10);
const valid = ['both', 'theirs-first', 'ours', 'theirs'];
if (!valid.includes(strategy)) { console.error('strategy must be one of: ' + valid.join(', ')); process.exit(2); }

const raw = fs.readFileSync(file, 'utf8');
const crlf = /\r\n/.test(raw);
const lines = raw.replace(/\r\n/g, '\n').split('\n');

const blocks = [];
for (let i = 0; i < lines.length; i++) {
  if (!lines[i].startsWith('<<<<<<<')) continue;
  const start = i;
  const mid = [], base = [], theirs = [];
  let sepBase = -1, sepTheirs = -1, end = -1;
  for (let j = start + 1; j < lines.length; j++) {
    if (lines[j].startsWith('|||||||')) sepBase = j;
    else if (lines[j].startsWith('=======') && sepBase >= 0 && sepTheirs < 0) sepTheirs = j;
    else if (lines[j].startsWith('>>>>>>>')) { end = j; break; }
  }
  if (sepBase < 0 || sepTheirs < 0 || end < 0) { console.error('malformed conflict at line ' + (start + 1)); process.exit(1); }
  blocks.push({ start, sepBase, sepTheirs, end,
    ours: lines.slice(start + 1, sepBase),
    base: lines.slice(sepBase + 1, sepTheirs),
    theirs: lines.slice(sepTheirs + 1, end) });
  i = end;
}

if (n < 1 || n > blocks.length) {
  console.error('conflict ' + n + ' out of range; file has ' + blocks.length);
  process.exit(1);
}
const b = blocks[n - 1];
let replacement;
if (strategy === 'both') replacement = b.ours.concat(b.theirs);
else if (strategy === 'theirs-first') replacement = b.theirs.concat(b.ours);
else if (strategy === 'ours') replacement = b.ours;
else replacement = b.theirs;

const out = lines.slice(0, b.start).concat(replacement, lines.slice(b.end + 1));
let text = out.join('\n');
if (crlf) text = text.replace(/\n/g, '\r\n');
fs.writeFileSync(file, text);
console.log('resolved conflict ' + n + '/' + blocks.length + ' as "' + strategy + '" in ' + file +
  '  (ours ' + b.ours.length + ' lines, theirs ' + b.theirs.length + ' lines)  ' +
  (blocks.length - 1) + ' left');
