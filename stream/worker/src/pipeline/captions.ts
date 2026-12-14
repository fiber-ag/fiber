import type { Reading } from "../agents/caption";
import type { Speaker, Turn } from "../contracts";

/**
 * What a crop's OCR text says, for telling one caption from another: its letters alone. A token holding a digit is
 * dropped first, so a ticker price that moves beside a caption does not make the caption a new one.
 */
export function captionKey(ocrText: string): string {
  return ocrText.split(/\s+/).filter((token) => !/\d/.test(token)).join("").toLowerCase().replace(/[^\p{L}]+/gu, "");
}

/** What the model read in a crop, kept so the same text is not read again. */
export interface KnownReading {
  kind: Reading["kind"];
  name: string | null;
  title: string | null;
  text: string | null;
  callId: number;
}

export interface CaptionMemo {
  /** The reading to reuse for this text, or null when the crop must be read. */
  get(key: string): KnownReading | null;
  put(key: string, reading: Pick<Reading, "kind" | "name" | "title" | "text">, callId: number): void;
}

/**
 * One session's memory of what its caption texts were read as. Text once read as a person's caption is that caption
 * from then on. Text read as anything else is read again until it has been so `reuseAfter` times: the model does not
 * always see a name caption the first time, and one answer is not enough to stop looking. Measured on 16,743 crops of
 * 2026-12-10 to 13 with the short-text rule: 44% fewer calls, 6 of 582 name readings lost. 0 turns it off.
 */
export function createCaptionMemo(reuseAfter: number, maxKeys = 20_000): CaptionMemo {
  const seen = new Map<string, { person: KnownReading | null; other: KnownReading | null; n: number }>();
  return {
    get(key) {
      if (reuseAfter <= 0) return null;
      const entry = seen.get(key);
      if (!entry) return null;
      return entry.person ?? (entry.n >= reuseAfter ? entry.other : null);
    },
    put(key, reading, callId) {
      if (reuseAfter <= 0) return;
      // A day-long session stays far below this; past it the memory starts over rather than grow without end.
      if (!seen.has(key) && seen.size >= maxKeys) seen.clear();
      const entry = seen.get(key) ?? { person: null, other: null, n: 0 };
      const known = { kind: reading.kind, name: reading.name, title: reading.title, text: reading.text, callId };
      if (reading.kind === "person" && reading.name) entry.person ??= known;
      else {
        entry.other = known;
        entry.n++;
      }
      seen.set(key, entry);
    },
  };
}

/** The crops on screen while one of `turns` is spoken. A crop stays up until the next one, for maxHoldS at most. `frames` in time order. */
export function framesDuring<T extends { t: number }>(frames: T[], turns: { t0: number; t1: number }[], maxHoldS: number): T[] {
  return frames.filter((frame, i) => {
    const until = Math.min(frames[i + 1]?.t ?? Number.POSITIVE_INFINITY, frame.t + maxHoldS);
    return turns.some((turn) => turn.t0 < until && turn.t1 > frame.t);
  });
}

/** The span key for a name: case and spacing ignored. */
export function nameKey(name: string): string {
  return name.toLowerCase().replace(/\s+/g, " ").trim();
}

export interface OpenSpan {
  key: string;
  name: string;
  title: string | null;
  text: string;
  t0: number;
  /** The t of the latest reading in the span. */
  lastT: number;
  firstFrameId: number;
}

export interface ClosedSpan extends OpenSpan {
  t1: number;
}

/** Closes the span at t, never before its last reading and never more than maxHoldS after it. */
export function closeAt(open: OpenSpan, t: number, maxHoldS: number): ClosedSpan {
  return { ...open, t1: Math.min(Math.max(t, open.lastT), open.lastT + maxHoldS) };
}

/**
 * One reading into the span being built. A person reading with the same name extends it; anything else (another name,
 * another kind, nothing on screen) closes it at that reading's t, capped at maxHoldS past its last reading, and opens a
 * new span when it is a named person.
 */
export function pushReading(open: OpenSpan | null, r: Reading, maxHoldS: number): { open: OpenSpan | null; closed: ClosedSpan | null } {
  const name = r.kind === "person" ? (r.name?.trim() ?? "") : "";
  const key = name === "" ? null : nameKey(name);
  if (open && key === open.key) return { open: { ...open, title: open.title ?? r.title, lastT: Math.max(open.lastT, r.t) }, closed: null };
  const closed = open ? closeAt(open, r.t, maxHoldS) : null;
  const next: OpenSpan | null = key === null ? null : { key, name, title: r.title, text: r.text ?? "", t0: r.t, lastT: r.t, firstFrameId: r.frameId };
  return { open: next, closed };
}

/** Seconds each speaker id talks inside [t0, t1], turns clipped to it. */
export function speechSeconds(turns: Turn[], t0: number, t1: number): Record<string, number> {
  const out: Record<string, number> = {};
  for (const turn of turns) {
    const overlap = Math.min(turn.t1, t1) - Math.max(turn.t0, t0);
    if (overlap > 0) out[turn.speaker_id] = (out[turn.speaker_id] ?? 0) + overlap;
  }
  return out;
}

export interface SpanConfig {
  caption_share: number;
  caption_min_speech_s: number;
}

const round2 = (x: number): number => Math.round(x * 100) / 100;
const byId = (a: string, b: string): number => a.localeCompare(b, "en", { numeric: true });

/**
 * The dominant speaker of a span: one id holding at least caption_share of at least caption_min_speech_s of labelled speech.
 * Shares are rounded to 2 places, and the rounded share is what is compared, shown and returned.
 */
export function judgeSpan(seconds: Record<string, number>, cfg: SpanConfig): { speakerId: string | null; shares: Record<string, number>; reason: string | null } {
  const total = Object.values(seconds).reduce((a, b) => a + b, 0);
  const ids = Object.keys(seconds).sort(byId);
  if (total <= 0) return { speakerId: null, shares: Object.fromEntries(ids.map((id) => [id, 0])), reason: "no labelled speech" };
  const shares: Record<string, number> = Object.fromEntries(ids.map((id) => [id, round2((seconds[id] ?? 0) / total)]));
  if (total < cfg.caption_min_speech_s) return { speakerId: null, shares, reason: `only ${total.toFixed(1)} s of labelled speech` };
  const ranked = [...ids].sort((a, b) => (seconds[b] ?? 0) - (seconds[a] ?? 0) || byId(a, b));
  const top = ranked[0];
  if (top === undefined || (shares[top] ?? 0) < cfg.caption_share) {
    return { speakerId: null, shares, reason: `no dominant speaker: ${ranked.map((id) => `${id} ${(shares[id] ?? 0).toFixed(2)}`).join(", ")}` };
  }
  return { speakerId: top, shares, reason: null };
}

/**
 * Precedence between caption names: a caption name held at an equal or higher share stays. Null means the new one may
 * land, or is the name already held (the span then counts as accepted).
 */
export function captionVerdict(current: Speaker | undefined, share: number, name: string): string | null {
  // A caption shown over a promo names whoever the promo is about, not the voice reading it.
  if (current?.promo) return "a promo voice is not named";
  if (current?.name_source !== "caption" || current.name === null) return null;
  if (nameKey(current.name) === nameKey(name)) return null;
  const held = current.name_confidence ?? 0;
  return held >= share ? `keeps caption name ${current.name} at ${held.toFixed(2)}` : null;
}
