/**
 * Louvain community detection over an undirected, unweighted edge list. Returns a community id per node, numbered
 * from 0 by descending size, so the same graph always yields the same clusters. Nodes are visited in index order
 * rather than shuffled, which trades a little modularity for a stable picture between page loads.
 */
export function louvain(n: number, edges: readonly (readonly [number, number])[]): number[] {
  let adj: Map<number, number>[] = Array.from({ length: n }, () => new Map());
  for (const [a, b] of edges) {
    if (a === b) continue;
    adj[a].set(b, (adj[a].get(b) ?? 0) + 1);
    adj[b].set(a, (adj[b].get(a) ?? 0) + 1);
  }
  let self = new Array<number>(n).fill(0);
  let member = Array.from({ length: n }, (_, i) => i);

  for (;;) {
    const size = adj.length;
    const k = adj.map((m, i) => [...m.values()].reduce((s, w) => s + w, 0) + 2 * self[i]);
    const m2 = k.reduce((s, x) => s + x, 0);
    if (m2 === 0) break;
    const comm = Array.from({ length: size }, (_, i) => i);
    const tot = [...k];
    let moved = false;
    for (let pass = 0, changed = true; changed && pass < 20; pass++) {
      changed = false;
      for (let i = 0; i < size; i++) {
        const own = comm[i];
        const toComm = new Map<number, number>();
        for (const [j, w] of adj[i]) toComm.set(comm[j], (toComm.get(comm[j]) ?? 0) + w);
        tot[own] -= k[i];
        let best = own, bestGain = (toComm.get(own) ?? 0) - (tot[own] * k[i]) / m2;
        for (const [c, w] of toComm) {
          const gain = w - (tot[c] * k[i]) / m2;
          if (gain > bestGain + 1e-12) { best = c; bestGain = gain; }
        }
        tot[best] += k[i];
        if (best !== own) { comm[i] = best; changed = moved = true; }
      }
    }
    if (!moved) break;

    const renum = new Map<number, number>();
    for (const c of comm) if (!renum.has(c)) renum.set(c, renum.size);
    const next: Map<number, number>[] = Array.from({ length: renum.size }, () => new Map());
    const nextSelf = new Array<number>(renum.size).fill(0);
    for (let i = 0; i < size; i++) {
      const ci = renum.get(comm[i])!;
      nextSelf[ci] += self[i];
      for (const [j, w] of adj[i]) {
        const cj = renum.get(comm[j])!;
        if (ci === cj) nextSelf[ci] += w / 2;
        else next[ci].set(cj, (next[ci].get(cj) ?? 0) + w);
      }
    }
    member = member.map((c) => renum.get(comm[c])!);
    adj = next;
    self = nextSelf;
  }

  const counts = new Map<number, number>();
  for (const c of member) counts.set(c, (counts.get(c) ?? 0) + 1);
  const order = [...counts.keys()].sort((a, b) => counts.get(b)! - counts.get(a)! || a - b);
  const rank = new Map(order.map((c, i) => [c, i]));
  return member.map((c) => rank.get(c)!);
}

export type Cluster = { id: number; name: string; size: number };

/** Groups a memory graph into topics and names each after its two best-linked entities. */
export function clusterMemory(graph: {
  nodes: readonly { id: string; kind: string; label: string }[];
  links: readonly { source: string; target: string }[];
}): { of: number[]; clusters: Cluster[] } {
  const index = new Map(graph.nodes.map((n, i) => [n.id, i]));
  const edges = graph.links.map((l) => [index.get(l.source)!, index.get(l.target)!] as const);
  const degree = new Array<number>(graph.nodes.length).fill(0);
  for (const [a, b] of edges) { degree[a]++; degree[b]++; }
  const of = louvain(graph.nodes.length, edges);
  const members: number[][] = [];
  of.forEach((c, i) => (members[c] ??= []).push(i));
  const clusters = members.map((m, id) => {
    const named = m.filter((i) => ["asset", "org", "person"].includes(graph.nodes[i].kind));
    const top = (named.length ? named : m).sort((a, b) => degree[b] - degree[a] || a - b).slice(0, 2);
    return { id, name: top.map((i) => graph.nodes[i].label).join(" · "), size: m.length };
  });
  return { of, clusters };
}
