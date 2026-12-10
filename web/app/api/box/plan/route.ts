import { pool } from "@/lib/db";
import { boxAuth, loadPlan } from "@/lib/box";

export const dynamic = "force-dynamic";

/** What the box should stream: its slot count and the stream sources in priority order. */
export async function GET(req: Request) {
  const auth = boxAuth(req.headers.get("authorization"), process.env.BOX_INGEST_TOKEN);
  if (auth === "unset") return Response.json({ error: "BOX_INGEST_TOKEN is not configured" }, { status: 503 });
  if (auth === "denied") return Response.json({ error: "unauthorized" }, { status: 401 });
  return Response.json(await loadPlan(pool));
}
