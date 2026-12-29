'use strict';

// Where the port harness finds the things it compares against.
//
// These scripts used to reach out of the tree with `path.resolve(__dirname, '..','..','..','..')`
// and read sibling directories: evejs-living-universe-main/patches for the overlay, and
// EveJs/v0.12.3.1 and EveJs/Fresh v0.12.6 for the baselines. None of those directories exist
// now. The overlay lives inside the tree at packaging/patches, and the baselines are git tags.
//
// A tag is a better home for a baseline than a directory: it cannot be edited by accident, it
// is byte-verified by git rather than by trust, and a new upstream release becomes one more tag
// instead of one more copy of a server tree. The cost is that a baseline has to be materialized
// before it can be read as files, which is what `baseline()` does -- once, cached, into
// packaging/tmp/baselines, which is ignored.

const cp = require('child_process');
const fs = require('fs');
const path = require('path');

/** The worktree root -- prod/ or dev/, whichever this copy of the harness lives in. */
const TREE = path.resolve(__dirname, '..', '..');

/** The Living Universe overlay: patches/files, manifest.json, modules.json. */
const PATCHES = path.join(TREE, 'packaging', 'patches');

const BASELINE_CACHE = path.join(TREE, 'packaging', 'tmp', 'baselines');

/** Tags for the upstream releases this harness knows how to compare against. */
const TAGS = {
  '0.12.3.1': 'stock-0.12.3.1',
  '0.12.4.1': 'stock-0.12.4.1',
  '0.12.6': 'stock-0.12.6',
  '0.12.7': 'stock-0.12.7',
  '0.12.7.1': 'stock-0.12.7.1',
  '0.12.8': 'stock-0.12.8',
  '0.12.9-beta': 'stock-0.12.9-beta',
  '0.12.9': 'stock-0.12.9',
  '261018.1': 'stock-261018.1',
  '261028.1': 'stock-261028.1',
  '261108.1': 'stock-261108.1',
  '261115.2': 'stock-261115.2',
  '261126.2': 'stock-261126.2',
  '261130.2': 'stock-261130.2',
  '261223.2': 'stock-261223.2',
};

/**
 * The stock release the port currently sits on. Every verifier compares against this, so it
 * must track the tree: a `FRESH` left behind asks whether the port still matches a release it
 * is no longer built from, and the answer stops meaning anything. It was pinned to 0.12.6 for
 * the whole of the 0.12.7 cycle, which is why verify-config reported a stock key count and a
 * key delta that were both two releases stale.
 *
 * **Move this in the same change as the merge.** The port-time cost of forgetting is that
 * verify-added stops noticing an added file that upstream has since shipped itself, and
 * verify-merged and verify-rust compare against the wrong stock bytes.
 */
const CURRENT_STOCK = '261223.2';

/**
 * Check a stock tag out as files and return the directory, reusing an existing checkout.
 * Costs one `git worktree add` the first time and nothing after that.
 */
function baseline(tag) {
  const ref = TAGS[tag] || tag;
  const dest = path.join(BASELINE_CACHE, ref);
  if (fs.existsSync(path.join(dest, 'package.json'))) return dest;
  fs.mkdirSync(BASELINE_CACHE, { recursive: true });
  if (fs.existsSync(dest)) {
    cp.spawnSync('git', ['worktree', 'remove', '--force', dest], { cwd: TREE });
    fs.rmSync(dest, { recursive: true, force: true });
  }
  try {
    cp.execFileSync('git', ['worktree', 'add', '--detach', '--quiet', dest, ref], {
      cwd: TREE, stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    const detail = String((err.stderr || '') + (err.stdout || '')).trim();
    throw new Error(`cannot materialize baseline ${ref}: ${detail || err.message}`);
  }
  return dest;
}

/** Drop every cached baseline checkout. */
function clean() {
  if (!fs.existsSync(BASELINE_CACHE)) return;
  for (const name of fs.readdirSync(BASELINE_CACHE)) {
    const dest = path.join(BASELINE_CACHE, name);
    cp.spawnSync('git', ['worktree', 'remove', '--force', dest], { cwd: TREE });
    if (fs.existsSync(dest)) fs.rmSync(dest, { recursive: true, force: true });
  }
}

module.exports = {
  TREE,
  PATCHES,
  TAGS,
  baseline,
  clean,
  CURRENT_STOCK,
  // Named for the three the harness reads most, so a call site reads as what it means.
  get B31() { return baseline('0.12.3.1'); },
  get B41() { return baseline('0.12.4.1'); },
  get FRESH() { return baseline(CURRENT_STOCK); },
};
