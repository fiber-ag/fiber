import { pool } from "@/lib/db";
import { applyBatch, BatchRejected, boxAuth, parseBatch } from "@/lib/box";

export const dynamic = "force-dynamic";

/** One batch of sessions, speakers and turns from the box; turns are write-once, so a resend is harmless. */
export async function POST(req: Request) {
  const auth = boxAuth(req.headers.get("authorization"), process.env.BOX_INGEST_TOKEN);
  if (auth === "unset") return Response.json({ error: "BOX_INGEST_TOKEN is not configured" }, { status: 503 });
  if (auth === "denied") return Response.json({ error: "unauthorized" }, { status: 401 });

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "body is not JSON" }, { status: 400 });
  }
  const parsed = parseBatch(body);
  if (!parsed.ok) return Response.json({ error: parsed.error }, { status: parsed.status });

  const b = parsed.batch;
  try {
    const { turns } = await applyBatch(pool, b);
    // A heartbeat-only batch arrives every 15 s and stays quiet; the monitor's live-streams log shows the rest.
    if (turns || b.sessions.length || b.speakers.length) {
      console.log(`box ${b.box_id}: ${turns} new turns, ${b.sessions.length} sessions, ${b.speakers.length} speakers`);
    }
    return Response.json({ ok: true, turns });
  } catch (e) {
    if (e instanceof BatchRejected) {
      console.log(`box ${b.box_id}: batch rejected: ${e.message}`);
      return Response.json({ error: e.message }, { status: 400 });
    }
    throw e;
  }
}
