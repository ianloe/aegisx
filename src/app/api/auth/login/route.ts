import crypto from "crypto";
import { NextResponse } from "next/server";
import { z } from "zod";
import { authProvider } from "@/lib/auth/provider";
import { setSessionCookie } from "@/lib/auth/session";
import { verifyTotpCodeWithStep } from "@/lib/auth/mfa";
import {
  checkRateLimit,
  getClientIp,
  peekEscalatingLock,
  releaseRateLimit,
  reserveRateLimit,
  triggerEscalatingLock,
} from "@/lib/auth/rate-limit";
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
      const floodRate = checkRateLimit(`login-flood:${ip}`, 60, 5 * 60 * 1000);
      if (!floodRate.allowed) {
        return NextResponse.json(
          { error: `Too many sign-in requests. Try again in ${floodRate.retryAfterSeconds}s.` },
          { status: 429, headers: { "Retry-After": String(floodRate.retryAfterSeconds) } },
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
    const emailIpKey = ip ? `login-fail:${normalizedEmail}:${ip}` : null;
    const ipFailKey = ip ? `login-ip-fail:${ip}` : null;
    const emailKey = `login-fail:${normalizedEmail}`;

    const existingAccountLock = peekEscalatingLock(emailKey);
    if (existingAccountLock.locked) {
      return NextResponse.json(
        { error: `Too many failed sign-in attempts for this account. Try again in ${existingAccountLock.retryAfterSeconds}s.` },
        { status: 429, headers: { "Retry-After": String(existingAccountLock.retryAfterSeconds) } },
      );
    }

    let ipFailToken: number | null = null;
    if (ipFailKey) {
      const ipFailRes = reserveRateLimit(ipFailKey, 10, 5 * 60 * 1000);
      if (!ipFailRes.allowed) {
        return NextResponse.json(
          { error: `Too many failed sign-in attempts from your address. Try again in ${ipFailRes.retryAfterSeconds}s.` },
          { status: 429, headers: { "Retry-After": String(ipFailRes.retryAfterSeconds) } },
        );
      }
      ipFailToken = ipFailRes.reservationToken;
    }

    let emailIpToken: number | null = null;
    if (emailIpKey) {
      const emailIpRes = reserveRateLimit(emailIpKey, 10, 15 * 60 * 1000);
      if (!emailIpRes.allowed) {
        if (ipFailKey) releaseRateLimit(ipFailKey, ipFailToken);
        return NextResponse.json(
          { error: `Too many failed sign-in attempts for this account from your address. Try again in ${emailIpRes.retryAfterSeconds}s.` },
          { status: 429, headers: { "Retry-After": String(emailIpRes.retryAfterSeconds) } },
        );
      }
      emailIpToken = emailIpRes.reservationToken;
    }

    const emailRes = reserveRateLimit(emailKey, 25, 5 * 60 * 1000);
    if (!emailRes.allowed) {
      if (emailIpKey) releaseRateLimit(emailIpKey, emailIpToken);
      if (ipFailKey) releaseRateLimit(ipFailKey, ipFailToken);
      const lock = triggerEscalatingLock(emailKey, [60_000, 180_000, 300_000]);
      if (lock.newlyTriggered) {
        await writeAuditLog(prisma, {
          actorId: null,
          actorEmail: normalizedEmail,
          action: "LOGIN_RATE_LIMITED",
          entityType: "USER",
          entityId: normalizedEmail,
          afterState: { strikes: lock.strikes, retryAfterSeconds: lock.retryAfterSeconds },
        }).catch(() => {});
        try {
          const { dispatchAlert } = await import("@/lib/governance/alerts");
          await dispatchAlert(prisma, {
            eventType: "LOGIN_LOCKOUT",
            title: "Account Sign-In Rate Limit Reached",
            message: `Repeated failed sign-in attempts triggered a ${lock.retryAfterSeconds}s cooldown for ${normalizedEmail} (strike ${lock.strikes}).`,
            severity: "WARNING",
            entityType: "USER",
            entityId: normalizedEmail,
          });
        } catch {
          // Do not fail rate-limit response if alert rule lookup fails
        }
      }
      return NextResponse.json(
        { error: `Too many failed sign-in attempts for this account. Try again in ${lock.retryAfterSeconds}s.` },
        { status: 429, headers: { "Retry-After": String(lock.retryAfterSeconds) } },
      );
    }

    const user = await authProvider.authenticateCredentials(parsed.data.email, parsed.data.password);
    if (!user) {
      log("warn", "Failed login attempt", { email: parsed.data.email });
      await new Promise((resolve) => setTimeout(resolve, 300));
      return NextResponse.json({ error: "Invalid email or password." }, { status: 401 });
    }

    if (ipFailKey) releaseRateLimit(ipFailKey, ipFailToken);
    if (emailIpKey) releaseRateLimit(emailIpKey, emailIpToken);
    releaseRateLimit(emailKey, emailRes.reservationToken);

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
