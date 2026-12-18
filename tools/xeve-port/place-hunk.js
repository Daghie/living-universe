// Place a rejected patch hunk by anchor text.
//
// patch-modified.js applies the mod's hunks by context and rejects the ones whose context 0.12.6
// rewrote. Those have to go in by hand. Doing that with an editor on a 9,000-line file is how
// silent damage happens, so this keeps each placement to an explicit, re-runnable command that
// FAILS LOUDLY unless the anchor occurs exactly once.
//
//   node place-hunk.js <file> <anchor-file> <text-file> [--before|--replace]
//
// Default is --after: <text-file> is inserted directly after the anchor. --replace substitutes
// the anchor. All three files are compared with line endings normalized, and the target is
// rewritten in its own convention, so a mixed-EOL file is not flattened.
const fs = require('fs'), os = require('os'), pathMod = require('path'), cp = require('child_process');

const argv = process.argv.slice(2);
const mode = argv.includes('--before') ? 'before' : argv.includes('--replace') ? 'replace' : 'after';
const [file, anchorFile, textFile] = argv.filter((a) => !a.startsWith('--'));
if (!file || !anchorFile || !textFile) {
  console.error('usage: place-hunk.js <file> <anchor-file> <text-file> [--before|--replace]');
  process.exit(2);
}

const norm = (t) => t.replace(/\r\n/g, '\n');
const raw = fs.readFileSync(file, 'utf8');
const crlf = /\r\n/.test(raw);
const body = norm(raw);
const anchor = norm(fs.readFileSync(anchorFile, 'utf8'));
const text = norm(fs.readFileSync(textFile, 'utf8'));

const occurrences = body.split(anchor).length - 1;
if (occurrences !== 1) {
  console.error(`anchor occurs ${occurrences} time(s) in ${file}; it must occur exactly once`);
  console.error('anchor was:\n' + anchor.split('\n').slice(0, 6).map((l) => '  | ' + l).join('\n'));
  process.exit(1);
}

const replacement = mode === 'replace' ? text
  : mode === 'before' ? text + anchor
    : anchor + text;
const out = body.replace(anchor, replacement);
// Writing the whole file in one dominant convention FLATTENS a mixed-EOL file - the same trap
// restore-eol.js exists for. Stash the pre-edit bytes and hand them to it afterwards, so every
// line the edit did not touch keeps the ending it already had.
const stash = pathMod.join(fs.mkdtempSync(pathMod.join(os.tmpdir(), 'xeve-ph-')), 'original');
fs.writeFileSync(stash, raw);
fs.writeFileSync(file, crlf ? out.replace(/\n/g, '\r\n') : out);
cp.execFileSync(process.execPath, [pathMod.join(__dirname, 'restore-eol.js'), file, stash], { stdio: 'pipe' });
console.log(`placed ${text.split('\n').length - 1} line(s) ${mode} anchor in ${file}`);
