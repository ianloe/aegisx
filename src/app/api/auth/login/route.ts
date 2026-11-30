import crypto from "crypto";
import { NextResponse } from "next/server";
import { z } from "zod";
import { authProvider } from "@/lib/auth/provider";
import { setSessionCookie } from "@/lib/auth/session";
import { verifyTotpCodeWithStep } from "@/lib/auth/mfa";
import { checkRateLimit, getClientIp, peekRateLimit } from "@/lib/auth/rate-limit";
import { decryptSecret } from "@/lib/security/secret-crypto";
import { prisma } from "@/lib/prisma";
import { writeAuditLog } from "@/lib/audit";
import { log } from "@/lib/logger";

const loginSchema = z.union([
  z.object({
    email: z.string().email(),
    password: z.string().min(1),
    mfaCode: z.string().optional(),
  }),
  z.object({
    challengeToken: z.string().min(1),
    mfaCode: z.string().min(6),
  }),
]);

export async function POST(request: Request) {
  try {
    const ip = getClientIp(request);
    if (ip) {
      const rate = checkRateLimit(`login:${ip}`, 10, 5 * 60 * 1000);
      if (!rate.allowed) {
        return NextResponse.json(
          { error: `Too many sign-in attempts. Try again in ${rate.retryAfterSeconds}s.` },
          { status: 429, headers: { "Retry-After": String(rate.retryAfterSeconds) } },
        );
      }
    }

    const body = await request.json();
    const parsed = loginSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: "Please provide valid sign-in credentials." }, { status: 400 });
    }

    if ("challengeToken" in parsed.data) {
      const mfaRate = checkRateLimit(`mfa:${parsed.data.challengeToken}`, 5, 5 * 60 * 1000);
      if (!mfaRate.allowed) {
        await prisma.authChallenge.deleteMany({
          where: { challenge: parsed.data.challengeToken, type: "MFA_PENDING" },
        });
        return NextResponse.json(
          { error: "Too many invalid MFA attempts. Please sign in again." },
          { status: 429 },
        );
      }
      const challengeRow = await prisma.authChallenge.findUnique({
        where: { challenge: parsed.data.challengeToken },
      });
      if (
        !challengeRow ||
        challengeRow.type !== "MFA_PENDING" ||
        challengeRow.expiresAt.getTime() < Date.now() ||
        !challengeRow.userId
      ) {
        return NextResponse.json({ error: "MFA session expired. Please sign in again." }, { status: 401 });
      }

      const dbUser = await prisma.user.findUnique({
        where: { id: challengeRow.userId },
        include: { role: { select: { code: true } } },
      });
      if (!dbUser || !dbUser.isActive || !dbUser.mfaEnabled || !dbUser.mfaSecret) {
        return NextResponse.json({ error: "MFA is not active for this account." }, { status: 401 });
      }

      const totpUserRate = checkRateLimit(`totp-user:${dbUser.id}`, 5, 5 * 60 * 1000);
      if (!totpUserRate.allowed) {
        return NextResponse.json(
          { error: `Too many MFA attempts. Try again in ${totpUserRate.retryAfterSeconds}s.` },
          { status: 429, headers: { "Retry-After": String(totpUserRate.retryAfterSeconds) } },
        );
      }

      const totpCheck = verifyTotpCodeWithStep(
        decryptSecret(dbUser.mfaSecret),
        parsed.data.mfaCode,
        1,
        Date.now(),
        dbUser.lastTotpStep,
      );
      if (!totpCheck.valid || totpCheck.step === null) {
        return NextResponse.json({ error: "Invalid or already-used 6-digit authenticator code." }, { status: 401 });
      }

      await Promise.all([
        prisma.authChallenge.delete({ where: { id: challengeRow.id } }),
        prisma.user.update({
          where: { id: dbUser.id },
          data: { lastTotpStep: totpCheck.step },
        }),
      ]);
      const sessionUser = {
        id: dbUser.id,
        email: dbUser.email,
        name: dbUser.name,
        role: dbUser.role.code,
        businessUnitId: dbUser.businessUnitId,
        sessionVersion: dbUser.sessionVersion,
      };
      await setSessionCookie(sessionUser);
      await writeAuditLog(prisma, {
        actorId: sessionUser.id,
        actorEmail: sessionUser.email,
        action: "LOGIN_MFA",
        entityType: "USER",
        entityId: sessionUser.id,
        afterState: { role: sessionUser.role },
      });
      return NextResponse.json({ user: sessionUser });
    }

    const normalizedEmail = parsed.data.email.trim().toLowerCase();
    if (ip) {
      const emailIpPeek = peekRateLimit(`login-fail:${normalizedEmail}:${ip}`, 10, 15 * 60 * 1000);
      if (!emailIpPeek.allowed) {
        return NextResponse.json(
          { error: `Too many failed sign-in attempts for this account from your address. Try again in ${emailIpPeek.retryAfterSeconds}s.` },
          { status: 429, headers: { "Retry-After": String(emailIpPeek.retryAfterSeconds) } },
        );
      }
    }
    const emailPeek = peekRateLimit(`login-fail:${normalizedEmail}`, 25, 15 * 60 * 1000);
    if (!emailPeek.allowed) {
      return NextResponse.json(
        { error: `Too many failed sign-in attempts for this account. Try again in ${emailPeek.retryAfterSeconds}s.` },
        { status: 429, headers: { "Retry-After": String(emailPeek.retryAfterSeconds) } },
      );
    }

    const user = await authProvider.authenticateCredentials(parsed.data.email, parsed.data.password);
    if (!user) {
      log("warn", "Failed login attempt", { email: parsed.data.email });
      if (ip) {
        checkRateLimit(`login-fail:${normalizedEmail}:${ip}`, 10, 15 * 60 * 1000);
      }
      const failRate = checkRateLimit(`login-fail:${normalizedEmail}`, 25, 15 * 60 * 1000);
      if (!failRate.allowed) {
        return NextResponse.json(
          { error: `Too many failed sign-in attempts for this account. Try again in ${failRate.retryAfterSeconds}s.` },
          { status: 429, headers: { "Retry-After": String(failRate.retryAfterSeconds) } },
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
      return NextResponse.json({ error: "Invalid email or password." }, { status: 401 });
    }

    const dbUser = await prisma.user.findUnique({
      where: { id: user.id },
      select: { mfaEnabled: true, mfaSecret: true, lastTotpStep: true },
    });

    if (dbUser?.mfaEnabled && dbUser.mfaSecret) {
      if (!parsed.data.mfaCode) {
        const challengeToken = crypto.randomBytes(24).toString("hex");
        await prisma.authChallenge.create({
          data: {
            challenge: challengeToken,
            userId: user.id,
            type: "MFA_PENDING",
            expiresAt: new Date(Date.now() + 5 * 60 * 1000),
          },
        });
        return NextResponse.json({ mfaRequired: true, challengeToken });
      }

      const totpUserRate = checkRateLimit(`totp-user:${user.id}`, 5, 5 * 60 * 1000);
      if (!totpUserRate.allowed) {
        return NextResponse.json(
          { error: `Too many MFA attempts. Try again in ${totpUserRate.retryAfterSeconds}s.` },
          { status: 429, headers: { "Retry-After": String(totpUserRate.retryAfterSeconds) } },
        );
      }

      const totpCheck = verifyTotpCodeWithStep(
        decryptSecret(dbUser.mfaSecret),
        parsed.data.mfaCode,
        1,
        Date.now(),
        dbUser.lastTotpStep,
      );
      if (!totpCheck.valid || totpCheck.step === null) {
        return NextResponse.json({ error: "Invalid or already-used 6-digit authenticator code." }, { status: 401 });
      }
      await prisma.user.update({
        where: { id: user.id },
        data: { lastTotpStep: totpCheck.step },
      });
    }

    await setSessionCookie(user);
    await writeAuditLog(prisma, {
      actorId: user.id,
      actorEmail: user.email,
      action: dbUser?.mfaEnabled ? "LOGIN_MFA" : "LOGIN",
      entityType: "USER",
      entityId: user.id,
      afterState: { role: user.role },
    });

    log("info", "User signed in", { userId: user.id, role: user.role });
    return NextResponse.json({ user });
  } catch (err) {
    log("error", "Login error", { error: err instanceof Error ? err.message : String(err) });
    return NextResponse.json({ error: "Unable to process sign-in request." }, { status: 500 });
  }
}
