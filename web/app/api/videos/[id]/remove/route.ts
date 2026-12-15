import { videoRemove } from "@/lib/admin";
import { pool } from "@/lib/db";
import { removeRun } from "@/lib/video-runs";

export const dynamic = "force-dynamic";

/** Deletes a cancelled or failed video run that never gave a transcript: admin only, the same write as `fiber videos remove`. */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  return videoRemove(req, (await params).id, (id) => removeRun(pool, id));
}
