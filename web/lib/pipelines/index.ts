import { STREAM } from "./stream.ts";
import { X } from "./x.ts";
import type { Pipeline } from "./types.ts";
import { VIDEO } from "./video.ts";

/** One pipeline per kind of run. The stream and the video share the GPU box's slots and end in the same Fiber steps. */
export const PIPELINES: Pipeline[] = [STREAM, VIDEO, X];

export function pickPipeline(id: string | undefined): Pipeline {
  return PIPELINES.find((p) => p.id === id) ?? PIPELINES[0];
}
