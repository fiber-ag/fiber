import { tail } from "@/lib/logs";
import { editable } from "@/lib/profile-edit";

export const dynamic = "force-dynamic";

// Which process log each map stage reads, and which of its lines belong to that stage. `pnpm start` writes the
// logs; review, clean and lessons run by hand, so their files exist only when run with output sent there.
const STAGES: Record<string, { task: string; match?: RegExp }> = {
  // The box pushes through the web app's /api/box/ingest, which logs one line per batch that carries data.
  streams: { task: "web", match: /^\S+ box / },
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

/** The last lines of a stage's process log, newest last. Local development only: logs can hold hosts and errors. */
export async function GET(req: Request) {
  // A public deploy can opt in with FIBER_PUBLIC_LOGS=1 so the monitor's hover logs work there too.
  if (!editable() && process.env.FIBER_PUBLIC_LOGS !== "1") return Response.json({ error: "logs are available only in local development" }, { status: 404 });
  const stage = STAGES[new URL(req.url).searchParams.get("stage") ?? ""];
  if (!stage) return Response.json({ error: "unknown stage" }, { status: 400 });
  const { at, lines } = await tail(stage.task);
  return Response.json({
    task: stage.task,
    at,
    lines: lines.filter((l) => !/^\S+ (> |$)/.test(l) && (!stage.match || stage.match.test(l))).slice(-40),
  });
}
