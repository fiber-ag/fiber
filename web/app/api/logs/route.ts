import { open } from "node:fs/promises";
import path from "node:path";
import { editable } from "@/lib/profile-edit";

export const dynamic = "force-dynamic";

// Which process log each map stage reads, and which of its lines belong to that stage. `pnpm start` writes the
// logs; review, clean and lessons run by hand, so their files exist only when run with output sent there.
const STAGES: Record<string, { task: string; match?: RegExp }> = {
  streams: { task: "speech" },
  articles: { task: "poll", match: /fetched|^\S+ poll |treasury/ },
  noise: { task: "pipeline", match: /noise|streams:/ },
  speaker: { task: "pipeline", match: /speaker|voice|streams:/ },
  identity: { task: "pipeline", match: /voice|alias|identity/ },
  episodes: { task: "pipeline" },
  entities: { task: "pipeline" },
  arguments: { task: "pipeline" },
  merge: { task: "pipeline", match: /filed|dropped|error/i },
  resolve: { task: "pipeline", match: /resolve/ },
  publish: { task: "pipeline", match: /filed|resolve/ },
  outcomes: { task: "moves", match: /Z moves:/ },
  storymoves: { task: "moves", match: /story moves/ },
  videos: { task: "videos" },
  verdicts: { task: "videos", match: /verdict/ },
  // The gate prints no per-pass line yet; "gate" alone would match article titles.
  gate: { task: "pipeline", match: /screened|gate: / },
  stories: { task: "pipeline", match: /^\S+ (stories|story-merge|briefs):/ },
  review: { task: "review" },
  clean: { task: "clean" },
  lessons: { task: "review", match: /lesson/ },
};
const LOGS = path.join(process.cwd(), "..", "logs");
const TAIL_BYTES = 64 * 1024;

/** The last lines of a stage's process log, newest last. Local development only: logs can hold hosts and errors. */
export async function GET(req: Request) {
  // A public deploy can opt in with FIBER_PUBLIC_LOGS=1 so the monitor's hover logs work there too.
  if (!editable() && process.env.FIBER_PUBLIC_LOGS !== "1") return Response.json({ error: "logs are available only in local development" }, { status: 404 });
  const stage = STAGES[new URL(req.url).searchParams.get("stage") ?? ""];
  if (!stage) return Response.json({ error: "unknown stage" }, { status: 400 });
  const file = path.join(LOGS, `${stage.task}.log`);
  let text = "";
  let at: string | null = null;
  let cut = false;
  try {
    const fh = await open(file);
    try {
      const { size, mtime } = await fh.stat();
      const start = Math.max(0, size - TAIL_BYTES);
      cut = start > 0;
      const buf = Buffer.alloc(size - start);
      await fh.read(buf, 0, buf.length, start);
      text = buf.toString("utf8");
      at = mtime.toISOString();
    } finally {
      await fh.close();
    }
  } catch {
    return Response.json({ task: stage.task, at: null, lines: [] });
  }
  const lines = text
    .replace(/\x1b\[[0-9;]*m/g, "")
    .split("\n")
    .slice(cut ? 1 : 0) // the first line of a cut tail is partial
    .filter((l) => l.trim() && !/^\S+ (> |$)/.test(l) && (!stage.match || stage.match.test(l)))
    .slice(-40);
  return Response.json({ task: stage.task, at, lines });
}
