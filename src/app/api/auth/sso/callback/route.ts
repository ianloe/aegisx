import crypto from "crypto";
import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { prisma } from "@/lib/prisma";
import { getSsoConfig } from "@/lib/auth/sso";
import { getRpInfo } from "@/lib/auth/passkey";
import { setSessionCookie } from "@/lib/auth/session";
import { writeAuditLog } from "@/lib/audit";

interface IdTokenClaims {
  iss?: string;
  sub?: string;
  aud?: string | string[];
  exp?: number;
  nonce?: string;
  email?: string;
  email_verified?: boolean;
}

function decodeJwtPayload(jwt: string): IdTokenClaims | null {
  const parts = jwt.split(".");
  if (parts.length !== 3) return null;
  try {
    return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as IdTokenClaims;
  } catch {
    return null;
  }
}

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

  const cookieStore = await cookies();
  const txRaw = cookieStore.get("aegisx_sso_tx")?.value;
  cookieStore.delete("aegisx_sso_tx");
  if (!txRaw) {
    return NextResponse.json({ error: "Missing browser SSO transaction cookie (possible login CSRF)." }, { status: 401 });
  }

  let txData: { state?: string; nonce?: string; codeVerifier?: string };
  try {
    txData = JSON.parse(txRaw) as { state?: string; nonce?: string; codeVerifier?: string };
  } catch {
    return NextResponse.json({ error: "Malformed SSO transaction cookie." }, { status: 401 });
  }
  if (!txData.state || txData.state !== state || !txData.codeVerifier || !txData.nonce) {
    return NextResponse.json({ error: "SSO state mismatch." }, { status: 401 });
  }

  const stateRow = await prisma.authChallenge.findUnique({ where: { challenge: state } });
  if (!stateRow || stateRow.type !== "SSO_STATE" || stateRow.expiresAt.getTime() < Date.now()) {
    return NextResponse.json({ error: "Invalid or expired SSO state." }, { status: 401 });
  }
  await prisma.authChallenge.delete({ where: { id: stateRow.id } });

  const issuerBase = sso.issuerUrl.replace(/\/+$/, "");
  if (process.env.NODE_ENV === "production" && !issuerBase.startsWith("https://")) {
    return NextResponse.json({ error: "SSO_ISSUER_URL must use https:// in production." }, { status: 400 });
  }
  let expectedIssuer = issuerBase;
  let tokenEndpoint = `${issuerBase}/oauth/token`;
  let userinfoEndpoint = `${issuerBase}/userinfo`;
  try {
    const discoveryRes = await fetch(`${issuerBase}/.well-known/openid-configuration`, {
      signal: AbortSignal.timeout(5000),
    });
    if (discoveryRes.ok) {
      const discovery = (await discoveryRes.json()) as {
        issuer?: string;
        token_endpoint?: string;
        userinfo_endpoint?: string;
      };
      if (discovery.issuer) expectedIssuer = discovery.issuer.replace(/\/+$/, "");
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
    code_verifier: txData.codeVerifier,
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
  const tokenJson = (await tokenRes.json()) as { access_token?: string; id_token?: string };
  if (!tokenJson.access_token || !tokenJson.id_token) {
    return NextResponse.json({ error: "SSO provider did not return required tokens." }, { status: 401 });
  }

  const idClaims = decodeJwtPayload(tokenJson.id_token);
  if (!idClaims || !idClaims.sub || !idClaims.iss || !idClaims.exp) {
    return NextResponse.json({ error: "Invalid OIDC ID token." }, { status: 401 });
  }
  if (idClaims.iss.replace(/\/+$/, "") !== expectedIssuer) {
    return NextResponse.json({ error: "OIDC issuer mismatch." }, { status: 401 });
  }
  const audList = Array.isArray(idClaims.aud) ? idClaims.aud : [idClaims.aud];
  if (!audList.includes(sso.clientId)) {
    return NextResponse.json({ error: "OIDC audience mismatch." }, { status: 401 });
  }
  if (idClaims.exp < Math.floor(Date.now() / 1000)) {
    return NextResponse.json({ error: "OIDC ID token expired." }, { status: 401 });
  }
  if (idClaims.nonce !== txData.nonce) {
    return NextResponse.json({ error: "OIDC nonce mismatch." }, { status: 401 });
  }

  const userInfoRes = await fetch(userinfoEndpoint, {
    headers: { Authorization: `Bearer ${tokenJson.access_token}` },
    signal: AbortSignal.timeout(8000),
  });
  if (!userInfoRes.ok) {
    return NextResponse.json({ error: "Failed to fetch SSO user profile." }, { status: 401 });
  }
  const userInfo = (await userInfoRes.json()) as { sub?: string; email?: string; email_verified?: boolean };
  if (userInfo.sub && userInfo.sub !== idClaims.sub) {
    return NextResponse.json({ error: "OIDC subject mismatch between ID token and userinfo." }, { status: 401 });
  }

  const email = (userInfo.email || idClaims.email)?.trim().toLowerCase();
  const emailVerified = userInfo.email_verified === true || idClaims.email_verified === true;
  if (!email || !emailVerified) {
    return NextResponse.json({ error: "SSO account must provide a verified email address." }, { status: 403 });
  }

  // Bind on (issuer, sub) first; only link by verified email if not yet bound
  let user = await prisma.user.findFirst({
    where: { ssoIssuer: expectedIssuer, ssoSubject: idClaims.sub },
    include: { role: { select: { code: true } } },
  });
  if (!user) {
    const byEmail = await prisma.user.findUnique({
      where: { email },
      include: { role: { select: { code: true } } },
    });
    if (byEmail && (!byEmail.ssoSubject || (byEmail.ssoIssuer === expectedIssuer && byEmail.ssoSubject === idClaims.sub))) {
      user = await prisma.user.update({
        where: { id: byEmail.id },
        data: { ssoIssuer: expectedIssuer, ssoSubject: idClaims.sub },
        include: { role: { select: { code: true } } },
      });
    }
  }

  if (!user || !user.isActive) {
    return NextResponse.json({ error: "No active Aegis account matches this SSO identity." }, { status: 403 });
  }

  // Enforce local MFA if enabled on the user account
  if (user.mfaEnabled && user.mfaSecret) {
    const challengeToken = crypto.randomBytes(24).toString("hex");
    await prisma.authChallenge.create({
      data: {
        challenge: challengeToken,
        userId: user.id,
        type: "MFA_PENDING",
        expiresAt: new Date(Date.now() + 5 * 60 * 1000),
      },
    });
    return NextResponse.redirect(new URL(`/login?mfaChallenge=${encodeURIComponent(challengeToken)}`, origin));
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
    afterState: { role: user.role.code, provider: sso.providerName, sub: idClaims.sub },
  });

  return NextResponse.redirect(new URL("/", origin));
}
