import type { Scope } from "./queries.ts";

export function scopeFrom(p: URLSearchParams): Scope {
  return { entity: p.get("entity"), speaker: p.get("speaker"), voice: p.get("voice") };
}
