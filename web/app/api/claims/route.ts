import { listClaims } from "@/lib/claims";
import { parseSourceGroup } from "@/lib/sources";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const p = new URL(req.url).searchParams;
  const limit = p.get("limit");
  return Response.json(
    await listClaims({ cursor: p.get("cursor"), limit: limit ? Number(limit) : undefined, source: parseSourceGroup(p.get("source")), q: p.get("q"), speaker: p.get("speaker"), entity: p.get("entity") }),
  );
}
