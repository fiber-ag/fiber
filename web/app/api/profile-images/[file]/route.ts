import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const TYPES: Record<string, string> = { jpg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif" };

export async function GET(_request: Request, context: { params: Promise<{ file: string }> }) {
  const { file } = await context.params;
  if (!/^[a-z0-9-]+-[a-f0-9]{8}\.(jpg|png|webp|gif)$/.test(file)) return new Response("Invalid filename", { status: 400 });
  try {
    const handle = await open(join(process.cwd(), "public", "profiles", file), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      if (!(await handle.stat()).isFile()) return new Response("Not found", { status: 404 });
      const bytes = await handle.readFile();
      return new Response(bytes, {
        headers: {
          "Content-Type": TYPES[file.slice(file.lastIndexOf(".") + 1)],
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "public, max-age=31536000, immutable",
        },
      });
    } finally { await handle.close(); }
  } catch (error) {
    if (error instanceof Error && "code" in error && ["ENOENT", "ELOOP", "ENOTDIR"].includes(String(error.code))) return new Response("Not found", { status: 404 });
    throw error;
  }
}
