import { STREAM } from "./stream.ts";
import type { Pipeline } from "./types.ts";
import { VIDEO } from "./video.ts";

/** One pipeline per kind of run. They share the GPU box's slots and end in the same Fiber steps. */
export const PIPELINES: Pipeline[] = [STREAM, VIDEO];

export function pickPipeline(id: string | undefined): Pipeline {
  return PIPELINES.find((p) => p.id === id) ?? PIPELINES[0];
}
