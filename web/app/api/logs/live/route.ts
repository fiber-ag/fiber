import { ADMIN_COOKIE, isAdmin } from "@/lib/admin";
import { merged } from "@/lib/logs";
import { editable } from "@/lib/profile-edit";
import { cookies } from "next/headers";

export const dynamic = "force-dynamic";

/** Every task's recent log lines, interleaved by time. Admin only on a deploy: unfiltered logs can hold hosts, URLs and errors. */
export async function GET() {
  if (!editable() && !isAdmin((await cookies()).get(ADMIN_COOKIE)?.value)) return Response.json({ error: "log in as admin" }, { status: 401 });
  return Response.json({ lines: await merged() });
}
