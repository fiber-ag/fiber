import { videoAdd } from "@/lib/admin";
import { pool } from "@/lib/db";
import { addRun, listRuns } from "@/lib/video-runs";

export const dynamic = "force-dynamic";

/** The video runs the status page shows: what is running, the queue, and the latest finished ones. */
export async function GET() {
  return Response.json({ runs: await listRuns(pool) });
}

/** Queues a YouTube link for the stream box: admin only, the same write as `fiber videos add`. */
export async function POST(req: Request) {
  return videoAdd(req, (url, images, rerun) => addRun(pool, url, images, rerun));
}
