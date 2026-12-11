import crypto from "crypto";
import { NextResponse } from "next/server";
import { z } from "zod";
import QRCode from "qrcode";
import { prisma } from "@/lib/prisma";
import { clearSessionCookie, getSession } from "@/lib/auth/session";
import { writeAuditLog } from "@/lib/audit";
import { buildOtpAuthUri, generateTotpSecret, verifyTotpCode } from "@/lib/auth/mfa";
import { generateWebAuthnChallenge, getRpInfo } from "@/lib/auth/passkey";
import { checkRateLimit } from "@/lib/auth/rate-limit";
import { hashPassword, verifyPassword } from "@/lib/auth/password";
import { decryptSecret, encryptSecret } from "@/lib/security/secret-crypto";

export async function GET() {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "Unauthorised" }, { status: 401 });

  const user = await prisma.user.findUnique({
    where: { id: session.id },
    select: {
      mfaEnabled: true,
      webAuthnCredentials: {
        select: { id: true, credentialId: true, deviceName: true, createdAt: true, lastUsedAt: true },
        orderBy: { createdAt: "desc" },
      },
    },
  });

  return NextResponse.json({
    mfaEnabled: Boolean(user?.mfaEnabled),
    passkeys: user?.webAuthnCredentials ?? [],
  });
}

const postSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("SETUP_MFA") }),
  z.object({
    action: z.literal("ENABLE_MFA"),
    secret: z.string().min(16),
    code: z.string().min(6),
    currentPassword: z.string().min(1).optional(),
    currentMfaCode: z.string().min(6).optional(),
  }),
  z.object({ action: z.literal("DISABLE_MFA"), code: z.string().min(6) }),
  z.object({
    action: z.literal("CHANGE_PASSWORD"),
    currentPassword: z.string().min(1),
    newPassword: z.string().min(12),
  }),
  z.object({ action: z.literal("PASSKEY_REGISTER_OPTIONS") }),
  z.object({
    action: z.literal("PASSKEY_REGISTER_VERIFY"),
    challenge: z.string().min(1),
    credentialId: z.string().min(1),
    publicKeySpki: z.string().min(16),
    algorithm: z.number().int().default(-7),
    deviceName: z.string().min(1).max(80).default("Passkey"),
    currentPassword: z.string().min(1).optional(),
  }),
]);

export async function POST(request: Request) {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "Unauthorised" }, { status: 401 });

  const body = await request.json();
  const parsed = postSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid security request" }, { status: 400 });
  }

  const data = parsed.data;

  if (data.action === "SETUP_MFA") {
    const secret = generateTotpSecret();
    const otpauthUri = buildOtpAuthUri(session.email, secret);
    const qrDataUrl = await QRCode.toDataURL(otpauthUri, { width: 220, margin: 1 });
    return NextResponse.json({ secret, otpauthUri, qrDataUrl });
  }

  if (data.action === "ENABLE_MFA") {
    const mfaRate = checkRateLimit(`mfa-manage:${session.id}`, 5, 5 * 60 * 1000);
    if (!mfaRate.allowed) {
      return NextResponse.json(
        { error: `Too many MFA verification attempts. Try again in ${mfaRate.retryAfterSeconds}s.` },
        { status: 429 },
      );
    }
    const existingUser = await prisma.user.findUnique({
      where: { id: session.id },
      select: { mfaEnabled: true, mfaSecret: true, passwordHash: true },
    });
    if (existingUser?.mfaEnabled && existingUser.mfaSecret) {
      if (!data.currentMfaCode || !verifyTotpCode(decryptSecret(existingUser.mfaSecret), data.currentMfaCode)) {
        return NextResponse.json(
          { error: "Current 6-digit authenticator code is required to replace an active MFA secret." },
          { status: 400 },
        );
      }
    } else if (existingUser && (!data.currentPassword || !verifyPassword(data.currentPassword, existingUser.passwordHash))) {
      return NextResponse.json(
        { error: "Current password re-authentication is required to enable MFA." },
        { status: 401 },
      );
    }
    if (!verifyTotpCode(data.secret, data.code)) {
      return NextResponse.json({ error: "Invalid 6-digit authenticator code." }, { status: 400 });
    }
    await prisma.user.update({
      where: { id: session.id },
      data: { mfaEnabled: true, mfaSecret: encryptSecret(data.secret) },
    });
    await writeAuditLog(prisma, {
      actorId: session.id,
      actorEmail: session.email,
      action: "USER_MFA_ENABLED",
      entityType: "USER",
      entityId: session.id,
    });
    return NextResponse.json({ mfaEnabled: true });
  }

  if (data.action === "DISABLE_MFA") {
    const mfaRate = checkRateLimit(`mfa-manage:${session.id}`, 5, 5 * 60 * 1000);
    if (!mfaRate.allowed) {
      return NextResponse.json(
        { error: `Too many MFA verification attempts. Try again in ${mfaRate.retryAfterSeconds}s.` },
        { status: 429 },
      );
    }
    const user = await prisma.user.findUnique({
      where: { id: session.id },
      select: { mfaSecret: true },
    });
    if (!user?.mfaSecret || !verifyTotpCode(decryptSecret(user.mfaSecret), data.code)) {
      return NextResponse.json({ error: "Invalid 6-digit authenticator code." }, { status: 400 });
    }
    await prisma.user.update({
      where: { id: session.id },
      data: { mfaEnabled: false, mfaSecret: null },
    });
    await writeAuditLog(prisma, {
      actorId: session.id,
      actorEmail: session.email,
      action: "USER_MFA_DISABLED",
      entityType: "USER",
      entityId: session.id,
    });
    return NextResponse.json({ mfaEnabled: false });
  }

  if (data.action === "CHANGE_PASSWORD") {
    const pwdRate = checkRateLimit(`pwd-change:${session.id}`, 5, 15 * 60 * 1000);
    if (!pwdRate.allowed) {
      return NextResponse.json(
        { error: `Too many password change attempts. Try again in ${pwdRate.retryAfterSeconds}s.` },
        { status: 429 },
      );
    }
    const user = await prisma.user.findUnique({
      where: { id: session.id },
      select: { passwordHash: true },
    });
    if (!user || !verifyPassword(data.currentPassword, user.passwordHash)) {
      return NextResponse.json({ error: "Current password is incorrect." }, { status: 401 });
    }
    await prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: session.id },
        data: {
          passwordHash: hashPassword(data.newPassword),
          sessionVersion: { increment: 1 },
        },
      });
      await writeAuditLog(tx, {
        actorId: session.id,
        actorEmail: session.email,
        action: "USER_PASSWORD_CHANGED",
        entityType: "USER",
        entityId: session.id,
      });
    });
    await clearSessionCookie();
    return NextResponse.json({ changed: true });
  }

  if (data.action === "PASSKEY_REGISTER_OPTIONS") {
    const { rpId } = getRpInfo(request);
    const challenge = generateWebAuthnChallenge();
    await prisma.authChallenge.create({
      data: {
        challenge,
        userId: session.id,
        type: "WEBAUTHN_REG",
        expiresAt: new Date(Date.now() + 5 * 60 * 1000),
      },
    });
    return NextResponse.json({
      challenge,
      rp: { name: "Aegis AI Governance Platform", id: rpId },
      user: {
        id: Buffer.from(session.id, "utf8").toString("base64url"),
        name: session.email,
        displayName: session.name,
      },
    });
  }

  // PASSKEY_REGISTER_VERIFY
  const regUser = await prisma.user.findUnique({
    where: { id: session.id },
    select: { passwordHash: true },
  });
  if (!regUser || !data.currentPassword || !verifyPassword(data.currentPassword, regUser.passwordHash)) {
    return NextResponse.json(
      { error: "Current password re-authentication is required to register a passkey." },
      { status: 401 },
    );
  }
  const ch = await prisma.authChallenge.findUnique({ where: { challenge: data.challenge } });
  if (!ch || ch.type !== "WEBAUTHN_REG" || ch.userId !== session.id || ch.expiresAt.getTime() < Date.now()) {
    return NextResponse.json({ error: "Passkey registration challenge expired." }, { status: 400 });
  }

  try {
    const keyObj = crypto.createPublicKey({
      key: Buffer.from(data.publicKeySpki, "base64"),
      format: "der",
      type: "spki",
    });
    if (keyObj.asymmetricKeyType !== "ec" && keyObj.asymmetricKeyType !== "rsa") {
      return NextResponse.json({ error: "Unsupported passkey public key algorithm." }, { status: 400 });
    }
  } catch {
    return NextResponse.json({ error: "Invalid passkey SPKI public key." }, { status: 400 });
  }

  const existingCred = await prisma.webAuthnCredential.findUnique({
    where: { credentialId: data.credentialId },
  });
  if (existingCred) {
    return NextResponse.json({ error: "This passkey credential is already registered." }, { status: 409 });
  }

  await prisma.authChallenge.delete({ where: { id: ch.id } });
  const cred = await prisma.webAuthnCredential.create({
    data: {
      userId: session.id,
      credentialId: data.credentialId,
      publicKeySpki: data.publicKeySpki,
      algorithm: data.algorithm,
      deviceName: data.deviceName,
    },
  });

  await writeAuditLog(prisma, {
    actorId: session.id,
    actorEmail: session.email,
    action: "USER_PASSKEY_REGISTERED",
    entityType: "USER",
    entityId: session.id,
    afterState: { deviceName: cred.deviceName, credentialId: cred.credentialId },
  });

  return NextResponse.json({ passkey: cred }, { status: 201 });
}

export async function DELETE(request: Request) {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "Unauthorised" }, { status: 401 });

  const url = new URL(request.url);
  const id = url.searchParams.get("id");
  if (!id) return NextResponse.json({ error: "Passkey id required" }, { status: 400 });

  const existing = await prisma.webAuthnCredential.findFirst({
    where: { id, userId: session.id },
  });
  if (!existing) {
    return NextResponse.json({ error: "Passkey not found." }, { status: 404 });
  }

  await prisma.$transaction(async (tx) => {
    await tx.webAuthnCredential.delete({ where: { id: existing.id } });
    await writeAuditLog(tx, {
      actorId: session.id,
      actorEmail: session.email,
      action: "USER_PASSKEY_REMOVED",
      entityType: "USER",
      entityId: session.id,
      beforeState: { deviceName: existing.deviceName, credentialId: existing.credentialId },
    });
  });

  return NextResponse.json({ deleted: true });
}
