import type { Band, Pipeline } from "./types.ts";

/**
 * Where each node of a pipeline diagram sits: one row per step, the process on the left and its outputs to the right,
 * framed together as one group so a step has one line in and one line out.
 */
export type LaidNode = { id: string; kind: "process" | "group"; step: number; x: number; y: number; w: number; h: number };
export type LaidEdge = { id: string; source: string; target: string };
export type LaidBand = { band: Band; x: number; y: number; w: number; h: number };

export const PROCESS_W = 300;
export const PROCESS_H = 72;
export const DATA_W = 216;
export const DATA_H = 58;
export const DATA_GAP = 12;
/** Padding inside a group frame that holds more than one output. */
export const GROUP_PAD = 8;
const GROUP_X = PROCESS_W + 90;
const ROW_GAP = 44;
const PAD_X = 32;
const PAD_TOP = 44;
const PAD_BOTTOM = 26;
const BAND_GAP = 28;

export function groupSize(n: number) {
  const pad = n > 1 ? GROUP_PAD : 0;
  return { w: n * DATA_W + (n - 1) * DATA_GAP + 2 * pad, h: DATA_H + 2 * pad, pad };
}

export function layoutPipeline(p: Pipeline): { nodes: LaidNode[]; edges: LaidEdge[]; bands: LaidBand[] } {
  const nodes: LaidNode[] = [];
  const edges: LaidEdge[] = [];
  const ranges: { band: Band; y0: number; y1: number }[] = [];
  let y = 0;
  let right = GROUP_X + DATA_W;

  p.steps.forEach((s, i) => {
    const prev = ranges.at(-1);
    if (prev?.band !== s.band) {
      if (prev) y += PAD_BOTTOM + BAND_GAP - ROW_GAP;
      ranges.push({ band: s.band, y0: y, y1: y });
      y += PAD_TOP;
    }
    const g = groupSize(s.produces.length);
    const rowH = Math.max(PROCESS_H, g.h);
    nodes.push({ id: `p${i}`, kind: "process", step: i, x: 0, y: y + (rowH - PROCESS_H) / 2, w: PROCESS_W, h: PROCESS_H });
    nodes.push({ id: `g${i}`, kind: "group", step: i, x: GROUP_X, y: y + (rowH - g.h) / 2, w: g.w, h: g.h });
    if (i > 0) edges.push({ id: `g${i - 1}>p${i}`, source: `g${i - 1}`, target: `p${i}` });
    edges.push({ id: `p${i}>g${i}`, source: `p${i}`, target: `g${i}` });
    right = Math.max(right, GROUP_X + g.w);
    y += rowH;
    ranges.at(-1)!.y1 = y;
    y += ROW_GAP;
  });

  const bands = ranges.map((r) => ({ band: r.band, x: -PAD_X, y: r.y0, w: right + 2 * PAD_X, h: r.y1 - r.y0 + PAD_BOTTOM }));
  return { nodes, edges, bands };
}
