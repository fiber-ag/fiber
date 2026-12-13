import { z } from "zod";

import type { Media, Speaker, ThumbnailPerson } from "../contracts";
import type { Line } from "../pipeline/lines";
import { judgeVideoProposals, renderVideoWindow, talkOf } from "../pipeline/video-naming";
import * as calls from "../repositories/calls";
import * as names from "../repositories/names";
import * as speakers from "../repositories/speakers";
import type { NameResult } from "./name";
import { callStructured, type StructuredDeps } from "./structured";

export const VideoNameOutput = z.object({
  proposals: z.array(
    z.object({
      speaker_id: z.string().min(1), name: z.string().min(1), role: z.string().nullable(),
      proof: z.enum(["quote", "chapter", "sole", "thumbnail"]), confidence: z.number().min(0).max(1), quote: z.string(),
    }),
  ),
});
export type VideoNameOutput = z.infer<typeof VideoNameOutput>;

const LOST_RACE = "speaker merged or named more strongly during the call";

export interface VideoNameDeps extends StructuredDeps {
  floor: number;
  maxChars: number;
}

/**
 * The one naming call of a video run, over the whole transcript with what the publisher wrote about the video. Every
 * proposal is stored with the judge's verdict; only accepted ones touch a speaker. Never throws for a model failure.
 * `lines` must have their labels resolved to survivors.
 */
export async function runVideoNaming(
  deps: VideoNameDeps, input: { media: Media; roster: Speaker[]; lines: Line[]; thumbnail?: ThumbnailPerson[] },
): Promise<NameResult> {
  const { db, sessionId } = deps;
  const { media, roster, lines } = input;
  const thumbnail = input.thumbnail ?? [];
  const window = { t0: lines[0]?.t0 ?? 0, t1: lines.at(-1)?.t1 ?? 0 };
  const { call, data } = await callStructured(deps, VideoNameOutput, window, renderVideoWindow(media, roster, lines, deps.maxChars, thumbnail));
  if (!data) return { call: calls.toSummary(call, 0), proposals: [], named: [] };
  const named = new Map<string, Speaker>();
  const verdicts = [];
  for (const p of judgeVideoProposals(data.proposals, { lines, speakers: roster, talk: talkOf(lines), media, floor: deps.floor, thumbnail })) {
    if (p.status !== "accepted") { verdicts.push(p); continue; }
    const speaker = await speakers.setName(db, sessionId, p.speakerId, { name: p.name, role: p.role, confidence: p.confidence, quote: p.quote, callId: call.id, source: p.source });
    if (speaker) named.set(speaker.speaker_id, speaker);
    verdicts.push(speaker ? p : { ...p, status: "rejected" as const, reason: LOST_RACE });
  }
  const proposals = await names.insertMany(db, sessionId, call.id, verdicts);
  return { call: calls.toSummary(call, 0), proposals, named: [...named.values()] };
}
