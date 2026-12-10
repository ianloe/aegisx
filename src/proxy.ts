import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

const STATE_CHANGING_METHODS = new Set(["POST", "PATCH", "PUT", "DELETE"]);

function buildCsp(): string {
  const isProd = process.env.NODE_ENV === "production";
  const scriptSrc = isProd
    ? `'self' 'unsafe-inline'`
    : `'self' 'unsafe-inline' 'unsafe-eval'`;
  return [
    "default-src 'self'",
    `script-src ${scriptSrc}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join("; ");
}

export function proxy(request: NextRequest) {
  const isApi = request.nextUrl.pathname.startsWith("/api/");

  if (isApi && STATE_CHANGING_METHODS.has(request.method.toUpperCase())) {
    const originHeader = request.headers.get("origin");
    const fetchSite = request.headers.get("sec-fetch-site");
    const hasBearer = (request.headers.get("authorization") || "").startsWith("Bearer ");

    if (fetchSite === "cross-site" && !hasBearer) {
      return NextResponse.json({ error: "Cross-site state-changing request rejected." }, { status: 403 });
    }

    if (originHeader) {
      try {
        const originHost = new URL(originHeader).host.toLowerCase();
        let expectedHost = "";
        if (process.env.APP_ORIGIN) {
          expectedHost = new URL(process.env.APP_ORIGIN).host.toLowerCase();
        } else if (process.env.NODE_ENV === "production") {
          return NextResponse.json({ error: "APP_ORIGIN must be configured in production." }, { status: 500 });
        } else {
          expectedHost = (request.headers.get("host") || "").toLowerCase();
        }

        if (expectedHost && originHost !== expectedHost) {
          return NextResponse.json({ error: "Origin mismatch on state-changing request." }, { status: 403 });
        }
      } catch {
        return NextResponse.json({ error: "Invalid Origin header." }, { status: 403 });
      }
    }
  }

  const csp = buildCsp();
  const response = NextResponse.next();
  response.headers.set("Content-Security-Policy", csp);
  return response;
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|icons/|manifest.webmanifest|sw.js).*)"],
};
