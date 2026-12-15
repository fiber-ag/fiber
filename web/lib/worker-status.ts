import type { WorkerId, WorkerSnapshot } from "./pipeline-now.ts";
import type { QueueCounts } from "./queues.ts";

const QUIET = 10 * 60_000;

export function workerStatus(worker: WorkerSnapshot, waiting: number | null, output: number | null, now: number) {
  const last = Math.max(worker.lastSignalAt ?? 0, output ?? 0);
  const active = worker.passStartedAt !== null || worker.working.length > 0;
  const overdue = worker.working.some((job) => now - Date.parse(job.since) >= QUIET);
  if (overdue || (active && now - last >= QUIET)) return "Possibly stuck";
  if (active) return "Running";
  if (worker.failed && (worker.lastSignalAt ?? 0) >= last) return "Pass errors";
  if (worker.held && worker.lastSignalAt && now - worker.lastSignalAt < QUIET) return "Waiting for articles";
  if (waiting && last && now - last >= QUIET) return "Check queue";
  if (output && now - output < 120_000) return "Recent output";
  if (worker.lastSignalAt && now - worker.lastSignalAt < QUIET) return "Between passes";
  return "No recent signal";
}

export function workerRows(workers: Record<WorkerId, WorkerSnapshot>, totals: Record<string, number | null>, q: QueueCounts | null, now: number) {
  const rows = [
    { id: "gate", name: "Gate & full text", stage: "gate", waiting: q && q.gate + q.full_text, output: totals.last_gate_at },
    { id: "articles", name: "Article arguments", stage: "arguments", waiting: totals.pending, output: totals.last_episode_call_at },
    { id: "videos", name: "Video arguments", stage: "videoargs", waiting: q && q.noise + q.video_windows + q.live_windows, output: Math.max(totals.last_window_call_at ?? 0, totals.last_noise_at ?? 0, totals.last_speaker_at ?? 0) || null },
    { id: "resolve", name: "Resolution", stage: "resolve", waiting: null, output: totals.last_resolve_at },
    { id: "stories", name: "Stories & briefs", stage: "stories", waiting: q && q.stories + q.briefs, output: totals.last_story_at },
  ] as const;
  return rows.map((row) => {
    const worker = workers[row.id];
    return { ...row, ...worker, status: workerStatus(worker, row.waiting, row.output, now) } as const;
  });
}

export type WorkerRow = ReturnType<typeof workerRows>[number];
