import { pool } from "@/lib/db";
import { boxAuth, knownVoices } from "@/lib/box";

export const dynamic = "force-dynamic";

/** The people Fiber has named before, with a voiceprint of each, so the box can name a returning voice as it speaks. */
export async function GET(req: Request) {
  const auth = boxAuth(req.headers.get("authorization"), process.env.BOX_INGEST_TOKEN);
  if (auth === "unset") return Response.json({ error: "BOX_INGEST_TOKEN is not configured" }, { status: 503 });
  if (auth === "denied") return Response.json({ error: "unauthorized" }, { status: 401 });
  return Response.json({ voices: await knownVoices(pool) });
}
