import type { Band, Lane, Pipeline } from "./types.ts";

/**
 * Where each node of a pipeline diagram sits. A step is its process with its outputs under it. Steps are ranked by
 * the longest path from the input, one row per rank, so a step is always below everything it reads. Steps with a lane
 * sit in that lane's column; a step with no lane sits in the middle, which is where lanes split and join.
 */
export type LaidNode = { id: string; kind: "process" | "group"; step: number; x: number; y: number; w: number; h: number };
/** `centerY` is where a line between two steps turns sideways; a process's line to its own outputs has none. */
export type LaidEdge = { id: string; source: string; target: string; centerY?: number };
export type LaidBand = { band: Band; x: number; y: number; w: number; h: number };
export type LaidLane = { lane: Lane; x: number; y: number };

export const PROCESS_W = 300;
export const PROCESS_H = 72;
export const DATA_W = 216;
export const DATA_H = 58;
export const DATA_GAP = 12;
/** Padding inside a group frame that holds more than one output. */
export const GROUP_PAD = 8;
/** Lanes left to right. Audio is in the middle: the picture path and the naming path both read what it produces. */
export const LANES: Lane[] = ["picture", "audio", "names"];
const COL_GAP = 56;
const CELL_GAP = 20;
const ROW_GAP = 56;
/** How far from a row a line that skips rows turns, so it does not lie on the lines between neighbouring rows. */
const TURN = 14;
const LANE_LABEL = 20;
const PAD_X = 32;
const PAD_TOP = 44;
const PAD_BOTTOM = 26;
const BAND_GAP = 28;

/** A step's output cards: in a row, or stacked at the width of the process when the step sits in a lane's column. */
export function groupSize(n: number, stacked = false) {
  const pad = n > 1 ? GROUP_PAD : 0;
  if (stacked) return { w: PROCESS_W, h: n * DATA_H + (n - 1) * DATA_GAP + 2 * pad, pad, card: PROCESS_W - 2 * pad };
  return { w: n * DATA_W + (n - 1) * DATA_GAP + 2 * pad, h: DATA_H + 2 * pad, pad, card: DATA_W };
}

/** For each step, the indexes of the steps it reads: those `after` names, else the step before it. */
export function parentsOf(p: Pipeline): number[][] {
  const index = new Map(p.steps.map((s, i) => [s.id, i]));
  return p.steps.map((s, i) => (s.after ? s.after.flatMap((id) => index.get(id) ?? []) : i > 0 ? [i - 1] : []));
}

export function layoutPipeline(p: Pipeline): { nodes: LaidNode[]; edges: LaidEdge[]; bands: LaidBand[]; lanes: LaidLane[] } {
  const parents = parentsOf(p);
  const rank: number[] = [];
  p.steps.forEach((_, i) => (rank[i] = parents[i].length ? Math.max(...parents[i].map((k) => rank[k])) + 1 : 0));
  const rows: number[][] = [];
  rank.forEach((r, i) => (rows[r] ??= []).push(i));

  // A lane is as many columns wide as the most steps it has in one row.
  const laneCols = new Map<Lane, number>();
  for (const row of rows) for (const lane of LANES) laneCols.set(lane, Math.max(laneCols.get(lane) ?? 0, row.filter((i) => p.steps[i].lane === lane).length));
  const used = LANES.filter((lane) => laneCols.get(lane));
  const cols = used.reduce((sum, lane) => sum + laneCols.get(lane)!, 0);
  const lanesW = cols ? cols * PROCESS_W + (cols - 1) * COL_GAP : 0;
  const size = (i: number) => groupSize(p.steps[i].produces.length, !!p.steps[i].lane);
  const width = Math.max(lanesW, PROCESS_W, ...p.steps.map((s, i) => (s.lane ? 0 : size(i).w)));
  const laneX = new Map<Lane, number>();
  let x = (width - lanesW) / 2;
  for (const lane of used) {
    laneX.set(lane, x);
    x += laneCols.get(lane)! * (PROCESS_W + COL_GAP);
  }

  const nodes: LaidNode[] = [];
  const lanes: LaidLane[] = [];
  const ranges: { band: Band; y0: number; y1: number }[] = [];
  const rowTop: number[] = [];
  const rowBottom: number[] = [];
  let y = 0;
  rows.forEach((row, r) => {
    const band = p.steps[row[0]].band;
    const prev = ranges.at(-1);
    if (prev?.band !== band) {
      if (prev) y += PAD_BOTTOM + BAND_GAP - ROW_GAP;
      ranges.push({ band, y0: y, y1: y });
      y += PAD_TOP;
    }
    // The first row of a lane carries its label, which needs room above the row.
    const starting = used.filter((lane) => !lanes.some((l) => l.lane === lane) && row.some((i) => p.steps[i].lane === lane));
    if (starting.length) y += LANE_LABEL;
    for (const lane of starting) lanes.push({ lane, x: laneX.get(lane)!, y: y - LANE_LABEL });
    rowTop[r] = y;
    const taken = new Map<Lane, number>();
    let h = 0;
    for (const i of row) {
      const s = p.steps[i];
      const g = size(i);
      const k = s.lane ? (taken.get(s.lane) ?? 0) : 0;
      if (s.lane) taken.set(s.lane, k + 1);
      const mid = s.lane ? laneX.get(s.lane)! + k * (PROCESS_W + COL_GAP) + PROCESS_W / 2 : width / 2;
      nodes[2 * i] = { id: `p${i}`, kind: "process", step: i, x: mid - PROCESS_W / 2, y, w: PROCESS_W, h: PROCESS_H };
      nodes[2 * i + 1] = { id: `g${i}`, kind: "group", step: i, x: mid - g.w / 2, y: y + PROCESS_H + CELL_GAP, w: g.w, h: g.h };
      h = Math.max(h, PROCESS_H + CELL_GAP + g.h);
    }
    y += h;
    rowBottom[r] = y;
    ranges.at(-1)!.y1 = y;
    y += ROW_GAP;
  });

  const mid = (n: LaidNode) => n.x + n.w / 2;
  /** Whether a line straight down at x passes clear of every node in the rows strictly between two ranks. */
  const clear = (at: number, from: number, to: number) => nodes.every((n) => rank[n.step] <= from || rank[n.step] >= to || at <= n.x - 6 || at >= n.x + n.w + 6);
  const edges: LaidEdge[] = [];
  p.steps.forEach((_, i) => {
    for (const k of parents[i]) {
      const [a, b] = [rank[k], rank[i]];
      // Neighbouring rows: turn midway. Further apart: run down the source's column and turn just above the target,
      // or, when that column is taken, turn just below the source and run down the target's column.
      const late = rowTop[b] - TURN;
      const early = rowBottom[a] + TURN;
      const centerY = b - a === 1 ? rowTop[b] - ROW_GAP / 2 : clear(mid(nodes[2 * k + 1]), a, b) ? late : clear(mid(nodes[2 * i]), a, b) ? early : late;
      edges.push({ id: `g${k}>p${i}`, source: `g${k}`, target: `p${i}`, centerY });
    }
    edges.push({ id: `p${i}>g${i}`, source: `p${i}`, target: `g${i}` });
  });

  const bands = ranges.map((r) => ({ band: r.band, x: -PAD_X, y: r.y0, w: width + 2 * PAD_X, h: r.y1 - r.y0 + PAD_BOTTOM }));
  return { nodes, edges, bands, lanes };
}
