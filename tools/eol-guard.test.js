#!/usr/bin/env node
'use strict';
// Verify the verifier. PORTING.md: every new check gets proved to fail on the thing it should
// catch, because a guardrail that silently passes is worse than none.
//
//   node tools/eol-guard.test.js
//
// Each case builds a real file on disk, feeds eol-guard a real PreToolUse payload, and asserts on
// whether it denied. The two flattening cases reproduce the files the port actually lost.

const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const GUARD = path.join(__dirname, 'eol-guard.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'eol-guard-test-'));

const crlf = (lines) => lines.map((l) => l + '\r\n').join('');
const lf = (lines) => lines.map((l) => l + '\n').join('');
const body = (n, tag) => Array.from({ length: n }, (_, i) => `// ${tag} line ${i}`);

function run(payload) {
  const out = cp.execFileSync(process.execPath, [GUARD, '--pretool'], {
    input: JSON.stringify(payload), encoding: 'utf8',
  });
  if (out.trim() === '') return null;
  return JSON.parse(out).hookSpecificOutput.permissionDecisionReason;
}

let pass = 0;
let fail = 0;

function expect(name, shouldDeny, fileText, toolName, toolInput) {
  const file = path.join(tmp, `case-${pass + fail}.js`);
  fs.writeFileSync(file, fileText);
  const reason = run({ tool_name: toolName, tool_input: Object.assign({ file_path: file }, toolInput) });
  const denied = reason !== null;
  if (denied === shouldDeny) {
    pass += 1;
    console.log(`  ok    ${name}`);
    if (denied) console.log(`          ${reason.split('\n')[0]}`);
  } else {
    fail += 1;
    console.log(`  FAIL  ${name}: expected ${shouldDeny ? 'deny' : 'allow'}, got ` +
      `${denied ? 'deny' : 'allow'}`);
    if (denied) console.log(`          ${reason.split('\n')[0]}`);
  }
}

console.log('\nWrite that flattens a whole file');
// gameStore/index.js: 1,572 CRLF and 906 LF-only. A whole-file rewrite in one convention is the
// failure that turned a 38-line change into a 1,135-line diff, in 21 of 66 files.
const mixed = crlf(body(200, 'crlf')) + lf(body(120, 'lf')) + crlf(body(200, 'more crlf'));
expect('mixed file rewritten as pure LF', true, mixed, 'Write',
  { content: mixed.split('\r\n').join('\n') });
// Every line kept, every LF line flipped. (This case used to hand back only the first block as
// CRLF, which the count rule read as a flatten but is a deletion of the other two — see below.)
expect('mixed file rewritten as pure CRLF', true, mixed, 'Write',
  { content: mixed.split('\r\n').join('\n').split('\n').join('\r\n') });
expect('pure CRLF file rewritten as LF', true, crlf(body(50, 'x')), 'Write',
  { content: lf(body(50, 'x')) });
expect('pure LF file rewritten as CRLF', true, lf(body(50, 'x')), 'Write',
  { content: crlf(body(50, 'x')) });
expect('mixed file rewritten with endings preserved', false, mixed, 'Write',
  { content: mixed + crlf(['// appended']) });
expect('pure LF file rewritten as LF', false, lf(body(50, 'x')), 'Write',
  { content: lf(body(60, 'x')) });

console.log('\nDeleting lines is not flattening them');
// Rule 2 used to compare per-convention counts, so a Write that deleted 217 CRLF lines from a mixed
// file failed identically to one that flattened them. Now it aligns the file against its previous
// text and fails only when a line that survived came back with the other terminator.
const crlfBlock = crlf(body(400, 'crlf'));
const lfBlock = lf(body(120, 'lf'));
const wide = crlfBlock + lfBlock;
expect('deleting 217 of 400 CRLF lines from a mixed file is a deletion, not a flatten', false, wide,
  'Write', { content: crlf(body(183, 'crlf')) + lfBlock });
expect('deleting every CRLF line from a mixed file leaves a pure LF file, and that is fine', false,
  wide, 'Write', { content: lfBlock });
expect('deleting most of the LF-only lines is fine too', false, wide, 'Write',
  { content: crlfBlock + lf(body(3, 'lf')) });
expect('deleting lines AND flattening the survivors is still a flatten', true, wide, 'Write',
  { content: (crlf(body(183, 'crlf')) + lfBlock).split('\r\n').join('\n') });
expect('flipping three surviving CRLF lines is a flatten, however small', true, wide, 'Write',
  { content: crlf(body(400, 'crlf').slice(0, 397)) + lf(body(400, 'crlf').slice(397)) + lfBlock });
expect('rewriting every line of a mixed file with new content has nothing to align, and passes',
  false, wide, 'Write', { content: lf(body(500, 'fresh')) });
expect('an edit in the middle of the CRLF block, with a deletion beside it, keeps its alignment',
  false, wide, 'Write',
  { content: crlf(body(100, 'crlf')) + crlf(['// replaced']) + crlf(body(400, 'crlf').slice(250)) + lfBlock });

console.log('\nExtracting a large block (#175: an edit distance past the Myers cap is still a deletion)');
// security/web-call-authorization moved a 3,900-line audit/policy block out of a 4,400-line gateway: 3,873 CRLF and
// all 15 LF-only lines went, and every line that stayed kept its ending. The edit distance (the block's size) was past
// the Myers cap of 2,000, so the count fallback saw the LF-only lines fall from 15 to 0 and denied the move.
const headLines = body(300, 'head');
const movedA = body(2000, 'movedA');
const movedLf = body(15, 'movedLf');
const movedB = body(1873, 'movedB');
const tailLines = body(230, 'tail');
const big = crlf(headLines) + crlf(movedA) + lf(movedLf) + crlf(movedB) + crlf(tailLines);
// The real extraction also adds an import at the top and edits a call site, so the common prefix is empty and the part
// left to align is the whole 4,188-line head+block against the head: an edit distance of about 3,900, past the cap.
const importLine = crlf(['// import { audit } from "./auditPolicy";']);
const callSite = crlf(['// audit(call) replaced']);
const afterExtraction = importLine + crlf(headLines.slice(0, 200)) + callSite + crlf(headLines.slice(201)) + crlf(tailLines);
expect('extracting 3,888 lines (all 15 LF-only among them) with an import added and a line edited, survivors untouched',
  false, big, 'Write', { content: afterExtraction });
expect('the same extraction with an LF-only line left behind in the head, still unchanged', false,
  crlf(headLines.slice(0, 100)) + lf(['// lone LF line']) + crlf(headLines.slice(100)) + crlf(movedA) + lf(movedLf) + crlf(movedB) + crlf(tailLines),
  'Write', { content: importLine + crlf(headLines.slice(0, 100)) + lf(['// lone LF line']) + crlf(headLines.slice(100)) + crlf(tailLines) });
expect('the same extraction with the survivors flattened is still a flatten', true, big, 'Write',
  { content: afterExtraction.split('\r\n').join('\n') });
expect('the same extraction with ONE surviving line flipped is caught', true, big, 'Write',
  { content: importLine + crlf(headLines.slice(0, 150)) + lf([headLines[150]]) + crlf(headLines.slice(151)) + crlf(tailLines) });
expect('a block moved from the top to the bottom of a mixed file, endings kept', false,
  crlf(movedA) + lf(movedLf) + crlf(movedB) + crlf(headLines) + crlf(tailLines), 'Write',
  { content: crlf(headLines) + crlf(tailLines) + crlf(movedA) + lf(movedLf) + crlf(movedB) });

console.log('\nEdit that inserts the wrong convention');
expect('LF block inserted into a pure CRLF file', true, crlf(body(50, 'x')), 'Edit',
  { old_string: '// x line 10\r\n', new_string: '// x line 10\r\n// new\n// new\n' });
expect('CRLF block inserted into a pure LF file', true, lf(body(50, 'x')), 'Edit',
  { old_string: '// x line 10\n', new_string: '// x line 10\n// new\r\n' });
expect('CRLF block inserted into the CRLF region of a mixed file', false, mixed, 'Edit',
  { old_string: '// crlf line 10\r\n', new_string: '// crlf line 10\r\n// new\r\n' });
expect('LF block inserted into the CRLF region of a mixed file', true, mixed, 'Edit',
  { old_string: '// crlf line 10\r\n', new_string: '// crlf line 10\r\n// new\n' });
expect('LF block inserted into the LF region of a mixed file', false, mixed, 'Edit',
  { old_string: '// lf line 10\n', new_string: '// lf line 10\n// new\n' });
expect('CRLF block inserted into the LF region of a mixed file', true, mixed, 'Edit',
  { old_string: '// lf line 10\n', new_string: '// lf line 10\n// new\r\n' });

console.log('\nEdit anchored inside a single line takes the convention from that line');
expect('LF tail added at a CRLF line', true, mixed, 'Edit',
  { old_string: '// crlf line 20', new_string: '// crlf line 20 changed\n// new' });
expect('CRLF tail added at an LF line', true, mixed, 'Edit',
  { old_string: '// lf line 20', new_string: '// lf line 20 changed\r\n// new' });
expect('same-line edit with no new terminator', false, mixed, 'Edit',
  { old_string: '// lf line 20', new_string: '// lf line 20 changed' });

console.log('\nEdit whose old_string carries the wrong convention (the 2026-08-28 miss)');
// server/index.js went 316 CRLF / 55 LF-only to 375 / 0 on a four-line Edit, and this guard allowed
// it. The new_string was fine; old_string was retyped with bare LF where the file has CRLF, so the
// exact match failed, the editor fell back to a newline-insensitive one, and the whole file was
// rewritten in one convention. `applyEdit` returning null used to mean "allow".
expect('multi-line old_string retyped with LF against a CRLF region', true, mixed, 'Edit',
  {
    old_string: '// crlf line 10\n// crlf line 11\n',
    new_string: '// crlf line 10\r\n// new\r\n// crlf line 11\r\n',
  });
expect('multi-line old_string retyped with CRLF against an LF region', true, mixed, 'Edit',
  {
    old_string: '// lf line 10\r\n// lf line 11\r\n',
    new_string: '// lf line 10\n// new\n// lf line 11\n',
  });
expect('mismatched anchor under replace_all', true, mixed, 'Edit',
  {
    old_string: '// crlf line 10\n// crlf line 11\n',
    new_string: '// crlf line 10\r\n// crlf line 11\r\n',
    replace_all: true,
  });
// Pure files take no damage from the same mismatch: the editor restores the file's own convention,
// so denying these would cost a retry on most edits in the tree and prevent nothing.
expect('mismatched anchor on a pure CRLF file is harmless', false, crlf(body(50, 'x')), 'Edit',
  { old_string: '// x line 10\n// x line 11\n', new_string: '// x line 10\r\n// new\r\n' });
expect('mismatched anchor on a pure LF file is harmless', false, lf(body(50, 'x')), 'Edit',
  { old_string: '// x line 10\r\n// x line 11\r\n', new_string: '// x line 10\n// new\n' });

console.log('\nCases the guard must not touch');
expect('single-line anchor that misses is a real miss, not an ending problem', false, mixed, 'Edit',
  { old_string: '// crlf line 9999', new_string: '// crlf line 9999 v2' });
expect('multi-line anchor absent from a mixed file whatever the endings', false, mixed, 'Edit',
  { old_string: '// nothing\r\n// like this\r\n', new_string: '// nothing\r\n' });
expect('multi-line region replaced in its own convention', false, crlf(body(50, 'x')), 'Edit',
  { old_string: crlf(['// x line 10', '// x line 11']), new_string: crlf(['// x line 10 v2']) });
expect('deletion only', false, crlf(body(50, 'x')), 'Edit',
  { old_string: '// x line 10\r\n', new_string: '' });
expect('binary file', false, 'PK' + String.fromCharCode(0) + String.fromCharCode(0) + '\n\n',
  'Write', { content: 'anything at all\r\n' });
expect('single-line file with no terminator', false, 'no newline here', 'Write',
  { content: 'still no newline' });
expect('unmatched old_string is the tool\'s problem, not ours', false, crlf(body(50, 'x')), 'Edit',
  { old_string: 'nothing matches this', new_string: 'whatever\n' });

// A generated path is skipped wholesale, so it needs its own file, not expect()'s temp name.
const genDir = path.join(tmp, '_local', 'gameStore');
fs.mkdirSync(genDir, { recursive: true });
const genFile = path.join(genDir, 'generated.js');
fs.writeFileSync(genFile, crlf(body(20, 'gen')));
const genReason = run({
  tool_name: 'Write',
  tool_input: { file_path: genFile, content: lf(body(20, 'gen')) },
});
if (genReason === null) { pass += 1; console.log('  ok    generated path under _local/ is skipped'); }
else { fail += 1; console.log('  FAIL  generated path under _local/ was blocked'); }

// A file that does not exist yet has no endings to preserve.
const newFile = path.join(tmp, 'brand-new.js');
const newReason = run({
  tool_name: 'Write',
  tool_input: { file_path: newFile, content: lf(body(10, 'new')) },
});
if (newReason === null) { pass += 1; console.log('  ok    new file is allowed'); }
else { fail += 1; console.log('  FAIL  new file was blocked'); }

console.log('\nEOL_GUARD=off disables it');
fs.writeFileSync(path.join(tmp, 'off.js'), crlf(body(50, 'x')));
const offOut = cp.execFileSync(process.execPath, [GUARD, '--pretool'], {
  input: JSON.stringify({
    tool_name: 'Write',
    tool_input: { file_path: path.join(tmp, 'off.js'), content: lf(body(50, 'x')) },
  }),
  encoding: 'utf8',
  env: Object.assign({}, process.env, { EOL_GUARD: 'off' }),
});
if (offOut.trim() === '') { pass += 1; console.log('  ok    EOL_GUARD=off allows the flatten'); }
else { fail += 1; console.log('  FAIL  EOL_GUARD=off still blocked'); }

// ---------------------------------------------------------------------- PostToolUse repair
// The rules above judge the text the guard is handed; for a mixed file that is not what lands.
// Saving an edit rewrites the file in its dominant convention whatever the payload said, so this
// half is what actually protects the 244 mixed files. It needs a real repository to diff against,
// so these cases build one.
console.log('\nPostToolUse repairs a flatten that PreToolUse cannot see');

const repo = path.join(tmp, 'repo');
fs.mkdirSync(repo, { recursive: true });
const inRepo = (args) => cp.execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
inRepo(['init', '-q']);
inRepo(['config', 'core.autocrlf', 'false']);
inRepo(['config', 'user.email', 'test@example.com']);
inRepo(['config', 'user.name', 'test']);

function posttool(relName) {
  const out = cp.execFileSync(process.execPath, [GUARD, '--posttool'], {
    input: JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: path.join(repo, relName) } }),
    encoding: 'utf8',
  });
  if (out.trim() === '') return null;
  return JSON.parse(out).hookSpecificOutput.additionalContext;
}

const countEndings = (text) => {
  let c = 0;
  let l = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '\n') continue;
    if (text[i - 1] === '\r') c += 1; else l += 1;
  }
  return `${c}/${l}`;
};

// Commit a mixed file and a pure one.
const mixedRepo = crlf(body(30, 'crlf')) + lf(body(10, 'lf')) + crlf(body(30, 'more crlf'));
fs.writeFileSync(path.join(repo, 'mixed.js'), mixedRepo);
fs.writeFileSync(path.join(repo, 'pure.js'), crlf(body(20, 'pure')));
inRepo(['add', '-A']);
inRepo(['commit', '-qm', 'baseline']);

function check(name, condition, detail) {
  if (condition) { pass += 1; console.log(`  ok    ${name}`); if (detail) console.log(`          ${detail}`); }
  else { fail += 1; console.log(`  FAIL  ${name}${detail ? ': ' + detail : ''}`); }
}

// A flatten with no content change repairs to a byte-exact match.
fs.writeFileSync(path.join(repo, 'mixed.js'), mixedRepo.split('\r\n').join('\n'));
const flatNote = posttool('mixed.js');
const afterFlat = fs.readFileSync(path.join(repo, 'mixed.js'), 'utf8');
check('flatten with no content change is restored byte-exactly',
  afterFlat === mixedRepo && flatNote !== null, countEndings(afterFlat) + ' (want 60/10)');
check('the repair says so rather than staying silent',
  flatNote !== null && /restored automatically/.test(flatNote || ''));

// A flatten carrying a real insertion keeps the insertion and restores every other line.
const edited = mixedRepo.split('\r\n').join('\n')
  .replace('// crlf line 5\n', '// crlf line 5\n// inserted\n');
fs.writeFileSync(path.join(repo, 'mixed.js'), edited);
posttool('mixed.js');
const afterEdit = fs.readFileSync(path.join(repo, 'mixed.js'), 'utf8');
check('an insertion survives the repair', afterEdit.includes('// inserted'));
check('the insertion takes the local convention and the LF lines are intact',
  countEndings(afterEdit) === '61/10', countEndings(afterEdit) + ' (want 61/10)');

// Silence where there is nothing to do: a pure file, an untouched mixed file, an untracked file.
fs.writeFileSync(path.join(repo, 'pure.js'), crlf(body(25, 'pure')));
check('a pure file is left alone and reported on', posttool('pure.js') === null);
fs.writeFileSync(path.join(repo, 'mixed.js'), mixedRepo + crlf(['// appended']));
check('a mixed file whose endings survived is not touched', posttool('mixed.js') === null);
fs.writeFileSync(path.join(repo, 'untracked.js'), lf(body(10, 'new')));
check('an untracked file has no HEAD to restore from', posttool('untracked.js') === null);

// ---------------------------------------------------------------------- pretool defers to repair
// A tracked file is healable after the write, so pretool has nothing to deny: the payloads that
// are denied on the untracked tmp files above go straight through here, and the repair owns the
// outcome. This is what makes the guard invisible to an agent working in the tree.
console.log('\nPreToolUse allows on tracked files what the repair can heal');

const runOnRepo = (relName, toolName, toolInput) => run({
  tool_name: toolName,
  tool_input: Object.assign({ file_path: path.join(repo, relName) }, toolInput),
});
check('a whole-file flatten of a tracked mixed file is allowed through',
  runOnRepo('mixed.js', 'Write',
    { content: fs.readFileSync(path.join(repo, 'mixed.js'), 'utf8').split('\r\n').join('\n') }) === null);
check('a wrong-convention insertion into a tracked pure file is allowed through',
  runOnRepo('pure.js', 'Edit',
    { old_string: '// pure line 10\r\n', new_string: '// pure line 10\r\n// new\n' }) === null);
check('a mismatched multi-line anchor on a tracked mixed file is allowed through',
  runOnRepo('mixed.js', 'Edit',
    { old_string: '// crlf line 10\n// crlf line 11\n', new_string: '// crlf line 10\r\n// new\r\n// crlf line 11\r\n' }) === null);
check('an untracked file in the same repo is still denied',
  runOnRepo('untracked.js', 'Write', { content: crlf(body(10, 'new')) }) !== null);

// ---------------------------------------------------------------------- pure files heal too
console.log('\nPostToolUse repairs a flattened pure file');
fs.writeFileSync(path.join(repo, 'pure.js'), lf(body(20, 'pure')));
const pureNote = posttool('pure.js');
const pureAfter = fs.readFileSync(path.join(repo, 'pure.js'), 'utf8');
check('a pure CRLF file flattened to LF is restored byte-exactly',
  pureAfter === crlf(body(20, 'pure')) && pureNote !== null, countEndings(pureAfter) + ' (want 20/0)');

// ---------------------------------------------------------------------- pre-commit heals
// The staged check used to block and hand the fix back; now it repairs the file, restages it and
// lets the commit through, blocking only when the working-tree copy has drifted from the index.
console.log('\npre-commit heals a staged flatten and restages it');

fs.writeFileSync(path.join(repo, 'mixed.js'), mixedRepo);
fs.writeFileSync(path.join(repo, 'pure.js'), crlf(body(20, 'pure')));
inRepo(['add', '-A']);
inRepo(['commit', '-qm', 'baseline 2', '--allow-empty']);

fs.writeFileSync(path.join(repo, 'mixed.js'), mixedRepo.split('\r\n').join('\n'));
inRepo(['add', '--', 'mixed.js']);
inRepo(['config', 'core.autocrlf', 'true']);
const staged1 = cp.spawnSync(process.execPath, [GUARD, '--staged'], { cwd: repo, encoding: 'utf8' });
const indexNow = inRepo(['show', ':mixed.js']);
const diskNow = fs.readFileSync(path.join(repo, 'mixed.js'), 'utf8');
check('a commit carrying a flatten goes through', staged1.status === 0, 'exit ' + staged1.status);
check('the staged copy is healed', indexNow === mixedRepo, countEndings(indexNow) + ' (want 60/10)');
check('the working-tree copy is healed too', diskNow === mixedRepo);
check('the hook says what it healed', /repaired and restaged/.test(staged1.stderr || ''));
check('core.autocrlf was put back to false',
  inRepo(['config', '--get', 'core.autocrlf']).trim() === 'false');

// A commit that deletes a block of minority lines is not a flatten and must go through untouched:
// no healing, no restaging, no note. 12 of 30 is well past the 15% the old count rule tolerated.
const deleted = crlf(body(30, 'crlf').slice(0, 18)) + lf(body(10, 'lf')) + crlf(body(30, 'more crlf'));
fs.writeFileSync(path.join(repo, 'mixed.js'), deleted);
inRepo(['add', '--', 'mixed.js']);
const staged3 = cp.spawnSync(process.execPath, [GUARD, '--staged'], { cwd: repo, encoding: 'utf8' });
check('a commit deleting 40% of a file\'s CRLF lines goes through', staged3.status === 0,
  'exit ' + staged3.status);
check('and is not "healed" back', inRepo(['show', ':mixed.js']) === deleted && !/repaired/.test(staged3.stderr || ''));
// The converse: three surviving lines flipped is under any percentage tolerance and is still
// damage. It is healed, because the worktree and index agree.
const nicked = crlf(body(27, 'crlf')) + lf(body(30, 'crlf').slice(27)) + lf(body(10, 'lf')) + crlf(body(30, 'more crlf'));
fs.writeFileSync(path.join(repo, 'mixed.js'), nicked);
inRepo(['add', '--', 'mixed.js']);
const staged4 = cp.spawnSync(process.execPath, [GUARD, '--staged'], { cwd: repo, encoding: 'utf8' });
check('three flipped lines among sixty are caught and healed at commit time',
  staged4.status === 0 && inRepo(['show', ':mixed.js']) === mixedRepo && /repaired and restaged/.test(staged4.stderr || ''),
  'exit ' + staged4.status + ', index ' + countEndings(inRepo(['show', ':mixed.js'])) + ' (want 60/10)');
fs.writeFileSync(path.join(repo, 'mixed.js'), mixedRepo);
inRepo(['add', '--', 'mixed.js']);

// A worktree copy that differs from the index cannot be healed without guessing which one the
// author meant, so that still blocks.
fs.writeFileSync(path.join(repo, 'mixed.js'), mixedRepo.split('\r\n').join('\n'));
inRepo(['add', '--', 'mixed.js']);
fs.writeFileSync(path.join(repo, 'mixed.js'), mixedRepo.split('\r\n').join('\n') + lf(['// drifted']));
const staged2 = cp.spawnSync(process.execPath, [GUARD, '--staged'], { cwd: repo, encoding: 'utf8' });
check('a flatten whose worktree copy has drifted still blocks', staged2.status === 1,
  'exit ' + staged2.status);

// ---------------------------------------------------------------------- Codex apply_patch
// Two agents edit this tree. Codex sends one apply_patch envelope carrying several files instead
// of one call per file, so the same judgements have to survive a different payload shape. The
// endings live on the body lines inside the patch text, which is why it is parsed keeping each
// line's own terminator rather than split on /\r?\n/.
console.log('\nCodex apply_patch is judged the same as an Edit');

const patch = (...sections) => '*** Begin Patch\n' + sections.join('') + '*** End Patch\n';
const update = (file, lines) => `*** Update File: ${file}\n@@\n` + lines.join('');
const runPatch = (command, toolName) =>
  run({ tool_name: toolName || 'apply_patch', tool_input: { command } });

// An untracked file, so --posttool cannot heal it and --pretool has to decide. Same rule the
// Claude payloads above are held to.
const cxCrlf = path.join(tmp, 'codex-crlf.js');
fs.writeFileSync(cxCrlf, crlf(body(50, 'x')));

check('LF line added to a pure CRLF file through apply_patch is denied',
  runPatch(patch(update(cxCrlf, [' // x line 10\r\n', '+// new\n']))) !== null);
check('CRLF line added to a pure CRLF file through apply_patch is allowed',
  runPatch(patch(update(cxCrlf, [' // x line 10\r\n', '+// new\r\n']))) === null);

const cxLf = path.join(tmp, 'codex-lf.js');
fs.writeFileSync(cxLf, lf(body(50, 'x')));
check('CRLF line added to a pure LF file through apply_patch is denied',
  runPatch(patch(update(cxLf, [' // x line 10\n', '+// new\r\n']))) !== null);

// The fan-out is the whole point: one call, several files, and a bad one anywhere stops it.
check('a bad file second in a multi-file patch is still caught',
  runPatch(patch(
    update(cxLf, [' // x line 10\n', '+// fine\n']),
    update(cxCrlf, [' // x line 10\r\n', '+// wrong\n']),
  )) !== null);
check('a multi-file patch where every file is consistent is allowed',
  runPatch(patch(
    update(cxLf, [' // x line 10\n', '+// fine\n']),
    update(cxCrlf, [' // x line 10\r\n', '+// fine\r\n']),
  )) === null);

// Codex registers the event under apply_patch, Edit or Write depending on the matcher, so the
// payload shape has to identify it rather than the name.
check('the same patch under tool_name Edit is recognised',
  runPatch(patch(update(cxCrlf, [' // x line 10\r\n', '+// new\n'])), 'Edit') !== null);
check('the same patch under tool_name Write is recognised',
  runPatch(patch(update(cxCrlf, [' // x line 10\r\n', '+// new\n'])), 'Write') !== null);

check('Add File has no existing endings to preserve',
  runPatch(patch(`*** Add File: ${path.join(tmp, 'codex-added.js')}\n+// brand new\n`)) === null);
check('Delete File has nothing to judge',
  runPatch(patch(`*** Delete File: ${cxCrlf}\n`)) === null);
check('a command that is not a patch at all is ignored',
  runPatch('npm --prefix server test') === null);

// ---------------------------------------------------------------------- apply_patch repair
// The real net, through the other host's payload: every file in the envelope gets repaired, and
// every repair that had something to say is reported. A patch touching six files must not report
// only the first.
console.log('\nPostToolUse repairs every file in an apply_patch');

fs.writeFileSync(path.join(repo, 'mixed.js'), mixedRepo);
fs.writeFileSync(path.join(repo, 'pure.js'), crlf(body(20, 'pure')));
inRepo(['add', '-A']);
inRepo(['commit', '-qm', 'baseline 3', '--allow-empty']);

fs.writeFileSync(path.join(repo, 'mixed.js'), mixedRepo.split('\r\n').join('\n'));
fs.writeFileSync(path.join(repo, 'pure.js'), lf(body(20, 'pure')));

const bothOut = cp.execFileSync(process.execPath, [GUARD, '--posttool'], {
  input: JSON.stringify({
    tool_name: 'apply_patch',
    tool_input: {
      command: patch(
        update(path.join(repo, 'mixed.js'), [' // crlf line 1\r\n']),
        update(path.join(repo, 'pure.js'), [' // pure line 1\r\n']),
      ),
    },
  }),
  encoding: 'utf8',
});
const bothNote = bothOut.trim() === '' ? null : JSON.parse(bothOut).hookSpecificOutput.additionalContext;

check('a flattened mixed file in the envelope is restored byte-exactly',
  fs.readFileSync(path.join(repo, 'mixed.js'), 'utf8') === mixedRepo,
  countEndings(fs.readFileSync(path.join(repo, 'mixed.js'), 'utf8')) + ' (want 60/10)');
check('a flattened pure file in the same envelope is restored too',
  fs.readFileSync(path.join(repo, 'pure.js'), 'utf8') === crlf(body(20, 'pure')),
  countEndings(fs.readFileSync(path.join(repo, 'pure.js'), 'utf8')) + ' (want 20/0)');
check('both repairs are reported, not just the first',
  bothNote !== null && /mixed\.js/.test(bothNote) && /pure\.js/.test(bothNote));

// ---------------------------------------------------------------------- shell writes
// A script writing through a shell fires no file-path hook, which is how a Python rewrite flipped
// a whole tracked file to CRLF on 2026-09-01 with nothing firing. The shell half finds the file by
// mtime and reports it; it does not repair, because a shell command is the documented way to make
// an ending change on purpose.
console.log('\nPostToolUse reports a flatten written from a shell command');

fs.writeFileSync(path.join(repo, 'mixed.js'), mixedRepo);
fs.writeFileSync(path.join(repo, 'pure.js'), crlf(body(20, 'pure')));
inRepo(['add', '-A']);
inRepo(['commit', '-qm', 'baseline 4', '--allow-empty']);

const shell = (command) => {
  const out = cp.execFileSync(process.execPath, [GUARD, '--posttool'], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: command || 'python write.py' } }),
    cwd: repo,
    encoding: 'utf8',
  });
  return out.trim() === '' ? null : JSON.parse(out).hookSpecificOutput.additionalContext;
};

check('a clean tree says nothing after a shell call', shell() === null);

const flippedByScript = crlf(body(20, 'pure'));
fs.writeFileSync(path.join(repo, 'pure.js'), flippedByScript.split('\r\n').join('\n'));
const shellNote = shell();
check('a shell write that flipped a tracked file is reported',
  shellNote !== null && /pure\.js/.test(shellNote || ''));
check('the report names the repair', /restore-eol\.js/.test(shellNote || ''));
check('the report leaves the deliberate path open', /EOL_GUARD=off/.test(shellNote || ''));
check('the file is reported, not repaired',
  fs.readFileSync(path.join(repo, 'pure.js'), 'utf8') !== flippedByScript);

fs.writeFileSync(path.join(repo, 'pure.js'), flippedByScript);
check('a repaired file drops out of the report', shell() === null);

// ---------------------------------------------------------------------- --check by hand
// The mode a person actually types. AGENTS.md, CONTRIBUTING.md, PORTING.md and RELEASING.md all
// tell you to check your endings with it, and until 2026-09-02 handing it more than one file
// silently checked one: the second path was taken as the revision, `git show b.js:a.js` failed,
// a.js was reported as "not in b.js yet (new file)", and b.js was never looked at. A session with
// a thirteen-file diff got one reassuring `ok` having verified nothing.
//
// These cases run the real CLI against the real repository built above, and assert on the exit code
// as well as the output, because a script is entitled to trust it.
console.log('\n--check answers for every file it is given');

fs.writeFileSync(path.join(repo, 'mixed.js'), mixedRepo);
fs.writeFileSync(path.join(repo, 'pure.js'), crlf(body(20, 'pure')));
fs.writeFileSync(path.join(repo, 'plain.js'), lf(body(15, 'plain')));
inRepo(['add', '-A']);
inRepo(['commit', '-qm', 'check baseline']);

function checkCli(...args) {
  const out = cp.spawnSync(process.execPath, [GUARD, '--check', ...args], {
    cwd: repo, encoding: 'utf8',
  });
  return { code: out.status, text: (out.stdout || '') + (out.stderr || '') };
}

const one = checkCli('mixed.js');
check('one clean file is ok, and says both profiles',
  one.code === 0 && /mixed\.js: 60 CRLF \/ 10 LF-only at HEAD/.test(one.text), one.text.trim());

// The regression itself. Both files are clean, so the only way to fail is to not look at one.
const two = checkCli('pure.js', 'plain.js');
check('two clean files both get a verdict',
  two.code === 0 && /pure\.js:/.test(two.text) && /plain\.js:/.test(two.text), two.text.trim());
check('neither is mistaken for a revision',
  !/new file/.test(two.text) && !/not in \w+\.js yet/.test(two.text));
check('and the run totals them', /2 file\(s\) checked against HEAD, 0 failing/.test(two.text));

// A failure among clean files must be found wherever it sits, and must set the exit code.
fs.writeFileSync(path.join(repo, 'mixed.js'), mixedRepo.split('\r\n').join('\n'));
const middle = checkCli('pure.js', 'mixed.js', 'plain.js');
check('a flattened file in the middle is caught, and fails the run',
  middle.code === 1 && /mixed\.js/.test(middle.text) && /FAIL/.test(middle.text));
check('the clean files either side are still reported',
  /pure\.js: .*\n\s+ok/.test(middle.text) && /plain\.js: .*\n\s+ok/.test(middle.text));
check('and the total counts the one failure',
  /3 file\(s\) checked against HEAD, 1 failing/.test(middle.text));
fs.writeFileSync(path.join(repo, 'mixed.js'), mixedRepo);

// The question this rule exists to answer by itself: were those lines deleted, or flattened?
fs.writeFileSync(path.join(repo, 'mixed.js'), crlf(body(30, 'crlf').slice(0, 10)) + lf(body(10, 'lf')) + crlf(body(30, 'more crlf')));
const deletion = checkCli('mixed.js');
check('a deletion of 20 CRLF lines is ok, and says that is what it was',
  deletion.code === 0 && /ok: 20 CRLF and 0 LF-only line\(s\) deleted/.test(deletion.text), deletion.text.trim());
fs.writeFileSync(path.join(repo, 'mixed.js'), mixedRepo.split('\r\n').join('\n'));
const flattening = checkCli('mixed.js');
check('a failed check gives the repair command',
  /fix: node tools\/xeve-port\/restore-eol\.js "mixed\.js"/.test(flattening.text), flattening.text.trim());
check('a flatten of the same file names the surviving lines that flipped',
  flattening.code === 1 && /60 line\(s\) this change did not otherwise touch/.test(flattening.text), flattening.text.trim());
fs.writeFileSync(path.join(repo, 'mixed.js'), mixedRepo);

// Every argument form, including the one PORTING.md documents.
const legacy = checkCli('pure.js', 'HEAD');
check('the documented `--check <file> <rev>` form still works',
  legacy.code === 0 && /at HEAD,/.test(legacy.text) && !/new file/.test(legacy.text),
  legacy.text.trim());

const explicit = checkCli('pure.js', 'plain.js', '--rev', 'HEAD');
check('--rev names a revision for any number of files',
  explicit.code === 0 && /2 file\(s\) checked against HEAD/.test(explicit.text));

// The ambiguity, resolved the safe way round: a file that exists wins over a revision that would
// also resolve. `git show HEAD:HEAD` is not what somebody typing two filenames meant.
fs.writeFileSync(path.join(repo, 'HEAD'), lf(body(4, 'awkwardly named')));
inRepo(['add', '-A']);
inRepo(['commit', '-qm', 'a file named HEAD']);
const awkward = checkCli('pure.js', 'HEAD');
check('a file that exists beats a revision of the same name',
  awkward.code === 0 && /2 file\(s\) checked/.test(awkward.text), awkward.text.trim());
inRepo(['rm', '-q', 'HEAD']);
inRepo(['commit', '-qm', 'take it away']);

const missing = checkCli('pure.js', 'nope.js', 'plain.js');
check('an unreadable path fails loudly instead of becoming a revision',
  missing.code === 1 && /nope\.js: cannot read/.test(missing.text));
check('and does not stop the files after it being checked',
  /plain\.js: .*\n\s+ok/.test(missing.text), missing.text.trim());

// A bare --check used to be a usage error, so a runner that gated a session on it failed every
// time having checked nothing. It now checks what the branch would hand on.
const clean = checkCli();
check('a bare --check on a clean tree with no upstream checks nothing and passes',
  clean.code === 0 && /nothing changed since HEAD\b/.test(clean.text), clean.text.trim());

fs.writeFileSync(path.join(repo, 'mixed.js'), mixedRepo.split('\r\n').join('\n'));
fs.writeFileSync(path.join(repo, 'fresh-bare.js'), lf(body(5, 'fresh')));
fs.writeFileSync(path.join(repo, 'blob.bin'), Buffer.from([0, 1, 2, 10, 13, 10]));
const bare = checkCli();
check('a bare --check finds a flattened tracked file and fails the run',
  bare.code === 1 && /mixed\.js: .*\n\s+FAIL/.test(bare.text), bare.text.trim());
check('and checks an untracked file as a new one',
  /fresh-bare\.js: .*new file\)\n\s+ok/.test(bare.text));
check('and skips a binary file, saying so',
  !/blob\.bin:/.test(bare.text) && /1 binary file\(s\) skipped/.test(bare.text));
fs.writeFileSync(path.join(repo, 'mixed.js'), mixedRepo);
fs.rmSync(path.join(repo, 'blob.bin'));

// Committed work the upstream doesn't have yet counts too.
inRepo(['branch', 'pushed']);
inRepo(['branch', '--set-upstream-to=pushed']);
inRepo(['add', '--', 'fresh-bare.js']);
inRepo(['commit', '-qm', 'not pushed yet']);
const unpushed = checkCli();
check('a bare --check covers commits not yet on the upstream',
  unpushed.code === 0 && /where HEAD left pushed/.test(unpushed.text) &&
    /fresh-bare\.js: .*new file\)\n\s+ok/.test(unpushed.text), unpushed.text.trim());
const sinceRev = checkCli('--rev', 'HEAD');
check('--rev with no file checks what changed since that revision',
  sinceRev.code === 0 && /nothing changed since HEAD\b/.test(sinceRev.text), sinceRev.text.trim());
const badRev = checkCli('--rev', 'no-such-rev');
check('a base that does not resolve is a usage error',
  badRev.code === 2 && /cannot list the files changed since no-such-rev/.test(badRev.text), badRev.text.trim());
inRepo(['branch', '--unset-upstream']);
const danglingRev = checkCli('pure.js', '--rev');
check('--rev with nothing after it is a usage error',
  danglingRev.code === 2 && /--rev needs a revision/.test(danglingRev.text));

// ---------------------------------------------------------------------- hook coverage
// A matcher that omits a tool is a hook that never runs, and nothing reports a hook that never ran.
// Serena's replace_in_files was missing from both configs and silently flattened 16 CRLF lines.
console.log('\nBoth hook configs send the new tools to --posttool');

const configMatchers = (file, event) => {
  const config = JSON.parse(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'));
  return (config.hooks[event] || [])
    .filter((entry) => entry.hooks.some((h) => /eol-guard\.js/.test(h.command)))
    .map((entry) => new RegExp(entry.matcher));
};
for (const file of ['.claude/settings.json', '.codex/hooks.json']) {
  const post = configMatchers(file, 'PostToolUse');
  for (const tool of ['mcp__serena__replace_in_files', 'mcp__serena__activate_project']) {
    check(`${file} runs --posttool after ${tool}`, post.some((re) => re.test(tool)));
  }
}

// ---------------------------------------------------------------------- Serena replace_in_files
// replace_in_files names no file: it takes a needle, a replacement and an optional scope, which may
// be a directory or nothing at all. So the files it changed are found the way a shell write's are,
// by mtime against the shell stamp -- and then healed, not reported, because unlike a shell
// command it is never the deliberate way to change an ending.
console.log('\nPostToolUse heals what Serena replace_in_files flattened');

const hook = (mode, payload, cwd) => {
  const out = cp.execFileSync(process.execPath, [GUARD, mode], {
    input: JSON.stringify(payload), cwd: cwd || repo, encoding: 'utf8',
  });
  return out.trim() === '' ? null : JSON.parse(out).hookSpecificOutput.additionalContext;
};
const rif = (input, extra) => hook('--posttool', Object.assign({
  tool_name: 'mcp__serena__replace_in_files',
  cwd: repo,
  tool_input: Object.assign({ needle: 'line', repl: 'line', mode: 'literal' }, input),
}, extra));

const subText = crlf(body(12, 'sub crlf')) + lf(body(4, 'sub lf'));
const flat = (text) => text.split('\r\n').join('\n');
const innerFile = path.join(repo, 'sub', 'inner.js');
const mixedFile = path.join(repo, 'mixed.js');
const pureFile = path.join(repo, 'pure.js');
fs.mkdirSync(path.join(repo, 'sub'), { recursive: true });
fs.writeFileSync(mixedFile, mixedRepo);
fs.writeFileSync(pureFile, crlf(body(20, 'pure')));
fs.writeFileSync(innerFile, subText);
inRepo(['add', '-A']);
inRepo(['commit', '-qm', 'replace_in_files baseline']);
shell(); // puts the stamp after the baseline, as any session's first shell call would

fs.writeFileSync(mixedFile, flat(mixedRepo).replace('// crlf line 3\n', '// crlf line 3 renamed\n'));
fs.writeFileSync(innerFile, flat(subText));
const rifNote = rif({ relative_path: '' });
const mixedAfterRif = fs.readFileSync(mixedFile, 'utf8');
check('a whole-tree replace_in_files has every file it flattened healed',
  countEndings(mixedAfterRif) === '60/10' && fs.readFileSync(innerFile, 'utf8') === subText,
  `mixed.js ${countEndings(mixedAfterRif)} (want 60/10), sub/inner.js ` +
  `${countEndings(fs.readFileSync(innerFile, 'utf8'))} (want 12/4)`);
check('and the replacement itself survives', mixedAfterRif.includes('// crlf line 3 renamed\r\n'));
check('both repairs are reported',
  rifNote !== null && /mixed\.js/.test(rifNote || '') && /sub\/inner\.js/.test(rifNote || ''), rifNote);
fs.writeFileSync(mixedFile, mixedRepo);

fs.writeFileSync(mixedFile, flat(mixedRepo));
fs.writeFileSync(innerFile, flat(subText));
rif({ relative_path: 'sub' });
check('a replace_in_files scoped to a directory heals inside it',
  fs.readFileSync(innerFile, 'utf8') === subText);
check('and leaves files outside its scope to their own hooks',
  fs.readFileSync(mixedFile, 'utf8') === flat(mixedRepo));
fs.writeFileSync(mixedFile, mixedRepo);

fs.writeFileSync(innerFile, flat(subText));
rif({ relative_path: 'sub/inner.js' });
check('a replace_in_files scoped to one file heals that file',
  fs.readFileSync(innerFile, 'utf8') === subText);

fs.writeFileSync(innerFile, flat(subText));
check('a dry run changes nothing and says nothing',
  rif({ relative_path: '', dry_run: true }) === null && fs.readFileSync(innerFile, 'utf8') === flat(subText));
fs.writeFileSync(innerFile, subText);

// The escape hatch: an ending change made from a shell command is deliberate, is reported once by
// the shell half, and must not be undone by the next replace_in_files anywhere in the tree.
fs.writeFileSync(pureFile, lf(body(20, 'pure')));
check('a deliberate conversion from a shell command is reported', /pure\.js/.test(shell() || ''));
fs.writeFileSync(innerFile, flat(subText));
rif({ relative_path: '' });
check('a later whole-tree replace_in_files does not undo it',
  fs.readFileSync(pureFile, 'utf8') === lf(body(20, 'pure')) &&
  fs.readFileSync(innerFile, 'utf8') === subText);
fs.writeFileSync(pureFile, crlf(body(20, 'pure')));
shell();

// An untracked file has no HEAD to heal against, so it is reported the way a shell write is.
const untrackedRif = path.join(repo, 'sub', 'fresh.js');
const untrackedText = crlf(['// fresh crlf']) + lf(['// fresh lf']);
fs.writeFileSync(untrackedRif, untrackedText);
const untrackedNote = rif({ relative_path: 'sub' });
check('an untracked file it left mixed is reported, not repaired',
  /sub\/fresh\.js/.test(untrackedNote || '') && fs.readFileSync(untrackedRif, 'utf8') === untrackedText,
  untrackedNote);
fs.rmSync(untrackedRif);

// ---------------------------------------------------------------------- Serena's active project
// Serena resolves relative_path against the project it has active, which a session can switch to
// another worktree. Both trees hold the same paths, so healing against the session's cwd heals the
// wrong file -- the right one keeps its flatten and the wrong one is "repaired" against HEAD.
console.log('\nSerena edits are healed in the project Serena activated');

const repo2 = path.join(tmp, 'repo2');
fs.mkdirSync(repo2, { recursive: true });
const inRepo2 = (args) => cp.execFileSync('git', args, { cwd: repo2, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
inRepo2(['init', '-q']);
inRepo2(['config', 'core.autocrlf', 'false']);
inRepo2(['config', 'user.email', 'test@example.com']);
inRepo2(['config', 'user.name', 'test']);
fs.writeFileSync(path.join(repo2, 'mixed.js'), mixedRepo);
inRepo2(['add', '-A']);
inRepo2(['commit', '-qm', 'second tree']);
const mixed2 = path.join(repo2, 'mixed.js');

const sessionA = `eol-guard-test-${process.pid}-a`;
const sessionB = `eol-guard-test-${process.pid}-b`;
const activate = (session, project, response) => hook('--posttool', {
  tool_name: 'mcp__serena__activate_project', session_id: session, cwd: repo,
  tool_input: { project }, tool_response: response,
});
const serenaEdit = (session, relativePath) => hook('--posttool', {
  tool_name: 'mcp__serena__replace_content', session_id: session, cwd: repo,
  tool_input: { relative_path: relativePath, needle: 'x', repl: 'y', mode: 'literal' },
});
const flattenBoth = () => {
  fs.writeFileSync(mixedFile, flat(mixedRepo));
  fs.writeFileSync(mixed2, flat(mixedRepo));
};
const restoreBoth = () => {
  fs.writeFileSync(mixedFile, mixedRepo);
  fs.writeFileSync(mixed2, mixedRepo);
};

activate(sessionA, repo2, [{ type: 'text', text: `The project with name 'repo2' at ${repo2} is activated.\n` }]);
flattenBoth();
serenaEdit(sessionA, 'mixed.js');
check('after activate_project on another tree, a relative Serena edit heals that tree',
  fs.readFileSync(mixed2, 'utf8') === mixedRepo, countEndings(fs.readFileSync(mixed2, 'utf8')) + ' (want 60/10)');
check('and does not touch the same path in the session\'s own tree',
  fs.readFileSync(mixedFile, 'utf8') === flat(mixedRepo));
restoreBoth();

flattenBoth();
serenaEdit(sessionB, 'mixed.js');
check('another session is not steered by that activation',
  fs.readFileSync(mixedFile, 'utf8') === mixedRepo && fs.readFileSync(mixed2, 'utf8') === flat(mixedRepo));
restoreBoth();

fs.writeFileSync(mixed2, flat(mixedRepo));
hook('--posttool', {
  tool_name: 'mcp__serena__replace_in_files', session_id: sessionA, cwd: repo,
  tool_input: { needle: 'x', repl: 'y', mode: 'literal', relative_path: '' },
});
check('replace_in_files follows the activated project too', fs.readFileSync(mixed2, 'utf8') === mixedRepo);
restoreBoth();

flattenBoth();
serenaEdit(sessionA, mixedFile);
check('an absolute path is used as given', fs.readFileSync(mixedFile, 'utf8') === mixedRepo &&
  fs.readFileSync(mixed2, 'utf8') === flat(mixedRepo));
restoreBoth();

// A registered name is resolved from what Serena says it activated, never guessed from the name.
activate(sessionA, 'dev', `The project with name 'dev' at ${repo} is activated.\nFile encoding: utf-8.\n`);
activate(sessionA, 'repo2', JSON.stringify([{ type: 'text',
  text: `The project with name 'repo2' at ${repo2} is activated.\nFile encoding: utf-8.\n` }]));
flattenBoth();
serenaEdit(sessionA, 'mixed.js');
check('a project activated by name is located from Serena\'s own reply',
  fs.readFileSync(mixed2, 'utf8') === mixedRepo && fs.readFileSync(mixedFile, 'utf8') === flat(mixedRepo));
restoreBoth();

// A failed activation leaves Serena where it was, so the record stays too.
activate(sessionA, 'nonesuch', "Error executing tool: Project 'nonesuch' not found: Not a valid project name or directory.");
flattenBoth();
serenaEdit(sessionA, 'mixed.js');
check('a failed activation keeps the project Serena still has',
  fs.readFileSync(mixed2, 'utf8') === mixedRepo && fs.readFileSync(mixedFile, 'utf8') === flat(mixedRepo));
restoreBoth();

activate(sessionA, repo2, `The project with name 'repo2' at ${repo2} is activated.\n`);
activate(sessionA, 'somewhere', null);
flattenBoth();
serenaEdit(sessionA, 'mixed.js');
check('a name that cannot be located drops the record rather than keeping a stale one',
  fs.readFileSync(mixedFile, 'utf8') === mixedRepo && fs.readFileSync(mixed2, 'utf8') === flat(mixedRepo));
restoreBoth();

// A resumed session starts a fresh Serena, whose active project is not the one recorded before.
activate(sessionA, repo2, `The project with name 'repo2' at ${repo2} is activated.\n`);
cp.execFileSync(process.execPath, [GUARD, '--session-start'], {
  input: JSON.stringify({ hook_event_name: 'SessionStart', source: 'resume', session_id: sessionA, cwd: repo }),
  encoding: 'utf8',
});
flattenBoth();
serenaEdit(sessionA, 'mixed.js');
check('resuming a session forgets the project it had activated',
  fs.readFileSync(mixedFile, 'utf8') === mixedRepo && fs.readFileSync(mixed2, 'utf8') === flat(mixedRepo));
restoreBoth();
for (const session of [sessionA, sessionB]) {
  cp.execFileSync(process.execPath, [GUARD, '--session-start'], {
    input: JSON.stringify({ source: 'startup', session_id: session }), encoding: 'utf8',
  });
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail === 0 ? 0 : 1);
