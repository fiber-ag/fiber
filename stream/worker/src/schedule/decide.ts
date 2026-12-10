export interface PlanSource { id: string; url: string; priority: number; enabled: boolean }
export interface Running { sessionId: string; sourceId: string; priority: number }
/** stop: session ids; waiting: source ids that are live with no slot. */
export interface Decision { start: PlanSource[]; stop: string[]; waiting: string[] }

/**
 * Pure slot allocation. Order is priority ascending (1 is highest), then source id. A running source that is
 * enabled keeps competing for a slot even when the probe missed it, so a probe miss never kills a session.
 */
export function decide(input: { slots: number; sources: PlanSource[]; live: Set<string>; running: Running[] }): Decision {
  const slots = Math.max(0, Math.floor(input.slots));
  const runningSources = new Set(input.running.map((r) => r.sourceId));
  const ordered = input.sources
    .filter((s) => s.enabled)
    .sort((a, b) => a.priority - b.priority || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const wanted = ordered.filter((s) => input.live.has(s.id) || runningSources.has(s.id)).slice(0, slots);
  const wantedIds = new Set(wanted.map((s) => s.id));

  const stop: string[] = [];
  const kept = new Set<string>();
  for (const r of input.running) {
    // A second session for a source already kept is a duplicate and gives its slot back.
    if (wantedIds.has(r.sourceId) && !kept.has(r.sourceId)) kept.add(r.sourceId);
    else stop.push(r.sessionId);
  }
  const start = wanted.filter((s) => !kept.has(s.id) && input.live.has(s.id)).slice(0, Math.max(0, slots - kept.size));
  const waiting = ordered.filter((s) => input.live.has(s.id) && !wantedIds.has(s.id)).map((s) => s.id);
  return { start, stop, waiting };
}
