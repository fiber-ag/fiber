import { pipelineNow } from "@/lib/pipeline-now";

export const dynamic = "force-dynamic";

export async function GET() {
  const workers = await pipelineNow();
  return Response.json({ workers, at: Date.now() }, { headers: { "Cache-Control": "no-store" } });
}
