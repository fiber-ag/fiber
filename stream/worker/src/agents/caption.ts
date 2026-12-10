import { z } from "zod";

import { CaptionKind, type CallSummary } from "../contracts";
import { mmss } from "../pipeline/window";
import * as calls from "../repositories/calls";
import * as captions from "../repositories/captions";
import { callStructured, type StructuredDeps } from "./structured";

export const CaptionOutput = z.object({ kind: CaptionKind, name: z.string().nullable(), title: z.string().nullable(), text: z.string().nullable() });
export type CaptionOutput = z.infer<typeof CaptionOutput>;

export interface Reading {
  t: number;
  frameId: number;
  kind: CaptionKind;
  name: string | null;
  title: string | null;
  text: string | null;
}

export interface CaptionFrame {
  id: number;
  t: number;
  ocrText: string;
  jpegB64: string;
}

/** One vision call over a caption crop. Never throws for a model failure: a failed call stores no reading and answers `other`. */
export async function readCaption(deps: StructuredDeps, frame: CaptionFrame): Promise<{ call: CallSummary | null; reading: Reading }> {
  const { db, sessionId } = deps;
  const blank = { t: frame.t, frameId: frame.id, name: null, title: null, text: null };
  // The local OCR found no text: nothing on screen to read, so no call.
  if (frame.ocrText.trim() === "") {
    await captions.insertReading(db, sessionId, { frameId: frame.id, callId: null, kind: "none", name: null, title: null, text: null });
    return { call: null, reading: { ...blank, kind: "none" } };
  }
  const user = `caption frame ${frame.id} at ${mmss(frame.t)}; local OCR read: "${frame.ocrText}"`;
  const { call, data } = await callStructured(deps, CaptionOutput, { t0: frame.t, t1: frame.t }, user, [{ mediaType: "image/jpeg", data: frame.jpegB64 }]);
  const summary = calls.toSummary(call, 0);
  if (!data) return { call: summary, reading: { ...blank, kind: "other" } };
  const name = data.name?.trim() || null;
  const text = data.text?.trim() || null;
  // A person caption is only one with a name in it; anything else keeps no name or title.
  const reading: Reading =
    data.kind === "person" && name
      ? { t: frame.t, frameId: frame.id, kind: "person", name, title: data.title?.trim() || null, text }
      : { ...blank, kind: data.kind === "person" ? "other" : data.kind, text };
  await captions.insertReading(db, sessionId, { frameId: frame.id, callId: call.id, kind: reading.kind, name: reading.name, title: reading.title, text: reading.text });
  return { call: summary, reading };
}
