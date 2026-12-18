// ---- Blob ----
// A set of systems, drawn as the region around them.
//
// The Territory map has to show the *shape* of a claim, and a claim is a set of
// system IDs -- nothing more. There is no polygon anywhere in the runtime to
// draw, so one has to be made, and the honest way to make it is to say what the
// outline means: a point is inside when it is close to enough of the set.
//
// This is the canvas answer to the SVG trick the design was drawn with, which
// was a Gaussian blur over a disc per member followed by an alpha threshold --
// blur, cut, and neighbouring discs merge into one region while an isolated one
// stays a bubble. That effect is a thresholded convolution, and a thresholded
// convolution is a contour of a scalar field. So the field is evaluated on a
// grid and marching squares walks the contour out of it.
//
// The important consequence is that this runs *once per selection*, in grid
// coordinates, and produces polygons. Pan and zoom are then `toScreen()` on the
// vertices, which costs nothing -- where the blur-and-threshold route would
// have had to redo per-pixel work on every frame of a drag.
//
// Nothing here touches the DOM or the panel. It takes points and returns rings.

// The kernel width, in SDE grid units. Stars on this SDE sit on a near-regular
// lattice about 56 units apart, so a kernel of 40 puts two *neighbouring*
// members comfortably over the threshold at their midpoint and two members two
// jumps apart comfortably under it. That is the whole tuning: adjacent members
// merge, a member on its own does not reach anybody.
export const BLOB_SIGMA = 40;
// Where the contour is cut. At this level a lone member is a disc of radius
// sigma * sqrt(ln(1/t)) ~= 23 units, which is under half the lattice spacing --
// so a bubble sits inside its own cell rather than touching its neighbours'.
export const BLOB_LEVEL = 0.72;
// How finely the field is sampled. Eight units is a seventh of the lattice
// spacing: fine enough that the fillet where two discs meet is a curve rather
// than a staircase, coarse enough that a 200-system claim is a few thousand
// cells rather than a few hundred thousand.
const CELL = 8;
// Past three sigma the kernel is worth 0.0001 and cannot move a contour cut at
// 0.72. Members further away than this are not summed at all, which is what
// keeps the cost proportional to the claim rather than to its bounding box.
//
// It is three times the *widest* kernel in the set rather than three times the
// default, because a point may carry its own width and one wider than the
// default would otherwise be cut off mid-kernel at a bucket edge. That does not
// draw a smaller blob; it draws a blob whose edge moves depending on where the
// bucket boundaries happened to fall, which is the kind of fault that looks
// like a tuning problem for a week.
const reachOf = (points) => {
  let widest = BLOB_SIGMA;
  for (const point of points) if (point[2] > widest) widest = point[2];
  return widest * 3;
};

// How far apart two members can be and still merge, which falls straight out of
// the tuning above: at the midpoint each contributes exp(-(d/2*sigma)^2) and the
// pair clears the cut when twice that reaches it. About 81 units on this SDE --
// a gate apart merges, two jumps apart does not. Exported because the Territory
// map has to group a claim into the lobes it will *look* like before it can
// decide which of them to join, and inferring that from the drawn rings would be
// a second implementation of this constant.
export const BLOB_MERGE_DISTANCE = 2 * BLOB_SIGMA * Math.sqrt(Math.log(2 / BLOB_LEVEL));

// The neck kernel: narrower than a member's, so a link between two lobes
// comes out as an isthmus about 44 units across against a lattice spacing of 56.
// That is the whole point of it being a separate width -- a neck drawn at
// full sigma would be indistinguishable from claimed ground, and the neck is
// a statement about a route rather than about a claim.
//
// "Neck" and not "corridor": a corridor in this server is a real thing, the
// lowsecCorridorPolicy.json membership that oreAnomalySecurityAuthority.js reads
// as SECURITY_TIER.LOWSEC_CORRIDOR. This is a drawing device with no runtime
// meaning at all, and the panel never displays the runtime corridors.
export const BLOB_LINK_SIGMA = 22;
// Sampling along a neck. Two kernels this width merge out to about 44 units
// apart, so 20 keeps the link solid with room to spare while a 30-jump route
// still costs a few hundred points rather than a few thousand.
const LINK_STEP = 20;

// Members bucketed by REACH-sized cells, so evaluating the field at a point
// only sums the members that could possibly contribute. Without it a claim
// spread across two regions costs (cells x members) and both are large.
function bucketize(points, reach) {
  const buckets = new Map();
  for (const point of points) {
    const key = Math.floor(point[0] / reach) + ":" + Math.floor(point[1] / reach);
    const bucket = buckets.get(key);
    if (bucket) bucket.push(point); else buckets.set(key, [point]);
  }
  return buckets;
}

function fieldAt(buckets, reach, x, y) {
  const cx = Math.floor(x / reach);
  const cy = Math.floor(y / reach);
  let total = 0;
  for (let ix = cx - 1; ix <= cx + 1; ix += 1) {
    for (let iy = cy - 1; iy <= cy + 1; iy += 1) {
      const bucket = buckets.get(ix + ":" + iy);
      if (!bucket) continue;
      for (const point of bucket) {
        // A third element is the member's own kernel width. Neck points
        // carry a narrower one; everything else is a member and gets the
        // lattice-tuned default.
        const sigma = point[2] || BLOB_SIGMA;
        const dx = (x - point[0]) / sigma;
        const dy = (y - point[1]) / sigma;
        const d2 = dx * dx + dy * dy;
        if (d2 > 9) continue;
        total += Math.exp(-d2);
      }
    }
  }
  return total;
}

// Where the contour crosses one cell edge. Linear interpolation between the two
// corner values, and it is written as a single function on purpose: two cells
// sharing an edge must produce the *same* point from the same two values, or
// the segments will not stitch and every blob comes out as open arcs.
function cross(ax, ay, av, bx, by, bv) {
  const t = (BLOB_LEVEL - av) / (bv - av);
  return [ax + (bx - ax) * t, ay + (by - ay) * t];
}

const key = (point) => point[0].toFixed(3) + "," + point[1].toFixed(3);

// The field sampled over the neighbourhood of a point set, on one of two
// anchorings.
//
// A set drawn on its own is sampled from its own bounding box, so the lattice
// travels with the points and the contour is exactly the same shape wherever
// the set sits. That is a property of what a contour *is*, and panelBlob's
// translation test holds it.
//
// A set drawn against others is sampled from the grid origin instead, so every
// set's corners land on the same lattice and one field can be compared with
// another cell for cell. The cost is that a region moved by a fraction of a
// cell is resampled a hair differently; the gain is a border two empires agree
// on, and only `blobPartition` pays it.
function sampleField(points, cell, shared = false) {
  const reach = reachOf(points);
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [x, y] of points) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  // One cell of slack past the reach, so the field is sampled as zero all the
  // way round and no contour can run off the edge of the grid unclosed.
  const col0 = shared ? Math.floor((minX - reach) / cell) - 1 : 0;
  const row0 = shared ? Math.floor((minY - reach) / cell) - 1 : 0;
  const x0 = shared ? col0 * cell : minX - reach - cell;
  const y0 = shared ? row0 * cell : minY - reach - cell;
  const cols = shared ? Math.ceil((maxX + reach) / cell) + 2 - col0
    : Math.ceil((maxX + reach + cell - x0) / cell) + 1;
  const rows = shared ? Math.ceil((maxY + reach) / cell) + 2 - row0
    : Math.ceil((maxY + reach + cell - y0) / cell) + 1;
  const buckets = bucketize(points, reach);
  const values = new Float32Array(cols * rows);
  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      values[row * cols + col] = fieldAt(buckets, reach, x0 + col * cell, y0 + row * cell);
    }
  }
  return { col0, row0, x0, y0, cols, rows, cell, values };
}

// Marching squares over one sampled field. Each cell contributes nothing, one
// segment, or -- in the two saddle cases -- two, and the saddle is resolved by
// the average of the four corners so that a narrow neck between two members
// joins rather than pinching into a crossing.
function contour(grid) {
  const { cols, rows, cell, values } = grid;
  const segments = [];
  for (let row = 0; row < rows - 1; row += 1) {
    for (let col = 0; col < cols - 1; col += 1) {
      const tl = values[row * cols + col];
      const tr = values[row * cols + col + 1];
      const br = values[(row + 1) * cols + col + 1];
      const bl = values[(row + 1) * cols + col];
      let code = 0;
      if (tl >= BLOB_LEVEL) code |= 8;
      if (tr >= BLOB_LEVEL) code |= 4;
      if (br >= BLOB_LEVEL) code |= 2;
      if (bl >= BLOB_LEVEL) code |= 1;
      if (code === 0 || code === 15) continue;

      const lx = grid.x0 + col * cell;
      const ly = grid.y0 + row * cell;
      const rx = lx + cell;
      const by = ly + cell;
      const top = () => cross(lx, ly, tl, rx, ly, tr);
      const right = () => cross(rx, ly, tr, rx, by, br);
      const bottom = () => cross(lx, by, bl, rx, by, br);
      const left = () => cross(lx, ly, tl, lx, by, bl);

      // Wound so that the inside is on the left of every segment, which is what
      // makes the ring orientation consistent and the even-odd fill correct.
      switch (code) {
        case 1: segments.push([left(), bottom()]); break;
        case 2: segments.push([bottom(), right()]); break;
        case 3: segments.push([left(), right()]); break;
        case 4: segments.push([right(), top()]); break;
        case 6: segments.push([bottom(), top()]); break;
        case 7: segments.push([left(), top()]); break;
        case 8: segments.push([top(), left()]); break;
        case 9: segments.push([top(), bottom()]); break;
        case 11: segments.push([top(), right()]); break;
        case 12: segments.push([right(), left()]); break;
        case 13: segments.push([right(), bottom()]); break;
        case 14: segments.push([bottom(), left()]); break;
        case 5:
        case 10: {
          const middle = (tl + tr + br + bl) / 4 >= BLOB_LEVEL;
          if (code === 5) {
            if (middle) { segments.push([left(), top()], [right(), bottom()]); }
            else { segments.push([left(), bottom()], [right(), top()]); }
          } else if (middle) {
            segments.push([top(), left()], [bottom(), right()]);
          } else {
            segments.push([top(), right()], [bottom(), left()]);
          }
          break;
        }
        default: break;
      }
    }
  }
  return stitch(segments);
}

// Stitch the segments into rings. Every segment's end is another segment's
// start exactly, because `cross` is deterministic on the two corner values --
// so this is a lookup rather than a nearest-point search.
function stitch(segments) {
  if (!segments.length) return [];
  const starts = new Map();
  for (const segment of segments) {
    const at = key(segment[0]);
    const list = starts.get(at);
    if (list) list.push(segment); else starts.set(at, [segment]);
  }
  const used = new Set();
  const rings = [];
  for (const segment of segments) {
    if (used.has(segment)) continue;
    const ring = [segment[0]];
    let current = segment;
    // Bounded by the segment count: a malformed field must cost a frame, not
    // the tab. There is no field this can happen on, and there is also no
    // version of this loop worth leaving unbounded.
    for (let step = 0; step < segments.length + 1; step += 1) {
      used.add(current);
      ring.push(current[1]);
      const next = (starts.get(key(current[1])) || []).find((candidate) => !used.has(candidate));
      if (!next) break;
      current = next;
    }
    // Three points is the smallest thing with an area. Anything shorter is a
    // single cell clipped at a corner and has nothing to show.
    if (ring.length > 3) rings.push(ring);
  }
  return rings;
}

// Twice the signed area of a ring. `contour` winds every ring with the inside
// on its left, so an island and a hole come back with opposite signs -- which
// is the only thing that tells them apart without a point-in-polygon test per
// pair.
function turn(ring) {
  let total = 0;
  for (let index = 0; index < ring.length; index += 1) {
    const [ax, ay] = ring[index];
    const [bx, by] = ring[(index + 1) % ring.length];
    total += ax * by - bx * ay;
  }
  return total;
}

/**
 * A polyline sampled into neck points, for handing to `blobRings` along
 * with the members themselves.
 *
 * The polyline is a *route* -- the grid positions of the systems a gate path
 * runs through -- and never a straight line between two lobes, because the
 * straight line would cross space the route does not. What comes back are
 * narrow-kernel points, so the contour they raise is a neck between the lobes
 * rather than a second claim as wide as one.
 */
export function neckPoints(polyline, sigma = BLOB_LINK_SIGMA) {
  const out = [];
  if (!polyline || polyline.length === 0) return out;
  out.push([polyline[0][0], polyline[0][1], sigma]);
  for (let i = 1; i < polyline.length; i += 1) {
    const [ax, ay] = polyline[i - 1];
    const [bx, by] = polyline[i];
    const span = Math.hypot(bx - ax, by - ay);
    const steps = Math.max(1, Math.ceil(span / LINK_STEP));
    for (let step = 1; step <= steps; step += 1) {
      out.push([ax + ((bx - ax) * step) / steps, ay + ((by - ay) * step) / steps, sigma]);
    }
  }
  return out;
}

/**
 * The outline of a set of points, as closed rings in the same coordinates.
 *
 * Returns an array of rings, each an array of `[x, y]`. A ring may be an
 * island or a hole -- both are drawn by one path with the even-odd rule, which
 * is how a claim that surrounds an unreachable system gets a real hole in it
 * rather than a lie.
 *
 * An empty set returns no rings rather than throwing: a corporation with no
 * legal base projects nothing, and nothing is a drawable answer.
 */
export function blobRings(points, cell = CELL) {
  if (!points || points.length === 0) return [];
  return contour(sampleField(points, cell));
}

/**
 * Several point sets drawn as regions that share their borders instead of
 * overlapping: one ring set per input set, in the same order.
 *
 * Two empires whose fields both clear the threshold over the same ground are
 * not both there. Drawing them as two independent contours puts one country on
 * top of another and leaves the reader to guess which; an influence map answers
 * it the way a map of countries does, by giving the ground to whoever is
 * strongest on it and drawing the line where that changes hands.
 *
 * So each set is contoured not on its own field but on
 * `min(mine, mine - strongest rival + level)`. The first term is the ordinary
 * cut, so ground nobody reaches stays outside every region. The second is zero
 * exactly where two fields are equal, so the shared edge falls on the same
 * bisector from both sides and the two regions meet along it without a seam or
 * an overlap. Both terms are continuous, so marching squares sees one scalar
 * field and nothing downstream has to know the difference.
 *
 * `cell` is the sampling step. A wide kernel does not need a fine one, and the
 * partition costs one pass per set over every other set's grid -- so the caller
 * that draws whole empires passes a coarser step than the default.
 */
export function blobPartition(sets, cell = CELL) {
  const grids = sets.map((points) => (points && points.length ? sampleField(points, cell, true) : null));
  // Any other set's value at a lattice cell, or zero where that set was never
  // sampled -- which is the true value there, since a set contributes nothing
  // beyond its own reach.
  const read = (grid, col, row) => {
    if (!grid) return 0;
    const atCol = col - grid.col0;
    const atRow = row - grid.row0;
    if (atCol < 0 || atRow < 0 || atCol >= grid.cols || atRow >= grid.rows) return 0;
    return grid.values[atRow * grid.cols + atCol];
  };
  return grids.map((grid, index) => {
    if (!grid) return [];
    const owned = new Float32Array(grid.cols * grid.rows);
    for (let row = 0; row < grid.rows; row += 1) {
      for (let col = 0; col < grid.cols; col += 1) {
        const mine = grid.values[row * grid.cols + col];
        let rival = 0;
        for (let other = 0; other < grids.length; other += 1) {
          if (other === index) continue;
          const value = read(grids[other], grid.col0 + col, grid.row0 + row);
          if (value > rival) rival = value;
        }
        owned[row * grid.cols + col] = Math.min(mine, mine - rival + BLOB_LEVEL);
      }
    }
    return contour({ ...grid, values: owned });
  });
}

/**
 * The same rings with their holes dropped, so a gap inside a region is drawn as
 * part of it rather than punched out of it.
 *
 * A hole in a territory is ground the empire surrounds but does not claim, and
 * leaving it unpainted says the empire is not there -- which is the opposite of
 * what surrounding it means. The caller paints the whole region at the lighter
 * of its two fills and the claim itself on top, so the filled hole still reads
 * as ground held by nobody.
 *
 * Islands are kept. If nothing has an island's winding the rings come back
 * untouched, because a set of rings this cannot classify is one it must not
 * silently empty.
 */
export function fillHoles(rings) {
  const islands = rings.filter((ring) => turn(ring) > 0);
  return islands.length ? islands : rings;
}

/**
 * Lay a set of rings into a 2D path, mapped through `project`.
 *
 * The caller fills and strokes it: one path gives both the tint and the outline
 * ring, which is the whole reason the contour is computed as geometry. The SVG
 * this replaces needed a second filter pass to get the ring.
 */
export function tracePath(ctx, rings, project) {
  ctx.beginPath();
  for (const ring of rings) {
    for (let i = 0; i < ring.length; i += 1) {
      const [x, y] = project(ring[i][0], ring[i][1]);
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.closePath();
  }
}
