// The JSON contract with Fiber's /api/box routes (web/lib/box.ts). These two types are copies; there is no shared code.
/** A link an operator queued: listed while it waits for a run and while it runs. */
export type PlanVideo = { video_id: string; source_id: string; url: string; images: boolean; requested_at: string | null };
// `videos` is absent from a Fiber older than video runs.
export type Plan = { slots: number; sources: { id: string; url: string; priority: number; enabled: boolean }[]; videos?: PlanVideo[] };
export type BatchMedia = { title: string | null; channel: string | null; channel_id: string | null; description: string | null; published_at: string | null; duration_s: number | null };
export type BatchThumbnail = {
  jpeg_b64: string;
  people: { name: string; role: string | null; handle: string | null; moderator: boolean; photo: BatchBox | null; card: BatchBox | null }[];
};
export type BatchBox = { x0: number; y0: number; x1: number; y1: number };
export type KnownVoice = { name: string; role: string | null; embedding: number[]; n: number };
export type IngestBatch = {
  box_id: string;
  heartbeat?: { at: string; [k: string]: unknown };
  sessions: {
    id: string; source_id: string; video_id: string; status: "starting" | "live" | "stopped" | "error";
    started_at: string | null; ended_at: string | null; error: string | null; asr_model: string | null;
    // Sent for a video run only: a live session's row is as it always was.
    kind?: "live" | "video"; complete?: boolean; error_kind?: "failed" | "blocked" | "stopped" | null; media?: BatchMedia | null;
    // A video run's thumbnail and the people it prints, sent once, after the run was named.
    thumbnail?: BatchThumbnail;
    // The cards the video showed that print someone (title slides, speaker cards), each with its picture, sent once on
    // the run's last batch: a speaker named from a card takes its photo and crop from that picture.
    cards?: (BatchThumbnail & { t: number })[];
  }[];
  speakers: {
    session_id: string; speaker_id: string; merged_into: string | null; name: string | null; role: string | null;
    name_source: "transcript" | "caption" | "voiceprint" | "description" | "thumbnail" | null; confidence: number | null; evidence: string | null; promo: boolean;
  }[];
  // A speaker's voiceprint, sent when it changed; n is how many diarization windows it averages.
  voices: { session_id: string; speaker_id: string; n: number; embedding: number[] }[];
  // The caption crop that named a speaker, as base64 JPEG, sent once per speaker and caption frame.
  captions: { session_id: string; speaker_id: string; frame_id: number; jpeg_b64: string }[];
  turns: { session_id: string; seq: number; t0: number; t1: number; speaker_id: string | null; text: string }[];
};

export type IngestResult = { ok: true; turns: number } | { ok: false; status: number; error: string };

export interface FiberClient {
  /** Throws on any failure. */
  plan(): Promise<Plan>;
  /** The people Fiber has named before, with a voiceprint of each. Throws on any failure. */
  voices(): Promise<KnownVoice[]>;
  /** status 0 means the request never got an answer (network failure or timeout). */
  ingest(batch: IngestBatch): Promise<IngestResult>;
}

export function fiberClient(opts: { url: string; token: string; fetch?: typeof fetch; timeoutMs?: number }): FiberClient {
  const doFetch = opts.fetch ?? fetch;
  const base = opts.url.replace(/\/+$/, "");
  const timeoutMs = opts.timeoutMs ?? 20_000;
  const request = (path: string, init: RequestInit): Promise<Response> =>
    doFetch(`${base}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${opts.token}`, "content-type": "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
  const errorOf = async (res: Response): Promise<string> => {
    const text = await res.text().catch(() => "");
    try {
      const body = JSON.parse(text) as { error?: unknown };
      if (typeof body.error === "string") return body.error;
    } catch {
      // not JSON: fall through to the raw text
    }
    return text.slice(0, 500) || `HTTP ${res.status}`;
  };

  return {
    async plan() {
      const res = await request("/api/box/plan", { method: "GET" });
      if (!res.ok) throw new Error(`plan: HTTP ${res.status}: ${await errorOf(res)}`);
      return (await res.json()) as Plan;
    },
    async voices() {
      const res = await request("/api/box/voices", { method: "GET" });
      if (!res.ok) throw new Error(`voices: HTTP ${res.status}: ${await errorOf(res)}`);
      return ((await res.json()) as { voices: KnownVoice[] }).voices;
    },
    async ingest(batch) {
      try {
        const res = await request("/api/box/ingest", { method: "POST", body: JSON.stringify(batch) });
        if (!res.ok) return { ok: false, status: res.status, error: await errorOf(res) };
        const body = (await res.json().catch(() => ({}))) as { turns?: unknown };
        return { ok: true, turns: typeof body.turns === "number" ? body.turns : 0 };
      } catch (e) {
        return { ok: false, status: 0, error: e instanceof Error ? e.message : String(e) };
      }
    },
  };
}
