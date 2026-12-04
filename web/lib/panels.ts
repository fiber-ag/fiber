import type { EntityType, Polarity } from "./types.ts";

/** One signal as the panels see it. `speaker` is a registry speaker (`param` speaker) or a named stream voice with
 *  no registry person (`param` voice); null when nobody is named. */
export type PanelSignal = {
  polarity: Polarity;
  speaker: { param: "speaker" | "voice"; value: string; name: string } | null;
  entities: { id: string; name: string; type: EntityType }[];
};

export type Split = { count: number; bullish: number; bearish: number; neutral: number };
export type TopicRow = Split & { id: string; name: string; type: EntityType; top: string[] };
export type SpeakerRow = Split & { param: "speaker" | "voice"; value: string; name: string; top: string[] };
export type Panels = { topics: TopicRow[]; speakers: SpeakerRow[] };

const ROWS = 8;
const TOP = 3;

function tally<T extends Split>(row: T, p: Polarity) {
  row.count++;
  if (p === "bullish") row.bullish++;
  else if (p === "bearish") row.bearish++;
  else row.neutral++;
}

function topNames(counts: Map<string, number>): string[] {
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, TOP).map(([n]) => n);
}

const ranked = <T extends Split & { name: string }>(rows: Iterable<T>) =>
  [...rows].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)).slice(0, ROWS);

/** TOPICS: entities by signal count with polarity and who spoke about them. SPEAKERS: who said things, with what about. */
export function buildPanels(signals: PanelSignal[]): Panels {
  const topics = new Map<string, TopicRow & { by: Map<string, number> }>();
  const speakers = new Map<string, SpeakerRow & { on: Map<string, number> }>();
  for (const s of signals) {
    const speakerId = s.speaker?.param === "speaker" ? s.speaker.value : null;
    for (const e of s.entities) {
      if (e.id === speakerId) continue;
      const t = topics.get(e.id) ?? { id: e.id, name: e.name, type: e.type, count: 0, bullish: 0, bearish: 0, neutral: 0, top: [], by: new Map() };
      topics.set(e.id, t);
      tally(t, s.polarity);
      if (s.speaker) t.by.set(s.speaker.name, (t.by.get(s.speaker.name) ?? 0) + 1);
    }
    if (s.speaker) {
      const k = `${s.speaker.param}:${s.speaker.value}`;
      const r = speakers.get(k) ?? { ...s.speaker, count: 0, bullish: 0, bearish: 0, neutral: 0, top: [], on: new Map() };
      speakers.set(k, r);
      tally(r, s.polarity);
      for (const e of s.entities) if (e.id !== speakerId) r.on.set(e.name, (r.on.get(e.name) ?? 0) + 1);
    }
  }
  return {
    topics: ranked(topics.values()).map(({ by, ...t }) => ({ ...t, top: topNames(by) })),
    speakers: ranked(speakers.values()).map(({ on, ...r }) => ({ ...r, top: topNames(on) })),
  };
}
