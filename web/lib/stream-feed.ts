import { initials } from "./format.ts";

/** One transcript turn the stream box pushed, as the feed shows it. `at` is when it was said. */
export type FeedTurn = { id: number; sessionId: string; sourceId: string; label: string | null; text: string; at: string };

/** A session's speaker as the box last reported it, with the person it is linked to. */
export type FeedSpeaker = {
  sessionId: string;
  label: string;
  name: string | null;
  role: string | null;
  mergedInto: string | null;
  entityId: string | null;
  image: string | null;
};

export type ShownSpeaker = { name: string; avatar: string; image: string | null; entityId: string | null; role: string | null };

/** Heartbeats come every 15 s; three missed in a row reads as offline (the stream-box design's threshold). */
export const BOX_OFFLINE_MS = 90_000;

export const speakerKey = (sessionId: string, label: string) => `${sessionId}/${label}`;

/** Who a turn's label stands for now: merges are followed to the surviving speaker, an unnamed one reads "Speaker N". */
export function resolveSpeaker(sessionId: string, label: string | null, speakers: Map<string, FeedSpeaker>): ShownSpeaker {
  if (label === null) return { name: "Unknown speaker", avatar: "?", image: null, entityId: null, role: null };
  let cur = label;
  const seen = new Set<string>();
  for (;;) {
    seen.add(cur);
    const next = speakers.get(speakerKey(sessionId, cur))?.mergedInto;
    if (!next || seen.has(next)) break;
    cur = next;
  }
  const s = speakers.get(speakerKey(sessionId, cur));
  if (s?.name) return { name: s.name, avatar: initials(s.name), image: s.image, entityId: s.entityId, role: s.role };
  const n = /^S(\d+)$/.exec(cur)?.[1];
  return { name: n ? `Speaker ${n}` : cur, avatar: cur.slice(0, 3), image: null, entityId: null, role: null };
}

/** When a turn was said: the session's start plus the turn's offset, or when it arrived if the start is unknown. */
export function saidAt(startedAt: Date | null, t0: number, createdAt: Date): string {
  return (startedAt ? new Date(startedAt.getTime() + Math.round(t0 * 1000)) : createdAt).toISOString();
}

export function boxOnline(receivedAt: string | null, now: number): boolean {
  return receivedAt !== null && now - Date.parse(receivedAt) <= BOX_OFFLINE_MS;
}
