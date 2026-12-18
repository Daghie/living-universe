#!/usr/bin/env node
'use strict';
// Heal edits that change a file's line endings on lines the edit was not supposed to touch, and
// refuse only the ones that cannot be healed.
//
// Line endings are load-bearing in this workspace and mixed within single files. The port lost
// this twice: gameStore/index.js had all 912 of its LF lines flattened to CRLF, sqliteStore.js all
// 559 of its CRLF ones, turning a 38-line change into a 1,135-line diff, in 21 of 66 files. See
// docs/LINE-ENDINGS.md.
//
// Neither a `git diff` on line content nor `grep -c $'\r$'` sees it: a CRLF line carries its CR
// into the diff text, so an EOL flip reads as an ordinary removal plus addition, and MSYS grep
// opens files in text mode. This counts bytes.
//
// Six modes:
//   --pretool                 Claude Code PreToolUse hook. Reads the hook payload on stdin,
//                             prints a permission decision on stdout. Denies before the write —
//                             but only for files --posttool cannot heal afterwards (anything git
//                             does not hold at HEAD). Tracked files pass through untouched; the
//                             repair below is what protects them, so the agent never retries.
//   --posttool                Claude Code PostToolUse hook, and the real net: the writer flattens
//                             a mixed file on save whatever the payload said, so --pretool cannot
//                             see it coming. Repairs any tracked file, mixed or pure, against
//                             HEAD afterwards, keeping the edit. After a shell call it has no
//                             file path to work from, so it reports — on every tracked file the
//                             command touched — rather than repairing. After Serena's
//                             replace_in_files, which names no file either, it finds the files
//                             the same way and repairs them.
//   --session-start           SessionStart hook. Forgets the Serena project this session had
//                             activated, because a resumed session starts a fresh Serena.
//   --staged                 git pre-commit. Checks every staged file against HEAD, repairs and
//                             restages what it can, blocks only what it cannot.
//   --check <file>...         Any number of files, by hand, one verdict each. `--rev <rev>`
//                             compares against something other than HEAD. Exits 1 if any file
//                             fails, so it works in a script as well as by eye. With no file,
//                             every file the branch has changed since it left its upstream,
//                             committed or not, plus untracked ones.
//   --sweep [<minLines>]      Every tracked file that is mixed, most fragile first. minLines
//                             defaults to 0, i.e. all of them.
//
// Self-contained (node builtins only) so a copy in any repo's .git/hooks works on that repo.
// Set EOL_GUARD=off to disable.

const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const CR = String.fromCharCode(13);
const LF = String.fromCharCode(10);
const NUL = String.fromCharCode(0);
const REPAIR = 'tools/xeve-port/restore-eol.js';

// Generated trees. CLAUDE.md: never treat them as source.
const SKIP = /(^|[\\/])(\.git|node_modules|_local|target|logs|certs|backups)([\\/]|$)/i;

// ---------------------------------------------------------------------------- counting

// Every line terminator in `text`, by kind. A lone CR is not a terminator anywhere in this stack.
function profile(text) {
  let crlf = 0;
  let lf = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== LF) continue;
    if (i > 0 && text[i - 1] === CR) crlf += 1;
    else lf += 1;
  }
  return { crlf, lf, total: crlf + lf };
}

const describe = (p) => `${p.crlf} CRLF / ${p.lf} LF-only`;

// ---------------------------------------------------------------------------- the rules

// Rule 1, purity. A file with no LF-only lines must not gain one, and vice versa. Exact, so it
// never misfires, and it covers most of the tree: server/index.js is 370 CRLF and 0 LF, and every
// doc under docs/ is pure LF.
function judgePurity(before, after) {
  if (before.total === 0) return null;
  if (before.lf === 0 && after.lf > 0) {
    return `the file is pure CRLF (${before.crlf} lines) and the result introduces ` +
      `${after.lf} LF-only line(s)`;
  }
  if (before.crlf === 0 && after.crlf > 0) {
    return `the file is pure LF (${before.lf} lines) and the result introduces ` +
      `${after.crlf} CRLF line(s)`;
  }
  return null;
}

const isMixed = (p) => p.crlf > 0 && p.lf > 0;

// Rule 2, untouched lines keep their endings. Only for genuinely mixed files, and only meaningful
// on whole files: both sides of a flattened mixed file are dominant-LF, so comparing dominant
// conventions cannot see it.
//
// This used to compare per-convention COUNTS against HEAD, with a 15% tolerance at commit time for
// the fall a real deletion causes. That could not tell a deletion from a flatten: a commit that
// deleted 217 CRLF lines from a mixed file failed identically to one that flattened them, and the
// only way to know which was to diff HEAD's LF-only lines against the tree by hand. So the guard
// now does that diff itself. `alignEndings` pairs each surviving line with the line it came from
// and counts the pairs whose terminator changed; a deletion produces no such pair, a flatten
// produces one per minority line. Zero is the threshold, because a line the change did not touch
// has no business changing its ending — that is the whole rule, and it needs no tolerance.
//
// Check BOTH directions, not just the minority. PORTING.md frames this as a minority-line count
// because that is what the dominant comparison misses, but the flatten can go either way: a
// 400-CRLF / 120-LF file rewritten as pure LF takes CRLF to zero while the minority count RISES to
// 520. Guarding the minority alone passes that cleanly, which is how the first version of this
// check failed its own test.
//
// `tolerance` survives for the one case alignment cannot answer: a rewrite so large the diff blows
// its budget. There the old count rule stands in, strict at edit time and 15% at commit time.
function judgeCounts(before, after, tolerance) {
  if (!isMixed(before)) return null;
  for (const kind of ['crlf', 'lf']) {
    const was = before[kind];
    const now = after[kind];
    const floor = tolerance ? Math.ceil(was * 0.85) : was;
    if (now === 0 || now < floor) {
      return `the file is mixed (${describe(before)}) and the result drops its ` +
        `${kind === 'crlf' ? 'CRLF' : 'LF-only'} lines from ${was} to ${now}` +
        ' (the change is too large to align line by line, so this is the count rule)';
    }
  }
  return null;
}

function judgeAlignment(before, alignment) {
  const flipped = alignment.flipped.crlf + alignment.flipped.lf;
  if (flipped === 0) return null;
  return `the file is mixed (${describe(before)}) and ${flipped} line(s) this change did not ` +
    `otherwise touch had their endings rewritten (${alignment.flipped.crlf} CRLF to LF, ` +
    `${alignment.flipped.lf} LF to CRLF)`;
}

// Whole-file comparison: both rules.
function judgeFile(beforeText, afterText, tolerance) {
  const before = profile(beforeText);
  const after = profile(afterText);
  const purity = judgePurity(before, after);
  if (purity) return purity;
  if (!isMixed(before)) return null;
  const alignment = alignEndings(beforeText, afterText);
  if (alignment === null) return judgeCounts(before, after, tolerance);
  return judgeAlignment(before, alignment);
}

// ---------------------------------------------------------------------------- alignment

// Split keeping each line's own terminator, as restore-eol.js does. `eol` is 'crlf', 'lf', or ''
// for an unterminated last line.
function splitLines(text) {
  const lines = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== LF) continue;
    const crlf = i > start && text[i - 1] === CR;
    lines.push({ text: text.slice(start, crlf ? i - 1 : i), eol: crlf ? 'crlf' : 'lf' });
    start = i + 1;
  }
  if (start < text.length) lines.push({ text: text.slice(start), eol: '' });
  return lines;
}

// Myers' O((N+M)D) diff on two arrays of strings, returning the matched pairs [i, j] in order, or
// null once the edit distance passes `maxD`. Only the matches are wanted — which lines of `b`
// are the same line as which lines of `a` — so the edit script itself is never built.
function myers(a, b, maxD) {
  const n = a.length;
  const m = b.length;
  if (n === 0 || m === 0) return [];
  const max = n + m;
  const at = (k) => k + max + 1;
  const v = new Int32Array(2 * max + 3);
  v[at(1)] = 0;
  const trace = [];
  let found = -1;
  for (let d = 0; d <= max && d <= maxD && found < 0; d++) {
    trace.push(v.slice(at(-d - 1), at(d + 1) + 1));
    for (let k = -d; k <= d; k += 2) {
      let x = (k === -d || (k !== d && v[at(k - 1)] < v[at(k + 1)])) ? v[at(k + 1)] : v[at(k - 1)] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x += 1; y += 1; }
      v[at(k)] = x;
      if (x >= n && y >= m) { found = d; break; }
    }
  }
  if (found < 0) return null;

  const pairs = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const snapshot = trace[d];
    const base = -d - 1;
    const k = x - y;
    const prevK = (k === -d || (k !== d && snapshot[k - 1 - base] < snapshot[k + 1 - base]))
      ? k + 1 : k - 1;
    const prevX = snapshot[prevK - base];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) { x -= 1; y -= 1; pairs.push([x, y]); }
    x = prevX;
    y = prevY;
  }
  while (x > 0 && y > 0) { x -= 1; y -= 1; pairs.push([x, y]); }
  return pairs.reverse();
}

// Myers on one stretch of lines under a work budget scaled to its size, after trimming what both sides
// share at the ends. Returns pairs [i, j] relative to the stretch, or null when the budget is blown.
function alignStretch(beforeTexts, afterTexts) {
  const pairs = [];
  let lo = 0;
  while (lo < beforeTexts.length && lo < afterTexts.length && beforeTexts[lo] === afterTexts[lo]) {
    pairs.push([lo, lo]);
    lo += 1;
  }
  let bHi = beforeTexts.length;
  let aHi = afterTexts.length;
  while (bHi > lo && aHi > lo && beforeTexts[bHi - 1] === afterTexts[aHi - 1]) {
    bHi -= 1;
    aHi -= 1;
  }
  const middleSize = (bHi - lo) + (aHi - lo);
  const maxD = Math.max(50, Math.min(2000, Math.floor(5e7 / (middleSize + 1))));
  const middle = myers(beforeTexts.slice(lo, bHi), afterTexts.slice(lo, aHi), maxD);
  if (middle === null) return null;
  for (const [b, a] of middle) pairs.push([b + lo, a + lo]);
  for (let b = bHi, a = aHi; b < beforeTexts.length; b += 1, a += 1) pairs.push([b, a]);
  return pairs;
}

// Lines that occur exactly once on each side, as pairs [i, j] that keep their order on both sides
// (the longest such chain). A big extraction or a big move leaves thousands of these untouched lines
// between the hole and the edges; they are known pairs, so the work left is the gaps between them.
function uniqueAnchors(beforeTexts, afterTexts) {
  const inAfter = new Map();
  for (let j = 0; j < afterTexts.length; j += 1) {
    inAfter.set(afterTexts[j], inAfter.has(afterTexts[j]) ? -1 : j);
  }
  const seenBefore = new Map();
  for (let i = 0; i < beforeTexts.length; i += 1) seenBefore.set(beforeTexts[i], seenBefore.has(beforeTexts[i]) ? -1 : i);
  const candidates = [];
  for (let i = 0; i < beforeTexts.length; i += 1) {
    if (seenBefore.get(beforeTexts[i]) !== i) continue;
    const j = inAfter.get(beforeTexts[i]);
    if (j !== undefined && j >= 0) candidates.push([i, j]);
  }
  // Longest increasing subsequence on j (candidates are already ordered by i), patience style.
  const tails = [];
  const tailAt = [];
  const previous = new Int32Array(candidates.length).fill(-1);
  for (let k = 0; k < candidates.length; k += 1) {
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (candidates[tails[mid]][1] < candidates[k][1]) low = mid + 1;
      else high = mid;
    }
    if (low > 0) previous[k] = tails[low - 1];
    tails[low] = k;
    tailAt[low] = k;
  }
  const chain = [];
  for (let k = tails.length ? tails[tails.length - 1] : -1; k >= 0; k = previous[k]) chain.push(candidates[k]);
  return chain.reverse();
}

// Which line of `after` is which line of `before`, by content. Common prefix and suffix first —
// for a flatten that is the whole file, for a deletion everything but the hole — then Myers on
// whatever is left. When Myers blows its budget (a block of thousands of lines removed or moved: the
// edit distance is the block's size), the lines unique to both sides anchor the alignment and Myers
// runs again only on the gaps between anchors, where a removed block is a gap with nothing opposite
// it. Returns null when even a gap blows its budget, which caps the work at roughly 5e7 line
// comparisons per stretch so a total rewrite of space/runtime.js (55,000 lines) cannot hang a hook.
function alignLines(before, after) {
  const beforeTexts = before.map((l) => l.text);
  const afterTexts = after.map((l) => l.text);
  const direct = alignStretch(beforeTexts, afterTexts);
  if (direct !== null) return direct;
  const anchors = uniqueAnchors(beforeTexts, afterTexts);
  if (anchors.length === 0) return null;
  const pairs = [];
  let b0 = 0;
  let a0 = 0;
  for (const [bi, aj] of [...anchors, [beforeTexts.length, afterTexts.length]]) {
    const gap = alignStretch(beforeTexts.slice(b0, bi), afterTexts.slice(a0, aj));
    if (gap === null) return null;
    for (const [b, a] of gap) pairs.push([b + b0, a + a0]);
    if (bi < beforeTexts.length) pairs.push([bi, aj]);
    b0 = bi + 1;
    a0 = aj + 1;
  }
  return pairs;
}

// The ending story of a change, line by line. `flipped` counts surviving lines whose terminator
// changed, by their ORIGINAL kind (flipped.crlf = CRLF lines that are now LF); `removed` counts
// the lines of `before` that have no counterpart, by kind. A deletion is all `removed` and no
// `flipped`; a flatten is the reverse. Null when the change is too large to align.
function alignEndings(beforeText, afterText) {
  const before = splitLines(beforeText);
  const after = splitLines(afterText);
  const pairs = alignLines(before, after);
  if (pairs === null) return null;
  const flipped = { crlf: 0, lf: 0 };
  const survived = new Uint8Array(before.length);
  for (const [b, a] of pairs) {
    survived[b] = 1;
    const was = before[b].eol;
    const now = after[a].eol;
    if (was !== '' && now !== '' && was !== now) flipped[was] += 1;
  }
  const removed = { crlf: 0, lf: 0 };
  for (let b = 0; b < before.length; b++) {
    if (!survived[b] && before[b].eol !== '') removed[before[b].eol] += 1;
  }
  return { flipped, removed, matched: pairs.length };
}

// Rule 3, local convention. For a targeted edit to a mixed file the whole-file count says nothing
// useful, because the edit is allowed to delete lines. What matters is that the inserted text
// matches the convention where it lands. `oldString` carries that convention when it spans lines;
// when it sits inside one line, the terminator of that line does.
function judgeRegion(fileText, oldString, newString) {
  const removed = profile(oldString);
  const added = profile(newString);
  if (added.total === 0) return null;

  let local;
  if (removed.total > 0) {
    if (isMixed(removed)) {
      // The replaced region is itself mixed. There is no single right convention, so fall back to
      // not losing the minority kind outright.
      const minorityIsCrlf = removed.crlf <= removed.lf;
      const kind = minorityIsCrlf ? 'CRLF' : 'LF-only';
      const gone = minorityIsCrlf ? added.crlf === 0 : added.lf === 0;
      return gone
        ? `the replaced region is mixed (${describe(removed)}) and the new text has no ` +
          `${kind} line endings at all`
        : null;
    }
    local = removed.crlf > 0 ? 'crlf' : 'lf';
  } else {
    // Single-line edit. Take the convention from the line the match sits on.
    const at = fileText.indexOf(oldString);
    if (at < 0) return null; // the tool will report the failed match itself
    const nl = fileText.indexOf(LF, at);
    if (nl < 0) return null; // last line, unterminated
    local = nl > 0 && fileText[nl - 1] === CR ? 'crlf' : 'lf';
  }

  const wrong = local === 'crlf' ? added.lf : added.crlf;
  if (wrong > 0) {
    return `the edit lands in a ${local === 'crlf' ? 'CRLF' : 'LF-only'} region of a mixed file ` +
      `and the new text has ${wrong} line ending(s) of the other kind`;
  }
  return null;
}

// Rule 4, the mismatched anchor. An `old_string` that does not match the file byte-for-byte, but
// does match once CRLF and LF are treated alike, is the one payload shape guaranteed to flatten a
// mixed file — and until 2026-08-28 it was the one shape this guard waved through, because
// `applyEdit` returned null and the caller read that as "no match, the tool will say so".
//
// It is not a failed match. The editor falls back to a newline-insensitive match, succeeds, and
// writes the whole file back in a single convention. Measured on a 20-line file, 15 CRLF / 5 LF: a
// one-line insertion whose old_string used bare LF came back 21 CRLF / 0 LF. That is the
// server/index.js failure — 316/55 to 375/0 from a four-line Edit — and no rule above can see it,
// because the text the guard was handed never lands in the file.
//
// Mixed files only. The same mismatch on a pure file is harmless: the editor restores the file's own
// convention, so a pure CRLF file edited with an LF anchor stays pure CRLF (measured). Denying those
// would cost a retry on most edits in the tree and buy nothing.
function judgeAnchor(fileText, oldString) {
  if (!isMixed(profile(fileText))) return null;
  const wanted = profile(oldString);
  if (wanted.total === 0) return null; // single-line anchor: a miss really is a miss
  if (fileText.indexOf(oldString) >= 0) return null;
  const flatten = (t) => t.split(CR + LF).join(LF);
  if (flatten(fileText).indexOf(flatten(oldString)) < 0) return null; // genuinely not in the file
  return `old_string spans ${wanted.total} line(s) and matches the file only when line endings ` +
    `are ignored (it carries ${describe(wanted)}), so the editor will fall back to a ` +
    `newline-insensitive match and rewrite every line of this mixed file in one convention`;
}

// ---------------------------------------------------------------------------- shared helpers

const looksBinary = (text) => text.indexOf(NUL) >= 0;

function readIfChecked(file) {
  if (SKIP.test(file)) return null;
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (error) { return null; }
  if (looksBinary(text) || profile(text).total === 0) return null;
  return text;
}

function applyEdit(text, oldString, newString, replaceAll) {
  if (replaceAll) return text.split(oldString).join(newString);
  const at = text.indexOf(oldString);
  return at < 0 ? null : text.slice(0, at) + newString + text.slice(at + oldString.length);
}

// Can --posttool put this file right after the write? Yes when git holds a text version of it at
// HEAD: restore-eol.js realigns against that, byte-exact, keeping the edit. If so, --pretool has
// no business denying anything — the agent sends its edit once and the endings take care of
// themselves. Called only when a rule has already fired, so the git spawns are rare.
function healable(file) {
  try {
    const top = git(['rev-parse', '--show-toplevel'], { cwd: path.dirname(path.resolve(file)) }).trim();
    const rel = path.relative(top, path.resolve(file)).split(path.sep).join('/');
    if (SKIP.test(rel)) return false;
    return !looksBinary(git(['show', 'HEAD:' + rel], { cwd: top }));
  } catch (error) { return false; }
}

// ---------------------------------------------------------------------------- payload adapters

// Two agents edit this tree and they describe an edit differently.
//
// Claude Code sends one file per call: {tool_name: "Edit", tool_input: {file_path, old_string,
// new_string}}. Codex sends apply_patch, whose tool_input carries a whole patch envelope as a
// single `command` string and can touch several files in one call — so one hook invocation has to
// fan out to several judgements. Codex registers the same event under apply_patch, Edit or Write
// depending on the matcher, so the shape of the payload is what identifies it, not the name.
//
// Everything below this line works on the normalised shape, which is Claude's. The judging rules
// are the expensive part to get right and they stay host-agnostic.
const PATCH_FILE = /^\*\*\* (Add|Update|Delete) File: (.+?)\s*$/;
const PATCH_MARKER = /\*\*\* (?:Begin Patch|Add File:|Update File:|Delete File:)/;

// Split keeping each line's own terminator. Splitting on /\r?\n/ would throw away the one signal
// this whole file exists to read: whether the agent sent CRLF into a CRLF region or flattened it.
function parseApplyPatch(command) {
  if (typeof command !== 'string' || command === '') return [];
  const files = [];
  let current = null;
  let oldText = '';
  let newText = '';

  const endHunk = () => {
    if (current && (oldText !== '' || newText !== '')) {
      if (current.mode === 'add') current.content += newText;
      else current.edits.push({ old_string: oldText, new_string: newText });
    }
    oldText = '';
    newText = '';
  };

  for (const piece of command.split(/(?<=\n)/)) {
    const line = piece.replace(/\r?\n$/, '');
    const terminator = piece.slice(line.length);
    const header = PATCH_FILE.exec(line);

    if (header) {
      endHunk();
      const mode = header[1].toLowerCase();
      current = { path: header[2], mode, edits: [], content: '' };
      files.push(current);
      continue;
    }
    if (/^\*\*\* (Begin|End) Patch\s*$/.test(line)) {
      endHunk();
      if (line.includes('End')) current = null;
      continue;
    }
    if (!current) continue;
    // A hunk header ends the previous hunk. Its own text is not file content.
    if (line.startsWith('@@')) { endHunk(); continue; }

    const body = line.slice(1) + terminator;
    if (line[0] === '+') newText += body;
    else if (line[0] === '-') oldText += body;
    else if (line[0] === ' ') { oldText += body; newText += body; }
  }
  endHunk();
  return files;
}

// ---------------------------------------------------------------------------- Serena's project

// Serena resolves every relative_path against the project it has active, and activate_project can
// point that at another worktree mid-session. Every worktree holds the same paths, so resolving
// against the session's cwd heals the wrong file: the edited one keeps its flatten, and one nobody
// touched is "repaired" against its own HEAD. So --posttool records where each activation landed,
// per session and per MCP server, and normalize() resolves relative paths against that.
//
// The record lives under the OS temp directory, never in a tree, so nothing can commit it. It is
// keyed by session_id, so no other session reads it, and a payload without one records nothing.
// A resumed session starts a fresh Serena, so --session-start forgets it (runSessionStart).
const PROJECT_STATE_DIR = path.join(os.tmpdir(), 'eol-guard-serena');
const PROJECT_STATE_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const MCP_SERVER = /^mcp__(.+?)__/;
const ACTIVATE = /^mcp__(.+?)__activate_project$/;

function projectStateFile(sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return null;
  return path.join(PROJECT_STATE_DIR, sessionId.replace(/[^A-Za-z0-9_.-]/g, '_') + '.json');
}

// { <server>: <project root> } for one session, or {} when it has recorded nothing.
function readProjectState(sessionId) {
  const file = projectStateFile(sessionId);
  if (!file) return {};
  try {
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    return state && state.session === sessionId && state.servers ? state.servers : {};
  } catch (error) { return {}; }
}

function writeProjectState(sessionId, servers) {
  const file = projectStateFile(sessionId);
  if (!file) return;
  try {
    if (Object.keys(servers).length === 0) { fs.rmSync(file, { force: true }); return; }
    fs.mkdirSync(PROJECT_STATE_DIR, { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ session: sessionId, servers }));
    // A session that ends without resuming never clears its record; age it out here instead.
    for (const entry of fs.readdirSync(PROJECT_STATE_DIR)) {
      const other = path.join(PROJECT_STATE_DIR, entry);
      try {
        if (Date.now() - fs.statSync(other).mtimeMs > PROJECT_STATE_TTL_MS) fs.rmSync(other, { force: true });
      } catch (error) { /* another hook got there first */ }
    }
  } catch (error) { /* no record means the cwd fallback, which is the old behaviour */ }
}

// The directory this MCP call's relative paths are relative to.
function mcpProjectRoot(payload) {
  const server = MCP_SERVER.exec(String(payload.tool_name || ''));
  const recorded = server ? readProjectState(payload.session_id)[server[1]] : null;
  return typeof recorded === 'string' && recorded !== '' ? recorded : (payload.cwd || process.cwd());
}

// Every string in a tool response, whatever shape the host wrapped it in: a bare string, MCP
// content blocks, or either of those JSON-encoded.
function responseText(value) {
  if (typeof value === 'string') {
    if (/^\s*[[{"]/.test(value)) {
      try { return responseText(JSON.parse(value)); } catch (error) { /* plain text after all */ }
    }
    return value;
  }
  if (Array.isArray(value)) return value.map(responseText).join('\n');
  if (value && typeof value === 'object') return Object.values(value).map(responseText).join('\n');
  return '';
}

// Where an activation landed. Serena's reply names the root in both of its activation messages
// ("The project with name 'x' at <root> is activated." and "Created and activated a new project
// with name 'x' at <root>."), and that is the only reliable answer for a registered name: names
// are not unique -- "dev" is registered at C:\LU\dev and at C:\LU\dev. Failing that, an absolute
// path to a directory is its own answer. Anything else is unknown and the record is dropped: the
// cwd fallback is wrong only sometimes, a record from the previous activation always.
function recordActivation(payload) {
  const server = ACTIVATE.exec(String(payload.tool_name || ''))[1];
  const input = payload.tool_input || {};
  const text = responseText(payload.tool_response);
  const said = /project with name '[^'\r\n]*' at (.+?)(?: is activated)?\.(?=\s|$)/.exec(text);

  let root = said ? said[1].trim() : null;
  if (!root && /\bnot found\b|^\s*error\b/i.test(text)) return; // it failed; Serena kept its project
  if (!root && typeof input.project === 'string' && path.isAbsolute(input.project)) root = input.project;
  try {
    if (root && !(path.isAbsolute(root) && fs.statSync(root).isDirectory())) root = null;
  } catch (error) { root = null; }

  const servers = readProjectState(payload.session_id);
  if (root) servers[server] = path.resolve(root);
  else delete servers[server];
  writeProjectState(payload.session_id, servers);
}

function runSessionStart() {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { raw += chunk; });
  process.stdin.on('end', () => {
    try {
      const payload = JSON.parse(raw);
      // Compaction keeps the same Serena process and so the same active project.
      if (payload.source !== 'compact') writeProjectState(payload.session_id, {});
    } catch (error) { /* never break a session start */ }
    process.exit(0);
  });
}

function normalize(payload) {
  const name = payload.tool_name || '';
  const input = payload.tool_input || {};

  // These editors name a file but do not use Claude's Edit payload. Do not
  // match arbitrary MCP calls: only known file-mutating operations are healed.
  //
  // rename_symbol and safe_delete_symbol name the file holding the symbol, so that
  // file is healed here -- but both also rewrite the *referencing* files, which the
  // payload does not name. Those fall to --staged at commit time. replace_in_files is
  // absent here: it selects by pattern and names no file at all, so there is nothing
  // for this branch to resolve. --posttool finds its files by scanning instead
  // (posttoolReplaceInFiles).
  //
  // A relative path is Serena's, relative to the project Serena has active -- which
  // is the session's cwd until activate_project points it at another worktree.
  if (/^mcp__.+__(replace_content|replace_symbol_body|insert_before_symbol|insert_after_symbol|create_text_file|rename_symbol|safe_delete_symbol)$/.test(name)) {
    const file = input.file_path || input.relative_path || input.path;
    if (typeof file === 'string') return [{ name: 'Edit', input: {
      file_path: path.resolve(mcpProjectRoot(payload), file),
    } }];
  }

  if (typeof input.command === 'string' && PATCH_MARKER.test(input.command)) {
    return parseApplyPatch(input.command)
      // A deleted file has no endings left to judge and nothing to repair.
      .filter((file) => file.mode !== 'delete')
      .map((file) => (file.mode === 'add'
        ? { name: 'Write', input: { file_path: file.path, content: file.content } }
        : { name: 'Edit', input: { file_path: file.path, edits: file.edits } }));
  }

  if (input.file_path && /^(Write|Edit|MultiEdit|NotebookEdit)$/.test(name)) {
    return [{ name, input }];
  }
  return [];
}

// ---------------------------------------------------------------------------- PreToolUse

// One denial is enough: the tool call is refused whole, so the first unhealable file stops it.
function pretool(payload) {
  for (const { name, input } of normalize(payload)) {
    const reason = pretoolOne(name, input);
    if (reason) return reason;
  }
  return null;
}

// Never let a bug here break the tool call: on any unexpected failure, say nothing and allow.
function pretoolOne(name, input) {
  const file = input.file_path;
  if (!file || !/^(Write|Edit|MultiEdit|NotebookEdit)$/.test(name)) return null;

  const text = readIfChecked(file);
  if (text === null) return null; // new file, generated path, binary, or single-line

  // Every rule below denies only when the file cannot be healed afterwards. For a tracked file the
  // write goes through as-is and --posttool restores the endings, so the agent never has to care.
  let canHeal = null;
  const unhealable = () => {
    if (canHeal === null) canHeal = healable(file);
    return !canHeal;
  };

  const edits = Array.isArray(input.edits)
    ? input.edits
    : input.old_string !== undefined
      ? [{ old_string: input.old_string, new_string: input.new_string, replace_all: input.replace_all }]
      : null;

  if (edits) {
    let running = text;
    for (const edit of edits) {
      const oldString = edit.old_string;
      const newString = edit.new_string === undefined ? '' : edit.new_string;
      if (typeof oldString !== 'string' || oldString === '') return null;
      const next = applyEdit(running, oldString, newString, edit.replace_all);
      // `applyEdit` signals "no exact match" as null, or as an unchanged string under replace_all.
      // Either way the anchor's own endings may be why, which is a denial and not a miss.
      if (next === null || next === running) {
        const mismatch = judgeAnchor(running, oldString);
        if (mismatch && unhealable()) {
          return deny(file, mismatch,
            "Re-send the edit with old_string copied from the file's own bytes rather than " +
            'retyped: CRLF for a CRLF region, bare LF for an LF one. `node tools/eol-guard.js ' +
            '--check <file>` gives the file-level counts, and a `node -e` byte read gives one ' +
            "line's ending — awk, grep and sed through Git Bash all strip the CR and will tell " +
            'you a CRLF line is LF.');
        }
        if (next === null) return null; // no match at all; the tool reports that itself
      }
      const reason = judgePurity(profile(running), profile(next))
        || judgeRegion(running, oldString, newString);
      if (reason && unhealable()) {
        return deny(file, reason,
          "Re-send the same edit with the file's own line endings in new_string: " +
          'CRLF for a CRLF region, bare LF for an LF one.');
      }
      running = next;
    }
    return null;
  }

  if (typeof input.content === 'string') {
    const reason = judgeFile(text, input.content, false);
    if (reason && unhealable()) {
      return deny(file, reason,
        'Use Edit for this change instead: an exact string replacement leaves every other line ' +
        "ending alone. If the whole file genuinely must be rewritten, emit each line with its " +
        'original terminator, or repair afterwards with `node ' + REPAIR + ' <file>`.');
    }
  }
  return null;
}

function deny(file, reason, fix) {
  return `Blocked: this write would change line endings in ${path.basename(file)}, because ` +
    `${reason}.\n\nLine endings are load-bearing in this workspace and this exact failure cost ` +
    `the port 21 files (docs/LINE-ENDINGS.md). ${fix}`;
}

function runPretool() {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { raw += chunk; });
  process.stdin.on('end', () => {
    let reason = null;
    try { reason = pretool(JSON.parse(raw)); } catch (error) { reason = null; }
    if (reason) {
      process.stdout.write(JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: reason,
        },
      }));
    }
    process.exit(0);
  });
}

// ---------------------------------------------------------------------------- PostToolUse

// Repair a mixed file the writer flattened on save.
//
// The rules above judge the text the guard is HANDED. For a mixed file that is not the text that
// lands: measured on 2026-08-28, every Edit to a mixed file comes back in the file's dominant
// convention, whatever the payload said. A byte-exact single-line anchor in the CRLF region did it;
// so did one in the LF region. A 15 CRLF / 5 LF file was 20 / 0 afterwards each time. That is the
// server/index.js failure (316 / 55 to 375 / 0 from a four-line Edit), and no PreToolUse rule can
// prevent it, because the flatten is not a function of the payload.
//
// So the edit-time hook is not the net for the 244 mixed files; this is. restore-eol.js aligns the
// file against HEAD with GNU diff at zero context and puts back the original ending on every line
// the edit did not change, which is byte-exact and idempotent: a full flatten of sovState.js
// (1,753 / 1,692) repaired to an empty `git diff`.
//
// Pure files are healed the same way — a pure-CRLF file a Write flattened to LF restores against
// HEAD identically, with new lines taking the file's own convention — which is what lets --pretool
// wave tracked files through instead of denying and making the agent retry.
//
// Only tracked files, and only when a check actually fails — an edit that kept its endings, which
// is nearly all of them, costs one `git show` and nothing else.
// Every file in the call gets repaired, and every repair that had something to say is reported --
// an apply_patch touching six files must not report only the first one it healed.
function posttool(payload) {
  const name = String(payload.tool_name || '');
  if (ACTIVATE.test(name)) { recordActivation(payload); return null; }
  if (REPLACE_IN_FILES.test(name)) return posttoolReplaceInFiles(payload);
  const targets = normalize(payload);
  if (targets.length === 0) return isShellCall(payload) ? posttoolShell() : null;
  const notes = [];
  for (const { name, input } of targets) {
    const note = posttoolOne(name, input);
    if (note) notes.push(note);
  }
  return notes.length === 0 ? null : notes.join('\n');
}

function posttoolOne(name, input) {
  const file = input.file_path;
  if (!file || !/^(Write|Edit|MultiEdit|NotebookEdit)$/.test(name)) return null;
  if (SKIP.test(file)) return null;

  let after;
  try { after = fs.readFileSync(file, 'utf8'); } catch (error) { return null; }
  if (looksBinary(after)) return null;

  let top;
  let rel;
  try {
    top = git(['rev-parse', '--show-toplevel'], { cwd: path.dirname(path.resolve(file)) }).trim();
    rel = path.relative(top, path.resolve(file)).split(path.sep).join('/');
  } catch (error) { return null; } // not in a repository
  if (SKIP.test(rel)) return null;

  let before;
  try { before = git(['show', 'HEAD:' + rel], { cwd: top }); } catch (error) { return null; } // new
  if (looksBinary(before)) return null;
  return healAgainstHead(top, rel, file, before, after);
}

// The repair itself, for a tracked file whose HEAD and working-tree texts are already in hand.
function healAgainstHead(top, rel, file, before, after) {
  const oldProfile = profile(before), newProfile = profile(after);
  const renamedFlatten = isMixed(oldProfile) && !isMixed(newProfile) &&
    oldProfile.total === newProfile.total;
  if (!renamedFlatten && judgeFile(before, after, true) === null) return null;

  const wasProfile = profile(after);
  try {
    cp.execFileSync(process.execPath, [path.join(__dirname, 'xeve-port', 'restore-eol.js'), rel], {
      cwd: top, encoding: 'utf8', maxBuffer: 1 << 29, stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    return `${rel}: this edit flattened the file's line endings (${describe(profile(before))} at ` +
      `HEAD, ${describe(wasProfile)} now) and the automatic repair FAILED. Repair it by hand ` +
      `before committing: node ${REPAIR} ${rel}`;
  }

  let repaired;
  try { repaired = fs.readFileSync(file, 'utf8'); } catch (error) { return null; }
  const remaining = judgeFile(before, repaired, true);
  if (remaining) {
    return `${rel}: this edit flattened the file's line endings and the automatic repair did not ` +
      `fully restore them — ${remaining}. Check it by hand: node tools/eol-guard.js --check ${rel}`;
  }

  return `saving this edit rewrote ${rel}'s line endings as ${describe(wasProfile)}. Its ` +
    `original endings were restored automatically (${describe(profile(repaired))}), keeping ` +
    `your change, so the diff is your change only. Nothing to do — unless the ending change ` +
    `itself was the point, in which case make it from a shell command (which is reported rather ` +
    `than repaired) and mention it to the operator.`;
}

// ---------------------------------------------------------------------------- shell writes

// The same net, for a write that never reaches an Edit.
//
// Everything above keys on `file_path`, so a file written from a shell command is outside all of
// it. On 2026-09-01 a Python script rewrote a tracked pure-LF file in text mode on Windows, where
// `\n` becomes `\r\n`, and flipped all 783 lines to CRLF. Nothing fired. It surfaced hours later
// from a `--check` run by hand, and the same script had quietly done it to five more files.
//
// A shell command can write a file the payload has no way to name, so the touched files are found
// by mtime instead: tracked, changed against HEAD, and modified since the last shell call this
// hook saw. The stamp is what keeps the cost flat — the first call after installing judges every
// changed file, and each one after it judges only what just moved.
const SHELL_TOOLS = /^(Bash|Shell|PowerShell|shell|local_shell|exec_command)$/;
const SHELL_STAMP = 'eol-guard-shell-stamp';
const REPLACE_IN_FILES = /^mcp__(.+?)__replace_in_files$/;

function readShellStamp(gitDir) {
  try { return Number(fs.readFileSync(path.join(gitDir, SHELL_STAMP), 'utf8').trim()) || 0; } catch (error) { return 0; }
}

// The files a call changed when the payload cannot name them: those that differ from HEAD and
// were modified since `since` (epoch ms, 0 for any time), optionally within one repo-relative
// `scope` and optionally including untracked files. Each comes back with its HEAD text, or null
// when HEAD has none. Null when git cannot answer at all.
function changedSince(top, since, options) {
  const scope = options && options.scope ? ['--', ':(literal)' + options.scope] : [];
  let rels;
  try {
    rels = git(['diff', '--name-only', '--diff-filter=ACM', '-z', 'HEAD', ...scope], { cwd: top })
      .split(NUL).filter(Boolean);
    if (options && options.untracked) {
      rels = rels.concat(git(['ls-files', '--others', '--exclude-standard', '-z', ...scope], { cwd: top })
        .split(NUL).filter(Boolean));
    }
  } catch (error) { return null; }

  const found = [];
  for (const rel of rels) {
    if (SKIP.test(rel)) continue;
    const abs = path.join(top, rel);
    let stat;
    try { stat = fs.statSync(abs); } catch (error) { continue; }
    if (since > 0 && stat.mtimeMs < since) continue;
    let after;
    try { after = fs.readFileSync(abs, 'utf8'); } catch (error) { continue; }
    if (looksBinary(after)) continue;
    let before = null;
    try { before = git(['show', 'HEAD:' + rel], { cwd: top }); } catch (error) { before = null; }
    if (before !== null && looksBinary(before)) continue;
    found.push({ rel, abs, before, after });
  }
  return found;
}

function isShellCall(payload) {
  const name = String(payload && payload.tool_name || '');
  const input = (payload && payload.tool_input) || {};
  return SHELL_TOOLS.test(name) || typeof input.command === 'string';
}

// Reported, never repaired, which is the one place this half differs from the Edit half above.
// Making an ending change from a shell command is the documented way to make one *deliberately*
// (AGENTS.md), so healing it here would take away the only escape hatch the guard leaves. The note
// names the repair and the escape hatch and leaves the choice where it belongs.
function posttoolShell() {
  let top;
  let gitDir;
  try {
    top = git(['rev-parse', '--show-toplevel']).trim();
    gitDir = git(['rev-parse', '--absolute-git-dir']).trim();
  } catch (error) { return null; } // not in a repository

  const since = readShellStamp(gitDir);
  try { fs.writeFileSync(path.join(gitDir, SHELL_STAMP), String(Date.now())); } catch (error) { /* judge everything */ }

  const changed = changedSince(top, since);
  if (changed === null) return null;

  const notes = [];
  for (const { rel, before, after } of changed) {
    if (before === null) continue; // not in HEAD: nothing to compare against
    const reason = judgeFile(before, after, true);
    if (!reason) continue;
    notes.push(`${rel}: ${reason} — ${describe(profile(before))} at HEAD, ` +
      `${describe(profile(after))} now`);
  }

  if (notes.length === 0) return null;
  return 'a write from this shell command changed line endings on lines it was not otherwise ' +
    `changing, and no file-path hook covers a shell write:\n  ${notes.join('\n  ')}\n` +
    `Repair each one with \`node ${REPAIR} <file>\`, then re-check with ` +
    '`node tools/eol-guard.js --check <file>`. If the ending change itself was the point, keep it ' +
    "and commit with EOL_GUARD=off (Git Bash: `EOL_GUARD=off git commit ...`; PowerShell: " +
    "`$env:EOL_GUARD='off'; git commit ...`).";
}

// ---------------------------------------------------------------------------- replace_in_files

// Serena's replace_in_files names no file either: a needle, a replacement, and a scope that may be
// one file, a directory or nothing (the whole project). Past sessions had it flatten CRLF files
// with no hook firing, because every matcher left it out. So its files are found the way a shell
// write's are -- tracked, changed against HEAD, modified since the last shell call -- within the
// call's scope, and then healed rather than reported: unlike a shell command, it is never the
// deliberate way to change an ending.
//
// The shell stamp is the lower bound on purpose. Everything a shell command changed before it was
// already reported, and that includes a deliberate ending change, which a whole-tree replacement
// must not quietly undo. The stamp is only read here; moving it would hide the next shell write.
//
// An untracked file has no HEAD to heal against. It is reported, the way a shell write is.
function posttoolReplaceInFiles(payload) {
  const input = payload.tool_input || {};
  if (input.dry_run === true) return null;

  const root = mcpProjectRoot(payload);
  let top;
  let gitDir;
  try {
    top = git(['rev-parse', '--show-toplevel'], { cwd: root }).trim();
    gitDir = git(['rev-parse', '--absolute-git-dir'], { cwd: root }).trim();
  } catch (error) { return null; } // not in a repository

  // A scope outside the repository, or one that cannot be expressed inside it, widens to the
  // whole tree: judging too many files costs time, judging too few misses a flatten.
  let scope = '';
  if (typeof input.relative_path === 'string' && input.relative_path !== '') {
    const rel = path.relative(top, path.resolve(root, input.relative_path)).split(path.sep).join('/');
    if (rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)) scope = rel;
  }

  const changed = changedSince(top, readShellStamp(gitDir), { scope, untracked: true });
  if (changed === null) return null;

  const notes = [];
  const unhealed = [];
  for (const { rel, abs, before, after } of changed) {
    if (before !== null) {
      const note = healAgainstHead(top, rel, abs, before, after);
      if (note) notes.push(note);
      continue;
    }
    // Staged but never committed: the index is the nearest thing to a before.
    let staged = null;
    try { staged = git(['show', ':' + rel], { cwd: top }); } catch (error) { staged = null; }
    const reason = staged !== null && !looksBinary(staged)
      ? judgeFile(staged, after, true)
      : isMixed(profile(after)) ? 'it mixes CRLF and LF-only lines, and a new file should use one' : null;
    if (reason) unhealed.push(`${rel}: ${reason} — ${describe(profile(after))} now, not in HEAD`);
  }

  if (unhealed.length > 0) {
    notes.push('replace_in_files left line endings wrong in file(s) git holds no HEAD copy of, so ' +
      `they could not be repaired automatically:\n  ${unhealed.join('\n  ')}\n` +
      `Fix the endings by hand (\`node ${REPAIR} <file> <original-copy>\` realigns against a ` +
      'copy you kept), then re-check with `node tools/eol-guard.js --check <file>`.');
  }
  return notes.length === 0 ? null : notes.join('\n');
}

function runPosttool() {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { raw += chunk; });
  process.stdin.on('end', () => {
    let note = null;
    try { note = posttool(JSON.parse(raw)); } catch (error) { note = null; }
    if (note) {
      process.stdout.write(JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PostToolUse',
          additionalContext: 'EOL guard: ' + note,
        },
      }));
    }
    process.exit(0);
  });
}

// ---------------------------------------------------------------------------- pre-commit

// stdio must be explicit: execFileSync forwards the child's stderr to ours by default, so probing
// for a blob that does not exist yet (any added file) would print git's `fatal:` at the user.
function git(args, opts) {
  return cp.execFileSync('git', args, Object.assign({
    encoding: 'utf8',
    maxBuffer: 1 << 29,
    stdio: ['ignore', 'pipe', 'pipe'],
  }, opts));
}

// Runs from the repository root (git runs hooks there). Heals what it can — repair the worktree
// file with restore-eol.js and restage it — and blocks only what it cannot: a file whose worktree
// copy differs from what is staged (repairing one would silently change the other), or a repair
// that fails or falls short.
function runStaged() {
  const problems = [];
  const healed = [];

  const autocrlf = (() => {
    try { return git(['config', '--get', 'core.autocrlf']).trim(); } catch (error) { return ''; }
  })();
  if (autocrlf !== 'false') {
    // A plain clone on Windows defaults this to true, which silently stops a mixed-ending tree
    // from being byte-exact. Setting it is what install-hooks.ps1 would do; do it here too.
    try {
      git(['config', 'core.autocrlf', 'false']);
      healed.push(`core.autocrlf was "${autocrlf || 'unset'}"; set to false`);
    } catch (error) {
      problems.push(`core.autocrlf is "${autocrlf || 'unset'}", not false, and setting it failed.\n` +
        `    fix: git config core.autocrlf false`);
    }
  }

  // The repair tool lives in the tree, not next to this hook copy: prefer the sibling (when this
  // runs from tools/ directly), fall back to the checkout.
  const repairTool = [path.join(__dirname, 'xeve-port', 'restore-eol.js'), path.resolve(REPAIR)]
    .find((p) => fs.existsSync(p));

  let staged = [];
  try {
    staged = git(['diff', '--cached', '--name-only', '--diff-filter=ACM', '-z'])
      .split(NUL).filter(Boolean);
  } catch (error) { staged = []; }

  for (const rel of staged) {
    if (SKIP.test(rel)) continue;
    let before;
    let after;
    try { before = git(['show', 'HEAD:' + rel]); } catch (error) { continue; } // added file
    try { after = git(['show', ':' + rel]); } catch (error) { continue; }
    if (looksBinary(before) || looksBinary(after)) continue;
    const reason = judgeFile(before, after, true);
    if (!reason) continue;

    let worktree = null;
    try { worktree = fs.readFileSync(rel, 'utf8'); } catch (error) { worktree = null; }
    if (worktree === after && repairTool) {
      try {
        cp.execFileSync(process.execPath, [repairTool, rel], {
          encoding: 'utf8', maxBuffer: 1 << 29, stdio: ['ignore', 'pipe', 'pipe'],
        });
        git(['add', '--', rel]);
        if (judgeFile(before, git(['show', ':' + rel]), true) === null) {
          healed.push(`${rel}: was staged as ${describe(profile(after))} against ` +
            `${describe(profile(before))} at HEAD; repaired and restaged`);
          continue;
        }
      } catch (error) { /* fall through to the block below */ }
    }
    const why = worktree !== after
      ? ' (not repaired automatically: the working-tree copy differs from what is staged)'
      : ' (the automatic repair failed or fell short)';
    problems.push(`${rel}: ${reason}${why}\n    fix: node ${REPAIR} ${rel} && git add ${rel}`);
  }

  if (healed.length > 0) {
    process.stderr.write('\nEOL guard healed this commit (docs/LINE-ENDINGS.md):\n');
    for (const h of healed) process.stderr.write('  ' + h + '\n');
    process.stderr.write('\n');
  }
  if (problems.length === 0) return 0;
  process.stderr.write('\nEOL guard: line endings changed on lines this commit did not touch.\n' +
    'docs/LINE-ENDINGS.md\n\n');
  for (const p of problems) process.stderr.write('  ' + p + '\n\n');
  process.stderr.write('If every change above is deliberate: EOL_GUARD=off git commit ...\n' +
    "(PowerShell: $env:EOL_GUARD='off'; git commit ...)\n\n");
  return 1;
}

// ---------------------------------------------------------------------------- sweep

// Which files are mixed, and how exposed each one is. CLAUDE.md used to carry a hand-written list
// of the mixed files; there are 244 of them, so the list was never going to be the answer and the
// two it named read as "these are the exceptions" rather than "these are the two we happened to
// find". This is the list, computed.
//
// Ordered by the size of the minority convention, smallest first, because that is the danger
// ranking: a file with 12 LF lines among 9,902 CRLF ones loses them to a rewrite with nothing
// visible in the diff, while a 1,753/1,692 file makes the flip obvious the moment it happens.
function runSweep(minLines) {
  let files = [];
  try {
    files = git(['ls-files', '-z']).split(NUL).filter(Boolean);
  } catch (error) {
    console.error('eol-guard: --sweep needs to run inside the repository');
    return 2;
  }

  const rows = [];
  for (const rel of files) {
    if (SKIP.test(rel)) continue;
    let text;
    try { text = fs.readFileSync(rel, 'utf8'); } catch (error) { continue; }
    if (looksBinary(text)) continue;
    const p = profile(text);
    if (p.total < minLines) continue;
    if (p.crlf === 0 || p.lf === 0) continue;
    rows.push({ rel, p, minority: Math.min(p.crlf, p.lf) });
  }

  rows.sort((a, b) => a.minority - b.minority || a.rel.localeCompare(b.rel));
  for (const r of rows) console.log(`${r.rel}: ${describe(r.p)}`);
  console.log(`\n${rows.length} mixed file(s)` +
    (minLines ? ` at or above ${minLines} lines` : '') +
    `. The minority convention is what a whole-file rewrite loses.`);
  return 0;
}

// ---------------------------------------------------------------------------- check

// True when `arg` names something git can resolve to a commit. Used only to tell the legacy
// `--check <file> <rev>` form apart from `--check <file> <file>`, which used to silently take the
// second filename as a revision: `git show b.js:a.js` then failed, a.js was reported as "not in
// b.js yet (new file)", and b.js was never checked at all. AGENTS.md tells you to check your
// endings, so a session with a thirteen-file diff got one reassuring `ok` having checked nothing.
function isRevision(arg, cwd) {
  try {
    git(['rev-parse', '--verify', '--quiet', arg + '^{commit}'], { cwd });
    return true;
  } catch (error) { return false; }
}

// One file's verdict. Returns 0 ok, 1 fail — printed rather than thrown, so one unreadable path in
// a long argument list does not cost the verdicts on the files after it.
function checkOne(file, rev) {
  let after;
  try { after = fs.readFileSync(file, 'utf8'); } catch (error) {
    console.log(`${file}: cannot read (${error.message})`);
    console.log('  FAIL: no such file, or not readable');
    return 1;
  }

  let top;
  let rel;
  try {
    top = git(['rev-parse', '--show-toplevel'], { cwd: path.dirname(path.resolve(file)) }).trim();
    rel = path.relative(top, path.resolve(file)).split(path.sep).join('/');
  } catch (error) {
    console.log(`${file}: ${describe(profile(after))} now, and not inside a git repository`);
    console.log('  FAIL: nothing to compare against');
    return 1;
  }

  // A file that is not in <rev> yet has nothing to compare against, which is also why the
  // PreToolUse hook stays silent on one and --staged skips it. Say what it is rather than
  // dying on git's `fatal:`. Either convention is fine for a new file; mixing is not.
  let before;
  try { before = git(['show', rev + ':' + rel], { cwd: top }); } catch (error) {
    const p = profile(after);
    console.log(`${rel}: ${describe(p)} now, not in ${rev} yet (new file)`);
    console.log(isMixed(p)
      ? '  MIXED: a new file should be one convention throughout, not both'
      : '  ok');
    return isMixed(p) ? 1 : 0;
  }

  const reason = judgeFile(before, after, true);
  console.log(`${rel}: ${describe(profile(before))} at ${rev}, ${describe(profile(after))} now`);
  if (reason) {
    console.log('  FAIL: ' + reason + '\n    fix: node ' + REPAIR + ' ' + JSON.stringify(rel));
    return 1;
  }
  // A mixed file whose counts fell used to be the reader's problem to explain. Say what the
  // alignment saw: lines were deleted, and every line that survived kept its ending.
  const alignment = isMixed(profile(before)) ? alignEndings(before, after) : null;
  if (alignment && (alignment.removed.crlf > 0 || alignment.removed.lf > 0)) {
    console.log(`  ok: ${alignment.removed.crlf} CRLF and ${alignment.removed.lf} LF-only line(s) ` +
      'deleted; every surviving line kept its own ending');
  } else {
    console.log('  ok');
  }
  return 0;
}

// The files a bare `--check` means: the commits this branch has not pushed yet, plus its staged,
// unstaged and untracked work, each judged against the point where the branch left its upstream.
// Until 2026-10-01 a bare `--check` was a usage error, so a runner that gated a session on it
// failed every phase having checked nothing. Without an upstream, origin/dev or dev stands in
// (AGENTS.md: branch from dev); without either, HEAD, which leaves uncommitted work only.
// `--check --rev <rev>` with no files names the base outright. Binary files and generated trees
// are left out, as --staged leaves them out.
function defaultCheckRange(rev) {
  let top;
  try { top = git(['rev-parse', '--show-toplevel']).trim(); } catch (error) {
    return { error: 'eol-guard: not inside a git repository; name the files to check' };
  }
  const inTop = { cwd: top };

  let base = rev;
  let label = rev;
  if (base === null) {
    for (const candidate of ['@{upstream}', 'origin/dev', 'dev']) {
      let sha;
      try { sha = git(['merge-base', 'HEAD', candidate], inTop).trim(); } catch (error) { continue; }
      if (!sha) continue;
      let name = candidate;
      if (candidate === '@{upstream}') {
        try { name = git(['rev-parse', '--abbrev-ref', candidate], inTop).trim(); } catch (error) { /* keep */ }
      }
      base = sha;
      label = `${sha.slice(0, 8)} (where HEAD left ${name})`;
      break;
    }
  }
  if (base === null) { base = 'HEAD'; label = 'HEAD'; }

  let names;
  try {
    const tracked = git(['diff', '--name-only', '--diff-filter=ACMR', '-z', base, '--'], inTop);
    const untracked = git(['ls-files', '--others', '--exclude-standard', '-z'], inTop);
    names = [...new Set((tracked + untracked).split(NUL).filter(Boolean))].sort();
  } catch (error) {
    return { error: `eol-guard: cannot list the files changed since ${rev || base}` };
  }

  const files = [];
  let binary = 0;
  for (const rel of names) {
    if (SKIP.test(rel)) continue;
    const file = path.join(top, rel);
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch (error) { continue; }
    if (looksBinary(text)) { binary += 1; continue; }
    files.push(file);
  }
  return { base, label, files, binary };
}

function runCheck(args) {
  const files = [];
  let rev = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--rev') {
      rev = args[i + 1];
      i += 1;
      if (rev === undefined) { console.error('eol-guard: --rev needs a revision'); return 2; }
      continue;
    }
    files.push(args[i]);
  }

  // The documented `--check <file> <rev>` form, kept working. Only for exactly two arguments, and
  // only when the second is not a file on disk AND does resolve to a commit — so a file that
  // happens to be named `HEAD` is checked rather than used as a revision, which is the safe way
  // round to be wrong.
  if (rev === null && files.length === 2 && !fs.existsSync(files[1])) {
    const cwd = path.dirname(path.resolve(files[0]));
    if (isRevision(files[1], cwd)) rev = files.pop();
  }
  if (files.length === 0) {
    const range = defaultCheckRange(rev);
    if (range.error) {
      console.error(range.error);
      console.error('usage: eol-guard.js --check [<file>...] [--rev <rev>]');
      return 2;
    }
    const skipped = range.binary > 0 ? `, ${range.binary} binary file(s) skipped` : '';
    if (range.files.length === 0) {
      console.log(`No file named, and nothing changed since ${range.label}${skipped}. Nothing to check.`);
      return 0;
    }
    console.log(`No file named: checking the ${range.files.length} file(s) changed since ` +
      `${range.label}, committed or not${skipped}.\n`);
    rev = range.base;
    files.push(...range.files);
  }
  if (rev === null) rev = 'HEAD';

  let failed = 0;
  for (const file of files) failed += checkOne(file, rev);
  // Only worth a total when there is more than one verdict to total. A single file's own two lines
  // already say everything.
  if (files.length > 1) {
    console.log(`\n${files.length} file(s) checked against ${rev}, ${failed} failing.`);
  }
  return failed > 0 ? 1 : 0;
}

// ---------------------------------------------------------------------------- entry

function main() {
  const argv = process.argv.slice(2);
  if ((process.env.EOL_GUARD || '').toLowerCase() === 'off') return 0;

  if (argv[0] === '--pretool') { runPretool(); return null; }
  if (argv[0] === '--posttool') { runPosttool(); return null; }
  if (argv[0] === '--session-start') { runSessionStart(); return null; }
  if (argv[0] === '--staged') return runStaged();
  if (argv[0] === '--sweep') return runSweep(Number(argv[1]) || 0);
  if (argv[0] === '--check') return runCheck(argv.slice(1));
  console.error('usage: eol-guard.js --pretool | --posttool | --session-start | --staged | ' +
    '--check [<file>...] [--rev <rev>] | --sweep [<minLines>]');
  return 2;
}

const code = main();
if (code !== null) process.exit(code);
