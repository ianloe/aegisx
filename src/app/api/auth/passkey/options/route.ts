import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { generateWebAuthnChallenge, getRpInfo } from "@/lib/auth/passkey";

export async function POST(request: Request) {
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
