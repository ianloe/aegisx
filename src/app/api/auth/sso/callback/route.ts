import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getSsoConfig } from "@/lib/auth/sso";
import { getRpInfo } from "@/lib/auth/passkey";
import { setSessionCookie } from "@/lib/auth/session";
import { writeAuditLog } from "@/lib/audit";

export async function GET(request: Request) {
  const sso = getSsoConfig();
  if (!sso.enabled) {
    return NextResponse.json({ error: "Enterprise SSO is not enabled." }, { status: 400 });
  }

  const { searchParams } = new URL(request.url);
  const code = searchParams.get("code");
  const state = searchParams.get("state");
  const errorParam = searchParams.get("error");

  if (errorParam) {
    return NextResponse.redirect(new URL(`/login?error=${encodeURIComponent(errorParam)}`, request.url));
  }
  if (!code || !state) {
    return NextResponse.json({ error: "Missing OIDC code or state parameter." }, { status: 400 });
  }

  const stateRow = await prisma.authChallenge.findUnique({ where: { challenge: state } });
  if (!stateRow || stateRow.type !== "SSO_STATE" || stateRow.expiresAt.getTime() < Date.now()) {
    return NextResponse.json({ error: "Invalid or expired SSO state." }, { status: 401 });
  }
  await prisma.authChallenge.delete({ where: { id: stateRow.id } });

  const issuerBase = sso.issuerUrl.replace(/\/+$/, "");
  let tokenEndpoint = `${issuerBase}/oauth/token`;
  let userinfoEndpoint = `${issuerBase}/userinfo`;
  try {
    const discoveryRes = await fetch(`${issuerBase}/.well-known/openid-configuration`, {
      signal: AbortSignal.timeout(5000),
    });
    if (discoveryRes.ok) {
      const discovery = (await discoveryRes.json()) as {
        token_endpoint?: string;
        userinfo_endpoint?: string;
      };
      if (discovery.token_endpoint) tokenEndpoint = discovery.token_endpoint;
      if (discovery.userinfo_endpoint) userinfoEndpoint = discovery.userinfo_endpoint;
    }
  } catch {
    // Use fallback endpoints preserving issuer path
  }

  const { origin } = getRpInfo(request);
  const clientSecret = (process.env.SSO_CLIENT_SECRET || "").trim();
  const tokenParams = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: `${origin}/api/auth/sso/callback`,
    client_id: sso.clientId,
  });
  if (clientSecret) {
    tokenParams.set("client_secret", clientSecret);
  }

  const tokenRes = await fetch(tokenEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: tokenParams.toString(),
    signal: AbortSignal.timeout(8000),
  });
  if (!tokenRes.ok) {
    return NextResponse.json({ error: "SSO token exchange failed." }, { status: 401 });
  }
  const tokenJson = (await tokenRes.json()) as { access_token?: string };
  if (!tokenJson.access_token) {
    return NextResponse.json({ error: "SSO provider did not return an access token." }, { status: 401 });
  }

  const userInfoRes = await fetch(userinfoEndpoint, {
    headers: { Authorization: `Bearer ${tokenJson.access_token}` },
    signal: AbortSignal.timeout(8000),
  });
  if (!userInfoRes.ok) {
    return NextResponse.json({ error: "Failed to fetch SSO user profile." }, { status: 401 });
  }
  const userInfo = (await userInfoRes.json()) as { email?: string; email_verified?: boolean };
  const email = userInfo.email?.trim().toLowerCase();
  if (!email) {
    return NextResponse.json({ error: "SSO profile did not include an email address." }, { status: 401 });
  }

  const user = await prisma.user.findUnique({
    where: { email },
    include: { role: { select: { code: true } } },
  });
  if (!user || !user.isActive) {
    return NextResponse.json({ error: "No active Aegis account matches this SSO identity." }, { status: 403 });
  }

  const sessionUser = {
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role.code,
    businessUnitId: user.businessUnitId,
    sessionVersion: user.sessionVersion,
  };
  await setSessionCookie(sessionUser);
  await writeAuditLog(prisma, {
    actorId: user.id,
    actorEmail: user.email,
    action: "LOGIN_SSO",
    entityType: "USER",
    entityId: user.id,
    afterState: { role: user.role.code, provider: sso.providerName },
  });

  return NextResponse.redirect(new URL("/", origin));
}
