import assert from "node:assert/strict";
import { test } from "node:test";
import { clusterMemory, louvain } from "./graph-clusters.ts";

test("two triangles joined by one bridge split into two clusters", () => {
  const edges = [[0, 1], [1, 2], [2, 0], [3, 4], [4, 5], [5, 3], [2, 3]] as const;
  assert.deepEqual(louvain(6, edges), [0, 0, 0, 1, 1, 1]);
});

test("isolated nodes keep their own cluster and the largest cluster is numbered first", () => {
  assert.deepEqual(louvain(5, [[2, 3], [3, 4], [4, 2]]), [1, 2, 0, 0, 0]);
});

test("each cluster is named after its best-linked entities, not its claims", () => {
  const nodes = [
    { id: "e:mstr", kind: "org", label: "Strategy" },
    { id: "e:btc", kind: "asset", label: "Bitcoin" },
    { id: "e:fed", kind: "org", label: "Federal Reserve" },
    { id: "c:1", kind: "claim", label: "Strategy buys more bitcoin" },
    { id: "c:2", kind: "claim", label: "Strategy sells bitcoin" },
    { id: "c:3", kind: "claim", label: "Bitcoin dips" },
    { id: "c:4", kind: "claim", label: "Fed cuts in March" },
    { id: "c:5", kind: "claim", label: "Fed holds" },
    { id: "c:6", kind: "claim", label: "Fed cut hits bitcoin" },
  ];
  const link = (source: string, target: string) => ({ source, target });
  const links = [
    link("c:1", "e:btc"), link("c:1", "e:mstr"), link("c:2", "e:btc"), link("c:2", "e:mstr"),
    link("c:3", "e:btc"), link("c:2", "c:1"), link("c:3", "c:1"), link("c:3", "c:2"),
    link("c:4", "e:fed"), link("c:5", "e:fed"), link("c:6", "e:fed"), link("c:5", "c:4"), link("c:6", "c:4"),
    link("c:6", "e:btc"),
  ];
  assert.deepEqual(clusterMemory({ nodes, links }), {
    of: [0, 0, 1, 0, 0, 0, 1, 1, 1],
    clusters: [
      { id: 0, name: "Bitcoin · Strategy", size: 5 },
      { id: 1, name: "Federal Reserve", size: 4 },
    ],
  });
});
