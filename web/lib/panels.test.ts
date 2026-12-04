import assert from "node:assert/strict";
import { test } from "node:test";
import { buildPanels, type PanelSignal } from "./panels.ts";

const btc = { id: "cg:bitcoin", name: "Bitcoin", type: "asset" } as const;
const eth = { id: "cg:ethereum", name: "Ethereum", type: "asset" } as const;
const saylor = { id: "p:michael-saylor", name: "Michael Saylor", type: "person" } as const;
const said = (p: typeof saylor) => ({ param: "speaker" as const, value: p.id, name: p.name });
const voice = (name: string) => ({ param: "voice" as const, value: name, name });

const signals: PanelSignal[] = [
  { polarity: "bullish", speaker: said(saylor), entities: [btc, saylor] },
  { polarity: "bullish", speaker: said(saylor), entities: [btc] },
  { polarity: "bearish", speaker: voice("Guy Johnson"), entities: [btc, eth] },
  { polarity: "none", speaker: null, entities: [eth] },
  { polarity: "neutral", speaker: null, entities: [saylor] },
];

test("topics count signals per entity with their polarity split and top speakers", () => {
  assert.deepEqual(buildPanels(signals).topics, [
    { id: "cg:bitcoin", name: "Bitcoin", type: "asset", count: 3, bullish: 2, bearish: 1, neutral: 0, top: ["Michael Saylor", "Guy Johnson"] },
    { id: "cg:ethereum", name: "Ethereum", type: "asset", count: 2, bullish: 0, bearish: 1, neutral: 1, top: ["Guy Johnson"] },
    { id: "p:michael-saylor", name: "Michael Saylor", type: "person", count: 1, bullish: 0, bearish: 0, neutral: 1, top: [] },
  ]);
});

test("speakers are registry people and named voices, each with its polarity split and top topics", () => {
  assert.deepEqual(buildPanels(signals).speakers, [
    { param: "speaker", value: "p:michael-saylor", name: "Michael Saylor", count: 2, bullish: 2, bearish: 0, neutral: 0, top: ["Bitcoin"] },
    { param: "voice", value: "Guy Johnson", name: "Guy Johnson", count: 1, bullish: 0, bearish: 1, neutral: 0, top: ["Bitcoin", "Ethereum"] },
  ]);
});

test("no signals make empty panels", () => {
  assert.deepEqual(buildPanels([]), { topics: [], speakers: [] });
});
