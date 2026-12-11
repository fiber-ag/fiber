import { pool } from "@/lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** The on-screen caption crop that named a speaker. The page's URL carries the frame id, so a response never changes. */
export async function GET(_request: Request, context: { params: Promise<{ session: string; label: string }> }) {
  const { session, label } = await context.params;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(session)) return new Response("Invalid session", { status: 400 });
  const row = (await pool.query<{ image: Buffer }>("select image from speaker_captions where session_id = $1 and label = $2", [session, label])).rows[0];
  if (!row) return new Response("Not found", { status: 404 });
  return new Response(new Uint8Array(row.image), {
    headers: { "Content-Type": "image/jpeg", "X-Content-Type-Options": "nosniff", "Cache-Control": "public, max-age=31536000, immutable" },
  });
}
