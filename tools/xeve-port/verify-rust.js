// Step 5 verification: the Rust market side.
//
// The JS half of this port has no compiler, so every static check on it is a proxy for one. The
// Rust half has a real one, and it is a far better oracle than anything in verify-merged.js -
// which is exactly why it matters that the four .rs files sat unbuilt until step 5. The moment
// something built them it found a step-3 defect that had been invisible for two steps:
// tools/market-seed/src/main.rs carried TWO `#[cfg(test)] mod tests` blocks, one from each side,
// and the mod's one called build_region_seed_plans - a function 0.12.6 deleted. The binary
// target compiled fine, because #[cfg(test)] is not compiled for it. Only --all-targets sees it.
//
//   node verify-rust.js
const fs = require('fs'), path = require('path'), cp = require('child_process');
const PORT = path.resolve(__dirname, '..', '..').split(path.sep).join('/');
const P = require(path.join(__dirname, 'paths.js'));
const FRESH = P.FRESH;
const PATCHES = P.PATCHES;
// The commit holding the untouched 0.12.6 copy, before any port step ran.
const BASELINE_REV = '17a6c99';

let pass = 0, fail = 0;
function check(label, cond, detail) {
  if (cond) { pass++; console.log('  PASS  ' + label); }
  else {
    fail++;
    console.log('  FAIL  ' + label +
      (detail ? '\n        ' + String(detail).split('\n').join('\n        ') : ''));
  }
}
function cargo(cwd, args) {
  try {
    return { ok: true, out: cp.execFileSync('cargo', args,
      { cwd: path.join(PORT, cwd), encoding: 'utf8', stdio: 'pipe', maxBuffer: 1 << 29 }) };
  } catch (error) {
    return { ok: false, out: String(error.stdout || '') + String(error.stderr || '') };
  }
}

const man = JSON.parse(fs.readFileSync(path.join(PATCHES, 'manifest.json'), 'utf8'));
const rs = man.files.filter((f) => f.kind !== 'added' && f.path.endsWith('.rs')).map((f) => f.path);

console.log('\nA. the four Rust files the mod modifies are merged');
check('all 4 present', rs.length === 4 && rs.every((p) => fs.existsSync(path.join(PORT, p))),
  rs.join('; '));
const markers = rs.filter((p) =>
  /^<{7}|^\|{7}|^={7}$|^>{7}/m.test(fs.readFileSync(path.join(PORT, p), 'utf8')));
check('no conflict markers remain', markers.length === 0, markers.join('; '));
// Step 5 is the last of the four. None may still be byte-identical to stock 0.12.6 - that would
// mean the mod's hooks never landed.
const unchanged = rs.filter((p) => fs.existsSync(path.join(FRESH, p)) &&
  fs.readFileSync(path.join(PORT, p)).equals(fs.readFileSync(path.join(FRESH, p))));
check('all 4 differ from stock ' + P.CURRENT_STOCK, unchanged.length === 0, unchanged.join('; '));

console.log('\nB. line endings survived');
// Same rule as verify-merged.js check C: count MINORITY-convention lines against the pristine
// baseline, and additionally reject a flipped dominant convention. state.rs is the sharp case -
// 0.12.6's copy is pure LF while both the 3.1 baseline and the mod's copy are pure CRLF, so a
// merge that wrote the wrong convention would rewrite all 3,933 lines and bury the real change.
const CR = String.fromCharCode(13), LF = String.fromCharCode(10);
const crlfLines = (s) => s.split(CR + LF).length - 1;
const lfOnly = (s) => (s.split(LF).length - 1) - crlfLines(s);
const eolDamage = [];
for (const p of rs) {
  const now = fs.readFileSync(path.join(PORT, p), 'utf8');
  let orig;
  try {
    orig = cp.execFileSync('git', ['show', BASELINE_REV + ':' + p],
      { cwd: PORT, encoding: 'utf8', maxBuffer: 1 << 29 });
  } catch (error) { continue; }
  const crlfDominant = crlfLines(orig) * 2 > (orig.split(LF).length - 1);
  const was = crlfDominant ? lfOnly(orig) : crlfLines(orig);
  const has = crlfDominant ? lfOnly(now) : crlfLines(now);
  if ((crlfLines(now) * 2 > (now.split(LF).length - 1)) !== crlfDominant) {
    eolDamage.push(p + ': dominant convention flipped');
  } else if (was > 0 && (has === 0 || has < was * 0.85)) {
    eolDamage.push(p + ': ' + was + ' -> ' + has + ' minority-convention lines');
  }
}
check('no file flipped convention or lost its minority endings', eolDamage.length === 0,
  eolDamage.join('; '));

console.log('\nC. rustfmt is clean');
// Both upstreams are rustfmt-clean at default settings, edition 2024 - checked against
// Fresh v0.12.6 and against patches/files/ directly. So drift here is a hand resolution that was
// never formatted, which is a cheap and reliable smell for a transcription slip.
const unformatted = [];
for (const p of rs) {
  try {
    cp.execFileSync('rustfmt', ['--edition', '2024', '--check', path.join(PORT, p)], { stdio: 'pipe' });
  } catch (error) { unformatted.push(p); }
}
check('all 4 files are rustfmt-clean', unformatted.length === 0, unformatted.join('; '));

console.log('\nD. everything compiles, warning-free');
// --all-targets, NOT a bare check: #[cfg(test)] code is invisible to the binary target, and the
// step-3 defect this script exists to catch lived entirely inside it.
for (const [dir, name] of [['externalservices/market-server', 'market-server'],
                           ['tools/market-seed', 'market-seed']]) {
  const r = cargo(dir, ['check', '--all-targets', '--message-format', 'short']);
  const noisy = r.out.split('\n').filter((l) => /(^|: )(error|warning)(\[|:)/.test(l.trim()));
  check(name + ' checks clean (--all-targets)', r.ok && noisy.length === 0,
    noisy.slice(0, 10).join('\n') || (r.ok ? '' : r.out.split('\n').slice(-12).join('\n')));
}

console.log("\nE. both sides' tests exist and pass");
// The mod's Rust tests AND 0.12.6's, by name. Two of these files ended up with two `mod tests`
// blocks that had to be folded into one, and the cheapest way to "resolve" that is to delete one:
// it compiles, it passes, and it silently drops half the coverage. So pin the names.
const EXPECTED = [
  ['externalservices/market-server', ['test', '-p', 'market-common'], {
    // all three are 0.12.6's; the mod adds no tests to market-common
    'tests::seed_order_ids_are_positive_and_distinct': '0.12.6',
    'tests::seed_buy_order_ids_decode_to_station_and_type': '0.12.6',
    'tests::seed_sell_order_ids_decode_to_station_and_type': '0.12.6',
  }],
  ['externalservices/market-server', ['test'], {
    'state::tests::idempotent_fill_replays_without_decrementing_order_twice': '0.12.6',
    'state::tests::idempotent_seed_sell_fill_replays_without_decrementing_stock_twice': '0.12.6',
    'state::tests::cancelling_an_order_records_one_recoverable_terminal_event': '0.12.6',
    'state::tests::committed_adjustment_replays_after_restart_with_recomputed_price': 'mod',
    'state::tests::replay_still_rejects_identity_and_quantity_collisions': 'mod',
    'state::tests::omitted_create_only_flag_remains_a_normal_adjustment': 'mod',
    'state::tests::create_only_initialization_inserts_missing_stock_and_preserves_existing_rows': 'mod',
  }],
  ['tools/market-seed', ['test'], {
    'tests::nullable_item_name_uses_stable_type_id_label': '0.12.6',
    // Reconciled to 0.12.6's station-chunk seeding API in step 5. Its assertions are unchanged,
    // so it still proves exactly what the mod wrote it to prove.
    'tests::scoped_seed_keeps_unselected_station_topology_without_stocking_it': 'mod',
  }],
];
for (const [dir, args, expected] of EXPECTED) {
  const r = cargo(dir, args);
  const passed = new Set();
  for (const line of r.out.split('\n')) {
    const m = /^test (\S+) \.\.\. ok$/.exec(line.trim());
    if (m) passed.add(m[1]);
  }
  const missing = Object.keys(expected).filter((t) => !passed.has(t));
  const failed = r.out.split('\n').filter((l) => /^test result: FAILED/.test(l.trim()));
  const counts = Object.values(expected);
  check(dir + (args.includes('-p') ? ' -p market-common' : '') + ': ' +
    counts.filter((s) => s === 'mod').length + ' mod + ' +
    counts.filter((s) => s === '0.12.6').length + ' 0.12.6 test(s) pass',
    r.ok && missing.length === 0 && failed.length === 0,
    missing.map((t) => 'missing or failing: ' + t).join('\n') ||
    (r.ok ? '' : r.out.split('\n').slice(-12).join('\n')));
}

console.log("\nF. the unpatched seeders still build against the mod's market-common");
// market-seederv2 and v3 are NOT in the manifest, so nothing else in this port looks at them -
// but both depend on market-common, whose SCHEMA_SQL and shared types the mod rewrites. If the
// mod broke a consumer it does not own, this is where it shows.
for (const dir of ['tools/market-seederv2', 'tools/market-seederv3']) {
  const r = cargo(dir, ['check', '--all-targets', '--message-format', 'short']);
  check(dir.split('/').pop() + ' checks clean', r.ok, r.out.split('\n').slice(-10).join('\n'));
}

console.log('\n===== ' + pass + ' passed, ' + fail + ' failed =====');
process.exit(fail ? 1 : 0);
