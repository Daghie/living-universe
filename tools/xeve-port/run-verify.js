// Run Living Universe's verify*.js suite - the port's only real oracle.
//
// Mirrors what `xeve-patch verify --tests` does: each script runs as `node scripts/<name>` from
// the server root, in its OWN process. They set conflicting process.env feature gates at load
// time and cannot share one. Sequential, because they contend on the gameStore SQLite lease.
//
//   node run-verify.js                 every server/scripts/verify*.js on this tree
//   node run-verify.js --module xEve   just one module's scripts
//   node run-verify.js --filter Market substring match on the script name
//   node run-verify.js --timeout 180   per-script seconds (default 120)
//   node run-verify.js --junit out.xml also write a JUnit report
//
// --junit writes the same XML shape `node --test --test-reporter=junit` writes, which is what
// Nimbalyst's Tests panel reads. One <testcase> per verify script, named by the script, filed
// under its own path so a failure opens it. It is written on every exit path the summary is,
// so a truncated run still reports the scripts that did run.
const fs = require('fs'), path = require('path'), cp = require('child_process');
const { classify } = require('./classify-verify');
const P = require(path.join(__dirname, 'paths.js'));
const PORT = P.TREE.split(path.sep).join('/');
const MODULES = path.join(P.PATCHES, 'modules.json');
const SERVER_ROOT = path.join(PORT, 'server');

const argv = process.argv.slice(2);

// Anything not on this list is a typo or a flag from another tool. Taking the old
// behaviour - ignore it and run the whole suite - means `--help` starts a 40-minute run.
const KNOWN = ['module', 'filter', 'timeout', 'junit'];

function usage(stream = console.log) {
  stream('Run Living Universe\'s verify*.js suite.\n');
  stream('  node run-verify.js                 every server/scripts/verify*.js on this tree');
  stream('  node run-verify.js --module xEve   just one module\'s scripts (module from modules.json)');
  stream('  node run-verify.js --filter Market case-sensitive substring of the script FILENAME');
  stream('  node run-verify.js --timeout 180   per-script seconds (default 120)');
  stream('  node run-verify.js --junit out.xml also write a JUnit report\n');
  stream('Internal runner for a marked disposable installation. Provision one with:');
  stream('  node tools/xeve-port/verify-isolated.js --working-tree');
  stream('  docs/ISOLATED-VERIFICATION.md');
}

for (let i = 0; i < argv.length; i++) {
  const arg = argv[i];
  if (arg === '--help' || arg === '-h') { usage(); process.exit(0); }
  const name = arg.startsWith('--') ? arg.slice(2) : null;
  if (name === null || !KNOWN.includes(name)) {
    console.error('run-verify: unrecognised argument "' + arg + '"\n');
    usage(console.error);
    process.exit(2);
  }
  if (!argv[i + 1] || argv[i + 1].startsWith('--')) {
    console.error('run-verify: --' + name + ' needs a value\n');
    usage(console.error);
    process.exit(2);
  }
  i++;
}

const flag = (name, dflt) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};
const moduleFilter = flag('module', null);
const nameFilter = flag('filter', null);
const timeoutMs = Number(flag('timeout', 120)) * 1000;
if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
  console.error('run-verify: --timeout must be positive seconds');
  process.exit(2);
}
const verifyRoot = process.env.EVEJS_VERIFY_ROOT;
if (!verifyRoot) {
  console.error('run-verify: use node tools/xeve-port/verify-isolated.js to provision a disposable install. This low-level runner does not write to played worlds.');
  process.exit(2);
}
require('./isolated-paths').assertInstall(verifyRoot, P.TREE);
require('./isolated-network');
const junitPath = flag('junit', null);
const runStarted = Date.now();

// The candidate list is the tree's own scripts, not the overlay index.
//
// It used to be modules.json's per-module `verify` arrays, and that file is
// GENERATED FROM `prod` by tools/overlay/build-overlay.js. So a verify script
// written on `dev` was invisible to the runner until the overlay was next built
// and promoted - which is exactly the window in which you want to run it.
// verifyAllianceRoleAi.js and verifyAllianceAi.js both existed, ran and passed
// while `--filter` answered `no scripts selected`.
//
// modules.json is still read, for the one thing it is the authority on: which
// module owns a script. That is what `--module` selects on and what the
// by-module summary and the JUnit classname group by.
const SCRIPTS_DIR = path.join(SERVER_ROOT, 'scripts');
const idx = JSON.parse(fs.readFileSync(MODULES, 'utf8')).modules;
const owner = new Map();
for (const [name, mod] of Object.entries(idx)) {
  for (const s of (mod.verify || [])) owner.set(s.replace('server/scripts/', ''), name);
}

const UNCLASSIFIED = '(unclassified)';
const moduleOf = (script) => owner.get(script) || UNCLASSIFIED;

const found = fs.readdirSync(SCRIPTS_DIR).filter((name) => /^verify.*\.js$/.test(name)).sort();

// A script the index has never heard of is the case above: written on `dev` and
// not yet promoted. It runs - that is the whole point - but it is worth a line,
// because the other way to land here is a script that will FAIL the overlay
// build for want of a prefix rule in packaging/internal/modules/classify.go.
// The build already refuses an unclassified file; this agrees with it, quietly.
const unclassified = found.filter((s) => !owner.has(s));

// The reverse: the index names a script this tree does not have. That means the
// overlay was built from a `prod` carrying something this worktree does not, and
// silently running nothing for it is how a suite shrinks without anyone noticing.
const missing = [...owner.keys()].filter((s) => !found.includes(s)).sort();

let scripts = found;
const foundCount = scripts.length;
if (moduleFilter) scripts = scripts.filter((s) => moduleOf(s) === moduleFilter);
const afterModule = scripts.length;
if (nameFilter) scripts = scripts.filter((s) => s.includes(nameFilter));

if (!scripts.length) {
  // A flat `no scripts selected` reads exactly like a typo, and it says the same
  // thing for a filter that matched nothing as for a filter that matched
  // something the other filter then removed. Name the one that emptied the list.
  console.error('no scripts selected: ' + foundCount + ' verify scripts in ' + SCRIPTS_DIR);
  if (moduleFilter && afterModule === 0) {
    console.error('  --module ' + moduleFilter + ' matched none of: ' +
      [...new Set(found.map(moduleOf))].sort().join(', '));
  } else if (nameFilter) {
    console.error('  --filter ' + nameFilter + ' is a case-sensitive substring of the FILENAME; ' +
      'it matched none of the ' + afterModule + ' scripts left after --module');
  }
  process.exit(2);
}

if (unclassified.length) {
  console.log('note: ' + unclassified.length + ' script(s) have no module in modules.json, which ' +
    'is generated from prod - expected for a script written on dev. Running them anyway:');
  for (const s of unclassified) console.log('  ' + s);
}
if (missing.length) {
  console.log('note: ' + missing.length + ' script(s) named in modules.json are not on this tree ' +
    'and cannot run: ' + missing.join(', '));
}

// On Windows, several scripts tear down a temp dir in a `finally` and hit EPERM because a handle
// on the SQLite file outlives the close. A throw from `finally` REPLACES the exception from
// `try`, so that EPERM overwrites the script's real result - a genuine assertion failure and a
// clean pass both come out as EPERM. The shim makes only that rmSync tolerant.
const nodeArgs = process.platform === 'win32'
  ? ['--require', path.join(__dirname, 'win-temp-cleanup-shim.js')]
  : [];

console.log('Running ' + scripts.length + ' verify scripts from ' + SERVER_ROOT);
console.log('node ' + process.version + ', ' + (timeoutMs / 1000) + 's per-script timeout\n');

// The outer verifier owns and cleans tmp along with the disposable install.
const temporaryRoot = path.join(verifyRoot, 'tmp');
fs.mkdirSync(temporaryRoot, { recursive: true });
if (fs.lstatSync(temporaryRoot).isSymbolicLink()) {
  throw new Error(`Refusing linked input/output: ${temporaryRoot}`);
}
const snapshotParent = fs.mkdtempSync(path.join(temporaryRoot, 'snapshots-'));

const VERIFY_OWNER_LEASE_MS = 30_000;
// Consecutive timeouts almost always share one cause that outlives each script (a held
// lease, a dead daemon), so the rest of the run would only repeat it at full timeout cost.
const MAX_CONSECUTIVE_TIMEOUTS = 3;

const results = [];
let summarized = false;
let abortReason = null;

function checkpoint() {
  fs.writeFileSync(path.join(__dirname, 'verify-run.json'),
    JSON.stringify(results.map((r) => ({ ...r, classification: r.status === 'PASS' ? null : classify(r)[0], reason: r.status === 'PASS' ? null : classify(r)[1], out: r.out.slice(-4000) })), null, 1));
}

// The summary is the only part of this output anyone reads, and a run that dies partway -
// tool timeout, Ctrl-C, a backgrounded task reaped - used to print none of it and still look
// like a clean pass. Print it on every exit path we can reach, and say so when the run was
// truncated. (An uncaught throw is NOT one of them: node 24 takes the fatal-exception path
// and never fires 'exit', which is why the loop below is wrapped.)
process.on('exit', () => { summarize(); });
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
  process.on(signal, () => { process.exit(130); });
}

try {
for (const script of scripts) {
  const started = Date.now();
  let status, out = '';
  try {
    const child = cp.spawnSync(process.execPath, [...nodeArgs, 'scripts/' + script], {
      cwd: SERVER_ROOT, encoding: 'utf8', timeout: timeoutMs,
      maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'],
      // gameStore/persistenceRoles.js is NEW IN 0.12.6 - absent from 0.12.3.1 and 0.12.4.1.
      // Living Universe's suite was written before it existed, so no script sets an owner role
      // and every one that writes a runtime table dies as `reader`. server/index.js sets exactly
      // this, before any transitive gameStore import; a verify script driving those subsystems
      // is standing in for the world process, so it needs the same role.
      //
      // EVEJS_PERSISTENCE_WORKER flipped default between the two releases: 0.12.3.1 is
      // default-OFF (=== "1") and 0.12.6 is default-ON (!== "0"). With the worker on, a
      // flush leaves an unacknowledged in-flight operation and the next one is single-flighted
      // (blocked/pendingDirty); these scripts drive persistence synchronously on a FAKE clock,
      // so the mod stall detectors see minutes pass while no real acknowledgment can arrive.
      // Three LU scripts already set this themselves, which is what the rest assumed by
      // default. Restoring the 0.12.3.1 default is what the suite was written against - and it
      // does mean the suite does not exercise the worker handoff path.
      // REAL_WORLD_ACK: the suite is documented to run against a freshly generated database
      // with the server stopped, so writing the store it opened is the point. Without it every
      // one of the scripts opens with gameStore's real-world warning.
      // OWNER_LEASE_MS: a script that exits, or is killed, leaves its world owner row
      // leased, and the next script waits for that lease to run out. The production
      // lease is 120 s, the same as the default per-script timeout, so from the first
      // leaked lease on, every script waited it out, was killed, and leaked another:
      // 18 TIMEOUTs and a two-hour run on 2026-10-24. 30 s is what the suite passed
      // on before the production default rose.
      env: {
        ...process.env,
        EVEJS_SNAPSHOT_DIR: snapshotParent,
        ALLIANCE_AI_VERIFY_LIVE: '0',
        EVEJS_GAMESTORE_OWNER_ROLE: 'world',
        EVEJS_GAMESTORE_REAL_WORLD_ACK: '1',
        EVEJS_PERSISTENCE_WORKER: '0',
        EVEJS_PERSISTENCE_OWNER_LEASE_MS: String(VERIFY_OWNER_LEASE_MS),
      },
    });
    out = String(child.stdout || '') + String(child.stderr || '');
    if (child.error) out += '\n' + child.error.message;
    status = child.error && child.error.code === 'ETIMEDOUT' ? 'TIMEOUT'
      : child.status === 0 ? 'PASS' : 'FAIL';
  } catch (e) {
    out = String((e.stdout || '') + (e.stderr || ''));
    status = e.killed || e.signal === 'SIGTERM' ? 'TIMEOUT' : 'FAIL';
  }
  const ms = Date.now() - started;
  results.push({ script, module: moduleOf(script), status, ms, out });
  const logDir = path.join(verifyRoot, 'logs', 'scripts');
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(path.join(logDir, script + '.log'), out);
  checkpoint();
  if (junitPath) writeJUnit();
  const tag = status === 'PASS' ? 'PASS   ' : (status === 'TIMEOUT' ? 'TIMEOUT' : 'FAIL   ');
  console.log(tag + ' ' + String(ms).padStart(6) + 'ms  ' + script);
  const streak = results.slice(-MAX_CONSECUTIVE_TIMEOUTS);
  if (streak.length === MAX_CONSECUTIVE_TIMEOUTS && streak.every((r) => r.status === 'TIMEOUT')) {
    abortReason = MAX_CONSECUTIVE_TIMEOUTS + ' scripts in a row timed out, starting with ' +
      streak[0].script + '. Read its log, and the log of the script before it, under logs/scripts/.';
    console.log('ABORT   ' + abortReason);
    break;
  }
}
} catch (error) {
  console.error('\nrun-verify: the run itself failed - ' + (error && error.message));
}

// Classify failures. The point is to separate "this environment is not set up" from "the port is
// wrong" - they look identical in a raw stack trace, and the first kind vastly outnumbers the
// second on a fresh tree. ENV failures say nothing about the merge; PORT ones are the signal.
function reason(r) { return classify(r)[1]; }

function xml(s) { return String(s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/\r?\n/g, '&#10;'); }

// A script that never ran is reported as skipped rather than omitted: a truncated run that
// simply listed fewer tests would read as a smaller green suite, which is the one thing the
// INCOMPLETE line above exists to prevent.
function writeJUnit() {
  const lines = ['<?xml version="1.0" encoding="utf-8"?>', '<testsuites>'];
  const done = new Set(results.map((r) => r.script));
  for (const r of results) {
    const attrs = ' name="' + xml(r.script) + '" classname="' + xml(r.module) + '"' +
      ' time="' + (r.ms / 1000).toFixed(6) + '"' +
      ' file="' + xml(path.join(SERVER_ROOT, 'scripts', r.script)) + '"';
    if (r.status === 'PASS') { lines.push('\t<testcase' + attrs + '/>'); continue; }
    const [kind, why] = classify(r);
    lines.push('\t<testcase' + attrs + '>');
    lines.push('\t\t<failure type="' + xml(r.status === 'TIMEOUT' ? 'TIMEOUT' : kind) +
      '" message="' + xml(kind + ': ' + why) + '">');
    lines.push(xml(r.out.slice(-4000)).replace(/&#10;/g, '\n'));
    lines.push('\t\t</failure>');
    lines.push('\t</testcase>');
  }
  for (const script of scripts.filter((s) => !done.has(s))) {
    lines.push('\t<testcase name="' + xml(script) + '" classname="' + xml(moduleOf(script)) +
      '" time="0" file="' + xml(path.join(SERVER_ROOT, 'scripts', script)) + '">');
    lines.push('\t\t<skipped type="skipped" message="the run stopped before this script"/>');
    lines.push('\t</testcase>');
  }
  lines.push('\t<!-- tests ' + scripts.length + ' -->');
  lines.push('\t<!-- pass ' + results.filter((r) => r.status === 'PASS').length + ' -->');
  lines.push('\t<!-- fail ' + results.filter((r) => r.status !== 'PASS').length + ' -->');
  lines.push('\t<!-- skipped ' + (scripts.length - results.length) + ' -->');
  lines.push('\t<!-- duration_ms ' + (Date.now() - runStarted) + ' -->');
  lines.push('</testsuites>', '');
  fs.writeFileSync(junitPath, lines.join('\n'));
}


// Returns the exit code the run earned. Safe to call twice; the exit hook calls it for the
// paths that never reach the bottom of this file.
function summarize() {
  if (summarized) return 0;
  summarized = true;
  const failed = results.filter((r) => r.status !== 'PASS');
  const truncated = results.length < scripts.length;
  console.log('\n' + '='.repeat(78));
  const byModule = {};
  for (const r of results) {
    byModule[r.module] = byModule[r.module] || { pass: 0, total: 0 };
    byModule[r.module].total++;
    if (r.status === 'PASS') byModule[r.module].pass++;
  }
  console.log('by module:');
  for (const [m, s] of Object.entries(byModule).sort()) {
    console.log('  ' + m.padEnd(22) + s.pass + '/' + s.total);
  }
  if (failed.length) {
    const env = failed.filter((r) => classify(r)[0] === 'ENV');
    const teardown = failed.filter((r) => classify(r)[0] === 'TEARDOWN');
    const port = failed.filter((r) => classify(r)[0] === 'PORT');
    if (teardown.length) {
      console.log('\nTEARDOWN - the verification passed, only the exit code is wrong (' + teardown.length + '):');
      for (const r of teardown) console.log('  ' + r.script);
    }
    if (port.length) {
      console.log('\nPORT failures - the suite disagrees with the merged code (' + port.length + '):');
      for (const r of port) {
        console.log('  ' + r.module.padEnd(20) + r.script);
        console.log('      ' + reason(r));
      }
    }
    if (env.length) {
      console.log('\nENV failures - prerequisite missing, says nothing about the port (' + env.length + '):');
      for (const r of env) console.log('  ' + r.script.padEnd(52) + reason(r));
    }
  }
  checkpoint();
  if (junitPath) writeJUnit();
  if (truncated) {
    const remaining = scripts.slice(results.length);
    console.log('\nINCOMPLETE - the run stopped after ' + results.length + ' of ' + scripts.length +
      ' scripts. This is NOT a pass. ' + remaining.length + ' never ran, starting at ' +
      remaining[0] + '.');
    if (abortReason) console.log('Stopped early: ' + abortReason);
  }
  console.log('\n' + results.filter((r) => r.status === 'PASS').length + '/' + scripts.length +
    ' passed   (full output in tools/xeve-port/verify-run.json)');
  return failed.length || truncated ? 1 : 0;
}

process.exit(summarize());
