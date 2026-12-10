import { feedPage, idParam, speakersFor } from "@/lib/streams";

export const dynamic = "force-dynamic";

/** One older page of the streams feed, with the speakers its turns name. */
export async function GET(req: Request) {
  const p = new URL(req.url).searchParams;
  const turns = await feedPage(p.get("source") || null, idParam(p.get("before")));
  const speakers = await speakersFor(turns.map((t) => t.sessionId));
  return Response.json({ turns, speakers });
}
