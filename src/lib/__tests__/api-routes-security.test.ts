import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const { mockSession, mockPrisma } = vi.hoisted(() => {
  const txMock = {
    $executeRaw: vi.fn(async () => 1),
    governanceConfig: { findMany: vi.fn(), findUnique: vi.fn() },
    aIAsset: {
      findUnique: vi.fn(),
      findUniqueOrThrow: vi.fn(),
      update: vi.fn(),
      create: vi.fn(),
    },
    aaefAppraisal: {
      findFirst: vi.fn(),
      findUnique: vi.fn(),
      update: vi.fn(),
    },
    aaefDimensionScore: {
      updateMany: vi.fn(),
    },
    performanceProfile: {
      findMany: vi.fn(),
    },
    boundaryBreach: {
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      count: vi.fn(),
    },
    action: {
      create: vi.fn(),
    },
    auditLogEntry: {
      findFirst: vi.fn(),
      create: vi.fn(),
    },
    risk: {
      findUnique: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    vendorAssessment: {
      findUnique: vi.fn(),
      upsert: vi.fn(),
    },
    stageGateRequest: {
      update: vi.fn(),
    },
  };

  return {
    mockSession: vi.fn(),
    mockPrisma: {
      ...txMock,
      governanceConfig: { findMany: vi.fn(), findUnique: vi.fn() },
      frameCriterion: { findMany: vi.fn() },
      framework: { findMany: vi.fn() },
      valueModel: { findMany: vi.fn() },
      stageGateRequest: {
        findUnique: vi.fn(),
        update: vi.fn(),
      },
      authChallenge: {
        create: vi.fn(),
        deleteMany: vi.fn(),
      },
      $queryRaw: vi.fn(async () => [{ n: 99 }]),
      $executeRaw: vi.fn(async () => 1),
      $transaction: vi.fn(async (cb: (tx: typeof txMock) => Promise<unknown>) => cb(txMock)),
    },
  };
});

vi.mock("../prisma", () => ({ prisma: mockPrisma }));
vi.mock("../auth/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../auth/session")>();
  return {
    ...actual,
    getSession: mockSession,
    requireApiSession: async (perm?: string) => {
      const s = await mockSession();
      if (!s) {
        return { error: Response.json({ error: "Authentication required." }, { status: 401 }) };
      }
      if (perm === "admin:config" && s.role !== "ADMIN") {
        return { error: Response.json({ error: "Insufficient permissions for this action." }, { status: 403 }) };
      }
      if (perm === "aaef:signoff" && s.role !== "ADMIN" && s.role !== "GOVERNANCE_OFFICE") {
        return { error: Response.json({ error: "Insufficient permissions for this action." }, { status: 403 }) };
      }
      return { session: s };
    },
  };
});
vi.mock("../governance/alerts", () => ({
  dispatchAlert: vi.fn(async () => ({ id: "alert-1" })),
  runGovernanceDigestAlerts: vi.fn(async () => ({ digest: {}, deliveries: [] })),
}));

import { GET as getAdminConfig } from "../../app/api/admin/config/route";
import { proxy } from "../../proxy";
import { GET as exportAssets } from "../../app/api/assets/export/route";
import { POST as postAsset } from "../../app/api/assets/route";
import { PATCH as patchAsset } from "../../app/api/assets/[id]/route";
import { PATCH as patchRisk } from "../../app/api/risks/route";
import { POST as postVendor } from "../../app/api/vendors/route";
import { PATCH as patchGate } from "../../app/api/gates/route";
import { PATCH as patchAppraisal } from "../../app/api/aaef/appraisals/route";
import { POST as postPasskeyOptions } from "../../app/api/auth/passkey/options/route";
import { isAssetAllowedForKey } from "../auth/telemetry-key";
import { assetReadScopeWhere, canAccessAssetForRead } from "../rbac";
import { decryptSecret, encryptSecret } from "../security/secret-crypto";
import { generateTotpCode, generateTotpSecret, verifyTotpCodeWithStep } from "../auth/mfa";
import { checkRateLimit, getClientIp, peekRateLimit } from "../auth/rate-limit";

describe("Security Controls on API Routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma.auditLogEntry.findFirst.mockResolvedValue(null);
    mockPrisma.auditLogEntry.create.mockResolvedValue({ id: "aud-1" });
  });

  it("blocks non-admin/non-governance roles from GET /api/admin/config and excludes AI_INSIGHTS_PROVIDER", async () => {
    mockSession.mockResolvedValue({
      id: "u-exec",
      email: "exec@example.org",
      name: "Exec",
      role: "EXECUTIVE",
      businessUnitId: null,
    });
    const denied = await getAdminConfig();
    expect(denied.status).toBe(403);

    mockSession.mockResolvedValue({
      id: "u-gov",
      email: "gov@example.org",
      name: "Gov",
      role: "GOVERNANCE_OFFICE",
      businessUnitId: null,
    });
    mockPrisma.governanceConfig.findMany.mockResolvedValue([]);
    mockPrisma.frameCriterion.findMany.mockResolvedValue([]);
    mockPrisma.performanceProfile.findMany.mockResolvedValue([]);
    mockPrisma.framework.findMany.mockResolvedValue([]);
    mockPrisma.valueModel.findMany.mockResolvedValue([]);

    const allowed = await getAdminConfig();
    expect(allowed.status).toBe(200);
    expect(mockPrisma.governanceConfig.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { key: { not: "AI_INSIGHTS_PROVIDER" } },
      }),
    );
  });

  it("prevents an Asset Owner from editing another BU/owner asset and blocks direct lifecycleStage/autonomyLevel edits", async () => {
    mockSession.mockResolvedValue({
      id: "u-uk",
      email: "owner.uk@example.org",
      name: "UK Owner",
      role: "ASSET_OWNER",
      businessUnitId: "bu-uk",
    });

    mockPrisma.aIAsset.findUnique.mockResolvedValue({
      id: "asset-sg",
      assetCode: "AI-001",
      ownerId: "u-sg",
      overseerId: "u-gov",
      businessUnitId: "bu-sg",
      lifecycleStage: "IDEA",
      autonomyLevel: "ASSISTIVE",
    });

    const crossBu = await patchAsset(
      new Request("http://localhost/api/assets/asset-sg", {
        method: "PATCH",
        body: JSON.stringify({ name: "Tampered" }),
      }),
      { params: Promise.resolve({ id: "asset-sg" }) },
    );
    expect(crossBu.status).toBe(403);

    mockPrisma.aIAsset.findUnique.mockResolvedValue({
      id: "asset-uk",
      assetCode: "AI-002",
      ownerId: "u-uk",
      overseerId: null,
      businessUnitId: "bu-uk",
      lifecycleStage: "IDEA",
      autonomyLevel: "ASSISTIVE",
    });

    const bypassGate = await patchAsset(
      new Request("http://localhost/api/assets/asset-uk", {
        method: "PATCH",
        body: JSON.stringify({ lifecycleStage: "PRODUCTION", autonomyLevel: "AUTONOMOUS" }),
      }),
      { params: Promise.resolve({ id: "asset-uk" }) },
    );
    expect(bypassGate.status).toBe(400);
  });

  it("enforces distinct owner/overseer and allows Governance Office to update owner, BU, and sourcing", async () => {
    mockSession.mockResolvedValue({
      id: "u-gov",
      email: "gov@example.org",
      name: "Gov",
      role: "GOVERNANCE_OFFICE",
      businessUnitId: null,
    });

    mockPrisma.aIAsset.findUnique.mockResolvedValue({
      id: "asset-1",
      assetCode: "AI-001",
      ownerId: "u-1",
      overseerId: "u-2",
      businessUnitId: "bu-sg",
      lifecycleStage: "PILOT",
      autonomyLevel: "ASSISTIVE",
      sourcingType: "VENDOR",
      vendorName: "Acme AI",
      isAgent: false,
      dataSensitivity: "INTERNAL",
      rolesLastReviewedAt: null,
    });

    const sameOwnerOverseer = await patchAsset(
      new Request("http://localhost/api/assets/asset-1", {
        method: "PATCH",
        body: JSON.stringify({ ownerId: "u-2" }),
      }),
      { params: Promise.resolve({ id: "asset-1" }) },
    );
    expect(sameOwnerOverseer.status).toBe(400);

    mockPrisma.aIAsset.update.mockResolvedValue({
      id: "asset-1",
      assetCode: "AI-001",
      ownerId: "u-3",
      overseerId: "u-2",
      businessUnitId: "bu-uk",
      sourcingType: "IN_HOUSE",
      vendorName: null,
    });

    const validUpdate = await patchAsset(
      new Request("http://localhost/api/assets/asset-1", {
        method: "PATCH",
        body: JSON.stringify({
          ownerId: "u-3",
          businessUnitId: "bu-uk",
          sourcingType: "IN_HOUSE",
          vendorName: "ShouldBeCleared",
        }),
      }),
      { params: Promise.resolve({ id: "asset-1" }) },
    );
    expect(validUpdate.status).toBe(200);
    expect(mockPrisma.aIAsset.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "asset-1" },
        data: expect.objectContaining({
          ownerId: "u-3",
          businessUnitId: "bu-uk",
          sourcingType: "IN_HOUSE",
          vendorName: null,
        }),
      }),
    );
  });

  it("enforces separation of duties and overrideReason on stage-gate approval", async () => {
    mockSession.mockResolvedValue({
      id: "u-gov",
      email: "gov@example.org",
      name: "Gov",
      role: "GOVERNANCE_OFFICE",
      businessUnitId: null,
    });

    mockPrisma.stageGateRequest.findUnique.mockResolvedValue({
      id: "gate-1",
      status: "PENDING",
      requestedById: "u-gov",
      readinessPassed: false,
      assetId: "asset-1",
      targetLifecycleStage: "PRODUCTION",
      targetAutonomyLevel: "AUTONOMOUS",
      asset: { lifecycleStage: "PILOT", autonomyLevel: "HUMAN_IN_THE_LOOP" },
    });

    const selfApprove = await patchGate(
      new Request("http://localhost/api/gates", {
        method: "PATCH",
        body: JSON.stringify({ id: "gate-1", decision: "APPROVED", decisionNotes: "LGTM" }),
      }),
    );
    expect(selfApprove.status).toBe(403);

    mockPrisma.stageGateRequest.findUnique.mockResolvedValue({
      id: "gate-1",
      status: "PENDING",
      requestedById: "u-owner",
      readinessPassed: false,
      assetId: "asset-1",
      targetLifecycleStage: "PRODUCTION",
      targetAutonomyLevel: "AUTONOMOUS",
      asset: { lifecycleStage: "PILOT", autonomyLevel: "HUMAN_IN_THE_LOOP" },
    });

    mockPrisma.aIAsset.findUniqueOrThrow.mockResolvedValue({
      id: "asset-1",
      isAgent: true,
      ownerId: "u-owner",
      overseerId: "u-overseer",
      rolesLastReviewedAt: new Date(),
      authorityRules: [{ id: "ar-1" }],
      frameAssessments: [{ scores: [{ score: 1 }] }],
      risks: [],
      aaefAppraisals: [],
      boundaryBreaches: [{ id: "b-1" }],
    });
    mockPrisma.governanceConfig.findUnique.mockResolvedValue(null);

    const missingOverrideReason = await patchGate(
      new Request("http://localhost/api/gates", {
        method: "PATCH",
        body: JSON.stringify({ id: "gate-1", decision: "APPROVED", decisionNotes: "LGTM" }),
      }),
    );
    expect(missingOverrideReason.status).toBe(400);
  });

  it("enforces separation of duties and overrideReason on AAEF appraisal sign-off", async () => {
    mockSession.mockResolvedValue({
      id: "u-gov",
      email: "gov@example.org",
      name: "Gov",
      role: "GOVERNANCE_OFFICE",
      businessUnitId: null,
    });

    mockPrisma.aaefAppraisal.findUnique.mockResolvedValue({
      id: "app-1",
      assessorId: "u-gov",
    });

    const selfSign = await patchAppraisal(
      new Request("http://localhost/api/aaef/appraisals", {
        method: "PATCH",
        body: JSON.stringify({ appraisalId: "app-1", consequenceAction: "Cleared" }),
      }),
    );
    expect(selfSign.status).toBe(403);

    mockPrisma.aaefAppraisal.findUnique.mockResolvedValue({
      id: "app-1",
      assessorId: "u-assessor",
    });

    const noReason = await patchAppraisal(
      new Request("http://localhost/api/aaef/appraisals", {
        method: "PATCH",
        body: JSON.stringify({
          appraisalId: "app-1",
          consequenceAction: "Override",
          overrideProfileId: "prof-op",
        }),
      }),
    );
    expect(noReason.status).toBe(400);
  });

  it("does not enumerate passkey credential IDs by email in passkey options", async () => {
    mockPrisma.authChallenge.create.mockResolvedValue({ id: "ch-1" });
    const res = await postPasskeyOptions(
      new Request("https://aegis.example.org/api/auth/passkey/options", {
        method: "POST",
        headers: { host: "aegis.example.org" },
        body: JSON.stringify({ email: "admin@example.org" }),
      }),
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as { allowCredentials: unknown[] };
    expect(json.allowCredentials).toEqual([]);
  });

  it("forces new assets to IDEA/ASSISTIVE and blocks cross-BU asset creation by Asset Owners", async () => {
    mockSession.mockResolvedValue({
      id: "u-uk",
      email: "owner.uk@example.org",
      name: "UK Owner",
      role: "ASSET_OWNER",
      businessUnitId: "bu-uk",
    });

    const crossBuCreate = await postAsset(
      new Request("http://localhost/api/assets", {
        method: "POST",
        body: JSON.stringify({
          name: "Bypass Agent",
          description: "Attempting cross-BU production creation",
          assetType: "AUTONOMOUS_AGENT",
          businessUnitId: "bu-sg",
          country: "Singapore",
          lifecycleStage: "PRODUCTION",
          autonomyLevel: "AUTONOMOUS",
          dataSensitivity: "RESTRICTED",
          sourcingType: "IN_HOUSE",
          isAgent: true,
        }),
      }),
    );
    expect(crossBuCreate.status).toBe(403);

    mockPrisma.aIAsset.findUnique.mockResolvedValue(null);
    mockPrisma.aIAsset.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
      id: "new-1",
      ...data,
    }));

    const okCreate = await postAsset(
      new Request("http://localhost/api/assets", {
        method: "POST",
        body: JSON.stringify({
          name: "UK Agent",
          description: "Valid BU creation",
          assetType: "AUTONOMOUS_AGENT",
          businessUnitId: "bu-uk",
          country: "United Kingdom",
          lifecycleStage: "PRODUCTION",
          autonomyLevel: "AUTONOMOUS",
          dataSensitivity: "INTERNAL",
          sourcingType: "IN_HOUSE",
          isAgent: true,
        }),
      }),
    );
    expect(okCreate.status).toBe(201);
    const createdJson = (await okCreate.json()) as { asset: { lifecycleStage: string; autonomyLevel: string } };
    expect(createdJson.asset.lifecycleStage).toBe("IDEA");
    expect(createdJson.asset.autonomyLevel).toBe("ASSISTIVE");
  });

  it("blocks Asset Owners from closing/reducing risks or self-approving vendors", async () => {
    mockSession.mockResolvedValue({
      id: "u-uk",
      email: "owner.uk@example.org",
      name: "UK Owner",
      role: "ASSET_OWNER",
      businessUnitId: "bu-uk",
    });

    mockPrisma.risk.findUnique.mockResolvedValue({
      id: "r-1",
      status: "OPEN",
      residualLikelihood: 4,
      residualImpact: 4,
      asset: { id: "a-uk", ownerId: "u-uk", overseerId: null, businessUnitId: "bu-uk" },
    });

    const closeRisk = await patchRisk(
      new Request("http://localhost/api/risks", {
        method: "PATCH",
        body: JSON.stringify({ id: "r-1", status: "CLOSED", residualLikelihood: 1, residualImpact: 1 }),
      }),
    );
    expect(closeRisk.status).toBe(403);

    mockPrisma.aIAsset.findUnique.mockResolvedValue({
      id: "a-uk",
      ownerId: "u-uk",
      overseerId: null,
      businessUnitId: "bu-uk",
    });

    const approveVendor = await postVendor(
      new Request("http://localhost/api/vendors", {
        method: "POST",
        body: JSON.stringify({
          assetId: "a-uk",
          vendorName: "VendorCo",
          dataResidency: "UK",
          zeroDataRetention: true,
          status: "APPROVED",
        }),
      }),
    );
    expect(approveVendor.status).toBe(403);
  });

  it("enforces telemetry key asset scope, TOTP replay protection, and safe proxy IP extraction", () => {
    expect(isAssetAllowedForKey([], "AI-001")).toBe(false);
    expect(isAssetAllowedForKey(["AI-001"], "AI-001")).toBe(true);
    expect(isAssetAllowedForKey(["AI-001"], "AI-002")).toBe(false);
    expect(isAssetAllowedForKey(["*"], "AI-999")).toBe(true);

    const secret = generateTotpSecret();
    const now = 1_700_000_000_000;
    const code = generateTotpCode(secret, now);
    const first = verifyTotpCodeWithStep(secret, code, 1, now, null);
    expect(first.valid).toBe(true);
    const replay = verifyTotpCodeWithStep(secret, code, 1, now, first.step);
    expect(replay.valid).toBe(false);

    const prevTrustProxy = process.env.TRUST_PROXY;
    delete process.env.TRUST_PROXY;
    try {
      const req = new Request("http://localhost/api/auth/login", {
        headers: { "x-forwarded-for": "1.2.3.4, 198.51.100.22" },
      });
      expect(getClientIp(req)).toBeNull();
    } finally {
      if (prevTrustProxy === undefined) delete process.env.TRUST_PROXY;
      else process.env.TRUST_PROXY = prevTrustProxy;
    }
  });

  it("blocks Executive role from bulk CSV export", async () => {
    mockSession.mockResolvedValue({
      id: "u-exec",
      email: "exec@example.org",
      name: "Exec",
      role: "EXECUTIVE",
      businessUnitId: null,
    });
    const res = await exportAssets();
    expect(res.status).toBe(403);
  });

  it("blocks ASSET_OWNER from accepting their own risk without aaef:signoff", async () => {
    mockSession.mockResolvedValue({
      id: "u-owner",
      email: "owner@example.org",
      name: "Owner",
      role: "ASSET_OWNER",
      businessUnitId: "bu-1",
    });
    mockPrisma.risk.findUnique.mockResolvedValue({
      id: "risk-1",
      status: "OPEN",
      treatment: "MITIGATE",
      residualLikelihood: 3,
      residualImpact: 3,
      asset: { id: "asset-1", ownerId: "u-owner", overseerId: null, businessUnitId: "bu-1" },
    });

    const res = await patchRisk(
      new Request("http://localhost/api/risks", {
        method: "PATCH",
        body: JSON.stringify({ id: "risk-1", status: "ACCEPTED" }),
      }),
    );
    expect(res.status).toBe(403);
  });

  it("rejects cross-origin state-changing API requests in proxy", () => {
    const req = new NextRequest("http://localhost:3000/api/assets", {
      method: "POST",
      headers: {
        host: "localhost:3000",
        origin: "https://evil.example",
      },
    });
    const res = proxy(req);
    expect(res.status).toBe(403);
  });

  it("scopes assetReadScopeWhere and canAccessAssetForRead to owner/overseer/BU for ASSET_OWNER", () => {
    const owner = { id: "u-uk", role: "ASSET_OWNER" as const, businessUnitId: "bu-uk" };
    expect(assetReadScopeWhere(owner)).toEqual({
      OR: [{ ownerId: "u-uk" }, { overseerId: "u-uk" }, { businessUnitId: "bu-uk" }],
    });
    expect(assetReadScopeWhere({ id: "u-gov", role: "GOVERNANCE_OFFICE", businessUnitId: null })).toEqual({});
    expect(canAccessAssetForRead(owner, { ownerId: "u-sg", overseerId: null, businessUnitId: "bu-sg" })).toBe(false);
    expect(canAccessAssetForRead(owner, { ownerId: "u-sg", overseerId: null, businessUnitId: "bu-uk" })).toBe(true);
  });

  it("decrypts secrets encrypted under SESSION_SECRET after ENCRYPTION_KEY is added", () => {
    const prevEnc = process.env.ENCRYPTION_KEY;
    const prevSess = process.env.SESSION_SECRET;
    try {
      delete process.env.ENCRYPTION_KEY;
      process.env.SESSION_SECRET = "a".repeat(64);
      const cipher = encryptSecret("totp-secret-value");

      process.env.ENCRYPTION_KEY = "b".repeat(64);
      expect(decryptSecret(cipher)).toBe("totp-secret-value");

      const cipherUnderB = encryptSecret("webhook-secret-b");
      process.env.ENCRYPTION_KEY = "c".repeat(64);
      process.env.ENCRYPTION_KEY_PREVIOUS = "b".repeat(64);
      expect(decryptSecret(cipherUnderB)).toBe("webhook-secret-b");
    } finally {
      if (prevEnc === undefined) delete process.env.ENCRYPTION_KEY;
      else process.env.ENCRYPTION_KEY = prevEnc;
      delete process.env.ENCRYPTION_KEY_PREVIOUS;
      if (prevSess === undefined) delete process.env.SESSION_SECRET;
      else process.env.SESSION_SECRET = prevSess;
    }
  });

  it("peekRateLimit blocks further requests once failure threshold is reached without incrementing", () => {
    const key = `test-peek:${Date.now()}`;
    expect(peekRateLimit(key, 3, 60_000).allowed).toBe(true);
    checkRateLimit(key, 3, 60_000);
    checkRateLimit(key, 3, 60_000);
    checkRateLimit(key, 3, 60_000);
    expect(peekRateLimit(key, 3, 60_000).allowed).toBe(false);
  });

  it("requires an explicit ownerId when ADMIN creates an AI asset", async () => {
    mockSession.mockResolvedValue({
      id: "u-admin",
      email: "admin@example.org",
      name: "Admin",
      role: "ADMIN",
      businessUnitId: null,
    });
    const res = await postAsset(
      new Request("http://localhost/api/assets", {
        method: "POST",
        body: JSON.stringify({
          name: "Unowned Prod Agent",
          description: "Missing ownerId should fail",
          assetType: "AUTONOMOUS_AGENT",
          businessUnitId: "bu-uk",
          country: "United Kingdom",
          lifecycleStage: "PRODUCTION",
          autonomyLevel: "AUTONOMOUS",
          dataSensitivity: "INTERNAL",
          sourcingType: "IN_HOUSE",
          isAgent: true,
        }),
      }),
    );
    expect(res.status).toBe(400);
  });
});
