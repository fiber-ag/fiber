import { LABEL_KEYS, parseLabelRequest } from "@/lib/labels";
import { saveLabel } from "@/lib/queries";

export const dynamic = "force-dynamic";

/** The web app's only write: one row of `labels`, the table `fiber label` writes and `fiber score` reads.
 *  JSON only, so a cross-site form cannot post here without a CORS preflight, and a foreign Origin is refused. */
function foreign(origin: string | null, host: string | null): boolean {
  if (origin === null) return false;
  try {
    return new URL(origin).host !== host;
  } catch {
    return true;
  }
}

export async function POST(req: Request) {
  if (foreign(req.headers.get("origin"), req.headers.get("host"))) return Response.json({ error: "cross-origin request" }, { status: 403 });
  if (!req.headers.get("content-type")?.startsWith("application/json")) return Response.json({ error: "send application/json" }, { status: 415 });

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "body is not JSON" }, { status: 400 });
  }
  const parsed = parseLabelRequest(body);
  if ("error" in parsed) return Response.json(parsed, { status: 400 });

  const saved = await saveLabel(parsed.signalId, LABEL_KEYS[parsed.key]);
  if (!saved) return Response.json({ error: `no signal ${parsed.signalId}` }, { status: 404 });
  return Response.json({ signalId: parsed.signalId, ...saved });
}
