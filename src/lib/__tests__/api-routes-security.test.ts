import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockSession, mockPrisma } = vi.hoisted(() => {
  const txMock = {
    aIAsset: {
      findUnique: vi.fn(),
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
      },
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
import { PATCH as patchAsset } from "../../app/api/assets/[id]/route";
import { PATCH as patchGate } from "../../app/api/gates/route";
import { PATCH as patchAppraisal } from "../../app/api/aaef/appraisals/route";
import { POST as postPasskeyOptions } from "../../app/api/auth/passkey/options/route";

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
});
