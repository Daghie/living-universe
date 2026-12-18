// ---- Jumps from your location, and the best deal per jump (#531 polish item 3, owner 17 Nov) ----
// Gate jumps come from the star map the page already loads (map.json, built from the SDE's
// stargates by build_map.js), so no new data and no server call. A breadth-first walk from your
// system gives every system's jump count once per location; the order book rows then get a
// "jumps" and an "ISK per jump" figure.
//
// What "ISK per jump" means, per side:
//   sellers (you buy):  (price at the nearest seller - this price) x quantity here / jumps
//   buyers  (you sell): (this price - price at the nearest buyer)  x quantity here / jumps
// "Nearest" is the fewest jumps, cheapest (sellers) or dearest (buyers) among those; an order in
// your own system counts as 1 jump so the figure never divides by zero. Only orders that beat the
// nearest one score above zero; the best is marked.
//
// Shared by both Monitor pages, so it imports nothing.

const n = (value) => Math.max(0, Math.trunc(Number(value) || 0));

/** Neighbours by system ID from a star map payload: { systems: [[id, ...], ...], edges: [[i, j], ...] }. */
export function neighboursFromMap(map) {
  if (!map || !Array.isArray(map.systems) || !Array.isArray(map.edges)) return () => [];
  const ids = map.systems.map((row) => n(row && row[0]));
  const adjacency = new Map();
  const link = (a, b) => {
    if (!adjacency.has(a)) adjacency.set(a, []);
    adjacency.get(a).push(b);
  };
  for (const [left, right] of map.edges) {
    const a = ids[left], b = ids[right];
    if (!a || !b) continue;
    link(a, b);
    link(b, a);
  }
  return (systemID) => adjacency.get(n(systemID)) || [];
}

/** Jumps from `start` to every reachable system: Map(systemID -> jumps). */
export function jumpsFrom(start, neighbours, limit = 10_000) {
  const origin = n(start);
  const jumps = new Map();
  if (!origin) return jumps;
  jumps.set(origin, 0);
  const queue = [origin];
  for (let head = 0; head < queue.length && jumps.size < limit; head += 1) {
    const here = queue[head];
    const next = jumps.get(here) + 1;
    for (const other of neighbours(here) || []) {
      if (jumps.has(other)) continue;
      jumps.set(other, next);
      queue.push(other);
    }
  }
  return jumps;
}

/**
 * One side's rows with `jumps` (null when unreachable or unknown) and `perJump` (ISK per jump
 * against the nearest order; 0 when it does not beat it), and `bestPerJump` on the best row.
 */
export function annotateJumps(rows, side, jumps) {
  const list = (rows || []).map((row) => {
    const value = jumps && jumps.has(n(row.systemID)) ? jumps.get(n(row.systemID)) : null;
    return { ...row, jumps: value };
  });
  const reachable = list.filter((row) => row.jumps !== null);
  if (!reachable.length) return list.map((row) => ({ ...row, perJump: null, bestPerJump: false }));
  const fewest = Math.min(...reachable.map((row) => row.jumps));
  const nearest = reachable.filter((row) => row.jumps === fewest);
  const baseline = side === "buy"
    ? Math.max(...nearest.map((row) => Number(row.price) || 0))
    : Math.min(...nearest.map((row) => Number(row.price) || 0));
  let best = null;
  const scored = list.map((row) => {
    if (row.jumps === null) return { ...row, perJump: null, bestPerJump: false };
    const gainPerUnit = side === "buy" ? (Number(row.price) || 0) - baseline : baseline - (Number(row.price) || 0);
    const perJump = Math.max(0, gainPerUnit) * n(row.volumeLeft) / Math.max(1, row.jumps);
    const scoredRow = { ...row, perJump, bestPerJump: false };
    if (perJump > 0 && (!best || perJump > best.perJump)) best = scoredRow;
    return scoredRow;
  });
  if (best) best.bestPerJump = true;
  return scored;
}
