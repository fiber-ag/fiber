import { z } from "zod";

import { type CallSummary, ImageBox, type ThumbnailPerson } from "../contracts";
import * as calls from "../repositories/calls";
import { callStructured, type StructuredDeps } from "./structured";

const BoxOut = z.object({ x0: z.number(), y0: z.number(), x1: z.number(), y1: z.number() });
export const ThumbnailOutput = z.object({
  people: z.array(z.object({
    name: z.string(), role: z.string().nullable(), handle: z.string().nullable(), moderator: z.boolean(),
    photo: BoxOut.nullable(), card: BoxOut.nullable(),
  })),
});
export type ThumbnailOutput = z.infer<typeof ThumbnailOutput>;

// maxresdefault is missing for some uploads; hqdefault always exists. A missing one answers 404, or a 120x90 grey placeholder.
const SIZES = ["maxresdefault", "hqdefault"];
const PLACEHOLDER_MAX_BYTES = 2000;
const TIMEOUT_MS = 20_000;

/** The video's thumbnail as JPEG bytes, or null when YouTube has none. Never throws. */
export async function fetchThumbnail(videoId: string, doFetch: typeof fetch = fetch): Promise<Buffer | null> {
  for (const size of SIZES) {
    try {
      const res = await doFetch(`https://i.ytimg.com/vi/${encodeURIComponent(videoId)}/${size}.jpg`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!res.ok) continue;
      const bytes = Buffer.from(await res.arrayBuffer());
      if (bytes.length > PLACEHOLDER_MAX_BYTES && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return bytes;
    } catch {
      // A timeout or a refused connection: try the next size.
    }
  }
  return null;
}

const tidy = (s: string | null): string | null => {
  const t = s?.replace(/\s+/g, " ").trim() ?? "";
  return t === "" ? null : t;
};

/** A box that lies on the picture and has an area, clamped to it; null otherwise. */
function box(b: z.infer<typeof BoxOut> | null): ImageBox | null {
  if (!b) return null;
  const c = (v: number) => Math.min(1, Math.max(0, v));
  const out = { x0: c(b.x0), y0: c(b.y0), x1: c(b.x1), y1: c(b.y1) };
  return out.x1 - out.x0 > 0.01 && out.y1 - out.y0 > 0.01 ? ImageBox.parse(out) : null;
}

/** The people the model read, cleaned: a name of at least two words, once each. */
export function cleanPeople(out: ThumbnailOutput): ThumbnailPerson[] {
  const seen = new Set<string>();
  return out.people.flatMap((p) => {
    const name = tidy(p.name);
    if (!name || name.split(" ").length < 2 || seen.has(name.toLowerCase())) return [];
    seen.add(name.toLowerCase());
    const handle = tidy(p.handle);
    return [{ name, role: tidy(p.role), handle: handle && /^@?[A-Za-z0-9_]{1,30}$/.test(handle) ? handle.replace(/^@?/, "@") : null, moderator: p.moderator, photo: box(p.photo), card: box(p.card) }];
  });
}

const clock = (t: number): string => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;

/** One vision call over a card frame of the video, with the card prompt. Never throws for a model failure: a failed call reads nobody. */
export async function readCard(deps: StructuredDeps, input: { jpegB64: string; title: string | null; t: number }): Promise<{ call: CallSummary; people: ThumbnailPerson[]; callId: number }> {
  const user = `frame at ${clock(input.t)} of the video "${input.title ?? "(no title)"}"`;
  const { call, data } = await callStructured(deps, ThumbnailOutput, { t0: input.t, t1: input.t }, user, [{ mediaType: "image/jpeg", data: input.jpegB64 }]);
  return { call: calls.toSummary(call, 0), people: data ? cleanPeople(data) : [], callId: call.id };
}

/** One vision call over the thumbnail. Never throws for a model failure: a failed call reads nobody. */
export async function readThumbnail(deps: StructuredDeps, input: { jpegB64: string; title: string | null }): Promise<{ call: CallSummary; people: ThumbnailPerson[]; callId: number }> {
  const user = `thumbnail of the video "${input.title ?? "(no title)"}"`;
  const { call, data } = await callStructured(deps, ThumbnailOutput, { t0: 0, t1: 0 }, user, [{ mediaType: "image/jpeg", data: input.jpegB64 }]);
  return { call: calls.toSummary(call, 0), people: data ? cleanPeople(data) : [], callId: call.id };
}
