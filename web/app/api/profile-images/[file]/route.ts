import { pool } from "../../../../lib/db.ts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Serves an entity photo from the `photos` table; names are content addressed, so a response never changes. */
export async function GET(_request: Request, context: { params: Promise<{ file: string }> }) {
  const { file } = await context.params;
  if (!/^[a-z0-9-]+-[a-f0-9]{8}\.(jpg|png|webp|gif)$/.test(file)) return new Response("Invalid filename", { status: 400 });
  const row = (await pool.query<{ mime: string; bytes: Buffer }>("select mime, bytes from photos where name = $1", [file])).rows[0];
  if (!row) return new Response("Not found", { status: 404 });
  return new Response(new Uint8Array(row.bytes), {
    headers: {
      "Content-Type": row.mime,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "public, max-age=31536000, immutable",
    },
  });
}
