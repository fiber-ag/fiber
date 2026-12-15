import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { youtubeVideoId } from "./video-runs.ts";

/** The operator's login for the few writes the site allows: one shared token in FIBER_ADMIN_TOKEN. Unset, admin is off.
 *  The cookie holds an HMAC of a fixed label keyed by the token, never the token, so changing the token logs everyone out.
 *  ponytail: no login rate limit; the token must be long and random (openssl rand -hex 32), which makes guessing moot. */
export const ADMIN_COOKIE = "fiber_admin";
const MAX_AGE_S = 30 * 24 * 3600;

const digest = (s: string) => createHash("sha256").update(s).digest();
const same = (a: string, b: string) => timingSafeEqual(digest(a), digest(b));

export const adminToken = () => process.env.FIBER_ADMIN_TOKEN || undefined;
export const sessionValue = (token: string) => createHmac("sha256", token).update("fiber admin session v1").digest("hex");

export function isAdmin(cookie: string | undefined, token = adminToken()): boolean {
  return Boolean(token && cookie && same(cookie, sessionValue(token)));
}

/** When FIBER_ADMIN_TOKEN is set, developer pages and menu always require the admin cookie. Unset, local dev stays open and production fails closed. */
export function developerAllowed(cookie: string | undefined, token = adminToken(), nodeEnv = process.env.NODE_ENV): boolean {
  if (!token) return nodeEnv !== "production";
  return isAdmin(cookie, token);
}

/** Only same-origin relative paths are valid login redirect targets; anything else falls back to /monitor. */
export function safeNextPath(raw: string | null | undefined, fallback = "/monitor"): string {
  if (!raw || !raw.startsWith("/") || raw.startsWith("//") || raw.includes("\\") || /[\u0000-\u001f\u007f]/.test(raw)) return fallback;
  if (raw === "/admin" || raw.startsWith("/admin?") || raw.startsWith("/admin/")) return fallback;
  return raw;
}

/** Decides what proxy.ts should do for a gated developer request: null to continue, a 401 JSON Response for /api/*, or a /admin redirect URL for pages. */
export function developerGate(
  pathname: string,
  search: string,
  cookie: string | undefined,
  token = adminToken(),
  nodeEnv = process.env.NODE_ENV,
): { action: "allow" } | { action: "unauthorized" } | { action: "redirect"; location: string } {
  if (developerAllowed(cookie, token, nodeEnv)) return { action: "allow" };
  if (pathname.startsWith("/api/")) return { action: "unauthorized" };
  const next = safeNextPath(`${pathname}${search}`);
  return { action: "redirect", location: `/admin?next=${encodeURIComponent(next)}` };
}

export function cookieValue(header: string | null, name = ADMIN_COOKIE): string | undefined {
  for (const part of header?.split(";") ?? []) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return undefined;
}

function setCookie(value: string, maxAge: number): string {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  return `${ADMIN_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`;
}

/** JSON only, so a cross-site form cannot post without a CORS preflight, and a foreign Origin is refused (as /api/labels). */
function refuse(req: Request): Response | null {
  const origin = req.headers.get("origin");
  if (origin !== null) {
    let host: string | null = null;
    try {
      host = new URL(origin).host;
    } catch {}
    if (host !== req.headers.get("host")) return Response.json({ error: "cross-origin request" }, { status: 403 });
  }
  if (!req.headers.get("content-type")?.startsWith("application/json")) return Response.json({ error: "send application/json" }, { status: 415 });
  return null;
}

async function json(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await req.json();
    return typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export async function login(req: Request, token = adminToken()): Promise<Response> {
  if (!token) return Response.json({ error: "admin is disabled" }, { status: 404 });
  const refused = refuse(req);
  if (refused) return refused;
  const body = await json(req);
  if (typeof body?.token !== "string" || !same(body.token, token)) return Response.json({ error: "wrong token" }, { status: 401 });
  return Response.json({ admin: true }, { headers: { "set-cookie": setCookie(sessionValue(token), MAX_AGE_S) } });
}

export function logout(): Response {
  return Response.json({ admin: false }, { headers: { "set-cookie": setCookie("", 0) } });
}

/** The gate every admin write passes: same origin, admin on, the admin cookie, a JSON body. Answers the refusal, or the body. */
async function adminBody(req: Request, token: string | undefined): Promise<Response | Record<string, unknown> | null> {
  const origin = refuse(req);
  if (origin?.status === 403) return origin;
  if (!token) return Response.json({ error: "admin is disabled" }, { status: 403 });
  if (!isAdmin(cookieValue(req.headers.get("cookie")), token)) return Response.json({ error: "log in as admin" }, { status: 401 });
  if (origin) return origin;
  return json(req);
}

/** POST /api/sources/[id]/speech {on}: `set` answers false when no source with that id can take speech. */
export async function speechToggle(req: Request, id: string, set: (id: string, on: boolean) => Promise<boolean>, token = adminToken()): Promise<Response> {
  const body = await adminBody(req, token);
  if (body instanceof Response) return body;
  if (typeof body?.on !== "boolean") return Response.json({ error: "on must be a boolean" }, { status: 400 });
  if (!(await set(id, body.on))) return Response.json({ error: `no stream or YouTube channel source ${id}` }, { status: 404 });
  return Response.json({ id, speech: body.on });
}

/** POST /api/videos {url, images?}: queues one YouTube link for the stream box, the same write as `fiber videos add`. */
export async function videoAdd(
  req: Request,
  add: (url: string, images: boolean, rerun: boolean) => Promise<{ videoId: string; result: string }>,
  token = adminToken(),
): Promise<Response> {
  const body = await adminBody(req, token);
  if (body instanceof Response) return body;
  if (typeof body?.url !== "string" || !youtubeVideoId(body.url)) return Response.json({ error: "not a YouTube video URL" }, { status: 400 });
  if (body.images !== undefined && typeof body.images !== "boolean") return Response.json({ error: "images must be a boolean" }, { status: 400 });
  if (body.rerun !== undefined && typeof body.rerun !== "boolean") return Response.json({ error: "rerun must be a boolean" }, { status: 400 });
  const r = await add(body.url, body.images === true, body.rerun === true);
  return Response.json({ video_id: r.videoId, result: r.result });
}

/** POST /api/videos/[id]/cancel: `cancel` answers false when no run with that id is waiting. */
export async function videoCancel(req: Request, id: string, cancel: (id: string) => Promise<boolean>, token = adminToken()): Promise<Response> {
  const body = await adminBody(req, token);
  if (body instanceof Response) return body;
  if (!(await cancel(id))) return Response.json({ error: `no waiting video run ${id}` }, { status: 404 });
  return Response.json({ video_id: id, cancelled: true });
}

/** POST /api/videos/[id]/remove: `remove` answers false when no cancelled or failed run without a transcript has that id. */
export async function videoRemove(req: Request, id: string, remove: (id: string) => Promise<boolean>, token = adminToken()): Promise<Response> {
  const body = await adminBody(req, token);
  if (body instanceof Response) return body;
  if (!(await remove(id))) return Response.json({ error: `no cancelled or failed video run ${id} without a transcript` }, { status: 404 });
  return Response.json({ video_id: id, removed: true });
}
