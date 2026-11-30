import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

const STATE_CHANGING_METHODS = new Set(["POST", "PATCH", "PUT", "DELETE"]);

export function proxy(request: NextRequest) {
  if (!STATE_CHANGING_METHODS.has(request.method.toUpperCase())) {
    return NextResponse.next();
  }

  const originHeader = request.headers.get("origin");
  const fetchSite = request.headers.get("sec-fetch-site");
  const hasBearer = (request.headers.get("authorization") || "").startsWith("Bearer ");

  if (fetchSite === "cross-site" && !hasBearer) {
    return NextResponse.json({ error: "Cross-site state-changing request rejected." }, { status: 403 });
  }

  if (originHeader) {
    try {
      const originHost = new URL(originHeader).host.toLowerCase();
      const expectedHost = (
        process.env.APP_ORIGIN
          ? new URL(process.env.APP_ORIGIN).host
          : request.headers.get("host") || ""
      ).toLowerCase();

      if (expectedHost && originHost !== expectedHost) {
        return NextResponse.json({ error: "Origin mismatch on state-changing request." }, { status: 403 });
      }
    } catch {
      return NextResponse.json({ error: "Invalid Origin header." }, { status: 403 });
    }
  }

  return NextResponse.next();
}

export const config = {
  matcher: "/api/:path*",
};
