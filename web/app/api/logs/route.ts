import { cookies } from "next/headers";
import { ADMIN_COOKIE, isAdmin } from "@/lib/admin";
import { tail } from "@/lib/logs";
import { editable } from "@/lib/profile-edit";

export const dynamic = "force-dynamic";

// Which process log each map stage reads, and which of its lines belong to that stage. `pnpm start` writes the logs.
const STAGES: Record<string, { task: string; match?: RegExp }> = {
  // The box pushes through the web app's /api/box/ingest, which logs one line per batch that carries data.
  streams: { task: "web", match: /^\S+ box / },
  articles: { task: "poll", match: /fetched|^\S+ poll |treasury/ },
  // Each loop scripts/start.ts runs writes its own log: gate, articles, videos, resolve, stories.
  gate: { task: "gate" },
  noise: { task: "videos", match: /noise|streams:/ },
  speaker: { task: "videos", match: /speaker|voice|streams:/ },
  identity: { task: "videos", match: /voice|alias|identity/ },
  episodes: { task: "gate", match: /episodes/ },
  videoargs: { task: "videos" },
  entities: { task: "articles" },
  arguments: { task: "articles" },
  merge: { task: "articles", match: /filed|dropped|error/i },
  resolve: { task: "resolve" },
  publish: { task: "resolve", match: /resolve|embed/ },
  outcomes: { task: "moves", match: /Z moves:/ },
  storymoves: { task: "moves", match: /story moves/ },
  stories: { task: "stories" },
  people: { task: "enrich" },
  // The box pushes videos too; the videos loop names and argues them.
  videos: { task: "videos" },
  // Hourly tasks run by scripts/start.ts.
  verdicts: { task: "verdicts" },
  review: { task: "review" },
  "review-sample": { task: "review-sample" },
  clean: { task: "clean" },
  lessons: { task: "review", match: /lesson/ },
};

/** The last lines of a stage's process log, newest last. Local dev or admin only: logs can hold hosts and errors. */
export async function GET(req: Request) {
  // A public deploy can opt in with FIBER_PUBLIC_LOGS=1 so the monitor's hover logs work without a session too.
  const admin = isAdmin((await cookies()).get(ADMIN_COOKIE)?.value);
  if (!editable() && !admin && process.env.FIBER_PUBLIC_LOGS !== "1") {
    return Response.json({ error: "log in as admin" }, { status: 401 });
  }
  const stage = STAGES[new URL(req.url).searchParams.get("stage") ?? ""];
  if (!stage) return Response.json({ error: "unknown stage" }, { status: 400 });
  const { at, lines } = await tail(stage.task);
  return Response.json({
    task: stage.task,
    at,
    lines: lines.filter((l) => !/^\S+ (> |$)/.test(l) && (!stage.match || stage.match.test(l))).slice(-40),
  });
}
