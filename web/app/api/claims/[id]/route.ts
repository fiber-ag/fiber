import { getClaim } from "@/lib/claims";

export const dynamic = "force-dynamic";

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const found = await getClaim((await params).id);
  return found ? Response.json(found) : Response.json({ error: "not found" }, { status: 404 });
}
