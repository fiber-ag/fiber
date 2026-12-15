import assert from "node:assert/strict";
import { test } from "node:test";
import { cookieValue, developerAllowed, developerGate, isAdmin, login, logout, safeNextPath, sessionValue, speechToggle } from "./admin.ts";

const TOKEN = "s3cret-token";
const session = sessionValue(TOKEN);
const req = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  new Request(`http://fiber.test${url}`, {
    method: "POST",
    headers: { host: "fiber.test", "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
const toggle = (headers: Record<string, string>, body: unknown = { on: true }) => req("/api/sources/live-a/speech", body, headers);
const out = async (r: Response) => [r.status, await r.json()];

test("the admin cookie holds an HMAC of the token, never the token, and only it passes", () => {
  assert.equal(session, sessionValue(TOKEN));
  assert.notEqual(session, TOKEN);
  assert.match(session, /^[0-9a-f]{64}$/);
  assert.equal(isAdmin(session, TOKEN), true);
  assert.equal(isAdmin(TOKEN, TOKEN), false);
  assert.equal(isAdmin(session, "another-token"), false);
  assert.equal(isAdmin(undefined, TOKEN), false);
  assert.equal(isAdmin(session, undefined), false);
  assert.equal(cookieValue(`theme=dark; fiber_admin=${session}; x=1`), session);
  assert.equal(cookieValue("theme=dark"), undefined);
  assert.equal(cookieValue(null), undefined);
});

test("login sets the cookie only for the right token, and is off without one", async () => {
  const ok = await login(req("/api/admin/login", { token: TOKEN }), TOKEN);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("set-cookie"), `fiber_admin=${session}; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000`);
  assert.deepEqual(await out(await login(req("/api/admin/login", { token: "wrong" }), TOKEN)), [401, { error: "wrong token" }]);
  assert.deepEqual(await out(await login(req("/api/admin/login", { token: 1 }), TOKEN)), [401, { error: "wrong token" }]);
  assert.deepEqual(await out(await login(req("/api/admin/login", { token: TOKEN }), undefined)), [404, { error: "admin is disabled" }]);
  assert.deepEqual(await out(await login(req("/api/admin/login", { token: TOKEN }, { origin: "https://evil.test" }), TOKEN)), [403, { error: "cross-origin request" }]);
  assert.deepEqual(await out(await login(req("/api/admin/login", `token=${TOKEN}`, { "content-type": "application/x-www-form-urlencoded" }), TOKEN)),
    [415, { error: "send application/json" }]);
  assert.equal(logout().headers.get("set-cookie"), "fiber_admin=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0");
});

test("the cookie is Secure in production", async () => {
  const env = process.env as Record<string, string | undefined>;
  const was = env.NODE_ENV;
  env.NODE_ENV = "production";
  try {
    assert.match((await login(req("/api/admin/login", { token: TOKEN }), TOKEN)).headers.get("set-cookie") ?? "", /; Secure$/);
  } finally {
    env.NODE_ENV = was;
  }
});

test("the speech toggle writes only for a same-origin admin JSON request naming a speech source", async () => {
  const writes: [string, boolean][] = [];
  const set = async (id: string, on: boolean) => {
    writes.push([id, on]);
    return id === "live-a";
  };
  const admin = { cookie: `fiber_admin=${session}` };
  assert.deepEqual(await out(await speechToggle(toggle({}), "live-a", set, TOKEN)), [401, { error: "log in as admin" }]);
  assert.deepEqual(await out(await speechToggle(toggle({ cookie: `fiber_admin=${TOKEN}` }), "live-a", set, TOKEN)), [401, { error: "log in as admin" }]);
  assert.deepEqual(await out(await speechToggle(toggle(admin), "live-a", set, undefined)), [403, { error: "admin is disabled" }]);
  assert.deepEqual(await out(await speechToggle(toggle({ ...admin, origin: "https://evil.test" }), "live-a", set, TOKEN)), [403, { error: "cross-origin request" }]);
  assert.deepEqual(await out(await speechToggle(toggle({ ...admin, "content-type": "text/plain" }), "live-a", set, TOKEN)), [415, { error: "send application/json" }]);
  assert.deepEqual(await out(await speechToggle(toggle(admin, { on: "yes" }), "live-a", set, TOKEN)), [400, { error: "on must be a boolean" }]);
  assert.deepEqual(writes, []);
  assert.deepEqual(await out(await speechToggle(toggle(admin), "feed", set, TOKEN)), [404, { error: "no stream or YouTube channel source feed" }]);
  assert.deepEqual(await out(await speechToggle(toggle({ ...admin, origin: "http://fiber.test" }, { on: false }), "live-a", set, TOKEN)),
    [200, { id: "live-a", speech: false }]);
  assert.deepEqual(writes, [["feed", true], ["live-a", false]]);
});

test("developerAllowed enforces the admin cookie whenever a token is set, and stays open only when unset in dev", () => {
  assert.equal(developerAllowed(undefined, undefined, "development"), true);
  assert.equal(developerAllowed(undefined, TOKEN, "development"), false);
  assert.equal(developerAllowed(session, TOKEN, "development"), true);
  assert.equal(developerAllowed(undefined, undefined, "production"), false);
  assert.equal(developerAllowed(undefined, TOKEN, "production"), false);
  assert.equal(developerAllowed(TOKEN, TOKEN, "production"), false);
  assert.equal(developerAllowed(session, TOKEN, "production"), true);
});

test("safeNextPath keeps relative paths and rejects open redirects or /admin loops", () => {
  assert.equal(safeNextPath("/logs"), "/logs");
  assert.equal(safeNextPath("/streams?source=abc"), "/streams?source=abc");
  assert.equal(safeNextPath(undefined), "/monitor");
  assert.equal(safeNextPath(""), "/monitor");
  assert.equal(safeNextPath("https://evil.test/steal"), "/monitor");
  assert.equal(safeNextPath("//evil.test/steal"), "/monitor");
  assert.equal(safeNextPath("/\\evil.test"), "/monitor");
  assert.equal(safeNextPath("/admin"), "/monitor");
  assert.equal(safeNextPath("/admin?next=/logs"), "/monitor");
});

test("developerGate redirects page requests to /admin?next= and returns 401 for API routes in production", () => {
  assert.deepEqual(developerGate("/monitor", "", undefined, undefined, "development"), { action: "allow" });
  assert.deepEqual(developerGate("/monitor", "", session, TOKEN, "production"), { action: "allow" });
  assert.deepEqual(developerGate("/streams", "?source=live-a", undefined, TOKEN, "production"), {
    action: "redirect",
    location: "/admin?next=%2Fstreams%3Fsource%3Dlive-a",
  });
  assert.deepEqual(developerGate("/api/monitor/workers", "", undefined, TOKEN, "production"), { action: "unauthorized" });
  assert.deepEqual(developerGate("/api/logs/live", "", session, TOKEN, "production"), { action: "allow" });
});
