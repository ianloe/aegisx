import { RoleCode } from "@prisma/client";

export type Permission =
  | "assets:read"
  | "assets:write"
  | "frame:assess"
  | "authority:write"
  | "aaef:appraise"
  | "aaef:signoff"
  | "risks:write"
  | "controls:test"
  | "incidents:write"
  | "roi:write"
  | "actions:write"
  | "evidence:write"
  | "admin:config"
  | "audit:read";

const ROLE_PERMISSIONS: Record<RoleCode, Permission[]> = {
  ADMIN: [
    "assets:read", "assets:write", "frame:assess", "authority:write",
    "aaef:appraise", "aaef:signoff", "risks:write", "controls:test",
    "incidents:write", "roi:write", "actions:write", "evidence:write",
    "admin:config", "audit:read",
  ],
  GOVERNANCE_OFFICE: [
    "assets:read", "assets:write", "frame:assess", "authority:write",
    "aaef:appraise", "aaef:signoff", "risks:write", "controls:test",
    "incidents:write", "roi:write", "actions:write", "evidence:write",
    "audit:read",
  ],
  ASSET_OWNER: [
    "assets:read", "assets:write", "authority:write", "risks:write",
    "incidents:write", "roi:write", "actions:write", "evidence:write",
  ],
  ASSESSOR: [
    "assets:read", "frame:assess", "aaef:appraise", "controls:test",
    "incidents:write", "actions:write", "evidence:write",
  ],
  EXECUTIVE: ["assets:read"],
  AUDITOR: ["assets:read", "audit:read"],
};

export function hasPermission(role: RoleCode, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role]?.includes(permission) ?? false;
}

export function canWrite(role: RoleCode): boolean {
  return role !== "EXECUTIVE" && role !== "AUDITOR";
}

export function canAccessAssetForWrite(
  user: { id: string; role: RoleCode; businessUnitId: string | null },
  asset: { ownerId: string | null; overseerId?: string | null; businessUnitId: string },
): boolean {
  if (user.role === "ADMIN" || user.role === "GOVERNANCE_OFFICE") {
    return true;
  }
  if (user.role === "ASSET_OWNER") {
    return (
      asset.ownerId === user.id ||
      asset.overseerId === user.id ||
      (user.businessUnitId !== null && asset.businessUnitId === user.businessUnitId)
    );
  }
  return false;
}

export function canAccessAssetForRead(
  user: { id: string; role: RoleCode; businessUnitId: string | null },
  asset: { ownerId: string | null; overseerId?: string | null; businessUnitId: string },
): boolean {
  if (user.role !== "ASSET_OWNER") {
    return true;
  }
  return (
    asset.ownerId === user.id ||
    asset.overseerId === user.id ||
    (user.businessUnitId !== null && asset.businessUnitId === user.businessUnitId)
  );
}

/**
 * Shared Prisma `where` filter for `AIAsset` read queries.
 * Restricts `ASSET_OWNER` to assets they own, oversee, or belong to their business unit.
 */
export function assetReadScopeWhere(user: {
  id: string;
  role: RoleCode;
  businessUnitId: string | null;
}) {
  if (user.role !== "ASSET_OWNER") {
    return {};
  }
  return {
    OR: [
      { ownerId: user.id },
      { overseerId: user.id },
      ...(user.businessUnitId ? [{ businessUnitId: user.businessUnitId }] : []),
    ],
  };
}
