"use strict";

// Plays an eve.js hacking board the way a player would (step 3, phase 5):
// only from what a player sees (revealed tiles, the distance indicators the
// flipped segments give, the virus's own inventory). The board engine is
// eve.js's own (services/exploration/hackingBoardEngine) and is injected,
// so this file is pure. Ported from the explorer spike run on gridcheck on
// 2026-11-10 (19 cases x 500 boards, about 100 ms a board).
//
// Settlement is the caller's job: the engine only says "won" or "lost".

const key = (coord) => coord.join(",");

// Breadth-first hop counts from start, keyed "x,y": what the engine's
// distances(tiles, start) returns, walked over near() instead of a scan.
function distancesFrom(start, near) {
  const result = new Map([[key(start.coord.items), 0]]);
  const queue = [start];
  for (let i = 0; i < queue.length; i += 1) {
    const here = result.get(key(queue[i].coord.items));
    for (const node of near(queue[i])) {
      const own = key(node.coord.items);
      if (result.has(own)) continue;
      result.set(own, here + 1);
      queue.push(node);
    }
  }
  return result;
}

// Coordinate key -> neighbour coordinate keys, in engine.neighbours order. A
// board's tiles never change places (the engine builds them once in create
// and step only copies them), so this is asked of the engine once per board.
// The engine's neighbours() scans every tile per call, and the turn loop asks
// for neighbours several times per tile per turn.
function neighbourIndex(engine, tiles) {
  return new Map(tiles.map((tile) => [
    key(tile.coord.items),
    engine.neighbours(tiles, tile).map((entry) => key(entry.coord.items)),
  ]));
}

// engine: { create, step, publicTile, neighbours, constants }
// Returns { outcome: "won" | "lost" | "stuck" | "timeout", turns, endCoherence }.
function solve(engine, board, opts = {}) {
  const maxTurns = opts.maxTurns || 400;
  const startKey = key(board.startCoord);
  const indicator = new Map();
  let current = board;
  let turns = 0;
  const visible = () => current.tiles.map(engine.publicTile);
  const act = (action) => {
    const result = engine.step(current, action);
    current = result.board;
    for (const event of result.events) {
      if (event.eventID === engine.constants.EVENT_DISTANCEINDICATOR) {
        indicator.set(key(event.eventData.coord.items), event.eventData.distanceIndicator);
      }
    }
    turns += 1;
    return result;
  };
  const adjacency = neighbourIndex(engine, board.tiles);
  const neighbourKeys = (tile) => adjacency.get(key(tile.coord.items));

  while (!current.outcome && turns < maxTurns) {
    const tiles = visible();
    const byKey = new Map(tiles.map((tile) => [key(tile.coord.items), tile]));
    // The same tiles engine.neighbours(tiles, tile) returns, from the index.
    const near = (tile) => neighbourKeys(tile).map((neighbour) => byKey.get(neighbour));
    const isActiveDefence = (tile) => !tile.hidden && tile.type === 3 && tile.coherence > 0;
    // Within a turn the tiles are fixed, so each tile's answer is kept.
    const memo = (fn) => {
      const answers = new Map();
      return (tile) => {
        const own = key(tile.coord.items);
        if (!answers.has(own)) answers.set(own, fn(tile));
        return answers.get(own);
      };
    };
    const blocked = memo((tile) => (tile.hidden || tile.type !== 3) && near(tile).some(isActiveDefence));
    const accessible = memo((tile) => !blocked(tile) &&
      (!tile.hidden || near(tile).some((entry) => !entry.hidden && !blocked(entry))));
    const inventory = current.inventory;
    const slotOf = (subtype) => inventory.findIndex((slot) => slot.subtype === subtype && !slot.isInUse);
    const inUse = (subtype) => inventory.some((slot) => slot.subtype === subtype && slot.isInUse);
    const free = inventory.some((slot) => slot.subtype === -1);
    const coherence = current.virusCoherence;
    const strength = current.virusStrength;

    // 1. Self Repair when below 60% coherence.
    const repair = slotOf(0);
    if (repair >= 0 && coherence < 0.6 * current.virusInitialCoherence && !inUse(0)) {
      act({ kind: "virusUtility", index: repair });
      continue;
    }
    // 2. Pick up utilities and open data caches while a slot is free.
    const utility = tiles.find((tile) => !tile.hidden && tile.type === 5 && accessible(tile));
    if (utility && free) {
      act({ kind: "click", coord: utility.coord.items });
      continue;
    }
    const cache = tiles.find((tile) => !tile.hidden && tile.type === 6 && accessible(tile));
    if (cache && free) {
      act({ kind: "click", coord: cache.coord.items });
      continue;
    }

    const hitsToKill = (tile) => Math.ceil(tile.coherence / strength);
    const costOf = (tile) => (hitsToKill(tile) - 1) * tile.strength; // damage taken before it dies
    const attack = (tile) => {
      const coord = tile.coord.items;
      const kernelRot = slotOf(1);
      const secondaryVector = slotOf(2);
      const shield = slotOf(3);
      if (costOf(tile) >= coherence * 0.5) {
        if (kernelRot >= 0) {
          act({ kind: "utility", index: kernelRot, coord });
          act({ kind: "click", coord });
          return;
        }
        if (secondaryVector >= 0) {
          act({ kind: "utility", index: secondaryVector, coord });
          act({ kind: "click", coord });
          return;
        }
        if (shield >= 0 && !inUse(3)) {
          act({ kind: "virusUtility", index: shield });
          return;
        }
        if (repair >= 0 && !inUse(0)) {
          act({ kind: "virusUtility", index: repair });
          return;
        }
      }
      act({ kind: "click", coord });
    };

    // 3. The core is reachable: attack it.
    const core = tiles.find((tile) => !tile.hidden && tile.type === 2 && accessible(tile));
    if (core) {
      attack(core);
      continue;
    }

    // 4. Explore: the lowest distance indicator among revealed neighbours,
    // preferring tiles far from the start.
    const hidden = tiles.filter((tile) => tile.hidden && accessible(tile));
    if (hidden.length) {
      const startTile = byKey.get(startKey);
      const distance = distancesFrom(startTile, near);
      const score = (tile) => {
        const indicators = neighbourKeys(tile).map((neighbour) => (indicator.has(neighbour) ? indicator.get(neighbour) : 9));
        return Math.min(9, ...indicators) * 100 - (distance.get(key(tile.coord.items)) || 0);
      };
      hidden.sort((left, right) => score(left) - score(right));
      act({ kind: "click", coord: hidden[0].coord.items });
      continue;
    }
    // 5. Otherwise the cheapest accessible defence (restoration nodes first).
    const defences = tiles.filter((tile) => isActiveDefence(tile) && accessible(tile));
    if (!defences.length) break; // stuck
    defences.sort((left, right) => ((right.subtype === 103) - (left.subtype === 103)) || (costOf(left) - costOf(right)));
    attack(defences[0]);
  }
  return { outcome: current.outcome || (turns >= maxTurns ? "timeout" : "stuck"), turns, endCoherence: current.virusCoherence };
}

// Plays n boards of one case (a fit's analyzer at one tier): the spike's
// win-rate measurement, kept for the tests.
function runCase(engine, { difficulty, coherence, strength, slots = 3, n = 500, seed0 = 1 }) {
  const out = { won: 0, lost: 0, stuck: 0, timeout: 0, turns: 0 };
  for (let i = 0; i < n; i += 1) {
    const board = engine.create({ difficulty, seed: seed0 + i * 7919, coherence, strength, slots });
    const result = solve(engine, board);
    out[result.outcome] += 1;
    out.turns += result.turns;
  }
  return {
    difficulty, coherence, strength, slots, n,
    winRate: Number(((out.won / n) * 100).toFixed(1)),
    lost: out.lost, stuck: out.stuck, timeout: out.timeout,
    avgTurns: Number((out.turns / n).toFixed(1)),
  };
}

module.exports = { solve, runCase, _distancesFrom: distancesFrom, _neighbourIndex: neighbourIndex };
