import { videoCancel } from "@/lib/admin";
import { pool } from "@/lib/db";
import { cancelRun } from "@/lib/video-runs";

export const dynamic = "force-dynamic";

/** Takes a waiting video run out of the queue: admin only, the same write as `fiber videos cancel`. */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  return videoCancel(req, (await params).id, (id) => cancelRun(pool, id));
}
