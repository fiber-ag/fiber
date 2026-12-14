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
  /** A voice the box finds to be reading promos or idents: shown as a promo, whatever name it holds. */
  promo: boolean;
  entityId: string | null;
  image: string | null;
  /** How the name was given, how sure that method is of it, and the words or caption text it rests on. */
  method: NameMethod | null;
  confidence: number | null;
  evidence: string | null;
  /** The URL of the caption crop that named the speaker, when the box sent one. */
  caption: string | null;
};

export type NameMethod = "transcript" | "caption" | "voiceprint" | "agent+voiceprint" | "description" | "thumbnail" | "human";

export type ShownSpeaker = {
  name: string; avatar: string; image: string | null; entityId: string | null; role: string | null;
  /** The speaker row the name comes from, after merges; null for an unnamed or unknown voice. */
  proof: FeedSpeaker | null;
  promo: boolean;
};

/** What makes a name worth a second look, most telling first; empty for a full name with a role, linked to a person. */
export function nameFlags(s: Pick<FeedSpeaker, "name" | "role" | "entityId">): string[] {
  if (!s.name) return [];
  return [
    ...(s.name.trim().includes(" ") ? [] : ["First name only"]),
    ...(s.role ? [] : ["No role or company"]),
    ...(s.entityId ? [] : ["Not linked to a person"]),
  ];
}

const pct = (x: number) => `${Math.round(x * 100)}%`;

/** One sentence on where a name came from, with the number that method gives. */
export function proofLine(s: Pick<FeedSpeaker, "method" | "confidence">): string {
  const c = s.confidence;
  switch (s.method) {
    case "caption": return c === null ? "Named from an on-screen caption." : `Named from an on-screen caption; this voice spoke ${pct(c)} of the time it was up.`;
    case "transcript": return c === null ? "Named from what was said." : `Named from what was said, ${pct(c)} confident.`;
    case "voiceprint":
    case "agent+voiceprint": return c === null ? "Recognised by voice from an earlier broadcast." : `Recognised by voice from an earlier broadcast, ${pct(c)} similar.`;
    case "description": return c === null ? "Named from the video's title or description." : `Named from the video's title or description, ${pct(c)} confident.`;
    case "thumbnail": return c === null ? "Named from a card the publisher printed, on the thumbnail or in the video." : `Named from a card the publisher printed, on the thumbnail or in the video, ${pct(c)} confident of the voice.`;
    case "human": return "Set by a person.";
    default: return "No record of how this name was given.";
  }
}

export const METHOD_LABEL: Record<NameMethod, string> = {
  caption: "Caption", transcript: "Transcript", voiceprint: "Voice match", "agent+voiceprint": "Voice match", description: "Description", thumbnail: "Thumbnail", human: "Set by hand",
};

/**
 * How well one session's voices are named: shares are of its turns, counts are of its voices still standing. Turns by
 * a promo voice are counted apart, in `promo`: nobody speaks them, so they are not part of what should have a name.
 */
export type SessionQuality = {
  sessionId: string; sourceId: string; live: boolean;
  turns: number; promo: number; named: number; linked: number;
  caption: number; transcript: number; voice: number; human: number; unnamed: number; review: number;
};

export function sessionQuality(
  session: { sessionId: string; sourceId: string; live: boolean },
  counts: { label: string | null; turns: number }[],
  speakers: Map<string, FeedSpeaker>,
): SessionQuality {
  const q: SessionQuality = { ...session, turns: 0, promo: 0, named: 0, linked: 0, caption: 0, transcript: 0, voice: 0, human: 0, unnamed: 0, review: 0 };
  const voices = new Map<string, FeedSpeaker | null>();
  for (const c of counts) {
    const who = resolveSpeaker(session.sessionId, c.label, speakers);
    if (who.promo) {
      q.promo += c.turns;
      continue;
    }
    q.turns += c.turns;
    if (who.proof) q.named += c.turns;
    if (who.entityId) q.linked += c.turns;
    if (c.label !== null) voices.set(who.proof?.label ?? who.name, who.proof);
  }
  for (const s of voices.values()) {
    if (!s) q.unnamed++;
    else {
      if (s.method === "caption") q.caption++;
      else if (s.method === "human") q.human++;
      else if (s.method === "transcript" || s.method === "description" || s.method === "thumbnail" || s.method === null) q.transcript++;
      else q.voice++;
      if (nameFlags(s).length) q.review++;
    }
  }
  return q;
}

/** Heartbeats come every 15 s; three missed in a row reads as offline (the stream-box design's threshold). */
export const BOX_OFFLINE_MS = 90_000;

/** What the box last said of itself. blocked: sources whose lookup YouTube is refusing, and since when. */
export type BoxState = { online: boolean; seenAt: string | null; blocked: { sourceId: string; since: string }[] };

/** The sources a heartbeat lists as refused by YouTube; anything malformed is left out. */
export function blockedSources(payload: unknown): BoxState["blocked"] {
  const list = (payload as { blocked?: unknown } | null)?.blocked;
  if (!Array.isArray(list)) return [];
  return list.flatMap((b) =>
    b && typeof b.source_id === "string" && typeof b.since === "string" && !Number.isNaN(Date.parse(b.since)) ? [{ sourceId: b.source_id, since: b.since }] : [],
  );
}

export const speakerKey = (sessionId: string, label: string) => `${sessionId}/${label}`;

/** Who a turn's label stands for now: merges are followed to the surviving speaker, an unnamed one reads "Speaker N". */
export function resolveSpeaker(sessionId: string, label: string | null, speakers: Map<string, FeedSpeaker>): ShownSpeaker {
  const nobody = { image: null, entityId: null, role: null, proof: null, promo: false };
  if (label === null) return { ...nobody, name: "Unknown speaker", avatar: "?" };
  let cur = label;
  const seen = new Set<string>();
  for (;;) {
    seen.add(cur);
    const next = speakers.get(speakerKey(sessionId, cur))?.mergedInto;
    if (!next || seen.has(next)) break;
    cur = next;
  }
  const s = speakers.get(speakerKey(sessionId, cur));
  if (s?.promo) return { ...nobody, name: "Promo", avatar: "AD", promo: true };
  if (s?.name) return { name: s.name, avatar: initials(s.name), image: s.image, entityId: s.entityId, role: s.role, proof: s, promo: false };
  const n = /^S(\d+)$/.exec(cur)?.[1];
  return { ...nobody, name: n ? `Speaker ${n}` : cur, avatar: cur.slice(0, 3) };
}

/** When a turn was said: the session's start plus the turn's offset, or when it arrived if the start is unknown. */
export function saidAt(startedAt: Date | null, t0: number, createdAt: Date): string {
  return (startedAt ? new Date(startedAt.getTime() + Math.round(t0 * 1000)) : createdAt).toISOString();
}

export function boxOnline(receivedAt: string | null, now: number): boolean {
  return receivedAt !== null && now - Date.parse(receivedAt) <= BOX_OFFLINE_MS;
}
