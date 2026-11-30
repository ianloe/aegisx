import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { generateWebAuthnChallenge, getRpInfo } from "@/lib/auth/passkey";
import { checkRateLimit, getClientIp } from "@/lib/auth/rate-limit";

export async function POST(request: Request) {
  const ip = getClientIp(request);
  const rate = ip
    ? checkRateLimit(`passkey-opt:${ip}`, 30, 5 * 60 * 1000)
    : checkRateLimit("passkey-opt:unproxied", 80, 5 * 60 * 1000);
  if (!rate.allowed) {
    return NextResponse.json(
      { error: `Too many passkey option requests. Try again in ${rate.retryAfterSeconds}s.` },
      { status: 429, headers: { "Retry-After": String(rate.retryAfterSeconds) } },
    );
  }

  // Opportunistically purge expired auth challenges
  await prisma.authChallenge.deleteMany({
    where: { expiresAt: { lt: new Date() } },
  });

  const { rpId } = getRpInfo(request);
  const challenge = generateWebAuthnChallenge();

  await prisma.authChallenge.create({
    data: {
      challenge,
      type: "WEBAUTHN_AUTH",
      expiresAt: new Date(Date.now() + 5 * 60 * 1000),
    },
  });

  // Return empty allowCredentials (resident/discoverable credentials) to prevent email-based credential enumeration
  return NextResponse.json({ challenge, rpId, allowCredentials: [] });
}
