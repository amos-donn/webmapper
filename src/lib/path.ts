export type Point = [number, number];

export function fmt(value: number): string {
  return value.toFixed(1);
}

/** Orthogonal polyline with one consistent corner radius at every turn. */
export function roundedPolyline(input: Point[], radius: number): string {
  const pts = input.filter(
    (point, index) =>
      index === 0 ||
      Math.abs(point[0] - input[index - 1][0]) > 0.01 ||
      Math.abs(point[1] - input[index - 1][1]) > 0.01,
  );
  if (pts.length === 0) return '';
  if (pts.length === 1) return `M ${fmt(pts[0][0])} ${fmt(pts[0][1])}`;
  let d = `M ${fmt(pts[0][0])} ${fmt(pts[0][1])}`;
  for (let index = 1; index < pts.length - 1; index += 1) {
    const [px, py] = pts[index - 1];
    const [cx, cy] = pts[index];
    const [nx, ny] = pts[index + 1];
    const v1x = px - cx;
    const v1y = py - cy;
    const v2x = nx - cx;
    const v2y = ny - cy;
    const l1 = Math.hypot(v1x, v1y);
    const l2 = Math.hypot(v2x, v2y);
    if (l1 < 0.01 || l2 < 0.01) {
      d += ` L ${fmt(cx)} ${fmt(cy)}`;
      continue;
    }
    const r = Math.min(radius, l1 / 2, l2 / 2);
    const p1x = cx + (v1x / l1) * r;
    const p1y = cy + (v1y / l1) * r;
    const p2x = cx + (v2x / l2) * r;
    const p2y = cy + (v2y / l2) * r;
    d += ` L ${fmt(p1x)} ${fmt(p1y)} Q ${fmt(cx)} ${fmt(cy)} ${fmt(p2x)} ${fmt(p2y)}`;
  }
  const last = pts[pts.length - 1];
  d += ` L ${fmt(last[0])} ${fmt(last[1])}`;
  return d;
}

export interface LaneLine {
  t: number;
  l: number;
}

/**
 * Assign each line a lane level. Lines with level 0 sit closest to the tag,
 * higher levels sit closer to the card. The constraints guarantee that two
 * lines on the same side never cross, and lines whose vertical spans do not
 * overlap can share a lane level.
 */
export function assignLaneLevels(lines: LaneLine[]): { levels: number[]; trackCount: number } {
  const n = lines.length;
  if (n === 0) return { levels: [], trackCount: 0 };
  const adj: number[][] = Array.from({ length: n }, () => []);
  const indeg = Array<number>(n).fill(0);
  const eps = 0.6;

  const addEdge = (from: number, to: number) => {
    adj[from].push(to);
    indeg[to] += 1;
  };

  for (let i = 0; i < n; i += 1) {
    for (let j = i + 1; j < n; j += 1) {
      const a = lines[i];
      const b = lines[j];
      // i before j means d_i < d_j (i closer to the tag).
      const canI = a.l <= b.t - eps;
      const canJ = b.l >= a.t + eps;
      if (canI && !canJ) addEdge(i, j);
      else if (canJ && !canI) addEdge(j, i);
      else if (!canI && !canJ) addEdge(i, j);
    }
  }

  const queue: number[] = [];
  for (let i = 0; i < n; i += 1) if (indeg[i] === 0) queue.push(i);
  const order: number[] = [];
  while (queue.length > 0) {
    const u = queue.shift() as number;
    order.push(u);
    for (const v of adj[u]) {
      indeg[v] -= 1;
      if (indeg[v] === 0) queue.push(v);
    }
  }

  if (order.length < n) {
    // Fallback for unusual layouts: keep every line on its own lane.
    return { levels: lines.map((_, index) => index), trackCount: n };
  }

  const levels = Array<number>(n).fill(0);
  for (const u of order) {
    for (const v of adj[u]) levels[v] = Math.max(levels[v], levels[u] + 1);
  }
  return { levels, trackCount: Math.max(...levels) + 1 };
}
