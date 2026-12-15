/** Vector maths for the Memory page. Vectors are unit length, so cosine similarity is a dot product. */
export type Vec = Float32Array;

export const dot = (a: Vec, b: Vec) => {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
};

/** The unit-length mean of `vecs`: the direction they share. */
export function centroid(vecs: Vec[]): Vec {
  const c = new Float32Array(vecs[0].length);
  for (const v of vecs) for (let i = 0; i < c.length; i++) c[i] += v[i];
  const norm = Math.hypot(...c) || 1;
  return c.map((x) => x / norm);
}

/**
 * Each vector's position on the two directions the set varies along most (PCA), scaled to [0, 1].
 * ponytail: power iteration, good enough for a picture; a real eigen-solver or UMAP if the map has to separate fine clusters.
 */
export function project2d(vecs: Vec[]): [number, number][] {
  if (vecs.length < 3) return vecs.map((_, i) => [0.5, vecs.length < 2 ? 0.5 : i]);
  const dim = vecs[0].length;
  const mean = new Float32Array(dim);
  for (const v of vecs) for (let i = 0; i < dim; i++) mean[i] += v[i] / vecs.length;
  const rows = vecs.map((v) => v.map((x, i) => x - mean[i]));
  const axes: Vec[] = [];
  for (let k = 0; k < 2; k++) {
    // A fixed start keeps the picture the same between requests.
    let w: Vec = Float32Array.from({ length: dim }, (_, i) => Math.sin(i * (k + 1) + 1));
    for (let it = 0; it < 30; it++) {
      const next = new Float32Array(dim);
      for (const r of rows) {
        const p = dot(r, w);
        for (let i = 0; i < dim; i++) next[i] += p * r[i];
      }
      for (const a of axes) {
        const p = dot(next, a);
        for (let i = 0; i < dim; i++) next[i] -= p * a[i];
      }
      const norm = Math.hypot(...next) || 1;
      w = next.map((x) => x / norm);
    }
    axes.push(w);
  }
  const raw = rows.map((r) => [dot(r, axes[0]), dot(r, axes[1])]);
  const span = (k: number) => {
    const xs = raw.map((p) => p[k]);
    const lo = Math.min(...xs);
    return [lo, Math.max(...xs) - lo || 1];
  };
  const [x0, xw] = span(0);
  const [y0, yw] = span(1);
  return raw.map(([x, y]) => [(x - x0) / xw, (y - y0) / yw]);
}

/** The best-scoring item of each key (a calendar day), best first: ten reports of one event count as one moment. */
export function bestPerKey<T>(items: T[], key: (t: T) => string, score: (t: T) => number): (T & { also: number })[] {
  const best = new Map<string, T & { also: number }>();
  for (const item of items) {
    const k = key(item);
    const cur = best.get(k);
    if (!cur) best.set(k, { ...item, also: 0 });
    else if (score(item) > score(cur)) best.set(k, { ...item, also: cur.also + 1 });
    else cur.also++;
  }
  return [...best.values()].sort((a, b) => score(b) - score(a));
}

export function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
}
