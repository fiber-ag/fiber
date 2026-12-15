import { NextResponse, type NextRequest } from "next/server";
import { ADMIN_COOKIE, developerGate } from "@/lib/admin";

export function proxy(request: NextRequest) {
  const decision = developerGate(
    request.nextUrl.pathname,
    request.nextUrl.search,
    request.cookies.get(ADMIN_COOKIE)?.value,
  );
  if (decision.action === "allow") return NextResponse.next();
  if (decision.action === "unauthorized") {
    return NextResponse.json({ error: "log in as admin" }, { status: 401 });
  }
  return NextResponse.redirect(new URL(decision.location, request.url));
}

export const config = {
  matcher: [
    "/monitor/:path*",
    "/streams/:path*",
    "/x/:path*",
    "/pipeline/:path*",
    "/agents/:path*",
    "/status/:path*",
    "/logs/:path*",
    "/memory/:path*",
    "/database/:path*",
    "/api/monitor/:path*",
    "/api/logs/:path*",
    "/api/streams/feed",
    "/api/streams/live",
  ],
};
