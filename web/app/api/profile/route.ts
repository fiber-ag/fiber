import { execFile } from "node:child_process";
import path from "node:path";
import { editable } from "@/lib/profile-edit";

export const dynamic = "force-dynamic";

const FIELDS = ["image", "headline", "url", "summary"] as const;

/**
 * Pins a profile through `fiber profile set`, so the photo download, the 'manual' source and the undoable revision
 * live in one place, the CLI. Arguments go as an array to execFile: no shell sees them.
 */
export async function POST(req: Request) {
  if (!editable()) return Response.json({ error: "profile editing is only available in local development" }, { status: 403 });
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const id = typeof body?.id === "string" ? body.id : "";
  if (!/^[a-z]{1,3}:[\w.-]{1,120}$/.test(id)) return Response.json({ error: "bad entity id" }, { status: 400 });
  const args = [path.join(process.cwd(), "..", "src", "cli.ts"), "profile", "set", id];
  for (const f of FIELDS) {
    const v = typeof body?.[f] === "string" ? (body[f] as string).trim() : "";
    if (!v) continue;
    if ((f === "image" || f === "url") && !/^https?:\/\//i.test(v)) return Response.json({ error: `${f} must be an http(s) link` }, { status: 400 });
    args.push(`--${f}`, v);
  }
  if (args.length === 4) return Response.json({ error: "nothing to save" }, { status: 400 });
  args.push("--reason", "profile pinned on /profiles");
  return new Promise<Response>((resolve) => {
    execFile(process.execPath, args, { cwd: path.join(process.cwd(), ".."), timeout: 60_000 }, (err, stdout, stderr) => {
      // The CLI dies with a stack trace; its "Error: ..." line is the message worth showing.
      if (err) resolve(Response.json({ error: /^\w*Error: (.*)$/m.exec(stderr)?.[1] ?? err.message }, { status: 422 }));
      else resolve(Response.json({ ok: true, message: stdout.trim() }));
    });
  });
}
