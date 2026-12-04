import { parseFilter } from "@/lib/filters";
import { listSignals } from "@/lib/queries";
import { scopeFrom } from "@/lib/scope";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const p = new URL(req.url).searchParams;
  return Response.json(await listSignals(parseFilter(p), scopeFrom(p), p.get("cursor")));
}
