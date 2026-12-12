import { listClaims, parseClaimQuery } from "@/lib/claims";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  return Response.json(await listClaims(parseClaimQuery(new URL(req.url).searchParams)));
}
