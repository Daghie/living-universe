'use strict';

// port-next: rehearse the next EveJS port before anyone touches the tree.
//
// The 261126.2 port was carried with a one-off Python script (work/trial.py) that
// merged every stock-changed LU file with `git merge-file` and printed the four
// counts a port is estimated from:
//
//   real clean | EOL-only clean | real conflict | EOL-only conflict
//
// The 261126.2 baseline was 116 / 79 / 30 / 1 over 226 files. This tool turns that
// script into a checked-in command and adds the two things around it:
//
//   make-tag  turn an extracted release zip into a `stock-<version>` baseline tag,
//             proving every committed blob equals the extracted bytes before tagging.
//   rehearse  run the same per-file 3-way merge against a `--to` stock tag without
//             touching the working tree, and optionally assert the result equals a
//             recorded trial (--expect).
//
// It deliberately does NOT write a merged branch: Wave 1 automates the measurement,
// not the reconciliation. A rehearsal is read-only with respect to the repository and
// needs no store lease; all scratch files go under --out (never /tmp).
//
//   node tools/xeve-port/port-next.js make-tag --dir <extracted-tree> --tag stock-X \
//        --parent stock-<previous> --out <scratch-dir> [--json]
//
//   node tools/xeve-port/port-next.js rehearse --from stock-<prev> --to stock-<new> \
//        --out <scratch-dir> [--ours <ref>] [--paths <trial-merge.tsv>] \
//        [--eol-file <codemap eol-only-mods.txt>] [--expect <trial-merge.tsv>] \
//        [--report <file.md>] [--tsv <file.tsv>] [--json]
//
// Exit codes: 0 clean / expected result matched; 1 drift or a failed check;
// 2 usage or git error.

const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const REPO_ROOT = process.env.XEVE_PORT_REPO
  ? path.resolve(process.env.XEVE_PORT_REPO)
  : path.resolve(__dirname, '..', '..');
const SELF = 'tools/xeve-port/port-next.js';

function die(message, code = 2) {
  const err = new Error(message);
  err.exitCode = code;
  throw err;
}

function run(args, opts = {}) {
  return execFileSync('git', args, {
    cwd: REPO_ROOT,
    encoding: opts.encoding || 'utf8',
    maxBuffer: 1024 * 1024 * 1024,
    input: opts.input,
  });
}

function gitBuffer(args, opts = {}) {
  const r = spawnSync('git', args, {
    cwd: REPO_ROOT,
    maxBuffer: 1024 * 1024 * 1024,
    input: opts.input,
  });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${r.status}): ${(r.stderr || '').toString().slice(0, 2000)}`);
  }
  return r.stdout;
}

function revParse(ref) {
  const r = spawnSync('git', ['rev-parse', '--verify', `${ref}^{commit}`], { cwd: REPO_ROOT, encoding: 'utf8' });
  if (r.status !== 0) die(`no such ref: ${ref}`, 2);
  return r.stdout.trim();
}

function tagExists(tag) {
  return spawnSync('git', ['rev-parse', '--verify', `refs/tags/${tag}`], { cwd: REPO_ROOT }).status === 0;
}

function isAncestor(ancestor, descendant) {
  return spawnSync('git', ['merge-base', '--is-ancestor', ancestor, descendant], { cwd: REPO_ROOT }).status === 0;
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { args._.push(a); continue; }
    const key = a.slice(2);
    if (key === 'json' || key === 'help' || key === 'quiet') args[key] = true;
    else if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) die(`--${key} needs a value`, 2);
    else args[key] = argv[++i];
  }
  return args;
}

function usage() {
  console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(2, 38).join('\n').replace(/^\/\/ ?/gm, ''));
}

// ---------------------------------------------------------------------------
// make-tag
// ---------------------------------------------------------------------------

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function walkTree(root) {
  const files = [];
  const dirs = [];
  const stack = [''];
  while (stack.length) {
    const rel = stack.pop();
    const abs = path.join(root, rel);
    for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
      const childRel = rel ? `${rel}/${ent.name}` : ent.name;
      const childAbs = path.join(abs, ent.name);
      if (ent.isDirectory()) { dirs.push(childRel); stack.push(childRel); }
      else if (ent.isFile()) files.push(childRel);
      else if (ent.isSymbolicLink()) die(`the release tree contains a symlink (${childRel}); a stock baseline must be plain files`);
      else die(`unexpected file type at ${childRel}`);
    }
  }
  files.sort();
  dirs.sort();
  return { files, dirs };
}

function makeTag(args) {
  const dir = args.dir && path.resolve(args.dir);
  const tag = args.tag;
  const parent = args.parent;
  const out = args.out && path.resolve(args.out);
  if (!dir || !tag || !out) die('make-tag needs --dir, --tag and --out', 2);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) die(`--dir is not a directory: ${dir}`);
  if (!/^stock-/.test(tag)) die('make-tag only creates stock-* baseline tags');
  if (tagExists(tag)) die(`tag already exists: ${tag} (refusing to move a baseline)`);
  if (parent) revParse(parent);
  const relToRepo = path.relative(REPO_ROOT, dir);
  if (!relToRepo.startsWith('..') && !path.isAbsolute(relToRepo)) {
    die('--dir must be an extracted release tree OUTSIDE the repository');
  }

  const versionFile = path.join(dir, 'config', 'version.json');
  if (!fs.existsSync(versionFile)) die(`no config/version.json in ${dir}`);
  let versionInfo;
  try { versionInfo = JSON.parse(fs.readFileSync(versionFile, 'utf8').replace(/^\uFEFF/, '')); }
  catch (e) { die(`config/version.json is not valid JSON: ${e.message}`); }
  const version = String(versionInfo.evejsVersion || '');
  if (!version) die('config/version.json has no evejsVersion');
  if (!args['allow-version-mismatch'] && tag !== `stock-${version}`) {
    die(`tag ${tag} does not match the tree's evejsVersion ${version}; pass --allow-version-mismatch only for a deliberate exception`);
  }

  const { files, dirs } = walkTree(dir);
  if (!files.length) die('the release tree is empty');

  // Hash every file exactly as extracted. --no-filters is the point: a checkout
  // filter must never rewrite the release's bytes (PORTING.md, "A release is the zip").
  const abs = files.map((rel) => path.join(dir, rel));
  const hashOut = gitBuffer(['hash-object', '-w', '--no-filters', '--stdin-paths'], {
    input: abs.join('\n') + '\n',
  }).toString('utf8').trim().split('\n');
  if (hashOut.length !== files.length) die(`hash-object returned ${hashOut.length} hashes for ${files.length} files`);

  const oids = new Map();
  files.forEach((rel, i) => {
    const oid = hashOut[i].trim();
    if (!/^[0-9a-f]{40,64}$/.test(oid)) die(`unexpected hash for ${rel}: ${oid}`);
    oids.set(rel, oid);
  });

  // Build the tree through a private index file so no shared state is touched.
  fs.mkdirSync(out, { recursive: true });
  const indexFile = path.join(out, `index-${process.pid}`);
  const env = { ...process.env, GIT_INDEX_FILE: indexFile };
  const runEnv = (a, input) => {
    const r = spawnSync('git', a, {
      cwd: REPO_ROOT, env, input, maxBuffer: 1024 * 1024 * 1024,
    });
    if (r.status !== 0) throw new Error(`git ${a.join(' ')} failed: ${(r.stderr || '').toString().slice(0, 2000)}`);
    return r.stdout;
  };
  try {
    runEnv(['read-tree', '--empty']);
    const indexInfo = files.map((rel) => {
      const st = fs.statSync(path.join(dir, rel));
      const mode = st.mode & 0o111 ? '100755' : '100644';
      return `${mode} ${oids.get(rel)}\t${rel}`;
    }).join('\n') + '\n';
    runEnv(['update-index', '--index-info'], indexInfo);
    const tree = runEnv(['write-tree']).toString('utf8').trim();
    const message = `baseline: pristine EveJS ${version}`;
    const commitArgs = ['commit-tree', tree];
    if (parent) commitArgs.push('-p', revParse(parent));
    commitArgs.push('-m', message);
    const commit = runEnv(commitArgs).toString('utf8').trim();

    // Pristine-byte check: what the commit will hand a merge must equal the zip's bytes.
    const listed = gitBuffer(['ls-tree', '-r', '-z', '--format=%(objectmode) %(objectname) %(path)', commit]).toString('utf8');
    const inTree = new Map();
    for (const entry of listed.split('\0')) {
      if (!entry) continue;
      const sp1 = entry.indexOf(' ');
      const sp2 = entry.indexOf(' ', sp1 + 1);
      inTree.set(entry.slice(sp2 + 1), { mode: entry.slice(0, sp1), oid: entry.slice(sp1 + 1, sp2) });
    }
    const problems = [];
    if (inTree.size !== files.length) problems.push(`tree has ${inTree.size} files, the release directory has ${files.length}`);
    for (const rel of files) {
      const got = inTree.get(rel);
      const st = fs.statSync(path.join(dir, rel));
      const mode = st.mode & 0o111 ? '100755' : '100644';
      if (!got) { problems.push(`${rel}: missing from the commit`); continue; }
      if (got.oid !== oids.get(rel)) problems.push(`${rel}: blob ${got.oid} != extracted bytes ${oids.get(rel)}`);
      if (got.mode !== mode) problems.push(`${rel}: mode ${got.mode} != ${mode}`);
    }
    for (const rel of inTree.keys()) if (!oids.has(rel)) problems.push(`${rel}: in the commit but not in the release directory`);
    if (problems.length) {
      die(`pristine-byte check failed; no tag created:\n  ${problems.slice(0, 30).join('\n  ')}${problems.length > 30 ? `\n  ... and ${problems.length - 30} more` : ''}`);
    }

    run(['tag', tag, commit]);
    const result = {
      command: 'make-tag', repo: REPO_ROOT, dir, tag, version,
      parent: parent ? revParse(parent) : null,
      commit, tree, files: files.length, directories: dirs.length,
      bytes: files.reduce((n, rel) => n + fs.statSync(path.join(dir, rel)).size, 0),
      pristineByteCheck: 'pass',
    };
    if (args.json) console.log(JSON.stringify(result, null, 2));
    else {
      console.log(`tag      ${tag} -> ${commit}`);
      console.log(`parent   ${parent || '(root commit)'}`);
      console.log(`version  ${version}`);
      console.log(`files    ${result.files} in ${result.directories} directories, ${result.bytes} bytes`);
      console.log('pristine-byte check: pass (every commit blob equals the extracted release bytes)');
    }
    return 0;
  } finally {
    try { fs.rmSync(indexFile, { force: true }); } catch { /* own temp file */ }
  }
}

// ---------------------------------------------------------------------------
// rehearse
// ---------------------------------------------------------------------------

function diffNameStatus(from, to) {
  const out = gitBuffer(['diff', '--name-status', '--no-renames', '-z', from, to]).toString('utf8');
  const fields = out.split('\0');
  const map = new Map();
  for (let i = 0; i + 1 < fields.length; i += 2) {
    if (!fields[i]) continue;
    map.set(fields[i + 1], fields[i][0]);
  }
  return map;
}

function normaliseEol(buf) {
  const out = Buffer.allocUnsafe(buf.length);
  let j = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0d && buf[i + 1] === 0x0a) continue;
    out[j++] = buf[i];
  }
  return out.subarray(0, j);
}

function looksBinary(buf) {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

/** Fetch many `ref:path` blobs with one `git cat-file --batch`. Missing entries map to null. */
function fetchBlobs(requests) {
  const input = requests.map((r) => `${r.ref}:${r.path}`).join('\n') + '\n';
  const out = gitBuffer(['cat-file', '--batch'], { input });
  const result = [];
  let i = 0;
  for (const req of requests) {
    const nl = out.indexOf(0x0a, i);
    if (nl === -1) die(`cat-file output ended early at ${req.ref}:${req.path}`);
    const header = out.subarray(i, nl).toString('utf8');
    if (/ missing$/.test(header)) { result.push(null); i = nl + 1; continue; }
    const parts = header.split(' ');
    if (parts.length !== 3) die(`unexpected cat-file header: ${header}`);
    const size = Number(parts[2]);
    const body = out.subarray(nl + 1, nl + 1 + size);
    result.push(body);
    i = nl + 1 + size + 1; // blob payload is followed by one newline
  }
  return result;
}

function readPathList(file) {
  if (!fs.existsSync(file)) die(`no such --paths file: ${file}`);
  return fs.readFileSync(file, 'utf8').split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
    .map((l) => l.split('\t')[0]);
}

function readEolList(file) {
  const set = new Set();
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const p = line.trim();
    if (p) set.add(p);
  }
  return set;
}

function readExpected(file) {
  const rows = new Map();
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim() || line.startsWith('#')) continue;
    const [p, conflicts, cls] = line.split('\t');
    rows.set(p, { conflicts: Number(conflicts), cls });
  }
  return rows;
}

function selectCandidates(stockChanges, luChanges) {
  const selected = [];
  const keys = new Set([...stockChanges.keys(), ...luChanges.keys()]);
  for (const p of [...keys].sort()) {
    const stock = stockChanges.get(p) || null;
    const lu = luChanges.get(p) || null;
    if (!stock || !lu) continue; // one-sided changes merge without a decision
    selected.push({ path: p, stock, lu });
  }
  return selected;
}

function classifyLuChange(base, ours) {
  if (!base || !ours) return 'real';
  if (base.equals(ours)) return 'unchanged';
  return normaliseEol(base).equals(normaliseEol(ours)) ? 'eolonly' : 'real';
}

function mergeOne(workdir, o, b, t) {
  const pO = path.join(workdir, 'ours.tmp');
  const pB = path.join(workdir, 'base.tmp');
  const pT = path.join(workdir, 'theirs.tmp');
  fs.writeFileSync(pO, normaliseEol(o));
  fs.writeFileSync(pB, normaliseEol(b));
  fs.writeFileSync(pT, normaliseEol(t));
  const r = spawnSync('git', ['merge-file', '-q', '-p', pO, pB, pT], { cwd: REPO_ROOT, maxBuffer: 1024 * 1024 * 1024 });
  if (r.status === 0) return { conflicts: 0, clean: true };
  if (r.status > 0 && r.status < 127) return { conflicts: r.status, clean: false };
  return { conflicts: -1, clean: false, error: (r.stderr || '').toString().slice(0, 500) };
}

function rehearse(args) {
  const from = args.from;
  const to = args.to;
  const oursRef = args.ours || 'HEAD';
  const out = args.out && path.resolve(args.out);
  if (!from || !to || !out) die('rehearse needs --from, --to and --out', 2);
  const fromSha = revParse(from);
  const toSha = revParse(to);
  const oursSha = revParse(oursRef);
  if (!isAncestor(fromSha, oursSha)) die(`${oursRef} does not descend from ${from}; the rehearsal needs the base the LU tree was ported to`);
  if (args['eol-file'] && !fs.existsSync(args['eol-file'])) die(`no such --eol-file: ${args['eol-file']}`);
  if (args.expect && !fs.existsSync(args.expect)) die(`no such --expect file: ${args.expect}`);

  const stockChanges = diffNameStatus(fromSha, toSha);
  const luChanges = diffNameStatus(fromSha, oursSha);
  let candidates;
  if (args.paths) {
    const listed = readPathList(args.paths);
    const seen = new Set();
    candidates = [];
    for (const p of listed) {
      if (seen.has(p)) continue;
      seen.add(p);
      candidates.push({ path: p, stock: stockChanges.get(p) || null, lu: luChanges.get(p) || null });
    }
  } else {
    candidates = selectCandidates(stockChanges, luChanges);
  }
  if (!candidates.length) die('no files changed on both sides; nothing to rehearse');

  fs.mkdirSync(out, { recursive: true });
  const workdir = fs.mkdtempSync(path.join(out, 'work-'));
  try {
    const pairs = [];
    for (const c of candidates) {
      // A file added by one side has no base; cat-file reports it missing at `from`.
      pairs.push({ c, base: { ref: from, path: c.path }, ours: { ref: oursRef, path: c.path }, theirs: { ref: to, path: c.path } });
    }
    const bases = fetchBlobs(pairs.flatMap((p) => [p.base]));
    const ourses = fetchBlobs(pairs.flatMap((p) => [p.ours]));
    const theirs = fetchBlobs(pairs.flatMap((p) => [p.theirs]));
    const eolFileSet = args['eol-file'] ? readEolList(args['eol-file']) : null;

    const rows = [];
    for (let i = 0; i < candidates.length; i++) {
      const { c } = pairs[i];
      const base = bases[i];
      const ours = ourses[i];
      const next = theirs[i];
      const luClass = eolFileSet ? (eolFileSet.has(c.path) ? 'eolonly' : 'real') : classifyLuChange(base, ours ? ours : null);

      let conflicts = 0;
      let kind;
      if (!next) {
        // Stock deleted the path. A modify/delete is a decision; a delete/delete is not.
        if (!ours) { conflicts = 0; kind = 'delete/delete'; }
        else if (base && ours.equals(base)) { conflicts = 0; kind = 'stock-delete'; }
        else { conflicts = 1; kind = 'modify/delete'; }
      } else if (!ours) {
        conflicts = base && next.equals(base) ? 0 : 1;
        kind = conflicts ? 'delete/modify' : 'lu-delete';
      } else if (!base) {
        if (ours.equals(next)) { conflicts = 0; kind = 'add/add-identical'; }
        else if (looksBinary(ours) || looksBinary(next)) { conflicts = 1; kind = 'add/add-binary'; }
        else { conflicts = 1; kind = 'add/add'; }
      } else if (ours.equals(next)) {
        conflicts = 0; kind = 'identical';
      } else if (looksBinary(base) || looksBinary(ours) || looksBinary(next)) {
        conflicts = 1; kind = 'binary';
      } else {
        const m = mergeOne(workdir, ours, base, next);
        if (m.error) die(`merge-file failed on ${c.path}: ${m.error}`);
        conflicts = m.conflicts;
        kind = 'merge';
      }
      rows.push({ path: c.path, conflicts, cls: luClass, kind, stock: c.stock, lu: c.lu });
    }

    const counts = { clean: 0, conflict: 0, realClean: 0, eolClean: 0, realConflict: 0, eolConflict: 0 };
    for (const r of rows) {
      if (r.conflicts === 0) { counts.clean++; if (r.cls === 'eolonly') counts.eolClean++; else counts.realClean++; }
      else { counts.conflict++; if (r.cls === 'eolonly') counts.eolConflict++; else counts.realConflict++; }
    }
    const byKind = {};
    for (const r of rows) byKind[r.kind] = (byKind[r.kind] || 0) + 1;

    const summary = `paths=${rows.length} real-clean=${counts.realClean} eol-clean=${counts.eolClean} real-conflict=${counts.realConflict} eol-conflict=${counts.eolConflict}`;
    let exitCode = 0;
    let expectation = null;
    if (args.expect) {
      const want = readExpected(args.expect);
      const mismatches = [];
      const seen = new Set();
      for (const r of rows) {
        seen.add(r.path);
        const w = want.get(r.path);
        if (!w) { mismatches.push(`${r.path}: not in the expected trial (got conflicts=${r.conflicts} ${r.cls})`); continue; }
        if (w.conflicts !== r.conflicts || w.cls !== r.cls) {
          mismatches.push(`${r.path}: expected conflicts=${w.conflicts} ${w.cls}, got conflicts=${r.conflicts} ${r.cls}`);
        }
      }
      for (const p of want.keys()) if (!seen.has(p)) mismatches.push(`${p}: in the expected trial but not rehearsed`);
      expectation = { file: path.resolve(args.expect), rows: want.size, mismatches };
      if (mismatches.length) exitCode = 1;
    }

    const report = {
      command: 'rehearse', repo: REPO_ROOT, from, fromSha, to, toSha, ours: oursRef, oursSha,
      selection: args.paths ? `listed:${path.resolve(args.paths)}` : 'stock-and-lu-changed',
      eolClassification: args['eol-file'] ? `listed:${path.resolve(args['eol-file'])}` : 'computed-crlf-vs-base',
      rows: rows.length, summary, counts, byKind, expectation,
      conflicts: rows.filter((r) => r.conflicts !== 0)
        .sort((a, b) => b.conflicts - a.conflicts || a.path.localeCompare(b.path)),
      all: rows,
    };

    if (args.tsv) {
      fs.writeFileSync(args.tsv, rows.map((r) => `${r.path}\t${r.conflicts}\t${r.cls}`).join('\n') + '\n');
    }
    if (args.report) {
      const lines = [
        `# Port rehearsal: ${from} -> ${to}`,
        '',
        `- base: \`${from}\` ${fromSha}`,
        `- target: \`${to}\` ${toSha}`,
        `- LU side: \`${oursRef}\` ${oursSha}`,
        `- selection: ${report.selection}`,
        `- EOL classification: ${report.eolClassification}`,
        '',
        `**${summary}**`,
        '',
        `Conflict rows: ${counts.conflict} (${counts.realConflict} real, ${counts.eolConflict} EOL-only).`,
        '',
        '| conflicts | class | kind | path |',
        '| ---: | --- | --- | --- |',
        ...report.conflicts.map((r) => `| ${r.conflicts} | ${r.cls} | ${r.kind} | ${r.path} |`),
        '',
      ];
      if (expectation) {
        lines.push(`Expectation \`${expectation.file}\`: ${expectation.mismatches.length ? `DRIFT (${expectation.mismatches.length})` : 'matched'}.`, '');
        for (const m of expectation.mismatches.slice(0, 40)) lines.push(`- ${m}`);
      }
      fs.writeFileSync(args.report, lines.join('\n'));
    }

    if (args.json) console.log(JSON.stringify(report, null, 2));
    else {
      console.log(`from     ${from} ${fromSha}`);
      console.log(`to       ${to} ${toSha}`);
      console.log(`ours     ${oursRef} ${oursSha}`);
      console.log(`selection ${report.selection}`);
      console.log(summary);
      console.log(`kinds    ${Object.entries(byKind).map(([k, n]) => `${k}:${n}`).join(' ')}`);
      if (expectation) {
        console.log(`expect   ${expectation.mismatches.length ? `DRIFT in ${expectation.mismatches.length} row(s)` : `matched ${expectation.rows} recorded row(s)`}`);
        for (const m of expectation.mismatches.slice(0, 20)) console.log(`  ${m}`);
      }
      for (const r of report.conflicts.slice(0, 40)) console.log(`  ${String(r.conflicts).padStart(3)} ${r.cls.padEnd(7)} ${r.kind.padEnd(14)} ${r.path}`);
      if (report.conflicts.length > 40) console.log(`  ... and ${report.conflicts.length - 40} more conflict rows`);
    }
    return exitCode;
  } finally {
    try { fs.rmSync(workdir, { recursive: true, force: true }); } catch { /* own scratch */ }
  }
}

// ---------------------------------------------------------------------------

function main(argv) {
  const args = parseArgs(argv);
  if (args.help) { usage(); return 0; }
  const cmd = args._[0];
  if (cmd === 'make-tag') return makeTag(args);
  if (cmd === 'rehearse') return rehearse(args);
  usage();
  die(`unknown command: ${cmd || '(none)'}`);
}

try {
  process.exitCode = main(process.argv);
} catch (e) {
  console.error(`port-next: ${e.message}`);
  process.exitCode = e.exitCode || 2;
}
