'use strict';

// Rows for port-next.js. The first two replay the 261126.2 trial that recorded
// 116 real clean / 79 EOL-only clean / 30 real conflicts / 1 EOL-only conflict;
// the third proves make-tag commits the release's exact bytes and will not move
// an existing baseline tag.
//
//   node --test tools/xeve-port/port-next.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const TOOL = path.join(__dirname, 'port-next.js');
const FIX = path.join(__dirname, 'fixtures');
const TMP_ROOT = path.join(REPO_ROOT, '.tmp', 'portease-tests');

function scratch(name) {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  return fs.mkdtempSync(path.join(TMP_ROOT, `${name}-${process.pid}-`));
}

function run(args, env = {}) {
  return spawnSync(process.execPath, [TOOL, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, ...env },
  });
}

function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout;
}

test('rehearse reproduces the 261126.2 trial exactly', () => {
  const out = scratch('replay');
  try {
    const r = run([
      'rehearse', '--from', 'stock-261115.2', '--to', 'stock-261126.2', '--ours', '74b38254b',
      '--paths', path.join(FIX, 'trial-merge-261126.2.tsv'),
      '--eol-file', path.join(FIX, 'eol-only-mods-261126.2.txt'),
      '--expect', path.join(FIX, 'trial-merge-261126.2.tsv'),
      '--out', out,
    ]);
    assert.equal(r.status, 0, r.stderr || r.stdout);
    assert.match(r.stdout, /paths=226 real-clean=116 eol-clean=79 real-conflict=30 eol-conflict=1/);
    assert.match(r.stdout, /expect {3}matched 226 recorded row\(s\)/);
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test('rehearse fails loudly when the recorded trial drifts', () => {
  const out = scratch('drift');
  try {
    const rows = fs.readFileSync(path.join(FIX, 'trial-merge-261126.2.tsv'), 'utf8').split('\n');
    const i = rows.findIndex((l) => /\t0\treal$/.test(l));
    assert.notEqual(i, -1, 'fixture must contain a clean real row to mutate');
    const [p] = rows[i].split('\t');
    rows[i] = `${p}\t2\treal`;
    const mutated = path.join(out, 'mutated.tsv');
    fs.writeFileSync(mutated, rows.join('\n'));
    const r = run([
      'rehearse', '--from', 'stock-261115.2', '--to', 'stock-261126.2', '--ours', '74b38254b',
      '--paths', path.join(FIX, 'trial-merge-261126.2.tsv'),
      '--eol-file', path.join(FIX, 'eol-only-mods-261126.2.txt'),
      '--expect', mutated,
      '--out', out,
    ]);
    assert.equal(r.status, 1, 'a drifted expectation must fail the rehearsal');
    assert.match(r.stdout, /DRIFT/);
    assert.ok(r.stdout.includes(`${p}: expected conflicts=2 real, got conflicts=0 real`), r.stdout);
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test('make-tag commits the exact release bytes and refuses to move a tag', () => {
  const out = scratch('make-tag');
  const repo = path.join(out, 'repo');
  const tree = path.join(out, 'release');
  try {
    fs.mkdirSync(repo, { recursive: true });
    git(repo, ['init', '-q']);
    git(repo, ['config', 'user.email', 'portease@example.invalid']);
    git(repo, ['config', 'user.name', 'portease test']);
    // A checkout filter, so hash-object without --no-filters really rewrites CRLF
    // bytes and the raw-blob assert below can go red. The release tree is outside the
    // scratch repo, and git reads attributes for such a path from the path's own
    // ancestors (this worktree's root .gitattributes says `* -text`), so the rule goes
    // in the scratch dir above both repo/ and release/.
    git(repo, ['config', 'core.autocrlf', 'true']);
    fs.writeFileSync(path.join(out, '.gitattributes'), '* text=auto\n');
    git(repo, ['commit', '--allow-empty', '-qm', 'base']);
    git(repo, ['tag', 'stock-9.9.8']);

    fs.mkdirSync(path.join(tree, 'config'), { recursive: true });
    fs.mkdirSync(path.join(tree, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(tree, 'config', 'version.json'), '{"evejsVersion":"9.9.9"}\n');
    fs.writeFileSync(path.join(tree, 'crlf.txt'), 'one\r\ntwo\r\n');
    fs.writeFileSync(path.join(tree, 'bin', 'run.sh'), '#!/bin/sh\necho hi\n');
    fs.chmodSync(path.join(tree, 'bin', 'run.sh'), 0o755);

    const r = run([
      'make-tag', '--dir', tree, '--tag', 'stock-9.9.9', '--parent', 'stock-9.9.8', '--out', path.join(out, 'scratch'),
    ], { XEVE_PORT_REPO: repo });
    assert.equal(r.status, 0, r.stderr || r.stdout);
    assert.match(r.stdout, /pristine-byte check: pass/);

    const raw = git(repo, ['cat-file', 'blob', 'stock-9.9.9:crlf.txt']);
    assert.equal(raw, 'one\r\ntwo\r\n', 'the tag must carry the release CRLF bytes, not a checkout-normalised copy');
    assert.match(git(repo, ['ls-tree', 'stock-9.9.9', 'bin/run.sh']), /^100755 /);
    assert.equal(git(repo, ['rev-parse', 'stock-9.9.9^']).trim(), git(repo, ['rev-parse', 'stock-9.9.8']).trim());

    const again = run([
      'make-tag', '--dir', tree, '--tag', 'stock-9.9.9', '--parent', 'stock-9.9.8', '--out', path.join(out, 'scratch2'),
    ], { XEVE_PORT_REPO: repo });
    assert.equal(again.status, 2);
    assert.match(again.stderr, /already exists/);

    const badName = run([
      'make-tag', '--dir', tree, '--tag', 'not-a-stock-tag', '--parent', 'stock-9.9.8', '--out', path.join(out, 'scratch3'),
    ], { XEVE_PORT_REPO: repo });
    assert.equal(badName.status, 2);
    assert.match(badName.stderr, /stock-\*/);
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});
