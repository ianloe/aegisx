import crypto from "crypto";
import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { prisma } from "@/lib/prisma";
import { getSsoConfig } from "@/lib/auth/sso";
import { getRpInfo } from "@/lib/auth/passkey";

export async function GET(request: Request) {
  const sso = getSsoConfig();
  const { searchParams } = new URL(request.url);
  const action = searchParams.get("action");

  if (action === "login") {
    if (!sso.enabled) {
      return NextResponse.json(
        { error: "Enterprise SSO is not enabled. Configure SSO_ENABLED, SSO_ISSUER_URL, and SSO_CLIENT_ID." },
        { status: 400 },
      );
    }
    const state = crypto.randomBytes(24).toString("hex");
    const nonce = crypto.randomBytes(24).toString("hex");
    const codeVerifier = crypto.randomBytes(32).toString("base64url");
    const codeChallenge = crypto.createHash("sha256").update(codeVerifier).digest("base64url");

    await prisma.authChallenge.create({
      data: {
        challenge: state,
        type: "SSO_STATE",
        expiresAt: new Date(Date.now() + 5 * 60 * 1000),
      },
    });

    const cookieStore = await cookies();
    cookieStore.set(
      "aegisx_sso_tx",
      JSON.stringify({ state, nonce, codeVerifier }),
      {
        httpOnly: true,
        sameSite: "lax",
        secure: process.env.NODE_ENV === "production" && process.env.ALLOW_INSECURE_HTTP !== "true",
        path: "/api/auth/sso",
        maxAge: 300,
      },
    );

    const issuerBase = sso.issuerUrl.replace(/\/+$/, "");
    if (process.env.NODE_ENV === "production" && !issuerBase.startsWith("https://")) {
      return NextResponse.json({ error: "SSO_ISSUER_URL must use https:// in production." }, { status: 400 });
    }
    let authorizeEndpoint = `${issuerBase}/authorize`;
    try {
      const discoveryRes = await fetch(`${issuerBase}/.well-known/openid-configuration`, {
        signal: AbortSignal.timeout(5000),
      });
      if (discoveryRes.ok) {
        const discovery = (await discoveryRes.json()) as { authorization_endpoint?: string };
        if (discovery.authorization_endpoint) {
          authorizeEndpoint = discovery.authorization_endpoint;
        }
      }
    } catch {
      // Fall back to issuerBase + /authorize preserving issuer path
    }

    const { origin } = getRpInfo(request);
    const authorizeUrl = new URL(authorizeEndpoint);
    authorizeUrl.searchParams.set("client_id", sso.clientId);
    authorizeUrl.searchParams.set("response_type", "code");
    authorizeUrl.searchParams.set("scope", "openid email profile");
    authorizeUrl.searchParams.set("redirect_uri", `${origin}/api/auth/sso/callback`);
    authorizeUrl.searchParams.set("state", state);
    authorizeUrl.searchParams.set("nonce", nonce);
    authorizeUrl.searchParams.set("code_challenge", codeChallenge);
    authorizeUrl.searchParams.set("code_challenge_method", "S256");
    return NextResponse.redirect(authorizeUrl.toString());
  }

  return NextResponse.json({
    enabled: sso.enabled,
    providerName: sso.providerName,
    issuerConfigured: Boolean(sso.issuerUrl),
    clientConfigured: Boolean(sso.clientId),
    secretConfigured: sso.hasClientSecret,
  });
}
