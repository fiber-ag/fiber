import { createHash, createHmac, timingSafeEqual } from "node:crypto";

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

/** POST /api/sources/[id]/speech {on}: `set` answers false when no source with that id can take speech. */
export async function speechToggle(req: Request, id: string, set: (id: string, on: boolean) => Promise<boolean>, token = adminToken()): Promise<Response> {
  const origin = refuse(req);
  if (origin?.status === 403) return origin;
  if (!token) return Response.json({ error: "admin is disabled" }, { status: 403 });
  if (!isAdmin(cookieValue(req.headers.get("cookie")), token)) return Response.json({ error: "log in as admin" }, { status: 401 });
  if (origin) return origin;
  const body = await json(req);
  if (typeof body?.on !== "boolean") return Response.json({ error: "on must be a boolean" }, { status: 400 });
  if (!(await set(id, body.on))) return Response.json({ error: `no stream or YouTube channel source ${id}` }, { status: 404 });
  return Response.json({ id, speech: body.on });
}
