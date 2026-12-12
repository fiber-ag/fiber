import { STREAM } from "./stream.ts";
import { X } from "./x.ts";
import type { Pipeline } from "./types.ts";

export const PIPELINES: Pipeline[] = [STREAM, X];

export function pickPipeline(id: string | undefined): Pipeline {
  return PIPELINES.find((p) => p.id === id) ?? PIPELINES[0];
}
