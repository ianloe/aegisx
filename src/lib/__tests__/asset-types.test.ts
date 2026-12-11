import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockSession, mockPrisma } = vi.hoisted(() => ({
  mockSession: vi.fn(),
  mockPrisma: {
    governanceConfig: {
      findUnique: vi.fn(),
      upsert: vi.fn(),
    },
    aIAsset: {
      findUnique: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      groupBy: vi.fn(),
      findMany: vi.fn(),
    },
    auditLogEntry: {
      findFirst: vi.fn(),
      create: vi.fn(),
    },
    $queryRaw: vi.fn(),
    $executeRaw: vi.fn(),
    $transaction: vi.fn(),
  },
}));

vi.mock("../auth/session", () => ({
  requireApiSession: async () => {
    const s = await mockSession();
    return s ? { session: s } : { error: Response.json({ error: "Auth required" }, { status: 401 }) };
  },
}));

vi.mock("../prisma", () => ({
  prisma: mockPrisma,
}));

import { POST as postAsset } from "../../app/api/assets/route";
import { PATCH as patchAsset } from "../../app/api/assets/[id]/route";
import { DELETE as deleteAssetType, GET as getAssetTypesRoute } from "../../app/api/admin/asset-types/route";

describe("Task 4: Enforce configured asset types & mandatory owner", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSession.mockResolvedValue({
      id: "u-admin",
      email: "admin@example.org",
      name: "Admin",
      role: "ADMIN",
      businessUnitId: null,
    });
    mockPrisma.governanceConfig.findUnique.mockResolvedValue({
      key: "ASSET_TYPES",
      valueJson: {
        items: [
          { code: "COPILOT", label: "Copilot" },
          { code: "MODEL", label: "Model" },
        ],
      },
    });
    mockPrisma.$transaction.mockImplementation(async (fn: (tx: typeof mockPrisma) => Promise<unknown>) =>
      fn(mockPrisma),
    );
    mockPrisma.auditLogEntry.findFirst.mockResolvedValue(null);
    mockPrisma.auditLogEntry.create.mockResolvedValue({ id: "aud-1" });
    mockPrisma.$queryRaw.mockResolvedValue([{ n: 10 }]);
  });

  it("rejects unlisted or HTML assetType on create and normalises valid codes", async () => {
    const unlisted = await postAsset(
      new Request("http://localhost/api/assets", {
        method: "POST",
        body: JSON.stringify({
          name: "Test Asset",
          description: "Valid description",
          assetType: "ZZZ_UNLISTED",
          businessUnitId: "bu-1",
          country: "Singapore",
          ownerId: "u-1",
          lifecycleStage: "IDEA",
          autonomyLevel: "ASSISTIVE",
          dataSensitivity: "INTERNAL",
          sourcingType: "IN_HOUSE",
        }),
      }),
    );
    expect(unlisted.status).toBe(400);

    const htmlType = await postAsset(
      new Request("http://localhost/api/assets", {
        method: "POST",
        body: JSON.stringify({
          name: "Test Asset",
          description: "Valid description",
          assetType: "<script>alert(1)</script>",
          businessUnitId: "bu-1",
          country: "Singapore",
          ownerId: "u-1",
          lifecycleStage: "IDEA",
          autonomyLevel: "ASSISTIVE",
          dataSensitivity: "INTERNAL",
          sourcingType: "IN_HOUSE",
        }),
      }),
    );
    expect(htmlType.status).toBe(400);

    mockPrisma.aIAsset.findUnique.mockResolvedValue(null);
    mockPrisma.aIAsset.create.mockResolvedValue({ id: "a-1", assetCode: "AI-010", assetType: "COPILOT" });

    const validNormalized = await postAsset(
      new Request("http://localhost/api/assets", {
        method: "POST",
        body: JSON.stringify({
          name: "Test Copilot",
          description: "Valid description",
          assetType: "copilot",
          businessUnitId: "bu-1",
          country: "Singapore",
          ownerId: "u-1",
          lifecycleStage: "IDEA",
          autonomyLevel: "ASSISTIVE",
          dataSensitivity: "INTERNAL",
          sourcingType: "IN_HOUSE",
        }),
      }),
    );
    expect(validNormalized.status).toBe(201);
    expect(mockPrisma.aIAsset.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ assetType: "COPILOT" }),
      }),
    );
  });

  it("allows editing an existing unlisted-type asset without changing type, rejects changing to unlisted, and blocks clearing ownerId", async () => {
    mockPrisma.aIAsset.findUnique.mockResolvedValue({
      id: "a-legacy",
      assetCode: "AI-001",
      name: "Legacy Bot",
      description: "Old description",
      assetType: "LEGACY_UNLISTED",
      businessUnitId: "bu-1",
      country: "Singapore",
      ownerId: "u-1",
      overseerId: "u-2",
      lifecycleStage: "PRODUCTION",
      autonomyLevel: "AUTONOMOUS",
      sourcingType: "IN_HOUSE",
      vendorName: null,
      isAgent: false,
      dataSensitivity: "INTERNAL",
      rolesLastReviewedAt: null,
    });
    mockPrisma.aIAsset.update.mockResolvedValue({ id: "a-legacy", assetType: "LEGACY_UNLISTED" });

    // Editing description while keeping existing unlisted assetType succeeds
    const keepUnlisted = await patchAsset(
      new Request("http://localhost/api/assets/a-legacy", {
        method: "PATCH",
        body: JSON.stringify({ description: "Updated description", assetType: "LEGACY_UNLISTED" }),
      }),
      { params: Promise.resolve({ id: "a-legacy" }) },
    );
    expect(keepUnlisted.status).toBe(200);

    // Changing assetType to another unlisted type fails with 400
    const changeToUnlisted = await patchAsset(
      new Request("http://localhost/api/assets/a-legacy", {
        method: "PATCH",
        body: JSON.stringify({ assetType: "ANOTHER_UNLISTED" }),
      }),
      { params: Promise.resolve({ id: "a-legacy" }) },
    );
    expect(changeToUnlisted.status).toBe(400);

    // Clearing ownerId on edit fails with 400
    const clearOwner = await patchAsset(
      new Request("http://localhost/api/assets/a-legacy", {
        method: "PATCH",
        body: JSON.stringify({ ownerId: null }),
      }),
      { params: Promise.resolve({ id: "a-legacy" }) },
    );
    expect(clearOwner.status).toBe(400);
  });

  it("compares normalised assetType on DELETE and reports unlisted assets in GET", async () => {
    mockPrisma.aIAsset.groupBy.mockResolvedValue([
      { assetType: "copilot", _count: { _all: 2 } },
    ]);

    const delBlocked = await deleteAssetType(
      new Request("http://localhost/api/admin/asset-types?code=COPILOT", { method: "DELETE" }),
    );
    expect(delBlocked.status).toBe(409);

    mockPrisma.aIAsset.findMany.mockResolvedValue([
      { id: "a-1", assetCode: "AI-001", name: "Ok", assetType: "copilot" },
      { id: "a-2", assetCode: "AI-002", name: "Legacy", assetType: "ZZZ_OLD" },
    ]);
    const listRes = await getAssetTypesRoute();
    expect(listRes.status).toBe(200);
    const listJson = await listRes.json();
    expect(listJson.unlistedAssets).toHaveLength(1);
    expect(listJson.unlistedAssets[0].assetCode).toBe("AI-002");
  });
});
