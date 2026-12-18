"use strict";

require("./helpers/testEnv")();

// The solver's neighbour index gives the engine's own answers. Against a real
// eve.js tree (EVEJS_REPO_ROOT, e.g. D:\evet-gridcheck); without it this skips.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { solve, _distancesFrom, _neighbourIndex } = require("../src/_secondary/playerCorporations/explore/hackSolver");

const root = process.env.EVEJS_REPO_ROOT;
const enginePath = root ? path.join(root, "server", "src", "services", "exploration", "hackingBoardEngine.js") : "";
const skip = !root ? "EVEJS_REPO_ROOT not set"
  : fs.existsSync(enginePath) ? false : `no hackingBoardEngine.js in EVEJS_REPO_ROOT (${enginePath})`;
const key = (tile) => tile.coord.items.join(",");

test("neighbours and distances over the index equal the engine's, from every tile", { skip }, () => {
  const engine = require(enginePath);
  for (const [difficulty, seed] of [[1, 11], [3, 22], [5, 33]]) {
    const tiles = engine.create({ difficulty, seed, coherence: 60, strength: 30, slots: 4 }).tiles.map(engine.publicTile);
    const byKey = new Map(tiles.map((tile) => [key(tile), tile]));
    const index = _neighbourIndex(engine, tiles);
    const near = (tile) => index.get(key(tile)).map((k) => byKey.get(k));
    for (const start of tiles) {
      assert.deepEqual(near(start), engine.neighbours(tiles, start));
      assert.deepEqual(
        [..._distancesFrom(start, near)].sort(),
        [...engine.distances(tiles, start)].sort(),
      );
    }
  }
});

// Outcomes the solver gave on these boards before the index (origin/main at
// 29b2efb): the index must not change a decision.
const REFERENCE = [
  [{ difficulty: 1, seed: 11, coherence: 40, strength: 20, slots: 3 }, { outcome: "won", turns: 57, endCoherence: 28 }],
  [{ difficulty: 3, seed: 22, coherence: 60, strength: 30, slots: 4 }, { outcome: "lost", turns: 65, endCoherence: 0 }],
  [{ difficulty: 5, seed: 33, coherence: 80, strength: 40, slots: 5 }, { outcome: "lost", turns: 103, endCoherence: 0 }],
  [{ difficulty: 4, seed: 44, coherence: 30, strength: 10, slots: 2 }, { outcome: "lost", turns: 57, endCoherence: 0 }],
];

test("seeded boards play out exactly as before the index", { skip }, () => {
  const engine = require(enginePath);
  for (const [options, expected] of REFERENCE) {
    assert.deepEqual(solve(engine, engine.create(options)), expected, JSON.stringify(options));
  }
});
