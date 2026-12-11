import crypto from "crypto";
import { RoleCode } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { getSession } from "@/lib/auth/session";
import { hasPermission, Permission } from "@/lib/rbac";

export function hashTelemetryToken(raw: string): string {
  return crypto.createHash("sha256").update(raw).digest("hex");
}

export interface TelemetryAuthResult {
  actorId: string;
  actorEmail: string;
  keyId: string | null;
  allowedAssetCodes: string[];
  maxBenefitAmount: number | null;
  session?: { id: string; role: RoleCode; businessUnitId: string | null };
}

export function isAssetAllowedForKey(allowedAssetCodes: string[], assetCode: string): boolean {
  if (allowedAssetCodes.length === 0) return false;
  if (allowedAssetCodes.includes("*")) return true;
  return allowedAssetCodes.includes(assetCode);
}

/**
 * Shared authentication & scoping helper for telemetry, discovery, and runtime-gate endpoints.
 * Enforces key active status, expiration, and per-asset scoping.
 */
export async function authenticateTelemetryOrSession(
  request: Request,
  options: { sessionPermission?: Permission; assetCode?: string } = {},
): Promise<
  | { auth: TelemetryAuthResult; error?: never }
  | { auth?: never; error: Response }
> {
  const authHeader = request.headers.get("authorization") || "";
  if (authHeader.startsWith("Bearer ")) {
    const rawToken = authHeader.slice(7).trim();
    if (!rawToken) {
      return { error: Response.json({ error: "Empty Bearer token." }, { status: 401 }) };
    }
    const keyHash = hashTelemetryToken(rawToken);
    const keyRecord = await prisma.telemetryApiKey.findUnique({
      where: { keyHash },
      include: { createdBy: { select: { id: true, email: true } } },
    });
    if (
      !keyRecord ||
      !keyRecord.isActive ||
      (keyRecord.expiresAt && keyRecord.expiresAt.getTime() < Date.now())
    ) {
      return { error: Response.json({ error: "Invalid, expired, or revoked telemetry API key." }, { status: 401 }) };
    }
    if (options.assetCode && !isAssetAllowedForKey(keyRecord.allowedAssetCodes, options.assetCode)) {
      return {
        error: Response.json(
          { error: `Telemetry API key is not scoped for asset "${options.assetCode}".` },
          { status: 403 },
        ),
      };
    }

    return {
      auth: {
        actorId: keyRecord.createdBy.id,
        actorEmail: `telemetry:${keyRecord.keyPrefix}`,
        keyId: keyRecord.id,
        allowedAssetCodes: keyRecord.allowedAssetCodes,
        maxBenefitAmount: keyRecord.maxBenefitAmount,
      },
    };
  }

  const session = await getSession();
  const perm = options.sessionPermission ?? "admin:config";
  if (!session || !hasPermission(session.role, perm)) {
    return {
      error: Response.json(
        { error: "Valid Bearer telemetry API key or authorized session required." },
        { status: 401 },
      ),
    };
  }

  return {
    auth: {
      actorId: session.id,
      actorEmail: session.email,
      keyId: null,
      allowedAssetCodes: ["*"],
      maxBenefitAmount: null,
      session: {
        id: session.id,
        role: session.role,
        businessUnitId: session.businessUnitId,
      },
    },
  };
}
